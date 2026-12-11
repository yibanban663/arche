'use strict';
// 整体验收（引擎仓库 docs/role-shape.md 的“验收”一节）里配了模板账号的做法：有人来之前，边缘用模板账号（由环境变量给，一个角色一组）
// 把这个角色的各页各收一遍、抠出样子；之后谁来都是填，不收页。一组给两个账号的，两个账号各收一页来对照；只给一个的，
// 第二次收的时候换一份数据。另一角色没有的样子不给它。源站换版本后所有角色的样子作废，按角色重收。
// 环境同 roles-edge.test.js：合成源站 + 收 DOM 的引擎 + 边缘进程，都在本机回环上。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, until, sleep } = require('../support/stack');

const NO_SCRIPT = (text) => !/<script[\s>]/i.test(text);
const bare = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, ''); // 填好的文档带着边缘自己编的元素编号：比标签之前先去掉
// 预先放好的清单（侦察模式已经关了）
const MANIFEST = {
  learn: false, learnedAt: '2026-12-10T00:00:00.000Z',
  pages: { '/projects': { n: 1, rules: {} }, '/admin': { n: 1, rules: {} }, '/chat': { n: 1, rules: {} }, '/projects/*': { n: 1, rules: {} } },
  rules: { 'GET /auth/me': { n: 1 }, 'GET /api/meta': { n: 1 }, 'GET /api/projects': { n: 1 }, 'GET /api/projects/*': { n: 1 }, 'GET /api/admin/stats': { n: 1 }, 'GET /api/sessions/*/messages': { n: 1 } },
  assets: {}, share: {},
};
const TEMPLATES = { admin: [{ username: 'admin1', password: 'u1' }, { username: 'admin2', password: 'u2' }], viewer: [{ username: 'viewer1', password: 'v1' }] };

test('template accounts: the role’s pages are collected before anyone comes; another role gets nothing of it; a new origin shell drops every shape and they are collected again per role', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ templates: TEMPLATES, manifest: MANIFEST });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const st = stack.origin.st;
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const renders = async () => (await whole()).stats.renders;

  // ① 还没有任何访客来：模板账号各登录一次，各角色的页各收一遍（管理员两个账号对照；查看者只有一个账号，第二次换数据）
  assert.ok(await stack.until(async () => (await whole()).shapes.precollected >= 9, 240000), 'every role’s pages are collected before anyone comes' + stack.tail());
  assert.deepEqual(st.logins.slice(), ['admin1', 'admin2', 'viewer1'], 'one login per template account, nothing else');
  for (const p of ['/projects', '/admin', '/projects/*']) assert.ok(await pageState('admin', p) && !(await pageState('admin', p)).failed, 'shape for ' + p + stack.tail());
  for (const p of ['/projects', '/projects/*']) assert.ok(await pageState('viewer', p) && !(await pageState('viewer', p)).failed, 'shape for viewer ' + p + stack.tail());
  assert.equal((await pageState('admin', '/chat')), undefined, 'a page no page of the role links to is not collected for it, even though the manifest lists it');
  assert.equal((await pageState('viewer', '/admin')), undefined, 'no shape of the admin page for the viewer role');

  // ② 第三个账号：填，不收页；文档里只有他自己的东西
  const a3 = await stack.login('admin3'), v1 = await stack.login('viewer1');
  assert.equal((await open(a3, '/chat')).status, 404, 'nor is it offered to the admin role: nobody of that role ever reached it');
  const r0 = await renders();
  const d3 = await open(a3, '/projects');
  assert.equal(d3.status, 200, stack.tail());
  assert.equal(d3.json.filled, true, 'filled from the shape');
  assert.ok(d3.json.html.includes('Charlie') && !/Alpha|Bravo|Aurora/.test(d3.json.html), 'his own rows, none of the template accounts’');
  assert.ok(d3.json.html.includes('Carol Admin') && !/Alice Admin|Bob Admin/.test(d3.json.html), 'his own display name');
  assert.ok(NO_SCRIPT(d3.json.html) && !/data-xy-id="[0-9]|type="hidden"/.test(d3.json.html) && /data-xy-id="r[0-9]+"/.test(d3.json.html), 'no script tag, the edge’s own element ids, no hidden fields');
  const d4 = await open(a3, '/projects/proj_300');
  assert.equal(d4.status, 200, stack.tail());
  assert.ok(bare(d4.json.html).includes('<h1>Charlie</h1>') && d4.json.html.includes('href="/projects/proj_301"'), 'a page with an id in the path: filled by the id in his own address');
  const d5 = await open(a3, '/admin');
  assert.equal(d5.status, 200, stack.tail());
  assert.ok(d5.json.html.includes('Users: 42'), 'the admin page is filled for the admin role');
  assert.equal(await renders(), r0, 'nobody’s page was collected' + stack.tail());

  // ③ 样子文件、清单、日志里没有模板账号的东西，也没有他们页上的原文
  const disk = fs.readFileSync(path.join(stack.state, 'shapes.json'), 'utf8');
  assert.ok(!/Alice Admin|Bob Admin|Vera Viewer|admin1|admin2|viewer1|Alpha|Bravo|Banner|Victor|Violet|proj_100|proj_200|proj_201|proj_400|private answer|tok-/.test(disk), 'the shapes file has nothing of the template accounts');
  assert.ok(!/admin1|admin2|viewer1|tok-/.test(fs.readFileSync(path.join(stack.state, 'manifest.json'), 'utf8')), 'nor has the manifest');
  assert.ok(!/admin1|admin2|viewer1|tok-/.test(stack.logs.join('')), 'nor has the edge log');

  // ④ 另一个角色：只有管理员才有的那一页不给；它自己的页是它这个角色自己的样子填的
  assert.equal((await open(v1, '/admin')).status, 404, 'a path only the admin role has is not offered');
  const vp = await open(v1, '/projects');
  assert.equal(vp.status, 200, stack.tail());
  assert.equal(vp.json.filled, true);
  assert.ok(vp.json.html.includes('Victor') && !/Alpha|Bravo|Charlie/.test(vp.json.html) && !/href="\/admin"/.test(vp.json.html), 'his own rows and navigation');
  assert.equal((await pageState('viewer', '/admin')), undefined);

  // ⑤ 源站换版本（脚本文件名变了）：连着两次看到才算，偶尔回一张不一样的页面不作废
  const before = (await whole()).shapes, droppedBefore = before.dropped;
  assert.ok(before.ok >= 6, 'several shapes before the change' + stack.tail());
  st.shellJs = 'app-2222';
  await stack.admin('POST', '/rbi/admin/shell-check');
  assert.equal((await whole()).shapes.dropped, droppedBefore, 'seen once: nothing is dropped');
  st.shellJs = 'app-1111';
  await stack.admin('POST', '/rbi/admin/shell-check');
  assert.equal((await whole()).shapes.dropped, droppedBefore, 'back to the same shell: nothing is dropped');
  st.shellJs = 'app-2222';
  await stack.admin('POST', '/rbi/admin/shell-check');
  await stack.admin('POST', '/rbi/admin/shell-check');
  assert.equal((await whole()).shapes.dropped, droppedBefore + 1, 'seen twice: every shape of every role is dropped');
  assert.equal(await pageState('viewer', '/projects'), undefined, 'the other role’s shapes are gone as well');
  // 有人来的时候这个角色正在重收：他等这一次，等到的还是填好的页（他自己的数据）
  await sleep(300);
  const w = await open(a3, '/projects');
  assert.equal(w.status, 200, stack.tail());
  assert.ok(w.json.html.includes('Charlie') && !/Alpha|Bravo/.test(w.json.html), 'filled with his own rows after the re-collection');
  // 按角色重收：每个模板账号再登录一次，访客的账号不为重收登录
  assert.ok(await stack.until(async () => { const a = await pageState('admin', '/projects/*'), v = await pageState('viewer', '/projects/*'); return a && !a.failed && v && !v.failed && st.logins.length === 8; }, 240000), 'collected again per role' + stack.tail());
  assert.deepEqual(st.logins.slice(5), ['admin1', 'admin2', 'viewer1'], 'the re-collection used the template accounts once each');
  assert.equal((await open(v1, '/projects')).status, 200);
  assert.equal(st.logins.length, 8, 'no login beyond the template accounts');
});
