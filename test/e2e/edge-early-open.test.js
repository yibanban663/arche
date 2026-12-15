'use strict';
// 打开一页也先发一帧（RBI_EARLY_OPEN，缺省关；docs/EDGE.md“打开一页也先发一帧”）。
//   合成站点的 /late4 页打开是两段：先问三个接口，画上“first 3”；过 0.2 秒变一次，再等 0.2 秒问两个接口，才画上“second 2”。
//   ① 缺省关着：整页打开 /late4 的文档里没有 rbi-early；/rbi/page 要 /late4 的答应里没有 early，给的就是停稳的那一张（second 2 已经在上面）
//   ② 开着：/rbi/page 要 /late4 先给页面变了的那一张（early、follow，只有 first 3、没有 second 2）；拿着票去要（POST /rbi/page { follow }）给停稳的那一张（second 2）；
//      票只用一回、只给他自己。整页打开 /late4 的文档就是先发的那一帧（文档里一行 rbi-early 带着票，只有 first 3），拿着票去要给停稳的那一张
//   ③ 真浏览器：整页打开 /late4，第一段先上屏、第二段后画出来，停稳的那一张随后换上；从一页点站内链接去另一页（/rbi/page?path=）也一样
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

test('off (the default): opening a page gives only the settled picture — no early, no ticket; the document does not carry rbi-early', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true });
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  const doc = await stack.req('GET', '/late4?o=1', { cookie: who.cookie });
  assert.equal(doc.status, 200, 'he opens the page' + stack.tail());
  assert.doesNotMatch(doc.text, /rbi-early/, 'the document is not an early frame');
  assert.match(doc.text, /first 3/, 'the settled page: the first part');
  assert.match(doc.text, /second 2/, 'and the second part');
  const one = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late4?o=2' } });
  assert.equal(one.status, 200, stack.tail());
  assert.equal(one.json.early, undefined, 'not said to go first');
  assert.equal(one.json.follow, undefined, 'no ticket');
  assert.match(one.json.html, /second 2/, 'the settled picture');
});

test('on: asked for a page to open, the answer is the picture as soon as the page has drawn — marked early, with a ticket; the ticket brings the settled picture, once, for him only', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ earlyOpen: true, noShapes: true, morph: true });
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  const one = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late4?a=1' } });
  assert.equal(one.status, 200, stack.tail());
  assert.equal(one.json.early, true, 'said: this one goes first');
  assert.equal(typeof one.json.follow, 'string', 'and here is the ticket for the settled one');
  assert.ok(one.json.follow.length >= 12, 'the ticket is not something to guess');
  assert.match(one.json.html, /first 3/, 'the page had drawn its first part when this one was taken');
  assert.doesNotMatch(one.json.html, /second 2/, 'the second part is not drawn yet' + stack.tail());
  const other = await stack.login('admin3');
  const notHis = await stack.req('POST', '/rbi/page', { cookie: other.cookie, body: { follow: one.json.follow } });
  assert.equal(notHis.status, 404, "somebody else's ticket is no ticket");
  const done = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: one.json.follow } });
  assert.equal(done.status, 200, stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.notEqual(done.json.same, true, 'the settled one is another picture');
  assert.match(done.json.html, /second 2/, 'the settled one has the second part');
  assert.equal(done.json.early, undefined, 'the settled one is not marked early');
  const once = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: one.json.follow } });
  assert.equal(once.status, 404, 'the ticket was used once: it is no longer there');
});

test('on: opened by its address, the document is the picture as soon as the page has drawn — marked with a ticket; the ticket brings the settled picture', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ earlyOpen: true, noShapes: true, morph: true });
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  const doc = await stack.req('GET', '/late4?b=1', { cookie: who.cookie });
  assert.equal(doc.status, 200, stack.tail());
  const m = /<meta name="rbi-early" content="([A-Za-z0-9]{1,32})">/.exec(doc.text);
  assert.ok(m, 'the document is the early frame and carries the ticket' + stack.tail());
  assert.match(doc.text, /first 3/, 'the first part is drawn');
  assert.doesNotMatch(doc.text, /second 2/, 'the second part is not drawn yet' + stack.tail());
  const done = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: m[1] } });
  assert.equal(done.status, 200, stack.tail());
  assert.equal(done.json.ok, true, String(done.json && done.json.msg));
  assert.match(done.json.html, /second 2/, 'the settled picture has the second part');
  assert.equal(done.json.early, undefined, 'the settled one is not marked early');
});

test('in a real browser: opened by its address, the first part is on his page before the second part is drawn, the settled picture follows; a click on a same-site link to another page does the same', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ earlyOpen: true, noShapes: true, morph: true });
  t.after(() => stack.stop());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin1');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const view = () => page.evaluate(() => {
    const dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    const f = document.querySelector('.first'), s = document.querySelector('.second');
    return { first: f ? f.textContent : '', second: s ? s.textContent : '', stats: !!document.querySelector('ul.stats'), path: location.pathname, busy: !!(dbg && dbg.busy), early: dbg ? dbg.early : null };
  });
  const t0 = Date.now();
  await page.goto(stack.url + '/late4?c=1', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const seen = { first: null, second: null };
  for (const end = Date.now() + 30000; Date.now() < end && !(seen.first !== null && seen.second !== null);) {
    const v = await view().catch(() => null);
    if (v && v.first === 'first 3' && seen.first === null) seen.first = Date.now() - t0;
    if (v && v.second === 'second 2' && seen.second === null) seen.second = Date.now() - t0;
    await sleep(15);
  }
  assert.notEqual(seen.first, null, 'the first part came onto his page' + stack.tail());
  assert.notEqual(seen.second, null, 'the second part came too');
  assert.ok(seen.first < seen.second - 300, 'the first part was on his page well before the second part was drawn (ms after the open: ' + seen.first + ' and ' + seen.second + ')');
  const settled = await until(async () => { const v = await view().catch(() => null); return v && !v.busy && v.second === 'second 2' && v.early === 1 ? v : null; }, 30000, 50);
  assert.ok(settled, 'the settled picture is on his page, he is not busy any more, and one early picture was followed' + stack.tail());

  // 从这一页点站内链接去另一页（/rbi/page?path=）：先给变了的那一张，停稳的那一张拿着票换上来
  await page.click('nav a[href="/admin"]');
  const admin = await until(async () => { const v = await view().catch(() => null); return v && v.path === '/admin' && v.stats && !v.busy ? v : null; }, 60000, 50);
  assert.ok(admin, 'the admin page came onto his page' + stack.tail());
  assert.equal(admin.early, 2, 'the click to another page also got an early picture, then the settled one');
  assert.deepEqual(problems, [], 'no page errors');
});
