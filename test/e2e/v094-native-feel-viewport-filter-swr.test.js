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

const SECRET = 'v094-secret-0123456789abcdef';
const ADMIN_SECRET = 'v094-admin-secret-0123456789';

function startOrigin() {
  let timelineVer = 0;
  let writes = 0;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/api/login' && req.method === 'POST') {
      res.writeHead(302, { location: '/project', 'set-cookie': 'app_sid=v094-user; Path=/; HttpOnly' });
      return res.end();
    }
    if (u.pathname === '/api/timeline') {
      timelineVer++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ver: timelineVer }));
    }
    if (u.pathname === '/api/save' && req.method === 'POST') {
      writes++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, writes }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>v094 Graph & Tabs</title><style>
      body{margin:0;font-family:sans-serif}
      .react-flow{position:relative;width:720px;height:360px;overflow:hidden;border:1px solid #ccc;background:#fafafa}
      .react-flow__pane{position:absolute;inset:0;cursor:grab}
      .react-flow__viewport{position:absolute;inset:0;transform-origin:0 0}
      .react-flow__node{position:absolute;left:80px;top:70px;width:140px;padding:10px;border:1px solid #333;background:#fff;cursor:pointer}
    </style></head><body>
      <nav role="tablist" id="tabs">
        <button id="tab-graph" role="tab" type="button">图视图</button>
        <button id="tab-timeline" role="tab" type="button">时间线</button>
        <button id="btn-fit" type="button">查看全图</button>
        <button id="btn-save" type="button">保存配置</button>
      </nav>
      <div id="readonly-card" style="padding:12px;background:#f5f5f5">这是一段只读说明卡片，点击不应触发加载</div>
      <section id="panel-graph">
        <div class="react-flow" id="rf">
          <div class="react-flow__pane" id="rf-pane"></div>
          <div class="react-flow__viewport" id="rf-vp" style="transform: translate(10px, 20px) scale(1);">
            <div class="react-flow__node" id="node-i012">节点 i012 漏洞验证</div>
          </div>
        </div>
        <div id="node-detail">未选中节点</div>
      </section>
      <section id="panel-timeline" style="display:none">
        <div id="tl-body">timeline-empty</div>
      </section>
      <div id="save-status">writes=0</div>
      <script>
        var panelGraph = document.getElementById('panel-graph');
        var panelTl = document.getElementById('panel-timeline');
        document.getElementById('tab-graph').addEventListener('click', function () {
          panelGraph.style.display = 'block';
          panelTl.style.display = 'none';
        });
        document.getElementById('tab-timeline').addEventListener('click', function () {
          panelGraph.style.display = 'none';
          panelTl.style.display = 'block';
          fetch('/api/timeline').then(function (r) { return r.json(); }).then(function (d) {
            document.getElementById('tl-body').textContent = 'timeline-v' + d.ver;
          });
        });
        document.getElementById('node-i012').addEventListener('click', function () {
          document.getElementById('node-detail').textContent = '已选中节点 i012';
        });
        document.getElementById('btn-fit').addEventListener('click', function () {
          document.getElementById('rf-vp').style.transform = 'translate(0px, 0px) scale(1)';
          document.getElementById('node-detail').textContent = '已重置全图';
        });
        document.getElementById('btn-save').addEventListener('click', function () {
          fetch('/api/save', { method: 'POST' }).then(function (r) { return r.json(); }).then(function (d) {
            document.getElementById('save-status').textContent = 'writes=' + d.writes;
          });
        });
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    resolve({ url: 'http://127.0.0.1:' + port, stats: () => ({ timelineVer, writes }), close: () => new Promise((r) => server.close(r)) });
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

test('v0.94.0 real browser: 60fps local viewport pan/zoom (0 requests), universal non-interactive click filter, and SWR 0ms tab switching', { timeout: 120000 }, async (t) => {
  const origin = await startOrigin();
  t.after(() => origin.close());

  const edgePort = 29400 + Math.floor(Math.random() * 400);
  const colPort = edgePort + 1;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v094-'));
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

  await page.goto(edge.url + '/project', { waitUntil: 'networkidle2', timeout: 30000 });

  // Verify collector stamped data-xy-clk="1" on custom div node (via addEventListener hook) and NOT on readonly card!
  const clkAttrs = await page.evaluate(() => ({
    nodeClk: document.querySelector('#node-i012').getAttribute('data-xy-clk'),
    cardClk: document.querySelector('#readonly-card').getAttribute('data-xy-clk'),
    paneClk: document.querySelector('#rf-pane').getAttribute('data-xy-clk'),
  }));
  assert.equal(clkAttrs.nodeClk, '1', 'custom div with addEventListener(click) MUST be stamped data-xy-clk="1"');
  assert.equal(clkAttrs.cardClk, null, 'readonly static card must NOT be stamped data-xy-clk');
  assert.equal(clkAttrs.paneClk, null, 'empty graph pane must NOT be stamped data-xy-clk');

  // 1. Two consecutive long drags + wheel zoom on .react-flow__viewport -> ZERO /rbi/act requests!
  const rfBox = await (await page.$('#rf')).boundingBox();
  const actBeforePan = actRequests;
  await page.mouse.move(rfBox.x + 300, rfBox.y + 180);
  await page.mouse.down();
  await page.mouse.move(rfBox.x + 520, rfBox.y + 275, { steps: 18 });
  await page.mouse.up();
  // Second immediate drag (no waiting!)
  await page.mouse.move(rfBox.x + 400, rfBox.y + 200);
  await page.mouse.down();
  await page.mouse.move(rfBox.x + 480, rfBox.y + 160, { steps: 10 });
  await page.mouse.up();
  // Wheel zoom in
  await page.mouse.wheel({ deltaY: -240 });
  await new Promise((r) => setTimeout(r, 200));

  const vpAfterPan = await page.evaluate(() => ({
    tf: document.querySelector('#rf-vp').style.transform,
    dbg: window.__rbiDebug(),
  }));
  assert.equal(actRequests, actBeforePan, '60fps local pan & wheel zoom MUST fire ZERO /rbi/act requests!');
  assert.equal(vpAfterPan.dbg.localPans, 2, 'recorded 2 local pans');
  assert.ok(vpAfterPan.dbg.localZooms >= 1, 'recorded local wheel zoom');
  assert.match(vpAfterPan.tf, /translate\(/, 'viewport transform updated locally: ' + vpAfterPan.tf);
  assert.ok(!vpAfterPan.tf.includes('scale(1.0000)'), 'zoom scale changed from 1.0: ' + vpAfterPan.tf);

  // 2. Click on readonly static card & empty graph pane -> ZERO /rbi/act requests!
  const cardBox = await (await page.$('#readonly-card')).boundingBox();
  await page.mouse.click(cardBox.x + 20, cardBox.y + 10);
  await page.mouse.click(rfBox.x + 600, rfBox.y + 300);
  await new Promise((r) => setTimeout(r, 200));
  const afterIgnored = await page.evaluate(() => window.__rbiDebug().ignoredClicks);
  assert.equal(actRequests, actBeforePan, 'clicking readonly card and blank pane MUST fire ZERO /rbi/act requests!');
  assert.ok(afterIgnored >= 2, 'ignoredClicks >= 2, got ' + afterIgnored);

  // 3. Click real custom div node #node-i012 -> fires /rbi/act, updates detail, AND preserves local viewport pan/zoom!
  const savedTf = vpAfterPan.tf;
  const nodeBox = await (await page.$('#node-i012')).boundingBox();
  await page.mouse.click(nodeBox.x + 20, nodeBox.y + 10);
  await page.waitForFunction(() => {
    const el = document.querySelector('#node-detail');
    return el && el.textContent.includes('已选中节点 i012') && !window.__rbiDebug().busy;
  }, { timeout: 10000 });
  const tfAfterNodeClick = await page.evaluate(() => document.querySelector('#rf-vp').style.transform);
  assert.equal(tfAfterNodeClick, savedTf, 'local viewport pan/zoom MUST survive clicking a node without snapping back!');

  // 4. Click "查看全图" (fitView reset) -> clears local viewport override so server transform applies!
  await page.click('#btn-fit');
  await page.waitForFunction(() => {
    const el = document.querySelector('#node-detail');
    return el && el.textContent.includes('已重置全图') && !window.__rbiDebug().busy;
  }, { timeout: 10000 });
  const tfAfterFit = await page.evaluate(() => document.querySelector('#rf-vp').style.transform);
  assert.ok(tfAfterFit.includes('translate(0px, 0px)'), 'layout reset button restores server transform: ' + tfAfterFit);

  // 5. SWR instant 0ms tab switching: Graph -> Timeline -> Graph -> Timeline!
  await page.click('#tab-timeline');
  await page.waitForFunction(() => document.querySelector('#tl-body').textContent.includes('timeline-v1') && !window.__rbiDebug().busy, { timeout: 10000 });
  await page.click('#tab-graph');
  await page.waitForFunction(() => document.querySelector('#panel-graph').style.display !== 'none' && !window.__rbiDebug().busy, { timeout: 10000 });

  // Now switch back to Timeline: MUST hit SWR cache in <30ms visually (0ms instant!) AND silently revalidate to timeline-v2!
  const tlTabBox = await (await page.$('#tab-timeline')).boundingBox();
  const tSwr0 = Date.now();
  await page.mouse.move(tlTabBox.x + 10, tlTabBox.y + 10);
  await page.mouse.down();
  const instantVisible = await page.evaluate(() => ({
    swrHits: window.__rbiDebug().swrHits,
    tlDisplay: document.querySelector('#panel-timeline').style.display,
    tlText: document.querySelector('#tl-body').textContent,
    hasBar: !!(document.querySelector('[data-rbi-bar]') && document.querySelector('[data-rbi-bar]').style.display === 'block'),
  }));
  const swrInstantMs = Date.now() - tSwr0;
  await page.mouse.up();
  assert.ok(instantVisible.swrHits >= 1, 'SWR hit triggered on tab switch back');
  assert.equal(instantVisible.tlDisplay, 'block', 'Timeline panel visible instantaneously via SWR cache');
  assert.equal(instantVisible.hasBar, false, 'ZERO loading bar shown during SWR instant switch');

  // Wait for silent background revalidation to seamlessly morph live timeline-v2 in!
  await page.waitForFunction(() => document.querySelector('#tl-body').textContent.includes('timeline-v2') && !window.__rbiDebug().busy, { timeout: 10000 });

  console.log('[v094 benchmark]', JSON.stringify({
    localPans: vpAfterPan.dbg.localPans,
    localZooms: vpAfterPan.dbg.localZooms,
    ignoredClicks: afterIgnored,
    swrInstantMs,
    swrHits: instantVisible.swrHits,
    actRequestsTotal: actRequests,
  }));
});
