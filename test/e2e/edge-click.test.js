'use strict';
// 整体：点一下只是去了另一页（引擎仓库 docs/next.md “验收过了再改点击”）。带真实引擎：合成源站 + 收 DOM 的引擎 + 边缘进程，都在本机回环上。
// 合成站点的导航上有一个不是链接的按钮（startStack({ go: true })）：点了只去管理页那一页。
//   第一个人点：边缘为他重放（落地的整页只给他）；收尾时后台用换了数据的那一份把同样的操作再走一遍，还落在同一页，记下这一条。
//   第二个人（同角色、数据不同）这么点：不开浏览器，管理页按样子用他自己的数据填。
//   不是这种的点击（点了还在这页）：照旧为他重放。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, until, sleep } = require('../support/stack');

const NO_SCRIPT = (text) => !/<script[\s>]/i.test(text);
const NO_OUTSIDE = (text) => !/<script[\s>]/i.test(text) && !/<(iframe|frame|frameset|object|embed|applet|base|link)\b/i.test(text) && !/\son[a-z]+\s*=/i.test(text)
  && !/(?:javascript|vbscript)\s*:/i.test(text) && !/\/m\/[ox]\//.test(text) && !/elsewhere\.example/.test(text) && !/url\(\s*['"]?(?:https?:)?\/\//i.test(text);

test('a click that only opens another page: the first person’s click is collected for him and checked once; the next person’s click is filled from the shape, no browser for him', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ go: true });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const renders = async () => (await whole()).stats.renders;
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2');

  // 侦察：学出清单，然后关掉侦察
  for (const p of ['/projects', '/admin']) {
    const r = await open(a1, p);
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/projects'); return x && !x.failed; }, 180000), 'the shape for /projects' + stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/admin'); return x && !x.failed; }, 180000), 'the shape for /admin' + stack.tail());
  await sleep(5500); // 他头一回打开时按人留下的那几份整页过期：接下来拿到的是填好的页面（边缘手里有它的骨架，点的时候才对得上）
  assert.equal(((await whole()).shapes.go || 0), 0, 'nothing learned yet');

  // ① 第一个人：手上是填好的项目列表。点导航上那个按钮
  const f1 = await open(a1, '/projects');
  assert.ok(f1.json.ok && f1.json.filled && f1.json.html.includes('Alice Admin'), 'he has the filled page' + stack.tail());
  const btn = pathOfId(f1.json.html, 'toadmin');
  assert.ok(btn, 'the button is in the filled page');
  const r0 = await renders();
  const c1 = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: btn }] } });
  assert.equal(c1.status, 200, stack.tail());
  assert.equal(c1.json.ok, true, stack.tail());
  assert.equal(c1.json.path, '/admin', 'his click is replayed: he lands on the admin page');
  assert.equal(c1.json.drop, undefined, 'the click was replayed');
  assert.ok(c1.json.html.includes('Alice Admin') && c1.json.html.includes('Users:'), 'the page he is given');
  assert.ok(await stack.until(async () => ((await whole()).shapes.go || 0) >= 1, 120000), 'the click is learned (after one more collection with other data)' + stack.tail());
  assert.equal(await renders(), r0 + 2, 'his page, and the check with other data' + stack.tail());
  assert.ok(stack.logs.join('').includes('click learned (it only opens a page that has a shape):'), 'the log says so');
  assert.equal((await whole()).shapes.goHit, 0, 'not used yet');

  // ② 第二个人（同角色、数据不同）：同一页、同一个按钮。不开浏览器
  const f2 = await open(a2, '/projects');
  assert.ok(f2.json.ok && f2.json.filled && f2.json.html.includes('Bob Admin'), stack.tail());
  const btn2 = pathOfId(f2.json.html, 'toadmin');
  assert.equal(btn2, btn, 'the same element in his page');
  const r1 = await renders();
  const c2 = await stack.req('POST', '/rbi/act', { cookie: a2.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: btn2 }] } });
  assert.equal(c2.status, 200, stack.tail());
  assert.equal(c2.json.ok, true, stack.tail());
  assert.equal(await renders(), r1, 'nothing collected for him' + stack.tail());
  assert.equal(c2.json.path, '/admin', 'he is on the admin page');
  assert.equal(c2.json.filled, true, 'filled from the shape');
  assert.ok(c2.json.html.includes('Bob Admin') && !c2.json.html.includes('Alice Admin'), 'his own data, not the other person’s');
  assert.ok(/Users: [0-9]/.test(c2.json.html), 'the admin page drawn from his own answer');
  assert.ok(NO_SCRIPT(c2.json.html) && NO_OUTSIDE(c2.json.html) && NO_OUTSIDE(c2.json.css), 'no script tag, no off-site address');
  assert.equal((await whole()).shapes.goHit, 1);
  assert.ok(await stack.until(async () => /"go":\[\[/.test(stack.shapesFile()), 30000), 'the learned click is saved with the shapes (the file is written a moment later)' + stack.tail());
  const shapes = stack.shapesFile();
  for (const word of ['Alice Admin', 'Bob Admin', 'Alpha', 'Bravo']) assert.ok(!shapes.includes(word), 'the shapes file has no “' + word + '”');
  assert.deepEqual(JSON.parse(shapes).go.map((x) => [x[0].split('\u0000').slice(0, 2).join(' '), x[1]]), [['admin /projects', '/admin']], 'what is saved: the role, the page, the structural position, where it goes — nothing of what the page says');
  // 第三个人再来：还是不开浏览器
  const a3 = await stack.login('admin3');
  const f3 = await open(a3, '/projects');
  assert.ok(f3.json.ok && f3.json.filled && f3.json.html.includes('Carol Admin'), stack.tail());
  const r2 = await renders();
  const c3 = await stack.req('POST', '/rbi/act', { cookie: a3.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: pathOfId(f3.json.html, 'toadmin') }] } });
  assert.equal(c3.json.ok, true, stack.tail());
  assert.equal(await renders(), r2, 'nothing collected for the third one either' + stack.tail());
  assert.ok(c3.json.html.includes('Carol Admin') && !c3.json.html.includes('Bob Admin') && !c3.json.html.includes('Alice Admin'), 'his own data');

  // ③ 不是这种的点击（“Load more”：点了还在这一页）：照旧为他重放
  const more = pathOfId(f3.json.html, 'more');
  assert.ok(more, 'the other button is in the page');
  const r3 = await renders();
  const c4 = await stack.req('POST', '/rbi/act', { cookie: a3.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
  assert.equal(c4.json.ok, true, stack.tail());
  assert.equal(c4.json.path, '/projects', 'he stays on the page');
  assert.ok(c4.json.html.includes('Cedar'), 'the page after “Load more”, collected for him (drop=' + c4.json.drop + ')');
  assert.equal(await renders(), r3 + 1, 'collected for him, as before' + stack.tail());
  assert.equal(((await whole()).shapes.go || 0), 1, 'a click that stays on the page is not learned');
});
