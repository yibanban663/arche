'use strict';
// 藏起来、重新被看见的那两下不让页面知道（thawQuiet，缺省关；见 docs/EDGE.md“一个人的页留着”）。这一层只用假的页：看交给浏览器的命令和交给页面的脚本。
//   thawVisible 开着时解冻再让页面被看见、冻回去之前先藏起来：浏览器这两下会给页面发 visibilitychange、focus 这些事件。
//   thawQuiet 开着时这两下前后各在页面里立一个记号（页面脚本跑之前装好的那一道，见了记号就不往下发）
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureSession } = require('../../lib/capture');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const { pageHelpers } = require('../../lib/page-helpers');

// 一张假的页：只记下交给浏览器的命令（sent）和在页面里跑的那几个函数的名字（ran）
function page(options) {
  const config = normalizeEngineOptions(Object.assign({ originUrl: 'http://example.test' }, options));
  const sent = [], ran = [];
  const sess = Object.create(CaptureSession.prototype);
  Object.assign(sess, { config, cdp: { send: async (method, params) => { sent.push(method + ' ' + JSON.stringify(params)); } }, page: { isClosed: () => false, evaluate: async (fn) => { ran.push(fn.name); } }, dead: false, closed: false });
  return { sess, sent, ran, config };
}
const FROZEN = 'Page.setWebLifecycleState {"state":"frozen"}', ACTIVE = 'Page.setWebLifecycleState {"state":"active"}';
const SHOWN = 'Emulation.setFocusEmulationEnabled {"enabled":true}', HIDDEN = 'Emulation.setFocusEmulationEnabled {"enabled":false}';

test('off (the default): the commands and the page calls are exactly those of thawVisible — nothing else', async () => {
  const p = page({ thawVisible: true });
  assert.equal(p.config.thawQuiet, false);
  await p.sess.freeze();
  await p.sess.thaw();
  await p.sess.freeze();
  assert.deepEqual(p.sent, [FROZEN, ACTIVE, SHOWN, HIDDEN, FROZEN]);
  assert.deepEqual(p.ran, [], 'nothing is set in the page');
});

test('on with thawVisible: before the page is frozen the mark is set and left; after thawing, before the page is shown again, it is set again', async () => {
  const p = page({ thawVisible: true, thawQuiet: true });
  await p.sess.freeze();
  assert.deepEqual(p.sent, [FROZEN]);
  assert.deepEqual(p.ran, ['wakeHold'], 'freezing itself tells the page it is hidden: the mark is set first');
  await p.sess.thaw();
  assert.deepEqual(p.sent.slice(1), [ACTIVE, SHOWN]);
  assert.deepEqual(p.ran.slice(1), ['wakeQuiet'], 'the mark is set after thawing (a frozen page runs nothing) and before the page is shown');
  await p.sess.freeze();
  assert.deepEqual(p.sent.slice(3), [HIDDEN, FROZEN]);
  assert.deepEqual(p.ran.slice(2), ['wakeHold'], 'before hiding and freezing it again the mark is set and left');
  await p.sess.thaw();
  assert.deepEqual(p.ran.slice(3), ['wakeQuiet'], 'thawing again sets it once more');
});

test('on without thawVisible: the page is never shown again, and freezing only sets the mark once — no other command, no other page call', async () => {
  const p = page({ thawQuiet: true });
  await p.sess.freeze();
  await p.sess.thaw();
  assert.deepEqual(p.sent, [FROZEN, ACTIVE]);
  assert.deepEqual(p.ran, ['wakeHold'], 'freezing hides the page too: the mark is set before it');
});

test('the page script: only with thawQuiet on does it carry the guard that stops those events while the mark is set', () => {
  const page = normalizeEngineOptions({ originUrl: 'http://example.test' }).page;
  const on = pageHelpers(Object.assign({}, page, { thawQuiet: true })), off = pageHelpers(page);
  const gate = (s) => /\n  if \((true|false)\) \{\n    if \(!window\.__xyWakeGuard\)/.exec(s); // 那一道前面的大门：开着才是 true
  assert.ok(gate(on), 'the guard is in the script');
  assert.equal(gate(on)[1], 'true', 'and its gate is open');
  assert.equal(gate(off)[1], 'false', 'off by default: the gate is shut, the guard is never installed');
  assert.match(on, /__xyQuietWake/);
  assert.match(on, /stopImmediatePropagation/);
  for (const ev of ['visibilitychange', 'focus', 'blur']) assert.ok(on.includes("'" + ev + "'"), 'the guard knows ' + ev);
});

test('the option: only a boolean, off by default; the collector service reads RBI_THAW_QUIET (only 1 counts)', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).thawQuiet, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', thawQuiet: true }).thawQuiet, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', thawQuiet: '1' }), /thawQuiet must be a boolean/);
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).thawQuiet, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_THAW_QUIET: '1' })).thawQuiet, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_THAW_QUIET: 'true' })).thawQuiet, false, 'only 1 counts');
});
