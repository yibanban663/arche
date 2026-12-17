'use strict';
// 只发变了的那一块：一份里最多几处（edge/lib/delta.js 的 diff，第四个参数 maxOps；edge/edge.js 按 RBI_DELTA_MAX_OPS 给，缺省 400 = 和以前一样）。
//   合成的两份正文：一张 900 行的表，头 600 行每行末尾那个格子里的字换了一个（600 处，每处都很小），后 300 行（长行）没动
//   ① 不给上限：过 400 处就改发整份（null，info.over 是 ops）——和以前一样
//   ② 给 1000：算得出 600 处，每处是那一格新的那段；带结构指纹
//   ③ 给 1000 也过不了字节那一关：变的加起来超过新的一份的三成，照旧 null（info.over 是 bytes）
//   ④ 给 100（比缺省还小）：600 处过了它，照旧整份
// 纯计算，不碰浏览器、不碰网络
const test = require('node:test');
const assert = require('node:assert/strict');
const delta = require('../../edge/lib/delta');

const pad = 'p'.repeat(200);
const rows = (changed, text) => { let h = '<table><tbody>'; for (let i = 0; i < 900; i++) h += '<tr class="row"><td class="name">Item ' + i + '</td><td class="state">' + (i < 600 ? (changed ? text : 'open') : 'row ' + i) + '</td>' + (i < 600 ? '' : '<td class="desc">' + pad + '</td>') + '</tr>'; return h + '</tbody></table>'; };
const base = rows(false), next = rows(true, 'done');

test('no limit given (as before): past 400 places it is the whole page again — null, and info says why', () => {
  const info = {};
  assert.equal(delta.diff(base, next, info), null);
  assert.equal(info.over, 'ops');
  assert.ok(info.bytes > 0);
});

test('a higher limit (1000): the 600 places are worked out, each one the new piece of that cell, with the structure fingerprint', () => {
  const info = {};
  const d = delta.diff(base, next, info, 1000);
  assert.ok(d, 'a delta was worked out');
  assert.equal(d.ops.length, 600, 'one place per changed cell');
  assert.equal(info.over, undefined, 'nothing was over');
  for (const op of d.ops) { assert.equal(op.h, 'done', 'the new text of that cell'); assert.equal(op.f, 0); assert.equal(op.n, 1); assert.ok(typeof op.p === 'string' && op.p.length > 0, 'where it goes'); }
  assert.equal(typeof d.fp, 'string');
  assert.equal(delta.diff(base, next, {}, 400), null, 'the default 400 is unchanged');
});

test('a higher limit does not get past the bytes rule: changes adding up to more than a third of the new page are still the whole page', () => {
  const info = {};
  const big = rows(true, 'x'.repeat(400));
  assert.equal(delta.diff(base, big, info, 1000), null);
  assert.equal(info.over, 'bytes');
});

test('a lower limit (100) is honoured: 600 places are over it', () => {
  const info = {};
  assert.equal(delta.diff(base, next, info, 100), null);
  assert.equal(info.over, 'ops');
});
