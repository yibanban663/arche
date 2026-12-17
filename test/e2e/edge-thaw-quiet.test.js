'use strict';
// 藏起来、重新被看见的那两下不让页面知道（thawQuiet，缺省关；见 docs/EDGE.md“一个人的页留着”）。合成站点 st.wake：项目页上有一行 #wake，
//   页面自己记 visibilitychange、focus 各来过几回（data-vis、data-focus），重新被看见时记一笔 data-ask。
//   接着他留着的那一页做一下操作（解冻那一页、让它重新被看见）：
//   ① 只开着解冻以后重新被看见（v0.72.0 的样子）：页面被告知“又被看见了”——它问了一回。不少页面这时候去问数据：实验室站点上它问自己的地址，
//      边缘不给，页面弹一个出错提示，访客手上是照样子填的页时“点之前对骨架”就对不上，这一下点击不重放
//   ② 再开着 thawQuiet：页面上这两笔都是 0，没有问——它不知道自己被藏起来过。操作照旧做了
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

// body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一个算法：从 body 往下数子元素，跳过 script 那些）
function where(html) {
  const out = {}, s = String(html || ''), i = s.indexOf('<body'), stack = [{ n: 0, path: '' }], VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/, SKIP = /^(?:script|noscript|template|meta)$/;
  const b = i < 0 ? s : s.slice(s.indexOf('>', i) + 1, s.lastIndexOf('</body>') > 0 ? s.lastIndexOf('</body>') : undefined);
  const re = /<(\/?)([a-zA-Z0-9]+)((?:"[^"]*"|'[^']*'|[^>])*?)>/g;
  let m;
  while ((m = re.exec(b))) {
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
// #wake 那一行上页面自己记的数
function wake(html) {
  const m = /<p[^>]*\sid="wake"[^>]*>/.exec(String(html || ''));
  if (!m) return null;
  const num = (name) => { const r = new RegExp('\\s' + name + '="(\\d+)"').exec(m[0]); return r ? Number(r[1]) : null; };
  return { vis: num('data-vis'), focus: num('data-focus'), ask: /\sdata-ask="1"/.test(m[0]) };
}
const rows = (html) => (String(html || '').match(/class="own"/g) || []).length;

async function kept(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack); // 页面上的东西要在源站那一边先摆好，他打开的那一页才有
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const w = where(first.text);
  assert.ok(w.more, 'the button is on the page' + stack.tail());
  const act = async () => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', id: w.more.id, path: w.more.path }] } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return String(r.json.html || '');
  };
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, act, counted };
}

test('thawVisible on its own (as in v0.72.0): the page he kept is told that it was shown again, and it asks — the old behaviour', { timeout: 300000 }, async (t) => {
  const p = await kept(t, { thawVisible: true }, (stack) => { stack.origin.st.wake = true; });
  const html = await p.act();
  const k = wake(html);
  assert.ok(k, 'the line is on the picture' + p.stack.tail());
  assert.ok(k.vis >= 1, 'the page was told it became visible again (visibilitychange ' + k.vis + ' times, focus ' + k.focus + ')');
  assert.equal(k.ask, true, 'and it asked');
  assert.ok(rows(html) , 'the click was done on the page' + p.stack.tail());
  const s = await p.counted();
  assert.equal(s.againIn, 1, 'it was done on the page he kept');
});

test('thawVisible with thawQuiet on: the page he kept does not hear that it was hidden and shown again — nothing asked; the click is done as before', { timeout: 300000 }, async (t) => {
  const p = await kept(t, { thawVisible: true, thawQuiet: true }, (stack) => { stack.origin.st.wake = true; });
  const html = await p.act();
  const k = wake(html);
  assert.ok(k, 'the line is on the picture' + p.stack.tail());
  assert.equal(k.vis, 0, 'no visibilitychange reached the page');
  assert.equal(k.focus, 0, 'no focus event reached the page');
  assert.equal(k.ask, false, 'it asked nothing');
  assert.ok(rows(html) , 'the click was done on the page' + p.stack.tail());
  const s = await p.counted();
  assert.equal(s.againIn, 1, 'it was done on the page he kept');
});
