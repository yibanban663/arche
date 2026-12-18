'use strict';
// 对骨架那一步在页面里直接算（skelFast，缺省关；见 docs/EDGE.md“让路以后接着用他留着的页”）。
//   ① 真浏览器、合成站点的几页：页面里算的骨架和拿拍下来的正文数出来的一字不差（画布留空、带着画两种）
//   ② 带内嵌框架的那一页：页面里不给（null），照旧拍
//   ③ 经边缘：开着时留着的页醒来变一下又变回去，这一下重放，读的是页面里直接算的（计数 precheckSkelFast）
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { createEngine } = require('../..');
const { startOrigin, startStack, USERS, findChrome, until, sleep } = require('../support/stack');
const shape = require('../../edge/lib/shape.js');
const quiet = { log() {} };

// 合成源站 + 一个登录了的令牌：页面问的数据请求，这里拿令牌去源站取了喂回去（只读）
async function site(t) {
  const origin = await startOrigin();
  t.after(() => origin.close());
  const r = await fetch(origin.url + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin2', password: USERS.admin2.pw }) });
  const token = ((await r.json()) || {}).token;
  assert.equal(typeof token, 'string', 'logged in on the synthetic site');
  const data = async (call) => {
    if (!/^GET$/i.test(String(call.method || 'GET'))) return { deny: true, status: 403 };
    const res = await fetch(new URL(call.url, origin.url), { headers: { authorization: 'Bearer ' + token } });
    const headers = {};
    res.headers.forEach((v, k) => { headers[k] = v; });
    return { status: res.status, headers, body: await res.text() };
  };
  return { origin, data };
}

// 开一页、等它静止、拍一张：拿正文数出来的骨架、紧接着在页面里再算的一遍、拍的时候页面里顺手算的那一份
async function counted(t, s, path, opts) {
  const chrome = await findChrome();
  const engine = createEngine(Object.assign({ originUrl: s.origin.url + '/', chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, logger: quiet, skelFast: true }, opts || {}));
  t.after(() => engine.close());
  const sess = await engine.open({ path, data: s.data, key: 'alice' });
  await sess.goto();
  await sess.settle();
  await sleep(200); // 页面自己的定时器都走过了（时钟那一格只换字）
  const shot = await sess.snapshot();
  const given = await sess.page.evaluate(() => window.__xy.skelFast());
  return { counted: shape.skelOfHtml(shot.html), given, onShot: shot.skelFast };
}

for (const bitmap of [false, true]) {
  test('in a real browser, ' + (bitmap ? 'canvases carrying what they drew' : 'canvases left blank') + ': on every page of the synthetic site the skeleton the page gives is the one counted from the picture — the very same string', { timeout: 300000 }, async (t) => {
    const s = await site(t);
    const got = {};
    for (const path of ['/projects', '/nest', '/graphics', '/styles', '/proto', '/chat', '/draw', '/deals', '/admin']) {
      const r = await counted(t, s, path, { canvasBitmap: bitmap });
      got[path] = r;
      assert.equal(typeof r.counted, 'string', path + ': a picture came');
      assert.ok(r.counted.length > 10, path + ': the page has something on it' + JSON.stringify({ len: r.counted && r.counted.length }));
      assert.equal(r.given, r.counted, path + ': what the page gives is what is counted from the picture' + JSON.stringify({ given: r.given && r.given.length, counted: r.counted.length }));
      assert.equal(r.onShot, r.counted, path + ': and what it gave while that picture was taken');
    }
    const nest = got['/nest'];
    const has = (tag) => new RegExp('(^|[(),])' + tag + '([(),]|$)').test(nest.counted); // 这一个标签在骨架里（整一个名字）
    assert.ok(has('xy-nest-a'), 'the anchor nested in an anchor counts under the name it was given: ' + nest.counted.slice(0, 200));
    assert.ok(has('xy-nest-p'), 'the block inside a paragraph likewise');
    assert.ok(has('xy-nest-li'), 'a list item directly inside a list item likewise');
    assert.ok(has('xy-nest-dd'), 'a definition directly inside a definition likewise');
    assert.ok(has('li') && has('dl'), 'the ones nested the proper way keep their names');
    assert.ok(!has('b'), 'nothing from the template or the shadow tree is counted');
    assert.ok(has('img'), 'the video and the audio without a source count as pictures');
    assert.ok(has('lineargradient') && has('clippath'), 'names in mixed case count in lower case, as the edge counts them');
    assert.ok(has('meta') === false && has('template') === false && has('noscript') === false, 'not counted');
  });
}

test('in a real browser: a page with an embedded frame — the page gives nothing (null); the picture is taken all the same', { timeout: 300000 }, async (t) => {
  const s = await site(t);
  s.origin.st.dirty = true;
  const r = await counted(t, s, '/dirty');
  assert.equal(r.given, null, 'not counted in the page');
  assert.equal(typeof r.counted, 'string', 'the picture came');
  assert.ok(r.counted.length > 40);
});

test('through the edge, on: the page he kept changes for a moment as it wakes — his click is replayed, and what was read was counted in the page (no picture taken)', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ go: true, goLearn: true, delta: true, keepReal: true, keepWait: true, debug: true, keptJobFirst: true, thawVisible: true, precheckNow: true, precheckSkel: true, skelFast: true });
  t.after(() => stack.stop());
  stack.origin.st.flick = 200;
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2');
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const answers = [];
  page.on('response', (r) => { try { if (!/\/rbi\/act$/.test(new URL(r.url()).pathname)) return; r.json().then((j) => answers.push({ again: !!(j && j.again === true), drop: !!(j && j.drop === true) }), () => {}); } catch (e) {} });
  const view = () => page.evaluate(() => { const dbg = window.__rbiDebug ? window.__rbiDebug() : null; return { rows: document.querySelectorAll('tbody tr').length, busy: !!(dbg && dbg.busy) }; });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  assert.ok(await idle((v) => v.rows === 3), 'he opens the list' + stack.tail());
  await sleep(2200);
  const s0 = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  await page.click('#more');
  assert.ok(await idle((v) => v.rows === 4, 60000), 'his click was done in the end' + JSON.stringify({ answers }) + stack.tail());
  assert.deepEqual(answers.filter((a) => a.again || a.drop), [], 'nothing dropped');
  const s1 = (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  assert.ok((s1.precheckSkelAgain || 0) - (s0.precheckSkelAgain || 0) >= 1, 'the first read did not match: the page was changing');
  assert.ok((s1.precheckSkelFast || 0) - (s0.precheckSkelFast || 0) >= 1, 'what was read was counted in the page');
  assert.equal((s1.precheckAgain || 0) - (s0.precheckAgain || 0), 0, 'nobody waited for the page to be still');
  assert.equal((s1.precheck || 0) - (s0.precheck || 0), 0);
});
