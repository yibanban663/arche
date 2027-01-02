'use strict';
// Objective Side-by-Side Defensive Telemetry & Experience Benchmark:
//   System A: Arche v3.4.5 (hybrid + stealth + L0 lazy public)
//   System B: Live Local RiverSec Botgate RAS 26.09 VM (192.168.245.3:18082 LabFull)
// Strictly read-only defensive observation (ZERO CAPTCHA solving, ZERO bypass scripts, ZERO external targets!).

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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

function httpGet(host, port, urlPath, headers = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = http.request({
      hostname: host,
      port,
      path: urlPath,
      method: 'GET',
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      }, headers),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const extJs = [];
        const re = /<script[^>]+src=["']([^"']+)["']/gi;
        let m;
        while ((m = re.exec(body)) !== null) extJs.push(m[1]);
        const sc = res.headers['set-cookie'] || [];
        const cookieNames = (Array.isArray(sc) ? sc : [sc]).filter(Boolean).map((l) => String(l).split('=')[0].trim());
        const leakHeaders = Object.keys(res.headers).filter((k) => /^(?:x-arche|x-rbi|x-waf|x-xuying|x-powered-by)/i.test(k));
        resolve({
          status: res.statusCode,
          ms: Date.now() - t0,
          bytes: Buffer.byteLength(body, 'utf8'),
          csp: res.headers['content-security-policy'] || '',
          server: res.headers['server'] || '',
          leakHeaders,
          cookieNames,
          extJs,
          body,
        });
      });
    });
    req.setTimeout(5000, () => { req.destroy(); resolve({ error: 'timeout' }); });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });
}

function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const dl = Date.now() + 25000;
    const t = () => http.get(`http://127.0.0.1:${port}/rbi/healthz`, (r) => {
      r.resume();
      if (r.statusCode === 200) resolve();
      else setTimeout(t, 200);
    }).on('error', () => (Date.now() > dl ? reject(new Error('healthz timeout')) : setTimeout(t, 200)));
    t();
  });
}

(async () => {
  // Realistic enterprise SPA test origin behind Arche v3.4.5
  const origJs = `
    window.__ORIGIN_BUNDLE_MARKER = "PROPRIETARY_BIZ_LOGIC_V9";
    async function doLogin() {
      const r = await fetch('/api/v1/internal/login', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({u:'demo'}) });
      const j = await r.json();
      localStorage.setItem('auth_token', j.token);
      history.pushState({}, '', '/dashboard');
      document.getElementById('status').textContent = 'LOGGED_IN_DASHBOARD';
      const p = await fetch('/api/v1/internal/orders');
      const pj = await p.json();
      document.getElementById('orders').textContent = 'ORDERS:' + pj.count + ':' + (pj.authOk ? 'AUTH_OK' : 'NO_AUTH');
    }
    window.addEventListener('DOMContentLoaded', () => {
      document.getElementById('btn-login').addEventListener('click', doLogin);
    });
  `;
  const origSrv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/static/app.bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      return res.end(origJs);
    }
    if (u === '/api/v1/internal/login' && req.method === 'POST') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'corp_session=REAL_HTTPONLY_SECRET_998877; HttpOnly; Path=/',
      });
      return res.end(JSON.stringify({ ok: true, token: 'REAL_JWT_SECRET_ABCDEF1234567890' }));
    }
    if (u === '/api/v1/internal/orders') {
      const ck = String(req.headers.cookie || '');
      const auth = String(req.headers.authorization || '');
      const authOk = ck.includes('REAL_HTTPONLY_SECRET_998877') && auth.includes('REAL_JWT_SECRET_ABCDEF1234567890');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ count: 42, authOk }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Enterprise SPA</title></head><body>
      <h1 id="title">CORP_APP_READY</h1>
      <div id="status">GUEST</div>
      <div id="orders">NONE</div>
      <button id="btn-login">Sign In</button>
      <script src="/static/app.bundle.js"></script>
    </body></html>`);
  });
  await new Promise((r) => origSrv.listen(0, '127.0.0.1', r));
  const origPort = origSrv.address().port;

  const blinkDir = path.resolve(__dirname, '..');
  const tmpDir = process.platform === 'win32' ? path.join(blinkDir, '.tmp') : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const chromeExe = findChrome();
  const archePort = 18399;

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: blinkDir,
    env: Object.assign({}, process.env, {
      SPLIT_PORT: String(archePort),
      SPLIT_ORIGIN: `http://127.0.0.1:${origPort}`,
      SPLIT_ISOLATION_MODE: 'hybrid',
      SPLIT_AUTH_ISOLATION: 'shared-shard',
      SPLIT_STEALTH_MODE: '1',
      SPLIT_L0_LAZY_PUBLIC: '1',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_SHARDS_PER_BROWSER: '1',
      SPLIT_PHANTOM_DOM: '1',
      SPLIT_COOKIE_SECRET: 'bench_cookie_secret_0123456789abcdef',
      SPLIT_CHROME_NO_SANDBOX: '1',
      SPLIT_CHROME_EXECUTABLE_PATH: chromeExe,
      HOME: tmpDir,
      TMPDIR: tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let browser = null;
  try {
    await waitHealth(archePort);

    // --- 1. First-Hit HTTP Payload & Fingerprint Comparison ---
    const archeL0 = await httpGet('127.0.0.1', archePort, '/');
    let archeL0JsBytes = 0;
    for (const js of archeL0.extJs) {
      const r = await httpGet('127.0.0.1', archePort, js);
      archeL0JsBytes += r.bytes || 0;
    }
    const archeL1 = await httpGet('127.0.0.1', archePort, '/', { 'X-Waf-Action': 'rbi' });
    let archeL1JsBytes = 0;
    for (const js of archeL1.extJs) {
      const r = await httpGet('127.0.0.1', archePort, js);
      archeL1JsBytes += r.bytes || 0;
    }

    const rsFirst = await httpGet('192.168.245.3', 18082, '/');
    let rsJsBytes = 0;
    for (const js of (rsFirst.extJs || [])) {
      const r = await httpGet('192.168.245.3', 18082, js);
      rsJsBytes += r.bytes || 0;
    }

    // --- 2. Scanner / Direct-API / Script-Leak Probes ---
    const archeDirectJs = await httpGet('127.0.0.1', archePort, '/rbi/m/static/app.bundle.js');
    const archeUnsignedX = await httpGet('127.0.0.1', archePort, '/rbi/x/aHR0cDovL3JlZGlzOjYzNzkv');
    const rsUbbBlack = await httpGet('192.168.245.3', 18082, '/ubb-scene-test');
    const rsSqlmap = await httpGet('192.168.245.3', 18082, '/', { 'User-Agent': 'sqlmap/1.8' });
    const rsPentestGpt = await httpGet('192.168.245.3', 18082, '/', { 'User-Agent': 'PentestGPT/1.0' });

    // --- 3. Real Headless Chrome Audit: Arche v3.4.5 ---
    const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-gpu'] };
    if (chromeExe) launchOpts.executablePath = chromeExe;
    browser = await puppeteer.launch(launchOpts);

    const pArche = await browser.newPage();
    const archeNetUrls = [];
    let archeOriginJsLeaked = 0;
    pArche.on('response', async (res) => {
      const u = res.url();
      archeNetUrls.push(u);
      if (u.includes('app.bundle.js') && res.status() === 200) {
        try { archeOriginJsLeaked += (await res.buffer()).length; } catch (e) {}
      }
    });
    const tA0 = Date.now();
    await pArche.goto(`http://127.0.0.1:${archePort}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await pArche.waitForFunction(() => document.body && document.body.innerText.includes('CORP_APP_READY'), { timeout: 10000 });
    const archeL0PaintMs = Date.now() - tA0;

    // Click Sign In -> upgrades L0 -> L1 -> runs login -> hybrid promotes to isolated top-level shared-shard!
    const tClick0 = Date.now();
    await pArche.click('#btn-login');
    await pArche.waitForFunction(() => document.body && document.body.innerText.includes('AUTH_OK'), { timeout: 15000 });
    const archeLoginFlowMs = Date.now() - tClick0;

    const archeClientAudit = await pArche.evaluate(() => ({
      originBundleExposed: typeof window.__ORIGIN_BUNDLE_MARKER !== 'undefined',
      splitDebugExposed: typeof window.__splitDebug !== 'undefined',
      cookiesVisible: document.cookie,
      localStorageKeys: Object.keys(localStorage),
      realSecretInDom: document.documentElement.outerHTML.includes('REAL_JWT_SECRET') || document.documentElement.outerHTML.includes('REAL_HTTPONLY_SECRET'),
      ordersText: (document.getElementById('orders') || {}).textContent || '',
      finalUrlPath: location.pathname,
    }));
    const archeApiExposedInNet = archeNetUrls.filter((u) => u.includes('/api/v1/internal/')).length;
    await pArche.close();

    // --- 4. Real Headless Chrome Read-Only Observation: RiverSec LabFull :18082 (NO CAPTCHA solving!) ---
    const pRs = await browser.newPage();
    let rsNetBytes = 0;
    const rsNetStatuses = [];
    pRs.on('response', async (res) => {
      rsNetStatuses.push(`${res.status()}:${new URL(res.url()).pathname.slice(0, 28)}`);
      try { rsNetBytes += (await res.buffer()).length; } catch (e) {}
    });
    const tR0 = Date.now();
    await pRs.goto('http://192.168.245.3:18082/', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2500));
    const rsObserveMs = Date.now() - tR0;
    const rsPageAudit = await pRs.evaluate(() => ({
      title: document.title,
      bodyLen: (document.body && document.body.innerText || '').length,
      cookieCount: document.cookie ? document.cookie.split(';').filter(Boolean).length : 0,
    })).catch(() => ({ error: 'navigating' }));
    await pRs.close();

    const report = {
      arche_v345_stealth_hybrid: {
        l0_first_hit: { status: archeL0.status, ms: archeL0.ms, htmlBytes: archeL0.bytes, extJsBytes: archeL0JsBytes, leakHeaders: archeL0.leakHeaders.length, cookieNames: archeL0.cookieNames, hasStrictCsp: Boolean(archeL0.csp) },
        l1_shell: { status: archeL1.status, ms: archeL1.ms, htmlBytes: archeL1.bytes, extJsBytes: archeL1JsBytes, leakHeaders: archeL1.leakHeaders.length, hasStrictCsp: Boolean(archeL1.csp) },
        direct_origin_js_probe: { status: archeDirectJs.status, body: archeDirectJs.body },
        unsigned_ssrf_x_probe: { status: archeUnsignedX.status, body: archeUnsignedX.body },
        real_chrome_spa_e2e: {
          l0FirstPaintMs: archeL0PaintMs,
          l0ToLoginAuthFlowMs: archeLoginFlowMs,
          originJsBytesLeakedToVisitor: archeOriginJsLeaked,
          originApiUrlsExposedInVisitorNetwork: archeApiExposedInNet,
          originBundleMarkerInVisitorJs: archeClientAudit.originBundleExposed,
          realSecretLeakedToVisitor: archeClientAudit.realSecretInDom || archeClientAudit.cookiesVisible.includes('REAL_'),
          splitDebugExposed: archeClientAudit.splitDebugExposed,
          spaRouteAfterLogin: archeClientAudit.finalUrlPath,
          ordersRendered: archeClientAudit.ordersText,
        },
      },
      riversec_ras2609_live_vm: {
        first_hit_412: { status: rsFirst.status, ms: rsFirst.ms, htmlBytes: rsFirst.bytes, extJsBytes: rsJsBytes, leakHeaders: rsFirst.leakHeaders.length, serverHeader: rsFirst.server, cookieNames: rsFirst.cookieNames, hasStrictCsp: Boolean(rsFirst.csp) },
        probes: {
          ubb_black_status: rsUbbBlack.status,
          sqlmap_status: rsSqlmap.status,
          pentestgpt_status: rsPentestGpt.status,
        },
        real_chrome_observe_only: {
          observeWindowMs: rsObserveMs,
          totalBytesTransferred: rsNetBytes,
          networkSequence: rsNetStatuses.slice(0, 8),
          landedTitle: rsPageAudit.title,
          clientCookieCount: rsPageAudit.cookieCount,
        },
      },
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill('SIGTERM');
    origSrv.close();
  }
})();
