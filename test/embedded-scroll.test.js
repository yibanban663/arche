'use strict';
// v0.137 内嵌 iframe 布局下的页面滚动（真实浏览器：访客照实际入口页打开，鼠标真实点击/滚轮）。
// 镜像文档在 iframe 里，页面滚动发生在文档自己的滚动器上：
//   1) 页面没滚动时点击导航按钮照常有反应
//   2) 服务端发起的页面滚动（点锚点链接，源站开了平滑滚动）要跟到镜像文档上，停稳后不回弹
//   3) 滚动之后再点击：按下时上报的页面位置必须是镜像文档的真实位置，点击落在被点的元素上
//   4) v0.138 滚动之后来补丁，页面滚动位置保持不动（#mirrorBox 的 display 切换留下的“跳回切换时的位置”）
//   5) v0.138 平滑滚动途中补丁很密时也跟到锚点目标（写回的滚动事件按位置判回声，不再误当成本地滚动）
//   6) v0.138 键盘翻页：PageDown / End / Home 本地滚动，方向键经服务端跟回
//   7) v0.138 点锚点链接后地址栏带上 #，浏览器后退回到上一节；带 # 的深链直接开到对应位置
// 没有可用 Chromium 时跳过。XY_TEST_CHROME 指定两个浏览器（会话页、访客页）用的 Chrome 路径；
// XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里（对应引擎的 chromiumSandbox=false）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const VISITOR_ARGS = ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])];

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html { scroll-behavior: smooth; }
body { margin: 0; font: 16px sans-serif; }
nav { position: sticky; top: 0; height: 48px; background: #eee; }
nav a { display: inline-block; padding: 12px 16px; }
.sec { height: 900px; border-bottom: 1px solid #ccc; }
#btn { margin-top: 300px; margin-left: 40px; width: 160px; height: 48px; }
</style></head><body>
<nav><a id="nav-a" href="#sec3">to section 3</a><button id="navbtn" type="button">nav button</button></nav>
<div class="sec" id="sec1">one</div>
<div class="sec" id="sec2">two</div>
<div class="sec" id="sec3">three</div>
<div class="sec" id="sec4"><button id="btn" type="button">press</button><span id="out">init</span></div>
<div class="sec" id="sec5">five</div>
<div class="sec" id="sec6">six</div>
<script>
document.getElementById('navbtn').addEventListener('click', () => { document.getElementById('out').textContent = 'nav-clicked'; });
document.getElementById('btn').addEventListener('click', () => { document.getElementById('out').textContent = 'clicked-' + Math.round(window.scrollY); });
</script>
</body></html>`;

// 重页面：10 段，每段带长列表；段一进视口源站就往列表里再塞 400 行（访客侧随之收到一大批补丁、主线程忙），
// 用来压“平滑滚动途中写回引出的滚动事件被晚派发”的时序
const HEAVY = `<!doctype html><html><head><meta charset="utf-8"><style>
html { scroll-behavior: smooth; }
body { margin: 0; font: 14px sans-serif; }
nav { position: sticky; top: 0; height: 48px; background: #eee; }
nav a { display: inline-block; padding: 12px 16px; }
.sec { height: 900px; border-bottom: 1px solid #ccc; overflow: hidden; }
.list { margin: 0; padding: 0 0 0 16px; list-style: none; }
.list li { height: 18px; line-height: 18px; }
</style></head><body>
<nav><a id="nav-a" href="#sec9">to section 9</a></nav>
${Array.from({ length: 10 }, (_, i) => `<div class="sec" id="sec${i + 1}"><ul class="list"></ul></div>`).join('')}
<script>
for (const ul of document.querySelectorAll('.list')) for (let i = 0; i < 300; i++) { const li = document.createElement('li'); li.textContent = 'row ' + i; ul.appendChild(li); }
const io = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting || en.target.dataset.done) continue;
    en.target.dataset.done = '1';
    const ul = en.target.querySelector('.list');
    for (let i = 0; i < 400; i++) { const li = document.createElement('li'); li.textContent = 'late ' + i; ul.appendChild(li); }
  }
}, { rootMargin: '300px' });
document.querySelectorAll('.sec').forEach((s) => io.observe(s));
document.addEventListener('click', (e) => { const li = e.target.closest && e.target.closest('li'); if (li) li.textContent = 'hit-' + Math.round(window.scrollY); }, true);
</script>
</body></html>`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, what, ms = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => false);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('超时：' + what);
    await sleep(step);
  }
}

async function open(t, pageHtml = PAGE, entryPath = '/') {
  const origin = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(pageHtml); });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  const site = 'http://127.0.0.1:' + origin.address().port;
  const mirror = createMirror({ originUrl: site + '/', browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() {} } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  await page.goto('http://127.0.0.1:' + server.address().port + entryPath, { waitUntil: 'domcontentloaded' });
  // 镜像文档建好、布局稳定
  await waitFor(() => page.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('nav-a') && d.body.children.length >= 7); }), '镜像文档建好');
  await sleep(800);
  const scrollY = () => page.evaluate(() => Math.round(document.querySelector('#mirrorFrame').contentWindow.scrollY));
  // 镜像文档里某元素中心在访客页里的坐标（iframe 可能带缩放）
  const center = (sel) => page.evaluate((sel) => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.querySelector(sel).getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight), top: Math.round(r.top), viewH: w.innerHeight };
  }, sel);
  const out = () => page.evaluate(() => document.querySelector('#mirrorFrame').contentDocument.getElementById('out').textContent);
  // 停稳：连续 4 次（间隔 250ms）位置不变；12 秒还停不下来就报错并带上轨迹（此前会一直等到用例超时，看不出卡在哪）
  const settle = async () => {
    let last = await scrollY(), same = 0; const t0 = Date.now(); const trace = [last];
    while (same < 3) {
      if (Date.now() - t0 > 12000) throw new Error('镜像的滚动位置 12 秒内没有停稳；采样（每 250ms）: ' + trace.join(' '));
      await sleep(250); const now = await scrollY();
      if (now === last) same++; else { same = 0; last = now; }
      if (trace[trace.length - 1] !== now) trace.push(now);
    }
    return last;
  };
  return { page, scrollY, center, out, settle };
}

// 滚轮滚到第 4 段的按钮出现在视口中部（本地原生滚动 → 上报 → 服务端跟随），停稳后返回页面位置
async function wheelToButton(m) {
  const box = await m.page.evaluate(() => { const r = document.querySelector('#mirrorFrame').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await m.page.mouse.move(box.x, box.y);
  for (let i = 0; i < 40; i++) {
    const b = await m.center('#btn');
    if (b.top > 200 && b.top < b.viewH - 100) break;
    await m.page.mouse.wheel({ deltaY: 200 });
    await sleep(120);
  }
  await sleep(1500);
  const y = await m.settle();
  assert.ok(y > 2000, '镜像已滚过前三段（实际 ' + y + '）');
  return y;
}

test('v0.137 内嵌 iframe 下的页面滚动：点击照常有反应；点锚点链接后镜像跟着滚到目标并停稳', { timeout: 90000 }, async (t) => {
  const m = await open(t);
  if (!m) return;
  const nav = await m.center('#navbtn');
  await m.page.mouse.click(nav.x, nav.y);
  assert.equal(await waitFor(async () => (await m.out()) === 'nav-clicked' ? true : false, '导航按钮点击的反应'), true, '页面没滚动时点击照常有反应');
  // 点锚点链接：源站平滑滚动到第 3 段顶部（导航 48 + 每段 900 + 1px 边框 ×2 = 1850）
  const link = await m.center('#nav-a');
  await m.page.mouse.click(link.x, link.y);
  await waitFor(async () => (await m.scrollY()) > 1700, '锚点点击后镜像应跟着滚动');
  const y = await m.settle();
  assert.ok(Math.abs(y - 1850) <= 4, '镜像停在第 3 段顶部（实际 ' + y + '）');
  // 停稳后 2 秒内不回弹（写回引出的滚动事件不能再上报回去）
  await sleep(2000);
  assert.ok(Math.abs((await m.scrollY()) - y) <= 2, '停稳后不回弹（' + y + ' → ' + (await m.scrollY()) + '）');
});

test('v0.137 内嵌 iframe 下的页面滚动：滚动之后再点击，点击落在被点的元素上（按下时上报真实页面位置）', { timeout: 90000 }, async (t) => {
  const m = await open(t);
  if (!m) return;
  const y = await wheelToButton(m);
  const btn = await m.center('#btn');
  assert.ok(btn.top > 48 && btn.top < btn.viewH - 60, '按钮在视口内、没被吸顶导航挡住（top ' + btn.top + '）');
  await m.page.mouse.click(btn.x, btn.y);
  const text = await waitFor(async () => { const s = await m.out(); return /^clicked-\d+$/.test(s) ? s : false; }, '按钮点击的反应应出现在镜像里', 8000).catch(() => null);
  assert.ok(text, '点击落到了被点的按钮上（镜像里 #out 仍是 ' + (await m.out()) + '）');
  // 服务端按下时看到的页面位置与镜像一致：按钮回执里带着它自己的 window.scrollY
  assert.ok(Math.abs(Number(text.slice(8)) - y) <= 80, '服务端页面位置与镜像一致（回执 ' + text + '，镜像 ' + y + '）');
  assert.ok(Math.abs((await m.scrollY()) - y) <= 4, '点击没有把镜像拽回别处');
});

test('v0.138 滚动之后来一条补丁，镜像的页面滚动位置保持不动', { timeout: 90000 }, async (t) => {
  const m = await open(t);
  if (!m) return;
  const y = await wheelToButton(m);
  // 点吸顶导航上的按钮：页面不滚动，只改 #out 的文本（一条 inner 补丁）
  const nav = await m.center('#navbtn');
  await m.page.mouse.click(nav.x, nav.y);
  assert.equal(await waitFor(async () => (await m.out()) === 'nav-clicked' ? true : false, '导航按钮点击的反应', 8000), true, '点击有反应（镜像里 #out 是 ' + (await m.out()) + '）');
  await sleep(1500);
  assert.ok(Math.abs((await m.scrollY()) - y) <= 4, '补丁落地后页面滚动位置不变（' + y + ' → ' + (await m.scrollY()) + '）');
  // 之后的滚轮照常：再滚一点，位置跟上
  const box = await m.page.evaluate(() => { const r = document.querySelector('#mirrorFrame').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await m.page.mouse.move(box.x, box.y);
  await m.page.mouse.wheel({ deltaY: 300 }); await sleep(200); await m.page.mouse.wheel({ deltaY: 300 });
  await sleep(1500);
  const y2 = await m.settle();
  assert.ok(y2 > y + 300 && y2 < y + 900, '再滚动后位置前进（' + y + ' → ' + y2 + '）');
});

test('v0.138 平滑滚动途中补丁很密：镜像照样跟到锚点目标，不停在中途；之后点击照样落准', { timeout: 90000 }, async (t) => {
  const m = await open(t, HEAVY);
  if (!m) return;
  const lis = () => m.page.evaluate(() => document.querySelector('#mirrorFrame').contentDocument.querySelectorAll('.list li').length);
  await waitFor(async () => (await lis()) > 3000 ? true : false, '首屏各段迟到的行应到达镜像', 10000).catch(() => null);
  const link = await m.center('#nav-a');
  await m.page.mouse.click(link.x, link.y);
  // 第 9 段顶部 = 导航 48 + 每段 901 × 8 = 7256
  await waitFor(async () => (await m.scrollY()) > 6800 ? true : false, '锚点点击后镜像应滚到第 9 段', 15000).catch(() => null);
  await sleep(3000);
  const y = await m.settle();
  assert.ok(Math.abs(y - 7256) <= 4, '镜像停在第 9 段顶部（实际 ' + y + '）');
  // 滚过的每一段的迟到行都打上了（10 段 × (300 + 400) 行）
  assert.equal(await waitFor(async () => (await lis()) === 7000 ? 7000 : false, '各段迟到行打齐', 8000).catch(() => -1), 7000, '滚动途中的补丁全部落地');
  // 点击落准：点视口中部的一行，源站把它改成 hit-<scrollY>，回执里的位置应与镜像一致
  const row = await m.page.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    for (const li of f.contentDocument.querySelectorAll('.list li')) { const q = li.getBoundingClientRect(); if (q.top > 300 && q.top < 600 && q.height >= 12) return { x: fr.left + (q.left + 40) * (fr.width / w.innerWidth), y: fr.top + (q.top + q.height / 2) * (fr.height / w.innerHeight) }; }
    return null;
  });
  assert.ok(row, '视口中部有一行可点');
  await m.page.mouse.click(row.x, row.y);
  const hit = await waitFor(async () => { const s2 = await m.page.evaluate(() => { for (const li of document.querySelector('#mirrorFrame').contentDocument.querySelectorAll('.list li')) { const s3 = li.textContent; if (/^hit-\d+$/.test(s3)) return s3; } return null; }); return s2 || false; }, '被点的那一行的回执应出现在镜像里', 8000).catch(() => null);
  assert.ok(hit && Math.abs(Number(hit.slice(4)) - y) <= 80, '点击落在被点的那一行上，服务端页面位置与镜像一致（回执 ' + hit + '，镜像 ' + y + '）');
  assert.ok(Math.abs((await m.scrollY()) - y) <= 4, '点击没有把镜像拽回别处');
});

test('v0.138 键盘翻页：焦点在镜像里时 PageDown / End / Home 照常滚动，方向键经服务端跟回到镜像', { timeout: 90000 }, async (t) => {
  const m = await open(t);
  if (!m) return;
  const docH = await m.page.evaluate(() => document.querySelector('#mirrorFrame').contentDocument.documentElement.scrollHeight);
  const viewH = await m.page.evaluate(() => document.querySelector('#mirrorFrame').contentWindow.innerHeight);
  // 滚动消息流水（出错时打进断言信息里，便于分辨是服务端没发末位置还是镜像没应用）
  const trace = [];
  { const c = await m.page.createCDPSession(); await c.send('Network.enable');
    const rec = (dir) => (f) => { try { const d = JSON.parse(f.response.payloadData); if (d && d.type === 'scroll-sync') trace.push('收' + d.sy); else if (d && d.type === 'scroll') trace.push('发' + d.y); } catch (e) {} };
    c.on('Network.webSocketFrameReceived', rec(1)); c.on('Network.webSocketFrameSent', rec(0)); }
  const tail = () => ' ; 最近滚动消息: ' + trace.slice(-14).join(' ');
  // 焦点还在入口页上（访客没点进页面）：方向键/翻页键转发服务端，源站自己滚，镜像靠滚动同步跟上
  for (let i = 0; i < 2; i++) { await m.page.keyboard.press('ArrowDown'); await sleep(120); }
  await sleep(1500);
  const ya = await m.settle();
  assert.ok(Math.abs(ya - 80) <= 6, '没点进页面时方向键也翻（两下后 ' + ya + '，应为 80）' + tail());
  await m.page.keyboard.press('PageDown'); await sleep(2000);
  const yb = await m.settle();
  assert.ok(yb > ya + viewH * 0.7 && yb <= ya + viewH, '没点进页面时 PageDown 翻了近一屏（' + ya + ' → ' + yb + '）' + tail());
  await m.page.keyboard.press('End'); await sleep(2000);
  assert.ok(Math.abs((await m.settle()) - (docH - viewH)) <= 6, '没点进页面时 End 到页尾' + tail());
  await m.page.keyboard.press('Home'); await sleep(2000);
  assert.ok((await m.settle()) <= 2, '没点进页面时 Home 回页首' + tail());
  // 点在正文上：焦点进镜像文档（键盘事件落在镜像文档上，本地原生翻页 + 服务端同步）
  const body = await m.page.evaluate(() => { const fr = document.querySelector('#mirrorFrame').getBoundingClientRect(); return { x: fr.left + 600, y: fr.top + 500 }; });
  await m.page.mouse.click(body.x, body.y);
  await sleep(400);
  await m.page.keyboard.press('PageDown'); await sleep(1500);
  const y1 = await m.settle();
  assert.ok(y1 > viewH * 0.7 && y1 <= viewH, 'PageDown 翻了近一屏（' + y1 + '，视口高 ' + viewH + '）');
  await m.page.keyboard.press('End'); await sleep(2000);
  const y2 = await m.settle();
  assert.ok(Math.abs(y2 - (docH - viewH)) <= 6, 'End 到页尾（' + y2 + '，应为 ' + (docH - viewH) + '）');
  await m.page.keyboard.press('Home'); await sleep(2000);
  const y3 = await m.settle();
  assert.ok(y3 <= 2, 'Home 回页首（' + y3 + '）');
  // 方向键转发服务端，源站自己滚（每下 40px），镜像靠滚动同步跟上
  for (let i = 0; i < 3; i++) { await m.page.keyboard.press('ArrowDown'); await sleep(120); }
  await sleep(2000);
  const y4 = await m.settle();
  assert.ok(Math.abs(y4 - 120) <= 6, '三下方向键后镜像在 120（实际 ' + y4 + '）');
  // 两边位置一致：此刻点吸顶导航上的按钮有反应，且页面位置不变
  const nav = await m.center('#navbtn');
  await m.page.mouse.click(nav.x, nav.y);
  assert.equal(await waitFor(async () => (await m.out()) === 'nav-clicked' ? true : false, '导航按钮点击的反应', 8000), true, '键盘滚动之后点击照常有反应');
  assert.ok(Math.abs((await m.scrollY()) - y4) <= 4, '点击没有把镜像拽回别处');
});

test('v0.138 点锚点链接后地址栏跟着带上 #，浏览器后退回到上一节', { timeout: 90000 }, async (t) => {
  const m = await open(t);
  if (!m) return;
  const len0 = await m.page.evaluate(() => history.length);
  const link = await m.center('#nav-a');
  await m.page.mouse.click(link.x, link.y);
  await waitFor(async () => (await m.scrollY()) > 1700 ? true : false, '锚点点击后镜像应跟着滚动');
  const y = await m.settle();
  assert.ok(Math.abs(y - 1850) <= 4, '镜像停在第 3 段顶部（实际 ' + y + '）');
  assert.equal(new URL(m.page.url()).hash, '#sec3', '地址栏带上了 #sec3（实际 ' + m.page.url().replace(/^https?:\/\/[^/]+/, '') + '）');
  assert.equal(await m.page.evaluate(() => history.length), len0 + 1, '历史栈多了一条');
  await m.page.goBack();
  await waitFor(async () => (await m.scrollY()) <= 4 ? true : false, '后退后镜像应回到页首', 10000);
  assert.equal(new URL(m.page.url()).hash, '', '后退后地址栏的 # 去掉了');
  await sleep(1500);
  assert.ok((await m.scrollY()) <= 4, '后退后停在页首（实际 ' + (await m.scrollY()) + '）');
});

test('v0.138 带锚点的深链：访客从 /#sec3 进来，页面直接开在第 3 段', { timeout: 90000 }, async (t) => {
  const m = await open(t, PAGE, '/#sec3');
  if (!m) return;
  const y = await waitFor(async () => { const v = await m.scrollY(); return Math.abs(v - 1850) <= 6 ? v : false; }, '镜像应开在第 3 段顶部', 10000).catch(() => null);
  assert.ok(y !== null, '镜像开在第 3 段顶部（实际 ' + (await m.scrollY()) + '）');
  assert.equal(new URL(m.page.url()).hash, '#sec3', '地址栏保留 #sec3');
  // 开在中段之后点击照常落准：点吸顶导航上的按钮
  const nav = await m.center('#navbtn');
  await m.page.mouse.click(nav.x, nav.y);
  assert.equal(await waitFor(async () => (await m.out()) === 'nav-clicked' ? true : false, '导航按钮点击的反应', 8000), true, '深链进来后点击照常有反应');
});
