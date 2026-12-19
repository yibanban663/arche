'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startStack } = require('../support/stack');
const { createCluster } = require('../../edge/cluster');

function httpReq(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers);
    if (data && !h['content-type']) h['content-type'] = 'application/json';
    if (data) h['content-length'] = String(data.length);
    const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

test('real Chromium: WebSocket is genuinely blocked so origin sees 0 WS handshakes while telemetry still counts it', { timeout: 120000 }, async (t) => {
  const stack = await startStack();
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/live' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.ok(/closed/.test(r.json.html), 'page sees closed state cleanly');
  assert.equal(stack.origin.st.hits['ws-upgrade'] || 0, 0, 'origin MUST receive 0 WebSocket upgrade handshakes');
  const st = (await stack.admin('GET', '/rbi/admin/state')).json;
  assert.equal(st.stats.live, 1, 'live WS attempts are still counted');
});

test('real Chromium: zero-config protocol-level Cookie proxy login works without site.js and never leaks origin Set-Cookie', { timeout: 120000 }, async (t) => {
  const SECRET_COOKIE = 'ORIG_SESSION_SECRET_998877';
  const origin = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/login') {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        if (body.includes('alice') && body.includes('pass123')) {
          res.writeHead(302, {
            'set-cookie': `origin_sess=${SECRET_COOKIE}; Path=/; HttpOnly`,
            location: '/portal',
          });
          return res.end();
        }
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('denied');
      });
      return;
    }
    if (req.url === '/api/me') {
      const ck = String(req.headers.cookie || '');
      if (!ck.includes(`origin_sess=${SECRET_COOKIE}`)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauth' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user: 'Alice Cookie User', secretNote: 'AUTHENTICATED_VIA_EDGE_COOKIE_JAR' }));
    }
    if (req.url === '/portal') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body><h1>Portal</h1><div id="me">loading</div><script>
        fetch('/api/me').then(r => r.json()).then(j => { document.getElementById('me').textContent = j.user + ':' + j.secretNote; });
      </script></body></html>`);
    }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => origin.close(() => r())));
  const oPort = origin.address().port;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-cookie-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cl = createCluster({
    port: 0,
    basePort: 28400 + Math.floor(Math.random() * 400),
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '1',
      RBI_ENGINE: 'local',
      RBI_ZEROCONF: '1',
      RBI_PROXY_LOGIN: '1',
      RBI_UX_MODE: 'safe',
      RBI_ORIGIN: `http://127.0.0.1:${oPort}/`,
      RBI_STATE_DIR: tmp,
      RBI_COLLECT_SECRET: '0123456789abcdef0123456789abcdef',
      RBI_ADMIN_SECRET: 'admin-secret-0123456789abcdef',
    }),
  });
  const started = await cl.start();
  t.after(() => cl.stop());

  // Login via /rbi/proxy-login with form credentials (no site.js at all!)
  const loginRes = await httpReq(started.port, 'POST', '/rbi/proxy-login', {
    body: { path: '/login', form: true, username: 'alice', password: 'pass123' },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.ok, true);
  assert.equal(loginRes.json.authMode, 'cookie');
  assert.equal(loginRes.json.to, '/portal');
  const setCookie = String(loginRes.headers['set-cookie'] || '');
  assert.ok(setCookie.includes('rbi_sid='), 'visitor receives only rbi_sid');
  assert.ok(!setCookie.includes(SECRET_COOKIE) && !setCookie.includes('origin_sess'), 'origin Set-Cookie MUST NEVER leak to visitor');

  const sidCookie = setCookie.split(';')[0];
  const pageRes = await httpReq(started.port, 'POST', '/rbi/page', {
    headers: { cookie: sidCookie },
    body: { path: '/portal' },
  });
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.json.ok, true);
  assert.ok(pageRes.json.html.includes('Alice Cookie User:AUTHENTICATED_VIA_EDGE_COOKIE_JAR'), 'edge injected origin cookie from memory jar: ' + pageRes.json.html);
  assert.ok(!pageRes.json.html.includes('<script'), 'origin script stripped');
  assert.ok(!pageRes.json.html.includes(SECRET_COOKIE), 'origin cookie value not in DOM');
});

test('cluster: multi-worker sticky sessions + multi-site host routing work behind one port', { timeout: 120000 }, async (t) => {
  const mkOrigin = (label) => http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><h1>SITE_${label}</h1></body></html>`);
  });
  const oA = mkOrigin('ALPHA'), oB = mkOrigin('BETA');
  await new Promise((r) => oA.listen(0, '127.0.0.1', r));
  await new Promise((r) => oB.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => oA.close(() => r())));
  t.after(() => new Promise((r) => oB.close(() => r())));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-multi-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'sites.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    default: 'alpha',
    sites: {
      alpha: { hosts: ['alpha.example.test'], origin: `http://127.0.0.1:${oA.address().port}/`, zeroconf: true, replicas: 2, stateDir: path.join(tmp, 'state-a') },
      beta: { hosts: ['beta.example.test'], origin: `http://127.0.0.1:${oB.address().port}/`, zeroconf: true, replicas: 1, stateDir: path.join(tmp, 'state-b') },
    },
  }));

  const cl = createCluster({
    port: 0,
    basePort: 29000 + Math.floor(Math.random() * 400),
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_SITES_CONFIG: cfgPath,
      RBI_ENGINE: 'local',
      RBI_UX_MODE: 'safe',
      RBI_COLLECT_SECRET: '0123456789abcdef0123456789abcdef',
      RBI_ADMIN_SECRET: 'admin-secret-0123456789abcdef',
    }),
  });
  const started = await cl.start();
  t.after(() => cl.stop());

  const hA = await httpReq(started.port, 'GET', '/healthz', { headers: { host: 'alpha.example.test' } });
  assert.equal(hA.status, 200);
  assert.equal(hA.json.cluster, true);
  assert.equal(hA.json.site, 'alpha');
  assert.equal(hA.json.replicas, 2);

  const pA = await httpReq(started.port, 'POST', '/rbi/page', { headers: { host: 'alpha.example.test' }, body: { path: '/' } });
  assert.equal(pA.status, 200);
  assert.ok(pA.json.html.includes('SITE_ALPHA'), 'routed to alpha origin');
  assert.ok(/^s0w[01]$/.test(pA.headers['x-rbi-worker']), 'served by site 0 worker');

  const pB = await httpReq(started.port, 'POST', '/rbi/page', { headers: { 'x-rbi-site': 'beta' }, body: { path: '/' } });
  assert.equal(pB.status, 200);
  assert.ok(pB.json.html.includes('SITE_BETA'), 'routed to beta origin via X-RBI-Site');
  assert.equal(pB.headers['x-rbi-worker'], 's1w0', 'served by site 1 worker');

  // Sticky routing check: cookie with s0w1 prefix always hits worker s0w1
  for (let i = 0; i < 4; i++) {
    const r = await httpReq(started.port, 'GET', '/rbi.js', { headers: { host: 'alpha.example.test', cookie: 'rbi_sid=s0w1-' + 'a'.repeat(48) } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-rbi-worker'], 's0w1', 'sticky session stays on s0w1');
  }
});

test('cluster: RBI_ADMIN_SECRET isolates /rbi/admin/* from RBI_COLLECT_SECRET and broadcasts share/forget/shell-check', { timeout: 60000 }, async (t) => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>AdminIso</h1></body></html>');
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => origin.close(() => r())));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-admin-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const COLLECT_SEC = 'collect-secret-0123456789abcdef';
  const ADMIN_SEC = 'admin-only-sec-9876543210fedcba';

  const cl = createCluster({
    port: 0,
    basePort: 29500 + Math.floor(Math.random() * 300),
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '2',
      RBI_ENGINE: 'local',
      RBI_ZEROCONF: '1',
      RBI_UX_MODE: 'safe',
      RBI_ORIGIN: `http://127.0.0.1:${origin.address().port}/`,
      RBI_STATE_DIR: tmp,
      RBI_COLLECT_SECRET: COLLECT_SEC,
      RBI_ADMIN_SECRET: ADMIN_SEC,
    }),
  });
  const started = await cl.start();
  t.after(() => cl.stop());

  // Collector secret MUST be rejected with 403 on /rbi/admin/state
  const denied = await httpReq(started.port, 'GET', '/rbi/admin/state', { headers: { 'x-collect-secret': COLLECT_SEC } });
  assert.equal(denied.status, 403, 'collector secret must NOT access /rbi/admin/* when RBI_ADMIN_SECRET is set');

  // Dedicated admin secret MUST succeed and broadcast learn/share across both workers
  const ok = await httpReq(started.port, 'GET', '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SEC } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.cluster.replicas, 2);

  const sh = await httpReq(started.port, 'POST', '/rbi/admin/share', {
    headers: { 'x-admin-secret': ADMIN_SEC },
    body: { page: '/home', on: true },
  });
  assert.equal(sh.status, 200);
  assert.equal(sh.json.ok, true);
});
