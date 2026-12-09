'use strict';
// v0.179 滚动同步的两处竞争（真实 Chromium；没有可用的 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；
// XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里）。
// ① 镜像里访客刚一滚，到滚动事件派发到访客端的监听之间（正常一帧；访客页面正忙着打补丁时更久），镜像里已经是新位置、
//    访客端还不知道。服务端每秒一次的兜底位置上报（源站页面把自己的滚动位置报上来）正好落在这一段里时带的是旧位置，
//    访客端照旧写回，镜像被拽回去——紧接着的点击就落在别的元素上（doctype-mode 的用例在机器忙时红：访客滚到底部去点
//    输入框，点到的是留白块）。现在本地滚得动的滚轮先打上“本地滚动活跃”标记；转给源站的滚轮（本地滚不动的那种）不打，
//    源站页面随后自己的滚动照常同步过来。
// ② 访客端上报的滚动位置与源站页面上报的写法不同（内部容器：一边 {id, top, left}，一边还带 path），引擎比对时永远对不上，
//    内部有滚动容器的页面上兜底上报每秒都发。现在两边同一个写法：位置没变就不发。
// 源站页面按 /cmd 的答复做两件事（动一下并把自己的位置报上来、自己滚一下），做完经 /did 回话；访客页面把镜像文档的滚动事件在
// 捕获阶段拦掉（见 setup 里的 holdScrollEvents），等于把“滚动事件还没派发到监听”的那一段要停多久就停多久。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#tall{height:4000px;background:linear-gradient(#fff,#ccc)}</style></head>'
  + '<body><div id="tall"></div><script>'
  + 'setInterval(() => { fetch("/cmd", { cache: "no-store" }).then((r) => r.text()).then((t) => {'
  + '  if (t === "ping" && window.__xyScrollPingNow) { window.scrollTo(0, 1); window.__xyScrollPingNow(true); fetch("/did?k=ping", { cache: "no-store" }); }'
  + '  if (t === "scroll" && Math.round(window.scrollY) === 0) { window.scrollTo(0, 600); fetch("/did?k=scroll", { cache: "no-store" }); }'
  + '}).catch(() => {}); }, 15);'
  + 'window.addEventListener("wheel", (e) => { fetch("/did?k=wheel-" + Math.round(e.deltaY), { cache: "no-store" }); }, { passive: true });'
  + 'var lastY = -1; window.addEventListener("scroll", () => { var y = Math.round(window.scrollY); if (y !== lastY) { lastY = y; fetch("/did?k=sy-" + y, { cache: "no-store" }); } }, { passive: true });'
  + '</script></body></html>';
const BOX = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#box{height:200px;overflow:auto;border:1px solid #ccd}#box div{height:2000px}</style></head>'
  + '<body><div id="box"><div>box content</div></div><script>'
  + 'document.getElementById("box").addEventListener("scroll", () => { fetch("/did?k=box-" + Math.round(document.getElementById("box").scrollTop), { cache: "no-store" }); }, { passive: true });'
  + '</script></body></html>';

async function setup(t) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const state = { cmd: '', did: {} };
  const lines = [];
  const origin = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    if (u.pathname === '/cmd') { const c = state.cmd; state.cmd = ''; res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end(c); return; }
    if (u.pathname === '/did') { const k = u.searchParams.get('k') || ''; state.did[k] = (state.did[k] || 0) + 1; res.writeHead(204); res.end(); return; }
    if (u.pathname === '/' || u.pathname === '/box') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(u.pathname === '/box' ? BOX : PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-12).map((l) => l.slice(0, 150)).join('\n');
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await check()) return true; } catch (e) {} await sleep(50); } return false; };
  // 访客页面：镜像文档的页面滚动位置；服务端发来的 scroll-sync 条数（从 WebSocket 帧里数）
  const open = async (path) => {
    const tab = await browser.newPage();
    await tab.setViewport({ width: 800, height: 600 });
    const rec = { syncs: 0 }; // 服务端发来的 scroll-sync 条数
    const cdp = await tab.createCDPSession();
    await cdp.send('Network.enable');
    cdp.on('Network.webSocketFrameReceived', ({ response }) => { try { if (response.payloadData.indexOf('"scroll-sync"') > 0 && JSON.parse(response.payloadData).type === 'scroll-sync') rec.syncs++; } catch (e) {} });
    await tab.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return { tab, rec };
  };
  const pageTop = (tab) => tab.evaluate(() => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; return d && d.scrollingElement ? Math.round(d.scrollingElement.scrollTop) : null; });
  const boxTop = (tab) => tab.evaluate(() => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; const b = d && d.getElementById('box'); return b ? Math.round(b.scrollTop) : null; });
  const built = (tab, id) => until(async () => (await tab.evaluate((i) => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; return !!(d && d.body && d.getElementById(i)); }, id)) === true, 15000);
  // 在镜像文档自己的 window 上、捕获阶段把滚动事件拦掉（window 在传播路径的最前面，晚挂也先于文档上的监听）。
  // 镜像文档是 document.write 写出来的，evaluateOnNewDocument 到不了它，所以要等它建好以后直接挂
  const holdScrollEvents = (tab) => tab.evaluate(() => { const f = document.getElementById('mirrorFrame'); const w = f && f.contentWindow; if (w) w.addEventListener('scroll', (e) => e.stopImmediatePropagation(), true); return !!w; });
  return { state, browser, base, tail, until, open, pageTop, boxTop, built, holdScrollEvents };
}

test('v0.179: a wheel scroll the client has not reported yet is not pulled back by the engine’s periodic position report', { timeout: 90000 }, async (t) => {
  const h = await setup(t); if (!h) return;
  // 滚动事件在捕获阶段就被拦掉：镜像滚了，访客端的滚动监听不知道，也就不会上报——这正是那一小段里的状态，想停多久停多久
  const { tab, rec } = await h.open('/');
  t.after(() => tab.close().catch(() => {}));
  assert.ok(await h.built(tab, 'tall'), 'the mirror shows the page' + h.tail());
  assert.equal(await h.holdScrollEvents(tab), true, 'the scroll events of the mirror document are held back' + h.tail());
  await sleep(1500);
  await tab.mouse.move(400, 300);
  await tab.mouse.wheel({ deltaY: 400 });
  assert.ok(await h.until(async () => (await h.pageTop(tab)) >= 300, 8000), 'the wheel scrolled the mirror (page top ' + await h.pageTop(tab) + ')' + h.tail());
  const before = await h.pageTop(tab), syncsBefore = rec.syncs;
  // 引擎还认为页面在页顶。让源站页面此刻动一下（1 像素）并把自己的位置报上来：位置变了，引擎照旧下发——带的是访客滚动之前的位置。
  // （不动位置、只靠每秒一次的那一次也能复现，但要赶在会话的第一次之前，机器慢时赶不上；所以这里让位置真的变）
  h.state.cmd = 'ping';
  assert.ok(await h.until(() => h.state.did.ping > 0, 8000), 'the origin page sent its position report' + h.tail());
  await sleep(900);
  const after = await h.pageTop(tab);
  assert.equal(rec.syncs - syncsBefore, 1, 'the engine did send its (stale) position exactly once' + JSON.stringify(h.state.did) + h.tail());
  assert.ok(!Object.keys(h.state.did).some((k) => k.startsWith('sy-4')), 'the client never reported the visitor’s scroll (the scroll events are held back), so the engine never wrote it to the origin page' + JSON.stringify(h.state.did));
  assert.ok(Math.abs(after - before) <= 1, 'the mirror keeps the position the visitor scrolled to (' + before + '), it is not pulled back to the one the engine still had (' + after + ')' + h.tail());
});

test('v0.179: a wheel that cannot scroll locally is forwarded, and the scroll the origin page makes afterwards still reaches the mirror', { timeout: 90000 }, async (t) => {
  const h = await setup(t); if (!h) return;
  const { tab } = await h.open('/');
  t.after(() => tab.close().catch(() => {}));
  assert.ok(await h.built(tab, 'tall'), 'the mirror shows the page' + h.tail());
  await sleep(1500);
  await tab.mouse.move(400, 300);
  await tab.mouse.wheel({ deltaY: -300 }); // 已经在页顶，本地滚不动：转给源站
  assert.ok(await h.until(() => (h.state.did['wheel--300'] || 0) > 0, 8000), 'the wheel that cannot scroll locally is forwarded to the origin page' + h.tail());
  h.state.cmd = 'scroll';
  assert.ok(await h.until(() => h.state.did.scroll > 0, 8000), 'the origin page scrolled' + h.tail());
  assert.ok(await h.until(async () => Math.abs((await h.pageTop(tab)) - 600) <= 1, 8000), 'the mirror follows the origin page’s own scroll (page top ' + await h.pageTop(tab) + ')' + h.tail());
});

test('v0.179: with a container the visitor scrolled, the engine’s periodic position report is not sent while nothing moves', { timeout: 90000 }, async (t) => {
  const h = await setup(t); if (!h) return;
  const { tab, rec } = await h.open('/box');
  t.after(() => tab.close().catch(() => {}));
  assert.ok(await h.built(tab, 'box'), 'the mirror shows the page' + h.tail());
  await sleep(1500);
  await tab.mouse.move(400, 100);
  await tab.mouse.wheel({ deltaY: 300 });
  assert.ok(await h.until(() => (h.state.did['box-300'] || 0) > 0, 8000), 'the visitor’s scroll of the container reached the origin page' + h.tail());
  assert.ok(await h.until(async () => Math.abs((await h.boxTop(tab)) - 300) <= 1, 8000), 'the mirror’s container is where the visitor scrolled it' + h.tail());
  // 引擎在访客滚动过 1.5 秒内不发兜底上报；从那以后数 3.3 秒（至少三次每秒一次的检查）
  await sleep(1800);
  const start = rec.syncs;
  await sleep(3300);
  assert.equal(rec.syncs - start, 0, 'nothing moved, so no position report goes down (it used to be one every second: the two sides wrote the position differently)' + h.tail());
});
