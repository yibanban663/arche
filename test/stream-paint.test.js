'use strict';
// v0.170 帧流开着的时候页面必须一直画着。
// v0.144 起 dom 模式的页面不绘制；动画画布的帧流（v0.65，Page.screencast）要的是真画面，所以开流前恢复绘制、停流后再关。
// 但常规捕获通道每给页面上别的画布拍一张截图，250ms 后就把绘制关回去（armPaintRestore 没看帧流开没开）：页面一不画，
// 帧流一帧也来不了（Chrome 156 实测：根元素透明 3 秒 1 帧，画着约 15 帧/秒）。页面上只要还有第二个走截图的画布
//（静止的 WebGL 画布、裁成位图的区域、直读连续两次不变的 2D 画布），动画画布就只在别的画布被重拍的那一小段里有帧
//（引擎仓库通用性基准 canvas：动画位 4 秒 3 次，要求 ≥4 次/秒）。现在帧流开着时这之后的那一次不排，停流时再排。
// 真实 Chromium 的用例没有可用 Chromium 时跳过；帧流要经 sharp 裁剪，没有 sharp 的环境里跳过。
// 较新的 Chrome 默认不给软件 WebGL，本机核对时用 XY_TEST_SWIFTSHADER=1 给服务端浏览器加上开关；页面没有 WebGL 时跳过。
// XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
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
const FORCE_GL = process.env.XY_TEST_SWIFTSHADER === '1';
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasSharp = (() => { try { require.resolve('sharp', { paths: [path.join(__dirname, '..')] }); return true; } catch (e) { return false; } })();
// 两个 WebGL 画布（位图兜底通道，都走截图）：#still 只在开头画一次，排在前面；#anim 每帧换底色。
// 页面的 rAF 循环兼作心跳（捕获循环靠它知道页面在动）。页面自己把有没有 WebGL 写进 DOM
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}canvas{margin:20px}</style></head><body>'
  + '<div id="glstat">GLSTAT:?</div>'
  + '<canvas id="still" width="120" height="60"></canvas><canvas id="anim" width="120" height="60"></canvas>'
  + '<script>'
  + 'const s = document.getElementById("still").getContext("webgl");'
  + 'document.getElementById("glstat").textContent = "GLSTAT:" + (s ? "ok" : "no");'
  + 'if (s) { s.enable(s.SCISSOR_TEST); for (let i = 0; i < 200; i++) { s.scissor((i * 7) % 114, (i * 13) % 54, 6, 6); s.clearColor(((i * 41) % 255) / 255, ((i * 91) % 255) / 255, ((i * 151) % 255) / 255, 1); s.clear(s.COLOR_BUFFER_BIT); } }'
  + 'const a = s ? document.getElementById("anim").getContext("webgl") : null; let ph = 0;'
  + '(function loop() { if (a) { ph += 0.2; a.clearColor(0.9, 0.4 + 0.4 * Math.sin(ph), 0.2, 1); a.clear(a.COLOR_BUFFER_BIT); } requestAnimationFrame(loop); })();'
  + '</script></body></html>';

test('v0.170: painting is not switched off after a capture while the canvas frame stream is on', () => {
  const arm = source.slice(source.indexOf('const armPaintRestore = () => {'), source.indexOf('const armPaintRestore = () => {') + 900);
  assert.ok(arm.includes('if (paintStreamOn) return;'), 'the restore is skipped while the stream is on');
  assert.ok(arm.indexOf('if (paintStreamOn) return;') < arm.indexOf('paintRestoreT = timers.setTimeout('), 'before the timer is armed, not after');
  const scStop = source.slice(source.indexOf('async function scStop() {'), source.indexOf('async function scStop() {') + 520);
  assert.ok(scStop.includes('paintStreamOn = false;') && scStop.includes('armPaintRestore();'), 'and it is armed again when the stream stops');
});

test('v0.170: with a second canvas on the page being re-captured, the animating canvas keeps its frame rate', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  if (!hasSharp) { t.skip('帧流的每一帧要经 sharp 裁剪，这个环境里没有 sharp'); return; }
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  // 基准量的是快档上限（每秒 8 次；缺省 4 次），照基准的条件开
  const prevFps = process.env.XY_TILE_ANIM_FPS;
  process.env.XY_TILE_ANIM_FPS = '8';
  t.after(() => { if (prevFps === undefined) delete process.env.XY_TILE_ANIM_FPS; else process.env.XY_TILE_ANIM_FPS = prevFps; });
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: { ...(EXE ? { executablePath: EXE } : {}), ...(FORCE_GL ? { args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--enable-unsafe-swiftshader'] } : {}) },
    width: 800, height: 600, canvasStream: true, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); await new Promise((resolve) => origin.close(resolve));
  });
  let snapHtml = '';
  const tiles = []; // { at, id, jpeg }
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  ws.on('error', () => {});
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
    if (m.type === 'dom-snapshot' && m.html) snapHtml = m.html;
    if (m.type === 'canvas-tile') tiles.push({ at: Date.now(), id: m.id, jpeg: /^data:image\/jpeg/.test(m.url || ''), len: (m.url || '').length });
  });
  t.after(() => ws.terminate());
  const first = await new Promise((resolve, reject) => {
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    ws.on('message', function f(d) { let m; try { m = JSON.parse(String(d)); } catch (e) { return; } if (m.type === 'session' || m.type === 'error') { ws.off('message', f); resolve(m); } });
    setTimeout(() => reject(new Error('no session')), 8000);
  });
  assert.equal(first.type, 'session', 'the visitor gets a session');
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
  t.after(() => clearInterval(ping));
  // 快照里两个画布各是一个 img（带 data-xy-id），按文档序：先是 #still，后是 #anim
  const canvasIds = () => [...snapHtml.matchAll(/<img\b[^>]*\bdata-xy-canvas\b[^>]*>/g)].map((m) => Number(/data-xy-id="(\d+)"/.exec(m[0])?.[1])).filter((n) => Number.isInteger(n));
  const until = async (pred, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { if (pred()) return true; await sleep(100); } return false; };
  const logTail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-16).map((l) => l.slice(0, 160)).join('\n');
  assert.ok(await until(() => /GLSTAT:(ok|no)/.test(snapHtml) && canvasIds().length >= 2, 15000), 'the snapshot shows the page and names both canvases' + logTail());
  if (/GLSTAT:no/.test(snapHtml)) { ws.terminate(); t.skip('服务端浏览器没有 WebGL（较新的 Chrome 要显式允许软件 WebGL）' + logTail()); return; }
  const [still, anim] = canvasIds();
  assert.notEqual(still, anim);
  let t0 = Date.now(); // 动画画布第一张瓦片的时刻（下面等到之后改写）
  const tail = () => '\n--- tiles for the animating canvas (ms since its first tile, jpeg?, bytes) ---\n' + JSON.stringify(tiles.filter((x) => x.id === anim).map((x) => [x.at - t0, x.jpeg, x.len]))
    + '\n--- tiles for the still canvas ---\n' + JSON.stringify(tiles.filter((x) => x.id === still).map((x) => [x.at - t0, x.jpeg, x.len])) + logTail();
  assert.ok(await until(() => tiles.some((x) => x.id === anim), 15000), 'the animating canvas was captured' + tail());
  t0 = tiles.find((x) => x.id === anim).at;
  // #still 不动：常规通道按退避隔 0.9 / 1.8 / 3.6 秒给它重拍一张截图，第 1–4 秒里就有两三张；帧流有没有被它们掐掉，看第 4–8 秒这一窗
  await until(() => Date.now() - t0 >= 8500, 12000);
  const stills = tiles.filter((x) => x.id === still);
  assert.ok(stills.length >= 1 && stills.length <= 8, 'the still canvas is re-captured now and then, and never taken for an animation' + tail());
  const inWindow = tiles.filter((x) => x.id === anim && x.at - t0 >= 4000 && x.at - t0 <= 8000);
  assert.ok(inWindow.length >= 20, '4 seconds while the other canvas is re-captured: at least 20 frames reach the visitor (8 a second is the cap)' + tail());
  assert.ok(inWindow.every((x) => x.jpeg), 'they come from the frame stream (JPEG half-resolution), not from single captures' + tail());
  ws.terminate();
});
