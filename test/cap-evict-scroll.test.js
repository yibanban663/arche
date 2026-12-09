'use strict';
// v0.143 页面因名额不足被让出后，访客下次操作时回到原来看到的位置。
// 会话数放开后靠“换页”支撑连接数（最久没操作的页面先让出名额，下次交互再恢复）。名额淘汰为了尽快让位不读页面上的
// 滚动位置，恢复时一律 scrollTo(0, 0)——访客看到一半，一动回到页顶。
// 现在：淘汰时取最近一次同步过的窗口滚动位置（页面滚动钩子上报的、访客端上报的都算），恢复时回到那里。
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

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'mirror.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 一页很高的静态页：窗口能滚到 8000px。页尾一个空脚本 /tail.js：平时立刻给；v0.177 的用例让重建那一次拖 2.5 秒才给，
// 文档跟着等到那时才 DOMContentLoaded（引擎在 DOMContentLoaded 之后才把页面滚回原位置）
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#tall{height:8000px;background:linear-gradient(#fff,#333)}</style></head><body><div id="tall">top</div><script src="/tail.js"></script></body></html>';

test('v0.143: the last synced scroll position is remembered, and a page that gives up its slot is rebuilt there', () => {
  assert.ok(serverSource.includes("let lastScrollPos = { sx: 0, sy: 0 }; // v0.143"), 'per-session scroll position is declared');
  assert.equal((serverSource.match(/lastScrollPos = \{ sx: Number\((?:m\.x|st\.sx)\) \| 0, sy: Number\((?:m\.y|st\.sy)\) \| 0 \}; \/\/ v0\.143/g) || []).length, 2, 'recorded from both the client scroll report and the page scroll hook');
  const evict = serverSource.indexOf("const evictIdlePage = async (reason = 'idle') => {");
  assert.ok(evict > 0, 'evictIdlePage exists');
  const block = serverSource.slice(evict, serverSource.indexOf('evict forced:', evict));
  assert.ok(block.includes("if (reason !== 'cap') { try { const sc = await Promise.race([page.evaluate("), 'other reasons still read the position from the page before closing it');
  assert.ok(block.includes('else { sx = lastScrollPos.sx; sy = lastScrollPos.sy; }'), 'a cap eviction takes the remembered position without touching the page');
  const revive = serverSource.indexOf('const revivePage = async () => {');
  const body = serverSource.slice(revive, serverSource.indexOf("'revived in'", revive));
  assert.ok(body.includes('await page.evaluate((x, y) => window.scrollTo(x, y), ev.sx, ev.sy);'), 'revive scrolls the rebuilt page to the stored position');
});

test('v0.143: the gateway adapter sizes the context pool from the session limit instead of a fixed 4 per browser', () => {
  assert.ok(adapterSource.includes('browserPoolTenants: pooled ? Math.max(4, Math.min(64, Math.ceil(maxSessions / 2))) : 4,'), 'tenants follow the session limit (4..64)');
  assert.ok(!/browserPoolTenants: 4,/.test(adapterSource), 'the fixed 4 is gone');
  assert.ok(adapterSource.includes("browserPoolSize: pooled ? 2 : 0,"), 'two browsers in the baseline pool, as before');
  // 页面关闭后收尾渲染进程：适配层缺省开，RBI_ENGINE_RENDERER_REAP=0 关
  assert.ok(adapterSource.includes("const rendererReap = envInt('RBI_ENGINE_RENDERER_REAP', 1, 0, 1) === 1;"), 'renderer reaping is on by default and can be switched off');
  assert.ok(adapterSource.includes('    rendererReap,\n    noPaint,\n  });'), 'the switch reaches the engine');
});

test('v0.145: the adapter reads RBI_ENGINE_* first and still honours the old RBI_OURS_* names', () => {
  assert.ok(!/envInt\('RBI_OURS_/.test(adapterSource), 'every switch is read under its RBI_ENGINE_ name');
  const head = adapterSource.indexOf('function envInt(');
  assert.ok(head > 0, 'the helper exists');
  const helper = new Function('process', adapterSource.slice(head, adapterSource.indexOf('\n}\n', head) + 3) + '\nreturn envInt;');
  const read = (env) => helper({ env });
  assert.equal(read({})('RBI_ENGINE_NO_PAINT', 1, 0, 1), 1, 'unset means the default');
  assert.equal(read({ RBI_OURS_NO_PAINT: '0' })('RBI_ENGINE_NO_PAINT', 1, 0, 1), 0, 'the old name still works, so existing test stacks and configs need no change');
  assert.equal(read({ RBI_OURS_NO_PAINT: '0', RBI_ENGINE_NO_PAINT: '1' })('RBI_ENGINE_NO_PAINT', 1, 0, 1), 1, 'the new name wins over the old one');
  assert.equal(read({ RBI_ENGINE_QUEUE_MS: '2500' })('RBI_ENGINE_QUEUE_MS', 15000, 1000, 600000), 2500);
  assert.equal(read({ RBI_ENGINE_QUEUE_MS: '5' })('RBI_ENGINE_QUEUE_MS', 15000, 1000, 600000), 15000, 'a value outside the range falls back to the default');
  assert.equal(read({ RBI_ENGINE_RENDERER_REAP: 'abc' })('RBI_ENGINE_RENDERER_REAP', 1, 0, 1), 1, 'so does a non-integer');
  assert.equal(read({ RBI_OURS_POOL: '0' })('RBI_ENGINE_POOL', 1, 0, 1), 0, 'pooling can still be switched off by the old name');
  assert.equal(read({ RBI_ENGINE_POOL: '' })('RBI_ENGINE_POOL', 1, 0, 1), 1, 'an empty value counts as unset');
});

test('v0.149: the gateway adapter lets an idle page give way for memory by default (120s); RBI_ENGINE_IDLE_YIELD_SECS=0 turns it off', () => {
  assert.ok(adapterSource.includes("const idleYieldMs = envInt('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600) * 1000;"), '120 seconds by default');
  assert.ok(adapterSource.includes('    pageIdleYieldMs: idleYieldMs,\n    sharedPage,'), 'the switch reaches the engine');
  const head = adapterSource.indexOf('function envInt(');
  const helper = new Function('process', adapterSource.slice(head, adapterSource.indexOf('\n}\n', head) + 3) + '\nreturn envInt;');
  const read = (env) => helper({ env });
  assert.equal(read({})('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600), 120, 'unset means the default');
  assert.equal(read({ RBI_ENGINE_IDLE_YIELD_SECS: '0' })('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600), 0, 'off');
  assert.equal(read({ RBI_ENGINE_IDLE_YIELD_SECS: '4000' })('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600), 120, 'a value outside the range falls back to the default');
  assert.equal(read({ RBI_ENGINE_IDLE_YIELD_SECS: 'abc' })('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600), 120, 'so does a non-integer');
});

// 名额只有 1 个的两个会话：第二个到来时，第一个页面闲置满 3 秒被让出；第一个访客再按键时页面恢复
async function host(t) {
  let slowDoc = false; // v0.177 为真时 /tail.js 拖 2.5 秒才给：新文档已经开始、还没到 DOMContentLoaded 的状态持续 2.5 秒
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    if (req.url === '/tail.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      if (slowDoc) { setTimeout(() => { try { res.end(';'); } catch (e) {} }, 2500); return; }
      res.end(';'); return;
    }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 4, maxLivePages: 1, pageQueueMaxMs: 60000,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, readMemory: () => null, // 只测名额换页，不测内存闸门
    logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const open = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = []; const syncs = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'scroll-sync') syncs.push(m.sy);
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    next((m) => m.type === 'session' || m.type === 'error', 6000)
      .then((m) => resolve({ ws, type: m.type, next, syncs, drain: () => { inbox.length = 0; }, snapshots: () => inbox.filter((x) => x.type === 'dom-snapshot').length, stop: () => { clearInterval(ping); ws.terminate(); } }), reject);
  });
  const count = (text) => lines.filter((l) => l.includes(text)).length;
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 150)).join('\n');
  return { open, count, tail, slow: (v) => { slowDoc = v; } };
}
const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(50); return check(); };

test('v0.143: a page evicted for its slot comes back where the visitor left it, not at the top', { timeout: 90000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'first visitor gets a session' + h.tail());
  await a.next((m) => m.type === 'sync-ready', 15000);
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 2400 }));
  await sleep(600);
  const b = await h.open();
  assert.equal(b.type, 'session', 'second visitor gets a session' + h.tail());
  await b.next((m) => m.type === 'sync-ready', 20000);
  assert.ok(await until(() => h.count('page evicted (cap)') === 1, 6000), 'the first page gave up the only slot' + h.tail());
  await sleep(3600); // 第二个页面过完 3 秒宽限期才可让出
  a.drain(); const before = a.syncs.length; // 只看恢复之后到达的消息
  a.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'ArrowDown' }));
  a.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'ArrowDown' }));
  const synced = await a.next((m) => m.type === 'scroll-sync' && m.sy >= 2000, 30000).then(() => true, () => false);
  const shown = h.tail() + '\n--- scroll-sync sy seen by the first visitor after the rebuild ---\n' + JSON.stringify(a.syncs.slice(before));
  assert.ok(h.count('revived in') >= 1, 'the first page was rebuilt' + shown);
  assert.ok(synced, 'after the rebuild one ArrowDown reports a position in the 2400s, not the 40s' + shown);
  assert.ok(a.snapshots() >= 1, 'the rebuilt page delivered a fresh snapshot' + shown);
  a.stop(); b.stop();
});

test('v0.177: while a rebuilt page is still at the top, scroll reports from the page are held', () => {
  assert.ok(serverSource.includes('let scrollHold = 0; // v0.177'), 'the hold is declared per session');
  const ping = serverSource.indexOf("page.exposeFunction('__xyScrollPing', (st) => {");
  const guard = serverSource.indexOf('if (scrollHold) return;', ping);
  assert.ok(ping > 0 && guard > ping && guard - ping < 200, 'the page scroll report returns early while the hold is on');
  const revive = serverSource.indexOf('const revivePage = async () => {');
  const body = serverSource.slice(revive, serverSource.indexOf("'revived in'", revive));
  const raise = body.indexOf('scrollHold++;'), lower = body.indexOf('} finally { scrollHold--; }');
  assert.ok(raise > 0 && lower > raise, 'the revive holds the reports from before the navigation until the page is back where the visitor left it');
  const nav = body.indexOf('await gotoDoc(page, ev.url)'), back = body.indexOf('window.scrollTo(x, y), ev.sx, ev.sy');
  assert.ok(nav > raise && nav < lower && back > nav && back < lower, 'both the navigation and the scroll back to the stored position run inside the hold');
  assert.equal((serverSource.match(/scrollHold/g) || []).length, 4, 'declared, checked, raised and lowered — nothing else touches it');
});

// v0.177 让出名额后重建的页面不把“页顶”报给访客。重建时新文档一开头就在页顶，页面辅助脚本却是新文档一开始就装上的
//（attachPageRuntime 里 evaluateOnNewDocument），每秒一次的兜底上报落在“文档已经开始、还没滚回原位置”之间就把页顶报了
// 出去——访客的镜像先被拽到页顶、紧接着被拽回来。平时这段只有几十毫秒（导航到 DOMContentLoaded 的时长），机器慢时几百毫秒。
// 这里把重建那一次的文档拖到 2.5 秒，这段里必然落进至少两次兜底上报
test('v0.177: a page rebuilt after giving up its slot does not report the top on the way back', { timeout: 90000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'first visitor gets a session' + h.tail());
  await a.next((m) => m.type === 'sync-ready', 15000);
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 2400 }));
  await sleep(600);
  const b = await h.open();
  assert.equal(b.type, 'session', 'second visitor gets a session' + h.tail());
  await b.next((m) => m.type === 'sync-ready', 20000);
  assert.ok(await until(() => h.count('page evicted (cap)') === 1, 6000), 'the first page gave up the only slot' + h.tail());
  await sleep(3600);
  h.slow(true);
  a.drain(); const before = a.syncs.length; // 只看按键之后到达的
  a.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'ArrowDown' }));
  a.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'ArrowDown' }));
  const synced = await a.next((m) => m.type === 'scroll-sync' && m.sy >= 2000, 40000).then(() => true, () => false);
  const seen = a.syncs.slice(before);
  const shown = h.tail() + '\n--- scroll-sync sy the first visitor got after pressing the key ---\n' + JSON.stringify(seen);
  assert.ok(h.count('revived in') >= 1, 'the first page was rebuilt' + shown);
  assert.ok(synced, 'after the rebuild ArrowDown reports a position in the 2400s' + shown);
  assert.deepEqual(seen.filter((y) => y < 2000), [], 'no position at the top on the way: the mirror is not pulled up to the top and back' + shown);
  a.stop(); b.stop();
});
