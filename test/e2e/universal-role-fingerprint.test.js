'use strict';
// 通用模式 C 组：角色指纹（docs/EDGE.md“登录结果里没有角色的人”，RBI_ROLE_FP，缺省关）。
//   源站的登录结果里不说这个人是什么角色、页面上却按角色画导航的站：以前这样的人全算“没角色”一组，谁先来的那一页的样子发给所有角色——
//   查看者拿到管理员的导航，管理员走过的页他也走得进去。
//   开关开着：登录结果里没有角色的人，他这一回登录之后的第一页照常收（边缘这时候才看得到他的导航），按这一页导航的样子给他分组；
//   往后的页按这个组找样子。同一角色同一组，另一个角色另一组；管理员才有的那一页，没走到的角色照旧不给。
//   同一个账号再登录还是那一组；边缘重新起，组还在（样子文件里的名字就是算出来的那个）。站点改了导航，指纹跟着变，另起一组重新收。
//   两个角色落地页的导航一样、别的页才不一样：看到链接更多的导航就换组，带着管理那一项的页不会发给查看者。
// 用的是第二种站点配置（support/site-norole.js）：登录结果里没有 role，本地存储里照旧预置着角色，页面照它画导航。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, sleep } = require('../support/stack');

// 预先放好的清单（侦察模式已经关了）
const MANIFEST = {
  learn: false, learnedAt: '2026-12-13T00:00:00.000Z',
  pages: { '/projects': { n: 1, rules: {} }, '/admin': { n: 1, rules: {} }, '/deals': { n: 1, rules: {} }, '/reports': { n: 1, rules: {} } },
  rules: { 'GET /auth/me': { n: 1 }, 'GET /api/meta': { n: 1 }, 'GET /api/projects': { n: 1 }, 'GET /api/admin/stats': { n: 1 }, 'GET /api/deals': { n: 1 } },
  assets: {}, share: {},
};
const IS_FP = /^fp:[0-9a-f]{16}$/;
const adminLink = (html) => /href="\/admin"/.test(html);
// 一套环境上的几个小工具：open 打开一页；groups 某一页的样子在几个组里（只数成功的）；waitGroups 等到至少 n 个
const tools = (stack) => {
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const groups = async (page) => [...new Set((await whole()).shapes.pages.filter((x) => x.page === page && !x.failed).map((x) => x.role))].sort();
  return { open, whole, groups, waitGroups: (page, n) => stack.until(async () => (await groups(page)).length >= n, 120000) };
};
const TTL = 800; // 按人留的短缓存只留这么久（缺省 5 秒）：同一个人再打开同一页，要看到的是“样子填的”，不是短缓存里他自己收的那一份

test('off (the default): a site whose login result does not say the role keeps everyone in one group, as before — the viewer is filled from the admin’s page and gets the admin’s navigation', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ site: 'norole', manifest: MANIFEST, pageTtlMs: TTL });
  t.after(() => stack.stop());
  const { open, groups } = tools(stack);
  const a1 = await stack.login('admin1');
  const r1 = await open(a1, '/projects');
  assert.ok(r1.status === 200 && r1.json.filled === undefined, 'the first one: his own page is collected' + stack.tail());
  assert.ok(await stack.until(async () => (await groups('/projects')).length === 1, 120000), 'a shape for the page' + stack.tail());
  assert.deepEqual(await groups('/projects'), [''], 'it sits in the group without a role, as before');
  const a2 = await stack.login('admin2');
  const r2 = await open(a2, '/projects');
  assert.ok(r2.status === 200 && r2.json.filled === true, 'the second admin is filled' + stack.tail());
  const v1 = await stack.login('viewer1');
  const r3 = await open(v1, '/projects');
  assert.ok(r3.status === 200 && r3.json.filled === true && /Victor/.test(r3.json.html), 'off: the viewer is filled from that same shape, with his own rows' + stack.tail());
  assert.ok(adminLink(r3.json.html), 'and with the admin’s navigation: that is what the switch is for');
});

test('with it on: people whose login result has no role are grouped by what their navigation looks like — one group per role, the admin-only page is not given to another role, the same account lands in the same group again, the groups survive a restart, and a changed navigation means another group', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ site: 'norole', manifest: MANIFEST, roleFp: true, pageTtlMs: TTL });
  t.after(() => stack.stop());
  const { open, groups, waitGroups } = tools(stack);

  // ① 第一个管理员：这一回登录之后的第一页照常收（边缘这时候才看得到他的导航），收完按导航的样子分组
  const a1 = await stack.login('admin1');
  const r1 = await open(a1, '/projects');
  assert.ok(r1.status === 200 && r1.json.filled === undefined, 'the first page after a login is collected' + stack.tail());
  assert.ok(await waitGroups('/projects', 1), 'a shape for his group' + stack.tail());
  const [gA] = await groups('/projects');
  assert.ok(IS_FP.test(gA), 'the group is named after the navigation' + stack.tail());
  assert.ok(!(await groups('/projects')).includes(''), 'nothing is put into the group without a role');

  // ② 同一个角色的另一个人：另一回登录。第一页照常收，收完落在同一组；再打开就是填的
  const a2 = await stack.login('admin2');
  assert.ok((await open(a2, '/projects')).status === 200);
  await sleep(TTL + 700);
  const r2 = await open(a2, '/projects');
  assert.ok(r2.status === 200 && r2.json.filled === true && /Bravo/.test(r2.json.html) && !/Alpha|Aurora/.test(r2.json.html), 'the second admin: filled from the shape of his group, with his own rows' + stack.tail());
  assert.ok(adminLink(r2.json.html), 'his own navigation');
  assert.deepEqual(await groups('/projects'), [gA], 'one group for this role');

  // ③ 另一个角色：另一组。他那一组还没有样子：照常收，页上是他的导航
  const v1 = await stack.login('viewer1');
  const r3 = await open(v1, '/projects');
  assert.ok(r3.status === 200 && r3.json.filled === undefined, 'the viewer: nothing in his group yet' + stack.tail());
  assert.ok(await waitGroups('/projects', 2), 'a second group' + stack.tail());
  const both = await groups('/projects');
  assert.ok(both.includes(gA) && both.length === 2 && both.every((g) => IS_FP.test(g)), 'two groups, both named after a navigation' + stack.tail());
  const gV = both.find((g) => g !== gA);
  assert.ok(!adminLink(r3.json.html), 'his own navigation has no admin page');

  // ④ 同角色的第三个人：再打开是填的，是这个角色的样子
  const v2 = await stack.login('viewer2');
  assert.ok((await open(v2, '/projects')).status === 200);
  await sleep(TTL + 700);
  const r4 = await open(v2, '/projects');
  assert.ok(r4.json.filled === true && /Willow/.test(r4.json.html) && !adminLink(r4.json.html) && !/Alpha|Bravo|Victor/.test(r4.json.html), 'the second viewer: his role’s shape, his own rows' + stack.tail());
  assert.deepEqual(await groups('/projects'), [gA, gV].sort());

  // ⑤ 管理员才有的那一页：这个角色的页上没有通到它的链接，不给；管理员走得进去，它的样子落在管理员那一组
  assert.equal((await open(v2, '/admin')).status, 404, 'a page only the admin role walks to is not offered to the viewer' + stack.tail());
  assert.ok((await open(a2, '/admin')).status === 200, 'the admin opens it' + stack.tail());
  assert.ok(await stack.until(async () => (await groups('/admin')).includes(gA), 120000), 'and its shape lands in his group' + stack.tail());

  // ⑥ 同一个账号再登录一回：第一页收完还是落在原来那一组——管理员那一页直接就是填的；没有多出组来
  const a1b = await stack.login('admin1');
  assert.ok((await open(a1b, '/projects')).status === 200);
  await sleep(TTL + 700);
  const r6 = await open(a1b, '/admin');
  assert.ok(r6.status === 200 && r6.json.filled === true && /Users: 42/.test(r6.json.html), 'the same account again: his group is the same, so the admin page is filled' + stack.tail());
  assert.deepEqual(await groups('/projects'), [gA, gV].sort(), 'no group more');

  // 分组的名字不给访客：登录的答复里没有它，页面的文档里也没有
  const enter = await stack.req('POST', '/rbi/enter', { body: { username: 'admin1', password: 'u1' } });
  assert.ok(enter.json.ok === true && !enter.json.user.role && !/fp:/.test(enter.text), 'the visitor is not told the name of his group');
  assert.ok(!/fp:/.test(r6.json.html) && !/fp:/.test(r2.json.html), 'nor is it in a filled page');

  // ⑦ 边缘重新起：样子文件里的组就是算出来的那个名字，不用重收
  stack.keepState = true;
  await stack.stop();
  const again = await startStack({ site: 'norole', manifest: MANIFEST, roleFp: true, pageTtlMs: TTL, stateDir: stack.dir }); // 重新起一遍，同一个状态目录
  t.after(() => again.stop());
  const two = tools(again);
  assert.deepEqual(await two.groups('/projects'), [gA, gV].sort(), 'the groups are still there' + again.tail());
  const a4 = await again.login('admin2');
  assert.ok((await two.open(a4, '/projects')).status === 200);
  await sleep(TTL + 700);
  const s2 = await two.open(a4, '/projects');
  assert.ok(s2.json.filled === true && adminLink(s2.json.html), 'after the restart the admin is filled from his group’s shape' + again.tail());
  assert.equal((await two.whole()).shapes.built, 0, 'nothing was collected again for the shapes (this count starts at 0 with the process)');

  // ⑧ 站点改了导航：指纹跟着变，另起一组重新收；新登录的人填到的页上是新的导航
  again.origin.st.navMore = true;
  const a5 = await again.login('admin3');
  const s3 = await two.open(a5, '/projects');
  assert.ok(s3.status === 200 && s3.json.filled === undefined, 'the shape of the old navigation is not used for him' + again.tail());
  assert.ok(await two.waitGroups('/projects', 3), 'a third group' + again.tail());
  await sleep(TTL + 700);
  const s4 = await two.open(a5, '/projects');
  assert.ok(s4.json.filled === true && /href="\/reports"/.test(s4.json.html), 'filled from the new group’s shape: with the new navigation' + again.tail());
  assert.equal((await two.whole()).stats.roleFp, 2, 'since the restart: one group given per login (the first page of each), nobody moved');
});

test('two roles whose landing page has the same navigation but differ on another page: the one that sees more links moves to his own group, and the page with the admin link is not handed to the other role', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ site: 'norole', manifest: MANIFEST, roleFp: true, pageTtlMs: TTL });
  t.after(() => stack.stop());
  const { open, groups, waitGroups, whole } = tools(stack);
  stack.origin.st.landingPlain = true; // 项目页上管理员的导航里没有管理那一项：两个角色在这一页上的导航一样
  stack.origin.st.dealsLink = true; // 导航上人人都有一项通到 Deals 页：那一页不用直达兜底就走得进去

  // 管理员：项目页上的导航和查看者的一样，落在同一组；Deals 页上他的导航多一项，换到他自己的组
  const a1 = await stack.login('admin1');
  assert.ok((await open(a1, '/projects')).status === 200);
  assert.ok(await waitGroups('/projects', 1), 'the landing page' + stack.tail());
  const [g1] = await groups('/projects');
  const d1 = await open(a1, '/deals');
  assert.ok(d1.status === 200, 'he gets to that page by a link' + stack.tail());
  assert.ok(adminLink(d1.json.html), 'and on that page his navigation has the admin link');
  assert.ok(await waitGroups('/deals', 1), 'the shape of that page' + stack.tail());
  const onDeals = await groups('/deals');
  assert.ok(onDeals.length === 1 && IS_FP.test(onDeals[0]) && onDeals[0] !== g1, 'it does not sit in the group of the landing page' + stack.tail());
  const g2 = onDeals[0];

  // 查看者：项目页上的导航一样，所以那一页还是同一组的样子填的；另一页上他没有管理那一项——他这一组里那一页还没有样子，照常收，页上没有管理的链接
  const v1 = await stack.login('viewer1');
  assert.ok((await open(v1, '/projects')).status === 200);
  await sleep(TTL + 700);
  const vp = await open(v1, '/projects');
  assert.ok(vp.json.filled === true && /Victor/.test(vp.json.html), 'the same landing navigation: the landing page is filled for him too' + stack.tail());
  const vd = await open(v1, '/deals');
  assert.ok(vd.status === 200 && vd.json.filled === undefined && !adminLink(vd.json.html), 'that page: nothing in his group yet, his own page is collected — no admin link' + stack.tail());
  assert.ok(await waitGroups('/deals', 2), 'a shape of that page for his group' + stack.tail());
  assert.deepEqual(await groups('/deals'), [g1, g2].sort(), 'each group has its own shape of that page');
  await sleep(TTL + 700);
  const vd2 = await open(v1, '/deals');
  assert.ok(vd2.json.filled === true && !adminLink(vd2.json.html), 'filled the second time: still his role’s navigation' + stack.tail());

  // 管理员才有的那一页：查看者的页上没有通到它的链接，不给；管理员走得进去
  assert.equal((await open(v1, '/admin')).status, 404, 'not offered to the viewer' + stack.tail());
  assert.equal((await open(a1, '/admin')).status, 200, 'the admin opens it' + stack.tail());
  assert.equal((await whole()).stats.roleFp, 3, 'two people grouped by their first page, the admin moved once' + stack.tail());
});
