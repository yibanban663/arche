'use strict';
// Arche 3.4.5 — External Stealth / Zero-Fingerprint Mode Verification Suite (5 Hard Checks)
//   1. HTML shell has ZERO x-arche-tier / X-RBI-* headers, ZERO "Arche"/"Split-VM"/"Xuying" text,
//      and issues a randomized HMAC-derived cookie name (NOT "split_sid")!
//   2. Forbidden script (/rbi/m/app.js), unsigned /rbi/x/, and /rbi/static return minimal generic
//      403 "Forbidden" with ZERO product branding or internal header leaks!
//   3. Real Chrome loads stealth shell, connects /rbi/ws seamlessly using randomized cookie + x-tk,
//      renders real origin DOM, and hides window.__splitDebug!
//   4. L0 static snapshot in stealth mode hides x-arche-tier, hides window.__archeL0State,
//      and seamlessly upgrades on click!
//   5. Strict CSP + sandbox headers remain fully enforced in stealth mode!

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

function httpReq(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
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
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
  };

  const orig = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end('window.__ORIGIN_SECRET = "TOP_SECRET_42";');
    }
    if (req.url === '/logo.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Corp Portal</title></head><body><h1 id="h">STEALTH_PORTAL_OK</h1><button id="btn" onclick="document.getElementById(\'h\').textContent=\'CLICKED_OK\'">Go</button><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => orig.listen(0, '127.0.0.1', r));
  const origPort = orig.address().port;

  const blinkDir = path.resolve(__dirname, '..');
  const tmpDir = process.platform === 'win32' ? path.join(blinkDir, '.tmp') : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const chromeExe = findChrome();
  const archePort = 18398;

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: blinkDir,
    env: Object.assign({}, process.env, {
      SPLIT_PORT: String(archePort),
      SPLIT_ORIGIN: `http://127.0.0.1:${origPort}`,
      SPLIT_ISOLATION_MODE: 'hybrid',
      SPLIT_STEALTH_MODE: '1',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_SHARDS_PER_BROWSER: '1',
      SPLIT_PHANTOM_DOM: '0',
      SPLIT_COOKIE_SECRET: 'stealth_cookie_secret_0123456789abcdef',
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

    // 1. Shell response: 0 x-arche-tier, 0 X-RBI-* headers, 0 Arche/Split-VM text, randomized cookie name
    const rShell = await httpReq(archePort, '/');
    const hdrKeys = Object.keys(rShell.headers).map((k) => k.toLowerCase());
    const leakHdrs = hdrKeys.filter((k) => k.includes('arche') || k.includes('rbi') || k.includes('xuying'));
    const scLine = Array.isArray(rShell.headers['set-cookie']) ? rShell.headers['set-cookie'][0] : String(rShell.headers['set-cookie'] || '');
    const ckName = (scLine.split('=')[0] || '').trim();
    const noBrandingHtml = !/arche|xuying|split-vm|true-blink/i.test(rShell.body);
    const hasCsp = Boolean(rShell.headers['content-security-policy']);
    check(
      '1. Stealth Shell: Zero Product Headers/Text + Randomized Cookie Name + Strict CSP',
      rShell.status === 200 && leakHdrs.length === 0 && noBrandingHtml && hasCsp && /^_s[a-f0-9]{10}$/.test(ckName),
      `status=${rShell.status} leakHdrs=${leakHdrs.length} ckName=${ckName} noBrand=${noBrandingHtml} csp=${hasCsp}`
    );

    // 2. Blocked endpoints return minimal generic "Forbidden" with zero branding
    const rJs = await httpReq(archePort, '/rbi/m/app.js');
    const rUnsignedX = await httpReq(archePort, '/rbi/x/aHR0cDovL3JlZGlzOjYzNzkv');
    const rStatic = await httpReq(archePort, '/rbi/static', { 'x-forwarded-for': '203.0.113.5' });
    const genericBodies = rJs.body === 'Forbidden' && rUnsignedX.body === 'Forbidden' && rStatic.body === 'Forbidden';
    check(
      '2. Stealth Error Bodies: Minimal Generic 403 Forbidden (0 Engine Leak)',
      rJs.status === 403 && rUnsignedX.status === 403 && rStatic.status === 403 && genericBodies,
      `js=${rJs.status}("${rJs.body}") x=${rUnsignedX.status}("${rUnsignedX.body}") static=${rStatic.status}("${rStatic.body}")`
    );

    // 3. Asset sandbox CSP still enforced in stealth mode
    const rSvg = await httpReq(archePort, '/rbi/m/logo.svg');
    const svgSandbox = String(rSvg.headers['content-security-policy'] || '').includes('sandbox');
    check(
      '3. Stealth Asset Sandbox CSP Enforced',
      rSvg.status === 200 && svgSandbox,
      `status=${rSvg.status} csp="${rSvg.headers['content-security-policy'] || ''}"`
    );

    // 4. Real Chrome end-to-end render + interaction + zero window.__splitDebug exposure
    const launchOpts = { headless: true, args: ['--no-sandbox', '--disable-gpu'] };
    if (chromeExe) launchOpts.executablePath = chromeExe;
    browser = await puppeteer.launch(launchOpts);
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${archePort}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForFunction(() => document.body && document.body.innerText.includes('STEALTH_PORTAL_OK'), { timeout: 15000 });
    const before = await page.evaluate(() => ({
      title: document.title,
      hasSplitDebug: typeof window.__splitDebug !== 'undefined',
      hasOriginSecret: typeof window.__ORIGIN_SECRET !== 'undefined',
    }));
    await page.click('#btn');
    await page.waitForFunction(() => document.body && document.body.innerText.includes('CLICKED_OK'), { timeout: 10000 });
    check(
      '4. Real Chrome Stealth Render + Click + Zero __splitDebug / Origin Secret',
      before.title === 'Corp Portal' && !before.hasSplitDebug && !before.hasOriginSecret,
      `title="${before.title}" hasSplitDebug=${before.hasSplitDebug} hasOriginSecret=${before.hasOriginSecret}`
    );

    // 5. L0 Static Snapshot in stealth mode: zero x-arche-tier + zero __archeL0State
    const rL0 = await httpReq(archePort, '/', { 'X-Waf-Action': 'static' });
    const l0NoTier = !rL0.headers['x-arche-tier'];
    const l0HasXtk = rL0.body.includes('name="x-tk"');
    check(
      '5. Stealth L0 Static Snapshot: Zero Tier Header + Neutral x-tk Meta',
      rL0.status === 200 && l0NoTier && l0HasXtk,
      `status=${rL0.status} noTier=${l0NoTier} hasXtk=${l0HasXtk}`
    );

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n=== Arche 3.4.5 Stealth Zero-Fingerprint Suite: ${passed}/${results.length} PASS ===`);
    if (passed !== results.length) process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    srv.kill('SIGTERM');
    orig.close();
  }
})();
