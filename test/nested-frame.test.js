'use strict';
// v0.176 同源内嵌框架：外部样式表、相对地址、<html> 上的属性都按框架文档自己的来。
// 页面里同源的 iframe 在快照里是内联的 srcdoc（v0.14）：内容剥脚本后原样序列化，访客端当成一个真实文档渲染。
// 此前这份 srcdoc 是按顶层页面的样子拼的：
//   · （文档类型：没有改。srcdoc 文档恒为标准模式——本机 Chrome 156 实验：父文档是标准 / 有限怪异 / 怪异，srcdoc 里写哪种
//     文档类型都按标准模式排版；所以框架文档是有限怪异 / 怪异模式时，里面只有行内图的行在镜像里仍高一点，见用例末尾）
//   · <link rel="stylesheet"> 引的外部样式表整个没带——只拼了 <style> 里的；框架靠外部样式表的，镜像里整个框架没有样式
//     （实验：body 的背景色、@import 进来的规则都不生效）；
//   · 相对地址按顶层页面的地址解析——框架文档不在同一个目录时全部指错（实验：框架在 /sub/ 下，图 dot.png 被改写成根目录的 /dot.png）。
// 现在：<html> 上的属性、link 引的样式表（按文档序，规则文本由浏览器已经解析好的 cssRules 取，url() 按样式表
// 自己的地址改写，同源的 @import 递归展开，带 media 的包进 @media；跨源又读不到的换成指向 /m/o 代理的一条 @import）、
// 相对地址的基址，都按框架文档自己的来；about:blank / about:srcdoc 的框架文档按规范继承父文档的地址。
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
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const LQ = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';
// 三个框架文档，内容相同、只差文档类型：有限怪异、标准、怪异（没有文档类型）。都放在 /sub/ 下，地址全是相对的。
// 外部样式表 /sub/inner.css 里有一条同源的 @import（../lib/more.css：在另一个目录，里面也有一条相对 url() 的背景图）、一条带相对 url() 的背景图；
// 另有一个跨源的样式表（第二个源站，不带 CORS）
const TYPES = { lq: LQ, std: '<!doctype html>', quirk: '' };
const inner = (name, crossPort) => TYPES[name] + '<html lang="zh" class="inner-html"><head><meta charset="utf-8"><link rel="stylesheet" href="inner.css">'
  + '<link rel="stylesheet" href="http://127.0.0.1:' + crossPort + '/x.css"><style>#t{color:rgb(1,2,3)}</style></head>'
  + '<body class="inner-body" data-x="1" style="margin:0">'
  + '<p id="imgline"><img id="im" src="dot.png" width="150" height="150" style="display:inline;border:0;margin:0;padding:0"></p>'
  + '<p id="t">x</p><p id="t2">x</p><p id="bg">x</p><p id="bg2">x</p><a id="l" href="page.html">p</a></body></html>';
const OUTER = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}iframe{width:400px;height:320px;border:0;display:block}</style></head><body>'
  + '<iframe id="f-lq" src="/sub/lq"></iframe><iframe id="f-std" src="/sub/std"></iframe><iframe id="f-quirk" src="/sub/quirk"></iframe></body></html>';
// 一个文档里的数字：文档模式、文档类型、<html> 的属性、那段的高、几处计算样式、图与链接的地址
const MEASURE = `(d) => {
  const el = (id) => d.getElementById(id), cs = (id) => { const e = el(id); return e ? getComputedStyle(e) : null; };
  const dt = d.doctype, im = el('im');
  const r = { compat: d.compatMode, dt: dt ? [dt.name, dt.publicId, dt.systemId] : null, lang: d.documentElement ? d.documentElement.getAttribute('lang') : null, htmlClass: d.documentElement ? d.documentElement.getAttribute('class') : null,
    img: el('imgline') ? Math.round(el('imgline').getBoundingClientRect().height * 100) / 100 : null,
    t: cs('t') && cs('t').color, t2: cs('t2') && cs('t2').color, bg2Img: cs('bg2') && cs('bg2').backgroundImage, bodyBg: cs('imgline') ? getComputedStyle(d.body).backgroundColor : null, bgImg: cs('bg') && cs('bg').backgroundImage,
    imSrc: im ? im.getAttribute('src') : null, imOk: im ? (im.complete && im.naturalWidth > 0) : null, link: el('l') ? el('l').getAttribute('href') : null };
  const st = d.querySelector('style'); r.styleHead = st ? (st.textContent || '').slice(0, 70) : null;
  return r;
}`;

test('v0.176: the snapshot of a same-origin iframe carries the linked stylesheets, the attributes of its <html> and the relative addresses of the frame document', () => {
  const at = helpersSource.indexOf('function sanitizeClone(root, base) {');
  assert.ok(at > 0, 'sanitizeClone takes the base address of the document the nodes live in');
  const fn = helpersSource.slice(at, helpersSource.indexOf('\n  }\n', at));
  assert.ok(fn.includes("clone.querySelectorAll('*').forEach((el) => stripAttributes(el, base));") && fn.includes('stripAttributes(clone, base);'), 'every element of the clone is stripped with that base');
  assert.ok(fn.includes('const innerBase = docBaseOf(doc.body, base);') && fn.includes("'<!doctype html>' + htmlOpen + '<head><style>' + frameStylesText(doc, innerBase) + '</style></head>' + sanitizeClone(doc.body, innerBase).outerHTML"), 'a same-origin iframe is serialised with the stylesheets, the attributes of its <html> and the base of its own document');
  assert.ok(!helpersSource.includes("'<html><head><style>' + styles + '</style></head>'") && !helpersSource.includes('frameDocType('), 'only the inline styles are no longer the whole stylesheet part of the frame, and the frame document type is not carried (a srcdoc document is always in standards mode)');
  const st = helpersSource.slice(helpersSource.indexOf('function frameStylesText(doc, base) {'), helpersSource.indexOf('\n  }\n', helpersSource.indexOf('function frameStylesText(doc, base) {')));
  assert.ok(st.includes("doc.querySelectorAll('style, link[rel~=\"stylesheet\"]')") && st.includes('r.type === 3') && st.includes("return head + out;"), 'style elements and linked sheets are taken in document order, same-origin imports are expanded, and imports for unreadable cross-origin sheets come first');
  const strip = helpersSource.slice(helpersSource.indexOf('function stripAttributes(el, base) {'), helpersSource.indexOf('\n  }\n', helpersSource.indexOf('function stripAttributes(el, base) {')));
  assert.ok(strip.includes('const b = base || location.href;') && strip.includes('fixSrcset(a.value, b)') && strip.includes('cssUrlRewrite(a.value, b)') && strip.includes('new URL(nav2, b)') && strip.includes('fixUrl(a.value, b)'), 'relative addresses of a frame node are resolved against the frame document');
  const base = helpersSource.slice(helpersSource.indexOf('function docBaseOf(node, fallback) {'), helpersSource.indexOf('\n  }\n', helpersSource.indexOf('function docBaseOf(node, fallback) {')));
  assert.ok(base.includes('d !== document') && base.includes('/^about:/.test(u)') && base.includes('fallback || location.href'), 'a blank or srcdoc frame document inherits the address of the document that contains it');
});

test('v0.176: a same-origin iframe in the mirror has the styles, the attributes and the addresses of the frame itself', { timeout: 120000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  const hits = {};
  const note = (u) => { const p = new URL(u, 'http://x').pathname; hits[p] = (hits[p] || 0) + 1; };
  // 第二个源站：只有一份跨源样式表，不带 CORS
  const other = http.createServer((req, res) => { note('(other)' + req.url); res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' }); res.end('#t{color:rgb(7,6,5)}'); });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const crossPort = other.address().port;
  const origin = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    note(u.pathname);
    const page = (body) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
    if (u.pathname === '/') return page(OUTER);
    const m = /^\/sub\/(lq|std|quirk)$/.exec(u.pathname);
    if (m) return page(inner(m[1], crossPort));
    if (u.pathname === '/sub/inner.css') { res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' }); res.end('@import "../lib/more.css";\np{margin:0;width:300px;font-size:14px;line-height:30.8px}\nbody{background-color:rgb(9,8,7)}\n#bg{background-image:url("bg.png")}'); return; }
    if (u.pathname === '/lib/more.css') { res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' }); res.end('#t2{color:rgb(4,5,6)}\n#bg2{background-image:url("dot.png")}'); return; }
    if (u.pathname === '/sub/dot.png' || u.pathname === '/sub/bg.png' || u.pathname === '/lib/dot.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const originBase = 'http://127.0.0.1:' + origin.address().port;
  const lines = [];
  const mirror = createMirror({ originUrl: originBase + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); other.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => other.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-12).map((l) => l.slice(0, 150)).join('\n');
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await check()) return true; } catch (e) {} await sleep(100); } return false; };
  const inDoc = (d, src) => (new Function('d', 'return (' + src + ')(d)'))(d);
  const vp = await browser.newPage();
  await vp.setViewport({ width: 900, height: 1000 });
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const frameState = (name) => vp.evaluate((src, id) => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; const fr = d && d.getElementById(id); const fd = fr && fr.contentDocument; return fd && fd.body ? (new Function('d', 'return (' + src + ')(d)'))(fd) : null; }, String(MEASURE), 'f-' + name);
  // 直接打开三个框架文档量到的数——镜像里的框架要和它们一致
  const direct = {};
  for (const n of Object.keys(TYPES)) { const q = await browser.newPage(); await q.setViewport({ width: 400, height: 320 }); await q.goto(originBase + '/sub/' + n, { waitUntil: 'load', timeout: 30000 }); await sleep(500); direct[n] = await q.evaluate((src) => (new Function('return (' + src + ')(document)'))(), String(MEASURE)); await q.close(); }
  assert.deepEqual([direct.lq.compat, direct.lq.dt[1].slice(0, 30), direct.lq.img], ['CSS1Compat', '-//W3C//DTD XHTML 1.0 Transiti', 150], 'opened directly, the limited-quirks frame keeps the image-only paragraph at the image height: ' + JSON.stringify(direct.lq));
  assert.deepEqual([direct.lq.t2, direct.lq.bodyBg, direct.quirk.compat], ['rgb(4, 5, 6)', 'rgb(9, 8, 7)', 'BackCompat'], 'opened directly, the linked sheet, its import and the body colour apply, and the frame without a document type is in quirks mode: ' + JSON.stringify([direct.lq, direct.quirk]));
  const got = await until(async () => { const m = await frameState('lq'); return !!(m && m.img !== null); }, 25000);
  assert.ok(got, 'the first frame is in the mirror with its content' + JSON.stringify(await frameState('lq')) + tail());
  // 外部样式表里的背景图经代理取到（源站收到访客这一次的请求）之后再量
  await until(() => (hits['/sub/bg.png'] || 0) >= 2, 15000);
  await sleep(500);
  for (const n of Object.keys(TYPES)) {
    const m = await frameState(n), d = direct[n];
    assert.ok(m, 'frame ' + n + ' is in the mirror' + tail());
    assert.deepEqual([m.compat, m.dt], ['CSS1Compat', ['html', '', '']], n + ': the frame document in the mirror is a srcdoc document — always in standards mode, whatever the frame\'s own document type: ' + JSON.stringify([m.compat, m.dt]));
    assert.deepEqual([m.lang, m.htmlClass], ['zh', 'inner-html'], n + ': the attributes of the frame\'s <html> are carried: ' + JSON.stringify([m.lang, m.htmlClass]));
    if (n === 'std') assert.ok(Math.abs(m.img - d.img) < 0.05, 'std: for a frame in standards mode the image-only paragraph is as tall in the mirror as in the frame: ' + m.img + ' against ' + d.img);
    else assert.ok(m.img > d.img && Math.abs(m.img - direct.std.img) < 0.05, n + ': known limit — the frame is in limited-quirks or quirks mode and the mirror\'s srcdoc frame is in standards mode, so the image-only paragraph is as tall as in the standards-mode frame: ' + m.img + ' against ' + d.img + ' (standards ' + direct.std.img + ')');
    assert.deepEqual([m.t, m.t2, m.bodyBg], [d.t, d.t2, d.bodyBg], n + ': the inline style, the linked sheet and the rule imported by it apply in the mirror: ' + JSON.stringify([m.t, m.t2, m.bodyBg]) + ' against ' + JSON.stringify([d.t, d.t2, d.bodyBg]));
    assert.ok(/\/sub\/bg\.png/.test(m.bgImg || ''), n + ': the relative address inside the linked sheet is rewritten against the sheet\'s own address: ' + m.bgImg);
    assert.ok(/\/lib\/dot\.png/.test(m.bg2Img || ''), n + ': a rule imported from a sheet in another directory has its own address as the base: ' + m.bg2Img);
    assert.ok(/\/sub\/dot\.png$/.test(m.imSrc || '') && m.imOk === true, n + ': the relative address of the image is rewritten against the frame document\'s address and the image loads: ' + JSON.stringify([m.imSrc, m.imOk]));
    assert.equal(m.link, '/sub/page.html', n + ': a relative link in the frame keeps the path it has in the frame: ' + m.link);
  }
  assert.equal(hits['/dot.png'], undefined, 'nothing asked the origin for the image at the top-level address' + JSON.stringify(hits));
  assert.equal(hits['/bg.png'], undefined, 'nothing asked the origin for the background at the top-level address' + JSON.stringify(hits));
  assert.ok((hits['/sub/dot.png'] || 0) >= 2 && (hits['/sub/bg.png'] || 0) >= 2 && (hits['/lib/dot.png'] || 0) >= 2, 'the visitor fetched the frame\'s image and both backgrounds through the proxy: ' + JSON.stringify(hits));
  assert.equal(hits['/lib/bg.png'], undefined, 'the rule from the imported sheet did not take the top-level sheet\'s directory as its base' + JSON.stringify(hits));
  assert.ok(/^@import url\("\/m\/o\//.test((await frameState('lq')).styleHead || ''), 'a cross-origin sheet the page cannot read becomes an import of the proxy, at the top of the frame\'s style: ' + JSON.stringify((await frameState('lq')).styleHead));
});
