'use strict';
// 接着用留着的页时，先把这一页记到新的任务名下、再解冻（keptJobFirst，缺省关；docs/EDGE.md“一个人的页留着”）。
//   引擎这一层对着一个很小的合成源站（真浏览器），解冻以后让它重新被看见：
//   ① 缺省（旧行为，钉住）：先解冻、后记到新任务名下——解冻那一刻这一页还算在上一回的任务名下
//   ② 开着：解冻那一刻已经算在新的任务名下
//   ③ 真浏览器、开着：隔一会儿问一回数据的页留了一会儿再接着用，解冻那一下它问的算在新的任务名下——没有被拒的
//   经边缘那一层（真访客、合成站点的清单页 st.poll：隔一会儿问一回 /api/meta，边缘不转的那一回它在正文末尾添一行）：
//   ④ 开着：他走开一会儿再点，留着的页醒来时问的那一下转了、他手上没有多出来那一行，这一下在留着的页上重放
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createEngine } = require('../..');
const { startStack, findChrome, until, sleep } = require('../support/stack');
const quiet = { log() {} };
const OK = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":1}' };

// 一个很小的源站：一页静态页；一页隔 300 毫秒问一回 /api/poll 的页（答复不是 200 就在页面上添一个 p.refused）
async function miniOrigin() {
  const page = (body) => '<!doctype html><html><head><meta charset="utf-8"><title>Mini</title></head><body>' + body + '</body></html>';
  const poll = page('<div id="out"></div><script>(function () { var out = document.getElementById(\'out\'); setInterval(function () { fetch(\'/api/poll\').then(function (r) { if (r.status === 200) { out.setAttribute(\'data-ok\', String(Number(out.getAttribute(\'data-ok\') || 0) + 1)); return; } var p = document.createElement(\'p\'); p.className = \'refused\'; out.appendChild(p); }, function () { var p = document.createElement(\'p\'); p.className = \'refused\'; out.appendChild(p); }); }, 300); }());</script>');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (body) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
    if (u.pathname === '/page.html') return send(page('<p>page</p>'));
    if (u.pathname === '/poll.html') return send(poll);
    res.writeHead(404); res.end('');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(() => r())) };
}

// 开一页、等它静止、宿主放手说留（冻住）。宿主那边上一回的任务就完了（再拿它的任务号来问就不认了：边缘那边那一回已经不在，回的是空值）。
//   然后同一个人的下一次收页来了，带着新的任务。解冻那一下页面里排着的定时器就去问宿主：这里把那一刻这一页算在谁的任务名下记下来
async function keptThenTaken(t, extra) {
  const mini = await miniOrigin();
  t.after(() => mini.close());
  const chrome = await findChrome();
  const engine = createEngine(Object.assign({ originUrl: mini.url + '/', chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, logger: quiet, keepAliveMs: 10000, thawVisible: true }, extra || {}));
  t.after(() => engine.close());
  let over = false; // 上一回的任务完了没有
  const first = async () => (over ? null : OK), second = async () => OK;
  const a = await engine.open({ path: '/page.html', data: first, key: 'alice' });
  await a.goto();
  await a.settle();
  await a.keep();
  over = true;
  let handed = null;
  const thaw = a.thaw.bind(a);
  a.thaw = async () => { handed = a.job.data; return thaw(); }; // 解冻那一下：记下这一页此刻交给宿主的是哪一回的任务
  const b = await engine.open({ path: '/page.html', data: second, key: 'alice', again: true });
  assert.equal(b, a, 'the very page that was kept');
  assert.equal(b.reused, true, 'reused, not opened again');
  return { engine, a, b, first, second, handed: () => handed };
}

test('off (the default, as before): the page he kept is thawed first and handed to the new task afterwards — at the moment it wakes it still asks under the task that is over', { timeout: 300000 }, async (t) => {
  const r = await keptThenTaken(t);
  assert.equal(r.handed(), r.first, 'as before: thawed while still under the previous task');
  assert.equal(await r.b.keep(), true, 'and it can be kept again');
});

test('on: the page he kept is handed to the new task before it is thawed — what it asks the moment it wakes goes to the new task', { timeout: 300000 }, async (t) => {
  const r = await keptThenTaken(t, { keptJobFirst: true });
  assert.equal(r.handed(), r.second, 'handed over before it is thawed');
  assert.equal(await r.b.keep(), true, 'and it can be kept again');
});

test('in a real browser, on: a page that asks on a timer asks under the new task the moment it is thawed — nothing it asks is refused', { timeout: 300000 }, async (t) => {
  const mini = await miniOrigin();
  t.after(() => mini.close());
  const chrome = await findChrome();
  const engine = createEngine(Object.assign({ originUrl: mini.url + '/', chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, logger: quiet, keepAliveMs: 10000, thawVisible: true, keptJobFirst: true, quietMs: 100 }));
  t.after(() => engine.close());
  let over = false, asked = 0;
  const late = []; // 上一回的任务完了以后，还有没有拿它来问的
  const first = async () => { if (over) late.push(1); return over ? null : OK; };
  const second = async () => { asked++; return OK; };
  const a = await engine.open({ path: '/poll.html', data: first, key: 'alice' });
  await a.goto();
  await a.settle();
  await a.keep();
  over = true;
  await sleep(700); // 他走开了一会儿：页面里排着的那个定时器早就到点了
  const b = await engine.open({ path: '/poll.html', data: second, key: 'alice', again: true });
  assert.equal(b, a, 'the very page that was kept');
  await until(async () => asked > 0, 5000, 50);
  await sleep(150);
  const seen = await b.page.evaluate(() => ({ ok: Number(document.getElementById('out').getAttribute('data-ok') || 0), refused: document.querySelectorAll('p.refused').length }));
  assert.equal(seen.refused, 0, 'nothing on the page says a request was refused');
  assert.deepEqual(late, [], 'nothing was asked under the task that is over');
  assert.ok(seen.ok >= 1, 'it asked, and was answered');
});

test('through the edge, in a real browser, on: he is away from the page for a moment and clicks — the page he kept asks under his new task as it wakes, nothing on his page says a request was refused, and his click is done where he made it', { timeout: 300000 }, async (t) => {
  const stack = await startStack(Object.assign({ go: true, goLearn: true, delta: true, keepReal: true, precheckNow: true, keepWait: true, debug: true }, { keptJobFirst: true, thawVisible: true }));
  t.after(() => stack.stop());
  stack.origin.st.poll = 600; // 页面上的东西要在源站那一边先摆好，他打开的那一页才有
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const asks = [], answers = []; // 每一回交操作带了几步、带没带 again；每一回答复带没带 again / drop（只有标记）
  page.on('request', (rq) => { try { if (!/\/rbi\/act$/.test(new URL(rq.url()).pathname)) return; const o = JSON.parse(rq.postData() || 'null'); asks.push({ n: Array.isArray(o && o.actions) ? o.actions.length : -1, again: o && o.again === true }); } catch (e) {} });
  page.on('response', (r) => { try { if (!/\/rbi\/act$/.test(new URL(r.url()).pathname)) return; r.json().then((j) => answers.push({ again: !!(j && j.again === true), drop: !!(j && j.drop === true) }), () => {}); } catch (e) {} });
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { rows: document.querySelectorAll('tbody tr').length, refused: document.querySelectorAll('p.refused').length, busy: !!(dbg && dbg.busy) }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  assert.equal(first.refused, 0, 'nothing was refused while he was on it');
  await sleep(2200); // 他走开了一小会儿：那一页留着、冻着，页面里排着的定时器到点了
  asks.length = 0; answers.length = 0;
  const s0 = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  await page.click('#more');
  const done = await idle((v) => v.rows === 4, 60000);
  assert.ok(done, 'his click was done in the end: one more row' + JSON.stringify({ asks, answers, view: await view().catch(() => null) }) + stack.tail());
  assert.equal(done.refused, 0, 'nothing on his page says a request of the page was refused');
  assert.deepEqual(asks, [{ n: 1, again: false }], 'one round: nothing to catch up on, nothing dropped');
  assert.deepEqual(answers.filter((a) => a.again || a.drop), []);
  const s1 = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.ok(s1.againIn - s0.againIn >= 1, 'done on the page he kept' + stack.tail());
  assert.equal((s1.precheck || 0) - (s0.precheck || 0), 0, 'the skeleton matched before his click: nothing dropped');
});
