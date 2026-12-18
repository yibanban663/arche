'use strict';
// 对骨架那一步只要骨架、不等静止（RBI_PRECHECK_SKEL，缺省关；见 docs/EDGE.md“让路以后接着用他留着的页”）。
//   他走开一会儿再点：接着用他留着的页。解冻以后页面自己变了一下、又变回去（合成站点 st.flick：重新被看见时在正文末尾添一行，过一会儿拿掉）——
//   点之前对骨架的第一拍拍在半截上。
//   ① 关着（缺省，钉住旧行为；RBI_PRECHECK_NOW 开着）：现在这一张对不上；紧接着再看一眼，页面从那一张起没动过，就按对不上处理——不重放、给真实页面
//      （只有页面还在动、还有数据在途时，那一回才会真等它静止再对）
//   ② 开着：对不上隔一小会儿再读一回骨架，读到变回去就重放——没有等它静止
//   ③ 开着：页面变回去不了（那一行留着）：隔一会儿读的那几回都对不上，照旧等静止再对一回，还不对——不重放、给真实页面
//   ④ 开着：页面没动过：头一拍就对上，不再读、不拍
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

const ON = { go: true, goLearn: true, delta: true, keepReal: true, keepWait: true, debug: true, keptJobFirst: true, thawVisible: true }; // 接着用他留着的真页那几条；keptJobFirst：解冻那一下它问的不被拒（不然是另一回事）；thawVisible：解冻以后让它重新被看见，页面才知道自己醒过来了
const SKEL = { precheckNow: true, precheckSkel: true }; // 开着 RBI_PRECHECK_SKEL（RBI_PRECHECK_NOW 同时在环境里，和线上一条命令里一样：开着前一个时它不起作用）

// 他登录、打开清单页，走开一会儿（那一页留着、冻着），再点“多来几行”。s0：点之前的计数；land：等这一下做完，顺手记下点下去多久页面上才去要它带出来的数据
async function away(t, opts) {
  const o = opts || {};
  const stack = await startStack(Object.assign({}, ON, o.skel ? SKEL : { precheckNow: true }));
  t.after(() => stack.stop());
  stack.origin.st.flick = o.still ? 0 : 200; // 页面上的东西要在源站那一边先摆好：他醒来添的那一行 0.2 秒以后拿掉（o.still：页面不添）
  stack.origin.st.flickStay = !!o.stay; // o.stay：添上的那一行不拿掉
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const answers = []; // 每一回答复带没带 again / drop（只有标记）
  page.on('response', (r) => { try { if (!/\/rbi\/act$/.test(new URL(r.url()).pathname)) return; r.json().then((j) => answers.push({ again: !!(j && j.again === true), drop: !!(j && j.drop === true) }), () => {}); } catch (e) {} });
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { rows: document.querySelectorAll('tbody tr').length, loading: document.querySelectorAll('p.loading').length, busy: !!(dbg && dbg.busy) }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  const first = await idle((v) => v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  assert.equal(first.loading, 0);
  await sleep(2200); // 他走开了一小会儿：那一页留着、冻着
  const stats = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  const s0 = await stats();
  const a0 = stack.origin.st.hits['/api/projects?offset=3&limit=2'] || 0;
  const asks = () => (stack.origin.st.hits['/api/projects?offset=3&limit=2'] || 0) - a0; // 他点的这一下带出来的那一个数据请求，源站被问了几回
  answers.length = 0;
  const p = { stack, view, answers, s0, stats, asks, began: Date.now(), land: null };
  p.land = async (pred) => { // 等他手上到了要的样子；made：点下去多久这一下真做上去了（没做上去：-1）
    let over = false;
    const d = idle(pred, 60000).finally(() => { over = true; });
    let made = -1;
    for (let i = 0; i < 6000 && made < 0 && !over; i++) { if (p.asks() >= 1) made = Date.now() - p.began; else await sleep(10); }
    return { done: await d, made };
  };
  await page.click('#more');
  return p;
}
const diff = (s1, s0, k) => (s1[k] || 0) - (s0[k] || 0);

test('off (the default, pinned): as the page he kept wakes it changes for a moment — the picture as it is now does not match; looked at again at once, nothing has moved since that picture, so the click is not replayed and the real page is given (as before)', { timeout: 300000 }, async (t) => {
  const p = await away(t, {});
  const r = await p.land((v) => v.loading === 1 && v.rows === 3);
  assert.ok(r.done, 'he got the real page, with the line the page itself added' + JSON.stringify({ made: r.made, answers: p.answers, view: await p.view().catch(() => null) }) + p.stack.tail());
  assert.equal(r.made, -1, 'the click was never made on the page');
  assert.equal(p.answers.filter((a) => a.drop).length, 1, 'dropped once');
  const s1 = await p.stats();
  assert.equal(diff(s1, p.s0, 'precheckAgain'), 1, 'looked at again once — nobody waited: the page had not moved since that picture');
  assert.equal(diff(s1, p.s0, 'precheck'), 1, 'one mismatch in the end, as before');
  assert.equal(diff(s1, p.s0, 'precheckSkelAgain'), 0, 'nothing read again a moment later');
  assert.equal(diff(s1, p.s0, 'precheckSkel'), 0);
});

test('on: as the page he kept wakes it changes for a moment — the skeleton is read again a moment later; as soon as it is what he sees the click is made, and nobody waited for the page to be still', { timeout: 300000 }, async (t) => {
  const p = await away(t, { skel: true });
  const r = await p.land((v) => v.rows === 4);
  assert.ok(r.done, 'his click was done in the end' + JSON.stringify({ made: r.made, answers: p.answers, view: await p.view().catch(() => null) }) + p.stack.tail());
  t.diagnostic('on: the page asked for what his click brings ' + r.made + ' ms after the click'); // 只有数
  assert.ok(r.made >= 0, 'the click was made on the page he kept');
  assert.deepEqual(p.answers.filter((a) => a.again || a.drop), [], 'one round, nothing dropped');
  const s1 = await p.stats();
  assert.ok(diff(s1, p.s0, 'precheckSkelAgain') >= 1, 'the skeleton did not match at first and was read again a moment later');
  assert.equal(diff(s1, p.s0, 'precheckSkel'), 1, 'matched on the skeleton alone');
  assert.equal(diff(s1, p.s0, 'precheckAgain'), 0, 'nobody waited for the page to be still');
  assert.equal(diff(s1, p.s0, 'precheckNow'), 0);
  assert.equal(diff(s1, p.s0, 'precheck'), 0);
});

test('on: what the page he kept shows as it wakes stays for good — reading again a moment later does not help; the page is waited for and checked again as before, and the click is still not replayed (the real page is given)', { timeout: 300000 }, async (t) => {
  const p = await away(t, { skel: true, stay: true });
  const r = await p.land((v) => v.loading === 1 && v.rows === 3);
  assert.ok(r.done, 'he got the real page, with the line the page itself added' + JSON.stringify({ made: r.made, answers: p.answers, view: await p.view().catch(() => null) }) + p.stack.tail());
  assert.equal(r.made, -1, 'the click was never made on the page');
  assert.equal(p.answers.filter((a) => a.drop).length, 1, 'dropped once: he was given the real page');
  const s1 = await p.stats();
  assert.equal(diff(s1, p.s0, 'precheck'), 1, 'one mismatch in the end, as before');
  assert.equal(diff(s1, p.s0, 'precheckAgain'), 1, 'checked again once after waiting for the page');
  assert.equal(diff(s1, p.s0, 'precheckSkel'), 0, 'never matched');
  assert.ok(diff(s1, p.s0, 'precheckSkelAgain') >= 1, 'read again a moment later first');
});

test('on: the page he kept has not moved — the skeleton of the picture he kept matches at once; nothing is read again', { timeout: 300000 }, async (t) => {
  const p = await away(t, { skel: true, still: true });
  const r = await p.land((v) => v.rows === 4);
  assert.ok(r.done, 'his click was done in the end' + JSON.stringify({ made: r.made, answers: p.answers, view: await p.view().catch(() => null) }) + p.stack.tail());
  assert.deepEqual(p.answers.filter((a) => a.again || a.drop), []);
  const s1 = await p.stats();
  assert.equal(diff(s1, p.s0, 'precheckSkel'), 1, 'matched on the skeleton alone, at once');
  assert.equal(diff(s1, p.s0, 'precheckSkelAgain'), 0);
  assert.equal(diff(s1, p.s0, 'precheckAgain'), 0);
  assert.equal(diff(s1, p.s0, 'precheck'), 0);
});
