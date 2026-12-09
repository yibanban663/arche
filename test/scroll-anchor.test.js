'use strict';
// v0.171 镜像文档不做滚动锚定。
// 浏览器的滚动锚定（overflow-anchor，缺省开）在滚动容器上方的内容变了时调整滚动位置，让看的那一块不动。
// 直接打开时只有源站页面自己锚定一次，位置由 scroll-sync 带到镜像；镜像文档拿到补丁后再锚定一次是镜像多出来的：
// 它把自己的调整当成访客的滚动报回源站（按位置判回声只认 scroll-sync 写进去的位置），源站再动、再发补丁，两边互相放大。
// 典型虚拟列表（没有预渲染行，窗口第一行就是视口第一行）滚一下就跑飞：访客滚到第 47 行，源站页面跑到第 1490 行还在跑
//（引擎仓库通用性基准 vlist）。现在规则放在镜像文档的一张构造样式表里（*{overflow-anchor:none}）：不进 DOM，
// 整页重建也在；源站页面照旧按它自己的行为锚定。这个属性不继承，滚动容器只看自己身上的值（实测只在 html 上设 none，
// 里面的容器照样锚定、照样跑飞），所以用通配选择器；页面自己给某个元素写了 overflow-anchor 的，按页面的来。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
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
const client = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 一万行、20 行窗口、行高 29 的虚拟列表（与基准的页面同构；行高写死，不随字体变）：滚到哪一行，由页面脚本写进 #report
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>'
  + 'body{margin:20px;font:13px sans-serif}#vwrap{height:320px;overflow-y:auto;border:1px solid #ccd;position:relative}'
  + '.vrow{height:29px;box-sizing:border-box;border-bottom:1px solid #eef;padding:0 10px;line-height:28px;white-space:nowrap;overflow:hidden}'
  + '#report{margin-top:10px;font-family:monospace;background:#f4f6fa;padding:8px}</style></head><body>'
  + '<div id="vwrap"><div id="vinner"><div id="spacer-top"></div><div id="vwin"></div><div id="spacer-bot"></div></div></div>'
  + '<div id="report">REPORT:</div>'
  + '<script>'
  + 'const TOTAL = 10000, WIN = 20, RH = 29;'
  + 'const vwrap = document.getElementById("vwrap"), vwin = document.getElementById("vwin");'
  + 'const st = document.getElementById("spacer-top"), sb = document.getElementById("spacer-bot");'
  + 'let updates = 0, first = 0;'
  + 'const render = () => {'
  + '  first = Math.max(0, Math.min(TOTAL - WIN, Math.floor(vwrap.scrollTop / RH)));'
  + '  let html = "";'
  + '  for (let i = first; i < first + WIN; i++) html += "<div class=\\"vrow\\">#" + i + "</div>";'
  + '  vwin.innerHTML = html;'
  + '  st.style.height = (first * RH) + "px";'
  + '  sb.style.height = Math.max(0, (TOTAL - first - WIN) * RH) + "px";'
  + '  updates++;'
  + '  document.getElementById("report").textContent = "REPORT:first=" + first + ";updates=" + updates;'
  + '};'
  + 'vwrap.addEventListener("scroll", () => requestAnimationFrame(render), { passive: true });'
  + 'render();'
  + '</script></body></html>';

test('v0.171: the mirror document carries a constructed sheet that switches scroll anchoring off, outside the DOM', () => {
  const at = client.indexOf('function ensureMirrorDoc(docType) {'); // v0.175 起带文档类型参数（镜像文档按源站的文档类型建）
  assert.ok(at > 0, 'ensureMirrorDoc exists');
  const body = client.slice(at, client.indexOf('\n}\n', at));
  assert.ok(body.includes("sh.replaceSync('*{overflow-anchor:none}');"), 'the rule reaches every element — the property is not inherited, so each scroll container of the mirror document has to carry it');
  assert.ok(body.includes("doc.adoptedStyleSheets = [...(adopted || []), doc.__xyAnchorSheet];"), 'as an adopted sheet of the mirror document');
  assert.ok(body.includes('if (!doc.__xyAnchorSheet) {'), 'built once');
  assert.ok(body.includes('if (doc.__xyAnchorSheet && !(adopted && adopted.includes(doc.__xyAnchorSheet)))'), 'and put back if something replaced the list');
  const helpers = fs.readFileSync(path.join(__dirname, '..', 'lib', 'page-helpers.js'), 'utf8');
  assert.ok(!helpers.includes('overflow-anchor'), 'the origin page keeps the anchoring it has when opened directly');
});

async function visitor(t) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    server.closeAllConnections(); origin.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); await new Promise((resolve) => origin.close(resolve));
  });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  await vp.bringToFront();
  // 访客端发出去的 scroll 条数（访客每滚一下，立即一条 + 90ms 后尾随一条）
  let sent = 0;
  const cdp = await vp.createCDPSession();
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketFrameSent', ({ response }) => { try { const j = JSON.parse(response.payloadData); if (j.type === 'scroll' && Array.isArray(j.inner)) sent++; } catch (e) {} });
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const frameOf = async () => (await vp.$('#mirrorFrame')).contentFrame();
  // 镜像文档不带脚本，里面的定时器不跑：等待一律在这边反复求值
  const until = async (pred, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { let ok = false; try { ok = pred(await frameOf()); } catch (e) {} if (ok) return true; await sleep(100); } return false; };
  const report = async () => { try { const f = await frameOf(); const h = await f.$('#report'); return h ? h.evaluate((e) => e.textContent) : null; } catch (e) { return null; } };
  const top = async () => { try { const f = await frameOf(); const h = await f.$('#vwrap'); return h ? h.evaluate((e) => Math.round(e.scrollTop)) : null; } catch (e) { return null; } };
  const tail = async (extra) => '\n--- mirror report / top: ' + (await report().catch((e) => 'ERR ' + e.message)) + ' / ' + (await top().catch((e) => 'ERR ' + e.message)) + ' ; scroll messages sent: ' + sent
    + '\n--- mirror body children (id or tag): ' + (await frameOf().then((f) => f.evaluate(() => [...document.body.children].map((e) => e.id || e.tagName).join(','))).catch((e) => 'ERR ' + e.message))
    + '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-12).map((l) => l.slice(0, 150)).join('\n') + (extra ? '\n' + extra : '');
  return { frameOf, until, report, top, tail, sent: () => sent };
}

test('v0.171: scrolling a virtual list through the mirror ends where the visitor scrolled — the mirror adds no scroll of its own', { timeout: 120000 }, async (t) => {
  const v = await visitor(t);
  if (!v) return;
  assert.ok(await v.until(async (f) => !!(await f.$('#vwrap')), 15000), 'the mirror shows the page' + await v.tail());
  let anchor = null;
  for (let i = 0; i < 20 && !anchor; i++) { // 整页重拍的那一下元素会换成新的：读到为止
    anchor = await v.frameOf().then((f) => f.evaluate(() => { const w = document.getElementById('vwrap'); return w ? [getComputedStyle(document.documentElement).overflowAnchor, getComputedStyle(w).overflowAnchor] : null; })).catch(() => null);
    if (!anchor) await sleep(100);
  }
  assert.deepEqual(anchor, ['none', 'none'], 'anchoring is off for the mirror page and for the scroll container inside it' + await v.tail());
  await sleep(1200);
  const scrollBy = async (px) => { await v.frameOf().then((f) => f.evaluate((x) => { document.getElementById('vwrap').scrollTop += x; }, px)); };
  await scrollBy(29 * 12); await sleep(1400);
  await scrollBy(29 * 25); await sleep(1400);
  const before = v.sent();
  for (let i = 0; i < 10; i++) { await scrollBy(29); await sleep(500); }
  await sleep(1200);
  // 一共滚了 1363px：正好是第 47 行的行首
  assert.equal((/^REPORT:first=(\d+)/.exec((await v.report()) || '') || [])[1], '47', 'the server-side page shows the row the visitor scrolled to (1363px is the top of row 47)' + await v.tail());
  assert.equal(await v.top(), 1363, 'and so does the mirror' + await v.tail());
  // 10 次滚动，每次“立即一条 + 尾随一条”：镜像自己没有多报
  assert.ok(v.sent() - before <= 24, 'the mirror reported the visitor’s 10 scrolls and nothing else' + await v.tail());
});
