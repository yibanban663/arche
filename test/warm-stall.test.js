'use strict';
// v0.131 的不变量：预热流程里每一步等待都有上限；一步挂住不会让“在途”标记永不清除（否则之后再无预热，且不报错）；
// 拦截挂不上时页面绝不裸加载
const { test } = require('node:test');
const assert = require('node:assert');
const { createWarmPageManager } = require('../lib/warm-pages');

// mock：浏览器池 + context + page（只实现 warm 管理器用到的面）；hooks 用来给某一步注入故障
function makeMocks(hooks = {}) {
  const state = { released: 0, pages: [], acquired: 0 };
  let live = 0, idle = 2;
  function makePage() {
    const p = {
      handlers: new Map(), loadedUrl: '', gotos: 0,
      setRequestInterception: () => (hooks.intercept ? hooks.intercept(p, state) : Promise.resolve()),
      evaluateOnNewDocument: async () => {},
      goto: async (url) => { p.gotos++; if (hooks.goto) return hooks.goto(p, url); p.loadedUrl = url; return null; },
      url: () => p.loadedUrl,
      on: (ev, fn) => { p.handlers.set(ev, fn); },
      off: (ev, fn) => { if (p.handlers.get(ev) === fn) p.handlers.delete(ev); },
    };
    state.pages.push(p);
    return p;
  }
  const pool = {
    stats: () => ({ size: live + idle, live, idle }),
    acquire: async () => {
      live += 1; idle -= 1; state.acquired++;
      return {
        browser: {},
        context: { newPage: () => (hooks.newPage ? hooks.newPage(state.acquired, makePage) : makePage()) },
        exclusive: (fn) => fn(),
        release: async () => { state.released += 1; live -= 1; idle += 1; },
      };
    },
  };
  return { pool, state };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (pool, logs, extra) => createWarmPageManager(Object.assign({ browserPool: pool, warmup: 1, ttlMs: 60000, requestAllowed: () => true, logger: { log: (...a) => logs.push(a.join(' ')) }, newPageTimeoutMs: 30, stepTimeoutMs: 30, inflightMaxMs: 1000 }, extra || {}));

test('v0.131: a newPage that never answers gives the handle back after the bound, and warming continues', async () => {
  const { pool, state } = makeMocks({ newPage: (n, makePage) => (n === 1 ? new Promise(() => {}) : makePage()) });
  const logs = []; const mgr = mk(pool, logs);
  mgr.register('http://a/', 'http://a/');
  await sleep(90);
  assert.equal(mgr.stats().entries, 0, 'nothing was stored');
  assert.equal(mgr.stats().inflight, 0, 'the in-flight mark is cleared');
  assert.ok(state.released >= 1, 'the pooled handle was returned');
  assert.ok(logs.some((l) => l.includes('newPage failed')), 'the failure is logged: ' + logs.join(' | '));
  await mgr.ensure('http://a/', 'http://a/'); await sleep(60);
  assert.equal(mgr.stats().entries, 1, 'the next ensure warms again');
  await mgr.stop();
});

test('v0.131: a broken warm page (origin unreachable) is discarded without awaiting page.close(), and the next attempt loads again', async () => {
  let first = true;
  const { pool, state } = makeMocks({ goto: (p, url) => { p.loadedUrl = first ? 'chrome-error://chromewebdata/' : url; first = false; return null; } });
  const logs = []; const mgr = mk(pool, logs);
  mgr.register('http://a/', 'http://a/');
  await sleep(60);
  assert.equal(mgr.stats().entries, 0, 'an error page is never stored');
  assert.ok(logs.some((l) => l.includes('discard broken warm page')), 'the discard is logged');
  assert.equal(state.released, 1, 'discarding releases the pooled handle (which closes the page)');
  assert.equal(state.pages[0].handlers.has('request'), false, 'the request handler is detached');
  assert.equal(mgr.stats().inflight, 0, 'no mark is left behind');
  await mgr.ensure('http://a/', 'http://a/'); await sleep(60);
  assert.equal(mgr.stats().entries, 1, 'the periodic retry really retries');
  assert.equal(state.pages[1].loadedUrl, 'http://a/');
  await mgr.stop();
});

test('v0.131: an in-flight warm-up that stops making progress no longer blocks warming after inflightMaxMs', async () => {
  // 用可控时钟推进时间：不依赖真实等待（并行跑测试时真实等待会被拉长，曾偶发误判）
  let t = 1000;
  const { pool, state } = makeMocks({ intercept: (p) => (state.pages.indexOf(p) === 0 ? new Promise(() => {}) : Promise.resolve()) });
  const logs = []; const mgr = mk(pool, logs, { stepTimeoutMs: 10000, inflightMaxMs: 40000, now: () => t, ensureIntervalMs: 3600000 });
  mgr.register('http://a/', 'http://a/');
  await sleep(25);
  assert.equal(mgr.stats().inflight, 1);
  await mgr.ensure('http://a/', 'http://a/');
  assert.equal(state.pages.length, 1, 'inside the bound the in-flight warm-up still blocks');
  t += 40000;
  assert.ok(mgr.stats().oldestInflightMs >= 40000, 'the mark ages');
  await mgr.ensure('http://a/', 'http://a/'); await sleep(60);
  assert.equal(state.pages.length, 2, 'a fresh warm-up was allowed');
  assert.equal(mgr.stats().entries, 1);
  assert.equal(mgr.stats().inflight, 0, 'the fresh flow cleared the mark; the stale flow will not delete a newer one');
  await mgr.stop();
});

test('v0.131: when request interception cannot be enabled (or hangs) the warm page is never loaded', async () => {
  for (const intercept of [() => Promise.reject(new Error('Target closed')), () => new Promise(() => {})]) {
    const { pool, state } = makeMocks({ intercept });
    const logs = []; const mgr = mk(pool, logs);
    mgr.register('http://a/', 'http://a/');
    await sleep(80);
    assert.equal(state.pages[0].gotos, 0, 'no navigation without the allowlist in place');
    assert.equal(state.pages[0].handlers.has('request'), false);
    assert.equal(mgr.stats().entries, 0);
    assert.ok(state.released >= 1, 'the handle is returned');
    assert.ok(logs.some((l) => l.includes('interception failed')), 'logged: ' + logs.join(' | '));
    assert.equal(mgr.stats().inflight, 0);
    await mgr.stop();
  }
});

test('v0.132: repeated warm-up failures back off instead of retrying every 4s, and the normal cadence returns after the window', async () => {
  let t = 1000;
  const { pool, state } = makeMocks({ goto: (p) => { p.loadedUrl = 'chrome-error://chromewebdata/'; return null; } });
  const mgr = createWarmPageManager(Object.assign({ browserPool: pool, warmup: 1, ttlMs: 60000, requestAllowed: () => true, logger: { log: () => {} }, now: () => t, ensureIntervalMs: 3600000, stepTimeoutMs: 30 }, { failBackoffAfter: 3, failBackoffMs: 15000 }));
  for (let i = 0; i < 4; i++) { mgr.ensure('http://a/', 'http://a/'); await sleep(40); t += 100; }
  assert.equal(state.pages.length, 3, 'three failures at the normal cadence, the fourth attempt is held back');
  t += 1000; mgr.ensure('http://a/', 'http://a/'); await sleep(40);
  assert.equal(state.pages.length, 3, 'inside the backoff window nothing is tried');
  t += 15000; mgr.ensure('http://a/', 'http://a/'); await sleep(40);
  assert.equal(state.pages.length, 4, 'after the window one more attempt is made');
  assert.equal(state.released, state.pages.length, 'every failed attempt returned its pooled handle');
  assert.equal(mgr.stats().inflight, 0);
  await mgr.stop();
});
