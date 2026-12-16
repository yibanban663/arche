'use strict';
// 先发一帧不先发“拆旧的那一下”（RBI_TORN_SHARE，缺省 0 = 不看；docs/EDGE.md“先发一帧”）。照固定脚本交操作的办法直接发 /rbi/act（不另开访客的浏览器）。
//   合成站点开着 st.teardown：项目页的筛选框一有输入，先把主区域整个拆了（只剩一行“正在取”），过 0.6 秒才重新问数据、画回来、再筛。
//   ① 缺省（0）：和以前一模一样——头一张变了的样子就是拆掉的那一张，先发给了他（线上有的站点清空搜索框、点进明细页时访客手上闪一屏空白，就是这个）
//   ② 开着（60）：拆掉的那一张不先发；重新画上来的那一张先发，停稳的那一张拿着票来要照旧
//   ③ 开着、拆掉以后一直不画回来：这一回什么都不先发，照旧只给停稳的那一张
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); };
// body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一算法）
function where(html) {
  const out = {}, stack = [{ n: 0, path: '' }], VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/, SKIP = /^(?:script|noscript|template|meta)$/;
  const re = /<(\/?)([a-zA-Z0-9]+)((?:"[^"]*"|'[^']*'|[^>])*?)>/g;
  let m;
  while ((m = re.exec(body(html)))) {
    const top = stack[stack.length - 1], tag = m[2].toLowerCase();
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    if (SKIP.test(tag)) continue;
    const path = top.path + (top.path ? '/' : '') + top.n++;
    const own = /\sid="([^"]*)"/.exec(m[0]), num = /\sdata-xy-id="(\d+)"/.exec(m[0]);
    if (own && num) out[own[1]] = { id: Number(num[1]), path };
    if (!VOID.test(tag)) stack.push({ n: 0, path });
  }
  return out;
}
const input = (w, value) => ({ kind: 'input', id: w.id, path: w.path, value });

// 他打开列表，然后照固定脚本的样在筛选框里输一个字
async function typing(t, opts, teardownMs) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  stack.origin.st.teardown = teardownMs;
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const q = where(first.text).q;
  assert.ok(q, 'the filter box is on the page');
  const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [input(q, 'a')] } });
  assert.equal(r.status, 200, stack.tail());
  assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } });
  return { stack, r: r.json, follow, stats: (await stack.admin('GET', '/rbi/admin/state')).json.stats };
}

test('off (the default): the picture taken while the page was torn down goes out early, exactly as before', { timeout: 300000 }, async (t) => {
  const p = await typing(t, { earlyFrame: true }, 600);
  assert.equal(p.r.early, true, 'said: this one goes first');
  assert.match(p.r.html, /class="loading"/, 'and it is the torn-down picture: only the “loading” line is on it' + p.stack.tail());
  assert.doesNotMatch(p.r.html, /class="rows"/, 'the list is not on it');
});

test('on: the torn-down picture is not sent early; the list drawn after it is, and the ticket still brings the settled picture', { timeout: 300000 }, async (t) => {
  const p = await typing(t, { earlyFrame: true, tornShare: 60 }, 600);
  assert.equal(p.r.early, true, 'a picture went first');
  assert.doesNotMatch(p.r.html, /class="loading"/, 'and it is not the torn-down one: he never has a blank page in his hands' + p.stack.tail());
  assert.match(p.r.html, /class="rows"/, 'the list drawn after the teardown is on it');
  assert.equal(typeof p.r.follow, 'string', 'the ticket for the settled picture is there');
  const done = await p.follow(p.r.follow);
  assert.equal(done.status, 200, p.stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.ok(done.json.same === true || /class="rows"/.test(done.json.html), 'the settled picture is the list too (or said to be the same)');
  assert.equal(p.stats.early || 0, 1, 'counted as one picture going early');
});

test('on, and the page stays torn down: nothing goes early this time — only the settled picture, as when the early frame was never asked for', { timeout: 300000 }, async (t) => {
  const p = await typing(t, { earlyFrame: true, tornShare: 60 }, 6000);
  assert.equal(p.r.early, undefined, 'nothing said to go first');
  assert.equal(p.r.follow, undefined, 'no ticket');
  assert.match(p.r.html, /class="loading"/, 'the settled picture is the torn-down one: that is what the page really shows' + p.stack.tail());
  assert.equal(p.stats.early || 0, 0, 'nothing went out early');
});
