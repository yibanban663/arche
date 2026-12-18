'use strict';
// 发给访客的文档记在他名下（edge/lib/docs.js）。三条都不启动浏览器。
//   ① 缺省（旧行为，钉住）：预取替他先备着的那几份（spare）和他真正要的记在同一摊里，每个会话只留最近 6 份——预取发出去 6 份，他正在看的那一份就被挤出去了，带着编号回来找不到
//   ② 开着（separate）：两摊分开——预取发得再多，他正在看的那一份还在；预取那一摊自己也只留最近 6 份
//   ③ 按内容指纹记的那一份：会话里那一摊已经没有它了，照旧认得
const test = require('node:test');
const assert = require('node:assert/strict');
const docs = require('../../edge/lib/docs');

const page = (n) => ({ html: '<p>' + n + '</p>', path: '/' + n });
const six = (s, o) => { for (let i = 0; i < 6; i++) docs.note(s, page('prefetched ' + i), Object.assign({ spare: true }, o)); };

test('a document gets a number of its own when it is first noted; noting it again keeps that number', () => {
  const s = { owner: 'u1' }, r = page('a');
  const id = docs.note(s, r, {});
  assert.equal(typeof id, 'string', 'a number');
  assert.equal(id.length, 10, 'ten characters');
  assert.equal(r.id, id, 'the number is written on the document');
  assert.equal(docs.note(s, r, {}), id, 'the same number the second time');
  assert.equal(docs.of(s, id), r, 'found by it');
  assert.equal(docs.of(s, 'nope'), null, 'a number that was never given: nothing');
  assert.equal(docs.of(s, undefined), null, 'no number: nothing');
});

test('off (the default, as before): the ones prefetched for him share his list — six of them push out the page he is on', () => {
  const s = { owner: 'u1' }, mine = page('the page he is on');
  const id = docs.note(s, mine, { spare: false });
  six(s, { separate: false });
  assert.equal(docs.of(s, id), null, 'his own page is no longer there: the prefetched ones took his list' );
  assert.equal(s.spares, undefined, 'no second list');
});

test('on: the ones prefetched for him are kept apart — however many go out, the page he is on is still there; that list keeps only the latest six itself', () => {
  const s = { owner: 'u1' }, mine = page('the page he is on');
  const id = docs.note(s, mine, { spare: false, separate: true });
  six(s, { separate: true });
  assert.equal(docs.of(s, id), mine, 'the page he is on is still there');
  assert.equal(s.docs.size, 1, 'nothing prefetched went into his own list');
  assert.equal(s.spares.size, 6, 'the prefetched ones keep to their own list, the latest six');
  const seventh = page('prefetched 6');
  const seventhId = docs.note(s, seventh, { spare: true, separate: true });
  assert.equal(s.spares.size, 6, 'still six');
  assert.equal(docs.of(s, seventhId), seventh, 'the newest prefetched one is there');
});

test('by content number: found through the numbers list when the session list no longer has it', () => {
  const numbers = new Map([['u1|abc123', { r: page('by number'), at: 1 }]]);
  const s = { owner: 'u1' };
  assert.equal(docs.of(s, 'abc123', numbers).path, '/by number', 'his own, by content number');
  assert.equal(docs.of({ owner: 'u2' }, 'abc123', numbers), null, "somebody else's number is no number of his");
});
