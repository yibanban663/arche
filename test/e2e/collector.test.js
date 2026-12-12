'use strict';
// 收 DOM 的服务（service/collector.js）对着边缘那一半的对话（真 WebSocket、真浏览器、合成源站；边缘那一半用 /rbi/data 的一个替身）：
//   升级请求要带共享密钥、走 /ws，否则不接；hello 里没给够东西的不开页（COLLECTOR_DENIED）；
//   页面静止后先来 dom-snapshot、再来 sync-ready；边缘转来的操作重放之后 collect → dom-snapshot + collect-done；
//   页面的数据请求经 /rbi/data 转给边缘（带共享密钥和任务号；页面手里的替身令牌、Cookie 不转过去），边缘不转的页面收到 403；
//   边缘没答上来（过了时限、连不上）不是“不转”：页面收到 504 / 502，记在 failed 里，不记在 denied 里；
//   同时在收的页有上限（LIMIT）；release 或断线之后这一页关掉，在收的数回到 0；/healthz 里只有计数；
//   一个人留着的那一页（引擎开了 keepAliveMs）：放手时带 keep 才留，只留给他自己的下一次收页（hello 里 again），别的会话拿不到；到时间就关。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createEngine } = require('../..');
const { createCollectorService } = require('../../service/collector');
const { startOrigin, USERS, pathOfId, findChrome } = require('../support/stack');
const SECRET = 'collector-secret-0123456789-only-for-tests';
const FAKE = 'stand-in-token-for-the-test-only';
const quiet = { log() {} };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
function readBody(req) {
  return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
}
// 每来一条消息就排进队列
function feed(ws) {
  const queue = [], waiters = [];
  let closed = null;
  ws.on('message', (d) => { let m = null; try { m = JSON.parse(String(d)); } catch (e) { return; } if (waiters.length) waiters.shift()(m); else queue.push(m); });
  const closedPromise = new Promise((r) => { closed = r; });
  ws.on('close', (code) => { closed(code); for (const w of waiters.splice(0)) w({ type: 'closed', code }); });
  return { next: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))), closed: closedPromise, ws };
}
async function connect(url, headers, path) {
  const ws = new WebSocket((url + (path || '/ws')).replace('http:', 'ws:'), headers ? { headers } : undefined);
  const f = feed(ws);
  f.state = await new Promise((r) => { ws.once('open', () => r('open')); ws.once('close', () => r('closed')); ws.once('error', () => {}); }); // 被拒的连接等不到 open：直接关
  return f;
}

test('collector service', { timeout: 240000 }, async (t) => {
  const chrome = await findChrome();
  const origin = await startOrigin();
  t.after(() => origin.close());
  // 边缘那一半的替身：/rbi/data。记下转来的每一次（任务号、方法、地址、头），拿真凭证去源站取；通知数那个接口不转（403）
  const token = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ username: 'admin1', password: USERS.admin1.pw });
    const req = http.request(origin.url + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { readBody(res).then((text) => resolve(JSON.parse(text).token), reject); });
    req.on('error', reject);
    req.end(body);
  });
  const seen = [];
  const edge = http.createServer(async (req, res) => {
    const reply = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST' || req.url !== '/rbi/data') return reply(404, {});
    if (req.headers['x-collect-secret'] !== SECRET) return reply(403, { deny: true });
    const b = JSON.parse(await readBody(req));
    seen.push({ job: b.job, page: b.page, method: b.call.method, url: b.call.url, headers: b.call.headers, type: b.call.type });
    if (b.job !== 'job-1' || b.call.url.includes('/api/notifications/')) return reply(403, { deny: true, why: 'not in the manifest' });
    const u = new URL(b.call.url);
    const up = await new Promise((resolve) => {
      const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: b.call.method, headers: { accept: 'application/json', authorization: 'Bearer ' + token, ...(b.call.body ? { 'content-type': 'application/json' } : {}) } }, (rs) => { const ch = []; rs.on('data', (c) => ch.push(c)); rs.on('end', () => resolve({ status: rs.statusCode, headers: { 'content-type': String(rs.headers['content-type'] || '') }, body: Buffer.concat(ch) })); });
      r.on('error', () => resolve(null));
      r.end(b.call.body || undefined);
    });
    if (!up) return reply(502, { deny: true });
    reply(200, { status: up.status, headers: up.headers, body: up.body.toString('base64'), b64: true });
  });
  const edgeUrl = await listen(edge);
  t.after(() => { edge.closeAllConnections(); edge.close(); });
  const service = createCollectorService({ secret: SECRET, edgeUrl, maxConcurrent: 2, logger: quiet, engine: createEngine({ originUrl: origin.url + '/', maxConcurrent: 2, chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, quietMs: 200, logger: quiet }) });
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, engine: service.stats() })); return; }
    res.writeHead(404); res.end();
  });
  server.on('upgrade', service.handleUpgrade);
  const url = await listen(server);
  t.after(async () => { await service.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const auth = { authorization: 'Bearer ' + SECRET };
  const hello = (path, extra) => Object.assign({ type: 'hello', dpr: 1, w: 1400, h: 900, path, lang: 'zh-CN', tz: 'Asia/Shanghai', collector: { sid: 'session-1', job: 'job-1', storage: { 'acme-token': FAKE, 'acme-role': 'admin' } } }, extra || {});

  await t.test('the upgrade needs the shared secret on /ws; anything else is refused before any page opens', async () => {
    assert.equal((await connect(url, { authorization: 'Bearer wrong-secret-wrong-secret' })).state, 'closed');
    assert.equal((await connect(url, auth, '/elsewhere')).state, 'closed');
    assert.equal((await connect(url)).state, 'closed');
    assert.equal(service.stats().refused, 3);
    assert.equal(service.stats().engine.launches, 0, 'no browser for refused connections');
  });

  await t.test('a hello without what the edge must give opens no page', async () => {
    const c = await connect(url, auth);
    assert.equal(c.ws.readyState, WebSocket.OPEN);
    c.ws.send(JSON.stringify({ type: 'hello', path: '/projects' }));
    const m = await c.next();
    assert.equal(m.type, 'error');
    assert.equal(m.code, 'COLLECTOR_DENIED');
    assert.equal(m.terminal, true);
    assert.equal(await c.closed > 0, true);
    assert.equal(service.stats().engine.opened, 0);
  });

  await t.test('one capture end to end: first document, an action, a second document, release', async () => {
    const c = await connect(url, auth);
    c.ws.send(JSON.stringify(hello('/projects')));
    const first = await c.next();
    assert.equal(first.type, 'dom-snapshot');
    assert.equal(first.path, '/projects');
    assert.equal(first.title, 'Acme');
    assert.ok(first.html.includes('Alpha') && !/<script[\s>]/i.test(first.html));
    assert.match(first.css, /\/m\/assets\/app-app-1111\.css/);
    assert.equal((await c.next()).type, 'sync-ready');
    assert.deepEqual(seen.map((x) => x.method + ' ' + x.url.replace(origin.url, '')), ['GET /auth/me', 'GET /api/meta', 'GET /api/projects?offset=0&limit=3']);
    assert.ok(seen.every((x) => x.job === 'job-1' && x.page === '/projects' && x.type === 'fetch'), 'each data call is tied to the job');
    assert.ok(seen.every((x) => x.headers.authorization === undefined && x.headers.cookie === undefined), 'the stand-in token the page holds, and cookies, are not passed on');
    assert.deepEqual(origin.st.auth, ['real', 'real', 'real'], 'the origin API saw the real credential only');
    c.ws.send(JSON.stringify({ type: 'dom', kind: 'click', path: pathOfId(first.html, 'more') }));
    c.ws.send(JSON.stringify({ type: 'collect', id: 1, wait: 300 }));
    const again = await c.next();
    assert.equal(again.type, 'dom-snapshot');
    assert.ok(again.html.includes('Amber'), 'the action was replayed before the second document');
    assert.equal(again.css, first.css);
    const done = await c.next();
    assert.deepEqual(done, { type: 'collect-done', id: 1, ok: true, settled: 'quiet', path: '/projects' });
    assert.equal(service.stats().capturing, 1);
    c.ws.send(JSON.stringify({ type: 'release' }));
    assert.equal(await c.closed, 1000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(service.stats().capturing, 0);
    assert.equal(service.stats().engine.active, 0);
  });

  await t.test('the skeleton check (collect id 0): the page did not move since the first picture → no second picture, only collect-done; it moved (an action was done) → a second picture', async () => {
    const c = await connect(url, auth);
    try {
      c.ws.send(JSON.stringify(hello('/projects')));
      const first = await c.next();
      assert.equal(first.type, 'dom-snapshot');
      assert.equal((await c.next()).type, 'sync-ready');
      c.ws.send(JSON.stringify({ type: 'collect', id: 0, wait: 200 }));
      assert.deepEqual(await c.next(), { type: 'collect-done', id: 0, ok: true, settled: 'quiet', path: '/projects' }, 'nothing moved: no new picture');
      c.ws.send(JSON.stringify({ type: 'dom', kind: 'click', path: pathOfId(first.html, 'more') })); // 做了一步操作（多了一行；哪怕这一瞬还没变，也不算没动过）
      c.ws.send(JSON.stringify({ type: 'collect', id: 0, wait: 200 }));
      const again = await c.next();
      assert.equal(again.type, 'dom-snapshot');
      assert.ok(again.html.includes('Amber'), 'a new picture, after the action');
      assert.deepEqual(await c.next(), { type: 'collect-done', id: 0, ok: true, settled: 'quiet', path: '/projects' });
    } finally { try { c.ws.terminate(); } catch (e) {} await c.closed; } // 断言没过也放手：不占着同时在收的名额
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(service.stats().capturing, 0);
  });

  await t.test('a data call the edge refuses reaches the page as 403 and nothing reaches the origin', async () => {
    const before = origin.st.auth.length, calls = seen.length;
    const c = await connect(url, auth);
    c.ws.send(JSON.stringify(hello('/projects?n=1')));
    const doc = await c.next();
    assert.equal(doc.type, 'dom-snapshot');
    assert.ok(!doc.html.includes('unread'), 'the notification count (refused by the edge) is not on the page');
    assert.equal(seen.length, calls + 4);
    assert.equal(seen[seen.length - 1].url.replace(origin.url, ''), '/api/notifications/count');
    assert.equal(origin.st.auth.length, before + 3);
    assert.equal(service.stats().denied, 1);
    c.ws.terminate();
    await c.closed;
  });

  await t.test('an edge that does not answer is not a refusal: too slow → the page sees 504, not reachable → 502; counted as failed, not as denied', async () => {
    const silent = http.createServer(() => {}); // 边缘的替身：收下连接，永不答复
    const silentUrl = await listen(silent);
    t.after(() => { silent.closeAllConnections(); silent.close(); });
    const make = (edgeUrl, dataTimeoutMs, engine) => {
      const svc = createCollectorService({ secret: SECRET, edgeUrl, dataTimeoutMs, maxConcurrent: 2, logger: quiet, engine: engine || createEngine({ originUrl: origin.url + '/', maxConcurrent: 2, chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, quietMs: 200, logger: quiet }) });
      const srv = http.createServer();
      srv.on('upgrade', svc.handleUpgrade);
      t.after(async () => { await svc.close(); srv.closeAllConnections(); await new Promise((r) => srv.close(r)); });
      return { svc, srv };
    };
    const ask = async (made, path) => {
      const c = await connect(await listen(made.srv), auth);
      c.ws.send(JSON.stringify(hello(path)));
      const m = await c.next();
      c.ws.terminate();
      await c.closed;
      return m;
    };
    const slow = make(silentUrl, 300), gone = make('http://127.0.0.1:1', 2000, slow.svc.engine);
    assert.match((await ask(slow, '/status')).html, /status 504/, 'the edge did not answer within the time limit');
    assert.match((await ask(gone, '/status')).html, /status 502/, 'the edge cannot be reached');
    assert.equal(slow.svc.stats().denied, 0);
    assert.equal(slow.svc.stats().failed, 1);
    assert.equal(gone.svc.stats().failed, 1);
  });

  await t.test('pages captured at once have a limit: LIMIT comes back and the page is not opened', async () => {
    const a = await connect(url, auth);
    a.ws.send(JSON.stringify(hello('/projects')));
    await a.next();
    const b = await connect(url, auth);
    b.ws.send(JSON.stringify(hello('/projects')));
    await b.next();
    const c = await connect(url, auth);
    c.ws.send(JSON.stringify(hello('/projects')));
    const m = await c.next();
    assert.equal(m.type, 'error');
    assert.equal(m.code, 'LIMIT');
    assert.equal(service.stats().engine.refused, 1);
    a.ws.terminate();
    b.ws.terminate();
    await Promise.all([a.closed, b.closed]);
    for (let i = 0; i < 40 && service.stats().capturing; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(service.stats().capturing, 0, 'a lost connection closes its page');
    assert.equal(service.stats().engine.active, 0);
  });

  await t.test('the health endpoint carries counts only', async () => {
    const got = await new Promise((resolve, reject) => {
      http.get(url + '/healthz', (res) => { readBody(res).then((text) => resolve({ status: res.statusCode, json: JSON.parse(text) }), reject); }).on('error', reject);
    });
    assert.equal(got.status, 200);
    assert.equal(got.json.ok, true);
    assert.deepEqual(Object.keys(got.json.engine).sort(), ['capturing', 'dataCalls', 'denied', 'engine', 'failed', 'refused']);
    assert.equal((await new Promise((resolve) => { http.get(url + '/x', (res) => { res.resume(); resolve(res.statusCode); }); })), 404);
  });
});

// 一个人留着的那一页：边缘放手时说留（release { keep: true }）才留；只交给同一个会话号、说了 again 的那一次收页；到时间就关
test('a page kept for a person: only when the edge says so on release, and only for that person’s next capture', { timeout: 120000 }, async (t) => {
  const chrome = await findChrome();
  const origin = await startOrigin();
  t.after(() => origin.close());
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const token = await new Promise((resolve, reject) => {
    const body = JSON.stringify({ username: 'admin1', password: USERS.admin1.pw });
    const req = http.request(origin.url + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { readBody(res).then((text) => resolve(JSON.parse(text).token), reject); });
    req.on('error', reject);
    req.end(body);
  });
  const seen = [];
  const edge = http.createServer(async (req, res) => { // 边缘那一半的替身：认 keep-<数字> 的任务号，通知数那个接口不转（403）
    const reply = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST' || req.url !== '/rbi/data' || req.headers['x-collect-secret'] !== SECRET) return reply(403, { deny: true });
    const b = JSON.parse(await readBody(req));
    if (!/^keep-\d+$/.test(b.job) || b.call.url.includes('/api/notifications/')) return reply(403, { deny: true });
    seen.push(b.job + ' ' + b.call.url.replace(origin.url, ''));
    const u = new URL(b.call.url);
    const up = await new Promise((resolve) => {
      const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: b.call.method, headers: { accept: 'application/json', authorization: 'Bearer ' + token } }, (rs) => { const ch = []; rs.on('data', (c) => ch.push(c)); rs.on('end', () => resolve({ status: rs.statusCode, headers: { 'content-type': String(rs.headers['content-type'] || '') }, body: Buffer.concat(ch) })); });
      r.on('error', () => resolve(null));
      r.end();
    });
    if (!up) return reply(502, { deny: true });
    reply(200, { status: up.status, headers: up.headers, body: up.body.toString('base64'), b64: true });
  });
  const edgeUrl = await listen(edge);
  t.after(() => { edge.closeAllConnections(); edge.close(); });
  const service = createCollectorService({ secret: SECRET, edgeUrl, maxConcurrent: 3, logger: quiet,
    engine: createEngine({ originUrl: origin.url + '/', maxConcurrent: 3, chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, quietMs: 200, logger: quiet, keepAliveMs: 1500, keepAliveMax: 2 }) });
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', service.handleUpgrade);
  const url = await listen(server);
  t.after(async () => { await service.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  const auth = { authorization: 'Bearer ' + SECRET };
  const hello = (sid, job, again) => ({ type: 'hello', dpr: 1, w: 1400, h: 900, path: '/projects', lang: 'zh-CN', tz: 'Asia/Shanghai', collector: Object.assign({ sid, job, storage: { 'acme-token': FAKE, 'acme-role': 'admin' } }, again ? { again } : {}) });
  const eng = () => service.stats().engine;

  let c = await connect(url, auth); // 放手时没说留：照旧关掉
  c.ws.send(JSON.stringify(hello('session-1', 'keep-1')));
  assert.equal((await c.next()).type, 'dom-snapshot');
  await c.next();
  c.ws.send(JSON.stringify({ type: 'release' }));
  assert.equal(await c.closed, 1000);
  for (let i = 0; i < 40 && service.stats().capturing; i++) await wait(100);
  assert.deepEqual([eng().kept, eng().active], [0, 0], 'not asked to keep: closed');

  c = await connect(url, auth); // 说留：这一页冻着留给他
  c.ws.send(JSON.stringify(hello('session-1', 'keep-2')));
  assert.equal((await c.next()).type, 'dom-snapshot');
  await c.next();
  c.ws.send(JSON.stringify({ type: 'release', keep: true }));
  assert.equal(await c.closed, 1000, 'the connection is closed all the same');
  for (let i = 0; i < 40 && service.stats().capturing; i++) await wait(100);
  assert.deepEqual([eng().kept, eng().active, service.stats().capturing], [1, 1, 0]);

  c = await connect(url, auth); // 另一个人要同一页，也说了 again：拿不到他留着的那一页
  c.ws.send(JSON.stringify(hello('session-2', 'keep-3', true)));
  const his = await c.next();
  assert.equal(his.type, 'dom-snapshot');
  assert.match(his.html, /data-seen="none"/, 'a new page of his own');
  await c.next();
  c.ws.send(JSON.stringify({ type: 'release' }));
  assert.equal(await c.closed, 1000);
  assert.deepEqual([eng().reused, eng().kept], [0, 1], 'nobody used the page kept for him, and it is still there');

  c = await connect(url, auth); // 他自己的下一次收页：接着用，数据请求按这一次的任务号转
  const before = seen.length;
  c.ws.send(JSON.stringify(hello('session-1', 'keep-4', true)));
  const mine = await c.next();
  assert.equal(mine.type, 'dom-snapshot');
  assert.ok(mine.html.includes('Alpha'), 'his page');
  assert.equal((await c.next()).type, 'sync-ready');
  assert.equal(eng().reused, 1, 'used again');
  assert.equal(eng().opened, 3, 'no fourth page was opened: ' + JSON.stringify(eng()));
  c.ws.send(JSON.stringify({ type: 'dom', kind: 'click', path: pathOfId(mine.html, 'more') }));
  c.ws.send(JSON.stringify({ type: 'collect', id: 1, wait: 300 }));
  const after = await c.next();
  assert.equal(after.type, 'dom-snapshot');
  assert.ok(after.html.includes('Amber'), 'his click was replayed on the page kept for him');
  assert.equal((await c.next()).type, 'collect-done');
  assert.ok(seen.length > before && seen.slice(before).every((x) => x.startsWith('keep-4 ')), 'the page answers to this capture now: ' + JSON.stringify(seen.slice(before)));
  c.ws.send(JSON.stringify({ type: 'release', keep: true }));
  assert.equal(await c.closed, 1000);
  for (let i = 0; i < 40 && service.stats().capturing; i++) await wait(100);
  assert.equal(eng().kept, 1, 'kept again for him');

  await wait(2000); // 到时间就关
  assert.deepEqual([eng().kept, eng().active], [0, 0]);
});
