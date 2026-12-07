'use strict';
// v0.146 首帧不许等页面里的框架。
// 现场（测试机的临时网关跑 CSDN）：导航 3 秒多就完成了，页面主线程也不忙（快照本身 180ms），首帧却等了 90 秒。
// 原因在 puppeteer：exposeFunction 与 goto 都会等页面里每一个“已开始装载”的子框架——前者给框架 Runtime.addBinding、
// 在它的主世界里求值，后者要等子框架也到 DOMContentLoaded。广告框架的请求挂着不回时，首拍前的三次 exposeFunction
// 各等了 30 秒（测试机实测：页面里有 9 个框架时），首跳也曾经等满 20 秒后判建立失败。
// 现在：① 三个上行绑定在页面还是空白页时（装配运行时、首跳之前）就挂好，首帧链路上只剩带超时的兜底；
//      ② 所有导航只等主框架自己的 DOMContentLoaded（gotoDoc / untilMainDcl）。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const after = require('node:test').after;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const stray = [];
const record = (error) => stray.push(error);
process.on('unhandledRejection', record);
after(() => { process.removeListener('unhandledRejection', record); assert.deepEqual(stray.map(String), [], 'no unhandled rejection in this process'); });

// 合成源站页：载入后立刻、250ms、600ms 各插入一个跨源 iframe，地址在源站 B 上，请求挂在那里不回
function pageHtml(portB) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>frames</title></head><body><h1 id="h">main</h1><p>content</p><script>
(function () {
  var n = 0;
  var add = function () {
    var f = document.createElement('iframe');
    f.width = 300; f.height = 150;
    f.src = 'http://127.0.0.1:${portB}/hang?n=' + (++n);
    document.body.appendChild(f);
  };
  setTimeout(add, 0); setTimeout(add, 250); setTimeout(add, 600);
})();
</script></body></html>`;
}

async function openSession(t) {
  // 源站 B：/hang 永不回应（连接一直开着，直到测试结束）
  const held = new Set();
  const originB = http.createServer((req, res) => { held.add(res); req.on('close', () => held.delete(res)); });
  originB.listen(0, '127.0.0.1');
  await once(originB, 'listening');
  const portB = originB.address().port;
  const html = pageHtml(portB);
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(200, { 'content-type': 'image/png' }); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { originB.closeAllConnections(); await new Promise((r) => originB.close(r)); origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  const lines = [];
  const t0 = Date.now();
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {},
    // 框架的请求要真发出去并挂在源站那里：源站 B 放行（被策略拦掉的框架会落到错误页，立刻就有上下文，复现不了）
    requestOrigins: ['http://127.0.0.1:' + portB], readMemory: () => null,
    logger: { log() { lines.push({ at: Date.now() - t0, text: Array.prototype.map.call(arguments, (a) => String(a)).join(' ') }); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const res of held) { try { res.destroy(); } catch (e) {} }
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    originB.closeAllConnections(); origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((r) => originB.close(r)); await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  t.after(() => socket.terminate());
  await once(socket, 'open');
  const messages = [];
  socket.on('message', (raw) => { try { const m = JSON.parse(raw.toString()); m.__at = Date.now() - t0; messages.push(m); } catch (e) {} });
  socket.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' }));
  return { lines, texts: () => lines.map((l) => l.text), messages, held };
}

test('v0.146: the upstream bindings are exposed while the page is still blank, and every navigation only waits for the main frame', () => {
  const define = serverSource.indexOf('const exposeUpstreamBindings = () => {');
  const attach = serverSource.indexOf('attachPageRuntime = async () => {');
  const firstNav = serverSource.indexOf('await gotoDoc(page, initialUrl);');
  assert.ok(define > 0 && attach > define && firstNav > attach, 'bindings are defined before the runtime attach, which comes before the first navigation');
  assert.ok(serverSource.includes("try { await withTimeout(exposeUpstreamBindings(), 8000, 'expose'); } catch (e) {"), 'the runtime attach exposes them first (under a timeout, without failing the attach)');
  assert.ok(serverSource.includes("if (domExposed || typeof page.exposeFunction !== 'function') return Promise.resolve(true);"), 'exposing once per page');
  assert.ok(serverSource.includes('    if (!exposing) {'), 'a second caller shares the exposure that is still in flight (exposing twice would throw "already exists")');
  // 首帧链路上的兜底带超时：挂不上就按这一拍没拍成处理，不无限等
  for (const [name, tag] of [['__xyPatch', 'exposePatch'], ['__xyScrollPing', 'exposePing'], ['__xyCanvasOps', 'exposeCanvas']]) {
    assert.ok(serverSource.includes("withTimeout(page.exposeFunction('" + name + "', "), name + ' is exposed under a timeout');
    assert.ok(serverSource.includes("8000, '" + tag + "');"), tag + ' has an 8s cap');
  }
  assert.equal((serverSource.match(/page\.exposeFunction\(/g) || []).length, 3, 'every exposure sits inside exposeUpstreamBindings');
  // 导航：puppeteer 的 Promise 与主框架的 domcontentloaded 事件赛跑；源码里只有 gotoDoc 自己直接调 page.goto
  const helper = serverSource.slice(serverSource.indexOf('function untilMainDcl(page, start) {'), serverSource.indexOf('async function runSession(ws, req, lifecycle) {'));
  assert.ok(helper.includes("page.once('domcontentloaded', onDcl);") && helper.includes('return Promise.race([nav, dcl])'), 'the navigation promise is raced against the main frame event');
  assert.ok(helper.includes('nav.catch(() => {});'), 'a late timeout of the puppeteer promise is not an error');
  assert.ok(helper.includes("page.off('domcontentloaded', onDcl);"), 'the listener is removed');
  assert.ok(serverSource.includes("const gotoDoc = (page, url, timeout = 20000) => untilMainDcl(page, () => page.goto(url, { waitUntil: 'domcontentloaded', timeout }));"), 'gotoDoc keeps the navigation timeout');
  assert.equal((serverSource.match(/page\.goto\(/g) || []).length, 1, 'no navigation path waits through puppeteer goto any more');
  assert.equal((serverSource.match(/gotoDoc\(page, /g) || []).length, 5, 'first navigation, revive, deep link, address bar, history fallback');
  assert.equal((serverSource.match(/untilMainDcl\(page, \(\) => (?:page\.reload|fn\.call|back\.call)/g) || []).length, 3, 'reload, back and forward only wait for the main frame too');
  assert.ok(serverSource.includes("if (tSnapA - tSnap0 >= 2000) logger.log('[snap   ] pre slow: '"), 'a slow pre-snapshot phase is broken down in the log');
});

test('v0.146: a page that keeps loading cross-origin frames still gets its first frame quickly', { timeout: 60000 }, async (t) => {
  const s = await openSession(t);
  if (!s) return;
  let snapshot = null;
  for (const end = Date.now() + 25000; !snapshot && Date.now() < end;) { snapshot = s.messages.find((m) => m.type === 'dom-snapshot') || null; if (!snapshot) await new Promise((r) => setTimeout(r, 50)); }
  const texts = s.texts();
  const shown = '\n--- engine log ---\n' + texts.filter((l) => !l.startsWith('[net') && !l.startsWith('[policy] blocked')).slice(0, 60).map((l) => l.slice(0, 170)).join('\n')
    + '\n--- visitor messages ---\n' + s.messages.map((m) => m.type + (m.code ? ':' + m.code : '')).join(' ');
  assert.ok(snapshot, 'the visitor receives a snapshot although frames of the page are still loading' + shown);
  assert.ok(snapshot.__at < 15000, 'the first frame is not held back by loading frames (took ' + snapshot.__at + 'ms)' + shown);
  assert.ok(s.held.size >= 1, 'the frames really were still loading (held requests: ' + s.held.size + ')');
  // 快照与 sync-ready 是先后两帧：等到它到（引擎在首帧之后紧接着发；这里只是防着正好读在两帧之间）
  for (const end = Date.now() + 3000; !s.messages.some((m) => m.type === 'sync-ready') && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  assert.ok(s.messages.some((m) => m.type === 'sync-ready'), 'the session reaches sync-ready');
  assert.ok(!s.messages.some((m) => m.type === 'error'), 'no error is reported' + shown);
  // 之后页面还在往外挂框架：首帧就是主文档本身（绑定是空白页时挂的，新文档由预载脚本带上）
  assert.equal(typeof snapshot.html, 'string');
  assert.ok(snapshot.html.includes('<h1'), 'the snapshot carries the main document');
});
