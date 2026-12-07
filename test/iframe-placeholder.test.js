'use strict';
// v0.163 跨源框架的占位块。跨域且代取不到内容的 iframe 在快照里换成一个“跨源内容不转发”的虚线占位块（v0.14 起），此前一律
// min-height:40px + 虚线边框 + 静态排版，不看源站上这个框架是不是显示着的：
//   - 源站上 display:none、宽高为 0、visibility:hidden 的框架（广告位、存储用的框架、打点像素）到了镜像里成了 2×40 像素的小块，
//     页面因此变长（外部站点实测：阿里云首页多 77 像素——整页的高度差就这一块、B 站首页多 159 像素、腾讯首页页尾 5 块）；
//   - 很小的框架被撑到 40 像素高，行内的时候把旁边的内容顶开；
//   - 定位的框架（固定在角落、挪到屏幕外）的占位块落回文档流里，把下面的内容顶下去。
// 现在：源站上不显示的框架，占位块也不显示、不占地方（按计算样式来——按类名隐藏的框架没有行内样式）；很小的框架给同尺寸的
// 透明块；定位、偏移、层级、外边距、行内/块级身份照源站的计算样式带过来。能看到的大框架仍是虚线占位块。
// 占位块本身是 span（显示成块还是行内由样式决定）：框架是短语内容，<p>文字 <iframe> 文字</p> 里的占位块若是 div，访客端重新
// 解析快照时会把它前面的 <p> 提前闭合（实测：占位块被挪到段落外面，后面那段文字成了 body 的尾巴）。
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
const helpersSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'page-helpers.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 八个跨源框架：固定在右下角、挪到屏幕外、行内的大块、按类名隐藏、行内隐藏、宽高为 0、visibility:hidden、行内的 1×1 像素
const page = (B) => '<!doctype html><html><head><meta charset="utf-8"><style>'
  + 'body{margin:0;font:16px/18px sans-serif}#main{height:300px;background:#eee}#footer{height:50px;background:#ccc}'
  + '.hide{display:none}.off{position:absolute;left:-9999px;top:0;width:300px;height:100px;border:0}'
  + '</style></head><body>'
  + '<iframe id="fixed" style="position:fixed;right:0;bottom:0;width:200px;height:100px;border:0" src="' + B + '/f.html"></iframe>'
  + '<iframe id="off" class="off" src="' + B + '/f.html"></iframe>'
  + '<div id="main">main</div>'
  + '<iframe id="ad" style="width:300px;height:120px;border:0" src="' + B + '/f.html"></iframe>'
  + '<iframe id="h1" class="hide" src="' + B + '/f.html"></iframe>'
  + '<iframe id="h2" style="display:none" src="' + B + '/f.html"></iframe>'
  + '<iframe id="h3" style="width:0;height:0;border:0" src="' + B + '/f.html"></iframe>'
  + '<iframe id="h4" style="visibility:hidden;width:300px;height:100px;border:0" src="' + B + '/f.html"></iframe>'
  + '<div id="footer">footer</div>'
  + '<p id="line" style="margin:0">before <iframe id="pix" style="width:1px;height:1px;border:0" src="' + B + '/f.html"></iframe> after</p>'
  + '</body></html>';

test('v0.163: the placeholder of a cross-origin frame follows what the frame itself does on the origin', () => {
  const start = helpersSource.indexOf("ph.setAttribute('data-xy-iframe-blocked', '1');");
  const block = helpersSource.slice(start, helpersSource.indexOf('cn.replaceWith(ph);', start));
  assert.ok(start > 0 && block.length > 200, 'the placeholder branch is there');
  assert.ok(helpersSource.includes("const ph = document.createElement('span');"), 'the placeholder is phrasing content like the frame itself — a div would close a surrounding <p> when the snapshot is parsed again');
  assert.ok(block.includes("if (noBox || csI.visibility === 'hidden' || r.width < 1 || r.height < 1 || csI.opacity === '0')"), 'frames that do not show on the origin are told apart');
  assert.ok(block.includes("(noBox ? 'display:none;' : 'display:' + (inl ? 'inline-block' : 'block') + ';visibility:hidden;"), 'and their placeholders are hidden the same way');
  assert.ok(block.includes('} else if (r.width < 40 || r.height < 40) {'), 'very small frames get a plain box of their own size');
  assert.ok(block.includes("if (csI.position !== 'static') {") && block.includes("css += 'position:' + csI.position + ';';"), 'positioned frames keep their place');
  assert.ok(block.includes("(inl ? 'display:inline-block;overflow:hidden;line-height:'"), 'a visible frame keeps the dashed placeholder, inline or block as the frame is');
});

test('v0.163: hidden, tiny and positioned cross-origin frames leave the mirrored page as high and as wide as the origin', { timeout: 60000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  // 第二个源：一律 404（代取不到内容 → 走占位块）
  const other = http.createServer((req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('x'); });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const B = 'http://127.0.0.1:' + other.address().port;
  const PAGE = page(B);
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections(); other.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve)); await new Promise((resolve) => other.close(resolve));
  });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check().catch(() => false)) return true; await sleep(100); } return false; };
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-14).map((l) => l.slice(0, 150)).join('\n');
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // 镜像：八个占位块 + 几个普通元素；直连：同样这些元素（占位块的位置上就是那八个框架）
  const read = (src) => `(w, doc) => { const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    const ids = ['main', 'footer', 'line'];
    const out = { els: {}, dh: doc.documentElement.scrollHeight, dw: doc.documentElement.scrollWidth };
    for (const i of ids) out.els[i] = R(doc.getElementById(i));
    out.ph = Array.from(doc.querySelectorAll('[data-xy-iframe-blocked], #fixed, #off, #ad, #h1, #h2, #h3, #h4, #pix')).map((el) => {
      const cs = w.getComputedStyle(el); return { r: R(el), boxes: el.getClientRects().length, pos: cs.position, vis: cs.visibility, disp: cs.display, text: (el.textContent || '').trim().length, dash: cs.borderTopStyle };
    });
    return out; }`;
  const m = await until(() => vp.evaluate((src) => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; return !!d && d.querySelectorAll('[data-xy-iframe-blocked]').length === 8; }, read()), 20000);
  assert.ok(m, 'the mirror has a placeholder for each of the eight cross-origin frames' + tail());
  await sleep(800);
  const mirrorState = await vp.evaluate((src) => { const f = document.getElementById('mirrorFrame'); const d = f.contentDocument; return (new Function('w', 'doc', 'return (' + src + ')(w, doc)'))(d.defaultView, d); }, read());
  const dp = await browser.newPage();
  await dp.setViewport({ width: 800, height: 600 });
  await dp.goto(`http://127.0.0.1:${origin.address().port}/`, { waitUntil: 'load', timeout: 15000 });
  const directState = await dp.evaluate((src) => (new Function('return (' + src + ')(window, document)'))(), read());
  await dp.close();
  assert.equal(mirrorState.ph.length, 8);
  assert.equal(directState.ph.length, 8);
  const near = (a, b, what) => assert.ok(a && b && Math.abs(a[0] - b[0]) <= 1 && Math.abs(a[1] - b[1]) <= 1 && Math.abs(a[2] - b[2]) <= 1 && Math.abs(a[3] - b[3]) <= 1, what + ' (mirror ' + JSON.stringify(a) + ', origin ' + JSON.stringify(b) + ')' + tail());
  for (const id of ['main', 'footer', 'line']) near(mirrorState.els[id], directState.els[id], '#' + id + ' sits where it sits on the origin');
  assert.equal(mirrorState.els.line[3], 18, 'a 1×1 frame inside a line of text does not make the line taller' + tail());
  assert.equal(mirrorState.dh, directState.dh, 'the page is as high as the origin (mirror ' + mirrorState.dh + ', origin ' + directState.dh + ')' + tail());
  assert.ok(mirrorState.dw <= 800, 'nothing sticks out to the right' + tail());
  const names = ['fixed', 'off', 'ad', 'h1', 'h2', 'h3', 'h4', 'pix'];
  mirrorState.ph.forEach((p, i) => near(p.r, directState.ph[i].r, 'placeholder of #' + names[i]));
  assert.equal(mirrorState.ph[0].pos, 'fixed', 'the corner frame keeps its fixed place' + tail());
  assert.ok(mirrorState.ph[1].r[0] < 0, 'the frame parked off-screen stays off-screen' + tail());
  assert.equal(mirrorState.ph[2].dash, 'dashed', 'a visible frame still gets the dashed placeholder' + tail());
  assert.ok(mirrorState.ph[2].text > 0, 'with its caption' + tail());
  assert.ok(mirrorState.ph[2].disp.startsWith('inline'), 'and stays inline like the frame' + tail());
  assert.equal(mirrorState.ph[3].boxes, 0, 'a frame hidden by a class rule has no box in the mirror either' + tail());
  assert.equal(mirrorState.ph[4].boxes, 0, 'a frame hidden inline has no box in the mirror either' + tail());
  assert.equal(mirrorState.ph[5].r[2] + mirrorState.ph[5].r[3], 0, 'a 0×0 frame stays 0×0' + tail());
  assert.equal(mirrorState.ph[6].vis, 'hidden', 'a visibility:hidden frame stays hidden' + tail());
  assert.equal(mirrorState.ph[7].text, 0, 'a 1×1 frame gets no caption it cannot fit' + tail());
});
