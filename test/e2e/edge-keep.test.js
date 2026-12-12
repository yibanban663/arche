'use strict';
// 一个人收完的那一页留着（引擎的 keepAliveMs；线上是收 DOM 的服务的 RBI_KEEP_PAGE_MS），在整套边缘里：
//   他带着操作的下一次请求接着用他留着的那一页，不用重新打开；浏览器的前进、后退回到刚离开的那一页，上一次那一份原样再给他，不找引擎；
//   整页打开（刷新）要的是新收的；别的人、没登录的人、为抠样子收的页，都拿不到、也都不留
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, sleep } = require('../support/stack');
const rows = (json) => (((/<tbody class="rows"[^>]*>([\s\S]*?)<\/tbody>/.exec(String(json && json.html)) || [])[1] || '').match(/<tr[ >]/g) || []).length;

test('a visitor’s page is kept for his next action, and for nobody else', { timeout: 300000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const act = (who, base, actions) => stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base, actions } });
  const eng = () => stack.engineStats();
  const a = await stack.login('admin1'), b = await stack.login('admin2');

  // 没登录的人只有登录页：收完不留
  assert.equal((await stack.req('GET', '/login')).status, 200);
  assert.ok(await stack.until(() => eng().active === 0, 15000, 100), 'the login page is closed after it was taken' + stack.tail());
  assert.equal(eng().kept, 0, 'a page for somebody who is not logged in is never kept');

  // 第一个来的人：为他收一页，收完留着
  const first = await open(a, '/projects');
  assert.equal(first.json.ok, true, stack.tail());
  assert.ok(first.json.html.includes('Alpha'), 'his own rows');
  assert.ok(await stack.until(() => eng().kept === 1, 15000, 100), 'his page is kept for him' + stack.tail());

  // 他点一下：接着用他留着的那一页，不重新打开
  const reused = eng().reused;
  const clicked = await act(a, '/projects', [{ kind: 'click', path: pathOfId(first.json.html, 'more') }]);
  assert.equal(clicked.json.ok, true, stack.tail());
  assert.equal(clicked.json.drop, undefined, 'replayed');
  assert.equal(eng().reused, reused + 1, 'his next action used the page kept for him');
  assert.ok(!clicked.json.html.includes('Bravo'), 'and it is his page: nobody else’s rows');

  // 浏览器退回到这一页，可他在这一页上做过操作了：不把上一次那一份原样给他（固定脚本手里的操作是照这一页新打开的样子算的，对不上），照旧走平常的路
  const stat = async (name) => (await stack.admin('GET', '/rbi/admin/state')).json.stats[name];
  const back = (who, p) => stack.req('GET', '/rbi/page?path=' + encodeURIComponent(p) + '&back=1', { cookie: who.cookie }); // 固定脚本在前进、后退时发的
  assert.equal(rows(clicked.json), 4, 'the page he is on has the row the click loaded');
  await sleep(5500); // 按人的缓存已经过了
  const reopened = await back(a, '/projects');
  assert.equal(reopened.json.ok, true, stack.tail());
  assert.equal(rows(reopened.json), 3, 'the page as it is opened, not the one with his click on it');
  assert.equal(await stat('leftHit'), 0, 'not given back as it was');

  // 另一个人要另一页：拿不到他留着的那一页，看到的是自己的
  const his = await open(b, '/chat');
  assert.equal(his.json.ok, true, stack.tail());
  assert.ok(his.json.html.includes('private answer for Bob Admin') && !his.json.html.includes('private answer for Alice Admin'), 'his own page and nobody else’s');
  assert.equal(eng().reused, reused + 1, 'nobody used the page kept for him');

  // 浏览器退回到刚离开的那一页（按人的缓存已经过了）：上一次那一份原样再给他，不找引擎——和浏览器自己的后退一样
  const mine = await open(a, '/chat');
  assert.ok(mine.json.html.includes('private answer for Alice Admin'), stack.tail());
  await sleep(5500);
  const r1 = await stat('renders'), used = eng().reused;
  const again = await back(a, '/chat');
  assert.equal(again.text, mine.text, 'the very document he was given before' + stack.tail());
  assert.equal(await stat('renders'), r1, 'nothing was collected for it');
  assert.equal(eng().reused, used, 'and the engine was not asked');
  assert.equal(await stat('leftHit'), 1);

  // 点链接再去这一页不算后退：照旧走平常的路
  const r2 = await stat('renders');
  const link = await open(a, '/chat');
  assert.equal(link.json.ok, true, stack.tail());
  assert.equal(await stat('renders'), r2 + 1, 'opened again the ordinary way');
  assert.equal(await stat('leftHit'), 1, 'that was not a “back”');

  // 整页打开（刷新）要的是新收的：不是他留着的那一页
  const fresh = await stack.req('GET', '/chat', { cookie: a.cookie });
  assert.equal(fresh.status, 200);
  assert.equal(await stat('leftHit'), 1, 'a document load is never given back from the page kept for him');

  // 为抠样子收的页不留：留着的只有这两个人自己的
  assert.ok(eng().kept <= 2, 'only the visitors’ own pages are kept: ' + eng().kept);
});

// 固定脚本交来的操作是从这一页新打开算起的一整串，做过的也带着（见 public/rbi.js 的 pending）。接着用他留着的那一页时只做还没做的：
//   结果要和“重新打开、这一串从头做”一模一样，已经做过的不多做一遍；对不上开头的，重新打开从头做
test('a request carries every action since the page was opened: on the page kept for him only the ones not done yet are done', { timeout: 300000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const act = (who, base, actions) => stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base, actions } });
  const eng = () => stack.engineStats();
  const rows = (json) => (((/<tbody class="rows"[^>]*>([\s\S]*?)<\/tbody>/.exec(String(json && json.html)) || [])[1] || '').match(/<tr[ >]/g) || []).length;
  const more = (json) => ({ kind: 'click', path: pathOfId(json.html, 'more') });
  const a = await stack.login('admin1'); // 她的三行：Alpha、Aurora、Atlas；“Load more”再来一行 Amber
  const base = '/projects';
  const opened = await stack.req('POST', '/rbi/page', { cookie: a.cookie, body: { path: base } });
  assert.equal(opened.json.ok, true, stack.tail());
  assert.equal(rows(opened.json), 3, 'the list as it is opened');
  const one = await act(a, base, [more(opened.json)]);
  assert.equal(one.json.ok, true, stack.tail());
  assert.equal(rows(one.json), 4, 'the first click');
  const again = await act(a, base, [more(opened.json), more(one.json)]); // 第二下：带着第一下
  assert.equal(again.json.ok, true, stack.tail());
  assert.equal(rows(again.json), 5, 'as if the whole list had been done from the top: the first click is not done a second time (would be 6)');
  assert.equal(eng().reused, 2, 'both on the page kept for him');
  const other = await act(a, base, [more(one.json), { kind: 'click', path: pathOfId(one.json, 'q') }]); // 不是他留着的那一页做过的开头
  assert.equal(other.json.ok, true, stack.tail());
  assert.equal(rows(other.json), 4, 'opened again and done from the top, like any request carrying this list (not 5: the earlier clicks are not still on it)');
});
