'use strict';
// 引擎开在边缘自己的进程里（RBI_ENGINE=local）：没有收 DOM 的服务，数据请求在进程内直接答。
// 走一遍主干：第一个来的人收页、抠出样子；同角色第二个人填；带输入的操作只为他一个人收；清单外的接口不转；
// 页面引用到的样式表由边缘自己去源站取正文（文档里有样式、没有脚本、没有样式表链接）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, until, sleep, pathOfId } = require('../support/stack');

const STYLED = (css) => /\.nav\{display:flex/.test(String(css || '')) && !/@import/i.test(String(css || ''));

test('the edge with the engine in its own process', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ engine: 'local' });
  t.after(() => stack.stop());
  assert.ok(stack.logs.join('').includes('engine in this process'), stack.tail());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;

  // ① 这个人的登录页（谁都一样）：收一次，有样式，没有脚本标签
  const anon = await stack.req('GET', '/login');
  assert.equal(anon.status, 200, stack.tail());
  assert.ok(/<style data-rbi="1">/.test(anon.text) && !/<link[\s>]/i.test(anon.text) && /<script src="\/rbi-[0-9a-f]{12}\.js" defer><\/script>/.test(anon.text) && !/<script[\s>]/i.test(anon.text.replace(/<script src="\/rbi-[0-9a-f]{12}\.js" defer><\/script>/, '')), 'one style block with text, no stylesheet link, only the fixed script' + stack.tail());

  // ② 第一个来的人：为他收一页，顺手抠出这个角色的样子
  const a1 = await stack.login('admin1');
  const first = await open(a1, '/projects');
  assert.equal(first.status, 200, stack.tail());
  assert.ok(first.json.html.includes('Alpha'));
  assert.ok(STYLED(first.json.css), 'the stylesheet text was fetched by the edge itself' + stack.tail());
  const ready = await until(async () => { const s = (await whole()).shapes; return s && s.ok >= 1; }, 60000);
  assert.ok(ready, 'the shape of the role is built' + stack.tail());

  // ③ 同角色第二个人：填，不收页；他自己的行
  const a2 = await stack.login('admin3');
  const r0 = (await whole()).stats.renders;
  await sleep(5500);
  const filled = await open(a2, '/projects');
  assert.equal(filled.status, 200, stack.tail());
  assert.equal(filled.json.filled, true, 'filled from the shape');
  assert.ok(filled.json.html.includes('Charlie') && /data-xy-id="r[0-9]+"/.test(filled.json.html), 'his own rows, the edge’s own element ids');
  assert.ok(STYLED(filled.json.css));
  assert.equal((await whole()).stats.renders, r0, 'no capture for a page whose shape is ready' + stack.tail());

  // ④ 带输入的操作：为他一个人收（在本进程的引擎里重放）
  await sleep(5500);
  const q = pathOfId(first.json.html, 'q');
  assert.ok(q, 'the search field is in the collected document');
  const r1 = (await whole()).stats.renders;
  const typed = await stack.req('POST', '/rbi/act', { cookie: a2.cookie, body: { base: '/projects', actions: [{ kind: 'input', path: q, value: 'au' }] } });
  assert.equal(typed.status, 200, stack.tail());
  assert.equal(typed.json.filled, undefined, 'typing is collected for him alone, not filled');
  assert.equal((await whole()).stats.renders, r1 + 1, 'one capture, for him');
  assert.ok(STYLED(typed.json.css));
  assert.equal((await whole()).stats.writes, 0, 'nothing was written');
});
