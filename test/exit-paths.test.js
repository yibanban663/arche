'use strict';
// v0.150 退出到直连（RBI_ENGINE_EXIT_PATHS / options.exitPaths）：镜像里的页面要去登录这类路径时不在镜像里打开——请求在拦截处
// 就取消了（页面留在原处，什么都没发给源站，表单提交也是），引擎请访客自己的浏览器直接打开站点的这个地址（exit 消息）。
// 与网关的按路径分流配合：这些路径不配进 rbi_paths，访客到了那里就是直连，登录状态落在访客自己的浏览器里。
// v0.151：访客一进来就在退出路径上的，握手处就答复——不认领会话、不占名额与实例、不建页面。
// v0.152 登录态交接（RBI_ENGINE_EXIT_HANDOFF / options.exitHandoff）：登录页本身留在隔离里（输账号密码、提交表单都在隔离浏览器里做），
// 页面要去登录后的路径时，引擎把这时会发给目标地址的 Cookie 和源站的本地存储登记成一张一次性票据，访客的浏览器来到
// “现在的路径?__rbi_handoff=票据”，网关在应答里把 Cookie 种到访客的浏览器上再跳转——访客落地时就是已登录状态，之后全是直连。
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
const { createMirror: createAdapterMirror } = require('../gateway/mirror'); // 宿主适配层：走它时访客的主机名由宿主的代理放在 X-RBI-Host 里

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
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const clientSource = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');

const css = 'html,body{margin:0;background:#fff}a.t,button{display:block;background:#c33;color:#fff;font:20px sans-serif}input{display:block;font:20px sans-serif}';
const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`;
const PAGES = {
  '/exit.html': page('<h1 id="exit">exit</h1><a id="in" class="t" href="/login?next=1" style="width:240px;height:60px">login</a>'
    + '<form id="f" action="/login" method="post"><input id="user" name="u" value=""><button id="go" type="submit" style="width:160px;height:60px">go</button></form>'),
  // 页面脚本自己跳去要退出的路径
  '/jump.html': page('<h1 id="jump">jump</h1><script>setTimeout(function () { location.href = "/admin/users"; }, 500);</script>'),
  '/safe.html': page('<h1 id="safe">safe</h1><a id="adm" class="t" href="/admin.html" style="width:240px;height:60px">admin page</a><a id="loginfoo" class="t" href="/loginfoo" style="width:240px;height:60px">loginfoo</a>'),
  // 下面这些是“要退出的路径”：镜像里的页面从来不去它们
  '/login': page('<h1 id="login">login</h1>'),
  '/admin/users': page('<h1 id="users">users</h1>'),
  // 相近但不在清单里的路径：照常在镜像里打开
  '/admin.html': page('<h1 id="adminpage">admin page</h1>'),
  '/loginfoo': page('<h1 id="loginfoo">loginfoo</h1>'),
  // v0.152 登录态交接：登录页在镜像里；登录后的页面（/app…）在“站点自己”那边，由用例的服务器照代理的分流直接应答。
  // 源站的 POST /do-login：账号密码对就下发会话 Cookie 再跳去 /app
  '/signin.html': page('<h1 id="signin">sign in</h1><form id="f" action="/do-login" method="post"><input id="user" name="u" value="" style="width:200px;height:30px;display:block">'
    + '<input id="pw" name="p" type="password" value="" style="width:200px;height:30px;display:block"><button id="go" type="submit" style="width:160px;height:60px">sign in</button></form>'),
  '/autosignin.html': page('<h1 id="autosignin">sign in</h1><form id="af" action="/do-login" method="post"><input id="au" name="u" value="alice"><input id="ap" name="p" value="secret"></form>'
    + '<script>setTimeout(function () { document.getElementById("af").submit(); }, 500);</script>'),
  // 表单直接提交到登录后的路径（源站应答登录后的页面本身）
  '/autosignin2.html': page('<h1 id="autosignin2">sign in</h1><form id="af2" action="/app/login" method="post"><input name="u" value="alice"><input name="p" value="secret"></form>'
    + '<script>setTimeout(function () { document.getElementById("af2").submit(); }, 500);</script>'),
  // 登录响应落在源站的另一个页面：它往本地存储里写了令牌再跳去登录后的页面
  '/autols.html': page('<h1 id="autols">sign in</h1><form id="afl" action="/do-login-ls" method="post"><input name="u" value="alice"><input name="p" value="secret"></form>'
    + '<script>setTimeout(function () { document.getElementById("afl").submit(); }, 500);</script>'),
  '/lsdone.html': page('<h1 id="lsdone">done</h1><script>setTimeout(function () { localStorage.setItem("token", "t-1"); localStorage.setItem("who", "alice"); location.replace("/app"); }, 300);</script>'),
  // 隔离浏览器按站点的主机名访问源站（走适配层的那条用例）：登录响应下发一个域 Cookie（Domain=example.test）和一个只属于主机的 Cookie
  '/autodomain.html': page('<h1 id="autodomain">sign in</h1><form id="afd" action="/do-login-domain" method="post"><input name="u" value="alice"><input name="p" value="secret"></form>'
    + '<script>setTimeout(function () { document.getElementById("afd").submit(); }, 500);</script>'),
  // v0.153 单页应用：登录成功后不改文档，只在前端切地址（pushState）到登录后的路径，并把令牌写进本地存储——没有主框架请求可拦
  '/spa.html': page('<h1 id="spa">sign in</h1><a id="go" class="t" href="/app" style="width:240px;height:60px">sign in</a>'
    + '<script>document.getElementById("go").addEventListener("click", function (e) { e.preventDefault(); localStorage.setItem("token", "t-spa"); history.pushState({}, "", "/app"); });</script>'),
  // 单页应用里先在前端切到另一个还在镜像里的页面，再切到登录后的页面：交接的请求要落在最近待着的那个路径上
  '/spa2.html': page('<h1 id="spa2">sign in</h1><a id="lobby" class="t" href="/lobby" style="width:240px;height:60px">lobby</a><a id="go2" class="t" href="/app" style="width:240px;height:60px">sign in</a>'
    + '<script>["lobby", "go2"].forEach(function (k) { document.getElementById(k).addEventListener("click", function (e) { e.preventDefault(); history.pushState({}, "", e.target.getAttribute("href")); }); });</script>'),
  // v0.154：像真的单页应用那样——登录后同一份文档换成登录后的视图（登录入口没有了），再把地址切到登录后的路径
  '/spa3.html': page('<h1 id="spa3">sign in</h1><a id="go" class="t" href="/app" style="width:240px;height:60px">sign in</a>'
    + '<script>document.getElementById("go").addEventListener("click", function (e) { e.preventDefault(); localStorage.setItem("token", "t-spa"); document.body.innerHTML = "<h1 id=signed>signed in</h1>"; history.pushState({}, "", "/app"); });</script>'),
  // 页面脚本自己过一会儿在前端切到登录后的路径——共看的订阅者应该一起走
  '/spajump.html': page('<h1 id="spajump">soon</h1><script>setTimeout(function () { history.pushState({}, "", "/app"); }, 500);</script>'),
};

test('v0.150: the engine cancels main-frame navigations to the exit paths and asks the visitor’s browser to open them instead', () => {
  assert.ok(serverSource.includes("const EXIT_PATHS = config.exitPaths;"), 'the list comes from the host');
  const hook = "try { if (EXIT_PATHS.length && r.isNavigationRequest() && r.frame() === page.mainFrame() && leaveMirror(r.url(), r.method())) { r.abort('aborted').catch(() => {}); return; } } catch (e) {}";
  assert.ok(serverSource.includes(hook), 'a main-frame request for an exit path is cancelled in the request interception — before anything is sent to the origin');
  const handler = serverSource.slice(serverSource.indexOf("page.on('request', (r) => {"), serverSource.indexOf("if (requestAllowed(r.url(), requestOrigins)) {", serverSource.indexOf("page.on('request', (r) => {")));
  assert.ok(handler.indexOf('leaveMirror(r.url(), r.method())') < handler.indexOf('api-docs blocked'), 'the exit check comes first');
  assert.ok(serverSource.includes("if (leaveMirror(parsed.href)) break; // v0.150 地址栏里填的就是要退出的路径：不在镜像里打开"), 'so it is for the address bar');
  assert.ok(serverSource.includes("if (leaveMirror(initialUrl)) {"), 'and for a visitor who arrives on an exit path in the first place');
  const leave = serverSource.slice(serverSource.indexOf('const leaveMirror = (href, method, why) => {'), serverSource.indexOf('\n  };', serverSource.indexOf('const leaveMirror = (href, method, why) => {')));
  assert.ok(leave.includes('if (!pathListed(u.pathname, EXIT_PATHS) || !navOrigins || !requestAllowed(u.href, navOrigins)) return false;'), 'only paths on the list that the session may open anyway');
  assert.ok(leave.includes("sendJson({ type: 'exit', url: mirrorSafeUrl(u.href, true) });"), 'the visitor is given the path only — never the origin’s host name');
  assert.ok(serverSource.includes("if (EXIT_PATHS.length && pathListed(u.pathname, EXIT_PATHS)) return null; // v0.150 要退出的路径不在镜像里打开，更不共用"), 'an exit path is never a shared page');
  // v0.151 访客一进来就在退出路径上：握手处就答复（不认领会话、不占名额与实例、不建页面）；续接的会话留给上面那道检查
  assert.ok(serverSource.includes("if (EXIT_PATHS.length && !hello.resume) {"), 'v0.151: decided at the handshake, never for a resumed session');
  const shake = serverSource.slice(serverSource.indexOf("socket.once('message', raw => {"), serverSource.indexOf("const scope = JSON.stringify("));
  assert.ok(shake.indexOf('entryExitPath(hello.path') > 0, 'the handshake looks at the path the visitor arrived on, before a session is claimed');
  assert.ok(shake.includes("socket.send(JSON.stringify({ type: 'exit', url: ex }));"), 'and answers with the exit itself');
  const fn = serverSource.slice(serverSource.indexOf('function entryExitPath('), serverSource.indexOf('function handleUpgrade('));
  for (const s of ["hp.startsWith('//')", "hp.includes('\\\\')", "hp.includes('://')", "hp === '/'", "pathListed(u.pathname, EXIT_PATHS)", "mirrorSafeUrl(u.href, true)"]) assert.ok(fn.includes(s), 'entryExitPath keeps the deep-link rules: ' + s);
  // 访客端：顶层窗口跳到站点的这个地址
  const handlerAt = clientSource.indexOf("if (j.type === 'exit') {");
  assert.ok(handlerAt > 0, 'the client knows the message');
  const clientHandler = clientSource.slice(handlerAt, clientSource.indexOf("if (j.type === 'nav-blocked') navProgressDone();", handlerAt));
  assert.ok(clientHandler.includes('const eu = new URL(String(j.url || \'/\'), location.href);'), 'the path is resolved against the public address the visitor came from');
  assert.ok(clientHandler.includes('if (eu.origin === location.origin && (window.top || window) !== null) (window.top || window).location.assign(eu.href);'), 'the top window leaves the mirror; another origin is refused');
});

async function host(t, opts = {}) {
  const state = { hits: [], posts: [], sid: '' }; // 源站收到的每一个请求（方法 + 路径）；登录提交（路径 + 表单内容）；下发过的会话编号
  const to127 = (hostname, options, cb) => { if (typeof options === 'function') cb = options; cb(null, '127.0.0.1', 4); }; // 服务端代取时的解析：站点的主机名也钉到本机
  const origin = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    state.hits.push(req.method + ' ' + req.url);
    if (req.method === 'POST' && (p === '/do-login' || p === '/do-login-ls' || p === '/app/login' || p === '/do-login-domain')) {
      // v0.152 登录：账号密码对就下发会话 Cookie（一个 HttpOnly、一个不是），再跳去登录后的页面
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        state.posts.push(p + ' ' + body);
        if (body !== 'u=alice&p=secret') { res.writeHead(302, { location: '/signin.html?bad=1' }); res.end(); return; }
        state.sid = 'sid-' + Date.now().toString(36);
        // 按主机名访问的站点下发域 Cookie：隔离浏览器是按 app.example.test 访问的，对得上
        const set = p === '/do-login-domain'
          ? { 'set-cookie': ['sid=' + state.sid + '; Domain=example.test; Path=/; HttpOnly; SameSite=Lax', 'who=alice; Path=/'] }
          : { 'set-cookie': ['sid=' + state.sid + '; Path=/; HttpOnly; SameSite=Lax', 'who=alice; Path=/'] };
        if (p === '/app/login') { res.writeHead(200, { ...set, 'content-type': 'text/html; charset=utf-8' }); res.end(page('<h1 id="app">app</h1>')); return; }
        res.writeHead(302, { ...set, location: p === '/do-login-ls' ? '/lsdone.html' : '/app' }); res.end();
      });
      return;
    }
    const html = PAGES[p];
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
  let mirror;
  if (opts.byName) {
    // 走适配层（gateway/mirror.js）：开关都是适配层的变量，建的时候读。隔离浏览器按站点的主机名访问源站，名字由宿主给的启动参数钉到 127.0.0.1；
    // 适配层不带浏览器路径——本机是 puppeteer-core，指给它
    const saved = { handoff: process.env.RBI_ENGINE_EXIT_HANDOFF, paths: process.env.RBI_ENGINE_EXIT_PATHS, pool: process.env.RBI_ENGINE_POOL };
    const put = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    process.env.RBI_ENGINE_EXIT_HANDOFF = '1'; process.env.RBI_ENGINE_EXIT_PATHS = '/app'; process.env.RBI_ENGINE_POOL = '0';
    const originalLaunch = puppeteer.launch;
    if (EXE) puppeteer.launch = (options) => originalLaunch({ ...(options || {}), executablePath: EXE });
    t.after(() => { puppeteer.launch = originalLaunch; });
    try {
      const site = 'http://' + opts.byName + ':' + origin.address().port + '/';
      mirror = createAdapterMirror({ defaultMode: 'dom', maxSessions: 8, sessionGraceMs: 60000, width: 800, height: 600, requestOrigins: [], chromiumSandbox: !NO_SANDBOX, presentation: 'embedded',
        resolveOrigin: () => site, sessionLaunchArgs: () => ['--host-resolver-rules=MAP ' + opts.byName + ' 127.0.0.1'], lookup: to127, requestOptions: () => ({}), onSessionFailure: () => {},
        logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
    } finally { put('RBI_ENGINE_EXIT_HANDOFF', saved.handoff); put('RBI_ENGINE_EXIT_PATHS', saved.paths); put('RBI_ENGINE_POOL', saved.pool); }
  } else {
    mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 8, readMemory: () => null, width: 800, height: 600,
      exitPaths: opts.exitPaths || ['/login', '/admin'], exitHandoff: opts.handoff === true, sharedPage: !!opts.sharedPage,
      chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  }
  // 照站点自己的代理按路径分流：要退出的路径由“站点”直接应答，不经镜像。v0.152：登录后的页面（/app…）也在这里直接应答，记下访客带来的 Cookie
  const direct = [];
  const directCookies = [];
  const server = http.createServer((req, res) => {
    if (/^\/(login|admin|app)([/?]|$)/.test(req.url)) {
      direct.push(req.url); directCookies.push(req.url.split('?')[0] + ' ' + String(req.headers.cookie || ''));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><html><body><h1 id="direct">direct</h1></body></html>'); return;
    }
    mirror.handleRequest(req, res);
  });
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
    let closedAt = 0;
    let closedCode = 0;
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
    ws.on('close', (code) => { closedAt = Date.now() - t0; closedCode = code; });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: o.path || '/exit.html', resume: o.resume })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000);
    const stop = () => { clearInterval(ping); try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'release' })); setTimeout(() => ws.terminate(), 200); return; } } catch (e) {} ws.terminate(); };
    // 握手处就答复的（v0.151：一进来就在退出路径上）没有 session 消息，第一条就是 exit
    next((m) => m.type === 'session' || m.type === 'error' || m.type === 'exit', 8000)
      .then((x) => resolve({ ws, type: x.m.type, code: x.m.code, next, inbox, all, t0, closedAfter: () => closedAt, closeCode: () => closedCode, resumeToken: () => { const s = all.find((y) => y.m.type === 'session'); return s ? s.m.token : null; }, snapshots: () => all.filter((x) => x.m.type === 'dom-snapshot').map((x) => x.m), locations: () => all.filter((x) => x.m.type === 'location').map((x) => String(x.m.url)), of: (type) => all.filter((x) => x.m.type === type), stop }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 160)).join('\n') + '\n--- origin was asked for ---\n' + state.hits.join(' | ');
  return { open, count, tail, state, mirror, base, direct, directCookies, lines };
}
const ready = async (a, ms = 30000) => { await a.next((m) => m.type === 'dom-snapshot', ms); await a.next((m) => m.type === 'sync-ready', ms); };
const idOf = (snap, id) => {
  const tag = new RegExp('<[a-z]+ [^>]*id="' + id + '"[^>]*>').exec(String(snap.html || ''));
  const m = tag && /data-xy-id="(\d+)"/.exec(tag[0]);
  return m ? Number(m[1]) : null;
};
// 照访客端点一下：x / y 是指针在访客端视口里的位置，ax / ay 是按下时元素矩形在访客端视口里的左上角（访客端每次都带，
// 引擎据此把指针平移到服务端页面的同一个元素内）。按下与抬起带同一组锚点——只给按下带的话，抬起落在别的元素上，点击不成立
const click = (a, id, x, y, ax = 0, ay = 0) => {
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'down', x, y, button: 'left', aid: id, ax, ay }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'up', x, y, button: 'left', aid: id, ax, ay }));
};
const exitsOf = (a) => a.of('exit').map((x) => String(x.m.url));

test('v0.150: clicking a link to an exit path does not open it in the mirror — the visitor is sent there directly and nothing reaches the origin', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const id = idOf(a.snapshots()[0], 'in');
  assert.ok(id > 0, 'the link is in the snapshot' + h.tail());
  click(a, id, 120, 110, 0, 80); // 链接在视口 y≈80–140
  const ex = await a.next((m) => m.type === 'exit', 8000).catch((e) => { throw new Error(e.message + h.tail() + '\n--- messages the viewer got after the click ---\n' + a.all.filter((x) => x.m.type !== 'dom-patches').slice(-12).map((x) => x.m.type + (x.m.url ? ' ' + x.m.url : '') + (x.m.msg ? ' ' + x.m.msg : '')).join(' | ')); });
  assert.equal(ex.m.url, '/login?next=1', 'the visitor’s browser is asked to open the link’s address' + h.tail());
  await sleep(1200);
  assert.equal(exitsOf(a).length, 1, 'once' + h.tail());
  assert.ok(!h.state.hits.some((x) => x.includes('/login')), 'the origin was never asked for the login page' + h.tail());
  assert.ok(!a.locations().some((u) => u.startsWith('/login')), 'the mirror did not navigate');
  assert.equal(a.snapshots().length, 1, 'the page in the mirror stays where it was');
  assert.equal(h.count('leaving the mirror for: /login?next=1 (GET cancelled)'), 1);
  a.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'Tab' })); // 镜像照旧可用
  a.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'Tab' }));
  await a.next((m) => m.type === 'focus-sync' || m.type === 'dom-patches' || m.type === 'dom-props', 8000);
  a.stop();
});

test('v0.150: submitting a form to an exit path is cancelled before it is sent', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  await ready(a);
  const id = idOf(a.snapshots()[0], 'go');
  assert.ok(id > 0, 'the button is in the snapshot' + h.tail());
  click(a, id, 80, 30);
  const ex = await a.next((m) => m.type === 'exit', 8000);
  assert.equal(ex.m.url, '/login', h.tail());
  await sleep(1000);
  assert.ok(!h.state.hits.some((x) => x.startsWith('POST')), 'no POST reached the origin: the form was never submitted from the mirror' + h.tail());
  assert.equal(h.count('(POST cancelled)'), 1);
  a.stop();
});

test('v0.150: a page script that jumps to an exit path, and a visitor who types one into the address bar, both end in a direct visit', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/jump.html' });
  assert.equal(a.type, 'session', h.tail());
  const ex = await a.next((m) => m.type === 'exit', 30000);
  assert.equal(ex.m.url, '/admin/users', 'the script’s redirect was caught' + h.tail());
  assert.ok(!h.state.hits.some((x) => x.includes('/admin/users')), 'the origin never saw that request' + h.tail());
  a.ws.send(JSON.stringify({ type: 'navigate', url: '/login?by=bar' }));
  const ex2 = await a.next((m) => m.type === 'exit', 8000);
  assert.equal(ex2.m.url, '/login?by=bar', 'so is the address bar' + h.tail());
  assert.equal(a.of('nav-blocked').length, 0, 'without a “navigation failed” on top of it');
  a.ws.send(JSON.stringify({ type: 'navigate', url: '/safe.html' }));
  await a.next((m) => m.type === 'location' && /safe\.html/.test(String(m.url)), 15000);
  assert.ok(h.state.hits.some((x) => x.includes('/safe.html')), 'other addresses still open in the mirror' + h.tail());
  a.stop();
});

test('v0.151: a visitor arriving on an exit path is answered at the handshake — no session is claimed, no page is built', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/login?next=2' });
  assert.equal(a.type, 'exit', 'the very first message back is the exit itself' + h.tail());
  assert.deepEqual(exitsOf(a), ['/login?next=2']);
  assert.ok(a.all[0].at < 2500, 'quickly: ' + a.all[0].at + ' ms');
  await sleep(2500);
  assert.equal(a.of('session').length, 0, 'no session was handed out for this visitor');
  assert.equal(a.snapshots().length, 0, 'no page was ever mirrored');
  assert.ok(!h.state.hits.some((x) => x.includes('/login')), 'the origin was never asked' + h.tail());
  assert.ok(a.closedAfter() > 0, 'and the connection is closed afterwards');
  assert.equal(h.mirror.stats().sessions, 0, 'no session was ever opened' + h.tail());
  assert.equal(h.mirror.stats().livePages, 0, 'nothing is left behind' + h.tail());
  assert.equal(h.count('(at the handshake)'), 1);
  // 相近的路径不算：照常拿到会话
  const b = await h.open({ path: '/loginfoo' });
  assert.equal(b.type, 'session', 'a path that merely looks similar still gets a session' + h.tail());
  assert.equal(exitsOf(b).length, 0);
  b.stop(); a.stop();
});

test('v0.150: paths that merely look similar are not exit paths', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open({ path: '/safe.html' });
  await ready(a);
  click(a, idOf(a.snapshots()[0], 'adm'), 120, 110, 0, 80);
  await a.next((m) => m.type === 'location' && /admin\.html/.test(String(m.url)), 15000).catch((e) => { throw new Error(e.message + h.tail()); });
  await a.next((m) => m.type === 'dom-snapshot' && /adminpage/.test(String(m.html)), 15000).catch((e) => { throw new Error(e.message + h.tail()); }); // 导航后的新快照（sync-ready 只在建会话时发一次）
  await sleep(800);
  assert.equal(exitsOf(a).length, 0, '/admin covers /admin and /admin/x, not /admin.html' + h.tail());
  a.stop();
  const b = await h.open({ path: '/safe.html' });
  await ready(b);
  click(b, idOf(b.snapshots()[0], 'loginfoo'), 120, 170, 0, 140);
  await b.next((m) => m.type === 'location' && /loginfoo/.test(String(m.url)), 15000).catch((e) => { throw new Error(e.message + h.tail()); });
  await b.next((m) => m.type === 'dom-snapshot' && /id="loginfoo"/.test(String(m.html)), 15000).catch((e) => { throw new Error(e.message + h.tail()); });
  await sleep(800);
  assert.equal(exitsOf(b).length, 0, 'nor /loginfoo' + h.tail());
  assert.ok(h.state.hits.some((x) => x.includes('/admin.html')) && h.state.hits.some((x) => x.includes('/loginfoo')), 'both opened in the mirror' + h.tail());
  b.stop();
});

test('v0.150: viewers of a shared page are all sent on when the page itself heads for an exit path', { timeout: 120000 }, async (t) => {
  const h = await host(t, { sharedPage: true });
  if (!h) return;
  const [a, b] = await Promise.all([h.open({ path: '/jump.html' }), h.open({ path: '/jump.html' })]);
  const [ea, eb] = await Promise.all([a.next((m) => m.type === 'exit', 30000), b.next((m) => m.type === 'exit', 30000)]);
  assert.equal(ea.m.url, '/admin/users'); assert.equal(eb.m.url, '/admin/users');
  assert.equal(h.count('[shared] page opened'), 1, 'one shared page' + h.tail());
  assert.ok(!h.state.hits.some((x) => x.includes('/admin/users')), 'the origin never saw that request' + h.tail());
  a.stop(); b.stop();
});

test('v0.150: a real visitor page — clicking the login link takes the top window out of the mirror to the site itself', { timeout: 150000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 700 });
  await page.goto(h.base + '/exit.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('in')); }), '镜像里出现登录链接', 40000);
  await sleep(600);
  const at = await page.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById('in').getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  });
  const tClick = Date.now();
  await page.mouse.move(at.x, at.y);
  await page.mouse.down(); await sleep(150); await page.mouse.up();
  // 顶层窗口离开镜像：到了“站点自己”（这里由用例的服务器照代理的分流直接应答）
  let shown = null;
  try { shown = await waitFor(() => page.evaluate(() => (location.pathname.startsWith('/login') && !!document.getElementById('direct')) ? { url: location.pathname + location.search, direct: true } : false), '顶层窗口到达登录页', 20000, 100); }
  catch (e) { throw new Error(e.message + h.tail()); }
  assert.deepEqual(shown, { url: '/login?next=1', direct: true }, 'the visitor’s own browser opened the login address on the site');
  assert.deepEqual(h.direct, ['/login?next=1'], 'exactly one such navigation');
  assert.ok(!h.state.hits.some((x) => x.includes('/login')), 'and the mirror still never asked the origin for it' + h.tail());
  assert.equal(h.count('leaving the mirror for: /login?next=1 (GET cancelled)'), 1);
  t.diagnostic('real visitor page: click → out of the mirror in ' + (Date.now() - tClick) + ' ms');
  await page.close().catch(() => {});
});

// ─── v0.152 登录态交接 ───
// host(t, { handoff: true, exitPaths: ['/app'] })：退出清单是登录后的页面；登录页在镜像里，登录（输账号密码、提交表单）在隔离浏览器里做。
// 交接开着时引擎请访客的浏览器打开“现在的路径?__rbi_handoff=票据”；这个请求经“站点自己的代理”回到引擎，引擎种下 Cookie 再跳转
const TICKETED = (p) => new RegExp('^' + p.replace(/[.]/g, '\\.') + '\\?__rbi_handoff=[a-f0-9]{48}$');
const lastMessages = (a) => '\n--- messages the viewer got ---\n' + a.all.filter((x) => x.m.type !== 'dom-patches').slice(-12).map((x) => x.m.type + (x.m.url ? ' ' + x.m.url : '') + (x.m.code ? ' ' + x.m.code : '')).join(' | ');
// 访客的浏览器照引擎说的去做：取这个地址，不跟着跳（看应答本身）
const fetchRaw = (url, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request(url, { method: 'GET', headers }, (res) => { let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s })); });
  req.on('error', reject); req.end();
});
const cookiePair = (res, name) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '='));
// 浏览器发 Cookie 的先后不定（同一次应答种下的几个，创建时间相同，顺序不保证）：站点这边记下的“路径 + Cookie 头”按名字收成对象再比
const jarOf = (entry) => { const i = entry.indexOf(' '); return cookieJar(entry.slice(i + 1)); };
const cookieJar = (header) => Object.fromEntries(String(header || '').split(';').map((p) => p.trim()).filter(Boolean)
  .map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i), p.slice(i + 1)] : null; }).filter(Boolean));

test('v0.152: the login happens in the isolated browser; leaving for the signed-in page carries the session over to the visitor’s browser', { timeout: 120000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/autosignin.html' });
  assert.equal(a.type, 'session', h.tail());
  const ex = await a.next((m) => m.type === 'exit', 30000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.deepEqual(h.state.posts, ['/do-login u=alice&p=secret'], 'the form was submitted by the isolated browser' + h.tail());
  assert.match(String(ex.m.url), TICKETED('/autosignin.html'), 'the visitor is asked to open the page they are on, with a one-time ticket' + h.tail());
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the mirror never loaded the signed-in page' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (GET cancelled; login state handed over: 2 cookies)'), 1, h.tail());
  // 访客的浏览器照做：这个请求经“站点自己的代理”回到引擎
  const r = await fetchRaw(h.base + ex.m.url, { 'user-agent': 'visitor' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, '/app', 'on to the signed-in page');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual((r.headers['set-cookie'] || []).slice().sort(), ['sid=' + h.state.sid + '; Path=/; HttpOnly; SameSite=Lax', 'who=alice; Path=/'].slice().sort(),
    'the very cookies the site handed out in the isolated browser, flags intact, now scoped to the visitor’s host');
  // 带着 Cookie 去登录后的页面：站点直接应答，认得这位访客
  const page2 = await fetchRaw(h.base + '/app', { cookie: 'sid=' + h.state.sid + '; who=alice' });
  assert.equal(page2.status, 200);
  assert.ok(page2.body.includes('id="direct"'), 'served by the site itself, not by the mirror');
  assert.deepEqual(h.directCookies, ['/app sid=' + h.state.sid + '; who=alice'], 'the site saw the visitor arrive with the session' + h.tail());
  assert.equal(h.count('login state handed over (2 cookies) → /app'), 1);
  // 同一张票据再用一次不行；乱填的也不行——都不给东西，只送回站点首页
  const again = await fetchRaw(h.base + ex.m.url);
  assert.equal(again.status, 302); assert.equal(again.headers.location, '/'); assert.equal(again.headers['set-cookie'], undefined, 'a ticket works once');
  const bogus = await fetchRaw(h.base + '/autosignin.html?__rbi_handoff=' + '0'.repeat(48));
  assert.equal(bogus.status, 302); assert.equal(bogus.headers.location, '/'); assert.equal(bogus.headers['set-cookie'], undefined, 'an unknown ticket gives nothing away');
  assert.equal(h.count('login state handed over ('), 1, 'only the one real handover was logged');
  a.stop();
});

test('v0.152: with the handoff switched off nothing changes — the visitor is sent to the signed-in page without any login state', { timeout: 120000 }, async (t) => {
  const h = await host(t, { exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/autosignin.html' });
  const ex = await a.next((m) => m.type === 'exit', 30000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.equal(ex.m.url, '/app', 'the address only, no ticket' + h.tail());
  assert.deepEqual(h.state.posts, ['/do-login u=alice&p=secret']);
  const r = await fetchRaw(h.base + '/app');
  assert.equal(r.status, 200);
  assert.deepEqual(h.directCookies, ['/app '], 'the site saw the visitor with no cookie at all' + h.tail());
  assert.equal(h.count('login state handed over'), 0);
  a.stop();
});

test('v0.152: a form that submits straight to a signed-in page is not cancelled — it is the login itself; the handoff follows once that page is there', { timeout: 120000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/autosignin2.html' });
  const ex = await a.next((m) => m.type === 'exit', 30000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.deepEqual(h.state.posts, ['/app/login u=alice&p=secret'], 'the form reached the site from the isolated browser — it was not cancelled' + h.tail());
  assert.match(String(ex.m.url), TICKETED('/autosignin2.html'));
  assert.equal(h.count('leaving the mirror for: /app/login (form submitted; login state handed over: 2 cookies)'), 1, h.tail());
  const r = await fetchRaw(h.base + ex.m.url);
  assert.equal(r.status, 302); assert.equal(r.headers.location, '/app/login');
  assert.equal(cookiePair(r, 'sid'), 'sid=' + h.state.sid);
  a.stop();
});

test('v0.152: what the site kept in local storage during the login is carried over too', { timeout: 150000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/autols.html' });
  const ex = await a.next((m) => m.type === 'exit', 30000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.deepEqual(h.state.posts, ['/do-login-ls u=alice&p=secret']);
  assert.match(String(ex.m.url), TICKETED('/lsdone.html'), 'the request lands on the page the visitor is on, which is still mirrored' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (GET cancelled; login state handed over: 2 cookies, 2 local storage items)'), 1, h.tail());
  // 真访客页照做：先落一个同源页面把本地存储写进去，再跳转
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.goto(h.base + ex.m.url, { waitUntil: 'domcontentloaded' });
  let shown = null;
  try { shown = await waitFor(() => vp.evaluate(() => (location.pathname === '/app' && !!document.getElementById('direct')) ? { token: localStorage.getItem('token'), who: localStorage.getItem('who') } : false), '顶层窗口带着本地存储到达登录后的页面', 20000, 100); }
  catch (e) { throw new Error(e.message + h.tail()); }
  assert.deepEqual(shown, { token: 't-1', who: 'alice' }, 'the items the site stored in the isolated browser are now in the visitor’s own browser');
  assert.deepEqual(h.directCookies.map(jarOf), [{ sid: h.state.sid, who: 'alice' }], 'with the session cookie too' + JSON.stringify(h.directCookies));
  a.stop();
});

test('v0.152: a real visitor page — typing the credentials into the mirrored login page and submitting lands the visitor on the site itself, signed in', { timeout: 150000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 1000, height: 700 });
  await vp.goto(h.base + '/signin.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('user') && d.getElementById('go')); }), '镜像里出现登录表单', 40000);
  await sleep(800);
  const center = (id) => vp.evaluate((id) => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById(id).getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  }, id);
  const u = await center('user'); await vp.mouse.click(u.x, u.y); await vp.keyboard.type('alice', { delay: 25 });
  const p = await center('pw'); await vp.mouse.click(p.x, p.y); await vp.keyboard.type('secret', { delay: 25 });
  await sleep(600); // 等输入同步到隔离浏览器
  const tClick = Date.now();
  const b = await center('go'); await vp.mouse.move(b.x, b.y); await vp.mouse.down(); await sleep(150); await vp.mouse.up();
  // 顶层窗口离开镜像，落在“站点自己”那边，带着会话
  let shown = null;
  try { shown = await waitFor(() => vp.evaluate(() => (location.pathname === '/app' && !!document.getElementById('direct')) ? { cookie: document.cookie } : false), '顶层窗口到达登录后的页面', 30000, 100); }
  catch (e) { throw new Error(e.message + h.tail() + '\n--- logins the site saw ---\n' + JSON.stringify(h.state.posts)); }
  assert.deepEqual(shown, { cookie: 'who=alice' }, 'on the site itself; the session cookie is HttpOnly, so the page sees only the other one');
  assert.deepEqual(h.state.posts, ['/do-login u=alice&p=secret'], 'the credentials reached the site once, from the isolated browser' + h.tail());
  // 站点这边记下的 Cookie 头按名字收好再比（浏览器发 Cookie 的先后不定）
  assert.deepEqual(h.directCookies.map(jarOf), [{ sid: h.state.sid, who: 'alice' }], 'the site itself saw the visitor arrive with the session' + h.tail());
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the mirror never loaded the signed-in page' + h.tail());
  t.diagnostic('real visitor page: submit → out of the mirror in ' + (Date.now() - tClick) + ' ms');
  await vp.close().catch(() => {});
});

// ─── v0.153 单页应用：页面内切到登录后的路径 ───
// 没有主框架请求可拦：登录是接口调用，登录后页面只在前端切地址（pushState）。引擎盯着页面内的地址切换，切到退出清单里的路径同样离开 / 交接
test('v0.153: a single-page app that signs in and then switches address in place (pushState) is handed over too — there is no page request to intercept', { timeout: 120000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/spa.html' });
  assert.equal(a.type, 'session', h.tail());
  await ready(a);
  const id = idOf(a.snapshots()[0], 'go');
  assert.ok(id > 0, 'the link is in the snapshot' + h.tail());
  click(a, id, 120, 110, 0, 80);
  const ex = await a.next((m) => m.type === 'exit', 8000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.match(String(ex.m.url), TICKETED('/spa.html'), 'the visitor is asked to open the page they are on, with a one-time ticket' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (in-page navigation; login state handed over: 0 cookies, 1 local storage item)'), 1, h.tail());
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the mirror never loaded the signed-in page' + h.tail());
  // v0.154 交接出去之后会话就结束了：连接是服务端收掉的（不是访客断线后的保留），旧令牌再也认领不回来；票据在会话收掉之后照常能兑
  const token = a.resumeToken();
  await waitFor(async () => a.closedAfter() > 0, '服务端收掉交接出去的会话', 8000);
  assert.equal(a.closeCode(), 1000, 'closed by the gateway on purpose, not dropped' + h.tail());
  const r = await fetchRaw(h.base + ex.m.url);
  assert.equal(r.status, 200, 'there is local storage to carry: a same-origin page that writes it, then leaves');
  assert.ok(r.body.includes('"s":{"token":"t-spa"}') && r.body.includes('<meta http-equiv="refresh" content="0;url=/app">'), 'the item the app stored goes along, and the page goes on to the signed-in address' + r.body.slice(0, 400));
  assert.equal(h.count('login state handed over (0 cookies) → /app'), 1, h.tail());
  const again = await h.open({ path: '/spa.html', resume: token });
  assert.deepEqual({ type: again.type, code: again.code }, { type: 'error', code: 'SESSION_EXPIRED' }, 'the session that was handed over cannot be claimed back with its old token' + h.tail() + lastMessages(again));
  await waitFor(async () => h.count('[sess  ] close') >= 1, '交接出去的会话收尾', 10000); // 收尾（关页面、注销登记）是异步的，等它记下这一行
  assert.equal(h.count('revived in'), 0, 'nothing was revived' + h.tail());
  a.stop();
});

test('v0.153: with the handoff switched off an in-page switch to an exit path is a plain exit, the address only', { timeout: 120000 }, async (t) => {
  const h = await host(t, { exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/spa.html' });
  await ready(a);
  click(a, idOf(a.snapshots()[0], 'go'), 120, 110, 0, 80);
  const ex = await a.next((m) => m.type === 'exit', 8000);
  assert.equal(ex.m.url, '/app', h.tail());
  assert.equal(h.count('leaving the mirror for: /app (in-page navigation)'), 1, h.tail());
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the origin never saw that request' + h.tail());
  assert.equal(h.count('login state handed over'), 0);
  a.stop();
});

test('v0.153: viewers of a shared page are all sent on when the page itself switches address in place to an exit path', { timeout: 120000 }, async (t) => {
  const h = await host(t, { sharedPage: true, exitPaths: ['/app'] });
  if (!h) return;
  const [a, b] = await Promise.all([h.open({ path: '/spajump.html' }), h.open({ path: '/spajump.html' })]);
  const [ea, eb] = await Promise.all([a.next((m) => m.type === 'exit', 30000), b.next((m) => m.type === 'exit', 30000)]);
  assert.equal(ea.m.url, '/app'); assert.equal(eb.m.url, '/app');
  assert.equal(h.count('[shared] page opened'), 1, 'one shared page' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (in-page navigation)'), 1, h.tail());
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the origin never saw that request' + h.tail());
  a.stop(); b.stop();
});

test('v0.153: in a single-page app the handoff request lands on the address the visitor was last on', { timeout: 120000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  const a = await h.open({ path: '/spa2.html' });
  await ready(a);
  click(a, idOf(a.snapshots()[0], 'lobby'), 120, 110, 0, 80);
  await a.next((m) => m.type === 'location' && String(m.url).startsWith('/lobby'), 8000);
  await sleep(300); // 等引擎把这处地址记下
  click(a, idOf(a.snapshots()[0], 'go2'), 120, 170, 0, 140);
  const ex = await a.next((m) => m.type === 'exit', 8000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.match(String(ex.m.url), TICKETED('/lobby'), 'the last address the app switched to that is not an exit path — that is where the request can still reach the gateway' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (in-page navigation; login state handed over: 0 cookies)'), 1, h.tail());
  a.stop();
});

test('v0.153: a real visitor page — signing in inside a single-page app lands the visitor on the site itself with what the app stored', { timeout: 150000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 1000, height: 700 });
  await vp.goto(h.base + '/spa.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('go')); }), '镜像里出现登录入口', 40000);
  await sleep(800);
  const at = await vp.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById('go').getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  });
  const tClick = Date.now();
  await vp.mouse.move(at.x, at.y);
  await vp.mouse.down(); await sleep(150); await vp.mouse.up();
  // 顶层窗口离开镜像，落在“站点自己”那边；应用写进本地存储的令牌也在
  let shown = null;
  try { shown = await waitFor(() => vp.evaluate(() => (location.pathname === '/app' && !!document.getElementById('direct')) ? { token: localStorage.getItem('token'), cookie: document.cookie } : false), '顶层窗口带着应用存的东西到达登录后的页面', 30000, 100); }
  catch (e) { throw new Error(e.message + h.tail()); }
  assert.deepEqual(shown, { token: 't-spa', cookie: '' }, 'on the site itself with the item the app stored; this app keeps no cookie');
  assert.deepEqual(h.directCookies.map(jarOf), [{}], 'the site saw the visitor arrive once, with no cookie — the token is in local storage' + JSON.stringify(h.directCookies));
  assert.ok(!h.state.hits.some((x) => x.startsWith('GET /app')), 'the mirror never loaded the signed-in page' + h.tail());
  assert.equal(h.count('leaving the mirror for: /app (in-page navigation; login state handed over: 0 cookies, 1 local storage item)'), 1, h.tail());
  t.diagnostic('real visitor page: in-page switch → out of the mirror in ' + (Date.now() - tClick) + ' ms');
  await vp.close().catch(() => {});
});

// v0.154 交接出去之后会话就结束了。此前它照旧进断线保留期：访客一分钟内再打开登录页，客户端带着还存着的令牌把它认领回来，
// 镜像里显示的是隔离浏览器里那张登录后的页面（公司一个单页应用上实测：再打开 /login，地址栏变成 /projects，镜像里是业务页、没有登录框）
test('v0.154: a real visitor page — after the handoff the session is over; opening the entry again gives the login page again, not the signed-in view left behind', { timeout: 180000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 1000, height: 700 });
  const inMirror = () => vp.evaluate(() => { const f = document.querySelector('#mirrorFrame'); const d = f && f.contentDocument; return d ? { path: location.pathname, login: !!d.getElementById('go'), signed: !!d.getElementById('signed'), onSite: !!document.getElementById('direct') } : null; });
  await vp.goto(h.base + '/spa3.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('go')); }), '镜像里出现登录入口', 40000);
  await sleep(800);
  const at = await vp.evaluate(() => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById('go').getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  });
  await vp.mouse.move(at.x, at.y);
  await vp.mouse.down(); await sleep(150); await vp.mouse.up();
  await waitFor(() => vp.evaluate(() => location.pathname === '/app' && !!document.getElementById('direct')), '顶层窗口到达登录后的页面', 30000, 100);
  await sleep(2500); // 等引擎把交接出去的那个会话收掉
  // 再打开入口：是一个新的会话，登录入口又在；不是把上一回那张登录后的页面认领回来
  await vp.goto(h.base + '/spa3.html', { waitUntil: 'domcontentloaded' });
  await waitFor(async () => { const s = await inMirror(); return !!(s && (s.login || s.signed)); }, '镜像里出现页面', 40000);
  await sleep(1500);
  const again = await inMirror();
  assert.deepEqual(again, { path: '/spa3.html', login: true, signed: false, onSite: false }, 'the login page again, at its own address' + h.tail());
  assert.equal(h.count('login state handed over (0 cookies) → /app'), 1, 'the ticket was redeemed once; the second visit is a new session' + h.tail());
  assert.equal(h.count('revived in'), 0, 'the handed-over session was not revived' + h.tail());
  await waitFor(async () => h.count('[sess  ] close') >= 1, '交接出去的会话收尾', 10000);
  await vp.close().catch(() => {});
});

// 粘贴（密码管理器）是最常见的输入方式之一：访客这边的输入框里是真粘贴（值变了、input 事件跟着来），镜像照“值同步”把它带进隔离浏览器。
// 测试站用 127.0.0.1：这是安全上下文，无头浏览器里剪贴板接口才可用（HTTP 的 IP 入口上这个接口不存在，量不了）
test('v0.154: a real paste into the mirrored login page — what was pasted reaches the isolated browser, and the login goes through', { timeout: 150000 }, async (t) => {
  const h = await host(t, { handoff: true, exitPaths: ['/app'] });
  if (!h) return;
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: VISITOR_ARGS }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  t.after(async () => { await browser.close().catch(() => {}); });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 1000, height: 700 });
  let granted = true;
  try { await browser.defaultBrowserContext().overridePermissions(h.base, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']); }
  catch (e) { granted = false; }
  const center = (id) => vp.evaluate((id) => {
    const f = document.querySelector('#mirrorFrame'); const fr = f.getBoundingClientRect(); const w = f.contentWindow;
    const r = f.contentDocument.getElementById(id).getBoundingClientRect();
    return { x: fr.left + (r.left + r.width / 2) * (fr.width / w.innerWidth), y: fr.top + (r.top + r.height / 2) * (fr.height / w.innerHeight) };
  }, id);
  await vp.goto(h.base + '/signin.html', { waitUntil: 'domcontentloaded' });
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('user') && d.getElementById('pw') && d.getElementById('go')); }), '镜像里出现登录表单', 40000);
  await sleep(800);
  let c = await center('user'); await vp.mouse.click(c.x, c.y);
  let wrote = false;
  try { await vp.evaluate(() => navigator.clipboard.writeText('alice')); wrote = true; } catch (e) {}
  if (!granted || !wrote) { t.skip('这台机器上给不了剪贴板权限，量不了真粘贴'); await vp.close().catch(() => {}); return; }
  const tPaste = Date.now();
  await vp.keyboard.down('Control'); await vp.keyboard.press('V'); await vp.keyboard.up('Control');
  c = await center('pw'); await vp.mouse.click(c.x, c.y);
  await vp.evaluate(() => navigator.clipboard.writeText('secret'));
  await vp.keyboard.down('Control'); await vp.keyboard.press('V'); await vp.keyboard.up('Control');
  await waitFor(() => vp.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return d.getElementById('user').value === 'alice' && d.getElementById('pw').value === 'secret'; }), '粘贴的内容进了隔离浏览器', 8000);
  const tPasted = Date.now() - tPaste;
  c = await center('go'); await vp.mouse.move(c.x, c.y); await vp.mouse.down(); await sleep(150); await vp.mouse.up();
  await waitFor(() => vp.evaluate(() => location.pathname === '/app' && !!document.getElementById('direct')), '顶层窗口到达登录后的页面', 30000, 100);
  assert.deepEqual(h.state.posts, ['/do-login u=alice&p=secret'], 'what was pasted is what the isolated browser sent' + h.tail());
  t.diagnostic('real visitor page: two pastes reached the isolated browser in ' + tPasted + ' ms');
  await vp.close().catch(() => {});
});

// 走适配层。宿主的代理把请求转给网关时 Host 换成网关自己的地址，访客进来的主机名放在 X-RBI-Host 里；隔离浏览器按站点的主机名访问源站。
// 站点下发一个域 Cookie：按请求自己的 Host 去算作用域，它会被当成别的站点的 Cookie 丢掉
test('v0.152: behind the host’s proxy — the visitor’s host name arrives in X-RBI-Host while the request’s own Host is the gateway’s address; a domain cookie keeps its domain', { timeout: 150000 }, async (t) => {
  const h = await host(t, { byName: 'app.example.test' });
  if (!h) return;
  const a = await h.open({ path: '/autodomain.html' });
  assert.equal(a.type, 'session', h.tail());
  const ex = await a.next((m) => m.type === 'exit', 30000).catch((e) => { throw new Error(e.message + h.tail() + lastMessages(a)); });
  assert.deepEqual(h.state.posts, ['/do-login-domain u=alice&p=secret'], 'the form was submitted by the isolated browser, which reached the site by its host name' + h.tail());
  assert.match(String(ex.m.url), TICKETED('/autodomain.html'), h.tail());
  assert.equal(h.count('leaving the mirror for: /app (GET cancelled; login state handed over: 2 cookies)'), 1, h.tail());
  // 照宿主的代理转过来的样子：Host 是网关自己的地址，访客进来的主机名在 X-RBI-Host 里；浏览器导航带来的请求头
  const nav = { host: 'rbi-gateway:8088', 'x-rbi-host': 'app.example.test', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'user-agent': 'visitor' };
  const r = await fetchRaw(h.base + ex.m.url, nav);
  assert.equal(r.status, 302, JSON.stringify(r.headers) + h.tail());
  assert.equal(r.headers.location, '/app', 'on to the signed-in page');
  assert.deepEqual((r.headers['set-cookie'] || []).slice().sort(), ['sid=' + h.state.sid + '; Path=/; Domain=example.test; HttpOnly; SameSite=Lax', 'who=alice; Path=/'].slice().sort(),
    'the domain cookie keeps its domain — it is valid for the host the visitor came from; the host-only one becomes the visitor’s' + h.tail());
  assert.equal(h.count('login state handed over (2 cookies) → /app'), 1, h.tail());
  a.stop();
});

test('v0.152: the login state is handed over on leaving — the wiring', () => {
  const gatewaySource = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'mirror.js'), 'utf8');
  const optionsSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'options.js'), 'utf8');
  const handoffSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'exit-handoff.js'), 'utf8');
  assert.ok(handoffSource.includes("const data = JSON.stringify({ s: payload.storage || {} }).replace(/</g, '\\\\u003c')") && handoffSource.includes("'<meta http-equiv=\"refresh\" content=\"0;url=' + dest.replace(/&/g, '&amp;').replace(/\"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '\"></head>"), 'the page writes the storage and leaves by a refresh that does not need the script, the address escaped in the attribute');
  assert.ok(gatewaySource.includes("exitHandoff: envInt('RBI_ENGINE_EXIT_HANDOFF', 0, 0, 1) === 1,"), 'the host’s variable is RBI_ENGINE_EXIT_HANDOFF');
  assert.ok(optionsSource.includes("const exitHandoff = options.exitHandoff !== undefined ? options.exitHandoff : process.env.XY_EXIT_HANDOFF === '1';"), 'off unless switched on');
  assert.ok(serverSource.includes("const EXIT_HANDOFF = config.exitHandoff === true && EXIT_PATHS.length > 0;"), 'it takes exit paths to mean anything');
  assert.ok(serverSource.includes("const handoffs = EXIT_HANDOFF ? createHandoff() : null;"), 'one ticket store per engine');
  const leave = serverSource.slice(serverSource.indexOf('const leaveMirror = (href, method, why) => {'), serverSource.indexOf('\n  };', serverSource.indexOf('const leaveMirror = (href, method, why) => {')));
  assert.ok(leave.includes('if (handoffs && page && !sharedHost) {'), 'in a session of a visitor’s own, on a page: hand over — never from a shared page, which holds no visitor’s state');
  assert.ok(leave.includes("      if (method && method !== 'GET') return false;"), 'a form submission is not cancelled');
  assert.ok(serverSource.includes("if (pathListed(cu.pathname, EXIT_PATHS)) handoffAndLeave(cu, 'form submitted'); else rbiPath = mirrorSafeUrl(cu.href, false);"),
    'the signed-in page that the submission produced is what triggers the handoff then; any other page is remembered as the place the handoff request lands on');
  // v0.153 单页应用：页面内切地址（pushState / replaceState）没有请求可拦——盯着页面自己的地址切换事件
  assert.ok(serverSource.includes("cdp.on('Page.navigatedWithinDocument', inPage);"), 'in-page address switches are watched over the page’s own session');
  assert.ok(serverSource.includes("if (dead || !page || !ev || ev.frameId !== mainFrameId || (iu.protocol !== 'http:' && iu.protocol !== 'https:')) return;"), 'only the main frame’s own, and only http(s)');
  assert.ok(serverSource.includes("if (!leaveMirror(iu.href, 'GET', 'in-page navigation') && handoffs && !sharedHost) rbiPath = mirrorSafeUrl(iu.href, false);"), 'one that lands on an exit path counts as heading for the signed-in pages; any other is remembered as the place the handoff request lands on');
  const give = serverSource.slice(serverSource.indexOf('const handoffAndLeave = async (u, why) => {'), serverSource.indexOf('\n  };', serverSource.indexOf('const handoffAndLeave = async (u, why) => {')));
  assert.ok(give.includes('if (handoffBusy || dead || !page || !handoffs) return;'), 'once per session');
  assert.ok(serverSource.includes("try { const got = cdp ? await withTimeout(cdp.send('Network.getCookies', { urls: [u.href] }), 3000, 'handoff-cookies') : null; cookies = got && Array.isArray(got.cookies) ? got.cookies : []; }"),
    'the cookies that would be sent to the signed-in address — those and no others, read over the page’s own session so it works with whatever page object the host hands over');
  assert.ok(give.includes("if (dead || ws.readyState !== 1) return;"), 'nobody left to hand over to: no ticket is registered');
  assert.ok(give.includes("sendJson({ type: 'exit', url: handoffQuery(rbiPath || '/', ticket) });"), 'the visitor is asked to open a page of the site that is still mirrored, with the ticket — never the origin’s host name');
  assert.ok(give.includes("'; login state handed over: ' + cookies.length + ' cookie'") && !/c\.value|JSON\.stringify\(cookies|JSON\.stringify\(storage/.test(give), 'only counts are logged, never a cookie or a stored item');
  // 访客进来的主机名：宿主的代理把 Host 换成了网关自己的地址，访客的主机名在 X-RBI-Host 里——适配层取出来交给引擎，引擎不自己去看请求的 Host
  assert.ok(gatewaySource.includes("const given = req.headers['x-rbi-host']; return typeof given === 'string' && given ? given : req.headers.host;"), 'the adapter takes the host name the host’s proxy injected, falling back to the request’s own Host');
  assert.ok(gatewaySource.includes('resolveOrigin, requestOptions, sessionLaunchArgs, sessionRequestOrigins, onSessionFailure,\n    visitorHost,'), 'and hands it to the engine');
  assert.ok(optionsSource.includes("if (options.visitorHost !== undefined && typeof options.visitorHost !== 'function') {"), 'the engine takes it as an option — a function or nothing');
  assert.ok(serverSource.includes("const h = config.visitorHost ? config.visitorHost(req) : req.headers.host; return typeof h === 'string' ? h : ''; } catch (e) { return ''; }"), 'a host hook that fails or gives nothing counts as “unknown”, never breaks the handover');
  const at = serverSource.indexOf('const ticket = handoffTicketOf(req.url);');
  const req = serverSource.slice(at, serverSource.indexOf('let spaPath', at));
  assert.ok(at > 0 && req.length < 2400, 'the request that redeems a ticket is answered in the engine’s HTTP entry, before the client page');
  assert.ok(req.includes("if (!payload || !safeDest(payload.dest)) { res.writeHead(302, { location: '/', 'cache-control': 'no-store' }); res.end(); return; }"), 'an unknown, used or expired ticket sends the visitor back to the site’s front page and gives nothing away');
  assert.ok(req.includes("setCookieHeader(c, { host: visitorHostOf(req), originHost: payload.originHost, secure })"), 'cookies are re-scoped by the host the visitor came from — as the host reports it, not by the request’s own Host');
  assert.ok(req.includes("res.writeHead(302, { location: payload.dest, 'cache-control': 'no-store',"), 'then on to the signed-in address, uncacheable');
  assert.ok(handoffSource.includes("if (typeof t !== 'string' || !TICKET.test(t)) return null;") && handoffSource.includes('tickets.delete(t);'), 'a ticket can be redeemed once');
  assert.ok(handoffSource.includes("const ttlMs = Number.isInteger(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : 60000;"), 'and lives for a minute');
});
