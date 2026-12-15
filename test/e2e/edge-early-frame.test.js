'use strict';
// 页内点按先发一帧（RBI_EARLY_FRAME，缺省关；docs/EDGE.md“先发一帧”）。前两条不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act；第三条是真浏览器。
//   合成站点上“点了第一步”在这里是两段（st.later 加一个慢一点的接口）：点了，根元素上马上多一个 data-step；过 0.25 秒才去问数据，0.4 秒后回来了，第二步的按钮才画出来
//   ① 缺省关着：/rbi/act 照旧只给停稳的那一张（第二步已经在上面），没有 early、没有 follow
//   ② 开着：/rbi/act 先回操作之后头一张变了的样子（第二步还没画出来），答应里带 early、follow；拿着 follow 来要（POST /rbi/page），给的是停稳的那一张。
//      票只能用一回、只能他自己用。页面一变就是停稳的那个样子时，follow 只说一声 same
//   ③ 真浏览器里：他点下去，头一段的画面在第二段画出来之前就在他手上了；停稳的那一张随后换上；他接着点第二步照旧管用
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

const twoStages = (st) => { st.chain = true; st.later = 250; st.slow['/api/chain'] = 400; }; // 第一步点下去：页面马上变一回，0.25 秒后才问数据，0.4 秒后回来第二步才画出来（0.25 秒：页面变了之后要稳 0.12 秒才先发那一帧，留出余量，机器慢些也不会在数据请求发出去之前没稳住）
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
const input = (w, value) => ({ kind: 'input', id: w.id, path: w.path, value });
const click = (w) => ({ kind: 'click', id: w.id, path: w.path });

// 他打开列表，然后照固定脚本的样交操作
async function acting(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack); // 页面上的东西要在源站那一边先摆好，他打开的那一页才有
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const act = async (actions) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket, cookie) => stack.req('POST', '/rbi/page', { cookie: cookie || who.cookie, body: { follow: ticket } });
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, who, first, act, follow, counted };
}

test('off (the default): what he handed over still gets only the settled picture — nothing marked early, no ticket', { timeout: 300000 }, async (t) => {
  const p = await acting(t, {}, (stack) => { twoStages(stack.origin.st); });
  const s1 = where(p.first.text).step1;
  assert.ok(s1, 'the first step is on the page' + p.stack.tail());
  const one = await p.act([click(s1)]);
  assert.equal(one.early, undefined, 'not said to go first');
  assert.equal(one.follow, undefined, 'no ticket: there is nothing to come back for');
  assert.match(one.html, /id="step2"/, 'the second step is already there: this is the picture after the page settled' + p.stack.tail());
  const s = await p.counted();
  assert.equal(s.early || 0, 0, 'nothing went out early');
});

test('on: the answer to what he handed over is the picture taken as soon as the page had changed, marked early, with a ticket; the ticket brings the settled picture; it is his and one-time', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { earlyFrame: true, morph: true }, (stack) => { twoStages(stack.origin.st); });
  const s1 = where(p.first.text).step1;
  assert.ok(s1, 'the first step is on the page' + p.stack.tail());
  const one = await p.act([click(s1)]);
  assert.equal(one.early, true, 'said: this one goes first, the settled one is still to come');
  assert.equal(typeof one.follow, 'string', 'and here is the ticket for the settled one');
  assert.ok(one.follow.length >= 12, 'the ticket is not something to guess');
  assert.match(one.html, /data-step="1"/, 'the page had changed when this one was taken');
  assert.doesNotMatch(one.html, /id="step2"/, 'the second step is not drawn yet in this one: it was taken before the page settled' + p.stack.tail());
  const done = await p.follow(one.follow);
  assert.equal(done.status, 200, p.stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.notEqual(done.json.same, true, 'the settled one is another picture');
  assert.match(done.json.html, /id="step2"/, 'the settled one has the second step');
  assert.equal(done.json.early, undefined, 'the settled one is not marked early');
  const once = await p.follow(one.follow);
  assert.equal(once.status, 404, 'the ticket was used once: it is no longer there');

  const s2 = where(done.json.html).step2;
  assert.ok(s2, 'the second step is on the settled picture');
  const two = await p.act([click(s1), click(s2)]); // 第二步：点了根元素上马上记一笔，页面不再变了
  assert.equal(two.early, true, 'still goes first');
  assert.match(two.html, /data-done="1"/, 'the page had changed when this one was taken');
  const same = await p.follow(two.follow);
  assert.equal(same.status, 200, p.stack.tail());
  assert.deepEqual(same.json, { ok: true, same: true }, 'the settled one is the very same picture: nothing to hand over again');

  const q = where(done.json.html).q;
  assert.ok(q, 'the filter box is on the page');
  const three = await p.act([click(s1), click(s2), input(q, 'a')]);
  assert.equal(three.early, true, 'goes first too');
  const other = await p.stack.login('admin3');
  const notHis = await p.follow(three.follow, other.cookie);
  assert.equal(notHis.status, 404, "somebody else's ticket is no ticket");

  const s = await p.counted();
  assert.equal(s.early, 3, 'three pictures went out early');
  assert.equal(s.earlySame, 1, 'once the settled one was the same picture');
  assert.equal(s.againIn, 3, 'all three were done on the page he kept');
});

test('on: the settled picture is called the same as the early one even when the clock has moved on in between — only the time cell differs, that is not a change', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { earlyFrame: true, morph: true }, (stack) => { twoStages(stack.origin.st); stack.origin.st.clockMs = 100; }); // 侧栏的时钟 0.1 秒走一格：先发的那一张和停稳的那一张之间时钟一定走过
  const s1 = where(p.first.text).step1;
  assert.ok(s1, 'the first step is on the page' + p.stack.tail());
  const one = await p.act([click(s1)]);
  assert.equal(one.early, true, 'said: this one goes first');
  assert.doesNotMatch(one.html, /id="step2"/, 'taken before the second step is drawn');
  const done = await p.follow(one.follow);
  assert.equal(done.status, 200, p.stack.tail());
  assert.match(done.json.html, /id="step2"/, 'the settled one has the second step');
  const s2 = where(done.json.html).step2;
  assert.ok(s2, 'the second step is on the settled picture');
  const two = await p.act([click(s1), click(s2)]); // 第二步（同一串：从新打开的那一页起交来的操作，见上面一条）：点了根元素上马上记一笔，页面不再变了（时钟还在走）
  assert.equal(two.early, true, 'still goes first');
  assert.match(two.html, /data-done="1"/, 'the page had changed when this one was taken');
  const same = await p.follow(two.follow);
  assert.equal(same.status, 200, p.stack.tail());
  assert.deepEqual(same.json, { ok: true, same: true }, 'the settled one differs from the early one only in the clock: called the same, nothing to hand over' + p.stack.tail());
  assert.equal((await p.counted()).earlySame, 1, 'counted as the same');
});

test('in a real browser: the first part of what his click did is on his page before the second part is drawn; the settled picture follows; the next click on the page he kept still works', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ earlyFrame: true, morph: true });
  t.after(() => stack.stop());
  const st = stack.origin.st;
  twoStages(st);
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const view = () => page.evaluate(() => {
    const dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { rows: document.querySelectorAll('tbody tr').length, step: !!document.querySelector('#root[data-step]'), two: !!document.getElementById('step2'), done: !!document.querySelector('#root[data-done]'), busy: !!(dbg && dbg.busy) };
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());

  const t0 = Date.now();
  await page.click('#step1');
  const seen = { step: null, two: null };
  for (const end = Date.now() + 30000; Date.now() < end && !(seen.step !== null && seen.two !== null);) {
    const v = await view();
    if (v.step && seen.step === null) seen.step = Date.now() - t0;
    if (v.two && seen.two === null) seen.two = Date.now() - t0;
    await sleep(15);
  }
  assert.notEqual(seen.step, null, 'the first part of what his click did came onto his page' + stack.tail());
  assert.notEqual(seen.two, null, 'the second part came too');
  assert.ok(seen.step < seen.two - 300, 'the first part was on his page well before the second part was drawn (ms after the click: ' + seen.step + ' and ' + seen.two + ')');
  assert.ok(seen.step < 520, 'the first part did not wait for the page to settle — the settled picture cannot be there before the second part is drawn, 0.65 s after the click (' + seen.step + ' ms)');
  const settled = await idle((v) => v.two);
  assert.ok(settled, 'the settled picture is on his page and he is not busy any more' + stack.tail());

  await page.click('#step2');
  const done = await idle((v) => v.done);
  assert.ok(done, 'the second step works on the page he kept: what he handed over before was kept for this request' + stack.tail());
  const dbg = await page.evaluate(() => window.__rbiDebug());
  assert.equal(dbg.early, 2, 'both of his clicks got a picture early (the second one was the settled one too)');
  assert.equal(dbg.busy, false, 'not busy at the end');
  assert.deepEqual(problems, [], 'no page errors');
});
