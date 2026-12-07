'use strict';
// v0.160 <body> 里的 <meta> 与节点编号。快照克隆时 <meta> 整个删掉（安全：meta 的 content 不下发），但给镜像元素编号的
// “源站树 ↔ 克隆树”并行游走只跳过 script / noscript / template，没跳过 meta——body 里有 meta 的页面（商品页、新闻页的微数据常见）
// 从 meta 那一格起两棵树错位一格：meta 后面的那个元素拿到 meta 的编号、它的后代一个编号都没有，再往后的兄弟各拿下一个的编号。
// 外部站点实测（苹果首页，body 里一个 meta）：1233 个元素只有 44 个带编号，页头 827 个里 1 个；快照之后页面脚本做的改动补丁落不到
// 节点上，访客端请求修复、引擎整页重拍，漂移自愈每 10 秒再判一次“镜像丢了 1190 个节点”再重拍（每次 1.2MB），版面停在脚本初始化之前。
// 现在：编号游走与路径计算都跳过 meta，和克隆时删掉的是同一套。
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

// body 里的 meta 排在页头之前（微数据的常见位置）；页面脚本在 1.5 秒 / 2.2 秒后改两处
const links = Array.from({ length: 40 }, (_, i) => '<a href="/p' + i + '">p' + i + '</a>').join('');
const paras = Array.from({ length: 20 }, (_, i) => '<p>line ' + i + '</p>').join('');
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif}nav a{display:inline-block;padding:6px 10px}</style></head><body>'
  + '<div id="first">first</div><h1 class="visuallyhidden">title</h1>'
  + '<meta itemprop="datePublished" content="2026-12-07">'
  + '<div id="header"><nav id="nav">' + links + '</nav></div>'
  + '<main id="main"><section id="sec"><p id="late">before</p>' + paras + '</section></main>'
  + '<footer id="footer">footer</footer><span id="tail">tail</span>'
  + '<script>setTimeout(function () { document.getElementById("late").firstChild.nodeValue = "changed"; }, 1500);'
  + 'setTimeout(function () { document.getElementById("header").className = "after"; }, 2200);<\/script>'
  + '</body></html>';

test('v0.160: the id walk and the path calculation skip exactly the elements the clone drops — meta included', () => {
  assert.ok(helpersSource.includes("clone.querySelectorAll('script,noscript,template').forEach(n => n.remove());"), 'the clone drops script, noscript and template');
  assert.ok(helpersSource.includes("clone.querySelectorAll('meta').forEach(n => n.remove());"), 'and every meta');
  assert.ok(helpersSource.includes("const XY_SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'META']);"), 'so the live side of the id walk skips the same four');
  assert.equal((helpersSource.match(/!XY_SKIP\.has\(c\.tagName\.toUpperCase\(\)\)/g) || []).length, 2, 'both the id walk and the path calculation use it');
});

test('v0.160: a page with a <meta> inside <body> gets an id on every mirrored element, and later changes arrive as patches', { timeout: 60000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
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
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  const cdp = await vp.target().createCDPSession();
  await cdp.send('Network.enable');
  let snapshots = 0, firstHtml = '', fullPatches = 0;
  cdp.on('Network.webSocketFrameReceived', (e) => {
    const p = e.response.payloadData || '';
    if (p.startsWith('{"type":"dom-snapshot"')) { snapshots++; if (!firstHtml) { try { firstHtml = JSON.parse(p).html || ''; } catch (x) {} } }
    else if (p.startsWith('{"type":"dom-patches"') && /"full":true/.test(p.slice(0, 2000))) fullPatches++;
  });
  const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await check().catch(() => false)) return true; await sleep(100); } return false; };
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-16).map((l) => l.slice(0, 150)).join('\n');
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const state = () => vp.evaluate(() => { const f = document.getElementById('mirrorFrame'); const d = f && f.contentDocument; if (!d || !d.body) return null; const g = (s) => d.querySelector(s); const nav = g('#nav'); return { late: g('#late') ? g('#late').textContent : null, headerClass: g('#header') ? g('#header').className : null, navLinks: nav ? nav.querySelectorAll('a').length : -1, navH: nav ? Math.round(nav.getBoundingClientRect().height) : -1 }; });
  // 页面脚本的两处改动（最早 1.5 秒 / 2.2 秒）到达访客
  const arrived = await until(async () => { const s = await state(); return !!s && s.late === 'changed' && s.headerClass === 'after'; }, 15000);
  // 再看 3 秒：这期间不该有第二次整页快照
  const seenAt = snapshots;
  await sleep(3000);
  const stamped = (id) => new RegExp('<[a-z0-9]+[^>]*\\bid="' + id + '"[^>]*\\bdata-xy-id="\\d+"').test(firstHtml);
  for (const id of ['nav', 'sec', 'late', 'footer', 'tail']) assert.ok(stamped(id), '#' + id + ' carries its node id in the snapshot' + tail());
  assert.ok(firstHtml.indexOf('datePublished') < 0, 'the meta itself is still not sent');
  const unstamped = await vp.evaluate(() => { const d = document.getElementById('mirrorFrame').contentDocument; let n = 0; d.body.querySelectorAll('*').forEach((el) => { if (!el.hasAttribute('data-xy-id') && !Array.from(el.attributes).some((a) => a.name.startsWith('data-xy-'))) n++; }); return n; });
  assert.equal(unstamped, 0, 'every mirrored element has an id — the walk stays aligned past the meta' + tail());
  assert.ok(arrived, 'the two later changes reach the visitor' + tail());
  assert.equal(snapshots - seenAt, 0, 'nothing triggers a second full snapshot afterwards' + tail());
  assert.equal(fullPatches, 0, 'and nothing needs a full-patch repair' + tail());
  const s = await state();
  assert.equal(s.navLinks, 40, 'the subtree right after the meta is complete');
  // 导航里的链接按样式排成几行（没修的时候镜像里是一列，一行一个链接）。行高随字体而异：Windows 上三行 108 像素，Linux 容器里
  // 90 像素——所以只和“同一个浏览器直接打开源站”比
  const dp = await browser.newPage();
  await dp.setViewport({ width: 800, height: 600 });
  await dp.goto(`http://127.0.0.1:${origin.address().port}/`, { waitUntil: 'load', timeout: 15000 });
  const directH = await dp.evaluate(() => Math.round(document.getElementById('nav').getBoundingClientRect().height));
  await dp.close();
  assert.ok(s.navH < 400, 'the page stylesheet is in effect: the nav is a few rows high, not one link per line (got ' + s.navH + ')' + tail());
  assert.ok(Math.abs(s.navH - directH) <= 1, 'the nav is as high as on the origin opened directly in the same browser (mirror ' + s.navH + ', origin ' + directH + ')' + tail());
});
