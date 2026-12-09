'use strict';
// v0.175 镜像文档的文档模式跟源站走。
// 镜像文档一直是按 <!DOCTYPE html> 建的（v0.98：about:blank 没有文档类型，是怪异模式，表格不继承行高），源站的文档类型从没有带过来。
// 文档类型决定文档模式：标准、有限怪异（XHTML 1.0 Transitional 这一类带系统标识的）、怪异。同一份内容在不同的模式里排版不同——
// 本机 Chrome 156 实验：一段里只有一张 150×150 的行内图，标准模式这段 160.8 高（给文字的下沿留了位置），有限怪异与怪异模式 150 高。
// 外部站点实测：阮一峰首页的文档类型是 XHTML 1.0 Transitional，页脚那段图镜像比源站高 10.8 像素，首页整页高 968 对 960。
// 访客在镜像里看到的和直接打开源站不一样——是镜像这一侧不对。
// 现在：快照带上源站的文档类型（docType，没有就是空串），镜像文档按它建；同一会话里导航到文档类型不同的页面时换一个镜像文档重建
// （事件接线跟着重挂）。源站没有文档类型时也写一遍空文档：镜像文档只有写过之后地址才是入口页的地址（否则一直是 about:blank，
// 镜像里没改写过的相对地址解析不了，验证脚本也认不出镜像建好了）。
// （事件接线跟着重挂）。老服务端不带这个字段时照旧按 <!DOCTYPE html> 建。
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
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const helpersSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'page-helpers.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const LQ = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';
// 三种文档模式各一页：有限怪异、标准、怪异（没有文档类型）。内容相同：一段只有一张 150×150 的行内图、一段文字、一屏半的空白、一个输入框、三个链接。
// 页面上的脚本把收到的点击 / 输入 / 滚动位置报到源站（键里带页名和这是第几次打开）
const TYPES = { lq: LQ, std: '<!doctype html>', quirk: '' };
const page = (name, visit) => TYPES[name] + '<html><head><meta charset="utf-8"><style>body{margin:0}p.line{margin:0;width:300px;font-size:14px;line-height:30.8px}</style></head>'
  + '<body data-page="' + name + '" data-visit="' + visit + '">'
  + '<p class="line" id="imgline"><img id="im" src="/dot.png" width="150" height="150" style="display:inline;border:0;margin:0;padding:0"></p>'
  + '<p class="line" id="textline">x</p><div style="height:1500px"></div><input id="f" autocomplete="off">'
  + '<nav><a id="to-lq" href="/lq">lq</a> <a id="to-std" href="/std">std</a> <a id="to-quirk" href="/quirk">quirk</a></nav>'
  + '<script>var K = location.pathname.replace(/\\//g, "") + "-" + ' + visit + ';'
  + 'function hit(k) { try { fetch("/hit?k=" + K + "-" + k, { cache: "no-store" }); } catch (e) {} }'
  + 'document.addEventListener("click", function (e) { hit("click-" + (e.target.id || e.target.tagName)); }, true);'
  + 'document.getElementById("f").addEventListener("input", function () { hit("input"); });'
  + 'var lastY = -1; window.addEventListener("scroll", function () { var y = Math.round(window.scrollY); if (y !== lastY) { lastY = y; hit("scroll-" + y); } }, { passive: true });'
  + '</script></body></html>';
// 一个文档（顶层或镜像 iframe 里的）里那一行的高、文档模式、文档类型
const MEASURE = (d) => {
  const p = d.getElementById('imgline'), t = d.getElementById('textline'), im = d.getElementById('im'), dt = d.doctype;
  if (!p || !t || !im || !d.body) return null;
  const r = (e) => Math.round(e.getBoundingClientRect().height * 100) / 100;
  return { page: d.body.getAttribute('data-page'), visit: d.body.getAttribute('data-visit'), url: d.defaultView ? d.defaultView.location.href : '', img: r(p), text: r(t), imgBox: r(im), ok: im.complete && im.naturalWidth > 0, compat: d.compatMode, dt: dt ? [dt.name, dt.publicId, dt.systemId] : null };
};

test('v0.175: the snapshot carries the document type of the origin page; the client accepts it in one strict shape', () => {
  const snapFn = helpersSource.slice(helpersSource.indexOf("let bodyClass = '', bodyAttrs = '', bodyStyleAttr = null;"), helpersSource.indexOf('return { css, html: clone.innerHTML'));
  assert.ok(snapFn.includes("docType = dt ? '<!DOCTYPE ' + dt.name + (dt.publicId ? ' PUBLIC \"' + dt.publicId + '\"' : '') + (dt.systemId ? ' \"' + dt.systemId + '\"' : '') + '>' : ''"), 'the document type is serialised the way HTML serialises it: name, public id, system id');
  assert.ok(snapFn.includes("if (document.contentType === 'text/html') {") && snapFn.includes('let docType;\n'), 'only HTML documents have the three document modes: for any other document type the field is left out and the client builds the v0.98 document');
  assert.ok(helpersSource.includes('bodyStyleAttr, bodyId: idOf(document.body), docType,'), 'the snapshot returns it (no document type = empty string)');
  assert.ok(serverSource.includes("docStyle: snap.docStyle, docType: snap.docType }"), 'the snapshot message carries it');
  const m = /const mirrorDocTypeOk = \(t\) => (.*);\n/.exec(clientSource);
  assert.ok(m, 'the client validates the document type before writing it into the mirror document');
  const ok = new Function('return (t) => ' + m[1] + ';')();
  for (const s of ['', '<!DOCTYPE html>', LQ, '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">', '<!DOCTYPE html "-//W3C//DTD HTML 4.01//EN">']) assert.equal(ok(s), true, 'accepted: ' + JSON.stringify(s));
  for (const s of [undefined, null, 7, '<!doctype html>', '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">', '<!DOCTYPE html><script>alert(1)</script>', LQ + '\n<script>alert(1)</script>', '<!DOCTYPE html PUBLIC "a" "b"><img src=x onerror=alert(1)>',
    '<!DOCTYPE html PUBLIC "a>b" "c">', '<!DOCTYPE html PUBLIC "a<c" "d">', '<!DOCTYPE html \'x\'>', '<!DOCTYPE>', '<!DOCTYPE html\n>', '<!-- x -->', '<!DOCTYPE 例子>', '<!DOCTYPE ' + 'a'.repeat(500) + '>']) assert.equal(ok(s), false, 'rejected: ' + JSON.stringify(s));
  assert.ok(clientSource.includes('function ensureMirrorDoc(docType) {') && clientSource.includes('const doc = ensureMirrorDoc(docType);'), 'the mirror document is created with the document type of the snapshot');
  assert.ok(clientSource.includes('const want = mirrorDocTypeOk(docType) ? docType : \'<!DOCTYPE html>\';'), 'anything that is not a document type falls back to the v0.98 document');
  // 老服务端不带这个字段：照 v0.98 的原样，不换文档
  const fn = clientSource.slice(clientSource.indexOf('function ensureMirrorDoc(docType) {'), clientSource.indexOf('\n}\n', clientSource.indexOf('function ensureMirrorDoc(docType) {')));
  assert.ok(fn.includes('if (docType === undefined) {') && fn.includes("if (blank && doc.compatMode === 'BackCompat') { writeMirrorDoc(doc, '<!DOCTYPE html>'); doc = frame.contentDocument; }"), 'without the field the document is still switched to standards mode when it is still blank (v0.98), and never replaced');
  assert.ok(fn.includes('if (blank) {') && fn.includes('if (!doc.__xyBuilt || mirrorDocType(doc) !== want) { writeMirrorDoc(doc, want); doc = frame.contentDocument; }'), 'a blank document gets the document type of the page — and is written even when the page has none');
  const wr = clientSource.slice(clientSource.indexOf('function writeMirrorDoc(doc, docType) {'), clientSource.indexOf('function mirrorDocTypeIs(docType) {'));
  assert.ok(wr.includes("doc.write((docType || '') + '<html><head></head><body></body></html>');") && wr.includes('try { doc.__xyBuilt = true; } catch (e) {}'), 'the write is what gives the mirror document the address of the entry page, and it leaves a mark so that a page without a document type is not skipped');
  assert.ok(fn.includes('} else if (mirrorDocType(doc) !== want) {') && fn.includes('frame.replaceWith(fresh);') && fn.includes('mirrorWired = false;'), 'a built document of another type is replaced by a fresh iframe and wired again');
  assert.ok(clientSource.includes('if (samePath && mirrorDocTypeIs(j.docType))'), 'a snapshot of the same path whose document type differs is built, not morphed into the old document');
  assert.equal((clientSource.match(/j\.bodyStyleAttr, j\.docType\)/g) || []).length, 1, 'the snapshot handler passes it to buildMirror');
  assert.ok(clientSource.includes("const snapKey = css + '\\u0000' + j.html + '\\u0000' + (j.docType === undefined ? '' : j.docType);"), 'two pages with the same content but different document types are not one and the same snapshot (the de-duplication key carries the document type)');
  assert.equal((clientSource.match(/cachedSnap\.bodyStyleAttr, cachedSnap\.docType\)/g) || []).length, 1, 'the cached-snapshot rebuild passes it too');
  assert.ok(clientSource.includes('bodyStyleAttr: j.bodyStyleAttr, docType: j.docType,'), 'lastSnapData keeps it for the reconnect rebuild');
});

async function setup(t) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const hits = {}, visits = {};
  const origin = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    if (u.pathname === '/dot.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); return; }
    if (u.pathname === '/hit') { const k = u.searchParams.get('k') || ''; hits[k] = (hits[k] || 0) + 1; res.writeHead(204); res.end(); return; }
    const m = /^\/(lq|std|quirk)$/.exec(u.pathname);
    if (m) { visits[m[1]] = (visits[m[1]] || 0) + 1; res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page(m[1], visits[m[1]])); return; }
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
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  // 访客页面里抛出的异常与 console.error：失败信息里带出来
  const errs = [];
  const watch = (tab) => { tab.on('pageerror', (e) => errs.push('pageerror: ' + String(e && e.message).slice(0, 200))); tab.on('console', (m) => { if (m.type() === 'error') errs.push('console.error: ' + m.text().slice(0, 200)); }); };
  const n = +(process.env.XY_TEST_TAIL || 14); // 失败信息里带几行引擎日志
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-n).map((l) => l.slice(0, 150)).join('\n') + (errs.length ? '\n--- visitor page ---\n' + errs.slice(-8).join('\n') : '');
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { try { if (await check()) return true; } catch (e) {} await sleep(100); } return false; };
  // puppeteer 不把函数当参数传进页面，传源码
  const mirrorState = (tab) => tab.evaluate((src) => { const f = document.getElementById('mirrorFrame'); return f && f.contentDocument ? (new Function('d', 'return (' + src + ')(d)'))(f.contentDocument) : null; }, String(MEASURE));
  // 直接打开源站的同一页（同一个访客浏览器、同样的视口）量到的数——镜像要和它一致
  const direct = async (name) => { const q = await browser.newPage(); await q.setViewport({ width: 800, height: 600 }); await q.goto(originBase + '/' + name, { waitUntil: 'load', timeout: 30000 }); const r = await q.evaluate((src) => (new Function('return (' + src + ')'))()(document), String(MEASURE)); await q.close(); return r; };
  const mirrorFrame = async (tab) => { const fh = await tab.$('#mirrorFrame'); return fh.contentFrame(); };
  return { hits, visits, browser, base, tail, until, mirrorState, direct, mirrorFrame, watch };
}

test('v0.175: a mirror of a page in limited-quirks or quirks mode is laid out like the page itself, not like a standards-mode document', { timeout: 150000 }, async (t) => {
  const h = await setup(t); if (!h) return;
  const d = {}; for (const n of Object.keys(TYPES)) d[n] = await h.direct(n);
  assert.deepEqual([d.lq.img, d.lq.compat], [150, 'CSS1Compat'], 'opened directly, the XHTML 1.0 Transitional page keeps an image-only paragraph at the image height (limited quirks): ' + JSON.stringify(d.lq));
  assert.deepEqual([d.std.img > d.lq.img, d.std.compat], [true, 'CSS1Compat'], 'opened directly, the standards-mode page leaves the strut under the image (taller than in limited quirks: ' + d.std.img + ' against ' + d.lq.img + '): ' + JSON.stringify(d.std));
  assert.deepEqual([d.quirk.img, d.quirk.compat], [150, 'BackCompat'], 'opened directly, the page without a document type is in quirks mode: ' + JSON.stringify(d.quirk));
  for (const n of Object.keys(TYPES)) {
    const before = h.visits[n] || 0;
    const tab = await h.browser.newPage(); h.watch(tab); await tab.setViewport({ width: 800, height: 600 });
    await tab.goto(h.base + '/' + n, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const got = await h.until(async () => { const m = await h.mirrorState(tab); return !!m && m.page === n && +m.visit > before; }, 25000);
    const m = await h.mirrorState(tab);
    assert.ok(got, 'the mirror shows the page ' + n + JSON.stringify(m) + h.tail());
    assert.deepEqual([m.compat, m.dt], [d[n].compat, d[n].dt], n + ': the mirror document has the document type, and so the mode, of the origin page: ' + JSON.stringify([m, d[n]]));
    assert.ok(Math.abs(m.img - d[n].img) < 0.05, n + ': a line holding only an inline image is as tall in the mirror as on the origin (' + d[n].img + '): ' + m.img);
    assert.ok(Math.abs(m.text - d[n].text) < 0.05, n + ': a line of text is as tall in the mirror as on the origin (' + d[n].text + '): ' + m.text);
    assert.ok(m.url !== 'about:blank' && m.url === h.base + '/' + n, n + ': the mirror document carries the address of the entry page (it is written even when the page has no document type): ' + m.url);
    await tab.close();
  }
});

test('v0.175: navigating between pages of different document types in one session — the mirror document follows, and input is still forwarded exactly once', { timeout: 240000 }, async (t) => {
  const h = await setup(t); if (!h) return;
  const d = {}; for (const n of Object.keys(TYPES)) d[n] = await h.direct(n);
  const tab = await h.browser.newPage(); h.watch(tab); await tab.setViewport({ width: 800, height: 600 });
  // 访客页面发出去的鼠标按下消息数：换文档重新接线以后每点一次只能有一条
  await tab.evaluateOnNewDocument(() => { const o = WebSocket.prototype.send; window.__downs = 0; WebSocket.prototype.send = function (data) { const s = typeof data === 'string' ? data.slice(0, 80) : ''; if (s.indexOf('"type":"mouse"') > 0 && s.indexOf('"action":"down"') > 0) window.__downs++; return o.call(this, data); }; });
  const downs = () => tab.evaluate(() => window.__downs);
  t.after(() => tab.close().catch(() => {}));
  // 在当前镜像里先滚一屏，再点一个输入框打两个字，最后点一个链接去下一页；逐项核对源站收到几次
  const typeAndScroll = async (name) => {
    const m0 = await h.mirrorState(tab), key = name + '-' + m0.visit;
    await sleep(700);
    // 滚动放在点输入框之前，并且等源站收到。点输入框时页面还会自己滚到底；此前访客端还没报过这一页的位置，引擎每秒一次的
    // 兜底位置上报带着旧位置（页顶）回来，正好落在“页面已经滚了、滚动事件还没派发到访客端监听”的一小段里，镜像被拽回页顶，
    // 点击落在留白块上——机器忙时这段变长，用例偶发红（访客端报过位置以后这种下发不会再有）。见 scroll-stale-sync.test.js
    let fr = await h.mirrorFrame(tab);
    await fr.evaluate(() => window.scrollTo(0, 300));
    const scrolled = await h.until(() => (h.hits[key + '-scroll-300'] || 0) > 0, 10000);
    assert.ok(scrolled, name + ': scrolling the mirror document reaches the origin' + JSON.stringify(h.hits) + h.tail());
    await sleep(200);
    const downs0 = await downs(), clicks0 = h.hits[key + '-click-f'] || 0, inputs0 = h.hits[key + '-input'] || 0;
    fr = await h.mirrorFrame(tab);
    await fr.click('#f');
    await sleep(300);
    await fr.type('#f', 'ab');
    const typed = await h.until(() => (h.hits[key + '-input'] || 0) > inputs0, 10000);
    await sleep(600);
    const inputs = (h.hits[key + '-input'] || 0) - inputs0, fieldClicks = (h.hits[key + '-click-f'] || 0) - clicks0, sent = (await downs()) - downs0;
    assert.ok(typed, name + ': typing into the field of the mirror reaches the origin' + JSON.stringify(h.hits) + h.tail());
    return { inputs, fieldClicks, sent };
  };
  const arrived = async (name, before) => {
    const got = await h.until(async () => { const m = await h.mirrorState(tab); return !!m && m.page === name && +m.visit > before; }, 25000);
    const m = await h.mirrorState(tab);
    assert.ok(got, 'the mirror shows the page ' + name + JSON.stringify(m) + h.tail());
    assert.deepEqual([m.compat, m.dt], [d[name].compat, d[name].dt], 'after the navigation the mirror document has the document type of the new page (' + name + '): ' + JSON.stringify([m, d[name]]));
    assert.ok(Math.abs(m.img - d[name].img) < 0.05, 'after the navigation the image-only line is as tall as on the origin (' + d[name].img + '): ' + m.img);
    assert.ok(m.url !== 'about:blank', 'after the navigation the mirror document still carries an address, not about:blank: ' + m.url);
    return m;
  };
  let before = h.visits.std || 0;
  await tab.goto(h.base + '/std', { waitUntil: 'domcontentloaded', timeout: 30000 });
  const first = await arrived('std', before);
  const base0 = await typeAndScroll('std');
  assert.ok(base0.inputs > 0 && base0.fieldClicks === 1 && base0.sent === 1, 'on the first document one click is forwarded once and typing arrives: ' + JSON.stringify(base0) + JSON.stringify(h.hits) + h.tail());
  assert.equal(h.hits['std-' + first.visit + '-scroll-300'] >= 1, true);
  // 标准 → 有限怪异 → 怪异 → 标准：每一步都换了文档模式
  for (const [from, to, link] of [['std', 'lq', 'to-lq'], ['lq', 'quirk', 'to-quirk'], ['quirk', 'std', 'to-std']]) {
    const fromKey = from + '-' + (await h.mirrorState(tab)).visit;
    before = h.visits[to] || 0;
    const sent0 = await downs();
    await (await h.mirrorFrame(tab)).click('#' + link);
    await arrived(to, before);
    await sleep(900);
    assert.equal(h.hits[fromKey + '-click-' + link], 1, from + ' → ' + to + ': the click on the link reached the origin exactly once' + JSON.stringify(h.hits) + h.tail());
    assert.equal((await downs()) - sent0, 1, from + ' → ' + to + ': one mouse-down message for the click' + h.tail());
    const r = await typeAndScroll(to);
    assert.deepEqual(r, base0, to + ': after the document was replaced typing, the click on the field and the scroll are forwarded as on the first document' + JSON.stringify([r, base0]) + JSON.stringify(h.hits) + h.tail());
  }
});
