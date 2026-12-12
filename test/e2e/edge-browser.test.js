'use strict';
// 整体验收的补充：真实浏览器里跑固定脚本（public/rbi.js）。前面几份是直接调边缘的接口，这里让浏览器真的去点、去输。
// 填好的页面上，固定脚本靠元素编号认“这个元素能点、能输入”，所以填好的文档带着边缘自己编的号。
// 环境：合成源站 + 收 DOM 的引擎 + 边缘进程 + 一个访客用的 Chrome，都在本机回环上。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep, pathOfId } = require('../support/stack');
const isFixed = (path) => /^\/rbi(?:-[0-9a-f]{12})?\.js$/.test(String(path || '')); // 边缘自己那一份固定脚本（文档里写的是带编号的地址）
const onlyFixed = (list) => Array.isArray(list) && list.length === 1 && isFixed(list[0]);
const fromCache = (r) => { try { return !!r.fromCache(); } catch (e) { return false; } };

test('in a real browser: a filled page is interactive (links, buttons, typing all go through the edge) and carries the edge’s own element ids', { timeout: 900000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const st = stack.origin.st;
  st.icon = true; // 项目页上多一个带内嵌图标的按钮（第 ⑨ 步用）
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const problems = [];
  const T0 = Date.now();
  const step = (name) => console.log('[browser test +' + (Date.now() - T0) + 'ms] ' + name);
  const timed = (p, ms) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('no answer from the page in ' + ms + 'ms')), ms))]); // 读页面状态加超时
  step('stack up');
  const fixedLoads = [], faviconLoads = []; // 固定脚本从边缘拿了几次（谁、状态码、缓存头）；图标问了几次
  const openAs = async (who, label) => {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
    page.on('response', async (r) => { // 文档里不许有脚本标签；只许有一份固定脚本
      const ct = String(r.headers()['content-type'] || '');
      if (!/json|html/.test(ct)) return;
      try { const text = await r.text(); if (/<script[\s>]/i.test(text.replace(/<script src="\/rbi(?:-[0-9a-f]{12})?\.js"[^>]*><\/script>/, ''))) problems.push('script tag in ' + new URL(r.url()).pathname); } catch (e) {}
    });
    page.on('response', (r) => {
      const path = new URL(r.url()).pathname;
      const kept = fromCache(r); // 浏览器从自己缓存里拿到的也会报一次应答（200）：这不算从边缘拿
      if (isFixed(path)) fixedLoads.push({ who: label, status: r.status(), cache: String(r.headers()['cache-control'] || ''), kept });
      if (path === '/favicon.ico' && !kept) faviconLoads.push(label);
    });
    const sid = /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1];
    await page.setCookie({ name: 'rbi_sid', value: sid, domain: '127.0.0.1', path: '/' });
    return { ctx, page };
  };
  const view = (page) => timed(page.evaluate(() => {
    const trs = [...document.querySelectorAll('tbody tr')];
    const ids = [...document.querySelectorAll('[data-xy-id]')];
    return { path: location.pathname, rows: trs.length, shown: trs.filter((tr) => !tr.hidden).length, first: trs[0] ? trs[0].cells[0].textContent : '',
      ids: ids.length, own: ids.filter((e) => /^r[0-9]+$/.test(e.getAttribute('data-xy-id'))).length, engine: ids.filter((e) => /^[0-9]+$/.test(e.getAttribute('data-xy-id'))).length,
      scripts: [...document.scripts].map((s) => s.getAttribute('src') || '(inline)'), value: (document.querySelector('#q') || {}).value, dbg: window.__rbiDebug ? window.__rbiDebug() : null,
      clockMs: (() => { const e = document.querySelector('[data-rbi-clock]'); if (!e) return null; const t = Date.parse(String(e.textContent).replace(' ', 'T')); return isNaN(t) ? -2 : Math.round(Date.now() - t); })(), // 侧栏时钟：null = 页面上没有这个标记，-2 = 读不出时间，别的 = 跟访客自己的时间差多少毫秒
      live: (() => { // 从服务器时间起走的时钟（照数据填的，标了 data-rbi-live）：时区是哪个、写法、跟“那个时区里的现在”差多少毫秒（-2 = 读不出）
        const e = document.querySelector('[data-rbi-live]'); if (!e) return null;
        const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(e.textContent || '').trim()), name = e.getAttribute('data-rbi-tz');
        if (!m) return { text: String(e.textContent), tz: name, fmt: e.getAttribute('data-rbi-live'), diffMs: -2 };
        const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        let ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(), f = null;
        if (name) { try { f = new Intl.DateTimeFormat('en-US', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (x) { f = null; } }
        if (f) { const o = {}; f.formatToParts(new Date(guess)).forEach((p) => { o[p.type] = p.value; }); ms = guess - (Date.UTC(+o.year, +o.month - 1, +o.day, (+o.hour) % 24, +o.minute, +o.second) - guess); }
        return { text: String(e.textContent), tz: name, fmt: e.getAttribute('data-rbi-live'), diffMs: Math.round(Date.now() - ms) };
      })() };
  }), 15000);
  const settled = (page, pred, ms) => until(async () => { const v = await view(page).catch(() => null); return v && pred(v) ? v : null; }, ms || 60000, 100);
  const idle = (v) => v.dbg && !v.dbg.busy;
  // 样式是不是真的套上了：引擎对同源的样式表只给一句 @import，正文是边缘去源站取来放进文档的。看浏览器算出来的，不看文字
  const styled = (page) => timed(page.evaluate(() => ({ nav: getComputedStyle(document.querySelector('.nav')).display, margin: getComputedStyle(document.body).marginTop,
    rules: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length; } catch (e) { return n; } }, 0), links: document.querySelectorAll('link').length })), 15000);
  const isStyled = (c) => c.nav === 'flex' && c.margin === '16px' && c.rules > 0 && c.links === 0;

  t.after(() => { step('stopping the stack'); });
  // ① 第一个来的人：照常为他收一页（带引擎的编号）。顺手抠出样子
  const a = await openAs(await stack.login('admin1'), 'a');
  step('1: first visitor opens /projects');
  await a.page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const docs = []; // 第一个人整页打开时边缘给的应答（状态码）
  a.page.on('response', (r) => { if (r.request().isNavigationRequest() && r.request().frame() === a.page.mainFrame()) docs.push(r.status()); });
  const first = await settled(a.page, (v) => v.path === '/projects' && v.rows === 3 && idle(v));
  assert.ok(first, 'the first visitor gets a page collected for him' + stack.tail() + '\n--- his page (counts only) ---\n' + JSON.stringify({ docs, view: await view(a.page).catch((e) => ({ error: String(e && e.message || e).slice(0, 80) })) }));
  assert.ok(first.engine > 0 && first.own === 0, 'collected by the engine: engine ids');
  assert.equal(first.live, null, 'a page collected by the engine carries no such marker');
  assert.ok(onlyFixed(first.scripts), 'the only script is the fixed one (named by its content number): ' + JSON.stringify(first.scripts));
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/projects'); return x && !x.failed; }, 180000), 'shape for /projects' + stack.tail());
  const firstCss = await styled(a.page);
  assert.ok(isStyled(firstCss), 'the stylesheet applies on the page collected for him (the edge fetched the text the engine did not send): ' + JSON.stringify(firstCss));

  step('1 done');
  // ② 另一个账号直接打开：填的（边缘自己的编号），只有他自己的行
  const b = await openAs(await stack.login('admin2'), 'b');
  step('2: second account opens /projects');
  await b.page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const filled = await settled(b.page, (v) => v.path === '/projects' && v.rows === 3 && idle(v));
  assert.ok(filled, stack.tail());
  assert.ok(filled.own > 0 && filled.engine === 0 && filled.ids === filled.own, 'a filled page: every element has the edge’s own id, none of the engine');
  assert.ok(filled.first === 'Bravo', 'his own rows');
  assert.ok(filled.clockMs !== null && Math.abs(filled.clockMs) < 3000, 'the clock on the filled page ticks on the visitor’s own time (diff ' + filled.clockMs + 'ms)');
  assert.ok(filled.live && filled.live.tz === 'America/New_York' && filled.live.fmt === 'YYYY-MM-DD HH:mm:ss', 'the server-time clock is written in his own zone setting: ' + JSON.stringify(filled.live));
  assert.ok(Math.abs(filled.live.diffMs) < 5000, 'and shows about now (diff ' + filled.live.diffMs + 'ms)');
  // 它自己会走：等文字变了为止（浏览器对不在前台的页面会压低定时器的频率，所以不给死 1.3 秒，只给一个上限）
  const ticking = await until(async () => { const v = await view(b.page).catch(() => null); return v && v.live && v.live.text !== filled.live.text && Math.abs(v.live.diffMs) < 5000 ? v : null; }, 20000, 200);
  assert.ok(ticking, 'it ticks (the text did not change in 20 seconds): ' + JSON.stringify(filled.live) + stack.tail());
  assert.ok(onlyFixed(filled.scripts), JSON.stringify(filled.scripts));
  const filledCss = await styled(b.page);
  assert.ok(isStyled(filledCss), 'on the filled page too (the text is in the shape): ' + JSON.stringify(filledCss));
  const renders0 = (await whole()).stats.renders, hits0 = st.hits['/api/projects?offset=0&limit=3'] || 0;

  step('2 done');
  // ③ 在填好的页面上输字：停顿之后交给边缘，后面照他的输入重放，回来的页面上行被筛过
  await b.page.click('#q');
  await b.page.type('#q', 'an');
  const typed = await settled(b.page, (v) => idle(v) && v.value === 'an' && v.shown < v.rows, 60000);
  assert.ok(typed, 'typing on a filled page reaches the edge' + stack.tail());
  assert.equal(typed.shown, 1, 'rows filtered by what he typed (Banner among his three: Bravo, Banner, Birch)');
  await b.page.click('#q');
  await b.page.keyboard.down('Control'); await b.page.keyboard.press('KeyA'); await b.page.keyboard.up('Control');
  await b.page.keyboard.press('Backspace');
  const cleared = await settled(b.page, (v) => idle(v) && v.value === '' && v.shown === v.rows, 60000);
  assert.ok(cleared, stack.tail());

  step('3 done');
  // ④ 在填好的页面上点按钮：先拿他真实的页面对骨架，一样才重放。“Load more”之后多出来的两行是他自己的
  await sleep(5500); // 让按人留的那一份过期：这次点按一定要走后面
  const r1 = (await whole()).stats.renders;
  await b.page.click('#more');
  const more = await settled(b.page, (v) => idle(v) && v.rows === 4, 60000);
  assert.ok(more, 'the click on a filled page reaches the edge and is replayed' + stack.tail());
  assert.ok(more.first === 'Bravo' && (more.engine > 0), 'the page after the click is collected for him');
  assert.ok((st.hits['/api/projects?offset=3&limit=2'] || 0) >= 1, 'the click reached the origin page');
  assert.ok((await whole()).stats.renders > r1, 'a collection happened for the click');

  step('4 done');
  // ⑤ 点导航链接去另一页，再回来：回来的还是填的
  await b.page.click('a[href="/admin"]');
  const adm = await settled(b.page, (v) => v.path === '/admin' && idle(v) && v.rows === 0);
  assert.ok(adm, stack.tail());
  await b.page.click('a[href="/projects"]');
  const back = await settled(b.page, (v) => v.path === '/projects' && v.rows === 3 && idle(v) && v.own > 0, 60000);
  assert.ok(back && back.first === 'Bravo' && back.engine === 0, 'back on a filled page' + stack.tail());
  assert.ok(back.clockMs !== null && Math.abs(back.clockMs) < 3000, 'the clock again after coming back');

  step('5 done');
  // ⑥ 多来几个人：样子有了，访客触发的收页次数不跟着涨（后台为抠样子收的那几次给访客让路、晚一点才发生：把它减掉再数）
  const mine = (s) => s.stats.renders - s.stats.bgRenders;
  const renders1 = mine(await whole());
  const who3 = await stack.login('admin3');
  const c = await openAs(who3, 'c');
  await c.page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const third = await settled(c.page, (v) => v.path === '/projects' && v.rows === 3 && idle(v));
  assert.ok(third && third.first === 'Charlie' && third.engine === 0, stack.tail());
  assert.equal(mine(await whole()), renders1, 'no collection for the third person' + stack.tail());
  assert.ok(renders1 >= renders0, 'sanity');
  step('6 done');
  // ⑨ 点在按钮里的内嵌图标上：图形元素在后面那一页上没有 click()，交给边缘的应当是它外面那个按钮
  //   （真实浏览器里这一下就是冒泡到按钮上的）。这里用真实鼠标点在图标上
  step('9: a click on an inline icon inside a button');
  await sleep(5500); // 让按人留的那一份过期：这次点按一定要走后面
  const icon = await c.page.$('#moreicon svg circle');
  assert.ok(icon, 'the button with an inline icon is on the page');
  const box = await icon.boundingBox();
  const want9 = pathOfId((await stack.req('POST', '/rbi/page', { cookie: who3.cookie, body: { path: '/projects' } })).json.html, 'moreicon');
  const answer9 = c.page.waitForResponse((r) => r.url().includes('/rbi/act'), { timeout: 60000 });
  await c.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const res9 = await answer9;
  const iconed = await settled(c.page, (v) => idle(v) && v.rows === 4, 60000);
  assert.ok(iconed && res9.status() === 200, 'the click on the icon reaches the edge and is replayed on the button' + stack.tail());
  const seen9 = await c.page.evaluate(() => ({ target: document.getElementById('root').getAttribute('data-icon-target'), sent: (window.__rbiDebug ? window.__rbiDebug().lastSent : []).slice() }));
  assert.equal(seen9.target, 'BUTTON', 'the source page saw the click on the button, not on the graphic: ' + JSON.stringify(seen9));
  assert.deepEqual(seen9.sent.filter((s) => s.indexOf('click:') === 0), ['click:' + want9 + ':-'], 'what was handed back is the button’s position (not the graphic’s own)'); // 记法是 种类:位置:长度，点按没有长度所以是 :-
  step('9 done');
  // ⑦ docs/twelve-hours.md 第 6 条：源站的 /dirty 页带着一整块不该发给访客的东西（侦察模式下每页都给）。真实浏览器里一条都不该到
  const dirtyView = (page) => timed(page.evaluate(() => {
    const els = [...document.querySelectorAll('*')];
    const attr = (re) => els.reduce((n, el) => n + [...el.attributes].filter((a) => !/^xmlns(:|$)/i.test(a.name) && re.test(a.name + '=' + a.value)).length, 0);
    const em = document.querySelector('.dirty em');
    return {
      path: location.pathname, scripts: [...document.scripts].map((s) => s.getAttribute('src') || '(inline)'),
      frames: document.querySelectorAll('iframe,frame,frameset,object,embed,applet,base,link').length, // 页面自己的 head 里只有边缘给的 meta、样式、那一份固定脚本
      events: attr(/^on/i), js: attr(/javascript\s*:/i), outside: attr(/=(?:\s*["']?(?:https?:)?\/\/|\/m\/[ox]\/)/i),
      outsideCss: [...document.querySelectorAll('style')].filter((s) => /url\(\s*['"]?(?:https?:)?\/\//i.test(s.textContent)).length,
      here: !!em && em.textContent === 'here', inSite: !!document.querySelector('.dirty a[href="/projects"]'),
      ran: [window.__dirtyScript, window.__dirtyClick, window.__dirtyErr, window.__dirtyP, window.__dirtySvg].filter((x) => x !== undefined).length,
      own: els.filter((e) => /^r[0-9]+$/.test(e.getAttribute('data-xy-id') || '')).length, engine: els.filter((e) => /^[0-9]+$/.test(e.getAttribute('data-xy-id') || '')).length,
      dbg: window.__rbiDebug ? window.__rbiDebug() : null,
    };
  }), 15000);
  const idleDirty = (v) => v.dbg && !v.dbg.busy;
  st.dirty = true;
  const d = await openAs(await stack.login('admin3'), 'd');
  await d.page.goto(stack.url + '/dirty', { waitUntil: 'load', timeout: 60000 });
  const dirtyPage = await until(async () => { const v = await dirtyView(d.page).catch(() => null); return v && v.path === '/dirty' && v.here && idleDirty(v) ? v : null; }, 60000);
  assert.ok(dirtyPage, 'the dirty page, collected for him' + stack.tail());
  assert.ok(onlyFixed(dirtyPage.scripts), 'only the fixed script: ' + JSON.stringify(dirtyPage.scripts));
  assert.ok(dirtyPage.engine > 0 && dirtyPage.here && dirtyPage.inSite, 'the page is his (engine ids) and the harmless parts of the block are there: ' + JSON.stringify(dirtyPage));
  assert.equal(dirtyPage.ran, 0, 'nothing of that block ran');
  assert.equal(dirtyPage.frames + dirtyPage.events + dirtyPage.js + dirtyPage.outside + dirtyPage.outsideCss, 0, 'frames, event attributes, javascript: links, off-site addresses, off-site style addresses: none of it reached the browser: ' + JSON.stringify(dirtyPage));
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/dirty'); return x && !x.failed; }, 180000), 'a shape for /dirty' + stack.tail());
  st.dirty = false;
  await sleep(5500);
  await b.page.goto(stack.url + '/dirty', { waitUntil: 'load', timeout: 60000 });
  const filledDirty = await until(async () => { const v = await dirtyView(b.page).catch(() => null); return v && v.path === '/dirty' && v.here && v.own > 0 && v.engine === 0 && idleDirty(v) ? v : null; }, 60000);
  assert.ok(filledDirty, 'the same page filled from the shape' + stack.tail());
  assert.ok(onlyFixed(filledDirty.scripts), JSON.stringify(filledDirty.scripts));
  // ⑧ 每次整页打开固定要发的请求：固定脚本按内容编号，浏览器第一次拿了就一直留着——这个人整页打开了两回
  //   （项目列表、dirty 页），从边缘只拿来一次；图标至多问一次
  const his = fixedLoads.filter((x) => x.who === 'b');
  assert.equal(his.filter((x) => !x.kept).length, 1, 'two full page opens, the fixed script fetched from the edge once: ' + JSON.stringify(fixedLoads));
  assert.ok(his[0] && his[0].status === 200 && !his[0].kept && /immutable/.test(his[0].cache), 'the first one came from the edge and was told to keep it: ' + JSON.stringify(his[0]));
  assert.ok(his[1] && his[1].kept, 'the second one came from the browser’s own cache: ' + JSON.stringify(his[1]));
  assert.ok(faviconLoads.filter((x) => x === 'b').length <= 1, 'the favicon is asked for at most once: ' + JSON.stringify(faviconLoads));
  step('8 done');
  assert.equal(filledDirty.ran, 0);
  assert.equal(filledDirty.frames + filledDirty.events + filledDirty.js + filledDirty.outside + filledDirty.outsideCss, 0, 'none of it in the filled page either: ' + JSON.stringify(filledDirty));
  step('7 done');
  assert.deepEqual(problems, [], 'no script tags, no page errors');
  await a.ctx.close(); await b.ctx.close(); await c.ctx.close(); await d.ctx.close();
});
