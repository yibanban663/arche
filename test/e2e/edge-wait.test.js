'use strict';
// 等样子的访客（docs/EDGE.md“等样子的访客不一直等”，RBI_SHAPE_PARK_MS）。这一页还没有样子（侦察模式：每一页都给）：
//   第一个人来：为他收一页，后台接着收样子。源站的接口慢，收一遍要两秒多。
//   第二个人紧接着来：等一小会儿（这里 300 毫秒）；等不到就照常为他收一页，不陪后台等完，后台那一次当场让路（过一会儿再试）
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, until } = require('../support/stack');

test('a visitor who has waited for the shape collection as long as allowed is collected for after all, and the background gives way', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ parkMs: 300 });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async () => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === 'admin' && x.page === '/admin'); };
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2');
  stack.origin.st.slow['/api/admin/stats'] = 2500; // 这一次收页要两秒多
  t.after(() => { stack.origin.st.slow = {}; });

  // 第一个人：为他收一页；后台接着收样子（还在收）
  const first = await open(a1, '/admin');
  assert.equal(first.json.ok, true, stack.tail());
  assert.equal(first.json.filled, undefined, 'collected for him');
  const st = await pageState();
  assert.ok(!st || !st.failed, 'the shape is not there yet');

  // 第二个人紧接着来：等过说好的那一小会儿还没收完，就不再等了
  const second = await open(a2, '/admin');
  assert.equal(second.json.ok, true, stack.tail());
  assert.equal(second.json.filled, undefined, 'not served from the shape: he did not wait for the whole collection' + stack.tail());
  assert.ok(/data-xy-id="[0-9]+"/.test(second.json.html), 'a page collected for him, with the edge’s own element ids');
  assert.ok(second.json.html.includes('Bob Admin'), 'his own page');
  assert.ok(await stack.until(async () => { const x = await pageState(); return !!(x && x.failed === 'yield'); }, 30000), 'the background gave way when he needed the engine: it will be tried again' + stack.tail());
});
