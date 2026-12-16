'use strict';
// 路径里哪一段算编号（edge/lib/ids.js）。清单、样子都按路径形态记，编号的段落记成 *：
//   认不出的编号会让带编号的请求看起来像“没学过的接口”被拒（页面收到 403，多半显示成“没有权限”），带编号的页像“没走过的页”打不开。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeIsId, shapeWith, shapeWithGiven } = require('../../edge/lib/ids');

const plain = makeIsId(false);
const shape = shapeWith(plain);

test('by default three styles are known, exactly as before: digits, long hex or a UUID, letters_digits', () => {
  for (const id of ['12', '00000012', '98765432101', '3f2a9c1e7b4d', '3f2a9c1e-7b4d-4e8a-9c1f-2d5b6a7e8c9d', 'proj_12', 'a_7', 'USER_42']) assert.equal(plain(id), true, id);
  for (const word of ['v1', 'meta', 'execution-logs', 'sessions', 'thinking', 'sha256', 'base64', 'utf8', '3f2a9c1e', 'settings', 'Settings', 'bKjIzMrA', 'aB3xY9kQ', 'k7m2n9q4z8w1', 'ctx_c1a8', '']) assert.equal(plain(word), false, word);
  assert.equal(shape('/projects/proj_12'), '/projects/*');
  assert.equal(shape('/projects/%31%32/logs'), '/projects/*/logs', 'a segment is read decoded, then judged');
  assert.equal(shape('/projects/proj_12/execution-logs'), '/projects/*/execution-logs');
  assert.equal(shape('/projects/bKjIzMrA'), '/projects/bKjIzMrA', 'a style nobody named stays as it is');
  assert.equal(shape(''), '/', 'nothing is the root');
});

test('with the mixed style on: 8 or more letters and digits with at least one of each are ids; words that merely carry a digit or a separator are not', () => {
  const isId = makeIsId(true);
  for (const id of ['aB3xY9kQ', 'k7m2n9q4z8w1', 'V1StGXR8Z5jdHi6BmyT', '00000012x', 'x1y2z3a4']) assert.equal(isId(id), true, id);
  for (const word of ['sha256', 'base64', 'iso8601', 'v1', 'ABCDEFGH', 'abcdefghijklmnop', 'a-b3xY9kQ', 'a_b3xY9kQ', 'execution-logs', 'settings']) assert.equal(isId(word), false, word);
  assert.equal(plain('aB3xY9kQ'), false, 'off by default');
});

test('the site may name its own styles: regular expressions or their writing; an id of a named style becomes * in the shape', () => {
  const isId = makeIsId(false, ['^(?=[a-z])(?=.*[A-Z])[A-Za-z]{8}$', /^[a-z0-9_-]{22}$/]);
  assert.equal(isId('bKjIzMrA'), true);
  assert.equal(isId('kTmWqzRb'), true);
  assert.equal(isId('f3q9x7m2p1c8v5b0n6z4ab'), true);
  assert.equal(isId('settings'), false, 'a word of the same length is not an id');
  assert.equal(isId('Settings'), false);
  for (const word of ['proj_12', '12']) assert.equal(isId(word), true, 'the three default styles still count: ' + word);
  assert.equal(shapeWith(isId)('/projects/bKjIzMrA/execution-logs'), '/projects/*/execution-logs');
  assert.equal(shapeWith(isId)('/assistant/sessions/f3q9x7m2p1c8v5b0n6z4ab'), '/assistant/sessions/*');
});

test('a named style that is not a usable regular expression is left out; a global or sticky one is used without that flag (its place would move between calls)', () => {
  const isId = makeIsId(false, ['(', 42, null, {}, /^[a-z]{8}$/g]);
  assert.equal(isId('bKjIzMrA'), false, 'the broken ones match nothing');
  assert.equal(isId('projects'), true, 'the workable one matches');
  assert.equal(isId('projects'), true, 'and again: a g flag is not kept');
  assert.equal(makeIsId(false, 'not a list')('projects'), false, 'not a list: ignored');
  assert.equal(makeIsId(false, undefined)('proj_12'), true);
});

test('ids the site itself handed this person (RBI_ID_OFFERED, the edge keeps them per person): a shape function made with them counts them and only them; the plain one is untouched', () => {
  const isId = makeIsId(false), plain = shapeWith(isId);
  const handed = new Set(['q7Lm2Xy9', 'x-wwww1-zzzzzz-1734567890123']);
  const shape = shapeWithGiven(isId, handed);
  assert.equal(shape('/items/q7Lm2Xy9'), '/items/*');
  assert.equal(shape('/items/x-wwww1-zzzzzz-1734567890123'), '/items/*', 'a style nobody named');
  assert.equal(shape('/items/q7Lm2Xy9/settings'), '/items/*/settings', 'only that segment');
  assert.equal(shape('/items/%71%37Lm2Xy9'), '/items/*', 'a segment is read decoded, then looked up');
  assert.equal(shape('/items/kTmWqzRb'), '/items/kTmWqzRb', 'a value he was not handed');
  assert.equal(shape('/projects/proj_12'), '/projects/*', 'the three default styles still count');
  assert.equal(shapeWithGiven(isId, new Set())('/items/q7Lm2Xy9'), '/items/q7Lm2Xy9', 'he was handed nothing');
  assert.equal(shapeWithGiven(isId, null)('/items/q7Lm2Xy9'), '/items/q7Lm2Xy9', 'no set');
  // 老的那一个一个字没动：不知道这些值，也不看多传进来的参数（有的地方拿它当 map 的回调，序号、整个数组会跟着传进来）
  assert.equal(plain('/items/q7Lm2Xy9'), '/items/q7Lm2Xy9', 'the plain one does not know them');
  assert.deepEqual(['/items/q7Lm2Xy9', '/items/kTmWqzRb', '/items/q7Lm2Xy9'].map(plain), ['/items/q7Lm2Xy9', '/items/kTmWqzRb', '/items/q7Lm2Xy9'], 'through map: the index is not taken for a set');
  assert.equal(plain('/items/q7Lm2Xy9', 1, ['x']), '/items/q7Lm2Xy9');
  assert.equal(plain('/items/q7Lm2Xy9', handed), '/items/q7Lm2Xy9', 'a set passed to the plain one changes nothing');
});
