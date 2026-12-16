'use strict';
// 带编号的页和请求。清单、样子都按路径形态记（编号的段落记成 *）。通用的认法只认三种编号（纯数字、长的十六进制、字母_数字）；
//   站点的编号是别的写法时，带编号的页打不开（404“没开放”）、带编号的请求被拒（页面收到 403，多半显示成“没有权限”）——账号其实有权限。
//   三个办法，都缺省关着：站点配置点名编号的写法（ids）；RBI_ID_STYLES=1 多认一种通用的写法（8 位以上字母数字混排）；
//   RBI_ID_OFFERED=1 编号不用人写——这个站自己交给这个人的（答复里的、发给他的页面的链接里的）像编号的那几段就算编号。只管请求；页照旧。
// 合成站点多一页 /items/<编号>：问 /api/items/<编号>，把名字写出来。st.itemIdsByUser / st.itemIdsStatic：把几个编号交给这个人（见 support/stack.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId } = require('../support/stack');

const MIXED = 'q7Lm2Xy9'; // 字母数字混排
const LETTERS = 'kTmWqzRb'; // 大小写混着的字母，通用的认法不认
const HYPH = 'x-wwww1-zzzzzz-1734567890123'; // 小写字母（十六进制以外的）、数字、横线：哪个认法都没点名的写法
const NOT_MINE = 'n0t-m1ne-00'; // 没交给他的
const OTHER = 'z5Yk8Ww3'; // 另一个人的
const WORD = 'page2items'; // 一个带数字的词：交给他了也不当编号
const click = (stack, who, html, id) => stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: pathOfId(html, id) }] } }); // 点他这一页上的一个按钮。位置一律从他新打开的那一页上数：和上一串操作对不上时，边缘把这一页重新打开、整串重放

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

test('by default an id nobody named is still refused, even when the site itself handed it to this person in an answer', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true });
  t.after(() => stack.stop());
  stack.origin.st.itemIdsByUser = { admin1: { shown: [MIXED, HYPH] } };
  const a1 = await stack.login('admin1');
  await learned(stack, a1);
  const html = (await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } })).json.html;
  assert.ok(html.includes('data-id="' + HYPH + '"'), 'the answer carried his ids; the page shows a button for each' + stack.tail());
  for (const [id, btn] of [[MIXED, 'offer-0'], [HYPH, 'offer-1']]) {
    const c = await click(stack, a1, html, btn);
    assert.ok(c.status === 200 && c.json.ok === true && c.json.html.includes('class="err"'), id + ': the call was not forwarded — the page is in its failed state, as before' + stack.tail());
    assert.equal(hits(stack, id), 0, 'nothing was asked of the origin');
  }
});

test('RBI_ID_OFFERED=1: an id the site itself handed this person in an answer is an id — the call is forwarded and counted under the shape; ids nobody handed him, words and other people’s ids are not', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true, idOffered: true });
  t.after(() => stack.stop());
  stack.origin.st.itemIdsByUser = { admin1: { shown: [MIXED, HYPH, WORD] }, admin2: { shown: [OTHER] } }; // 页面上另有两个固定编号的按钮：offer-x（谁也没拿到过）、offer-y（admin1 的那一个）
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2');
  await learned(stack, a1);
  const state = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const html = (await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } })).json.html;
  assert.ok(html.includes('data-id="' + MIXED + '"') && html.includes('data-id="' + HYPH + '"'), 'the page shows a button for each of his items' + stack.tail());
  assert.equal((await state()).stats.denied, 0);
  for (const [id, btn] of [[MIXED, 'offer-0'], [HYPH, 'offer-1']]) {
    const c = await click(stack, a1, html, btn);
    assert.ok(c.status === 200 && c.json.ok === true && c.json.html.includes('Item ' + id), id + ': forwarded — the page shows his item' + stack.tail());
    assert.ok(!c.json.html.includes('class="err"'), 'not the failed state');
  }
  assert.equal(hits(stack, MIXED), 1);
  assert.equal(hits(stack, HYPH), 1);
  assert.equal((await state()).stats.denied, 0, 'nothing refused');
  const counters = (await state()).counters;
  assert.equal(counters['GET /api/items/*'], 3, 'counted under the shape, with the one from learning');
  assert.ok(!Object.keys(counters).some((k) => k.includes(MIXED) || k.includes(HYPH)), 'the ids themselves are not kept in the counters');
  // 没交给他的；交给他的一个词：照旧不转
  for (const [id, btn] of [[NOT_MINE, 'offer-x'], [WORD, 'offer-2']]) {
    const c = await click(stack, a1, html, btn);
    assert.ok(c.status === 200 && c.json.ok === true && c.json.html.includes('class="err"'), id + ': still refused' + stack.tail());
    assert.equal(hits(stack, id), 0, 'the origin was not asked');
  }
  const st = await state();
  assert.equal(st.stats.denied, 2, 'counted as refused, by reason');
  assert.deepEqual(Object.keys(st.stats.deniedBy), ['not in the manifest']);
  // 别人手里的不算他的
  const html2 = (await stack.req('POST', '/rbi/page', { cookie: a2.cookie, body: { path: '/projects' } })).json.html;
  assert.ok(html2.includes('data-id="' + OTHER + '"'), 'admin2’s page shows his own item' + stack.tail());
  const c2 = await click(stack, a2, html2, 'offer-0');
  assert.ok(c2.status === 200 && c2.json.html.includes('Item ' + OTHER), 'admin2’s own item: forwarded' + stack.tail());
  const c3 = await click(stack, a2, html2, 'offer-y');
  assert.ok(c3.json.html.includes('class="err"') && hits(stack, MIXED) === 1, 'admin1’s id is not admin2’s: still refused, the origin was not asked again' + stack.tail());
  // 带编号的那一页本身整页打开：这一版没有放宽
  assert.equal((await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/items/' + HYPH } })).status, 404, 'opening the item page itself is not widened' + stack.tail());
});

test('RBI_ID_OFFERED=1: handed to him in the links of a page he was given — the same; a word in a link is not an id', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true, idOffered: true });
  t.after(() => stack.stop());
  stack.origin.st.itemIdsStatic = [MIXED, HYPH, WORD];
  const a1 = await stack.login('admin1');
  await learned(stack, a1);
  const html = (await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } })).json.html;
  assert.ok(html.includes('href="/items/' + HYPH + '"') && html.includes('href="/items/' + WORD + '"'), 'the page carries links to the items' + stack.tail());
  for (const [id, btn, isId] of [[MIXED, 'offer-0', true], [HYPH, 'offer-1', true], [WORD, 'offer-2', false]]) {
    const c = await click(stack, a1, html, btn);
    assert.ok(c.status === 200 && c.json.ok === true, stack.tail());
    if (isId) assert.ok(c.json.html.includes('Item ' + id) && !c.json.html.includes('class="err"'), id + ': forwarded' + stack.tail());
    else assert.ok(c.json.html.includes('class="err"') && hits(stack, id) === 0, 'a word in a link is not an id: still refused, the origin was not asked');
  }
});
