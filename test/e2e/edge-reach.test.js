'use strict';
// 没走过的页，直接输地址来（docs/EDGE.md“没走过的页”，RBI_REACH，缺省关着）。
//   清单里有、这个角色却没走过的页：缺省照旧 404。开着直达兜底：放他进来按人收一次（用的是他自己的凭证），收成了这一页就是他走过的页。
//   清单外的照旧 404（兜底不是绕过清单的路）；预取、点按不走兜底。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, until, sleep } = require('../support/stack');

// 学出清单、关掉侦察、等样子有了（见 edge-click.test.js）。shaped = 等哪几页的样子（pages 里有的页样子抠不出来，不等它）
async function ready(stack, pages, shaped) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of pages) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of shaped || pages) assert.ok(await stack.until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
  await sleep(5500);
  return whole;
}
const mine = (s) => s.stats.renders - s.stats.bgRenders; // 访客触发的收页（后台为抠样子收的另算）

test('off (the default): a page in the manifest that this role has not walked to is 404, and nothing is collected for him', { timeout: 600000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  const v1 = await stack.login('viewer1');
  const before = await whole();
  const denied = await stack.req('GET', '/admin', { cookie: v1.cookie });
  assert.equal(denied.status, 404, 'a page this role has not walked to is not offered');
  const after = await whole();
  assert.equal(mine(after), mine(before), 'nothing was collected for him' + stack.tail());
  assert.equal(after.shapes.reachTry, 0);
  assert.equal(after.shapes.links.viewer || 0, 0, 'and he still reaches nothing');
});

test('with the fallback on: he opens it once and a page is collected for him with his own credentials; from then on his role reaches it; outside the manifest it is 404 all the same, and neither a warm nor a click goes through the fallback', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ reach: true, prefetch: true, reachWaitMs: 8000 }); // 预取也开着：要看它不走兜底。那一段等待缺省 30 秒，这里 8 秒
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin', '/chat', '/jobs'], ['/projects', '/admin']); // /chat 这一页的样子抠不出来（页面上是私人的话）：清单里有它就行
  const v1 = await stack.login('viewer1');
  const before = await whole();
  assert.equal(before.shapes.links.viewer || 0, 0, 'the viewer has walked to nothing yet');

  const first = await stack.req('GET', '/admin', { cookie: v1.cookie });
  assert.equal(first.status, 200, 'with the fallback on he is let in once' + stack.tail());
  assert.ok(first.text.includes('Vera Viewer') && !first.text.includes('Alice Admin'), 'the page collected with his own credentials: his name, and nobody else’s');
  const once = await whole();
  assert.equal(mine(once), mine(before) + 1, 'one page collected for him' + stack.tail());
  assert.equal(once.shapes.reachTry, 1, 'counted as one try');
  assert.ok((once.shapes.links.viewer || 0) >= 1, 'from now on his role reaches this page');

  // 再开：短缓存里那一份，不再收
  const second = await stack.req('GET', '/admin', { cookie: v1.cookie });
  assert.equal(second.status, 200, stack.tail());
  assert.equal(mine(await whole()), mine(once), 'the second open collects nothing');

  // 清单外：照旧 404。兜底不是绕过清单的路
  assert.equal((await stack.req('GET', '/nope', { cookie: v1.cookie })).status, 404, 'outside the manifest: 404 all the same');
  // 预取、点按不走兜底：这个角色没走过的另一页
  assert.equal((await stack.req('POST', '/rbi/page', { cookie: v1.cookie, body: { path: '/chat', warm: true } })).status, 404, 'a warm does not go through the fallback');
  assert.equal((await stack.req('POST', '/rbi/act', { cookie: v1.cookie, body: { base: '/chat', actions: [{ kind: 'click', path: '0' }] } })).status, 404, 'nor does a click');
  assert.equal((await whole()).shapes.reachTry, 1, 'those did not count as tries');

  // 试了没收成（源站把这一页带到别处去了，引擎不开）：同一条路径那一段等待里不再试、不再收；过了那一段才能再试
  const beforeFail = await whole();
  stack.origin.st.redirect = { '/jobs': 'https://elsewhere.example/x' };
  const failed = await stack.req('GET', '/jobs', { cookie: v1.cookie });
  assert.ok(failed.status >= 500, 'the page could not be collected: he is told it did not work (' + failed.status + ')');
  const afterFail = await whole();
  assert.equal(mine(afterFail), mine(beforeFail) + 1, 'that was one try' + stack.tail());
  assert.equal(afterFail.shapes.reachTry, 2);
  assert.equal(afterFail.shapes.links.viewer || 0, (once.shapes.links.viewer || 0), 'and he still does not reach it');
  const soon = await stack.req('GET', '/jobs', { cookie: v1.cookie });
  assert.equal(soon.status, 404, 'the same path is not tried again so soon [' + soon.status + ' ' + String(soon.text).slice(0, 100) + ']' + stack.logs.join('').split('\n').slice(-6).map((l) => l.replace(/^.*?Z /, '').slice(0, 140)).join(' | '));
  assert.equal(mine(await whole()), mine(afterFail), 'and nothing was collected for it');
  stack.origin.st.redirect = null;
  await sleep(8300); // 这一条路径的那一段等待过了（从试的那一刻算；整套环境里调短了）
  assert.equal((await stack.req('GET', '/jobs', { cookie: v1.cookie })).status, 200, 'after the wait it is tried again, and this time it works' + stack.tail());
  assert.equal((await whole()).shapes.reachTry, 3);
});
