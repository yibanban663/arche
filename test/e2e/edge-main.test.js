'use strict';
// 整体验收（引擎仓库 docs/role-shape.md 的“验收”一节），带真实引擎：合成源站 + 收 DOM 的引擎 + 边缘进程，都在本机回环上。
// 这里是没有配模板账号的做法：每个角色的第一页由第一个来的人触发收样子（新的浏览器上下文连收两次），别人等这一次。
// 另一个做法（配了模板账号，有人来之前收一遍）见 roles-template.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startStack, pathOfId, until, sleep } = require('../support/stack');

const NO_SCRIPT = (text) => !/<script[\s>]/i.test(text);
const bare = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, ''); // 填好的文档带着边缘自己编的元素编号：比标签之前先去掉
// 发给访客的正文里不许有的：脚本标签、各种框、事件属性、javascript: 一类、引擎改写的外站地址、源站之外的主机名、样式里的外站地址（docs/twelve-hours.md 第 6 条、“停”的第三条）
const NO_OUTSIDE = (text) => !/<script[\s>]/i.test(text) && !/<(iframe|frame|frameset|object|embed|applet|base|link)\b/i.test(text) && !/\son[a-z]+\s*=/i.test(text)
  && !/(?:javascript|vbscript)\s*:/i.test(text) && !/\/m\/[ox]\//.test(text) && !/elsewhere\.example/.test(text) && !/url\(\s*['"]?(?:https?:)?\/\//i.test(text);
// 样式在：引擎对同源的样式表只给一句 @import，正文是边缘去源站取来放进页面的。以前没有这一条断言，样式全丢了也没人发现
const STYLED = (css) => /\.nav\{display:flex/.test(String(css || '')) && !/@import/i.test(String(css || ''));

test('role shapes: the first visitor of a role triggers the collection, everyone else is filled', { timeout: 900000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const open = (who, p) => stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: p } });
  const st = stack.origin.st;
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const pageState = async (role, page) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === role && x.page === page); };
  const a1 = await stack.login('admin1'), a2 = await stack.login('admin2'), v1 = await stack.login('viewer1');

  // 侦察模式：用管理员账号把各页走一遍，学出清单，然后关掉侦察
  for (const p of ['/projects', '/admin', '/chat', '/projects/proj_100']) {
    const r = await open(a1, p);
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    assert.equal(r.json.ok, true, p);
    assert.ok(NO_SCRIPT(r.json.html), 'no script tag in a collected page');
    assert.ok(/data-seen="none"/.test(r.json.html), 'the page ran in a browser context that was new (nothing left from the previous collection)');
    assert.ok(STYLED(r.json.css), p + ': the stylesheet text itself is in the page (the engine only leaves an @import for it; the edge fetches the text): ' + r.json.css.slice(0, 160));
  }
  // docs/twelve-hours.md 第 6 条：按人收的正文也先解析再写回。源站的 /dirty 页带着脚本标签、事件属性、javascript: 链接、外站的图片和框、外站的样式地址
  st.dirty = true;
  const dirty = await open(a1, '/dirty');
  assert.equal(dirty.status, 200, 'learn /dirty' + stack.tail());
  assert.ok(NO_OUTSIDE(dirty.json.html) && NO_OUTSIDE(dirty.json.css), 'the page collected for him has none of it: script tags, frames, event attributes, javascript: links, off-site addresses');
  assert.ok(/text <em[^>]*>here<\/em>/.test(dirty.json.html) && /<a href="\/projects"[^>]*>in site<\/a>/.test(dirty.json.html), 'the harmless parts of that block are still there: ' + dirty.json.html.slice(-300));
  const dirtyDoc = await stack.req('GET', '/dirty', { cookie: a1.cookie });
  assert.equal(dirtyDoc.status, 200);
  assert.ok(NO_OUTSIDE(dirtyDoc.text.slice(dirtyDoc.text.indexOf('<body'))), 'the document put together for the browser is clean too (everything after <body>)');
  assert.ok(/<style data-rbi="1">[^<]*\.nav\{display:flex/.test(dirtyDoc.text), 'the document put together for the browser carries the stylesheet text');
  assert.equal((dirtyDoc.text.match(/<link/gi) || []).length, 0, 'no stylesheet link: styles come from the edge, nothing is pulled from another address');
  assert.equal((dirtyDoc.text.match(/<script[\s>]/gi) || []).length, 1, 'the only script tag is the fixed one');
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/dirty'); return !!x; }, 180000), 'the shape of /dirty was tried' + stack.tail()); // 样子是从净化过的记录里抠的
  st.dirty = false;
  // ①c docs/twelve-hours.md 第 1 条：一边的主区域没画出来，这一对作废，再收一对；不因为这一对进入冷却（还在侦察模式：/jobs 这时才给开）
  const loads = (p) => st.hits['page:' + p] || 0, undrawn = (k) => st.undrawn.add('/jobs#' + (loads('/jobs') + k)); // /jobs 的第几次打开没画完
  undrawn(2); // 这个人的那一页画完了（第 1 次打开）；抠样子的第二份没画完（第 2 次）；再收的一对画完了（第 3、4 次）
  const r0u = (await whole()).stats.renders;
  const u1 = await open(v1, '/jobs');
  assert.equal(u1.json.ok, true, stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('viewer', '/jobs'); return x && !x.failed; }, 180000), 'the shape is built from the pair collected again' + stack.tail());
  assert.equal((await whole()).stats.renders - r0u, 4, 'his page, the pair that was not used, the pair collected again');
  assert.ok(stack.logs.join('').includes('one side was not drawn yet, collected another pair'), 'the log says so');
  // 再收的那一份真实页面还是没画完：这一对同样作废（两份都没画完时两边结构一样，对照不出来——不拿它发布一个没有列表的样子）。
  // 不发布，退回按人收；不进那一段冷却（记的是“很快再收一对”），紧接着来的人照常收一页
  for (const k of [2, 3]) undrawn(k); // 这个人的那一页画完了（第 1 次）；抠样子的第二份、再收的那一份真实页面都没画完（第 2、3 次）
  const r0s = (await whole()).stats.renders;
  const s1 = await open(a2, '/jobs');
  assert.equal(s1.json.ok, true, stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/jobs'); return x && x.failed === 'unfinished'; }, 180000), 'not published' + stack.tail());
  assert.equal((await whole()).stats.renders - r0s, 3, 'his page, the second collection that was not drawn, the real page collected again (not drawn either: the second half of that pair is not even collected)');
  const s2 = await open(a1, '/jobs');
  assert.equal(s2.json.ok, true, stack.tail());
  assert.equal((await whole()).stats.renders - r0s, 4, 'one page for him, nothing more for the shape');
  const unfinishedLine = stack.logs.join('').split('\n').find((l) => l.includes('shape unfinished (another pair will be collected):'));
  assert.ok(unfinishedLine && /again-in=5s/.test(unfinishedLine), 'the log says another pair will be collected (not a rejection): ' + String(unfinishedLine || '').slice(0, 200));
  await sleep(800);
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.ok(st.logins.length === 3, 'nobody else had to log in for the shapes');

  // ① 同一角色的两个账号，样子已经备好时同时打开同一页。
  // 他头一遍（上面学清单的那一遍）走得快：一页的样子刚开头就让给了他接着打开的那一页（lib/roles.js“后台收样子给访客让路”）。
  // 样子是他回来、在页面上停一停的时候抠出来的：再打开一次，等这一页的样子有了，再开下一页
  for (const [p, shaped] of [['/projects', '/projects'], ['/projects/proj_100', '/projects/*'], ['/admin', '/admin']]) {
    assert.equal((await open(a1, p)).status, 200, 'open again ' + p + stack.tail());
    assert.ok(await stack.until(async () => { const x = await pageState('admin', shaped); return x && !x.failed; }, 180000), 'the shape of ' + shaped + ' is built while he stays on the page' + stack.tail());
  }
  assert.equal((await open(a1, '/chat')).status, 200, stack.tail());
  assert.ok(await stack.until(async () => { const x = await pageState('admin', '/chat'); return x && x.failed && x.failed !== 'yield'; }, 180000), 'the page that shows a message body was tried and is not shared' + stack.tail());
  await sleep(5500); // 两个人自己那几份按人留的整页过期
  const before = await whole();
  const [d1, d2] = await Promise.all([open(a1, '/projects'), open(a2, '/projects')]);
  const after = await whole();
  for (const d of [d1, d2]) { assert.equal(d.status, 200, stack.tail()); assert.equal(d.json.ok, true); }
  assert.equal(after.stats.renders, before.stats.renders, 'collection jobs do not grow with the number of people' + stack.tail());
  assert.ok(NO_SCRIPT(d1.json.html) && NO_SCRIPT(d2.json.html), 'neither document has a script tag');
  assert.ok(NO_OUTSIDE(d1.json.html) && NO_OUTSIDE(d2.json.html) && NO_OUTSIDE(d1.json.css) && NO_OUTSIDE(d2.json.css), 'and no off-site resource address');
  assert.ok(STYLED(d1.json.css) && STYLED(d2.json.css), 'both filled documents carry the stylesheet text, taken from the shape: ' + d1.json.css.slice(0, 160));
  assert.ok(d1.json.html.includes('Alpha') && !d1.json.html.includes('Bravo'), 'document 1 has the rows only this account has, and not the other account’s');
  assert.ok(d2.json.html.includes('Bravo') && !d2.json.html.includes('Alpha'), 'document 2 has the rows only this account has, and not the other account’s');
  assert.ok(d1.json.html.includes('Alice Admin') && !d1.json.html.includes('Bob Admin'));
  assert.ok(d2.json.html.includes('Bob Admin') && !d2.json.html.includes('Alice Admin'));
  assert.ok(!/data-xy-id="[0-9]|type="hidden"/.test(d1.json.html) && /data-xy-id="r[0-9]+"/.test(d1.json.html), 'filled documents carry the edge’s own element ids, no engine ids and no hidden fields');
  const shapesFile = path.join(stack.state, 'shapes.json');
  await stack.until(() => { try { return fs.statSync(shapesFile).size > 100; } catch (e) { return false; } }, 15000);
  const disk = fs.readFileSync(shapesFile, 'utf8');
  assert.ok(!/Alpha|Bravo|Aurora|Banner|Alice Admin|Bob Admin|proj_100|proj_200|private answer/.test(disk), 'the shapes file has none of the list texts');
  assert.ok(!/elsewhere\\.example|javascript:/.test(disk), 'and nothing of the dirty block either');

  // ①b 样子填好的那一页（/dirty）也净化过：样子是从净化过的记录里抠出来的，填好之后发出去之前还再走一遍
  const dirtyShape = await pageState('admin', '/dirty');
  assert.ok(dirtyShape && !dirtyShape.failed, 'a shape for /dirty (the records were cleaned before anything was taken out of them): ' + JSON.stringify(dirtyShape) + stack.tail());
  await sleep(5500);
  const d3 = await open(a2, '/dirty');
  assert.equal(d3.status, 200, stack.tail());
  assert.ok(/data-xy-id="r[0-9]+"/.test(d3.json.html) && NO_OUTSIDE(d3.json.html) && NO_OUTSIDE(d3.json.css) && /text <em[^>]*>here<\/em>/.test(d3.json.html), 'filled from the shape: clean too' + stack.tail());
  assert.ok(STYLED(d3.json.css) && /\.dirty em\s*\{\s*color:\s*blue/.test(d3.json.css), 'the shape kept the page’s own style block and the stylesheet text: ' + d3.json.css.slice(0, 200));

  // ② 另一个角色：拿不到上一角色的样子；只有上一角色才有的路径，不把上一角色的文档填给这个人
  assert.ok(d1.json.html.includes('href="/admin"'), 'the admin’s own navigation has the Admin link');
  const denied = await open(v1, '/admin');
  assert.equal(denied.status, 404, 'a path only the admin role has is not offered to the viewer');
  // 这个角色还没有样子的页：两个人同时来。第一个来的人照常为他收一页（顺手抠样子），另一个等这一次；谁也拿不到第一个人那一页
  const v2 = await stack.login('viewer2');
  const vr0 = (await whole()).stats.renders;
  const [w1, w2] = await Promise.all([open(v1, '/projects'), open(v2, '/projects')]);
  for (const w of [w1, w2]) { assert.equal(w.status, 200, stack.tail()); assert.ok(NO_SCRIPT(w.json.html)); }
  assert.ok((w1.json.html.includes('Victor') && !w1.json.html.includes('Willow') && w2.json.html.includes('Willow') && !w2.json.html.includes('Victor')) || (w2.json.html.includes('Victor') && !w2.json.html.includes('Willow') && w1.json.html.includes('Willow') && !w1.json.html.includes('Victor')), 'each one gets his own rows and nobody else’s');
  assert.ok(await stack.until(async () => { const x = await pageState('viewer', '/projects'); return x && !x.failed; }, 180000), 'the viewer gets a shape of his own role' + stack.tail());
  assert.equal((await whole()).stats.renders - vr0, 2, 'one page for the first visitor + one more collection for the shape, however many people come' + stack.tail());
  await sleep(5500);
  const vp = await open(v1, '/projects');
  assert.ok(vp.json.html.includes('Victor') && !vp.json.html.includes('Alpha') && !/href="\/admin"/.test(vp.json.html), 'his page shows his rows and no admin navigation');
  assert.equal((await open(v1, '/projects/proj_400')).status, 200);
  assert.ok(await stack.until(async () => { const x = await pageState('viewer', '/projects/*'); return !!x; }, 180000), 'detail shape of the viewer role' + stack.tail());
  await sleep(5500);
  const vd = await open(v1, '/projects/proj_100'); // 管理员的项目，用查看者的凭证去取：源站不给，页面上也不留下管理员那一页的原文
  assert.ok(!vd.json.html.includes('Alpha') && !vd.json.html.includes('Alice Admin'), 'another role’s document is never filled for this person');
  const adminShape = (await pageState('viewer', '/admin'));
  assert.equal(adminShape, undefined, 'the viewer role has no shape of the admin page');

  // ③ 登录页仍是一份共用文档，不按人收
  assert.equal((await stack.req('GET', '/login')).status, 200);
  const l0 = (await whole()).stats.renders;
  for (let i = 0; i < 3; i++) assert.equal((await stack.req('GET', '/login')).status, 200);
  assert.equal((await whole()).stats.renders, l0, 'the login page is one shared document');

  // ④ 清单里没有的接口，填数据时也不转
  assert.equal(st.hits['/api/notifications/count'] || 0, 0);
  assert.equal((await open(a1, '/projects?n=1')).status, 200);
  await sleep(5500);
  const n2 = await open(a2, '/projects?n=1');
  assert.equal(n2.status, 200);
  assert.equal(st.hits['/api/notifications/count'] || 0, 0, 'an API that is not in the manifest is never fetched');

  // ⑤ 会话消息的正文：不进样子，不从样子填进任何文档。显示正文的页面抠不干净，不共用（退回按人收页，只给他自己看的那一页）
  const chat = await pageState('admin', '/chat');
  assert.ok(chat && chat.failed, 'the page that shows a message body is not shared' + stack.tail());
  const c2 = await open(a2, '/chat');
  assert.equal(c2.status, 200);
  assert.ok(c2.json.html.includes('private answer for Bob Admin') && !c2.json.html.includes('private answer for Alice Admin'), 'per person: his own page and nobody else’s');
  assert.ok(!fs.readFileSync(shapesFile, 'utf8').includes('private answer'), 'no message body in the shapes file');

  // ⑥ 从填好的页面发来的操作：先拿这个人真实收下来的页面对骨架，一样才重放
  const hits = () => st.hits['/api/projects?offset=3&limit=2'] || 0;
  await sleep(5500);
  const f2 = await open(a2, '/projects');
  assert.ok(f2.json.html.includes('Bravo'));
  const more = pathOfId(f2.json.html, 'more');
  assert.ok(more, 'the button is in the filled page');
  const h0 = hits();
  const act = await stack.req('POST', '/rbi/act', { cookie: a2.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
  assert.equal(act.json.ok, true, stack.tail());
  assert.equal(act.json.drop, undefined, 'same skeleton: the click is replayed (filled: ' + require('../../edge/lib/shape').skelOfHtml(f2.json.html).slice(0, 400) + ' | real: ' + require('../../edge/lib/shape').skelOfHtml(act.json.html).slice(0, 400) + ')');
  assert.equal(hits(), h0 + 1, 'the click reached the origin page once');
  assert.ok(act.json.html.includes('Beech'), 'the page after "Load more"');
  st.rich = true; // 源站多了一条横幅：真实页面和填好的那份骨架不一样了
  await sleep(5500);
  await open(a2, '/projects');
  const act2 = await stack.req('POST', '/rbi/act', { cookie: a2.cookie, body: { base: '/projects', actions: [{ kind: 'click', path: more }] } });
  st.rich = false;
  assert.equal(act2.json.ok, true, stack.tail());
  assert.equal(act2.json.drop, true, 'different skeleton: the click is not replayed');
  assert.ok(act2.json.html.includes('New features are available'), 'he gets his real page instead');
  assert.equal(hits(), h0 + 1, 'nothing reached the origin page');

  // ⑦ 带编号的页面：编号取自访客自己的地址，不收页
  await sleep(5500);
  const r0 = (await whole()).stats.renders;
  const det = await open(a1, '/projects/proj_101');
  assert.ok(bare(det.json.html).includes('<h1>Aurora</h1>'), 'his own project, by the id in his own address');
  assert.equal((await whole()).stats.renders, r0, 'no collection for a page whose shape is ready' + stack.tail());

  // ⑧ 操作员把一页标成“按人收”（docs/standing.md：两个账号核对不过的页，样子作废、退回按人收）：样子还在也不用，照常为每个人收；
  //    取消以后又是填的
  const setPerPerson = (page, on) => stack.admin('POST', '/rbi/admin/per-person', { page, on });
  assert.equal((await stack.admin('POST', '/rbi/admin/per-person', { page: '/' + 'z'.repeat(220), on: true })).status, 400, 'an absurdly long page is not accepted'); // 不是十六进制：长标识会被记成 *
  assert.equal((await setPerPerson('/projects', true)).status, 200);
  await sleep(5500);
  const r8 = (await whole()).stats.renders;
  const mine8 = await open(a2, '/projects');
  assert.equal(mine8.status, 200, stack.tail());
  assert.ok(mine8.json.html.includes('Bravo') && /data-xy-id="[0-9]+"/.test(mine8.json.html), 'collected for him, although the shape is still there');
  assert.equal((await whole()).stats.renders, r8 + 1, 'one collection for him, none for the shape');
  assert.equal((await setPerPerson('/projects', false)).status, 200);
  await sleep(5500);
  const back8 = await open(a2, '/projects');
  assert.ok(/data-xy-id="r[0-9]+"/.test(back8.json.html), 'filled again once it is turned off' + stack.tail());
});
