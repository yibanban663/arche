'use strict';
// 这一页往常有几个数据请求（边缘 edge/lib/calls.js）：只记个数，按“角色|页面形态”分开；最近几次都一样才认，说大了不要紧、说小了会拍到半截。
//   plan：这一回怎么等。纯计算
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCallLog, plan } = require('../../edge/lib/calls');

test('nothing is said until the last few rounds all say the same; one round with another number in them and nothing is said again', () => {
  const log = createCallLog({ need: 3 });
  assert.equal(log.expect('admin|/reports'), null, 'nothing noted yet');
  log.note('admin|/reports', 7);
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), null, 'two rounds are not enough to call it usual');
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), 7);
  log.note('admin|/reports', 5);
  assert.equal(log.expect('admin|/reports'), null, 'one round with fewer calls: not the same any more, nothing is said (it must not go on saying 7 and stop waiting early)');
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), null, 'still not three the same in a row');
  log.note('admin|/reports', 7);
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), 7, 'three in a row again');
  log.note('admin|/reports', 9);
  log.note('admin|/reports', 9);
  log.note('admin|/reports', 9);
  assert.equal(log.expect('admin|/reports'), 9, 'the page changed its ways: the new number, once it is the one seen three times running');
  assert.equal(log.expect('admin|/users'), null, 'another page: nothing noted');
  assert.equal(log.expect('viewer|/reports'), null, 'another role: nothing noted for it either');
});

test('a page whose number goes up and down never gets one said for it: it is always waited for the careful way, never quickly and never half done', () => {
  const log = createCallLog({ need: 3 });
  for (let i = 0; i < 20; i++) log.note('a|/map', i % 2 ? 143 : 150);
  assert.equal(log.expect('a|/map'), null);
});

test('only the last few rounds are kept: what is said follows them', () => {
  const log = createCallLog({ keep: 3, need: 3 });
  for (const n of [9, 9, 9, 7]) log.note('a|/p', n);
  assert.equal(log.expect('a|/p'), null, 'a 7 came in: not three the same');
  log.note('a|/p', 7);
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), 7, 'three 7s in a row (the 9s have fallen out)');
});

test('a number that is not a count is not noted, and there is a limit to how many pages are remembered', () => {
  const log = createCallLog({ need: 3, maxKeys: 2 });
  log.note('a|/p', 4);
  log.note('a|/p', NaN);
  log.note('a|/p', -1);
  log.note('a|/p', 'x');
  log.note('a|/p', undefined);
  log.note('a|/p', 4);
  log.note('a|/p', 4);
  assert.equal(log.expect('a|/p'), 4, 'only the real counts were noted (three of them)');
  log.note('b|/p', 3);
  log.note('c|/p', 2);
  assert.equal(log.size(), 2, 'no more than the limit');
  assert.equal(log.expect('a|/p'), null, 'the first one remembered is the first one forgotten');
  assert.equal(log.expect('c|/p'), null, 'noted once: nothing said yet');
});

// 这一回怎么等
const O = { long: 600, short: 150, base: 300 };

test('plan: with no long window nothing is put on the job at all — a short one on its own does nothing either, the count would be learnt off half-done pages', () => {
  const log = createCallLog({ need: 2 });
  for (let i = 0; i < 3; i++) log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', { long: 300, short: 150, base: 300 }), {}, 'long window not above the window: nothing, however sure the number is');
  assert.deepEqual(plan(log, 'a|/p', { long: 200, short: 150, base: 300 }), {}, 'a long window below the window is no long window');
  assert.deepEqual(plan(log, 'a|/p', {}), {}, 'nothing named: nothing');
});

test('plan: with a long window — while the usual number is not known yet the job carries the long window; once it is known, the number, and the short window for after it', () => {
  const log = createCallLog({ need: 2 });
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'nothing noted: wait the careful way (learning)');
  log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'one round: still learning');
  log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', O), { expectCalls: 7, quiet: 150 }, 'known: the number, and the short window for once it is reached');
  assert.deepEqual(plan(log, 'a|/p', { long: 600, base: 300 }), { expectCalls: 7 }, 'no short window named: after the number only the ordinary one, so nothing is put on the job for it');
  assert.deepEqual(plan(log, 'a|/p', { long: 600, short: 300, base: 300 }), { expectCalls: 7 }, 'a “short” window that is not below the window is no short window');
  assert.deepEqual(plan(log, 'b|/p', O), { quiet: 600 }, 'another page: learning, whatever is known about this one');
  log.note('a|/p', 5);
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'the number stopped being the same: back to the careful way until it settles again');
});
