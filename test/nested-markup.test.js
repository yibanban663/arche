'use strict';
// v0.164 HTML 字符串装不下的层级。快照是 HTML 字符串，访客端要重新解析一遍；页面脚本用 DOM 接口建出来的结构里，
// 有些是 HTML 解析器会改写的：
//   <a> 里再套 <a>——解析到内层 <a> 会把外层闭合，按“格式化元素收养”挪动节点，还给外层复制一个空壳（带同一个节点编号，
//     之后发给它的补丁会落到空壳上）。外部站点实测（腾讯首页榜单，每条是 a.rank-item 里套一个标题链接）：列表高 4597 对
//     源站 473，图片失去 .rank-item 下的样式按 743 像素宽显示，整页横向溢出 285 像素；
//   <p> 里装着块级元素——解析到块级起始标签会把 <p> 提前闭合；<li> 里套 <li>、<dt>/<dd> 里再套——同理被摊平。
// 现在：服务端序列化之前给这些元素换一个解析器不认识的临时标签名，访客端解析完用 DOM 接口换回来。
// 用例里的页面用 DOM 接口建这些结构（HTML 写不出来——写出来解析时就已经被改写了）。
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
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>'
  + 'body{margin:0;font:16px/20px sans-serif}ul,ol{list-style:none;margin:0;padding:0;width:300px}'
  + 'a.item{display:flex;align-items:center;height:60px;border:1px solid #333}.item .pic{width:60px;height:40px;flex:none}'
  + '.item .info{flex:1;padding-left:8px}.item.on{background:#eef}'
  + '#para{margin:10px 0;padding:6px;border:1px dashed #333}#para .blk{height:50px;background:#eee}'
  + '</style></head><body><div id="wrap"></div>'
  + '<script>(function () {'
  + 'var ul = document.createElement("ul"); ul.id = "rank";'
  + 'for (var i = 0; i < 3; i++) {'
  + '  var a = document.createElement("a"); a.className = "item"; a.href = "/x" + i;'
  + '  var img = document.createElement("img"); img.className = "pic"; img.width = 600; img.height = 400; img.src = "/img/pic.png"; a.appendChild(img);'
  + '  var info = document.createElement("div"); info.className = "info";'
  + '  var t = document.createElement("a"); t.href = "/y" + i; t.className = "ttl"; t.textContent = "t" + i; info.appendChild(t);'
  + '  a.appendChild(info); ul.appendChild(a);'
  + '}'
  + 'document.getElementById("wrap").appendChild(ul);'
  + 'var p = document.createElement("p"); p.id = "para";'
  + 'var d = document.createElement("div"); d.className = "blk"; d.id = "blk"; p.appendChild(d);'
  + 'p.appendChild(document.createTextNode("after"));'
  + 'document.body.appendChild(p);'
  + 'var ol = document.createElement("ol"); ol.id = "menu";'
  + 'var li1 = document.createElement("li"); li1.id = "li1"; li1.textContent = "one";'
  + 'var li2 = document.createElement("li"); li2.id = "li2"; li2.textContent = "two"; li1.appendChild(li2);'
  + 'ol.appendChild(li1); document.body.appendChild(ol);'
  + '})();'
  + 'setTimeout(function () { document.querySelector("#rank a.item").className = "item on"; document.querySelector("#rank .ttl").textContent = "changed"; }, 1500);'
  + '<\/script></body></html>';

test('v0.164: the server renames what the HTML parser would restructure, and the client renames it back after parsing', () => {
  const start = helpersSource.indexOf("const XY_NEST = 'xy-nest-';");
  // v0.176 起 sanitizeClone 带 base 参数（节点所在文档的地址）
  const block = helpersSource.slice(start, helpersSource.indexOf('\n  function sanitizeClone(root, base) {', start));
  assert.ok(start > 0 && block.length > 400, 'the rename step is there');
  assert.ok(block.includes("const XY_NEST = 'xy-nest-';"), 'under a tag name the parser does not know');
  assert.ok(block.includes("if (within(el, isA, none)) swap(el, 'a');"), 'an anchor inside an anchor');
  assert.ok(block.includes("XY_P_CLOSES.has(c.tagName))) swap(el, 'p');"), 'a paragraph that holds block-level elements');
  assert.ok(block.includes("if (within(el, isItem, listEnd)) swap(el, 'li');"), 'a list item inside a list item of the same list');
  assert.ok(block.includes("listEnd = new Set([...XY_SCOPE_END, 'UL', 'OL'])"), 'a list nested in a list item is left alone');
  assert.ok(helpersSource.includes('return xyNestRename(clone);') && helpersSource.indexOf('return xyNestRename(clone);') > helpersSource.indexOf('stamp(root.children[i], clone.children[i]);'), 'it runs after the ids were stamped, so the ids travel with the renamed elements');
  assert.ok(clientSource.includes('const xyUnnest = (root, html) => {'), 'the client turns them back into the real elements with DOM calls');
  for (const site of ['xyUnnest(doc.body, safeHtml);', 'xyUnnest(holder, clean);', 'xyUnnest(d, clean);', 'xyUnnest(t.content, clean);']) assert.ok(clientSource.includes(site), site + ' — after every place that parses HTML');
});

test('v0.164: anchors nested in anchors, a paragraph holding a block and a list item inside a list item keep their structure in the mirror', { timeout: 60000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  const origin = http.createServer((req, res) => {
    if (req.url === '/img/pic.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); return; }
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
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check().catch(() => false)) return true; await sleep(100); } return false; };
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-14).map((l) => l.slice(0, 150)).join('\n');
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  // 结构与几何（只取个数、类名、矩形、文字字符数）
  const read = (w, doc) => {
    const R = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    const ids = Array.from(doc.querySelectorAll('[data-xy-id]')).map((el) => el.getAttribute('data-xy-id'));
    return {
      rankKids: Array.from(doc.querySelectorAll('#rank > *')).map((c) => c.tagName.toLowerCase() + '.' + String(c.className).split(' ')[0] + ':' + c.children.length),
      items: Array.from(doc.querySelectorAll('#rank a.item')).map((a) => ({ r: R(a), kids: Array.from(a.children).map((c) => c.tagName.toLowerCase() + '.' + c.className), nested: a.querySelectorAll('a.ttl').length })),
      pic: R(doc.querySelector('#rank .pic')),
      para: R(doc.getElementById('para')), paraKids: Array.from(doc.getElementById('para').children).map((c) => c.tagName.toLowerCase() + '.' + c.className), paraTail: Array.from(doc.getElementById('para').childNodes).filter((n) => n.nodeType === 3).length,
      menuKids: doc.querySelectorAll('#menu > *').length, li2Parent: doc.getElementById('li2') ? (doc.getElementById('li2').parentElement.id || doc.getElementById('li2').parentElement.tagName) : null,
      leftovers: doc.querySelectorAll('[class*="xy-nest"], xy-nest-a, xy-nest-p, xy-nest-li').length,
      dupIds: ids.length - new Set(ids).size, ttl: (doc.querySelector('#rank .ttl') || {}).textContent || null, firstClass: (doc.querySelector('#rank a.item') || {}).className || null,
    };
  };
  const ready = () => vp.evaluate(() => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; return !!(d && d.body && d.querySelectorAll('#rank a.item').length >= 3 && d.getElementById('para') && d.getElementById('menu')); });
  assert.ok(await until(ready, 20000), 'the mirror shows the page' + tail());
  // 页面脚本 1.5 秒后的两处改动（发给外层 a.item 的属性、发给嵌在里面的 a.ttl 的文字）到达访客
  assert.ok(await until(() => vp.evaluate(() => { const d = document.getElementById('mirrorFrame').contentDocument; const a = d.querySelector('#rank a.item'); return !!a && a.classList.contains('on') && (d.querySelector('#rank .ttl') || {}).textContent === 'changed'; }), 15000), 'the two later changes reach the visitor' + tail());
  await sleep(800);
  const m = await vp.evaluate((src) => { const d = document.getElementById('mirrorFrame').contentDocument; return (new Function('w', 'doc', 'return (' + src + ')(w, doc)'))(d.defaultView, d); }, String(read));
  const dp = await browser.newPage();
  await dp.setViewport({ width: 800, height: 600 });
  await dp.goto(`http://127.0.0.1:${origin.address().port}/`, { waitUntil: 'load', timeout: 15000 });
  await sleep(2500);
  const o = await dp.evaluate((src) => (new Function('return (' + src + ')(window, document)'))(), String(read));
  await dp.close();
  assert.deepEqual(m.rankKids, ['a.item:2', 'a.item:2', 'a.item:2'], 'the list has the three items and nothing else — no empty clones, nothing hoisted out' + JSON.stringify(m.rankKids) + tail());
  assert.equal(m.items.length, 3, 'exactly three a.item' + tail());
  m.items.forEach((it, i) => {
    assert.deepEqual(it.kids, ['img.pic', 'div.info'], 'item ' + i + ' still holds its picture and its info block' + tail());
    assert.equal(it.nested, 1, 'item ' + i + ' still holds the anchor nested inside it' + tail());
    assert.ok(Math.abs(it.r[2] - o.items[i].r[2]) <= 1 && Math.abs(it.r[3] - o.items[i].r[3]) <= 1 && Math.abs(it.r[1] - o.items[i].r[1]) <= 1, 'item ' + i + ' has the same box as on the origin (mirror ' + JSON.stringify(it.r) + ', origin ' + JSON.stringify(o.items[i].r) + ')' + tail());
  });
  assert.ok(Math.abs(m.pic[2] - 60) <= 1 && Math.abs(m.pic[3] - 40) <= 1, 'the picture keeps the style it gets from being inside .item' + JSON.stringify(m.pic) + tail());
  assert.deepEqual(m.paraKids, ['div.blk'], 'the paragraph still holds the block' + JSON.stringify(m.paraKids) + tail());
  assert.ok(Math.abs(m.para[3] - o.para[3]) <= 1, 'and is as high as on the origin (mirror ' + m.para[3] + ', origin ' + o.para[3] + ')' + tail());
  assert.equal(m.menuKids, 1, 'the outer list item still holds the inner one' + tail());
  assert.equal(m.li2Parent, 'li1', 'the inner list item is still inside #li1' + tail());
  assert.equal(m.leftovers, 0, 'no temporary tag is left behind' + tail());
  assert.equal(m.dupIds, 0, 'every node id appears once' + tail());
  assert.equal(m.ttl, o.ttl, 'the change sent to the nested anchor arrived' + tail());
  assert.equal(m.firstClass, o.firstClass, 'the change sent to the outer anchor arrived on the real element' + tail());
});
