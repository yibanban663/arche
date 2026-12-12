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
const at = (sess, path) => { sess.where = 'https://example.test' + path; return sess; }; // 替身页面停在哪儿

function fakeBrowser() {
  return {
    connected: true, contexts: [], closed: 0,
    async createBrowserContext() { const ctx = { closed: 0, lifecycle: [], async close() { this.closed++; } }; this.contexts.push(ctx); return ctx; }, // lifecycle：冻住、解冻各记一笔
    async close() { this.closed++; this.connected = false; this.emit && this.emit('disconnected'); },
    on(event, fn) { this.emit = fn; },
  };
}

// 把“启动浏览器”“开页”换成假的：只留引擎这一层的调度。页面也是替身：关没关看它的上下文，停在哪儿看 sess.where
async function fakeLaunch(t) {
  const browser = fakeBrowser(), launches = [];
  const originalLaunch = puppeteer.launch, originalSetup = CaptureSession.prototype.setup, originalRun = CaptureSession.prototype.run;
  puppeteer.launch = async (options) => { launches.push(options); return browser; };
  CaptureSession.prototype.setup = async function () {
    this.context = await this.browser.createBrowserContext();
    const ctx = this.context;
    this.page = { isClosed: () => ctx.closed > 0, url: () => this.where || 'about:blank' };
    this.cdp = { send: async (method, params) => { ctx.lifecycle.push(params.state); } };
    return this;
  };
  CaptureSession.prototype.run = async function () { return { path: this.job.path, html: '<p>document</p>' }; };
  t.after(() => { puppeteer.launch = originalLaunch; CaptureSession.prototype.setup = originalSetup; CaptureSession.prototype.run = originalRun; });
  return { browser, launches };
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
  assert.deepEqual(engine.stats(), { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0, reused: 0, keptClosed: 0, browser: false, kept: 0 });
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
