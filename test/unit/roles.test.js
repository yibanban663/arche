'use strict';
// 角色样子这一层的纯计算部分（lib/roles.js）：不碰网络、不碰浏览器，真正收页、取数据的函数都由测试交进去。
// 对应引擎仓库 docs/twelve-hours.md 第 1 条（一边没画完就重收一对，不进冷却）、第 5 条（等的人拿不到第一个人的文档）。数据都是合成的。
const test = require('node:test');
const assert = require('node:assert/strict');
const createRoleShapes = require('../../edge/lib/roles');
const shapeLib = require('../../edge/lib/shape'); // 骨架：他手上那一页的、样子里的

const star = (seg) => /^\d+$/.test(seg);
const shapePath = (p) => '/' + String(p || '/').split('/').filter(Boolean).map((raw) => (star(raw) ? '*' : raw)).join('/');
// 一份收下来的页：外壳 + 一张表（names 是答复里的行）。drawn = false：主区域没画出来（数据还没回来就拍了）
const htmlOf = (me, names, drawn, extra) => '<nav><span class="who">' + me + '</span></nav><main><div class="content">' + (drawn ? '<h1>Projects</h1><table><tbody>' + names.map((n, i) => '<tr><td>' + n + '</td><td><a href="/items/' + i + '">Open</a></td></tr>').join('') + '</tbody></table>' : '') + '</div></main>' + (extra || '');
const ZS = { user: { role: 'admin', username: 'zs', display_name: 'Zhang San' }, token: 't1', owner: 'o1' }, WW = { user: { role: 'admin', username: 'ww', display_name: 'Wang Wu' }, token: 't9', owner: 'o9' };
const MINE = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'], FAKE = ['Xybcccccqz', 'Xycccccdqz', 'Xyccccccqz', 'Xycccccccqz'], HIS = ['Zeta', 'Eta', 'Theta', 'Iota', 'Kappa'];
// 收下来的一份：真实的那一份（真名）或换了数据的那一份（假名）
const got = (me, names, drawn, perturbed) => ({ landed: '/projects', perturbed: !!perturbed, login: perturbed ? { display_name: 'Xybaaaaaaz', username: 'xy', role: 'admin' } : undefined,
  page: { title: 'Projects', css: 'body{}', docAttrs: 'lang="en"', bodyClass: '', html: htmlOf(me, names, drawn) },
  record: [{ url: '/auth/me', body: JSON.stringify({ display_name: me }) }, { url: '/api/items', body: JSON.stringify({ items: names.map((n, i) => ({ id: i, name: n })) }) }] });
const REAL = (actor) => got(actor.user.display_name, MINE, true, false);

// 起一层。plan = 抠样子用的那几次收页，每次 { drawn }（第二个账号的那一份用换了数据的数据）；用完以后都是画完的
function setup(plan, retryMs, tweak, timing) { // tweak = { real, fake }：改一下收下来的那一份（比如多一个接口）；timing = 让路的几个时长，hold(n, perturbed) = 第 n 次收页之前握一会儿
  const calls = [], lines = [], state = { per: 0, changed: 0, fetched: 0 };
  let pending = plan.slice();
  const roles = createRoleShapes({
    SITE: { loginPath: '/login', homePath: '/projects' }, shape: shapePath, retryMs: retryMs === undefined ? 600000 : retryMs, tzMin: 480, log: (...a) => lines.push(a.join(' ')),
    star,
    scrub: (t) => t,
    quietMs: timing && timing.quietMs, gateMs: timing && timing.gateMs, yieldMs: timing && timing.yieldMs, parkMs: timing && timing.parkMs, reachWaitMs: timing && timing.reachWaitMs, reachWindowMs: timing && timing.reachWindowMs, reachMax: timing && timing.reachMax,
    collect: async (actor, full, actions, perturb, opts) => {
      calls.push({ perturb: !!perturb, settle: opts && opts.settle });
      if (timing && timing.hold) await timing.hold(calls.length, !!perturb, opts);
      const step = pending.shift() || {};
      if (step.fail) throw Object.assign(new Error('collect failed'), { reason: 'collect' });
      const g = perturb ? got('Xybaaaaaaz', FAKE, step.drawn !== false, true) : got(actor.user.display_name, MINE, step.drawn !== false, false);
      const fn = tweak && (perturb ? tweak.fake : tweak.real);
      return fn ? fn(g) : g;
    },
    fetch: async (actor, url) => { state.fetched++; return (/auth\/me/.test(url) ? { display_name: actor.user.display_name } : { items: HIS.map((n, i) => ({ id: i, name: n })) }); },
    loginJson: (actor) => ({ display_name: actor.user.display_name, username: actor.user.username, role: actor.user.role }),
    pagesFor: () => ['/projects'], offered: () => true, starPages: () => [], changed: () => { state.changed++; },
  });
  const open = (actor, visitor) => roles.page(actor, '/projects', false, { perPerson: (rec) => { state.per++; if (rec) rec.job = { landed: '/projects', page: REAL(actor).page, record: REAL(actor).record }; return Promise.resolve({ perPerson: true }); }, direct: async () => ({ perPerson: true }), filled: (make) => make() }, visitor); // visitor = 这一次访客请求的记号（见下面“让路”）
  return { roles, calls, lines, state, open };
}
const tick = () => new Promise((r) => setTimeout(r, 30));

test('one side of the pair was not drawn yet: that pair is not used, another pair is collected (both sides asked to wait longer for the page to settle) — and that is what the shape is built from', async () => {
  const t = setup([{ drawn: false }, { drawn: true }, { drawn: true }]);
  const first = await t.open(ZS);
  assert.equal(first.perPerson, true, 'the first visitor gets the page collected for him');
  await tick();
  assert.deepEqual(t.calls, [{ perturb: true, settle: undefined }, { perturb: false, settle: 1500 }, { perturb: true, settle: 1500 }], 'the second collection, then the pair collected again (real page first, then the one with other data)');
  assert.equal(t.roles.state().ok, 1, 'the shape is published from the pair collected again');
  assert.ok(t.lines.some((l) => l.includes('one side was not drawn yet, collected another pair')), t.lines.join('\n'));
});

test('the pair collected again is not drawn either: nothing is published (a shape without the list must not go out), everyone gets his own page, and it is not the long cooldown — another pair is tried again soon', async () => {
  const t = setup([{ drawn: false }, { drawn: false }, { drawn: false }, { drawn: false }], 60);
  const first = await t.open(ZS);
  assert.equal(first.perPerson, true);
  await tick();
  assert.equal(t.calls.length, 2, 'the second collection and the real page of the pair collected again (not drawn either: the other half is not even collected)');
  let st = t.roles.state();
  assert.equal(st.ok, 0);
  assert.deepEqual(st.pages.map((x) => [x.role, x.page, x.failed]), [['admin', '/projects', 'unfinished']], 'not published: ' + JSON.stringify(st.pages));
  const second = await t.open(WW); // 紧接着又来一个人：照常为他收一页，不去收样子
  assert.equal(second.perPerson, true);
  assert.equal(t.state.per, 2);
  assert.equal(t.calls.length, 2, 'no collection for the shape while the short wait lasts');
  assert.ok(t.lines.some((l) => l.includes('shape unfinished (another pair will be collected):')), 'the log does not call it a rejection: ' + t.lines.join('\n'));
  assert.ok(!t.lines.some((l) => l.includes('shape rejected:')), 'no rejection line');
  await new Promise((r) => setTimeout(r, 120)); // 过了那一段短的等待：再收一对，不是等十分钟
  const third = await t.open(WW);
  assert.equal(third.perPerson, true);
  await tick(); // 那一对收完了才记下结果（后台收之前先看一眼访客，比以前晚几拍才开始）
  assert.equal(t.calls.length, 4, 'another pair was tried');
  st = t.roles.state();
  assert.ok(st.pages[0] && st.pages[0].failed === 'unfinished', JSON.stringify(st.pages));
});

test('when a later pair does not work (after somebody’s click), a shape that is already in use stays as it is', async () => {
  const t = setup([{ drawn: true }, { fail: true }]); // 第二次（带着他的操作再走一遍）收不成
  await t.open(ZS);
  await tick();
  assert.equal(t.roles.state().ok, 1);
  // 这个人操作之后落地的一页，骨架跟样子不一样：另找时间收一次来抠。那一次收不成
  const job = { landed: '/projects', pagePath: '/projects', actions: [{ kind: 'click', path: '0' }], page: Object.assign({}, REAL(ZS).page, { html: htmlOf('Zhang San', MINE, true, '<p class="after">Done</p>') }), record: REAL(ZS).record };
  t.roles.noteAction(ZS, job);
  await tick();
  const st = t.roles.state();
  assert.equal(st.ok, 1, 'the shape that works is still there');
  assert.equal(st.failed, 0);
  assert.ok(t.lines.some((l) => l.includes('shape kept (a later pair did not work):')), t.lines.join('\n'));
  const other = await t.open(WW);
  assert.ok(other.ok && other.html.includes('Zeta') && !other.html.includes('Alpha'), 'the next visitor is still filled from it');
});

test('two people of one role open the page at the same time: the page is collected once for the first one; the other one waits and gets the shape filled with his own data, never the first person’s document', async () => {
  const t = setup([{ drawn: true }]);
  const [a, b] = await Promise.all([t.open(ZS), t.open(WW)]);
  assert.equal(a.perPerson, true, 'the first one: his own page');
  assert.equal(t.state.per, 1, 'collected once');
  assert.ok(b.ok && b.filled && b.html.includes('Zeta') && b.html.includes('Wang Wu') && !b.html.includes('Alpha') && !b.html.includes('Zhang San'), 'the other one: the shape filled with his own answer: ' + (b.html || '').slice(0, 200));
  assert.equal(t.calls.length, 1, 'one more collection for the shape, however many people come');
});

test('a page this role has been given is reachable for it from then on — also by typing the address, also after a restart (it is saved with the shapes); another role does not get it that way', async () => {
  const t = setup([{ drawn: true }]);
  assert.equal(t.roles.reachable('admin', '/assistant'), false, 'nothing links to it and there is no shape yet');
  t.roles.notePage(ZS, { landed: '/assistant?tab=2', page: { html: '<nav><a href="/reports">Reports</a><a href="/runs/12">One</a></nav>' }, record: [] });
  assert.equal(t.roles.reachable('admin', '/assistant'), true, 'the page he was given');
  assert.equal(t.roles.reachable('admin', '/reports'), true, 'the links on that page');
  assert.equal(t.roles.reachable('admin', '/runs/*'), true, 'a numbered link counts as the path shape');
  assert.equal(t.roles.reachable('viewer', '/assistant'), false, 'another role does not get it because this one saw it');
  assert.equal(t.roles.reachable('viewer', '/reports'), false);
  const saved = t.roles.dump();
  assert.deepEqual(saved.links, [['admin', ['/reports', '/runs/*', '/assistant']]], JSON.stringify(saved.links));
  const again = setup([]);
  again.roles.setShell('fp-1', Object.assign({}, saved, { shell: 'fp-1' }));
  assert.equal(again.roles.reachable('admin', '/assistant'), true, 'after a restart');
  assert.equal(again.roles.reachable('viewer', '/assistant'), false, 'and still not for another role');
});
test('the collection made with other data fetched one more API on its own (polling, prefetch): that call is dropped and the shape is built. The real page fetching an API the other collection did not: still a pair that was not collected well', async () => {
  const more = (g) => Object.assign(g, { record: g.record.concat([{ url: '/api/poll', body: JSON.stringify({ n: 1 }) }, { url: '/api/items', body: JSON.stringify({ items: [] }) }]) }); // 中间多一个、末尾多一个同地址的
  const t = setup([{ drawn: true }], undefined, { fake: more });
  await t.open(ZS);
  await tick();
  assert.equal(t.roles.state().ok, 1, 'published: ' + t.lines.join('\n'));
  assert.ok(t.lines.some((l) => l.includes('fetched 2 more API(s) on its own, dropped')), t.lines.join('\n'));
  const other = await t.open(WW);
  assert.ok(other.ok && other.html.includes('Zeta') && !other.html.includes('Alpha'), 'the next visitor is filled from it with his own answer');
  const fewer = (g) => Object.assign(g, { record: g.record.slice(0, 1) }); // 换了数据的那一份少取了一个接口：那一页多半没画完
  const u = setup([{ drawn: true }], undefined, { fake: fewer });
  await u.open(ZS);
  await tick();
  assert.deepEqual(u.roles.state().pages.map((x) => x.failed), ['apis'], u.lines.join('\n'));
  assert.ok(u.lines.some((l) => l.includes('shape rejected (the pair was not collected well; another pair will be collected):')), u.lines.join('\n'));
});

// ---------- 这个操作只是去了另一页（引擎仓库 docs/next.md “验收过了再改点击”）----------
// 两页都有样子：项目列表 /projects、报表 /reports。第一个人重放之后落在报表页，这一层用换了数据的那一份把同样的操作再走一遍，
// 还落在报表页才记下；第二个人这么点，报表页按样子用他自己的数据填。
const SUM = { zs: 'Twelve', ww: 'Thirty' };
// st.go = 带着操作收、换了数据的那一遍落在哪（缺省跟真实的那一遍一样：/reports）；st.fakeExtra = 那一遍落地页多出来的一块；
// st.failCheck = 那一遍收不成
function setupGo(st) {
  st = st || {};
  const calls = [], lines = [], state = { per: 0 };
  const report = (me, n, extra, perturbed) => ({ landed: '/reports', perturbed: !!perturbed, page: { title: 'Reports', css: 'body{}', docAttrs: 'lang="en"', bodyClass: '', html: '<nav><span class="who">' + me + '</span></nav><main><h1>Reports</h1><p class="sum">' + n + '</p>' + (extra || '') + '</main>' },
    record: [{ url: '/auth/me', body: JSON.stringify({ display_name: me }) }, { url: '/api/report', body: JSON.stringify({ summary: n }) }] });
  const real = (actor, full) => (full === '/reports' ? report(actor.user.display_name, SUM[actor.user.username], '', false) : got(actor.user.display_name, MINE, true, false));
  const roles = createRoleShapes({
    SITE: { loginPath: '/login', homePath: '/projects' }, shape: shapePath, retryMs: 600000, tzMin: 480, log: (...a) => lines.push(a.join(' ')), star, scrub: (t) => t,
    collect: async (actor, full, actions, perturb) => {
      calls.push({ full, actions, perturb: !!perturb });
      const fake = !!perturb, me = fake ? 'Xybaaaaaaz' : actor.user.display_name, n = fake ? 'Xycccccccqz' : SUM[actor.user.username];
      if (actions && actions.length) { // 带着他的操作再走一遍
        if (fake && st.failCheck) throw Object.assign(new Error('collect failed'), { reason: 'collect' });
        return Object.assign(report(me, n, fake ? st.fakeExtra : '', fake), { landed: st.go || '/reports' });
      }
      return full === '/reports' ? report(me, n, '', fake) : fake ? got(me, FAKE, true, true) : real(actor, full);
    },
    fetch: async (actor, url) => (/auth\/me/.test(url) ? { display_name: actor.user.display_name } : /report/.test(url) ? { summary: SUM[actor.user.username] } : { items: HIS.map((n, i) => ({ id: i, name: n })) }),
    loginJson: (actor) => ({ display_name: actor.user.display_name, username: actor.user.username, role: actor.user.role }),
    pagesFor: () => ['/projects', '/reports'], offered: () => true, starPages: () => [], changed: () => { state.changed++; },
  });
  const open = (actor, full) => roles.page(actor, full, false, { perPerson: (rec) => { state.per++; if (rec) rec.job = { landed: full, page: real(actor, full).page, record: real(actor, full).record }; return Promise.resolve({ perPerson: true }); }, direct: async () => ({ perPerson: true }), filled: (make) => make() });
  return { roles, calls, lines, state, open, report };
}
const CLICK = [{ kind: 'click', path: '0/1/0/2' }];
// 两页的样子都有了；第一个人手上是填好的项目列表。交回它的骨架（他点的时候边缘手里有的就是它）
async function ready(t) {
  await t.open(ZS, '/projects');
  await t.open(ZS, '/reports');
  await tick();
  const filled = await t.open(ZS, '/projects');
  assert.ok(filled.ok && filled.filled, 'he has the filled page');
  return shapeLib.skelOfHtml(filled.html);
}

test('a click that only opens a page that has a shape: the first person’s click is collected for him and checked once with other data; the next person’s click just gets that page filled with his own data — no browser for him', async () => {
  const t = setupGo();
  const pre = await ready(t);
  const his = t.report('Zhang San', 'Twelve', '', false);
  t.roles.noteAction(ZS, { pagePath: '/projects', landed: '/reports', actions: CLICK, page: his.page, record: his.record, precheck: pre });
  await tick();
  assert.deepEqual(t.calls.filter((c) => c.actions.length), [{ full: '/projects', actions: CLICK, perturb: true }], 'one more collection, in the background, with other data');
  assert.ok(t.lines.some((l) => l.includes('click learned (it only opens a page that has a shape):')), t.lines.join('\n'));
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), '/reports', 'the next person: the same click on the same page goes there');
  const per = t.state.per, n = t.calls.length;
  const mine = await t.open(WW, '/reports');
  assert.ok(mine.ok && mine.filled && mine.html.includes('Thirty') && mine.html.includes('Wang Wu') && !mine.html.includes('Twelve') && !mine.html.includes('Zhang San') && !mine.html.includes('Xycccccccqz'), 'filled with his own answer: ' + (mine.html || '').slice(0, 300));
  assert.equal(t.state.per, per);
  assert.equal(t.calls.length, n, 'nothing collected for him');
  assert.equal(t.roles.state().goHit, 1);
  const saved = t.roles.dump();
  assert.equal(saved.go.length, 1);
  const dumped = JSON.stringify(saved);
  for (const word of ['Twelve', 'Thirty', 'Zhang San', 'Wang Wu', 'Alpha', 'Zeta', 'Xycccccccqz', 'Xybaaaaaaz']) assert.ok(!dumped.includes(word), 'the saved file has “' + word + '”');
});

test('not learned: the click stays on the page; the landing page has no shape; the click changed the skeleton; the landing path has a number in it; the actions carry typed text; the visitor was not on a filled page', async () => {
  const changes = {
    'stays on the page': (t, job) => { job.landed = '/projects'; job.page = REAL(ZS).page; job.record = REAL(ZS).record; }, // 落地页就是项目列表页本身（骨架跟样子一样）
    'landing page has no shape': (t, job) => { job.landed = '/users'; job.page.html = '<nav><span class="who">Zhang San</span></nav><main><h1>Users</h1></main>'; },
    'skeleton changed': (t, job) => { job.page.html = t.report('Zhang San', 'Twelve', '<div class="dialog">New</div>', false).page.html; },
    'number in the landing path': (t, job) => { job.landed = '/reports/12'; },
    'typed text': (t, job) => { job.actions = CLICK.concat([{ kind: 'input', path: '0/1/1/0', value: 'abc' }]); },
    'not on a filled page': (t, job) => { delete job.precheck; },
  };
  for (const [label, change] of Object.entries(changes)) {
    const t = setupGo();
    const pre = await ready(t);
    const his = t.report('Zhang San', 'Twelve', '', false);
    const job = { pagePath: '/projects', landed: '/reports', actions: CLICK, page: his.page, record: his.record, precheck: pre };
    change(t, job);
    const n = t.calls.length;
    t.roles.noteAction(ZS, job);
    await tick();
    assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), null, label);
    assert.equal(t.roles.dump().go.length, 0, label);
    const again = { 'landing page has no shape': 1, 'skeleton changed': 1 }[label] || 0; // 这两种原有的做法本来就会带着他的操作再收一次来抠样子：多的那一次不是核实
    assert.equal(t.calls.length, n + again, label + ': no check with other data');
    assert.ok(!t.lines.some((l) => l.includes('click learned')), label);
  }
});

test('checked with other data and it does not only open that page any more (it goes elsewhere; the page there has another skeleton), or the check itself fails: nothing is learned', async () => {
  for (const st of [{ go: '/projects' }, { go: '/users' }, { fakeExtra: '<div class="dialog">New</div>' }, { failCheck: true }]) {
    const t = setupGo(st);
    const pre = await ready(t);
    const his = t.report('Zhang San', 'Twelve', '', false);
    const n = t.calls.length;
    t.roles.noteAction(ZS, { pagePath: '/projects', landed: '/reports', actions: CLICK, page: his.page, record: his.record, precheck: pre });
    await tick();
    assert.equal(t.calls.length, n + 1, 'the check was made: ' + JSON.stringify(st));
    assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), null, JSON.stringify(st));
    assert.equal(t.roles.dump().go.length, 0, JSON.stringify(st));
    if (st.failCheck) { assert.equal(t.roles.state().goTrouble, 1); assert.ok(t.lines.some((l) => l.includes('click not learned (the collection with other data failed)')), t.lines.join('\n')); }
  }
});

test('learned, but not used: the page in his hands has another skeleton now — the entry is dropped; the landing page’s shape is gone — the click is collected for him as before', async () => {
  const t = setupGo();
  const pre = await ready(t);
  const his = t.report('Zhang San', 'Twelve', '', false);
  const job = { pagePath: '/projects', landed: '/reports', actions: CLICK, page: his.page, record: his.record, precheck: pre };
  t.roles.noteAction(ZS, job);
  await tick();
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), '/reports');
  const other = shapeLib.skelOfHtml('<nav><a href="/x">y</a></nav><main><p>another page</p></main>');
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, other), null, 'another skeleton: not used');
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), null, 'and the entry is gone');
  assert.equal(t.roles.state().goDropped, 1);
  t.roles.noteAction(ZS, job); // 再记一次……
  await tick();
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), '/reports');
  t.roles.dropAll('test'); // ……样子全丢了：没有可填的，照旧为他重放
  assert.equal(t.roles.whereTo(WW, '/projects', CLICK, pre), null);
  assert.equal(t.roles.dump().go.length, 0);
});

test('what was learned is saved with the shapes and is there after a restart; another role does not get it; a key press counts like a click; the origin shell changing drops it', async () => {
  const t = setupGo();
  const pre = await ready(t);
  const his = t.report('Zhang San', 'Twelve', '', false);
  const enter = [{ kind: 'key', key: 'Enter', text: '\r' }];
  t.roles.noteAction(ZS, { pagePath: '/projects', landed: '/reports', actions: CLICK, page: his.page, record: his.record, precheck: pre });
  t.roles.noteAction(WW, { pagePath: '/projects', landed: '/reports', actions: enter, page: his.page, record: his.record, precheck: pre });
  await tick();
  assert.equal(t.roles.state().go, 2, t.lines.join('\n'));
  const saved = t.roles.dump();
  assert.deepEqual(saved.go.map((x) => [x[0].split('\u0000').slice(0, 2).join(' '), x[1]]), [['admin /projects', '/reports'], ['admin /projects', '/reports']]);
  assert.deepEqual(saved.go.map((x) => x[0].split('\u0000')[2]), ['c0/1/0/2', 'kEnter']);
  const again = setupGo();
  again.roles.setShell('fp-1', Object.assign({}, saved, { shell: 'fp-1' }));
  assert.equal(again.roles.whereTo(WW, '/projects', CLICK, pre), '/reports', 'after a restart, without any collection');
  assert.equal(again.roles.whereTo(WW, '/projects', enter, pre), '/reports');
  assert.equal(again.calls.length, 0);
  assert.equal(again.roles.whereTo({ user: { role: 'viewer' } }, '/projects', CLICK, pre), null, 'another role');
  again.roles.setShell('fp-2');
  again.roles.setShell('fp-2');
  assert.equal(again.roles.dump().go.length, 0, 'the origin shell changed: dropped with the shapes');
});

// ---------- 点了还在这页，页面上多了一块（对话框、下拉）----------
// 带着操作收的那两份都是“开着那一块”的页面：不能拿它们当这一页的样子。change = 源站这一页本身变了（比如多了一条横幅）时改一下收下来的页面
const dialog = (g) => Object.assign(g, { page: Object.assign({}, g.page, { html: g.page.html + '<div class="dialog"><button type="button">Close</button><p>Are you sure?</p></div>' }) });
const banner = (g) => Object.assign(g, { page: Object.assign({}, g.page, { html: g.page.html + '<div class="banner">New features are available</div>' }) });
function setupStay(change) {
  const calls = [], lines = [];
  const roles = createRoleShapes({
    SITE: { loginPath: '/login', homePath: '/projects' }, shape: shapePath, retryMs: 600000, tzMin: 480, log: (...a) => lines.push(a.join(' ')), star, scrub: (t) => t,
    collect: async (actor, full, actions, perturb) => {
      calls.push({ withActions: !!(actions && actions.length), perturb: !!perturb });
      const g = perturb ? got('Xybaaaaaaz', FAKE, true, true) : got(actor.user.display_name, MINE, true, false);
      return actions && actions.length ? dialog(g) : change ? change(g) : g;
    },
    fetch: async (actor, url) => (/auth\/me/.test(url) ? { display_name: actor.user.display_name } : { items: HIS.map((n, i) => ({ id: i, name: n })) }),
    loginJson: (actor) => ({ display_name: actor.user.display_name, username: actor.user.username, role: actor.user.role }),
    pagesFor: () => ['/projects'], offered: () => true, starPages: () => [], changed: () => {},
  });
  const open = (actor) => { const real = got(actor.user.display_name, MINE, true, false); const page = change ? change(real) : real; return roles.page(actor, '/projects', false, { perPerson: (rec) => { rec.job = { landed: '/projects', page: page.page, record: real.record }; return Promise.resolve({ perPerson: true }); }, direct: async () => ({ perPerson: true }), filled: (make) => make() }); };
  return { roles, calls, lines, open };
}
const CLICKED = { pagePath: '/projects', landed: '/projects', actions: CLICK };

test('a click that stays on the page and opens something on it (a dialog): the page itself did not change — the skeleton was compared before the click — so the shape is left alone, nothing is collected, and the next visitor does not get the page with the dialog open', async () => {
  const t = setupStay();
  await t.open(ZS);
  await tick();
  const filled = await t.open(ZS), n = t.calls.length;
  const after = dialog(got('Zhang San', MINE, true, false));
  t.roles.noteAction(ZS, Object.assign({}, CLICKED, { page: after.page, record: after.record, precheck: shapeLib.skelOfHtml(filled.html) }));
  await tick();
  assert.equal(t.calls.length, n, 'nothing collected');
  assert.equal(t.roles.state().built, 1, 'the shape was not built again');
  const next = await t.open(WW);
  assert.ok(next.html.includes('Zeta') && !next.html.includes('Are you sure'), 'the next visitor gets the page as it is, without the dialog: ' + (next.html || '').slice(-200));
});

test('the same click by somebody who was not on a filled page (no skeleton to compare with): the page is collected again twice, both times without his click; they match the shape in hand — it is kept', async () => {
  const t = setupStay();
  await t.open(ZS);
  await tick();
  const after = dialog(got('Zhang San', MINE, true, false));
  const n = t.calls.length;
  t.roles.noteAction(ZS, Object.assign({}, CLICKED, { page: after.page, record: after.record }));
  await tick();
  assert.deepEqual(t.calls.slice(n).map((c) => [c.withActions, c.perturb]), [[false, false], [false, true]], 'two clean collections; his click is not replayed');
  assert.equal(t.roles.state().built, 1, 'kept');
  assert.ok(t.lines.some((l) => l.includes('shape kept (the page itself did not change')), t.lines.join('\n'));
  const next = await t.open(WW);
  assert.ok(next.html.includes('Zeta') && !next.html.includes('Are you sure'), 'without the dialog');
});

test('the page itself changed (a banner appeared): his click was not replayed; the page is extracted again from two clean collections and the next visitor gets the changed page', async () => {
  let on = false;
  const t = setupStay((g) => (on ? banner(g) : g));
  await t.open(ZS);
  await tick();
  const filled = await t.open(ZS);
  on = true;
  const real = banner(got('Zhang San', MINE, true, false));
  const n = t.calls.length;
  t.roles.noteAction(ZS, Object.assign({}, CLICKED, { page: real.page, record: real.record, precheck: shapeLib.skelOfHtml(filled.html), drop: true }));
  await tick();
  assert.deepEqual(t.calls.slice(n).map((c) => [c.withActions, c.perturb]), [[false, true]], 'one more clean collection with other data (the page he was given is the real one)');
  assert.equal(t.roles.state().built, 2, 'extracted again');
  const next = await t.open(WW);
  assert.ok(next.html.includes('New features are available') && next.html.includes('Zeta') && !next.html.includes('Are you sure'), 'the changed page, filled with his own data: ' + (next.html || '').slice(-260));
});

// ---------- 存下来的样子是旧版本存的 ----------
// 样子文件有版本。旧版本存下的样子里没有样式表正文（那时边缘不会去源站取，页面上就没有样式）：不能接着用，各角色再收一次。
// 学到的链接、核实过的“只是去另一页”不涉及样式，照旧读
test('shapes saved by an older version are not loaded — they are collected again; the links and the verified ways to another page are kept', async () => {
  const t = setup([{ drawn: true }]);
  await t.open(ZS);
  await tick();
  assert.equal(t.roles.state().ok, 1, 'the shape is built' + t.lines.join('\n'));
  const saved = t.roles.dump();
  assert.equal(saved.v, 2, 'what is saved now carries the current version');
  t.roles.notePage(ZS, { landed: '/assistant?tab=2', page: { html: '<nav><a href="/reports">Reports</a></nav>' }, record: [] });
  const old = Object.assign({}, t.roles.dump(), { v: 1 });
  const again = setup([{ drawn: true }]);
  again.roles.setShell('fp-1', Object.assign({}, old, { shell: 'fp-1' }));
  assert.equal(again.roles.state().ok, 0, 'nothing of it is loaded as a shape');
  assert.ok(again.lines.some((l) => l.includes('older version') && l.includes('not loaded')), 'the log says so: ' + again.lines.join('\n'));
  assert.equal(again.roles.reachable('admin', '/reports'), true, 'the links learned are kept');
  assert.equal(again.calls.length, 0, 'nothing is collected just because of that');
  await again.open(WW);
  await tick();
  assert.deepEqual(again.calls, [{ perturb: true, settle: undefined }], 'the next person of that role: his page is collected for him, plus one with other data to build the shape from');
  assert.equal(again.roles.state().ok, 1, 'built again' + again.lines.join('\n'));
  // 现在这个版本存的：照旧读。读回来的样子填一页：向源站取数的次数记着（核对“数据是这个人自己的、是重新取的”用），与交进去的那个取数函数被调的次数一样
  const third = setup([]);
  third.roles.setShell('fp-1', Object.assign({}, saved, { shell: 'fp-1' }));
  assert.equal(third.roles.state().ok, 1, 'the current version is loaded');
  assert.ok(third.lines.some((l) => l.startsWith('shapes loaded: 1')), third.lines.join('\n'));
  assert.equal(third.roles.state().fillCalls, 0);
  const his = await third.open(WW);
  assert.ok(his.filled && his.html.includes('Zeta'), 'filled for him from the loaded shape' + third.lines.join('\n'));
  assert.equal(third.roles.state().fillCalls, third.state.fetched, 'one count for every fetch made to fill');
  assert.ok(third.state.fetched >= 1);
  // 填页的时间里各段占多少（取数、绑槽、拼文档；毫秒，加在一起）：取数那段是数，绑槽和拼文档那段加起来不超过整回
  const spent = third.roles.state();
  assert.equal(typeof spent.fillFetch, 'number', 'the fetching part is counted');
  assert.ok(spent.fillBind + spent.fillDoc <= spent.fillMs + 2, 'binding and building the document are part of the whole: ' + JSON.stringify([spent.fillFetch, spent.fillBind, spent.fillDoc, spent.fillMs]));
});

// ---------- 后台收样子给访客让路 ----------
// 录屏对比里撞上的一次：访客刚拿到一页，后台紧接着为同一个账号再收两次同一个重页，访客的下一次收页从 2.5 秒变成 6 秒多。
// 规矩：访客在用（有请求还没回、或者刚拿到页面不到 quietMs），后台不开新的收页；每个后台任务最多等 gateMs；收到一半访客来了就停，过 yieldMs 再试
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('the collection for the shape does not start while a visitor is using the edge: not while his request is open, not in the quiet time right after he got his page — after it', async () => {
  const t = setup([{ drawn: true }, { drawn: true }], undefined, null, { quietMs: 150 });
  let done;
  const held = t.roles.begin(); // 一个访客的请求还没回
  const visiting = new Promise((r) => { done = r; }).then(() => held.end());
  await t.open(ZS);
  await wait(60);
  assert.equal(t.calls.length, 0, 'nothing is collected for the shape while a request of a visitor is open');
  done();
  await visiting;
  await wait(100);
  assert.equal(t.calls.length, 0, 'nor in the quiet time right after he got his page');
  await wait(250);
  assert.equal(t.calls.length, 1, 'after the quiet time the collection starts');
  await tick();
  assert.equal(t.roles.state().ok, 1, 'and the shape is published');
});

test('visitors one after another: the background waits, but only up to a limit — then the shape is collected anyway (it must not be starved), and that collection no longer gives way', async () => {
  let stop = 'not started', release, began;
  const onItsWay = new Promise((r) => { began = r; });
  const t = setup([{ drawn: true }, { drawn: true }], undefined, null, { quietMs: 500, gateMs: 250,
    hold: (n, perturbed, opts) => (n === 1 && perturbed ? new Promise((r) => { release = r; stop = opts && opts.stop; began(); }) : null) }); // 后台的第一次收页握在手里
  const stream = (async () => { for (let i = 0; i < 60; i++) { const v = t.roles.begin(); await new Promise((r) => setTimeout(r, 15)); v.end(); } })(); // 访客一个接一个，约 0.9 秒
  await t.open(ZS);
  await onItsWay;
  assert.ok(!stop, 'it started only because the background had waited as long as it may: there is nothing to stop');
  t.roles.stopBackground(); // 访客要收页：对它无效
  release();
  await wait(80);
  assert.equal(t.roles.state().ok, 1, 'collected all the same while visitors keep coming: ' + JSON.stringify(t.calls));
  await stream;
});

test('a page that needs another pair, with visitors coming the whole time: the task that had waited as long as it may sees the rest of the pair through — giving way between the steps would start it over every time', async () => {
  const t = setup([{ drawn: false }, { drawn: true }, { drawn: true }], undefined, null, { quietMs: 500, gateMs: 100 });
  const stream = (async () => { for (let i = 0; i < 80; i++) { const v = t.roles.begin(); await new Promise((r) => setTimeout(r, 15)); v.end(); } })(); // 访客一个接一个，约 1.2 秒
  await t.open(ZS);
  await wait(500);
  const st = t.roles.state();
  assert.deepEqual([st.ok, t.calls.length], [1, 3], 'the pair that was not used, then the pair collected again, all while visitors keep coming: ' + JSON.stringify(t.calls) + t.lines.join('\n'));
  await stream;
});

test('a visitor comes back while the pair is being collected for the shape (one side was not drawn, another pair is on its way): the rest is left for later — not a rejection, the ladder of longer and longer waits is not touched, and a visitor after the wait brings it back', async () => {
  let release, began;
  const firstOnItsWay = new Promise((r) => { began = r; });
  const t = setup([{ drawn: false }, { drawn: true }, { drawn: true }], undefined, null, { quietMs: 20, gateMs: 5000, yieldMs: 180,
    hold: (n, perturbed) => (n === 1 && perturbed ? new Promise((r) => { release = r; began(); }) : null) }); // 后台的第一次收页握在手里
  await t.open(ZS);
  await firstOnItsWay;
  assert.equal(t.calls.length, 1, 'the first collection for the shape is on its way');
  const again = t.roles.begin(); await new Promise((r) => setTimeout(r, 5)); again.end(); // 访客又来了一个请求
  release();
  await wait(80);
  assert.equal(t.calls.length, 1, 'the rest of the pair was not collected: the background gave way');
  const st = t.roles.state();
  assert.deepEqual(st.pages.map((x) => [x.role, x.page, x.failed]), [['admin', '/projects', 'yield']], 'shown as waiting for a moment, not as a rejection: ' + JSON.stringify(st.pages));
  assert.ok(!t.lines.some((l) => l.includes('shape rejected') || l.includes('shape unfinished')), 'no rejection line and no unfinished line: ' + t.lines.join('\n'));
  await t.open(WW);
  assert.equal(t.calls.length, 1, 'a visitor inside the wait gets his own page; nothing is collected for the shape');
  await wait(200); // 过了那一段
  await t.open(WW);
  await wait(60);
  assert.ok(t.calls.length >= 2, 'after the wait the shape is tried again: ' + JSON.stringify(t.calls));
});

test('a visitor who arrives while the shape of that page is being collected only waits for that collection: he does not make the background give way, and the background does not wait for him (each would be waiting for the other)', async () => {
  let release, began;
  const firstOnItsWay = new Promise((r) => { began = r; });
  const t = setup([{ drawn: false }, { drawn: true }, { drawn: true }], undefined, null, { quietMs: 20, gateMs: 300, yieldMs: 150,
    hold: (n, perturbed) => (n === 1 && perturbed ? new Promise((r) => { release = r; began(); }) : null) }); // 后台的第一次收页握在手里
  await t.open(ZS);
  await firstOnItsWay;
  const second = t.roles.begin(); // 第二个人来了：等着这一次
  const waiting = t.open(WW, second);
  await tick();
  assert.equal(t.calls.length, 1, 'he does not start a collection of his own');
  release();
  const got = await waiting;
  second.end();
  assert.equal(t.calls.length, 3, 'the rest of the pair was collected all the same: nobody gave way');
  assert.ok(got.filled, 'the second visitor is served from the shape he waited for');
});

test('somebody waiting for the collection of that page does not wait for the quiet time as well: it starts as soon as no request of a visitor is open', async () => {
  let release, began;
  const onItsWay = new Promise((r) => { began = r; });
  const t = setup([{ drawn: true }, { drawn: true }], undefined, null, { quietMs: 600, gateMs: 5000, yieldMs: 200,
    hold: (n, perturbed) => (n === 1 && perturbed ? new Promise((r) => { release = r; began(); }) : null) }); // 后台的第一次收页握在手里
  await t.open(ZS);
  const second = t.roles.begin(); // 第二个人来了：挂着等这一次
  const t0 = Date.now();
  const waiting = t.open(WW, second);
  await onItsWay;
  assert.ok(Date.now() - t0 < 400, 'the collection started at once, not after the quiet time (' + (Date.now() - t0) + ' ms)');
  release();
  const got = await waiting;
  second.end();
  assert.ok(got.filled, 'he is served from the shape he waited for');
});

test('the first visitor was given his page from the short cache (nothing was collected for him again): there is no new record to take a shape from — that is not a rejection, and the next visitor whose page is collected brings the collection for the shape', async () => {
  const t = setup([{ drawn: true }, { drawn: true }]);
  await t.roles.page(ZS, '/projects', false, { perPerson: () => Promise.resolve({ perPerson: true }), direct: async () => ({ perPerson: true }), filled: (make) => make() }); // 短缓存里的那一份：没有重新收，没有记录
  await tick();
  let st = t.roles.state();
  assert.equal(st.rejected, 0, 'not a rejection' + t.lines.join('\n'));
  assert.deepEqual(st.pages, [], 'nothing is recorded for this page: it is as if nobody had come yet — ' + JSON.stringify(st.pages));
  await t.open(WW); // 下一个人：他的页是重新收的，顺手收样子
  await tick();
  assert.equal(t.calls.length, 1, 'the collection for the shape');
  assert.equal(t.roles.state().ok, 1, 'and the shape is there for the ones after him');
});

test('a visitor waiting for the collection of that page does not wait for ever: past parkMs he gets a page collected for himself, and the background gives way to him', async () => {
  let began;
  const onItsWay = new Promise((r) => { began = r; });
  const t = setup([{ drawn: false }, { drawn: true }, { drawn: true }], undefined, null, { quietMs: 20, gateMs: 5000, yieldMs: 150, parkMs: 80,
    hold: (n, perturbed, opts) => (n === 1 && perturbed ? new Promise((resolve, reject) => { opts.stop.abort = () => reject(new Error('stopped for a visitor')); began(); }) : null) }); // 后台第一次收页握在手里：能叫停
  await t.open(ZS);
  const second = t.roles.begin(); // 第二个人来了：挂着等这一次
  const waiting = t.open(WW, second);
  await onItsWay;
  await tick();
  assert.equal(t.calls.length, 1, 'he waits a little: no collection of his own yet');
  const got = await Promise.race([waiting, new Promise((r) => setTimeout(() => r(null), 600))]);
  assert.ok(got, 'he was kept waiting for the whole collection');
  assert.equal(got.perPerson, true, 'it took too long: a page was collected for him instead');
  assert.equal(t.state.per, 2);
  t.roles.stopBackground(); // 访客要用引擎了：边缘在收页之前叫停后台（见 edge.js 的 render）
  await wait(120);
  assert.deepEqual(t.roles.state().pages.map((x) => [x.page, x.failed]), [['/projects', 'yield']], 'the background gave way: not a rejection, it will be tried again');
  // 他不陪后台等了、改为自己收页：从这一刻起他就是“在用引擎的访客”。别的页这时要收样子，照常等他空下来
  const other = () => t.roles.page(ZS, '/other', false, { perPerson: (rec) => { if (rec) rec.job = { landed: '/other', page: REAL(ZS).page, record: REAL(ZS).record }; return Promise.resolve({ perPerson: true }); }, direct: async () => ({ perPerson: true }), filled: (make) => make() });
  other();
  await tick();
  assert.equal(t.calls.length, 1, 'no collection for the shape of another page while his own collection is under way' + t.lines.join('\n'));
  second.end();
  await wait(300);
  assert.ok(t.calls.length >= 2, 'once his request is over (and the quiet time), it is collected: ' + JSON.stringify(t.calls));
});

test('a visitor needs the engine while the background is collecting for the shape: that collection is stopped there and then (the page is let go at once). It counts as giving way, not as a rejection, and the next visitor after the wait brings it back', async () => {
  let stoppable = null;
  const t = setup([{ drawn: true }, { drawn: true }], undefined, null, { quietMs: 20, gateMs: 5000, yieldMs: 180,
    hold: (n, perturbed, opts) => (n === 1 && perturbed ? new Promise((resolve, reject) => { stoppable = () => reject(new Error('stopped for a visitor')); opts.stop.abort = stoppable; }) : null) }); // 后台第一次收页握在手里：能叫停
  await t.open(ZS);
  await wait(40);
  assert.equal(t.calls.length, 1, 'the background collection is on its way');
  assert.equal(typeof stoppable, 'function', 'it can be stopped');
  t.roles.stopBackground(); // 访客要收页了
  await wait(60);
  let st = t.roles.state();
  assert.deepEqual(st.pages.map((x) => [x.role, x.page, x.failed]), [['admin', '/projects', 'yield']], 'it counts as giving way: ' + JSON.stringify(st.pages));
  assert.ok(!t.lines.some((l) => l.includes('shape rejected')), 'not a rejection: ' + t.lines.join('\n'));
  assert.equal(t.calls.length, 1, 'nothing more is collected');
  t.roles.stopBackground(); // 没有后台在收：什么也不发生
  await wait(200); // 过了那一段
  await t.open(WW);
  await wait(60);
  assert.equal(t.calls.length, 2, 'after the wait the shape is collected again: ' + JSON.stringify(t.calls));
  assert.equal(t.roles.state().ok, 1, 'and published');
});

test('a page in the manifest that this role has not walked to: with the fallback on he may try it once — not twice for the same path inside the wait, not more than three times a role in a minute; trying does not by itself make the page his', async () => {
  const t = setup([], undefined, null, { reachWaitMs: 80, reachWindowMs: 200, reachMax: 3 });
  assert.equal(t.roles.mayReach('admin', '/x'), true);
  assert.equal(t.roles.mayReach('admin', '/x'), false, 'the same path again inside the wait: no');
  assert.equal(t.roles.mayReach('admin', '/y'), true, 'another path: its own try');
  assert.equal(t.roles.mayReach('admin', '/z'), true);
  assert.equal(t.roles.mayReach('admin', '/w'), false, 'three a minute for this role: no more');
  assert.equal(t.roles.mayReach('viewer', '/w'), true, 'another role has its own three');
  assert.equal(t.roles.reachable('admin', '/x'), false, 'a try is not a walk: the page is not his until a page was collected for him');
  await wait(130);
  assert.equal(t.roles.mayReach('admin', '/x'), false, 'the wait for that path is over, but this role has used up its three inside the minute');
  assert.equal(t.roles.mayReach('viewer', '/w'), true, 'a role that has tries left may try that path again once its wait is over');
  await wait(150);
  assert.equal(t.roles.mayReach('admin', '/x'), true, 'the minute is over: three more');
  assert.equal(t.roles.mayReach('admin', '/w'), true);
  assert.equal(t.roles.state().reachTry, 7, 'each try is counted');
});

test('a try that did not collect a page: the shape record that try left behind is withdrawn, so the page does not count as his; the try itself still counts for the wait', async () => {
  const t = setup([{ fail: true }], undefined, null, { reachWaitMs: 80 });
  assert.equal(t.roles.mayReach('admin', '/projects'), true);
  await t.roles.page(ZS, '/projects', false, { perPerson: () => Promise.reject(Object.assign(new Error('collect failed'), { reason: 'collect' })), direct: async () => ({}), filled: (make) => make() }).catch(() => {}); // 这一次没收成：他没拿到页面
  await tick();
  assert.equal(t.roles.reachable('admin', '/projects'), true, 'the failed try left a record behind: a page this role tried is a page it knows');
  t.roles.reachFailed('admin', '/projects'); // 边缘在这一次请求失败时说的（见 edge.js 的 pageFor）
  assert.equal(t.roles.reachable('admin', '/projects'), false, 'withdrawn: he has not really been there');
  assert.equal(t.roles.mayReach('admin', '/projects'), false, 'and the try still counts for the wait');
});
