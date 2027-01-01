'use strict';
// Arche 3.4.1 — Hot-Page Compatibility E2E Verification Suite (6 Real Scenarios under iframe-mux)
//   1. Nested same-origin <iframe> ShadowDOM streaming + in-frame button click & sub-navigation (keeps CSP frame-src 'none'!)
//   2. Authenticated WebSocket with HttpOnly Cookie isolation (AuthWsRelay)
//   3. Constructable Stylesheets (document.adoptedStyleSheets)
//   4. Rich contentEditable preservation + clipboard paste forwarding
//   5. HTML5 Drag & Drop (dragstart -> drop with DataTransfer)
//   6. proxySafeAsset gzip-compressed SVG sniffing + anti-hotlink Empty-Referer 403 retry

const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

let puppeteer;
try { puppeteer = require('puppeteer'); } catch { puppeteer = require('puppeteer-core'); }

function findChrome() {
  if (process.env.SPLIT_CHROME_EXECUTABLE_PATH) return process.env.SPLIT_CHROME_EXECUTABLE_PATH;
  const cands = process.platform === 'win32'
    ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return '';
}

function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const dl = Date.now() + 20000;
    const t = () => http.get(`http://127.0.0.1:${port}/rbi/healthz`, (r) => {
      r.resume();
      if (r.statusCode === 200) resolve();
      else setTimeout(t, 200);
    }).on('error', () => (Date.now() > dl ? reject(new Error('healthz timeout')) : setTimeout(t, 200)));
    t();
  });
}

// Minimal valid 2x2 PNG bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==',
  'base64'
);

(async () => {
  // 1. Mock anti-hotlink CDN (returns 403 if Referer header is present, 200 PNG when Referer is omitted!)
  const cdnSrv = http.createServer((req, res) => {
    if (req.headers.referer) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Hotlink blocked');
    }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': TINY_PNG.length });
    res.end(TINY_PNG);
  });
  await new Promise((r) => cdnSrv.listen(0, '127.0.0.1', r));
  const cdnPort = cdnSrv.address().port;

  // 2. Mock enterprise origin with nested <iframe>, HttpOnly-cookie Auth WS, adoptedStyleSheets, rich editor, DnD, gzip SVG
  const origSrv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/img/gz-logo.svg') {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#2563eb"/></svg>';
      const gz = zlib.gzipSync(Buffer.from(svg, 'utf8'));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'content-length': gz.length });
      return res.end(gz);
    }
    if (u === '/sub-oa') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><style>.oa-title{color:rgb(5,150,105);font-weight:700}</style></head><body>
        <div class="oa-title" id="oa-h">OA_FRAME_V1</div>
        <button id="oa-btn" onclick="document.getElementById('oa-h').textContent='OA_CLICKED'">Click Sub</button>
        <a id="oa-nav" href="/sub-oa-2">Go Sub 2</a>
      </body></html>`);
    }
    if (u === '/sub-oa-2') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><div id="oa-h2">OA_SUB_PAGE_2_OK</div></body></html>');
    }
    const who = (u.includes('user=bob')) ? 'secret_bob_ok' : 'secret_alice_ok';
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'; img-src * data:;",
      'set-cookie': `oa_sess=${who}; HttpOnly; Path=/`,
    });
    res.end(`<!doctype html><html><head><title>Arche 3.4.1 Hot-Page Suite</title></head><body>
      <div class="adopted-box" id="adopted">Adopted Styled</div>
      <div id="ws-out">WS_PENDING</div>
      <div id="ws-url"></div>
      <iframe id="oa-frame" src="/sub-oa" width="380" height="160"></iframe>
      <div id="rich" contenteditable="true"><b id="rich-b">Bold</b> text</div>
      <div id="card1" draggable="true">Task A</div>
      <div id="col-done">WAITING_DROP</div>
      <img id="img-gz" src="/img/gz-logo.svg" width="40" height="40">
      <img id="img-cdn" src="http://127.0.0.1:${cdnPort}/pic.png" width="20" height="20">
      <script>
        // Constructable Stylesheet
        const sh = new CSSStyleSheet();
        sh.replaceSync('.adopted-box { color: rgb(220, 38, 38); font-weight: 700; }');
        document.adoptedStyleSheets = [sh];

        // Authenticated WebSocket (origin checks HttpOnly Cookie oa_sess!)
        const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/auth-ws');
        document.getElementById('ws-url').textContent = ws.url;
        ws.onmessage = (e) => { document.getElementById('ws-out').textContent = e.data; };
        ws.onerror = () => { document.getElementById('ws-out').textContent = 'WS_ERR'; };

        // HTML5 Drag & Drop
        document.getElementById('card1').addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', 'card1');
        });
        const dropZone = document.getElementById('col-done');
        dropZone.addEventListener('dragover', (e) => e.preventDefault());
        dropZone.addEventListener('drop', (e) => {
          e.preventDefault();
          dropZone.textContent = 'DROPPED:' + (e.dataTransfer.getData('text/plain') || 'ok');
        });
      </script>
    </body></html>`);
  });

  const origWss = new WebSocket.WebSocketServer({ noServer: true });
  origSrv.on('upgrade', (req, socket, head) => {
    const ck = String(req.headers.cookie || '');
    const m = /oa_sess=([^;\s]+)/.exec(ck);
    if (!m) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const sessVal = m[1];
    origWss.handleUpgrade(req, socket, head, (ws) => {
      ws.send('AUTH_WS_OK:' + sessVal);
    });
  });

  await new Promise((r) => origSrv.listen(0, '127.0.0.1', r));
  const origPort = origSrv.address().port;

  // 3. Boot Arche 3.4.1 in iframe-mux mode (ALLOW_PRIVATE_EXTERNAL=1 ONLY for localhost mock CDN test!)
  const blinkDir = path.resolve(__dirname, '..');
  const tmpDir = process.platform === 'win32' ? path.join(blinkDir, '.tmp') : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const chromeExe = findChrome();
  const archePort = 18388;

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: blinkDir,
    env: Object.assign({}, process.env, {
      TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir,
      SPLIT_PORT: String(archePort),
      SPLIT_BIND: '127.0.0.1',
      SPLIT_ORIGIN: `http://127.0.0.1:${origPort}`,
      SPLIT_ISOLATION_MODE: 'iframe-mux',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_MUX_HOSTS_PER_BROWSER: '2',
      SPLIT_ALLOW_PRIVATE_EXTERNAL: '1',
      SPLIT_ADMIN_SECRET: 'hotpage-test',
      SPLIT_COOKIE_SECRET: 'hotpage-test',
      SPLIT_CHROME_EXECUTABLE_PATH: chromeExe,
      SPLIT_CHROME_HEADLESS: 'new',
      SPLIT_CHROME_NO_SANDBOX: '1',
    }),
    stdio: 'ignore',
  });

  const browser = await puppeteer.launch({
    headless: true,
    executablePath: chromeExe || undefined,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  let passed = 0;
  const total = 6;
  const check = (name, ok, detail) => {
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} -> ${detail}`);
    if (ok) passed++;
  };

  try {
    await waitHealth(archePort);
    const page = await browser.newPage();
    await page.setViewport({ width: 1024, height: 768 });
    const resp = await page.goto(`http://127.0.0.1:${archePort}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const csp = resp ? (resp.headers()['content-security-policy'] || '') : '';
    await new Promise((r) => setTimeout(r, 2500));

    // Check 1: Nested <iframe> ShadowDOM rendering + in-frame click + sub-frame nav
    const f1 = await page.evaluate(() => {
      const host = document.getElementById('oa-frame');
      const sr = host && host.shadowRoot;
      const h = sr && sr.getElementById('oa-h');
      const color = h ? getComputedStyle(h).color : '';
      return {
        tag: host && host.tagName,
        hasShadow: Boolean(sr),
        text: h && h.textContent,
        scopedColor: color,
      };
    });
    // Click button inside nested iframe ShadowRoot
    await page.evaluate(() => {
      const sr = document.getElementById('oa-frame').shadowRoot;
      sr.getElementById('oa-btn').click();
    });
    await new Promise((r) => setTimeout(r, 600));
    const f1Click = await page.evaluate(() => {
      const sr = document.getElementById('oa-frame').shadowRoot;
      return sr && sr.getElementById('oa-h') && sr.getElementById('oa-h').textContent;
    });
    // Click sub-nav link inside nested iframe
    await page.evaluate(() => {
      const sr = document.getElementById('oa-frame').shadowRoot;
      sr.getElementById('oa-nav').click();
    });
    await new Promise((r) => setTimeout(r, 1200));
    const f1Nav = await page.evaluate(() => {
      const sr = document.getElementById('oa-frame').shadowRoot;
      return sr && sr.getElementById('oa-h2') && sr.getElementById('oa-h2').textContent;
    });
    check(
      '1. Nested <iframe> ShadowDOM + Click + Sub-Nav (CSP frame-src none)',
      f1.hasShadow && f1.text === 'OA_FRAME_V1' && f1.scopedColor === 'rgb(5, 150, 105)' && f1Click === 'OA_CLICKED' && f1Nav === 'OA_SUB_PAGE_2_OK' && csp.includes("frame-src 'none'"),
      JSON.stringify({ ...f1, afterClick: f1Click, afterSubNav: f1Nav })
    );

    // Check 2: Authenticated WebSocket with HttpOnly cookie isolation across 2 concurrent users (Alice & Bob) + strict connect-src 'self'
    const bobCtx = await browser.createBrowserContext();
    const bobPage = await bobCtx.newPage();
    await bobPage.goto(`http://127.0.0.1:${archePort}/?user=bob`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await new Promise((r) => setTimeout(r, 1500));
    const aliceWs = await page.evaluate(() => ({
      out: document.getElementById('ws-out') && document.getElementById('ws-out').textContent,
      url: document.getElementById('ws-url') && document.getElementById('ws-url').textContent,
    }));
    const bobWs = await bobPage.evaluate(() => ({
      out: document.getElementById('ws-out') && document.getElementById('ws-out').textContent,
      url: document.getElementById('ws-url') && document.getElementById('ws-url').textContent,
    }));
    await bobCtx.close().catch(() => {});
    check(
      '2. Authenticated WebSocket (2-User Isolated HttpOnly Cookies + connect-src self)',
      aliceWs.out === 'AUTH_WS_OK:secret_alice_ok' && bobWs.out === 'AUTH_WS_OK:secret_bob_ok' && aliceWs.url.endsWith('/auth-ws') && !aliceWs.url.includes('?k='),
      JSON.stringify({ alice: aliceWs, bob: bobWs })
    );

    // Check 3: Constructable Stylesheets (adoptedStyleSheets)
    const adoptedColor = await page.evaluate(() => getComputedStyle(document.getElementById('adopted')).color);
    check('3. Constructable Stylesheets (document.adoptedStyleSheets)', adoptedColor === 'rgb(220, 38, 38)', `color=${adoptedColor}`);

    // Check 4: Rich contentEditable preservation + clipboard paste
    await page.evaluate(() => {
      const el = document.getElementById('rich');
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const dt = new DataTransfer();
      dt.setData('text/plain', ' [PASTED]');
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    });
    await new Promise((r) => setTimeout(r, 700));
    const richState = await page.evaluate(() => {
      const el = document.getElementById('rich');
      return { hasBoldTag: Boolean(el && el.querySelector('b')), html: el && el.innerHTML };
    });
    check('4. Rich contentEditable + Paste preserves formatting', richState.hasBoldTag && String(richState.html).includes('[PASTED]'), JSON.stringify(richState));

    // Check 5: HTML5 Drag & Drop
    await page.evaluate(() => {
      const src = document.getElementById('card1');
      const dst = document.getElementById('col-done');
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }));
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true }));
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true }));
    });
    await new Promise((r) => setTimeout(r, 700));
    const dropText = await page.evaluate(() => document.getElementById('col-done') && document.getElementById('col-done').textContent);
    check('5. HTML5 Drag & Drop (dragstart -> drop)', dropText === 'DROPPED:card1', `got="${dropText}"`);

    // Check 6: Gzip-compressed SVG + Anti-Hotlink Empty-Referer 403 Retry + 0 Origin JS
    const imgState = await page.evaluate(() => {
      const g = document.getElementById('img-gz');
      const c = document.getElementById('img-cdn');
      const scripts = Array.from(document.querySelectorAll('script')).map((s) => s.src || '[inline]');
      const originLeaked = scripts.filter((s) => !s.endsWith('/rbi-split.js')).length;
      return {
        gzOk: Boolean(g && g.complete && g.naturalWidth > 0),
        cdnOk: Boolean(c && c.complete && c.naturalWidth > 0),
        originLeaked,
      };
    });
    check('6. Gzip SVG + Anti-Hotlink Empty-Referer Retry + 0 Origin JS', imgState.gzOk && imgState.cdnOk && imgState.originLeaked === 0, JSON.stringify(imgState));

    console.log(`\n=== ARCHE 3.4.1 HOT-PAGE COMPAT SUITE: ${passed}/${total} PASSED ===`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    try { srv.kill(); } catch {}
    origWss.close();
    origSrv.close();
    cdnSrv.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
