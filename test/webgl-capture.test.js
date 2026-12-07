'use strict';
// v0.169 画布捕获循环判定“动画”看的是连续变化的次数，而第一张捕获都是全分辨率 PNG，从第二张起只要第一张算“变过”就换拍法
// （v0.83 内容率快道：截图改 JPEG，宽画布直读改半分辨率）。拍法不同的两张解码出来必然不同——JPEG 有压缩噪声、半分辨率连
// 尺寸都不一样——于是拍过两张的静止画布也“连续变化到 2”，被判成动画。
// 帧流（像素直出的动画通道）按文档序取第一个“动画画布”当目标，其余的置成透明占位：不动的画布排前面时就被选上，
// 真正在动的那个反而不动（引擎仓库的通用性基准 canvas：动画位 4 秒 0 次更新，不动的那个每秒 3.75 次）。
// 现在拍法换了的这一张只重建比对基线，不计作一次变化（瓦片照发）。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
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
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const canvasLib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'canvas.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 较新的 Chrome 默认不给软件 WebGL（getContext('webgl') 返回 null）。引擎所在的镜像里那版还能用；本机核对这一条时
// 用 XY_TEST_SWIFTSHADER=1 给服务端浏览器加上开关。页面自己把有没有 WebGL 写进 DOM，没有就跳过
const FORCE_GL = process.env.XY_TEST_SWIFTSHADER === '1';

test('v0.169: a capture taken in a different mode than the previous one re-baselines instead of counting as a change', () => {
  const at = source.indexOf("const fmt = (usedData ? 'data' : 'shot')");
  assert.ok(at > 0, 'the capture loop knows how each capture was taken');
  const block = source.slice(at, at + 1700);
  assert.ok(block.includes('const switched = !!sig && prevFmt !== undefined && prevFmt !== fmt;'), 'a different mode (direct read / screenshot, PNG / JPEG, resolution) is a switch');
  assert.ok(block.includes("if (switched) sigs.baseline(sigKey, sig, Date.now(), it.kind === 'elbit');"), 'a switch only re-baselines');
  assert.ok(block.includes("else changed = sigs.record(sigKey, sig, Date.now(), { elbit: it.kind === 'elbit' });"), 'anything else is compared as before');
  assert.ok(block.includes('if (!switched && !changed) {') && block.includes('if (!switched) {'), 'an unchanged capture still goes through the unchanged branch; the change counter is touched by real changes only');
  assert.ok(block.includes('animStreak.set(sigKey, (animStreak.get(sigKey) || 0) + 1); // v0.64 连续变化计数'), 'and still increments for one');
  assert.ok(block.includes('const prevFmt = lastFmt.get(sigKey);') && source.includes('const lastFmt = new Map(); // v0.169'), 'the previous mode is remembered per canvas');
  // 瓦片照发：发送段之前只有“没变”那一支里的一个 continue（拍法换了的那张不走它）
  const send = block.indexOf('if (ws.readyState === 1) {');
  assert.ok(send > 0 && (block.slice(0, send).match(/continue;/g) || []).length === 1, 'only an unchanged capture skips the send');
  assert.ok(canvasLib.includes('baseline(key, sig, now, elbit) {') && canvasLib.includes('sigs.set(key, { ...sig, unchanged: 0, nextAt: elbit ? now + 500 : 0 });'), 'createCanvasSigs can take a baseline without comparing');
});

test('v0.169: a still WebGL canvas is never taken for an animation — the canvas that really animates is the one that keeps updating', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  // 帧流的每一帧要经 sharp 裁剪，没有 sharp 的环境里开不出帧流（镜像里和 CI 里有）；那时只核对“没选错目标”
  const hasSharp = (() => { try { require.resolve('sharp', { paths: [path.join(__dirname, '..')] }); return true; } catch (e) { return false; } })();
  // 两个 WebGL 画布：#still 只在开头画一次（200 个颜色各异的 6×6 小方块——压不动，与透明空图差得远），#anim 每帧换底色；
  // 页面的 rAF 循环兼作心跳（捕获循环靠它知道页面在动）。不动的排在前面：这正是此前被选成帧流目标的那个位置
  const html = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}canvas{margin:20px}</style></head><body>'
    + '<div id="glstat">GLSTAT:?</div>'
    + '<canvas id="still" width="120" height="60"></canvas><canvas id="anim" width="120" height="60"></canvas>'
    + '<script>'
    + 'const s = document.getElementById("still").getContext("webgl");'
    + 'document.getElementById("glstat").textContent = "GLSTAT:" + (s ? "ok" : "no");'
    + 'if (s) { s.enable(s.SCISSOR_TEST); for (let i = 0; i < 200; i++) { s.scissor((i * 7) % 114, (i * 13) % 54, 6, 6); s.clearColor(((i * 41) % 255) / 255, ((i * 91) % 255) / 255, ((i * 151) % 255) / 255, 1); s.clear(s.COLOR_BUFFER_BIT); } }'
    + 'const a = s ? document.getElementById("anim").getContext("webgl") : null; let ph = 0;'
    + '(function loop() { if (a) { ph += 0.2; a.clearColor(0.9, 0.4 + 0.4 * Math.sin(ph), 0.2, 1); a.clear(a.COLOR_BUFFER_BIT); } requestAnimationFrame(loop); })();'
    + '</script></body></html>';
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: { ...(EXE ? { executablePath: EXE } : {}), ...(FORCE_GL ? { args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--enable-unsafe-swiftshader'] } : {}) },
    width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const tiles = []; let snapHtml = '';
  // 快照里两个画布各是一个 img（带 data-xy-id），按文档序：先是 #still，后是 #anim
  const canvasIds = () => [...snapHtml.matchAll(/<img\b[^>]*\bdata-xy-canvas\b[^>]*>/g)].map((m) => Number(/data-xy-id="(\d+)"/.exec(m[0])?.[1])).filter((n) => Number.isInteger(n));
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-20).map((l) => l.slice(0, 160)).join('\n')
    + '\n--- canvas nodes in the snapshot (data-xy-id, in document order) ---\n' + JSON.stringify(canvasIds())
    + '\n--- tiles (id, bytes, mime) ---\n' + JSON.stringify(tiles.slice(0, 40).map((x) => [x.id, x.len, x.mime]));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  ws.on('error', () => {});
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
    if (m.type === 'dom-snapshot' && m.html) snapHtml = m.html;
    if (m.type === 'canvas-tile') tiles.push({ at: Date.now(), id: m.id, len: (m.url || '').length, mime: /^\w+\/\w+;/.exec((m.url || '').slice(5, 30))?.[0] || '' });
  });
  const first = await new Promise((resolve, reject) => {
    ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    ws.on('message', function f(d) { let m; try { m = JSON.parse(String(d)); } catch (e) { return; } if (m.type === 'session' || m.type === 'error') { ws.off('message', f); resolve(m); } });
    setTimeout(() => reject(new Error('no session')), 8000);
  });
  t.after(() => ws.terminate());
  assert.equal(first.type, 'session', 'the visitor gets a session' + tail());
  const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
  t.after(() => clearInterval(ping));
  const until = async (pred, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { if (pred()) return true; await sleep(100); } return false; };
  assert.ok(await until(() => /GLSTAT:(ok|no)/.test(snapHtml) && canvasIds().length >= 2, 15000), 'the snapshot shows the page and names both canvases' + tail());
  if (/GLSTAT:no/.test(snapHtml)) { ws.terminate(); t.skip('服务端浏览器没有 WebGL（较新的 Chrome 要显式允许软件 WebGL）' + tail()); return; }
  const [still, anim] = canvasIds();
  assert.notEqual(still, anim);
  // 给捕获循环时间走完“首拍 → 第二拍（换拍法）→ 第三拍 → 判定动画 → 开帧流”
  await sleep(6000);
  const of = (id) => tiles.filter((x) => x.id === id);
  const placeholder = (x) => x.len < 130; // 透明占位是一张 1×1 的图（一百来字节）
  const stills = of(still), anims = of(anim);
  assert.ok(stills.length >= 1, 'the still canvas was captured' + tail());
  assert.ok(stills.every((x) => x.len > 1200), 'every tile of the still canvas carries the picture (200 coloured squares)' + tail());
  assert.ok(stills.length <= 6, 'a canvas that does not change is captured a few times (first picture, then one per re-baseline), not streamed' + tail());
  assert.ok(anims.length >= 3, 'the animating canvas is captured more than once' + tail());
  assert.ok(!anims.some(placeholder), 'the animating canvas is never replaced by the transparent placeholder' + tail());
  if (hasSharp) assert.ok(anims.length >= 8, 'the animating canvas keeps updating (fast lane, default 4 a second)' + tail());
  ws.terminate();
});
