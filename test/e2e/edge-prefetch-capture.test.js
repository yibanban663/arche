'use strict';
// 预取时先替访客收一页备着（docs/EDGE.md“预取”，RBI_PREFETCH_CAPTURE，缺省关着；要 RBI_PREFETCH）：没有能用的样子的页（标了“按人收”的），
//   他可能要去时就替他先收一页备着，真点的时候直接换上来。收的是同一个人、同一个会话的页：只给他自己。
//   边缘：这一次不留页、不动他现在看的那一页（他手上的点按照旧接着用留着的那一页）、不算他等过的收页；同一份再要还是它；过了能用的期限重新收；
//     清单外 404、没登录 401、别的角色不给；别的账号是他自己的页。
//     不等鼠标的那一次（eager）：带编号的页（各条明细页）不去猜。这一页要问数据接口的，认得出来以后不替他先收（指着也要不到）。
//     访客真要收页、名额不够：先收着备用的那一个停下让路，页马上放开。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, until, sleep } = require('../support/stack');

// 学出清单、关掉侦察、等其中几页的样子有了（见 edge-click.test.js）。带编号的那一类页（/projects/*）清单里有、样子不在这里等
async function ready(stack, pages, waitPages) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of pages) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of waitPages || pages) assert.ok(await until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p.split('?')[0]); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
  await sleep(5500);
  return whole;
}
const person = (stack, page, on) => stack.admin('POST', '/rbi/admin/per-person', { page, on });
// 两份正文哪里不一样（只给用例失败时看：元素编号、时间那一格里的字不算，和指纹同一个规矩）
function firstDiff(a, b) {
  const strip = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, '').replace(/(<[^>]*\sdata-rbi-(?:clock|live|tz|rel)[^>]*>)[^<]*/g, '$1');
  const x = strip(a), y = strip(b);
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  return 'lengths ' + x.length + '/' + y.length + ', first difference at ' + i + ': …' + x.slice(Math.max(0, i - 60), i + 100) + '… vs …' + y.slice(Math.max(0, i - 60), i + 100) + '…';
}

test('off (the default): a page marked per-person is given nothing when asked for ahead of time and nothing is collected for it; the documents do not tell the page to ask without being pointed at', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  assert.equal((await person(stack, '/admin', true)).status, 200);
  const a1 = await stack.login('admin1');
  const before = await whole(), opened = stack.engineStats().opened;
  const w = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/admin', warm: true, eager: true } });
  assert.equal(w.status, 204, 'nothing to give' + stack.tail());
  assert.equal(w.text, '', 'and nothing in the body');
  const now = await whole();
  assert.equal(now.stats.warmReal, 0, 'nothing real was handed out ahead of time');
  assert.equal(now.stats.renders, before.stats.renders, 'nothing was collected for it');
  assert.equal(stack.engineStats().opened, opened, 'the engine was not asked');
  const doc = await stack.req('GET', '/projects', { cookie: a1.cookie });
  assert.ok(/<meta name="rbi-prefetch" content="1">/.test(doc.text), 'prefetch itself is on');
  assert.ok(!/rbi-prefetch-eager/.test(doc.text), 'the document does not tell the page to ask without being pointed at');
});

test('capture: a page marked per-person is collected for him ahead of time and handed out as it was collected (real), kept for him alone; a full page open gets that same copy; the page he is on is not touched; the same copy is handed out again until its time is over or a new one is asked for; another account gets his own page', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true, prefetchCapture: true, prefetchTtlMs: 8000 });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin']);
  for (const p of ['/projects', '/admin']) assert.equal((await person(stack, p, true)).status, 200, 'per-person ' + p);
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2'), v1 = await stack.login('viewer1');
  const post = (who, body) => stack.req('POST', '/rbi/page', { cookie: who ? who.cookie : undefined, body });
  const before = await whole(), opened = stack.engineStats().opened;

  // 他开着列表那一页（真收的，留给他）；管理那一页替他先收一页备着
  const mine = await post(a1, { path: '/projects' });
  assert.equal(mine.json.filled, undefined, 'his own page, collected' + stack.tail());
  const w1 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w1.status, 200, stack.tail());
  assert.equal(w1.json.ok, true);
  assert.equal(w1.json.real, true, 'handed out as it was collected: real');
  assert.equal(w1.json.filled, undefined, 'not filled from a shape (there is none he can use)');
  assert.equal(w1.json.skel, undefined, 'no skeleton: nothing to check his clicks against');
  assert.ok(w1.json.html.includes('Alice Admin'), 'his own data');
  assert.equal(typeof w1.json.ttl, 'number', 'how long it may be used');
  assert.ok(w1.json.ttl > 7500 && w1.json.ttl <= 8000, 'nearly all of it: ' + w1.json.ttl);
  assert.match(String(w1.json.h), /^[A-Za-z0-9]{12}$/, 'the fingerprint of the page, letters and digits only');
  let now = await whole();
  assert.deepEqual([now.stats.warm, now.stats.warmReal, now.stats.captured.warm], [1, 1, 1]);
  assert.equal(now.stats.renders, before.stats.renders + 2, 'his own page and one collected ahead of time');
  assert.equal(now.stats.timing.n, before.stats.timing.n + 1, 'only the page he asked for was one he waited for');
  assert.equal(stack.engineStats().opened, opened + 2, 'the engine opened both');

  // 他整页打开这一页（刷新、输地址）：拿到的就是先收的那一份，不重新收；文档里多一行 rbi-real，带着它的正文指纹
  const doc = await stack.req('GET', '/admin', { cookie: a1.cookie });
  assert.equal(doc.status, 200, stack.tail());
  assert.ok(doc.text.includes('<meta name="rbi-real" content="1;' + w1.json.h + '">'), 'the document is the copy collected for him ahead of time and says so, with its fingerprint');
  assert.equal((await whole()).stats.renders, before.stats.renders + 2, 'nothing more was collected for that');

  // 他手上那一页没动：在列表上点一下，接着用他留着的那一页（只做还没做的）
  const more = pathOfId(mine.json.html, 'more');
  assert.ok(more, 'the button is on his page');
  const clicked = await stack.req('POST', '/rbi/act', { cookie: a1.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
  assert.equal(clicked.status, 200, stack.tail());
  assert.ok(clicked.json.html.includes('Amber'), 'his click was replayed: one more row' + stack.tail());
  now = await whole();
  assert.equal(now.stats.againIn, before.stats.againIn + 1, 'replayed on the page he had kept — the one collected ahead of time did not take its place');
  assert.equal(now.stats.againFresh, before.stats.againFresh, 'nothing had to be opened again from the start');

  // 再要一次：还是那一份，不重收；固定脚本照常要一页也是它（短缓存里），带着 real 和同一个指纹
  const renders = now.stats.renders;
  const w2 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w2.json.html, w1.json.html, 'the same copy');
  assert.equal(w2.json.real, true);
  assert.ok(w2.json.ttl < w1.json.ttl && w2.json.ttl > 0, 'less time left on it: ' + w2.json.ttl);
  const g1 = await post(a1, { path: '/admin' });
  assert.equal(g1.json.html, w1.json.html, 'the page he asked for is the one collected for him a moment ago');
  assert.equal(g1.json.real, true, 'and he is told so');
  assert.equal(g1.json.h, w1.json.h, 'same fingerprint');
  now = await whole();
  assert.equal(now.stats.renders, renders, 'nothing was collected again');
  assert.deepEqual([now.stats.warmHit, now.stats.warmReal], [1, 2]);

  // 固定脚本手里那一份快到期了、要一份新的（renew）：不拿旧的凑数，重新收一页，时间从头算
  const w2b = await post(a1, { path: '/admin', warm: true, renew: true });
  assert.equal(w2b.status, 200, stack.tail());
  assert.equal(w2b.json.real, true);
  assert.ok(w2b.json.ttl > 7500, 'a new copy, with its whole time ahead of it: ' + w2b.json.ttl);
  now = await whole();
  assert.equal(now.stats.renders, renders + 1, 'collected anew for it');

  // 换上去之后固定脚本再要回去的那一份（带着 real 来要的）也带指纹：页面没变，指纹一样。不带 real 来要的照旧没有
  const back = await post(a1, { path: '/admin', refresh: true, real: true });
  assert.equal(back.status, 200, stack.tail());
  assert.equal(back.json.h, w1.json.h, 'same page, same fingerprint — ' + firstDiff(back.json.html, w1.json.html));
  assert.equal(back.json.real, undefined, 'an ordinary answer otherwise: no “real” on it');
  const plain = await post(a1, { path: '/admin', refresh: true });
  assert.equal(plain.json.h, undefined, 'asked for without real: no fingerprint, as before');
  assert.equal(plain.json.real, undefined);

  // 别的账号：他自己那一页；别的角色走不到的页、清单外、没登录：不给
  const w3 = await post(a2, { path: '/admin', warm: true });
  assert.equal(w3.status, 200);
  assert.ok(w3.json.html.includes('Bob Admin') && !w3.json.html.includes('Alice Admin'), 'his own page and nobody else’s');
  assert.equal((await post(v1, { path: '/admin', warm: true })).status, 404, 'another role does not get it');
  assert.equal((await post(a1, { path: '/nope', warm: true })).status, 404, 'outside the manifest');
  assert.equal((await post(null, { path: '/admin', warm: true })).status, 401, 'not logged in');

  // 过了它能用的时间：再要，重新收一页
  await sleep(8300);
  const renders2 = (await whole()).stats.renders;
  const w4 = await post(a1, { path: '/admin', warm: true });
  assert.equal(w4.status, 200, stack.tail());
  assert.equal(w4.json.real, true);
  assert.equal((await whole()).stats.renders, renders2 + 1, 'collected again: the old copy is not handed out past its time');
});

test('not waiting for the mouse (eager): a page with a record number in its path is not guessed at; a page known to ask for data is not collected ahead of time; a capture a visitor would wait behind is stopped and the page released', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true, prefetchCapture: true, prefetchEager: true, prefetchTtlMs: 1500, prefetchCaptureCalls: 2, maxPar: 1 });
  t.after(() => stack.stop());
  const whole = await ready(stack, ['/projects', '/admin', '/projects/proj_101'], ['/projects', '/admin']);
  for (const p of ['/projects', '/admin', '/projects/*']) assert.equal((await person(stack, p, true)).status, 200, 'per-person ' + p);
  const post = (who, body) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body });
  const a1 = await stack.login('admin1');

  // 不等鼠标的那一次：带编号的页（各条明细页）不去猜他要哪一条。鼠标指上了才要的那一次：照收
  const r0 = (await whole()).stats.renders;
  const guessed = await post(a1, { path: '/projects/proj_101', warm: true, eager: true });
  assert.equal(guessed.status, 204, 'not pointed at it: a page with a record number is not guessed at' + stack.tail());
  assert.equal((await whole()).stats.renders, r0, 'nothing was collected for it');
  const pointed = await post(a1, { path: '/projects/proj_101', warm: true });
  assert.equal(pointed.status, 200, 'pointed at it: collected for him' + stack.tail());
  assert.equal(pointed.json.real, true);

  // 不带编号的页：还不认得它问几个接口（这一页问三个，这里的上限是 2），先替他收（记下这一回问了几个）；过了期限再要：认出来了，指着也要不到
  const first = await post(a1, { path: '/admin', warm: true, eager: true });
  assert.equal(first.status, 200, 'collected ahead of time' + stack.tail());
  assert.equal(first.json.real, true);
  await sleep(1700);
  const again = await post(a1, { path: '/admin', warm: true, eager: true });
  assert.equal(again.status, 204, 'a page known to ask for data is not collected ahead of time' + stack.tail());
  assert.equal((await post(a1, { path: '/admin', warm: true })).status, 204, 'pointed at it makes no difference once it is known');
  let now = await whole();
  assert.equal(now.stats.warmYield, 3, 'three times let through for those reasons');
  assert.equal(now.stats.renders, r0 + 2, 'two were collected: the record page he pointed at, and the admin page the first time');

  // 让路：只容得下一个的同时，替他先收着备用的那一个收着，他真要另一页：那一个停下，他的不排在它后面
  const y0 = await whole();
  const warming = post(a1, { path: '/projects', warm: true }); // 列表页还没替他先收过：收着
  assert.ok(await until(async () => (await whole()).stats.renders === y0.stats.renders + 1, 30000, 20), 'the capture ahead of time began' + stack.tail());
  const real = await post(a1, { path: '/projects/proj_102' });
  const givenUp = await warming;
  assert.equal(givenUp.status, 204, 'the one collected ahead of time gave way');
  assert.equal(real.status, 200, 'the page he asked for' + stack.tail());
  assert.equal(real.json.filled, undefined, 'collected for him (per-person)');
  assert.ok(real.json.html.includes('Atlas'), 'his page');
  now = await whole();
  assert.equal(now.stats.renders, y0.stats.renders + 2, 'the one that gave way and his own');
  assert.equal(now.stats.renderOk, y0.stats.renderOk + 1, 'only his own finished');
  assert.equal(now.stats.warmYield, 4, 'it was stopped for him');
  assert.equal(now.stats.renderFail, y0.stats.renderFail, 'stopping it is not a failed capture');
  assert.equal(now.stats.captured.warm, 3, 'begun three times ahead of time in all');
});

// 真浏览器里
const puppeteer = require('puppeteer').default;
const { USERS, findChrome } = require('../support/stack');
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
const onList = (page, rows) => until(async () => page.evaluate((n) => location.pathname === '/projects' && document.querySelectorAll('tbody tr').length === n, rows), 60000, 50);
// 记下这一步里访客向边缘要的（/rbi/page：哪一种、去哪；/rbi/act）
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

test('in a real browser: a per-person page asked for ahead of time is the real page; his click swaps it in at once; a moment later the page asks for it again on its own — that is the copy the edge keeps for him, and his click on the page is replayed on it', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ prefetch: true, prefetchCapture: true });
  t.after(() => stack.stop());
  stack.origin.st.cssPad = 200; // 每一页的回答都大到值得压缩：浏览器说自己收得下压缩，这些回答就都走压缩那一步（v0.61.0 里这一步传错了，换上去之后悄悄再要的那一份全是 500，页留不下来）
  const whole = await ready(stack, ['/projects', '/admin']);
  assert.equal((await person(stack, '/projects', true)).status, 200);
  const page = await visitor(t, stack, await stack.login('admin1'));
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const w = watch(page);
  await page.goto(stack.url + '/admin', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await until(async () => page.evaluate(() => !!document.querySelector('.stats')), 60000, 100), 'he opens the admin page' + stack.tail());
  const own = async () => { const s = (await whole()).stats; return { renders: s.renders - s.bgRenders, againIn: s.againIn, againFresh: s.againFresh, timingN: s.timing.n }; };
  const r0 = await own();
  await arm(page);

  // 指着列表那一页的链接：替他先收了一页（真收下来的，不是填的）。过一小会儿源站的数据变了
  w.mark();
  await page.hover('nav a[href="/projects"]');
  assert.ok(await until(async () => { const d = await dbgOf(page); return d.warmKept === 1 && d.warmReal === 1; }, 30000, 20), 'asked for, and given the page as it was collected' + stack.tail());
  assert.equal((await own()).renders, r0.renders + 1, 'collected once, ahead of time');
  assert.equal((await own()).timingN, r0.timingN, 'not a capture anyone waited for');
  USERS.admin1.projects[0] = 'Aardvark';
  t.after(() => { USERS.admin1.projects[0] = 'Alpha'; });
  await sleep(1200);

  // 他点：当场换上来的是先收的那一份，没有再发请求、不亮进度条
  await page.click('nav a[href="/projects"]');
  assert.ok(await onList(page, 3), 'the list, swapped in from the copy collected for him' + stack.tail());
  const swap = await page.evaluate(() => ({ ms: window.__swap, busy: window.__busySeen, first: document.querySelector('tbody tr').cells[0].textContent }));
  assert.ok(swap.ms !== null && swap.ms <= 250, 'click to the new page: ' + swap.ms + 'ms');
  assert.equal(swap.first, 'Alpha', 'at once with what was collected a moment ago');
  assert.deepEqual(w.all, ['warm'], 'the click itself sent nothing: ' + JSON.stringify(w.all));
  assert.equal((await dbgOf(page)).skel, 0, 'he does not carry a skeleton of this page: it is the real one');

  // 隔一小会儿、他还停在那一页什么都没做：固定脚本自己再要一份（真收的页都要这一份：边缘从这一份起才留着他的页）。源站变了：悄悄换上去
  assert.ok(await until(async () => w.all.includes('refresh'), 10000, 20), 'the page asked for it again on its own' + JSON.stringify(w.all));
  assert.ok(await until(async () => (await page.evaluate(() => document.querySelector('tbody tr') && document.querySelector('tbody tr').cells[0].textContent)) === 'Aardvark', 60000, 20), 'and silently the page as the origin has it now' + stack.tail());
  assert.deepEqual(w.all, ['warm', 'refresh'], 'one silent request, no action');
  const after = await page.evaluate(() => ({ busy: window.__busySeen, refreshed: window.__rbiDebug().refreshed }));
  assert.equal(after.busy, false, 'no progress bar at any point');
  assert.equal(after.refreshed, 1);
  const seen = [];
  assert.ok(await until(async () => { seen.push([Object.assign({}, await own(), { busy: (await dbgOf(page)).busy, refreshed: (await dbgOf(page)).refreshed })]); const o = await own(); return o.renders >= r0.renders + 2 && (await dbgOf(page)).busy === false; }, 60000, 20), 'collected twice in all: once ahead of time, once for the silent request — ' + JSON.stringify([r0, seen[0], seen[seen.length - 1]]) + stack.tail());
  // 他在这一页上点一下：接着用边缘留着的那一页（只做还没做的），不用重新打开
  const r1 = await own();
  await page.click('#more');
  assert.ok(await onList(page, 4), 'his click was replayed: one more row' + stack.tail());
  assert.ok(await until(async () => (await dbgOf(page)).busy === false, 10000, 20), 'done');
  const r2 = await own();
  assert.equal(r2.againIn, r1.againIn + 1, 'replayed on the page kept for him');
  assert.equal(r2.againFresh, r1.againFresh, 'not opened again from the start');
  assert.deepEqual(w.all.filter((x) => x !== 'refresh'), ['warm', 'act'], 'one request for the click');
  assert.deepEqual(problems, []);

  // 源站没再变：再走一回。先收的那一份换上来，悄悄再要一份回来指纹一样：什么都不换（放进去的一个记号还在）
  const r3 = await own();
  await page.click('nav a[href="/admin"]');
  assert.ok(await until(async () => page.evaluate(() => location.pathname === '/admin' && !!document.querySelector('.stats') && !window.__rbiDebug().busy), 30000, 50), 'back on the admin page' + stack.tail());
  w.mark();
  await page.mouse.move(5, 5);
  await page.hover('nav a[href="/projects"]');
  assert.ok(await until(async () => { const d = await dbgOf(page); return d.warmKept === 2 && d.warmReal === 2; }, 30000, 20), 'asked for, and given the page as it was collected' + stack.tail());
  await sleep(300);
  await page.click('nav a[href="/projects"]');
  assert.ok(await onList(page, 3), 'the list, swapped in from the copy collected for him' + stack.tail());
  assert.ok(await until(async () => (await page.evaluate(() => document.querySelector('tbody tr') && document.querySelector('tbody tr').cells[0].textContent)) === 'Aardvark', 10000, 20), 'as the origin has it');
  await page.evaluate(() => { const i = document.createElement('i'); i.id = 'still-here'; document.body.appendChild(i); });
  assert.ok(await until(async () => w.all.includes('refresh'), 10000, 20), 'asked for it again on its own' + JSON.stringify(w.all));
  assert.ok(await until(async () => (await own()).renders >= r3.renders + 1 && (await dbgOf(page)).busy === false, 60000, 20), 'the one asked for afterwards' + JSON.stringify([r3, await own()]) + stack.tail()); // 这一回指着要到的可能就是上一步留页的那一份（不到平常的期限）：不多收，悄悄再要的那一份收一回
  await sleep(600);
  assert.ok(await page.evaluate(() => !!document.getElementById('still-here')), 'nothing was swapped: the page that came back has the same fingerprint');
  assert.equal(await page.evaluate(() => window.__rbiDebug().refreshed), 1, 'still the one silent swap of before');
  assert.deepEqual(w.all.filter((x) => x !== 'refresh'), ['warm'], 'the click itself sent nothing');
});

