'use strict';
// 有人正等着收页的时候，不替他另起预取的收页（RBI_FOREGROUND_FIRST，缺省关：照旧）。两页在同一个浏览器里抢处理器，等着的那一页自己就慢了。
//   合成站点上：他开着项目页（真收的、留给他），点了一下“Load more”——这一下要等的数据接口调成慢 2.5 秒；同一时刻又替他预取管理那一页
//   （标了“按人收”，预取时先替他收一页备着，见 edge-prefetch-capture.test.js）。
//   ① 开着：预取那一次等他这一下收完才开始收——预取回到手上时，他那一页早收完了
//   ② 开着、等的上限调成 0.5 秒：等不到他收完就照旧开始收（不叫预取一直等不到），比他那一页先收完
//   ③ 缺省关着：照旧，预取马上开始收，比他那一页先收完
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, until, sleep } = require('../support/stack');

// 学出清单、关掉侦察、等其中几页的样子有了（见 edge-click.test.js）
async function ready(stack, pages) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of pages) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of pages) assert.ok(await until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p.split('?')[0]); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
  await sleep(5500);
  return whole;
}
const person = (stack, page, on) => stack.admin('POST', '/rbi/admin/per-person', { page, on });

// 两页都标成“按人收”；他开着项目页；他点“Load more”（#more）那一下要等的接口慢 2.5 秒。w 是按钮的结构位置
async function scene(t, opts) {
  const stack = await startStack(Object.assign({ prefetch: true, prefetchCapture: true, prefetchTtlMs: 8000 }, opts || {}));
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  for (const p of ['/projects', '/admin']) assert.equal((await person(stack, p, true)).status, 200, 'per-person ' + p);
  const a1 = await stack.login('admin1');
  const mine = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } });
  assert.equal(mine.status, 200, stack.tail());
  assert.equal(mine.json.ok, true, stack.tail());
  const w = pathOfId(mine.json.html, 'more');
  assert.ok(typeof w === 'string', 'the button is on his page' + stack.tail());
  stack.origin.st.slow = { '/api/projects?offset=3&limit=2': 2500 };
  return { stack, a1, whole, w };
}
// 他点“Load more”，同一时刻替他预取管理那一页。回两个答复和各自回来的时刻
async function clickAndWarm(p) {
  const out = { t0: Date.now() };
  const click = p.stack.req('POST', '/rbi/act', { cookie: p.a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: p.w }] } }).then((r) => { out.click = { at: Date.now() - out.t0, r }; return out.click; });
  const warm = p.stack.req('POST', '/rbi/page', { cookie: p.a1.cookie, body: { path: '/admin', warm: true } }).then((r) => { out.warm = { at: Date.now() - out.t0, r }; return out.warm; });
  await Promise.all([click, warm]);
  assert.equal(out.click.r.status, 200, 'his click came back' + p.stack.tail());
  assert.equal(out.click.r.json.ok, true, String(out.click.r.json && out.click.r.json.msg));
  assert.equal(out.warm.r.status, 200, 'the prefetch came back' + p.stack.tail());
  assert.equal(out.warm.r.json.real, true, 'collected for him ahead of time' + p.stack.tail());
  out.gap = out.warm.at - out.click.at;
  return out;
}

test('on: while he is waiting for his own page, a prefetch does not start collecting — it begins after his page is done', { timeout: 600000 }, async (t) => {
  const p = await scene(t, { foregroundFirst: true });
  const before = (await p.whole()).stats, o = await clickAndWarm(p);
  assert.ok(o.gap >= 0, 'the prefetch came back only after his own page was done (ms between the two answers: ' + o.gap + ')');
  const now = (await p.whole()).stats;
  assert.equal(now.warmReal, (before.warmReal || 0) + 1, 'one page was collected for him ahead of time');
});

test('on, with a short wait: when his page is not done within the limit, the prefetch goes ahead as usual', { timeout: 600000 }, async (t) => {
  const p = await scene(t, { foregroundFirst: true, foregroundWaitMs: 500 });
  const o = await clickAndWarm(p);
  assert.ok(o.gap < 0, 'the prefetch did not wait for his page all the way (ms between the two answers: ' + o.gap + ')');
});

test('off (the default): the prefetch collects right away, while his own page is still being collected — as before', { timeout: 600000 }, async (t) => {
  const p = await scene(t, {});
  const o = await clickAndWarm(p);
  assert.ok(o.gap < 0, 'the prefetch was done before his page was (ms between the two answers: ' + o.gap + ')');
});
