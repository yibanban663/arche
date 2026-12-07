'use strict';
// v0.145 入口页 CSP 加 worker-src blob:。
// 访客端后台标签页保活（v0.87）靠一个 blob: Worker 每秒叫醒主线程发心跳；worker-src 没写时回落到 script-src
// （'self' 'unsafe-inline'，不含 blob:），这个 Worker 从来没建起来过（实测外部站点的访客端控制台：
// "Creating a worker from 'blob:…' violates the following Content Security Policy directive: script-src …"）。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = '<!doctype html><html><head><meta charset="utf-8"></head><body><h1 id="h">origin</h1></body></html>';

test('v0.145: the entry page policy lets the client start a blob worker and stays as strict everywhere else', () => {
  const csps = serverSource.match(/'Content-Security-Policy': "default-src[^"]+"/g) || [];
  assert.equal(csps.length, 2, 'the gzip and the plain response carry the same policy');
  for (const c of csps) {
    assert.ok(c.includes('worker-src blob:;'), 'blob workers are allowed: ' + c);
    assert.ok(c.includes("script-src 'self' 'unsafe-inline';"), 'scripts stay same-origin');
    assert.ok(c.includes("object-src 'none'; base-uri 'none'"), 'plugins and base overrides stay banned');
    assert.ok(!/worker-src[^;]*\*/.test(c), 'the worker rule is not a wildcard');
  }
});

test("v0.145: a real visitor page starts under the entry page's CSP without a violation, and a blob worker runs", { timeout: 60000 }, async (t) => {
  let browser;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  const origin = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() {} } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage();
  // 页面自己的脚本之前先挂上：记下之后所有的 CSP 违规
  await page.evaluateOnNewDocument(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => { window.__violations.push(String(e.effectiveDirective) + ' ' + String(e.blockedURI || '').slice(0, 12)); });
  });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && errors.length < 8) errors.push(m.text().slice(0, 160)); });
  const resp = await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'load' });
  const cspHeader = String(resp.headers()['content-security-policy'] || '');
  assert.ok(cspHeader.includes('worker-src blob:;'), 'the entry page header carries the rule: ' + cspHeader);
  await sleep(3000); // 客户端自己的启动（含保活 Worker）都在这段时间里
  const res = await page.evaluate(() => new Promise((resolve) => {
    let w;
    try { w = new Worker(URL.createObjectURL(new Blob(["postMessage('worker-ok')"], { type: 'text/javascript' }))); }
    catch (e) { resolve({ direct: 'throw ' + String(e && e.message).slice(0, 80), violations: window.__violations.slice(0, 6) }); return; }
    const done = (v) => { try { w.terminate(); } catch (e) {} resolve({ direct: v, violations: window.__violations.slice(0, 6) }); };
    w.onmessage = (e) => done(String(e.data));
    w.onerror = () => done('error');
    setTimeout(() => done('timeout'), 3000);
  }));
  const shown = '\n--- violations (directive blocked-uri) ---\n' + JSON.stringify(res.violations) + '\n--- console errors ---\n' + JSON.stringify(errors);
  assert.equal(res.direct, 'worker-ok', 'a blob worker runs on the entry page' + shown);
  assert.equal(res.violations.length, 0, "the client's own startup (keep-alive worker included) violates nothing" + shown);
  assert.ok(!errors.some((e) => /Content Security Policy/i.test(e)), 'no CSP console error' + shown);
});
