'use strict';
// 预取不等鼠标（docs/EDGE.md“预取”，RBI_PREFETCH_EAGER，缺省关着；要 RBI_PREFETCH）：一页换上来，固定脚本就把这一页上的去处挨个要来备着，不等鼠标指上去。
//   真浏览器：
//     缺省关着（只开预取）：文档里没有叫它自己要的那一样，页面一出来不自己要；指着链接照旧要。
//     开着：文档里带着 rbi-prefetch-eager；页面一出来、没指任何链接，就自己去要了导航上那一页，请求上带着 eager；
//       各行通到的那一类页只要第一个；边缘说预取不了的（清单里没有的）这一阵不再自己要，要到了的那一份也不反复要；
//       点下去：不再发请求、当场换上来、不亮进度条。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, until, sleep, findChrome } = require('../support/stack');

// 学出清单、关掉侦察、等样子有了、等按人留下的那几份过期（见 edge-click.test.js）
async function ready(stack, pages) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of pages) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of pages) assert.ok(await until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p.split('?')[0]); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
  await sleep(5500);
  return whole;
}
// 一个真访客浏览器，带着这个人的会话
async function visitor(t, stack, who) {
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  return page;
}
const dbgOf = (page) => page.evaluate(() => (window.__rbiDebug ? window.__rbiDebug() : null));
const onList = (page) => until(async () => page.evaluate(() => location.pathname === '/projects' && document.querySelectorAll('tbody tr').length === 3), 60000, 50);
// 记下这一步里访客向边缘要的（/rbi/page：带不带 warm、是不是自己要的 eager、去哪；/rbi/act）
function watch(page) {
  const w = { asks: [], all: [] };
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p !== '/rbi/page' && p !== '/rbi/act') return;
    let body = {};
    try { body = JSON.parse(r.method() === 'POST' ? r.postData() || '{}' : '{}'); } catch (e) {}
    w.all.push(p === '/rbi/act' ? 'act' : body.warm === true ? 'warm' : body.refresh === true ? 'refresh' : 'page');
    if (p === '/rbi/page') w.asks.push({ warm: body.warm === true, eager: body.eager === true, path: String(body.path || '').split('?')[0] });
  });
  w.mark = () => { w.asks = []; w.all = []; };
  return w;
}
// 在页面里面量“点下去到换上来”（点下去那一刻 → body 第一次变），和中间有没有亮过进度条
async function arm(page) {
  await page.evaluate(() => {
    window.__swap = null; window.__busySeen = false;
    let t0 = 0;
    window.addEventListener('click', () => { t0 = performance.now(); window.__swap = null; new MutationObserver((list, obs) => { obs.disconnect(); window.__swap = Math.round(performance.now() - t0); }).observe(document.body, { childList: true }); }, true);
    new MutationObserver(() => { if (document.documentElement.hasAttribute('data-rbi-busy')) window.__busySeen = true; }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-rbi-busy'] });
  });
}

test('off (the default, prefetch on): the document does not tell the page to ask on its own, and it does not; pointing at a link asks as before', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const w = watch(page);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await onList(page), 'he opens the list' + stack.tail());
  assert.equal(await page.evaluate(() => !!document.querySelector('meta[name="rbi-prefetch-eager"]')), false, 'the document does not tell the page to ask on its own');
  assert.equal((await dbgOf(page)).eager, false);
  await sleep(2500);
  assert.deepEqual(w.asks, [], 'nothing was asked for: nobody pointed at anything');
  await page.hover('nav a[href="/admin"]');
  assert.ok(await until(async () => w.asks.length === 1, 15000, 20), 'pointing at the link asks for that page' + stack.tail());
  assert.deepEqual(w.asks, [{ warm: true, eager: false, path: '/admin' }], 'an ordinary warm: not marked as asked on its own');
});

test('on: as soon as the page is there it asks for where its links lead, without being pointed at; one of each kind; a page the edge will not warm is not asked for again for a while; the click itself sends nothing', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true, prefetchEager: true });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const w = watch(page);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await onList(page), 'he opens the list' + stack.tail());
  assert.ok(await page.evaluate(() => !!document.querySelector('meta[name="rbi-prefetch-eager"][content="1"]')), 'the document tells the page it may ask on its own');
  assert.equal((await dbgOf(page)).eager, true);
  const renders = (await whole()).stats.renders;

  // 没指任何链接：自己要了导航上那一页，要到了留着；各行通到的那一类页只要第一个（清单里没有它：边缘不给，这一阵不再自己要）
  assert.ok(await until(async () => w.asks.filter((a) => a.path === '/admin').length === 1, 15000, 20), 'asked for the admin page on its own' + stack.tail());
  assert.ok(await until(async () => (await dbgOf(page)).warmKept === 1, 15000, 20), 'and it was given');
  const record = w.asks.filter((a) => /^\/projects\/proj_/.test(a.path));
  assert.deepEqual(record.map((a) => a.path).slice(0, 1), ['/projects/proj_100'], 'one of the record pages the rows lead to — the first' + JSON.stringify(w.asks));
  await sleep(9000); // 过了两回巡查（每 4 秒一回）
  assert.deepEqual(w.asks.map((a) => a.path), ['/admin', '/projects/proj_100'], 'asked once each in all this time: what it has it keeps, what it was refused it leaves alone — ' + JSON.stringify(w.asks));
  assert.ok(w.asks.every((a) => a.warm && a.eager), 'every one marked as asked on its own');
  assert.equal((await whole()).stats.renders, renders, 'nothing was captured for any of this');
  assert.equal((await dbgOf(page)).busy, false, 'none of it shows as busy');

  // 点下去：不再发请求，当场换上来，不亮进度条
  await arm(page);
  w.mark();
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats')), 10000, 10), 'the page was swapped' + stack.tail());
  const swap = await page.evaluate(() => ({ ms: window.__swap, busy: window.__busySeen }));
  assert.ok(swap.ms !== null && swap.ms <= 150, 'click to the new page: ' + swap.ms + 'ms');
  assert.ok(!w.all.includes('page'), 'the click itself did not ask for the page: ' + JSON.stringify(w.all));
  assert.equal(swap.busy, false, 'no progress bar');
  assert.equal((await dbgOf(page)).busy, false);
  assert.equal((await whole()).stats.renders, renders, 'still nothing was captured');
  assert.deepEqual(problems, []);
});
