'use strict';
// 通用模式 A 组：只给回源地址就能起（docs/EDGE.md“只给回源地址”，RBI_ZEROCONF，缺省关）。
// 源站是 support/plain.js 那个普通拼好页面的站：边缘一样约定都没配——登录接口、登录结果怎么读、本地存储的键名、空壳页、放行的接口、登录页、首页，都没有。
//   缺省（关着）：没有站点配置就起不来，和原来一样；开关开着、没给回源地址也起不来。
//   开着、带着配置模块：什么都没变（没登录的人还是只有登录页）。
//   开着、只给回源地址：边缘照起（A1）。首页谁都能开，文档里没有源站的脚本（A4）；源站只给登录了的人的页，照源站的意思把他带到登录页（A5），
//   带到别的站的不带；登录页谁都一样：收一次，之后的人都给这一份（A2）；不存在的页是 404，不是 500（A6）；没登录的人也能在页内换页；
//   带着学出来的清单重新起一遍，首页照开、那一页照带（A7）；不配空壳页、不配放行的接口：清单照学，不崩（A3）；源站不答了：页回 502，边缘自己还在。
// A8（接入人工 ≤5 分钟）是量给人的，这里量不了：这一组里人一样都没配。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startStack } = require('../support/stack');

const EDGE_DIR = path.join(__dirname, '..', '..', 'edge');
const SCRIPTS = (text) => (String(text).match(/<script[\s>]/gi) || []).length; // 文档里有几个脚本标签：只有边缘自己那一个才算干净

test('off (the default): without a site configuration the edge does not start', { timeout: 60000 }, async () => {
  const env = Object.assign({}, process.env, { RBI_ORIGIN: 'http://127.0.0.1:1/', RBI_COLLECT_SECRET: 'test-secret-0123456789abcdef-only-for-tests', RBI_STATE_DIR: os.tmpdir() });
  delete env.RBI_SITE;
  delete env.RBI_ZEROCONF;
  const child = spawn(process.execPath, ['edge.js'], { cwd: EDGE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  child.stdout.on('data', (d) => out.push(String(d)));
  child.stderr.on('data', (d) => out.push(String(d)));
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 2, 'it refuses to start');
  assert.ok(/RBI_SITE/.test(out.join('')), 'and it says what is missing');
  // 开关开着、也没给回源地址：一样起不来
  const child2 = spawn(process.execPath, ['edge.js'], { cwd: EDGE_DIR, env: Object.assign({}, env, { RBI_ZEROCONF: '1', RBI_ORIGIN: '' }), stdio: ['ignore', 'pipe', 'pipe'] });
  const out2 = [];
  child2.stdout.on('data', (d) => out2.push(String(d)));
  child2.stderr.on('data', (d) => out2.push(String(d)));
  assert.equal(await new Promise((r) => child2.on('exit', r)), 2);
  assert.ok(/origin/.test(out2.join('')), 'and it says the origin is missing: ' + out2.join(''));
});

test('the switch on with a site configuration given: nothing changes — someone who is not logged in still gets the login page and nothing else', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ zeroconf: 'module' });
  t.after(() => stack.stop());
  assert.equal((await stack.req('GET', '/')).headers.location, '/login', 'the root still sends him to the login page');
  assert.equal((await stack.req('GET', '/projects')).headers.location, '/login', 'and so does any other page');
  assert.equal((await stack.req('POST', '/rbi/page', { body: { path: '/projects' } })).status, 401, 'the fixed script is still told he is not logged in');
  assert.equal((await stack.req('GET', '/healthz')).status, 200);
});

test('the origin does not answer: pages say so, the edge itself stays up', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ plain: true, zeroconf: true });
  t.after(() => stack.stop());
  assert.equal((await stack.req('GET', '/')).status, 200, stack.tail());
  await stack.origin.close();
  const gone = await stack.req('GET', '/about');
  assert.equal(gone.status, 502, 'a page the origin cannot give is not pretended to work');
  assert.equal(gone.json.ok, false);
  assert.equal((await stack.req('GET', '/healthz')).json.ok, true, 'the edge is still there');
});

test('zero configuration: only the origin given — the edge starts, the home page opens without the origin’s script, a page the origin keeps for logged-in people sends him to the login page (the same for everyone), an unknown page is a 404, and with the learned manifest it starts again', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ plain: true, zeroconf: true });
  t.after(() => stack.stop());
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;

  const home = await stack.req('GET', '/');
  assert.equal(home.status, 200, 'GET / is the page itself, not a redirect to a login page' + stack.tail());
  assert.ok(/<h1[^>]*>Home<\/h1>/.test(home.text) && /put together by the server/.test(home.text), 'the home page as the server put it together');
  assert.equal(SCRIPTS(home.text), 1, 'the only script tag is the fixed one');
  assert.ok(!/app\.js/.test(home.text), 'the origin’s own script file is nowhere in the document');
  assert.ok(/<style data-rbi="1">[^<]*\.top a\{/.test(home.text), 'the stylesheet text is in the page');
  assert.equal(home.headers['x-rbi-page'], '/');
  const s0 = await whole();
  assert.equal(s0.learn, true, 'nothing held, nothing allowed by hand: the manifest is learned');
  assert.deepEqual(Object.keys(s0.manifest.pages).sort(), ['/'], 'the page he opened is what the knows so far');
  assert.equal(s0.stats.renders, 1, 'collected once for him');

  // 源站只给登录了的人的页：照源站的意思把他带到登录页。问源站一次就记下了：再要不问
  const away = await stack.req('GET', '/projects');
  assert.equal(away.status, 302, 'sent to the login page, as the origin sends someone without credentials');
  assert.equal(away.headers.location, '/login?next=/projects');
  assert.equal((await stack.req('GET', '/projects')).headers.location, '/login?next=/projects', 'the second one too');
  assert.equal(stack.origin.st.hits['GET /projects'], 1, 'the origin was asked once');
  assert.equal((await whole()).stats.renders, 1, 'and nothing was collected for it');
  assert.equal((await whole()).manifest.pages['/projects'].anon, '/login?next=/projects', 'written into the manifest');
  // 带到别的站的不带
  const off = await stack.req('GET', '/away');
  assert.ok(off.status !== 301 && off.status !== 302 && off.headers.location === undefined, 'a page the origin sends off the site: he is not sent there (' + off.status + ')');

  // 登录页谁都一样：收一次，之后的人都给这一份
  const r1 = (await whole()).stats.renders;
  const one = await stack.req('GET', '/login');
  assert.equal(one.status, 200, stack.tail());
  assert.ok(/<form\b/.test(one.text) && /type="password"/.test(one.text) && /<button[^>]*>Sign in<\/button>/.test(one.text), 'the login page with its form (the form’s own address is rewritten like any other address: a submit goes through the fixed script as an action)');
  assert.equal(SCRIPTS(one.text), 1, 'the only script tag is the fixed one');
  assert.equal((await stack.req('GET', '/login')).text, one.text, 'the same document for the next one');
  assert.equal((await whole()).stats.renders, r1 + 1, 'collected once');

  // 不存在的页：不是 500
  assert.equal((await stack.req('GET', '/no-such-page')).status, 404, 'an unknown page is a 404');
  assert.equal((await stack.req('GET', '/healthz')).status, 200);

  // 没登录的人也能在页内换页（固定脚本要一页）
  const about = await stack.req('POST', '/rbi/page', { body: { path: '/about' } });
  assert.equal(about.status, 200, 'the fixed script can ask for another page for someone who is not logged in' + stack.tail());
  assert.ok(about.json.ok === true && /<h1[^>]*>About<\/h1>/.test(about.json.html), 'the page as the server put it together');
  assert.equal(SCRIPTS(about.json.html), 0, 'no script tag in what is swapped in');
  assert.equal((await stack.req('POST', '/rbi/page', { body: { path: '/projects' } })).status, 200, 'a page kept for logged-in people is asked for too: what the origin gives someone without credentials');
  assert.ok(await stack.until(async () => { try { const m = JSON.parse(fs.readFileSync(path.join(stack.state, 'manifest.json'), 'utf8')); return !!(m.pages['/'] && m.pages['/about'] && m.pages['/login']); } catch (e) { return false; } }, 15000), 'the manifest was written' + stack.tail());

  // 样式表是收过的页面引用到的：给；源站的脚本文件永远不给
  assert.equal((await stack.req('GET', '/style.css')).status, 200);
  assert.equal((await stack.req('GET', '/app.js')).status, 404);
  // 没有站点配置，就不知道怎么向源站换令牌：登不了，也不出错
  const enter = await stack.req('POST', '/rbi/enter', { body: { username: 'ann', password: 'p1' } });
  assert.equal(enter.status, 200, stack.tail());
  assert.equal(enter.json.ok, false, 'no way to log in without a site configuration');

  // 重新起一遍，带着学出来的清单（学完关掉侦察）：首页照开，那一页照带，清单里没有的页不是 500
  const learned = JSON.parse(fs.readFileSync(path.join(stack.state, 'manifest.json'), 'utf8'));
  await stack.stop();
  const again = await startStack({ plain: true, zeroconf: true, manifest: Object.assign({}, learned, { learn: false }) });
  t.after(() => again.stop());
  const home2 = await again.req('GET', '/');
  assert.equal(home2.status, 200, 'started again with the manifest that was learned: the home page still opens' + again.tail());
  assert.ok(/<h1[^>]*>Home<\/h1>/.test(home2.text));
  assert.equal((await again.req('GET', '/projects')).status, 302, 'and the page kept for logged-in people still sends him to the login page');
  assert.equal((await again.req('GET', '/login')).status, 200);
  assert.equal((await again.req('GET', '/no-such-page')).status, 404);
  assert.equal((await again.req('GET', '/brand-new')).status, 404, 'a page nobody opened before is not a 500 either');
  const s2 = await (await again.admin('GET', '/rbi/admin/state')).json;
  assert.equal(s2.learn, false);
  assert.deepEqual([s2.stats.renders, s2.stats.anon, s2.stats.anonRedirect], [2, 2, 1], 'two pages collected (home, login); the origin was asked about the two pages nobody opened before (both 404); the recorded redirect was used once, without asking');
});
