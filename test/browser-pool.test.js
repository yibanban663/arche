'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const timers = require('node:timers');
const { createBrowserPool } = require('../lib/browser-pool');

// 免 Chromium 的假浏览器：只实现池依赖的接口面
function fakeBrowser() {
  const b = {
    connected: true,
    handlers: {},
    once(ev, fn) { b.handlers[ev] = fn; },
    async close() { b.connected = false; b.closed = true; },
    async createBrowserContext() {
      return { async close() {} };
    },
    disconnect() { b.connected = false; if (b.handlers.disconnected) b.handlers.disconnected(); },
  };
  return b;
}

test('v0.38.2 空闲休眠：0 租户超阈值的浏览器全部关闭（含基线），再取重新拉起', async () => {
  let launches = 0;
  const made = [];
  const pool = createBrowserPool({
    size: 2,
    launch: async () => { launches++; const b = fakeBrowser(); made.push(b); return b; },
    logger: { log() {} },
    maxTenants: 4,
    idleHibernateMs: 80,
    sweepIntervalMs: 100,
  });
  const h = await pool.acquire();
  assert.equal(launches, 1);
  assert.deepEqual(pool.stats(), { size: 2, live: 1, idle: 0, tenants: 1 });
  await h.release();
  // 闲置超阈值 + 扫描周期 → 休眠归零
  await new Promise(r => timers.setTimeout(r, 500));
  assert.equal(pool.stats().live, 0, 'idle browser hibernated to zero');
  assert.equal(made[0].closed, true);
  // 再取：按需拉起
  const h2 = await pool.acquire();
  assert.equal(launches, 2);
  assert.equal(pool.stats().live, 1);
  await h2.release();
  await pool.close();
});

test('休眠关闭（默认 0）：基线浏览器闲置常驻，只回收超发', async () => {
  let launches = 0;
  const pool = createBrowserPool({
    size: 1,
    launch: async () => { launches++; return fakeBrowser(); },
    logger: { log() {} },
    idleHibernateMs: 0,
    sweepIntervalMs: 100,
  });
  const h = await pool.acquire();
  await h.release();
  await new Promise(r => timers.setTimeout(r, 300));
  assert.equal(pool.stats().live, 1, 'baseline browser stays (warm reuse)');
  await pool.close();
  assert.equal(launches, 1);
});

test('v0.148 不带分组键：8 个会话同时到来、池的上限 2 台、每台 4 个租户——只起 2 台，不超租', async () => {
  const made = [];
  const pool = createBrowserPool({
    size: 2, maxTenants: 4, logger: { log() {} }, idleHibernateMs: 0, sweepIntervalMs: 60000,
    launch: async () => {
      await new Promise((r) => timers.setTimeout(r, 30)); // 启动有耗时，竞态才看得出来
      const b = fakeBrowser();
      b.contexts = 0;
      const make = b.createBrowserContext;
      b.createBrowserContext = async () => { b.contexts++; return make(); };
      made.push(b);
      return b;
    },
  });
  const handles = await Promise.all(Array.from({ length: 8 }, () => pool.acquire()));
  assert.equal(made.length, 2, '按池的上限起 2 台（此前每个等待者各起一台）');
  assert.deepEqual(made.map((b) => b.contexts).sort((x, y) => x - y), [4, 4], '每台正好 4 个租户');
  for (const h of handles) await h.release();
  await pool.close();
});
