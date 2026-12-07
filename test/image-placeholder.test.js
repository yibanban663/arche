'use strict';
// v0.156 大图占位（lib/image-placeholder.js）。
// 隔离浏览器里的页面不绘制（v0.144），图片的像素没有人看；可浏览器照样会在某些条件下把图解码出来——图在带变换动画的图层里
// （吸顶页头、轮播）时，数据到齐的那一刻同步解码，把隔离页面的主线程堵住。公司 www 实测：点目录往下滚，页头换进来一张
// 3000×3000 的 PNG（文件只有 84KB），隔离页面的主线程卡 106ms；两张标志图解码后共 150 多 MB 常驻。
// 现在解码后超过阈值的图在隔离浏览器里换成同尺寸的空白 SVG。要保证的是四件事：
//   ① 隔离页面里的排版与真实图片完全一致（naturalWidth / naturalHeight、按比例缩放、文档高度），点击才点得准；
//   ② 访客照常拿到真实图片；
//   ③ 阈值以下的图、开关关掉时，一切照旧；
//   ④ 页面会把图交给画布（裁剪头像、生成分享图、贴图）、有文件选择框、或截图模式时，不换——换了站点脚本拿到的就是空白；
//      闸门关了以后，页面里已经换成占位的 <img> 取回真实图片。
// 真实 Chromium 的用例没有可用浏览器时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { createImagePlaceholder, DEFAULT_THRESHOLD_BYTES, DEFAULT_ASK_MS } = require('../lib/image-placeholder');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const VISITOR_ARGS = ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve().then(() => fn()).catch(() => false);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('超时：' + what);
    await sleep(step);
  }
}
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const serverResponseSafe = (text) => text.includes("imagePlaceholder.repair('screenshot mode')");

// 一张宽的平色 PNG：文件很小、解码后很大（2400×300 解码 2.9MB）
const CRC_TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function pngBytes(w, h, rgba) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (type, data) => { const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([u32(data.length), td, crc]); };
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set(rgba, 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.concat([u32(w), u32(h), Buffer.from([8, 6, 0, 0, 0])])), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
const RED = [200, 30, 30, 255], BLUE = [30, 30, 200, 255], GREEN = [30, 200, 30, 255];
const THRESHOLD = 64 * 1024; // 用例里把阈值压到 64KB：big.png（2.9MB）与 turned.jpg（312KB）在阈值以上，small.png（12KB）与 plain.jpg（156KB 在阈值以下）不在
const BIG = pngBytes(2400, 300, RED), SMALL = pngBytes(64, 48, BLUE);
const turnedJpg = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'img-turned.jpg')), plainJpg = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'img-plain.jpg'));
const ICON = pngBytes(1800, 900, [20, 120, 20, 255]); // 站点图标：浏览器不把它算作“图片”类请求

test('v0.156: the placeholder is wired in — on by default at 16MB, switchable off, dom sessions only, and it never touches what the visitor downloads', () => {
  const serverSource = rd('server.js'), optionsSource = rd('lib/options.js'), placeholderSource = rd('lib/image-placeholder.js'), adapterSource = rd('gateway/mirror.js'), helpersSource = rd('lib/page-helpers.js');
  assert.equal(DEFAULT_THRESHOLD_BYTES, 16 * 1024 * 1024, 'the default threshold is 16MB of decoded pixels (about four million pixels)');
  assert.ok(optionsSource.includes("const imagePlaceholderBytes = options.imagePlaceholderBytes ?? require('./image-placeholder').DEFAULT_THRESHOLD_BYTES;"), 'the option defaults to the module’s threshold');
  assert.ok(optionsSource.includes('imagePlaceholderBytes must be a number between 0 and '), 'and is range-checked');
  assert.ok(adapterSource.includes("imagePlaceholderBytes: envInt('RBI_ENGINE_IMAGE_PLACEHOLDER_MB', 16, 0, 1024) * 1024 * 1024"), 'the gateway adapter maps RBI_ENGINE_IMAGE_PLACEHOLDER_MB onto it (MB, 0 = off)');
  const at = serverSource.indexOf('await page.setRequestInterception(true);');
  const on = serverSource.indexOf('if (Number(config.imagePlaceholderBytes) > 0) {');
  assert.ok(at > 0 && on > at && on - at < 600, 'it is switched on right after the page’s request interception');
  assert.ok(serverSource.slice(on, on + 600).includes('createImagePlaceholder({ cdp, logger, thresholdBytes: Number(config.imagePlaceholderBytes), active: () => mode === \'dom\' })'), 'on the session’s own CDP session, for dom sessions only');
  assert.ok(serverSource.includes("catch (e) { try { logger.log('[imgph ] not enabled:'"), 'a browser that refuses it is not a failed session');
  assert.ok(serverSource.includes('large images replaced by same-size placeholders'), 'the session log sums up what was not decoded');
  // 每一处切到截图模式的地方都让页面把已经换过的 <img> 取回真实图片
  const repairs = serverSource.split("imagePlaceholder.repair('screenshot mode')").length - 1;
  assert.equal(repairs, 3, 'three places switch to screenshot mode, each one calls the page back to real pictures');
  let from = 0;
  for (;;) {
    const i = serverSource.indexOf("mode = 'frame';", from);
    if (i < 0) break;
    assert.ok(serverResponseSafe(serverSource.slice(i, i + 400)), 'the switch at offset ' + i + ' is followed by the call');
    from = i + 10;
  }
  assert.ok(serverSource.includes("if (next === 'frame') { try { if (imagePlaceholder) imagePlaceholder.repair('screenshot mode'); }"), 'and so is the client-requested switch');
  // 只在响应阶段拦图片；拿不到响应体、解析不出尺寸的，一律照原样放行
  assert.ok(placeholderSource.includes("requestStage: 'Response'"), 'interception happens at the response stage');
  assert.ok(placeholderSource.includes("resourceType: 'Image'"), 'and only for images');
  assert.ok(placeholderSource.includes("if (/svg/i.test(type)) return pass();"), 'vector images are left alone');
  assert.ok(placeholderSource.includes("if (type && !type.startsWith('image/')) return pass();"), 'and so is everything in the Other class that is not an image');
  assert.ok(placeholderSource.includes("{ urlPattern: '*', resourceType: 'Other', requestStage: 'Response' }"), 'the site icon is requested in the Other class: it needs its own pattern');
  assert.ok(placeholderSource.includes("if (!body || typeof body.body !== 'string') return pass();"), 'no body: pass');
  assert.ok(placeholderSource.includes("if (!info) return pass();"), 'not an image we can size, or under the threshold: pass');
  assert.ok(placeholderSource.includes('} catch (e) { pass(); }'), 'any failure: pass');
  assert.ok(placeholderSource.includes("'<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"' + w + '\" height=\"' + h + '\"></svg>'"), 'the stand-in is a blank SVG of the same size');
  assert.ok(placeholderSource.includes("if (!active()) return shut('screenshot mode');"), 'screenshot sessions never replace');
  assert.ok(placeholderSource.includes("if (document.querySelector('canvas')) g.close('a canvas is in the page'); if (document.querySelector('input[type=file]')) g.close('a file input is in the page');"), 'the page is asked about canvases and file inputs before every replacement');
  assert.ok(placeholderSource.includes("if (closed) return pass();"), 'once the gate has closed it stays closed for the session');
  // 问页面最多等 3 秒：页面主线程忙（首拍、站点的长任务）时图到了也处理不了，多等没有代价；起初的 1 秒在满负载的机器上刚好等不到
  assert.equal(DEFAULT_ASK_MS, 3000, 'the page is given three seconds to answer');
  assert.ok(placeholderSource.includes('const answer = await inPage(GATE, askMs);'), 'the wait is the configured one');
  // 页面里的闸门：脚本把图交给画布的几个入口都拦下来；关闸时把已经换成占位的 <img> 换回真实图片
  const gate = helpersSource.slice(helpersSource.indexOf('if (!window.__xyPixelGate) {'), helpersSource.indexOf('// rAF 活动计数'));
  assert.ok(gate.length > 500 && gate.length < 4000, 'the gate hook is in the page helpers');
  for (const [name, every] of [['drawImage', false], ['createPattern', false], ['createImageBitmap', false], ['texImage2D', true], ['texSubImage2D', true]]) {
    const line = gate.split('\n').find((l) => l.includes("'" + name + "', " + every + ')'));
    assert.ok(line, 'the hook wraps ' + name);
  }
  assert.ok(gate.includes("const PICTURE = /^\\\\[object (HTMLImageElement|SVGImageElement|ImageBitmap)\\\\]$/;"), 'pictures handed to a canvas count; canvases drawn onto canvases and videos do not');
  assert.ok(gate.includes("if (!u || gate.replaced.indexOf(u) < 0) continue;"), 'only images that were replaced are loaded again');
  assert.ok(gate.includes("img.src = u + (u.indexOf('?') >= 0 ? '&' : '?') + '__xy_pix=1';"), 'under a slightly different address, so the in-memory stand-in is not reused');
});

test('v0.156: the module on its own — what it replaces, what it passes, what closes the gate (a fake browser session, no Chromium)', async () => {
  const handlers = {}; const sent = []; const logs = [];
  let gateAnswer = '', active = true, bodyFails = false;
  const bodies = {};
  const cdp = {
    on: (ev, fn) => { handlers[ev] = fn; },
    send: (cmd, params) => {
      sent.push([cmd, params]);
      if (cmd === 'Fetch.getResponseBody') { const b = bodies[params.requestId]; return b && !bodyFails ? Promise.resolve({ body: b.toString('base64'), base64Encoded: true }) : Promise.reject(new Error('no body')); }
      if (cmd === 'Runtime.evaluate') { const push = params.expression.includes('.push('); return push ? Promise.resolve({ result: { value: undefined } }) : new Promise((r) => setTimeout(() => r(gateAnswer === null ? {} : { result: { value: gateAnswer } }), gateAnswer === null ? 400 : 0)); }
      return Promise.resolve({});
    },
  };
  const mod = createImagePlaceholder({ cdp, logger: { log: (s) => { logs.push(s); } }, thresholdBytes: THRESHOLD, active: () => active, askMs: 80 });
  await mod.enable();
  assert.deepEqual(sent[0], ['Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Image', requestStage: 'Response' }, { urlPattern: '*', resourceType: 'Other', requestStage: 'Response' }] }], 'interception is on for images — and for the Other class, where the site icon is requested — at the response stage');
  const pause = (id, url, status = 200, type = 'image/png', headers = []) => {
    bodies[id] = /[.](png|jpg)$/.test(url.split('?')[0]) ? (/small/.test(url) ? SMALL : /turned/.test(url) ? turnedJpg() : /plain/.test(url) ? plainJpg() : BIG) : Buffer.alloc(0);
    const done = handlers['Fetch.requestPaused']({ requestId: id, request: { url }, responseStatusCode: status, responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Cache-Control', value: 'max-age=60' }, ...headers] });
    const calls = () => sent.filter((x) => x[1].requestId === id);
    return Promise.resolve(done).then(() => calls());
  };
  const continued = (calls) => calls.some((c) => c[0] === 'Fetch.continueResponse');
  const fulfilled = (calls) => calls.find((c) => c[0] === 'Fetch.fulfillRequest');
  const asks = () => sent.filter((x) => x[0] === 'Runtime.evaluate' && x[1].expression.includes("typeof g.close !== 'function'")).length;

  // 大图：代答一张同尺寸的空白 SVG，响应头里原来的类型和长度换掉
  let calls = await pause('r1', 'http://site.test/big.png');
  const f = fulfilled(calls);
  assert.ok(f && !continued(calls), 'a large image is answered with the stand-in' + JSON.stringify(calls.map((c) => c[0])));
  assert.equal(Buffer.from(f[1].body, 'base64').toString(), '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="300"></svg>', 'same width and height as the image');
  assert.deepEqual(f[1].responseHeaders, [{ name: 'Cache-Control', value: 'max-age=60' }, { name: 'Content-Type', value: 'image/svg+xml' }, { name: 'Content-Length', value: '72' }], 'the other headers stay, type and length are the stand-in’s');
  assert.ok(calls.findIndex((c) => c[0] === 'Runtime.evaluate') < calls.indexOf(f), 'the page is told the address before the stand-in is delivered');
  assert.equal(logs.filter((l) => l.includes('[imgph ] placeholder 2400x300 (3MB decoded, png) /big.png')).length, 1, 'one log line with size, decoded size and path');
  assert.equal(asks(), 1, 'the page was asked once');
  calls = await pause('r2', 'http://site.test/big.png');
  assert.ok(fulfilled(calls) && asks() === 2, 'the same image again: replaced from memory, the header is not read again; the page is asked again (it may have changed)');
  assert.equal(sent.filter((x) => x[0] === 'Fetch.getResponseBody').length, 1, 'the body was fetched once');
  assert.equal(logs.filter((l) => l.includes('[imgph ] placeholder')).length, 1, 'and logged once');
  // 小图、矢量图、非 200、响应体读不到：照原样放行
  calls = await pause('r3', 'http://site.test/small.png');
  assert.ok(continued(calls) && !fulfilled(calls), 'a small image is passed through');
  calls = await pause('r4', 'http://site.test/logo.svg', 200, 'image/svg+xml');
  assert.ok(continued(calls) && !sent.some((x) => x[0] === 'Fetch.getResponseBody' && x[1].requestId === 'r4'), 'an SVG is passed through without reading the body');
  calls = await pause('r5', 'http://site.test/big.png', 404);
  assert.ok(continued(calls), 'a failed request is passed through');
  calls = await pause('r5b', 'http://site.test/manifest', 200, 'application/manifest+json');
  assert.ok(continued(calls) && !sent.some((x) => x[0] === 'Fetch.getResponseBody' && x[1].requestId === 'r5b'), 'something in the Other class that is not an image is passed through without reading the body');
  calls = await pause('r5c', 'http://site.test/icon.png', 200, 'image/x-icon');
  assert.ok(fulfilled(calls), 'the site icon (sent with an image type) is replaced like any other large image');
  bodyFails = true;
  calls = await pause('r6', 'http://site.test/big.png?v=2');
  assert.ok(continued(calls) && !fulfilled(calls), 'a body that cannot be read is passed through');
  bodyFails = false;
  calls = await pause('r7', 'http://site.test/big.png?v=3', 200, 'image/png', [{ name: 'Content-Length', value: String(25 * 1024 * 1024) }]);
  assert.ok(continued(calls) && !sent.some((x) => x[0] === 'Fetch.getResponseBody' && x[1].requestId === 'r7'), 'a 25MB file is not fetched into the gateway');
  // EXIF 转过方向的 JPEG：按浏览器报的尺寸占位
  calls = await pause('r8', 'http://site.test/turned.jpg');
  assert.ok(fulfilled(calls) && Buffer.from(fulfilled(calls)[1].body, 'base64').toString().includes('width="130" height="150"'), 'the turned JPEG is replaced with the turned size');
  assert.equal(logs.filter((l) => l.includes('[imgph ] placeholder 130x150 (76KB decoded, jpeg) /turned.jpg')).length, 1, 'decoded size below 1MB is written in KB');
  // 页面没来得及回答：这一张照原样放行，闸门不关，下一张接着问
  const asked = asks();
  gateAnswer = null;
  calls = await pause('r9', 'http://site.test/big.png?v=4');
  assert.ok(continued(calls) && !fulfilled(calls), 'no answer in time: the image keeps its pixels');
  assert.equal(logs.filter((l) => l.includes('[imgph ] the page could not be asked in time')).length, 1, 'logged once');
  gateAnswer = 'no hook in the page';
  calls = await pause('r10', 'http://site.test/big.png?v=5');
  assert.ok(continued(calls) && !fulfilled(calls), 'no hook in the page yet: the image keeps its pixels');
  assert.equal(logs.filter((l) => l.includes('[imgph ] the page could not be asked in time')).length, 1, 'still logged once');
  assert.equal(asks(), asked + 2, 'the page is asked again for the next image');
  // 闸门关了：这一张放行，本会话之后的大图不再问、不再换
  gateAnswer = 'a canvas is in the page';
  calls = await pause('r11', 'http://site.test/big.png?v=6');
  assert.ok(continued(calls) && !fulfilled(calls), 'the gate is closed: the image keeps its pixels');
  assert.equal(logs.filter((l) => l.includes('[imgph ] real pixels kept from here on (a canvas is in the page) /big.png')).length, 1, 'the reason is logged once');
  const asked2 = asks();
  calls = await pause('r12', 'http://site.test/turned.jpg?v=2');
  assert.ok(continued(calls) && !fulfilled(calls) && asks() === asked2, 'a later large image is passed without asking');
  assert.equal(logs.filter((l) => l.includes('real pixels kept from here on')).length, 1);
  // 截图模式
  const mod2 = createImagePlaceholder({ cdp: cdp2(), logger: { log: (s) => { logs.push(s); } }, thresholdBytes: THRESHOLD, active: () => false, askMs: 80 });
  function cdp2() { return { on: (ev, fn) => { handlers[ev + '2'] = fn; }, send: (cmd, params) => { sent.push([cmd + '2', params]); return Promise.resolve(cmd === 'Fetch.getResponseBody' ? { body: BIG.toString('base64'), base64Encoded: true } : cmd === 'Runtime.evaluate' ? { result: { value: '' } } : {}); } }; }
  await handlers['Fetch.requestPaused2']({ requestId: 's1', request: { url: 'http://site.test/big.png' }, responseStatusCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }] });
  assert.ok(sent.some((x) => x[0] === 'Fetch.continueResponse2' && x[1].requestId === 's1') && !sent.some((x) => x[0] === 'Fetch.fulfillRequest2'), 'a screenshot-mode session is never replaced');
  assert.ok(logs.includes('[imgph ] real pixels kept from here on (screenshot mode)'), 'and says so');
  // 切到截图模式时让页面把已经换过的 <img> 取回真实图片
  await mod.repair('screenshot mode');
  assert.ok(sent.some((x) => x[0] === 'Runtime.evaluate' && x[1].expression.includes("window.__xyPixelGate.close(\"screenshot mode\")")), 'the page is told to close the gate');
  assert.deepEqual(mod.stats(), { count: 4, savedBytes: 2400 * 300 * 4 * 3 + 130 * 150 * 4, known: 9 }, 'the session summary counts the four replaced images; nine addresses had their header looked at');
});

async function host(t, imagePlaceholderBytes) {
  const reports = [];
  const origin = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (req.method === 'POST' && url === '/report') {
      let data = ''; req.on('data', (c) => { data += c; }); req.on('end', () => { try { reports.push(JSON.parse(data)); } catch (e) {} res.writeHead(204); res.end(); });
      return;
    }
    if (url === '/big.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(BIG); return; }
    if (url === '/small.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(SMALL); return; }
    if (url === '/turned.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); res.end(turnedJpg()); return; }
    if (url === '/plain.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); res.end(plainJpg()); return; }
    if (url === '/icon.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(ICON); return; }
    const html = PAGES[url];
    if (html) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const closeOrigin = async () => { origin.closeAllConnections(); await new Promise((r) => origin.close(r)); };
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { await closeOrigin(); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 8, readMemory: () => null, width: 800, height: 600, imagePlaceholderBytes,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer((req, res) => mirror.handleRequest(req, res));
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
    await closeOrigin();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const open = (o = {}) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws');
    const inbox = []; const waiters = []; const t0 = Date.now();
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex((x) => pred(x.m));
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      const item = { m, at: Date.now() - t0 };
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(item); else inbox.push(item);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: o.path || '/ph.html' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000);
    const stop = () => { clearInterval(ping); try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'release' })); setTimeout(() => ws.terminate(), 200); return; } } catch (e) {} ws.terminate(); };
    next((m) => m.type === 'session' || m.type === 'error', 8000).then((x) => resolve({ ws, type: x.m.type, code: x.m.code, next, stop }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 160)).join('\n');
  return { open, base, count, tail, lines, reports };
}
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, what + ' (' + a + ' vs ' + b + ')');
const show = (o) => '\n--- what the page reported ---\n' + JSON.stringify(o) + '\n';
const real = (px, color, what) => { assert.ok(Array.isArray(px) && px.length === 4, what + ': the image has pixels (' + JSON.stringify(px) + ')'); px.forEach((v, i) => near(v, color[i], i === 3 ? 2 : 25, what + ' (channel ' + i + ')')); };

// 页面把自己看到的报回源站：每张图的 naturalWidth / naturalHeight、排版出来的宽高、画到画布上的一个像素
const PROBE = `function probe(tag) {
  var ids = ['big', 'scaled', 'turned', 'small', 'plain', 'later'];
  return Promise.all(ids.map(function (id) { var i = document.getElementById(id); return i ? (i.decode ? i.decode().catch(function () {}) : Promise.resolve()) : Promise.resolve(); }))
    .then(function () {
      var out = { tag: tag, docH: document.documentElement.scrollHeight };
      ids.forEach(function (id) {
        var img = document.getElementById(id);
        if (!img) return;
        var r = img.getBoundingClientRect();
        var c = document.createElement('canvas'); c.width = 2; c.height = 2;
        var x = c.getContext('2d'); x.drawImage(img, 0, 0, 2, 2);
        var px = null; try { px = Array.from(x.getImageData(1, 1, 1, 1).data); } catch (e) { px = 'tainted'; }
        out[id] = { nw: img.naturalWidth, nh: img.naturalHeight, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, top: Math.round(r.top), src: img.currentSrc.replace(/^https?:\\/\\/[^/]+/, '').slice(0, 40), px };
      });
      // 站点图标的取用不在页面里留元素，从资源计时里看：谁发起的、正文多大
      return iconEntries(60).then(function (icon) {
        out.icon = icon.map(function (x) { return x.initiatorType + ':' + x.encodedBodySize; });
        return fetch('/report', { method: 'POST', body: JSON.stringify(out) });
      });
    }).catch(function () {});
}
function iconEntries(tries) {
  var e = performance.getEntriesByType('resource').filter(function (x) { return /\\/icon\\.png$/.test(x.name); });
  if (e.length || tries <= 0) return Promise.resolve(e);
  return new Promise(function (r) { setTimeout(function () { r(iconEntries(tries - 1)); }, 100); });
}
function addLater() { var i = document.createElement('img'); i.id = 'later'; i.src = '/big.png?later=1'; document.body.appendChild(i); return i.decode().catch(function () {}); }`;
const page = (body, script, head = '') => `<!doctype html><html><head><meta charset="utf-8">${head}<style>body{margin:0}img{display:block}#scaled{width:200px;height:auto}</style></head><body>${body}<script>${PROBE}\n${script}</script></body></html>`;
// 存的是 150×130，EXIF 里转了 90°：浏览器按 130×150 排版
const IMGS = '<img id="big" src="/big.png"><img id="scaled" src="/big.png"><img id="turned" src="/turned.jpg"><img id="small" src="/small.png"><img id="plain" src="/plain.jpg">';
const PAGES = {
  '/ph.html': page(IMGS, "probe('first');"),
  // 站点图标指向一张大图：浏览器不把它算作图片类请求，占位要单列一类才拦得到。这个页面不把图交给画布（一交闸门就关了）
  '/ph-icon.html': page('<p>icon page</p>', "iconEntries(80).then(function (icon) { return fetch('/report', { method: 'POST', body: JSON.stringify({ tag: 'icon', icon: icon.map(function (x) { return x.initiatorType + ':' + x.encodedBodySize; }) }) }); });", '<link rel="icon" href="/icon.png">'),
  // 文档里本来就有画布
  '/ph-canvas.html': page('<canvas id="c" width="10" height="10"></canvas>' + IMGS, "probe('first');"),
  // 有文件选择框：上传后裁剪这类流程要真实像素
  '/ph-file.html': page('<input id="f" type="file" accept="image/*">' + IMGS, "probe('first');"),
  // 脚本先在一张没挂进文档的画布上画过图，然后才取大图
  '/ph-draw.html': page('<img id="small" src="/small.png"><img id="plain" src="/plain.jpg">',
    "var c = document.createElement('canvas'); c.width = 4; c.height = 4;\n"
    + "document.getElementById('small').decode().then(function () {\n"
    + "  c.getContext('2d').drawImage(document.getElementById('small'), 0, 0, 4, 4); // the canvas is never attached to the document\n"
    + "  ['big', 'scaled', 'turned'].forEach(function (id) { var i = document.createElement('img'); i.id = id; i.src = '/' + (id === 'turned' ? 'turned.jpg' : 'big.png'); document.body.appendChild(i); });\n"
    + "  return probe('first');\n"
    + "});"),
  // 先取大图，过一会儿才第一次把图交给画布
  '/ph-late.html': page(IMGS,
    "probe('first').then(function () { return new Promise(function (r) { setTimeout(r, 400); }); }).then(function () {\n"
    + "  var big = document.getElementById('big');\n"
    + "  var c = document.createElement('canvas'); c.width = 2; c.height = 2;\n"
    + "  c.getContext('2d').drawImage(big, 0, 0, 2, 2); // the page hands a picture to a canvas for the first time\n"
    + "  return new Promise(function (r) { big.addEventListener('load', r); setTimeout(r, 8000); });\n"
    + "}).then(function () { return addLater(); }).then(function () { return probe('after'); });"),
};
// 打开一个会话，等页面把图片的尺寸报回来
const look = async (h, path = '/ph.html') => {
  const before = h.reports.length;
  const a = await h.open({ path });
  assert.equal(a.type, 'session', 'the session opens' + h.tail());
  await a.next((m) => m.type === 'dom-snapshot', 30000);
  const r = await waitFor(() => h.reports[before], '隔离页面把图片的尺寸报回来（' + path + '）', 20000);
  return { a, r };
};

test('v0.156: inside the isolated browser a large image is a blank stand-in of exactly the same size — natural size, scaled layout and document height; small images keep their pixels', { timeout: 120000 }, async (t) => {
  const h = await host(t, THRESHOLD);
  if (!h) return;
  const { a, r } = await look(h);
  const see = show(r) + h.tail();
  // 大图：占位。naturalWidth / naturalHeight 与原图一致，所以按自然尺寸、按比例缩放两种排版都一致
  assert.deepEqual([r.big.nw, r.big.nh, r.big.w, r.big.h], [2400, 300, 2400, 300], 'the wide logo keeps its size at natural size' + see);
  assert.deepEqual([r.big.px], [[0, 0, 0, 0]], 'and has no pixels' + see);
  assert.deepEqual([r.scaled.nw, r.scaled.nh, r.scaled.w, r.scaled.h], [2400, 300, 200, 25], 'scaled by CSS the same image lays out the same (200px wide, so 25px tall)' + see);
  assert.deepEqual([r.turned.nw, r.turned.nh, r.turned.w, r.turned.h], [130, 150, 130, 150], 'the EXIF-turned JPEG is sized the way the browser shows it: turned' + see);
  assert.deepEqual([r.turned.px], [[0, 0, 0, 0]], 'and has no pixels' + see);
  assert.equal(r.docH, 623, 'the document is as tall as with the real images (300 + 25 + 150 + 48 + 100)' + see);
  // 阈值以下的图：真实像素
  assert.deepEqual([r.small.nw, r.small.nh], [64, 48], 'the small PNG keeps its size' + see);
  real(r.small.px, BLUE, 'the small PNG keeps its pixels');
  assert.deepEqual([r.plain.nw, r.plain.nh], [100, 100], 'the plain JPEG keeps its size' + see);
  real(r.plain.px, GREEN, 'the plain JPEG keeps its pixels');
  // 日志：同一张图取了两次，只记一行；小图不记
  const ph = h.lines.filter((l) => l.includes('[imgph ] placeholder'));
  assert.equal(ph.length, 2, 'one line per replaced image' + see);
  assert.ok(ph.some((l) => l.includes('placeholder 2400x300 (3MB decoded, png) /big.png')), 'the line names the size and the path' + see);
  assert.ok(ph.some((l) => l.includes('placeholder 130x150 (76KB decoded, jpeg) /turned.jpg')), 'the turned image is logged with the size the browser reports' + see);
  a.stop();
});

test('v0.156: a real visitor page gets the real images — same natural sizes and the same layout as the isolated page', { timeout: 180000 }, async (t) => {
  const h = await host(t, THRESHOLD);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  await vp.goto(h.base + '/ph.html', { waitUntil: 'domcontentloaded' });
  const ids = ['big', 'scaled', 'turned', 'small', 'plain'];
  await waitFor(() => vp.evaluate((ids) => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!d && ids.every((id) => { const i = d.getElementById(id); return i && i.complete && i.naturalWidth > 0; }); }, ids), '镜像里五张图都到齐', 40000);
  await sleep(1500);
  const v = await vp.evaluate((ids) => {
    const d = document.querySelector('#mirrorFrame').contentDocument;
    const out = { docH: d.documentElement.scrollHeight };
    ids.forEach((id) => {
      const img = d.getElementById(id), r = img.getBoundingClientRect();
      const c = d.createElement('canvas'); c.width = 2; c.height = 2;
      const x = c.getContext('2d'); x.drawImage(img, 0, 0, 2, 2);
      let px = null; try { px = Array.from(x.getImageData(1, 1, 1, 1).data); } catch (e) { px = 'tainted'; }
      out[id] = { nw: img.naturalWidth, nh: img.naturalHeight, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, top: Math.round(r.top), px };
    });
    return out;
  }, ids);
  const r = await waitFor(() => h.reports[0], '隔离页面把图片的尺寸报回来', 20000);
  const see = '\n--- visitor ---\n' + JSON.stringify(v) + '\n--- isolated ---\n' + JSON.stringify(r) + '\n' + h.tail();
  for (const id of ids) {
    assert.ok([v[id].nw, v[id].nh, v[id].w, v[id].h].every((n) => Number.isFinite(n) && n > 0), 'the visitor’s ' + id + ' image has loaded' + see);
    assert.deepEqual([v[id].nw, v[id].nh], [r[id].nw, r[id].nh], 'visitor and isolated browser agree on the natural size of ' + id + see);
    assert.deepEqual([v[id].w, v[id].h], [r[id].w, r[id].h], 'and on its laid-out size' + see);
    near(v[id].top, r[id].top, 1, 'and on where it sits: ' + id + see);
  }
  near(v.docH, r.docH, 2, 'the document is as tall on the visitor’s page as in the isolated browser' + see);
  // 访客拿到的是真实图片：大图也有像素
  real(v.big.px, RED, 'the visitor sees the real pixels of the wide logo');
  real(v.scaled.px, RED, 'the scaled copy too');
  real(v.turned.px, BLUE, 'and the turned JPEG');
  await vp.close().catch(() => {});
});

test('v0.156: switched off (threshold 0) the isolated browser decodes the real image and nothing is logged', { timeout: 120000 }, async (t) => {
  const h = await host(t, 0);
  if (!h) return;
  const { a, r } = await look(h);
  const see = show(r) + h.tail();
  assert.deepEqual([r.big.nw, r.big.nh], [2400, 300], 'the wide logo keeps its size' + see);
  real(r.big.px, RED, 'and keeps its real pixels');
  assert.equal(h.count('[imgph ] placeholder'), 0, 'nothing was replaced' + see);
  a.stop();
});

test('v0.156: the site icon — <link rel="icon"> pointing at a large image is the stand-in too, though the browser does not count it as an image request', { timeout: 120000 }, async (t) => {
  // 公司 www 实测卡住主线程的就是它：点目录后站点把图标重新取了一遍，浏览器在主线程上把 3000×3000 的图标整张解码，68ms
  const h = await host(t, THRESHOLD);
  if (!h) return;
  const { a, r } = await look(h, '/ph-icon.html');
  const see = show(r) + h.tail();
  assert.equal(r.tag, 'icon', 'the page reported' + see);
  assert.ok(r.icon.length >= 1, 'the browser did fetch the icon' + see);
  assert.ok(r.icon.every((x) => /^other:\d+$/.test(x) && Number(x.split(':')[1]) < 200), 'the 8KB icon arrives as a 73-byte SVG (' + JSON.stringify(r.icon) + ')' + see);
  assert.ok(h.lines.some((l) => l.includes('[imgph ] placeholder 1800x900 (6MB decoded, png) /icon.png')), 'and it is logged like any other replaced image' + see);
  a.stop();
});

test('v0.156: a page that may hand pictures to a canvas keeps real pixels — a canvas in the page, a file input, or a script that has drawn pictures', { timeout: 240000 }, async (t) => {
  const h = await host(t, THRESHOLD);
  if (!h) return;
  const cases = [
    ['/ph-canvas.html', 'a canvas is in the page'],
    ['/ph-file.html', 'a file input is in the page'],
    ['/ph-draw.html', 'the page hands a picture to a canvas (drawImage)'],
  ];
  for (const [path, why] of cases) {
    const { a, r } = await look(h, path);
    const see = '\n--- ' + path + ' ---\n' + show(r) + h.tail();
    assert.deepEqual([r.big.nw, r.big.nh], [2400, 300], 'the wide logo keeps its size' + see);
    real(r.big.px, RED, 'and its real pixels'); // 注意：裁剪头像、生成分享图这类流程从这里取像素
    real(r.scaled.px, RED, 'the scaled copy too');
    assert.deepEqual([r.turned.nw, r.turned.nh], [130, 150], 'the turned JPEG keeps its size' + see);
    real(r.turned.px, BLUE, 'and its real pixels');
    assert.equal(h.count('[imgph ] placeholder'), 0, 'nothing was replaced in any of these pages' + see);
    assert.equal(h.count('[imgph ] real pixels kept from here on (' + why + ')'), 1, 'the engine says why (' + why + ')' + see);
    a.stop();
  }
});

test('v0.156: a page that starts drawing only after the image arrived — the gate closes, the replaced <img> are loaded again with real pixels, later images are real', { timeout: 120000 }, async (t) => {
  const h = await host(t, THRESHOLD);
  if (!h) return;
  const { a, r } = await look(h, '/ph-late.html');
  const first = show(r) + h.tail();
  assert.deepEqual([r.big.px], [[0, 0, 0, 0]], 'to begin with the wide logo is the stand-in' + first);
  assert.equal(h.count('[imgph ] placeholder'), 2, 'two images were replaced' + first);
  const after = await waitFor(() => h.reports[1], '页面把图交给画布之后 <img> 重新取回真实图片', 20000);
  const see = '\n--- first ---\n' + JSON.stringify(r) + '\n--- after ---\n' + JSON.stringify(after) + '\n' + h.tail();
  assert.equal(after.tag, 'after', 'the page reported again' + see);
  real(after.big.px, RED, 'the wide logo has its real pixels after the page started drawing');
  real(after.scaled.px, RED, 'and so has the scaled copy');
  assert.equal(after.big.src, '/big.png?__xy_pix=1', 'it was fetched again under a slightly different address' + see);
  assert.deepEqual([after.big.nw, after.big.nh, after.big.w, after.big.h], [2400, 300, 2400, 300], 'same size as before' + see);
  real(after.later.px, RED, 'an image fetched after the gate closed is real straight away');
  real(after.turned.px, BLUE, 'the other replaced image in the document is loaded again as well');
  assert.equal(h.count('[imgph ] real pixels kept from here on (the page hands a picture to a canvas (drawImage))'), 1, 'the engine says why' + see);
  a.stop();
});
