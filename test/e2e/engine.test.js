'use strict';
// 引擎库对着一个合成源站（真浏览器）：
//   拿回的文档里没有源站脚本；页面的数据请求交给宿主、由宿主拿真凭证去取，页面手里只有替身令牌，源站接口不会自己收到请求；
//   每次收页都是新的浏览器上下文（本地存储不留给下一次），浏览器只启动一次；操作可以重放，宿主可以先对一眼再决定重放不重放；
//   宿主说留的页（keepAliveMs）冻着留一小会儿：冻着的时候不跑脚本、不发请求，只交给同一个 key，到时间就关，新来的收页不等着它；
//   页面只去源站和宿主点名的几个源：跳到别的主机被拒，点名的源可以取图片、样式；预置的本地存储只写在源站的文档里；脚本自己开的弹窗不开新页。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createEngine, capture } = require('../..');
const { startOrigin, USERS, pathOfId, findChrome } = require('../support/stack');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const quiet = { log() {} };
const FAKE = 'stand-in-token-for-the-test-only';

async function login(url, name) {
  const body = JSON.stringify({ username: name, password: USERS[name].pw });
  return new Promise((resolve, reject) => {
    const u = new URL(url + '/auth/login');
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8')).token); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end(body);
  });
}
// 宿主怎么答页面的数据请求（边缘就是这么做的）：拿真凭证去源站取。记下每一次的方法、地址、页面带来的凭证
function forwarder(originUrl, token, seen) {
  return async (call) => {
    seen.push({ method: call.method, url: call.url, auth: call.headers.authorization || null, type: call.type, body: call.body });
    if (!call.url.startsWith(originUrl + '/')) return null; // 别的源的接口不转
    const u = new URL(call.url);
    return new Promise((resolve) => {
      const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: call.method, headers: { accept: 'application/json', authorization: 'Bearer ' + token, ...(call.body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
        const ch = [];
        res.on('data', (c) => ch.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: { 'content-type': String(res.headers['content-type'] || '') }, body: Buffer.concat(ch) }));
      });
      req.on('error', () => resolve(null));
      req.end(call.body || undefined);
    });
  };
}
// 一个很小的源站：几页静态页，记下每个路径被要了几次
async function miniOrigin() {
  const hits = {};
  let other = '', self = '';
  const page = (body) => '<!doctype html><html><head><meta charset="utf-8"><title>Mini</title></head><body>' + body + '</body></html>';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits[u.pathname] = (hits[u.pathname] || 0) + 1;
    const send = (type, body) => { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (u.pathname === '/x.png') return send('image/png', PNG);
    if (u.pathname === '/icons.svg') return send('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="i" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></symbol><symbol id="m" viewBox="0 0 8 8"><rect width="8" height="8"/></symbol></svg>');
    if (u.pathname === '/fonts/f.woff2') return send('font/woff2', 'wOF2-not-a-real-font');
    if (u.pathname === '/clip.mp4') { res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' }); return res.end(Buffer.alloc(0)); }
    // 图标雪碧图：同一个图标文件的三种写法（相对、根相对、带源站自己主机名的绝对地址），地址后面都跟着 #编号
    if (u.pathname === '/sprite.html') return send('text/html; charset=utf-8', page('<svg width="8" height="8" xmlns="http://www.w3.org/2000/svg"><use id="a" href="icons.svg#i"></use><use id="b" href="/icons.svg#i"></use><use id="c" href="' + self + '/icons.svg#i"></use><use id="d" xlink:href="icons.svg#i"></use></svg>'
      + '<video id="v" width="8" height="8" src="clip.mp4#t=7" preload="none"></video>'
      + '<style>@font-face{font-family:F;src:url(fonts/f.woff2)} .m{font-family:F;mask-image:url(icons.svg#m)}</style><p class="m">icon</p>'));
    if (u.pathname === '/style.css') return send('text/css', 'body{color:rgb(1,2,3)}');
    if (u.pathname === '/theme.css') return send('text/css', 'p{color:rgb(4,5,6)}');
    if (u.pathname === '/away') { res.writeHead(302, { location: 'https://elsewhere.example/x' }); return res.end(); }
    if (u.pathname === '/away-host') { res.writeHead(302, { location: other + '/page.html' }); return res.end(); }
    if (u.pathname === '/home') { res.writeHead(302, { location: '/projects' }); return res.end(); }
    if (u.pathname === '/img.html') return send('text/html; charset=utf-8', page('<img id="i" src="' + other + '/x.png" onload="document.body.setAttribute(\'data-img\',\'ok\')" onerror="document.body.setAttribute(\'data-img\',\'fail\')"><p>picture</p>'));
    if (u.pathname === '/sheets.html') return send('text/html; charset=utf-8', page('<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="' + other + '/theme.css"><style>h1{font-weight:bold}</style><h1>Sheets</h1>'));
    if (u.pathname === '/store.html') return send('text/html; charset=utf-8', page('<p id="out"></p><script>document.getElementById("out").textContent = "token:" + (localStorage.getItem("acme-token") || "none") + " seen:" + (localStorage.getItem("seen") || "none"); localStorage.setItem("seen", "yes");</script>'));
    if (u.pathname === '/pop.html') return send('text/html; charset=utf-8', page('<p id="p">pop</p><script>setTimeout(function () { window.open("/projects"); }, 20);</script>'));
    if (u.pathname === '/page.html') return send('text/html; charset=utf-8', page('<p id="out"></p><script>document.getElementById("out").textContent = "token:" + (localStorage.getItem("acme-token") || "none");</script>'));
    // 一个要等一步的页面：点了第一个按钮，它问的接口答了第二个按钮才画出来。连着重放两下点击，第二下得等第一下带出来的请求
    if (u.pathname === '/chain.html') return send('text/html; charset=utf-8', page('<div id="a"><button id="one">one</button></div><script>document.getElementById("one").onclick = function () { fetch("/api/chain").then(function (r) { return r.json(); }).then(function () { var b = document.createElement("button"); b.id = "two"; b.textContent = "two"; b.onclick = function () { document.body.setAttribute("data-done", "yes"); }; document.getElementById("a").appendChild(b); }); };</script>'));
    // 一个自己会走（计时器）、会发请求（每 400 毫秒一次）的页面：看冻着的页是不是真的停了。 visits = 这一页被打开过几次（记在本地存储里）
    if (u.pathname === '/tick.html') return send('text/html; charset=utf-8', page('<p id="out"></p><script>window.__ticks = 0; setInterval(function () { window.__ticks++; }, 50); setInterval(function () { fetch("/api/poll"); }, 400);'
      + 'var visits = Number(localStorage.getItem("visits")) || 0; document.getElementById("out").textContent = "visits:" + visits; localStorage.setItem("visits", String(visits + 1));</script>'));
    if (u.pathname === '/status.html') return send('text/html; charset=utf-8', page('<p id="out">waiting</p><script>fetch("/api/anything").then(function (r) { document.getElementById("out").textContent = "status " + r.status; }, function () { document.getElementById("out").textContent = "no answer"; });</script>')); // 把一个数据请求在页面那边看到的状态码写出来
    return send('text/html; charset=utf-8', page('<h1>' + u.pathname + '</h1>'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  self = 'http://127.0.0.1:' + server.address().port;
  return { url: self, hits, setOther: (u) => { other = u; }, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}

let chrome = '';
test('engine', { timeout: 240000 }, async (t) => {
  chrome = await findChrome();
  const opts = (originUrl, extra) => Object.assign({ originUrl, chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, quietMs: 200, logger: quiet }, extra || {});
  const storage = (name) => ({ 'acme-token': FAKE, 'acme-role': USERS[name].role });
  const origin = await startOrigin();
  t.after(() => origin.close());

  await t.test('a capture returns a document without origin scripts; data calls go to the host, which uses the real credential', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin1'), calls = [];
    const seen = origin.st.auth.length;
    const doc = await engine.capture({ path: '/projects', storage: storage('admin1'), data: forwarder(origin.url, token, calls) });
    assert.equal(doc.path, '/projects');
    assert.equal(doc.title, 'Acme');
    assert.equal(doc.w, 1400);
    assert.equal(doc.h, 900);
    assert.match(doc.docType, /^<!doctype html>/i);
    assert.ok(!/<script[\s>]/i.test(doc.html), 'no script in the document');
    for (const name of ['Alpha', 'Aurora', 'Atlas']) assert.ok(doc.html.includes(name), 'his rows: ' + name);
    assert.ok(!doc.html.includes('Bravo'), "another account's rows are not here");
    assert.match(doc.html, /data-seen="none"/, 'a fresh browser context: nothing left from an earlier capture');
    assert.match(doc.css, /@import\s+url\(["']?\/m\/assets\/app-app-1111\.css["']?\)/, 'the same-origin stylesheet is one @import; the host fetches its text itself');
    assert.deepEqual(calls.map((c) => c.method + ' ' + c.url.replace(origin.url, '')), ['GET /auth/me', 'GET /api/meta', 'GET /api/projects?offset=0&limit=3']);
    assert.ok(calls.every((c) => c.auth === 'Bearer ' + FAKE), 'the page only ever holds the stand-in token');
    assert.ok(calls.every((c) => c.type === 'fetch' && c.body === null));
    assert.deepEqual(origin.st.auth.slice(seen), ['real', 'real', 'real'], 'the origin API saw the real credential three times (the host fetching) and never the stand-in');
    assert.equal(engine.stats().done, 1);
    assert.equal(engine.stats().active, 0);
    // 各段用了多少毫秒（只有数），拍下来的那一张带着：开上下文、开场、打开、等静止、拍。这一回没有操作，那两段是 0
    assert.deepEqual(Object.keys(doc.timing).sort(), ['act', 'callMs', 'calls', 'ctx', 'goto', 'settle', 'setup', 'short', 'shot', 'wait'], 'the parts, nothing else (short is a count, not milliseconds)');
    assert.ok(Object.values(doc.timing).every((v) => Number.isInteger(v) && v >= 0), 'whole milliseconds, none negative: ' + JSON.stringify(doc.timing));
    assert.ok(doc.timing.ctx + doc.timing.setup + doc.timing.goto + doc.timing.settle + doc.timing.shot > 0, 'the parts add up to something');
    assert.equal(doc.timing.calls, 3, 'the data calls the page made');
    assert.ok(doc.timing.settle >= 150, 'the quiet wait before the first picture is counted (200 asked for)');
    assert.ok(doc.timing.shot > 0, 'taking this very picture is counted in it');
    assert.equal(doc.timing.act, 0);
    assert.equal(doc.timing.wait, 0);
  });

  await t.test('every capture is a new browser context; the browser itself starts once and is shared', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin2'), calls = [];
    const a = await engine.capture({ path: '/projects', storage: storage('admin2'), data: forwarder(origin.url, token, calls) });
    const b = await engine.capture({ path: '/projects', storage: storage('admin2'), data: forwarder(origin.url, token, calls) });
    assert.match(a.html, /data-seen="none"/);
    assert.match(b.html, /data-seen="none"/, 'the marker the first capture wrote is not there the second time');
    assert.ok(b.html.includes('Bravo'));
    assert.equal(engine.stats().launches, 1);
    assert.equal(engine.stats().opened, 2);
    assert.equal(engine.stats().browser, true);
    await engine.close();
    assert.equal(engine.stats().browser, false);
  });

  await t.test('ready blank pages (warmPages, off by default): the second capture takes the page that was got ready instead of creating one — and it is as empty as a new one, holding this capture’s stand-in token', async (t) => {
    const engine = createEngine(opts(origin.url + '/', { warmPages: 1 }));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin2'), calls = [];
    const data = forwarder(origin.url, token, calls);
    const ready = async () => { for (let i = 0; i < 200 && engine.stats().warm !== 1; i++) await new Promise((r) => setTimeout(r, 50)); return engine.stats().warm; };
    await engine.capture({ path: '/projects', storage: storage('admin2'), data });
    assert.equal(engine.stats().warmTaken, 0, 'nothing was ready for the first capture: it created its own, as before');
    assert.equal(await ready(), 1, 'one is got ready after it');
    const seen = calls.length;
    const b = await engine.capture({ path: '/projects', storage: storage('admin2'), data });
    assert.equal(engine.stats().warmTaken, 1, 'the second capture took it');
    assert.equal(engine.stats().launches, 1);
    assert.match(b.html, /data-seen="none"/, 'nothing left from the earlier capture');
    assert.ok(b.html.includes('Bravo'), 'his rows, asked for with the stand-in token of this capture');
    assert.ok(calls.length > seen && calls.slice(seen).every((c) => c.auth === 'Bearer ' + FAKE), 'the page only ever held the stand-in token');
    assert.equal(await ready(), 1, 'another one is got ready for the capture after that');
    assert.equal(engine.stats().warmStale, 0);
  });

  await t.test('with warmPrepare on: the page that is got ready has the part of the set-up that does not depend on the capture installed on it already — the capture that takes it is as whole as one that installed everything itself', async (t) => {
    const engine = createEngine(opts(origin.url + '/', { warmPages: 1, warmPrepare: true }));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin2'), calls = [];
    const data = forwarder(origin.url, token, calls);
    const ready = async () => { for (let i = 0; i < 200 && engine.stats().warm !== 1; i++) await new Promise((r) => setTimeout(r, 50)); return engine.stats().warm; };
    const rows = (doc) => (doc.html.match(/<tr/g) || []).length;
    const a = await engine.capture({ path: '/projects', storage: storage('admin2'), data });
    assert.equal(await ready(), 1, 'one is got ready after the first capture');
    assert.equal(engine.stats().warmPrepared, 1, 'with that part of the set-up installed on it');
    for (let i = 0; i < 2; i++) { // 连着两回：每一回拿的都是备好的、装过的那一张
      const seen = calls.length;
      const b = await engine.capture({ path: '/projects', storage: storage('admin2'), data });
      assert.equal(engine.stats().warmTaken, i + 1, 'took the page that was got ready');
      assert.match(b.html, /data-seen="none"/, 'nothing left from an earlier capture');
      assert.ok(b.html.includes('Bravo') && rows(b) === rows(a) && rows(a) > 0, 'his rows, as many as the capture that made a page of its own');
      assert.ok(calls.length > seen && calls.slice(seen).every((c) => c.auth === 'Bearer ' + FAKE), 'the data calls went to the host, with the stand-in token of this capture');
      assert.ok(!/<script[\s>]/i.test(b.html), 'no script tag in what was taken');
      assert.equal(await ready(), 1, 'another one is got ready for the capture after that');
    }
    assert.equal(engine.stats().warmStale, 0);
  });

  await t.test('the page script the engine injects leaves the page’s own functions alone: nothing of the mirror’s reporting, and what the capture needs is there', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin1');
    const sess = await engine.open({ path: '/projects', storage: storage('admin1'), data: forwarder(origin.url, token, []) });
    t.after(() => sess.close().catch(() => {}));
    await sess.goto();
    await sess.settle();
    const st = await sess.page.evaluate(() => {
      const native = (f) => typeof f === 'function' && /\{\s*\[native code\]\s*\}/.test(String(f));
      const xy = window.__xy || {};
      return {
        // attachShadow 不在其中：收页自己要给闭合的影子根登记（lib/capture.js 开头那一段），那一个补丁留着
        notNative: [
          'requestAnimationFrame', 'pushState', 'replaceState', 'drawImage', 'createImageBitmap',
          'inputValue', 'inputChecked', 'textareaValue', 'selectValue', 'optionSelected',
        ].filter((k) => !native({
          requestAnimationFrame: window.requestAnimationFrame, pushState: history.pushState, replaceState: history.replaceState,
          drawImage: CanvasRenderingContext2D.prototype.drawImage, createImageBitmap: window.createImageBitmap,
          inputValue: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set, inputChecked: Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set,
          textareaValue: Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set, selectValue: Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set,
          optionSelected: Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, 'selected').set,
        }[k])),
        hooks: ['__xyNavHook', '__xyPropQ', '__xyScrollHooked', '__xyScrollPingNow', '__xyPixelGate', '__xyRafWrapped', '__xyShadowPatched', '__xyIframeHooked', '__xyPauseInfinite', '__xyBlobTouched', '__xyCssDiag', '__xyDpr'].filter((k) => k in window),
        gone: ['patchOf', 'patchesOf', 'repairNodes', 'restamp', 'observeShadows', 'observeIframes', 'allDeep', 'fpMeasure', 'cssSig', 'scrollers', 'sanitizeClone', 'pathOf'].filter((k) => k in xy),
        kept: ['snapshotReal', 'setPaint', 'find'].filter((k) => typeof xy[k] === 'function'),
        exposed: Object.keys(xy).sort(),
      };
    });
    assert.deepEqual(st.notNative, [], 'the page’s own functions are the browser’s');
    assert.deepEqual(st.hooks, [], 'nothing of the mirror’s reporting is installed');
    assert.deepEqual(st.gone, [], 'the methods only the mirror server called are gone');
    assert.deepEqual(st.kept, ['snapshotReal', 'setPaint', 'find'], 'what the capture needs is there');
    assert.deepEqual(st.exposed, ['find', 'idOf', 'setPaint', 'snapshotReal'], 'and the page’s window gets nothing else from the script (idOf: the canvas part names its canvases by id)');
    const doc = await sess.snapshot();
    assert.ok(doc.html.includes('Alpha'), 'the document is still taken');
  });

  await t.test('a data call the host does not answer reaches the page as 403; the page never fetches it by itself', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const seen = origin.st.auth.length;
    const doc = await engine.capture({ path: '/projects', storage: storage('admin1'), data: async () => null });
    assert.ok(doc.html.includes('failed'), 'the page saw its request refused');
    assert.equal(origin.st.auth.length, seen, 'the origin API was not asked at all: the engine browser does not fetch it by itself');
    const slow = await createEngine(opts(origin.url + '/', { bridgeTimeoutMs: 1000 }));
    t.after(() => slow.close());
    let asked = 0;
    const waiting = await slow.capture({ path: '/projects', storage: storage('admin1'), data: () => { asked++; return new Promise(() => {}); } }); // 宿主一直不答：等到上限，页面收到 504
    assert.equal(asked, 1);
    assert.ok(waiting.html.includes('failed'), 'the page saw its request fail after the wait limit');
    assert.equal(origin.st.auth.length, seen, 'still nothing reached the origin API');
  });

  await t.test('a job may replay actions on the page before the document is taken; the host can stop it after the first document', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin1');
    const data = forwarder(origin.url, token, []);
    const first = await engine.capture({ path: '/projects', storage: storage('admin1'), data });
    const more = pathOfId(first.html, 'more');
    assert.ok(more, 'the "Load more" button is in the document');
    const clicked = await engine.capture({ path: '/projects', storage: storage('admin1'), data, actions: [{ kind: 'click', path: more }] });
    assert.equal(clicked.settled, 'quiet');
    assert.ok(clicked.html.includes('Amber'), 'the row that "Load more" fetches is there after the click');
    assert.ok(clicked.timing.act > 0, 'the action, and the wait for what it asked for, are counted');
    assert.ok(clicked.timing.wait >= 250, 'so is the quiet wait after the action (300 asked for): ' + clicked.timing.wait);
    assert.ok(clicked.timing.calls > first.timing.calls, 'the call the click brought');
    assert.ok(!first.html.includes('Amber'), 'without the action only the first rows are there');
    let seen = 0;
    const stopped = await engine.capture({ path: '/projects', storage: storage('admin1'), data, actions: [{ kind: 'click', path: more }], precheck: (doc) => { seen++; return doc.html.indexOf('nothing of this text') >= 0; } });
    assert.equal(seen, 1);
    assert.equal(stopped.dropped, true, 'the host said no: the first document is what comes back');
    assert.ok(!stopped.html.includes('Amber'));
    const longer = await engine.capture({ path: '/projects', storage: storage('admin1'), data, settle: 900 });
    assert.ok(longer.settled === 'quiet' || longer.settled === 'timeout');
  });

  await t.test('a same-origin redirect is followed; leaving for a host that is not listed is refused', async (t) => {
    const engine = createEngine(opts(origin.url + '/'));
    t.after(() => engine.close());
    const token = await login(origin.url, 'admin1');
    origin.st.redirect = { '/away': 'https://elsewhere.example/x', '/home': '/projects' };
    t.after(() => { origin.st.redirect = null; });
    await assert.rejects(engine.capture({ path: '/away', storage: storage('admin1'), data: forwarder(origin.url, token, []) }), (e) => e.code === 'NAVIGATION_BLOCKED');
    assert.equal(engine.stats().active, 0, 'the refused page is closed');
    assert.equal(engine.stats().failed, 1);
    const home = await engine.capture({ path: '/home', storage: storage('admin1'), data: forwarder(origin.url, token, []) });
    assert.equal(home.path, '/projects');
    assert.ok(home.html.includes('Alpha'));
    await assert.rejects(engine.capture({ path: 'https://elsewhere.example/', storage: storage('admin1'), data: () => null }), (e) => e.code === 'BAD_PATH');
  });

  const mini = await miniOrigin();
  t.after(() => mini.close());
  const second = await miniOrigin();
  t.after(() => second.close());
  mini.setOther(second.url);

  await t.test('what the page sees of a data call the host does not answer properly: 504 after the wait limit, 502 when the host fails, 403 when it refuses', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { bridgeTimeoutMs: 500 }));
    t.after(() => engine.close());
    const status = async (data) => (/status \d+|no answer/.exec((await engine.capture({ path: '/status.html', data })).html) || ['nothing'])[0];
    assert.equal(await status(() => new Promise(() => {})), 'status 504', 'the host did not answer within the limit');
    assert.equal(await status(() => Promise.reject(new Error('the host failed'))), 'status 502');
    assert.equal(await status(async () => null), 'status 403');
    assert.equal(mini.hits['/api/anything'] || 0, 0, 'none of them reached the origin');
  });

  await t.test('page requests reach the origin and the extra origins the host lists, nothing else', async (t) => {
    const plain = createEngine(opts(mini.url + '/'));
    t.after(() => plain.close());
    const blocked = await plain.capture({ path: '/img.html', data: async () => null });
    assert.match(blocked.bodyAttrs, /data-img="fail"/, 'the picture on a host that is not listed does not load');
    assert.equal(second.hits['/x.png'] || 0, 0);
    const listed = createEngine(opts(mini.url + '/', { requestOrigins: [second.url + '/anything'] }));
    t.after(() => listed.close());
    const loaded = await listed.capture({ path: '/img.html', data: async () => null });
    assert.match(loaded.bodyAttrs, /data-img="ok"/, 'the host listed that host: the picture loads');
    assert.equal(second.hits['/x.png'], 1);
  });

  await t.test('stylesheets: the same-origin one is a plain /m/ path, one on a listed host is written with that host encoded', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { requestOrigins: [second.url] }));
    t.after(() => engine.close());
    const doc = await engine.capture({ path: '/sheets.html', data: async () => null });
    assert.match(doc.css, /\/m\/style\.css/);
    assert.match(doc.css, new RegExp('/m/o/' + Buffer.from(second.url).toString('base64url') + '/theme\\.css'));
    assert.match(doc.css, /h1\s*\{\s*font-weight:\s*bold/, 'an inline style block stays inline (as the browser serialises it)');
    assert.equal(second.hits['/theme.css'], 1);
  });

  await t.test('an address with a fragment keeps its fragment when it is rewritten: the icon of a sprite (written relative, from the root, or with the origin’s own host name), a time in a video, in a style block too; a font is an in-site file like any other', async (t) => {
    const engine = createEngine(opts(mini.url + '/'));
    t.after(() => engine.close());
    const doc = await engine.capture({ path: '/sprite.html', data: async () => null });
    const tag = (id) => (doc.html.match(new RegExp('<[a-z]+[^>]*\\sid="' + id + '"[^>]*>')) || ['(no ' + id + ')'])[0];
    assert.match(tag('a'), / href="\/m\/icons\.svg#i"/, 'relative: the icon file is asked for through /m/ and the number of the icon stays');
    assert.match(tag('b'), / href="\/m\/icons\.svg#i"/, 'from the root');
    assert.match(tag('c'), / href="\/m\/icons\.svg#i"/, 'with the origin’s host name');
    assert.match(tag('d'), / xlink:href="\/m\/icons\.svg#i"/);
    assert.match(tag('v'), / src="\/m\/clip\.mp4#t=7"/, 'a video asked to start at a moment');
    assert.match(doc.css, /url\("?\/m\/icons\.svg#m"?\)/, 'in a style block');
    assert.match(doc.css, /url\("?\/m\/fonts\/f\.woff2"?\)/, 'a font of the origin');
    assert.ok(mini.hits['/icons.svg'] >= 1, 'the browser went for the icon file at the origin');
  });

  await t.test('the stand-in storage is written before page scripts run, and only into documents of the origin', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { requestOrigins: [second.url] }));
    t.after(() => engine.close());
    const own = await engine.capture({ path: '/store.html', storage: { 'acme-token': FAKE, extra: 1, bad: { nested: true } }, data: async () => null });
    assert.ok(own.html.includes('token:' + FAKE + ' seen:none'), 'the page read the stand-in token, and nothing else was there');
    const again = await engine.capture({ path: '/store.html', storage: { 'acme-token': FAKE }, data: async () => null });
    assert.ok(again.html.includes('seen:none'), 'the previous capture left nothing behind');
    const foreign = await engine.capture({ path: '/away-host', storage: { 'acme-token': FAKE }, data: async () => null });
    assert.equal(foreign.path, '/page.html', 'a server redirect to a listed host is followed');
    assert.ok(foreign.html.includes('token:none'), 'the stand-in token is not written into another host\'s document');
    const unlisted = createEngine(opts(mini.url + '/'));
    t.after(() => unlisted.close());
    await assert.rejects(unlisted.capture({ path: '/away-host', storage: { 'acme-token': FAKE }, data: async () => null }), (e) => e.code === 'NAVIGATION_BLOCKED');
  });

  await t.test('a script that opens a popup does not get a new page; the capture stays where it is', async (t) => {
    const engine = createEngine(opts(mini.url + '/'));
    t.after(() => engine.close());
    const doc = await engine.capture({ path: '/pop.html', data: async () => null, settle: 600 });
    assert.equal(doc.path, '/pop.html');
    assert.equal(engine.stats().active, 0);
  });

  await t.test('the one-call capture closes the engine it made', async () => {
    const doc = await capture(opts(mini.url + '/'), { path: '/page.html', data: async () => null });
    assert.equal(doc.path, '/page.html');
  });

  await t.test('a list of actions is replayed step by step: each step waits for the data it asked for, so the next one lands on what this one opened', async (t) => {
    const engine = createEngine(opts(mini.url + '/'));
    t.after(() => engine.close());
    // 宿主 300 毫秒后才答（数据请求只经宿主）；两下点击是一串一起交进来的
    const doc = await engine.capture({ path: '/chain.html', storage: storage('admin1'), data: async (call) => { if (!String(call.url).endsWith('/api/chain')) return null; await new Promise((r) => setTimeout(r, 300)); return { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }; }, actions: [{ kind: 'click', path: '0/0' }, { kind: 'click', path: '0/1' }] });
    assert.match(String(doc.bodyAttrs), /data-done="yes"/, 'the second click landed on the button the first click opened'); // 根元素上的属性不在正文里，单独给
  });

  // ---------- 宿主说留的页：冻着，只给同一个 key，到时间就关，新来的收页不等着它 ----------
  await t.test('a kept page is frozen: while it is kept its timers do not run and it makes no data calls; used again, it is the same page and it runs again', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { keepAliveMs: 10000 }));
    t.after(() => engine.close());
    const calls = [];
    const data = (call) => { calls.push(call.url); return { status: 200, headers: {}, body: '{}' }; };
    const a = await engine.open({ path: '/tick.html', data, key: 'alice' });
    await a.goto();
    await a.settle();
    const ticks1 = await a.page.evaluate(() => window.__ticks), calls1 = calls.length;
    assert.equal(await a.keep(), true);
    await new Promise((r) => setTimeout(r, 1000));
    const b = await engine.open({ path: '/tick.html', data, key: 'alice', again: true });
    assert.equal(b, a, 'the same page');
    const ticks2 = await b.page.evaluate(() => window.__ticks), calls2 = calls.length;
    assert.ok(ticks2 - ticks1 <= 3, 'its timer did not run while it was kept: ' + (ticks2 - ticks1) + ' ticks in a second (about 20 when it runs)');
    assert.ok(calls2 - calls1 <= 1, 'and it made no data calls: ' + (calls2 - calls1));
    await b.settle();
    assert.ok((await b.page.evaluate(() => window.__ticks)) - ticks2 >= 3, 'thawed, it runs again');
    assert.match((await b.snapshot()).html, /visits:0/, 'still the page as it was: not opened again');
  });

  await t.test('the page kept for one key is never given to another key: he gets a new page with nothing of the first in it', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { keepAliveMs: 10000 }));
    t.after(() => engine.close());
    const none = async () => null;
    const a = await engine.open({ path: '/store.html', storage: { 'acme-token': 'alice-stand-in' }, data: none, key: 'alice' });
    await a.goto();
    await a.settle();
    await a.snapshot();
    await a.keep();
    const his = await engine.capture({ path: '/store.html', storage: { 'acme-token': 'bob-stand-in' }, data: none, key: 'bob', again: true });
    assert.ok(his.html.includes('token:bob-stand-in seen:none'), 'a new page: his own stand-in token, and the marker her page wrote is not there: ' + his.html.slice(0, 200));
    assert.equal(engine.stats().reused, 0);
    assert.equal(engine.stats().kept, 1, 'hers is still kept');
    const back = await engine.open({ path: '/store.html', storage: { 'acme-token': 'alice-stand-in' }, data: none, key: 'alice', again: true });
    assert.equal(back, a, 'hers goes back to her');
    assert.match((await back.snapshot()).html, /token:alice-stand-in seen:none/);
  });

  await t.test('a kept page is closed when its time is up', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { keepAliveMs: 400 }));
    t.after(() => engine.close());
    const a = await engine.open({ path: '/page.html', data: async () => null, key: 'alice' });
    await a.goto();
    await a.settle();
    await a.keep();
    assert.equal(engine.stats().kept, 1);
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(a.page.isClosed(), true, 'closed');
    assert.deepEqual([engine.stats().kept, engine.stats().active], [0, 0]);
    const again = await engine.capture({ path: '/store.html', storage: {}, data: async () => null, key: 'alice', again: true });
    assert.match(again.html, /seen:none/, 'nothing of the page that was kept is left');
  });

  await t.test('a new capture never waits for a kept page: at the limit the kept page makes room', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { keepAliveMs: 10000, maxConcurrent: 1 }));
    t.after(() => engine.close());
    const a = await engine.open({ path: '/page.html', data: async () => null, key: 'alice' });
    await a.goto();
    await a.settle();
    await a.keep();
    const b = await engine.open({ path: '/page.html', data: async () => null });
    assert.equal(a.page.isClosed(), true, 'the kept page was closed to make room');
    assert.deepEqual([engine.stats().refused, engine.stats().active, engine.stats().kept], [0, 1, 0]);
  });

  // ---------- 留着的页还在冻的路上（keepWait，缺省关）：宿主刚放手说留、冻住那一步还没做完，同一个人的下一次收页就来了
  async function onItsWay(t, extra) { // 开一页、等它静止；宿主放手说留，冻住那一步握住不放；这时同一个人的下一次收页来了，过一会儿冻住那一步才做完
    const engine = createEngine(opts(mini.url + '/', Object.assign({ keepAliveMs: 10000 }, extra || {})));
    t.after(() => engine.close());
    const a = await engine.open({ path: '/page.html', data: async () => null, key: 'alice' });
    await a.goto();
    await a.settle();
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    const send = a.cdp.send.bind(a.cdp);
    a.cdp.send = async (method, params) => { if (method === 'Page.setWebLifecycleState' && params && params.state === 'frozen') await held; return send(method, params); }; // 冻住那一步晚一会儿才做
    const keeping = a.keep();
    const opening = engine.open({ path: '/page.html', data: async () => null, key: 'alice', again: true });
    await new Promise((r) => setTimeout(r, 150));
    letGo();
    const b = await opening;
    await keeping;
    return { engine, a, b };
  }

  await t.test('off (the default): his next capture does not find the page that is still on its way to being kept — a new page is opened, as before', async (t) => {
    const r = await onItsWay(t);
    assert.notEqual(r.b, r.a, 'a new page');
    assert.equal(r.b.reused, false);
  });

  await t.test('on: his next capture waits for that moment and gets the very page that was on its way to being kept — nothing is opened, and it is not opened on its path again', async (t) => {
    const r = await onItsWay(t, { keepWait: true });
    assert.equal(r.b, r.a, 'the same page');
    assert.equal(r.b.reused, true);
    assert.equal(r.b.at('/page.html'), true, 'still where it was: not opened again');
    assert.equal(r.engine.stats().opened, 1, 'nothing was opened');
    assert.equal(r.engine.stats().keptWait, 1, 'it waited once');
    assert.equal(await r.b.keep(), true, 'and it can be kept again');
  });

  await t.test('used again on another path, the kept page is opened there', async (t) => {
    const engine = createEngine(opts(mini.url + '/', { keepAliveMs: 10000 }));
    t.after(() => engine.close());
    const a = await engine.open({ path: '/page.html', data: async () => null, key: 'alice' });
    await a.goto();
    await a.settle();
    await a.keep();
    const b = await engine.open({ path: '/store.html', storage: { 'acme-token': 'again' }, data: async () => null, key: 'alice', again: true });
    assert.equal(b, a, 'the same page');
    assert.equal(b.at('/store.html'), false, 'not there yet');
    await b.goto();
    assert.equal(b.at('/store.html'), true);
    assert.equal((await b.snapshot()).path, '/store.html');
  });
});
