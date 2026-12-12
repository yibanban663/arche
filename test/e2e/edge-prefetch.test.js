'use strict';
// 预取（docs/EDGE.md“预取”，RBI_PREFETCH，缺省关着）：访客可能要去某一页时，边缘先把这一页填好留着；他真点的时候直接换上来。
//   边缘：warm 只填样子已经有了的页，不收页；清单外 404、没登录 401；别的账号、别的角色各是各的；
//     warm 的答复带着这一页的骨架，固定脚本点的时候带回来，点之前照旧对骨架；refresh 丢掉自己那一份重新取。
//   真浏览器：指着链接就预取，点的那一下不再发请求、不亮进度条；同一条路径 5 秒只要一次；要不到不出声，连着三次就不再要。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, USERS, pathOfId, until, sleep, findChrome } = require('../support/stack');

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
  for (const p of pages) assert.ok(await stack.until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p.split('?')[0]); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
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

test('off (the default): a warm is given nothing and nothing is filled or collected; a refresh is an ordinary request; the skeleton sent along is not looked at; the documents do not tell the page to prefetch', { timeout: 600000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const post = (who, body) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body });
  const whole = await ready(stack, ['/projects', '/admin']);
  const a1 = await stack.login('admin1');
  const before = await whole(), opened = stack.engineStats().opened;
  const w = await post(a1, { path: '/admin', warm: true });
  assert.equal(w.status, 204, 'nothing to give' + stack.tail());
  assert.equal(w.text, '', 'and nothing in the body');
  let now = await whole();
  assert.equal(now.stats.warm, 0);
  assert.equal(now.shapes.fill, before.shapes.fill, 'nothing was filled');
  assert.equal(now.stats.renders, before.stats.renders, 'nothing was collected');
  assert.equal(stack.engineStats().opened, opened, 'the engine was not asked');
  const doc = await stack.req('GET', '/projects', { cookie: a1.cookie });
  assert.equal(doc.status, 200);
  assert.ok(!/rbi-prefetch/.test(doc.text), 'the document does not tell the page to prefetch');
  // refresh：当作普通请求，短时间里的那一份照旧
  const p1 = await post(a1, { path: '/projects' });
  assert.ok(p1.json.html.includes('Alpha'), 'the list, filled from the shape');
  USERS.admin1.projects[0] = 'Aardvark';
  t.after(() => { USERS.admin1.projects[0] = 'Alpha'; });
  const p2 = await post(a1, { path: '/projects', refresh: true });
  assert.ok(p2.json.html.includes('Alpha'), 'an ordinary request: the copy filled a moment ago is still the one given' + stack.tail());
  // 带回来的骨架不看：他手上那一页的骨架，边缘自己记着
  const clicked = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: pathOfId(p2.json.html, 'more') }], skel: 'not-a-skeleton' } });
  assert.equal(clicked.status, 200, stack.tail());
  assert.equal(clicked.json.drop, undefined, 'the click is replayed as before' + stack.tail());
});

test('warm: a page that has a shape is filled and kept for that person and nothing is captured; a page without one is left alone; outside the manifest 404, not logged in 401, another role does not get it', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  const post = (who, body) => stack.req('POST', '/rbi/page', { cookie: who ? who.cookie : undefined, body });
  const whole = await ready(stack, ['/projects', '/admin']);
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2'), v1 = await stack.login('viewer1');
  assert.equal((await whole()).stats.warm, 0);
  assert.ok(/<meta name="rbi-prefetch" content="1">/.test((await stack.req('GET', '/projects', { cookie: a1.cookie })).text), 'the document tells the page that it may prefetch');
  const before = await whole(), opened = stack.engineStats().opened; // 整页打开那一下自己填了一回：数从它之后起

  // 预取：样子填好的那一页，连骨架一起给他留着。不收页
  const w1 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w1.status, 200, stack.tail());
  assert.equal(w1.json.ok, true);
  assert.equal(w1.json.filled, true, 'filled from the shape');
  assert.ok(w1.json.html.includes('Alice Admin'), 'his own data');
  assert.equal(typeof w1.json.skel, 'string', 'the skeleton of this page, to hand back with his click');
  assert.ok(w1.json.skel.length > 0 && /^[a-z0-9(),]+$/.test(w1.json.skel), 'the skeleton is tags only: ' + w1.json.skel.slice(0, 80));
  assert.equal(w1.json.ttl, 5000, 'how long it may be used');
  let now = await whole();
  assert.deepEqual([now.stats.warm, now.stats.warmOk], [1, 1]);
  assert.equal(now.stats.renders, before.stats.renders, 'nothing was captured');
  assert.equal(stack.engineStats().opened, opened, 'the engine was not asked');

  // 紧跟着真的打开：命中，不再向源站取
  const g1 = await post(a1, { path: '/admin' });
  assert.equal(g1.json.html, w1.json.html, 'the same page');
  assert.equal(g1.json.skel, undefined, 'an ordinary answer does not carry the skeleton: the edge has it');
  now = await whole();
  assert.equal(now.stats.cacheHit, before.stats.cacheHit + 1, 'served from what was warmed');
  assert.equal(now.shapes.fill, before.shapes.fill + 1, 'filled once');

  // 再预取一次：还是那一份，不续命、不重取
  const w2 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w2.json.html, w1.json.html);
  now = await whole();
  assert.deepEqual([now.stats.warmHit, now.shapes.fill], [1, before.shapes.fill + 1]);
  assert.ok(w2.json.ttl > 0 && w2.json.ttl <= 5000, 'what is left of the time it may be used: ' + w2.json.ttl);

  // 别的账号：他自己的那一份
  const w3 = await post(a2, { path: '/admin', warm: true });
  assert.equal(w3.status, 200);
  assert.ok(w3.json.html.includes('Bob Admin') && !w3.json.html.includes('Alice Admin'), 'his own page and nobody else’s');
  // 别的角色走不到的页：不给
  assert.equal((await post(v1, { path: '/admin', warm: true })).status, 404, 'another role does not get it');
  // 清单外
  assert.equal((await post(a1, { path: '/nope', warm: true })).status, 404);
  // 没登录
  assert.equal((await post(null, { path: '/admin', warm: true })).status, 401);

  // 样子有了、这个地址（查询不同）的接口地址还没记下的：不为他收，回空的
  const r0 = (await whole()).stats.renders;
  const w4 = await post(a1, { path: '/projects?n=1', warm: true });
  assert.equal(w4.status, 204, 'nothing to warm' + stack.tail());
  assert.equal((await whole()).stats.renders, r0, 'a warm never captures');

  // 放过了它能用的时间：再预取，重新向源站取
  const fills = (await whole()).shapes.fill;
  await sleep(5500);
  const w5 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w5.status, 200);
  assert.equal((await whole()).shapes.fill, fills + 1, 'fetched again: warming does not renew what is there');
  assert.equal((await whole()).stats.renders, r0, 'and still nothing was captured');
});

test('a page given from the warmed copy is checked against the real page before a click on it is replayed; asking again fetches anew', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  const post = (who, body) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body });
  const whole = await ready(stack, ['/projects']);
  const a1 = await stack.login('admin1');
  const act = (body) => stack.req('POST', '/rbi/act', { cookie: a1.cookie, body });

  const warm = await post(a1, { path: '/projects', warm: true });
  assert.equal(warm.status, 200, stack.tail());
  assert.ok(warm.json.html.includes('Alpha'), 'filled with what the origin has now');
  const more = pathOfId(warm.json.html, 'more');
  assert.ok(more, 'the button is on the page');

  // 源站的数据变了：短时间里打开还是那一份；refresh 丢掉它重新取
  USERS.admin1.projects[0] = 'Aardvark';
  t.after(() => { USERS.admin1.projects[0] = 'Alpha'; });
  const cached = await post(a1, { path: '/projects' });
  assert.ok(cached.json.html.includes('Alpha'), 'still the page warmed a moment ago');
  const fills = (await whole()).shapes.fill;
  const again = await post(a1, { path: '/projects', refresh: true });
  assert.ok(again.json.html.includes('Aardvark'), 'asked again: fetched anew' + stack.tail());
  assert.equal((await whole()).shapes.fill, fills + 1);
  assert.equal(again.json.skel, undefined, 'an ordinary answer does not carry the skeleton: the edge has it');

  // 边缘手里这一页的记号没有了的情形：上一次给他的是真实页面（这里点的是输入框，只聚焦、页面没变），之后边缘不再记着这一页的骨架。
  // 他手上换上来的是预取来的那一页，骨架只能由他带回来
  const real = await act({ base: '/projects', actions: [{ kind: 'click', path: pathOfId(again.json.html, 'q') }] });
  assert.equal(real.status, 200, stack.tail());
  assert.equal(real.json.filled, undefined, 'a real page was given: the edge keeps no skeleton of this page from here');

  // 源站这一页换了个样子：点之前对骨架（骨架是他带回来的），对不上就不替他点，把真实页面给他
  stack.origin.st.rich = true;
  t.after(() => { stack.origin.st.rich = false; });
  const clicked = await act({ base: '/projects', actions: [{ kind: 'click', path: more }], skel: warm.json.skel });
  assert.equal(clicked.status, 200, stack.tail());
  assert.equal(clicked.json.drop, true, 'different skeleton: the click is not replayed — the skeleton he sent along was used');
  assert.equal(clicked.json.filled, undefined, 'he is given the real page');
  // 骨架对得上的（源站没换样子）：照旧替他点。刚才那一下（同一个人、同一串操作）在短缓存里留 5 秒，过了那一段时间再点，才是重新收的
  stack.origin.st.rich = false;
  await sleep(5500);
  const fresh = await post(a1, { path: '/projects', warm: true });
  const ok = await act({ base: '/projects', actions: [{ kind: 'click', path: pathOfId(fresh.json.html, 'more') }], skel: fresh.json.skel });
  assert.equal(ok.json.drop, undefined, 'same skeleton: replayed' + stack.tail());
  assert.ok(ok.json.html.includes('Amber'), 'the row “Load more” fetches is there after the click');
  // 带回来的骨架不成形的（不是一串字）：当没带
  await sleep(5500);
  const hits = (await whole()).stats.cacheHit;
  const odd = await act({ base: '/projects', actions: [{ kind: 'click', path: pathOfId(fresh.json.html, 'more') }], skel: { nope: 1 } });
  assert.equal(odd.status, 200, stack.tail());
  assert.equal(odd.json.drop, undefined, 'treated as not sent: the click is replayed' + stack.tail());
  assert.ok(odd.json.html.includes('Amber'), 'and this was collected anew, not the copy of a moment ago: cache hits ' + ((await whole()).stats.cacheHit - hits));
});

// 真浏览器里：记下这一步里访客向边缘要的（/rbi/page：带不带 warm、去哪；/rbi/act）
function watch(page) {
  const w = { asks: [], all: [] };
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p !== '/rbi/page' && p !== '/rbi/act') return;
    let body = {};
    try { body = JSON.parse(r.method() === 'POST' ? r.postData() || '{}' : '{}'); } catch (e) {}
    w.all.push(p === '/rbi/act' ? 'act' : body.warm === true ? 'warm' : body.refresh === true ? 'refresh' : 'page');
    if (p === '/rbi/page') w.asks.push({ warm: body.warm === true, path: String(body.path || '').split('?')[0] });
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

test('in a real browser: pointing at a link asks for that page first; the click itself sends nothing more and swaps the page at once; the same link is asked for once in 5 seconds, another link is asked for on its own', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const w = watch(page);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await onList(page), 'he opens the list' + stack.tail());
  assert.equal((await dbgOf(page)).warmOff, false, 'the document told the page that it may prefetch');
  const renders = (await whole()).stats.renders;
  await arm(page);

  // 指着导航上的链接：预取一次。点下去：不再发请求，直接换上来，不亮进度条
  w.mark();
  await page.hover('nav a[href="/admin"]');
  assert.ok(await until(async () => w.asks.filter((a) => a.warm).length === 1, 15000, 20), 'pointing at the link asked for that page' + stack.tail());
  assert.ok(await until(async () => (await dbgOf(page)).warmKept === 1, 15000, 20), 'and it was given');
  await sleep(200); // 等它稳了再点（这一下还在路上的话，点下去照常去要）
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats')), 10000, 10), 'the page was swapped' + stack.tail());
  const swap = await page.evaluate(() => ({ ms: window.__swap, busy: window.__busySeen }));
  assert.ok(swap.ms !== null && swap.ms <= 150, 'click to the new page: ' + swap.ms + 'ms');
  assert.deepEqual(w.all.filter((x) => x !== 'refresh'), ['warm'], 'the click itself sent nothing: no page request, no action — ' + JSON.stringify(w.all));
  assert.equal(swap.busy, false, 'no progress bar');
  assert.equal((await dbgOf(page)).busy, false);
  assert.equal((await whole()).stats.renders, renders, 'nothing was captured for any of this');

  // 回列表那一页（这一条没有预取过：照常去要）。同一条路径 5 秒里指着五回：只要一次。换一条路径：各要各的
  await page.click('nav a[href="/projects"]');
  assert.ok(await onList(page), 'back on the list' + stack.tail());
  w.mark();
  for (let i = 0; i < 5; i++) { await page.mouse.move(5, 5); await page.hover('nav a[href="/admin"]'); await sleep(80); }
  await page.mouse.move(5, 5);
  await page.hover('tbody tr:nth-child(1) a');
  await sleep(800);
  assert.equal(w.asks.filter((a) => a.warm && a.path === '/admin').length, 1, 'five times over the same link: asked once — ' + JSON.stringify(w.asks));
  assert.equal(w.asks.filter((a) => a.warm && a.path !== '/admin').length, 1, 'another link: asked once — ' + JSON.stringify(w.asks));
  assert.equal((await whole()).stats.renders, renders, 'still nothing was captured');
  assert.deepEqual(problems, []);
});

test('in a real browser: a warmed page that is no longer fresh is not used; on a page he got from the warmed copy his click is replayed as usual', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const w = watch(page);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await onList(page), 'he opens the list' + stack.tail());

  // 预取来的那一页放久了（过了边缘说它能用的时间）：不用，照常去要
  await page.hover('nav a[href="/admin"]');
  assert.ok(await until(async () => (await dbgOf(page)).warmKept === 1, 15000, 20), 'pointing at the link asked for that page' + stack.tail());
  await sleep(5500);
  w.mark();
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats')), 30000, 20), 'the admin page' + stack.tail());
  assert.deepEqual(w.all, ['page'], 'asked for it like any other page: the warmed copy was too old');

  // 从预取来的那一页换上来，在上头点一下：这一页的骨架带回去，照旧替他点
  w.mark();
  await page.hover('nav a[href="/projects"]');
  assert.ok(await until(async () => w.asks.filter((a) => a.warm && a.path === '/projects').length === 1 && (await dbgOf(page)).warmKept === 2, 15000, 20), 'the list was asked for' + stack.tail());
  await sleep(200);
  await page.click('nav a[href="/projects"]');
  assert.ok(await onList(page), 'the list, swapped in from the warmed copy' + stack.tail());
  assert.deepEqual(w.all.filter((x) => x !== 'refresh'), ['warm'], 'only the warm before it: the click itself sent nothing');
  assert.equal((await dbgOf(page)).skel > 0, true, 'the page remembers the skeleton of the page it was swapped in from');
  await page.click('#more');
  assert.ok(await until(async () => page.evaluate(() => document.querySelectorAll('tbody tr').length === 4 && !window.__rbiDebug().busy), 30000, 50), 'his click on that page was replayed: one more row' + stack.tail());
  assert.deepEqual(w.all.filter((x) => x !== 'refresh'), ['warm', 'act'], 'one request for the click');
  assert.equal((await whole()).stats.precheck, 0, 'the skeleton he sent along matched the real page');
  assert.deepEqual(problems, []);
});

test('in a real browser: a warm that fails is silent, and after three in a row the page asks no more; his real click is not affected', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const asked = [];
  await page.setRequestInterception(true); // 边缘那边出事：预取的请求一律 500
  page.on('request', (r) => {
    let warm = false;
    try { warm = JSON.parse(r.postData() || '{}').warm === true; } catch (e) {}
    if (new URL(r.url()).pathname === '/rbi/page' && warm) { asked.push(1); r.respond({ status: 500, contentType: 'text/plain', body: '' }); } else r.continue();
  });
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await until(async () => page.evaluate(() => document.querySelectorAll('tbody tr').length >= 1), 60000, 100), 'he opens the list' + stack.tail());
  const links = ['nav a[href="/admin"]', 'tbody tr:nth-child(1) a', 'tbody tr:nth-child(2) a', 'tbody tr:nth-child(3) a'];
  for (let i = 0; i < 3; i++) {
    await page.mouse.move(5, 5);
    await page.hover(links[i]);
    assert.ok(await until(async () => asked.length >= i + 1, 15000, 20), 'asked for ' + links[i] + stack.tail());
    await sleep(300);
  }
  assert.ok(await until(async () => (await dbgOf(page)).warmOff === true, 10000, 20), 'three in a row: it stops asking' + stack.tail());
  await page.mouse.move(5, 5);
  await page.hover(links[3]);
  await sleep(1200);
  assert.equal(asked.length, 3, 'the fourth link is not asked for');
  assert.equal((await dbgOf(page)).busy, false, 'a failed warm never shows as busy');
  assert.equal(await page.evaluate(() => (document.querySelector('[data-rbi-note]') || {}).textContent || ''), '', 'and says nothing');
  // 他真点：照常去要（不再预取），页面上什么都有
  await page.mouse.move(5, 5);
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats')), 30000, 50), 'the page he clicked for' + stack.tail());
  assert.equal(asked.length, 3);
});

test('in a real browser: a warmed page he clicks a moment after it was asked for comes up at once and is then refreshed silently if the origin changed meanwhile; nothing moves when it did not change', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  await ready(stack, ['/projects', '/admin']);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const w = watch(page);
  await page.goto(stack.url + '/admin', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await until(async () => page.evaluate(() => !!document.querySelector('.stats')), 60000, 100), 'he opens the admin page' + stack.tail());
  await arm(page);

  // 预取列表那一页；过一小会儿源站的数据变了；他点：当场换上来的是预取来的那一份，接着悄悄换成重新取的
  w.mark();
  await page.hover('nav a[href="/projects"]');
  assert.ok(await until(async () => (await dbgOf(page)).warmKept === 1, 15000, 20), 'the list was asked for' + stack.tail());
  USERS.admin1.projects[0] = 'Aardvark';
  t.after(() => { USERS.admin1.projects[0] = 'Alpha'; });
  await sleep(1200); // 过了“刚取的”那一小段，还没过它能用的时间
  await page.evaluate(() => { // 记下每一次换文档之后第一行的字：先是预取来的那一份，之后才是重新取的
    window.__rows = [];
    new MutationObserver(() => { const tr = document.querySelector('tbody tr'); window.__rows.push(tr ? tr.cells[0].textContent : null); }).observe(document.body, { childList: true });
  });
  await page.click('nav a[href="/projects"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/projects' && document.querySelector('tbody tr') && document.querySelector('tbody tr').cells[0].textContent === 'Aardvark' && !window.__rbiDebug().busy), 30000, 20), 'the list, and then silently the page as the origin has it now' + stack.tail());
  assert.deepEqual(await page.evaluate(() => window.__rows.slice(0, 2)), ['Alpha', 'Aardvark'], 'at once with what was asked for a moment ago, then the page as the origin has it now');
  assert.deepEqual(w.all, ['warm', 'refresh'], 'the warm before the click and one silent request after it');
  const after = await page.evaluate(() => ({ busy: window.__busySeen, refreshed: window.__rbiDebug().refreshed }));
  assert.equal(after.busy, false, 'no progress bar at any point');
  assert.equal(after.refreshed, 1);

  // 源站没变：换上来之后什么都不动（放进去的一个记号还在）
  await sleep(3000); // 他头一回整页打开时留下的那一份过期：这一回预取是重新填的
  w.mark();
  await page.mouse.move(5, 5);
  await page.hover('nav a[href="/admin"]');
  assert.ok(await until(async () => w.asks.filter((a) => a.warm && a.path === '/admin').length === 1 && (await dbgOf(page)).warmKept === 2, 15000, 20), 'the admin page was asked for' + stack.tail());
  await sleep(1200);
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats')), 10000, 20), 'the admin page' + stack.tail());
  await page.evaluate(() => { const i = document.createElement('i'); i.id = 'still-here'; document.body.appendChild(i); });
  await sleep(2500);
  assert.ok(await page.evaluate(() => !!document.getElementById('still-here')), 'the document was not swapped again: nothing had changed');
  assert.equal(await page.evaluate(() => window.__rbiDebug().refreshed), 1);
  assert.deepEqual(w.all, ['warm', 'refresh'], 'it asked once more all the same, and left the page alone');
  assert.deepEqual(problems, []);
});
