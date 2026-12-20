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

const SECRET = 'v095-secret-0123456789abcdef';
const ADMIN_SECRET = 'v095-admin-secret-0123456789';

function startOrigin() {
  let writeCount = 0;
  let iconCount = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/login' && req.method === 'POST') {
      res.writeHead(302, { location: '/desk', 'set-cookie': 'app_sid=v095-user; Path=/; HttpOnly' });
      return res.end();
    }
    if (u.pathname === '/api/writeoff' && req.method === 'POST') {
      writeCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, writeCount }));
    }
    if (u.pathname === '/api/icon-op' && req.method === 'POST') {
      iconCount++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, iconCount }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>v095 Blind Generality App</title><style>
      body{margin:0;font-family:sans-serif}
      /* Completely obfuscated CSS Modules class names - ZERO graph/viewport/react-flow keywords! */
      .c_9f8a{position:relative;width:680px;height:320px;overflow:hidden;border:1px solid #bbb;background:#fafafa}
      .x_7b2e{position:absolute;inset:0;transform-origin:0 0}
      .n_3d11{position:absolute;left:70px;top:60px;width:130px;padding:10px;border:1px solid #333;background:#fff;cursor:pointer}
      .m_portal{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;z-index:9999}
      .m_box{background:#fff;padding:16px;border-radius:6px;min-width:240px}
      .opt_row{padding:8px;border:1px solid #ddd;margin-top:6px;cursor:pointer}
    </style></head><body>
      <nav id="top-nav">
        <button id="nav-write" type="button">核销订单</button>
        <button id="nav-icon" type="button"><svg width="14" height="14"><circle cx="7" cy="7" r="5" fill="#333"/></svg></button>
        <button id="icon-fit" type="button"><svg width="14" height="14"><rect x="2" y="2" width="10" height="10" fill="none" stroke="#333"/></svg></button>
        <button id="btn-portal" type="button">打开筛选弹窗</button>
      </nav>
      <div id="status-bar">write=0|icon=0|node=none|filter=all</div>
      <div class="c_9f8a" id="obf-box">
        <div class="x_7b2e" id="obf-vp" style="transform: translate(15px, 25px) scale(1);">
          <div class="n_3d11" id="obf-node">盲测节点 N1</div>
        </div>
      </div>
      <script>
        var st = { w: 0, i: 0, n: 'none', f: 'all' };
        function renderBar() {
          document.getElementById('status-bar').textContent = 'write=' + st.w + '|icon=' + st.i + '|node=' + st.n + '|filter=' + st.f;
        }
        document.getElementById('nav-write').addEventListener('click', function () {
          fetch('/api/writeoff', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) { st.w = d.writeCount; renderBar(); });
        });
        document.getElementById('nav-icon').addEventListener('click', function () {
          fetch('/api/icon-op', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) { st.i = d.iconCount; renderBar(); });
        });
        document.getElementById('obf-node').addEventListener('click', function () {
          st.n = 'N1'; renderBar();
        });
        // Pure icon-only reset button (no text, no aria-label!) mutates viewport transform on server
        document.getElementById('icon-fit').addEventListener('click', function () {
          document.getElementById('obf-vp').style.transform = 'translate(0px, 0px) scale(1)';
          st.n = 'fit'; renderBar();
        });
        // AntD/ElementPlus-style Portal appended directly to document.body
        document.getElementById('btn-portal').addEventListener('click', function () {
          if (document.getElementById('portal-root')) return;
          var p = document.createElement('div');
          p.id = 'portal-root';
          p.className = 'm_portal';
          p.innerHTML = '<div class="m_box"><h3>筛选条件</h3><div class="opt_row" id="opt-high">仅高危漏洞</div></div>';
          document.body.appendChild(p);
          document.getElementById('opt-high').addEventListener('click', function () {
            st.f = 'high'; renderBar();
            p.remove();
          });
        });
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({ url: 'http://127.0.0.1:' + port, stats: () => ({ writeCount, iconCount }), close: () => new Promise((r) => server.close(r)) });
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
    try { const r = await fetch(url + '/healthz'); if (r.ok) return { url, proc, logs: () => logs, stop: () => { try { proc.kill('SIGTERM'); } catch (e) {} } }; } catch (e) {}
    await new Promise((r) => setTimeout(r, 100));
  }
  try { proc.kill('SIGKILL'); } catch (e) {}
  throw new Error('edge failed to start: ' + logs);
}

test('v0.95.0 zero-config universal blind test: obfuscated CSS viewport pan/zoom, icon-only reset via serverRaw diff, strict pointerdown write safety, and body-portal modal', { timeout: 120000 }, async (t) => {
  const origin = await startOrigin();
  t.after(() => origin.close());

  const edgePort = 29500 + Math.floor(Math.random() * 400);
  const colPort = edgePort + 1;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v095-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const colSvc = createCollectorService({
    originUrl: origin.url, secret: SECRET, edgeUrl: 'http://127.0.0.1:' + edgePort,
    maxConcurrent: 6, keepAliveMs: 30000, keepAliveMax: 6, keepHotMs: 8000,
    quietMs: 120, quietLongMs: 300, quietLocalMs: 45, earlyHoldMs: 30,
    pageWatch: true, thawVisible: true, thawQuiet: true, keepWait: true, keptJobFirst: true, skelFast: true,
  });
  const colServer = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  colServer.on('upgrade', colSvc.handleUpgrade);
  await new Promise((r) => colServer.listen(colPort, '127.0.0.1', r));
  t.after(async () => { await colSvc.close(); await new Promise((r) => colServer.close(r)); });

  const edge = await startEdge({
    RBI_PORT: String(edgePort), RBI_ORIGIN: origin.url + '/', RBI_COLLECT_URL: 'ws://127.0.0.1:' + colPort + '/ws',
    RBI_COLLECT_SECRET: SECRET, RBI_ADMIN_SECRET: ADMIN_SECRET, RBI_STATE_DIR: stateDir,
    RBI_UX_MODE: 'universal', RBI_NO_SANDBOX: '1', RBI_SHAPES: '0', RBI_COOKIE_INSECURE: '1',
  });
  t.after(() => edge.stop());

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  let actRequests = 0;
  page.on('request', (r) => { if (r.url().includes('/rbi/act')) actRequests++; });

  const loginRes = await fetch(edge.url + '/rbi/proxy-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/api/login', method: 'POST', body: '{}' }) });
  const mSid = (loginRes.headers.get('set-cookie') || '').match(/rbi_sid=([^;]+)/);
  assert.ok(mSid);
  await page.setCookie({ name: 'rbi_sid', value: mSid[1], url: edge.url });

  await page.goto(edge.url + '/desk', { waitUntil: 'networkidle2', timeout: 30000 });

  // 1. Obfuscated class names (.c_9f8a / .x_7b2e) -> structural 60fps local pan & wheel zoom with ZERO /rbi/act!
  const box = await (await page.$('#obf-box')).boundingBox();
  const act0 = actRequests;
  await page.mouse.move(box.x + 300, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 480, box.y + 220, { steps: 14 });
  await page.mouse.up();
  await page.mouse.wheel({ deltaY: -200 });
  await new Promise((r) => setTimeout(r, 150));

  const vp1 = await page.evaluate(() => ({ tf: document.querySelector('#obf-vp').style.transform, dbg: window.__rbiDebug() }));
  assert.equal(actRequests, act0, 'obfuscated CSS viewport pan & zoom MUST fire ZERO /rbi/act requests');
  assert.equal(vp1.dbg.localPans, 1, 'structural fallback detected obfuscated viewport pan');
  assert.ok(vp1.dbg.localZooms >= 1, 'structural fallback detected obfuscated viewport wheel zoom');

  // 2. Click custom div node inside obfuscated graph -> updates status AND preserves local pan/zoom!
  const nBox = await (await page.$('#obf-node')).boundingBox();
  await page.mouse.click(nBox.x + 15, nBox.y + 10);
  await page.waitForFunction(() => document.querySelector('#status-bar').textContent.includes('node=N1') && !window.__rbiDebug().busy, { timeout: 10000 });
  const tfAfterNode = await page.evaluate(() => document.querySelector('#obf-vp').style.transform);
  assert.equal(tfAfterNode, vp1.tf, 'obfuscated viewport local transform preserved across node click');

  // 3. Click PURE-ICON reset button (#icon-fit, ZERO text, ZERO aria-label!) -> serverRaw diff automatically adopts server layout!
  await page.click('#icon-fit');
  await page.waitForFunction(() => document.querySelector('#status-bar').textContent.includes('node=fit') && !window.__rbiDebug().busy, { timeout: 10000 });
  const tfAfterIconReset = await page.evaluate(() => document.querySelector('#obf-vp').style.transform);
  assert.ok(tfAfterIconReset.includes('translate(0px, 0px)'), 'icon-only reset button MUST clear local override via serverRaw diff, got: ' + tfAfterIconReset);

  // 4. Tightened pointerdown safety: unusual write verb ("核销订单") and icon-only button inside <nav> MUST NOT fire on pointerdown!
  for (const sel of ['#nav-write', '#nav-icon']) {
    const b = await (await page.$(sel)).boundingBox();
    const before = origin.stats();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await new Promise((r) => setTimeout(r, 120));
    const during = origin.stats();
    assert.deepEqual(during, before, sel + ' inside <nav> MUST NOT fire on pointerdown before mouseup!');
    await page.mouse.up();
    await page.waitForFunction(() => !window.__rbiDebug().busy, { timeout: 10000 });
  }
  await page.waitForFunction(() => document.querySelector('#status-bar').textContent.includes('write=1|icon=1'), { timeout: 10000 });

  // 5. Body-Portal modal (AntD/ElementPlus pattern): open modal at end of body, click custom div option inside portal, verify filter updates and modal closes!
  await page.click('#btn-portal');
  await page.waitForFunction(() => !!document.querySelector('#opt-high') && !window.__rbiDebug().busy, { timeout: 10000 });
  await page.click('#opt-high');
  await page.waitForFunction(() => !document.querySelector('#portal-root') && document.querySelector('#status-bar').textContent.includes('filter=high'), { timeout: 10000 });

  console.log('[v095 blind benchmark]', JSON.stringify({
    localPans: vp1.dbg.localPans,
    localZooms: vp1.dbg.localZooms,
    tfAfterIconReset,
    statusBar: await page.evaluate(() => document.querySelector('#status-bar').textContent),
  }));
});
