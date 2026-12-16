'use strict';
// 输字不等（RBI_TYPE_STREAM，缺省关；docs/EDGE.md“输字不等”）。前两条不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act；第三条是真浏览器。
//   合成站点的筛选框（#q）：边输边筛，输什么行就按什么藏起来
//   ① 缺省关着：文档里没有 rbi-type-stream 那一行
//   ② 边缘这边（和先发一帧一起开着）：交了一步输入，先发的那一帧给出去了、那一页还在等它静止，他又交了新的——上一回那一页放开留给新的一回：
//      新的一回不重新打开（只做还没做的那一步），先发的那一帧照旧给；上一回的票来要是 503；再交一回还是接着用
//   ③ 真浏览器：他慢慢输两个字（两个字之间 0.4 秒）：头一个字落下就交了（不等停顿），第二个字落下接着交，之后没有多余的；清单按他输的筛了，框里的字还是他的
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); };
function where(html) { // body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一算法）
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
const typed = (w, value) => ({ kind: 'input', id: w.id, path: w.path, value });

test('off (the default): the document says nothing about typing without the pause', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ morph: true });
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const doc = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(doc.status, 200, stack.tail());
  assert.doesNotMatch(doc.text, /rbi-type-stream/, 'no line in the document');
});

test('on, with the early frame: while the page is still settling after the early picture, his next input takes the page over — no reopening, the old ticket is 503, counted', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ earlyFrame: true, typeStream: true, morph: true });
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const q = where(first.text).q;
  assert.ok(q, 'the filter box is on the page');
  const act = async (actions) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions } });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } });
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  const one = await act([typed(q, 'a')]);
  assert.equal(one.early, true, 'the early picture goes first' + stack.tail());
  assert.equal(typeof one.follow, 'string', 'with the ticket');
  const before = await counted();
  const two = await act([typed(q, 'a'), typed(q, 'an')]); // 那一页还在等它静止，他又交了
  assert.equal(two.early, true, 'the early picture goes first again');
  assert.equal(typeof two.follow, 'string', 'with the ticket');
  const mid = await counted();
  assert.equal(mid.handOver, 1, 'the page was handed over to the new round');
  assert.equal(mid.againIn, before.againIn + 1, 'the new round went on with his page');
  assert.equal(mid.againFresh, before.againFresh, 'nothing was reopened');
  const old = await follow(one.follow);
  assert.equal(old.status, 503, 'the settled picture of the round that gave way is not given: 503');
  const done = await follow(two.follow);
  assert.equal(done.status, 200, stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  const three = await act([typed(q, 'a'), typed(q, 'an'), typed(q, 'a')]);
  assert.equal(three.ok, true);
  const after = await counted();
  assert.equal(after.againIn, mid.againIn + 1, 'and once more on the same page');
  assert.equal(after.againFresh, mid.againFresh, 'still nothing reopened');
  assert.equal(after.renderFail || 0, 0, 'giving way is not a failed capture');
});

test('in a real browser: he types two characters slowly — the first one is handed over at once, the second right after it, nothing more; the list is filtered by what he typed', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ earlyFrame: true, earlyHoldMs: 60, typeStream: true, typePauseMs: 250, morph: true, delta: true });
  t.after(() => stack.stop());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [], asks = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/rbi/act') { try { asks.push({ at: Date.now(), acts: (JSON.parse(r.postData() || '{}').actions || []).map((a) => a.kind + (a.value !== undefined ? '=' + a.value : '')) }); } catch (e) { asks.push({ at: Date.now(), acts: ['?'] }); } } });
  const view = () => page.evaluate(() => {
    const trs = [...document.querySelectorAll('tbody tr')], dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { rows: trs.length, shown: trs.filter((tr) => !tr.hidden).length, q: (document.querySelector('#q') || {}).value || '', busy: !!(dbg && dbg.busy), settling: !!(dbg && dbg.settling), stream: !!(dbg && dbg.stream), patches: dbg ? dbg.patches : null };
  });
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await until(async () => { const v = await view().catch(() => null); return v && v.rows === 3 && !v.busy ? v : null; }, 60000, 50);
  assert.ok(first, 'he opens the list' + stack.tail());
  assert.equal(first.stream, true, 'the document says typing is handed over at once');
  const t0 = Date.now();
  await page.type('#q', 'a'); // 头一个字
  const open = await until(async () => { const v = await view().catch(() => null); return v && v.settling && !v.busy && v.shown < v.rows ? v : null; }, 5000, 20); // 先发的那一帧换上了：清单筛了、忙放开了、停稳的那一张还在后面要
  assert.ok(open, 'once the early picture is on his page he is not busy while the settled one is still being asked for' + stack.tail());
  await page.type('#q', 'n', { delay: 400 }); // 第二个字：马上能交
  const done = await until(async () => { const v = await view().catch(() => null); return v && !v.busy && !v.settling && v.shown < v.rows ? v : null; }, 60000, 50);
  assert.ok(done, 'the list is filtered by what he typed' + stack.tail());
  assert.equal(done.q, 'an', 'the box still has what he typed');
  assert.ok(asks.length >= 2, 'handed over at least twice: ' + JSON.stringify(asks.map((a) => a.acts)));
  assert.deepEqual(asks[0].acts, ['input=a'], 'the first time for the first character only');
  assert.ok(asks[0].at - t0 < 250, 'handed over right after the first character, not after the pause (ms: ' + (asks[0].at - t0) + ')');
  assert.ok(asks.some((a) => a.acts.indexOf('input=an') >= 0), 'and then for both characters');
  assert.ok(asks.length <= 3, 'nothing more than that: ' + JSON.stringify(asks.map((a) => a.acts)));
  const rest = await until(async () => { const v = await view().catch(() => null); return v && !v.busy && !v.settling ? v : null; }, 30000, 50); // 停稳的那一张也要回来过：回来的那一张不再留着（放上去过、或者就是一样）
  assert.ok(rest, 'the settled picture came back and nothing is held any more' + stack.tail());
  assert.equal(rest.shown < rest.rows, true, 'still filtered');
  assert.equal(rest.q, 'an', 'the box still has what he typed');
  assert.deepEqual(problems, [], 'no page errors');
});
