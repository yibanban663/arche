'use strict';
// 接着用他留着的真页（RBI_KEEP_REAL，缺省关；见 docs/EDGE.md“接着用他留着的真页”）。
//   预取、导航学习放宽（GO）开着时固定脚本每一回都把骨架带回来。以前只有“刚替他备下的”那一页才接着用：之后每一下都把那一页重新打开、整串从头做一遍
//   （一秒多，访客看到整页空一下再回来）。开着：他手上那一份是边缘发给他的真页、固定脚本又说这一串都是落到这一页以后做的（请求里带 here）时也接着用，
//   骨架照旧对着留着的那一页。
//   合成站点：GO 开着（startStack({ go: true, goLearn: true })），/projects 上有“Load more”“Fewer”两个按钮和一个去了 /admin 的按钮；/admin 上也有那个按钮。
//   前六条不启动浏览器：照固定脚本的办法直接发 /rbi/act（带骨架、带手上那一份的编号、带 here）；最后一条是真浏览器。
//   ① 关着（缺省）：真页上点一下，和以前一样重新打开
//   ② 开着：真页上连着两下都在留着的页上做，没有重新打开；第一下没有再做一遍
//   ③ 开着：点了去了另一页，再在那一页上点两下：都在留着的页上做。带他过去的那一下和他在新一页上点的是同一个按钮（结构位置一模一样）——
//      分得开靠的是固定脚本只交落到这一页以后做的，不是边缘去比开头
//   ④ 开着、老脚本（开关打开以前就加载在他页面里的那一份）：不说 here，交回来的一串开头还带着带他过去的那一下：照旧重新打开，和以前一样
//   ⑤ 开着、输字不等：第一下还没停稳就点第二下（上一回让了路）：也在留着的页上做
//   ⑥ 开着：骨架对不上：照旧不重放，把真实页面给他
//   ⑦ 真浏览器、开着：去了另一页以后再点，固定脚本交回去的只有新的那一下；页面的元素个数没有掉下去；两下都在留着的页上做
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, pathOfId, until, sleep } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

const ON = { go: true, goLearn: true, delta: true, debug: true };
const at = (html, id) => ({ kind: 'click', path: pathOfId(String(html || ''), id) });
const rowsOf = (html) => Math.max(0, (String(html || '').match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []).length - 1); // 表里的行（表头不算）

// 他登录、打开 /projects（为他自己收的真页，带着编号）；act 照固定脚本交操作：带手上这一页的骨架、带它的编号、带 here，并说要整份（固定脚本放不上去只发的那几处时也这么要：
//   这里要看整页）。页面上的“Fewer”按钮要在源站那一边先摆好
async function holding(t, opts) {
  const stack = await startStack(Object.assign({}, ON, opts || {}));
  t.after(() => stack.stop());
  stack.origin.st.fewer = true;
  const who = await stack.login('admin2');
  const open = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.ok(open.status === 200 && open.json && open.json.ok === true && open.json.filled !== true, 'a real page of his own' + stack.tail());
  assert.equal(typeof open.json.id, 'string', 'his page carries its number (delta on)');
  const act = async (page, base, actions, old) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base, actions, skel: shapeLib.skelOfHtml(page.html), doc: page.id, full: true, here: old ? undefined : true } });
    assert.equal(r.status, 200, stack.tail());
    assert.ok(r.json && r.json.ok === true, String(r.json && r.json.msg) + stack.tail());
    assert.equal(typeof r.json.html, 'string', 'the whole page came back' + stack.tail());
    return r.json;
  };
  const stats = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  const gap = (a, b) => [b.againIn - a.againIn, b.againFresh - a.againFresh];
  const asked = () => stack.origin.st.auth.length; // 这以后源站收到几次带凭证的接口请求（只数个数）
  return { stack, who, page: open.json, act, stats, gap, asked };
}

test('off (the default): with GO on, a click on the real page he holds is done on a freshly opened page — as before', { timeout: 300000 }, async (t) => {
  const p = await holding(t);
  const s0 = await p.stats();
  const c1 = await p.act(p.page, '/projects', [at(p.page.html, 'more')]);
  assert.equal(c1.path, '/projects', 'still on the projects page' + p.stack.tail());
  assert.equal(c1.drop, undefined, 'the click was replayed');
  assert.deepEqual(p.gap(s0, await p.stats()), [0, 1], 'opened again and done from the start, as before');
});

test('on: two clicks on the real page he holds are both done on the page he kept — nothing is opened again, and the first click is not made a second time', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { keepReal: true });
  assert.equal(rowsOf(p.page.html), 3, 'three rows to begin with' + p.stack.tail());
  const more = at(p.page.html, 'more');
  assert.ok(more.path, 'the first button is on his page');
  const s0 = await p.stats(), a0 = p.asked();
  const c1 = await p.act(p.page, '/projects', [more]);
  assert.equal(c1.drop, undefined, 'the skeleton matched the page he kept: replayed there' + p.stack.tail());
  assert.deepEqual(p.gap(s0, await p.stats()), [1, 0], 'done on the page he kept');
  assert.equal(p.asked() - a0, 1, 'the first click asked for the next rows once');
  assert.equal(rowsOf(c1.html), 4, 'the next row is there' + p.stack.tail());
  const fewer = at(c1.html, 'fewer');
  assert.ok(fewer.path, 'the second button is on his page' + p.stack.tail());
  const s1 = await p.stats(), a1 = p.asked();
  const c2 = await p.act(c1, '/projects', [more, fewer]); // 同一页上连着两下：固定脚本交回去的是这一页上做过的整串
  assert.equal(c2.drop, undefined, 'replayed on the page he kept' + p.stack.tail());
  assert.deepEqual(p.gap(s1, await p.stats()), [1, 0], 'done on the page he kept again');
  assert.equal(rowsOf(c2.html), 2, 'the first two rows are gone' + p.stack.tail());
  assert.equal(p.asked() - a1, 0, 'the first click was not made again (it would have asked for more rows)');
});

test('on: a click takes him to another page, then he clicks twice on that page — all done on the page he kept; the click that took him there is not made again', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { keepReal: true });
  const go = at(p.page.html, 'toadmin');
  assert.ok(go.path, 'the button that goes to the admin page is on his page' + p.stack.tail());
  const s0 = await p.stats();
  const c1 = await p.act(p.page, '/projects', [go]);
  assert.equal(c1.path, '/admin', 'he is on the admin page' + p.stack.tail());
  assert.equal(c1.drop, undefined);
  assert.deepEqual(p.gap(s0, await p.stats()), [1, 0], 'done on the page he kept: after the click it is the page he is on');
  const there = c1, again = at(there.html, 'toadmin');
  assert.ok(again.path, 'the same button is on that page too' + p.stack.tail());
  assert.equal(again.path, go.path, 'at the very same place on that page: the edge could not tell the two apart by looking at them' + p.stack.tail());
  const a1 = p.asked(), s1 = await p.stats();
  const c2 = await p.act(there, '/admin', [again]); // 固定脚本交回去的只有落到这一页以后做的
  assert.equal(c2.path, '/admin', String(c2.msg) + p.stack.tail());
  assert.equal(c2.drop, undefined, 'replayed on the page he kept' + p.stack.tail());
  assert.deepEqual(p.gap(s1, await p.stats()), [1, 0], 'done on the page he kept');
  assert.equal(p.asked() - a1, 1, 'the admin page asked for its data once (his click); the click that took him here was not made a second time');
  const a2 = p.asked(), s2 = await p.stats();
  const c3 = await p.act(c2, '/admin', [again, again]);
  assert.equal(c3.drop, undefined, 'replayed on the page he kept' + p.stack.tail());
  assert.deepEqual(p.gap(s2, await p.stats()), [1, 0], 'his second click on that page: on the page he kept too');
  assert.equal(p.asked() - a2, 1, 'asked once');
});

test('on: a script loaded before the switch was turned on does not say “all done on this page” and hands back the whole string, the click that took him there first — opened again and done from the start, as before', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { keepReal: true });
  const go = at(p.page.html, 'toadmin');
  assert.ok(go.path, 'the button that goes to the admin page is on his page' + p.stack.tail());
  const c1 = await p.act(p.page, '/projects', [go]);
  assert.equal(c1.path, '/admin', 'he is on the admin page' + p.stack.tail());
  const there = c1, again = at(there.html, 'toadmin');
  assert.ok(again.path, 'the same button is on that page too' + p.stack.tail());
  const s1 = await p.stats();
  const c2 = await p.act(there, '/admin', [go, again], true); // 老脚本的记法：不说 here，串的开头带着带他过来的那一下
  assert.equal(c2.path, '/admin', String(c2.msg) + p.stack.tail());
  assert.equal(c2.drop, undefined, 'the string was replayed on a freshly opened page' + p.stack.tail());
  assert.deepEqual(p.gap(s1, await p.stats()), [0, 1], 'opened again and done from the start, as before');
});

test('on, with “typing does not wait” on: he clicks again before the first page is settled (the first round gives way) — the second click is done on the page he kept', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { keepReal: true, earlyFrame: true, earlyHoldMs: 60, typeStream: true });
  const go = at(p.page.html, 'toadmin');
  const c1 = await p.act(p.page, '/projects', [go]);
  assert.equal(c1.early, true, 'the first picture went first' + JSON.stringify({ early: c1.early, path: c1.path }) + p.stack.tail());
  assert.equal(c1.path, '/admin');
  const s1 = await p.stats(), there = c1, again = at(there.html, 'toadmin');
  assert.ok(again.path, 'the button is on that page' + p.stack.tail());
  let c2 = await p.act(there, '/admin', [again]); // 那一页还在等它静止：上一回让路
  assert.equal(c2.drop, undefined, 'replayed on the page he kept' + p.stack.tail());
  assert.equal(c2.path, '/admin');
  for (let i = 0; i < 60 && c2.early === true && typeof c2.follow === 'string'; i++) { // 先发的可能是中间帧：跟着票走到停稳的那一张
    const n = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { follow: c2.follow, full: true } });
    assert.equal(n.status, 200, p.stack.tail());
    c2 = n.json;
    await sleep(50);
  }
  assert.notEqual(c2.early, true, 'the settled picture came in the end' + JSON.stringify({ early: c2.early, follow: typeof c2.follow }));
  assert.deepEqual(p.gap(s1, await p.stats()), [1, 0], 'done on the page he kept, nothing opened again' + p.stack.tail());
});

test('on: a skeleton that does not match the page he keeps: the click is not replayed and the real page is given (drop) — that rule is not touched', { timeout: 300000 }, async (t) => {
  const p = await holding(t, { keepReal: true });
  const otherWho = await p.stack.login('admin1'); // 另一个人打开 /admin：他自己的留着的那一页还停在 /projects（同一个人去打开别的页，他留着的页就跟着挪过去了）
  const other = await p.stack.req('POST', '/rbi/page', { cookie: otherWho.cookie, body: { path: '/admin' } });
  assert.ok(other.json && other.json.ok === true, 'the other page' + p.stack.tail());
  assert.notEqual(shapeLib.skelOfHtml(other.json.html), shapeLib.skelOfHtml(p.page.html), 'the two pages have different skeletons');
  const s0 = await p.stats();
  const r = await p.stack.req('POST', '/rbi/act', { cookie: p.who.cookie, body: { base: '/projects', actions: [at(p.page.html, 'more')], skel: shapeLib.skelOfHtml(other.json.html), doc: p.page.id, full: true, here: true } }); // 骨架拿的是另一页的
  assert.equal(r.status, 200, p.stack.tail());
  assert.ok(r.json && r.json.ok === true, String(r.json && r.json.msg) + p.stack.tail());
  assert.equal(r.json.drop, true, 'the click was not replayed' + p.stack.tail());
  assert.equal(typeof r.json.html, 'string', 'the whole real page came');
  assert.equal(rowsOf(r.json.html), 3, 'the real page, nothing done on it');
  assert.deepEqual(p.gap(s0, await p.stats()), [1, 0], 'it was the page he kept that was looked at (not a freshly opened one)');
});

test('in a real browser, on: he goes to another page with a click and clicks again on that page — the fixed script hands back only the new click, the page does not go blank, and both clicks are done on the page he kept', { timeout: 600000 }, async (t) => {
  const stack = await startStack(Object.assign({ morph: true, earlyHoldMs: 60, moreFrames: 2 }, ON, { keepReal: true, earlyFrame: true, typeStream: true }));
  t.after(() => stack.stop());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [], acts = []; // acts：每一回 /rbi/act 交了几步（只有数）
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  page.on('request', (rq) => { try { if (!/\/rbi\/act$/.test(new URL(rq.url()).pathname)) return; const o = JSON.parse(rq.postData() || 'null'); acts.push({ n: Array.isArray(o && o.actions) ? o.actions.length : -1, warm: o && o.warm === true }); } catch (e) {} });
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null, h = document.querySelector('h1'); return { els: document.querySelectorAll('*').length, busy: !!(dbg && dbg.busy), admin: !!h && h.textContent === 'Admin', sent: dbg ? dbg.sent : -1, version: dbg ? dbg.version : -1 }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.els > 20);
  assert.ok(first, 'he opens the list' + stack.tail());
  await page.waitForSelector('#toadmin', { timeout: 60000 }).catch(() => assert.fail('the button is not on his page' + stack.tail()));
  const s0 = { stats: (await stack.admin('GET', '/rbi/admin/state')).json.stats };
  let low = null;
  const watch = setInterval(async () => { const v = await view().catch(() => null); if (v && low !== null && v.els < low) low = v.els; }, 40); // 元素个数的最低点（从内容出来了以后算）
  t.after(() => clearInterval(watch));
  await page.click('#toadmin');
  const content = await idle((v) => v.admin);
  assert.ok(content, 'the admin page is on his screen with its data' + stack.tail());
  low = content.els;
  await sleep(300); // 停稳的那一张换上了再点
  const settled = await idle((v) => v.admin);
  assert.ok(settled, stack.tail());
  await page.click('#toadmin');
  const done = await idle((v) => v.admin && v.version === v.sent);
  assert.ok(done, 'the second click went through and he is not busy any more' + JSON.stringify({ acts, low }) + stack.tail());
  clearInterval(watch);
  const real = acts.filter((a) => a.warm !== true).map((a) => a.n);
  assert.deepEqual(real, [1, 1], 'each click handed back one step: the click that took him to the admin page is not handed back again');
  assert.ok(low >= content.els - 6, 'the page never went blank in between (lowest ' + low + ', with the content ' + content.els + ')');
  const s1 = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.deepEqual([s1.againIn - s0.stats.againIn, s1.againFresh - s0.stats.againFresh], [2, 0], 'both clicks were done on the page he kept; nothing was opened again');
  assert.deepEqual(problems, [], 'nothing went wrong on his page');
});
