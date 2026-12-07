'use strict';
// v0.144 dom 模式不绘制：访客的浏览器按同一份 DOM/CSS 自己渲染，服务端再画一遍、光栅化、合成没人看。
// 做法：页面根元素透明（opacity:0）——排版、点击命中、焦点、rAF 都照常，只是不画。规则放在一张带标记的构造样式表里，
// 快照采集样式时跳过（发到访客那里就是整页透明）；服务端截图前临时恢复，截完再关；frame 模式照旧绘制。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');
const { pageHelpers } = require('../lib/page-helpers');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const RULE = 'html{opacity:0 !important}';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'mirror.js'), 'utf8');
const helpersSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'page-helpers.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = 'http://127.0.0.1:9/'; // normalizeOptions 只要求是个合法的 http 地址

// 彩色块 + 成段文字：画出来时截图明显比空白大
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#fff;color:#123} #a{position:absolute;left:20px;top:20px;width:200px;height:120px;background:#c33}
#b{position:absolute;left:300px;top:80px;width:240px;height:160px;background:#36c} p{margin:300px 20px 0;width:600px;font:16px/1.5 sans-serif}
</style></head><body><div id="a"></div><div id="b"></div><div id="out"></div>
<script>
  window.raf = 0; (function loop() { window.raf++; requestAnimationFrame(loop); })();
  const sheet = new CSSStyleSheet(); sheet.replaceSync('#b{outline:6px solid #000}'); document.adoptedStyleSheets.push(sheet); // 页面自己的构造样式表：必须照常下发
  const words = '镜像引擎不绘制测试文本段落内容'; let h = ''; for (let i = 0; i < 40; i++) h += '<p>第 ' + i + ' 段 ' + words.repeat(9) + '</p>';
  document.getElementById('out').innerHTML = h;
</script></body></html>`;
// 位图画布页：透明底画布上一次画好噪点块；一次参数无法序列化的调用让引擎把它归入位图通道（不走指令流重放）。
// 画布缓冲直读连续两拍不变而页面的 rAF 在动，引擎会把它切到截图通道（截图才要真画面）；
// 透明底直读与白底截图的像素不同，截图通道的瓦片一定会下发
const CANVAS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}canvas{position:absolute;left:40px;top:40px}</style></head><body>
<canvas id="c" width="300" height="200"></canvas><p style="margin:300px 0 0 20px">位图画布页</p>
<script>
  const c = document.getElementById('c'); const ctx = c.getContext('2d');
  try { ctx.drawImage({}, 0, 0); } catch (e) {}
  for (let i = 0; i < 220; i++) { ctx.fillStyle = 'rgb(' + ((i * 53) % 256) + ',' + ((i * 91) % 256) + ',' + ((i * 17) % 256) + ')'; ctx.fillRect((i * 29) % 280, (i * 43) % 180, 14, 12); }
  (function loop() { requestAnimationFrame(loop); })(); // 页面动画循环在转
</script></body></html>`;

test('v0.144: noPaint is an option — on by default, off when asked for, anything else is rejected', () => {
  assert.equal(normalizeOptions({ originUrl: ORIGIN }).noPaint, 'opacity', 'dom pages are not painted unless the host says otherwise');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, noPaint: 'off' }).noPaint, 'off');
  assert.throws(() => normalizeOptions({ originUrl: ORIGIN, noPaint: 'clip' }), TypeError);
  const prev = process.env.XY_NO_PAINT;
  try {
    process.env.XY_NO_PAINT = '0';
    assert.equal(normalizeOptions({ originUrl: ORIGIN }).noPaint, 'off', 'XY_NO_PAINT=0 turns it off for the demo server, which has no host options');
    assert.equal(normalizeOptions({ originUrl: ORIGIN, noPaint: 'opacity' }).noPaint, 'opacity', 'an explicit option wins over the environment');
  } finally {
    if (prev === undefined) delete process.env.XY_NO_PAINT; else process.env.XY_NO_PAINT = prev;
  }
  assert.ok(!normalizeOptions({ originUrl: ORIGIN }).capacitySummary.includes('noPaint'), 'the capacity line stays about capacity');
  assert.ok(serverSource.includes("logger.log('[paint  ] dom pages are not painted (noPaint=opacity)');"), 'startup says so on its own line instead');
});

test('v0.144: the rule lives in a flagged constructed stylesheet and every CSS collector skips it', () => {
  const src = pageHelpers({ canvasOpsBudget: 200, canvasStream: false, fontAlign: true, glOpsBudget: 50, glStream: false, maskInputTypes: ['password'], redactAttributes: [], noPaint: 'opacity' });
  assert.ok(src.includes("if (true) {\n    if (!window.__xyNoPaint) {"), 'the block is compiled in when noPaint is opacity');
  assert.ok(src.includes("const RULE = '" + RULE + "';"), 'the rule makes the root element transparent');
  assert.ok(!/clip-path/.test(src.slice(src.indexOf('__xyNoPaint = { sheet'), src.indexOf('__xyNoPaint = { sheet') + 2500)), 'clip-path is not used: it would break hit-testing by coordinates');
  const off = pageHelpers({ canvasOpsBudget: 200, canvasStream: false, fontAlign: true, glOpsBudget: 50, glStream: false, maskInputTypes: ['password'], redactAttributes: [], noPaint: 'off' });
  assert.ok(off.includes('if (false) {\n    if (!window.__xyNoPaint) {'), 'and compiled out when noPaint is off');
  assert.doesNotThrow(() => new Function(src));
  assert.equal((helpersSource.match(/__xyNoPaint\) continue;/g) || []).length, 2, 'snapshot CSS collection and helpers.cssSig skip the flagged sheet');
  assert.equal((serverSource.match(/__xyNoPaint\) continue;/g) || []).length, 1, 'so does the server-side cssSig fallback');
  const snap = helpersSource.slice(helpersSource.indexOf('let adoptedCss'), helpersSource.indexOf('let adoptedCss') + 420);
  assert.ok(snap.includes('if (sheet.__xyNoPaint) continue;'), 'the snapshot collector is one of them — a leak would send a transparent page to the visitor');
});

test('v0.144: every screenshot goes through captureShot, which restores painting first', () => {
  assert.ok(serverSource.includes("const NO_PAINT = config.noPaint === 'opacity';"), 'the switch is read once');
  assert.equal((serverSource.match(/cdp\.send\('Page\.captureScreenshot'/g) || []).length, 2, 'the raw CDP call appears only inside captureShot');
  const head = serverSource.indexOf('const captureShot = async (params) => {');
  assert.ok(head > 0, 'captureShot exists');
  const body = serverSource.slice(head, serverSource.indexOf('};', head));
  assert.ok(body.includes("if (!NO_PAINT || mode !== 'dom') return cdp.send('Page.captureScreenshot', params);"), 'frame / dl pages are painted as before');
  assert.ok(body.includes('if (!paintRestoreT) await setNoPaint(false);'), 'painting is restored before the capture');
  assert.ok(body.includes('finally { armPaintRestore(); }'), 'and switched off again shortly after the last capture (armPaintRestore)');
  assert.equal((serverSource.match(/sessionExclusive\(\(\) => captureShot\(/g) || []).length, 5, 'repaint, pixel skin, skin tick, canvas shots and the frame sheet all go through it');
  assert.ok(serverSource.includes('sessionExclusive(() => captureShot({ format: \'png\', captureBeyondViewport: true }))'), 'the frame sheet included');
  assert.ok(!/sessionExclusive\(\(\) => cdp\.send\('Page\.captureScreenshot'/.test(serverSource), 'no screenshot path bypasses it');
  const arm = serverSource.slice(serverSource.indexOf('const armPaintRestore = () => {'), serverSource.indexOf('const armPaintRestore = () => {') + 900);
  assert.ok(arm.includes("paintRestoreT = timers.setTimeout(() => { paintRestoreT = null; if (!dead && page && mode === 'dom') setNoPaint(true); }, 250);"), 'the page goes back to not painting 250ms after the last capture');
  // v0.170 帧流开着的时候这一次不排：页面一不画帧流就一帧也来不了（见 stream-paint.test.js）
  assert.ok(arm.indexOf('if (paintStreamOn) return;') > 0 && arm.indexOf('if (paintStreamOn) return;') < arm.indexOf('paintRestoreT = timers.setTimeout('), 'but not while the canvas frame stream is on');
  // 动画画布帧流（dom 模式下的 Page.startScreencast）也要真画面：开流前恢复绘制，停流后关
  const scStart = serverSource.slice(serverSource.indexOf('function scStart(target, blanks) {'), serverSource.indexOf('canvasTimer = setInterval(async () => {'));
  assert.ok(scStart.includes("if (NO_PAINT && mode === 'dom') setNoPaint(false).then(stream, stream); else stream();"), 'painting is restored before the screencast starts');
  const scStop = serverSource.slice(serverSource.indexOf('async function scStop() {'), serverSource.indexOf('async function scStop() {') + 520);
  assert.ok(scStop.includes('armPaintRestore();'), 'and switched off again after it stops');
  const snap0 = serverSource.indexOf('async function doStartDomMirror() {');
  const start = serverSource.slice(snap0, snap0 + 1600);
  assert.ok(start.includes('try { await applyPaintMode(); } catch (e) {}'), 'each (re)start of the mirror applies the session mode to the page: dom off, frame / dl on');
  const apply = serverSource.slice(serverSource.indexOf('const applyPaintMode = async () => {'), serverSource.indexOf('const applyPaintMode = async () => {') + 420);
  assert.ok(apply.includes("await setNoPaint(mode === 'dom' && !paintStreamOn);"), 'dom pages are not painted (unless the canvas frame stream is on), others are');
  assert.ok(adapterSource.includes("const noPaint = envInt('RBI_ENGINE_NO_PAINT', 1, 0, 1) === 1 ? 'opacity' : 'off';"), 'the gateway adapter has it on by default and RBI_ENGINE_NO_PAINT=0 turns it off');
  assert.ok(adapterSource.includes('    rendererReap,\n    noPaint,\n  });'), 'the switch reaches the engine');
});

async function launch(t) {
  let browser;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  t.after(() => browser.close().catch(() => {}));
  return browser;
}

function pageServer(t, html) {
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  t.after(async () => { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); });
  return origin;
}

const HELPERS = pageHelpers({ canvasOpsBudget: 200, canvasStream: false, fontAlign: true, glOpsBudget: 50, glStream: false, maskInputTypes: ['password'], redactAttributes: [], noPaint: 'opacity' });

test('v0.144: with painting switched off the page still lays out, hits by coordinates, focuses and animates — only the pixels are gone', { timeout: 60000 }, async (t) => {
  const browser = await launch(t);
  if (!browser) return;
  const origin = pageServer(t, PAGE);
  await once(origin, 'listening');
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 600 });
  await page.evaluateOnNewDocument(HELPERS); // 与引擎一致：文档开始前就注入（首帧之前就不画）
  await page.goto('http://127.0.0.1:' + origin.address().port + '/', { waitUntil: 'load' });
  await sleep(400);
  const state = () => page.evaluate(() => {
    const html = document.documentElement;
    const probe = document.createElement('input'); probe.style.cssText = 'position:absolute;left:560px;top:40px;width:120px';
    document.body.appendChild(probe); probe.focus();
    const focused = document.activeElement === probe;
    probe.remove();
    return {
      opacity: getComputedStyle(html).opacity,
      hitA: document.elementFromPoint(100, 60) ? document.elementFromPoint(100, 60).id : null,
      hitB: document.elementFromPoint(400, 150) ? document.elementFromPoint(400, 150).id : null,
      hitText: document.elementFromPoint(60, 330) ? document.elementFromPoint(60, 330).tagName : null,
      rect: JSON.stringify(document.getElementById('b').getBoundingClientRect()),
      docH: document.documentElement.scrollHeight,
      focused, raf: window.raf,
      canvases: [...document.adoptedStyleSheets].filter((s) => s.__xyNoPaint).length,
    };
  });
  const off = await state();
  assert.equal(off.opacity, '0', 'the root element is transparent' + JSON.stringify(off));
  assert.equal(off.hitA, 'a', 'coordinates still find the element underneath');
  assert.equal(off.hitB, 'b', '…including a page-styled element');
  assert.equal(off.hitText, 'P', '…and text blocks');
  assert.equal(off.focused, true, 'focus is unaffected');
  assert.equal(off.canvases, 1, 'exactly one flagged sheet is adopted');
  await sleep(300);
  const off2 = await state();
  assert.ok(off2.raf > off.raf, 'requestAnimationFrame keeps ticking (page animation loops depend on it)');
  assert.equal(await page.evaluate(() => window.__xy.setPaint(false)), true, 'painting can be switched back on');
  await sleep(120);
  const on = await state();
  assert.equal(on.opacity, '1', 'the root is opaque again');
  assert.equal(on.hitA, off.hitA); assert.equal(on.hitB, off.hitB); assert.equal(on.hitText, off.hitText);
  assert.equal(on.rect, off.rect, 'layout is identical either way');
  assert.equal(on.docH, off.docH, 'so is the page height');
  assert.ok(on.raf > off2.raf, 'rAF keeps ticking when painted too');
  assert.equal(await page.evaluate(() => window.__xy.setPaint(true)), true);
  assert.equal((await state()).opacity, '0', 'and off again');
});

test('v0.144: the rule never reaches the visitor, and the style signature does not change when painting is toggled', { timeout: 60000 }, async (t) => {
  const browser = await launch(t);
  if (!browser) return;
  const origin = pageServer(t, PAGE);
  await once(origin, 'listening');
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 600 });
  await page.evaluateOnNewDocument(HELPERS);
  await page.goto('http://127.0.0.1:' + origin.address().port + '/', { waitUntil: 'load' });
  await sleep(400);
  const res = await page.evaluate(async (rule) => {
    const snap = await window.__xy.snapshotReal(false, false);
    const sigs = [window.__xy.cssSig()];
    window.__xy.setPaint(false); sigs.push(window.__xy.cssSig());
    window.__xy.setPaint(true); sigs.push(window.__xy.cssSig());
    return { css: snap.css, sigs, sigInSnap: snap.cssSig, leak: snap.css.includes(rule) || /html\{opacity:0/.test(snap.css), leakHtml: /__xyNoPaint|__xySetPaint|__xyInstallNoPaint/.test(snap.html) };
  }, RULE);
  assert.equal(res.leak, false, 'the snapshot CSS does not contain the no-paint rule');
  assert.equal(res.leakHtml, false, 'neither does the snapshot HTML');
  assert.ok(/#b\s*\{[^}]*outline:\s*(?:#000|rgb\(0,\s*0,\s*0\)) solid 6px/.test(res.css), "the page's own constructed stylesheet is still delivered. css=" + res.css.slice(0, 500));
  assert.ok(new Set(res.sigs).size === 1, 'cssSig is the same painted or not (otherwise the 1Hz poll would re-snapshot every second): ' + JSON.stringify(res.sigs));
  assert.equal(res.sigs[0], res.sigInSnap, 'the baseline taken inside the snapshot matches');
  // 页面整体替换 adoptedStyleSheets（SPA 常见写法）：不绘制样式表要被补回来
  const after = await page.evaluate(() => {
    const other = new CSSStyleSheet(); other.replaceSync('p{color:#456}');
    document.adoptedStyleSheets = [other];
    const gone = ![...document.adoptedStyleSheets].some((s) => s.__xyNoPaint);
    const opacityWhileGone = getComputedStyle(document.documentElement).opacity;
    window.__xy.cssSig(); // 1Hz 巡检顺带补回
    return { gone, opacityWhileGone, back: [...document.adoptedStyleSheets].some((s) => s.__xyNoPaint), opacity: getComputedStyle(document.documentElement).opacity, n: document.adoptedStyleSheets.length };
  });
  assert.deepEqual(after, { gone: true, opacityWhileGone: '1', back: true, opacity: '0', n: 2 }, 'a page that replaces its adopted stylesheets loses the sheet until the next poll, then gets it back');
  // 子框架不装：规则只在顶层文档
  const frame = await page.evaluate(async () => {
    const f = document.createElement('iframe'); f.srcdoc = '<p>frame</p>'; document.body.appendChild(f);
    await new Promise((r) => { f.onload = r; });
    return { sheets: f.contentDocument.adoptedStyleSheets.length, opacity: getComputedStyle(f.contentDocument.documentElement).opacity };
  });
  assert.deepEqual(frame, { sheets: 0, opacity: '1' }, 'iframes are left alone');
});

test('v0.144: a screenshot taken right after painting is restored shows the page, every time', { timeout: 60000 }, async (t) => {
  const browser = await launch(t);
  if (!browser) return;
  const origin = pageServer(t, PAGE);
  await once(origin, 'listening');
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 600 });
  await page.evaluateOnNewDocument(HELPERS);
  await page.goto('http://127.0.0.1:' + origin.address().port + '/', { waitUntil: 'load' });
  await sleep(400);
  const cdp = await page.createCDPSession();
  const size = async () => (await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80, clip: { x: 0, y: 0, width: 800, height: 600, scale: 1 } })).data.length;
  const blank = await size();
  const seen = [];
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => window.__xy.setPaint(false)); // captureShot 的做法：恢复后立刻截
    const painted = await size();
    await page.evaluate(() => window.__xy.setPaint(true));
    const again = await size();
    seen.push([painted, again]);
  }
  const shown = '\n--- jpeg bytes per round [painted, switched off again] ---\n' + JSON.stringify({ blank, seen });
  assert.ok(blank < 8000, 'not painting gives a (near) empty image: ' + blank + shown);
  for (const [painted, again] of seen) {
    assert.ok(painted > Math.max(8000, blank * 3), 'a screenshot after restoring painting is the real page' + shown);
    assert.ok(again < painted / 2, 'and switching it off again empties it' + shown);
  }
});

// ---- 整个引擎（会话）----
async function host(t, opts) {
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(opts.html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 4, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } }, ...opts.engine });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const open = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = []; const tiles = []; const frames = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'canvas-tile') tiles.push({ id: m.id, url: m.url, w: m.w, h: m.h });
      if (m.type === 'dom-snapshot' && m.frame && Array.isArray(m.frame.tiles)) frames.push(m.frame.tiles);
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    next((m) => m.type === 'session' || m.type === 'error', 6000)
      .then((m) => resolve({ ws, type: m.type, next, inbox, tiles, frames, stop: () => { clearInterval(ping); ws.terminate(); } }), reject);
  });
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 150)).join('\n');
  return { open, tail, lines };
}

test('v0.144: a dom session paints nothing on the server, the visitor never sees the rule, and a canvas tile taken by screenshot still carries the picture', { timeout: 90000 }, async (t) => {
  const h = await host(t, { html: CANVAS_PAGE, engine: {} }); // noPaint 缺省开
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  assert.ok(h.lines.some((l) => l.includes('[paint  ] dom pages are not painted (noPaint=opacity)')), 'the engine says at startup that dom pages are not painted');
  const snap = await a.next((m) => m.type === 'dom-snapshot', 20000);
  assert.ok(!String(snap.css || '').includes('opacity:0 !important') && !String(snap.css || '').includes('html{opacity:0'), 'the no-paint rule is not in the snapshot CSS');
  assert.ok(!String(snap.html || '').includes('__xy'), 'nor is any helper state in the HTML');
  await a.next((m) => m.type === 'sync-ready', 20000);
  // 直读两拍不变 + rAF 在动 → 引擎把画布切到截图通道（日志为证）；那张截图瓦片必须是有画面的
  const switched = await until(() => h.lines.some((l) => l.includes('dataUrl stale x2 + rAF active -> screenshot mode')), 20000);
  const shown = () => h.tail() + '\n--- canvas tiles seen (url bytes) ---\n' + JSON.stringify(a.tiles.map((x) => [x.url ? x.url.length : 0, (x.url || '').slice(0, 22)]));
  assert.ok(switched, 'the engine moved the canvas to the screenshot channel' + shown());
  await until(() => a.tiles.length >= 2, 15000);
  assert.ok(a.tiles.length >= 2, 'the direct-read tile and then the screenshot tile arrive' + shown());
  assert.ok(new Set(a.tiles.map((x) => x.url)).size >= 2, 'the screenshot differs from the direct read (white background composited in)');
  for (const x of a.tiles) assert.ok(x.url.length > 3000, 'every tile carries the picture — a screenshot taken without restoring painting would be a few hundred bytes' + shown());
  a.stop();
});

test('v0.144: a frame-mode session paints as before — the full-page frame sheet shows the page', { timeout: 90000 }, async (t) => {
  const h = await host(t, { html: PAGE, engine: { defaultMode: 'frame' } });
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  const mode = await a.next((m) => m.type === 'mode', 30000);
  assert.equal(mode.mode, 'frame');
  assert.equal(a.frames.length, 1, 'one full snapshot so far' + h.tail());
  const bands = a.frames[0];
  const bytes = bands.reduce((s, b) => s + (b.url ? b.url.length : 0), 0);
  const shown = h.tail() + '\n--- frame bands (bytes each) ---\n' + JSON.stringify(bands.map((b) => (b.url || '').length));
  assert.ok(bands.length >= 2 && bytes > 20000, 'the frame sheet is a painted page, not an empty one' + shown);
  a.stop();
});

test('v0.144: pixel skin (XY_PIXEL_SKIN=1) is a full-page screenshot too — it still shows the page', { timeout: 90000 }, async (t) => {
  const prev = process.env.XY_PIXEL_SKIN;
  process.env.XY_PIXEL_SKIN = '1';
  t.after(() => { if (prev === undefined) delete process.env.XY_PIXEL_SKIN; else process.env.XY_PIXEL_SKIN = prev; });
  const h = await host(t, { html: PAGE, engine: {} });
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  const skin = await a.next((m) => m.type === 'pixel-skin', 30000);
  assert.ok(skin.url && skin.url.length > 12000, 'the skin carries the painted viewport' + h.tail() + '\n--- skin bytes ---\n' + (skin.url ? skin.url.length : 0));
  a.stop();
});

test('v0.144: a click still lands on the element while the server page is not painted', { timeout: 90000 }, async (t) => {
  // 点按钮 = 哈希跳转：服务端跟着推 location（能在消息里看到），证明按下/抬起按坐标命中了这个元素
  const html = PAGE.replace('<div id="b"></div>', '<div id="b"></div><a id="btn" href="#clicked" style="position:absolute;left:560px;top:260px;width:140px;height:50px">go</a>');
  const h = await host(t, { html, engine: {} });
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  const snap = await a.next((m) => m.type === 'dom-snapshot', 20000);
  await a.next((m) => m.type === 'sync-ready', 20000);
  a.inbox.length = 0; // 只看点击之后的 location
  const tag = /<a [^>]*id="btn"[^>]*>/.exec(snap.html);
  assert.ok(tag, 'the link is in the snapshot');
  const idm = /data-xy-id="(\d+)"/.exec(tag[0]);
  assert.ok(idm, 'and carries its mirror id: ' + tag[0]);
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'move', x: 630, y: 285 }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'down', x: 630, y: 285, button: 'left', aid: Number(idm[1]), ax: 560, ay: 260 }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'up', x: 630, y: 285, button: 'left' }));
  const loc = await a.next((m) => m.type === 'location' && /#clicked/.test(String(m.url)), 8000).then(() => true, () => false);
  assert.ok(loc, 'the click reached the link: the hash navigation was reported' + h.tail() + '\n--- locations after the click ---\n' + JSON.stringify(a.inbox.filter((x) => x.type === 'location').map((x) => x.url)));
  a.stop();
});

const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(50); return check(); };
