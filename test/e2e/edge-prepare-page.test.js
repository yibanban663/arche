'use strict';
// 落页备真页（RBI_PREPARE_PAGE，缺省关；docs/EDGE.md“落页备真页”）。前两条不启动浏览器：直接发请求；第三条是真浏览器。
//   ① 缺省关着：文档里没有叫页面自己要的那一行；带着 prepare 来的请求 404，什么也不收
//   ② 开着：他留在这一页上的那一页已经不在了（和落在照样子填的页上一样：边缘手里没有他的真页）。带着 prepare 来 → 204，边缘替他收了一页、留着；
//      他接着点一下：接着用那一页，不重新打开。同一条路径再要：204、不重收；别人的是别人的一页；没登录 401；清单外的 404
//   ③ 真浏览器：他开一页，隔一小会儿固定脚本自己去要了（只要一回）；他接着点一下，接着用留着的那一页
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
const prepare = (stack, cookie, path) => stack.req('POST', '/rbi/page', { cookie, body: { path, prepare: true } });

test('off (the default): the document does not tell the page to ask for a page of its own, and a request that asks anyway is refused and collects nothing', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ morph: true });
  t.after(() => stack.stop());
  stack.origin.st.chain = true;
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  assert.doesNotMatch(first.text, /rbi-prepare/, 'the document does not tell the page to ask');
  const before = (await stack.admin('GET', '/rbi/admin/state')).json.stats.renders;
  const one = await prepare(stack, who.cookie, '/projects');
  assert.equal(one.status, 404, 'not offered: nothing is done' + stack.tail());
  const s = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.equal(s.renders, before, 'no page was collected for it');
  assert.equal((s.captured || {}).prepare || 0, 0, 'nothing was prepared');
});

test('on: asked from the page he is on, the edge gets a page of his own and keeps it — his next click is done on it, nothing is opened again; a second ask on the same path collects nothing; it is his own; not logged in 401; not offered 404', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ preparePage: true, morph: true, keepMs: 1200 }); // 留着的那一页 1.2 秒就到期（整套环境里调短了）：头一步之后等它到期，就像落在一页照样子填的页上——手里没有他的真页
  t.after(() => stack.stop());
  stack.origin.st.chain = true;
  const who = await stack.login('admin2');
  const first = await stack.req('GET', '/projects', { cookie: who.cookie });
  assert.equal(first.status, 200, 'he opens the list' + stack.tail());
  assert.match(first.text, /<meta name="rbi-prepare" content="1">/, 'the document tells the page it may ask for a page of its own');
  const s1 = where(first.text).step1;
  assert.ok(s1, 'the first step is on the page' + stack.tail());
  const counted = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  await sleep(1500); // 他留着的那一页到期了
  assert.equal(stack.engineStats().kept, 0, 'nothing of his is kept now');
  const renders = (await counted()).renders;

  const one = await prepare(stack, who.cookie, '/projects');
  assert.equal(one.status, 204, 'done, and nothing to hand over' + stack.tail());
  assert.equal(one.text, '', 'an empty answer');
  assert.ok(await until(async () => stack.engineStats().kept === 1, 15000, 50), 'and it is kept for him'); // 留页是放手之后在收 DOM 的服务那边做的：稍等一会儿
  let s = await counted();
  assert.equal(s.renders, renders + 1, 'one page was collected for it');
  assert.deepEqual([s.prepared, s.preparedSkip, s.preparedNo, s.preparedFail], [1, 0, 0, 0]);
  assert.equal((s.captured || {}).prepare, 1, 'counted as a capture of its own kind');

  const clicked = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base: '/projects', actions: [click(s1)] } });
  assert.equal(clicked.status, 200, stack.tail());
  assert.equal(clicked.json && clicked.json.ok, true, String(clicked.json && clicked.json.msg));
  assert.match(clicked.json.html, /id="step2"/, 'his click was done');
  s = await counted();
  assert.deepEqual([s.againIn, s.againFresh], [1, 0], 'done on the page that was got ready for him: nothing was opened again from the start');

  const again = await prepare(stack, who.cookie, '/projects'); // 刚才那一下收页自己也留了页：不用再收
  assert.equal(again.status, 204, stack.tail());
  s = await counted();
  assert.deepEqual([s.prepared, s.preparedSkip], [1, 1], 'the page he kept is on this path: nothing was collected again');

  const other = await stack.login('admin3');
  const hers = await prepare(stack, other.cookie, '/projects');
  assert.equal(hers.status, 204, 'her own ask is her own page' + stack.tail());
  s = await counted();
  assert.equal(s.prepared, 2);

  const nobody = await prepare(stack, '', '/projects');
  assert.equal(nobody.status, 401, 'not logged in');
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200); // 侦察的时候哪一页都给（和要页、交操作一样）；学完了看清单
  const nowhere = await prepare(stack, who.cookie, '/no-such-page');
  assert.equal(nowhere.status, 404, 'not in the manifest' + stack.tail());
  s = await counted();
  assert.equal(s.preparedNo, 1);
});

// 学出清单、关掉侦察、等样子有了、等按人留下的那几份过期（见 edge-prefetch-eager.test.js）。step = 也学一下页内的那一步：它带出来的数据请求要记进清单，学完了才照转
async function ready(stack, pages, step) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of pages) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
    if (step) {
      const s1 = where(r.json.html).step1;
      assert.ok(s1, 'the first step is on the page');
      const c = await stack.req('POST', '/rbi/act', { cookie: first.cookie, body: { base: p, actions: [click(s1)] } });
      assert.equal(c.json && c.json.ok, true, 'learn the step: ' + (c.json && c.json.msg) + stack.tail());
      assert.match(c.json.html, /id="step2"/, 'the step was done while learning: the call it makes is in the manifest now');
    }
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of pages) assert.ok(await until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === p.split('?')[0]); return x && !x.failed; }, 180000), 'the shape for ' + p + stack.tail());
  await sleep(5500);
}

test('in a real browser: he lands on a page filled from the shape — the edge has no page of his own there; a moment after the page came the fixed script asks for one — once — and his next click is done on the page kept for him', { timeout: 900000 }, async (t) => {
  const stack = await startStack({ preparePage: true, morph: true, keepMs: 6000 }); // 学清单时留着的页 6 秒到期；替他备的那一页也留 6 秒（他接着就点）
  t.after(() => stack.stop());
  stack.origin.st.chain = true;
  await ready(stack, ['/projects'], true);
  assert.ok(await until(async () => stack.engineStats().kept === 0, 15000, 50), 'the pages kept while learning have expired');
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin1');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [], asks = [];
  let tLoad = 0;
  const isAsk = (q) => { if (q.method() !== 'POST' || new URL(q.url()).pathname !== '/rbi/page') return false; try { return JSON.parse(q.postData() || '{}').prepare === true; } catch (e) { return false; } }; // q：请求（应答事件里给的是应答，取它的请求）
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  page.on('request', (r) => { if (isAsk(r)) asks.push({ at: Date.now() - tLoad, done: null, status: null }); });
  page.on('response', (r) => { if (isAsk(r.request())) { const a = asks[asks.length - 1]; if (a) { a.done = Date.now() - tLoad; a.status = r.status(); } } });
  const acts = []; // 他交的操作：边缘怎么答的（只有状态和标记）
  page.on('response', (r) => { if (new URL(r.url()).pathname !== '/rbi/act') return; const at = Date.now() - tLoad; r.text().then((x) => { let j = null; try { j = JSON.parse(x); } catch (e) {} acts.push({ at, status: r.status(), ok: j ? j.ok : null, drop: j ? j.drop : undefined, early: j ? j.early : undefined, bytes: x.length, msg: j && j.msg ? String(j.msg).slice(0, 40) : undefined }); }, () => acts.push({ at, status: r.status() })); });
  const view = () => page.evaluate(() => {
    const dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { rows: document.querySelectorAll('tbody tr').length, two: !!document.getElementById('step2'), busy: !!(dbg && dbg.busy), prepared: dbg ? dbg.prepared : null, told: !!document.querySelector('meta[name="rbi-prepare"]'), real: !!document.querySelector('meta[name="rbi-real"]'), skel: dbg ? dbg.skel : null };
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 50);
  tLoad = Date.now();
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const landed = await idle((v) => v.rows === 3);
  assert.ok(landed, 'he opens the list' + stack.tail());
  assert.equal(landed.told, true, 'the document tells the page it may ask for a page of its own');
  assert.equal(landed.real, false, 'this document was filled from the shape, not collected for him');
  assert.equal(stack.engineStats().kept, 0, 'the edge has no page of his own yet');
  const asked = await until(() => asks.length && asks[0].done !== null ? asks[0] : null, 60000, 50);
  assert.ok(asked, 'the fixed script asked for a page of his own, and it was answered' + stack.tail());
  assert.equal(asked.status, 204, 'answered with nothing to hand over');
  assert.ok(asked.at >= 350, 'not at once: a moment after the page came (' + asked.at + ' ms after the open)');
  assert.ok(await until(async () => stack.engineStats().kept === 1, 15000, 50), 'and now a page of his own is kept for him');
  await sleep(1500);
  assert.equal(asks.length, 1, 'asked once, not again and again');
  assert.equal((await view()).prepared, 1);
  const base = (await stack.admin('GET', '/rbi/admin/state')).json.stats; // 学清单那一步自己也数过一回“接着用”：下面看添了几回

  await page.click('#step1');
  const done = await idle((v) => v.two);
  assert.ok(done, 'the second step came: his click was done | acts=' + JSON.stringify(acts) + ' problems=' + JSON.stringify(problems) + stack.tail());
  const s = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.deepEqual([s.againIn - base.againIn, s.againFresh - base.againFresh], [1, 0], 'the click was done on the page kept for him: nothing was opened again from the start');
  assert.deepEqual([s.prepared + s.preparedSkip, asks.length], [1, 1], 'one ask, one page got ready or already there');
  assert.deepEqual(problems, [], 'no page errors');
});
