'use strict';
// 整体验收的补充：源站把某一页带到别处（凭证没被页面认、跳回登录页一类的）时，这一页没有自己的样子。
// 不能拿跳过去的那一页当这一页的样子——不然这个角色的访客打开哪一页都是登录页。照常按人收页；别的页照常填。
// 环境同 roles-edge.test.js：合成源站 + 收 DOM 的引擎 + 边缘进程，都在本机回环上。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, until } = require('../support/stack');
const bare = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, ''); // 填好的文档带着边缘自己编的元素编号：比标签之前先去掉

const MANIFEST = {
  learn: false, learnedAt: '2026-12-10T00:00:00.000Z',
  pages: { '/projects': { n: 1, rules: {} }, '/admin': { n: 1, rules: {} }, '/projects/*': { n: 1, rules: {} } },
  rules: { 'GET /auth/me': { n: 1 }, 'GET /api/meta': { n: 1 }, 'GET /api/projects': { n: 1 }, 'GET /api/projects/*': { n: 1 } },
  assets: {}, share: {},
};

test('a page the origin sends elsewhere gets no shape of its own', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ templates: { admin: [{ username: 'admin1', password: 'u1' }] }, manifest: MANIFEST, redirect: { '/admin': '/login' } });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  assert.ok(await stack.until(async () => (await whole()).shapes.precollected >= 5, 240000), 'pre-collection finished' + stack.tail());
  const admin = await pageState('admin', '/admin');
  assert.ok(admin && admin.failed === 'redirect', 'the page is noted as “sent elsewhere”, with no shape' + stack.tail());
  assert.equal((await pageState('admin', '/login')), undefined, 'the page it was sent to is not stored as a shape of anything');
  assert.ok((await pageState('admin', '/projects')) && !(await pageState('admin', '/projects')).failed, 'the other pages are fine');
  assert.ok((await pageState('admin', '/projects/*')) && !(await pageState('admin', '/projects/*')).failed, 'so are pages with an id in the path');
  const a3 = await stack.login('admin3');
  const r = await open(a3, '/admin');
  assert.equal(r.status, 200, stack.tail());
  assert.equal(r.json.filled, undefined, 'collected for him as usual');
  assert.equal(r.json.path, '/login', 'and it is the page the origin sent him to');
  const d = await open(a3, '/projects/proj_300');
  assert.equal(d.status, 200, stack.tail());
  assert.ok(d.json.filled === true && bare(d.json.html).includes('<h1>Charlie</h1>'), 'the other pages are still filled' + stack.tail());
});
