'use strict';
// 整体：真实浏览器里跑固定脚本（public/rbi.js），访客在“手上还在忙”的时候又点了别的。合成源站的接口可以按住不放（origin.st.slow），
// 一次收页就足够慢，排得上队。环境：合成源站 + 收 DOM 的引擎 + 边缘进程 + 一个访客用的 Chrome，都在本机回环上。
//   ① 点按排着：上一次还没回来又点了，回来之后接着发（两次都到了源站）；点的那个元素已经不在了的，不替他点，跟他说一声
//   ② 表单外的输入框里按回车、提交表单：以前这时候丢掉，现在排着
//   ③ 链接排着，只认最后点的那个：上一次要去的那一页不换了；前进、后退也一样，页面跟到地址栏所在的那一页
//   ④ 链接指着的就是手上这一页：什么都不做（以前当一次点按重放，白等一回）
//   ⑤ 没发出去的输入不跟到别的页；样式没变就不重装；手上在忙的时候鼠标是“忙”
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

// 一份文档里某个输入框的元素编号（只看标签上的属性）
const idOfInput = (htmlText, id) => {
  const tag = new RegExp('<input[^>]*\\sid="' + id + '"[^>]*>').exec(String(htmlText || ''));
  const m = tag && /data-xy-id="([^"]*)"/.exec(tag[0]);
  return m ? m[1] : null;
};

test('in a real browser: what the visitor does while the page is still busy is kept — clicks, Enter, a submit, links, back and forward — instead of being dropped', { timeout: 900000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const st = stack.origin.st;
  st.form = true;
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2'); // 他的三行：Bravo、Banner、Birch；“Load more”再来一行 Beech
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [];
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  let asks = []; // 这一步里访客向边缘要的：/rbi/act（带着哪几种操作，按先后）、/rbi/page
  const mark = () => { asks = []; return asks; };
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p !== '/rbi/act' && p !== '/rbi/page') return;
    let kinds = '';
    try { kinds = (JSON.parse(r.method() === 'POST' ? r.postData() || '{}' : '{}').actions || []).map((a) => a.kind + (a.key ? ':' + a.key : '')).join('+'); } catch (e) {}
    asks.push(p === '/rbi/act' ? 'act ' + (kinds || '-') : 'page');
  });
  const view = () => page.evaluate(() => {
    const trs = [...document.querySelectorAll('tbody tr')], shown = trs.filter((tr) => !tr.hidden), dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { path: location.pathname + location.search, rows: trs.length, shown: shown.length, shownFirst: shown[0] ? shown[0].cells[0].textContent : '', desc: !!document.querySelector('.desc'), admin: !!document.querySelector('.stats'),
      q: (document.querySelector('#q') || {}).value || '', sq: (document.querySelector('#sq') || {}).value || '', len: history.length,
      busy: !!(dbg && dbg.busy), pending: dbg ? dbg.pending : null, note: (document.querySelector('[data-rbi-note]') || {}).textContent || '',
      own: [...document.querySelectorAll('[data-xy-id]')].filter((e) => /^r[0-9]+$/.test(e.getAttribute('data-xy-id'))).length,
      busyAttr: document.documentElement.hasAttribute('data-rbi-busy'), cursor: getComputedStyle(document.body).cursor, oldDom: !!document.querySelector('[data-old-dom]'),
      css: [...document.querySelectorAll('style[data-rbi]')].map((s) => s.getAttribute('data-kept-css')) };
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  const busyNow = () => until(async () => { const v = await view().catch(() => null); return v && v.busy ? v : null; }, 30000, 20);
  // 点一个只在这边的链接。带上各不相同的查询串：边缘手里没有现成的那一份，一定要去后面收——接口按住了，就看得到“忙”
  const clickLink = (href) => page.evaluate((h) => { const a = document.createElement('a'); a.href = h; a.textContent = 'go'; a.setAttribute('data-test-link', '1'); document.body.appendChild(a); a.click(); }, href);
  const SLOW = 2500, MORE = '/api/projects?offset=3&limit=2';

  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.path === '/projects' && v.rows === 3);
  assert.ok(first, 'he opens the list, collected for him' + stack.tail());

  // ① 点了“Load more”，还没回来又点了一下：回来之后第二下接着发，源站收到两回
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  assert.ok(await busyNow(), 'the first click was handed to the edge');
  await page.click('#more');
  const twice = await idle((v) => v.rows === 5);
  st.slow = {};
  assert.ok(twice, 'the click he made while the page was busy was sent after the first one came back (one more row both times)' + stack.tail());
  assert.deepEqual(asks, ['act click', 'act click+click'], 'two requests: the first with one click, the second with both');

  // ① 他点的东西只在他这一边有（真实页面上没有）：不替他点，告诉他再点一下，也不再多发一次
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  assert.ok(await busyNow());
  await page.evaluate(() => { const d = document.createElement('div'); d.setAttribute('data-xy-id', 'r424242'); d.textContent = 'only on his side'; document.body.appendChild(d); d.click(); });
  const kept = await idle((v) => v.rows === 6);
  st.slow = {};
  assert.ok(kept, stack.tail());
  assert.deepEqual(asks, ['act click+click+click'], 'only the request that was already on its way');
  assert.equal(kept.note, '页面变了，请再点一下', 'he is told that the page changed');
  assert.equal(kept.pending, 3, 'nothing of it is left to send');

  // ④ 导航上指着当前这一页的链接：不问边缘，页面也不换
  await page.evaluate(() => { document.getElementById('more').setAttribute('data-kept', '1'); });
  mark();
  await page.click('a[href="/projects"]');
  await sleep(1500);
  const samePage = await view();
  assert.deepEqual(asks, [], 'nothing is asked of the edge for a link to the page he is already on');
  assert.ok(!samePage.busy && (await page.evaluate(() => document.getElementById('more').hasAttribute('data-kept'))), 'the page was not replaced');

  // ③ 管理页还没回来，又点了第一行的链接：管理页那一份数据不换了，落在链接指的那一页
  st.slow['/api/admin/stats'] = SLOW;
  mark();
  await clickLink('/admin?k=5');
  assert.ok(await busyNow(), 'the first link was handed to the edge');
  await page.click('a[href="/projects/proj_200"]');
  const last = await idle((v) => v.path === '/projects/proj_200' && v.desc);
  st.slow = {};
  assert.ok(last, 'he lands on the page of the link he clicked last' + stack.tail());
  assert.deepEqual(asks, ['page', 'page']);

  // ③ 前进：管理页还在路上的时候按了浏览器的前进，地址栏回到了详情页——页面跟过去，管理页不换上来
  await page.goBack();
  const back1 = await idle((v) => v.path === '/projects' && v.rows === 3);
  assert.ok(back1, 'back on the list' + stack.tail());
  st.slow['/api/admin/stats'] = SLOW;
  await clickLink('/admin?k=6');
  assert.ok(await busyNow());
  await page.goForward();
  const forward = await idle((v) => v.path === '/projects/proj_200' && v.desc);
  st.slow = {};
  assert.ok(forward, 'the page follows the address bar' + stack.tail());
  assert.equal(forward.len, first.len + 1, 'no extra entry in the history (only the one for the link he clicked)');

  // ③ “Load more”还在路上，点了一个链接：这一下点击的结果不换了，去链接那一页
  await page.goBack();
  assert.ok(await idle((v) => v.path === '/projects' && v.rows === 3), 'back on the list' + stack.tail());
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  assert.ok(await busyNow());
  await page.click('a[href="/admin"]');
  const away = await idle((v) => v.path === '/admin' && v.admin);
  st.slow = {};
  assert.ok(away, 'the link he clicked while an action was on its way still takes him there' + stack.tail());
  assert.deepEqual(asks, ['act click', 'page']);

  // ② 输字的停顿到了、已经交出去，又按了回车（输入框不在表单里）：回车排着，完了就发
  await page.click('a[href="/projects"]');
  assert.ok(await idle((v) => v.path === '/projects' && v.rows === 3), 'the list again' + stack.tail());
  st.slow['/api/projects?offset=0&limit=3'] = SLOW;
  mark();
  await page.click('#q');
  await page.type('#q', 'an');
  assert.ok(await busyNow(), 'what he typed was handed to the edge after the pause');
  await page.keyboard.press('Enter');
  const entered = await idle((v) => v.shown === 1 && v.q === 'an');
  st.slow = {};
  assert.ok(entered, stack.tail());
  assert.deepEqual(asks, ['act input', 'act input+key:Enter'], 'the Enter he pressed while the page was busy is sent too');

  // ② “Load more”还在路上，在表单里输了字、提交了：提交排着，完了就发，源站那一页是按表单筛过的
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  assert.ok(await busyNow());
  await page.type('#sq', 'be');
  await page.evaluate(() => document.getElementById('sf').requestSubmit());
  const submitted = await idle((v) => v.rows === 4 && v.shownFirst === 'Beech');
  st.slow = {};
  assert.ok(submitted, 'the form he submitted while the page was busy is sent too (rows filtered by the form: ' + JSON.stringify(submitted) + ')' + stack.tail());
  assert.deepEqual(asks, ['act input+key:Enter+click', 'act input+key:Enter+click+input+click'], 'the second request carries what he typed in the form and the submit button');
  assert.equal(submitted.sq, 'be', 'what he typed is still in the form');

  // ⑤ 还没发出去的输入不跟到别的页：上一页的编号在下一页是别的控件
  await page.click('a[href="/admin"]');
  assert.ok(await idle((v) => v.path === '/admin' && v.admin), 'the admin page' + stack.tail());
  const qId = idOfInput((await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } })).json.html, 'q'); // 列表那一页上输入框的编号（边缘手里刚收的那一份，他马上拿到的就是它）
  assert.ok(qId, 'the input on the list page has an id');
  await page.evaluate((id) => { const f = document.createElement('input'); f.setAttribute('data-xy-id', id); f.setAttribute('data-rbi-dirty', '1'); f.value = 'zzz'; f.id = 'leftover'; document.body.appendChild(f); }, qId); // 这一页上有一个填了字、还没发出去的控件，编号跟列表页的输入框一样
  mark();
  await page.click('a[href="/projects"]');
  const noLeftover = await idle((v) => v.path === '/projects' && v.rows === 3, 30000);
  assert.ok(noLeftover, 'the list again' + stack.tail());
  assert.equal(noLeftover.q, '', 'the input of the page he left does not turn up in this page’s input');
  assert.equal(noLeftover.pending, 0, 'and nothing of it is sent');
  assert.deepEqual(asks, ['page']);

  // ⑤ 手上在忙：鼠标是“忙”；样式没变就不重装（同一页上的一次操作，之后换一页）
  await page.evaluate(() => { [...document.querySelectorAll('style[data-rbi]')].forEach((s, i) => s.setAttribute('data-kept-css', String(i))); });
  const cssBefore = (await view()).css;
  assert.ok(cssBefore.length > 0, 'the page carries its stylesheet');
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  const working = await busyNow();
  assert.ok(working && working.busyAttr && working.cursor === 'progress', 'while the page is busy the cursor says so: ' + JSON.stringify({ attr: working && working.busyAttr, cursor: working && working.cursor }));
  const afterClick = await idle((v) => v.rows === 4);
  st.slow = {};
  assert.ok(afterClick, stack.tail());
  assert.ok(!afterClick.busyAttr && afterClick.cursor !== 'progress', 'not busy any more');
  assert.deepEqual(afterClick.css, cssBefore, 'an action on the same page: the stylesheet is the same elements, not taken off and put back');
  await page.click('a[href="/admin"]');
  const other = await idle((v) => v.path === '/admin' && v.admin);
  assert.ok(other, 'the admin page' + stack.tail());
  assert.deepEqual(other.css, cssBefore, 'a page with the same stylesheet: not put back either');

  // ① 填好的页面（边缘自己的编号）上头一回点按：回来的是引擎收的页面（另一套编号），排着的第二下照样找得到那个按钮
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  // 他头几步走得快：这一页的样子刚开头就让给了他（lib/roles.js“后台收样子给访客让路”“等样子的访客不一直等”）。
  // 自己那份过期之后再打开一次，这一回停在上面：等这一页的样子有了
  await sleep(5500);
  assert.equal((await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } })).status, 200, stack.tail());
  assert.ok(await stack.until(async () => { const s = (await whole()).shapes; const x = s && s.pages.find((p) => p.role === 'admin' && p.page === '/projects'); return x && !x.failed; }, 180000), 'shape for /projects' + stack.tail());
  await sleep(5500); // 他这一回打开时按人留下的那一份过期：接下来拿到的是填好的页面
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const filled = await idle((v) => v.path === '/projects' && v.rows === 3 && v.own > 0);
  assert.ok(filled, 'the page filled from the shape, with the edge’s own ids' + stack.tail());
  st.slow[MORE] = SLOW;
  mark();
  await page.click('#more');
  assert.ok(await busyNow());
  await page.click('#more');
  const twiceFilled = await idle((v) => v.rows === 5);
  st.slow = {};
  assert.ok(twiceFilled, 'both clicks reach the origin' + stack.tail());
  assert.deepEqual(asks, ['act click', 'act click+click']);
  assert.equal((st.hits[MORE] || 0) >= 2, true, 'sanity: “Load more” reached the origin more than once (' + (st.hits[MORE] || 0) + ' times in all)');

  // ⑥ 提示条还没淡出去（2.5 秒）就换了页：它跟着旧 DOM 一起没了，“到时候淡出”的那一下不能落空报错。
  //    不靠时间巧合：提示条一出来马上点一个填好的页（回来得快），换页一定在 2.5 秒之内
  st.slow[MORE] = SLOW;
  await page.click('#more');
  assert.ok(await busyNow());
  await page.evaluate(() => { const d = document.createElement('div'); d.setAttribute('data-xy-id', 'r424243'); d.textContent = 'only on his side'; document.body.appendChild(d); d.click(); });
  const told = await idle((v) => v.rows === 6);
  st.slow = {};
  assert.ok(told && told.note === '页面变了，请再点一下', 'he is told that the page changed' + stack.tail());
  const toldAt = Date.now();
  mark();
  await page.evaluate(() => { document.querySelector('a[href="/admin"]').setAttribute('data-old-dom', '1'); }); // 给旧 DOM 留个记号
  await page.click('a[href="/admin"]');
  const away2 = await idle((v) => v.path === '/admin' && v.admin && !v.oldDom, 30000); // 记号没了才是真的换过
  assert.ok(away2 && !away2.note, 'he went to another page while the note was still up: the note went with the old DOM (' + (Date.now() - toldAt) + ' ms)' + stack.tail());
  assert.ok(Date.now() - toldAt < 2400, 'the page came back while the note was still up (' + (Date.now() - toldAt) + ' ms) — slower than that, this check would prove nothing');
  assert.deepEqual(asks, ['page'], 'nothing is asked beyond the page he went to');
  await sleep(3000); // 提示条的定时器到点了
  assert.deepEqual(problems, [], 'no page error from the note’s timer');

  // ⑦ 页面回来得比下一帧还快：进度条跟着旧 DOM 没了，晚到的那一帧不能出错。
  //    也不靠时间巧合：让每一帧都晚 2.5 秒到，换页一定在这一帧之前
  await page.evaluate(() => { const real = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = (cb) => real(() => setTimeout(cb, 2500)); });
  mark();
  await page.evaluate(() => { document.querySelector('a[href="/projects"]').setAttribute('data-old-dom', '1'); });
  await page.click('a[href="/projects"]');
  const fastPage = await idle((v) => v.path === '/projects' && v.rows >= 3 && !v.oldDom, 30000);
  assert.ok(fastPage && !fastPage.busyAttr, 'the page came back and he is not busy any more' + stack.tail());
  assert.deepEqual(asks, ['page'], 'one request');
  await sleep(3000); // 晚到的那一帧到了
  assert.deepEqual(problems, [], 'no page error from the late frame');

  assert.deepEqual(problems, [], 'no page errors');
});
