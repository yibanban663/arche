'use strict';
// 侦察只记读接口（没有开关：写操作始终不进自动放行表）。合成站点多一页 /poster：一打开先问一个平常的读接口，再往源站写一下（POST /api/thing）。
//   侦察模式下照旧什么都转（这一下写到了源站）；可学进清单的只有读的——读的在，POST /api/thing 不在（全局清单、这一页名下都不在）。
//   学完关掉侦察：清单里的页照旧给，这一页再打开时那个写接口不转（页面写的是 403），源站没有被写第二次。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

test('learning mode forwards what the page sends, as before, but a write never gets into the allow list — not globally, not under the page', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true, manifest: { learn: true, learnedAt: null, pages: {}, rules: {} } });
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const first = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/poster' } });
  assert.ok(first.status === 200 && first.json.ok === true, 'in learning mode every page is offered' + stack.tail());
  assert.equal(stack.origin.st.posts || 0, 1, 'the page wrote once while learning, and the edge forwarded it, as before');
  assert.match(first.json.html, /post 200/, 'the page saw its write answered' + stack.tail());
  const off = await stack.admin('POST', '/rbi/admin/learn', { on: false });
  assert.equal(off.status, 200);
  const m = (await stack.admin('GET', '/rbi/admin/state')).json.manifest;
  assert.ok(m.rules['GET /api/notifications/count'], 'the read call the page makes was learned into the global allow list (rules: ' + Object.keys(m.rules).join(', ') + ')');
  assert.deepEqual(Object.keys(m.rules).filter((k) => !/^(GET|HEAD|OPTIONS) /.test(k)), [], 'no write call in the global allow list');
  assert.equal(m.rules['POST /api/thing'], undefined, 'the write call the page made was not learned');
  assert.ok(m.pages['/poster'] && m.pages['/poster'].rules['GET /api/notifications/count'], 'the page is in the manifest with its read call');
  assert.equal(m.pages['/poster'].rules['POST /api/thing'], undefined, 'the write call is not under the page either');
  assert.deepEqual(Object.keys(m.pages['/poster'].rules).filter((k) => !/^(GET|HEAD|OPTIONS) /.test(k)), [], 'no write call under the page');
  const again = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/poster' } });
  assert.ok(again.status === 200 && again.json.ok === true, 'the page is still offered after learning' + stack.tail());
  assert.match(again.json.html, /post 403/, 'but its write is not forwarded any more' + stack.tail());
  assert.equal(stack.origin.st.posts || 0, 1, 'the origin was not written a second time');
});
