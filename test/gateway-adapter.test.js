'use strict';
// v0.137 网关外壳的内核适配（gateway/mirror.js）：按外层 main.js 的调用方式建内核，核对它用到的接口，
// 以及宿主交给内核的几样东西确实到了引擎（源站、钉给 Chromium 的地址、放行的外部来源、回源的端口与 Host、站点回退）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const puppeteer = require('puppeteer').default;
const { WebSocket } = require('ws');
const { createMirror } = require('../gateway/mirror');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');
const FAILED = '会话建立失败';
const HANDSHAKE = '"type":"session"';
const b64 = (origin) => Buffer.from(origin).toString('base64url');
const to127 = (hostname, options, cb) => {
  if (typeof options === 'function') cb = options;
  if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
};

// 假浏览器：每次启动记下启动参数；上下文里新建的页面停在导航里（goto 可换成别的行为）
function fakeBrowsers(t, launches, goto) {
  const original = puppeteer.launch;
  const navigations = [];
  t.after(() => { for (const resolve of navigations) resolve(); });
  const fakePage = () => {
    const page = new EventEmitter();
    page.createCDPSession = async () => ({ send: async () => ({}), on() {} });
    page.goto = goto || (() => new Promise((resolve) => { navigations.push(resolve); }));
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
// 外层 main.js 调用 createMirror 时给的那一组选项（照它的形状），extra 覆盖其中几项
function hostOptions(extra) {
  return {
    defaultMode: 'dom', maxSessions: 4, sessionGraceMs: 60000, width: 1280, height: 800,
    requestOrigins: [], chromiumSandbox: true, frameIdleMs: 0, frameIdleExcludedHosts: [], cssPassthrough: false,
    warm: { enabled: false, ttlMs: 90000, recentMs: 600000 },
    presentation: 'embedded',
    resolveOrigin: (req) => req.headers['x-rbi-origin'],
    sessionLaunchArgs: (req) => (req.rbiPinned ? ['--host-resolver-rules=MAP ' + req.rbiPinned.hostname + ' ' + req.rbiPinned.address] : []),
    lookup: to127,
    requestOptions: () => ({}),
    onSessionFailure: () => {},
    logger: { log() {} },
    ...extra,
  };
}
const pinOf = (lastOctet) => (req) => ({ rbiPinned: { hostname: 'pinned.example', address: '10.0.0.' + lastOctet, literal: false } });
// 照外层的升级处理：先钉源站（req.rbiPinned）、带上放行的外部来源，再交给内核
async function serve(t, options, pin) {
  const mirror = createMirror(options);
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', (req, socket, head) => { Object.assign(req, pin(req)); mirror.handleUpgrade(req, socket, head); });
  t.after(async () => { await mirror.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return { mirror, base, ws: base.replace('http:', 'ws:') + '/ws' };
}
// 升级结果：'open'（101）或被拒的状态码
const upgrade = (url, headers) => new Promise((resolve) => {
  const socket = new WebSocket(url, { headers });
  const done = (result) => { try { socket.terminate(); } catch (e) {} resolve(result); };
  socket.once('open', () => done('open'));
  socket.once('error', (e) => { const m = /(\d{3})/.exec(String(e && e.message)); done(m ? Number(m[1]) : String(e && e.message)); });
});
// 连上并发起握手，连接保持到用例结束；收到含 expect 的消息、连接关闭或超时才结束，返回收到的消息
const visit = (url, headers, expect) => new Promise((resolve) => {
  const messages = [];
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(messages); } };
  const socket = new WebSocket(url, { headers });
  socket.once('open', () => socket.send(JSON.stringify({ type: 'hello' })));
  socket.on('message', (m) => { messages.push(String(m)); if (String(m).includes(expect)) finish(); });
  socket.once('close', finish);
  socket.once('error', finish);
  setTimeout(finish, 8000);
});
const get = (url, headers) => new Promise((resolve) => {
  http.get(url, { headers }, (res) => { const body = []; res.on('data', (c) => body.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body) })); })
    .on('error', (e) => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), err: e.message }));
});
const until = async (check, what) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(check(), what);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('v0.137 网关适配：外层用到的接口齐全；容量与排空', { timeout: 20000 }, async (t) => {
  const { mirror, ws } = await serve(t, hostOptions(), () => ({}));
  for (const name of ['handleRequest', 'handleUpgrade', 'drain', 'capacity', 'warmStats', 'sessionStats', 'frameIdleStats', 'refreshRoutes', 'revokeBindingPolicy', 'revokeSession', 'revokeIdentity', 'close']) {
    assert.equal(typeof mirror[name], 'function', name);
  }
  assert.deepEqual(mirror.capacity(), { used: 0, limit: 4, draining: false });
  assert.deepEqual(mirror.warmStats(), { hits: 0, misses: 0, warm: 0, warming: 0, created: 0, failed: 0, reclaimed: 0, expired: 0 });
  const stats = mirror.sessionStats();
  assert.equal(stats.cleanupTimeouts, 0);
  for (const key of ['entriesByReason', 'capacityRejectionsByReason', 'startupBuckets', 'endsByReason']) assert.deepEqual([...stats[key]], [], key);
  const idle = mirror.frameIdleStats();
  assert.equal(idle.freezes, 0); assert.equal(idle.frozen, 0); assert.deepEqual([...idle.thaw.buckets], []); assert.equal(idle.thaw.count, 0);
  mirror.refreshRoutes(); mirror.revokeBindingPolicy('http://a.test', {});
  assert.equal(await upgrade(ws, { 'x-rbi-origin': 'http://pinned.example:82' }), 'open', '排空前照常建会话');
  await mirror.drain(0);
  assert.equal(mirror.capacity().draining, true);
  assert.equal(await upgrade(ws, { 'x-rbi-origin': 'http://pinned.example:82' }), 503, '排空中不接新会话');
});

test('v0.137 网关适配：宿主给的源站建会话；钉给 Chromium 的地址与安全源站标记进了启动参数；参数不同的站点各一台浏览器', { timeout: 40000 }, async (t) => {
  const launches = [];
  fakeBrowsers(t, launches);
  const { mirror, ws } = await serve(t, hostOptions(), (req) => pinOf(String(req.headers['x-rbi-origin']).slice(-2))(req));
  await visit(ws, { 'x-rbi-origin': 'http://pinned.example:82' }, HANDSHAKE);
  await until(() => launches.length >= 1, '第一个会话拉起浏览器');
  assert.ok(launches[0].includes('--host-resolver-rules=MAP pinned.example 10.0.0.82'), '宿主钉的地址');
  assert.ok(launches[0].includes('--unsafely-treat-insecure-origin-as-secure=http://pinned.example:82'), 'http 源站按安全源站对待');
  assert.ok(launches[0].includes('--disable-gpu'), '引擎自己的基础参数还在');
  await wait(400);
  assert.deepEqual(mirror.capacity(), { used: 1, limit: 4, draining: false });
  await visit(ws, { 'x-rbi-origin': 'http://pinned.example:83' }, HANDSHAKE);
  await until(() => launches.length >= 2, '另一个站点：另起一台');
  assert.ok(launches[1].includes('--host-resolver-rules=MAP pinned.example 10.0.0.83'));
  await visit(ws, { 'x-rbi-origin': 'http://pinned.example:82' }, HANDSHAKE);
  await wait(400);
  assert.equal(launches.length, 2, '同一站点：共用一台');
  assert.equal(mirror.capacity().used, 3, '三个会话都占着名额');
});

test('v0.137 网关适配：入口页只给浏览器导航并带 dm_asset cookie；/m 资产要有会话；宿主放行的外部来源可代取；回源走宿主给的端口、Host 与地址查找', { timeout: 40000 }, async (t) => {
  const seen = [];
  const cdn = http.createServer((req, res) => { seen.push({ host: req.headers.host, ua: req.headers['user-agent'] }); res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  t.after(async () => { cdn.closeAllConnections(); await new Promise((resolve) => cdn.close(resolve)); });
  const launches = [];
  fakeBrowsers(t, launches);
  const site = 'http://static.example.com'; // 页面上的 CDN 地址（缺省端口）；实际源站在宿主钉的端口上
  const { base, ws } = await serve(t, hostOptions({ requestOptions: (url) => ({ port: cdn.address().port, headers: { host: new URL(url).host } }) }),
    (req) => ({ ...pinOf(82)(req), rbiRequestOrigins: [site, 'junk'] }));
  const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' };
  const shell = await get(base + '/api/me', { accept: 'application/json', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' });
  assert.equal(shell.status, 401, '不像浏览器导航的请求（原内核：旧标签页里的接口调用）：401');
  assert.deepEqual(JSON.parse(shell.body.toString()), { code: 401, msg: '登录状态已过期，请重新登录' });
  assert.equal(shell.headers['clear-site-data'], '"cache"');
  const page = await get(base + '/', nav);
  assert.equal(page.status, 200, '浏览器导航：入口页');
  const cookie = /dm_asset=[A-Za-z0-9_-]{24}/.exec(String(page.headers['set-cookie']))[0];
  const asset = base + '/m/o/' + b64(site) + '/logo.png';
  assert.equal((await get(asset, { cookie })).status, 403, '会话还没来：不放行');
  assert.deepEqual(seen, []);
  await visit(ws, { 'x-rbi-origin': 'http://pinned.example:82', cookie }, HANDSHAKE);
  let status = 0;
  for (let i = 0; i < 200 && status !== 200; i++) { status = (await get(asset, { cookie })).status; if (status !== 200) await wait(25); }
  assert.equal(status, 200, '宿主放行的外部来源：代取成功');
  assert.deepEqual(seen, [{ host: 'static.example.com', ua: 'rbi-mirror-asset' }], '连的是宿主给的端口，Host 是源站自己的，代取的请求头也在');
  assert.equal((await get(asset)).status, 403, '不带会话 cookie：403（与原内核一致）');
  assert.equal((await get(base + '/m/o/' + b64('http://other.example.com') + '/x.png', { cookie })).status, 403, '宿主没放的源照旧 403');
});

test('v0.137 网关适配：站点回退——浏览器没起来、首页因网络取不到才回退；访客取消、策略拦截、首页之后的失败都不回退', { timeout: 60000 }, async (t) => {
  const launches = [];
  let gotoError = 'net::ERR_CONNECTION_REFUSED at http://pinned.example:82/';
  fakeBrowsers(t, launches, async () => { if (gotoError) throw new Error(gotoError); });
  let pinBroken = false;
  const failed = [];
  const { ws } = await serve(t, hostOptions({
    sessionLaunchArgs: () => { if (pinBroken) throw new TypeError('pin missing'); return []; },
    onSessionFailure: (origin) => failed.push(origin),
  }), pinOf(82));
  const site = (port) => ({ 'x-rbi-origin': 'http://pinned.example:' + port });
  await visit(ws, site(82), FAILED);
  assert.deepEqual(failed, ['http://pinned.example:82'], '首页连不上：站点回退');
  gotoError = 'net::ERR_ABORTED at http://pinned.example:83/';
  await visit(ws, site(83), FAILED);
  assert.deepEqual(failed, ['http://pinned.example:82'], '访客取消的导航：不回退');
  gotoError = 'net::ERR_BLOCKED_BY_CLIENT at http://pinned.example:84/';
  await visit(ws, site(84), FAILED);
  assert.deepEqual(failed, ['http://pinned.example:82'], '请求策略拦下的：不回退');
  gotoError = ''; // 首页取到了，后面的装配在假页面上做不下去
  await visit(ws, site(85), FAILED);
  assert.deepEqual(failed, ['http://pinned.example:82'], '首页之后的失败：不回退');
  pinBroken = true;
  await visit(ws, site(86), FAILED);
  assert.deepEqual(failed, ['http://pinned.example:82', 'http://pinned.example:86'], '浏览器没起来（宿主给不出钉的地址）：站点回退');
});

test('v0.143 网关适配：每台浏览器的上下文数跟着会话上限走（上限 64 → 每台 32 个，2 台就够 64 个会话）', { timeout: 20000 }, async () => {
  // 每个会话都占着一个上下文（页面已让出、只留登录态的也算）；此前写死每台 4 个，上限超过 16 就有会话在取池处干等
  for (const [sessions, tenants] of [[4, 4], [9, 5], [64, 32]]) {
    const lines = [];
    const mirror = createMirror(hostOptions({ maxSessions: sessions, logger: { log: (l) => { lines.push(String(l)); } } }));
    const cap = lines.find((l) => l.startsWith('[capacity] sessions<='));
    assert.ok(cap, '引擎启动时写了容量行');
    assert.ok(cap.includes(' contexts/browser<=' + tenants + ' browsers<=2 '), sessions + ' 个会话：' + cap);
    await mirror.close();
  }
});
