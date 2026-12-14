'use strict';
// 带编号的页和请求。清单、样子都按路径形态记（编号的段落记成 *）。通用的认法只认三种编号（纯数字、长的十六进制、字母_数字）；
//   站点的编号是别的写法时，带编号的页打不开（404“没开放”）、带编号的请求被拒（页面收到 403，多半显示成“没有权限”）——账号其实有权限。
//   两个办法，都缺省关着：站点配置点名编号的写法（ids）；RBI_ID_STYLES=1 多认一种通用的写法（8 位以上字母数字混排）。
// 合成站点多一页 /items/<8 位>：问 /api/items/<编号>，把名字写出来。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const MIXED = 'q7Lm2Xy9'; // 字母数字混排
const LETTERS = 'kTmWqzRb'; // 大小写混着的字母，通用的认法不认

// 学一次（侦察模式）：纯数字的编号谁认得出来，清单里记下这一页、这个接口的形态（连同列表那一页）；然后关掉侦察
async function learned(stack, who) {
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/items/00000012' } });
  assert.ok(r.status === 200 && r.json.ok === true && r.json.html.includes('Item 00000012'), 'learned from a numeric id' + stack.tail());
  assert.equal((await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } })).status, 200, 'learned the list page too' + stack.tail());
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
}
const hits = (stack, id) => stack.origin.st.hits['/api/items/' + id] || 0;

test('by default nothing changes: a page whose id is written a way nobody named is not offered, as before', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true });
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  await learned(stack, a1);
  for (const id of [MIXED, LETTERS]) {
    const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + id } });
    assert.ok(r.status === 404, id + ': not offered' + stack.tail());
    assert.equal(hits(stack, id), 0, 'nothing was asked of the origin');
  }
  // 被拒的请求按原因计数，原因是固定的一种叫法：这一页问的接口清单里没有
  const d = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects?n=1' } });
  assert.equal(d.status, 200, stack.tail());
  const by = (await stack.admin('GET', '/rbi/admin/state')).json.stats.deniedBy;
  assert.ok(by && Object.keys(by).length === 1 && by['not in the manifest'] >= 1, 'counted by reason, and nothing but that reason: ' + JSON.stringify(by) + stack.tail());
});

test('the site names how its ids are written: the page is offered, its data call is forwarded — the person has the permission he has on the origin', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true, siteIds: '^(?=[a-z])(?=.*[A-Z])[A-Za-z]{8}$' });
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  await learned(stack, a1);
  const before = (await stack.admin('GET', '/rbi/admin/state')).json.stats.denied;
  const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + LETTERS } });
  assert.ok(r.status === 200 && r.json.ok === true, 'offered' + stack.tail());
  assert.ok(r.json.html.includes('Item ' + LETTERS), 'his item: the call was forwarded, not refused' + stack.tail());
  assert.ok(!r.json.html.includes('class="err"'), 'the page did not end up in its failed state');
  assert.equal(hits(stack, LETTERS), 1, 'the origin was asked once');
  assert.equal((await stack.admin('GET', '/rbi/admin/state')).json.stats.denied, before, 'nothing refused');
  const r2 = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + MIXED } });
  assert.ok(r2.status === 404, 'a style the site did not name is still not offered' + stack.tail());
  const word = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/settings' } });
  assert.equal(word.status, 404, 'a word of the same length is not an id');
});

test('RBI_ID_STYLES=1: one more generic style is known — 8 or more letters and digits with at least one of each', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true, idStyles: true });
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  await learned(stack, a1);
  const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + MIXED } });
  assert.ok(r.status === 200 && r.json.ok === true && r.json.html.includes('Item ' + MIXED), 'offered and forwarded' + stack.tail());
  assert.equal(hits(stack, MIXED), 1);
  const r2 = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + LETTERS } });
  assert.equal(r2.status, 404, 'letters alone are not that style' + stack.tail());
});
