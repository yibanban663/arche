'use strict';
// 接着发的几帧和“只发变了的那一块”（RBI_DELTA）一起开着：中间的帧拿他手上那一帧当底比，只发变了的那几处；一份里最多几处按 RBI_DELTA_MAX_OPS（缺省 400 = 和以前一样）。
//   合成站点 st.wide：项目页上有 600 个小格。点了马上多出一行说明（头一帧），0.3 秒后 600 个小格里的字都换了（第二帧：600 处小改动，每处都很小）
//   ① 只发变了的那一块开着、上限不给：第二帧是 600 处，过了 400 处——给的是整份（和以前一样）
//   ② 上限给 1000：第二帧只给变了的那几处（600 处，底是他手上头一帧的编号），不带正文、不带样式；最后一张票只说一声 same
//   ③ 只发变了的那一块没开：第二帧照旧是整份
//   ④ 真浏览器（上限 1000）：他点下去，头一帧、第二帧先后在他手上，600 个小格都是换了以后的字，他不再忙着、页面上没有出错
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, pathOfId, findChrome, until, sleep } = require('../support/stack');

// 那一块小格（#grid 里面）里写着 text 的有几个。净化过的正文上元素可能多了属性，不按属性的次序写
const gridOf = (html) => { const m = /<div[^>]*\sid="grid"[^>]*>([\s\S]*?)<\/div>/.exec(String(html || '')); return m ? m[1] : ''; };
const cells = (html, text) => (gridOf(html).match(new RegExp('<span[^>]*>' + text + '</span>', 'g')) || []).length;
const ON = { earlyFrame: true, earlyHoldMs: 60, moreFrames: 1, morph: true };

async function acting(t, opts) {
  const stack = await startStack(opts);
  t.after(() => stack.stop());
  stack.origin.st.wide = true;
  const who = await stack.login('admin2');
  const first = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  assert.match(first.json.html, /id="wide"/, 'the button is on the page');
  const w = pathOfId(first.json.html, 'wide');
  assert.equal(typeof w, 'string', 'the button has a place');
  const act = async () => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: w }] } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket, doc) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket, doc } }).then((r) => { assert.equal(r.status, 200, stack.tail()); return r.json; });
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, who, act, follow, counted };
}

test('with only the changed parts on and no limit: the second picture has 600 places, past 400 — it is the whole page, as before', { timeout: 300000 }, async (t) => {
  const p = await acting(t, Object.assign({ delta: true }, ON));
  const one = await p.act();
  assert.equal(one.early, true, 'the first picture went first');
  assert.match(one.html, /id="widenote"/, 'it has the line that appeared at once');
  assert.equal(cells(one.html, '0'), 600, 'the cells are still as they were');
  assert.equal(typeof one.id, 'string', 'the picture carries its number');
  const two = await p.follow(one.follow, one.id);
  assert.equal(two.early, true, 'the second picture came on its own' + p.stack.tail());
  assert.equal(two.delta, undefined, 'as the whole page: 600 places are past the limit');
  assert.equal(cells(two.html, '11'), 600, 'with the cells changed');
});

test('with only the changed parts on and the limit at 1000: the second picture comes as changed parts only — 600 places against the picture he holds — without the page text and without the style; the last ticket says nothing more changed', { timeout: 300000 }, async (t) => {
  const p = await acting(t, Object.assign({ delta: true, deltaMaxOps: 1000 }, ON));
  const before = await p.counted();
  const one = await p.act();
  assert.equal(one.early, true, 'the first picture went first');
  assert.equal(cells(one.html, '0'), 600);
  const two = await p.follow(one.follow, one.id);
  assert.equal(two.early, true, 'the second picture came on its own' + p.stack.tail());
  assert.ok(two.delta && two.delta.ops instanceof Array, 'it came as changed parts' + JSON.stringify({ same: two.same, early: two.early, keys: Object.keys(two) }) + ' | edge: ' + [].concat.apply([], Object.values(p.stack.logs || {})).filter((l) => /delta/.test(String(l))).slice(-4).map((l) => String(l).slice(0, 200)).join(' || '));
  assert.equal(two.delta.base, one.id, 'counted against the picture he holds');
  assert.equal(two.delta.ops.filter((op) => op.h === '11').length, 600, 'one place per cell (' + two.delta.ops.length + ' places in all: the page itself changed one more thing)');
  assert.equal(two.html, undefined, 'no page text');
  assert.equal(two.css, undefined, 'no style');
  assert.equal(typeof two.id, 'string', 'and its own number');
  const last = await p.follow(two.follow, two.id);
  assert.equal(last.same, true, 'the settled picture is the one he already has' + JSON.stringify({ same: last.same, early: last.early }));
  const s = await p.counted();
  assert.equal(s.delta, (before.delta || 0) + 1, 'one answer went out as changed parts');
});

test('with only the changed parts off: the second picture is the whole page, as before', { timeout: 300000 }, async (t) => {
  const p = await acting(t, ON);
  const one = await p.act();
  assert.equal(one.early, true);
  const two = await p.follow(one.follow);
  assert.equal(two.early, true, 'the second picture came on its own' + p.stack.tail());
  assert.equal(two.delta, undefined);
  assert.equal(cells(two.html, '11'), 600, 'with the cells changed');
});

test('in a real browser (limit 1000): after his click the first picture and then the second one are on his page, all 600 cells show the changed text, he is not busy any more and nothing went wrong', { timeout: 600000 }, async (t) => {
  const stack = await startStack(Object.assign({ delta: true, deltaMaxOps: 1000 }, ON));
  t.after(() => stack.stop());
  stack.origin.st.wide = true;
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
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { cells: document.querySelectorAll('#grid .cell').length, changed: Array.from(document.querySelectorAll('#grid .cell')).filter((c) => c.textContent === '11').length, note: !!document.getElementById('widenote'), busy: !!(dbg && dbg.busy), early: dbg ? dbg.early : 0 }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.cells === 600 && v.changed === 0);
  assert.ok(first, 'he opens the list with the cells as they are' + stack.tail());
  const t0 = Date.now();
  await page.click('#wide');
  const seen = { note: null, changed: null };
  for (const end = Date.now() + 30000; Date.now() < end && seen.changed === null;) {
    const v = await view().catch(() => null);
    if (v && v.note && seen.note === null) seen.note = Date.now() - t0;
    if (v && v.changed === 600 && seen.changed === null) seen.changed = Date.now() - t0;
    await sleep(15);
  }
  assert.notEqual(seen.note, null, 'the first picture came onto his page' + stack.tail());
  assert.notEqual(seen.changed, null, 'the second picture came onto his page');
  assert.ok(seen.note <= seen.changed, 'one after the other (ms after the click: ' + seen.note + ' and ' + seen.changed + ')');
  const done = await idle((v) => v.changed === 600 && v.note);
  assert.ok(done, 'he is not busy any more' + stack.tail());
  assert.ok(done.early >= 2, 'both pictures came early (he followed the tickets himself)');
  assert.deepEqual(problems, [], 'no page errors');
  const s = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.ok((s.delta || 0) >= 1, 'the second picture went out as changed parts (delta ' + (s.delta || 0) + ')');
});
