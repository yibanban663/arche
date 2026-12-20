'use strict';

// 这个包作为依赖的边界：引入不监听、不启动浏览器、不占进程信号；选项不成形的不建任何东西；
// 浏览器在第一次收页时才启动、之后的页共用它；同时在收的页有上限；关闭是幂等的，会等在收的页收掉、把浏览器关掉。
// 宿主开了 keepAliveMs，收完的一页才可以冻着留一小会儿：只给同一个 key 的下一次收页，到时间就关，新来的收页不等着它。
// 这里不启动真浏览器（puppeteer.launch 换成假的，开页那一步换成假的）；真浏览器的用例在 test/e2e。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const puppeteer = require('puppeteer').default;
const { createEngine, capture } = require('../..');
const { CaptureSession } = require('../../lib/capture');
const quiet = { log() {} };
const ROOT = require('node:path').join(__dirname, '..', '..');
const JOB = { path: '/one', data: () => null };
const data = () => null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withKeep = (extra) => createEngine(Object.assign({ originUrl: 'https://example.test/', logger: quiet }, extra));
const at = (sess, path) => { sess.where = 'https://example.test' + path; if (sess.page) sess.page.where = sess.where; return sess; }; // 替身页面停在哪儿
const until = async (fn, ms) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > (ms || 5000)) throw new Error('not in time'); await sleep(10); } };

function fakeBrowser() {
  const self = {
    connected: true, contexts: [], closed: 0, slowMs: 0, // slowMs：每开一个上下文先等这么久（造“正在备、还没备好”的那一小段）
    async createBrowserContext() { if (self.slowMs) await sleep(self.slowMs); const ctx = { closed: 0, lifecycle: [], pages: [], browser: () => self, async newPage() { const p = { isClosed: () => ctx.closed > 0, url: () => p.where || 'about:blank' }; ctx.pages.push(p); return p; }, async close() { this.closed++; } }; this.contexts.push(ctx); return ctx; }, // lifecycle：冻住、解冻各记一笔
    async close() { this.closed++; this.connected = false; this.emit && this.emit('disconnected'); },
    on(event, fn) { this.emit = fn; },
  };
  return self;
}

// 把“启动浏览器”“开页”换成假的：只留引擎这一层的调度。页面也是替身：关没关看它的上下文，停在哪儿看 sess.where
//   browsers：每启动一次浏览器给一个新的替身（第一个也记在 browser 上）。宿主给了预备的空白页（blank）时开场就用它
async function fakeLaunch(t) {
  const browsers = [fakeBrowser()], launches = [];
  const originalLaunch = puppeteer.launch, originalSetup = CaptureSession.prototype.setup, originalRun = CaptureSession.prototype.run;
  puppeteer.launch = async (options) => { launches.push(options); if (launches.length > 1) { const b = fakeBrowser(); browsers.push(b); return b; } return browsers[0]; };
  CaptureSession.prototype.setup = async function (blank) {
    const ready = blank && blank.page && !blank.page.isClosed() ? blank : null;
    this.context = ready ? ready.context : await this.browser.createBrowserContext();
    const ctx = this.context;
    this.page = ready ? ready.page : { isClosed: () => ctx.closed > 0, url: () => this.where || 'about:blank' };
    this.cdp = { send: async (method, params) => { ctx.lifecycle.push(params.state); } };
    return this;
  };
  CaptureSession.prototype.run = async function () { return { path: this.job.path, html: '<p>document</p>' }; };
  t.after(() => { puppeteer.launch = originalLaunch; CaptureSession.prototype.setup = originalSetup; CaptureSession.prototype.run = originalRun; });
  return { browser: browsers[0], browsers, launches };
}

test('import never listens, launches Chromium or owns process signals', () => {
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const http = require('node:http');
    const puppeteer = require('puppeteer').default;
    const events = ['SIGTERM', 'SIGINT', 'unhandledRejection'];
    const before = events.map((event) => process.listeners(event));
    http.Server.prototype.listen = () => { throw new Error('implicit listen'); };
    puppeteer.launch = () => { throw new Error('implicit browser'); };
    console.log = () => { throw new Error('import log'); };
    process.env.RBI_ORIGIN = 'invalid setting from somewhere else';
    process.env.ORIGIN_URL = 'invalid setting from somewhere else';
    const api = require('./');
    assert.deepEqual(Object.keys(api).sort(), ['capture', 'createEngine']);
    events.forEach((event, i) => assert.deepEqual(process.listeners(event), before[i]));
  `], { cwd: ROOT, timeout: 10000 });
});

test('invalid package options fail before creating resources', async () => {
  for (const options of [undefined, {}, { originUrl: 'file:///tmp/a' }, { originUrl: 'http://user:password@localhost/' },
    { originUrl: 'http://localhost/', maxConcurrent: 0 }, { originUrl: 'http://localhost/', maxConcurrent: 1000 }, { originUrl: 'http://localhost/', quietMs: '300' }]) {
    assert.throws(() => createEngine(options), TypeError);
  }
  const engine = createEngine({ originUrl: 'http://localhost/', logger: quiet });
  assert.strictEqual(engine.close(), engine.close());
  await engine.close();
  assert.deepEqual(engine.stats(), { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0, reused: 0, hotReused: 0, keptClosed: 0, warmTaken: 0, warmStale: 0, warmPrepared: 0, keptWait: 0, wsBlocked: 0, pressureFreezes: 0, pressureEvicts: 0, browserRecycles: 0, memRatio: null, browser: false, kept: 0, warm: 0 });
});

test('a job that is not well formed is refused before any browser starts', async (t) => {
  const { launches } = await fakeLaunch(t);
  const engine = createEngine({ originUrl: 'https://example.test/', logger: quiet });
  t.after(() => engine.close());
  const codes = [];
  for (const job of [undefined, null, [], 'x', {}, { path: 'https://x.example/' }, { path: '//x.example/' }, { path: '/a\\b' }, { path: '/' + 'a'.repeat(3000) }, { path: '/ok' }, { path: '/ok', data: 1 }]) {
    await assert.rejects(engine.open(job), (e) => { codes.push(e.code); return e.code === 'BAD_JOB' || e.code === 'BAD_PATH'; }, JSON.stringify(job));
  }
  assert.equal(launches.length, 0);
  assert.equal(codes.length, 11);
  assert.equal(engine.stats().failed, 11);
  assert.equal(engine.stats().active, 0);
});

test('the browser starts at the first page and is shared; close waits for the pages and closes the browser once', { timeout: 10000 }, async (t) => {
  const { browser, launches } = await fakeLaunch(t);
  const engine = createEngine({ originUrl: 'https://example.test/', logger: quiet });
  assert.equal(launches.length, 0, 'nothing before the first page');
  const a = await engine.open(JOB), b = await engine.open({ path: '/two', data: () => null });
  assert.equal(launches.length, 1);
  assert.equal(launches[0].headless, true);
  assert.equal(engine.stats().opened, 2);
  assert.equal(engine.stats().active, 2);
  assert.equal(engine.stats().peak, 2);
  assert.equal(engine.stats().browser, true);
  await a.close();
  assert.equal(engine.stats().active, 1);
  const closing = engine.close();
  assert.strictEqual(engine.close(), closing);
  await closing;
  assert.equal(engine.stats().active, 0);
  assert.equal(engine.stats().browser, false);
  assert.equal(browser.closed, 1);
  assert.deepEqual(browser.contexts.map((c) => c.closed), [1, 1], 'each page is closed exactly once, the one still open included');
  await assert.rejects(engine.open(JOB), (e) => e.code === 'CLOSED');
});

test('pages captured at once have a limit; beyond it the call is refused, nothing queues inside the engine', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = createEngine({ originUrl: 'https://example.test/', maxConcurrent: 2, logger: quiet });
  t.after(() => engine.close());
  const a = await engine.open(JOB), b = await engine.open(JOB);
  await assert.rejects(engine.open(JOB), (e) => e.code === 'LIMIT');
  assert.equal(engine.stats().refused, 1);
  assert.equal(engine.stats().active, 2);
  await a.close();
  const c = await engine.open(JOB);
  assert.equal(engine.stats().active, 2);
  await b.close();
  await c.close();
  assert.equal(engine.stats().peak, 2);
});

test('capture opens one page, runs it and closes it; counts are numbers only', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const seen = [];
  const doc = await capture({ originUrl: 'https://example.test/', logger: quiet }, { path: '/page', data: (call) => { seen.push(call.method); return null; } });
  assert.deepEqual(doc, { path: '/page', html: '<p>document</p>' });
  assert.equal(browser.closed, 1);
  assert.equal(browser.contexts[0].closed, 1);
});

// ---------- 留着的页（keepAliveMs）：只给同一个 key，冻着，到时间就关，新来的收页不等着它 ----------

test('nothing is kept unless the host turns it on: every open is a new page, and keep() just closes the page', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = createEngine({ originUrl: 'https://example.test/', logger: quiet });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  assert.equal(await a.keep(), false, 'not kept');
  assert.equal(a.context.closed, 1);
  assert.deepEqual([engine.stats().kept, engine.stats().active, engine.stats().reused], [0, 0, 0]);
  const b = await engine.open({ path: '/one', data, key: 'alice', again: true });
  assert.notEqual(b, a, 'nothing to use again: a new page');
});

test('a kept page is frozen, goes only to the next capture with the same key, and is thawed for that one', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000 });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  assert.equal(await a.keep(), true);
  assert.deepEqual(a.context.lifecycle, ['frozen'], 'frozen while it is kept: no scripts, no requests');
  assert.equal(a.frozen, true);
  assert.deepEqual([engine.stats().kept, engine.stats().active], [1, 1], 'a kept page still counts as open');
  const mine = () => 'mine';
  const other = await engine.open({ path: '/one', data: mine, key: 'bob', again: true });
  assert.notEqual(other, a, "somebody else asking for the same page never gets alice's page");
  assert.equal(engine.stats().kept, 1, 'hers is still there');
  const back = await engine.open({ path: '/one', data: mine, key: 'alice', again: true });
  assert.equal(back, a, 'the same page');
  assert.deepEqual(a.context.lifecycle, ['frozen', 'active'], 'thawed for this capture');
  assert.equal(a.job.data, mine, 'from now on the page answers to this capture');
  assert.deepEqual([engine.stats().reused, engine.stats().kept, engine.stats().active], [1, 0, 2]);
  assert.equal(browser.contexts.length, 2, 'no third page was opened');
});

test('only again: true takes the kept page — anything else (there is no other mode) opens a new page and leaves the kept one alone', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000 });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  await a.keep();
  const other = await engine.open({ path: '/one', data, key: 'alice', again: 'here' });
  assert.notEqual(other, a, 'not told to use it (again must be true): a new page');
  assert.equal(engine.stats().kept, 1, 'and it is still kept');
  const back = await engine.open({ path: '/two', data, key: 'alice', again: true });
  assert.equal(back, a, 'again: true takes it, wherever it is; whether it is on the wanted path is for the host to see (at())');
  assert.deepEqual([engine.stats().reused, engine.stats().kept], [1, 0]);
});

test('a kept page is closed when its time is up', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 40 });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  await a.keep();
  await sleep(150);
  assert.equal(a.context.closed, 1, 'closed');
  assert.deepEqual([engine.stats().kept, engine.stats().active, engine.stats().keptClosed], [0, 0, 1]);
  const b = await engine.open({ path: '/one', data, key: 'alice', again: true });
  assert.notEqual(b, a, 'nothing left to use again');
});

test('a new capture never waits for a kept page: at the limit the kept pages are closed first, the one kept longest first', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000, maxConcurrent: 2 });
  t.after(() => engine.close());
  const a = await engine.open({ path: '/one', data, key: 'a' }), b = await engine.open({ path: '/two', data, key: 'b' });
  await a.keep();
  await b.keep();
  assert.equal(engine.stats().active, 2);
  const c = await engine.open(JOB);
  assert.equal(engine.stats().refused, 0, 'not refused');
  assert.equal(a.context.closed, 1, 'the page kept longest made room');
  assert.equal(b.context.closed, 0, 'the other kept page stays');
  assert.deepEqual([engine.stats().active, engine.stats().kept], [2, 1]);
  await engine.open(JOB);
  assert.equal(b.context.closed, 1, 'the other kept page makes room too');
  assert.deepEqual([engine.stats().kept, engine.stats().active, engine.stats().refused], [0, 2, 0]);
  await assert.rejects(engine.open(JOB), (e) => e.code === 'LIMIT', 'nothing kept is left: at the limit a capture is refused, nothing queues inside the engine');
});

test('no more than keepAliveMax pages are kept; the one kept longest goes first', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000, keepAliveMax: 1 });
  t.after(() => engine.close());
  const a = await engine.open({ path: '/one', data, key: 'a' });
  await a.keep();
  const b = await engine.open({ path: '/two', data, key: 'b' });
  await b.keep();
  assert.equal(a.context.closed, 1);
  assert.equal(b.context.closed, 0);
  assert.deepEqual([engine.stats().kept, engine.stats().active], [1, 1]);
});

test('engine.close() closes the kept pages as well; a page cannot be kept on a closed engine', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000 });
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  await a.keep();
  await engine.close();
  assert.equal(a.context.closed, 1, 'the kept page is closed too');
  assert.deepEqual([engine.stats().kept, engine.stats().active], [0, 0]);
  await assert.rejects(engine.open(JOB), (e) => e.code === 'CLOSED');
  const second = withKeep({ keepAliveMs: 5000 });
  const b = await second.open({ path: '/one', data, key: 'alice' });
  await second.close();
  assert.equal(await b.keep(), false, 'not kept on a closed engine');
});

test('a kept page whose browser is gone is not used again', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000 });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  await a.keep();
  a.page.isClosed = () => true; // 浏览器断过
  const b = await engine.open({ path: '/one', data, key: 'alice', again: true });
  assert.notEqual(b, a, 'a new page');
  assert.deepEqual([engine.stats().reused, engine.stats().kept, engine.stats().active], [0, 0, 1]);
});

test('the one-call capture never keeps a page, even when the engine is told it may', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  await capture({ originUrl: 'https://example.test/', logger: quiet, keepAliveMs: 5000 }, { path: '/page', data, key: 'k', again: true });
  assert.deepEqual(browser.contexts.map((c) => c.closed), [1]);
  assert.deepEqual(browser.contexts[0].lifecycle, [], 'never frozen');
});

// ---------- 预备的空白页（warmPages，缺省 0：不预备）----------
// 现开一个上下文、现开一页是一次收页开场里最大的一段。宿主开了它，引擎在没事的时候先备好一张空白页（新的上下文、新的页，停在 about:blank，谁也没用过）：
//   下一次收页直接拿它，省掉这一下。它不是留着的页（留着的页里有一个人的数据），也不会拿去顶留着的页。
// 什么时候备：没有正在收的页的时候（收完关掉的那一下、留起来的那一下）。收页正开场的时候不备——量过：那边正要打开源站的页，这边后台开上下文、开页，
//   两下抢浏览器，那一次打开源站页慢了八九十毫秒，省下来的那一下又赔了进去。

test('ready blank pages are off unless the host turns them on: nothing is got ready, every capture creates its own context and page', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({});
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await sleep(60);
  assert.deepEqual([engine.stats().warm, engine.stats().warmTaken, engine.stats().warmStale, browser.contexts.length], [0, 0, 0, 1], 'one context for one capture, nothing beside');
});

test('with warmPages on: once nothing is being captured a blank page is got ready; the next capture takes it instead of creating one, and after that another one is got ready', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({ warmPages: 1 });
  t.after(() => engine.close());
  const a = await engine.open(JOB); // 头一次没有现成的：照旧自己开
  assert.deepEqual([engine.stats().warmTaken, a.context === browser.contexts[0], a.context.pages.length], [0, true, 0], 'a context of its own, made on the spot: not a ready one');
  await sleep(60);
  assert.deepEqual([engine.stats().warm, browser.contexts.length], [0, 1], 'while a capture is on nothing is got ready beside it: it would race that capture’s navigation');
  await a.close();
  await until(() => engine.stats().warm === 1); // 没有人在收了：后台备了一张
  const ready = browser.contexts[1];
  assert.equal(ready.pages.length, 1, 'a new context with one new page in it');
  assert.equal(ready.closed, 0);
  const b = await engine.open({ path: '/two', data });
  assert.deepEqual([b.context, b.page, engine.stats().warmTaken], [ready, ready.pages[0], 1], 'the capture got the ready one');
  assert.equal(a.context, browser.contexts[0], 'the first capture keeps the context it created');
  await sleep(60);
  assert.equal(browser.contexts.length, 2, 'while that capture is on, nothing is got ready beside it');
  await b.close();
  await until(() => engine.stats().warm === 1, 3000);
  assert.equal(browser.contexts.length, 3, 'another one is got ready for the capture after that');
  assert.deepEqual([engine.stats().active, engine.stats().opened, engine.stats().peak], [0, 2, 1], 'a ready page is nobody’s capture: it does not count');
  await engine.close();
  assert.deepEqual(browser.contexts.map((c) => c.closed), [1, 1, 1], 'close() closes the ready one too');
  assert.equal(engine.stats().warm, 0);
});

test('a capture that comes while a blank page is still being got ready waits for that one instead of opening a context of its own beside it', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({ warmPages: 1 });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await until(() => engine.stats().warm === 1);
  const takenByB = browser.contexts[1];
  await sleep(20);
  const b = await engine.open(JOB); // 这一张备好了：拿走
  assert.equal(engine.stats().warmTaken, 1);
  browser.slowMs = 60; // 接着备的那一张要 60 毫秒：这会儿又一个收页来了
  await b.close();
  const c = await engine.open({ path: '/three', data });
  assert.deepEqual([engine.stats().warmTaken, c.context === browser.contexts[2], browser.contexts.length, takenByB.closed], [2, true, 3, 1], 'waited for the one being got ready and took it: nothing opened beside it' + JSON.stringify({ stats: engine.stats(), contexts: browser.contexts.length }));
  assert.deepEqual([c.page, b.context.closed], [browser.contexts[2].pages[0], 1]);
  browser.slowMs = 0;
});

test('a ready page never stands in for a kept page: again takes the kept one, the ready one is left for a new capture', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({ keepAliveMs: 5000, warmPages: 1 });
  t.after(() => engine.close());
  const a = at(await engine.open({ path: '/one', data, key: 'alice' }), '/one');
  await a.keep();
  await until(() => engine.stats().warm === 1);
  const ready = browser.contexts[1];
  const back = await engine.open({ path: '/one', data, key: 'alice', again: true });
  assert.deepEqual([back, back.context, engine.stats().warmTaken, engine.stats().warm], [a, a.context, 0, 1], 'the kept page, as before; the ready one untouched');
  const next = await engine.open(JOB);
  assert.equal(next.context, ready, 'a new capture gets it');
  assert.notEqual(next.context, a.context);
});

test('a ready page that sat too long is not used: it is closed and a new one is created on the spot; on its own it is closed and replaced once it is past its time', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const engine = withKeep({ warmPages: 1, warmPageMaxAgeMs: 200 });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await until(() => engine.stats().warm === 1);
  const ready = browser.contexts[1];
  await sleep(260); // 过了时限
  const b = await engine.open(JOB);
  assert.deepEqual([b.context === ready, ready.closed, engine.stats().warmStale, engine.stats().warmTaken], [false, 1, 1, 0], 'too old: closed, not used');
  await b.close();
  await until(() => engine.stats().warm === 1, 3000);
  const second = browser.contexts[browser.contexts.length - 1];
  await until(() => second.closed === 1, 4000); // 没人来拿：到点自己关掉
  assert.equal(engine.stats().warmStale, 2);
  await until(() => engine.stats().warm === 1, 3000); // 再备一张新的
});

test('when the browser is gone the ready pages are dropped with it: the next capture starts a new browser and nothing of the old one is used', { timeout: 10000 }, async (t) => {
  const { browser, browsers, launches } = await fakeLaunch(t);
  const engine = withKeep({ warmPages: 1 });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await until(() => engine.stats().warm === 1);
  await browser.close();
  assert.equal(engine.stats().warm, 0, 'dropped with the browser');
  const b = await engine.open(JOB);
  assert.deepEqual([launches.length, b.context === browser.contexts[1], engine.stats().warmTaken], [2, false, 0]);
  assert.ok(browsers.indexOf(b.context.browser()) === 1, 'a page of the new browser');
});

// ---------- 备好的空白页上先装开场里和任务无关的几样（warmPrepare，缺省关）----------
// 宿主开了 warmPrepare：备的时候调 CaptureSession.prepare 把那几样装在备好的页上，这张页带着装好的记号（prepared）和它的 CDP 会话；收页拿到它时就知道不用再装。
//   缺省关：备的只是空白的上下文和页，什么都没装。装不上（出错）：这张页照旧备着、什么都不带，收页时自己装。
//   这里 prepare 也换成替身（真的那一个装了什么在 test/unit/capture.test.js 里核）：记下它在哪张页上被调过，回一个假的 CDP 会话
async function fakePrepare(t, fail) {
  const original = CaptureSession.prepare, seen = [];
  const fakeCdp = { send: async () => {} };
  CaptureSession.prepare = async (page) => { seen.push(page); if (fail) throw new Error('no session on that page'); return fakeCdp; };
  t.after(() => { CaptureSession.prepare = original; });
  return { seen, fakeCdp };
}
// 记下每一次收页开场拿到的备好的那张页（fakeLaunch 的替身开场之上再包一层；还原由 fakeLaunch 自己的 after 做）
function watchBlanks() {
  const fakeSetup = CaptureSession.prototype.setup, got = [];
  CaptureSession.prototype.setup = async function (blank) { got.push(blank); return fakeSetup.call(this, blank); };
  return got;
}

test('with warmPrepare on: the page that is got ready comes with the part of the set-up that does not depend on the capture already installed, and the capture that takes it is told so', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const { seen, fakeCdp } = await fakePrepare(t);
  const got = watchBlanks();
  const engine = withKeep({ warmPages: 1, warmPrepare: true });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  assert.deepEqual([seen.length, engine.stats().warmPrepared], [0, 0], 'the first capture makes a page of its own: nothing is got ready yet');
  await until(() => engine.stats().warm === 1);
  const ready = browser.contexts[1];
  assert.deepEqual([seen, engine.stats().warmPrepared], [[ready.pages[0]], 1], 'on the page that was got ready, once');
  await engine.open({ path: '/two', data });
  assert.deepEqual([got.length, got[0], got[1].context, got[1].page, got[1].prepared, got[1].cdp, engine.stats().warmTaken], [2, null, ready, ready.pages[0], true, fakeCdp, 1], 'the capture that took it was told what is on it; the first one, which made its own page, was told nothing');
});

test('warmPrepare off (the default): the page that is got ready has nothing installed on it — every capture installs everything itself, as before', { timeout: 10000 }, async (t) => {
  const { browser } = await fakeLaunch(t);
  const { seen } = await fakePrepare(t);
  const got = watchBlanks();
  const engine = withKeep({ warmPages: 1 });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await until(() => engine.stats().warm === 1);
  const ready = browser.contexts[1];
  await engine.open({ path: '/two', data });
  assert.deepEqual([seen.length, engine.stats().warmPrepared, got[1].context, got[1].page, got[1].prepared, got[1].cdp], [0, 0, ready, ready.pages[0], undefined, undefined]);
});

test('when installing on the page that is being got ready fails, that page is still got ready — without it: the capture installs everything itself, as before', { timeout: 10000 }, async (t) => {
  await fakeLaunch(t);
  const { seen } = await fakePrepare(t, true);
  const got = watchBlanks();
  const engine = withKeep({ warmPages: 1, warmPrepare: true });
  t.after(() => engine.close());
  await (await engine.open(JOB)).close();
  await until(() => engine.stats().warm === 1);
  assert.equal(seen.length, 1, 'it was tried, once');
  await engine.open({ path: '/two', data });
  assert.deepEqual([engine.stats().warmPrepared, engine.stats().warmTaken, got[1].prepared, got[1].cdp], [0, 1, undefined, undefined], 'the page was got ready all the same and taken; nothing claimed to be on it');
});
