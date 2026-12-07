'use strict';
// v0.137 实例池分组：宿主给会话浏览器附加启动参数时（钉住的源站地址），参数相同的会话才共用一台浏览器。
// 不带分组键的取用沿用原来的池，与分组的浏览器互不混用
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createBrowserPool } = require('../lib/browser-pool');

const quiet = { log() {} };

// 假浏览器：connected 可改，关掉时发 disconnected；每次开上下文都是新的
function fakeBrowser(closed) {
  const browser = new EventEmitter();
  browser.connected = true;
  browser.createBrowserContext = async () => ({ closed: 0, close: async function () { this.closed++; } });
  browser.close = async () => { browser.connected = false; browser.emit('disconnected'); closed(); };
  return browser;
}
function fakePool({ size = 4, maxGroups = 8, maxTenants = 2 } = {}) {
  const launches = []; // 每次启动拿到的附加参数
  const closedBrowsers = [];
  const pool = createBrowserPool({
    size, maxGroups, maxTenants, logger: quiet, idleHibernateMs: 0, sweepIntervalMs: 60000,
    launch: async (extra) => { launches.push(extra); return fakeBrowser(() => closedBrowsers.push(extra)); },
  });
  return { pool, launches, closedBrowsers };
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

test('v0.137 分组：同组共用一台，不同组各起一台，启动时拿到本组的参数；不带分组键的取用与分组互不混用', async (t) => {
  const { pool, launches } = fakePool();
  t.after(() => pool.close());
  const A = JSON.stringify(['--host-resolver-rules=MAP a.test 10.0.0.1']);
  const B = JSON.stringify(['--host-resolver-rules=MAP b.test 10.0.0.2']);
  const a1 = await pool.acquire(A);
  const a2 = await pool.acquire(A);
  assert.equal(launches.length, 1, '同组两个会话共用一台');
  assert.deepEqual(launches[0], ['--host-resolver-rules=MAP a.test 10.0.0.1'], '启动时拿到本组参数');
  assert.equal(a1.browser, a2.browser);
  const b1 = await pool.acquire(B);
  assert.equal(launches.length, 2, '不同组另起一台');
  assert.deepEqual(launches[1], ['--host-resolver-rules=MAP b.test 10.0.0.2']);
  assert.notEqual(b1.browser, a1.browser);
  const plain = await pool.acquire();
  assert.equal(launches.length, 3, '不带分组键：不用分组的浏览器，按原池另起');
  assert.equal(launches[2], undefined);
  assert.notEqual(plain.browser, a1.browser);
  await a1.release(); await a2.release(); await b1.release(); await plain.release();
});

test('v0.137 分组：同组并发取用只起一台；释放后同组下一个会话接回闲置的浏览器', async (t) => {
  const { pool, launches } = fakePool({ maxTenants: 1 });
  t.after(() => pool.close());
  const A = JSON.stringify(['--x=a']);
  const first = await pool.acquire(A);
  const [second, third] = await Promise.all([pool.acquire(A), pool.acquire(A)]);
  assert.equal(launches.length, 3, '每台一个租户：满租的组按 maxGroups+2 的总数再起');
  assert.equal(new Set([first.browser, second.browser, third.browser]).size, 3);
  await second.release();
  const fourth = await pool.acquire(A);
  assert.equal(launches.length, 3, '组里有空租位：接回闲置的那台，不再起');
  assert.equal(fourth.browser, second.browser);
  await first.release(); await third.release(); await fourth.release();
});

test('v0.137 分组上限：组数到 maxGroups 时新组关掉闲置最久的分组浏览器让位；都忙则等，空出来立刻接上', { timeout: 20000 }, async (t) => {
  const { pool, launches, closedBrowsers } = fakePool({ maxGroups: 2, maxTenants: 1 });
  t.after(() => pool.close());
  const A = JSON.stringify(['--x=a']), B = JSON.stringify(['--x=b']), C = JSON.stringify(['--x=c']);
  const a = await pool.acquire(A);
  await settle();
  const b = await pool.acquire(B);
  assert.equal(launches.length, 2);
  let got = null;
  const waiting = pool.acquire(C).then((h) => { got = h; return h; });
  await settle(400);
  assert.equal(launches.length, 2, '两组都忙：新组等着，不超起');
  assert.equal(closedBrowsers.length, 0);
  await a.release(); // a 先闲置
  await waiting;
  assert.ok(got, '有组闲置下来：让位后新组起得来');
  assert.equal(launches.length, 3);
  assert.deepEqual(closedBrowsers, [['--x=a']], '关掉的是闲置的那一组');
  assert.equal(got.browser.connected, true);
  await b.release(); await got.release();
});

test('v0.137 分组浏览器闲置回收：非休眠模式下分组浏览器闲置 2 分钟同样关闭，原池基线保留', { timeout: 20000 }, async (t) => {
  let now = 1000000;
  const realNow = Date.now;
  Date.now = () => now;
  const browsers = [];
  const pool = createBrowserPool({
    size: 2, logger: quiet, idleHibernateMs: 0, sweepIntervalMs: 100,
    launch: async () => { const b = fakeBrowser(() => {}); browsers.push(b); return b; },
  });
  t.after(async () => { Date.now = realNow; await pool.close(); });
  const grouped = await pool.acquire(JSON.stringify(['--x=a']));
  const plain = await pool.acquire();
  await grouped.release(); await plain.release();
  now += 130000;
  await settle(350);
  assert.deepEqual(browsers.filter((b) => b.connected), [plain.browser], '闲置的分组浏览器回收，原池基线那台留着');
  assert.deepEqual(pool.stats(), { size: 2, live: 1, idle: 1, tenants: 0 });
});

// v0.148 并发取用：启动要有耗时（真实拉起一台 1–2 秒），竞态才看得出来；每台假浏览器记自己开了几个上下文
function slowPool({ maxTenants, maxGroups = 8, launchMs = 30 }) {
  const browsers = [];
  const pool = createBrowserPool({
    size: 4, maxGroups, maxTenants, logger: quiet, idleHibernateMs: 0, sweepIntervalMs: 60000,
    launch: async () => {
      await settle(launchMs);
      const b = fakeBrowser(() => {});
      b.contexts = 0;
      const make = b.createBrowserContext;
      b.createBrowserContext = async () => { b.contexts++; return make(); };
      browsers.push(b);
      return b;
    },
  });
  return { pool, browsers };
}
const byContexts = (browsers) => browsers.map((b) => b.contexts).sort((x, y) => x - y);

test('v0.148 分组：24 个会话同时到来、每台 12 个租户——只起 2 台，每台不超过 12 个租户', { timeout: 20000 }, async (t) => {
  const { pool, browsers } = slowPool({ maxTenants: 12 });
  t.after(() => pool.close());
  const A = JSON.stringify(['--x=a']);
  const handles = await Promise.all(Array.from({ length: 24 }, () => pool.acquire(A)));
  assert.equal(browsers.length, 2, '按需起 ⌈24 / 12⌉ 台（此前第一次起时共用一台、起来后直接 attach，不再看租户上限：24 个会话全挤在同一台上）');
  assert.deepEqual(byContexts(browsers), [12, 12], '每台正好 12 个租户');
  assert.equal(handles.length, 24);
  for (const h of handles) await h.release();
});

test('v0.148 分组：组里的浏览器已经满租时再来 24 个——按需再起 2 台，不是每个等待者各起一台', { timeout: 20000 }, async (t) => {
  const { pool, browsers } = slowPool({ maxTenants: 12 });
  t.after(() => pool.close());
  const A = JSON.stringify(['--x=a']);
  const first = await Promise.all(Array.from({ length: 12 }, () => pool.acquire(A)));
  assert.equal(browsers.length, 1);
  const more = await Promise.all(Array.from({ length: 24 }, () => pool.acquire(A)));
  assert.equal(browsers.length, 3, '满租的组按需再起 2 台（此前各起各的：测试机 24 个同时到来实测起出 11 台、每台约 250MB，把内存顶满）');
  assert.deepEqual(byContexts(browsers), [12, 12, 12], '每台都不超过 12 个租户');
  for (const h of [...first, ...more]) await h.release();
});
