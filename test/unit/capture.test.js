'use strict';
// 收一页时的“等页面静止”（lib/capture.js 的 settle）。不开浏览器：读页面此刻样子的那一读用替身。
//   读不到（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上，从读到那一刻起计时。
//   读不到的结果不能当成“没变”——页面刚打开最忙的那一会儿读不到，一串数据请求还没发完就判成静止，拍下的是没画完的页。
//   还有数据请求没完（答复还没交到页面手里）不算静止。
//   最近拍成的那一张留着（lastSnapshot）：留着的页冻着不会变，接着用它的时候不必再拍。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CaptureSession } = require('../../lib/capture');
const { normalizeEngineOptions } = require('../../lib/engine-options');

const quiet = { log() {} };
const SIG = { url: '/projects', els: 10, len: 100, vals: '' };
const session = (quietMs, maxWaitMs) => new CaptureSession(normalizeEngineOptions({ originUrl: 'http://127.0.0.1:1/', quietMs, maxWaitMs, logger: quiet }), null, { path: '/projects', data() {} }, quiet.log);
// 引擎里“等一件事超时”的定时器不撑着事件循环（真用的时候浏览器那条连接一直开着，用不着它撑）。这里没有浏览器，
// 替身那一读又故意不回：得拿一个普通的定时器把循环撑住，不然事件循环空了，这一条测试还等着就被取消
const alive = () => { const iv = setInterval(() => {}, 1000); return () => clearInterval(iv); };

test('settle: a reading that times out counts as “still changing” — quiet is declared on a reading that came back, the window starting there', async () => {
  const hold = alive();
  try {
    const sess = session(60, 3000);
    let asked = 0, answered = 0;
    sess.page = { evaluate: () => { const i = asked++; return i === 0 ? new Promise(() => {}) : (answered++, Promise.resolve(SIG)); } }; // 第一读取不到（页面正忙），之后每次都读到同一张
    const t0 = Date.now();
    assert.equal(await sess.settle(), 'quiet');
    assert.ok(answered >= 2, 'quiet was declared on a reading that came back, not on the one that timed out (came back: ' + answered + ')');
    assert.ok(Date.now() - t0 >= 400 + 60, 'the window starts at the first reading that came back (took ' + (Date.now() - t0) + 'ms)');
  } finally { hold(); }
});

test('settle: a page that cannot be read at all is never “quiet” — it waits to the limit and says so', async () => {
  const hold = alive();
  try {
    const sess = session(60, 1500);
    sess.page = { evaluate: () => new Promise(() => {}) };
    const t0 = Date.now();
    assert.equal(await sess.settle(), 'timeout');
    assert.ok(Date.now() - t0 >= 1500, 'it waited for the limit (took ' + (Date.now() - t0) + 'ms)');
  } finally { hold(); }
});

test('settle: a data request that is not finished keeps the page from being quiet; the window starts when it is over', async () => {
  const sess = session(60, 3000);
  sess.page = { evaluate: async () => SIG };
  sess.bridgeIn = 1;
  sess.bridgeLastAt = Date.now();
  const over = Date.now() + 300; // 这个请求 300 毫秒后答复交到了页面手里
  const tick = setInterval(() => { if (Date.now() >= over) { sess.bridgeIn = 0; sess.bridgeLastAt = Date.now(); clearInterval(tick); } }, 10);
  const t0 = Date.now();
  let how = null;
  try { how = await sess.settle(); } finally { clearInterval(tick); }
  assert.equal(how, 'quiet');
  assert.ok(Date.now() - t0 >= 300 + 60 - 15, 'not before the request was over and the window had passed (took ' + (Date.now() - t0) + 'ms)');
});

test('lastSnapshot: nothing before a snapshot; after one it is that document, and a copy of it (a kept page is frozen right after its last snapshot: that picture is what it looks like)', async () => {
  const sess = session(60, 3000);
  assert.equal(sess.lastSnapshot(), null, 'nothing yet');
  sess.page = { url: () => 'https://example.test/one', evaluate: async (what) => { const src = String(what); if (src.includes('snapshotReal')) return { title: 'T', html: '<p>x</p>', css: '' }; if (src.includes('setPaint')) return true; return src.includes('function') ? 'k1.k2' : null; } }; // 读样子的回一串记号，拍的那一下回一份文档
  const doc = await sess.snapshot();
  const again = sess.lastSnapshot();
  assert.equal(again.html, doc.html, 'the same document');
  assert.notEqual(again, doc, 'another object');
  again.html = 'changed';
  assert.equal(sess.lastSnapshot().html, '<p>x</p>', 'a copy: changing what you were given does not change what is kept');
});

// “最近一张拍了之后页面动过没有”（lib/capture.js 的 unchangedSinceShot）。不开浏览器：读页面此刻样子的那一读用替身
test('unchangedSinceShot: only a page that did not move since the last snapshot — no data call in flight or just over — counts as unchanged', async () => {
  const sess = session(60, 3000);
  let sig = 'k1.k2';
  sess.page = { evaluate: async () => sig };
  assert.equal(await sess.unchangedSinceShot(), false, 'no snapshot was taken yet');
  sess.shotSig = 'k1.k2';
  assert.equal(await sess.unchangedSinceShot(), true, 'the same order of elements as when the snapshot was taken');
  sig = 'k1.other';
  assert.equal(await sess.unchangedSinceShot(), false, 'the page moved');
  sig = null;
  assert.equal(await sess.unchangedSinceShot(), false, 'the page cannot be read right now');
  sig = 'k1.k2';
  sess.bridgeIn = 1;
  assert.equal(await sess.unchangedSinceShot(), false, 'a data call is in flight');
  sess.bridgeIn = 0;
  sess.bridgeLastAt = Date.now();
  assert.equal(await sess.unchangedSinceShot(), false, 'a data call has just come back: the page may be about to change');
  sess.bridgeLastAt = Date.now() - 1000;
  assert.equal(await sess.unchangedSinceShot(), true);
  sess.shotSig = null;
  assert.equal(await sess.unchangedSinceShot(), false, 'the snapshot was taken while the page was moving: it does not stand for the page as it is');
  sess.shotSig = 'k1.k2';
  sess.page = { evaluate: async () => false }; // 操作的那一读（找元素、点）用替身
  await sess.act({ type: 'dom', kind: 'click', path: '0' });
  assert.equal(await sess.unchangedSinceShot(), false, 'an action was done since the snapshot: the page may be about to change, even if nothing has moved yet');
});

// ---------- 静止窗口：哪一回用多长 ----------
// 静止窗口缺省是引擎的 quietMs（300 毫秒）。宿主可以把它调小（收 DOM 的服务读 RBI_QUIET_MS）：访客等着的收页少等一会儿。
//   为抠样子收的页要整页，宿主（边缘）在任务上自己带 quiet: 300，不跟着缩。操作之后等静止用的也是同一个窗口，不再另外钉死 300
const jobWith = (extra) => new CaptureSession(normalizeEngineOptions({ originUrl: 'http://127.0.0.1:1/', quietMs: 400, maxWaitMs: 3000, logger: quiet }), null, Object.assign({ path: '/projects', data() {} }, extra), quiet.log);

test('a job may name its own quiet window: that one is used instead of the engine’s; a value that is not a number of milliseconds is left alone and the engine’s is used', async () => {
  const took = async (win) => { const sess = jobWith({ quiet: win }); sess.page = { evaluate: async () => SIG }; const t0 = Date.now(); assert.equal(await sess.settle(), 'quiet'); return Date.now() - t0; };
  const own = await took(40);
  assert.ok(own >= 40 && own < 380, 'the window was the job’s (40ms), not the engine’s (400): took ' + own + 'ms');
  const junk = await took('forty');
  assert.ok(junk >= 400, 'not a number of milliseconds: the engine’s window is used (took ' + junk + 'ms)');
  const tooBig = await took(60001);
  assert.ok(tooBig >= 400, 'out of range: the engine’s window is used (took ' + tooBig + 'ms)');
});

test('after an action the page is given the quiet window to settle — the engine’s or the job’s — not a fixed 300ms', async () => {
  const run = async (extra) => {
    const sess = jobWith(Object.assign({ actions: [{ kind: 'click', path: '0/1/0' }] }, extra));
    sess.page = { evaluate: async () => SIG };
    sess.goto = async () => '/projects';
    sess.firstSnapshot = async () => ({ html: 'first' });
    sess.snapshot = async () => ({ html: 'second' });
    sess.replay = async () => {};
    const t0 = Date.now();
    const doc = await sess.run();
    return { took: Date.now() - t0, doc };
  };
  const short = await run({ quiet: 40 });
  assert.equal(short.doc.html, 'second', 'the snapshot after the action');
  assert.ok(short.took < 40 + 40 + 200, 'two windows of 40ms and the two snapshots, not a fixed 300ms after the action: took ' + short.took + 'ms');
  const long = await run({ quiet: 40, settle: 500, actions: [] }); // 为抠样子重收的那种（没有操作）：另外要求多等一会儿，照旧多等
  assert.equal(long.doc.html, 'second', 'and it is the later snapshot that is given');
  assert.ok(long.took >= 40 + 500, 'what the job asked for on top is still waited: took ' + long.took + 'ms');
});

// ---------- 长的那个静止窗口：这一页往常有几个数据请求，没到齐就等长的 ----------
// 有的应用加载是两段式：先发几个请求，自己停一会儿（可以比窗口还长），再发几个。窗口不能比这段停顿短；
//   而“往常那几个都回来了”之后还等那么久是白等。宿主在任务上带 expectCalls（往常几个），引擎这边 quietLongMs 是长的那个窗口。
//   引擎没给长的、任务没带数、已经到了这个数：都是这一次平常的窗口（任务的 quiet，没有就是 quietMs），和以前一模一样
const jobLong = (opts, extra) => new CaptureSession(normalizeEngineOptions(Object.assign({ originUrl: 'http://127.0.0.1:1/', quietMs: 400, maxWaitMs: 4000, logger: quiet }, opts)), null, Object.assign({ path: '/projects', data() {} }, extra), quiet.log);

test('a job that says how many data calls this page usually makes is given the long window while fewer have come back; once that many are in, the capture’s own window', async () => {
  const run = async (opts, extra, calls) => {
    const sess = jobLong(opts, extra);
    sess.page = { evaluate: async () => SIG };
    sess.times.calls = calls; // 到这一会儿页面问过几个（都回来了）
    const t0 = Date.now();
    const how = await sess.settle();
    return { how, took: Date.now() - t0, short: sess.times.short };
  };
  const few = await run({ quietLongMs: 700 }, { expectCalls: 7 }, 6);
  assert.equal(few.how, 'quiet');
  assert.ok(few.took >= 700 && few.took < 1000, 'one short of the usual number: the long window (700ms): took ' + few.took + 'ms');
  assert.equal(few.short, 0, 'not counted: that one was the long wait');
  const all = await run({ quietLongMs: 700 }, { expectCalls: 7 }, 7);
  assert.ok(all.took >= 400 && all.took < 680, 'the usual number is in: the capture’s own window (400ms): took ' + all.took + 'ms');
  assert.equal(all.short, 1, 'counted: one time the long window was not waited');
  const more = await run({ quietLongMs: 700 }, { expectCalls: 7 }, 9);
  assert.ok(more.took >= 400 && more.took < 680 && more.short === 1, 'more calls than usual: the capture’s own window all the same (took ' + more.took + 'ms)');
  const own = await run({ quietLongMs: 700 }, { expectCalls: 7, quiet: 40 }, 7);
  assert.ok(own.took >= 40 && own.took < 380, 'the job names a shorter window of its own: that one, once the usual number is in: took ' + own.took + 'ms');
  assert.equal(own.short, 1);
  const ownFew = await run({ quietLongMs: 700 }, { expectCalls: 7, quiet: 40 }, 3);
  assert.ok(ownFew.took >= 700 && ownFew.short === 0, 'one short of it: the long window, whatever window the job names: took ' + ownFew.took + 'ms');
  const none = await run({ quietLongMs: 700 }, {}, 3);
  assert.ok(none.took >= 400 && none.took < 680, 'no number on the job: the capture’s own window, as always, long or not (took ' + none.took + 'ms)');
  const off = await run({}, { expectCalls: 7 }, 3);
  assert.ok(off.took >= 400 && off.took < 680, 'the engine was not given a long window: nothing long ever, whatever the job says (took ' + off.took + 'ms)');
  const junk = await run({ quietLongMs: 700 }, { expectCalls: 0 }, 0);
  assert.ok(junk.took >= 400 && junk.took < 680, 'a number that is not a count (0) is left alone: the capture’s own window (took ' + junk.took + 'ms)');
});

test('the long window is dropped from the moment the usual number of calls has come back — not before, with the page still all along', async () => {
  const sess = jobLong({ quietLongMs: 700 }, { expectCalls: 5 });
  sess.page = { evaluate: async () => SIG };
  let back = 0; // 第 5 个请求回来那一刻（按同一只表量）：窗口从这一刻算，下限也从这一刻算。定时器本身按 Date.now() 量可以早到一两毫秒（CPU 被限速的容器里就会），拿它当下限会偶尔红
  setTimeout(() => { sess.times.calls = 5; sess.bridgeLastAt = back = Date.now(); }, 120); // 第 5 个数据请求过 120 毫秒才回来
  const t0 = Date.now();
  assert.equal(await sess.settle(), 'quiet');
  const took = Date.now() - t0;
  assert.ok(back, 'the request did come back');
  assert.ok(took - (back - t0) >= 400 && took - (back - t0) < 400 + 280, 'from then on the capture’s own window (400ms) after the request came back: took ' + took + 'ms, the request at ' + (back - t0) + 'ms');
  assert.equal(sess.times.short, 1);
});

test('what a job asks for on top (settle) is still waited on top of the long window, and is not counted as “the long window was not waited”', async () => {
  const sess = jobLong({ quietLongMs: 700 }, { expectCalls: 7, settle: 500, actions: [] });
  sess.page = { evaluate: async () => SIG };
  sess.goto = async () => '/projects';
  sess.firstSnapshot = async () => ({ html: 'first' });
  sess.snapshot = async () => ({ html: 'second' });
  const t0 = Date.now();
  const doc = await sess.run();
  const took = Date.now() - t0;
  assert.equal(doc.html, 'second');
  assert.ok(took >= 700 + 700, 'both waits were the long window (no call ever came): took ' + took + 'ms');
  assert.equal(sess.times.short, 0);
});

// ---------- 开场里和这一次任务无关的几样：备好的空白页上可以先装 ----------
// 备好的空白页（prepare）先把这几样装好：页面脚本跑之前要装的三段、自己的 CDP 会话、网络事件、请求拦截、上行绑定、不走服务工作线程。
//   收页时（setup）只装这一次任务自己的：替身凭证、视口、区域、时区。装的还是那几样，一样不少，只是挪到没人等的时候装；没装过的页照旧全装
// 这里不开浏览器：页面是替身，装的每一步记一笔
const recordingPage = () => {
  const calls = [];
  const cdp = { send: async (m) => { calls.push('cdp:' + m); }, on: (ev) => { calls.push('cdpOn:' + ev); } };
  const what = (fn) => (typeof fn === 'string' ? 'helpers' : /__xyEarlyShadow/.test(String(fn)) ? 'early' : /__xyWsSealed/.test(String(fn)) ? 'wsblock' : 'open');
  return {
    calls, cdp,
    isClosed: () => false,
    setDefaultTimeout: (ms) => { calls.push('timeout:' + ms); },
    on: (ev) => { calls.push('on:' + ev); },
    evaluateOnNewDocument: async (fn, ...args) => { calls.push(args.length ? 'newDoc:seeding' : 'newDoc:' + what(fn)); },
    evaluate: async () => { calls.push('eval'); return { ua: 'UA', meta: null }; },
    createCDPSession: async () => cdp,
    setRequestInterception: async (v) => { calls.push('intercept:' + v); },
    exposeFunction: async (name) => { calls.push('bind:' + name); },
  };
};
const cfg = (extra) => { const c = normalizeEngineOptions(Object.assign({ originUrl: 'http://127.0.0.1:1/', logger: quiet }, extra)); c.helpers = 'var helpers'; return c; }; // 辅助脚本的正文是引擎建引擎时按配置写好放上去的（lib/engine.js）：这里给一段假的
const PREPARED = ['timeout:20000', 'newDoc:early', 'newDoc:helpers', 'newDoc:open', 'newDoc:wsblock', 'eval', 'cdp:Network.enable', 'intercept:true', 'bind:__xyWsBlocked', 'bind:__xyCanvasOps', 'cdp:Network.setBypassServiceWorker'];
const OWN = ['on:dialog', 'ctxOn:targetcreated', 'cdpOn:Network.webSocketCreated', 'on:request', 'newDoc:seeding', 'cdp:Emulation.setDeviceMetricsOverride', 'cdp:Emulation.setLocaleOverride', 'cdp:Emulation.setTimezoneOverride', 'eval', 'cdp:Emulation.setUserAgentOverride'];

test('prepare installs on a blank page, once, the part of the set-up that does not depend on the capture — and gives back the page’s CDP session to keep with it', async () => {
  const page = recordingPage();
  const c = cfg();
  const cdp = await CaptureSession.prepare(page, c, quiet.log);
  assert.equal(cdp, page.cdp, 'the session made on that page');
  assert.deepEqual(page.calls, PREPARED, 'in the order the set-up always had');
});

test('a capture that takes a prepared page installs only what is its own — the stand-in credentials, the viewport, the locale and time zone — and none of the prepared part again; an unprepared page gets all of it, as before', async () => {
  const c = cfg({ viewport: { width: 1200, height: 800 } });
  const run = async (prepared) => {
    const page = recordingPage();
    const context = { on: (ev) => { page.calls.push('ctxOn:' + ev); }, newPage: async () => page };
    const cdp = prepared ? await CaptureSession.prepare(page, c, quiet.log) : null;
    const sess = new CaptureSession(c, null, { path: '/projects', data() {}, storage: { tok: 'FAKE' }, lang: 'zh-CN', tz: 'Asia/Shanghai' }, quiet.log);
    sess.browser = { createBrowserContext: async () => context };
    page.calls.length = 0; // 只看 setup 这一段装了什么
    await sess.setup(prepared ? { context, page, prepared: true, cdp } : null);
    return page.calls.slice(1); // 头一笔都是 setDefaultTimeout，不比它
  };
  const onPrepared = await run(true), fresh = await run(false);
  assert.deepEqual(onPrepared, OWN, 'the capture’s own steps only, on the session that was made when the page was got ready');
  const FRESH = ['on:dialog', 'ctxOn:targetcreated', ...PREPARED.slice(1), 'cdpOn:Network.webSocketCreated', ...OWN.slice(3)];
  assert.deepEqual(fresh, FRESH, 'an unprepared page: everything, as before (the order the set-up always had, give or take the listener for live connections, which is now attached after Network.enable)');
  const sorted = (list) => list.slice().sort();
  assert.deepEqual(sorted(onPrepared.concat(PREPARED.slice(1))), sorted(fresh), 'prepared + own is exactly what a capture installs on a page of its own: nothing missing, nothing twice');
});

test('a blank page said to be prepared but without its CDP session is not taken as prepared: the capture installs everything itself', async () => {
  const c = cfg();
  const page = recordingPage();
  const context = { on: () => {}, newPage: async () => page };
  const sess = new CaptureSession(c, null, { path: '/projects', data() {} }, quiet.log);
  sess.browser = { createBrowserContext: async () => context };
  page.calls.length = 0;
  await sess.setup({ context, page, prepared: true });
  assert.ok(page.calls.includes('intercept:true') && page.calls.includes('bind:__xyCanvasOps') && page.calls.includes('cdp:Network.enable'), 'installed after all');
});
