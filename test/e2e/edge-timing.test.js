'use strict';
// 访客说“点了半天没反应”：先得知道时间花在哪（docs/EDGE.md “时间花在哪”）。行为一点没变，只是多数几下时钟。
//   · 一次收页各段用了多少毫秒（引擎那边：开上下文、开场、打开、等静止、拍、操作、操作之后等静止、数据请求；边缘这边：排队、取样式、净化、压缩）
//     加起来记在 stats.timing 里，只有数；
//   · 访客的一页为什么是收的、不是填的，按原因记在 stats.captured 里（还没有样子、带着操作……）。原因只有这几种叫法，不带页面上的字。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId } = require('../support/stack');

const PARTS = ['act', 'callMs', 'calls', 'ctx', 'goto', 'pack', 'packBytes', 'queue', 'settle', 'setup', 'shot', 'sheets', 'tidy', 'wait', 'short']; // short 不是毫秒：有几回等了短的那个静止窗口就拍了（见 edge-quiet-short.test.js）

test('each capture a visitor waited for is added up by part, in milliseconds, and by the reason the page was captured and not filled', { timeout: 600000 }, async (t) => {
  const stack = await startStack(); // 侦察模式：没有样子，谁来都是收页
  t.after(() => stack.stop());
  const stats = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  const a1 = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } });
  assert.ok(r.status === 200 && r.json.ok === true && r.json.filled === undefined, 'collected for him' + stack.tail());
  let st = await stats();
  assert.ok(st.timing && st.timing.n >= 1, 'counted' + stack.tail());
  assert.deepEqual(Object.keys(st.timing).sort(), ['n', ...PARTS].sort(), 'the parts, nothing else');
  assert.ok(PARTS.every((k) => Number.isInteger(st.timing[k]) && st.timing[k] >= 0), 'whole milliseconds, none negative: ' + JSON.stringify(st.timing));
  assert.ok(st.timing.ctx + st.timing.setup + st.timing.goto + st.timing.settle + st.timing.shot > 0, 'the engine’s parts are there');
  assert.ok(st.timing.calls >= 3, 'the data calls the page made');
  assert.ok(st.timing.tidy > 0 && st.timing.pack >= 0, 'cleaning the page and squeezing it are timed too');
  assert.deepEqual(st.captured, { first: 1 }, 'why captured: nobody had opened this page in this group before, so there is no shape yet' + stack.tail());

  // 带着操作的：访客手上是他自己的那一页，点一下。照旧为他重放
  const before = st.timing;
  const more = pathOfId(r.json.html, 'more');
  assert.ok(more, 'the "Load more" button is in the document');
  const c = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
  assert.ok(c.status === 200 && c.json.ok === true, 'the click is replayed for him' + stack.tail());
  st = await stats();
  assert.equal(st.captured.actions, 1, 'why captured: the click has to be replayed for him');
  assert.equal(st.captured.first, 1, 'and the first one is still the only one of its kind');
  assert.ok(st.timing.n >= before.n + 1, 'one more' + stack.tail());
  assert.ok(st.timing.act > before.act && st.timing.wait > before.wait, 'the action, and the quiet wait after it, are added');
  // 不特意打开（RBI_DEBUG）就不往日志里写每一次的分段：只有计数
  assert.ok(!stack.logs.join('').split('\n').some((l) => / timing (fg|bg) /.test(l)), 'nothing per capture in the log' + stack.tail());
});
