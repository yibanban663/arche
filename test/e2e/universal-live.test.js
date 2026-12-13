'use strict';
// 通用模式 G 组里“实时连接”这一类。量出来的现状：页面发起的 WebSocket 不经过引擎的请求拦截，是从引擎的浏览器直接连出去的
//   （引擎代码里原来写着“直接断开”，实际拦不住；边缘也没法替它答复，访客看到的是没有实时数据的一页）。
//   原来这是悄悄发生的，谁也不知道哪几页要实时数据。现在记一笔：计数里 live 是一共开过几条；侦察模式里记在清单的这一页上（live），学完看得见。
//   日志那一行、清单里只有路径形态和个数，不带页面上的字。清单写的是“显式声明，不静默降级”：这里做到的是“不静默”，声明还得人来写。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack } = require('../support/stack');

test('a page that opens a live connection: the engine cannot stop it, the page still comes, and it is written down — a count, and a note on that page of the manifest', { timeout: 600000 }, async (t) => {
  const stack = await startStack(); // 侦察模式（没有预先放好的清单）：哪一页都给，学下来的记在清单上
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/live' } });
  assert.ok(r.status === 200 && r.json.ok === true && r.json.filled === undefined, 'the page comes' + stack.tail());
  assert.ok(/<h1[^>]*>Live<\/h1>/.test(r.json.html) && !/<script[\s>]/i.test(r.json.html), 'without the origin’s script');
  assert.ok(/closed/.test(r.json.html), 'the connection is cut, as the page itself says');
  const whole = (await stack.admin('GET', '/rbi/admin/state')).json;
  assert.equal(whole.stats.live, 1, 'counted (origin saw the handshake ' + (stack.origin.st.hits['ws-upgrade'] || 0) + ' times)');
  assert.equal(whole.manifest.pages['/live'].live, 1, 'and written on that page of the manifest');
  const line = stack.logs.join('').split('\n').find((l) => l.includes('live connections'));
  assert.ok(line && line.includes('/live') && line.includes('n=1'), 'one line in the log' + stack.tail());
  assert.ok(!line.includes('connecting'), 'the path and a number, nothing of the page’s words');
  // 清单是过一会儿才写到盘上的：等它落盘再看
  assert.ok(await stack.until(() => fs.existsSync(path.join(stack.state, 'manifest.json')), 20000), 'the manifest is written to disk' + stack.tail());
  assert.ok(!fs.readFileSync(path.join(stack.state, 'manifest.json'), 'utf8').includes('connecting'), 'nor in the manifest');
});
