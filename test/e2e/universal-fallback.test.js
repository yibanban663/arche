'use strict';
// 通用模式 E 组：回落与不中断（docs/EDGE.md“取不到页的时候”，RBI_RETRY_PAGE，缺省关）。
//   后面的服务停了：整页打开取不到页。缺省照旧回一段 JSON（和原来一样）；开关开着给一页“暂时打不开、稍后重试”——只有一句话和一个重试的链接，
//   没有源站的任何东西，带 retry-after。固定脚本要页的那条路照旧回 JSON。边缘自己一直在（E1）。
//   服务起来之后不用重启边缘，下一回就打开了（E7）。同时收页到上限、排队等满了：503（E6）。收页超时：504（E4）。开着时都照上面的给。
//   样子文件删了、边缘重新起：清单还在、样子没了，照常为他收页（E2）；边缘重新起之后上一次的登录不算数（E8）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, sleep } = require('../support/stack');

test('off (the default): while the collector service is down a page is answered with a JSON error, as before; once it is back the next open works without restarting the edge', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true });
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  await stack.engineStop();
  const gone = await stack.req('GET', '/projects', { cookie: a1.cookie });
  assert.equal(gone.status, 502, stack.tail());
  assert.match(String(gone.headers['content-type']), /json/);
  assert.equal(gone.json.ok, false, 'a JSON answer, as before');
  assert.equal((await stack.req('GET', '/healthz')).status, 200, 'the edge itself is still up');
  await stack.engineStart();
  const back = await stack.req('GET', '/projects', { cookie: a1.cookie });
  assert.equal(back.status, 200, 'the service is back: the next open works, the edge was not restarted' + stack.tail());
  assert.ok(/<h1[^>]*>Projects<\/h1>/.test(back.text));
});

test('with the retry page on: a page that cannot be collected is answered with a small page that says so and has a retry link — nothing of the site, no script — plus retry-after; the fixed script’s requests still get JSON; busy and timed out are answered the same way', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ noShapes: true, retryPage: true, maxPar: 1, queueMaxMs: 300, jobTimeoutMs: 4000 }); // 同时只收一页、排队最多等 300 毫秒、一次收页 4 秒算超时（连不上后面的服务要过一两秒才报，得比它长）
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  const RETRY = (r, status) => {
    assert.equal(r.status, status, stack.tail());
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.equal(r.headers['retry-after'], '5');
    assert.ok(/暂时打不开这一页/.test(r.text) && /稍后重试/.test(r.text), 'a page that says so');
    assert.equal((r.text.match(/<script[\s>]/gi) || []).length, 0, 'no script in it');
    assert.ok(!/Projects|Alice|Admin/.test(r.text), 'nothing of the site is in it');
  };
  // 后面的服务停了
  await stack.engineStop();
  const gone = await stack.req('GET', '/projects', { cookie: a1.cookie });
  RETRY(gone, 502);
  assert.ok(/<a href="\/projects">重试<\/a>/.test(gone.text), 'the retry link goes back to the same address');
  const forScript = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } });
  assert.ok(forScript.status === 502 && forScript.json.ok === false, 'the fixed script still gets JSON');
  assert.equal((await stack.req('GET', '/healthz')).status, 200, 'the edge itself is still up');
  await stack.engineStart();
  // 忙（同时只收一页，排队的最多等 300 毫秒）和超时（接口要 9 秒，一次收页 4 秒算超时）
  stack.origin.st.slow = { '/api/projects?offset=0&limit=3': 9000, '/api/admin/stats': 9000 };
  const first = stack.req('GET', '/projects', { cookie: a1.cookie });
  await sleep(200);
  RETRY(await stack.req('GET', '/admin', { cookie: a1.cookie }), 503);
  RETRY(await first, 504);
  stack.origin.st.slow = {};
  const ok = await stack.req('GET', '/admin', { cookie: a1.cookie });
  assert.ok(ok.status === 200 && /<h1[^>]*>Admin<\/h1>/.test(ok.text), 'and once the origin answers in time, the page comes' + stack.tail());
  assert.equal((await (await stack.admin('GET', '/rbi/admin/state')).json).stats.retry, 3, 'counted');
});

test('the shapes file is gone and the edge is started again: the manifest is still there, pages are collected for him again, and the login from before is not good any more', { timeout: 600000 }, async (t) => {
  const stack = await startStack({});
  stack.keepState = true; // 停的时候状态目录留着
  t.after(() => stack.stop());
  const a1 = await stack.login('admin1');
  for (const p of ['/projects', '/admin']) assert.equal((await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: p } })).json.ok, true, 'learn ' + p + stack.tail());
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  assert.ok(await stack.until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === '/projects'); return x && !x.failed; }, 180000), 'the shape is there' + stack.tail());
  await sleep(5500); // 短缓存里的那一份过了期；样子文件也写下去了
  assert.equal((await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } })).json.filled, true, 'filled from the shape');
  await stack.stop();
  assert.ok(fs.existsSync(path.join(stack.state, 'shapes.json')) && fs.existsSync(path.join(stack.state, 'manifest.json')), 'both files were left behind');
  fs.rmSync(path.join(stack.state, 'shapes.json'));
  const again = await startStack({ stateDir: stack.dir }); // 重新起一遍，同一个状态目录
  t.after(() => again.stop());
  const state = (await again.admin('GET', '/rbi/admin/state')).json;
  assert.ok(state.learn === false && state.manifest.pages['/projects'], 'the manifest is still there, learning still off');
  assert.equal((await again.req('GET', '/projects', { cookie: a1.cookie })).headers.location, '/login', 'the login from before the restart is not good any more: sent to the login page');
  const b1 = await again.login('admin1');
  const page = await again.req('POST', '/rbi/page', { cookie: b1.cookie, body: { path: '/projects' } });
  assert.ok(page.json.ok === true && page.json.filled === undefined && /<h1[^>]*>Projects<\/h1>/.test(page.json.html), 'no shape any more: a page collected for him' + again.tail());
  assert.ok(/Alice Admin/.test(page.json.html), 'with his own data');
});
