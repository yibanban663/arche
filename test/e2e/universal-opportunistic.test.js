'use strict';
// 通用模式 D 组：机会式形状（清单 D1–D8）。做法原来就有，这一组是拿用例把它钉住；和清单不一样的两条记在 CHANGELOG。
//   样子是流量自己带出来的：一个角色第一次打开某一页，这一页为他收一次，边缘趁没人在用引擎的时候在后台再收一次（换了数据），
//   两份对得上、过了残留的检查才发布——之后谁来都是填的（D1、D2）。带编号的明细页：第一次收一页，后台换一个编号再收一页，之后每个编号都是填的。
//   对不上的不发布，这一页一直是按人收；过了一阵才再试，不来回地收（D3、D6）。样子有了之后谁来都是填的，没有谁的页是收的（D8）。
//   D7（同时收页的上限）在 universal-fallback.test.js 里，D5（源站换版本、样子作废重收）在 edge-template.test.js 里。
//   D4（只来过一次的页不该发布）和做法本身不是一回事：一个人在页上停一停就够收一对、核得过的，不需要第二个人来——见 CHANGELOG。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, sleep } = require('../support/stack');

// 预先放好的清单（侦察模式已经关了）
const MANIFEST = {
  learn: false, learnedAt: '2026-12-13T00:00:00.000Z',
  pages: { '/projects': { n: 1, rules: {} }, '/projects/*': { n: 1, rules: {} }, '/chat': { n: 1, rules: {} } },
  rules: { 'GET /auth/me': { n: 1 }, 'GET /api/meta': { n: 1 }, 'GET /api/projects': { n: 1 }, 'GET /api/projects/*': { n: 1 }, 'GET /api/sessions/*/messages': { n: 1 } },
  assets: {}, share: {},
};
const ROWS = { admin1: [100, ['Alpha', 'Aurora', 'Atlas', 'Amber']], admin2: [200, ['Bravo', 'Banner', 'Birch', 'Beech']], admin3: [300, ['Charlie', 'Charm', 'Chinook', 'Cedar']] }; // 用户名 → [第一个编号, 每个编号那一页上的名字]
const TTL = 800; // 按人留的短缓存只留这么久（缺省 5 秒）：同一个人再打开同一页，要看到的是“样子填的”，不是短缓存里他自己收的那一份
const tools = (stack) => {
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const shapeOf = async (role, page) => (await whole()).shapes.pages.find((x) => x.role === role && x.page === page);
  return { open, whole, shapeOf, waitShape: (role, page) => stack.until(async () => { const x = await shapeOf(role, page); return x && !x.failed; }, 120000) };
};

test('shapes come out of the traffic by themselves: the first open of a page is collected for him and the background collects the other one of the pair; once it passes, the page is filled for everyone after — and a page with an id in its path is filled from the second id on', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ manifest: MANIFEST, pageTtlMs: TTL });
  t.after(() => stack.stop());
  const { open, whole, waitShape } = tools(stack);
  const a1 = await stack.login('admin1');
  const r1 = await open(a1, '/projects');
  assert.ok(r1.status === 200 && r1.json.filled === undefined, 'the first one: his page is collected' + stack.tail());
  let s = await whole();
  assert.ok(s.stats.renders === 1 && s.stats.bgRenders === 0, 'one page collected, for him');
  assert.ok(await waitShape('admin', '/projects'), 'the shape is there' + stack.tail());
  s = await whole();
  assert.ok(s.stats.bgRenders >= 1, 'the background collected the other one of the pair');
  assert.equal(s.stats.renders, 1 + s.stats.bgRenders, 'and nothing else was collected');
  const a2 = await stack.login('admin2');
  const r2 = await open(a2, '/projects');
  assert.ok(r2.status === 200 && r2.json.filled === true && /Bravo/.test(r2.json.html) && !/Alpha|Aurora/.test(r2.json.html), 'the second person: filled, with his own rows' + stack.tail());

  // 带编号的明细页：第一次打开收一页，后台换一个编号再收一页；之后哪个人打开哪个编号都是填的，一页也不收
  const d1 = await open(a2, '/projects/proj_200');
  assert.ok(d1.status === 200 && d1.json.filled === undefined, 'the first id: collected for him' + stack.tail());
  assert.ok(await waitShape('admin', '/projects/*'), 'the shape of that kind of page' + stack.tail());
  const a3 = await stack.login('admin3');
  const before = (await whole()).stats.renders;
  let opens = 0;
  for (const [name, who] of [['admin2', a2], ['admin1', a1], ['admin3', a3]]) {
    const [base, names] = ROWS[name];
    for (let k = name === 'admin2' ? 1 : 0; k < names.length; k++) {
      const r = await open(who, '/projects/proj_' + (base + k));
      assert.ok(r.status === 200 && r.json.filled === true && new RegExp('<h1[^>]*>' + names[k] + '</h1>').test(r.json.html), name + ' id ' + (base + k) + ': filled' + stack.tail());
      opens++;
    }
  }
  assert.equal(opens, 11, 'eleven more ids');
  assert.equal((await whole()).stats.renders, before, 'not one page was collected for them');
});

test('what does not come out cleanly is not published: the page stays per person for everybody, nothing of it is in the shapes file, and inside the cooldown the background does not collect it again', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ manifest: MANIFEST, pageTtlMs: TTL, reach: true }); // 直达兜底开着：没有链接通到这一页，头一个人直接输地址进来
  t.after(() => stack.stop());
  const { open, whole, shapeOf } = tools(stack);
  // 这一页显示一段消息的正文：正文不进样子，所以这一页抠不干净
  const a1 = await stack.login('admin1');
  const c1 = await open(a1, '/chat');
  assert.ok(c1.status === 200 && c1.json.filled === undefined && c1.json.html.includes('private answer for Alice Admin'));
  assert.ok(await stack.until(async () => (await shapeOf('admin', '/chat') || {}).failed, 120000), 'the pair was collected and did not pass' + stack.tail());
  const s1 = await whole();
  assert.ok(s1.shapes.rejected >= 1 && s1.stats.bgRenders >= 1, 'the pair was collected in the background and did not pass' + stack.tail());
  const a2 = await stack.login('admin2');
  const c2 = await open(a2, '/chat');
  assert.ok(c2.status === 200 && c2.json.filled === undefined, 'the second person: not filled — his own page is collected' + stack.tail());
  assert.ok(c2.json.html.includes('private answer for Bob Admin') && !c2.json.html.includes('private answer for Alice Admin'), 'his page and nobody else’s');
  await sleep(2500); // 后台收样子只等访客安静 100 毫秒：真要再收的话这时候已经收了
  const s2 = await whole();
  assert.equal(s2.stats.bgRenders, s1.stats.bgRenders, 'inside the cooldown the background does not collect it again' + stack.tail());
  assert.equal(s2.shapes.rejected, s1.shapes.rejected, 'nor is it counted as rejected again');
  assert.ok(!fs.readFileSync(path.join(stack.state, 'shapes.json'), 'utf8').includes('private answer'), 'no message body in the shapes file');
});

test('once the shapes are there everybody is filled, login after login: nobody’s page is collected', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ manifest: MANIFEST, pageTtlMs: TTL });
  t.after(() => stack.stop());
  const { open, whole, waitShape } = tools(stack);
  const names = Object.keys(ROWS);
  // 先让两种页的样子都有了（头一个来的人把它们带出来）
  const first = await stack.login(names[0]);
  assert.ok((await open(first, '/projects')).status === 200 && (await open(first, '/projects/proj_' + ROWS[names[0]][0])).status === 200);
  assert.ok(await waitShape('admin', '/projects') && await waitShape('admin', '/projects/*'), 'both shapes' + stack.tail());
  await sleep(TTL + 100); // 头一个人的那两页还在短缓存里：等它过期，下面数的是真填的
  const base = await whole();
  let filled = 0;
  for (let round = 0; round < 4; round++) {
    for (const name of names) {
      const who = await stack.login(name); // 12 回登录
      const paths = ['/projects', '/projects/proj_' + ROWS[name][0], '/projects'];
      for (let k = 0; k < paths.length; k++) { // 每回 3 次打开：列表、明细、再列表
        if (k === 2) await sleep(TTL + 100); // 同一个人再打开同一页：等短缓存里那一份过期
        const r = await open(who, paths[k]);
        assert.ok(r.status === 200 && r.json.filled === true, name + ' round ' + round + ' open ' + k + ': filled' + stack.tail());
        filled++;
      }
    }
  }
  const end = await whole();
  assert.equal(end.stats.renders - base.stats.renders, end.stats.bgRenders - base.stats.bgRenders, 'not one page was collected for a visitor');
  assert.equal(end.shapes.fill - base.shapes.fill, filled, 'every one of the 36 opens was a fill');
});
