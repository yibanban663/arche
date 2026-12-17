'use strict';
// 样式只走一趟（RBI_CSS_ONCE，缺省关；见 docs/EDGE.md“样式只走一趟”）。
//   页内换上来的整份答复，样式正文只在他手上还没有的时候带：固定脚本每次请求带着手上样式的记号（cssh），边缘照它决定带不带正文。
//   合成站点：GO 开着（startStack({ go: true, goLearn: true })），样式表是同一份；origin.st.shellCss 换成另一个样式表文件名、origin.st.cssPad 让它后面多垫几条没用的规矩（.pad0 …，样式就换了）。
//   ① 关着（缺省）：文档里没有那两行，页内要来的整份都带着样式正文、没有记号，带着记号来要也一样；计数里没有 cssOnce
//   ② 开着：整页打开的文档里带着记号；带着它去要样式一样的另一页（请求体里带、问号里带都一样）：答复里没有样式正文、带着记号，其余和带着正文的那一份一字不差；
//      不带记号、带着别的记号来要：照旧带着正文
//   ③ 开着：源站的样式换了：带着旧记号来要换了以后新收的那一页：答复带着新的正文和新的记号
//   ④ 真浏览器、开着（预取不等鼠标、按人收的页也备）：预取来的那一页没带样式正文，换上去样式还在（算出来的样式对得上、样式元素没动过）；
//      源站样式换了、他去过一页新的以后，手上的样式是新的：预取来的那一页（旧样式的时候取的）放不上去，照常再要一回，要来的带着样式；
//      之后再换上去的那一页样式和手上的一样：又不带正文
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');
const tagOf = (css) => crypto.createHash('sha1').update(String(css)).digest('hex').slice(0, 16); // 样式正文的记号：和 edge/lib/cssonce.js 同一个算法（这里自己算：这个文件不靠那个模块才起得来，旧代码上也跑得起、逐条看红绿）

const ON = { go: true, goLearn: true };
const metas = (html) => ({ on: /<meta name="rbi-css-once" content="1">/.test(html), tag: (/<meta name="rbi-css" content="([0-9a-f]{16})">/.exec(String(html)) || [])[1] || null });
const without = (o) => { const c = Object.assign({}, o); delete c.css; delete c.cssh; return JSON.stringify(c); }; // 两份答复比“除了样式正文和记号以外一不一样”

async function open(t, opts) {
  const stack = await startStack(Object.assign({}, ON, opts || {}));
  t.after(() => stack.stop());
  const who = await stack.login('admin2');
  const doc = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(doc.status, 200, stack.tail());
  return { stack, who, doc };
}

test('off (the default): the document has neither line; every whole page asked for in the page carries its style text and no tag — asked with a tag or not', { timeout: 300000 }, async (t) => {
  const p = await open(t);
  assert.deepEqual([metas(p.doc.text).on, metas(p.doc.text).tag], [false, null], 'the document has neither line');
  const a = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/admin' } });
  assert.ok(a.status === 200 && a.json && a.json.ok === true, String(a.json && a.json.msg) + p.stack.tail());
  assert.equal(typeof a.json.css, 'string', 'the whole page came with its style text');
  assert.equal('cssh' in a.json, false, 'no tag while the switch is off');
  const b = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/admin', cssh: tagOf(a.json.css) } });
  assert.ok(b.status === 200 && b.json && b.json.ok === true, String(b.json && b.json.msg) + p.stack.tail());
  assert.equal(typeof b.json.css, 'string', 'he asked with the tag: still the style text (the switch is off)');
  assert.equal('cssh' in b.json, false);
  assert.equal((await p.stack.admin('GET', '/rbi/admin/state')).json.stats.cssOnce, undefined, 'nothing was counted');
});

test('on: the document carries the tag; asking for another page with it (in the body or in the query) → no style text, the tag, everything else the same as the copy that carries the text', { timeout: 300000 }, async (t) => {
  const p = await open(t, { cssOnce: true });
  const m = metas(p.doc.text);
  assert.ok(m.on && /^[0-9a-f]{16}$/.test(m.tag || ''), 'the document says the switch is on and carries the tag' + p.stack.tail());
  const full = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/admin' } }); // 没带记号
  assert.ok(full.status === 200 && full.json && full.json.ok === true, String(full.json && full.json.msg) + p.stack.tail());
  assert.equal(typeof full.json.css, 'string', 'not asked: the style text is there');
  assert.equal(full.json.cssh, m.tag, 'this page has the same style as the document: the same tag');
  const asked = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/admin', cssh: m.tag } });
  assert.ok(asked.status === 200 && asked.json && asked.json.ok === true, String(asked.json && asked.json.msg) + p.stack.tail());
  assert.equal('css' in asked.json, false, 'asked with the tag: no style text');
  assert.equal(asked.json.cssh, m.tag);
  assert.equal(without(asked.json), without(full.json), 'apart from the style text and the tag the two answers are the same');
  const q = await p.stack.req('GET', '/rbi/page?path=%2Fadmin&cssh=' + m.tag, { cookie: p.who.cookie });
  assert.ok(q.status === 200 && q.json && q.json.ok === true, String(q.json && q.json.msg) + p.stack.tail());
  assert.equal('css' in q.json, false, 'the tag in the query counts too');
  assert.equal(q.json.cssh, m.tag);
  const other = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/admin', cssh: '0000000000000000' } });
  assert.equal(typeof other.json.css, 'string', 'asked with another tag: the style text is there');
  assert.equal(other.json.cssh, m.tag);
  assert.equal((await p.stack.admin('GET', '/rbi/admin/state')).json.stats.cssOnce, 2, 'two answers went out without the style text');
});

test('on: the origin changed its style — asking with the old tag for a page collected after the change gives the new text and the new tag', { timeout: 300000 }, async (t) => {
  const p = await open(t, { cssOnce: true });
  const m = metas(p.doc.text);
  assert.ok(m.tag, 'the document carries the tag' + p.stack.tail());
  p.stack.origin.st.shellCss = 'app-2222'; p.stack.origin.st.cssPad = 9; // 源站的样式换了（另一个样式表文件，后面垫 9 条）
  const r = await p.stack.req('POST', '/rbi/page', { cookie: p.who.cookie, body: { path: '/jobs', cssh: m.tag } });
  assert.ok(r.status === 200 && r.json && r.json.ok === true, String(r.json && r.json.msg) + p.stack.tail());
  assert.equal(typeof r.json.css, 'string', 'the style text is there: he does not have this one');
  assert.ok(/\.pad8\{margin:0\}/.test(r.json.css), 'and it is the new one');
  assert.notEqual(r.json.cssh, m.tag);
  assert.equal(r.json.cssh, tagOf(r.json.css));
});

test('in a real browser, on: a page asked for in the page keeps the styles he has; a warmed page taken after the style changed is not used; a new style is installed when the origin changes it', { timeout: 600000 }, async (t) => {
  const stack = await startStack(Object.assign({}, ON, { cssOnce: true, prefetch: true, prefetchEager: true, prefetchCapture: true }));
  t.after(() => stack.stop());
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [], asks = [], answers = []; // asks：页内要页的每一回（路径、带没带记号、是不是预取）；answers：每一份答复（路径、样式正文多长、记号）——只有这些
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  const of = (rq) => { try { const u = new URL(rq.url()); if (u.pathname !== '/rbi/page') return null; let body = null; try { body = JSON.parse(rq.postData() || 'null'); } catch (e) {} return { path: u.searchParams.get('path') || (body && body.path) || '', asked: u.searchParams.get('cssh') || (body && body.cssh) || '', warm: !!(body && body.warm === true), follow: !!(body && typeof body.follow === 'string') || u.searchParams.has('follow') }; } catch (e) { return null; } };
  page.on('request', (rq) => { const a = of(rq); if (a) asks.push(a); });
  page.on('response', (rs) => { const a = of(rs.request()); if (!a || a.follow) return; rs.text().then((x) => { let j = null; try { j = JSON.parse(x); } catch (e) {} if (!j || typeof j.html !== 'string') return; answers.push({ path: a.path, warm: a.warm, css: typeof j.css === 'string' ? j.css.length : -1, cssh: j.cssh || '' }); }).catch(() => {}); });
  const view = () => page.evaluate(() => {
    const dbg = window.__rbiDebug ? window.__rbiDebug() : null, nav = document.querySelector('nav'), st = Array.from(document.querySelectorAll('style[data-rbi]'));
    let pads = 0; for (const s of Array.from(document.styleSheets)) { try { for (const r of Array.from(s.cssRules)) if (/^\.pad/.test(r.selectorText)) pads++; } catch (e) {} }
    return { busy: !!(dbg && dbg.busy), css: dbg ? dbg.css : -1, here: location.pathname, els: document.querySelectorAll('*').length, styles: st.length, styleLen: st.map((s) => s.textContent.length).join(','), pads: pads, nav: nav ? getComputedStyle(nav).display + '/' + getComputedStyle(nav).gap : '' };
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const home = await idle((v) => v.els > 20 && v.nav === 'flex/16px');
  assert.ok(home, 'he opens the list with its styles' + JSON.stringify(await view().catch(() => null)) + stack.tail());
  assert.equal(home.css, 1, 'the script knows the tag of the styles it started with');
  assert.ok(home.pads === 0, 'the original style has no padding rules');
  assert.ok(await until(() => answers.some((a) => a.warm && a.path === '/admin'), 90000, 100), 'the admin page was warmed for him' + stack.tail());
  const warmAdmin = answers.filter((a) => a.warm && a.path === '/admin');
  assert.ok(warmAdmin.every((a) => a.css === -1 && a.cssh), 'the warmed page came without the style text, with the tag' + JSON.stringify(warmAdmin));
  stack.origin.st.shellCss = 'app-2222'; stack.origin.st.cssPad = 9; // 源站的样式换了（另一个样式表文件，后面垫 9 条）
  await page.evaluate(() => { const a = document.createElement('a'); a.href = '/jobs'; a.id = 'tolink'; a.textContent = 'Jobs'; document.querySelector('nav').appendChild(a); }); // 导航上多一项通到另一页（点和真链接一样）
  const before = asks.length;
  await page.click('#tolink');
  const jobs = await idle((v) => v.here === '/jobs');
  assert.ok(jobs, 'he is on the other page' + JSON.stringify(await view().catch(() => null)) + stack.tail());
  assert.ok(jobs.pads === 9 && jobs.nav === 'flex/16px', 'the new style is installed there (the padding rules are there, the nav looks the same)' + JSON.stringify(jobs));
  assert.equal(jobs.css, 1);
  const fresh = answers.filter((a) => !a.warm && a.path === '/jobs');
  assert.ok(fresh.length === 1 && fresh[0].css > 0, 'that page came with its style text' + JSON.stringify(fresh));
  const asksJobs = asks.slice(before).filter((a) => a.path === '/jobs' && !a.warm);
  assert.ok(asksJobs.length >= 1 && asksJobs[0].asked === warmAdmin[0].cssh, 'he asked with the tag he had');
  // 回到管理那一页：预取来的那一份是旧样式的时候取的（没带正文），手上的样式已经换了——放不上去，照常再要一回
  const nAdmin = asks.filter((a) => !a.warm && a.path === '/admin').length;
  await page.click('nav a[href="/admin"]');
  const admin = await idle((v) => v.here === '/admin');
  assert.ok(admin, 'he is on the admin page' + JSON.stringify(await view().catch(() => null)) + stack.tail());
  const askedAdmin = asks.filter((a) => !a.warm && a.path === '/admin');
  assert.equal(askedAdmin.length, nAdmin + 1, 'the warmed page was not used: the page was asked for again' + JSON.stringify(asks));
  assert.equal(askedAdmin[askedAdmin.length - 1].asked, fresh[0].cssh, 'asked with the tag he holds now');
  const gotAdmin = answers.filter((a) => !a.warm && a.path === '/admin');
  assert.ok(gotAdmin.length >= 1 && gotAdmin[gotAdmin.length - 1].css > 0, 'it came with its style text (another style than he had)' + JSON.stringify(gotAdmin));
  assert.ok(admin.pads === 0 && admin.nav === 'flex/16px', 'that page has the original style: installed' + JSON.stringify(admin));
  // 这一下他手上的样式和预取来的项目页一样了：换上去不带正文的那一份，样式元素一个没动
  assert.ok(await until(() => answers.filter((a) => a.warm && a.path === '/projects').length >= 1, 90000, 100), 'the projects page was warmed for him' + stack.tail());
  const nHome = asks.filter((a) => !a.warm && a.path === '/projects').length;
  await sleep(300);
  await page.click('nav a[href="/projects"]');
  const back = await idle((v) => v.here === '/projects');
  assert.ok(back, 'he is back on the list' + stack.tail());
  assert.equal(asks.filter((a) => !a.warm && a.path === '/projects').length, nHome, 'that page was warmed and still fits: nothing was asked');
  assert.ok(back.nav === 'flex/16px' && back.pads === 0 && back.styleLen === admin.styleLen, 'the styles are the ones he already had' + JSON.stringify({ back: back.styleLen, admin: admin.styleLen }));
  assert.deepEqual(problems, [], 'nothing went wrong on his page');
});
