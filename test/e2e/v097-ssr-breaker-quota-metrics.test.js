'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCollectorService } = require('../../service/collector');
const { createCluster } = require('../../edge/cluster');

const SECRET = 'v097-secret-0123456789abcdef';
const ADMIN_SECRET = 'v097-admin-secret-0123456789';
const SSR_COOKIE = 'SSR_TOP_SECRET_COOKIE_97';

function freePort() {
  return new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

function startSsrOrigin() {
  const conns = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const authed = String(req.headers.cookie || '').includes('app_sid=' + SSR_COOKIE);
    if (u.pathname === '/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(302, {
          location: '/dashboard',
          'set-cookie': `app_sid=${SSR_COOKIE}; Path=/; HttpOnly`,
        });
        res.end();
      });
      return;
    }
    if (u.pathname === '/dashboard') {
      if (!authed) {
        res.writeHead(302, { location: '/login' });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>SSR Dashboard</title></head><body>
        <h1>SSR Portal Authenticated</h1>
        <div id="secret-order">ORDER-97001-CONFIDENTIAL</div>
        <div id="ck-leak"></div>
        <script>document.getElementById('ck-leak').textContent = 'DOC_CK:' + (document.cookie || 'EMPTY');</script>
      </body></html>`);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>SSR Login</title></head><body>
      <h1>Please Sign In</h1>
      <form method="POST" action="/login">
        <input name="user" value="alice" />
        <button id="submit-ssr" type="submit">Login</button>
      </form>
    </body></html>`);
  });
  server.on('connection', (s) => { conns.add(s); s.on('close', () => conns.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: 'http://127.0.0.1:' + server.address().port,
      close: () => new Promise((r) => { for (const c of conns) { try { c.destroy(); } catch (e) {} } if (server.closeAllConnections) server.closeAllConnections(); server.close(r); }),
    });
  }));
}

test('v0.97.0: traditional SSR Cookie site works zero-config with 0 Cookie leak + Collector circuit breaker skips dead node + Cluster site maxPar quota & Prometheus /metrics', { timeout: 120000 }, async (t) => {
  const origin = await startSsrOrigin();
  t.after(() => origin.close());

  const clusterPort = await freePort();
  const deadColPort = await freePort();
  const liveColPort = await freePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v097-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const colSvc = createCollectorService({
    originUrl: origin.url,
    secret: SECRET,
    edgeUrl: `http://127.0.0.1:${clusterPort}`,
    maxConcurrent: 6,
    keepAliveMs: 15000,
    keepHotMs: 5000,
    quietMs: 120,
    pageWatch: true,
  });
  const colSrv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  colSrv.on('upgrade', colSvc.handleUpgrade);
  await new Promise((r) => colSrv.listen(liveColPort, '127.0.0.1', r));
  t.after(async () => { await colSvc.close(); await new Promise((r) => colSrv.close(r)); });

  const deadUrl = `ws://127.0.0.1:${deadColPort}/ws`;
  const liveUrl = `ws://127.0.0.1:${liveColPort}/ws`;

  const cluster = createCluster({
    port: clusterPort,
    basePort: clusterPort + 50,
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_ORIGIN: origin.url + '/',
      RBI_COLLECT_SECRET: SECRET,
      RBI_ADMIN_SECRET: ADMIN_SECRET,
      RBI_COLLECT_URLS: `${deadUrl},${liveUrl}`,
      RBI_BREAKER_FAILS: '1',
      RBI_BREAKER_COOLDOWN_MS: '15000',
      RBI_REPLICAS: '1',
      RBI_MAX_PAR: '8',
      RBI_STATE_DIR: stateDir,
      RBI_UX_MODE: 'universal',
      RBI_SHAPES: '0',
      RBI_COOKIE_INSECURE: '1',
    }),
  });
  await cluster.start();
  t.after(() => cluster.stop());

  const base = `http://127.0.0.1:${clusterPort}`;

  // 1. Proxy-login to SSR origin (sets HttpOnly app_sid + 302 /dashboard)
  const loginRes = await fetch(base + '/rbi/proxy-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/login', method: 'POST', form: true, fields: { user: 'alice' } }),
  });
  assert.equal(loginRes.status, 200);
  const sc = loginRes.headers.get('set-cookie') || '';
  const mSid = sc.match(/rbi_sid=([^;]+)/);
  assert.ok(mSid, 'Edge issued rbi_sid');
  assert.ok(!sc.includes(SSR_COOKIE), 'origin SSR cookie NEVER leaks to visitor');
  const sid = mSid[1];

  // 2. Request SSR /dashboard (origin redirects to /login unless GET /dashboard carries app_sid Cookie!)
  const dashRes = await fetch(base + '/rbi/page?path=%2Fdashboard', { headers: { cookie: 'rbi_sid=' + sid } });
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.ok(String(dash.html).includes('ORDER-97001-CONFIDENTIAL'), 'SSR /dashboard rendered authenticated HTML via Edge proxyDoc: ' + String(dash.html).slice(0, 300));
  assert.ok(String(dash.html).includes('DOC_CK:EMPTY'), 'Collector Chromium has ZERO origin cookies in document.cookie!');
  assert.ok(!String(dash.html).includes(SSR_COOKIE), '0 origin cookie leak in output HTML');

  // 3. Zero-config anonymous HTML <form method="POST" action="/login"> submit promotes rbi_sid & lands on SSR /dashboard!
  const loginPage = await (await fetch(base + '/rbi/page?path=%2Flogin')).json();
  const btnM = String(loginPage.html).match(/id="submit-ssr"[^>]*data-xy-id="(\d+)"|data-xy-id="(\d+)"[^>]*id="submit-ssr"/);
  assert.ok(btnM, 'found SSR submit button data-xy-id');
  const btnId = Number(btnM[1] || btnM[2]);
  const formAct = await fetch(base + '/rbi/act', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ base: '/login', actions: [{ kind: 'click', id: btnId }] }),
  });
  assert.equal(formAct.status, 200);
  const formSc = formAct.headers.get('set-cookie') || '';
  assert.ok(formSc.includes('rbi_sid='), 'zero-config SSR HTML <form POST> promoted to rbi_sid');
  assert.ok(!formSc.includes(SSR_COOKIE), '0 SSR cookie leak on form submit');
  const formJson = await formAct.json();
  assert.ok(String(formJson.html).includes('ORDER-97001-CONFIDENTIAL'), 'SSR form POST -> 302 -> /dashboard rendered authenticated page!');

  // 4. Hot-add a 2nd tenant site with explicit maxPar=3 quota via /rbi/admin/sites
  const addSite = await fetch(base + '/rbi/admin/sites', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-secret': ADMIN_SECRET },
    body: JSON.stringify({ id: 'tenant-b', origin: origin.url + '/', hosts: ['tenant-b.local'], replicas: 1, maxPar: 3, collectUrls: liveUrl }),
  });
  assert.equal(addSite.status, 200);
  const sitesList = await (await fetch(base + '/rbi/admin/sites', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  const tb = sitesList.sites.find((s) => s.id === 'tenant-b');
  assert.equal(tb && tb.maxPar, 3, 'tenant-b quota maxPar=3 enforced and exposed');

  // 5. Verify Prometheus /metrics auth guard + valid 0.0.4 output
  const mUnauth = await fetch(base + '/metrics');
  assert.equal(mUnauth.status, 403, '/metrics requires admin secret by default');
  const mAuth = await fetch(base + '/metrics', { headers: { 'x-admin-secret': ADMIN_SECRET } });
  assert.equal(mAuth.status, 200);
  const promText = await mAuth.text();
  assert.ok(promText.includes('arche_edge_up 1'), 'has arche_edge_up');
  assert.ok(promText.includes('arche_site_max_par{site="tenant-b"} 3'), 'has tenant-b maxPar quota metric');
  assert.ok(promText.includes('arche_renders_total{site="default",status="ok"}'), 'has renders counter');
  assert.ok(promText.includes('arche_collector_healthy{site="default",collector="' + liveUrl + '"} 1'), 'has live collector healthy gauge');

  const st = await (await fetch(base + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  assert.ok(Array.isArray(st.collectors) && st.collectors.length === 2, 'admin state reports both collectors');
  console.log('[v097 e2e]', JSON.stringify({ collectors: st.collectors, tenantBMaxPar: tb.maxPar }));
});
