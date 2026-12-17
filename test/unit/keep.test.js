'use strict';
// 接着用他留着的那一页（edge/lib/keep.js）：他交来一串操作，接不接得上；带着骨架时算不算“他手上就是这一页”（RBI_KEEP_REAL，缺省关）。
//   缺省（关）：只有他不带骨架、或者那一页是刚替他备下的才接着用——预取、导航学习放宽一开，固定脚本每一回都带骨架，就只剩“刚备下的”那一种。
//   开着：他手上那一份是边缘发给他的真页、固定脚本又说这一串都是落到这一页以后做的（见 edge.js 的 heldReal）时也接着用
const test = require('node:test');
const assert = require('node:assert/strict');
const { carries, carryPlan } = require('../../edge/lib/keep');

const click = (id) => ({ kind: 'click', id, path: '0/' + id });
const input = (id, value) => ({ kind: 'input', id, path: '0/' + id, value });
const mine = (o) => Object.assign({ path: '/projects', applied: [], at: Date.now() }, o || {});
const OFF = { full: '/projects', keepReal: false }, PRE = Object.assign({}, OFF, { pre: 'a-b-c' }), BARE = Object.assign({}, PRE, { bare: true });
const ON = (o) => Object.assign({ full: '/projects', keepReal: true, pre: 'a-b-c', real: true }, o || {});

test('carries (moved here unchanged): the list with a few steps added on → only the new ones; a value changed in the middle → that value and the new ones; a click that changed → null', () => {
  assert.deepEqual(carries([], [click(1)]), { todo: [click(1)] });
  assert.deepEqual(carries([click(1)], [click(1), click(2)]), { todo: [click(2)] });
  assert.deepEqual(carries([input(3, 'an'), click(4)], [input(3, 'ir'), click(4)]), { todo: [input(3, 'ir')] });
  assert.equal(carries([click(1)], [click(9), click(2)]), null);
  assert.equal(carries([click(1), click(2)], [click(1)]), null);
});

test('no skeleton sent (as before the prefetch switches): the page he kept is used again, the whole list is to do — switch off or on', () => {
  for (const o of [OFF, ON()]) {
    assert.deepEqual(carryPlan(mine(), [click(1)], o), { todo: [click(1)] });
    assert.deepEqual(carryPlan(mine({ applied: [click(1)] }), [click(1), click(2)], o), { todo: [click(2)] });
  }
});

test('a skeleton is sent (prefetch / GO on), switch off: not used again — only the page got ready for him is (bare), as before', () => {
  assert.equal(carryPlan(mine(), [click(1)], PRE), null, 'a real page he holds: opened again');
  assert.equal(carryPlan(mine({ applied: [click(1)] }), [click(1), click(2)], PRE), null, 'something was done on it since: opened again');
  assert.deepEqual(carryPlan(mine(), [click(1)], BARE), { todo: [click(1)] }, 'the page got ready for him, nothing done on it yet');
  assert.equal(carryPlan(mine(), [click(1)], Object.assign({}, PRE, { real: true })), null, 'real alone does nothing while the switch is off');
});

test('a skeleton is sent, switch on: he holds the real page the edge sent him (real) → used again; he holds a filled page (not real) → opened again, as before', () => {
  assert.deepEqual(carryPlan(mine(), [click(1)], ON()), { todo: [click(1)] });
  assert.deepEqual(carryPlan(mine({ applied: [click(1)] }), [click(1), click(2)], ON()), { todo: [click(2)] });
  assert.equal(carryPlan(mine(), [click(1)], ON({ real: false })), null, 'a filled page: opened again, the skeleton is checked against a newly opened real page');
  assert.equal(carryPlan(mine({ applied: [click(1)] }), [click(1), click(2)], ON({ real: false })), null);
  assert.deepEqual(carryPlan(mine(), [click(1)], ON({ bare: true, real: false })), { todo: [click(1)] }, 'bare counts on its own');
});

test('the same button is on both pages (a navigation): what is matched is only what was done on this page — the list never starts with the click that took him here', () => {
  const on = ON({ full: '/admin' }), there = mine({ path: '/admin' }); // 他落到 /admin 以后这一页上什么都没做过
  assert.deepEqual(carryPlan(there, [click(7)], on), { todo: [click(7)] }, 'his click on that page is made (it looks just like the one that took him here)');
  const done = mine({ path: '/admin', applied: [click(7)] });
  assert.deepEqual(carryPlan(done, [click(7), click(7)], on), { todo: [click(7)] }, 'he clicks the same button again: only the new one is made');
  assert.deepEqual(carryPlan(done, [click(7)], on), { todo: [] }, 'nothing new since: nothing is made');
  assert.equal(carryPlan(done, [click(7)], Object.assign({}, PRE, { full: '/admin' })), null, 'switch off with a skeleton: opened again, as before');
});

test('another path than the one he asks for, or no kept page: nothing to use again', () => {
  assert.equal(carryPlan(mine({ path: '/admin' }), [click(1)], ON()), null);
  assert.equal(carryPlan(null, [click(1)], ON()), null);
});

test('a kept page without the new fields (written before this version): read as empty', () => {
  const old = { path: '/projects', applied: [click(1)], at: Date.now() };
  assert.deepEqual(carryPlan(old, [click(1), click(2)], ON()), { todo: [click(2)] });
});
