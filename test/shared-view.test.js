'use strict';
// v0.150 共看（真实 Chromium）：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客都订阅这一份的输出，
// 谁要操作谁再分出去自己开一份。这里跑整个引擎：服务端的页面是真的，访客多半用协议级的连接（发 hello、收快照），
// 另有一个用例开真实访客页。没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { createMirror: createAdapterMirror } = require('../gateway/mirror');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const VISITOR_ARGS = ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(50); return check(); };
async function waitFor(fn, what, ms = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => false);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('超时：' + what);
    await sleep(step);
  }
}

const css = 'html,body{margin:0;background:#fff}a.t{display:block;background:#c33;color:#fff;text-decoration:none;font:20px sans-serif}.lazy{width:200px;background:#39c;overflow:hidden}';
const TICK = '<script>var n=0;setInterval(function(){n++;document.getElementById("tick").textContent=String(n);},300);</script>';
const LAZY = Array.from({ length: 8 }, () => '<div class="lazy" style="height:0">?</div>').join('');
const LAZY_SCRIPT = `<script>
var io = new IntersectionObserver(function (es) {
  for (var i = 0; i < es.length; i++) { var e = es[i]; if (!e.isIntersecting || e.target.dataset.done) continue; e.target.dataset.done = '1'; e.target.style.height = '300px'; io.unobserve(e.target); }
});
Array.prototype.forEach.call(document.querySelectorAll('.lazy'), function (el) { io.observe(el); });
</script>`;
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`;
const PAGES = {
  // 自己会变的页面：计数器每 300ms 走一步
  '/tick.html': page('<h1 id="home">home</h1><a id="about" class="t" href="/about.html" style="position:absolute;left:40px;top:120px;width:240px;height:60px">about</a><div id="tick">0</div>' + TICK),
  '/about.html': page('<h1 id="about">about</h1>'),
  '/clicked.html': page('<h1 id="clicked">clicked</h1>'),
  // 目标链接在页顶下面 3000px 处
  '/tall.html': page('<div style="height:200px">head</div><a id="target" class="t" href="/clicked.html" style="position:absolute;left:40px;top:3000px;width:240px;height:60px">target</a><div style="height:8000px"></div>'),
  // 8 个进视口才长高的块，目标链接排在他们后面、下面再留一屏半的空白：全部加载后目标在 y = 100 + 8×300 = 2500，一个都没加载时在 y = 100
  '/lazy.html': page('<div style="height:100px">head</div>' + LAZY + '<a id="target" class="t" href="/clicked.html" style="width:240px;height:60px">target</a><div style="height:900px"></div>' + LAZY_SCRIPT),
  '/real.html': page('<div id="mark">shared</div><a id="go" class="t" href="/clicked.html" style="position:absolute;left:40px;top:200px;width:240px;height:60px">go</a>'),
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');

async function launchProbe(t, close) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { await close(); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return false; }
  await probe.close().catch(() => {});
  return true;
}

// 源站 + 引擎 + 协议级访客。opts：idleMs（最后一个访客走后共用页留多久）、maxViewers、maxLivePages、pageQueueMaxMs、sharedPage、cdn
async function host(t, opts = {}) {
  const state = { docs: [], cdn: null, failHost: false, loops: 0, assetHits: 0, reloads: 0, req: [] };
  const origin = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    state.req.push(req.method + ' ' + req.url);
    // 模拟“这一份页面打不开”：重定向死循环（浏览器不会像断连接那样自动重试）；之后的请求照常
    if (state.failHost && (p === '/about.html' || p === '/loop')) { state.loops++; res.writeHead(302, { location: '/loop?n=' + state.loops, 'cache-control': 'no-store' }); res.end(); return; }
    const html = p === '/asset.html' && state.cdn ? page('<link rel="stylesheet" href="' + state.cdn + '/style.css"><div id="mark" class="mark">asset</div>') : PAGES[p];
    if (!html) { res.writeHead(404); res.end(); return; }
    // opts.forkReload：这条路径从第二次被打开起（从共用页分叉出来的页面）换成另一份页面，其中第一次分叉过 delay 毫秒才回——
    // 分叉出来的页面建得慢时访客看到什么
    if (opts.forkReload && p === opts.forkReload.path && ++state.reloads >= 2) {
      const delay = state.reloads === 2 ? (opts.forkReload.delay || 0) : 0;
      const serve = () => { try { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(opts.forkReload.html); } catch (e) {} };
      if (delay) { const tm = setTimeout(serve, delay); if (tm.unref) tm.unref(); } else serve();
      return;
    }
    state.docs.push(p);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let cdnServer = null;
  if (opts.cdn) {
    // 站点的 CDN：样式表不带 CORS 头——服务端页面里取不到，快照的样式里以 @import /m/o/<CDN 源>/style.css 退路交给访客浏览器经代理取
    cdnServer = http.createServer((req, res) => {
      if (req.url === '/style.css') { state.assetHits++; res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' }); res.end('.mark{color:#123456}'); }
      else if (req.url === '/logo.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); }
      else { res.writeHead(404); res.end(); }
    });
    cdnServer.listen(0, '127.0.0.1'); await once(cdnServer, 'listening');
    state.cdn = 'http://127.0.0.1:' + cdnServer.address().port;
  }
  const closeOrigin = async () => { origin.closeAllConnections(); if (cdnServer) cdnServer.closeAllConnections(); await new Promise((r) => origin.close(r)); if (cdnServer) await new Promise((r) => cdnServer.close(r)); };
  if (!(await launchProbe(t, closeOrigin))) return null;
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 16, readMemory: () => null, width: 800, height: 600,
    sharedPage: opts.sharedPage === undefined ? true : opts.sharedPage, sharedPageIdleMs: opts.idleMs === undefined ? 30000 : opts.idleMs, sharedPageMaxViewers: opts.maxViewers || 0,
    maxLivePages: opts.maxLivePages, pageQueueMaxMs: opts.pageQueueMaxMs,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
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
    const t0 = Date.now();
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws');
    const inbox = []; const waiters = []; const all = [];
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
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: o.w || 800, h: o.h || 600, path: o.path || '/tick.html' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    // 离开：照访客端点“重新开始”（release）——会话当场结束、页面收掉。只是掐断连接的话会话按“断线保留”还留着页面 15 秒
    const stop = () => { clearInterval(ping); try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'release' })); setTimeout(() => ws.terminate(), 200); return; } } catch (e) {} ws.terminate(); };
    next((m) => m.type === 'session' || m.type === 'error', 8000)
      .then((x) => resolve({ ws, type: x.m.type, next, inbox, all, t0, snapshots: () => all.filter((x) => x.m.type === 'dom-snapshot').map((x) => x.m), locations: () => all.filter((x) => x.m.type === 'location').map((x) => String(x.m.url)), of: (type) => all.filter((x) => x.m.type === type), stop }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-30).map((l) => l.slice(0, 160)).join('\n');
  return { open, count, tail, state, mirror, base, site: 'http://127.0.0.1:' + origin.address().port, lines };
}
// 等到快照与 sync-ready（访客端开始分发输入的时刻）
const ready = async (a, ms = 30000) => { await a.next((m) => m.type === 'dom-snapshot', ms); await a.next((m) => m.type === 'sync-ready', ms); };
const idOf = (snap, id) => {
  const tag = new RegExp('<[a-z]+ [^>]*id="' + id + '"[^>]*>').exec(String(snap.html || ''));
  const m = tag && /data-xy-id="(\d+)"/.exec(tag[0]);
  return m ? Number(m[1]) : null;
};
// 照访客端点一下：x / y 是指针在访客端视口里的位置，ax / ay 是按下时元素矩形在访客端视口里的左上角（访客端每次都带，
// 引擎据此把指针平移到服务端页面的同一个元素内）。按下与抬起带同一组锚点。缺省按“目标链接在视口 (40..280, 200..260)”给
const click = (a, id, x = 160, y = 230, ax = 40, ay = 200) => {
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'down', x, y, button: 'left', aid: id, ax, ay }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'up', x, y, button: 'left', aid: id, ax, ay }));
};
const wentTo = async (a, re, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (a.locations().some((u) => re.test(u))) return true; await sleep(100); } return false; };

test('v0.150: two viewers looking at the same page share one server page; the second one is shown the cached snapshot straight away', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/tick.html' });
  assert.equal(a.type, 'session', 'the first viewer gets a session' + h.tail());
  await ready(a);
  assert.equal(h.count('[shared] page opened'), 1, 'the first viewer opens the shared page' + h.tail());
  const b = await h.open({ path: '/tick.html' });
  assert.equal(b.type, 'session', 'the second viewer gets a session' + h.tail());
  const tOpen = Date.now();
  await ready(b, 8000);
  const shown = Date.now() - tOpen;
  assert.deepEqual(h.state.docs, ['/tick.html'], 'the origin was asked for the page once' + h.tail());
  assert.equal(h.mirror.stats().livePages, 1, 'one server-side page' + h.tail());
  assert.equal(h.mirror.stats().sessions, 2, 'two sessions');
  const norm = (s) => String(s.html).replace(/(<div id="tick">)[^<]*/, '$1');
  assert.equal(norm(b.snapshots()[0]), norm(a.snapshots()[0]), 'the second viewer sees the same page');
  assert.equal(typeof b.snapshots()[0].css, 'string', 'with the stylesheet: a later snapshot normally leaves it out when unchanged, the replay fills it back in');
  // 页面自己变：两个访客都跟着收到补丁
  await sleep(1500);
  assert.ok(a.of('dom-patches').length >= 2 && b.of('dom-patches').length >= 2, 'both viewers receive the page’s own changes' + h.tail());
  assert.equal(h.count('viewer acts'), 0, 'nobody acted, nobody opened a page of their own');
  t.diagnostic('second viewer: snapshot + ready ' + shown + ' ms after connecting (the first paid the cold start)');
  a.stop(); b.stop();
});

test('v0.150: a viewer who clicks gets a page of their own and the click lands there', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/tall.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 2800 })); // 目标链接在页面 y=3000 处：滚过去之后在视口 y=200
  await sleep(400);
  const id = idOf(a.snapshots()[0], 'target');
  assert.ok(id > 0, 'the link is in the shared snapshot' + h.tail());
  const tClick = Date.now();
  click(a, id);
  const busy = await a.next((m) => m.type === 'busy' && m.text, 5000);
  assert.ok(String(busy.m.text).length > 0, 'the viewer is told a page is being opened for them');
  const readyAt = await a.next((m) => m.type === 'sync-ready', 40000);
  const forkMs = Date.now() - tClick;
  assert.equal(h.count('viewer acts (mouse)'), 1, 'the click was taken as acting' + h.tail());
  assert.ok(await wentTo(a, /clicked\.html/, 20000), 'and once the viewer’s own page is up the click is applied: the page navigates' + h.tail());
  await a.next((m) => m.type === 'busy' && !m.text, 5000).catch(() => {});
  assert.deepEqual(h.state.docs.slice(0, 2), ['/tall.html', '/tall.html'], 'the origin was opened once for the shared page and once for the viewer’s own' + h.tail());
  assert.ok(h.state.docs.includes('/clicked.html'), 'then for the link that was clicked');
  assert.equal(a.of('session').length, 1, 'it is still the same session: no new handshake');
  assert.equal(a.snapshots()[1].sy, 2800, 'the viewer’s own page starts where they were: its first snapshot carries that position' + '\n--- scroll positions in the snapshots ---\n' + JSON.stringify(a.snapshots().map((s) => s.sy)));
  assert.equal(a.of('busy').some((x) => x.m.text && x.m.keep === 1), true, 'the “opening a page for you” note keeps the visitor’s input flowing (a click’s release usually arrives after it)');
  assert.equal(a.of('busy').some((x) => x.m.text && x.m.keep === undefined), false, 'it is not the kind of busy note that cuts input off');
  t.diagnostic('fork: click → own page ready ' + forkMs + ' ms (sync-ready at +' + readyAt.at + ' ms from connecting)');
  a.stop();
});

// 分叉出来的那一页（源站第二次打开同一条路径时给的）：计数器换成一个不动的 own——共用页的计数器再出现在这位访客的消息里就是串了
const OWN = page('<h1 id="home">home</h1><a id="about" class="t" href="/about.html" style="position:absolute;left:40px;top:120px;width:240px;height:60px">about</a><div id="own">own</div>');
const ownPage = (m) => m.type === 'dom-snapshot' && /id="own"/.test(String(m.html));
const key = (x) => { x.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'ArrowDown' })); x.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'ArrowDown' })); };

test('v0.151: while their own page is being built a viewer keeps watching the shared page — and nothing from the shared page follows their own first frame', { timeout: 120000 }, async (t) => {
  const h = await host(t, { forkReload: { path: '/tick.html', html: OWN, delay: 2500 } });
  if (!h) return;
  const a = await h.open({ path: '/tick.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const b = await h.open({ path: '/tick.html' });
  assert.equal(b.type, 'session', h.tail());
  await ready(b, 8000);
  const tickId = idOf(b.snapshots()[0], 'tick');
  assert.ok(tickId > 0, 'the counter is in the shared snapshot');
  const ticks = (x) => x.of('dom-patches').filter((y) => (y.m.patches || []).some((p) => p && p.id === tickId && ((p.text !== undefined && /^\d+$/.test(String(p.text))) || (typeof p.inner === 'string' && /^\d+$/.test(p.inner))))); // 计数器的文字是数字：自己那一页（乃至之后跳到的 about 页）在这个编号上不会有数字
  assert.ok(await until(() => ticks(b).length >= 1, 6000), 'the viewer sees the shared page ticking' + h.tail());
  click(b, idOf(b.snapshots()[0], 'about'), 160, 150, 40, 120); // 链接在视口 (40..280, 120..180)。分叉：自己那一页要 2.5 秒才回
  const note = await b.next((m) => m.type === 'busy' && m.text, 5000);
  assert.equal(note.m.keep, 1, 'the note keeps the visitor’s input flowing');
  const own = await b.next(ownPage, 40000);
  const during = ticks(b).filter((y) => y.at > note.at && y.at < own.at);
  assert.ok(during.length >= 3, 'while the page was being built the shared page kept ticking on their screen: ' + during.length + ' changes in ' + (own.at - note.at) + ' ms' + h.tail());
  assert.equal(b.of('busy').some((y) => y.m.text && y.m.keep === undefined), false, 'no busy note of the kind that cuts input off' + h.tail());
  await b.next((m) => m.type === 'sync-ready', 40000);
  assert.ok(await wentTo(b, /about\.html/, 20000), 'the click they made while waiting is applied once their page is up' + h.tail());
  await sleep(1500); // 共用页的计数器这 1.5 秒里至少走了 4 步
  const after = ticks(b).filter((y) => y.at > own.at);
  t.diagnostic('shared-page counter changes: before the click ' + ticks(b).filter((y) => y.at < note.at).length + ', while waiting ' + during.length + ', after own first frame ' + after.length
    + '; messages after own first frame: ' + b.all.filter((y) => y.at > own.at).map((y) => y.m.type).join(','));
  assert.equal(after.length, 0, 'after their own first frame nothing of the shared page arrives any more: ' + after.length + h.tail());
  assert.deepEqual(h.state.docs, ['/tick.html', '/about.html'], 'the shared page, then the link the viewer clicked');
  assert.equal(h.state.reloads, 2, 'the shared page and the viewer’s own: that is every request the origin got for this address (requests: ' + h.state.req.join(' | ') + ')');
  b.stop(); a.stop();
});

test('v0.151: once every viewer has forked, the shared page gives way to a session waiting for a slot', { timeout: 120000 }, async (t) => {
  const h = await host(t, { maxLivePages: 2, forkReload: { path: '/tick.html', html: OWN, delay: 2500 } });
  if (!h) return;
  const a = await h.open({ path: '/tick.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const b = await h.open({ path: '/tick.html' });
  assert.equal(b.type, 'session', h.tail());
  await ready(b, 8000).catch((e) => { throw new Error('b 订阅：' + e.message + h.tail()); });
  assert.equal(h.mirror.stats().livePages, 1, 'one shared page' + h.tail());
  key(a); // a 要操作：分叉，拿到名额（共用页 + a = 2/2），自己那一页要 2.5 秒
  assert.ok(await until(() => h.count('viewer acts') === 1, 5000), h.tail());
  await sleep(200);
  key(b); // b 也要操作：名额满了；共用页上只剩正在分叉的两个人
  assert.ok(await until(() => h.count('shared page with no viewers closed for a waiting session') === 1, 8000), 'the shared page nobody is only watching gives way' + h.tail());
  await a.next(ownPage, 40000).catch((e) => { throw new Error('a 自己的页面：' + e.message + h.tail()); });
  await b.next(ownPage, 40000).catch((e) => { throw new Error('b 自己的页面：' + e.message + h.tail()); });
  assert.equal(h.mirror.stats().livePages, 2, 'the two pages of their own' + h.tail());
  assert.equal(a.of('error').length + b.of('error').length, 0, 'neither of them was refused' + h.tail());
  assert.equal(h.count('[shared] page closed'), 1);
  assert.equal(h.state.reloads, 3, 'the shared page, then a’s and b’s own pages (only a’s slowly)');
  b.stop(); a.stop();
});

test('v0.150: a viewer who scrolled past content that loads late still hits what they aimed at', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/lazy.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  assert.ok(await until(() => h.count('lazy-load prescroll:') === 1, 30000), 'the shared page walked itself once so late-loading content is loaded' + h.tail());
  await sleep(600);
  // 全部加载后目标链接在 y=2500：访客滚到 2300，目标在视口 y=200。访客自己那一份页面刚加载时上面的块都还没长高（目标在 y=100、
  // 整页只有 1660 高，2300 根本滚不到）——直接跳过去会落在别处，要一路走过去让它们长出来
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 2300 }));
  await sleep(400);
  const id = idOf(a.snapshots()[0], 'target');
  assert.ok(id > 0, 'the link is in the shared snapshot' + h.tail());
  click(a, id);
  await a.next((m) => m.type === 'sync-ready', 40000);
  const shown = h.tail() + '\n--- scroll positions the viewer’s own page reported ---\n' + JSON.stringify(a.of('scroll-sync').map((x) => x.m.sy));
  assert.ok(await wentTo(a, /clicked\.html/, 20000), 'the click lands on the link the viewer was looking at' + shown);
  assert.equal(h.count('viewer acts (mouse)'), 1);
  a.stop();
});

test('v0.150: another viewport, or an address with a query string, gets a page of its own', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/about.html' });
  await ready(a);
  const b = await h.open({ path: '/about.html', w: 1000, h: 700 });
  await ready(b, 30000);
  const c = await h.open({ path: '/about.html?q=1' }); // 查询串里可能带着只属于某个人的东西：缺省不共用
  await ready(c, 30000);
  assert.deepEqual(h.state.docs, ['/about.html', '/about.html', '/about.html'], 'three server-side pages' + h.tail());
  assert.equal(h.mirror.stats().livePages, 3, 'they are not laid out for the same viewport / not shareable addresses' + h.tail());
  assert.equal(h.count('[shared] page opened'), 2, 'only the first one is a shared page');
  const m = c.of('meta')[0].m;
  assert.equal(m.w, 800, 'the third viewer’s page is laid out for their own viewport');
  a.stop(); b.stop(); c.stop();
});

test('v0.150: a shared page with a query string is shared too when the host says so', { timeout: 120000 }, async (t) => {
  const seen = [];
  const h = await host(t, { sharedPage: (info) => { seen.push([info.origin, info.url, info.path]); return /\/about\.html\?q=1$/.test(info.url); } });
  if (!h) return;
  const a = await h.open({ path: '/about.html?q=1' });
  await ready(a);
  const b = await h.open({ path: '/about.html?q=1' });
  await ready(b, 8000);
  assert.deepEqual(h.state.docs, ['/about.html'], 'the host hook decides per address' + h.tail());
  assert.deepEqual(seen, [[h.site, h.site + '/about.html?q=1', '/about.html'], [h.site, h.site + '/about.html?q=1', '/about.html']], 'it is asked with the origin, the address and the path');
  const c = await h.open({ path: '/clicked.html' });
  await ready(c, 30000);
  assert.deepEqual(h.state.docs, ['/about.html', '/clicked.html'], 'an address the host does not name is not shared');
  a.stop(); b.stop(); c.stop();
});

test('v0.150: the viewer limit sends the surplus to a page of their own; a page nobody watches is closed after the idle time, or reused before', { timeout: 120000 }, async (t) => {
  const h = await host(t, { idleMs: 1500, maxViewers: 2 });
  if (!h) return;
  const a = await h.open({ path: '/about.html' });
  await ready(a);
  const b = await h.open({ path: '/about.html' });
  await ready(b, 8000);
  const c = await h.open({ path: '/about.html' });
  await ready(c, 30000);
  assert.equal(h.count('page is full'), 1, 'the third viewer exceeds the limit' + h.tail());
  assert.deepEqual(h.state.docs, ['/about.html', '/about.html'], 'and opens a page of their own');
  b.stop(); c.stop();
  assert.ok(await until(() => h.mirror.stats().livePages === 1, 5000), 'the page of their own goes with its session; the shared page remains' + h.tail());
  a.stop();
  await sleep(300);
  assert.equal(h.mirror.stats().livePages, 1, 'right after the last viewer leaves the shared page is still there' + h.tail());
  assert.equal(h.count('page closed (idle'), 0);
  assert.ok(await until(() => h.mirror.stats().livePages === 0, 8000), 'once nobody has watched it for the idle time it is closed' + h.tail());
  assert.equal(h.count('page closed (idle'), 1);
  // 空闲时间之内又来人：接着用这一份，不再开页面
  const d = await h.open({ path: '/about.html' });
  await ready(d);
  d.stop();
  await sleep(400);
  const e = await h.open({ path: '/about.html' });
  await ready(e, 8000);
  assert.equal(h.count('[shared] page opened'), 2, 'a viewer arriving inside the idle time reuses the page' + h.tail());
  assert.equal(h.state.docs.length, 3, 'the origin was not asked again: ' + h.state.docs.join(' '));
  e.stop();
  assert.ok(await until(() => h.mirror.stats().livePages === 0, 8000), 'in the end nothing is left' + h.tail());
});

test('v0.150: when the shared page fails, the viewers fall back to pages of their own', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  h.state.failHost = true; // 共用页打不开；它一失败就放开，访客自己的页面要能打开
  const [a, b] = await Promise.all([h.open({ path: '/about.html' }), h.open({ path: '/about.html' })]);
  const fell = until(() => h.count('page closed (host-ended') === 1 && (h.state.failHost = false) === false, 30000);
  await Promise.all([ready(a), fell]);
  await ready(b, 30000);
  assert.ok(a.snapshots().length >= 1 && /id="about"/.test(String(a.snapshots()[a.snapshots().length - 1].html)), 'the first viewer ends up with the page' + h.tail());
  assert.ok(b.snapshots().length >= 1 && /id="about"/.test(String(b.snapshots()[b.snapshots().length - 1].html)), 'so does the second' + h.tail());
  assert.ok(h.state.loops >= 20, 'the shared page really failed to open: ' + h.state.loops + ' redirects');
  assert.deepEqual(h.state.docs, ['/about.html', '/about.html'], 'each viewer then opened the page themselves' + h.tail());
  assert.equal(h.count('[shared] page opened'), 1);
  a.stop(); b.stop();
});

test('v0.150: a shared page is never displaced while somebody watches it; once nobody does it gives way first', { timeout: 120000 }, async (t) => {
  const h = await host(t, { maxLivePages: 1, pageQueueMaxMs: 2500 });
  if (!h) return;
  const a = await h.open({ path: '/tick.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  await sleep(1200);
  const patchesBefore = a.of('dom-patches').length;
  const c = await h.open({ path: '/about.html' });
  assert.equal(c.type, 'session', h.tail());
  const refused = await c.next((m) => m.type === 'error' && m.code === 'SESSION_LIMIT', 12000).catch(() => null);
  assert.ok(refused, 'another address needs a page slot, there is only one, and the watched shared page is not displaced' + h.tail());
  assert.ok(refused.at < 4000, 'refused after one queue wait (' + refused.at + ' ms), not after waiting twice: the page the viewer was waiting for had queued for them already' + h.tail());
  assert.ok(c.of('busy').some((x) => x.m.text), 'the waiting visitor was told why' + h.tail());
  assert.equal(h.count('shared page with no viewers closed'), 0);
  assert.equal(h.mirror.stats().livePages, 1, 'the shared page is still the one page' + h.tail());
  await sleep(1200);
  assert.ok(a.of('dom-patches').length > patchesBefore, 'the viewer keeps receiving the page’s changes' + h.tail());
  assert.equal(h.state.docs.join(' '), '/tick.html', 'the other visitor never got as far as the origin');
  c.stop();
  a.stop(); // 最后一个观众走了：这份页面空着
  const c2 = await h.open({ path: '/about.html' });
  assert.equal(c2.type, 'session', h.tail());
  await ready(c2, 15000);
  assert.equal(h.count('shared page with no viewers closed for a waiting session'), 1, 'now the unwatched shared page gives way at once' + h.tail());
  assert.equal(h.mirror.stats().livePages, 1, 'for the waiting visitor’s page' + h.tail());
  c2.stop();
});

test('v0.150: a viewer who resizes the window is moved to a shared page laid out for the new viewport', { timeout: 120000 }, async (t) => {
  const h = await host(t, { idleMs: 1200 });
  if (!h) return;
  const a = await h.open({ path: '/about.html' });
  await ready(a);
  a.ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 1000, h: 700 })); // 访客端调整窗口时重发的 hello：不带地址
  const meta = await a.next((m) => m.type === 'meta' && m.w === 1000, 30000);
  await a.next((m) => m.type === 'sync-ready', 30000);
  assert.equal(h.count('viewer resized'), 1, 'not mistaken for acting' + h.tail());
  assert.equal(h.count('viewer acts'), 0);
  assert.deepEqual(h.state.docs, ['/about.html', '/about.html'], 'a page laid out for the new viewport was opened on the same address' + h.tail());
  assert.ok(meta.at > 0);
  await until(() => h.count('page closed (idle') === 1, 6000);
  assert.equal(h.mirror.stats().livePages, 1, 'the page for the old viewport is gone, the new one remains' + h.tail());
  a.stop();
  await until(() => h.mirror.stats().livePages === 0, 8000);
});

test('v0.150: through the gateway adapter a viewer who only subscribes may fetch the shared page’s external stylesheet (asset sessions)', { timeout: 120000 }, async (t) => {
  const h = await host(t, { cdn: true });
  if (!h) return;
  await h.mirror.close().catch(() => {});
  const site = h.site;
  const to127 = (hostname, options, cb) => { if (typeof options === 'function') cb = options; cb(null, '127.0.0.1', 4); };
  const lines = [];
  const savedEnv = { shared: process.env.RBI_ENGINE_SHARED_PAGE };
  process.env.RBI_ENGINE_SHARED_PAGE = '1'; // 适配层的开关：缺省关
  const originalLaunch = puppeteer.launch;
  if (EXE) puppeteer.launch = (options) => originalLaunch({ ...(options || {}), executablePath: EXE }); // 适配层不带浏览器路径：本机是 puppeteer-core，得指给它
  t.after(() => { puppeteer.launch = originalLaunch; });
  t.after(() => { if (savedEnv.shared === undefined) delete process.env.RBI_ENGINE_SHARED_PAGE; else process.env.RBI_ENGINE_SHARED_PAGE = savedEnv.shared; });
  let mirror = null;
  try {
    mirror = createAdapterMirror({ defaultMode: 'dom', maxSessions: 8, sessionGraceMs: 60000, width: 800, height: 600, requestOrigins: [], chromiumSandbox: !NO_SANDBOX, presentation: 'embedded',
      resolveOrigin: (req) => req.headers['x-rbi-origin'], sessionLaunchArgs: () => [], lookup: to127, requestOptions: () => ({}), onSessionFailure: () => {}, logger: { log() { lines.push(...arguments); } } });
  } finally { if (savedEnv.shared === undefined) delete process.env.RBI_ENGINE_SHARED_PAGE; else process.env.RBI_ENGINE_SHARED_PAGE = savedEnv.shared; } // 建好了就还原：引擎在建的时候读它
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', (req, socket, head) => { req.rbiRequestOrigins = [h.state.cdn]; mirror.handleUpgrade(req, socket, head); }); // 照外层：宿主放行的外部来源（站点的 CDN）
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await mirror.close().catch(() => {}); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const KEY_A = 'A'.repeat(24), KEY_B = 'B'.repeat(24);
  const open = (key) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws', { headers: { 'x-rbi-origin': site, cookie: 'dm_asset=' + key } });
    const all = []; const t0 = Date.now();
    ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)); } catch (e) { return; } all.push({ m, at: Date.now() - t0 }); });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/asset.html' })));
    setTimeout(() => resolve({ ws, all, stop: () => ws.terminate() }), 10);
  });
  const get = (url, key) => new Promise((resolve) => {
    http.get(url, { headers: { cookie: 'dm_asset=' + key } }, (res) => { const body = []; res.on('data', (c) => body.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(body).toString() })); }).on('error', (e) => resolve({ status: 0, body: e.message }));
  });
  const a = await open(KEY_A);
  assert.ok(await until(() => a.all.some((x) => x.m.type === 'sync-ready'), 40000), 'the first viewer sees the page' + '\n--- engine log ---\n' + lines.slice(-20).map(String).join('\n'));
  const b = await open(KEY_B);
  assert.ok(await until(() => b.all.some((x) => x.m.type === 'dom-snapshot'), 8000), 'the second viewer is shown the shared snapshot');
  assert.deepEqual(h.state.docs, ['/asset.html'], 'one server-side page');
  const snap = b.all.find((x) => x.m.type === 'dom-snapshot').m;
  assert.deepEqual(h.state.docs, ['/asset.html'], 'one server-side page');
  const imp = /\/m\/o\/[A-Za-z0-9_-]+\/style\.css/.exec(String(snap.css || ''));
  assert.ok(imp, 'the CDN stylesheet goes through the asset proxy (no CORS header, so the page itself could not read it): ' + String(snap.css || '').slice(0, 300));
  const viaA = await get(base + imp[0], KEY_A);
  const viaB = await get(base + imp[0], KEY_B);
  assert.equal(viaA.status, 200, 'the first viewer’s cookie may fetch it: ' + viaA.body);
  assert.equal(viaB.status, 200, 'so may the cookie of a viewer who never built a page of their own (the shared page’s external origins are registered on it): ' + viaB.body);
  assert.equal(viaB.body, viaA.body);
  assert.ok(/123456/.test(viaB.body), 'and it is the stylesheet itself: ' + viaB.body.slice(0, 80));
  assert.equal((await get(base + imp[0], 'C'.repeat(24))).status, 403, 'a cookie without a session still may not');
  a.stop(); b.stop();
});

test('v0.150: real visitor pages — two visitors look at one server page; the one who clicks moves on, the other keeps looking', { timeout: 150000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const visitors = [];
  const openVisitor = async () => {
    const ctx = await (browser.createBrowserContext ? browser.createBrowserContext() : browser.createIncognitoBrowserContext()); // 各自的存储：两个独立的访客（同一上下文里的标签页会并入同一个会话）
    const page = await ctx.newPage();
    await page.setViewport({ width: 1000, height: 700 });
    await page.goto(h.base + '/real.html', { waitUntil: 'domcontentloaded' });
    const shown = (sel) => waitFor(() => page.evaluate((sel) => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.querySelector(sel)); }, sel), '镜像里出现 ' + sel, 40000);
    const center = (sel) => page.evaluate((sel) => {
      const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
      const r = f.contentDocument.querySelector(sel).getBoundingClientRect();
      return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
    }, sel);
    const has = (sel) => page.evaluate((sel) => !!(document.querySelector('#mirrorFrame').contentDocument.querySelector(sel)), sel).catch(() => false);
    visitors.push(page);
    return { page, shown, center, has };
  };
  const v1 = await openVisitor();
  await v1.shown('#go');
  const v2 = await openVisitor();
  await v2.shown('#go');
  await sleep(600);
  assert.deepEqual(h.state.docs, ['/real.html'], 'the origin was asked for the page once' + h.tail());
  assert.equal(h.mirror.stats().livePages, 1, 'one server-side page' + h.tail());
  const at = await v1.center('#go');
  const tClick = Date.now();
  // 真人的节奏：按下、停一下、抬起。引擎在按下那一刻开始为这位访客另开页面并回一条提示；提示若让访客端断掉输入，“抬起”就发不出去
  // 提示可能在 300 毫秒内就出现又撤下（开页快的机器上），所以按下之前就记下它有没有露过面，不在某个时刻抽查
  await v1.page.evaluate(() => {
    const n = document.getElementById('connectionNotice');
    window.__noticeShown = !n.hidden;
    new MutationObserver(() => { if (!n.hidden) window.__noticeShown = true; }).observe(n, { attributes: true, attributeFilter: ['hidden'] });
  });
  await v1.page.mouse.move(at.x, at.y);
  await v1.page.mouse.down();
  await sleep(300);
  assert.equal(await v1.page.evaluate(() => window.__noticeShown), true, 'the visitor is told that a page is being opened for them');
  await v1.page.mouse.up();
  try { await v1.shown('#clicked'); } catch (e) { throw new Error(e.message + h.tail() + '\n--- origin documents requested ---\n' + h.state.docs.join(' ')); }
  const forkMs = Date.now() - tClick;
  await waitFor(() => v1.page.evaluate(() => document.getElementById('connectionNotice').hidden), '提示撤下', 5000);
  assert.ok(await v2.has('#go'), 'the other visitor is still on the shared page');
  assert.equal(h.count('viewer acts (mouse)'), 1, 'one of them opened a page of their own' + h.tail());
  assert.deepEqual(h.state.docs, ['/real.html', '/real.html', '/clicked.html'], 'shared page, the actor’s own page, then the link they clicked' + h.tail());
  t.diagnostic('real visitor page: click → own page navigated in ' + forkMs + ' ms');
  for (const p of visitors) await p.close().catch(() => {});
});

// v0.158：首拍之后才进来的订阅者——共用页早已发出整页快照，他是靠回放看到这一页的。回放里要有这一页的 meta（视口、模式、标题）与地址：
// 访客端是收到 meta 里的模式才把镜像框显示出来的（#mirrorBox 起初 display:none）。此前只回放“最近一张快照及其后的补丁”，
// 快照之前的 meta / 地址不在里面——协议级的访客看不出来（快照到了），真实访客页拿到 492 个节点却一直不显示（12-07 在公司 www 上实测）
test('v0.158: a viewer arriving after the first snapshot is replayed the page meta and location ahead of the snapshot', { timeout: 60000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open(); await ready(a);
  const b = await h.open(); await ready(b);
  const order = b.all.map((x) => x.m.type);
  const iMeta = order.indexOf('meta'), iLoc = order.indexOf('location'), iSnap = order.indexOf('dom-snapshot');
  assert.ok(iSnap >= 0 && iMeta >= 0 && iMeta < iSnap, 'meta comes before the snapshot: ' + order.slice(0, 12).join(',') + h.tail());
  assert.ok(iLoc >= 0 && iLoc < iSnap, 'so does the location: ' + order.slice(0, 12).join(','));
  const meta = b.of('meta')[0].m;
  assert.equal(meta.mode, 'dom'); assert.equal(meta.w, 800); assert.equal(meta.h, 600);
  assert.deepEqual(h.state.docs, ['/tick.html'], 'still one server page' + h.tail());
  a.stop(); b.stop();
});

test('v0.158: real visitor pages — a viewer who arrives after the shared page has settled is shown the page', { timeout: 150000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const openVisitor = async () => {
    const ctx = await (browser.createBrowserContext ? browser.createBrowserContext() : browser.createIncognitoBrowserContext()); // 各自的存储：两个独立的访客
    const page = await ctx.newPage();
    await page.setViewport({ width: 1000, height: 700 });
    t.after(async () => { await page.close().catch(() => {}); await ctx.close().catch(() => {}); });
    return page;
  };
  // 镜像显示出来没有：外框的显示方式与尺寸、里面那个链接的位置与大小
  const shown = (page, sel) => page.evaluate((sel) => {
    const box = document.getElementById('mirrorBox'); const f = document.getElementById('mirrorFrame');
    const d = f && f.contentDocument; const el = d && d.querySelector(sel); if (!box || !f || !el) return null;
    const b = box.getBoundingClientRect(), r = f.getBoundingClientRect(), e = el.getBoundingClientRect();
    return { display: getComputedStyle(box).display, box: [Math.round(b.width), Math.round(b.height)], frame: [Math.round(r.width), Math.round(r.height)], el: [Math.round(e.left), Math.round(e.top), Math.round(e.width), Math.round(e.height)], docH: d.documentElement.scrollHeight };
  }, sel).catch(() => null);
  const visible = (s) => !!s && s.display !== 'none' && s.box[0] > 0 && s.box[1] > 0 && s.el[2] > 0 && s.el[3] > 0;
  const v1 = await openVisitor();
  await v1.goto(h.base + '/real.html', { waitUntil: 'domcontentloaded' });
  const s1 = await waitFor(() => shown(v1, '#go').then(visible), '第一个访客看到页面', 40000).then(() => shown(v1, '#go'));
  await sleep(1500); // 共用页的首拍早已发出
  const v2 = await openVisitor();
  await v2.goto(h.base + '/real.html', { waitUntil: 'domcontentloaded' });
  const s2 = await waitFor(() => shown(v2, '#go').then(visible), '后来的访客看到页面', 20000).then(() => shown(v2, '#go'));
  assert.deepEqual(s2.box, s1.box, 'the mirror box is the same size for the viewer who arrived later');
  assert.deepEqual(s2.frame, s1.frame, 'so is the frame');
  assert.deepEqual(s2.el, s1.el, 'the link sits at the same place');
  assert.deepEqual(h.state.docs, ['/real.html'], 'still one server page' + h.tail());
  assert.equal(h.mirror.stats().livePages, 1, 'one server-side page' + h.tail());
});

// v0.158：宿主为自己走的那一遍（触发懒加载）期间的滚动位置不留给之后来的订阅者。此前只是不转给正在看的人，却照旧记进回放缓存——
// 后来的人一进来就被带着从头走一遍（12-07 在公司 www 上量到：回放里带着 149 条滚动位置）
test('v0.158: the shared page walking itself for late-loading content is not replayed to a viewer who arrives afterwards', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/lazy.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  assert.ok(await until(() => h.count('lazy-load prescroll:') === 1, 30000), 'the shared page walked itself once so late-loading content is loaded' + h.tail());
  await sleep(600);
  const b = await h.open({ path: '/lazy.html' }); await ready(b);
  await sleep(1500);
  const walked = b.of('scroll-sync').filter((x) => Number(x.m.sy) > 0);
  assert.equal(walked.length, 0, 'the viewer who arrived later is not taken through the walk: ' + JSON.stringify(b.of('scroll-sync').map((x) => x.m.sy).slice(0, 20)) + h.tail());
  assert.ok(b.of('scroll-sync').length <= 1, 'and is sent at most one scroll position (the latest one), not the whole history: ' + b.of('scroll-sync').length + h.tail());
  assert.deepEqual(h.state.docs, ['/lazy.html'], 'still one server page' + h.tail());
  a.stop(); b.stop();
});
