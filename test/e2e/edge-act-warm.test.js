'use strict';
// 动作预取（RBI_ACT_PREFETCH）：悬停/聚焦时先让边缘把这一下做掉（warm），真点的时候已经做过，不再回放。
// 合成站点 /projects 上的“Load more”按钮：点一下还在这一页，多两行。
//   ① 先发 warm：边缘在留着的那一页上重放，只回小答复（不带正文）；
//   ② 再发同一串操作（= 真点）：前缀已经做过，不再重放、不再渲染，直接给当前这一页（含新行）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, sleep } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

test('an action is pre-run on hover (warm) and the real click reuses it: no second replay, same page state', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ go: true, actWarm: true });
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const renders = async () => (await whole()).stats.renders;
  const a1 = await stack.login('admin1');

  for (const p of ['/projects', '/admin']) assert.equal((await open(a1, p)).status, 200, 'learn ' + p + stack.tail());
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/projects'); return x && !x.failed; }, 180000), 'shape /projects' + stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/admin'); return x && !x.failed; }, 180000), 'shape /admin' + stack.tail());
  await sleep(5500);

  const f1 = await open(a1, '/projects');
  assert.ok(f1.json.ok && f1.json.filled && f1.json.html.includes('Alice Admin'), 'he has the filled page' + stack.tail());
  const more = pathOfId(f1.json.html, 'more');
  assert.ok(more, 'Load more button is in the page' + stack.tail());
  const skel = shapeLib.skelOfHtml(f1.json.html);
  const r0 = await renders();

  // ① 预跑：只回小答复，不带正文
  const w = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }], warm: true, skel } });
  assert.equal(w.status, 200, stack.tail());
  assert.equal(w.json.ok, true, stack.tail());
  assert.equal(w.json.warm, true, 'it was a warm request' + stack.tail());
  assert.equal(w.json.path, '/projects', 'the warm action changed this page' + stack.tail());
  assert.equal(w.json.html, undefined, 'the warm reply carries no page body' + stack.tail());
  assert.equal(await renders(), r0 + 1, 'the warm action was replayed once' + stack.tail());

  // ② 真点：同一串操作再交；边缘做过的不再做 → 不再渲染，直接给当前这一页（多了 Load more 的行）
  const c = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }], skel } });
  assert.equal(c.status, 200, stack.tail());
  assert.equal(c.json.ok, true, stack.tail());
  assert.equal(c.json.path, '/projects', stack.tail());
  assert.equal(await renders(), r0 + 1, 'the real click does not replay the action again' + stack.tail());
  const rows0 = (f1.json.html.match(/<tr[\s>]/g) || []).length, rows1 = (c.json.html.match(/<tr[\s>]/g) || []).length;
  assert.ok(rows1 > rows0, 'the click still has its effect: more rows than the page he had' + stack.tail());
  assert.ok(c.json.html.includes('Amber'), 'the row Load more brings in (Alice has four projects, three on the first page)' + stack.tail());
  assert.equal(c.json.early, undefined, 'no early frame for the warm-then-real path' + stack.tail());
});

// 清单里有写接口（或者开着侦察、什么都转）：不预跑。预跑的是点击，点下去页面做不做写操作边缘事先不知道——鼠标停上去就可能真的写下去。
//   真点了照旧回放。清单里只有读接口时照常预跑。
const READS = { 'GET /auth/me': { n: 1 }, 'GET /api/meta': { n: 1 }, 'GET /api/projects': { n: 1 } }; // 项目页要的三个读接口
async function stackWithManifest(t, rules, learn) {
  const stack = await startStack({ noShapes: true, actWarm: true, manifest: { learn: !!learn, learnedAt: null, pages: { '/projects': { n: 1, rules: {} } }, rules } });
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  const page = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } });
  assert.ok(page.status === 200 && page.json.ok === true && page.json.html.includes('Alice Admin'), 'his page' + stack.tail());
  return { stack, a1, more: pathOfId(page.json.html, 'more') };
}
const warmClick = (stack, who, more) => stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }], warm: true } });

test('with a write interface in the manifest, or while learning, an action is not pre-run: a click may write and the edge cannot know beforehand', { timeout: 600000 }, async (t) => {
  for (const [rules, learn, why] of [[Object.assign({ 'POST /api/thing': { n: 1 } }, READS), false, 'a write interface in the manifest'], [{}, true, 'learning mode']]) {
    const { stack, a1, more } = await stackWithManifest(t, rules, learn);
    const state = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
    const r0 = (await state()).stats.renders;
    const w = await warmClick(stack, a1, more);
    assert.equal(w.status, 204, why + ': nothing was pre-run' + stack.tail());
    assert.equal((await state()).stats.renders, r0, why + ': no page was collected for it');
    assert.equal(((await state()).stats.actWarmSkip || 0), 1, why + ': counted as skipped');
    const c = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
    assert.ok(c.status === 200 && c.json.ok === true && c.json.html.includes('Amber'), why + ': the real click is replayed as before' + stack.tail());
  }
  const { stack, a1, more } = await stackWithManifest(t, READS, false);
  const r0 = (await stack.admin('GET', '/rbi/admin/state')).json.stats.renders;
  const w = await warmClick(stack, a1, more);
  assert.ok(w.status === 200 && w.json.warm === true, 'only read interfaces in the manifest: pre-run as usual' + stack.tail());
  assert.equal((await stack.admin('GET', '/rbi/admin/state')).json.stats.renders, r0 + 1, 'the warm action was replayed once');
});
