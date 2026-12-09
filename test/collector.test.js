'use strict';
// v0.178 收 DOM 模式（宿主是“只收 DOM”的采集服务时配置 options.collector）。这个引擎实例不对人：
//   ① 页面里的数据请求（fetch / xhr / SSE / WebSocket）不发给源站，交给宿主答复——宿主拿着真凭证去取，把结果喂回来；
//   ② 页面脚本开始跑之前，先按宿主给的本地存储预置（里面放的是替身令牌，真凭证不进浏览器）；
//   ③ collect 消息 = 等页面静止（在途的数据回灌都回来了、DOM 一阵不变）再拍一张全量快照，回 collect-done。
// 没有配置 collector 的引擎行为不变（同一个页面照旧直接请求源站，collect 回错误）。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(50); return check(); };

const APP_JS = `(function () {
  var log = function (s) { var el = document.getElementById('log'); if (el) el.textContent += s + '\\n'; };
  var tok = localStorage.getItem('tok');
  log('tok=' + (tok ? tok.length + ':' + tok.slice(0, 4) : 'none'));
  localStorage.removeItem('tok'); // 读一次就删：重建的页面上要是没有重新预置，这里就是 none
  log('who=' + localStorage.getItem('who'));
  var list = function (q) {
    return fetch('/api/items' + (q || '')).then(function (r) { return r.json(); }).then(function (items) {
      var ul = document.getElementById('list');
      for (var i = 0; i < items.length; i++) { var li = document.createElement('li'); li.textContent = items[i].name; ul.appendChild(li); }
      log('items=' + items.length);
    }).catch(function (e) { log('lerr'); });
  };
  fetch('/api/me', { headers: { authorization: 'Bearer ' + tok } }).then(function (r) {
    return r.json().then(function (j) { return { r: r, j: j }; });
  }).then(function (o) {
    log('me=' + o.r.status + ':' + o.j.user + ':' + o.j.tokLen);
    log('cookie=' + document.cookie);
    document.getElementById('root').textContent = 'hello ' + o.j.user;
    return fetch('/api/other').then(function (r) { log('other=' + r.status); });
  }).then(function () { return list(); }).catch(function (e) { log('err'); });
  document.getElementById('fast').onclick = function () { setTimeout(function () { list('?fast'); }, 50); };
  document.getElementById('slow').onclick = function () { setTimeout(function () { list('?slow'); }, 300); };
  // 跨源接口：带了自定义头，浏览器先发预检（OPTIONS）再发实际请求
  fetch(window.OTHER + '/api/x', { method: 'POST', headers: { 'content-type': 'application/json', 'x-yes': '1' }, body: '{"a":1}' })
    .then(function (r) { return r.json().then(function (j) { log('x=' + r.status + ':' + j.x); }); })
    .catch(function () { log('x=failed'); });
})();`;
const CSS = 'body{font-family:sans-serif}li{color:#123456}';
const STYLE = '#root{--probe:ok-probe}'; // 内联样式：收 DOM 的会话里外链样式表是 /m 引用（见下面的断言），内联的照旧进快照（断言用自定义属性：颜色一类的值会被浏览器改写）
const TOKEN = 'FAKE-TOKEN-0000';

test('v0.178 options: collector is an object with a sessionData function; it cannot be combined with warm pages or shared viewing', () => {
  const sessionData = () => null;
  const config = normalizeOptions({ originUrl: 'http://127.0.0.1:1/', collector: { sessionData } });
  assert.equal(config.collector.sessionData, sessionData, 'the hook is kept as given');
  assert.equal(config.collector.quietMs, 300, 'data calls and the DOM must be quiet for 300ms by default');
  assert.equal(config.collector.maxWaitMs, 8000, 'a page that never settles is waited for at most 8s');
  assert.equal(config.collector.bridgeTimeoutMs, 15000, 'a host answer must come within 15s');
  assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).collector, undefined, 'off unless configured');
  let called = false;
  normalizeOptions({ originUrl: 'http://127.0.0.1:1/', collector: { sessionData: () => { called = true; } } });
  assert.equal(called, false, 'the hook is not called while configuring');
  for (const collector of [true, 'yes', {}, { sessionData: 'x' }, { sessionData: 1 }, { sessionData, quietMs: 0 }, { sessionData, maxWaitMs: '8' }, { sessionData, bridgeTimeoutMs: -1 }]) {
    assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', collector }), TypeError, 'rejected: ' + JSON.stringify(collector));
  }
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', collector: { sessionData }, sessionWarmup: 1 }), TypeError, 'warm pages are already loaded when taken over, the storage could not be seeded');
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', collector: { sessionData }, sharedPage: true }), TypeError, 'shared viewing is for visitors');
});

test('v0.178: the data bridge sits in front of the origin allowlist, and collect is a message of its own', () => {
  assert.ok(serverSource.includes("const COLLECT_DATA_TYPES = new Set(['xhr', 'fetch', 'eventsource', 'websocket']);"), 'the data request types are named once');
  const handler = serverSource.indexOf("page.on('request', (r) => {");
  const bridge = serverSource.indexOf('bridgeAnswer(r); return; }', handler);
  const allowed = serverSource.indexOf('if (requestAllowed(r.url(), requestOrigins)) {', handler);
  assert.ok(handler > 0 && bridge > handler && allowed > bridge, 'data requests are answered by the host before the allowlist is consulted');
  const collect = serverSource.indexOf("case 'collect': {");
  assert.ok(collect > 0, 'collect is a message');
  const body = serverSource.slice(collect, serverSource.indexOf("case 'key':", collect));
  assert.ok(body.includes("if (!collector) { sendJson({ type: 'error', code: 'NOT_COLLECTOR'"), 'an ordinary visitor session is told there is nothing to collect');
  assert.ok(body.indexOf('await collectorSettle(') < body.indexOf('await startDomMirror(true)') && body.includes("type: 'collect-done'"), 'it settles first, then takes one snapshot, then answers');
  const first = serverSource.indexOf('let firstOk = await startDomMirror();');
  assert.ok(serverSource.slice(Math.max(0, first - 400), first).includes('await collectorSettle('), 'the first snapshot of a collect session also waits for the page to settle');
  assert.ok(serverSource.includes("const cssSame = !collector && ("), 'a collect session always gets the css with its snapshot');
  assert.ok(serverSource.includes("code: 'COLLECTOR_DENIED', terminal: true"), 'a session the host does not vouch for ends with a terminal error');
  const seed = serverSource.indexOf('const seedStorage = async () => {');
  const seedBody = serverSource.slice(seed, serverSource.indexOf('const bridgeAnswer = (r) => {', seed));
  assert.ok(seedBody.includes('page.evaluateOnNewDocument(') && seedBody.includes('if (location.origin !== org) return;'), 'storage is written at document start, and only on the session origin');
  assert.ok(seedBody.includes("cdp.send('Network.setBypassServiceWorker', { bypass: true })"), 'the page\'s own requests do not go through a service worker (requests made there are not intercepted and would reach the origin)');
  assert.equal((serverSource.match(/seedStorage\(\)/g) || []).length, 2, 'called once the session data is known, and again whenever a page is rebuilt');
  assert.ok(serverSource.includes('if (reason === \'idle\' && collecting) { armIdleEvict(); return; }'), 'a page is not given up as idle while it is being collected');
  assert.ok(serverSource.includes('collector ? true : CSS_PASS), 10000, \'snapshot\')'), 'stylesheets travel as references: the page\'s own fetch for stylesheet text would be refused by the host');
});

// 两个源站：A 是会话源站（页面、脚本、样式，以及不该被问到的 /api）；B 是跨源（接口、内嵌框架——框架里的脚本把自己看到的本地存储用图片请求报回来）
async function site() {
  const hits = { data: 0, static: 0, otherData: 0 };
  const reports = [];
  let other = '';
  const json = (res, obj) => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const b = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/frame') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><script>new Image().src = "/report?tok=" + encodeURIComponent(localStorage.getItem("tok") || "null") + "&who=" + encodeURIComponent(localStorage.getItem("who") || "null");</script></body></html>');
      return;
    }
    if (u.pathname === '/report') { reports.push({ tok: u.searchParams.get('tok'), who: u.searchParams.get('who') }); res.writeHead(204); res.end(); return; }
    if (u.pathname.startsWith('/api/')) hits.otherData++;
    res.writeHead(404); res.end();
  });
  b.listen(0, '127.0.0.1');
  await once(b, 'listening');
  other = 'http://127.0.0.1:' + b.address().port;
  const page = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/s.css"><style>' + STYLE + '</style><script>window.OTHER=' + JSON.stringify(other) + ';</script><script src="/app.js" defer></script></head>'
    + '<body><div id="root">loading</div><button id="fast">fast</button><button id="slow">slow</button><ul id="list"></ul><pre id="log"></pre><iframe src="' + other + '/frame" width="10" height="10"></iframe></body></html>';
  let items = 3;
  const a = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/app.js') { hits.static++; res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(APP_JS); return; }
    if (u.pathname === '/s.css') { hits.static++; res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' }); res.end(CSS); return; }
    if (u.pathname.startsWith('/api/')) {
      hits.data++;
      if (u.pathname === '/api/me') return json(res, { user: 'origin', tokLen: 6 });
      if (u.pathname === '/api/items') return json(res, Array.from({ length: items }, (_, i) => ({ name: 'item' + i })));
      return json(res, { from: 'origin' });
    }
    if (!path.extname(u.pathname)) { hits.static++; res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page); return; }
    res.writeHead(404); res.end();
  });
  a.listen(0, '127.0.0.1');
  await once(a, 'listening');
  const close = async () => { for (const s of [a, b]) { s.closeAllConnections(); await new Promise((r) => s.close(r)); } };
  return { url: 'http://127.0.0.1:' + a.address().port, other, hits, reports, setItems: (n) => { items = n; }, close };
}

// opts.collector  配置收 DOM 模式（宿主只给带了 tok 的 hello 放行）
// opts.idleMs    页面闲置这么久就让出（重建的页面要重新预置存储）
async function host(t, opts) {
  const s = await site();
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { await s.close(); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const calls = [];
  let items = 3;
  const collector = {
    quietMs: 200,
    sessionData: (hello) => {
      const tok = hello && hello.collector && hello.collector.tok;
      if (!tok) return null; // 宿主不为这个会话担保：引擎拒绝建立
      return { storage: { tok, who: 'w1' }, data: async (call) => {
        calls.push(call);
        if (/\/api\/me$/.test(call.url)) return { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'real=1; Path=/' }, body: JSON.stringify({ user: 'bridge-user', tokLen: String(call.headers.authorization || '').length }) };
        if (/\/api\/items/.test(call.url)) return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(Array.from({ length: items }, (_, i) => ({ name: 'item' + i }))) };
        if (/\/api\/x$/.test(call.url)) return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"x":"bridge"}' };
        return null; // 其余的不转：引擎回 403
      } };
    },
  };
  const mirror = createMirror({ originUrl: s.url + '/', browserPoolSize: 1, obfuscate: false, maxSessions: 4, crossOriginFrameOrigins: [s.other], readMemory: () => null,
    sessionIdleEvictMs: opts.idleMs || 0, ...(opts.collector ? { collector } : {}),
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {},
    logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await s.close();
  });
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 160)).join('\n');
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const open = (extra) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = []; const errors = []; let closeInfo = null; let onClose = null;
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res, rej }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout' + tail())); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'error') errors.push(m);
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('close', (code, reason) => { closeInfo = { code, reason: String(reason) }; if (onClose) onClose(); for (const w of waiters.splice(0)) w.rej(new Error('socket closed ' + code + ' ' + reason)); });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify(Object.assign({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/app' }, extra))));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    next((m) => m.type === 'session' || m.type === 'error', 6000)
      .then((m) => resolve({ ws, type: m.type, next, errors, inbox, drain: () => { inbox.length = 0; }, closeInfo: () => closeInfo,
        waitClose: (ms = 8000) => closeInfo ? Promise.resolve(closeInfo) : new Promise((res, rej) => { onClose = () => res(closeInfo); setTimeout(() => rej(new Error('socket did not close')), ms); }),
        stop: () => { clearInterval(ping); try { ws.terminate(); } catch (e) {} } }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  return { ...s, mirror, open, calls, setItems: (n) => { items = n; }, count, tail };
}
// 快照里某个 id 的元素在镜像里的编号（data-xy-id）
const refOf = (html, id) => {
  const tag = new RegExp('<button[^>]*\\bid="' + id + '"[^>]*>').exec(html);
  const n = tag && /data-xy-id="(\d+)"/.exec(tag[0]);
  return n ? Number(n[1]) : null;
};
const lis = (html) => (html.match(/<li[ >]/g) || []).length;

test('v0.178: in collect mode data requests are answered by the host and never reach the origin; storage is seeded before page scripts', { timeout: 90000 }, async (t) => {
  const h = await host(t, { collector: true });
  if (!h) return;
  const a = await h.open({ collector: { tok: TOKEN } });
  assert.equal(a.type, 'session', 'the host vouches for the session' + h.tail());
  await a.next((m) => m.type === 'sync-ready', 30000);
  const snap = await a.next((m) => m.type === 'dom-snapshot', 5000);
  assert.match(snap.html, /tok=15:FAKE/, 'the page script saw the stand-in token, not nothing' + h.tail());
  assert.match(snap.html, /who=w1/);
  assert.match(snap.html, /me=200:bridge-user:22/, 'the data call was answered through the host');
  assert.match(snap.html, /hello bridge-user/);
  assert.match(snap.html, /other=403/, 'a call the host does not forward is a 403 inside the page');
  assert.match(snap.html, /items=3/, 'the first snapshot is taken after the page settled, the list is already there');
  assert.match(snap.html, /x=200:bridge/, 'a cross-origin call (preflight + request) is answered through the host too');
  assert.ok(!/real=1/.test(snap.html), 'cookies on the host answer are not handed to the page' + h.tail());
  assert.ok(!/<script[\s>]/i.test(snap.html), 'the snapshot has no script');
  assert.ok(typeof snap.css === 'string' && snap.css.includes('@import url(/m/s.css)'), 'the linked stylesheet travels as a /m reference the collector can fetch itself' + h.tail());
  assert.ok(snap.css.includes('--probe: ok-probe'), 'inline style rules are in the snapshot' + h.tail());
  await until(() => h.reports.length > 0, 8000);
  assert.deepEqual(h.reports[0], { tok: 'null', who: 'null' }, 'storage of another origin inside the page is not touched' + h.tail());
  assert.equal(h.hits.data, 0, 'the origin data endpoints were never asked' + h.tail());
  assert.equal(h.hits.otherData, 0, 'the cross-origin data endpoint was never asked');
  assert.equal(h.hits.static, 3, 'the document, its script and its stylesheet still come from the origin — and nothing else does' + h.tail());
  const me = h.calls.find((c) => /\/api\/me$/.test(c.url));
  assert.ok(me && me.method === 'GET' && me.headers.authorization === 'Bearer ' + TOKEN, 'the host sees method, url and request headers');
  const x = h.calls.find((c) => /\/api\/x$/.test(c.url));
  assert.ok(x && x.method === 'POST' && x.body === '{"a":1}' && x.headers['x-yes'] === '1', 'the host sees the body and custom headers of a cross-origin call; the preflight itself is answered by the engine');
  a.stop();
});

test('v0.178: collect waits for the page to settle, answers with one full snapshot, and release gives the page back', { timeout: 90000 }, async (t) => {
  const h = await host(t, { collector: true });
  if (!h) return;
  const a = await h.open({ collector: { tok: TOKEN } });
  await a.next((m) => m.type === 'sync-ready', 30000);
  const s1 = await a.next((m) => m.type === 'dom-snapshot', 5000);
  assert.equal(lis(s1.html), 3);
  // 点“50 毫秒后才发请求”的按钮：请求在途、内容上屏之前不拍
  h.setItems(5); a.drain();
  let t0 = Date.now();
  a.ws.send(JSON.stringify({ type: 'dom', kind: 'click', id: refOf(s1.html, 'fast') }));
  a.ws.send(JSON.stringify({ type: 'collect', id: 7 }));
  let done = await a.next((m) => m.type === 'collect-done', 20000);
  assert.equal(done.id, 7); assert.equal(done.ok, true); assert.equal(done.settled, 'quiet');
  assert.ok(Date.now() - t0 >= 200, 'the quiet window was waited for' + h.tail());
  const s2 = await a.next((m) => m.type === 'dom-snapshot' && m.html.includes('items=5'), 5000);
  assert.equal(lis(s2.html), 8, 'the snapshot behind collect-done shows the page after the click (3 + 5 more rows)');
  assert.ok(typeof s2.css === 'string' && s2.css.includes('@import url(/m/s.css)') && s2.css.includes('--probe: ok-probe'), 'every snapshot of a collect session carries the css');
  // 点“300 毫秒后才发请求”的按钮：缺省的静止窗口等不到那次请求；collect 带上 wait（至少等这么久）才拍得到
  h.setItems(6); a.drain();
  a.ws.send(JSON.stringify({ type: 'dom', kind: 'click', id: refOf(s1.html, 'slow') }));
  a.ws.send(JSON.stringify({ type: 'collect', id: 8, wait: 700 }));
  done = await a.next((m) => m.type === 'collect-done', 20000);
  assert.equal(done.id, 8); assert.equal(done.ok, true);
  const s3 = await a.next((m) => m.type === 'dom-snapshot' && m.html.includes('items=6'), 5000);
  assert.equal(lis(s3.html), 14, 'the delayed request came back before the snapshot (8 + 6 more rows)');
  // 放手：会话结束，页面释放
  a.ws.send(JSON.stringify({ type: 'release' }));
  assert.ok(await until(() => h.mirror.stats().sessions === 0 && h.mirror.stats().livePages === 0, 8000), 'no session and no page left' + h.tail());
});

test('v0.178: without the collector option the same page talks to the origin directly, and collect is not available', { timeout: 90000 }, async (t) => {
  const h = await host(t, {});
  if (!h) return;
  const a = await h.open({});
  assert.equal(a.type, 'session');
  assert.ok(await until(() => h.hits.data >= 3, 20000), 'the page asked the origin itself' + h.tail());
  assert.equal(h.calls.length, 0, 'the host hook is not involved');
  a.ws.send(JSON.stringify({ type: 'collect', id: 1 }));
  const m = await a.next((x) => x.type === 'error' && x.code === 'NOT_COLLECTOR', 8000);
  assert.equal(m.terminal, undefined);
  a.stop();
});

test('v0.178: a session the host does not vouch for is refused before the page loads anything', { timeout: 60000 }, async (t) => {
  const h = await host(t, { collector: true });
  if (!h) return;
  const a = await h.open({}); // 没带宿主要的东西
  assert.equal(a.type, 'session');
  const m = await a.next((x) => x.type === 'error' && x.code === 'COLLECTOR_DENIED', 15000);
  assert.equal(m.terminal, true);
  assert.equal(h.hits.data + h.hits.static, 0, 'nothing was loaded from the origin' + h.tail());
  assert.ok(await until(() => h.mirror.stats().sessions === 0 && h.mirror.stats().livePages === 0, 8000), 'the half-built session is cleaned up');
});

test('v0.178: a page rebuilt after being given up gets the storage seeded again before its scripts run', { timeout: 90000 }, async (t) => {
  const h = await host(t, { collector: true, idleMs: 700 });
  if (!h) return;
  const a = await h.open({ collector: { tok: TOKEN } });
  await a.next((m) => m.type === 'sync-ready', 30000);
  const s1 = await a.next((m) => m.type === 'dom-snapshot', 5000);
  assert.match(s1.html, /tok=15:FAKE/);
  // 不发任何消息：页面闲置满 700 毫秒被让出
  assert.ok(await until(() => h.count('page evicted (idle)') >= 1, 10000), 'the page was given up' + h.tail());
  a.drain();
  a.ws.send(JSON.stringify({ type: 'collect', id: 3 }));
  await a.next((m) => m.type === 'collect-done', 30000);
  const s2 = await a.next((m) => m.type === 'dom-snapshot' && /tok=/.test(m.html), 5000);
  assert.match(s2.html, /tok=15:FAKE/, 'the page script deletes the key after reading it — the token is there only because it was seeded again' + h.tail());
  a.stop();
});
