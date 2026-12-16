'use strict';
// 只发变了的那一块（RBI_DELTA，缺省关；docs/EDGE.md“只发变了的那一块”）。前四条不启动浏览器：照固定脚本交操作的办法直接发 /rbi/act；后两条是真浏览器。
//   合成站点的列表页：点“Load more”（#more），表格里多出两行
//   ① 缺省关着：/rbi/act 的答复里没有编号（id）、没有 delta；带着编号来（doc）也不理；文档里没有 rbi-delta 那一行
//   ② 开着：整页打开进来的文档里带着这一份的编号（一行 rbi-doc）；交操作时带着它，从头一回起就只给变了的那几处（delta：底是那个编号、几处，没有正文），答复带着自己的编号，下一回接着用
//      整页打开进来的没带编号的、编号不认识的、别人的、要整份（full）：照旧给整份（整份带着编号）
//   ③ 和先发一帧一起开着：先发的那一帧也是只给变了的那几处（带着票）；票留着再给一回整份，只一回
//   ④ 真浏览器：他点两下，两下都只收到变了的那几处，放上去的页面和整份换上去的一字不差；手上这份的结构和边缘想的不一样时（多了一个元素）放不上去，自己要整份，最后还是一字不差
//   ⑤ 只发了那几处的答复不带样式（手上那一份的样式不动）；预取的答复（所有答复里最大的一份）访客收得下压缩就压着发，收不下照旧原样给
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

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
const click = (w) => ({ kind: 'click', id: w.id, path: w.path });
const ID = /^[0-9a-f]{20}$/;

// 他打开列表，然后照固定脚本的样交操作
async function acting(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack);
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const act = async (actions, doc, more) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: Object.assign({ base: '/projects', actions, doc }, more || {}) });
    assert.equal(r.status, 200, stack.tail());
    assert.equal(r.json && r.json.ok, true, String(r.json && r.json.msg));
    return r.json;
  };
  const follow = (ticket, doc, more, cookie) => stack.req('POST', '/rbi/page', { cookie: cookie || who.cookie, body: Object.assign({ follow: ticket, doc }, more || {}) });
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  return { stack, who, first, act, follow, counted, more: where(first.text).more };
}
const rows = (html) => (String(html || '').match(/class="own"/g) || []).length;

test('off (the default): the answer is the whole page as before — no id, no delta; a doc number in the request changes nothing; the document has no rbi-delta line', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { morph: true });
  assert.ok(p.more, 'the page has the more button' + p.stack.tail());
  assert.doesNotMatch(p.first.text, /rbi-delta/, 'the document does not say the edge sends only what changed');
  assert.doesNotMatch(p.first.text, /rbi-doc/, 'and carries no number');
  const one = await p.act([click(p.more)]);
  assert.equal(one.id, undefined, 'no number on the page');
  assert.equal(one.delta, undefined, 'the whole page');
  const two = await p.act([click(p.more), click(p.more)], '0123456789abcdef0123');
  assert.equal(two.delta, undefined, 'a number in the request is ignored while this is off');
  assert.equal(typeof two.html, 'string', 'the whole page');
  const s = await p.counted();
  assert.equal(s.delta || 0, 0, 'nothing was sent as a delta');
});

test('on: the document he opened carries its number; asked against it, the very first answer is only what changed — no html, far smaller; the next one builds on that; counted', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { delta: true, morph: true });
  assert.match(p.first.text, /<meta name="rbi-delta" content="1">/, 'the document says the edge sends only what changed');
  const num = /<meta name="rbi-doc" content="([0-9a-f]{16})">/.exec(p.first.text);
  assert.ok(num, 'the document carries the number of the page he holds' + p.stack.tail());
  const before = rows(p.first.text);
  assert.ok(before > 0, 'rows on the page');
  const bare = await p.act([click(p.more)]);
  assert.equal(bare.delta, undefined, 'without the number there is nothing to compare with: the whole page');
  assert.match(String(bare.id), ID, 'the whole page carries its number');
  const whole = await p.act([click(p.more)], num[1], { full: true });
  assert.equal(whole.delta, undefined, 'he asked for the whole page: he gets it');
  assert.match(String(whole.id), ID, 'carrying its number');
  const one = await p.act([click(p.more)], num[1]);
  assert.equal(typeof one.html, 'undefined', 'the first answer has no html' + p.stack.tail());
  assert.equal(one.delta.base, num[1], 'it is worked out against the page he was given');
  assert.match(String(one.id), ID, 'and has a number of its own');
  assert.equal(one.path, '/projects', 'same page');
  assert.equal('css' in one, false, 'the answer that is only what changed carries no stylesheet: the one on his page stays' + p.stack.tail());
  assert.ok(one.delta.ops.length >= 1 && one.delta.ops.length <= 4, 'a few places: ' + JSON.stringify(one.delta.ops.map((o) => (o.a ? 'attrs ' + o.p : 'part ' + o.p + ' at ' + o.f + ' x ' + o.n))));
  assert.match(one.delta.ops[one.delta.ops.length - 1].h, /class="own"/, 'the new rows are in it');
  assert.ok(JSON.stringify(one).length * 2 < JSON.stringify(whole).length, 'far smaller than the whole page: ' + JSON.stringify(one).length + ' against ' + JSON.stringify(whole).length);
  const two = await p.act([click(p.more), click(p.more)], one.id);
  assert.equal(typeof two.html, 'undefined', 'the second answer has no html');
  assert.equal(two.delta.base, one.id, 'worked out against the one before');
  const s = await p.counted();
  assert.equal(s.delta, 2, 'two answers were only what changed');
  assert.equal(s.deltaFull || 0, 0, 'none fell back to the whole page');
});

test('on: nothing to compare with — a number the edge does not know, somebody else’s number, or he asks for the whole page: the whole page as before', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { delta: true, morph: true });
  const one = await p.act([click(p.more)]);
  const unknown = await p.act([click(p.more), click(p.more)], '0123456789abcdef0123');
  assert.equal(unknown.delta, undefined, 'a number the edge never gave: the whole page');
  assert.equal(typeof unknown.html, 'string');
  const asked = await p.act([click(p.more), click(p.more)], one.id, { full: true });
  assert.equal(asked.delta, undefined, 'he asked for the whole page: he gets it');
  assert.equal(typeof asked.html, 'string');
  const other = await p.stack.login('admin3');
  const r = await p.stack.req('POST', '/rbi/act', { cookie: other.cookie, body: { base: '/projects', actions: [click(p.more)], doc: one.id } });
  assert.equal(r.status, 200, p.stack.tail());
  assert.equal(r.json.delta, undefined, "somebody else's number is no number of his");
  assert.equal(typeof r.json.html, 'string');
  const s = await p.counted();
  assert.equal(s.delta, 0, 'nothing was a delta');
});

test('on, with the early frame: the early picture too is only what changed (with the ticket); the ticket stays good for one more ask — the whole page — and only one', { timeout: 300000 }, async (t) => {
  const p = await acting(t, { delta: true, earlyFrame: true, morph: true });
  const one = await p.act([click(p.more)]);
  assert.equal(one.early, true, 'the first picture goes first' + p.stack.tail());
  assert.equal(typeof one.follow, 'string', 'with the ticket');
  assert.equal(one.delta, undefined, 'he had nothing to compare with: the whole page');
  const done = await p.follow(one.follow, one.id);
  assert.equal(done.status, 200, p.stack.tail());
  assert.equal(done.json.same, true, 'the settled picture is the same picture: said in one word');
  const two = await p.act([click(p.more), click(p.more)], one.id);
  assert.equal(two.early, true, 'the early picture goes first');
  assert.equal(typeof two.follow, 'string', 'with the ticket');
  assert.equal(typeof two.html, 'undefined', 'and it is only what changed' + p.stack.tail());
  assert.equal(two.delta.base, one.id);
  assert.ok(two.delta.ops.length >= 1 && two.delta.ops.length <= 4, 'the new rows');
  const full = await p.follow(two.follow, undefined, { full: true });
  assert.equal(full.status, 200, p.stack.tail());
  assert.equal(full.json.ok, true, String(full.json && full.json.msg));
  assert.equal(full.json.delta, undefined, 'he asked for the whole page: the ticket is good for it once');
  assert.match(String(full.json.html), /class="own"/, 'the whole page');
  const again = await p.follow(two.follow);
  assert.equal(again.status, 404, 'and after that it is no ticket any more');
});

// 真浏览器：手上的页面和“整份换上去”是不是一字不差。两份都先照浏览器的规矩解析、写回一遍再比；边缘编的元素编号、固定脚本自己的进度条提示条不算
async function browserFor(t, opts) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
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
  await page.goto(stack.url + '/projects', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const dbg = () => page.evaluate(() => (window.__rbiDebug ? window.__rbiDebug() : null));
  const idle = (pending) => until(async () => { const d = await dbg().catch(() => null); return d && !d.busy && d.pending === pending ? d : null; }, 60000, 50);
  const pathOfMore = () => page.evaluate(() => {
    var parts = [], n = document.querySelector('#more'), p, kids, SKIP = { SCRIPT: 1, NOSCRIPT: 1, TEMPLATE: 1, META: 1 };
    if (!n) return null;
    for (; n && n !== document.body; n = p) { p = n.parentElement; kids = Array.prototype.filter.call(p.children, function (k) { return !SKIP[k.tagName] && !k.hasAttribute('data-rbi-bar') && !k.hasAttribute('data-rbi-note'); }); parts.unshift(kids.indexOf(n)); }
    return parts.join('/');
  });
  // 手上的和边缘这一回给的整份比。两边都经浏览器解析、写回一遍
  const sameAsWhole = async (clicks) => {
    const path = await pathOfMore();
    const whole = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: Array.from({ length: clicks }, () => ({ kind: 'click', path })), full: true } });
    assert.equal(whole.status, 200, stack.tail());
    assert.equal(whole.json.ok, true, String(whole.json && whole.json.msg));
    assert.equal(whole.json.delta, undefined, 'asked for the whole page');
    return page.evaluate((h) => {
      const canon = (s) => { const b = document.createElement('body'); b.innerHTML = s; Array.prototype.forEach.call(b.querySelectorAll('[data-rbi-bar],[data-rbi-note]'), (n) => n.remove()); Array.prototype.forEach.call(b.querySelectorAll('.clock,.sclock'), function (n) { n.textContent = ''; }); return b.innerHTML.replace(/ data-xy-id="["]*"/g, '').replace(/ data-seen="[^"]*"/g, ''); };
      const a = canon(document.body.innerHTML), b = canon(h);
      if (a === b) return 'same';
      let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return 'diff at ' + i + ' | his: ' + a.slice(Math.max(0, i - 40), i + 90) + ' | whole: ' + b.slice(Math.max(0, i - 40), i + 90);
    }, whole.json.html);
  };
  return { stack, who, page, problems, dbg, idle, sameAsWhole };
}

test('in a real browser: two clicks; the second one arrives as only what changed and is put on his page; the result is exactly the whole page', { timeout: 900000 }, async (t) => {
  const b = await browserFor(t, { delta: true, morph: true });
  const start = await b.idle(0);
  assert.ok(start, 'the page is on his screen and he is not busy' + b.stack.tail());
  const rows0 = await b.page.evaluate(() => document.querySelectorAll('tbody.rows tr').length);
  await b.page.click('#more');
  const one = await b.idle(1);
  assert.ok(one, 'the first click is done');
  assert.equal(one.patches, 1, 'the first one was already only what changed (the document he opened carried its number)');
  assert.equal(one.patchFail, 0);
  assert.equal(one.doc, true, 'he now holds a numbered page');
  const rows1 = await b.page.evaluate(() => document.querySelectorAll('tbody.rows tr').length);
  assert.ok(rows1 > rows0, 'more rows after the first click: ' + rows0 + ' -> ' + rows1);
  await b.page.click('#more');
  const two = await b.idle(2);
  assert.ok(two, 'the second click is done');
  assert.equal(two.patches, 2, 'the second one was only what changed too, put on his page' + b.stack.tail());
  assert.equal(two.patchFail, 0, 'nothing failed');
  const rows2 = await b.page.evaluate(() => document.querySelectorAll('tbody.rows tr').length);
  assert.ok(rows2 > rows1, 'more rows after the second click: ' + rows1 + ' -> ' + rows2);
  assert.equal(await b.sameAsWhole(2), 'same', 'his page is exactly what the whole page would be' + b.stack.tail());
  assert.deepEqual(b.problems, [], 'no page errors');
});

test('in a real browser: when his page is not what the edge thinks (an extra element), the changed parts do not go on; he asks for the whole page himself and ends up with exactly that', { timeout: 900000 }, async (t) => {
  const b = await browserFor(t, { delta: true, morph: true });
  assert.ok(await b.idle(0), 'the page is on his screen' + b.stack.tail());
  await b.page.click('#more');
  assert.ok(await b.idle(1), 'the first click is done');
  await b.page.click('#more'); // 点下去了（位置是照点那一刻手上的页面算的），答复还没回来：这中间页面上多了一个元素——手上的结构和边缘手里那份不一样了
  await b.page.evaluate(() => { const d = document.createElement('div'); d.className = 'stray'; d.textContent = 'x'; document.body.insertBefore(d, document.body.firstChild); });
  const two = await b.idle(2);
  assert.ok(two, 'the second click is done');
  assert.equal(two.patchFail, 1, 'it did not go on: the structure was not what the edge said' + b.stack.tail());
  assert.equal(two.patches, 1, 'the first one had gone on');
  assert.equal(await b.page.evaluate(() => !!document.querySelector('.stray')), false, 'the whole page replaced what he had');
  assert.equal(await b.sameAsWhole(2), 'same', 'his page is exactly what the whole page would be' + b.stack.tail());
  assert.deepEqual(b.problems, [], 'no page errors');
});

test('the warm answer — the largest one, with the whole page and the whole stylesheet — is sent compressed when his browser takes compression, and as before when it does not', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true, delta: true, morph: true });
  t.after(() => stack.stop());
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: '/projects' } });
  assert.equal(r.status, 200, 'learn' + stack.tail());
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.ok(await stack.until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === '/projects'); return x && !x.failed; }, 180000), 'the shape' + stack.tail());
  await sleep(5500); // 等按人留下的那几份过期（见 edge-prefetch.test.js）
  const plain = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: '/projects', warm: true } });
  assert.equal(plain.status, 200, 'the warm answer' + stack.tail());
  assert.equal(plain.headers['content-encoding'], undefined, 'a browser that takes no compression gets it as before');
  assert.equal(plain.json && plain.json.ok, true, String(plain.json && plain.json.msg));
  assert.equal(typeof plain.json.html, 'string', 'the whole page');
  assert.ok(plain.text.length > 2048, 'big enough to be worth compressing: ' + plain.text.length);
  const zipped = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: '/projects', warm: true }, headers: { 'accept-encoding': 'gzip' } });
  assert.equal(zipped.status, 200, stack.tail());
  assert.equal(zipped.headers['content-encoding'], 'gzip', 'compressed on the way');
  assert.ok(zipped.text.length < plain.text.length / 2, 'far fewer bytes: ' + zipped.text.length + ' against ' + plain.text.length);
});
