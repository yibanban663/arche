'use strict';
// 在页面里看着、看够了当场就拍（pageWatch，缺省关；见 docs/EDGE.md“时间花在哪”）。合成站点上“点了一下”是三段（st.stages，同 test/e2e/edge-more-frames.test.js）。
//   开着时帧和关着时一模一样（先发第一段，第二段、第三段接着发，停稳的那一张只说一声 same），只是看和拍都在页面里的同一回做：
//   ① 在他留着的那一页上点（接着用）：三段先后到他手上，最后说 same；这一下是接着用他留着的那一页做的
//   ② 打开一页也先发一帧：/late5 页的三段先后到他手上
//   ③ 真浏览器里：他点下去，第一段、第二段、第三段先后在他手上，他不再忙着，页面上没有出错
//   ④ 两段式加载的页：认了“往常几个”以后，到齐了才用短的窗口（学的时候等满长的），和关着时一样
//   ⑤ 接着他留着的那一页输字、拆了 0.4 秒才问数据的那一页：窗口比停顿长时，关着、开着都落到数据回来了的那一页
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

const body = (html) => { const s = String(html || ''), i = s.indexOf('<body'); if (i < 0) return s; const a = s.indexOf('>', i), z = s.lastIndexOf('</body>'); return s.slice(a + 1, z > a ? z : undefined); };
// body 里面每个 id="…" 的元素：它的编号、结构位置（和固定脚本的 pathOf 同一个算法：从 body 往下数子元素，跳过 script 那些）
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
const stage = (html) => { const m = /data-stage="(\d)"/.exec(String(html || '')); return m ? Number(m[1]) : 0; };
const ON = { earlyFrame: true, earlyHoldMs: 60, moreFrames: 2, pageWatch: true };
const stages = (stack) => { stack.origin.st.stages = true; };
const p0 = (stack) => stack.tail();

async function acting(t, opts, prepare) {
  const stack = await startStack(opts || {});
  t.after(() => stack.stop());
  if (prepare) prepare(stack);
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const w = where(first.text).stages;
  assert.ok(w, 'the button is on the page' + JSON.stringify({ bytes: first.text.length, buttons: (first.text.match(/<button/g) || []).length, more: !!where(first.text).more, rows: (String(first.text).match(/class="own"/g) || []).length, keys: Object.keys(first.json || {}).slice(0, 14) }) + p0(stack));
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

test('on, on the page he kept: the first stage goes first with a ticket, the second and then the third follow, the last ticket says nothing more changed — as with the switch off; the click was done on the page he kept', { timeout: 300000 }, async (t) => {
  const p = await acting(t, ON, stages);
  const one = await p.act();
  assert.equal(one.early, true, 'the first stage went first');
  assert.equal(stage(one.html), 1, 'it is the first stage' + p.stack.tail());
  assert.equal(typeof one.follow, 'string', 'with a ticket');
  const two = await p.follow(one.follow);
  assert.equal(two.early, true, 'the second stage came as a further picture' + p.stack.tail());
  assert.equal(stage(two.html), 2, 'it is the second stage');
  assert.equal(typeof two.follow, 'string', 'with a new ticket');
  const three = await p.follow(two.follow);
  assert.equal(stage(three.html), 3, 'the third stage' + p.stack.tail());
  assert.equal(typeof three.follow, 'string', 'with a new ticket');
  const last = await p.follow(three.follow);
  assert.ok(last.same === true || (last.early === undefined && stage(last.html) === 3), 'the settled picture is the one he already has: only said to be the same' + JSON.stringify({ same: last.same, early: last.early, stage: stage(last.html) }));
  const s = await p.counted();
  assert.equal(s.early || 0, 1, 'one picture went first');
  assert.equal(s.earlyMore || 0, 2, 'two further pictures followed');
  assert.equal(s.againIn, 1, 'it was done on the page he kept');
});

test('on, opening a page too: after the early picture the next stage of the page comes as a further picture marked early with a new ticket, and only then the settled one', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ earlyOpen: true, earlyHoldMs: 60, moreFrames: 1, noShapes: true, morph: true, pageWatch: true });
  t.after(() => stack.stop());
  const follow = (ticket) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: ticket } }).then((r) => { assert.equal(r.status, 200, stack.tail()); return r.json; });
  const who = await stack.login('admin1'); // /late5 页打开是三段：先画 first 3，0.2 秒后多出一块（30 个元素），再过 0.2 秒才问后两个、画上 second 2
  const one = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late5?m=1' } });
  assert.equal(one.status, 200, stack.tail());
  assert.equal(one.json.early, true, 'the first stage went first' + JSON.stringify({ early: one.json.early, same: one.json.same, ok: one.json.ok }) + stack.tail()); // 页面不是分三段画的那一页、或者先静止了：把边缘的末几行带上
  assert.match(one.json.html, /first 3/, 'the first part is drawn');
  assert.doesNotMatch(one.json.html, /second 2/, 'the second part is not drawn yet');
  const next = await follow(one.json.follow);
  assert.equal(next.early, true, 'the block that appeared in between came as a further picture' + stack.tail());
  assert.equal((String(next.html).match(/<b[^>]*>x<\/b>/g) || []).length, 30, 'it is that block' + stack.tail());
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
  await page.waitForSelector('#stages', { timeout: 60000 }).catch(() => assert.fail('the button is not on his page' + stack.tail())); // 页面不是清单页（出错页、稍后重试页）时把边缘的末几行带上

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
  assert.deepEqual(problems, [], 'nothing went wrong on his page');
});

// ④ 两段式加载的页、往常有几个数据请求（同 test/e2e/edge-quiet-long.test.js 的 /late2）：开着时和关着时一样——学的时候等满长的窗口；
//   认了“往常七个”以后，没到齐还是等长的，到齐了才用短的。页面里看着的那一个手上“这一回收页到眼下问了几个”得是宿主交待的数，不能拿上一回留下的：
//   拿上一回的数当这一回的，第四回会在页面自己停着的那一会儿判成静止、拍下半截
test('a page that loads in two rounds: with pageWatch on, the usual number of data calls is counted from this capture, not left over from the last one', { timeout: 600000 }, async (t) => {
  const stack = await startStack(Object.assign({ debug: true, noShapes: true, quietLongMs: 600, quietShortMs: 60 }, ON));
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  const docs = [];
  for (const q of ['a', 'b', 'c', 'd']) { // 地址各不相同：短缓存里没有现成的，四回都是为他收的
    const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late2?x=' + q } });
    assert.ok(r.status === 200 && r.json.ok === true, 'collected for him' + stack.tail());
    docs.push(r.json);
  }
  for (const d of docs) assert.ok(/first 3/.test(d.html) && /second 2/.test(d.html), 'the whole page, both rounds of data in it: ' + stack.tail());
  const ls = stack.logs.join('').split('\n').filter((l) => l.includes(' timing fg ') && l.includes(' /late2 '));
  assert.equal(ls.length, 4, 'a line for each of his four captures' + stack.tail());
  const num = (l, key) => Number((new RegExp('(?:^| )' + key + '=(\\d+)').exec(l) || [])[1]);
  const of = (key) => ls.map((l) => num(l, key));
  assert.deepEqual(of('calls'), [7, 7, 7, 7], 'seven data calls each time: never a page half done');
  assert.deepEqual(of('expect'), [0, 0, 0, 7], 'nothing to go by the first three times; the usual number the fourth');
  assert.deepEqual(of('short'), [0, 0, 0, 1], 'the long window was waited out exactly three times');
  const settle = of('settle');
  assert.ok(settle.slice(0, 3).every((s) => s >= 600), 'learning: the long window: ' + settle.join(' / ') + 'ms');
  assert.ok(settle[3] < Math.min(...settle.slice(0, 3)) - 300, 'the fourth: only the short window once the usual calls were all in: ' + settle.join(' / ') + 'ms');
});

// ⑤ 接着他留着的那一页做事：筛选框一有输入先把主区域拆了（“正在取”），过 0.4 秒才去问数据——实验室站点上点进一页就是这个样子。
//   带着操作的那一回没有长的窗口（宿主不给它“往常几个”，见 edge.js 的 collectPage）：静止窗口（缺省 300 毫秒）比那一下停顿短的时候，
//   开关关着、开着都会在停顿里判成静止，停稳的那一张就是拆掉以后的“正在取”（实验室站点上量到过一回：访客停在“正在取”上，内容那一帧再没来）。
//   那是窗口的事，不是开关的事：这里把窗口放到比停顿长得多（quietMs 800），关着、开着各跑一遍，两边都该落到数据回来了的那一页——
//   先发的可以是“正在取”（跟着票走），最后落到的不能还是它
for (const on of [false, true]) test('on the page he kept: a box he types in tears the page down and asks for the data 400 ms later — with a window longer than that pause he ends on the picture with the data back in (pageWatch ' + (on ? 'on' : 'off') + ')', { timeout: 300000 }, async (t) => {
  const stack = await startStack(Object.assign({ debug: true, noShapes: true, quietMs: 800, callsSoon: true, earlyFrame: true, earlyHoldMs: 60, moreFrames: 2 }, on ? { pageWatch: true } : {}));
  t.after(() => stack.stop());
  stack.origin.st.teardown = 400; // 要在他打开那一页之前摆好：页面脚本里带着这个数
  const who = await stack.login('admin2');
  for (const q of ['a', 'b']) { // 这个人的这一页先给他收两回：第三回起任务上带着“往常几个”
    const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects?x=' + q } });
    assert.ok(r.status === 200 && r.json.ok === true, 'collected for him' + stack.tail());
  }
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  const w = where(first.text);
  assert.ok(w.q, 'the filter box is on his page' + stack.tail());
  const since = stack.logs.length; // 这一下之前边缘已经写过的行数：出错时只带这一下的
  const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [{ kind: 'input', id: w.q.id, path: w.q.path, value: 'a' }] } });
  assert.ok(r.status === 200 && r.json && r.json.ok === true, 'typed on the page he kept: ' + String(r.json && r.json.msg).slice(0, 120) + stack.tail());
  let last = r.json, html = String(last.html || ''), seen = [last.early === true ? 'early' : 'settled'];
  for (let i = 0; last.early === true && typeof last.follow === 'string' && i < 6; i++) { // 先发的那一帧可以就是拆掉以后的“正在取”：跟着票走到停稳的那一张（same = 和他手上的一样，不带正文）
    const n = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: last.follow } });
    assert.equal(n.status, 200, stack.tail());
    assert.ok(n.json && (n.json.ok === true || n.json.same === true), String(n.json && n.json.msg).slice(0, 120) + stack.tail());
    last = n.json;
    if (last.html) html = String(last.html);
    seen.push(last.same === true ? 'same' : last.early === true ? 'early' : 'settled');
  }
  if (/class="loading"/.test(html)) await sleep(400); // 出错了：等边缘把这一下的几行写出来
  assert.ok(!/class="loading"/.test(html), 'the picture he ends on has the data back in it, not the torn-down one (' + seen.join(' > ') + ')\n' + stack.logs.slice(since).join('').split('\n').filter((l) => /timing|early|delta|wait|settle/.test(l)).map((l) => l.replace(/\s+/g, ' ').slice(0, 260)).join('\n'));
});
