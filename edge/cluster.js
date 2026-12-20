'use strict';
// S4 多副本粘滞路由 + 多站点路由入口（零外部依赖）：
//   1. 单站多副本（解决单核单线程 80 并发 8.8s 瓶颈）：
//      设 RBI_REPLICAS=4 启动 4 个独立 edge.js 子进程（共享状态目录，各自独立 V8 事件循环），
//      前置层按 rbi_sid 的 worker 前缀（s0w2-...）做确定性粘滞路由，按 job 前缀把 /rbi/data 回调路由回发起任务的 worker；
//   2. 多域名站群托管（解决虚影单一 DD_RBI_ARCH 对接多站点问题）：
//      设 RBI_SITES_CONFIG=/site/sites.json，按 X-RBI-Site / X-Forwarded-Host / Host 分流到各自隔离的站点工作池。
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { renderPrometheusMetrics } = require('./lib/metrics');

const EDGE_SCRIPT = path.join(__dirname, 'edge.js');
const PORT = Number(process.env.RBI_PORT || 18135);
const BIND = process.env.RBI_BIND || '0.0.0.0';
const BASE_WORKER_PORT = Number(process.env.RBI_WORKER_BASE_PORT || 18200);

function log(...a) { console.log(new Date().toISOString().slice(11, 19), '[cluster]', ...a); }

function parseHost(raw) {
  const s = String(raw || '').split(',')[0].trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) { const i = s.indexOf(']'); return i > 0 ? s.slice(1, i) : s; }
  return s.replace(/:\d+$/, '');
}

function parseSidCookie(cookieHeader) {
  const m = /(?:^|;\s*)rbi_sid=([^;\s]+)/.exec(String(cookieHeader || ''));
  return m ? m[1] : '';
}

function parseRoutePrefix(token) {
  const m = /^s(\d+)w(\d+)-/.exec(String(token || ''));
  if (!m) return null;
  return { siteIdx: Number(m[1]), workerIdx: Number(m[2]) };
}

function loadTopology(env) {
  const e = env || process.env;
  const cfgPath = String(e.RBI_SITES_CONFIG || '').trim();
  if (!cfgPath) {
    const replicas = Math.max(1, Math.min(32, Number(e.RBI_REPLICAS || 2) || 2));
    return {
      defaultSite: 0,
      hostMap: new Map(),
      sites: [{
        id: 'default',
        idx: 0,
        hosts: [],
        replicas,
        env: Object.assign({}, e),
      }],
    };
  }
  const raw = JSON.parse(fs.readFileSync(path.resolve(cfgPath), 'utf8'));
  const siteEntries = Object.entries(raw && raw.sites && typeof raw.sites === 'object' ? raw.sites : {});
  if (!siteEntries.length) throw new Error('RBI_SITES_CONFIG must define at least one site under "sites"');
  const sites = [];
  const hostMap = new Map();
  let defaultSite = 0;
  siteEntries.forEach(([id, sc], idx) => {
    if (raw.default === id) defaultSite = idx;
    const replicas = Math.max(1, Math.min(16, Number(sc.replicas || e.RBI_REPLICAS || 2) || 2));
    const childEnv = Object.assign({}, e, sc.env || {});
    delete childEnv.RBI_SITES_CONFIG;
    delete childEnv.RBI_REPLICAS;
    if (sc.site) childEnv.RBI_SITE = sc.site;
    else if (sc.zeroconf) { delete childEnv.RBI_SITE; childEnv.RBI_ZEROCONF = '1'; }
    if (sc.origin) childEnv.RBI_ORIGIN = sc.origin;
    if (sc.stateDir) childEnv.RBI_STATE_DIR = sc.stateDir;
    if (sc.collectUrl) childEnv.RBI_COLLECT_URL = sc.collectUrl;
    if (sc.proxyLogin) childEnv.RBI_PROXY_LOGIN = '1';
    if (sc.uxMode) childEnv.RBI_UX_MODE = sc.uxMode;
    const hosts = Array.isArray(sc.hosts) ? sc.hosts.map(parseHost).filter(Boolean) : [];
    for (const h of hosts) hostMap.set(h, idx);
    hostMap.set(String(id).toLowerCase(), idx);
    sites.push({ id, idx, hosts, replicas, env: childEnv });
  });
  return { defaultSite, hostMap, sites };
}

function createCluster(options = {}) {
  const env = options.env || process.env;
  const port = options.port !== undefined ? options.port : PORT;
  const bind = options.bind || BIND;
  const basePort = options.basePort || BASE_WORKER_PORT;
  const topo = loadTopology(env);

  let nextPort = basePort;
  let closing = false;
  const pools = [];

  function spawnWorker(pool, worker) {
    if (closing) return;
    const childEnv = Object.assign({}, pool.site.env, {
      RBI_PORT: String(worker.port),
      RBI_BIND: '127.0.0.1',
      RBI_WORKER_PREFIX: worker.prefix,
    });
    if (Number.isFinite(worker.maxPar) && worker.maxPar > 0) childEnv.RBI_MAX_PAR = String(worker.maxPar);
    delete childEnv.RBI_REPLICAS;
    delete childEnv.RBI_SITES_CONFIG;
    const child = spawn(process.execPath, [EDGE_SCRIPT], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    worker.child = child;
    worker.ready = false;
    const tag = `[${pool.site.id}#${worker.idx}]`;
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      if (s.includes('edge listening on')) worker.ready = true;
      if (!options.quiet) for (const line of s.trimEnd().split('\n')) if (line) process.stdout.write(`${tag} ${line}\n`);
    });
    child.stderr.on('data', (d) => {
      if (!options.quiet) for (const line of d.toString('utf8').trimEnd().split('\n')) if (line) process.stderr.write(`${tag} ${line}\n`);
    });
    child.on('exit', (code, sig) => {
      worker.ready = false;
      worker.child = null;
      if (!closing && !pool.removed) {
        log(`worker ${tag} exited code=${code} sig=${sig}, restarting in 500ms`);
        setTimeout(() => spawnWorker(pool, worker), 500).unref();
      }
    });
  }

  for (const site of topo.sites) {
    const pool = { site, workers: [], rr: 0 };
    for (let i = 0; i < site.replicas; i++) {
      const worker = { idx: i, port: nextPort++, prefix: `s${site.idx}w${i}-`, child: null, ready: false };
      pool.workers.push(worker);
      spawnWorker(pool, worker);
    }
    pools.push(pool);
  }

  function pickSitePool(req) {
    const explicit = parseHost(req.headers['x-rbi-site']);
    if (explicit && topo.hostMap.has(explicit)) return pools[topo.hostMap.get(explicit)];
    const xfh = parseHost(req.headers['x-forwarded-host']);
    if (xfh && topo.hostMap.has(xfh)) return pools[topo.hostMap.get(xfh)];
    const host = parseHost(req.headers.host);
    if (host && topo.hostMap.has(host)) return pools[topo.hostMap.get(host)];
    return pools[topo.defaultSite];
  }

  function pickWorker(pool, preferredIdx) {
    if (Number.isInteger(preferredIdx) && preferredIdx >= 0 && preferredIdx < pool.workers.length) {
      const w = pool.workers[preferredIdx];
      if (w.child) return w;
    }
    const ready = pool.workers.filter((w) => w.ready && w.child);
    const list = ready.length ? ready : pool.workers.filter((w) => w.child);
    if (!list.length) return null;
    const w = list[pool.rr % list.length];
    pool.rr = (pool.rr + 1) % 1000000000;
    return w;
  }

  function proxyToWorker(worker, req, res, bufferedBody) {
    if (!worker) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, msg: 'no edge workers available' }));
    }
    const headers = Object.assign({}, req.headers);
    if (bufferedBody !== undefined) headers['content-length'] = String(bufferedBody.length);
    const up = http.request({
      hostname: '127.0.0.1',
      port: worker.port,
      method: req.method,
      path: req.url,
      headers,
    }, (upRes) => {
      const respHeaders = Object.assign({}, upRes.headers, { 'x-rbi-worker': worker.prefix.slice(0, -1) });
      res.writeHead(upRes.statusCode || 502, respHeaders);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, msg: 'edge worker unavailable' }));
      }
    });
    if (bufferedBody !== undefined) up.end(bufferedBody);
    else req.pipe(up);
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); reject(new Error('body too large')); }
        else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function fetchWorkerJson(worker, reqPath, headers = {}, method = 'GET', bodyBuf = null) {
    return new Promise((resolve) => {
      const h = Object.assign({}, headers);
      if (bodyBuf) h['content-length'] = String(bodyBuf.length);
      const r = http.request({ hostname: '127.0.0.1', port: worker.port, method, path: reqPath, headers: h, timeout: 4000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch (e) { resolve({ status: res.statusCode, json: null }); }
        });
      });
      r.on('error', () => resolve({ status: 502, json: null }));
      r.on('timeout', () => { r.destroy(); resolve({ status: 504, json: null }); });
      if (bodyBuf) r.end(bodyBuf); else r.end();
    });
  }

  async function handleHealthz(req, res) {
    const pool = pickSitePool(req);
    const results = await Promise.all(pool.workers.map((w) => fetchWorkerJson(w, '/healthz')));
    const okWorkers = results.filter((r) => r.status === 200 && r.json && r.json.ok);
    const sessions = okWorkers.reduce((sum, r) => sum + (Number(r.json.sessions) || 0), 0);
    const pages = okWorkers.length ? (Number(okWorkers[0].json.pages) || 0) : 0;
    const status = okWorkers.length > 0 ? 200 : 503;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: okWorkers.length > 0,
      cluster: true,
      site: pool.site.id,
      sites: pools.filter((p) => !p.removed).map((p) => p.site.id),
      replicas: pool.workers.length,
      ready: okWorkers.length,
      pages,
      sessions,
    }));
  }

  const sumNumObj = (objs) => {
    const out = {};
    for (const o of objs) {
      if (!o || typeof o !== 'object') continue;
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'number') out[k] = (out[k] || 0) + v;
        else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = sumNumObj([out[k], v]);
        else if (out[k] === undefined) out[k] = v;
      }
    }
    return out;
  };

  async function handleMetrics(req, res) {
    const metricsPublic = env.RBI_METRICS_PUBLIC === '1';
    if (!metricsPublic) {
      const auth = String(req.headers.authorization || '');
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const given = String(req.headers['x-admin-secret'] || bearer || '');
      const expected = String(env.RBI_ADMIN_SECRET || env.RBI_COLLECT_SECRET || '');
      if (!expected || given !== expected) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false }));
      }
    }
    const hdrs = { 'x-admin-secret': String(env.RBI_ADMIN_SECRET || env.RBI_COLLECT_SECRET || '') };
    const snaps = [];
    for (const pool of pools) {
      if (pool.removed) continue;
      const results = await Promise.all(pool.workers.map((w) => fetchWorkerJson(w, '/rbi/admin/state', hdrs)));
      const okRes = results.filter((r) => r.status === 200 && r.json);
      if (!okRes.length) continue;
      const merged = JSON.parse(JSON.stringify(okRes[0].json));
      merged.site = pool.site.id;
      for (const k of ['sessions', 'running', 'queued', 'jobs', 'cache', 'cacheBytes']) {
        merged[k] = okRes.reduce((acc, r) => acc + (Number(r.json[k]) || 0), 0);
      }
      if (merged.stats && typeof merged.stats === 'object') merged.stats = sumNumObj(okRes.map((r) => r.json.stats));
      if (merged.redis && merged.redis.enabled) {
        merged.redis = sumNumObj(okRes.map((r) => r.json.redis));
        merged.redis.connected = okRes.some((r) => r.json.redis && r.json.redis.connected);
      }
      if (Array.isArray(merged.collectors)) {
        const byUrl = new Map();
        for (const r of okRes) {
          for (const c of (Array.isArray(r.json.collectors) ? r.json.collectors : [])) {
            let acc = byUrl.get(c.url);
            if (!acc) { acc = { url: c.url, healthy: true, inFlight: 0, errors: 0, trips: 0 }; byUrl.set(c.url, acc); }
            if (!c.healthy) acc.healthy = false;
            acc.inFlight += Number(c.inFlight) || 0;
            acc.errors += Number(c.errors) || 0;
            acc.trips += Number(c.trips) || 0;
          }
        }
        merged.collectors = [...byUrl.values()];
      }
      if (merged.uistate && typeof merged.uistate === 'object') merged.uistate = sumNumObj(okRes.map((r) => r.json.uistate));
      merged.maxPar = pool.site.maxPar || okRes.reduce((acc, r) => acc + (Number(r.json.maxPar) || 0), 0);
      snaps.push(merged);
    }
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(renderPrometheusMetrics(snaps));
  }

  async function handleAdminState(req, res) {
    const pool = pickSitePool(req);
    const hdrs = {};
    if (req.headers['x-admin-secret']) hdrs['x-admin-secret'] = req.headers['x-admin-secret'];
    if (req.headers['x-collect-secret']) hdrs['x-collect-secret'] = req.headers['x-collect-secret'];
    if (req.headers['x-rbi-admin']) hdrs['x-rbi-admin'] = req.headers['x-rbi-admin'];
    if (req.headers.authorization) hdrs.authorization = req.headers.authorization;
    const results = await Promise.all(pool.workers.map((w) => fetchWorkerJson(w, '/rbi/admin/state', hdrs)));
    const first = results.find((r) => r.status === 200 && r.json);
    if (!first) {
      const deny = results.find((r) => r.status && r.status !== 502);
      res.writeHead((deny && deny.status) || 503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify((deny && deny.json) || { ok: false }));
    }
    const merged = JSON.parse(JSON.stringify(first.json));
    merged.cluster = {
      site: pool.site.id,
      sites: pools.map((p) => p.site.id),
      replicas: pool.workers.length,
      ready: results.filter((r) => r.status === 200 && r.json).length,
    };
    for (const k of ['sessions', 'running', 'queued']) {
      if (typeof merged[k] === 'number') merged[k] = results.reduce((acc, r) => acc + (r.json && typeof r.json[k] === 'number' ? r.json[k] : 0), 0);
    }
    const sumNumObj = (objs) => {
      const out = {};
      for (const o of objs) {
        if (!o || typeof o !== 'object') continue;
        for (const [k, v] of Object.entries(o)) {
          if (typeof v === 'number') out[k] = (out[k] || 0) + v;
          else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = sumNumObj([out[k], v]);
          else if (out[k] === undefined) out[k] = v;
        }
      }
      return out;
    };
    if (merged.stats && typeof merged.stats === 'object') {
      merged.stats = sumNumObj(results.map((r) => r.json && r.json.stats));
    }
    if (merged.redis && merged.redis.enabled) {
      merged.redis = sumNumObj(results.map((r) => r.json && r.json.redis));
      merged.redis.connected = results.some((r) => r.json && r.json.redis && r.json.redis.connected);
    }
    if (Array.isArray(merged.collectors)) {
      const byUrl = new Map();
      for (const r of results) {
        const cols = (r.json && Array.isArray(r.json.collectors)) ? r.json.collectors : [];
        for (const c of cols) {
          let acc = byUrl.get(c.url);
          if (!acc) { acc = { url: c.url, healthy: true, state: 'closed', inFlight: 0, completed: 0, errors: 0, trips: 0, openRemainingMs: 0 }; byUrl.set(c.url, acc); }
          if (!c.healthy) { acc.healthy = false; acc.state = 'open'; }
          acc.inFlight += Number(c.inFlight) || 0;
          acc.completed += Number(c.completed) || 0;
          acc.errors += Number(c.errors) || 0;
          acc.trips += Number(c.trips) || 0;
          acc.openRemainingMs = Math.max(acc.openRemainingMs, Number(c.openRemainingMs) || 0);
        }
      }
      merged.collectors = [...byUrl.values()];
    }
    if (merged.uistate && typeof merged.uistate === 'object') merged.uistate = sumNumObj(results.map((r) => r.json && r.json.uistate));
    if (pool.site.maxPar) merged.maxPar = pool.site.maxPar;
    if (merged.shapes && typeof merged.shapes === 'object') {
      const sList = results.map((r) => r.json && r.json.shapes).filter(Boolean);
      const sumFields = ['filled', 'fillCalls', 'fillFetch', 'fillBind', 'fillDoc', 'built', 'rejected', 'precollected', 'dropped', 'go', 'goHit'];
      let totalFillMs = 0, totalFilled = 0;
      for (const f of sumFields) {
        if (sList.some((s) => typeof s[f] === 'number')) {
          merged.shapes[f] = sList.reduce((acc, s) => acc + (Number(s[f]) || 0), 0);
        }
      }
      for (const s of sList) {
        if (typeof s.filled === 'number' && s.filled > 0 && typeof s.avgFillMs === 'number') {
          totalFilled += s.filled;
          totalFillMs += s.filled * s.avgFillMs;
        }
      }
      if (totalFilled > 0) merged.shapes.avgFillMs = Math.round(totalFillMs / totalFilled);
    }
    const mergedCounters = {};
    for (const r of results) {
      if (r.json && r.json.counters && typeof r.json.counters === 'object') {
        for (const [ck, cv] of Object.entries(r.json.counters)) {
          mergedCounters[ck] = (mergedCounters[ck] || 0) + (Number(cv) || 0);
        }
      }
    }
    merged.counters = mergedCounters;
    if (merged.observation && typeof merged.observation === 'object') {
      const oList = results.map((r) => r.json && r.json.observation).filter(Boolean);
      merged.observation.drifts = oList.reduce((a, x) => a + (Number(x.drifts) || 0), 0);
      merged.observation.apis = Math.max(...oList.map((x) => Number(x.apis) || 0), 0);
      merged.observation.pages = Math.max(...oList.map((x) => Number(x.pages) || 0), 0);
    }
    if (merged.heal && typeof merged.heal === 'object') {
      const hList = results.map((r) => r.json && r.json.heal).filter(Boolean);
      merged.heal.recovered = hList.reduce((a, x) => a + (Number(x.recovered) || 0), 0);
      const staleSet = new Set();
      for (const h of hList) for (const sp of (h.stalePages || [])) staleSet.add(sp);
      merged.heal.stalePages = [...staleSet];
      if (staleSet.size > 0) merged.heal.state = 'healing';
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(merged));
  }

  async function handleAdminBroadcast(req, res) {
    const pool = pickSitePool(req);
    const body = await readBody(req, 1024 * 1024).catch(() => Buffer.alloc(0));
    const hdrs = { 'content-type': req.headers['content-type'] || 'application/json' };
    if (req.headers['x-admin-secret']) hdrs['x-admin-secret'] = req.headers['x-admin-secret'];
    if (req.headers['x-collect-secret']) hdrs['x-collect-secret'] = req.headers['x-collect-secret'];
    if (req.headers['x-rbi-admin']) hdrs['x-rbi-admin'] = req.headers['x-rbi-admin'];
    if (req.headers.authorization) hdrs.authorization = req.headers.authorization;
    const results = await Promise.all(pool.workers.map((w) => fetchWorkerJson(w, req.url, hdrs, req.method, body)));
    const first = results.find((r) => r.status === 200) || results[0];
    res.writeHead((first && first.status) || 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify((first && first.json) || { ok: false }));
  }


  const clusterAdminSecret = String(env.RBI_ADMIN_SECRET || env.RBI_COLLECT_SECRET || '');
  function checkClusterAdmin(req, res) {
    const given = String(req.headers['x-admin-secret'] || req.headers['x-collect-secret'] || '');
    if (!clusterAdminSecret || !given || given !== clusterAdminSecret) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, msg: 'forbidden' }));
      return false;
    }
    return true;
  }

  function listSitesPayload() {
    return pools.filter((p) => !p.removed).map((p) => ({
      id: p.site.id,
      idx: p.site.idx,
      hosts: p.site.hosts,
      origin: p.site.env.RBI_ORIGIN || '',
      uxMode: p.site.env.RBI_UX_MODE || '',
      replicas: p.workers.length,
      ready: p.workers.filter((w) => w.ready).length,
      maxPar: p.site.maxPar || Number(p.site.env && p.site.env.RBI_MAX_PAR) || undefined,
    }));
  }

  async function handleAdminSites(req, res, pathname) {
    if (!checkClusterAdmin(req, res)) return;
    if (req.method === 'GET' && pathname === '/rbi/admin/sites') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, sites: listSitesPayload() }));
    }
    if (req.method === 'POST' && pathname === '/rbi/admin/sites') {
      let body;
      try { body = JSON.parse((await readBody(req, 65536)).toString('utf8') || '{}'); }
      catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: false, msg: 'invalid json' })); }
      const id = String(body.id || '').trim().replace(/[^a-zA-Z0-9._-]/g, '');
      const origin = String(body.origin || '').trim();
      const hosts = Array.isArray(body.hosts) ? body.hosts.map(parseHost).filter(Boolean) : [];
      if (!id || !/^https?:\/\/\S+$/i.test(origin) || !hosts.length) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, msg: 'id, origin (http/https), and non-empty hosts[] are required' }));
      }
      // If a live pool with the same id exists, stop it cleanly first before replacing
      const existing = pools.find((p) => !p.removed && p.site.id === id);
      if (existing) {
        existing.removed = true;
        for (const h of existing.site.hosts) if (topo.hostMap.get(h) === existing.site.idx) topo.hostMap.delete(h);
        if (topo.hostMap.get(id.toLowerCase()) === existing.site.idx) topo.hostMap.delete(id.toLowerCase());
        for (const w of existing.workers) if (w.child && !w.child.killed) { try { w.child.stdout && w.child.stdout.destroy(); w.child.stderr && w.child.stderr.destroy(); w.child.kill('SIGKILL'); } catch (e) {} }
      }
      const idx = pools.length;
      const replicas = Math.max(1, Math.min(8, Number(body.replicas || 1) || 1));
      const stateDir = String(body.stateDir || path.join(os.tmpdir(), 'arche-site-' + id + '-' + idx));
      try { fs.mkdirSync(stateDir, { recursive: true }); } catch (e) {}
      const childEnv = Object.assign({}, env, body.env || {});
      delete childEnv.RBI_SITES_CONFIG;
      delete childEnv.RBI_REPLICAS;
      delete childEnv.RBI_SITE;
      childEnv.RBI_ORIGIN = origin;
      childEnv.RBI_STATE = stateDir;
      childEnv.RBI_UX_MODE = String(body.uxMode || 'universal');
      if (body.site) childEnv.RBI_SITE = String(body.site);
      else childEnv.RBI_ZEROCONF = '1';
      if (Array.isArray(body.apiOrigins) && body.apiOrigins.length) childEnv.RBI_API_ORIGINS = body.apiOrigins.join(',');
      if (Array.isArray(body.ssoOrigins) && body.ssoOrigins.length) childEnv.RBI_SSO_ORIGINS = body.ssoOrigins.join(',');
      if (body.collectUrls) childEnv.RBI_COLLECT_URLS = String(body.collectUrls);
      const defaultSiteQuota = Math.max(0, Number(env.RBI_SITE_MAX_PAR || 0) || 0);
      const reqMaxPar = Math.max(0, Number(body.maxPar !== undefined ? body.maxPar : defaultSiteQuota) || 0);
      const site = { id, idx, hosts, replicas, maxPar: reqMaxPar || undefined, env: childEnv };
      const pool = { site, workers: [], rr: 0, removed: false };
      const baseSlice = reqMaxPar > 0 ? Math.floor(reqMaxPar / replicas) : 0;
      const remSlice = reqMaxPar > 0 ? (reqMaxPar % replicas) : 0;
      for (let i = 0; i < replicas; i++) {
        const wQuota = reqMaxPar > 0 ? Math.max(1, baseSlice + (i < remSlice ? 1 : 0)) : undefined;
        const worker = { idx: i, port: nextPort++, prefix: `s${idx}w${i}-`, maxPar: wQuota, child: null, ready: false };
        pool.workers.push(worker);
        spawnWorker(pool, worker);
      }
      pools.push(pool);
      for (const h of hosts) topo.hostMap.set(h, idx);
      topo.hostMap.set(id.toLowerCase(), idx);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !pool.workers.some((w) => w.ready)) await new Promise((r) => setTimeout(r, 80));
      log(`hot-added site=${id} idx=${idx} hosts=${hosts.join(',')} origin=${origin} ready=${pool.workers.filter((w) => w.ready).length}/${replicas}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, site: listSitesPayload().find((s) => s.idx === idx), sites: listSitesPayload() }));
    }
    if (req.method === 'DELETE' && pathname.startsWith('/rbi/admin/sites/')) {
      const id = decodeURIComponent(pathname.slice('/rbi/admin/sites/'.length)).trim();
      const pool = pools.find((p) => !p.removed && p.site.id === id);
      if (!pool || pool.site.idx === topo.defaultSite) {
        res.writeHead(pool ? 400 : 404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, msg: pool ? 'cannot delete default site' : 'site not found' }));
      }
      pool.removed = true;
      for (const h of pool.site.hosts) if (topo.hostMap.get(h) === pool.site.idx) topo.hostMap.delete(h);
      if (topo.hostMap.get(id.toLowerCase()) === pool.site.idx) topo.hostMap.delete(id.toLowerCase());
      for (const w of pool.workers) if (w.child && !w.child.killed) { try { w.child.stdout && w.child.stdout.destroy(); w.child.stderr && w.child.stderr.destroy(); w.child.kill('SIGKILL'); } catch (e) {} }
      log(`hot-removed site=${id} idx=${pool.site.idx}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, removed: id, sites: listSitesPayload() }));
    }
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, msg: 'method not allowed' }));
  }

  const server = http.createServer(async (req, res) => {
    const pathname = String(req.url || '/').split('?')[0];
    if (req.method === 'GET' && pathname === '/healthz') return handleHealthz(req, res);
    if (pathname === '/rbi/admin/sites' || pathname.startsWith('/rbi/admin/sites/')) return handleAdminSites(req, res, pathname);
    if (req.method === 'GET' && pathname === '/metrics') return handleMetrics(req, res);
    if (req.method === 'GET' && pathname === '/rbi/admin/state') return handleAdminState(req, res);
    if (req.method === 'POST' && /^\/rbi\/admin\/(learn|per-person|share|forget|shell-check|observe)$/.test(pathname)) return handleAdminBroadcast(req, res);

    if (req.method === 'POST' && pathname === '/rbi/data') {
      let body;
      try { body = await readBody(req, 4 * 1024 * 1024); } catch (e) { res.writeHead(413); return res.end(); }
      const m = /"job"\s*:\s*"(s\d+w\d+-)/.exec(body.toString('utf8', 0, Math.min(body.length, 512)));
      const route = m ? parseRoutePrefix(m[1]) : null;
      const pool = (route && pools[route.siteIdx] && !pools[route.siteIdx].removed) ? pools[route.siteIdx] : pickSitePool(req);
      const worker = pickWorker(pool, route ? route.workerIdx : null);
      return proxyToWorker(worker, req, res, body);
    }

    const sid = parseSidCookie(req.headers.cookie);
    const route = parseRoutePrefix(sid);
    const pool = (route && pools[route.siteIdx] && !pools[route.siteIdx].removed) ? pools[route.siteIdx] : pickSitePool(req);
    const worker = pickWorker(pool, route ? route.workerIdx : null);
    return proxyToWorker(worker, req, res);
  });

  server.keepAliveTimeout = 120000;
  server.headersTimeout = 130000;
  server.requestTimeout = 120000;

  async function waitReady(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pools.every((p) => p.workers.every((w) => w.ready))) return true;
      await new Promise((r) => setTimeout(r, 80));
    }
    return pools.every((p) => p.workers.some((w) => w.ready));
  }

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: bind, backlog: 4096 }, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    await waitReady();
    const addr = server.address();
    if (!options.quiet) log(`listening on ${addr.address}:${addr.port} | sites=${pools.map((p) => `${p.site.id}x${p.workers.length}`).join(',')}`);
    return { port: addr.port, pools };
  }

  async function stop() {
    closing = true;
    try { server.closeAllConnections(); } catch (e) {}
    await new Promise((resolve) => { try { server.close(() => resolve()); } catch (e) { resolve(); } });
    for (const p of pools) {
      for (const w of p.workers) {
        if (w.child && !w.child.killed) { try { w.child.stdout && w.child.stdout.destroy(); w.child.stderr && w.child.stderr.destroy(); w.child.kill('SIGKILL'); } catch (e) {} }
      }
    }
  }

  return { start, stop, server, pools, waitReady };
}

if (require.main === module) {
  const cluster = createCluster();
  cluster.start().catch((e) => { console.error('[cluster] fatal:', e && e.message || e); process.exit(1); });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { cluster.stop().finally(() => process.exit(0)); });
  }
}

module.exports = { createCluster, loadTopology, parseRoutePrefix, parseSidCookie, parseHost };
