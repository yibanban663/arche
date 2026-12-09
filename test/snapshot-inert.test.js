'use strict';
// v0.157 快照的克隆体建在惰性文档里（lib/page-helpers.js 的 sanitizeClone）。
// 下发给访客之前，页面要先克隆一份：剥掉脚本和事件属性、把资源地址改写成访客那边经网关代取的形式（/m/…）。
// 此前克隆体是用 cloneNode 建的——仍属于隔离页面这份文档，浏览器把它当真：<img> 的 src 一被改写就照常去取，
// 取的是源站（/m/… 这个地址只有访客那边才有意义）；克隆时还把站点自定义元素的类重新构造一遍。
// 公司 www 实测：首拍那一刻多要两条 /m/o/<站点地址>/logo*.png、各拿到 52KB 的首页；每条追加补丁、每次整页重拍都再来一遍。
// 要保证的是：
//   ① 首拍、追加补丁、影子树里的图片，都不让隔离页面去源站要 /m/… 的地址；页面自己的图片照常只取一次；
//   ② 站点自定义元素的类不因快照被重新构造；
//   ③ 访客那边照常拿到改写后的地址、剥干净的文档与真实像素（序列化不变）。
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

// 一张 40×30 的平色 PNG
const CRC_TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function pngBytes(w, h, rgba) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const chunk = (type, data) => { const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([u32(data.length), td, crc]); };
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set(rgba, 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.concat([u32(w), u32(h), Buffer.from([8, 6, 0, 0, 0])])), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
const COLORS = { a: [200, 30, 30, 255], b: [30, 30, 200, 255], c: [30, 160, 30, 255], d: [220, 200, 20, 255], e: [120, 30, 180, 255] };
const PNGS = {}; for (const k of Object.keys(COLORS)) PNGS[k] = pngBytes(40, 30, COLORS[k]);

// 页面把自己看到的报回源站：自定义元素被构造了几次、页面自己发起的 /m/ 请求有哪些
const REPORT = `function report(tag) {
  var mine = performance.getEntriesByType('resource').filter(function (x) { return /\\/m\\//.test(x.name); }).map(function (x) { return x.initiatorType + ' ' + x.name.replace(/^https?:\\/\\/[^/]+/, '').slice(0, 50); });
  return fetch('/report', { method: 'POST', body: JSON.stringify({ tag: tag, built: window.__built, mine: mine }) });
}`;
const pageFor = (port) => `<!doctype html><html><head><meta charset="utf-8"><title>inert</title>
<link rel="icon" href="/a.png"><style>body{margin:0}img{display:block;width:40px;height:30px}</style></head>
<body><!-- a comment that must not reach the visitor -->
<img id="a" src="/a.png"><img id="b" src="http://127.0.0.1:${port}/b.png"><img id="c" src="c.png">
<img id="d" srcset="/a.png 1x, /b.png 2x" src="/a.png">
<input id="i" value="v0"><input id="k" type="checkbox"><canvas id="cv" width="20" height="12"></canvas>
<x-tag id="x1"></x-tag><x-tag id="x2"></x-tag>
<div id="host"></div><div id="more"></div>
<script>
  window.__built = 0;
  customElements.define('x-tag', class extends HTMLElement { constructor() { super(); window.__built++; } });
  var root = document.getElementById('host').attachShadow({ mode: 'open' });
  root.innerHTML = '<img id="s" src="/d.png"><!-- shadow comment -->';
  document.getElementById('i').value = 'typed';
  document.getElementById('k').checked = true;
  var cv = document.getElementById('cv').getContext('2d'); cv.fillStyle = '#0a0b0c'; cv.fillRect(0, 0, 20, 12);
</script>
<script>${REPORT}
function allDecoded() {
  var imgs = Array.prototype.slice.call(document.images).concat([root.querySelector('img')]);
  return Promise.all(imgs.map(function (i) { return i.decode ? i.decode().catch(function () {}) : Promise.resolve(); }));
}
allDecoded().then(function () { return new Promise(function (r) { setTimeout(r, 300); }); })
  .then(function () { return report('first'); })
  .then(function () { return new Promise(function (r) { setTimeout(r, 500); }); })
  .then(function () { var i = document.createElement('img'); i.id = 'e'; i.src = '/e.png'; document.getElementById('more').appendChild(i); return i.decode().catch(function () {}); })
  .then(function () { return new Promise(function (r) { setTimeout(r, 500); }); })
  .then(function () { return report('after'); })
  .catch(function () {});
</script></body></html>`;

async function host(t) {
  const reports = [], hits = [];
  let page = '';
  const origin = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    hits.push(url);
    if (req.method === 'POST' && url === '/report') {
      let data = ''; req.on('data', (c) => { data += c; }); req.on('end', () => { try { reports.push(JSON.parse(data)); } catch (e) {} res.writeHead(204); res.end(); });
      return;
    }
    if (url === '/in.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page); return; }
    const png = PNGS[url.slice(1, 2)] && /\.png$/.test(url) && url.length === 6 ? PNGS[url.slice(1, 2)] : null;
    if (png) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(png); return; }
    // 单页应用的站点对不认识的路径回首页
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end('<!doctype html><html><body>spa</body></html>');
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  page = pageFor(origin.address().port);
  const closeOrigin = async () => { origin.closeAllConnections(); await new Promise((r) => origin.close(r)); };
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { await closeOrigin(); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 8, readMemory: () => null, width: 800, height: 600,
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
  const open = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws');
    const inbox = []; const waiters = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex((x) => pred(x.m));
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res({ m }); else inbox.push({ m });
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/in.html' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000);
    const stop = () => { clearInterval(ping); try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'release' })); setTimeout(() => ws.terminate(), 200); return; } } catch (e) {} ws.terminate(); };
    next((m) => m.type === 'session' || m.type === 'error', 8000).then((x) => resolve({ ws, type: x.m.type, code: x.m.code, next, stop }), reject);
  });
  return { open, base, hits, reports, lines, tail: () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 160)).join('\n') };
}
const proxyHits = (hits) => hits.filter((u) => u.startsWith('/m/'));
const own = (hits, name) => hits.filter((u) => u === '/' + name).length;

test('v0.157: the snapshot clone is built in an inert document — nodes there do not load pictures and do not run the site’s element classes', () => {
  const h = rd('lib/page-helpers.js');
  assert.ok(h.includes("if (!xyInert) { try { xyInert = document.implementation.createHTMLDocument(''); } catch (e) { xyInert = document; } }"), 'an inert document is created for the clones, and the page’s own document is the fallback');
  assert.ok(h.includes('try { return d.importNode(node, true); } catch (e) { return node.cloneNode(true); }'), 'nodes are imported into it');
  const at = h.indexOf('function sanitizeClone(root, base) {'); // v0.176 起带 base 参数（节点所在文档的地址）
  assert.ok(at > 0, 'sanitizeClone is there');
  const head = h.slice(at, at + 900);
  assert.ok(head.includes('? (() => { const f = inertDoc().createDocumentFragment(); for (const c of root.childNodes) f.appendChild(cloneInto(c)); return f; })()'), 'a shadow root is cloned child by child into a fragment of the inert document');
  assert.ok(head.includes(': cloneInto(root);'), 'an element is imported into it');
  assert.ok(!head.includes('root.cloneNode(true)'), 'no longer cloned into the page’s own document');
  assert.ok(head.includes('const walker = (clone.ownerDocument || document).createTreeWalker(clone, NodeFilter.SHOW_COMMENT);'), 'comments are removed with a walker of the document the clone belongs to');
  // 影子树序列化时的临时容器、画布替身：都建在惰性文档里（惰性文档的节点一被并回当前文档，改过的 src 又会被取）
  assert.equal(h.split('const d = inertDoc().createElement(\'div\');').length - 1, 2, 'both temporary holders for shadow trees live in the inert document');
  assert.ok(h.includes("const img = inertDoc().createElement('img');\n        // v0.43 底色合成"), 'so does the canvas stand-in (its src is a data: picture nobody looks at)');
});

test('v0.157: the isolated page asks the origin only for the pictures the site itself asked for — the snapshot, an appended picture and a shadow tree picture send nothing under /m/', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the session opens' + h.tail());
  await a.next((m) => m.type === 'dom-snapshot', 30000);
  const first = await waitFor(() => h.reports.find((r) => r.tag === 'first'), '隔离页面报回首拍时的情况', 20000);
  const after = await waitFor(() => h.reports.find((r) => r.tag === 'after'), '追加图片之后的那一次上报', 20000);
  await sleep(1500); // 让追加补丁发出去
  const see = '\n--- origin was asked for ---\n' + h.hits.join('\n') + '\n--- reported ---\n' + JSON.stringify([first, after]) + h.tail();
  // 页面自己发起的 /m/ 请求：一条都不该有（隔离页面里这些地址只会打到源站）
  assert.deepEqual(first.mine, [], 'at the first snapshot the page itself asked for nothing under /m/' + see);
  assert.deepEqual(after.mine, [], 'nor for the picture appended afterwards' + see);
  assert.deepEqual(proxyHits(h.hits), [], 'so the origin never saw a /m/ address' + see);
  assert.equal(first.built, 2, 'the site’s element class ran for the two elements in the page, not again for their clones' + see);
  assert.equal(after.built, 2, 'and not for the append patch either' + see);
  // 页面自己的图片照常取到了
  for (const k of ['a', 'b', 'c', 'd', 'e']) assert.ok(own(h.hits, k + '.png') >= 1, 'the origin served ' + k + '.png' + see);
  a.stop();
});

test('v0.157: a real visitor page still gets what it got before — rewritten addresses, real pixels, no scripts or comments, typed values, the shadow tree', { timeout: 180000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  await vp.goto(h.base + '/in.html', { waitUntil: 'domcontentloaded' });
  const ready = () => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame') && document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('e') && d.getElementById('host') && d.getElementById('host').shadowRoot && d.getElementById('host').shadowRoot.querySelector('img')); });
  await waitFor(ready, '镜像里的文档出来、追加的图片和影子树都在', 40000);
  await sleep(1200);
  const v = await vp.evaluate(() => {
    const d = document.querySelector('#mirrorFrame').contentDocument;
    const out = { docH: d.documentElement.scrollHeight, scripts: d.getElementsByTagName('script').length, comments: 0 };
    const w = d.createTreeWalker(d, NodeFilter.SHOW_COMMENT); while (w.nextNode()) out.comments++;
    let sw = d.createTreeWalker(d.getElementById('host').shadowRoot, NodeFilter.SHOW_COMMENT); out.shadowComments = 0; while (sw.nextNode()) out.shadowComments++;
    const px = (img) => { const c = d.createElement('canvas'); c.width = 2; c.height = 2; const x = c.getContext('2d'); x.drawImage(img, 0, 0, 2, 2); try { return Array.from(x.getImageData(1, 1, 1, 1).data).slice(0, 3); } catch (e) { return 'tainted'; } };
    for (const id of ['a', 'b', 'c', 'd', 'e']) { const img = d.getElementById(id); out[id] = { src: img.getAttribute('src'), nw: img.naturalWidth, nh: img.naturalHeight, px: px(img) }; }
    const s = d.getElementById('host').shadowRoot.querySelector('img'); out.s = { src: s.getAttribute('src'), nw: s.naturalWidth, nh: s.naturalHeight, px: px(s) };
    out.value = d.getElementById('i').getAttribute('value'); out.checked = d.getElementById('k').hasAttribute('checked');
    // 画布是脚本画出来的（指令流）：镜像里保留 <canvas>、由访客那边重放绘制指令
    const cv = d.getElementById('cv'); out.canvas = cv ? cv.tagName + ':' + cv.getAttribute('width') + 'x' + cv.getAttribute('height') + ':' + (cv.getAttribute('data-xy-canvas-stream') ? 'stream' : '-') : null;
    out.xtag = d.querySelectorAll('x-tag').length;
    return out;
  });
  await sleep(600);
  const see = '\n--- visitor ---\n' + JSON.stringify(v) + '\n--- origin was asked for ---\n' + h.hits.join('\n') + h.tail();
  // 地址是访客那边经网关代取的形式
  for (const id of ['a', 'b', 'c', 'd']) assert.match(v[id].src, /^\/m(\/o\/[A-Za-z0-9_-]+)?\/[a-z]\.png$/, 'the address of ' + id + ' is rewritten for the visitor' + see);
  assert.match(v.s.src, /^\/m(\/o\/[A-Za-z0-9_-]+)?\/d\.png$/, 'inside the shadow tree too' + see);
  // 真实像素
  for (const [id, k] of [['a', 'a'], ['b', 'b'], ['c', 'c'], ['d', 'a'], ['e', 'e'], ['s', 'd']]) {
    assert.deepEqual([v[id].nw, v[id].nh], [40, 30], 'the visitor loaded ' + id + see);
    v[id].px.forEach((n, i) => assert.ok(Math.abs(n - COLORS[k][i]) <= 25, 'the visitor sees the real pixels of ' + id + ' (' + v[id].px + ')' + see));
  }
  // 剥干净的文档：没有脚本、没有注释（影子树里的也没有）；输入框的值、勾选状态、画布替身、自定义元素都照常
  assert.deepEqual([v.scripts, v.comments, v.shadowComments], [0, 0, 0], 'no scripts, no comments' + see);
  assert.deepEqual([v.value, v.checked], ['typed', true], 'typed value and checked state are carried' + see);
  assert.equal(v.canvas, 'CANVAS:20x12:stream', 'the canvas keeps its size and its command stream' + see);
  assert.equal(v.xtag, 2, 'both custom elements are there' + see);
  // 访客的浏览器经网关取图：源站收到的是真实地址，不是 /m/ 地址
  assert.deepEqual(proxyHits(h.hits), [], 'the origin never saw a /m/ address' + see);
  assert.ok(own(h.hits, 'a.png') >= 2 && own(h.hits, 'd.png') >= 2, 'the pictures were fetched for the visitor by the gateway' + see);
  await vp.close().catch(() => {});
});
