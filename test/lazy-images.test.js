'use strict';
// v0.161 镜像里的懒加载。镜像建在无脚本的沙箱 iframe 里（sandbox 只给 allow-same-origin），浏览器按“脚本禁用”处理，
// <img loading="lazy"> 的懒加载不生效——整页的图一进来就全取（外部站点实测：阿里云 261 张、汽车之家 534 张全取，
// 直连只取视口附近的几十张；本机 Chrome 156 实验：顶层文档 60 张取 39 张，这样的 iframe 里取 60 张）。
// 访客一打开就下整页的图，占带宽、内存和首屏的下载队列；隔离页面那边只有视口附近的图有尺寸，两边页高也对不上。
// 现在：进镜像前把地址收进 data-xy-lsrc / data-xy-lsrcset（<picture> 的 <source> 同理），装进镜像后由建在访客页面上的
// 观察器放回（提前量 1250 像素，与浏览器原生在快速网络上一致）。沙箱不动——它是不让镜像里的脚本运行的一道硬边界。
// v0.162：观察器的提前量对 iframe 里的元素不起作用，视口外 1250 像素之内那一段改由访客端按矩形自己判（滚动、改窗口大小、
// 新内容进来时查），按祖先的裁剪去掉轮播里藏着的图。外部站点实测：阿里云首页首屏下方 10 张、汽车之家 7 张此前没提前取。
// v0.174：<picture> 里的图只把 src 拿掉时，浏览器做源选择失败，把它判成“加载失败”——样式给了宽度就画破图图标，还有 20 像素的
// 自动最小高度（本机 Chrome 156 实验：属性 2560×20 的图条，宽 800 时本该 6.25，成了 20；小米首页 5 段通栏图条，镜像比源站高
// 47 像素）。现在属性里写了宽高的换成一张同尺寸的透明占位图（内嵌 SVG，不走网络），没写宽高的不收。同处还有一个老漏洞：
// 放回的各条路径只认 data-xy-lsrc，只有 srcset 的图收起来以后永远出不来——现在两类都认。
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const LAZY_SEL = 'img[data-xy-lsrc],img[data-xy-lsrcset]'; // 收着地址的图：两类都算（v0.174）
const WIDE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAACgAAAAAUCAIAAADOAfNMAAAA0UlEQVR42u3ZMQ0AAAzDsEIq/2vQhmOTJSPIm0wLAAAAAAAAwAORAAAAAAAAAMAABgAAAAAAAMAABgAAAAAAAMAABgAAAAAAAMAABgAAAAAAADCAAQAAAAAAADCAAQAAAAAAADCAAQAAAAAAADCAAQAAAAAAAAxgAAAAAAAAAAxgAAAAAAAAAAxgAAAAAAAAAAxgAAAAAAAAAAxgAAAAAAAAAAMYAAAAAAAAAAMYAAAAAAAAAAMYAAAAAAAAAAMYAAAAAAAAwAAGAAAAAAAA4IoFXnMNMFzsb6wAAAAASUVORK5CYII=', 'base64'); // 2560×20 的纯色 PNG：通栏图条的真图

test('v0.161: the client parks lazy image addresses before they enter the mirror and hands them to an observer on the visitor page', () => {
  assert.ok(clientSource.includes('<iframe id="mirrorFrame" title="mirror" sandbox="allow-same-origin"'), 'the mirror stays in the no-script sandbox iframe');
  const park = clientSource.slice(clientSource.indexOf('const LAZY_SEL = '), clientSource.indexOf('const lazyRestore = (img) => {'));
  assert.ok(park.includes("/^\\s*lazy\\s*$/i.test(el.getAttribute('loading') || '')"), 'only images the page itself marked lazy are parked');
  assert.ok(park.includes("el.setAttribute('data-xy-lsrc', el.getAttribute('src')); el.removeAttribute('src');"), 'the address is kept and the src taken off');
  assert.ok(park.includes("el.parentElement.querySelector('img[loading=\"lazy\" i]')"), 'the sources of a lazy picture are parked too');
  // v0.174 <picture> 里的图换成和属性同尺寸的透明占位图（只把 src 拿掉会被浏览器判成“加载失败”）；没写宽高的不收，它的 <source> 也不收
  assert.ok(park.includes("inPic ? lazyPlaceholder(el) : ''") && park.includes("el.setAttribute('src', ph)"), 'an image inside a <picture> gets a placeholder instead of a missing src');
  assert.ok(park.includes('lazyParkable(el)') && park.includes('lazyParkable(el.parentElement.querySelector'), 'images that could only be parked into the broken state, and the sources of such pictures, are left alone');
  const scrub = clientSource.slice(clientSource.indexOf('const scrubHtml = (str) => {'), clientSource.indexOf('const parseHtml = (str) => {'));
  assert.ok(scrub.includes('lazyPark(el);'), 'every piece of HTML that enters the mirror passes through here');
  const attach = clientSource.slice(clientSource.indexOf('const lazyScan = (node) => {'), clientSource.indexOf('function buildMirror('));
  assert.ok(attach.includes('new IntersectionObserver(') && attach.includes('rootMargin: LAZY_MARGIN'), 'the observer lives on the visitor page, not in the scripting-disabled mirror document');
  assert.ok(attach.includes('if (el.shadowRoot) { lazyHosts.add(el); lazyScan(el.shadowRoot); }'), 'images inside mirrored shadow trees are found as well');
  // v0.174 放回的各条路径都认“只收了 srcset 的图”（此前查询只认 data-xy-lsrc，这种图收起来以后永远出不来）
  assert.ok(clientSource.includes("const LAZY_SEL = '" + LAZY_SEL + "';") && attach.split('LAZY_SEL').length >= 6 && clientSource.includes("if (a.hasAttribute('data-xy-lsrc') || a.hasAttribute('data-xy-lsrcset')) lazyObserve(a)"), 'every path that hands a parked image back also covers an image whose srcset was parked');
  assert.ok(clientSource.slice(clientSource.indexOf('function buildMirror(')).includes('lazyAttach();'), 'attached once the mirror body exists');
  // v0.162 观察器的提前量对 iframe 里的元素不起作用：提前量那一段由访客端按矩形自己判
  assert.ok(clientSource.includes('const LAZY_MARGIN = 1250;'), 'the margin is kept as a number so the page can apply it itself');
  assert.ok(attach.includes("doc.addEventListener('scroll', lazySchedule, { capture: true, passive: true });"), 'scrolling anywhere in the mirror schedules the margin check');
  assert.ok(attach.includes('requestAnimationFrame(lazyNear)'), 'at most one check per frame');
});

test('v0.161: a long page with lazy images loads only the images near the viewport, and the next ones as the visitor scrolls', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  // 60 张懒加载图，各在一块 600 像素高的板块顶上（视口 600 高：提前量 1250 像素之内的是第 0–3 张）；另有一组 <picture>
  const N = 60;
  const page = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}div.b{height:600px}img{width:40px;height:40px}</style></head><body>'
    + '<picture><source srcset="/img/pic-2x.png" media="(min-width: 100px)"><img id="pic" loading="lazy" src="/img/pic-1x.png" width="40" height="40"></picture>'
    + Array.from({ length: N }, (_, i) => '<div class="b"><img id="i' + i + '" loading="lazy" width="40" height="40" src="/img/' + i + '.png"></div>').join('')
    // v0.174：<picture> 里的通栏图条（属性 2560×20，宽 800 时高该是 6.25）、一张没写宽高的，和两张只有 srcset 的
    + '<div class="b"><picture><source srcset="/img/wide-2x.png" media="(min-width: 100px)"><img id="wide" loading="lazy" src="/img/wide.png" width="2560" height="20" style="width:100%;height:auto"></picture></div>'
    + '<div class="b"><picture><img id="nodim" loading="lazy" src="/img/nodim.png"></picture></div>'
    + '<div class="b"><img id="onlyset" loading="lazy" srcset="/img/only-2x.png 2x" width="40" height="40"></div>'
    + '<div class="b"><picture><img id="picset" loading="lazy" srcset="/img/picset-2x.png 2x" width="2560" height="20" style="width:100%;height:auto"></picture></div>'
    + '</body></html>';
  const hits = {};
  const origin = http.createServer((req, res) => {
    const m = /^\/img\/([a-z0-9-]+)\.png$/.exec(req.url || '');
    if (m) { hits[m[1]] = (hits[m[1]] || 0) + 1; res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(/^(wide|picset|only)/.test(m[1]) ? WIDE : PNG); return; } // 2x 候选给大图：1×1 的图按 2x 折算原始宽度是 0
    if (req.url === '/' || (req.url || '').startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page); return; }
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
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-14).map((l) => l.slice(0, 150)).join('\n');
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check().catch(() => false)) return true; await sleep(100); } return false; };
  // 镜像里一张图的状态：有没有 src、收起来的地址、取到像素没有
  const imgState = (id) => vp.evaluate((i) => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; const im = d && d.getElementById(i); return im ? { src: im.getAttribute('src'), parked: im.getAttribute('data-xy-lsrc'), parkedSet: im.getAttribute('data-xy-lsrcset'), ok: im.complete && im.naturalWidth > 0, current: (im.currentSrc || '').split('/').pop() } : null; }, id);
  const farRequested = () => Array.from({ length: N - 20 }, (_, k) => k + 20).filter((i) => hits[String(i)]).length;
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  assert.ok(await until(async () => (await imgState('i0')) && (await imgState('i0')).ok, 20000), 'the first image on the page is shown' + tail());
  await sleep(2500);
  const first = await imgState('i0'), parked = await imgState('i30'), pic = await imgState('pic');
  assert.ok(first.src && first.ok, 'an image inside the margin keeps its address and loads' + tail());
  assert.equal(parked.src, null, 'an image far below the viewport has no src yet' + tail());
  assert.ok(/\/img\/30\.png$/.test(parked.parked || ''), 'its address is parked on the element' + tail());
  assert.equal(farRequested(), 0, 'none of the images 20–59 was requested from the origin by anyone' + tail());
  assert.ok(hits['0'] >= 1 && hits['pic-1x'] === undefined && hits['pic-2x'] >= 1, 'the picture takes its source candidate once it is shown' + JSON.stringify(hits) + tail());
  assert.ok(pic.ok && pic.current === 'pic-2x.png', 'the picture renders the candidate from its <source>' + tail());
  // v0.174 <picture> 里收起的图：只把 src 拿掉时浏览器做源选择失败，把它判成“加载失败”——样式给了宽度就画破图图标，
  // 另有 20 像素的自动最小高度（属性 2560×20、宽 800 的图条本该 6.25 高）。现在换成和属性同尺寸的透明占位图。
  const box = (id) => vp.evaluate((i) => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; const im = d && d.getElementById(i); return im ? { h: im.getBoundingClientRect().height, nat: [im.naturalWidth, im.naturalHeight], c: im.complete } : null; }, id);
  const wide = await imgState('wide'), wideBox = await box('wide');
  assert.ok(/\/img\/wide\.png$/.test(wide.parked || '') && /^data:image\/svg\+xml,/.test(wide.src || ''), 'an image inside a <picture> is parked with a transparent placeholder in its place' + JSON.stringify(wide) + tail());
  assert.ok(wideBox && Math.abs(wideBox.h - 800 * 20 / 2560) < 0.05, 'it is as tall as its width/height attributes say (6.25), not lifted to the broken-image minimum of 20: ' + (wideBox && wideBox.h));
  assert.deepEqual(wideBox && [wideBox.nat, wideBox.c], [[2560, 20], true], 'the placeholder is a loaded image of the attribute size');
  assert.equal(hits['wide'], undefined, 'the real image is not requested while it is parked' + JSON.stringify(hits) + tail());
  const nodim = await imgState('nodim');
  assert.ok(nodim && nodim.ok && !nodim.parked && /\/img\/nodim\.png$/.test(nodim.src || ''), 'an image inside a <picture> that has no width and height attributes is not parked: it could only end up in the broken state' + JSON.stringify(nodim) + tail());
  const picset = await imgState('picset'), picsetBox = await box('picset'), onlyset = await imgState('onlyset');
  assert.ok(/\/img\/picset-2x\.png/.test(picset.parkedSet || '') && /^data:image\/svg\+xml,/.test(picset.src || '') && picsetBox && Math.abs(picsetBox.h - 800 * 20 / 2560) < 0.05, 'the same for a picture image that only has a srcset: parked, with the placeholder, 6.25 tall' + JSON.stringify([picset, picsetBox]) + tail());
  assert.ok(/\/img\/only-2x\.png/.test(onlyset.parkedSet || '') && onlyset.src === null, 'an image outside a <picture> that only has a srcset has its candidates parked and needs no placeholder' + JSON.stringify(onlyset) + tail());
  assert.equal(hits['picset-2x'], undefined, 'its real image is not requested while it is parked' + JSON.stringify(hits) + tail());
  // v0.162 提前量：视口（600 高）下方 1250 像素之内的第 1–3 张也取回来，第 4 张（2400 像素处）不取。
  // 只看镜像里这些图片的地址放回了没有——隔离页面那边是浏览器原生在取，源站的请求次数分不出是谁取的
  const near = {}; for (const i of [1, 2, 3, 4]) near[i] = await imgState('i' + i);
  assert.ok([1, 2, 3].every((i) => near[i] && near[i].src && near[i].ok), 'images within the margin below the viewport are fetched ahead' + JSON.stringify(near) + tail());
  assert.equal(near[4].src, null, 'the first image beyond the margin is still parked' + tail());
  // 访客往下滚到第 30 张：它和它前后几张取回来，更远的仍然不取
  await vp.evaluate(() => { const f = document.getElementById('mirrorFrame'); f.contentWindow.scrollTo(0, 30 * 600); });
  assert.ok(await until(async () => { const s = await imgState('i30'); return s && s.ok; }, 10000), 'the image the visitor scrolled to is loaded' + tail());
  await sleep(1500);
  assert.ok(hits['30'] >= 1, 'it was requested from the origin' + tail());
  // 滚到 18000 处：提前量到 19850，第 31–33 张取回（原生也只提前到这里），第 34 张（20400 像素处）不取
  assert.ok(await until(async () => { const s = await imgState('i33'); return s && s.ok; }, 10000), 'images just below the new viewport are fetched ahead too' + tail());
  assert.equal((await imgState('i34')).src, null, 'the image beyond the margin from the new position is still parked' + tail());
  assert.equal(Array.from({ length: N - 45 }, (_, k) => k + 45).filter((i) => hits[String(i)]).length, 0, 'images further down are still not requested' + JSON.stringify(hits) + tail());
  const total = Object.values(hits).reduce((a, b) => a + b, 0);
  assert.ok(total < N, 'in total well under the whole page was fetched: ' + total + tail());
  // v0.174：滚到页尾那四块——占位图换成真图（取的是 <source> / srcset 的候选），高度不变；只收了 srcset 的图地址要放回来
  // （此前放回的查询只认 data-xy-lsrc，只有 srcset 的图收起来以后永远出不来）
  await vp.evaluate(() => { const f = document.getElementById('mirrorFrame'); f.contentWindow.scrollTo(0, 61 * 600); });
  for (const [id, name] of [['wide', 'wide-2x.png'], ['onlyset', 'only-2x.png'], ['picset', 'picset-2x.png']]) {
    assert.ok(await until(async () => { const s = await imgState(id); return s && s.ok && s.current === name; }, 10000), 'once the visitor reaches it, ' + id + ' shows its real candidate' + JSON.stringify(await imgState(id)) + tail());
  }
  for (const id of ['wide', 'picset']) { const b = await box(id); assert.ok(Math.abs(b.h - 800 * 20 / 2560) < 0.05, 'the box of ' + id + ' does not move when the real image arrives: ' + b.h + tail()); }
  const onlyset2 = await imgState('onlyset'), picset2 = await imgState('picset');
  assert.ok(onlyset2 && onlyset2.src === null && !onlyset2.parkedSet && picset2 && picset2.src === null && !picset2.parkedSet, 'what was parked is off the element again, and so is the placeholder' + JSON.stringify([onlyset2, picset2]) + tail());
});
