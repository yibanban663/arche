'use strict';
// 带着操作的那一回不先发打开过程中的那一帧（RBI_EARLY_OPEN_PAGES_ONLY，缺省关；docs/EDGE.md“带着操作的那一回不先发打开过程中的那一帧”）。
//   两条都不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act。合成站点上“点了第一步”是两段（st.later 加一个慢一点的接口）：点了，根元素上马上多一个 data-step；
//   过 0.25 秒才去问数据，0.4 秒后回来了，第二步的按钮才画出来。
//   这一页要现打开：交操作的是另一个会话（同一个账号又登录了一回），他名下没有留着的页，收 DOM 的服务从头打开列表页——页面打开之后变了、稳了一小会儿，“打开也先发一帧”那一条就先拍一张。
//   ① 缺省（旧行为，钉住）：这一张也当成他这一下“先发的那一帧”发给他——答应里带 early、follow，正文是点之前的样子（第一步的记号还没有）；拿着票来要，给的是停稳的那一张
//   ② 开着：他这一下拿到的头一张就是点下去以后的（第一步的记号已经在上面），打开过程中的那几帧不给他；拿着票来要，给的是停稳的那一张
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const twoStages = (st) => { st.chain = true; st.later = 250; st.slow['/api/chain'] = 400; }; // 第一步点下去：页面马上变一回，0.25 秒后才问数据，0.4 秒后回来第二步才画出来
const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); }; // 整份文档取 body 里面；本来就是 body 里面的就原样
// body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一算法：从 body 往下数子元素，跳过 script 那些）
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
const click = (w) => ({ kind: 'click', id: w.id, path: w.path });

// 他打开列表，然后另一个会话（同一个账号，名下没有留着的页）照固定脚本的样交操作：这一页得现打开
async function handed(t, opts) {
  const stack = await startStack(opts);
  t.after(() => stack.stop());
  twoStages(stack.origin.st);
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const s1 = where(first.text).step1;
  assert.ok(s1, 'the first step is on the page' + stack.tail());
  const other = await stack.login('admin2');
  assert.notEqual(other.cookie, who.cookie, 'another session of his: nothing is kept for it yet');
  return { stack, other, s1 };
}

test('off (the default, as before): when the page has to be opened for what he handed over, the picture taken while it was opening goes out to him as the early one — before the click', { timeout: 300000 }, async (t) => {
  const p = await handed(t, { earlyFrame: true, morph: true });
  const r = await p.stack.req('POST', '/rbi/act', { cookie: p.other.cookie, body: { base: '/projects', actions: [click(p.s1)] } });
  assert.equal(r.status, 200, p.stack.tail());
  assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
  const one = r.json;
  assert.equal(one.early, true, 'said: this one goes first');
  assert.equal(typeof one.follow, 'string', 'and here is the ticket for the settled one');
  assert.doesNotMatch(one.html, /data-step/, 'the page had not been clicked when this one was taken: it is the picture from while the page was opening' + p.stack.tail());
  assert.match(one.html, /id="step1"/, 'the page as it was before his click');
  const done = await p.stack.req('POST', '/rbi/page', { cookie: p.other.cookie, body: { follow: one.follow } });
  assert.equal(done.status, 200, p.stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.match(done.json.html, /id="step2"/, 'the settled one has what his click brought');
});

test('on: the first picture he gets for what he handed over is from after the click — the ones taken while the page was opening are not sent to him', { timeout: 300000 }, async (t) => {
  const p = await handed(t, { earlyFrame: true, morph: true, earlyOpenPagesOnly: true });
  const r = await p.stack.req('POST', '/rbi/act', { cookie: p.other.cookie, body: { base: '/projects', actions: [click(p.s1)] } });
  assert.equal(r.status, 200, p.stack.tail());
  assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
  const one = r.json;
  assert.match(one.html, /data-step="1"/, 'the first picture he gets was taken after the click: nothing from before it goes out' + p.stack.tail());
  if (one.early === true) {
    assert.doesNotMatch(one.html, /id="step2"/, 'the early one was taken before the page settled: the second step is not drawn yet');
    const done = await p.stack.req('POST', '/rbi/page', { cookie: p.other.cookie, body: { follow: one.follow } });
    assert.equal(done.status, 200, p.stack.tail());
    assert.equal(done.json.ok, true, String(done.json && done.json.msg));
    assert.match(done.json.html, /id="step2"/, 'the settled one has the second step');
  } else {
    assert.match(one.html, /id="step2"/, 'no early one went out: this is the settled picture');
  }
});
