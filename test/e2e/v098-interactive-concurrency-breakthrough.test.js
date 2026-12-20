'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer');
const { createCollectorService } = require('../../service/collector');

const SECRET = 'v098-secret-0123456789abcdef';
const ADMIN_SECRET = 'v098-admin-secret-0123456789';
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function freePort() {
  return new Promise((r) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
  });
}

function startOrigin() {
  let apiPings = 0;
  const conns = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/login' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const who = body.includes('bob') ? 'bob' : 'alice';
        res.writeHead(302, { location: '/app', 'set-cookie': 'app_sid=' + who + '; Path=/; HttpOnly' });
        res.end();
      });
      return;
    }
    if (u.pathname === '/logo.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(TINY_PNG);
    }
    if (u.pathname === '/api/ping') {
      apiPings++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, count: apiPings }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>v098 Concurrency App</title><style>
      body{margin:0;font-family:sans-serif;padding:16px}
      .modal{display:none;padding:10px;border:1px solid #333}
      .modal.open{display:block;background:#eef}
      .api-box{padding:6px;border:1px solid #999}
      .api-box.lit{background:#efe}
    </style></head><body>
      <img id="brand-img" src="/logo.png" width="16" height="16" alt="logo">

      <!-- Layer 3B: W3C standard pure-UI controls (0ms local offload, 0 /rbi/act requests) -->
      <details id="faq-box"><summary id="faq-sum">Toggle FAQ</summary><div id="faq-body">FAQ Answer</div></details>

      <div role="tablist">
        <button id="t-a" role="tab" aria-selected="true" aria-controls="p-a" type="button">Tab A</button>
        <button id="t-b" role="tab" aria-selected="false" aria-controls="p-b" type="button">Tab B</button>
      </div>
      <div id="p-a" role="tabpanel">Panel A Content</div>
      <div id="p-b" role="tabpanel" hidden>Panel B Content</div>

      <button id="btn-drawer" type="button" aria-expanded="false" aria-controls="drawer-1">Drawer</button>
      <div id="drawer-1" hidden>Drawer Body</div>

      <!-- Layer 3A: Custom JS modal toggle (NO aria-controls -> hits server first 2 clicks, then learned by Edge uistate!) -->
      <button id="btn-custom-modal" type="button">Custom Modal</button>
      <div id="custom-modal" class="modal">Custom Modal Static Content</div>

      <!-- Safety negative test: triggers fetch('/api/ping') -> MUST NOT be learned by uistate -->
      <button id="btn-api-toggle" type="button">API Toggle</button>
      <div id="api-box" class="api-box">API Static</div>

      <!-- Layer 2: Tier-3 Dehydration & Rehydration form state (password strictly excluded) -->
      <form id="draft-form">
        <input id="draft-note" name="draft_note" type="text" value="">
        <input id="secret-pass" name="secret_pass" type="password" value="">
        <button id="btn-sync-draft" type="button">Sync Draft</button>
        <button id="btn-read-draft" type="button">Read Draft</button>
      </form>
      <div id="draft-echo">empty</div>
      <div id="pass-echo">unset</div>

      <script>
        var modal = document.getElementById('custom-modal');
        document.getElementById('btn-custom-modal').addEventListener('click', function () {
          modal.classList.toggle('open');
        });
        var apiBox = document.getElementById('api-box');
        document.getElementById('btn-api-toggle').addEventListener('click', function () {
          fetch('/api/ping').then(function (r) { return r.json(); }).then(function () {
            apiBox.classList.toggle('lit');
          });
        });
        document.getElementById('btn-sync-draft').addEventListener('click', function () {
          document.getElementById('draft-echo').textContent = 'SYNCED:' + document.getElementById('draft-note').value;
        });
        document.getElementById('btn-read-draft').addEventListener('click', function () {
          var noteVal = document.getElementById('draft-note').value;
          var passVal = document.getElementById('secret-pass').value;
          document.getElementById('draft-echo').textContent = 'RESTORED:' + noteVal;
          document.getElementById('pass-echo').textContent = 'PASS_LEN:' + passVal.length;
        });
      </script>
    </body></html>`);
  });
  server.on('connection', (s) => { conns.add(s); s.on('close', () => conns.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: 'http://127.0.0.1:' + server.address().port,
      apiPings: () => apiPings,
      close: () => new Promise((r) => {
        for (const c of conns) { try { c.destroy(); } catch (e) {} }
        if (server.closeAllConnections) server.closeAllConnections();
        server.close(r);
      }),
    });
  }));
}

async function startEdge(env) {
  const proc = spawn(process.execPath, [path.join(__dirname, '../../edge/edge.js')], {
    env: Object.assign({}, process.env, env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d; });
  proc.stderr.on('data', (d) => { logs += d; });
  const url = 'http://127.0.0.1:' + env.RBI_PORT;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try { const r = await fetch(url + '/healthz'); if (r.ok) return { url, proc, logs: () => logs, stop: () => { try { proc.kill('SIGTERM'); } catch (e) {} } }; } catch (e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try { proc.kill('SIGKILL'); } catch (e) {}
  throw new Error('edge failed to start: ' + logs);
}

async function getAdminState(edgeUrl) {
  const r = await fetch(edgeUrl + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } });
  assert.equal(r.status, 200);
  return r.json();
}

test('v0.98.0 real browser: W3C LOCAL_UI 0-req offload + Edge uistate learned 0-Chromium replay + Tier-3 dehydrate/rehydrate (0 password leak) + leanMedia & Prometheus metrics', { timeout: 120000 }, async (t) => {
  const origin = await startOrigin();
  t.after(() => origin.close());

  const edgePort = await freePort();
  const colPort = await freePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v098-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const colSvc = createCollectorService({
    originUrl: origin.url,
    secret: SECRET,
    edgeUrl: 'http://127.0.0.1:' + edgePort,
    maxConcurrent: 6,
    keepAliveMs: 30000,
    keepAliveMax: 1, // Force eviction when Bob visits so Alice tests Tier-3 checkpoint rehydration!
    keepHotMs: 5000,
    leanMedia: true,
    v8MaxOldSpaceMb: 192,
    quietMs: 120,
    quietLocalMs: 40,
    earlyHoldMs: 30,
    pageWatch: true,
    thawVisible: true,
    thawQuiet: true,
    keepWait: true,
    keptJobFirst: true,
    skelFast: true,
  });
  const colServer = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  colServer.on('upgrade', colSvc.handleUpgrade);
  await new Promise((r) => colServer.listen(colPort, '127.0.0.1', r));
  t.after(async () => { await colSvc.close(); await new Promise((r) => colServer.close(r)); });

  const edge = await startEdge({
    RBI_PORT: String(edgePort),
    RBI_ORIGIN: origin.url + '/',
    RBI_COLLECT_URL: 'ws://127.0.0.1:' + colPort + '/ws',
    RBI_COLLECT_SECRET: SECRET,
    RBI_ADMIN_SECRET: ADMIN_SECRET,
    RBI_STATE_DIR: stateDir,
    RBI_UX_MODE: 'universal',
    RBI_NO_SANDBOX: '1',
    RBI_SHAPES: '0',
    RBI_COOKIE_INSECURE: '1',
    RBI_KEEP_MAX: '1',
  });
  t.after(() => edge.stop());

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  let actRequests = 0;
  page.on('request', (r) => { if (r.url().includes('/rbi/act')) actRequests++; });

  // Login Alice
  const loginA = await fetch(edge.url + '/rbi/proxy-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/api/login', method: 'POST', body: 'user=alice' }),
  });
  const mSidA = (loginA.headers.get('set-cookie') || '').match(/rbi_sid=([^;]+)/);
  assert.ok(mSidA, 'Alice session cookie expected');
  await page.setCookie({ name: 'rbi_sid', value: mSidA[1], url: edge.url });

  await page.goto(edge.url + '/app', { waitUntil: 'networkidle2', timeout: 30000 });

  // 1. Verify leanMedia did not break visitor image loading via Edge proxy
  const imgOk = await page.evaluate(() => {
    const img = document.getElementById('brand-img');
    return !!(img && img.complete && img.naturalWidth > 0);
  });
  assert.equal(imgOk, true, 'visitor browser must still load images cleanly even with leanMedia=1 on Collector');

  // 2. Layer 3B: W3C LOCAL_UI zero-request offload (<details>, ARIA tabs, aria-expanded disclosure)
  const actBeforeLocal = actRequests;
  await page.click('#faq-sum');
  assert.equal(await page.evaluate(() => document.getElementById('faq-box').open), true);
  await page.click('#faq-sum');
  assert.equal(await page.evaluate(() => document.getElementById('faq-box').open), false);

  await page.click('#t-b');
  const tabState = await page.evaluate(() => ({
    aSel: document.getElementById('t-a').getAttribute('aria-selected'),
    bSel: document.getElementById('t-b').getAttribute('aria-selected'),
    pAHidden: document.getElementById('p-a').hidden,
    pBHidden: document.getElementById('p-b').hidden,
  }));
  assert.deepEqual(tabState, { aSel: 'false', bSel: 'true', pAHidden: true, pBHidden: false });

  await page.click('#btn-drawer');
  const drawerState = await page.evaluate(() => ({
    exp: document.getElementById('btn-drawer').getAttribute('aria-expanded'),
    hid: document.getElementById('drawer-1').hidden,
  }));
  assert.deepEqual(drawerState, { exp: 'true', hid: false });

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(actRequests, actBeforeLocal, 'W3C LOCAL_UI clicks must trigger ZERO /rbi/act network requests');
  const dbg = await page.evaluate(() => window.__rbiDebug && window.__rbiDebug());
  assert.ok(dbg && dbg.localUiHits >= 4, 'expected localUiHits >= 4, got ' + JSON.stringify(dbg));

  // 3. Layer 3A: Edge uistate learned Zero-Chromium pure-UI transitions
  // Click 1 (open) & Click 2 (close) go to Collector and teach Edge the reversible rule
  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => document.getElementById('custom-modal').classList.contains('open'), { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250)); // Let settled observe complete

  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => !document.getElementById('custom-modal').classList.contains('open'), { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250)); // Let reverse observe promote rule

  const stateAfterLearn = await getAdminState(edge.url);
  assert.ok(stateAfterLearn.uistate && stateAfterLearn.uistate.rules >= 1, 'expected uistate to learn reversible rule: ' + JSON.stringify(stateAfterLearn.uistate));
  const rendersBeforeUiHits = stateAfterLearn.stats.renders;

  // Clicks 3, 4, 5, 6 MUST be served in <15ms by Edge uistate with ZERO Collector renders!
  const tUi0 = Date.now();
  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => document.getElementById('custom-modal').classList.contains('open'), { timeout: 5000 });
  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => !document.getElementById('custom-modal').classList.contains('open'), { timeout: 5000 });
  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => document.getElementById('custom-modal').classList.contains('open'), { timeout: 5000 });
  await page.click('#btn-custom-modal');
  await page.waitForFunction(() => !document.getElementById('custom-modal').classList.contains('open'), { timeout: 5000 });
  const ui4Ms = Date.now() - tUi0;

  const stateAfterUiHits = await getAdminState(edge.url);
  assert.equal(stateAfterUiHits.stats.renders, rendersBeforeUiHits, '4 uistate clicks must consume ZERO Collector renders');
  assert.ok(stateAfterUiHits.stats.uiStateHits >= 4, 'expected uiStateHits >= 4, got ' + stateAfterUiHits.stats.uiStateHits);
  assert.ok(ui4Ms < 2000, '4 Edge uistate clicks should finish rapidly, took ' + ui4Ms + 'ms');

  // Safety check: API-calling button MUST NEVER be learned by uistate
  const pingsBefore = origin.apiPings();
  await page.click('#btn-api-toggle');
  await page.waitForFunction(() => document.getElementById('api-box').classList.contains('lit'), { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250));
  await page.click('#btn-api-toggle');
  await page.waitForFunction(() => !document.getElementById('api-box').classList.contains('lit'), { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250));
  await page.click('#btn-api-toggle');
  await page.waitForFunction(() => document.getElementById('api-box').classList.contains('lit'), { timeout: 10000 });
  assert.ok(origin.apiPings() >= pingsBefore + 3, 'API-backed toggle must always hit origin, never cached by uistate');

  // 4. Layer 2: Tier-3 Dehydration & Rehydration (with strict password exclusion)
  await page.type('#draft-note', 'Draft-9801-Saved');
  await page.type('#secret-pass', 'SuperSecretPwd98!');
  await page.click('#btn-sync-draft');
  await page.waitForFunction(() => document.getElementById('draft-echo').textContent === 'SYNCED:Draft-9801-Saved', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 250));

  const stateAfterSave = await getAdminState(edge.url);
  assert.ok(stateAfterSave.stats.dehydratedSaved >= 1, 'expected dehydratedSaved >= 1, got ' + stateAfterSave.stats.dehydratedSaved);

  // Login Bob & open /app -> evicts Alice's kept tab (keepAliveMax=1)!
  const loginB = await fetch(edge.url + '/rbi/proxy-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/api/login', method: 'POST', body: 'user=bob' }),
  });
  const mSidB = (loginB.headers.get('set-cookie') || '').match(/rbi_sid=([^;]+)/);
  assert.ok(mSidB, 'Bob session cookie expected');
  const bobRes = await fetch(edge.url + '/app', { headers: { cookie: 'rbi_sid=' + mSidB[1] } });
  assert.equal(bobRes.status, 200);

  // Reload Alice's page fresh (no local pending actions, kept tab was evicted!) then click Read Draft
  // Collector opens a fresh tab for Alice, restores Tier-3 checkpoint (#draft-note), and executes Read Draft!
  await page.goto(edge.url + '/app', { waitUntil: 'networkidle2', timeout: 30000 });
  await page.click('#btn-read-draft');
  await page.waitForFunction(() => document.getElementById('draft-echo').textContent.startsWith('RESTORED:'), { timeout: 10000 });

  const restored = await page.evaluate(() => ({
    draftEcho: document.getElementById('draft-echo').textContent,
    passEcho: document.getElementById('pass-echo').textContent,
  }));
  assert.equal(restored.draftEcho, 'RESTORED:Draft-9801-Saved', 'Tier-3 checkpoint must restore non-sensitive draft input after tab eviction');
  assert.equal(restored.passEcho, 'PASS_LEN:0', 'Tier-3 checkpoint must STRICTLY NEVER save or restore password fields');

  // 5. Verify Prometheus /metrics exports all v0.98.0 counters (wait for settled job after early frame)
  let metricsTxt = '';
  const mDeadline = Date.now() + 5000;
  while (Date.now() < mDeadline) {
    const metricsRes = await fetch(edge.url + '/metrics', { headers: { authorization: 'Bearer ' + ADMIN_SECRET } });
    assert.equal(metricsRes.status, 200);
    metricsTxt = await metricsRes.text();
    if (/arche_dehydrated_restores_total\{[^}]*\} [1-9]\d*/.test(metricsTxt)) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.match(metricsTxt, /arche_uistate_hits_total\{[^}]*\} [4-9]\d*/);
  assert.match(metricsTxt, /arche_uistate_rules\{[^}]*\} [1-9]\d*/);
  assert.match(metricsTxt, /arche_dehydrated_restores_total\{[^}]*\} [1-9]\d*/);
  assert.match(metricsTxt, /arche_fast_fills_total\{[^}]*\} \d+/);
});
