'use strict';
// 先发一帧不先发“拆旧的那一下”（引擎选项 tornShare，缺省 0 = 不看；收 DOM 的服务读 RBI_TORN_SHARE）：lib/capture.js 的 changed 什么时候说“变了、稳了”。
//   有的页面点下去先把旧的一块整个拆了（元素的个数掉到原来的一成上下）、过一会儿新的才画上。这样的头一张先发出去，访客手上白闪一屏空白，停稳的那一张来了才回来。
//   开着（比如 10）：元素的个数掉到原来的 10% 以下的那一张不先发，拿它当新的基准接着看；之后画上来的那一张（稳了一会儿）才先发。
//   缺省（0）：和以前一模一样，拆旧的那一下稳住了就先发。
// 假的页面：按测试给的时间表变，看 changed 隔了多久回的 true、回 true 的那一刻页面是哪一份。都是合成的东西，不碰浏览器、不碰网络
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { CaptureSession } = require('../../lib/capture');
const { settingsFromEnv } = require('../../service/collector');

const base = { RBI_ORIGIN: 'http://origin.test', RBI_COLLECT_SECRET: 'x'.repeat(16) };
const sig = (els) => ({ url: '/p', els, len: 100 + els, vals: '' });
// 页面的时间表 plan：[[从多少毫秒起, 元素个数], …]。回 { moved, ms, els }：changed 说的“变了没有”、隔了多久说的、说的那一刻页面上有多少个元素
async function changed(opts, plan, maxMs) {
  const t0 = Date.now();
  const state = () => { let els = plan[0][1]; for (const [at, n] of plan) if (Date.now() - t0 >= at) els = n; return els; };
  const fake = Object.assign({ config: normalizeEngineOptions(Object.assign({ originUrl: 'http://origin.test', earlyHoldMs: 60 }, opts)), shotDom: sig(plan[0][1]), dead: false, page: { evaluate: () => Promise.resolve(sig(state())) }, bridgeIn: 0, bridgeLastAt: 0 });
  const moved = await CaptureSession.prototype.changed.call(fake, maxMs || 3000);
  return { moved, ms: Date.now() - t0, els: state() };
}
const teardown = [[0, 600], [40, 20], [500, 560]]; // 点下去：600 个元素 → 40 毫秒时拆得只剩 20 个（停 460 毫秒）→ 500 毫秒时新的画上来（560 个）

test('the option: 0 (not looked at) by default, 0–90 as a whole number of percent, anything else is refused', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test' }).tornShare, 0);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', tornShare: 10 }).tornShare, 10);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', tornShare: 90 }).tornShare, 90);
  for (const v of [91, -1, 60.5, '60']) assert.throws(() => normalizeEngineOptions({ originUrl: 'http://origin.test', tornShare: v }), TypeError, String(v));
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://origin.test', tornShare: true }), TypeError);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://origin.test', tornShare: null }).tornShare, 0, 'not given is the default');
});

test('the collector service reads RBI_TORN_SHARE: not given is 0; out of 0–90 it does not start', () => {
  assert.equal(settingsFromEnv(Object.assign({}, base)).tornShare, 0);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_TORN_SHARE: '10' })).tornShare, 10);
  for (const v of ['91', '-5', 'abc', '10.5']) assert.throws(() => settingsFromEnv(Object.assign({}, base, { RBI_TORN_SHARE: v })), TypeError, v);
});

test('off (the default): the torn-down picture is sent early, exactly as before', { timeout: 20000 }, async () => {
  const d = await changed({}, teardown);
  assert.equal(d.moved, true);
  assert.ok(d.ms < 450, 'said “changed, steady” while the page was still torn down (ms ' + d.ms + ')');
  assert.equal(d.els, 20, 'the picture at that moment is the torn-down one');
});

test('on: the torn-down picture is not sent early; the picture drawn after it is (once it has been steady a moment)', { timeout: 20000 }, async () => {
  const d = await changed({ tornShare: 10 }, teardown);
  assert.equal(d.moved, true);
  assert.ok(d.ms >= 500 && d.ms < 900, 'said it only once the new part was drawn (ms ' + d.ms + ')');
  assert.equal(d.els, 560, 'the picture at that moment is the new one');
});

test('on: a page that stays torn down until the limit says nothing — no early picture at all', { timeout: 20000 }, async () => {
  const d = await changed({ tornShare: 10 }, [[0, 600], [40, 20]], 400);
  assert.equal(d.moved, false);
  assert.ok(d.ms >= 380, 'waited up to the limit (ms ' + d.ms + ')');
});

test('on: the torn-down picture is the new baseline — a page that comes back to what it was is still said to have changed (the early picture is then simply the page itself)', { timeout: 20000 }, async () => {
  const d = await changed({ tornShare: 10 }, [[0, 600], [40, 20], [400, 600]]);
  assert.equal(d.moved, true);
  assert.ok(d.ms >= 400 && d.ms < 800, 'said it once the page was back (ms ' + d.ms + ')');
  assert.equal(d.els, 600);
});

test('on: a picture that merely got smaller (a list filtered down to a third) goes out early as before; a page with nothing to compare with (no elements counted) is not held back either', { timeout: 20000 }, async () => {
  const d = await changed({ tornShare: 10 }, [[0, 900], [40, 300]]);
  assert.equal(d.moved, true);
  assert.ok(d.ms < 450, 'a third of the elements is not a torn-down page (ms ' + d.ms + ')');
  assert.equal(d.els, 300);
  const t0 = Date.now();
  const fake = { config: normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: 60, tornShare: 10 }), shotDom: { url: '/p', els: null, len: 1, vals: '' }, dead: false, page: { evaluate: () => Promise.resolve(sig(Date.now() - t0 < 40 ? 5 : 9)) }, bridgeIn: 0, bridgeLastAt: 0 };
  assert.equal(await CaptureSession.prototype.changed.call(fake, 2000), true, 'nothing to compare with: as before');
});

// 等静止（settleDown）：操作之后页面是拆旧的那一下子（元素的个数掉到上一张的 share 以下）。回 { settled, ms }：多久说的“静止了”
async function settled(opts, plan, snapshots) {
  const t0 = Date.now();
  const state = () => { let els = plan[0][1]; for (const [at, n] of plan) if (Date.now() - t0 >= at) els = n; return els; };
  const fake = { config: normalizeEngineOptions(Object.assign({ originUrl: 'http://origin.test' }, opts)), job: { expectCalls: null }, times: { calls: 0, short: 0 }, windowNow: CaptureSession.prototype.windowNow, quietBase: CaptureSession.prototype.quietBase, snapshots: snapshots === undefined ? 1 : snapshots, shotDom: sig(600), dead: false, page: { evaluate: () => Promise.resolve(sig(state())) }, bridgeIn: 0, bridgeLastAt: 0 };
  const how = await CaptureSession.prototype.settleDown.call(fake, 0);
  return { how, ms: Date.now() - t0 };
}

test('waiting for the page to settle, off (the default): a torn-down page is called settled after the quiet window, exactly as before', { timeout: 20000 }, async () => {
  const d = await settled({}, [[0, 20]]);
  assert.equal(d.how, 'quiet');
  assert.ok(d.ms >= 280 && d.ms < 900, 'ms: ' + d.ms);
});

test('waiting for the page to settle, on: a torn-down page has to stay that way a good while (1.2 s) before it is called settled', { timeout: 20000 }, async () => {
  const d = await settled({ tornShare: 10 }, [[0, 20]]);
  assert.equal(d.how, 'quiet');
  assert.ok(d.ms >= 1180 && d.ms < 1900, 'ms: ' + d.ms);
});

test('waiting for the page to settle, on: a page that is torn down for a moment and then drawn again is called settled after the quiet window that follows the drawing — not held up by the torn-down part', { timeout: 20000 }, async () => {
  const d = await settled({ tornShare: 10 }, [[0, 20], [400, 560]]);
  assert.equal(d.how, 'quiet');
  assert.ok(d.ms >= 680 && d.ms < 1200, 'ms: ' + d.ms);
});

test('waiting for the page to settle, on: the first picture of a page has nothing before it to compare with — a small page opens as fast as before', { timeout: 20000 }, async () => {
  const d = await settled({ tornShare: 10 }, [[0, 20]], 0);
  assert.equal(d.how, 'quiet');
  assert.ok(d.ms < 900, 'ms: ' + d.ms);
});
