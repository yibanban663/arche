'use strict';
// 输入停顿（RBI_TYPE_PAUSE_MS，缺省关；docs/EDGE.md“输入停顿”）。都是真浏览器。
//   ① 缺省关着：文档里没有说停多久的那一行；输字停下来过 0.7 秒才交给边缘，和以前一样
//   ② 开着（250 毫秒）：文档里带着那一行；输字停下来过 0.25 秒就交出去了，列表跟着筛。用输入法打字、组到一半停得比 0.25 秒久：什么都不交——
//      组到一半时框里的字不是他要交的；组完了才计时，交出去的是组完的那个字
//   看的是固定脚本排定时器时给的毫秒数（页面一出来就把 setTimeout 记一笔）和真发出去的 /rbi/act：不靠掐表
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

async function visitor(t, opts) {
  const stack = await startStack(opts);
  t.after(() => stack.stop());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  await page.evaluateOnNewDocument(() => { // 固定脚本排定时器时给的毫秒数记一笔（它自己一行没写，所以数的是它实际等了多久）
    const orig = window.setTimeout;
    window.__delays = [];
    window.setTimeout = function (fn, ms) { window.__delays.push(Number(ms) || 0); return orig.apply(this, arguments); };
  });
  const problems = [], asks = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/rbi/act') { try { asks.push({ at: Date.now(), acts: (JSON.parse(r.postData() || '{}').actions || []).map((a) => a.kind + (a.value !== undefined ? '=' + a.value : '')) }); } catch (e) { asks.push({ at: Date.now(), acts: ['?'] }); } } });
  const view = () => page.evaluate(() => {
    const trs = [...document.querySelectorAll('tbody tr')], dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { rows: trs.length, shown: trs.filter((tr) => !tr.hidden).length, q: (document.querySelector('#q') || {}).value || '', busy: !!(dbg && dbg.busy), pause: (document.querySelector('meta[name="rbi-type-pause"]') || {}).content || '', delays: window.__delays.slice() };
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 50);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  return { stack, page, problems, asks, view, idle };
}
const count = (list, ms) => list.filter((x) => x === ms).length;

test('off (the default): the document says nothing about how long to wait, and what he typed is handed over after the usual 0.7 s', { timeout: 300000 }, async (t) => {
  const v = await visitor(t, { morph: true });
  assert.equal((await v.view()).pause, '', 'no line in the document naming a pause');
  await v.page.click('#q');
  await v.page.type('#q', 'an');
  const typed = Date.now();
  const done = await v.idle((x) => x.shown === 1);
  assert.ok(done, 'the list is filtered by what he typed' + v.stack.tail());
  assert.equal(v.asks.length, 1, 'handed over once');
  assert.ok(v.asks[0].at - typed >= 680, 'not before the usual pause (ms after the last key: ' + (v.asks[0].at - typed) + ')');
  assert.ok(count(done.delays, 700) >= 1 && count(done.delays, 250) === 0, 'the wait that was set is the usual 700 ms: ' + JSON.stringify(done.delays));
  assert.deepEqual(v.problems, [], 'no page errors');
});

test('on: the document names the pause (250 ms); what he typed is handed over that soon; with an input method nothing is handed over while it is still composing, and the committed text is', { timeout: 300000 }, async (t) => {
  const v = await visitor(t, { typePauseMs: 250, morph: true });
  assert.equal((await v.view()).pause, '250', 'the document names the pause');
  await v.page.click('#q');
  await v.page.type('#q', 'an');
  const typed = Date.now();
  const typed1 = await v.idle((x) => x.shown === 1);
  assert.ok(typed1, 'the list is filtered by what he typed' + v.stack.tail());
  assert.equal(v.asks.length, 1, 'handed over once');
  assert.ok(v.asks[0].at - typed < 650, 'handed over after the named pause, not the usual one (ms after the last key: ' + (v.asks[0].at - typed) + ')');
  assert.ok(count(typed1.delays, 250) >= 1 && count(typed1.delays, 700) === 0, 'the wait that was set is the named 250 ms: ' + JSON.stringify(typed1.delays));
  const waits = count(typed1.delays, 250); // 每敲一下重排一回；组字的时候一回都不该多

  // 输入法：组到一半停得比停顿久两回，什么都不能交
  const cdp = await v.page.createCDPSession();
  await v.page.click('#q');
  await v.page.evaluate(() => { const q = document.querySelector('#q'); q.setSelectionRange(q.value.length, q.value.length); }); // 光标放到最后：组出来的字接在后面
  await cdp.send('Input.imeSetComposition', { text: 'n', selectionStart: 1, selectionEnd: 1 });
  await sleep(450);
  await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await sleep(450);
  const mid = await v.view();
  assert.equal(v.asks.length, 1, 'nothing was handed over while the input method was still composing');
  assert.equal(mid.q, 'anni', 'the box shows what is being composed, as he typed it' + v.stack.tail());
  assert.equal(count(mid.delays, 250), waits, 'no wait was set while composing (only the ones from typing before)');
  assert.equal(mid.busy, false, 'he is not held up');

  await cdp.send('Input.insertText', { text: '你' }); // 组完了
  const committed = await v.idle((x) => x.shown === 0 && x.q === 'an你');
  assert.ok(committed, 'the committed text is in the box and the list is filtered by it' + v.stack.tail());
  assert.equal(v.asks.length, 2, 'handed over once more, after the composition was over');
  assert.deepEqual(v.asks[1].acts, ['input=an你'], 'what was handed over is the committed text, not the half-composed one');
  assert.equal(count(committed.delays, 250), waits + 1, 'one more wait was set, from the moment the composition was over');
  assert.deepEqual(v.problems, [], 'no page errors');
});
