'use strict';
// v0.137 宿主接口（网关外壳一类的宿主把引擎嵌进去时用）：
//   resolveOrigin   宿主校验过令牌与源站后直接给出会话源站（引擎不再按 x-rbi-origin 白名单挑）
//   requestOptions  服务端代取源站资源前的连接选项（钉住的地址、TLS 校验）；返回空值 = 这次不取
//   stats           当前占用（会话数/上限/在线页面/关闭状态）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const puppeteer = require('puppeteer').default;
const { WebSocket } = require('ws');
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');

async function host(t, options) {
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:1/', browserPoolSize: 0, logger: { log() {} }, ...options });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => { await mirror.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return { mirror, base, ws: base.replace('http:', 'ws:') + '/ws' };
}
// 升级结果：'open'（101）或被拒的状态码
function upgrade(url, headers) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers });
    const done = (result) => { try { socket.terminate(); } catch (e) {} resolve(result); };
    socket.once('open', () => done('open'));
    socket.once('error', (e) => { const m = /(\d{3})/.exec(String(e && e.message)); done(m ? Number(m[1]) : String(e && e.message)); });
  });
}
// 假浏览器：newPage 返回一个停在导航里的页面，关闭页面即打断导航；goto 可换成别的行为
function stuckNavigation(t, goto) {
  const original = puppeteer.launch;
  const navigation = Promise.race([new Promise(() => {}), new Promise((resolve) => { t.after(() => resolve()); })]);
  const page = new EventEmitter();
  page.createCDPSession = async () => ({ send: async () => ({}), on() {} });
  page.goto = goto || (() => navigation);
  page.close = async () => {};
  const browser = new EventEmitter();
  browser.version = async () => 'test browser';
  browser.newPage = async () => page;
  browser.close = async () => {};
  puppeteer.launch = async () => browser;
  t.after(() => { puppeteer.launch = original; });
}
function get(url, headers) {
  return new Promise((resolve) => {
    http.get(url, { headers }, (res) => {
      const body = [];
      res.on('data', (c) => body.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body) }));
    }).on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), err: e.message }));
  });
}

test('v0.137 options：resolveOrigin / requestOptions / sessionLaunchArgs 必须是函数，配置后原样进入 config；不配置时为 undefined', () => {
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', resolveOrigin: 'yes' }), /resolveOrigin/);
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', requestOptions: 1 }), /requestOptions/);
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', sessionLaunchArgs: [] }), /sessionLaunchArgs/);
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', browserPoolGroups: 0 }), /browserPoolGroups/);
  const resolveOrigin = () => 'http://a.test/', requestOptions = () => ({}), sessionLaunchArgs = () => [];
  const withHooks = normalizeOptions({ originUrl: 'http://127.0.0.1:1/', resolveOrigin, requestOptions, sessionLaunchArgs });
  assert.equal(withHooks.resolveOrigin, resolveOrigin);
  assert.equal(withHooks.requestOptions, requestOptions);
  assert.equal(withHooks.sessionLaunchArgs, sessionLaunchArgs);
  assert.equal(withHooks.browserPoolGroups, 8, '分组上限缺省 8');
  assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', browserPoolGroups: 12 }).browserPoolGroups, 12);
  const plain = normalizeOptions({ originUrl: 'http://127.0.0.1:1/' });
  assert.equal(plain.resolveOrigin, undefined);
  assert.equal(plain.requestOptions, undefined);
  assert.equal(plain.sessionLaunchArgs, undefined);
});

test('v0.137 宿主代选源站：白名单外的源站，宿主给出即建会话；没有宿主时仍按白名单拒绝', { timeout: 20000 }, async (t) => {
  const origin = 'http://10.9.8.7:81'; // 不在白名单里
  const asked = [];
  stuckNavigation(t);
  const hosted = await host(t, { resolveOrigin: (req) => { asked.push(req.headers['x-rbi-origin']); return req.headers['x-rbi-origin']; } });
  assert.equal(await upgrade(hosted.ws, { 'x-rbi-origin': origin }), 'open', '宿主给的源站：升级通过');
  assert.deepEqual(asked, [origin], '宿主按请求给出源站');
  assert.equal((await get(hosted.base + '/', { 'x-rbi-origin': origin })).status, 200, '页面 GET 也按宿主给的源站走');
  await hosted.mirror.close();
  const plain = await host(t, {});
  assert.equal(await upgrade(plain.ws, { 'x-rbi-origin': origin }), 403, '没有宿主：白名单外 403');
  assert.equal(await upgrade(plain.ws, {}), 'open', '没有 x-rbi-origin 头：回落默认源站（原行为不变）');
});

test('v0.137 代取选项：宿主给的连接选项并入代取请求；宿主不担保这个地址时不发请求', { timeout: 20000 }, async (t) => {
  let hits = 0;
  const originServer = http.createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  originServer.listen(0, '127.0.0.1');
  await once(originServer, 'listening');
  t.after(async () => { originServer.closeAllConnections(); await new Promise((resolve) => originServer.close(resolve)); });
  const site = 'http://site.test:' + originServer.address().port; // 这个域名解析不出来，全靠宿主给的 lookup 指到本机
  const lookup = (hostname, options, cb) => {
    if (typeof options === 'function') cb = options;
    if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
  };
  let vouch = true;
  const seen = [];
  const { mirror, base } = await host(t, { allowedOrigins: [site], requestOptions: (u) => { seen.push(String(u)); return vouch ? { lookup } : null; } });
  const asset = (name) => base + '/m/o/' + Buffer.from(site).toString('base64url') + '/' + name;
  const ok = await get(asset('x.png'));
  assert.equal(ok.status, 200, '宿主给了 lookup：代取成功');
  assert.equal(ok.body.length, PNG.length);
  assert.equal(hits, 1);
  assert.match(seen[0], /^http:\/\/site\.test:\d+\/x\.png$/, '宿主拿到的是完整地址');
  vouch = false;
  const refused = await get(asset('y.png'));
  assert.equal(refused.status, 403, '宿主不担保：不发请求，403');
  assert.equal(hits, 1, '源站没有收到第二次请求');
});

test('v0.137 stats：会话数、上限、在线页面与关闭状态', { timeout: 20000 }, async (t) => {
  const { mirror } = await host(t, { maxSessions: 7 });
  assert.deepEqual(mirror.stats(), { sessions: 0, limit: 7, livePages: 0, closed: false });
  await mirror.close();
  assert.equal(mirror.stats().closed, true);
});

// 假浏览器（实例池用）：每次启动记下启动参数；每个上下文里新建的页面停在导航里
function pooledNavigation(t, launches) {
  const original = puppeteer.launch;
  const navigations = [];
  t.after(() => { for (const resolve of navigations) resolve(); });
  const fakePage = () => {
    const page = new EventEmitter();
    page.createCDPSession = async () => ({ send: async () => ({}), on() {} });
    page.goto = () => new Promise((resolve) => { navigations.push(resolve); });
    page.close = async () => {};
    return page;
  };
  const browser = new EventEmitter();
  browser.connected = true;
  browser.version = async () => 'test browser';
  browser.createBrowserContext = async () => ({ newPage: async () => fakePage(), close: async () => {} });
  browser.newPage = async () => fakePage();
  browser.close = async () => {};
  puppeteer.launch = async (options) => { launches.push((options && options.args) || []); return browser; };
  t.after(() => { puppeteer.launch = original; });
}
const until = async (check, what) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check(), what);
};
// 连上并发起握手：会话从第一条 hello 开始建立。之后的消息交给 onMessage（可为空）
function startSession(url, headers, onMessage) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once('open', () => { socket.send(JSON.stringify({ type: 'hello' })); resolve(socket); });
    socket.once('error', reject);
    if (onMessage) socket.on('message', (m) => onMessage(String(m)));
  });
}

test('v0.137 会话浏览器分组：宿主给的启动参数进 Chromium；参数相同共用一台，不同另起；热页不预热', { timeout: 40000 }, async (t) => {
  const launches = [];
  pooledNavigation(t, launches);
  const { mirror, ws } = await host(t, {
    browserPoolSize: 2, sessionWarmup: 2,
    resolveOrigin: (req) => req.headers['x-rbi-origin'],
    sessionLaunchArgs: (req) => (req.headers['x-pin'] ? ['--host-resolver-rules=' + req.headers['x-pin']] : []),
  });
  const pin = (site) => ({ 'x-rbi-origin': 'http://10.9.8.7:' + site, 'x-pin': 'MAP s' + site + '.test 10.0.0.' + site });
  await startSession(ws, pin(81));
  await until(() => launches.length >= 1, '第一个会话拉起浏览器');
  assert.ok(launches[0].includes('--host-resolver-rules=MAP s81.test 10.0.0.81'), '启动参数里有宿主钉的地址');
  assert.ok(launches[0].includes('--disable-gpu'), '基础参数还在');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(launches.length, 1, '配置了宿主启动参数：不另起浏览器预热热页');
  assert.deepEqual(mirror.stats(), { sessions: 1, limit: 3, livePages: 1, closed: false });
  await startSession(ws, pin(82));
  await until(() => launches.length >= 2, '参数不同：另起一台');
  assert.ok(launches[1].includes('--host-resolver-rules=MAP s82.test 10.0.0.82'));
  await startSession(ws, pin(81));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(launches.length, 2, '参数相同：共用一台');
});

test('v0.137 宿主放行的外部来源：会话建立后 /m 代取放行该源，之前 403；非法条目不收', { timeout: 40000 }, async (t) => {
  let hits = 0;
  const cdn = http.createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(async () => { cdn.closeAllConnections(); await new Promise((resolve) => cdn.close(resolve)); });
  const site = 'http://cdn.test:' + cdn.address().port;
  const lookup = (hostname, options, cb) => {
    if (typeof options === 'function') cb = options;
    if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
  };
  stuckNavigation(t);
  const { ws, base } = await host(t, {
    resolveOrigin: (req) => req.headers['x-rbi-origin'], requestOptions: () => ({ lookup }),
    sessionRequestOrigins: (req) => (req.headers['x-extra'] ? [req.headers['x-extra'], 'ftp://x/', 'junk'] : []),
  });
  const asset = (origin) => base + '/m/o/' + Buffer.from(origin).toString('base64url') + '/x.png';
  assert.equal((await get(asset(site))).status, 403, '会话还没来：这个源不在放行表里');
  assert.equal(hits, 0, '源站没收到请求');
  await startSession(ws, { 'x-rbi-origin': 'http://10.9.8.7:81', 'x-extra': site });
  let status = 0;
  for (let i = 0; i < 200 && status !== 200; i++) { status = (await get(asset(site))).status; if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 25)); }
  assert.equal(status, 200, '会话建立后：宿主放行的源可以代取');
  assert.ok(hits >= 1, '代取到了源站');
  assert.equal((await get(asset('http://other.test:1'))).status, 403, '宿主没放的源照旧 403');
});

test('v0.137 建会话失败：把败在哪一步和原因通知宿主', { timeout: 40000 }, async (t) => {
  const told = [];
  const { ws } = await host(t, {
    resolveOrigin: (req) => req.headers['x-rbi-origin'],
    sessionLaunchArgs: () => { throw new TypeError('pin missing'); },
    onSessionFailure: (origin, stage, error) => told.push({ origin, stage, message: error.message }),
  });
  await startSession(ws, { 'x-rbi-origin': 'http://10.9.8.7:81' });
  await until(() => told.length >= 1, '浏览器没起来：通知宿主');
  assert.deepEqual(told, [{ origin: 'http://10.9.8.7:81', stage: 'browser', message: 'pin missing' }]);
});

test('v0.137 首页取不到：通知宿主败在 navigation', { timeout: 40000 }, async (t) => {
  const told = [];
  stuckNavigation(t, async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); });
  const { ws } = await host(t, {
    resolveOrigin: (req) => req.headers['x-rbi-origin'],
    onSessionFailure: (origin, stage, error) => told.push({ origin, stage, message: error.message }),
  });
  await startSession(ws, { 'x-rbi-origin': 'http://10.9.8.7:82' });
  await until(() => told.length >= 1, '首页取不到：通知宿主');
  assert.deepEqual(told, [{ origin: 'http://10.9.8.7:82', stage: 'navigation', message: 'net::ERR_CONNECTION_REFUSED' }]);
});

test('v0.137 页面只给浏览器导航；/m 资产只对有会话的访客开放（strictPages / assetSessions）；会话结束即失效', { timeout: 40000 }, async (t) => {
  let hits = 0;
  const site = http.createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(async () => { site.closeAllConnections(); await new Promise((resolve) => site.close(resolve)); });
  const origin = 'http://site.test:' + site.address().port;
  const lookup = (hostname, options, cb) => {
    if (typeof options === 'function') cb = options;
    if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
  };
  stuckNavigation(t);
  const { mirror, ws, base } = await host(t, { strictPages: true, assetSessions: true, resolveOrigin: (req) => req.headers['x-rbi-origin'], requestOptions: () => ({ lookup }) });
  const b64 = (o) => Buffer.from(o).toString('base64url');
  const asset = base + '/m/o/' + b64(origin) + '/x.png';
  const plain = await get(base + '/');
  assert.equal(plain.status, 401, '不像浏览器导航的请求：401');
  assert.deepEqual(JSON.parse(plain.body.toString()), { code: 401, msg: '登录状态已过期，请重新登录' });
  assert.equal(plain.headers['clear-site-data'], '"cache"');
  assert.equal((await get(base + '/api/me', { accept: 'application/json', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).status, 401, '旧标签页里真实应用的接口调用：401');
  assert.equal((await get(base + '/', { accept: 'text/html,application/xhtml+xml' })).status, 200, '没有 Fetch Metadata 的客户端：接受 text/html 的 GET 算导航');
  const page = await get(base + '/', { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' });
  assert.equal(page.status, 200);
  const m = /dm_asset=([A-Za-z0-9_-]{24}); Path=\/; HttpOnly; SameSite=Strict/.exec(String(page.headers['set-cookie']));
  assert.ok(m, '入口页下发 HttpOnly 的 dm_asset cookie');
  const cookie = 'dm_asset=' + m[1];
  const again = await get(base + '/', { 'sec-fetch-mode': 'navigate', accept: 'text/html', cookie });
  assert.equal(again.headers['set-cookie'], undefined, '已有 cookie 的访客不再下发');
  assert.equal((await get(asset, { cookie })).status, 403, '还没有会话：资产 403');
  assert.equal(hits, 0, '源站没收到请求');
  // 资产登记在服务端建会话时同步完成，早于客户端处理 session 消息：先等到令牌，再看资产
  let issued;
  const sessionToken = new Promise((resolve) => { issued = resolve; });
  await startSession(ws, { 'x-rbi-origin': origin, cookie }, (m) => { try { const d = JSON.parse(m); if (d.type === 'session') issued(d.token); } catch (e) {} });
  const token = await sessionToken;
  assert.ok(token, '拿到会话令牌');
  let status = 0, served;
  for (let i = 0; i < 200 && status !== 200; i++) { served = await get(asset, { cookie }); status = served.status; if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 25)); }
  assert.equal(status, 200, '有会话：本会话源站的资产可取');
  assert.equal(served.headers['cache-control'], 'private, max-age=300', '资产与会话绑定：只让访客自己的浏览器缓存');
  assert.equal(hits, 1);
  assert.equal((await get(base + '/m/o/' + b64('http://other.test:1') + '/x.png', { cookie })).status, 403, '别的源站：403');
  assert.equal((await get(asset)).status, 403, '不带 cookie：403');
  assert.equal(hits, 1, '被拒的请求没有到源站');
  // 撤销要等会话的任务收尾（这里页面停在导航里，要到用例结束才打断），所以不等它完成：
  // 会话在 revokeSession 里同步关闭，登记随之注销，不用等
  mirror.revokeSession(token).catch(() => {});
  assert.equal((await get(asset, { cookie })).status, 403, '会话结束：资产再次 403');
});

test('v0.137 不开 strictPages / assetSessions 时：非导航请求照常拿到入口页，资产不要求会话（原行为）', { timeout: 20000 }, async (t) => {
  const { base } = await host(t, {});
  const plain = await get(base + '/some/path', { accept: 'application/json', 'sec-fetch-mode': 'cors' });
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['set-cookie'], undefined);
});

test('v0.137 宿主给不出启动参数（抛错 / 不是数组）：不建会话，访客收到建立失败', { timeout: 40000 }, async (t) => {
  const launches = [];
  pooledNavigation(t, launches);
  let mode = 'throw';
  const { ws } = await host(t, {
    browserPoolSize: 2,
    resolveOrigin: (req) => req.headers['x-rbi-origin'],
    sessionLaunchArgs: () => { if (mode === 'throw') throw new TypeError('pin missing'); return 'MAP x y'; },
  });
  const attempt = () => new Promise((resolve) => {
    const messages = [];
    let done = false;
    let live = null;
    const finish = () => { if (done) return; done = true; resolve(messages); };
    const opening = startSession(ws, { 'x-rbi-origin': 'http://10.9.8.7:81' }, (m) => {
      messages.push(m);
      if (m.includes('会话建立失败')) { finish(); try { live.terminate(); } catch (e) {} }
    });
    opening.then((s) => { live = s; s.once('close', finish); }, finish);
    setTimeout(finish, 5000);
  });
  const first = await attempt();
  assert.ok(first.some((m) => m.includes('会话建立失败: pin missing')), '宿主抛错：会话建立失败，原因带给访客');
  assert.equal(launches.length, 0, '没有起浏览器');
  mode = 'string';
  const second = await attempt();
  assert.ok(second.some((m) => m.includes('会话建立失败')), '返回值不是数组：同样不建会话');
  assert.equal(launches.length, 0, '仍没有起浏览器');
});
