'use strict';
// 留着的页解冻以后还要照常画（docs/EDGE.md“一个人的页留着”）。接着用他留着的那一页做操作：页面上有的东西要量过尺寸、走过动画帧才画出来。
//   解冻以后浏览器把这一页当成看不见的，这两样都不跑，这些东西就一直画不出来——访客拿到的那一张上没有它们。开着 thawVisible 时解冻让它重新被看见
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

// body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一算法：从 body 往下数子元素，跳过 script 那些）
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
const cells = (html) => (String(html || '').match(/<span class="cell"[^>]*><\/span>/g) || []).length; // 画得晚的那几个格子（边缘给每个元素加了编号属性，所以属性不全写）

async function kept(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack); // 页面上的东西要在源站那一边先摆好，他打开的那一页才有
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const w = where(first.text);
  assert.ok(w.late, 'the button is on the page' + stack.tail());
  const act = async () => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', id: w.late.id, path: w.late.path }] } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return String(r.json.html || '');
  };
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, act, counted };
}

test('on the page he kept, what the page draws only after it has been measured and an animation frame has run is on the picture too (thawVisible on)', { timeout: 300000 }, async (t) => {
  const p = await kept(t, { thawVisible: true }, (stack) => { stack.origin.st.late = true; });
  const html = await p.act();
  assert.match(html, /id="grown"/, 'the empty block is there right after the click' + p.stack.tail());
  assert.equal(cells(html), 12, 'the cells were drawn after the block was measured' + p.stack.tail());
  const s = await p.counted();
  assert.equal(s.againIn, 1, 'it was done on the page he kept');
  assert.equal(s.againFresh, 0, 'nothing was done again from the start');
});

test('the switch off (as before): the page is not shown again after it was thawed, so the cells are not on the picture — the old behaviour', { timeout: 300000 }, async (t) => {
  const p = await kept(t, {}, (stack) => { stack.origin.st.late = true; });
  const html = await p.act();
  assert.match(html, /id="grown"/, 'the empty block is there right after the click' + p.stack.tail());
  assert.equal(cells(html), 0, 'nothing drew them: the page was treated as not visible' + p.stack.tail());
  const s = await p.counted();
  assert.equal(s.againIn, 1, 'it was done on the page he kept');
});
