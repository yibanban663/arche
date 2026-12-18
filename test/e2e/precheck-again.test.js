'use strict';
// 对不上骨架时先让访客跟上（RBI_PRECHECK_AGAIN，缺省关；docs/EDGE.md“对不上骨架时先让他跟上”）。接着用他留着的真页开着（要它）。
//   前三条不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act（带骨架、带手上那一份的编号、带 here，要整份）。
//   合成站点的清单页：他打开它（为他自己收的真页）；交上去的骨架故意拿另一页的（= 他手上的那一页和留着的真页对不上）。
//   ① 缺省（旧行为，钉住）：这一下不重放，答复带 drop
//   ② 开着：第一回答复带 again、不带 drop，正文是留着的真页现在的样子（3 行，没做操作）；同一串操作带着 again 再交一回（骨架拿这一份的）：
//      在留着的页上重放了，多出来一行
//   ③ 开着：再交来的那一回还对不上：照旧 drop，不来第三回
//   ④ 真浏览器、开着：边缘说 again 的那一份答复（由用例替它答，带 again）——固定脚本自己换上、把这一下再交一回（请求里带 again）；再交的那一回照旧对骨架，在留着的页上做成
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, pathOfId, until } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

const ON = { go: true, goLearn: true, delta: true, keepReal: true, debug: true };
const at = (html, id) => ({ kind: 'click', path: pathOfId(String(html || ''), id) });
const rowsOf = (html) => Math.max(0, (String(html || '').match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []).length - 1); // 表里的行（表头不算）

// 他登录、打开 /projects（为他自己收的真页，带着编号）。骨架对不上的样子这样做：另一个人打开 /admin，骨架拿它的
//   （同一个人去打开别的页，他留着的页就跟着挪过去了）
async function holding(t, opts) {
  const stack = await startStack(Object.assign({}, ON, opts || {}));
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const open = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.ok(open.status === 200 && open.json && open.json.ok === true && open.json.filled !== true, 'a real page of his own' + stack.tail());
  const otherWho = await stack.login('admin1');
  const other = await stack.req('POST', '/rbi/page', { cookie: otherWho.cookie, body: { path: '/admin' } });
  assert.ok(other.json && other.json.ok === true, 'the other page' + stack.tail());
  assert.notEqual(shapeLib.skelOfHtml(other.json.html), shapeLib.skelOfHtml(open.json.html), 'the two pages have different skeletons');
  const act = async (page, skelOf, actions, again) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: Object.assign({ base: '/projects', actions, skel: shapeLib.skelOfHtml(skelOf.html), doc: page.id, full: true, here: true }, again ? { again: true } : {}) });
    assert.equal(r.status, 200, stack.tail());
    assert.ok(r.json && r.json.ok === true, String(r.json && r.json.msg) + stack.tail());
    return r.json;
  };
  const stats = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, who, page: open.json, other: other.json, act, stats };
}

test('off (the default, as before): the click is not replayed and the real page is given — drop, and nothing asks him to hand it over again', { timeout: 300000 }, async (t) => {
  const p = await holding(t);
  const r = await p.act(p.page, p.other, [at(p.page.html, 'more')]);
  assert.equal(r.drop, true, 'the click was not replayed' + p.stack.tail());
  assert.equal(r.again, undefined, 'no “catch up and hand it over again”');
  assert.equal(rowsOf(r.html), 3, 'the real page, nothing done on it');
});

test('on: the first answer brings the page he keeps as it is now and says again; the same click handed over once more is replayed on the page he kept', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { precheckAgain: true });
  const s0 = await p.stats(), a0 = p.stack.origin.st.auth.length;
  const one = await p.act(p.page, p.other, [at(p.page.html, 'more')]);
  assert.equal(one.again, true, 'said: catch up, then hand it over again' + JSON.stringify({ drop: one.drop, again: one.again }) + p.stack.tail());
  assert.equal(one.drop, undefined, 'not dropped');
  assert.equal(rowsOf(one.html), 3, 'the page as it is now, nothing done on it yet');
  assert.equal(typeof one.id, 'string', 'it carries its own number: that is the one he hands back');
  const s1 = await p.stats();
  assert.equal(s1.precheck - s0.precheck, 1, 'one mismatch');
  assert.equal((s1.catchUp || 0) - (s0.catchUp || 0), 1, 'counted');
  const two = await p.act(one, one, [at(one.html, 'more')], true); // 跟上以后再交一回：骨架、编号都是刚才那一份的
  assert.equal(two.again, undefined, 'nothing more to catch up');
  assert.equal(two.drop, undefined, 'replayed on the page he kept' + p.stack.tail());
  assert.equal(rowsOf(two.html), 4, 'the next row is there');
  const s2 = await p.stats();
  assert.deepEqual([s2.againIn - s0.againIn, s2.againFresh - s0.againFresh], [2, 0], 'both rounds on the page he kept, nothing opened again');
  assert.equal(p.stack.origin.st.auth.length - a0, 1, 'the click asked for the next rows once, not twice');
});

test('on: handed over once more and it still does not match — the real page is given (drop); there is no third try', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { precheckAgain: true });
  const one = await p.act(p.page, p.other, [at(p.page.html, 'more')]);
  assert.equal(one.again, true, 'the first round: catch up' + p.stack.tail());
  const two = await p.act(p.page, p.other, [at(p.page.html, 'more')], true); // 再交一回，骨架还是对不上的那一个
  assert.equal(two.again, undefined, 'not asked again');
  assert.equal(two.drop, true, 'the real page, not replayed — as before');
  assert.equal(rowsOf(two.html), 3, 'nothing done on it');
});

test('in a real browser, on: an answer that says “catch up” — the fixed script swaps it in and hands the same click over once more by itself (with again); that round is checked against the skeleton as before and the click is done on the page he kept', { timeout: 600000 }, async (t) => {
  // 边缘说 again 的那一份答复这里由用例替它答（对不上骨架那一回事上面两条例管）：他手上这一页的整份答复，带上 again。要看的是固定脚本收到以后做的那几步
  const stack = await startStack(Object.assign({}, ON, { precheckAgain: true, morph: true }));
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const mine = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } }); // 他这一页的真页：边缘发给他的、编号记在他名下的一份
  assert.ok(mine.status === 200 && mine.json && mine.json.ok === true && typeof mine.json.html === 'string', 'his own real page' + stack.tail());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const asks = [], answers = []; // 每一回交操作带了几步、带没带 again；每一回答复带没带 drop（只有标记）
  page.on('request', (rq) => { try { if (!/\/rbi\/act$/.test(new URL(rq.url()).pathname)) return; const o = JSON.parse(rq.postData() || 'null'); asks.push({ n: Array.isArray(o && o.actions) ? o.actions.length : -1, again: o && o.again === true }); } catch (e) {} });
  page.on('response', (r) => { try { if (!/\/rbi\/act$/.test(new URL(r.url()).pathname)) return; r.json().then((j) => answers.push({ drop: !!(j && j.drop === true) }), () => {}); } catch (e) {} });
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { rows: document.querySelectorAll('tbody tr').length, busy: !!(dbg && dbg.busy) }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  asks.length = 0; answers.length = 0;
  let stood = 0; // 替边缘答了几回
  await page.setRequestInterception(true);
  page.on('request', (rq) => { // 头一回交操作不交给边缘，替它答那一份带 again 的；别的照旧
    try { if (stood || !/\/rbi\/act$/.test(new URL(rq.url()).pathname)) return void rq.continue(); } catch (e) { return void rq.continue(); }
    stood++;
    rq.respond({ status: 200, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(Object.assign({}, mine.json, { again: true })) }).catch(() => {});
  });
  await page.click('#more');
  const done = await idle((v) => v.rows === 4, 60000);
  await page.setRequestInterception(false).catch(() => {});
  assert.ok(done, 'his click was done in the end: one more row' + JSON.stringify({ asks, answers, view: await view().catch(() => null) }) + stack.tail());
  assert.equal(stood, 1, 'one answer was given in place of the edge; the round after it went to the edge');
  assert.deepEqual(asks, [{ n: 1, again: false }, { n: 1, again: true }], 'handed over once, then once more with again — the same one click' + stack.tail());
  assert.deepEqual(answers.filter((a) => a.drop), [], 'no answer dropped his click');
  const s = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.ok(s.againIn >= 1, 'the click was done on the page he kept' + stack.tail());
});
