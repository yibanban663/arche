'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer');
const { createCollectorService } = require('../../service/collector');

const SECRET = 'v093-secret-0123456789abcdef';
const ADMIN_SECRET = 'v093-admin-secret-0123456789';

function startOrigin() {
  let deleteClicks = 0;
  let tabClicks = 0;
  let pollCalls = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/poll') {
      pollCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, pollCalls }));
    }
    if (u.pathname === '/api/delete' && req.method === 'POST') {
      deleteClicks++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, deleteClicks }));
    }
    if (u.pathname === '/api/tab') {
      tabClicks++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, tab: u.searchParams.get('name') || 'a', tabClicks }));
    }
    if (u.pathname === '/api/login' && req.method === 'POST') {
      res.writeHead(302, { 'location': '/home', 'set-cookie': 'app_sid=v093-user; Path=/; HttpOnly' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>v093 App</title></head><body>
      <nav id="topnav">
        <a id="nav-reports" href="/reports">报表中心</a>
        <button id="tab-local" role="tab" type="button">本地面板</button>
        <button id="tab-api" role="tab" type="button">接口面板</button>
        <button id="btn-delete" role="menuitem" type="button">删除记录</button>
      </nav>
      <main id="content">
        <h1 id="page-title">${u.pathname === '/reports' ? 'Reports Page' : 'Home Page'}</h1>
        <div id="local-panel" style="display:none">Local UI Panel Opened</div>
        <div id="api-result">none</div>
        <div id="del-result">0</div>
        <div id="poll-err">0</div>
        <div id="drag-canvas" class="react-flow__viewport" style="width:200px;height:120px;background:#eee">Canvas</div>
      </main>
      <script>
        var localOpen = false;
        document.getElementById('tab-local').addEventListener('click', function () {
          localOpen = !localOpen;
          document.getElementById('local-panel').style.display = localOpen ? 'block' : 'none';
          document.getElementById('local-panel').textContent = localOpen ? 'Local UI Panel Opened #' + Date.now() : 'closed';
        });
        document.getElementById('tab-api').addEventListener('click', function () {
          fetch('/api/tab?name=metrics').then(function (r) { return r.json(); }).then(function (d) {
            document.getElementById('api-result').textContent = 'tab:' + d.tab + ':' + d.tabClicks;
          });
        });
        document.getElementById('btn-delete').addEventListener('click', function () {
          fetch('/api/delete', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) {
            document.getElementById('del-result').textContent = String(d.deleteClicks);
          });
        });
        // Background timer poll every 1200ms to prove parked hot-keep NEVER triggers 403 toast!
        setInterval(function () {
          fetch('/api/poll').then(function (r) {
            if (!r.ok) document.getElementById('poll-err').textContent = String(Number(document.getElementById('poll-err').textContent) + 1);
          }).catch(function () {
            document.getElementById('poll-err').textContent = String(Number(document.getElementById('poll-err').textContent) + 1);
          });
        }, 1200);
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({
      url: 'http://127.0.0.1:' + port,
      stats: () => ({ deleteClicks, tabClicks, pollCalls }),
      close: () => new Promise((r) => server.close(r)),
    });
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
    try {
      const r = await fetch(url + '/healthz');
      if (r.ok) return { url, proc, logs: () => logs, stop: () => { try { proc.kill('SIGTERM'); } catch (e) {} } };
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try { proc.kill('SIGKILL'); } catch (e) {}
  throw new Error('edge failed to start: ' + logs);
}

test('v0.93.0 real browser: delayed freeze hot-reuse, mux WS pool, zero-RTT precheckSkip, fast local UI settle, and safe pointerdown early-fire', { timeout: 120000 }, async (t) => {
  const origin = await startOrigin();
  t.after(() => origin.close());

  const edgePort = 29300 + Math.floor(Math.random() * 500);
  const colPort = edgePort + 1;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v093-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const colSvc = createCollectorService({
    originUrl: origin.url,
    secret: SECRET,
    edgeUrl: 'http://127.0.0.1:' + edgePort,
    maxConcurrent: 6,
    keepAliveMs: 30000,
    keepAliveMax: 6,
    keepHotMs: 8000,
    quietMs: 120,
    quietLongMs: 300,
    quietLocalMs: 45,
    earlyHoldMs: 30,
    pageWatch: true,
    thawVisible: true,
    thawQuiet: true,
    keepWait: true,
    keptJobFirst: true,
    skelFast: true,
  });
  let wsUpgrades = 0;
  const colServer = http.createServer((req, res) => {
    if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(colSvc.stats())); return; }
    res.writeHead(404); res.end();
  });
  colServer.on('upgrade', (req, sock, head) => { wsUpgrades++; colSvc.handleUpgrade(req, sock, head); });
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
  });
  t.after(() => edge.stop());

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();

  // Login via /rbi/proxy-login to get an authenticated session
  const loginRes = await fetch(edge.url + '/rbi/proxy-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '/api/login', method: 'POST', body: '{}' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const mSid = setCookie.match(/rbi_sid=([^;]+)/);
  assert.ok(mSid, 'rbi_sid issued on login');
  await page.setCookie({ name: 'rbi_sid', value: mSid[1], url: edge.url });

  // 1. Open home page in real visitor browser
  const r1 = await page.goto(edge.url + '/home', { waitUntil: 'networkidle2', timeout: 30000 });
  assert.equal(r1.status(), 200);

  // 2. Real human mouse press (pointerdown -> 100ms hold -> mouseup) on read-only local UI tab
  const boxLocal = await (await page.$('#tab-local')).boundingBox();
  const tLocal0 = Date.now();
  await page.mouse.move(boxLocal.x + boxLocal.width / 2, boxLocal.y + boxLocal.height / 2);
  await page.mouse.down();
  // Verify pointerdown early-fire fired BEFORE mouseup!
  await new Promise((r) => setTimeout(r, 80));
  const afterDown = await page.evaluate(() => ({
    earlyClicks: window.__rbiDebug().earlyClicks,
    optActive: document.querySelector('#tab-local').getAttribute('data-rbi-opt-active'),
  }));
  await page.mouse.up();
  await page.waitForFunction(() => {
    const el = document.querySelector('#local-panel');
    return el && el.textContent.includes('Local UI Panel Opened') && !window.__rbiDebug().busy;
  }, { timeout: 5000 }).catch(async (e) => {
    console.log('DIAG EDGE LOGS:', edge.logs());
    console.log('DIAG COL STATS:', JSON.stringify(colSvc.stats()));
    console.log('DIAG PAGE:', JSON.stringify(await page.evaluate(() => ({ dbg: window.__rbiDebug && window.__rbiDebug(), panel: document.querySelector('#local-panel') && document.querySelector('#local-panel').outerHTML, note: document.querySelector('[data-rbi-note]') && document.querySelector('[data-rbi-note]').textContent }))));
    throw e;
  });
  const localClickMs = Date.now() - tLocal0;
  assert.ok(afterDown.earlyClicks >= 1, 'pointerdown early-fire triggered before mouseup');

  // 3. Wait 1.6s (so background setInterval(1200ms) fires while hot-parked!) then click API tab
  await new Promise((r) => setTimeout(r, 1600));
  const boxApi = await (await page.$('#tab-api')).boundingBox();
  const tApi0 = Date.now();
  await page.mouse.click(boxApi.x + boxApi.width / 2, boxApi.y + boxApi.height / 2);
  await page.waitForFunction(() => {
    const el = document.querySelector('#api-result');
    return el && el.textContent.includes('tab:metrics:') && !window.__rbiDebug().busy;
  }, { timeout: 10000 });
  const apiClickMs = Date.now() - tApi0;

  // Verify zero duplicate click (tabClicks === 1) AND zero parked 403 poll errors!
  assert.equal(origin.stats().tabClicks, 1, 'pointerdown + click deduplicated to exactly 1 origin click');
  const pollErrs = await page.evaluate(() => document.querySelector('#poll-err').textContent);
  assert.equal(pollErrs, '0', 'parked hot-keep page must NEVER cause stale 403 poll errors');

  // 4. Verify destructive button ("删除记录") does NOT early-fire on pointerdown (only on click!)
  const boxDel = await (await page.$('#btn-delete')).boundingBox();
  const earlyBeforeDel = await page.evaluate(() => window.__rbiDebug().earlyClicks);
  await page.mouse.move(boxDel.x + boxDel.width / 2, boxDel.y + boxDel.height / 2);
  await page.mouse.down();
  await new Promise((r) => setTimeout(r, 120));
  const earlyDuringDel = await page.evaluate(() => window.__rbiDebug().earlyClicks);
  assert.equal(earlyDuringDel, earlyBeforeDel, 'destructive button MUST NOT early-fire on pointerdown');
  assert.equal(origin.stats().deleteClicks, 0, 'origin delete API MUST NOT fire before mouseup');
  await page.mouse.up();
  await page.waitForFunction(() => {
    const el = document.querySelector('#del-result');
    return el && el.textContent === '1' && !window.__rbiDebug().busy;
  }, { timeout: 10000 });
  assert.equal(origin.stats().deleteClicks, 1, 'destructive button executes normally on full click');

  // 5. Inspect live stats: persistent WS pool (wsUpgrades === 1!), hotReused >= 2, precheckSkip >= 1!
  const colStats = colSvc.stats();
  const edgeState = await (await fetch(edge.url + '/rbi/admin/state', { headers: { 'x-admin-secret': ADMIN_SECRET } })).json();
  console.log('[v093 benchmark]', JSON.stringify({
    localClickMs, apiClickMs, wsUpgrades,
    hotReused: colStats.engine.hotReused,
    reused: colStats.engine.reused,
    precheckSkip: edgeState.stats.precheckSkip,
    precheckSkel: edgeState.stats.precheckSkel,
    timing: edgeState.stats.timing,
  }));
  assert.equal(wsUpgrades, 1, 'persistent multiplexed WS pool must reuse 1 WebSocket across all requests, got ' + wsUpgrades);
  assert.ok(colStats.engine.hotReused >= 2, 'delayed freeze hot-keep must reuse hot page without thaw, got ' + colStats.engine.hotReused);
  assert.ok((edgeState.stats.precheckSkip || 0) >= 1, 'zero-RTT precheckSkip must activate on unchanged kept real page, got ' + edgeState.stats.precheckSkip);
});
