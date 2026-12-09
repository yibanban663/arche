'use strict';
// v0.155 滚动同步逐帧上报。
// 站点自己发起的平滑滚动（目录锚点、回到顶部、滚动到某个元素）此前到访客屏幕上只剩几下跳动，两个原因叠加：
//   ① 页面里的上报是 80ms 节流——一段 0.4 秒的动画最多传出 5 步；
//   ② 回声抑制按时间一刀切——访客每次按下鼠标，客户端都会报一次自己现在的位置，服务端跟着写一遍并开 250ms 的回声窗口，
//      这期间页面里发出的滚动上报全部丢弃；而站点紧接着发起的平滑滚动正好落在这 250ms 里，前 90% 全被吞掉。
// 现在：一帧至多报一次（rAF 里合并），回声按位置判（只丢“位置还等于写进去的值”的上报）。
// 公司 www 实测（点顶部目录，0.42 秒的平滑滚动）：改前镜像里滚动位置只变了 3 次、第 280ms 才动（位置已走完 90%）；直连 26 次、第 19ms。
// 真实 Chromium 的用例没有可用浏览器时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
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
const VISITOR_ARGS = ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => false);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('超时：' + what);
    await sleep(step);
  }
}
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const inputSource = rd('lib/input.js'), helpersSource = rd('lib/page-helpers.js'), serverSource = rd('server.js');

const css = 'html{scroll-behavior:smooth}body{margin:0;background:#fff}nav{position:sticky;top:0;height:40px;background:#eee}a.t{display:inline-block;width:200px;height:30px;background:#c33;color:#fff;font:20px sans-serif}section{height:800px}';
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`;
// 目录在吸顶的导航条里；五个板块，点目录滚到第三个（镜像视口 800×600：40 + 800 × 2 = 1640）
const PAGES = {
  '/smooth.html': page('<nav><a id="go" class="t" href="#s3">section three</a></nav><section id="s1">one</section><section id="s2">two</section><section id="s3">three</section><section id="s4">four</section><section id="s5">five</section>'),
  // 目录点的是滚动容器里面的目标：动的是容器，页面不动。站点常用脚本平滑滚动（原生锚点跳进容器是一步到位，没有动画可量）
  '/inner.html': page('<a id="go" class="t" href="#">deep</a><div id="box" style="height:300px;overflow:auto"><div style="height:3000px"><p id="deep" style="margin:0;margin-top:2000px">deep</p></div></div>'
    + '<script>document.getElementById("go").addEventListener("click", function (e) { e.preventDefault(); document.getElementById("deep").scrollIntoView({ behavior: "smooth" }); });</script>'),
};
const TARGET = 1640;

// 一串逐帧的位置：变了多少次、第一次动在第几毫秒、滚动过程中相邻两次变化最长隔多久
function profile(series) {
  let changes = 0, first = -1, last = -1, maxGap = 0, lastAt = -1;
  series.forEach((p, i) => {
    if (i && p[1] !== series[i - 1][1]) {
      changes++;
      if (first < 0) first = p[0];
      if (lastAt >= 0) maxGap = Math.max(maxGap, p[0] - lastAt);
      lastAt = p[0]; last = p[0];
    }
  });
  return { changes, first, last, maxGap, final: series.length ? series[series.length - 1][1] : null, firstValue: first >= 0 ? series.find((p) => p[0] >= first)[1] : null };
}

test('v0.155: the scroll hook reports once per frame and tells echoes by position — the fixed throttle and the blanket window are gone', () => {
  const hook = helpersSource.slice(helpersSource.indexOf('if (!window.__xyScrollHooked) {'), helpersSource.indexOf('if (!window.__xyRafWrapped) {'));
  assert.ok(!hook.includes('__xyLastPing'), 'no fixed 80ms throttle: a smooth scroll is not cut down to a few steps');
  assert.ok(hook.includes('if (queued) return; // 这一帧已经排了一次：合并'), 'at most one report per frame');
  assert.ok(hook.includes('rafId = requestAnimationFrame(go);'), 'the report is merged in the page’s animation frame');
  assert.ok(hook.includes('timerId = setTimeout(go, 34);'), 'a timer follows in case the page’s frames are not running');
  assert.ok(hook.includes('const mp = window.__xyMirrorPos;'), 'the echo window looks at the position that was written');
  assert.ok(hook.includes('if (!force && mp && Date.now() - mp.t < 250) {'), 'only inside the 250ms window after a write');
  assert.ok(hook.includes('const same = Math.abs(sx - mp.x) <= 1 && Math.abs(sy - mp.y) <= 1'), 'a report is dropped only while the page is still where it was written');
  assert.ok(!hook.includes('if (!force && Date.now() - (window.__xyMirroring || 0) < 250) return;'), 'the old blanket window is gone');
  assert.ok(hook.includes('force: !!force })'), 'the page hook still passes the forced flag');
  // 写入处先记位置再滚动
  const at = inputSource.indexOf('window.__xyMirrorPos = pos;');
  assert.ok(at > 0, 'the write records the position');
  assert.ok(at < inputSource.indexOf("try { window.scrollTo({ left: x, top: y, behavior: 'instant' }); }"), 'before the page is scrolled');
  assert.ok(inputSource.includes('if (top > 0 || left > 0) pos.inner.push([ref, Number(top) || 0, Number(left) || 0]);'), 'container positions are recorded too');
  assert.ok(hook.includes('&& list.every((s) => mp.inner.some((m) => (m[0] === s.id || m[0] === s.path) && Math.abs(m[1] - s.top) <= 1 && Math.abs(m[2] - s.left) <= 1));'), 'a container still where it was written is an echo too');
});

async function host(t) {
  const origin = http.createServer((req, res) => {
    const html = PAGES[req.url.split('?')[0]];
    if (!html) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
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
  const open = (o = {}) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws');
    const inbox = []; const waiters = []; const all = []; const t0 = Date.now();
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex((x) => pred(x.m));
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      const item = { m, at: Date.now() - t0 }; all.push(item);
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(item); else inbox.push(item);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: o.path || '/smooth.html' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000);
    const stop = () => { clearInterval(ping); try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'release' })); setTimeout(() => ws.terminate(), 200); return; } } catch (e) {} ws.terminate(); };
    next((m) => m.type === 'session' || m.type === 'error', 8000)
      .then((x) => resolve({ ws, type: x.m.type, code: x.m.code, next, inbox, all, t0, stop, of: (type) => all.filter((x) => x.m.type === type), scrolls: () => all.filter((x) => x.m.type === 'scroll-sync').map((x) => ({ sy: Number(x.m.sy) || 0, scrolls: Array.isArray(x.m.scrolls) ? x.m.scrolls : [], at: x.at })) }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 160)).join('\n');
  return { open, base, count, tail, mirror, lines };
}
const ready = async (a, ms = 30000) => {
  await a.next((m) => m.type === 'dom-snapshot', ms);
  await sleep(600); // 让页面稳定、首屏之后的补丁发完
};
const idOf = (snap, id) => {
  const tag = new RegExp('<[a-z]+ [^>]*id="' + id + '"[^>]*>').exec(String(snap.html || ''));
  const m = tag && /data-xy-id="(\d+)"/.exec(tag[0]);
  return m ? Number(m[1]) : null;
};
const snapshot = (a) => a.of('dom-snapshot').map((x) => x.m)[0];
// 照访客端点一下：x / y 是指针在访客端视口里的位置，ax / ay 是按下时元素矩形在访客端视口里的左上角
const click = (a, id, x, y, ax = 0, ay = 0) => {
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'down', x, y, button: 'left', aid: id, ax, ay }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'up', x, y, button: 'left', aid: id, ax, ay }));
};

test('v0.155: a smooth scroll the page starts itself reaches the visitor frame by frame — also right after the visitor reported its own position', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const id = idOf(snapshot(a), 'go');
  assert.ok(id > 0, 'the table-of-contents link is in the snapshot' + h.tail());
  // 照访客端按下鼠标时那样：先报一次自己现在的位置（服务端跟到同一位置，回声窗口从这一刻起算），紧接着点目录
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 0 }));
  click(a, id, 100, 15, 0, 5); // 导航条 40 高，链接 200×30 在里面靠上
  await sleep(2000);
  const steps = a.scrolls();
  const moving = steps.filter((s) => s.sy > 1);
  // 开头这一段有没有被吞：按动画走过的路程数（前 40% 里的上报），不按时间数——机器忙的时候消息成批晚到，时间窗会误判
  const early = moving.filter((s) => s.sy < TARGET * 0.4);
  const seen = `\n--- scroll-sync the visitor got (ms : position) ---\n` + steps.map((s) => s.at + ' : ' + s.sy).join(' | ') + '\n';
  assert.ok(early.length >= 3, 'the first 40% of the animation is reported too, right after the visitor’s own scroll report (' + early.length + ' reports below ' + TARGET * 0.4 + ')' + seen + h.tail());
  assert.ok(moving.length >= 10, 'a smooth scroll is reported in many steps, not a few jumps (' + moving.length + ' steps)' + seen + h.tail());
  assert.ok(moving[0].sy < TARGET * 0.6, 'the first report comes while the animation has covered less than 60% of the way (first report at ' + moving[0].sy + ', the section is at ' + TARGET + ')' + seen + h.tail());
  assert.ok(Math.abs(steps[steps.length - 1].sy - TARGET) <= 2, 'the last report is the section itself (' + steps[steps.length - 1].sy + ')' + seen + h.tail());
  a.stop();
});

test('v0.155: the mirror’s own write is still not reported back as a scroll', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  await ready(a);
  const reportedAt = Date.now() - a.t0;
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 1200 })); // 访客滚轮滚动后的上报：服务端页面跟过去
  await sleep(700);
  // 只数上报之后到达的、位置等于这次写进去的位置的。页面起来约 1 秒后引擎会补报一次初始位置（页顶）：平时它落在这次上报
  // 之后，页面已经不在页顶，被去重吞掉；机器慢时它抢在上报之前发出来（实测导航 453ms 的那一次）。那是初始位置，不是这次写入的回声
  const echoed = a.scrolls().filter((s) => s.at > reportedAt && s.sy === 1200);
  assert.equal(echoed.length, 0, 'nothing comes back for the position the visitor reported itself' + h.tail());
  a.stop();
});

test('v0.155: a container the page scrolls smoothly is reported frame by frame too, and a container written by the mirror is not echoed', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/inner.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const snap = snapshot(a);
  const go = idOf(snap, 'go'), box = idOf(snap, 'box');
  assert.ok(go > 0 && box > 0, 'the link and the scrolling box are in the snapshot' + h.tail());
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 0, inner: [{ id: box, top: 100, left: 0 }] })); // 访客滚动过这个容器后的上报
  await sleep(500);
  // 同上一条：引擎在页面起来约 1 秒后会补报一次初始位置，机器慢时它落在这 500ms 里（镜像里整套用例一起跑时每十几回遇到一回）。
  // 那是初始位置，不是这次写入的回声——只数“容器还在写进去的那个位置”的上报
  const echoed = a.scrolls().filter((s) => s.scrolls.some((c) => Number(c.id) === box && Math.abs(Number(c.top) - 100) <= 1));
  assert.equal(echoed.length, 0, 'the mirror’s write into the container is not echoed' + h.tail());
  // 访客刚滚完这个容器（上报）马上点目录：站点自己发起的平滑滚动不能跟着被回声窗口吞掉
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 0, inner: [{ id: box, top: 200, left: 0 }] }));
  click(a, go, 100, 15, 0, 0); // 目录点的是容器里的目标
  await sleep(2200);
  const steps = a.scrolls().filter((s) => s.scrolls.some((c) => Number(c.id) === box)).map((s) => ({ at: s.at, top: s.scrolls.find((c) => Number(c.id) === box).top }));
  const seen = `\n--- container positions the visitor got (ms : top) ---\n` + steps.map((s) => s.at + ' : ' + s.top).join(' | ') + '\n';
  const final = steps[steps.length - 1].top;
  const early = steps.filter((s) => s.top > 201 && s.top < 201 + (final - 201) * 0.4); // 同上：按路程数，不按时间数
  assert.ok(early.length >= 3, 'the first 40% of the animation is reported too, right after the visitor’s own scroll report (' + early.length + ' reports between 201 and ' + Math.round(201 + (final - 201) * 0.4) + ')' + seen + h.tail());
  assert.ok(steps.length >= 10, 'a smooth container scroll is reported in many steps (' + steps.length + ')' + seen + h.tail());
  assert.ok(final > 1500, 'the box did scroll down to the target (' + final + ')' + seen + h.tail());
  assert.ok(steps.find((s) => s.top > 201).top < final * 0.6, 'the first report comes early in the animation (first ' + steps.find((s) => s.top > 201).top + ', final ' + final + ')' + seen + h.tail());
  a.stop();
});

test('v0.155: a real visitor page — clicking a table-of-contents link scrolls smoothly, the way the site does without the mirror', { timeout: 180000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 1000, height: 700 });
  await vp.goto(h.base + '/smooth.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('go')); }), '镜像里出现目录链接', 40000);
  await sleep(1500);
  const at = await vp.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById('go').getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  });
  // 逐帧记镜像文档自己的滚动位置
  await vp.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const d = f.contentDocument; const t0 = performance.now();
    const tick = (now) => { (window.__xyT = window.__xyT || []).push([Math.round(now - t0), Math.round(d.scrollingElement.scrollTop)]); if (window.__xyT.length < 600) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  await vp.mouse.move(at.x, at.y);
  await vp.mouse.down(); await sleep(80); await vp.mouse.up();
  await sleep(2500);
  const series = await vp.evaluate(() => window.__xyT || []);
  const p = profile(series);
  const seen = `\n--- scroll position on the visitor’s page (ms : position), every 100ms ---\n` + series.filter((x, i) => i % 6 === 0).map((x) => x[0] + ' : ' + x[1]).join(' | ') + '\n';
  assert.ok(Math.abs(p.final - TARGET) <= 2, 'the mirror ends on the section (' + p.final + ', the section is at ' + TARGET + ')' + seen + h.tail());
  assert.ok(p.changes >= 10, 'the scroll moves many times on the visitor’s page, not in a few jumps (' + p.changes + ' changes)' + seen + h.tail());
  assert.ok(p.firstValue !== null && p.firstValue < TARGET * 0.6, 'the visitor sees the page move early in the animation (first seen position ' + p.firstValue + ', the section is at ' + TARGET + ')' + seen + h.tail());
  await vp.close().catch(() => {});
});
