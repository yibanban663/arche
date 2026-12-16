'use strict';
// 先发一帧以后接着发（RBI_MORE_FRAMES，缺省 0 = 不接着发；docs/EDGE.md“先发一帧”）。前两条不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act；第三条是真浏览器。
//   合成站点上“点了一下”在这里是三段（st.stages）：点了马上是第一段，0.18 秒后第二段，0.42 秒后第三段才画上（三段之间的停顿都比静止窗口短，停稳的那一张是第三段）
//   ① 开着（再发 2 帧）：/rbi/act 先回头一张变了的样子（第一段），带着票；拿着票来要，给的是第二段，还是标着 early、带着新票；
//      第三段稳了一会儿也先发（比等满静止窗口早），再拿着新票来要只说一声 same——停稳的那一张和他手上的一样。票只用一回、只给他自己
//   ② 缺省关着：拿着票来要给的就是停稳的那一张（第三段），中间那段不单独给——和以前一样
//   ③ 真浏览器里：他点下去，第一段、第二段先后在他手上了，第三段最后换上；他不再忙着，页面上没有出错
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); };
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
const stage = (html) => { const m = /data-stage="(\d)"/.exec(String(html || '')); return m ? Number(m[1]) : 0; }; // 这一帧是第几段（0 = 没有段）

async function acting(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack);
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const w = where(first.text).stages;
  assert.ok(w, 'the button is on the page' + stack.tail());
  const act = async () => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [click(w)] } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } }).then((r) => { assert.equal(r.status, 200, stack.tail()); return r.json; });
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, who, act, follow, counted };
}
const ON = { earlyFrame: true, earlyHoldMs: 60, moreFrames: 2 };
const stages = (stack) => { stack.origin.st.stages = true; };

test('on: after the early picture the settled one is not the only thing left — the second stage and then the third come as further pictures marked early, each with a new ticket; the last ticket only says that nothing more changed', { timeout: 300000 }, async (t) => {
  const p = await acting(t, ON, stages);
  const one = await p.act();
  assert.equal(one.early, true, 'the first stage went first');
  assert.equal(stage(one.html), 1, 'it is the first stage' + p.stack.tail());
  assert.equal(typeof one.follow, 'string', 'with a ticket');
  const two = await p.follow(one.follow);
  assert.equal(two.early, true, 'the second stage came as a further picture, not as the settled one' + p.stack.tail());
  assert.equal(stage(two.html), 2, 'it is the second stage');
  assert.equal(typeof two.follow, 'string', 'with a new ticket');
  const three = await p.follow(two.follow);
  assert.equal(stage(three.html), 3, 'the third stage' + p.stack.tail()); // 第三段稳了一会儿也先发了（比等满静止窗口早）：还是标着 early、带着票
  assert.equal(three.early, true, 'the third stage came as a further picture too: it was steady for a moment before the page counted as settled');
  assert.equal(typeof three.follow, 'string', 'with a new ticket');
  const last = await p.follow(three.follow);
  assert.ok(last.same === true || (last.early === undefined && stage(last.html) === 3), 'the settled picture is the one he already has: only said to be the same' + JSON.stringify({ same: last.same, early: last.early, stage: stage(last.html) }));
  const again = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { follow: one.follow } });
  assert.equal(again.status, 404, 'the first ticket was used up: it does not work a second time');
  const s = await p.counted();
  assert.equal(s.early || 0, 1, 'one picture went first');
  assert.equal(s.earlyMore || 0, 2, 'two further pictures followed');
});

test('off (the default): the ticket brings the settled picture straight away — the stage in between is not sent on its own, exactly as before', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { earlyFrame: true, earlyHoldMs: 60 }, stages);
  const one = await p.act();
  assert.equal(one.early, true);
  assert.equal(stage(one.html), 1);
  const next = await p.follow(one.follow);
  assert.equal(next.early, undefined, 'nothing in between: this is the settled picture' + p.stack.tail());
  assert.equal(stage(next.html), 3, 'the third stage');
  const s = await p.counted();
  assert.equal(s.earlyMore || 0, 0, 'no further picture went out');
});

test('on: opening a page too — after the early picture the next stage of the page comes as a further picture marked early with a new ticket, and only then the settled one', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ earlyOpen: true, earlyHoldMs: 60, moreFrames: 1, noShapes: true, morph: true });
  t.after(() => stack.stop());
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } }).then((r) => { assert.equal(r.status, 200, stack.tail()); return r.json; });
  const who = await stack.login('admin1'); // /late5 页打开是三段：先画 first 3，0.2 秒后多出一块（30 个元素），再过 0.2 秒才问后两个、画上 second 2
  const one = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late5?m=1' } });
  assert.equal(one.status, 200, stack.tail());
  assert.equal(one.json.early, true, 'the first stage went first');
  assert.match(one.json.html, /first 3/, 'the first part is drawn');
  assert.doesNotMatch(one.json.html, /second 2/, 'the second part is not drawn yet');
  const next = await follow(one.json.follow);
  assert.equal(next.early, true, 'the block that appeared in between came as a further picture, not as the settled one' + stack.tail());
  assert.equal((String(next.html).match(/<b[^>]*>x<\/b>/g) || []).length, 30, 'it is that block' + stack.tail());
  assert.doesNotMatch(next.html, /second 2/, 'the second part is still not drawn');
  assert.equal(typeof next.follow, 'string', 'with a new ticket');
  const done = await follow(next.follow);
  assert.equal(done.ok, true, String(done.msg));
  assert.match(done.html, /second 2/, 'the settled picture has the second part');
  assert.equal(done.early, undefined, 'it is not marked early');
});

test('in a real browser: after his click the first stage and then the second one are on his page, the third one replaces them at the end, and he is not busy any more', { timeout: 600000 }, async (t) => {
  const stack = await startStack(Object.assign({ morph: true }, ON));
  t.after(() => stack.stop());
  stages(stack);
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
  const view = () => page.evaluate(() => { const s = document.querySelector('.stage'); const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { stage: s ? Number(s.getAttribute('data-stage')) : 0, busy: !!(dbg && dbg.busy), early: dbg ? dbg.early : 0 }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.stage === 0);
  assert.ok(first, 'he opens the list' + stack.tail());

  const t0 = Date.now();
  await page.click('#stages');
  const seen = { 1: null, 2: null, 3: null };
  for (const end = Date.now() + 30000; Date.now() < end && seen[3] === null;) {
    const v = await view().catch(() => null);
    if (v && v.stage && seen[v.stage] === null) seen[v.stage] = Date.now() - t0;
    await sleep(15);
  }
  assert.notEqual(seen[1], null, 'the first stage came onto his page' + stack.tail());
  assert.notEqual(seen[2], null, 'the second stage came onto his page on its own');
  assert.notEqual(seen[3], null, 'the third stage came too');
  assert.ok(seen[1] < seen[2] && seen[2] < seen[3], 'one after the other (ms after the click: ' + [seen[1], seen[2], seen[3]].join(', ') + ')');
  const done = await idle((v) => v.stage === 3);
  assert.ok(done, 'the third stage is on his page and he is not busy any more' + stack.tail());
  assert.ok(done.early >= 2, 'at least the first and the second stage came early (he followed the tickets himself)');
  assert.deepEqual(problems, [], 'no page errors');
});
