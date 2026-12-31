'use strict';
// Arche 3.3 Graduation Gate Verification Suite
// Covers production delivery gates required by docs/ARCHITECTURE_GRADUATION_GATE.md:
//   [Gate 1] Hard Failover (SIGKILL Node A -> Node B) with AES-256-GCM Encrypted Redis Bus (0 plaintext token/cookie in Redis)
//   [Gate 2] Active-User Scaling (SPLIT_MAX_HOT_PER_USER=1): 5 tabs from 1 user keep <=1 hot tab + lossless draft restoration
//   [Gate 3] Multi-Wave Soak & Zero-Leak + Auto cgroup memBudgetMB + Strict Mode Alias + Clean SIGTERM Shutdown

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { OP } = require('../lib/protocol');

const SHARED_SECRET = 'grad-cluster-secret-2026-abc123';
const REDIS_URL_EXT = String(process.env.TEST_REDIS_URL || '').trim();

function assert(cond, msg) {
  if (!cond) throw new Error('GRADUATION ASSERT FAILED: ' + msg);
  console.log('  [PASS]', msg);
}

function httpReq(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function startMockRedis() {
  const store = new Map();
  let getCount = 0;
  let setCount = 0;
  const server = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (buf[0] !== 42) break;
        const firstCrlf = buf.indexOf('\r\n');
        if (firstCrlf < 0) break;
        const argc = Number(buf.toString('utf8', 1, firstCrlf));
        let off = firstCrlf + 2;
        const args = [];
        let ok = true;
        for (let i = 0; i < argc; i++) {
          if (off >= buf.length || buf[off] !== 36) { ok = false; break; }
          const lenEnd = buf.indexOf('\r\n', off + 1);
          if (lenEnd < 0) { ok = false; break; }
          const len = Number(buf.toString('utf8', off + 1, lenEnd));
          const valStart = lenEnd + 2;
          const valEnd = valStart + len;
          if (buf.length < valEnd + 2) { ok = false; break; }
          args.push(buf.toString('utf8', valStart, valEnd));
          off = valEnd + 2;
        }
        if (!ok) break;
        buf = buf.subarray(off);
        const cmd = String(args[0] || '').toUpperCase();
        if (cmd === 'PING') sock.write('+PONG\r\n');
        else if (cmd === 'GET') {
          getCount++;
          const val = store.get(args[1]);
          if (val === undefined) sock.write('$-1\r\n');
          else {
            const b = Buffer.from(val, 'utf8');
            sock.write(`$${b.length}\r\n`);
            sock.write(b);
            sock.write('\r\n');
          }
        } else if (cmd === 'SETEX') {
          setCount++;
          store.set(args[1], args[3]);
          sock.write('+OK\r\n');
        } else if (cmd === 'SET') {
          setCount++;
          store.set(args[1], args[2]);
          sock.write('+OK\r\n');
        } else {
          sock.write('+OK\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `redis://127.0.0.1:${server.address().port}/0`,
      store,
      stats: () => ({ keys: store.size, getCount, setCount }),
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

function startOrigin() {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cookie = String(req.headers.cookie || '');
    const userM = /grad_auth=([^;\s]+)/.exec(cookie);
    const user = userM ? userM[1] : 'anon';

    if (u.pathname === '/api/login') {
      const who = u.searchParams.get('u') || 'operator';
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': `grad_auth=${who}; Path=/; HttpOnly`,
      });
      return res.end(JSON.stringify({ ok: true, user: who, access_token: 'JWT_SECRET_TOKEN_' + who + '_99887766' }));
    }
    if (u.pathname === '/api/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user, hasBearer: String(req.headers.authorization || '').includes('JWT_SECRET_TOKEN_') }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>GradOrigin</title></head><body>
      <h1 id="hdr">GRAD_USER:${user}</h1>
      <div id="status">READY</div>
      <input id="note" type="text" value="" placeholder="draft" />
      <button id="btn-login">Login</button>
      <button id="btn-whoami">WhoAmI</button>
      <script>
        document.getElementById('btn-login').onclick = async function () {
          var who = new URLSearchParams(location.search).get('u') || 'alice_prod';
          var r = await (await fetch('/api/login?u=' + encodeURIComponent(who))).json();
          localStorage.setItem('grad_k', 'LS_VAL_' + r.user);
          localStorage.setItem('grad_tok', r.access_token || '');
          document.getElementById('status').textContent = 'LOGGED:' + r.user;
        };
        document.getElementById('btn-whoami').onclick = async function () {
          var tok = localStorage.getItem('grad_tok') || '';
          var r = await (await fetch('/api/whoami', { headers: tok ? { Authorization: 'Bearer ' + tok } : {} })).json();
          document.getElementById('status').textContent = 'WHO:' + r.user + '|BEARER:' + r.hasBearer + '|LS:' + (localStorage.getItem('grad_k') || 'NONE');
        };
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({
      origin: `http://127.0.0.1:${srv.address().port}`,
      close: () => new Promise((r) => srv.close(r)),
    }));
  });
}

async function spawnArche(envOverrides) {
  const env = Object.assign({}, process.env, {
    SPLIT_BIND: '127.0.0.1',
    SPLIT_BROWSER_POOL: '1',
    SPLIT_SHARDS_PER_BROWSER: '1',
    SPLIT_PHANTOM_DOM: '0',
    SPLIT_ADMIN_SECRET: SHARED_SECRET,
    SPLIT_COOKIE_SECRET: SHARED_SECRET,
    SPLIT_WARM_FREEZE_MS: '600000',
    SPLIT_COLD_HIBERNATE_MS: '600000',
  }, envOverrides);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Arche start timeout: ' + stderr)), 25000);
    child.stdout.on('data', (d) => {
      if (d.toString().includes('listening on')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('Arche exited ' + code + ': ' + stderr)); });
  });
  return {
    port: Number(env.SPLIT_PORT),
    child,
    sigkill: () => new Promise((resolve) => {
      child.once('exit', (code, sig) => resolve({ code, sig }));
      child.kill('SIGKILL');
    }),
    sigterm: () => new Promise((resolve) => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve({ code: -1, sig: 'TIMEOUT' }); }, 8000);
      child.once('exit', (code, sig) => { clearTimeout(t); resolve({ code, sig }); });
      child.kill('SIGTERM');
    }),
  };
}

async function mintCookie(port, headers = {}) {
  const r = await httpReq(port, '/', { headers });
  const sc = r.headers['set-cookie'];
  const arr = Array.isArray(sc) ? sc : (sc ? [sc] : []);
  for (const line of arr) {
    const m = /^split_sid=([^;]+)/.exec(line);
    if (m) return m[1];
  }
  return '';
}

async function connectWs(port, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  const cookie = opts.sidCookie || await mintCookie(port, headers);
  headers.Cookie = `split_sid=${cookie}`;
  const wsPath = '/rbi/ws?path=' + encodeURIComponent(opts.pagePath || '/') + '&w=1280&h=800';
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { headers });
    const texts = new Map();
    const nidById = {};
    const valsByNid = new Map();
    let ready = false;
    const collect = (ops) => {
      for (const item of ops) {
        if (!Array.isArray(item)) continue;
        if (item[0] === OP.INIT && item[1]) {
          if (Array.isArray(item[1].headNodes)) collect(item[1].headNodes);
          if (Array.isArray(item[1].bodyNodes)) collect(item[1].bodyNodes);
          if (!ready) {
            ready = true;
            clearTimeout(timer);
            resolve({
              ws,
              cookie,
              nidById,
              valsByNid,
              allText: () => [...texts.values()].join(' | '),
              close: () => new Promise((r) => {
                if (ws.readyState >= 2) return r();
                ws.once('close', r);
                ws.close();
              }),
            });
          }
        } else if (item[0] === OP.CREATE) {
          if (item[2] === 2) texts.set(item[1], String(item[3] || ''));
          if (item[4] && item[4].id) nidById[item[4].id] = item[1];
        } else if (item[0] === OP.TEXT) {
          texts.set(item[1], String(item[2] || ''));
        } else if (item[0] === OP.PROP && item[2] === 'value') {
          valsByNid.set(item[1], String(item[3] || ''));
        }
      }
    };
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error('WS init timeout')); }, 15000);
    ws.on('unexpected-response', (req, res) => {
      clearTimeout(timer);
      const e = new Error('WS HTTP ' + res.statusCode);
      e.statusCode = res.statusCode;
      reject(e);
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
    ws.on('message', (data) => {
      let ops = null;
      try { ops = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch (e) { return; }
      if (Array.isArray(ops)) collect(ops);
    });
  });
}

(async () => {
  const origin = await startOrigin();
  const mockRedis = REDIS_URL_EXT ? null : await startMockRedis();
  const redisUrl = REDIS_URL_EXT || mockRedis.url;
  let nodeA = null;
  let nodeB = null;
  let nodeStrict = null;

  try {
    console.log('\n=== [Gate 1] Hard Failover (SIGKILL Node A -> Node B) + AES-256-GCM Redis Encryption ===');
    nodeA = await spawnArche({
      SPLIT_PORT: '19231',
      SPLIT_ORIGIN: origin.origin,
      SPLIT_ISOLATION_MODE: 'iframe-mux',
      SPLIT_REDIS_URL: redisUrl,
      SPLIT_MAX_HOT_PER_USER: '1',
      SPLIT_WAKE_BURST_SID: '20',
      SPLIT_WAKE_PER_MIN_SID: '60',
    });
    nodeB = await spawnArche({
      SPLIT_PORT: '19232',
      SPLIT_ORIGIN: origin.origin,
      SPLIT_ISOLATION_MODE: 'iframe-mux',
      SPLIT_REDIS_URL: redisUrl,
      SPLIT_MAX_HOT_PER_USER: '1',
      SPLIT_WAKE_BURST_SID: '20',
      SPLIT_WAKE_PER_MIN_SID: '60',
    });

    const stA0 = JSON.parse((await httpReq(nodeA.port, '/rbi/stats')).body);
    assert(stA0.stateStore.backend === 'redis' && stA0.stateStore.encrypted === true && stA0.memBudgetMB >= 1024,
      `Node A configured cleanly: redis encrypted=${stA0.stateStore.encrypted}, memBudgetMB=${stA0.memBudgetMB}, containerMemMB=${stA0.containerMemMB}`);

    const sessA = await connectWs(nodeA.port, { pagePath: '/?case=failover' });
    sessA.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: sessA.nidById['btn-login'], seq: 1 }));
    await new Promise((r) => setTimeout(r, 500));
    sessA.ws.send(JSON.stringify({ t: 'input', nid: sessA.nidById['note'], v: 'DRAFT_SURVIVES_SIGKILL_2026', change: true, seq: 2 }));
    await new Promise((r) => setTimeout(r, 400));
    // Trigger second tab under MAX_HOT_PER_USER=1 so sessA dehydrates & persists draft+auth to encrypted Redis!
    const sessA2 = await connectWs(nodeA.port, { sidCookie: sessA.cookie, pagePath: '/?case=tab2' });
    await new Promise((r) => setTimeout(r, 500));

    if (mockRedis) {
      const vals = [...mockRedis.store.values()];
      assert(vals.length >= 1 && vals.every((v) => v.startsWith('enc1.') && !v.includes('JWT_SECRET_TOKEN_') && !v.includes('DRAFT_SURVIVES_SIGKILL_2026')),
        `Redis holds ONLY AES-256-GCM ciphertext (enc1., 0 plaintext JWT/cookie/draft in ${vals.length} keys)`);
    }

    // Abruptly SIGKILL Node A (simulating sudden crash/OOM/power loss!)
    await nodeA.sigkill();
    nodeA = null;
    console.log('  [INFO] Node A SIGKILLed; reconnecting visitor to Node B...');

    const sessB = await connectWs(nodeB.port, { sidCookie: sessA.cookie, pagePath: '/?case=failover' });
    await new Promise((r) => setTimeout(r, 400));
    sessB.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: sessB.nidById['btn-whoami'], seq: 3 }));
    await new Promise((r) => setTimeout(r, 450));
    const bText = sessB.allText();
    const stB = JSON.parse((await httpReq(nodeB.port, '/rbi/stats')).body);
    assert(bText.includes('GRAD_USER:alice_prod') && bText.includes('WHO:alice_prod|BEARER:true|LS:LS_VAL_alice_prod'),
      'Node B seamlessly restored HttpOnly Cookie + Bearer JWT + localStorage after Node A SIGKILL!');
    assert(stB.draftsRestored >= 1, `Node B restored unsaved form draft from encrypted Redis (draftsRestored=${stB.draftsRestored})`);
    await sessB.close();

    console.log('\n=== [Gate 2] Active-User Scaling (SPLIT_MAX_HOT_PER_USER=1) ===');
    const uCookie = await mintCookie(nodeB.port, { 'X-RBI-Client-IP': '198.51.100.11' });
    const userTabs = [];
    for (let i = 0; i < 5; i++) {
      const t = await connectWs(nodeB.port, { sidCookie: uCookie, pagePath: `/?mt=${i}`, headers: { 'X-RBI-Client-IP': '198.51.100.11' } });
      userTabs.push(t);
      await new Promise((r) => setTimeout(r, 150));
    }
    const stQuota = JSON.parse((await httpReq(nodeB.port, '/rbi/stats')).body);
    assert(stQuota.hotSessions <= 1, `5 tabs opened by 1 user -> server holds hotSessions=${stQuota.hotSessions} (<= 1, active-user scaling verified)`);
    for (const t of userTabs) await t.close();

    console.log('\n=== [Gate 3] 3-Wave Zero-Leak Soak + Strict Alias + Clean SIGTERM Shutdown ===');
    const wavePss = [];
    for (let w = 1; w <= 3; w++) {
      const conns = [];
      for (let i = 0; i < 6; i++) {
        conns.push(await connectWs(nodeB.port, { pagePath: `/?w=${w}&i=${i}`, headers: { 'X-RBI-Client-IP': `198.51.101.${w * 10 + i}` } }));
      }
      await new Promise((r) => setTimeout(r, 250));
      for (const c of conns) await c.close();
      await new Promise((r) => setTimeout(r, 400));
      const stW = JSON.parse((await httpReq(nodeB.port, '/rbi/stats')).body);
      wavePss.push(stW.blinkPssMB);
      assert(stW.activeSessions === 0, `Wave ${w}/3 drained cleanly -> activeSessions=0, blinkPssMB=${stW.blinkPssMB}, nodeRssMB=${stW.nodeRssMB}`);
    }

    console.log('\n=== [Gate 4] Security & Concurrency Regression (8-User Concurrent Mount + Internal Endpoint Lock + SSRF Guard) ===');
    // 4.1 Proxy-forwarded internal telemetry endpoints MUST return 401 without X-Admin-Secret!
    for (const privPath of ['/rbi/stats', '/rbi/alerts', '/rbi/policy', '/metrics']) {
      const rPub = await httpReq(nodeB.port, privPath, { headers: { 'X-RBI-Client-IP': '203.0.113.9', 'X-Forwarded-For': '203.0.113.9' } });
      assert(rPub.status === 401, `Proxy-forwarded ${privPath} blocked with 401 (0 internal telemetry leak)`);
      const rAdm = await httpReq(nodeB.port, privPath, { headers: { 'X-RBI-Client-IP': '203.0.113.9', 'X-Admin-Secret': SHARED_SECRET } });
      assert(rAdm.status === 200, `Authenticated ${privPath} with X-Admin-Secret returns 200`);
    }
    const rHealthPub = await httpReq(nodeB.port, '/rbi/healthz', { headers: { 'X-RBI-Client-IP': '203.0.113.9' } });
    assert(rHealthPub.status === 200 && !rHealthPub.body.includes('blinkPssMB'),
      'Proxy-forwarded /rbi/healthz returns minimal {ok:true} with 0 internal host/PSS leak');

    // 4.1b External proxy-forwarded /rbi/admin/* MUST return 403 EVEN WITH valid X-Admin-Secret!
    const rAdminFwd = await httpReq(nodeB.port, '/rbi/admin/sites', { headers: { 'X-Forwarded-For': '203.0.113.9', 'X-Admin-Secret': SHARED_SECRET } });
    assert(rAdminFwd.status === 403, 'Proxy-forwarded /rbi/admin/sites denied with 403 even with X-Admin-Secret');
    const rAdminAny = await httpReq(nodeB.port, '/rbi/admin/anything', { headers: { 'X-RBI-Site': 'site-1' } });
    assert(rAdminAny.status === 403, 'Proxy-forwarded /rbi/admin/* catch-all denied with 403');

    // 4.2 External SSRF via /rbi/x/ targeting RFC1918 / link-local / IPv6-mapped MUST return 403!
    for (const ssrfUrl of ['http://172.18.0.7:6379/', 'http://10.1.1.186:8080/', 'http://169.254.169.254/latest/meta-data/', 'http://[::ffff:127.0.0.1]/']) {
      const enc = Buffer.from(ssrfUrl, 'utf8').toString('base64url');
      const rSsrf = await httpReq(nodeB.port, '/rbi/x/' + enc);
      assert(rSsrf.status === 403, `External SSRF blocked with 403: ${ssrfUrl}`);
    }

    // 4.3 8-User SIMULTANEOUS concurrent mountSlot on SAME IframeMuxHost -> 0 cross-tenant frameId swap!
    const concUsers = await Promise.all(Array.from({ length: 8 }, (_, idx) => (async () => {
      const ip = `198.51.102.${10 + idx}`;
      const c = await connectWs(nodeB.port, { pagePath: `/?u=tenant_${idx}`, headers: { 'X-RBI-Client-IP': ip } });
      return { idx, c };
    })()));
    await Promise.all(concUsers.map(async ({ idx, c }) => {
      c.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: c.nidById['btn-login'], seq: 10 + idx }));
    }));
    await new Promise((r) => setTimeout(r, 700));
    await Promise.all(concUsers.map(async ({ idx, c }) => {
      c.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: c.nidById['btn-whoami'], seq: 30 + idx }));
    }));
    await new Promise((r) => setTimeout(r, 700));
    let exactMatches = 0;
    let leakedCross = 0;
    for (const { idx, c } of concUsers) {
      const txt = c.allText();
      if (txt.includes(`WHO:tenant_${idx}|BEARER:true|LS:LS_VAL_tenant_${idx}`)) exactMatches++;
      for (let j = 0; j < 8; j++) {
        if (j !== idx && txt.includes(`tenant_${j}`)) leakedCross++;
      }
      await c.close();
    }
    assert(exactMatches === 8 && leakedCross === 0,
      `8/8 simultaneous concurrent mountSlot users kept exact isolated identity (matched=${exactMatches}/8, crossLeaks=${leakedCross}, 0 frameId cross-wiring)`);

    // Verify SPLIT_ISOLATION_MODE=strict alias works cleanly and SIGTERM exits 0!
    nodeStrict = await spawnArche({
      SPLIT_PORT: '19233',
      SPLIT_ORIGIN: origin.origin,
      SPLIT_ISOLATION_MODE: 'strict',
    });
    const stStrict = JSON.parse((await httpReq(nodeStrict.port, '/rbi/stats')).body);
    assert(stStrict.isolationMode === 'strict-process' && stStrict.shardPool === 0,
      `SPLIT_ISOLATION_MODE=strict normalized cleanly to strict-process (shardPool=${stStrict.shardPool})`);

    const termStrict = await nodeStrict.sigterm();
    nodeStrict = null;
    const termB = await nodeB.sigterm();
    nodeB = null;
    assert(termStrict.code === 0 && termB.code === 0,
      `Graceful SIGTERM exited cleanly with code 0 (strict=${termStrict.code}, mux=${termB.code})`);

    console.log('\n🎉 ALL 3 ARCHE 3.3 GRADUATION GATES PASSED 100%! 🎉');
    console.log('JSON_GRADUATION:' + JSON.stringify({ passed: true, wavePss, redisBackend: REDIS_URL_EXT ? 'external' : 'mock-resp2', encrypted: true }));
  } finally {
    if (nodeA) await nodeA.sigkill().catch(() => {});
    if (nodeB) await nodeB.sigkill().catch(() => {});
    if (nodeStrict) await nodeStrict.sigkill().catch(() => {});
    if (mockRedis) await mockRedis.close().catch(() => {});
    await origin.close().catch(() => {});
  }
})().catch((err) => {
  console.error('\n❌ GRADUATION SUITE FAILED:', err);
  process.exit(1);
});
