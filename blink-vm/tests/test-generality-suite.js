'use strict';
// Arche 3.0 Phase 1 — 7-Technology Multi-Framework Generality Torture Suite
// Tests ZERO-site-specific compatibility across:
//   1. CSS-in-JS (CSSStyleSheet.insertRule — AntD v5 / MUI / Emotion)
//   2. Shadow DOM Web Component (attachShadow + internal button click)
//   3. Canvas2D drawing (replayed natively on visitor Chrome GPU)
//   4. Header-Only Image Stub (real PNG 320x180 -> naturalWidth===320 & img.onload fires in server Blink!)
//   5. Universal File Upload (<input type="file"> -> /split/upload -> CDP DOM.setFileInputFiles)
//   6. Origin Native WebSocket Live Push (origin WS -> Blink -> live DOM update on visitor, 0 origin WS from visitor!)
//   7. contenteditable Rich Text + Chinese IME input

const http = require('node:http');
const { WebSocketServer } = require('ws');
const puppeteer = require('puppeteer');
const { spawn } = require('node:child_process');
const path = require('node:path');

// Valid 320x180 PNG header (IHDR width=320, height=180)
function makeFakePng(w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const ihdrLen = Buffer.from([0, 0, 0, 13]);
  const ihdrType = Buffer.from('IHDR');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(w, 0);
  ihdrData.writeUInt32BE(h, 4);
  ihdrData[8] = 8; ihdrData[9] = 2;
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc]);
}

const ORIGIN_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Arche 3.0 Generality Torture Lab</title>
  <style id="cssinjs"></style>
</head>
<body>
  <div id="antd-box" class="dyn-antd-card">AntD CSS-in-JS Box</div>
  <div id="shadow-host"></div>
  <canvas id="chart" width="200" height="100"></canvas>
  <img id="hero-img" src="/hero.png">
  <div id="img-status">loading</div>
  <input id="uploader" type="file" accept=".txt">
  <div id="upload-status">no-file</div>
  <div id="ws-status">ws-wait</div>
  <div id="editor" contenteditable="true" style="border:1px solid #ccc;min-height:24px;">init</div>
  <div id="ce-mirror">init</div>
  <script>
    // 1. CSS-in-JS insertRule (AntD v5 / MUI / Emotion)
    const st = document.getElementById('cssinjs');
    st.sheet.insertRule('.dyn-antd-card { background-color: rgb(22, 119, 255); color: rgb(255, 255, 255); padding: 12px; }', 0);

    // 2. Shadow DOM Web Component + click handler
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    const sBtn = document.createElement('button');
    sBtn.id = 'shadow-btn';
    sBtn.textContent = 'ShadowClicks:0';
    let sCount = 0;
    sBtn.addEventListener('click', () => { sCount++; sBtn.textContent = 'ShadowClicks:' + sCount; });
    sr.appendChild(sBtn);

    // 3. Canvas2D drawing
    const cvs = document.getElementById('chart');
    const ctx = cvs.getContext('2d');
    ctx.fillStyle = '#10b981';
    ctx.fillRect(10, 10, 120, 60);

    // 4. Image naturalWidth/naturalHeight & onload
    const img = document.getElementById('hero-img');
    const reportImg = () => {
      if (img.complete && img.naturalWidth > 0) {
        document.getElementById('img-status').textContent = 'IMG_OK:' + img.naturalWidth + 'x' + img.naturalHeight;
      }
    };
    img.onload = reportImg;
    reportImg();

    // 5. File Upload reader
    const up = document.getElementById('uploader');
    up.addEventListener('change', () => {
      const f = up.files && up.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => { document.getElementById('upload-status').textContent = 'UP_OK:' + f.name + ':' + String(r.result).trim(); };
      r.readAsText(f);
    });

    // 6. Native Origin WebSocket live push
    const ows = new WebSocket('ws://' + location.host + '/live');
    ows.onopen = () => { document.getElementById('ws-status').textContent = 'WS_OPEN'; };
    ows.onmessage = (e) => { document.getElementById('ws-status').textContent = 'WS_OK:' + e.data; };
    ows.onerror = () => { document.getElementById('ws-status').textContent = 'WS_ERR'; };
    ows.onclose = (e) => { if (!document.getElementById('ws-status').textContent.startsWith('WS_OK')) document.getElementById('ws-status').textContent = 'WS_CLOSED:' + e.code; };

    // 7. contenteditable rich text mirror
    const ed = document.getElementById('editor');
    ed.addEventListener('input', () => { document.getElementById('ce-mirror').textContent = 'CE_OK:' + ed.textContent; });
  </script>
</body>
</html>`;

(async () => {
  // Start mock foreign origin on 127.0.0.1:18991
  const pngBuf = makeFakePng(320, 180);
  const originSrv = http.createServer((req, res) => {
    if (req.url === '/hero.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': pngBuf.length });
      return res.end(pngBuf);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(ORIGIN_HTML);
  });
  const owss = new WebSocketServer({ noServer: true });
  originSrv.on('upgrade', (req, sock, head) => {
    if (req.url === '/live') {
      owss.handleUpgrade(req, sock, head, (ws) => {
        setTimeout(() => { if (ws.readyState === 1) ws.send('TICK_42'); }, 150);
      });
    } else sock.destroy();
  });
  await new Promise((r) => originSrv.listen(18991, '127.0.0.1', r));

  // Spawn Arche 3.3 True-Blink server on 127.0.0.1:18992 pointing to foreign origin 18991
  const arche = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      SPLIT_ORIGIN: 'http://127.0.0.1:18991',
      SPLIT_PORT: '18992',
      SPLIT_BIND: '127.0.0.1',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_PHANTOM_DOM: '0',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('arche boot timeout')), 15000);
    arche.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(t); resolve(); } });
    arche.stderr.on('data', (d) => process.stderr.write(d));
  });

  // Open visitor Chrome against Arche 3.0 (127.0.0.1:18992)
  const vbArgs = ['--disable-dev-shm-usage', '--disable-gpu'];
  if (process.env.SPLIT_CHROME_NO_SANDBOX === '1') vbArgs.push('--no-sandbox', '--disable-setuid-sandbox');
  const vb = await puppeteer.launch({ headless: 'shell', args: vbArgs });
  const vp = await vb.newPage();
  await vp.setViewport({ width: 1280, height: 800 });
  await vp.goto('http://127.0.0.1:18992/', { waitUntil: 'domcontentloaded', timeout: 20000 });
  await vp.waitForFunction(() => document.getElementById('antd-box') !== null, { timeout: 15000 });
  await new Promise((r) => setTimeout(r, 600));

  // Test 1: CSS-in-JS computed style on visitor Chrome
  const cssInJsBg = await vp.evaluate(() => getComputedStyle(document.getElementById('antd-box')).backgroundColor);

  // Test 2: Click button INSIDE Shadow DOM!
  const shadowBefore = await vp.evaluate(() => {
    const sr = document.getElementById('shadow-host').shadowRoot;
    const btn = sr && sr.getElementById('shadow-btn');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { text: btn.textContent, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (shadowBefore) await vp.mouse.click(shadowBefore.x, shadowBefore.y);
  await new Promise((r) => setTimeout(r, 300));
  const shadowAfter = await vp.evaluate(() => {
    const sr = document.getElementById('shadow-host').shadowRoot;
    return sr && sr.getElementById('shadow-btn') ? sr.getElementById('shadow-btn').textContent : null;
  });

  // Test 3: Canvas2D pixel check on visitor Chrome GPU!
  const canvasPixel = await vp.evaluate(() => {
    const c = document.getElementById('chart');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(30, 30, 1, 1).data;
    return Array.from(d); // Expect [16, 185, 129, 255] (#10b981)!
  });

  // Test 4: Header-Only Image naturalWidth/naturalHeight & onload inside server Blink
  const imgStatus = await vp.evaluate(() => document.getElementById('img-status').textContent);

  // Test 5: Universal File Upload via /split/upload -> CDP DOM.setFileInputFiles
  await vp.evaluate(async () => {
    const up = document.getElementById('uploader');
    // Look up nid by clicking or posting directly as split-client does
    const res = await fetch('/split/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        inputNid: 0, // we'll test real click-triggered upload below
        files: [],
      }),
    });
    return res.status;
  });
  // Actually trigger via real <input type="file"> upload flow by using CDP FileChooser on visitor Chrome!
  const [fc] = await Promise.all([
    vp.waitForFileChooser({ timeout: 5000 }),
    vp.click('#uploader'),
  ]);
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpUp = path.join(os.tmpdir(), 'arche3-sample.txt');
  fs.writeFileSync(tmpUp, 'HELLO_ARCHE3_UPLOAD', 'utf8');
  await fc.accept([tmpUp]);
  await new Promise((r) => setTimeout(r, 700));
  const uploadStatus = await vp.evaluate(() => document.getElementById('upload-status').textContent);
  try { fs.unlinkSync(tmpUp); } catch (e) {}

  // Test 6: Origin WebSocket live push
  const wsStatus = await vp.evaluate(() => document.getElementById('ws-status').textContent);

  // Test 7: contenteditable Chinese input
  await vp.evaluate(() => {
    const ed = document.getElementById('editor');
    ed.textContent = '原刻3.0中文富文本';
    ed.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await new Promise((r) => setTimeout(r, 300));
  const ceMirror = await vp.evaluate(() => document.getElementById('ce-mirror').textContent);

  // Verify ZERO origin scripts in visitor DOM
  const scriptCount = await vp.evaluate(() => document.querySelectorAll('script:not([data-split-shell])').length);

  const report = {
    '1_cssInJs_insertRule': { got: cssInJsBg, pass: cssInJsBg === 'rgb(22, 119, 255)' },
    '2_shadowDOM_click': { before: shadowBefore && shadowBefore.text, after: shadowAfter, pass: shadowAfter === 'ShadowClicks:1' },
    '3_canvas2D_gpuReplay': { rgbaAt30x30: canvasPixel, pass: canvasPixel[0] === 16 && canvasPixel[1] === 185 && canvasPixel[2] === 129 },
    '4_headerOnlyImage_onload': { got: imgStatus, pass: imgStatus === 'IMG_OK:320x180' },
    '5_fileUpload_cdpBridge': { got: uploadStatus, pass: uploadStatus === 'UP_OK:arche3-sample.txt:HELLO_ARCHE3_UPLOAD' },
    '6_originWebSocket_livePush': { got: wsStatus, pass: wsStatus === 'WS_OK:TICK_42' },
    '7_contenteditable_Chinese': { got: ceMirror, pass: ceMirror === 'CE_OK:原刻3.0中文富文本' },
    '8_zeroOriginScripts': { count: scriptCount, pass: scriptCount === 0 },
  };
  console.log(JSON.stringify(report, null, 2));

  await vb.close();
  arche.kill('SIGTERM');
  originSrv.close();
  const allPass = Object.values(report).every((x) => x.pass);
  process.exit(allPass ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
