'use strict';
// 只发变了的那一块（RBI_DELTA）的纯计算部分：两份净化好的正文 → 哪几处变了。数据都是合成的。
// 每一条都把算出来的几处照着手上那一份放回去（位置、第几个子节点起几个），放完写出来的必须和新的一份一字不差
const test = require('node:test');
const assert = require('node:assert/strict');
const delta = require('../../edge/lib/delta');
const html = require('../../edge/lib/html');

const cano = (text) => html.serialize(html.parse(text));
// 照着手上那一份放回去（和 public/rbi.js 的 patched 同一个规矩：同一个元素里的几段从后往前放）
function applied(baseText, ops) {
  const root = { tag: '#', a: [], c: html.parse(baseText) };
  const at = (path) => { let el = root; for (const part of String(path || '').split('/').filter(Boolean)) { el = html.kids(el)[+part]; if (!el) throw new Error('no element at ' + path); } return el; };
  const targets = ops.map((o) => at(o.p));
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i], el = targets[i];
    if (o.a) { el.a = o.a.map((p) => [p[0], p[1]]); continue; }
    el.c.splice(o.f, o.n, ...html.parse(o.h));
  }
  return html.serialize(root.c);
}
// 一页：几行。元素编号是引擎盖在源站元素上的（lib/page-helpers.js）：行还在，编号就不变；多一行少的行不影响别的行
const page = (rows, extra) => '<div id="app" class="app"><nav class="menu"><a href="/a">A</a><a href="/b">B</a></nav><h1 class="title">' + (extra || 'Title') + '</h1><table class="grid"><tbody>' + rows.map((r) => '<tr class="row" data-xy-id="r' + r.id + '"><td class="cell">' + r.t + '</td><td class="cell"><a href="/x/' + r.id + '">open</a></td></tr>').join('') + '</tbody></table></div>';
const row = (id, t) => ({ id, t });
const one = row(1, 'one'), two = row(2, 'two'), three = row(3, 'three'), four = row(4, 'four'), zero = row(9, 'zero');
const check = (a, b, want) => { const d = delta.diff(a, b); assert.ok(d, 'a diff was expected'); assert.equal(applied(a, d.ops), cano(b)); if (want) want(d); return d; };

test('一样的一份：一处都没有', () => {
  const p = page([one, two, three]);
  assert.deepEqual(delta.diff(p, p), { ops: [], bytes: 0, fp: delta.finger(html.parse(p)) });
  assert.deepEqual(delta.diff('', ''), { ops: [], bytes: 0, fp: '0:9' });
});

test('一个格子里的字变了：只换那一段', () => {
  const a = page([one, two, three]);
  const d = check(a, page([one, row(2, 'TWO'), three]), (d) => assert.equal(d.ops.length, 1));
  assert.equal(d.ops[0].h, 'TWO');
  assert.equal(d.ops[0].n, 1);
  assert.ok(d.bytes < 40, 'small: ' + d.bytes);
});

test('一个元素的属性变了：给它新的属性整份，里面的都不动', () => {
  const a = page([one]);
  const d = check(a, page([one]).replace('<div id="app" class="app">', '<div id="app" class="app busy" data-open="1">'), (d) => assert.equal(d.ops.length, 1));
  assert.deepEqual(d.ops[0], { p: '0', a: [['id', 'app'], ['class', 'app busy'], ['data-open', '1']] });
});

test('列表前面多了一行：后面的行还对着原来那一行，只多一段', () => {
  const a = page([one, two, three]);
  const d = check(a, page([zero, one, two, three]), (d) => assert.equal(d.ops.length, 1));
  assert.equal(d.ops[0].n, 0);
  assert.match(d.ops[0].h, /zero/);
});

test('列表中间少了一行、最后一行换了字：两处', () => {
  const a = page([one, two, three, four]);
  check(a, page([one, three, row(4, 'FOUR')]), (d) => assert.equal(d.ops.length, 2));
});

test('里面一层整块换了：一段', () => {
  const a = page([one, two]);
  check(a, page([one, two]).replace('<h1 class="title">Title</h1>', '<h1 class="title">Title</h1><p class="note">added <b>later</b></p>'), (d) => assert.equal(d.ops.length, 1));
});

test('图形里大小写的元素名照旧，属性里带前缀的照旧', () => {
  const a = '<svg width="10" height="10"><defs><linearGradient id="g"></linearGradient><clipPath id="c"></clipPath></defs><use xlink:href="#g"></use><rect fill="url(#g)"></rect></svg>';
  const b = a.replace('<rect fill="url(#g)">', '<rect fill="url(#c)" class="on">');
  check(a, b, (d) => assert.equal(d.ops.length, 1));
});

test('变得太多、太大的不算：回 null', () => {
  const a = page(Array.from({ length: 40 }, (v, i) => row(i, 'row ' + i)));
  const b = page(Array.from({ length: 40 }, (v, i) => row(i, 'changed '.repeat(40) + i)));
  assert.equal(delta.diff(a, b), null); // 每一行都换成了长得多的一段，加起来超过三成
  check(a, '<div>something else entirely</div>', (d) => { assert.equal(d.ops.length, 2); assert.deepEqual(d.ops[0].a, []); assert.equal(d.ops[1].p, '0'); assert.equal(d.ops[1].n, 3); }); // 新的一份很小：最外面那一层还是它，属性清空、里面的整段换成新的
});

test('数结构：元素个数和标签次序压成一行，文字、属性不算', () => {
  const p = page([one]);
  assert.equal(delta.finger(html.parse(p)), delta.finger(html.parse(page([row(1, 'changed')]))));
  assert.notEqual(delta.finger(html.parse(p)), delta.finger(html.parse(page([one, two]))));
  assert.match(delta.finger(html.parse(p)), /^[1-9][0-9]*:-?[0-9]+$/);
});
