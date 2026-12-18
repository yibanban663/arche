'use strict';
// 预取发给访客的文档另记一摊，不挤掉他正在看的那一份（RBI_SPARE_DOCS_ASIDE，缺省关；docs/EDGE.md“预取来的文档另记一摊”）。两条都不启动浏览器：照固定脚本的办法发 /rbi/page（预取）和 /rbi/act。
//   他打开列表页（按人收的，手里那一页留着一会儿），预取接着替他先收了 6 页备着、一页一份发给他；然后他在列表页上点一下，带着手上这一页的编号、骨架、here 回来。
//   ① 缺省（旧行为，钉住）：每个会话只记最近发出去的 6 份，预取那 6 份把他正在看的这一页挤出去了——编号找不到，不接着用他留着的那一页，重新打开（againFresh +1）
//   ② 开着：预取那几份另记一摊，他正在看的这一页还在——接着用他留着的那一页做这一下（againIn +1，没有重新打开）
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

// 他登录、要一页（为他自己收的真页，带着编号）；接着预取：替他先收着备用的，一页一份发给他，数够 6 份为止
async function opened(t, opts) {
  const stack = await startStack(Object.assign({ go: true, goLearn: true, delta: true, keepReal: true, prefetch: true, prefetchCapture: true, keepMs: 90000 }, opts));
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const open = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.ok(open.status === 200 && open.json && open.json.ok === true && open.json.filled !== true, 'a real page of his own' + stack.tail());
  assert.equal(typeof open.json.id, 'string', 'his page carries its number (delta on)');
  let given = 0;
  for (const p of ['/admin', '/status', '/poster', '/chat', '/wallet', '/deals', '/projects/1', '/reports']) {
    if (given >= 6) break;
    const w = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p, warm: true } });
    if (w.status === 200 && w.json && typeof w.json.html === 'string' && typeof w.json.id === 'string') given++;
  }
  assert.ok(given >= 6, 'at least six prefetched pages were handed to him (got ' + given + ')' + stack.tail());
  return { stack, who, page: open.json };
}
// 他在这一页上点一下：照固定脚本交操作——带手上这一页的骨架、它的编号、here
async function clicking(p) {
  const r = await p.stack.req('POST', '/rbi/act', { cookie: p.who.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: pathOfId(String(p.page.html), 'q') }], skel: shapeLib.skelOfHtml(p.page.html), doc: p.page.id, here: true } });
  assert.equal(r.status, 200, p.stack.tail());
  assert.ok(r.json && r.json.ok === true, String(r.json && r.json.msg) + p.stack.tail());
}
const counted = async (stack) => (await stack.admin('GET', '/rbi/admin/state')).json.stats;

test('off (the default, as before): six prefetched pages push the page he is on out of his list — his click does not continue on the page he kept; it is opened again', { timeout: 300000 }, async (t) => {
  const p = await opened(t, {});
  const s0 = await counted(p.stack);
  await clicking(p);
  const s1 = await counted(p.stack);
  assert.deepEqual([s1.againIn - s0.againIn, s1.againFresh - s0.againFresh], [0, 1], 'opened again: the number of the page he was on was no longer there');
});

test('on: however many pages are prefetched for him, the page he is on stays — his click continues on the page he kept', { timeout: 300000 }, async (t) => {
  const p = await opened(t, { spareDocsAside: true });
  const s0 = await counted(p.stack);
  await clicking(p);
  const s1 = await counted(p.stack);
  assert.deepEqual([s1.againIn - s0.againIn, s1.againFresh - s0.againFresh], [1, 0], 'done on the page he kept; nothing was opened again');
});
