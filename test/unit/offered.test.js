'use strict';
// 编号不用人写（edge/lib/offered.js，RBI_ID_OFFERED）。认法认不出的一段，是这个站自己交给这个人的，就当它是编号：
//   交给 = 出现在发给他的页面的站内链接里，或者出现在转给他的数据答复里。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOffered, idLike } = require('../../edge/lib/offered');

test('what looks like an id: 8 to 40 characters of letters, digits, - and _ with letters and digits both, and not a word carrying a small number', () => {
  for (const v of ['q7Lm2Xy9', 'a-bbbb1-cccccc-1734567890123', 'V1StGXR8Z5jdHi6BmyT', 'k7m2n9q4z8w1', 'a1b2c3d4e5', '00000012x', 'a_b-12cd', 'item123456', 'a-bbbb1-cccccc-1734567890123-12345678901']) assert.equal(idLike(v), true, v);
  for (const v of ['settings', 'execution-logs', 'kTmWqzRb', '12345678', '00000012', '', 'a1', 'q7Lm2Xy', 'sha256', 'base64', 'iso8601', 'page2items', 'oauth2callback', 'execution2logs', 'has space1', 'file1.txt', 'q7Lm2Xy9/x', 'x'.repeat(39) + '7', 'a-bbbb1-cccccc-1734567890123-123456789012', 'x7'.repeat(21), 42, null, undefined, {}]) assert.equal(idLike(v), false, String(v));
});

test('links in a page he was given: in-site paths only; their id-like segments are kept for him, words and other sites’ paths are not', () => {
  const o = createOffered();
  o.page('alice', '<nav><a href="/items/q7Lm2Xy9">open</a><a href="/items/a-bbbb1-cccccc-1734567890123">open</a><a href="/projects">Projects</a><a href="/items/page2items">word</a>'
    + '<a href="//elsewhere.example/x9x9x9x9">out</a><a href="https://elsewhere.example/y8y8y8y8">out</a><a href="/items/q7Lm2Xy9?tab=2#x">tab</a></nav>');
  const s = o.set('alice');
  assert.ok(s && s.has('q7Lm2Xy9') && s.has('a-bbbb1-cccccc-1734567890123'), 'the two ids');
  assert.equal(s.size, 2, 'words and other sites’ paths are not kept: ' + [...s].join(','));
  assert.equal(o.set('bob'), null, 'a person who was given nothing');
  assert.equal(o.set(''), null, 'nobody');
  assert.equal(o.page('', '<a href="/items/q7Lm2Xy9">open</a>'), undefined);
  assert.equal(o.set(''), null, 'nothing is kept for a person who is not named');
  assert.equal(o.page('alice', 42), undefined);
  assert.equal(o.page('carol', 'x'.repeat(9 * 1024 * 1024)), undefined, 'too big to look at');
  assert.equal(o.set('carol'), null);
  assert.equal(o.page('carol', '<p>no links here</p>'), undefined);
  assert.equal(o.set('carol'), null, 'nothing to keep: no set is made');
});

test('answers forwarded to him: string values deep inside the JSON, up to a depth and a count; broken, big or non-JSON bodies are skipped', () => {
  const o = createOffered();
  const body = { items: [{ id: 'q7Lm2Xy9', name: 'Item one', tags: ['settings', 'a-bbbb1-cccccc-1734567890123'] }], url: '/items/z9z9z9z9', n: 12, ok: true, deep: { a: { b: { c: { d: { e: { id: 'k7m2n9q4z8w1' } } } } } } };
  o.json('alice', Buffer.from(JSON.stringify(body)));
  const s = o.set('alice');
  assert.deepEqual([...s].sort(), ['a-bbbb1-cccccc-1734567890123', 'k7m2n9q4z8w1', 'q7Lm2Xy9'], 'ids, not words, not parts of an address in a value');
  o.json('bob', Buffer.from('not json'));
  assert.equal(o.set('bob'), null, 'not JSON');
  o.json('bob', Buffer.from(JSON.stringify({ id: 'q7Lm2Xy9' }).slice(0, 4)));
  assert.equal(o.set('bob'), null, 'truncated JSON');
  o.json('bob', Buffer.alloc(3 * 1024 * 1024, 32));
  assert.equal(o.set('bob'), null, 'too big');
  o.json('bob', Buffer.from([0xff, 0xfe, 0xfd]));
  assert.equal(o.set('bob'), null, 'not text');
  assert.equal(o.json('bob', null), undefined);
  assert.equal(o.json('bob', Buffer.alloc(0)), undefined);
  const many = { list: [] };
  for (let i = 0; i < 400; i++) many.list.push({ id: 'k7m2n9q4z' + String(1000 + i) });
  o.answer('carol', many);
  assert.equal(o.set('carol').size, 300, 'a count limit per answer');
});

test('each person has his own; a set is capped; the people who were given something longest ago are forgotten first', () => {
  const o = createOffered({ per: 3, owners: 2 });
  o.page('alice', '<a href="/items/q7Lm2Xy9">a</a><a href="/items/a-bbbb1-cccccc-1734567890123">b</a><a href="/items/V1StGXR8Z5jdHi6BmyT">c</a><a href="/items/k7m2n9q4z8w1">d</a>');
  assert.equal(o.set('alice').size, 3, 'capped');
  o.page('bob', '<a href="/items/00000012x">e</a>');
  assert.deepEqual([...o.set('bob')], ['00000012x']);
  assert.equal(o.size(), 2);
  o.page('alice', '<a href="/items/k7m2n9q4z8w1">d</a>');
  o.page('carol', '<a href="/items/a1b2c3d4e5">f</a>');
  assert.equal(o.size(), 2, 'the cap on people');
  assert.equal(o.set('bob'), null, 'bob was given something longest ago: forgotten');
  assert.ok(o.set('alice').has('k7m2n9q4z8w1') && !o.set('alice').has('q7Lm2Xy9') && o.set('alice').size === 3, 'full: the oldest one makes room for the new one');
  assert.deepEqual([...o.set('carol')], ['a1b2c3d4e5']);
  assert.equal(createOffered({ per: 0 }).set('alice'), null, 'a zero option means the defaults');
});
