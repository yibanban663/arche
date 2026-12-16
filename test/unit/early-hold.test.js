'use strict';
// 先发一帧的稳住时间（引擎选项 earlyHoldMs，缺省 120 毫秒；收 DOM 的服务读 RBI_EARLY_HOLD_MS）：lib/capture.js 的 changed 什么时候说“变了、稳了”。
// 假的页面：每次读样子按测试给的时间表来，看 changed 隔了多久才回 true。都是合成的东西，不碰浏览器、不碰网络
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { CaptureSession } = require('../../lib/capture');
const { settingsFromEnv } = require('../../service/collector');

const base = { RBI_ORIGIN: 'http://origin.test', RBI_COLLECT_SECRET: 'x'.repeat(16) };
// 页面在 stableAfter 毫秒之前一直是老样子，之后变成新样子、不再动。回 { moved, ms }：changed 说的“变了没有”、隔了多久说的
const changed = async (hold, stableAfter, maxMs) => {
  const t0 = Date.now();
  const sig = (n) => ({ url: '/p', els: 10 + n, len: 100 + n, vals: '' });
  const fake = { config: normalizeEngineOptions(Object.assign({ originUrl: 'http://origin.test' }, hold === undefined ? {} : { earlyHoldMs: hold })), shotDom: sig(0), dead: false, page: { evaluate: () => Promise.resolve(Date.now() - t0 < stableAfter ? sig(0) : sig(1)) }, bridgeIn: 0, bridgeLastAt: 0 };
  const moved = await CaptureSession.prototype.changed.call(fake, maxMs || 5000);
  return { moved, ms: Date.now() - t0 - stableAfter, raw: Date.now() - t0 };
};

test('the option: 120 by default, 30–1200, anything else is refused', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test' }).earlyHoldMs, 120);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: 30 }).earlyHoldMs, 30);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: 1200 }).earlyHoldMs, 1200);
  for (const v of [29, 1201, 60.5, '60']) assert.throws(() => normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: v }), TypeError, String(v));
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: true }), TypeError);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: null }).earlyHoldMs, 120, 'not given is the default');
});

test('the collector service reads RBI_EARLY_HOLD_MS: not given is 120; out of 30–1200 it does not start', () => {
  assert.equal(settingsFromEnv(Object.assign({}, base)).earlyHoldMs, 120);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_EARLY_HOLD_MS: '60' })).earlyHoldMs, 60);
  for (const v of ['29', '1201', 'abc', '-5', '60.5']) assert.throws(() => settingsFromEnv(Object.assign({}, base, { RBI_EARLY_HOLD_MS: v })), TypeError, v);
});

test('default: a page that changed says “steady” only after about 120 ms more', { timeout: 20000 }, async () => {
  const d = await changed(undefined, 30);
  assert.equal(d.moved, true);
  assert.ok(d.ms >= 115 && d.ms <= 400, 'ms after the change: ' + d.ms);
});

test('set to 60: it says “steady” about 60 ms earlier than the default', { timeout: 20000 }, async () => {
  const slow = await changed(undefined, 30), quick = await changed(60, 30);
  assert.equal(quick.moved, true);
  assert.ok(quick.ms >= 55 && quick.ms <= 300, 'ms after the change: ' + quick.ms);
  assert.ok(slow.ms - quick.ms >= 40, 'earlier than the default by at least 40 ms (default ' + slow.ms + ', set ' + quick.ms + ')');
});

test('a page that does not change: nothing is said; a page that keeps changing: said at the limit, as “it did change”', { timeout: 20000 }, async () => {
  const still = await changed(60, 100000, 250);
  assert.equal(still.moved, false);
  assert.ok(still.raw >= 200 && still.raw < 1000, 'waited up to the limit, no longer: ' + still.raw);
  let n = 0;
  const t0 = Date.now();
  const fake = { config: normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: 60 }), shotDom: { url: '/p', els: 1, len: 1, vals: '' }, dead: false, page: { evaluate: () => Promise.resolve({ url: '/p', els: ++n, len: n, vals: '' }) }, bridgeIn: 0, bridgeLastAt: 0 };
  assert.equal(await CaptureSession.prototype.changed.call(fake, 250), true);
  assert.ok(Date.now() - t0 >= 200);
});
