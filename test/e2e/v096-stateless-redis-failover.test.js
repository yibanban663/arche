'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseResp } = require('../../edge/lib/redis');
const { createCollectorService } = require('../../service/collector');

const SECRET = 'v096-secret-0123456789abcdef';
const ADMIN_SECRET = 'v096-admin-secret-0123456789';

function startMockRedis() {
  const kv = new Map();
  const subs = new Map();
  const encBulk = (s) => s === null ? '$-1\r\n' : '$' + Buffer.byteLength(s, 'utf8') + '\r\n' + s + '\r\n';
  const conns = new Set();
  const server = net.createServer((sock) => {
    conns.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => conns.delete(sock));
    let buf = Buffer.alloc(0);
    let db = 0;
    const keyOf = (k) => db + ':' + k;
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const p = parseResp(buf);
      buf = p.rest;
      for (const req of p.values) {
        if (!Array.isArray(req) || !req.length) continue;
        const cmd = String(req[0]).toUpperCase();
        if (cmd === 'SELECT') { db = Number(req[1]) || 0; sock.write('+OK\r\n'); }
        else if (cmd === 'PING') sock.write('+PONG\r\n');
        else if (cmd === 'GET') sock.write(encBulk(kv.has(keyOf(req[1])) ? kv.get(keyOf(req[1])) : null));
        else if (cmd === 'SET') { kv.set(keyOf(req[1]), String(req[2])); sock.write('+OK\r\n'); }
        else if (cmd === 'DEL') { sock.write(':' + (kv.delete(keyOf(req[1])) ? 1 : 0) + '\r\n'); }
        else if (cmd === 'SUBSCRIBE') {
          for (let i = 1; i < req.length; i++) {
            const ch = String(req[i]);
            if (!subs.has(ch)) subs.set(ch, new Set());
            subs.get(ch).add(sock);
            sock.write('*3\r\n$9\r\nsubscribe\r\n' + encBulk(ch) + ':1\r\n');
          }
        } else if (cmd === 'PUBLISH') {
          const ch = String(req[1]), msg = String(req[2]);
          const targets = subs.get(ch) || new Set();
          for (const ts of targets) if (!ts.destroyed) ts.write('*3\r\n$7\r\nmessage\r\n' + encBulk(ch) + encBulk(msg));
          sock.write(':' + targets.size + '\r\n');
        } else sock.write('+OK\r\n');
      }
    });
    sock.on('close', () => { for (const set of subs.values()) set.delete(sock); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ port: server.address().port, kv, close: () => new Promise((r) => { if (typeof conns !== 'undefined') { for (const c of conns) { try { c.destroy(); } catch (e) {} } } if (server.closeAllConnections) server.closeAllConnections(); server.close(r); }) });
  }));
}

function startOrigin() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const authed = String(req.headers.cookie || '').includes('app_sid=REAL_COOKIE_SECRET_96');
    if (u.pathname === '/api/login' && req.method === 'POST') {
      res.writeHead(302, { location: '/dashboard', 'set-cookie': 'app_sid=REAL_COOKIE_SECRET_96; Path=/; HttpOnly' });
      return res.end();
    }
    if (u.pathname === '/api/profile') {
      if (!authed) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"unauth"}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user: 'AliceStateless', plan: 'Enterprise' }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Stateless App</title></head><body>
      <h1>${u.pathname === '/login' ? 'Please Login' : 'Dashboard Ready'}</h1>
      <div id="who">loading</div>
      <script>
        if (location.pathname !== '/login') {
          fetch('/api/profile').then(r => r.ok ? r.json() : { error: 'unauth' }).then(d => {
            document.getElementById('who').textContent = d.user ? ('USER:' + d.user + ':' + d.plan) : 'UNAUTH';
          });
        }
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => { if (typeof conns !== 'undefined') { for (const c of conns) { try { c.destroy(); } catch (e) {} } } if (server.closeAllConnections) server.closeAllConnections(); server.close(r); }) });
  }));
}

async function startEdge(env) {
  const proc = spawn(process.execPath, [path.join(__dirname, '../../edge/edge.js')], { env: Object.assign({}, process.env, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d; });
  proc.stderr.on('data', (d) => { logs += d; });
  const url = 'http://127.0.0.1:' + env.RBI_PORT;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(url + '/healthz'); if (r.ok) return { url, proc, logs: () => logs, stop: () => { try { proc.kill('SIGKILL'); } catch (e) {} } }; } catch (e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try { proc.kill('SIGKILL'); } catch (e) {}
  throw new Error('edge failed to start: ' + logs);
}

test('v0.96.0 stateless Edge cluster: login on Edge-A -> kill Edge-A -> seamless authenticated session on Edge-B -> Pub/Sub logout evicts Edge-C', { timeout: 120000 }, async (t) => {
  const redis = await startMockRedis();
  t.after(() => redis.close());
  const origin = await startOrigin();
  t.after(() => origin.close());

  const basePort = 29600 + Math.floor(Math.random() * 300);
  const edgeAPort = basePort, edgeBPort = basePort + 1, edgeCPort = basePort + 2;
  const colAPort = basePort + 3, colBPort = basePort + 4;
  const redisUrl = `redis://127.0.0.1:${redis.port}/7`;
  const commonEnv = {
    RBI_ORIGIN: origin.url + '/',
    RBI_COLLECT_SECRET: SECRET,
    RBI_ADMIN_SECRET: ADMIN_SECRET,
    RBI_REDIS_URL: redisUrl,
    RBI_REDIS_PREFIX: 'v096test:',
    RBI_UX_MODE: 'universal',
    RBI_AUTOLEARN: '1',
    RBI_NO_SANDBOX: '1',
    RBI_SHAPES: '0',
    RBI_COOKIE_INSECURE: '1',
  };

  // Start Collector-A (bound to Edge-A) and Collector-B (bound to Edge-B/C)
  const makeCol = async (colPort, edgePort) => {
    const svc = createCollectorService({ originUrl: origin.url, secret: SECRET, edgeUrl: 'http://127.0.0.1:' + edgePort, maxConcurrent: 4, keepAliveMs: 15000, keepHotMs: 5000, quietMs: 120, pageWatch: true });
    const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    srv.on('upgrade', svc.handleUpgrade);
    await new Promise((r) => srv.listen(colPort, '127.0.0.1', r));
    return { close: async () => { await svc.close(); await new Promise((r) => srv.close(r)); } };
  };
  const colA = await makeCol(colAPort, edgeAPort);
  const colB = await makeCol(colBPort, edgeBPort);
  t.after(async () => { await colA.close(); await colB.close(); });

  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-edgeA-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-edgeB-'));
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-edgeC-'));
  t.after(() => { for (const d of [dirA, dirB, dirC]) fs.rmSync(d, { recursive: true, force: true }); });

  const edgeA = await startEdge(Object.assign({}, commonEnv, { RBI_PORT: String(edgeAPort), RBI_STATE_DIR: dirA, RBI_COLLECT_URL: `ws://127.0.0.1:${colAPort}/ws` }));
  const edgeB = await startEdge(Object.assign({}, commonEnv, { RBI_PORT: String(edgeBPort), RBI_STATE_DIR: dirB, RBI_COLLECT_URL: `ws://127.0.0.1:${colBPort}/ws` }));
  t.after(() => { edgeA.stop(); edgeB.stop(); });

  // 1. Login ONLY on Edge-A!
  const loginRes = await fetch(edgeA.url + '/rbi/proxy-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/api/login', method: 'POST', body: '{}' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const mSid = setCookie.match(/rbi_sid=([^;]+)/);
  assert.ok(mSid, 'Edge-A issued rbi_sid');
  const sid = mSid[1];
  assert.ok(!setCookie.includes('REAL_COOKIE_SECRET_96'), 'origin cookie never sent to visitor');

  // Verify Redis stored the session encrypted with ZERO plaintext cookie!
  const redisBlob = redis.kv.get('7:v096test:sess:' + sid);
  assert.ok(redisBlob && redisBlob.startsWith('enc1.'), 'session stored AES-256-GCM encrypted in Redis');
  assert.ok(!redisBlob.includes('REAL_COOKIE_SECRET_96'), 'ZERO plaintext origin cookie in Redis');

  // 2. HARD KILL Edge-A (simulating node crash / rolling restart!)
  edgeA.stop();
  await new Promise((r) => setTimeout(r, 150));

  // 3. Send visitor's rbi_sid directly to Edge-B (completely separate process + separate disk dir!)
  const pageB = await fetch(edgeB.url + '/rbi/page?path=%2Fdashboard', { headers: { cookie: 'rbi_sid=' + sid } });
  assert.equal(pageB.status, 200, 'Edge-B seamlessly serves authenticated user after Edge-A crashed!');
  const bodyB = await pageB.json();
  const htmlB = String(bodyB.html || '');
  assert.ok(htmlB.includes('USER:AliceStateless:Enterprise'), 'Edge-B decrypted origin cookie from Redis and fetched user data: ' + htmlB.slice(0, 300));
  assert.ok(!htmlB.includes('REAL_COOKIE_SECRET_96'), '0 origin cookie leak in HTML');

  // Verify Edge-B redis stats report sessHits >= 1
  const stB = await (await fetch(edgeB.url + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  assert.equal(stB.redis.enabled, true);
  assert.ok(stB.redis.sessHits >= 1, 'Edge-B hydrated session from Redis: ' + JSON.stringify(stB.redis));

  // 4. Start brand-new cold Edge-C -> hydrate session -> logout on Edge-B -> Pub/Sub MUST evict Edge-C immediately!
  const edgeC = await startEdge(Object.assign({}, commonEnv, { RBI_PORT: String(edgeCPort), RBI_STATE_DIR: dirC, RBI_COLLECT_URL: `ws://127.0.0.1:${colBPort}/ws` }));
  t.after(() => edgeC.stop());
  await new Promise((r) => setTimeout(r, 150));
  // Hydrate sid into Edge-C local memory via /rbi/download?path=/api/profile (proves Edge-C sends decrypted origin cookie!)
  const authCheckC = await fetch(edgeC.url + '/rbi/download?path=%2Fapi%2Fprofile', { headers: { cookie: 'rbi_sid=' + sid } });
  assert.equal(authCheckC.status, 200, 'Edge-C hydrated session from Redis and authorized /api/profile');
  const profC = await authCheckC.json();
  assert.equal(profC.user, 'AliceStateless');
  const stC1 = await (await fetch(edgeC.url + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  assert.equal(stC1.sessions, 1, 'Edge-C holds hydrated session in local cache');

  // Logout on Edge-B -> deletes Redis key AND broadcasts Pub/Sub logout to Edge-C!
  const leaveRes = await fetch(edgeB.url + '/rbi/leave', { method: 'POST', headers: { cookie: 'rbi_sid=' + sid } });
  assert.equal(leaveRes.status, 200);
  await new Promise((r) => setTimeout(r, 150));

  // Now Edge-C MUST have evicted the logged-out sid via Pub/Sub -> /api/profile returns 401 & sessions === 0!
  const stC2 = await (await fetch(edgeC.url + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  assert.equal(stC2.sessions, 0, 'Edge-C evicted session immediately via Redis Pub/Sub logout broadcast');
  const afterLeaveC = await fetch(edgeC.url + '/rbi/download?path=%2Fapi%2Fprofile', { headers: { cookie: 'rbi_sid=' + sid } });
  assert.equal(afterLeaveC.status, 401, 'After Pub/Sub logout eviction, Edge-C has no origin cookie -> 401');

  console.log('[v096 stateless failover]', JSON.stringify({ edgeBRedis: stB.redis, encryptedPrefix: redisBlob.slice(0, 12) }));
});
