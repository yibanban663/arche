'use strict';
// 整体：导航学习放宽（RBI_GO）——起点不是“填好的页”，而是按人收的页；客户端把手上页面的骨架带回来。
// 合成站点：admin 的导航上有一个不是链接的按钮（startStack({ go: true })），点了只去 /admin 那一页。
//   /projects 标成按人收（没有共用形状）→ 客户端交操作时带 skel（自己手上这一页的标签结构）。
//   第一个人：边缘为他重放，落地 /admin；收尾后台用换了数据的一份复跑，还落同一页 → 学会这一条。
//   第二个人：同样按人收的页、同样的骨架 → 命中 go，直接填 /admin，不重放、不开浏览器。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, sleep } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

test('a navigation click is learned from a per-person page when the client sends its skeleton; the next person gets the landing page filled', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ go: true, goLearn: true });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const renders = async () => (await whole()).stats.renders;
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2');

  // 侦察：学出清单，并收出 /projects、/admin 的形状；然后关掉侦察
  for (const p of ['/projects', '/admin']) {
    const r = await open(a1, p);
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/projects'); return x && !x.failed; }, 180000), 'the shape for /projects' + stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/admin'); return x && !x.failed; }, 180000), 'the shape for /admin' + stack.tail());

  // 把 /projects 标成按人收：没有共用形状，起点不再是“填好的页”
  assert.equal((await stack.admin('POST', '/rbi/admin/per-person', { page: '/projects', on: true })).status, 200);
  await sleep(5500); // 之前按人留下的整页过期

  // ① 第一个人：按人收的项目列表，带骨架点那个按钮
  const p1 = await open(a1, '/projects');
  assert.ok(p1.json.ok && !p1.json.filled && p1.json.html.includes('Alice Admin'), 'per-person page for the first person' + stack.tail());
  const btn1 = pathOfId(p1.json.html, 'toadmin');
  assert.ok(btn1, 'the button is in his page' + stack.tail());
  const skel1 = shapeLib.skelOfHtml(p1.json.html);
  assert.ok(skel1, 'a skeleton can be read from his page');
  const c1 = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: btn1 }], skel: skel1 } });
  assert.equal(c1.status, 200, stack.tail());
  assert.equal(c1.json.ok, true, stack.tail());
  assert.equal(c1.json.path, '/admin', 'his click is replayed: he lands on the admin page' + stack.tail());
  assert.equal(c1.json.drop, undefined, 'the click was replayed' + stack.tail());
  assert.ok(await stack.until(async () => ((await whole()).shapes.go || 0) >= 1, 180000), 'the click is learned from a per-person page' + stack.tail());
  assert.ok(stack.logs.join('').includes('click learned (it only opens a page that has a shape):'), 'the log says so' + stack.tail());

  // ② 第二个人：同样按人收的页；带同一个骨架再点 → 命中 go，直接填 /admin，不重放
  const p2 = await open(a2, '/projects');
  assert.ok(p2.json.ok && !p2.json.filled && p2.json.html.includes('Bob Admin'), 'per-person page for the second person' + stack.tail());
  const btn2 = pathOfId(p2.json.html, 'toadmin');
  assert.equal(btn2, btn1, 'the same element in his page');
  const skel2 = shapeLib.skelOfHtml(p2.json.html);
  const r1 = await renders();
  const c2 = await stack.req('POST', '/rbi/act', { cookie: a2.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: btn2 }], skel: skel2 } });
  assert.equal(c2.status, 200, stack.tail());
  assert.equal(c2.json.ok, true, stack.tail());
  assert.equal(c2.json.path, '/admin', 'he is on the admin page' + stack.tail());
  assert.equal(c2.json.filled, true, 'filled from the shape, no browser for him' + stack.tail());
  assert.ok(c2.json.html.includes('Bob Admin') && !c2.json.html.includes('Alice Admin'), 'his own data, not the other person’s' + stack.tail());
  assert.equal(await renders(), r1, 'nothing collected for him' + stack.tail());
  assert.ok(((await whole()).shapes.goHit || 0) >= 1, 'the learned click was used' + stack.tail());
});
