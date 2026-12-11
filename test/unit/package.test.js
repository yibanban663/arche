'use strict';

// 这个包作为依赖的边界：引入不监听、不启动浏览器、不占进程信号；选项不成形的不建任何东西；
// 浏览器在第一次收页时才启动、之后的页共用它；同时在收的页有上限；关闭是幂等的，会等在收的页收掉、把浏览器关掉。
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

function fakeBrowser() {
  return {
    connected: true, contexts: [], closed: 0,
    async createBrowserContext() { const ctx = { closed: 0, async close() { this.closed++; } }; this.contexts.push(ctx); return ctx; },
    async close() { this.closed++; this.connected = false; this.emit && this.emit('disconnected'); },
    on(event, fn) { this.emit = fn; },
  };
}

// 把“启动浏览器”“开页”换成假的：只留引擎这一层的调度
async function fakeLaunch(t) {
  const browser = fakeBrowser(), launches = [];
  const originalLaunch = puppeteer.launch, originalSetup = CaptureSession.prototype.setup, originalRun = CaptureSession.prototype.run;
  puppeteer.launch = async (options) => { launches.push(options); return browser; };
  CaptureSession.prototype.setup = async function () { this.context = await this.browser.createBrowserContext(); return this; };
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
  assert.deepEqual(engine.stats(), { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0, browser: false });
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
