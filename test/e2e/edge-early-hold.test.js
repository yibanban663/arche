'use strict';
// 先发一帧的稳住时间（RBI_EARLY_HOLD_MS，缺省 120 毫秒；docs/EDGE.md“先发一帧”）。不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act。
//   合成站点上“点了第一步”在这里是三段：点了，根元素上马上多一个 data-step（页面变了）；过 0.1 秒去问数据（0.4 秒后回来），第二步的按钮才画出来（页面又变了）
//   ① 缺省（120 毫秒）：第一回变化之后只稳了 0.1 秒就去问数据了，不够 120：不拍；等第二回变化之后再稳住才拍——先发的那一张上第二步已经有了
//   ② 给 60 毫秒：第一回变化之后稳够 60 就拍——先发的那一张上只有第一步、还没有第二步；拿着票去要停稳的那一张，第二步在上面
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); };
function where(html) { // body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一算法）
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
const threeParts = (st) => { st.chain = true; st.later = 100; st.slow['/api/chain'] = 400; };

async function acting(t, opts) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  threeParts(stack.origin.st);
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const s1 = where(first.text).step1;
  assert.ok(s1, 'the first step is on the page' + stack.tail());
  const act = async () => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', id: s1.id, path: s1.path }] } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } });
  return { stack, act, follow };
}

test('default (120 ms): a change that is followed by a data call 0.1 s later is not steady long enough — the early picture waits for the second change and already has the second step', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { earlyFrame: true, morph: true });
  const one = await p.act();
  assert.equal(one.early, true, 'the early picture goes first' + p.stack.tail());
  assert.equal(typeof one.follow, 'string', 'with the ticket');
  assert.match(one.html, /data-step="1"/, 'taken after the page had changed');
  assert.match(one.html, /id="step2"/, 'and after the second change: the second step is already on it' + p.stack.tail());
});

test('set to 60 ms: the early picture is taken as soon as the first change has been steady for 60 ms — it has the first step and not the second; the ticket brings the settled picture with the second step', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { earlyFrame: true, earlyHoldMs: 60, morph: true });
  const one = await p.act();
  assert.equal(one.early, true, 'the early picture goes first' + p.stack.tail());
  assert.equal(typeof one.follow, 'string', 'with the ticket');
  assert.match(one.html, /data-step="1"/, 'taken after the first change');
  assert.doesNotMatch(one.html, /id="step2"/, 'and before the second change: the second step is not on it yet' + p.stack.tail());
  const done = await p.follow(one.follow);
  assert.equal(done.status, 200, p.stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.match(done.json.html, /id="step2"/, 'the settled picture has the second step');
});
