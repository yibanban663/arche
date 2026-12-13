'use strict';
// 样子的纯计算部分（不碰网络、不碰浏览器）：两份收下来的页 → 样子；样子 + 访客自己的接口答复 → 填好的页。
// 对应 docs/role-shape.md 的“怎么把数据从整页里抠出去”“真人来了怎么填”“隔离”。数据都是合成的。
//   两份怎么来：两个账号各一页（pair）；只有一个账号时第二页看到的是换了数据的答复（single，见 lib/perturb.js）
//   对不上（两次不一样、又对不到答复的哪个值）的文字：不留空，整页不共用——访客看到缺内容的页，不如照常给他收一页
const test = require('node:test');
const assert = require('node:assert/strict');
const shape = require('../../edge/lib/shape');
const html = require('../../edge/lib/html');
const perturb = require('../../edge/lib/perturb');

const star = (seg) => /^(?:[0-9a-f-]{12,}|\d+|[a-z]+_\d+)$/i.test(seg);
const shapePath = (p) => '/' + String(p || '/').split('/').filter(Boolean).map((raw) => { let seg = raw; try { seg = decodeURIComponent(raw); } catch (e) {} return star(seg) ? '*' : seg; }).join('/');
const ZS = { id: 'u_1', display_name: 'Zhang San', role: 'admin', username: 'zs' }, LS = { id: 'u_2', display_name: 'Li Si', role: 'admin', username: 'ls' }, WW = { id: 'u_9', display_name: 'Wang Wu', role: 'admin', username: 'ww' };
const item = (n, status, i, owner) => ({ id: 'proj_' + i, name: n, status, owner });
const label = (it) => (it.status === 'active' ? 'active' : 'Archived'); // 页面脚本照状态写出来的字：答复里没有这个字
const BASE = { title: 'Projects · Acme', css: 'body{font-family:sans-serif}', docType: '<!DOCTYPE html>', docAttrs: 'lang="en"', docClass: '', docStyle: '', bodyClass: 'theme-light', bodyAttrs: '', bodyStyleAttr: '' };
// 填好的文档：每个元素带着边缘自己编的号（r 加序号），没有引擎的编号
const bare = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, ''); // 填好的文档带着边缘自己编的元素编号：比标签之前先去掉
const OWN_IDS = (htmlText) => !/data-xy-id="[0-9]/.test(htmlText) && /data-xy-id="r[0-9]+"/.test(htmlText) && !/type="hidden"/.test(htmlText);
const noSecrets = (text) => { for (const s of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zhang San', 'Li Si', 'proj_12', 'proj_34', 'proj_45', 'proj_56', 'proj_78', 'proj_90', 'csrf-u_', 'First project', 'Third project']) assert.ok(text.indexOf(s) < 0, 'leaked: ' + s); };

// 一张合成页：外壳（导航、页脚）+ 一张表。表里的行来自接口答复的 items 数组，格子里是答复里原样的值
// （computed = 状态那一格是脚本照状态写出来的字）
function pageOf(me, list, extra, computed) {
  const rows = list.items.map((it) => `<tr data-xy-id="9" class="row${it.sel ? ' selected' : ''}"><td>${it.name}</td><td>${computed ? label(it) : it.status}</td><td><a href="/projects/${it.id}" data-xy-id="10">Open</a></td><td class="own">Owner: ${it.owner}</td></tr>`).join('\n    ');
  return Object.assign({}, BASE, { html: `<nav class="nav">\n  <a href="/" data-xy-id="1">Home</a>\n  <a href="/projects" data-xy-id="2">Projects</a>\n  <span class="who" data-xy-id="3">${me.display_name}</span>\n  <input type="hidden" name="csrf" value="csrf-${me.id}" data-xy-id="4">\n${extra || ''}</nav>\n<table class="tbl">\n  <thead><tr><th>Name</th><th>Status</th><th></th><th></th></tr></thead>\n  <tbody>\n    ${rows}\n  </tbody>\n</table>\n<div class="foot">Version 1.2.3</div>` });
}
const meOf = (user) => ({ id: user.id, display_name: user.display_name, role: user.role });
const listOf = (items) => ({ items, total: items.length });
const rec = (me, list, more, extra, computed, path) => shape.makeRecord({ role: me.role, path: path || '/projects', page: pageOf(me, list, extra, computed), calls: [].concat([{ url: '/auth/me', body: JSON.stringify(me) }], more || [], [{ url: '/api/projects?page=1&page_size=20', body: JSON.stringify(list) }]), star });
const A_ITEMS = [Object.assign(item('Alpha', 'active', 12, 'Zhang San'), { sel: true }), item('Beta', 'archived', 34, 'Zhang San')];
const B_ITEMS = [item('Gamma', 'active', 56, 'Li Si'), item('Delta', 'active', 78, 'Li Si'), item('Epsilon', 'active', 90, 'Li Si')];
const C_ITEMS = [item('Zeta', 'active', 77, 'Wang Wu'), item('Eta', 'active', 88, 'Wang Wu')];
const jsonOf = (user, items) => [{ id: user.id, display_name: user.display_name, role: user.role }, { items, total: items.length }];
// 同一个账号的第二次收页：交给那一页的答复换成了另一份数据（lib/perturb.js），页面照换过的数据渲染
function again(me, list, more, extra, computed, path) {
  const p = perturb.create();
  p.keep = me.role;
  const swap = (c) => { let d = null; try { d = JSON.parse(c.body); } catch (e) {} return { url: c.url, body: JSON.stringify(d && typeof d === 'object' ? p.json(d) : d) }; };
  return rec(p.json(me), p.json(list), (more || []).map(swap), extra, computed, path);
}
const single = (a, b, o) => shape.extract(a, b, 'single', Object.assign({ shape: shapePath, pathShape: '/projects', perturbed: true, tzMin: 480 }, o || {})); // 页面在东八区
const pair = (a, b, o) => shape.extract(a, b, 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, o || {}));

test('two accounts of one role: the shape keeps the shell, the rows become a list, everything of either account is gone', () => {
  const s = pair(rec(meOf(ZS), listOf(A_ITEMS)), rec(meOf(LS), listOf(B_ITEMS)));
  assert.equal(s.stats.lists, 1, 'one list');
  assert.ok(s.stats.slots >= 5, 'slots for the name, the status, the link, the owner, the display name…');
  const dumped = JSON.stringify(s);
  noSecrets(dumped);
  assert.ok(dumped.includes('Version 1.2.3') && dumped.includes('Projects'), 'the shell text stays');
  assert.deepEqual(s.links.sort(), ['/', '/projects', '/projects/*'].sort());
  assert.deepEqual(s.needed, [0, 1], 'both APIs are used by slots');
  // 另一个人来了：用他自己的答复填
  const out = shape.fillShape(s, { json: jsonOf(WW, C_ITEMS), pathSegs: shape.segsOf('/projects'), scrub: null });
  assert.ok(out.html.includes('Zeta') && out.html.includes('Eta'), 'his own rows');
  assert.ok(out.html.includes('Wang Wu'), 'his own display name');
  assert.ok(out.html.includes('href="/projects/proj_77"') && out.html.includes('href="/projects/proj_88"'), 'links carry his own ids');
  assert.ok(out.html.includes('Owner: Wang Wu'), 'composite text is filled around the fixed part');
  assert.equal((out.html.match(/<tr[ >]/g) || []).length, 3, 'header + his two rows');
  noSecrets(out.html);
  assert.ok(OWN_IDS(out.html) && !/selected/.test(out.html), 'the edge’s own element ids, no engine ids, no hidden fields, no class only one account has');
  assert.equal((out.html.match(/data-xy-id="r[0-9]+"/g) || []).length, (out.html.match(/<[a-z][^>]*>/gi) || []).length, 'every element has one');
  assert.equal(out.bodyClass, 'theme-light'); assert.equal(out.docAttrs, 'lang="en"'); assert.equal(out.title, 'Projects · Acme');
  assert.ok(!/<script[\s>]/i.test(out.html));
  assert.equal(out.unbound, undefined);
});

test('one account, the second collection sees other data: the same result; a text with several candidate places binds to exactly one', () => {
  const s = single(rec(meOf(ZS), listOf(A_ITEMS)), again(meOf(ZS), listOf(A_ITEMS)));
  assert.equal(s.stats.lists, 1, 'the table is a list (the second page has one row less: the row count is data as well)');
  assert.ok(!/"alt"/.test(JSON.stringify(s)), 'the fake data tells which place each text comes from, so no candidate lists');
  noSecrets(JSON.stringify(s));
  const out = shape.fillShape(s, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null });
  assert.ok(out.html.includes('Zeta') && out.html.includes('Wang Wu'));
  noSecrets(out.html);
  // 来的人行数不一样：照他的答复重复那一行
  const three = C_ITEMS.concat([item('Theta', 'archived', 99, 'Wang Wu')]);
  const more = shape.fillShape(s, { json: jsonOf(WW, three), pathSegs: [], scrub: null });
  assert.ok(more.html.includes('Theta') && more.html.includes('href="/projects/proj_99"'), 'his third row');
  assert.equal((more.html.match(/<tr[ >]/g) || []).length, 4, 'header + his three rows');
  noSecrets(more.html);
});

test('each way of getting two pages has its precondition: one account twice needs the second one collected with other data; two accounts means two accounts', () => {
  assert.throws(() => shape.extract(rec(meOf(ZS), listOf(A_ITEMS)), rec(meOf(ZS), listOf(A_ITEMS)), 'single', { shape: shapePath }), (e) => e.reason === 'unperturbed', 'the same data twice proves nothing');
  const a = rec(meOf(ZS), listOf(A_ITEMS));
  assert.throws(() => shape.extract(a, a, 'pair', { shape: shapePath }), (e) => e.reason === 'accounts');
});

test('a block that is on one side only (a banner, a drawer) is cut out of the shape; a text that differs and cannot be bound is left empty — the rest of the page is still shared', () => {
  const b = again(meOf(ZS), listOf(A_ITEMS));
  b.doc.c[2].c.push({ tag: 'div', a: [], c: [{ t: 'text', v: 'Loaded 3 seconds ago' }] }); // 第二次收的时候页面上多一块
  const s1 = single(rec(meOf(ZS), listOf(A_ITEMS)), b);
  assert.equal(s1.stats.lists, 1, 'the main list is still a list');
  assert.ok(!JSON.stringify(s1).includes('Loaded'), 'a block the other collection has is simply not in the shape');
  const a2 = rec(meOf(ZS), listOf(A_ITEMS));
  a2.doc.c[2].c.push({ tag: 'div', a: [], c: [{ t: 'text', v: 'Loaded 3 seconds ago' }] }); // 这一边多一块
  const s1b = single(a2, again(meOf(ZS), listOf(A_ITEMS)));
  assert.equal(s1b.stats.lists, 1, 'the main list is still a list');
  assert.ok(!JSON.stringify(s1b).includes('Loaded') && s1b.notes.some((x) => /\/5 cut div\. size=1$/.test(x)), 'the extra block is cut out of the shape; the notes say where (position and size only): ' + s1b.notes.join(' | '));
  const out1 = shape.fillShape(s1, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null });
  assert.ok(out1.html.includes('Zeta') && out1.html.includes('Wang Wu') && !out1.html.includes('Loaded'), 'the visitor gets the page without that block');
  const c = rec(meOf(ZS), listOf(A_ITEMS));
  html.kids(c.doc.c[2])[0].c.find((n) => n.tag === 'span').c[0].v = 'Zhang San!'; // 页面给名字添了个符号：对不到答复的哪个值
  const s2 = single(c, again(meOf(ZS), listOf(A_ITEMS)));
  assert.ok(s2.stats.blanked >= 1 && !JSON.stringify(s2).includes('Zhang San'), 'that cell is left empty; nothing of the account stays');
  assert.ok(bare(shape.fillShape(s2, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null }).html).includes('<span class="who"></span>'), 'empty for the visitor too');
  const d = rec(meOf(LS), listOf(B_ITEMS));
  d.doc.c[2].c.push({ tag: 'div', a: [['class', 'banner']], c: [{ t: 'text', v: 'Welcome, Li Si' }] });
  const s3 = pair(rec(meOf(ZS), listOf(A_ITEMS)), d);
  assert.ok(s3.stats.lists === 1 && !JSON.stringify(s3).includes('Welcome') && !JSON.stringify(s3).includes('banner'), 'two accounts: the banner only one of them has is cut');
});

test('residual scan: a JSON string with no usable pointer that stays in the page refuses the whole page', () => {
  const more = [{ url: '/api/pins', body: JSON.stringify([{ name: 'Shared Project Name' }, { name: 'Shared Project Name' }]) }];
  const extra = '<div class="pin">Shared Project Name</div>';
  const a = rec(meOf(ZS), listOf([item('Alpha', 'active', 12, 'Zhang San')]), more, extra);
  assert.throws(() => pair(a, rec(meOf(LS), listOf([item('Gamma', 'active', 56, 'Li Si')]), more, extra)), (e) => e.reason === 'residue' && e.at.length < 40);
});

test('one account with other data the second time: a text that did not change is the page’s own, even when the answer happens to contain the same value (the site name in the title)', () => {
  const page = (site, title) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify({ site, user: 'Zhang San' }) }], page: { title, css: '', docAttrs: '', bodyClass: '', html: `<b>${site}</b><i>${title}</i><u>user</u>` }, star });
  const s = single(page('Acme', 'Acme'), page('Xycccccccqz', 'Acme'));
  // 站点名是页面照答复写的：换了数据它就变了 → 槽。标题是文档里带的：没变 → 页面自己的字
  const out = shape.fillShape(s, { json: [{ site: 'Acme', user: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<b>Acme</b><i>Acme</i>') && out.title === 'Acme', JSON.stringify(out.html));
  assert.ok(!JSON.stringify(s).includes('Zhang San'), 'the account’s own value from the answer is not in the shape');
});

test('the display name in the navigation is bound to the current-user answer, not to the owner column of some row', () => {
  const s = pair(rec(meOf(ZS), listOf(A_ITEMS)), rec(meOf(LS), listOf(B_ITEMS)));
  const who = s.doc.c[2].c[0].c.find((n) => n.e === 'span');
  assert.deepEqual(who.c[0].x, [{ k: 0, ptr: '/display_name' }]);
});

// 带编号的页：名字、说明、负责人、编辑链接。接口是「当前用户」、这一页那个对象，外加登录结果
const detailPage = (me, it) => ({ title: it.name, css: '', docType: '', docAttrs: '', docClass: '', docStyle: '', bodyClass: '', bodyAttrs: '', bodyStyleAttr: '', html: `<nav><span class="who">${me.display_name}</span></nav><main><h1>${it.name}</h1><p class="desc">${it.desc}</p><p class="own">Owner: ${it.owner}</p><a href="/projects/${it.id}/edit" data-xy-id="5">Edit</a></main>` });
const detail = (me, it, path) => shape.makeRecord({ role: me.role, path: path || '/projects/' + it.id, star, page: detailPage(me, it), calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/projects/' + it.id, body: JSON.stringify(it) }, { url: shape.LOGIN_API, body: JSON.stringify({ display_name: me.display_name, username: me.username, role: me.role }) }] });
const detailAgain = (me, it) => { const p = perturb.create(); p.keep = me.role; const me2 = p.json(me), it2 = p.json(it); return shape.makeRecord({ role: me.role, path: '/projects/' + it.id, star, page: detailPage(me2, it2), calls: [{ url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/projects/' + it.id, body: JSON.stringify(it2) }, { url: shape.LOGIN_API, body: JSON.stringify({ display_name: p.mark(), username: p.mark(), role: me.role }) }] }); };
const IT1 = { id: 'proj_12', name: 'Alpha', desc: 'First project', owner: 'Zhang San' }, IT2 = { id: 'proj_45', name: 'Gamma', desc: 'Third project', owner: 'Li Si' };

test('detail pages (an id in the path): the API address takes the id from the visitor’s own path', () => {
  const s = pair(detail(ZS, IT1), detail(LS, IT2), { pathShape: '/projects/*' });
  assert.ok(JSON.stringify(s.apis[1]).includes('{"path":1}'), 'the API address is a template over the path id');
  assert.equal(shape.resolveUrl(s.apis[1], shape.segsOf('/projects/proj_99'), {}), '/api/projects/proj_99');
  const it = { id: 'proj_99', name: 'Zeta', desc: 'Ninth project', owner: 'Wang Wu' };
  const out = shape.fillShape(s, { json: [meOf(WW), it, { display_name: 'Wang Wu', username: 'ww', role: 'admin' }], pathSegs: shape.segsOf('/projects/proj_99'), scrub: null });
  assert.ok(bare(out.html).includes('<h1>Zeta</h1>') && out.html.includes('Ninth project') && out.html.includes('/projects/proj_99/edit') && out.html.includes('Owner: Wang Wu'));
  assert.equal(out.title, 'Zeta');
  noSecrets(out.html);
  assert.equal(out.unbound, undefined);
});

test('two accounts: one text that could come from several places (his name is also the owner) is filled when they agree for this person; when they do not, the edge collects a page for him', () => {
  const s = pair(detail(ZS, IT1), detail(LS, IT2), { pathShape: '/projects/*' });
  const own = shape.fillShape(s, { json: [meOf(WW), { id: 'proj_77', name: 'Zeta', desc: 'Seventh project', owner: 'Wang Wu' }, { display_name: 'Wang Wu', username: 'ww', role: 'admin' }], pathSegs: shape.segsOf('/projects/proj_77'), scrub: null });
  assert.ok(bare(own.html).includes('<span class="who">Wang Wu</span>') && own.html.includes('Owner: Wang Wu') && own.unbound === undefined, 'his own project: name and owner both filled');
  // 他打开别人负责的那一页：两处对不上，说不清哪一处是哪一处，不留任何一处的原文
  const other = shape.fillShape(s, { json: [meOf(WW), { id: 'proj_56', name: 'Gamma', desc: 'Sixth project', owner: 'Li Si' }, { display_name: 'Wang Wu', username: 'ww', role: 'admin' }], pathSegs: shape.segsOf('/projects/proj_56'), scrub: null });
  assert.ok(other.unbound >= 2 && bare(other.html).includes('<span class="who"></span>'), 'the edge is told to collect a page for this person instead');
  assert.ok(!/Wang Wu|Li Si/.test(other.html));
});

test('one account with other data the second time: the fake data says which place each text comes from — even someone else’s project is filled correctly', () => {
  const s = single(detail(ZS, IT1), detailAgain(ZS, IT1), { pathShape: '/projects/*' });
  noSecrets(JSON.stringify(s));
  assert.ok(!/"alt"/.test(JSON.stringify(s)));
  const other = shape.fillShape(s, { json: [meOf(WW), { id: 'proj_56', name: 'Gamma', desc: 'Sixth project', owner: 'Li Si' }, { display_name: 'Wang Wu', username: 'ww', role: 'admin' }], pathSegs: shape.segsOf('/projects/proj_56'), scrub: null });
  assert.ok(other.unbound === undefined && bare(other.html).includes('<span class="who">Wang Wu</span>') && other.html.includes('Owner: Li Si'), 'his own name in the navigation, the real owner in the page');
  assert.ok(other.html.includes('/projects/proj_56/edit'));
  assert.ok(JSON.stringify(s.apis[1]).includes('{"path":1}'), 'numbers and ids in the API address are slots over the path too');
});

test('text the page computes (a label written from a status, a formatted amount, the beginning of a longer text) cannot be filled → that cell is left empty and the rest is shared, with either way', () => {
  const one = rec(meOf(ZS), listOf(A_ITEMS), null, null, true), two = rec(meOf(LS), listOf([item('Gamma', 'active', 56, 'Li Si'), item('Delta', 'active', 78, 'Li Si')]), null, null, true);
  const s = pair(one, two);
  assert.equal(s.stats.lists, 1, 'two accounts: the table is still a list');
  const out = shape.fillShape(s, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<td>Zeta</td><td></td><td><a href="/projects/proj_77">Open</a></td><td class="own">Owner: Wang Wu</td></tr>'), 'the name, the link and the owner are filled, the label is empty: ' + bare(out.html));
  const line = s.notes.find((x) => /blank-cell side=A /.test(x)) || '';
  assert.ok(/ side=A row=1\/2 shown=8 filled=8 shownInJson=false /.test(line), 'the notes say which row did not match (lengths only): ' + line);
  assert.ok(!JSON.stringify(s).includes('Archived') && !line.includes('Archived'), 'the computed label is nowhere');
  const s1 = single(one, again(meOf(ZS), listOf(A_ITEMS), null, null, true));
  assert.equal(s1.stats.lists, 1);
  assert.ok(bare(shape.fillShape(s1, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null }).html).includes('<td>Zeta</td><td></td>'), 'with one account too');
  // 格式化过的金额：真页上 “1,234.56”，换了数据的页上 “9,000,001.50”。缺省对不到答复的哪个值，这一格留空；
  // 开了认（RBI_SHAPE_TEXT，这里给 text: true）：两份认得出是同一个值、同一种写法，是槽（下一条用例管它）
  const money = (amount, text) => shape.makeRecord({ role: 'admin', path: '/wallet', calls: [{ url: '/api/wallet', body: JSON.stringify({ amount }) }], page: { title: 'Wallet', css: '', docAttrs: '', bodyClass: '', html: '<b>' + text + '</b>' }, star });
  const m = single(money(1234.56, '1,234.56'), money(9000001.5, '9,000,001.50'));
  assert.equal(m.stats.blanked, 1);
  assert.equal(bare(shape.fillShape(m, { json: [{ amount: 42.5 }], pathSegs: [], scrub: null }).html), '<b></b>', 'empty: the visitor is not shown an amount of somebody else');
  const m2 = single(money(1234.56, '1,234.56'), money(9000001.5, '9,000,001.50'), { text: true });
  assert.deepEqual([m2.stats.blanked, m2.stats.nums], [0, 1]);
  assert.equal(bare(shape.fillShape(m2, { json: [{ amount: 42.5 }], pathSegs: [], scrub: null }).html), '<b>42.50</b>', 'with it on: the visitor’s own amount, written the way the page writes it');
  // 正文一类的长文字（不做成槽）截出来的摘要
  const long = 'This is the opening of a long description that the page cuts off after a few words. '.repeat(4);
  const notes = (note, text) => shape.makeRecord({ role: 'admin', path: '/notes', calls: [{ url: '/api/notes', body: JSON.stringify({ id: 7, body: note }) }], page: { title: 'Notes', css: '', docAttrs: '', bodyClass: '', html: '<h1>Notes</h1><p class="preview">' + text + '</p>' }, star });
  const n1 = single(notes(long, long.slice(0, 50)), notes('Xybcccccqz', 'Xybcccccqz'));
  assert.ok(n1.stats.blanked === 1 && bare(shape.fillShape(n1, { json: [{ id: 7, body: 'x'.repeat(300) }], pathSegs: [], scrub: null }).html) === '<h1>Notes</h1><p class="preview"></p>', 'the excerpt is left empty');
  assert.equal(pair(notes(long, long.slice(0, 50)), notes('A completely different description written by somebody else with other words', 'A completely different description written by s')).stats.blanked, 1);
});

test('numbers the page writes in its own way — thousands separators, a fixed number of decimals, a percent sign, a plus in front of a positive number, with fixed text around them — are slots too: the two collections must agree on which value it is and on the way of writing; the visitor sees his own value written the same way', () => {
  // 这一条里的两份都开着认（RBI_SHAPE_TEXT：这里给 text: true）。缺省是关的——关着时这种格子照旧留空，见上一条用例
  const on = { text: true }, pair = (a, b) => shape.extract(a, b, 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, on)), single = (a, b) => shape.extract(a, b, 'single', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, on));
  const money = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // 1,234.56、42.00
  const pct = (n) => (n * 100).toFixed(1) + '%'; // 12.5%
  // 一格一个标签（h2、p、b、i）：挨着的同一种元素有三四个、其中两个带着数据，会被当成“对不上数组的数据行”整串留空（见 tree.js 的 rowsChain）
  const page = (w) => `<h2 class="bal">Balance: ${money(w.balance)}</h2><p class="rate">Success rate ${pct(w.rate)}</p><b class="chg">Change: ${w.change > 0 ? '+' : ''}${money(w.change)}</b><i class="score">Score ${w.score}</i>`;
  const wallet = (me, w, html) => shape.makeRecord({ role: me.role, path: '/wallet', page: { title: 'Wallet', css: '', docAttrs: '', bodyClass: '', html: html || page(w) }, calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/wallet', body: JSON.stringify(w) }], star });
  const fill = (s, w) => bare(shape.fillShape(s, { json: [meOf(WW), w], pathSegs: [], scrub: null }).html);
  // 整页里的（不在列表行里）
  const s = pair(wallet(ZS, { balance: 1234.56, rate: 0.125, change: 12.5, score: 700 }), wallet(LS, { balance: 234.5, rate: 0.2, change: -7.25, score: 900 }));
  assert.deepEqual([s.stats.lists, s.stats.blanked, s.stats.nums], [0, 0, 3], 'nothing is left empty; three cells are numbers written the page’s way: ' + s.notes.join(' | '));
  noSecrets(JSON.stringify(s));
  assert.ok(!JSON.stringify(s).includes('1,234') && !JSON.stringify(s).includes('234.50') && !JSON.stringify(s).includes('7.25'), 'no digit of either account is in the shape');
  assert.equal(fill(s, { balance: 42, rate: 0.0567, change: -3, score: 400 }), '<h2 class="bal">Balance: 42.00</h2><p class="rate">Success rate 5.7%</p><b class="chg">Change: -3.00</b><i class="score">Score 400</i>', 'his own values, written the way the page writes them (a negative number never gets the plus)');
  assert.equal(fill(s, { rate: 0.5, change: 0, score: 1 }), '<h2 class="bal">Balance: </h2><p class="rate">Success rate 50.0%</p><b class="chg">Change: 0.00</b><i class="score">Score 1</i>', 'a value he has no number for: the cell is empty, the others are filled (zero does not get the plus)');
  assert.equal(fill(JSON.parse(JSON.stringify(s)), { balance: 42, rate: 0.0567, change: -3, score: 400 }), '<h2 class="bal">Balance: 42.00</h2><p class="rate">Success rate 5.7%</p><b class="chg">Change: -3.00</b><i class="score">Score 400</i>', 'the shape as it comes back from disk (written while the switch was on) fills the same with the switch off: filling reads only what the slot itself recorded');
  // 同一个账号收两次，第二份的数据换过了
  const one = single(wallet(ZS, { balance: 1234.56, rate: 0.125, change: 12.5, score: 700 }), wallet(ZS, { balance: 9000001.5, rate: 0.5, change: -9000002.25, score: 9000003 }));
  assert.deepEqual([one.stats.blanked, one.stats.nums], [0, 3], one.notes.join(' | '));
  assert.equal(fill(one, { balance: 42, rate: 0.0567, change: -3, score: 400 }), '<h2 class="bal">Balance: 42.00</h2><p class="rate">Success rate 5.7%</p><b class="chg">Change: -3.00</b><i class="score">Score 400</i>');
  // 列表行里的：每一行拿它自己的答复再核一遍
  const deals = (me, list) => shape.makeRecord({ role: me.role, path: '/deals', page: { title: 'Deals', css: '', docAttrs: '', bodyClass: '', html: `<table><tbody>${list.map((it) => `<tr><td>${it.name}</td><td class="amt">${money(it.amount)}</td><td class="pct">${pct(it.rate)}</td></tr>`).join('')}</tbody></table>` }, calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/deals', body: JSON.stringify({ deals: list }) }], star });
  const r = pair(deals(ZS, [{ name: 'Alpha', amount: 1234567.5, rate: 0.125 }, { name: 'Beta', amount: 9876, rate: 0.5 }, { name: 'Gamma', amount: 42, rate: 0.333 }]), deals(LS, [{ name: 'Delta', amount: 2345678, rate: 0.25 }, { name: 'Epsilon', amount: 1234.25, rate: 0.075 }]));
  assert.deepEqual([r.stats.lists, r.stats.blanked, r.stats.nums], [1, 0, 2], 'a list; its two number cells are slots: ' + r.notes.join(' | '));
  noSecrets(JSON.stringify(r));
  assert.equal(fill(r, { deals: [{ name: 'Zeta', amount: 7, rate: 0.5 }, { name: 'Eta', amount: 1234567.891, rate: 1 }] }), '<table><tbody><tr><td>Zeta</td><td class="amt">7.00</td><td class="pct">50.0%</td></tr><tr><td>Eta</td><td class="amt">1,234,567.89</td><td class="pct">100.0%</td></tr></tbody></table>', 'each row with its own values, rounded the way the page rounds');
  // 好几个值都说得通：整页里的说不清是哪一个，留空；行里的都记上，这个人的这几个值一样才填，不一样留空
  const both = (w) => `<b>${money(w.amount)}</b>`;
  const amb = pair(wallet(ZS, { amount: 1234.56, mirror: 1234.56 }, both({ amount: 1234.56 })), wallet(LS, { amount: 234.5, mirror: 234.5 }, both({ amount: 234.5 })));
  assert.deepEqual([amb.stats.blanked, amb.stats.nums], [1, 0], 'two values explain the text in both collections');
  const twins = (me, list) => shape.makeRecord({ role: me.role, path: '/deals', page: { title: 'Deals', css: '', docAttrs: '', bodyClass: '', html: `<ul>${list.map((it) => `<li><i>${it.name}</i><b>${money(it.amount)}</b></li>`).join('')}</ul>` }, calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/deals', body: JSON.stringify({ deals: list }) }], star });
  const tw = pair(twins(ZS, [{ name: 'Alpha', amount: 1234.56, mirror: 1234.56 }, { name: 'Beta', amount: 9876, mirror: 9876 }]), twins(LS, [{ name: 'Delta', amount: 234.5, mirror: 234.5 }, { name: 'Epsilon', amount: 1234.25, mirror: 1234.25 }]));
  assert.deepEqual([tw.stats.lists, tw.stats.nums], [1, 1], tw.notes.join(' | '));
  assert.equal(fill(tw, { deals: [{ name: 'Zeta', amount: 7, mirror: 7 }, { name: 'Eta', amount: 8, mirror: 9 }] }), '<ul><li><i>Zeta</i><b>7.00</b></li><li><i>Eta</i><b></b></li></ul>', 'the same in both places: filled; not the same: empty');
  // 两份的写法对不上（一边固定两位小数、一边照值自己的小数位）：不是槽，留空。
  // 值自己的小数位正好是页面写的那几位时，两种写法分不出来（12.50 也可能是值自己就有两位）：按“照值自己的”算，下一条用例的 raw 里另说
  const fixed = (w) => `<b>${money(w.balance)}</b>`, raw = (w) => `<b>${w.balance.toLocaleString('en-US')}</b>`;
  const mixedAll = pair(wallet(ZS, { balance: 12.5 }, fixed({ balance: 12.5 })), wallet(LS, { balance: 234.5 }, raw({ balance: 234.5 }))), mixed = mixedAll.stats;
  assert.deepEqual([mixed.blanked, mixed.nums], [1, 0], 'the two collections do not agree on the way of writing: not a slot');
  assert.ok(mixedAll.notes.some((n) => n.includes('shape=99.99/999.9')), 'for looking into it, the note says what shape the text has (digits 9), never the text: ' + mixedAll.notes.join(' | '));
  const same = pair(wallet(ZS, { balance: 1234567.5 }, raw({ balance: 1234567.5 })), wallet(LS, { balance: 2345.5 }, raw({ balance: 2345.5 })));
  assert.deepEqual([same.stats.blanked, same.stats.nums], [0, 1], 'both write the value with its own decimals and thousands separators: a slot');
  assert.equal(bare(shape.fillShape(same, { json: [meOf(WW), { balance: 9876543.21 }], pathSegs: [], scrub: null }).html), '<b>9,876,543.21</b>', 'as many decimals as the value has');
  for (const wrap of [(n) => 'v' + n, (n) => n + '.5', (n) => n + ' / ' + n]) {
    const st = pair(wallet(ZS, { balance: 1234.56 }, wrap(money(1234.56))), wallet(LS, { balance: 234.5 }, wrap(money(234.5)))).stats;
    assert.deepEqual([st.blanked, st.nums], [1, 0], 'not one number on its own: left empty — ' + wrap('X'));
  }
  // 一段文字里哪个是数：千分位、小数位、百分号；紧挨着别的字母数字的不算，一段里有两个的不算
  assert.deepEqual(shape.num.split('Total 1,234.56 USD'), { pre: 'Total ', token: '1,234.56', suf: ' USD' });
  assert.deepEqual(shape.num.split('rate 12.5%'), { pre: 'rate ', token: '12.5%', suf: '' });
  for (const t of ['v1.50', '12345,678.90', '12,34', '1,234.56 / 9,876.00', 'Score 700', '1.2.3', '5-3.50-6', '']) assert.equal(shape.num.split(t), null, t);
});

test('a label the page writes from a field’s value (Running / Stopped from a status) in list rows is a slot too: the shape keeps the table “value → the text the page writes”, learned from the rows of both collections — at least two values, each seen in two rows or on both sides; the values go in as digests. The visitor’s rows show his own status the page’s way; a value that is not in the table leaves the cell empty; two fields that both explain it must agree for him', () => {
  const on = { text: true }, pair = (a, b) => shape.extract(a, b, 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, on)), single = (a, b) => shape.extract(a, b, 'single', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, on)); // 开着认（RBI_SHAPE_TEXT）；缺省关着时这一格照旧留空（见后面“大多是页面自己算出来的字”那一条）
  const page = (rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><small>${it.status === 'on' ? 'Running' : it.status === 'off' ? 'Stopped' : 'Paused'}</small></li>`).join('')}</ul>`;
  const rec = (me, rows) => shape.makeRecord({ role: me.role, path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const job = (id, name, status) => ({ id, name, status });
  const s = pair(rec(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(103, 'Gamma', 'on'), job(104, 'Delta', 'off')]), rec(LS, [job(108, 'Epsilon', 'on'), job(109, 'Zeta', 'off')]));
  assert.deepEqual([s.stats.lists, s.stats.enums, s.stats.blanked], [1, 1, 0], 'the list stays and the status cell is a slot: ' + s.notes.join(' | '));
  assert.ok(!JSON.stringify(s).includes('"on"') && !JSON.stringify(s).includes('"off"'), 'the values themselves are not in the shape — only their digests and the text the page writes');
  assert.equal(bare(shape.fillShape(s, { json: [meOf(WW), { jobs: [job(177, 'Theta', 'off'), job(188, 'Eta', 'on'), job(199, 'Iota', 'paused')] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Theta</b><small>Stopped</small></li><li><b>Eta</b><small>Running</small></li><li><b>Iota</b><small></small></li></ul>', 'his own statuses written the page’s way; a value that is not in the table: empty');
  // 每个值只见过一次的：说不上“同一个值写出来是一样的字”，认不出对照表，照旧留空
  const once = pair(rec(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off')]), rec(LS, [job(108, 'Epsilon', 'hold'), job(109, 'Zeta', 'wait')]));
  assert.deepEqual([once.stats.lists, once.stats.enums, once.stats.blanked], [1, 0, 1], 'four values, each seen once: no table');
  // 两个字段都说得通（状态，和跟着状态走的“是否开着”）：都记上；这个人在两处写出来的字不一样就留空
  const twin = (id, name, status) => ({ id, name, status, enabled: status === 'on' });
  const rec2 = (me, rows) => shape.makeRecord({ role: me.role, path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const two = pair(rec2(ZS, [twin(101, 'Alpha', 'on'), twin(102, 'Beta', 'off'), twin(103, 'Gamma', 'on')]), rec2(LS, [twin(108, 'Epsilon', 'on'), twin(109, 'Zeta', 'off')]));
  assert.deepEqual([two.stats.lists, two.stats.enums, two.stats.blanked], [1, 1, 0], 'one cell, two candidate fields: ' + two.notes.join(' | '));
  assert.equal(bare(shape.fillShape(two, { json: [meOf(WW), { jobs: [{ id: 177, name: 'Theta', status: 'on', enabled: false }, { id: 188, name: 'Eta', status: 'off', enabled: false }] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Theta</b><small></small></li><li><b>Eta</b><small>Stopped</small></li></ul>', 'the two fields disagree for his first row: empty; agree for the second: filled');
  // 没开（RBI_SHAPE_TEXT 缺省）：跟原来一样——这一格留空
  const off = shape.extract(rec(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off')]), rec(LS, [job(108, 'Epsilon', 'on'), job(109, 'Zeta', 'off')]), 'pair', { shape: shapePath, pathShape: '/projects', tzMin: 480 });
  assert.deepEqual([off.stats.lists, off.stats.enums, off.stats.blanked], [1, 0, 1], 'with it off: the cell is left empty, as before');
  assert.equal(bare(shape.fillShape(off, { json: [meOf(WW), { jobs: [job(177, 'Theta', 'on')] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Theta</b><small></small></li></ul>');
  // 开着也不动的两种：每一行写的字都一样的（固定的字）；写出来的字里带着答复里的值的（拼出来的）——照旧留空
  const withPage = (htmlOf) => (me, rows) => shape.makeRecord({ role: me.role, path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: htmlOf(rows) }, star });
  const fixedPage = withPage((rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><i>Open</i></li>`).join('')}</ul>`), gluedPage = withPage((rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><small>${it.name} is ${it.status === 'on' ? 'Running' : 'Stopped'}</small></li>`).join('')}</ul>`);
  const rows = [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off')], more = [job(108, 'Epsilon', 'on'), job(109, 'Zeta', 'off')];
  const keep = pair(fixedPage(ZS, rows), fixedPage(LS, more));
  assert.deepEqual([keep.stats.enums, keep.stats.blanked], [0, 0], 'the same word on every row is fixed text, not a table');
  assert.equal(bare(shape.fillShape(keep, { json: [meOf(WW), { jobs: [job(177, 'Theta', 'paused')] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Theta</b><i>Open</i></li></ul>', 'and stays there for a status the table never saw');
  const glued = pair(gluedPage(ZS, rows), gluedPage(LS, more));
  assert.deepEqual([glued.stats.enums, glued.stats.blanked], [0, 1], 'a label with an answer’s value in it: no table, left empty');
  assert.ok(glued.notes.some((n) => n.includes('blank-kinds') && n.includes('Aaaa_aa_Aaaaaaa x2')), 'for looking into it, the notes say what shape the rows’ texts have (upper case A, lower case a, blank _) and how many rows each, never the text itself: ' + glued.notes.join(' | '));
  assert.ok(!glued.notes.join(' ').includes('Alpha') && !glued.notes.join(' ').includes('Running'), 'no text in the notes');
  // 只有一个账号（线上的做法）：第二份是换了数据收的，状态都成了各不相同的假字，页面照它的缺省写法写。表从见得够多的值对出来：一份里两行以上，或者两份里都见过
  const pert = perturb.create(); pert.keep = 'admin';
  const swapped = (me, list) => { const d = pert.json({ jobs: list }); return shape.makeRecord({ role: me.role, path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/jobs', body: JSON.stringify(d) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(d.jobs) }, star }); };
  const four = [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(103, 'Gamma', 'on'), job(104, 'Delta', 'off')];
  const solo = single(rec(ZS, four), swapped(ZS, four));
  assert.deepEqual([solo.stats.lists, solo.stats.enums, solo.stats.blanked], [1, 1, 0], 'one account, the second collection with swapped data: ' + solo.notes.join(' | '));
  assert.equal(bare(shape.fillShape(solo, { json: [meOf(WW), { jobs: [job(177, 'Theta', 'off'), job(188, 'Eta', 'on'), job(199, 'Iota', 'paused')] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Theta</b><small>Stopped</small></li><li><b>Eta</b><small>Running</small></li><li><b>Iota</b><small></small></li></ul>', 'his own statuses the page’s way; one the table never saw: empty');
  const thrice = single(rec(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(103, 'Gamma', 'paused')]), swapped(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(103, 'Gamma', 'paused')]));
  assert.deepEqual([thrice.stats.enums, thrice.stats.blanked], [0, 1], 'three values, each seen once: no table — left empty, as before');
});

test('a badge: the element around a label the page writes from a value carries a class that follows the same value (badge on / badge off). The classes every row has stay as they are; the ones that follow the value go into the same kind of table and are written back for the visitor with his own value. A class that is the same on every row, one that does not follow the value, or one that is not the page’s own is not touched', () => {
  const on = { text: true }, pair = (a, b) => shape.extract(a, b, 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, on)); // 开着认（RBI_SHAPE_TEXT）
  const pageOf = (clsOf) => (rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><i class="${clsOf(it)}">${it.status === 'on' ? 'Running' : it.status === 'off' ? 'Stopped' : 'Paused'}</i></li>`).join('')}</ul>`;
  const mk = (me, rows, clsOf) => shape.makeRecord({ role: me.role, path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: pageOf(clsOf)(rows) }, star });
  const job = (id, name, status) => ({ id, name, status });
  const fill = (s, list) => bare(shape.fillShape(s, { json: [meOf(WW), { jobs: list }], pathSegs: [], scrub: null }).html);
  const rows = [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(103, 'Gamma', 'on'), job(104, 'Delta', 'off')], more = [job(108, 'Epsilon', 'on'), job(109, 'Zeta', 'off')];
  const mine = [job(177, 'Theta', 'off'), job(188, 'Eta', 'on'), job(199, 'Iota', 'paused')];
  const s = pair(mk(ZS, rows, (it) => 'tag tag-' + it.status), mk(LS, more, (it) => 'tag tag-' + it.status));
  assert.deepEqual([s.stats.enums, s.stats.blanked], [1, 0], s.notes.join(' | '));
  assert.equal(fill(s, mine), '<ul><li><b>Theta</b><i class="tag tag-off">Stopped</i></li><li><b>Eta</b><i class="tag tag-on">Running</i></li><li><b>Iota</b><i class="tag"></i></li></ul>', 'his own status and the class that goes with it; a status the table never saw: only the class every row has');
  assert.ok(!JSON.stringify(s).includes('"on"') && !JSON.stringify(s).includes('"off"'), 'the values themselves are not in the shape — only digests; the class names are the page’s own');
  // 每一行 class 都一样的：不动它
  const same = pair(mk(ZS, rows, () => 'tag'), mk(LS, more, () => 'tag'));
  assert.equal(fill(same, mine.slice(0, 1)), '<ul><li><b>Theta</b><i class="tag">Stopped</i></li></ul>', 'the same class on every row: stays as it is');
  // class 不照这个值变（同一个状态的两行 class 不一样）：不绑，只留两边都有的；写出来的字照旧是槽
  const parity = (it) => 'tag ' + (it.id % 2 ? 'odd' : 'even');
  const mixed = pair(mk(ZS, [job(101, 'Alpha', 'on'), job(102, 'Beta', 'off'), job(104, 'Gamma', 'on'), job(103, 'Delta', 'off')], parity), mk(LS, [job(108, 'Epsilon', 'on'), job(109, 'Zeta', 'off')], parity));
  assert.equal(fill(mixed, mine.slice(1, 2)), '<ul><li><b>Eta</b><i class="tag">Running</i></li></ul>', 'a class that does not follow the value is not bound');
  // class 里带着答复里的值（拿这一行另一个字段的值拼出来的类名）：不绑，只留两边都有的。两份底行上的那个值得不一样，不然它本来就是“两边都有的类名”（老规矩，不在这里改）
  const teams = { on: 'Core', off: 'Audit' }, withTeam = (it) => Object.assign({}, it, { team: teams[it.status] });
  const team = pair(mk(ZS, rows.map(withTeam), (it) => 'tag ' + it.team), mk(LS, [more[1], more[0]].map(withTeam), (it) => 'tag ' + it.team));
  assert.equal(fill(team, mine.slice(1, 2)), '<ul><li><b>Eta</b><i class="tag">Running</i></li></ul>', 'a class with an answer’s value in it is not bound');
});

test('what a real list page leaves empty — each one a slot with it on: a short number in a list the page has sorted itself (one digit is too short for the value table, and the first row shown is not the first element of the answer); a number inside words (“/ 5 notes”); how many rows there are, counted by the page itself (“5 in all / 5 items”: the number is the length of an array, not a value); a status word where the real data has one status only (the swapped data shows the page writes something else for other values). With it off they stay empty', () => {
  const opts = (text) => Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, text ? { text: true } : {});
  const row = (id, name, views, notes, state) => ({ id, name, views, notes, state });
  const A = [row(31, 'Birch', 240, 12, 'done'), row(12, 'Cedar', 58, 4, 'done'), row(53, 'Acorn', 7, 5, 'done'), row(24, 'Elm', 612, 30, 'done'), row(45, 'Delta', 3, 9, 'done')];
  const page = (items) => '<p>' + items.length + ' in all / ' + items.length + ' items</p><ul>' + items.slice().sort((x, y) => (x.name < y.name ? -1 : 1)).map((it) => '<li><b>' + it.name + '</b><i>' + it.views + '</i><s>/ ' + it.notes + ' notes</s><em>' + (it.state === 'done' ? 'Done' : 'unknown.' + it.state) + '</em></li>').join('') + '</ul>'; // 页面照名字排序：头一行不是答复里的头一个元素
  const rec = (items) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(items) }, star });
  const pert = perturb.create(); pert.keep = 'admin';
  const swapped = pert.json({ things: A });
  const mine = [row(77, 'Zeta', 9, 2, 'done'), row(88, 'Eta', 120, 15, 'open'), row(99, 'Iota', 3000, 40, 'done')];
  const fill = (s) => bare(shape.fillShape(s, { json: [meOf(WW), { things: mine }], pathSegs: [], scrub: null }).html);
  const on = shape.extract(rec(A), rec(swapped.things), 'single', opts(true));
  assert.deepEqual([on.stats.lists, on.stats.enums, on.stats.blanked], [1, 1, 0], 'the list stays and nothing is left empty: ' + on.notes.join(' | '));
  assert.equal(fill(on), '<p>3 in all / 3 items</p><ul><li><b>Eta</b><i>120</i><s>/ 15 notes</s><em></em></li><li><b>Iota</b><i>3000</i><s>/ 40 notes</s><em>Done</em></li><li><b>Zeta</b><i>9</i><s>/ 2 notes</s><em>Done</em></li></ul>', 'his own numbers, how many rows he has, his own status word; a status the table never saw: empty');
  noSecrets(JSON.stringify(on));
  const off = shape.extract(rec(A), rec(swapped.things), 'single', opts(false));
  assert.ok(off.stats.enums === 0 && off.stats.nums === 0 && off.stats.blanked >= 4, 'with it off these cells are left empty, as before: ' + off.notes.join(' | '));
});

test('a number with a magnitude unit (12.3万, 2.3亿; 856 written as it is): the power of ten is read off the numbers themselves — the repo has no table of units, the unit’s letter is the page’s own; trailing zeros the page leaves out are left out; a tier the two base rows never reach (2.3亿) is added from the rows that do; 1234.6万 not split by thousands is seen from the rows. With it off the cell stays empty; an amount in units that are not a power of ten (hours) stays empty either way', () => {
  const opts = (text) => Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, text ? { text: true } : {});
  const row = (id, name, reads) => ({ id, name, reads });
  const cut = (v, e) => { const x = Math.round(v / e * 10) / 10; return String(x % 1 ? x : Math.round(x)); }; // 最多一位小数，末尾的零不写（cut）
  const fix = (v, e) => (v / e).toFixed(1); // 固定一位小数（fix）
  // 页面自己的写法：一万以下原样写；一万以上除以一万（不分位）；有一亿这一档的，一亿以上除以一亿
  const page = (items, style, withYi) => '<ul>' + items.slice().sort((x, y) => (x.name < y.name ? -1 : 1)).map((it) => '<li><b>' + it.name + '</b><i>' + (it.reads >= 1e8 && withYi ? style(it.reads, 1e8) + '亿' : it.reads >= 1e4 ? style(it.reads, 1e4) + '万' : String(it.reads)) + '</i></li>').join('') + '</ul>';
  const rec = (items, style, withYi) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(items, style, withYi) }, star }); // 页面照名字排序：头一行是 3万（没有小数位）
  const pert = perturb.create(); pert.keep = 'admin';
  const mine = [row(77, 'Zeta', 25000), row(88, 'Eta', 30000), row(99, 'Iota', 856), row(66, 'Oak', 123456789)];
  const fill = (s, items) => bare(shape.fillShape(s, { json: [meOf(WW), { things: items || mine }], pathSegs: [], scrub: null }).html);
  const li = (name, cell) => '<li><b>' + name + '</b><i>' + cell + '</i></li>';
  const A = [row(31, 'Birch', 123456), row(12, 'Cedar', 856), row(53, 'Acorn', 30000), row(24, 'Elm', 12345678), row(45, 'Delta', 9876543)];
  const wan = shape.extract(rec(A, cut), rec(pert.json({ things: A }).things, cut), 'single', opts(true));
  assert.deepEqual([wan.stats.lists, wan.stats.blanked], [1, 0], 'the list stays and nothing is left empty: ' + wan.notes.join(' | '));
  assert.equal(fill(wan), '<ul>' + li('Eta', '3万') + li('Iota', '856') + li('Oak', '12345.7万') + li('Zeta', '2.5万') + '</ul>', 'his own number in the page’s own way: the zero the page leaves out is left out, 856 as it is, four digits before the decimal not split, a number past 100 million still in 万 (no row ever showed another tier)');
  noSecrets(JSON.stringify(wan));
  assert.ok(/"tiers":\[\[4,"万"\]\]/.test(JSON.stringify(wan.doc)) && !/"123456"|"9876543"|"12\.3"/.test(JSON.stringify(wan.doc)), 'the shape remembers the power of ten and the unit’s letter only, never a number: ' + JSON.stringify(wan.doc).slice(0, 400));
  const fixed = shape.extract(rec(A, fix), rec(pert.json({ things: A }).things, fix), 'single', opts(true));
  assert.equal(fixed.stats.blanked, 0, 'a page that always writes one decimal: a slot too: ' + fixed.notes.join(' | '));
  assert.equal(fill(fixed), '<ul>' + li('Eta', '3.0万') + li('Iota', '856') + li('Oak', '12345.7万') + li('Zeta', '2.5万') + '</ul>', 'one decimal always, as this page writes it');
  const two = A.concat([row(7, 'Fir', 230000000)]); // 底行都是万；亿只在别的行上见得到
  const both = shape.extract(rec(two, cut, true), rec(pert.json({ things: two }).things, cut, true), 'single', opts(true));
  assert.deepEqual([both.stats.blanked, fill(both)], [0, '<ul>' + li('Eta', '3万') + li('Iota', '856') + li('Oak', '1.2亿') + li('Zeta', '2.5万') + '</ul>'], 'the tier the base rows never reached is added from the rows that show it, and his 123456789 is written in 亿: ' + both.notes.join(' | '));
  const off = shape.extract(rec(A, cut), rec(pert.json({ things: A }).things, cut), 'single', opts(false));
  assert.ok(off.stats.nums === 0 && off.stats.blanked >= 1 && /<i><\/i>/.test(fill(off, [row(1, 'Ash', 123456)])), 'with it off the cell is left empty, as before: ' + off.notes.join(' | '));
  // 零头是在每一档上各自四舍五入的页面（5400 秒写成 2小时）：不是这里认的哪一种写法（整秒怎么整），说不清怎么写，开着也不留别人的字（算出来的时长见后面那条用例）
  const ran = [Object.assign(row(31, 'Birch', 0), { ran: 7200 }), Object.assign(row(12, 'Cedar', 0), { ran: 5400 }), Object.assign(row(53, 'Acorn', 0), { ran: 90000 }), Object.assign(row(24, 'Elm', 0), { ran: 360000 })];
  const hrs = (items) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + items.map((it) => '<li><b>' + it.name + '</b><i>' + Math.round(it.ran / 3600) + '小时</i></li>').join('') + '</ul>' }, star });
  const hours = shape.extract(hrs(ran), hrs(pert.json({ things: ran }).things), 'single', opts(true));
  assert.ok(hours.stats.lists === 1 && hours.stats.blanked >= 1 && fill(hours, [Object.assign(row(1, 'Ash', 0), { ran: 5400 })]).endsWith('<i></i></li></ul>'), 'a page that rounds each unit on its own: the cell stays empty, with nothing of anyone else’s in it: ' + hours.stats.blanked + ' ' + fill(hours, [Object.assign(row(1, 'Ash', 0), { ran: 5400 })]));
});

test('a status word where the real data has one status, in a long list: the swapped data writes a different word on every row (15 of them). The quick way out for columns with too many different words (names) has to look at each side on its own — the table still holds only the one value the real data has. The notes also say how many rows did not match (a count only)', () => {
  const opts = (text) => Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, text ? { text: true } : {});
  const rec = (items, cell) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + items.map((it) => '<li><b>' + it.name + '</b>' + cell(it) + '</li>').join('') + '</ul>' }, star });
  const pert = perturb.create(); pert.keep = 'admin';
  const A = Array.from({ length: 16 }, (_, i) => ({ id: i + 1, name: 'Thing ' + (i + 1), state: 'done' })); // 页面：认得的状态写 Done，认不得的写 unknown.值
  const word = (it) => '<em>' + (it.state === 'done' ? 'Done' : 'unknown.' + it.state) + '</em>';
  const on = shape.extract(rec(A, word), rec(pert.json({ things: A }).things, word), 'single', opts(true));
  assert.deepEqual([on.stats.lists, on.stats.enums, on.stats.blanked], [1, 1, 0], 'the list stays and the status word is a slot: ' + on.notes.join(' | '));
  assert.equal(bare(shape.fillShape(on, { json: [meOf(WW), { things: [{ id: 51, name: 'Zeta', state: 'done' }, { id: 52, name: 'Eta', state: 'open' }] }], pathSegs: [], scrub: null }).html), '<ul><li><b>Zeta</b><em>Done</em></li><li><b>Eta</b><em></em></li></ul>', 'his own status word; a status the table never saw: empty');
  noSecrets(JSON.stringify(on));
  const five = [1, 2, 3, 4, 5].map((i) => ({ id: i, name: 'Thing ' + i, word: i === 2 || i === 4 ? 'Plain' : 'Shown' })); // 页面在两行上写的是算出来的字，答复里对不上
  const mixed = shape.extract(rec(five, (it) => '<i>' + (it.word === 'Plain' ? 'Computed' : it.word) + '</i>'), rec(pert.json({ things: five }).things, (it) => '<i>' + (it.word === 'Plain' ? 'Computed' : it.word) + '</i>'), 'single', opts(true));
  const line = mixed.notes.find((x) => / blank-cell side=A /.test(x)) || '';
  assert.ok(/ side=A row=1\/5 .* differ=2\/5$/.test(line) && !/Plain|Shown|Computed/.test(line), 'the notes say how many rows did not match, and no text of the page: ' + line);
  assert.ok(mixed.stats.blanked === 1 && bare(shape.fillShape(mixed, { json: [meOf(WW), { things: [{ id: 9, name: 'Zeta', word: 'Plain' }] }], pathSegs: [], scrub: null }).html).endsWith('<i></i></li></ul>'), 'that cell is left empty, as before');
});

test('a cell whose text carries a blank the page leaves at its end (“/ 5 notes ” with a no-break space): checked row by row the way the list is filled, the page’s text and the filled text are compared with the blanks at both ends left off — as everywhere else. The cell is a slot; it used to be left empty because one side was trimmed and the other was not', () => {
  const opts = (text) => Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, text ? { text: true } : {});
  const row = (id, name, notes) => ({ id, name, notes });
  const A = [row(31, 'Birch', 1234), row(12, 'Cedar', 4567), row(53, 'Acorn', 8901), row(24, 'Elm', 2345), row(45, 'Delta', 6789)]; // 四位数：原来的办法（值 → 位置）就找得到，不靠开关
  const page = (items) => '<ul>' + items.slice().sort((x, y) => (x.name < y.name ? -1 : 1)).map((it) => '<li><b>' + it.name + '</b><s>/ ' + it.notes + ' notes\u00a0</s></li>').join('') + '</ul>'; // 页面在末尾留一个不换行的空格
  const rec = (items) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(items) }, star });
  const pert = perturb.create(); pert.keep = 'admin';
  const blank = (s) => s.replace(/&nbsp;|\u00a0/g, ' ');
  const want = '<ul><li><b>Eta</b><s>/ 7890 notes </s></li><li><b>Zeta</b><s>/ 3456 notes </s></li></ul>';
  const mine = [row(77, 'Zeta', 3456), row(88, 'Eta', 7890)];
  const on = shape.extract(rec(A), rec(pert.json({ things: A }).things), 'single', opts(true));
  assert.deepEqual([on.stats.lists, on.stats.blanked], [1, 0], 'the list stays and the cell is a slot: ' + on.notes.join(' | '));
  assert.equal(blank(bare(shape.fillShape(on, { json: [meOf(WW), { things: mine }], pathSegs: [], scrub: null }).html)), want, 'his own number, the page’s blank at the end kept');
  const off = shape.extract(rec(A), rec(pert.json({ things: A }).things), 'single', opts(false));
  assert.deepEqual([off.stats.blanked, blank(bare(shape.fillShape(off, { json: [meOf(WW), { things: mine }], pathSegs: [], scrub: null }).html))], [0, want], 'with it off the same: the value is in the answer as it is: ' + off.notes.join(' | '));
});

test('numbers: shown as they are in the answer → slots (also inside links); an API address that embeds the account’s own id', () => {
  const things = (user, id) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify({ id: user.id, display_name: user.display_name }) }, { url: '/api/things', body: JSON.stringify({ things: [{ id, name: 'Alpha' }] }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: `<a href="/things/${id}">Open</a><b>Item ${id}</b><span class="who">${user.display_name}</span>` }, star });
  const s = pair(things(ZS, 100), things(LS, 56));
  const out = shape.fillShape(s, { json: [{ id: 'u_9', display_name: 'Wang Wu' }, { things: [{ id: 77, name: 'Zeta' }] }], pathSegs: [], scrub: null });
  assert.ok(out.html.includes('href="/things/77"') && out.html.includes('Item 77'), 'numbers from his own answer');
  const s2 = single(things(ZS, 100), things({ id: 'Xybcccccqz', display_name: 'Xycccccdqz', role: 'admin' }, 9000003));
  const out2 = shape.fillShape(s2, { json: [{ id: 'u_9', display_name: 'Wang Wu' }, { things: [{ id: 77, name: 'Zeta' }] }], pathSegs: [], scrub: null });
  assert.ok(out2.html.includes('href="/things/77"') && out2.html.includes('Wang Wu'), 'with one account: the link with the account’s number in it does not stay');
  const feed = (user) => shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/auth/me', body: JSON.stringify({ id: user.id, display_name: user.display_name }) }, { url: '/api/users/' + user.id + '/feed?page=2', body: JSON.stringify({ note: 'note for ' + user.display_name }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: `<p>${'note for ' + user.display_name}</p>` }, star });
  const s3 = pair(feed(ZS), feed(LS));
  assert.equal(shape.resolveUrl(s3.apis[1], [], [{ id: 'u_9' }]), '/api/users/u_9/feed?page=2');
});

test('passwords and message bodies: never slots; a page that shows one is not shared at all (everyone gets his own page); unsafe link values are dropped', () => {
  const msgs = (user) => [{ url: '/auth/me', body: JSON.stringify({ id: user.id, display_name: user.display_name, password: 'pw-of-' + user.id }) }, { url: '/api/sessions/7/messages', body: JSON.stringify({ content: 'private answer ' + user.id + ' about ' + user.display_name, text: 'question ' + user.id }) }];
  const page = (user) => ({ title: 'Chat', css: '', docAttrs: '', bodyClass: '', html: `<p class="a">${'private answer ' + user.id + ' about ' + user.display_name}</p><p class="c">pw-of-${user.id}</p><a href="${user.link}" data-xy-id="1">Go</a>` });
  const mk = (user) => shape.makeRecord({ role: 'admin', path: '/chat', calls: msgs(user).concat([{ url: '/api/links', body: JSON.stringify({ go: user.link }) }]), page: page(user), star });
  const zs = mk(Object.assign({}, ZS, { link: 'javascript:alert(1)' })), ls = mk(Object.assign({}, LS, { link: '/safe/place' }));
  assert.throws(() => pair(zs, ls), (e) => e.reason === 'blocked' && e.at.length < 60, 'two accounts: not shared with the message body blanked out');
  assert.throws(() => single(zs, ls), (e) => e.reason === 'blocked');
  // 密钥一类的值在输入框里（他自己的密钥，页面上就该看得到）：也不共用。共用的话他看到的会是一个空框
  const form = (user) => shape.makeRecord({ role: 'admin', path: '/profile', calls: [{ url: '/auth/me', body: JSON.stringify({ id: user.id, display_name: user.display_name, api_key: 'key-of-' + user.id }) }], page: { title: 'Profile', css: '', docAttrs: '', bodyClass: '', html: `<input name="key" value="key-of-${user.id}"><b>${user.display_name}</b>` }, star });
  assert.throws(() => pair(form(ZS), form(LS)), (e) => e.reason === 'blocked' && /\[@value\]$/.test(e.at), 'not shared either');
  // javascript: 一类的链接值：丢掉
  const links = (user) => shape.makeRecord({ role: 'admin', path: '/links', calls: [{ url: '/api/links', body: JSON.stringify({ go: user.link, label: 'Go to ' + user.display_name }) }], page: { title: 'Links', css: '', docAttrs: '', bodyClass: '', html: `<a href="${user.link}">${'Go to ' + user.display_name}</a>` }, star });
  const s3 = pair(links(Object.assign({}, ZS, { link: 'javascript:alert(1)' })), links(Object.assign({}, LS, { link: '/safe/place' })));
  const out3 = shape.fillShape(s3, { json: [{ go: 'javascript:alert(2)', label: 'Go to Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(!/javascript:/i.test(out3.html) && out3.html.includes('Go to Wang Wu'), 'a javascript: link is dropped, the label is filled');
});

test('attributes that cannot be matched: ids, data for scripts, accessibility labels, tooltips are simply not kept — the rest of the page is shared', () => {
  const page = (user, extra) => ({ title: 'X', css: '', docAttrs: '', bodyClass: '', html: `<div id="row-${user.id}" ${extra}></div>` });
  const call = [{ url: '/api/x', body: JSON.stringify({}) }];
  const r = (user, extra) => shape.makeRecord({ role: 'admin', path: '/x', calls: call, page: page(user, extra), star });
  const ok = pair(r(ZS, 'data-track="abc-1" aria-label="Item 1"'), r(LS, 'data-track="abc-2" aria-label="Item 2"'));
  assert.ok(!/data-track|aria-label/.test(shape.fillShape(ok, { json: [{}], pathSegs: [], scrub: null }).html), 'not kept');
  const tip = pair(r(ZS, 'title="Item 1"'), r(LS, 'title="Item 2"'));
  assert.equal(tip.stats.dropped, 2, 'the id and the tooltip: both sides differ, neither is kept');
  assert.ok(!/title=/.test(shape.fillShape(tip, { json: [{}], pathSegs: [], scrub: null }).html));
});

test('the login result can be the place a slot is bound to', () => {
  const home = (user) => ({ title: 'Home', css: '', docAttrs: '', bodyClass: '', html: `<b>${user.display_name}</b><i>static</i>` });
  const mk = (user) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: shape.LOGIN_API, body: JSON.stringify({ display_name: user.display_name, role: user.role }) }], page: home(user), star });
  const s = pair(mk(ZS), mk(LS));
  assert.deepEqual(s.needed, [0]);
  const out = shape.fillShape(s, { json: [{ display_name: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<b>Wang Wu</b><i>static</i>'));
  // 一个账号：第二份里预置的本地存储、登录结果里的名字也换过了
  const s2 = single(mk(ZS), shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: shape.LOGIN_API, body: JSON.stringify({ display_name: 'Xybcccccqz', role: 'admin' }) }], page: home({ display_name: 'Xybcccccqz' }), star }));
  const out2 = shape.fillShape(s2, { json: [{ display_name: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(bare(out2.html).includes('<b>Wang Wu</b><i>static</i>'));
});

test('a live clock on the page (a full date-time near the moment of collection): neither data nor fixed text — left empty with its format, for the visitor script to tick', () => {
  const NOW = Date.UTC(2026, 11, 10, 6, 30, 48); // 页面时区（东八区）下的 2026-12-10 14:30:48
  const opts = { now: NOW, tzMin: 480 };
  const home = (name, clock, extra) => ({ title: 'Home', css: '', docAttrs: '', bodyClass: '', html: `<small class="clock">${clock}</small><b>${name}</b>${extra || ''}` });
  const rec = (name, clock, data, extra) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/home', body: JSON.stringify(data || { name }) }], page: home(name, clock, extra), star });
  const other = (clock, data, extra) => { const p = perturb.create(); p.keep = 'admin'; const d = p.json(data || { name: 'Zhang San' }); return shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/home', body: JSON.stringify(d) }], page: home(d.name, d.updated === undefined ? clock : d.updated, extra), star }); }; // 答复里有 updated 时，那一格显示的就是换了数据的 updated
  // 两次收隔了几秒：时钟对不上
  const s = single(rec('Zhang San', '2026-12-10 14:30:48'), other('2026-12-10 14:30:51'), opts);
  assert.ok(JSON.stringify(s).includes('["data-rbi-clock","YYYY-MM-DD HH:mm:ss"]') && !JSON.stringify(s).includes('14:30'), 'the text is not kept; the format is');
  const out = shape.fillShape(s, { json: [{ name: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.equal(bare(out.html), '<small class="clock" data-rbi-clock="YYYY-MM-DD HH:mm:ss"></small><b>Wang Wu</b>');
  assert.equal(s.stats.clocks, 1);
  // 两次收在同一秒：字一样，也不能留下（留下就是一个人看一个停在那时候的钟）
  const same = single(rec('Zhang San', '2026-12-10 14:30:48'), other('2026-12-10 14:30:48'), opts);
  assert.ok(JSON.stringify(same).includes('data-rbi-clock') && !JSON.stringify(same).includes('14:30:48'));
  // 只有时间、不补零的写法
  const t = single(rec('Zhang San', '14:30:48'), other('14:30:52'), opts);
  assert.ok(JSON.stringify(t).includes('["data-rbi-clock","HH:mm:ss"]'));
  const cjk = single(rec('Zhang San', '2026年12月10日 14:30'), other('2026年12月10日 14:31'), opts);
  assert.ok(JSON.stringify(cjk).includes('["data-rbi-clock","YYYY年MM月DD日 HH:mm"]'), JSON.stringify(cjk.doc));
  // 离现在远的：不是时钟。两次又不一样、答复里也没有：这一格留空
  const far = single(rec('Zhang San', '2020-01-01 08:00:00'), other('2020-01-02 08:00:00'), opts);
  assert.equal(bare(shape.fillShape(far, { json: [{ name: 'Wang Wu' }], pathSegs: [], scrub: null }).html), '<small class="clock"></small><b>Wang Wu</b>', 'empty: not a clock, and no time of anyone’s is kept');
  // 两次一样、又不是数据：就是页面自己的固定文字
  const fixed = single(rec('Zhang San', '2020-01-01 08:00:00'), other('2020-01-01 08:00:00'), opts);
  assert.ok(!JSON.stringify(fixed).includes('data-rbi-clock'));
  // 是数据的时间（答复里原样有的）：按数据绑，不当时钟
  const d = single(rec('Zhang San', '2026-12-10 14:30:48', { name: 'Zhang San', updated: '2026-12-10 14:30:48' }), other('', { name: 'Zhang San', updated: '2026-12-10 14:30:48' }), opts);
  assert.ok(!JSON.stringify(d).includes('data-rbi-clock'), 'it is a slot');
  const od = shape.fillShape(d, { json: [{ name: 'Wang Wu', updated: '2026-11-01 09:00:00' }], pathSegs: [], scrub: null });
  assert.ok(od.html.includes('2026-11-01 09:00:00'), 'filled with his own value');
  // 列表行里的时间：是数据，不当时钟。两行的时间不一样、答复里又没有：那一格留空，别的格照常
  const jobs = (offset) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/api/jobs', body: JSON.stringify({ jobs: [{ id: offset }, { id: offset + 1 }] }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: `<table><tbody>${[0, 1].map((i) => `<tr><td>job</td><td>${offset + i}</td><td>${['14:30:48', '14:30:50'][i]}</td></tr>`).join('')}</tbody></table>` }, star });
  const jr = single(jobs(101), jobs(901), opts);
  assert.equal(jr.stats.lists, 1, 'a list');
  assert.ok(!JSON.stringify(jr).includes('data-rbi-clock') && !JSON.stringify(jr).includes('14:30'), 'the time in the rows is neither a clock nor kept as text');
  assert.equal(bare(shape.fillShape(jr, { json: [{ jobs: [{ id: 501 }, { id: 502 }] }], pathSegs: [], scrub: null }).html), '<table><tbody><tr><td>job</td><td>501</td><td></td></tr><tr><td>job</td><td>502</td><td></td></tr></tbody></table>', 'his ids; the time empty');
});

test('probe (for looking into a refused page): lists every place that still blocks it (a message body, a left-over business text), as positions and metadata only', () => {
  const msg = 'private answer for Zhang San about the project'; // 会话正文一类的值：不做成槽；页面上看得到它的整页不共用
  // 后两处对不上（格式化过的金额、带编号的链接）：留空、不留，不拦
  const page = (text) => ({ title: 'P', css: '', docAttrs: '', bodyClass: '', html: `<p>${text}</p><div class="pin">Shared Project Name</div><p>Total: 1,234.56</p><a href="/things/abc-def">Open</a>` });
  const calls = (text) => [{ url: '/api/sessions/7/messages', body: JSON.stringify({ content: text }) }, { url: '/api/pins', body: JSON.stringify([{ name: 'Shared Project Name' }, { name: 'Shared Project Name' }]) }];
  const mk = (text) => shape.makeRecord({ role: 'admin', path: '/p', calls: calls(text), page: page(text), star });
  let first = null;
  assert.throws(() => pair(mk(msg), mk('private answer for Li Si about the project')), (e) => { first = e; return e.reason === 'blocked'; });
  assert.ok(/node=#text len=46\//.test(first.info), 'the first blocking place, with what it looks like: ' + first.info);
  const list = shape.probe(mk(msg), mk('private answer for Li Si about the project'), 'pair', { shape: shapePath });
  assert.deepEqual(list.map((e) => [e.reason, e.at]), [['blocked', '/2/0/0'], ['residue', '/2/1/0']], 'both, in order');
  assert.ok(list.every((e) => !/1,234|Shared|private|abc/.test(String(e.info) + String(e.at) + String(e.message))), 'no business text in what it reports');
  const ok = shape.probe(rec(meOf(ZS), listOf(A_ITEMS)), rec(meOf(LS), listOf(B_ITEMS)), 'pair', { shape: shapePath, pathShape: '/projects' });
  assert.deepEqual(ok, [], 'nothing to report for a page that is fine');
});

test('a value the page shows only in part (an initial, a cut-off title) is a slot with its position: filled from the visitor’s own value', () => {
  const ME = { id: 'u_1', display_name: 'Zhang San', role: 'admin' }, HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin' };
  // 导航上的头像只有首字母；表里每行的标题截到 7 个字、负责人只有首字母
  const ROWS = [{ id: 's_1', title: 'Quarterly report', owner: 'Li Si' }, { id: 's_2', title: 'Weekly sync', owner: 'Wang Wu' }, { id: 's_3', title: 'Budget review notes', owner: 'Li Si' }];
  const cutPage = (me, rows) => `<nav><span class="avatar">${me.display_name[0]}</span><b class="me">${me.display_name}</b><i class="init">${me.display_name[0]}</i></nav><ul class="list">${rows.map((it) => `<li><a href="/items/${it.id}">${it.title.slice(0, 7)}…</a><small>By ${it.owner[0]}.</small></li>`).join('')}</ul>`;
  const cutRec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/items', body: JSON.stringify({ items: rows }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: cutPage(me, rows) }, star });
  const s = pair(cutRec(ME, ROWS), cutRec(HIM, [{ id: 's_8', title: 'Harbour works', owner: 'Zhao Liu' }]));
  assert.equal(s.stats.cuts, 4, 'the avatar, the other initial, the cut-off title, the initial after “By ”');
  assert.equal(s.stats.lists, 1, 'three rows on one side and one row on the other: still a list');
  const json = [{ id: 'u_5', display_name: 'Ada Byron', role: 'admin' }, { items: [{ id: 's_9', title: ' Zambezi bridge plan', owner: 'Otto I' }] }];
  const out = shape.fillShape(s, { json, pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<span class="avatar">A</span><b class="me">Ada Byron</b>'), 'his initial comes from his own name: ' + bare(out.html));
  assert.ok(bare(out.html).includes('> Zambez…</a><small>By O.</small>'), 'the cut keeps its position and length: ' + out.html);
  assert.equal(out.unbound, undefined);
  noSecrets(out.html);
  // 一个账号收两次：换了数据的那份上，首字母是另一段假数据的第一个字母——照样认得出是哪一个值
  const p = perturb.create(), me2 = p.json(ME), rows2 = p.json(ROWS).slice(0, 2);
  const s2 = single(cutRec(ME, ROWS), shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/items', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: cutPage(me2, rows2) }, star }));
  assert.equal(s2.stats.cuts, 4);
  assert.equal(s2.stats.lists, 1, 'one row in the first collection, two in the other');
  const out2 = shape.fillShape(s2, { json, pathSegs: [], scrub: null });
  assert.ok(bare(out2.html).includes('<span class="avatar">A</span>') && bare(out2.html).includes('> Zambez…</a><small>By O.</small>'), 'filled the same way with one account');
  noSecrets(out2.html);
  // 短一些的文字截出来的摘要：是数据，照样填
  const notes = (note, text) => shape.makeRecord({ role: 'admin', path: '/notes', calls: [{ url: '/api/notes', body: JSON.stringify({ id: 7, body: note }) }], page: { title: 'Notes', css: '', docAttrs: '', bodyClass: '', html: '<h1>Notes</h1><p class="preview">' + text + '</p>' }, star });
  const one = (me, text) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/auth/me', body: JSON.stringify(me) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: '<p class="t">' + text + '</p>' }, star });
  // 第一份截出来的那一段末尾是空白、第二份不是：去掉空白以后两边长短不同，带着空白再对一次
  const s3 = pair(notes('Quarterly report is ready for review', 'Quarterly report is ready for review'.slice(0, 20)), notes('Something else entirely', 'Something else entir'));
  const out3 = shape.fillShape(s3, { json: [{ body: ' Zambezi bridge plan approved today' }], pathSegs: [], scrub: null });
  assert.ok(bare(out3.html).includes('<p class="preview"> Zambezi bridge plan</p>'), 'the first 20 characters of his own text: ' + out3.html);
  // 一边的值比截的长度短：露出到值的末尾为止，另一边照截的长度
  const short = pair(one({ id: 'u_1', display_name: 'Alpha', role: 'admin' }, 'Alpha…'), one({ id: 'u_2', display_name: 'Zambezix', role: 'admin' }, 'Zambez…')); // 第一份的值比截的 6 个字母短：露出整个值
  const os1 = shape.fillShape(short, { json: [{ display_name: 'ZambeziBridgePlan' }], pathSegs: [], scrub: null });
  assert.ok(bare(os1.html).includes('<p class="t">Zambez…</p>'), 'as many characters as the other collection showed: ' + bare(os1.html));
  // 两边只是碰巧对上的字，不算固定文字。换了数据的那份第 7 个字母碰巧和真数据一样；两个账号同姓，显示的前 4 个字母一样
  const ME2 = { id: 'u_1', display_name: 'Quarterly report', role: 'admin' };
  const c1 = single(one(ME2, 'Quarter…'), one({ id: 'Qaaaaaaa', display_name: 'Rxmbpcrs', role: 'admin' }, 'Rxmbpcr…'));
  const o1 = shape.fillShape(c1, { json: [{ display_name: ' Zambezi bridge' }], pathSegs: [], scrub: null });
  assert.ok(bare(o1.html).includes('<p class="t"> Zambez…</p>') && !bare(o1.html).includes('r…'), 'the cut ends after 7 characters; the template’s 7th letter is not fixed text: ' + bare(o1.html));
  const c2 = pair(one({ id: 'u_1', display_name: 'Zhang San', role: 'admin' }, 'By Zhan…'), one({ id: 'u_2', display_name: 'Zhao Liu', role: 'admin' }, 'By Zhao…'));
  const o2 = shape.fillShape(c2, { json: [{ display_name: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(bare(o2.html).includes('<p class="t">By Wang…</p>'), '“Zha” belongs to the names, not to the fixed text: ' + bare(o2.html));
  noSecrets(JSON.stringify(c2));
});

test('an initial that could come from several values: filled when they agree for this person, otherwise he gets his own page; inside a list every row is used to tell', () => {
  const page = (me, rows) => `<nav><span class="avatar">${me.name[0]}</span></nav><ul>${rows.map((it) => `<li><i>${it.tag[0]}</i></li>`).join('')}</ul>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/rows', body: JSON.stringify({ rows }) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: page(me, rows) }, star });
  const findList = (n) => { if (!n || typeof n !== 'object') return null; if (n.l) return n; for (const c of n.c || []) { const r = findList(c); if (r) return r; } return null; };
  const ME = { name: 'Zhang San', dept: 'Zoo', role: 'admin' };
  // 第二份（换了数据）：名字、部门的第一个字母碰巧一样——分不清头像上的那一个字是哪一个值的
  const s = single(rec(ME, [{ tag: 'Zebra', group: 'Zoo' }, { tag: 'Zulu', group: 'Zed' }]), rec({ name: 'Qaaaaaaaa', dept: 'Qcccccccc', role: 'admin' }, [{ tag: 'Qbbbbbbbb', group: 'Qeeeeeeee' }, { tag: 'Sdddddddd', group: 'Tffffffff' }]));
  const dumped = JSON.stringify(s);
  assert.ok(/"alt":\[\[0,"\/name",0,1,""\]\]/.test(dumped), 'the avatar keeps both candidates: ' + dumped);
  const agree = shape.fillShape(s, { json: [{ name: 'Wang Wu', dept: 'West', role: 'admin' }, { rows: [] }], pathSegs: [], scrub: null });
  assert.ok(bare(agree.html).includes('<span class="avatar">W</span>') && agree.unbound === undefined, 'they say the same thing');
  const differ = shape.fillShape(s, { json: [{ name: 'Wang Wu', dept: 'Audit', role: 'admin' }, { rows: [] }], pathSegs: [], scrub: null });
  assert.equal(differ.unbound, 1, 'they disagree: the edge collects a page for him');
  assert.ok(!bare(differ.html).includes('<span class="avatar">W</span>'), 'nothing is guessed');
  // 列表里：第一行上两个候选都对得上，第二行上只有一个对得上
  const cell = findList(s.doc).row.c[0].c[0];
  assert.ok(cell && !cell.x[0].alt, 'the list cell keeps one candidate: ' + JSON.stringify(cell));
  assert.deepEqual([cell.x[0].k, cell.x[0].ptr, cell.x[0].cut], [1, '/tag', [0, 1]]);
  // 两边各只有一行：没看到重复，不当列表
  const once = pair(rec(ME, [{ tag: 'Zebra', group: 'Zoo' }]), rec({ name: 'Li Si', dept: 'Lab', role: 'admin' }, [{ tag: 'Alpha', group: 'North' }]));
  assert.equal(once.stats.lists, 0);
  assert.equal(once.stats.cuts, 2, 'the avatar and the row initial, each bound on its own');
  const filled = shape.fillShape(s, { json: [{ name: 'Wang Wu', dept: 'West', role: 'admin' }, { rows: [{ tag: 'Alpha', group: 'Beta' }, { tag: 'Gamma', group: 'Delta' }] }], pathSegs: [], scrub: null });
  assert.ok(bare(filled.html).includes('<li><i>A</i></li><li><i>G</i></li>'), 'the tag’s initial, not the group’s: ' + bare(filled.html));
  noSecrets(filled.html);
});

test('a list with fixed things before and after it (a heading row, a button row) is still a list', () => {
  const page = (me, rows) => `<div class="box"><h2>Items</h2><ul class="list"><li class="head">Items</li>${rows.map((it) => `<li><a href="/items/${it.id}">${it.title}</a><small>${it.owner}</small></li>`).join('')}<li class="foot"><button type="button">Add</button></li></ul><p class="end">End</p></div>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/items', body: JSON.stringify({ items: rows }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: page(me, rows) }, star });
  const ROWS = [{ id: 's_1', title: 'Alpha', owner: 'Zhang San' }, { id: 's_2', title: 'Beta', owner: 'Zhang San' }, { id: 's_3', title: 'Gamma', owner: 'Li Si' }];
  const ME = { id: 'u_1', display_name: 'Zhang San', role: 'admin' }, HIM = { id: 'u_2', display_name: 'Li Si', role: 'admin' };
  const s = pair(rec(ME, ROWS), rec(HIM, [{ id: 's_8', title: 'Delta', owner: 'Li Si' }]));
  assert.equal(s.stats.lists, 1);
  const out = shape.fillShape(s, { json: [{ id: 'u_9', display_name: 'Wang Wu', role: 'admin' }, { items: [{ id: 's_9', title: 'Zeta', owner: 'Wang Wu' }, { id: 's_10', title: 'Eta', owner: 'Wang Wu' }, { id: 's_11', title: 'Theta', owner: 'Wang Wu' }, { id: 's_12', title: 'Iota', owner: 'Wang Wu' }] }], pathSegs: [], scrub: null });
  const body = bare(out.html);
  assert.ok(body.indexOf('<h2>Items</h2><ul class="list"><li class="head">Items</li>') >= 0, 'the heading before and inside: ' + body);
  assert.ok(body.indexOf('<li class="foot"><button type="button">Add</button></li></ul><p class="end">End</p></div>') >= 0, 'the button row and what follows: ' + body);
  assert.equal((body.match(/<li><a/g) || []).length, 4, 'his four rows, between them');
  assert.ok(body.includes('<a href="/items/s_12">Iota</a><small>Wang Wu</small>'), 'his own values');
  noSecrets(out.html);
  assert.ok(OWN_IDS(out.html) && out.unbound === undefined);
  const p = perturb.create(), me2 = p.json(ME), rows2 = p.json(ROWS).slice(0, 2);
  const s2 = single(rec(ME, ROWS), shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/items', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: page(me2, rows2) }, star }));
  assert.equal(s2.stats.lists, 1, 'with one account too');
  // 行前（或行后）的固定内容两边不一样：那一格留空，列表照常
  const other = rec(HIM, [{ id: 's_8', title: 'Delta', owner: 'Li Si' }]);
  html.kids(html.kids(other.doc.c[2])[0]).find((n) => n.tag === 'ul').c[0].c[0].v = 'Other items';
  const od = pair(rec(ME, ROWS), other);
  assert.equal(od.stats.lists, 1, 'still a list');
  const oout = shape.fillShape(od, { json: [{ id: 'u_9', display_name: 'Wang Wu', role: 'admin' }, { items: [{ id: 's_9', title: 'Zeta', owner: 'Wang Wu' }] }], pathSegs: [], scrub: null });
  assert.ok(bare(oout.html).includes('<li class="head"></li><li><a href="/items/s_9">Zeta</a>'), 'the heading text is empty (it was not the same for the two accounts), the rows are filled: ' + bare(oout.html));
});

test('an answer that is itself a list, and a list whose first and last rows are fixed but look like the others', () => {
  const rows = (list) => list.map((it) => `<li><a href="/things/${it.id}">${it.name}</a></li>`).join('');
  const rec = (list, fixed, first) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/api/things', body: JSON.stringify(list) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + (fixed ? `<li><a href="/things/new">${first || 'New thing'}</a></li>` : '') + rows(list) + (fixed ? '<li><a href="/things/all">Show all</a></li>' : '') + '</ul>' }, star });
  const A = [{ id: 101, name: 'Alpha' }, { id: 102, name: 'Beta' }, { id: 103, name: 'Gamma' }], B = [{ id: 108, name: 'Delta' }];
  // 答复本身就是一个数组
  const s = pair(rec(A), rec(B));
  assert.equal(s.stats.lists, 1);
  const out = shape.fillShape(s, { json: [[{ id: 77, name: 'Zeta' }, { id: 88, name: 'Eta' }]], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<a href="/things/88">Eta</a>'), 'his own rows: ' + bare(out.html));
  // 头尾各有一行固定的，写法跟数据行一样
  const f = pair(rec(A, true), rec(B, true));
  assert.equal(f.stats.lists, 1, 'the fixed rows are not data');
  const fo = shape.fillShape(f, { json: [[{ id: 77, name: 'Zeta' }]], pathSegs: [], scrub: null });
  assert.ok(bare(fo.html).includes('<ul><li><a href="/things/new">New thing</a></li><li><a href="/things/77">Zeta</a></li><li><a href="/things/all">Show all</a></li></ul>'), 'the first fixed row, his row, the last fixed row: ' + bare(fo.html));
  // 头上那一行两边不一样：那一格留空，列表照常。排查记录里带着答复里各个数组的长度（只有个数）
  const dd = pair(rec(A, true), rec(B, true, 'Create'));
  assert.equal(dd.stats.lists, 1);
  const dout = shape.fillShape(dd, { json: [[{ id: 77, name: 'Zeta' }]], pathSegs: [], scrub: null });
  assert.ok(bare(dout.html).includes('<ul><li><a href="/things/new"></a></li><li><a href="/things/77">Zeta</a></li><li><a href="/things/all">Show all</a></li></ul>'), 'the first fixed row without its text, his row, the last fixed row: ' + bare(dout.html));
  const line = dd.notes.find((x) => / blank-text /.test(x)) || '';
  assert.ok(/ arrays=1 lens=3 date=0\/0 exact=0\/0 ptrs=0\/0 pair=0 elem=-\/- partOf=0\/0\/0 layout=t9\/t6 clock=x\/xh$/.test(line), 'how long the arrays are, that the text is not a date written out, and what the layer looks like: ' + line);
});

test('an initial the page writes in upper case (or a name in lower case) is still the visitor’s own', () => {
  const one = (me, avatar, name) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/auth/me', body: JSON.stringify(me) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: '<span class="avatar">' + avatar + '</span><i class="nick">' + name + '</i>' }, star });
  const me = { id: 'u_1', display_name: 'zhang san', username: 'ZS' }, him = { id: 'u_9', display_name: 'wang wu', username: 'WW' };
  const s = pair(one(me, 'Z', 'zs'), one({ id: 'u_2', display_name: 'li si', username: 'LS' }, 'L', 'ls'));
  const out = shape.fillShape(s, { json: [him], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<span class="avatar">W</span><i class="nick">ww</i>'), 'upper case for the avatar, lower case for the nick: ' + bare(out.html));
  noSecrets(out.html);
  const p = perturb.create(), fake = p.json(me);
  const s2 = single(one(me, 'Z', 'zs'), one(fake, fake.display_name[0].toUpperCase(), fake.username.toLowerCase())); // 第二份上页面照同样的规则写
  const out2 = shape.fillShape(s2, { json: [him], pathSegs: [], scrub: null });
  assert.ok(bare(out2.html).includes('<span class="avatar">W</span><i class="nick">ww</i>'), 'with one account too: ' + bare(out2.html));
});

test('titles the page writes with a capital first letter — also when the first row hides it (its first letter already was one)', () => {
  const cap = (x) => x[0].toUpperCase() + x.slice(1);
  const rec = (rows) => shape.makeRecord({ role: 'admin', path: '/notes', calls: [{ url: '/api/notes', body: JSON.stringify({ notes: rows }) }], page: { title: 'Notes', css: '', docAttrs: '', bodyClass: '', html: '<h1>' + cap(rows[0].name) + '</h1><ul>' + rows.map((it) => `<li><i>${cap(it.name)}</i></li>`).join('') + '</ul>' }, star });
  const A = [{ id: 101, name: 'Api gateway notes' }, { id: 102, name: 'weekly sync' }, { id: 103, name: 'budget Review' }], B = [{ id: 108, name: 'delta plan' }];
  const HIM = [{ id: 177, name: 'zeta bridge' }, { id: 188, name: 'Eta works' }];
  const s = pair(rec(A), rec(B));
  assert.equal(s.stats.lists, 1);
  const out = shape.fillShape(s, { json: [{ notes: HIM }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<h1>Zeta bridge</h1><ul><li><i>Zeta bridge</i></li><li><i>Eta works</i></li></ul>'), 'his own titles, each with a capital first letter: ' + bare(out.html));
  noSecrets(out.html);
  assert.ok(!/weekly|budget/.test(JSON.stringify(s)), 'no title of either account is in the shape');
  // 一个账号收两次
  const p = perturb.create(), two = p.json({ notes: A });
  const s2 = single(rec(A), shape.makeRecord({ role: 'admin', path: '/notes', calls: [{ url: '/api/notes', body: JSON.stringify(two) }], page: { title: 'Notes', css: '', docAttrs: '', bodyClass: '', html: '<h1>' + cap(two.notes[0].name) + '</h1><ul>' + two.notes.map((it) => `<li><i>${cap(it.name)}</i></li>`).join('') + '</ul>' }, star }));
  const out2 = shape.fillShape(s2, { json: [{ notes: HIM }], pathSegs: [], scrub: null });
  assert.ok(bare(out2.html).includes('<h1>Zeta bridge</h1><ul><li><i>Zeta bridge</i></li><li><i>Eta works</i></li></ul>'), 'the same with one account: ' + bare(out2.html));
});

test('when a row does not match, that cell is left empty and the notes say which row and what the two sides look like (lengths and kinds only)', () => {
  const page = (rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><small>${it.status === 'on' ? 'Running' : 'Stopped'}</small></li>`).join('')}</ul>`;
  const rec = (rows) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  // 第一行两边都是 Running；第二行起是脚本照状态写的字
  const s = pair(rec([{ id: 101, name: 'Alpha', status: 'on' }, { id: 102, name: 'Beta', status: 'off' }, { id: 103, name: 'Gamma', status: 'on' }]), rec([{ id: 108, name: 'Delta', status: 'on' }]));
  assert.equal(s.stats.lists, 1, 'the list stays');
  const line = s.notes.find((x) => / blank-cell side=A /.test(x)) || '';
  assert.ok(/ side=A row=1\/3 shown=7 filled=7 shownInJson=false /.test(line), 'the second of three rows: 7 characters shown, 7 expected: ' + line);
  assert.ok(!line.includes('Stopped') && !line.includes('Running') && !line.includes('Beta'), 'no text of the page in the notes: ' + line);
  const out = shape.fillShape(s, { json: [{ jobs: [{ id: 7, name: 'Zeta', status: 'on' }] }], pathSegs: [], scrub: null });
  assert.equal(bare(out.html), '<ul><li><b>Zeta</b><small></small></li></ul>', 'the label is empty; the name is his own');
});

test('the second collection may show the rows in another order (the page sorts by values that are now fake); a page that re-sorts the rows itself is not shared', () => {
  const page = (rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><small>${it.owner}</small></li>`).join('')}</ul>`;
  const rec = (rows, order) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/api/things', body: JSON.stringify({ things: rows }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(order ? order.map((i) => rows[i]) : rows) }, star });
  const A = [{ id: 101, name: 'Alpha', owner: 'Zhang San' }, { id: 102, name: 'Beta', owner: 'Li Si' }, { id: 103, name: 'Gamma', owner: 'Wang Wu' }];
  const B = [{ id: 108, name: 'Delta', owner: 'Zhao Liu' }, { id: 109, name: 'Epsilon', owner: 'Sun Qi' }];
  const HIM = [{ id: 177, name: 'Zeta', owner: 'Ada Byron' }, { id: 188, name: 'Eta', owner: 'Otto I' }];
  const s = pair(rec(A), rec(B, [1, 0])); // 第二个账号的页面上是倒着显示的
  assert.equal(s.stats.lists, 1, 'still a list');
  const out = shape.fillShape(s, { json: [{ things: HIM }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<li><b>Zeta</b><small>Ada Byron</small></li><li><b>Eta</b><small>Otto I</small></li>'), 'his rows in the order of his own answer: ' + bare(out.html));
  noSecrets(out.html);
  // 一个账号收两次：换了数据的那份，页面照假数据排序，次序乱了
  const p = perturb.create(), fake = p.json({ things: A });
  const s2 = single(rec(A), shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/api/things', body: JSON.stringify(fake) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page([fake.things[1], fake.things[0]]) }, star }));
  assert.equal(s2.stats.lists, 1);
  // 页面自己排了次序，又认不出按什么排（不是名字、不是所有人、不是编号）：填出来次序会不一样。这一页不共用，不留一张没有这张表的页；
  // 记录里说得出为什么、试过多少种（只有指针、方向、个数，没有业务原文）
  let why = '';
  assert.throws(() => pair(rec(A, [2, 0, 1]), rec(B)), (e) => { why = e.reason + ' | ' + (e.note || '') + ' | ' + String(e.info || ''); return e.reason === 'text' && e.real === true; });
  assert.ok(/reordered=1 rows=3 no-sort-rule tried=/.test(why), 'says why: ' + why);
  assert.ok(!why.includes('Alpha') && !why.includes('Zhang San'), 'no text of the page in it: ' + why);

});

test('a time the page writes out in its own way (2026/12/10 18:02:14, 12-10 18:02, Dec 10) is a slot with that way of writing it: filled from the visitor’s own time, in the page’s time zone', () => {
  const pad = (n) => (n < 10 ? '0' : '') + n;
  const at = (sec) => { const d = new Date((sec + 480 * 60) * 1000); return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }; };
  const full = (sec) => { const x = at(sec); return x.y + '/' + pad(x.mo) + '/' + pad(x.d) + ' ' + pad(x.h) + ':' + pad(x.mi) + ':' + pad(x.s); }; // YYYY/MM/DD HH:mm:ss
  const short = (sec) => { const x = at(sec); return pad(x.mo) + '-' + pad(x.d) + ' ' + pad(x.h) + ':' + pad(x.mi); }; // MM-DD HH:mm
  const eng = (sec) => { const x = at(sec); return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.mo - 1] + ' ' + x.d; }; // MMM D
  const page = (me, rows) => `<nav><b class="who">${me.display_name}</b><time class="full">${full(me.seen)}</time><i class="eng">${eng(me.born)}</i></nav><ul>${rows.map((it) => `<li><b>${it.name}</b><small>${short(it.at)}</small></li>`).join('')}</ul>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/feed', body: JSON.stringify({ items: rows }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: page(me, rows) }, star });
  const ZS2 = { id: 'u_1', display_name: 'Zhang San', role: 'admin', seen: 1796900000, born: 640000000 }, LS2 = { id: 'u_2', display_name: 'Li Si', role: 'admin', seen: 1791200000, born: 700000000 };
  const A = [{ id: 101, name: 'Alpha', at: 1796900100 }, { id: 102, name: 'Beta', at: 1796000000 }, { id: 103, name: 'Gamma', at: 1700000000 }];
  const B = [{ id: 108, name: 'Delta', at: 1791111111 }];
  const s = pair(rec(ZS2, A), rec(LS2, B));
  assert.equal(s.stats.dates, 3, 'the full time, the English date, the short time in a row');
  assert.equal(s.stats.lists, 1);
  assert.equal(s.tz, 480, 'the shape remembers the page’s time zone');
  const HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin', seen: 1794444444, born: 710000000 }, ROWS = [{ id: 177, name: 'Zeta', at: 1793000000 }, { id: 188, name: 'Eta', at: 1792000000 }];
  const out = shape.fillShape(s, { json: [HIM, { items: ROWS }], pathSegs: [], scrub: null });
  const h = bare(out.html);
  assert.ok(h.includes('<time class="full">' + full(HIM.seen) + '</time>') && h.includes('<i class="eng">' + eng(HIM.born) + '</i>'), 'his own times, written the way the page writes them: ' + h);
  assert.ok(h.includes('<small>' + short(ROWS[0].at) + '</small>') && h.includes('<small>' + short(ROWS[1].at) + '</small>'), 'in his rows too');
  noSecrets(h);
  // 来的人的值不是时间上的一刻：说不清，照常给他收一页
  const bad = shape.fillShape(s, { json: [HIM, { items: [{ id: 1, name: 'Zeta', at: 'soon' }] }], pathSegs: [], scrub: null });
  assert.equal(bad.unbound, 1);
  assert.ok(!bad.html.includes('soon'), 'the value is not written as it is');
  // 一个账号收两次：换了数据的那份，时间挪到了另一刻、写法不变——照样认得出
  const p2 = perturb.create(), me2 = p2.json(ZS2), rows2 = p2.json(A).slice(0, 2);
  const s2 = single(rec(ZS2, A), shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/feed', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: page(me2, rows2) }, star }));
  assert.equal(s2.stats.dates, 3, 'with one account too');
  const out2 = shape.fillShape(s2, { json: [HIM, { items: ROWS }], pathSegs: [], scrub: null });
  assert.ok(bare(out2.html).includes('<time class="full">' + full(HIM.seen) + '</time>'), 'filled the same way: ' + bare(out2.html));
  // “月/日”还是“日/月”：同一个值两种写法写出来一样的，只有月和日相同的日子（10/10）。两份凑巧都是这种日子：分不清，不认。
  // 第二份是 03/25（25 当不了月份）：只可能是“月/日”
  const day = (sec) => { const x = at(sec); return pad(x.mo) + '/' + pad(x.d); }; // MM/DD
  const noon = (mo, d) => Date.UTC(2026, mo - 1, d, 2, 0, 0) / 1000 - 480 * 60;
  const two = (a1, b1) => shape.makeRecord({ role: 'admin', path: '/d', calls: [{ url: '/auth/me', body: JSON.stringify({ id: 'u_1', display_name: 'Zhang San', role: 'admin', day: a1 }) }, { url: '/api/other', body: JSON.stringify({ day: b1 }) }], page: { title: 'D', css: '', docAttrs: '', bodyClass: '', html: '<b>' + day(a1) + '</b><i>' + day(b1) + '</i>' }, star });
  const both = pair(two(noon(10, 10), noon(8, 8)), two(noon(11, 11), noon(7, 7)));
  assert.ok(both.stats.blanked === 2 && bare(shape.fillShape(both, { json: [{ day: noon(3, 25) }, { day: noon(3, 25) }], pathSegs: [], scrub: null }).html) === '<b></b><i></i>', 'two ways of reading it fit both collections: it cannot be told, so both cells are left empty (not a slot)');
  const clear = pair(two(noon(12, 9), noon(12, 9)), two(noon(3, 25), noon(3, 25)));
  const mine = noon(12, 25);
  const o5 = shape.fillShape(clear, { json: [{ day: mine }, { day: mine }], pathSegs: [], scrub: null });
  assert.ok(bare(o5.html).includes('<b>' + day(mine) + '</b>'), 'the visitor’s month/day: ' + bare(o5.html));
});

test('a date written in Chinese with a zero-padded month and day (2026年01月05日), alone or with a time (2026年01月05日 08:05): a slot like the other ways of writing a date', () => {
  const pad = (n) => (n < 10 ? '0' : '') + n;
  const t = (mo, d, h, mi) => Date.UTC(2026, mo - 1, d, h - 8, mi, 0) / 1000; // 页面在东八区
  const at = (sec) => { const x = new Date((sec + 480 * 60) * 1000); return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), h: x.getUTCHours(), mi: x.getUTCMinutes() }; };
  const cn = (sec) => { const x = at(sec); return x.y + '年' + pad(x.mo) + '月' + pad(x.d) + '日'; }; // YYYY年MM月DD日
  const cnt = (sec) => { const x = at(sec); return cn(sec) + ' ' + pad(x.h) + ':' + pad(x.mi); }; // YYYY年MM月DD日 HH:mm
  const rec = (me) => shape.makeRecord({ role: 'admin', path: '/plan', calls: [{ url: '/auth/me', body: JSON.stringify(me) }], page: { title: 'Plan', css: '', docAttrs: '', bodyClass: '', html: '<b class="d">' + cn(me.born) + '</b><i class="t">' + cnt(me.seen) + '</i>' }, star });
  const s = pair(rec({ id: 'u_1', display_name: 'Zhang San', role: 'admin', born: t(1, 5, 0, 0), seen: t(3, 9, 8, 5) }), rec({ id: 'u_2', display_name: 'Li Si', role: 'admin', born: t(11, 25, 0, 0), seen: t(2, 28, 14, 30) }));
  assert.deepEqual([s.stats.dates, s.stats.blanked], [2, 0], 'both cells are time slots: ' + s.notes.join(' | '));
  const HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin', born: t(7, 8, 0, 0), seen: t(12, 1, 9, 3) };
  assert.equal(bare(shape.fillShape(s, { json: [HIM], pathSegs: [], scrub: null }).html), '<b class="d">2026年07月08日</b><i class="t">2026年12月01日 09:03</i>', 'his own dates, padded the way the page pads them');
});

test('a row with nine cells of which two are text the page computes: those two cells are left empty and the other seven are filled with the visitor’s own values — two unmatched cells do not veto the row', () => {
  const page = (rows) => `<table><tbody>${rows.map((it) => '<tr>' + [it.name, it.code, it.city, it.owner, it.status === 'on' ? 'Running' : 'Stopped', it.kind, it.team, it.note, it.status === 'on' ? 'Yes' : 'No'].map((c, i) => `<td class="c${i}">${c}</td>`).join('') + '</tr>').join('')}</tbody></table>`;
  const rec = (me, rows) => shape.makeRecord({ role: me.role, path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(me)) }, { url: '/api/things', body: JSON.stringify({ things: rows }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const row = (id, name, code, city, owner, status, kind, team, note) => ({ id, name, code, city, owner, status, kind, team, note });
  const s = pair(rec(ZS, [row(101, 'Alpha', 'A-1001', 'Oslo', 'Zhang San', 'on', 'sensor', 'Core', 'First note'), row(102, 'Beta', 'A-1002', 'Lima', 'Zhang San', 'off', 'sensor', 'Core', 'Second note')]), rec(LS, [row(108, 'Delta', 'B-2001', 'Kyiv', 'Li Si', 'on', 'relay', 'Edge', 'Other note'), row(109, 'Epsilon', 'B-2002', 'Rome', 'Li Si', 'off', 'relay', 'Edge', 'Further note')]));
  assert.deepEqual([s.stats.lists, s.stats.blanked], [1, 2], 'the list stays; two cells of the row are left empty: ' + s.notes.join(' | '));
  assert.ok(!s.notes.some((n) => /blank-table|row-blanked/.test(n)), 'the row itself is not given up');
  const out = bare(shape.fillShape(s, { json: [meOf(WW), { things: [row(177, 'Zeta', 'C-3001', 'Pune', 'Wang Wu', 'on', 'probe', 'Desk', 'His note')] }], pathSegs: [], scrub: null }).html);
  assert.equal(out, '<table><tbody><tr><td class="c0">Zeta</td><td class="c1">C-3001</td><td class="c2">Pune</td><td class="c3">Wang Wu</td><td class="c4"></td><td class="c5">probe</td><td class="c6">Desk</td><td class="c7">His note</td><td class="c8"></td></tr></tbody></table>', out);
});

test('a clock that starts from the answer’s “server time” (with one account: the second collection’s start was moved to another day) is still a clock', () => {
  const pad = (n) => (n < 10 ? '0' : '') + n;
  const at = (ms) => { const d = new Date(ms + 480 * 60000); return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }; };
  const full = (ms) => { const x = at(ms); return x.y + '/' + pad(x.mo) + '/' + pad(x.d) + ' ' + pad(x.h) + ':' + pad(x.mi) + ':' + pad(x.s); };
  const NOW = Date.UTC(2026, 11, 10, 10, 24, 10); // 收页那一刻（世界时），页面在东八区
  const iso = (ms) => new Date(ms).toISOString();
  const page = (server, name) => `<nav><small class="clock">${full(server + 2000)}</small><b class="who">${name}</b></nav>`; // 时钟从服务器时间起走，收下来时已经走了两秒
  const rec = (server, name) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify({ server_time: iso(server) }) }, { url: '/auth/me', body: JSON.stringify({ display_name: name, role: 'admin' }) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: page(server, name) }, star });
  const p = perturb.create(), meta2 = p.json({ server_time: iso(NOW) }), me2 = p.json({ display_name: 'Zhang San', role: 'admin' });
  const moved = Date.parse(meta2.server_time);
  assert.ok(Math.abs(moved - NOW) > 172800000, 'the second collection’s server time is another day');
  const s = single(rec(NOW, 'Zhang San'), shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify(meta2) }, { url: '/auth/me', body: JSON.stringify(me2) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: page(moved, me2.display_name) }, star }), { now: NOW + 3000 });
  assert.equal(s.stats.clocks, 1, 'a clock, not data');
  assert.equal(s.stats.slots, 1, 'only the name is a slot');
  const out = shape.fillShape(s, { json: [{ display_name: 'Wang Wu', role: 'admin' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null });
  assert.ok(/<small class="clock" data-rbi-clock="[^"]*"[^>]*><\/small>/.test(out.html), 'left empty with its format for the visitor’s script: ' + out.html);
  // 不是时钟：一个固定的时间戳，页面上带点零头（两份的零头不一样），凑巧离现在只有八分钟——不当时钟
  const m8 = p.json({ server_time: iso(NOW - 8 * 60000) }).server_time;
  const late = (server, name, delay) => `<nav><small class="clock">${full(server + delay)}</small><b class="who">${name}</b></nav>`;
  const notClock = single(shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify({ server_time: iso(NOW - 8 * 60000) }) }, { url: '/auth/me', body: JSON.stringify({ display_name: 'Zhang San', role: 'admin' }) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: late(NOW - 8 * 60000, 'Zhang San', 2000) }, star }), shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify({ server_time: m8 }) }, { url: '/auth/me', body: JSON.stringify(me2) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html: late(Date.parse(m8), me2.display_name, 37000) }, star }), { now: NOW + 3000 });
  assert.ok(notClock.stats.clocks === 0 && notClock.stats.blanked === 1 && !JSON.stringify(notClock).includes('data-rbi-clock'), 'not a clock: the cell is left empty and is not marked for the visitor’s script');
  assert.equal(bare(shape.fillShape(notClock, { json: [{ display_name: 'Wang Wu', role: 'admin' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null }).html), '<nav><small class="clock"></small><b class="who">Wang Wu</b></nav>');
});

test('html: parse and write back the way the browser serialises', () => {
  // 右边是浏览器序列化这段 DOM 时写出来的样子：属性一律双引号、布尔属性带空值、svg 的空元素写成开始加结束标签；<textarea>、<pre> 里紧跟开始标签的换行不算内容
  const src = '<p a="&quot;x&amp;y&quot;">A &lt;b&gt; &amp; c&nbsp;</p><br><hr><style>.a>b{content:"<"}</style><textarea>line</textarea><pre>x</pre><svg viewBox="0 0 1 1"><circle cx="0.5" cy="0.5" r="0.4"></circle><text>Label</text></svg><input value="it&quot;s" disabled=""><template><b>t</b></template><div data-x="1"></div>';
  const tree = html.parse(src);
  assert.equal(html.serialize(tree), src);
  const again2 = html.parse(html.serialize(tree));
  assert.equal(html.serialize(again2), html.serialize(tree));
  assert.equal(html.kids(tree[0]).length, 0);
  const tbl = html.parse('<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>');
  assert.equal(html.skeleton(tbl[0]), 'table(tbody(tr(td,td),tr(td,td)))');
  assert.ok(!/onclick|onload/i.test(html.serialize(html.parse('<div onclick="x()" ONLOAD="y">t</div>'))), 'event attributes are not written back');
});

test('skeleton comparison ignores how many rows a list has', () => {
  const s = pair(rec(meOf(ZS), listOf(A_ITEMS)), rec(meOf(LS), listOf(B_ITEMS)));
  const out = shape.fillShape(s, { json: jsonOf(WW, C_ITEMS), pathSegs: [], scrub: null });
  assert.equal(shape.skelOfHtml(out.html), shape.skelOfShape(s));
  assert.notEqual(shape.skelOfHtml(out.html + '<aside>x</aside>'), shape.skelOfShape(s));
});

test('perturb: another set of data with the same shape — every value replaced, the role kept, long lists shortened, bodies that are not data replaced', () => {
  const p = perturb.create();
  p.keep = 'admin';
  const src = { role: 'admin', name: 'Zhang San', empty: '', one: 'x', n: 42, f: 1.5, on: true, tags: ['a', 'bc'], rows: [{ id: 1, t: 'qq' }, { id: 2, t: 'rr' }, { id: 3, t: 'ss' }], deep: [[1, 2]], none: null };
  const out = p.json(src);
  assert.deepEqual(Object.keys(out), Object.keys(src));
  assert.equal(out.role, 'admin'); assert.equal(out.empty, ''); assert.equal(out.one, 'x'); assert.equal(out.none, null);
  assert.ok(perturb.MARK.test(out.name), 'a string that cannot be mistaken for real text');
  assert.ok(out.n > 9000000 && Number.isInteger(out.n), 'an integer stays an integer');
  // 时间上的一刻挪到另一刻：还是时间，写法不变
  const t0 = 1796900000, iso0 = '2026-12-09T18:02:14.500Z', day0 = '2026-12-09';
  const t2 = perturb.create().json({ at: t0, ms: t0 * 1000 + 250, iso: iso0, day: day0 });
  assert.ok(Math.abs(t2.at - t0) >= 172800 && t2.at >= 1e9 && t2.at < 4e9 && Number.isInteger(t2.at), 'epoch seconds: another moment at least two days away');
  assert.ok(Math.abs(t2.ms - (t0 * 1000 + 250)) >= 172800000 && Number.isInteger(t2.ms) && t2.ms >= 1e12, 'epoch milliseconds stay milliseconds');
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(t2.iso) && t2.iso !== iso0, 'an ISO string keeps its shape: ' + t2.iso);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(t2.day) && t2.day !== day0, 'a bare date keeps its shape');
  assert.equal(out.f % 1, 0.5); assert.equal(out.on, false);
  assert.equal(out.tags.length, 2, 'a short list of plain values keeps its length');
  assert.equal(out.deep.length, 1, 'a list of plain values is not shortened');
  assert.ok(out.deep[0].length === 2 && out.deep[0].every((x) => typeof x === 'number' && x > 9000000), 'the values inside are replaced');
  assert.equal(out.rows.length, 2, 'three or more rows: one less');
  assert.equal(new Set(out.rows.map((r) => r.t)).size, 2);
  assert.equal(src.rows.length, 3, 'the source is not changed');
  const all = [];
  const walk = (v) => { if (typeof v === 'string') all.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
  walk(out);
  const marks = all.filter((x) => perturb.MARK.test(x));
  assert.ok(marks.length >= 4 && new Set(marks).size === marks.length, 'every value gets its own fake one, so a text on the page matches exactly one place');
  assert.ok(!JSON.stringify(out).includes('Zhang San'));
  const seq = perturb.create(), seen = [];
  for (let i = 0; i < 400; i++) seen.push(seq.mark());
  assert.equal(new Set(seen).size, 400, 'each value gets its own');
  for (let i = 0; i < 8; i++) assert.ok(new Set(seen.map((m) => m[i])).size >= 20, 'letter ' + i + ' varies (a text that shows one letter of a value still says which value)');
  const body = p.body(Buffer.from(JSON.stringify({ ok: true, list: [1, 2, 3] })));
  assert.ok(!body.toString('utf8').includes('"ok":true'), 'a JSON answer comes back with other data');
  assert.equal(p.body(Buffer.from('<p>hello</p>')).toString(), 'x'.repeat(12), 'not structured data: a placeholder of the same length');
  assert.equal(p.body(Buffer.from('42')).toString(), 'xx');
});

// ---------- 时间跟答复里的时区设置走；同一个地址取了多次；从服务器时间起走的时钟 ----------
const zone = require('../../edge/lib/zone');
const pad2 = (n) => (n < 10 ? '0' : '') + n;
const inZone = (sec, name, withSec) => { const w = zone.wall(name, sec * 1000); return w.y + '/' + pad2(w.mo) + '/' + pad2(w.d) + ' ' + pad2(w.h) + ':' + pad2(w.mi) + (withSec ? ':' + pad2(w.s) : ''); }; // 某一秒在那个时区的墙上时间
const zonePage = (me, rows, name) => `<nav><b class="who">${me.display_name}</b><time class="full">${inZone(me.seen, name, true)}</time></nav><ul>${rows.map((it) => `<li><b>${it.name}</b><small>${inZone(it.at, name, false)}</small></li>`).join('')}</ul>`;
const zoneRec = (me, rows, name, meta) => shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/api/meta', body: JSON.stringify(meta || { time_zone: 'Asia/Shanghai', version: '1' }) }, { url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/feed', body: JSON.stringify({ items: rows }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: zonePage(me, rows, name) }, star });
const Z_ME = { display_name: 'Zhang San', seen: 1796900000 }, Z_ROWS = [{ id: 101, name: 'Alpha', at: 1796900100 }, { id: 102, name: 'Beta', at: 1796000000 }, { id: 103, name: 'Gamma', at: 1700000000 }];
const Z_HIM = { display_name: 'Wang Wu', seen: 1794444444 }, Z_HIS = [{ id: 177, name: 'Zeta', at: 1793000000 }, { id: 188, name: 'Eta', at: 1780000000 }, { id: 199, name: 'Theta', at: 1792000000 }]; // 5 月的一个：有夏令时的时区里写法不一样

test('perturb: a time zone name in the answers becomes another zone name (still a zone, another offset) — the page goes on writing times from the setting', () => {
  const src = { tz: 'Asia/Shanghai', city: 'Shanghai', path: 'a/b/c', utc: 'UTC', num: 480, deep: { zone: 'Europe/Berlin' } };
  const p = perturb.create(); p.keep = 'admin'; p.avoid = 480;
  const out = p.json(src);
  const now = Date.now();
  for (const [key, was] of [['tz', 'Asia/Shanghai'], ['utc', 'UTC'], ['zone', 'Europe/Berlin']]) {
    const v = key === 'zone' ? out.deep.zone : out[key];
    assert.ok(zone.valid(v) && v !== was, key + ': another zone name, got ' + v);
    assert.notEqual(zone.offset(v, now), zone.offset(was, now), key + ': another offset');
    assert.notEqual(zone.offset(v, now), 480, key + ': not the page’s own offset either');
  }
  assert.ok(perturb.MARK.test(out.city) && perturb.MARK.test(out.path), 'strings that are not zone names are still replaced');
  assert.ok(out.num > 9000000, 'numbers are not touched by this');
  const q = perturb.create(); q.keep = 'admin'; q.avoid = 480;
  assert.deepEqual(q.json(src), out, 'the same every time');
});

test('times written in the time zone of a setting in the answers (a zone name): a slot that remembers where the zone comes from; filled from the visitor’s own setting', () => {
  const p = perturb.create(); p.keep = 'admin'; p.avoid = 480;
  const meta2 = p.json({ time_zone: 'Asia/Shanghai', version: '1' }), me2 = p.json(Z_ME), rows2 = p.json(Z_ROWS);
  const B = shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/api/meta', body: JSON.stringify(meta2) }, { url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/feed', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: zonePage(me2, rows2, meta2.time_zone) }, star });
  const s = single(zoneRec(Z_ME, Z_ROWS, 'Asia/Shanghai'), B);
  assert.equal(s.stats.dates, 2, 'the page-level time and the time in the rows');
  assert.equal(s.stats.lists, 1);
  assert.ok(!JSON.stringify(s).includes('Asia/Shanghai') && !JSON.stringify(s).includes(meta2.time_zone), 'neither collection’s setting is in the shape');
  for (const name of ['America/New_York', 'Europe/Berlin', 'Asia/Kolkata']) { // 他的设置：有夏令时的、半小时偏移的
    const out = shape.fillShape(s, { json: [{ time_zone: name }, Z_HIM, { items: Z_HIS }], pathSegs: [], scrub: null });
    const h = bare(out.html);
    assert.ok(h.includes('<time class="full">' + inZone(Z_HIM.seen, name, true) + '</time>'), name + ': ' + h);
    for (const it of Z_HIS) assert.ok(h.includes('<small>' + inZone(it.at, name, false) + '</small>'), 'in his rows, ' + name);
    assert.equal(out.unbound, undefined);
    noSecrets(h);
  }
  for (const bad of [{}, { time_zone: 'Mars/Olympus' }, { time_zone: 42 }]) { // 没有设置、或不是时区名：说不清怎么写。这个人的这一页照常收
    const out = shape.fillShape(s, { json: [bad, Z_HIM, { items: Z_HIS }], pathSegs: [], scrub: null });
    assert.ok(out.unbound >= 1, 'cannot be written for him');
    assert.ok(bare(out.html).includes('<time class="full"></time>') && bare(out.html).includes('<small></small>'), 'nothing of anyone else is written there');
  }
  // 两个账号的设置不同：一样认得出
  const L = { display_name: 'Li Si', seen: 1791200000 }, L_ROWS = [{ id: 108, name: 'Delta', at: 1791111111 }];
  const s2 = pair(zoneRec(Z_ME, Z_ROWS, 'Asia/Shanghai'), zoneRec(L, L_ROWS, 'America/New_York', { time_zone: 'America/New_York', version: '1' }));
  assert.equal(s2.stats.dates, 2);
  const o2 = shape.fillShape(s2, { json: [{ time_zone: 'Europe/Moscow' }, Z_HIM, { items: Z_HIS }], pathSegs: [], scrub: null });
  assert.ok(bare(o2.html).includes('<time class="full">' + inZone(Z_HIM.seen, 'Europe/Moscow', true) + '</time>'), bare(o2.html));
});

test('a zone name in the answers that this page does not use (it writes in the browser’s zone): the slot is filled in the page’s zone, as before', () => {
  const p = perturb.create(); p.keep = 'admin'; p.avoid = 480;
  const meta2 = p.json({ time_zone: 'Europe/Berlin', version: '1' }), me2 = p.json(Z_ME), rows2 = p.json(Z_ROWS);
  const B = shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/api/meta', body: JSON.stringify(meta2) }, { url: '/auth/me', body: JSON.stringify(me2) }, { url: '/api/feed', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: zonePage(me2, rows2, 'Asia/Shanghai') }, star }); // 页面照浏览器自己的时区（东八区）写
  const s = single(zoneRec(Z_ME, Z_ROWS, 'Asia/Shanghai', { time_zone: 'Europe/Berlin', version: '1' }), B);
  assert.equal(s.stats.dates, 2);
  assert.ok(!/"zone":\[/g.test(JSON.stringify(s.doc)), 'nothing refers to the setting');
  const out = shape.fillShape(s, { json: [{ time_zone: 'America/New_York' }, Z_HIM, { items: Z_HIS.slice(0, 1) }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<time class="full">' + inZone(Z_HIM.seen, 'Asia/Shanghai', true) + '</time>'), 'the page’s zone: ' + bare(out.html));
});

test('two zone settings in the answers and both explain the text: it cannot be told which one the page follows — those cells are left empty, the rest is shared', () => {
  const L = { display_name: 'Li Si', seen: 1791200000 }, L_ROWS = [{ id: 108, name: 'Delta', at: 1791111111 }];
  const s = pair(zoneRec(Z_ME, Z_ROWS, 'Asia/Shanghai', { time_zone: 'Asia/Shanghai', other_zone: 'Asia/Shanghai' }), zoneRec(L, L_ROWS, 'America/New_York', { time_zone: 'America/New_York', other_zone: 'America/New_York' }));
  assert.equal(s.stats.dates, 0, 'no time slot: it cannot be told which setting the page follows');
  assert.equal(s.stats.lists, 1, 'the rows are still a list');
  assert.equal(s.stats.blanked, 2, 'the time on the page and the time in the rows');
  assert.ok(!/"zone":\[/g.test(JSON.stringify(s.doc)), 'nothing refers to a setting');
  const out = shape.fillShape(s, { json: [{ time_zone: 'Europe/Moscow' }, Z_HIM, { items: Z_HIS }], pathSegs: [], scrub: null });
  const h = bare(out.html);
  assert.ok(h.includes('<time class="full"></time>') && h.includes('<li><b>Zeta</b><small></small></li>'), 'the times are empty, the names are his own: ' + h);
  assert.equal(out.unbound, undefined);
  noSecrets(h);
});

test('a clock that starts from the answer’s “server time”, written in the zone of a setting (the page keeps the first of two answers): filled with the visitor’s own server time, marked for the visitor’s script to tick', () => {
  const NOW = Date.UTC(2026, 11, 10, 10, 24, 10), iso = (ms) => new Date(ms).toISOString();
  const p = perturb.create(); p.keep = 'admin'; p.avoid = 480;
  const first = p.json({ server_time: iso(NOW), time_zone: 'Asia/Shanghai' }), last = p.json({ server_time: iso(NOW), time_zone: 'Asia/Shanghai' }), me2 = p.json({ display_name: 'Zhang San', role: 'admin' });
  assert.ok(first.server_time !== last.server_time && Math.abs(Date.parse(first.server_time) - NOW) > 172800000, 'the two answers differ');
  const clk = (ms, z, who) => `<nav><small class="clock">${inZone(ms / 1000, z, true)}</small><b class="who">${who}</b></nav>`;
  const mk = (calls, html) => shape.makeRecord({ role: 'admin', path: '/home', calls, page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html }, star });
  const A = mk([{ url: '/api/meta', body: JSON.stringify({ server_time: iso(NOW), time_zone: 'Asia/Shanghai' }) }, { url: '/auth/me', body: JSON.stringify({ display_name: 'Zhang San', role: 'admin' }) }], clk(NOW, 'Asia/Shanghai', 'Zhang San'));
  const B = (withEarlier) => mk([{ url: '/api/meta', body: JSON.stringify(last), more: withEarlier ? [JSON.stringify(first)] : [] }, { url: '/auth/me', body: JSON.stringify(me2) }], clk(Date.parse(first.server_time), first.time_zone, me2.display_name)); // 页面上的时钟照第一次取到的那一份画
  const s = single(A, B(true), { now: NOW + 3000 });
  assert.equal(s.stats.clocks, 0, 'it is a time slot');
  assert.equal(s.stats.dates, 1);
  assert.ok(!JSON.stringify(s).includes('data-rbi-clock'), 'not left empty: it is filled from data');
  const out = shape.fillShape(s, { json: [{ server_time: iso(NOW + 60000), time_zone: 'America/New_York' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null });
  const h = bare(out.html);
  assert.ok(h.includes('<small class="clock" data-rbi-live="YYYY/MM/DD HH:mm:ss" data-rbi-tz="America/New_York">' + inZone((NOW + 60000) / 1000, 'America/New_York', true) + '</small>'), h);
  noSecrets(h);
  // 只留最后一次的答复时（早先的做法）：时钟上的字跟哪一份都对不上——那一格留空、不标；名字照常
  const noEarlier = single(A, B(false), { now: NOW + 3000 });
  assert.ok(noEarlier.stats.dates === 0 && noEarlier.stats.clocks === 0 && noEarlier.stats.blanked === 1, JSON.stringify(noEarlier.stats));
  assert.equal(bare(shape.fillShape(noEarlier, { json: [{ server_time: iso(NOW + 60000), time_zone: 'America/New_York' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null }).html), '<nav><small class="clock"></small><b class="who">Wang Wu</b></nav>');
  // 四个小时前的服务器时间：不是“收的时候就是现在”，不标记（填进去照原样留着）
  const OLD = NOW - 4 * 3600000;
  const so = single(mk([{ url: '/api/meta', body: JSON.stringify({ server_time: iso(OLD), time_zone: 'Asia/Shanghai' }) }, { url: '/auth/me', body: JSON.stringify({ display_name: 'Zhang San', role: 'admin' }) }], clk(OLD, 'Asia/Shanghai', 'Zhang San')), B(true), { now: NOW + 3000 });
  const oo = shape.fillShape(so, { json: [{ server_time: iso(NOW), time_zone: 'Asia/Shanghai' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null });
  assert.ok(!bare(oo.html).includes('data-rbi-live') && bare(oo.html).includes('<small class="clock">' + inZone(NOW / 1000, 'Asia/Shanghai', true) + '</small>'), bare(oo.html));
});

test('a clock that follows the visitor’s own time but is written in the zone of a setting: left empty with its format and the place the zone comes from', () => {
  const NOW = Date.UTC(2026, 11, 10, 10, 24, 10);
  const p = perturb.create(); p.keep = 'admin'; p.avoid = 480;
  const meta2 = p.json({ time_zone: 'Asia/Shanghai' }), me2 = p.json({ display_name: 'Zhang San', role: 'admin' });
  const clk = (ms, z, who) => `<nav><small class="clock">${inZone(ms / 1000, z, true)}</small><b class="who">${who}</b></nav>`;
  const mk = (meta, me, html) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/meta', body: JSON.stringify(meta) }, { url: '/auth/me', body: JSON.stringify(me) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html }, star });
  const s = single(mk({ time_zone: 'Asia/Shanghai' }, { display_name: 'Zhang San', role: 'admin' }, clk(NOW, 'Asia/Shanghai', 'Zhang San')), mk(meta2, me2, clk(NOW + 4000, meta2.time_zone, me2.display_name)), { now: NOW + 5000 });
  assert.equal(s.stats.clocks, 1);
  assert.equal(s.stats.slots, 1, 'only the name');
  const out = shape.fillShape(s, { json: [{ time_zone: 'America/New_York' }, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null });
  assert.ok(/<small class="clock" data-rbi-clock="YYYY\/MM\/DD HH:mm:ss" data-rbi-tz="America\/New_York"><\/small>/.test(bare(out.html)), bare(out.html));
  assert.ok(!out.html.includes(':24:'), 'no time of anyone’s is in the page');
  assert.ok(shape.fillShape(s, { json: [{}, { display_name: 'Wang Wu', role: 'admin' }], pathSegs: [], scrub: null }).unbound >= 1, 'no setting of his own: not written');
});

test('an API the page fetches twice while it is collected: text drawn from the earlier answer still binds (earlier answers are kept for matching; filling uses the visitor’s own)', () => {
  const p = perturb.create(); p.keep = 'admin';
  const A = shape.makeRecord({ role: 'admin', path: '/job', calls: [{ url: '/api/job', body: JSON.stringify({ state: 'Running', owner: 'Zhang San' }), more: [JSON.stringify({ state: 'Queued', owner: 'Zhang San' })] }], page: { title: 'Job', css: '', docAttrs: '', bodyClass: '', html: '<p class="state">Queued</p><p>Owner: Zhang San</p>' }, star }); // 页面上的状态是早的那一次的
  const last = p.json({ state: 'Running', owner: 'Zhang San' }), early = p.json({ state: 'Queued', owner: 'Zhang San' });
  assert.ok(last.state !== early.state && last.owner !== early.owner);
  const B = shape.makeRecord({ role: 'admin', path: '/job', calls: [{ url: '/api/job', body: JSON.stringify(last), more: [JSON.stringify(early)] }], page: { title: 'Job', css: '', docAttrs: '', bodyClass: '', html: `<p class="state">${early.state}</p><p>Owner: ${early.owner}</p>` }, star });
  const s = single(A, B);
  assert.equal(s.stats.slots, 2);
  const out = shape.fillShape(s, { json: [{ state: 'Failed', owner: 'Wang Wu' }], pathSegs: [], scrub: null });
  assert.ok(bare(out.html).includes('<p class="state">Failed</p><p>Owner: Wang Wu</p>'), bare(out.html));
  noSecrets(out.html);
});

// ---------- 行里一个字的值 ----------
const cntPage = (me, rows) => `<nav><b class="who">${me.display_name}</b></nav><table><tbody>${rows.map((it) => `<tr><td>${it.name}</td><td class="n">${it.count}</td><td class="f">${it.flag}</td></tr>`).join('')}</tbody></table>`;
const cntRec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/alerts', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/alerts', body: JSON.stringify({ alerts: rows }) }], page: { title: 'Alerts', css: '', docAttrs: '', bodyClass: '', html: cntPage(me, rows) }, star });
const CNT_A = [{ id: 1, name: 'Alpha', count: 1, flag: true }, { id: 2, name: 'Beta', count: 0, flag: false }, { id: 3, name: 'Gamma', count: 2, flag: false }];

test('a one-character value in a row (a count of 0–9, true/false): too short for the value table — bound by finding the field that is exactly it, checked on every row', () => {
  const p = perturb.create(); p.keep = 'admin';
  const me2 = p.json({ display_name: 'Zhang San', role: 'admin' }), rows2 = p.json(CNT_A);
  const B = cntRec(me2, rows2);
  const s = single(cntRec({ display_name: 'Zhang San', role: 'admin' }, CNT_A), B);
  assert.equal(s.stats.lists, 1);
  const HIS = [{ id: 7, name: 'Zeta', count: 3, flag: false }, { id: 8, name: 'Eta', count: 1, flag: true }, { id: 9, name: 'Theta', count: 0, flag: false }];
  const out = shape.fillShape(s, { json: [{ display_name: 'Wang Wu', role: 'admin' }, { alerts: HIS }], pathSegs: [], scrub: null });
  const h = bare(out.html);
  assert.ok(h.includes('<tr><td>Zeta</td><td class="n">3</td><td class="f">false</td></tr>') && h.includes('<tr><td>Eta</td><td class="n">1</td><td class="f">true</td></tr>') && h.includes('<tr><td>Theta</td><td class="n">0</td><td class="f">false</td></tr>'), 'his own counts and flags: ' + h);
  assert.equal(out.unbound, undefined);
  noSecrets(h);
  // 两个账号第一行上都是 1：是数据，不是固定文字
  const L_ROWS = [{ id: 5, name: 'Delta', count: 1, flag: false }, { id: 6, name: 'Epsilon', count: 4, flag: true }];
  const s2 = pair(cntRec({ display_name: 'Zhang San', role: 'admin' }, CNT_A), cntRec({ display_name: 'Li Si', role: 'admin' }, L_ROWS));
  assert.equal(s2.stats.lists, 1);
  assert.ok(!JSON.stringify(s2.doc).includes('"v":"1"') && !JSON.stringify(s2.doc).includes('"v":"true"'), 'nothing of either account is left as fixed text');
  const o2 = shape.fillShape(s2, { json: [{ display_name: 'Wang Wu', role: 'admin' }, { alerts: HIS }], pathSegs: [], scrub: null });
  assert.ok(bare(o2.html).includes('<td class="n">3</td><td class="f">false</td>'), bare(o2.html));
});

test('two fields that are both exactly the one-character text on every row: both are kept, and a visitor for whom they disagree gets his own page collected', () => {
  const page = (me, rows) => `<table><tbody>${rows.map((it) => `<tr><td>${it.name}</td><td class="n">${it.a}</td></tr>`).join('')}</tbody></table>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/x', calls: [{ url: '/api/x', body: JSON.stringify({ xs: rows }) }], page: { title: 'X', css: '', docAttrs: '', bodyClass: '', html: page(me, rows) }, star });
  const A = [{ name: 'Alpha', a: 1, b: 1 }, { name: 'Beta', a: 0, b: 0 }], B = [{ name: 'Delta', a: 3, b: 3 }, { name: 'Epsilon', a: 3, b: 3 }];
  const s = pair(rec({}, A), rec({}, B));
  assert.equal(s.stats.lists, 1);
  const same = shape.fillShape(s, { json: [{ xs: [{ name: 'Zeta', a: 2, b: 2 }] }], pathSegs: [], scrub: null });
  assert.ok(bare(same.html).includes('<td class="n">2</td>') && !same.unbound, bare(same.html));
  const differ = shape.fillShape(s, { json: [{ xs: [{ name: 'Zeta', a: 2, b: 5 }] }], pathSegs: [], scrub: null });
  assert.ok(differ.unbound >= 1 && bare(differ.html).includes('<td class="n"></td>'), 'cannot be told which field the page shows: not written for him');
});

// ---------- docs/twelve-hours.md：没画完、临时面板、格子不一样多、对不上数组的表、相对时间 ----------
test('one side has not drawn its main area yet: that pair is not used for a shape (reason unfinished), with either way; a small block that is on one side only is not taken for that', () => {
  const shell = (main) => `<nav><a href="/projects">Projects</a><span class="who"></span></nav><main>${main}</main><div class="foot">Version 1.2.3</div>`;
  const table = (ids) => `<table><tbody>${ids.map((i) => `<tr><td class="c">Item ${i}</td><td><a href="/items/${i}">Open</a></td><td><i>tag</i><b>x</b><u>y</u></td></tr>`).join('')}</tbody></table>`;
  const mk = (main, ids) => shape.makeRecord({ role: 'admin', path: '/p', calls: [{ url: '/auth/me', body: JSON.stringify({ id: 'u_1', display_name: 'Zhang San' }) }, { url: '/api/items', body: JSON.stringify({ items: ids.map((id) => ({ id, name: 'Item ' + id })) }) }], page: { title: 'P', css: '', docAttrs: '', bodyClass: '', html: shell(main) }, star });
  const A = mk(table([1, 2, 3, 4, 5]), [1, 2, 3, 4, 5]);
  const empty = mk('<div class="loading"></div>', [1, 2, 3, 4, 5]); // 主区域没画出来（数据还没回来就拍了）
  const unfinished = (e) => e.reason === 'unfinished';
  assert.throws(() => pair(A, empty), unfinished, 'the other account’s page is not drawn');
  assert.throws(() => pair(empty, A), unfinished, 'or the first one’s');
  assert.throws(() => single(A, empty), unfinished);
  // 多出来的那一块很小（一条提示）：不是没画完，剪掉就是；两边都有的列表照常
  const s = pair(A, mk('<p class="tip">New</p>' + table([9, 8, 7, 6, 5]), [9, 8, 7, 6, 5]));
  assert.equal(s.stats.lists, 1);
  assert.ok(!JSON.stringify(s).includes('class="tip"') && !JSON.stringify(s).includes('>New<'), 'the tip that only one side has is cut');
});

test('rows with a different number of cells: the row template keeps the cells they have in common; the extra cells are not in the shape — with either way', () => {
  const page = (rows) => `<table><tbody>${rows.map((it) => `<tr><td>${it.name}</td><td>${it.owner}</td><td><a href="/items/${it.id}">Open</a></td>${it.extra ? '<td class="x">' + it.extra + '</td>' : ''}</tr>`).join('')}</tbody></table>`; // 最后那一格（备注）有的行没有
  const mk = (rows) => shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/api/items', body: JSON.stringify({ items: rows }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const A = [{ id: 101, name: 'Alpha', owner: 'Zhang San', extra: 'e1' }, { id: 102, name: 'Beta', owner: 'Li Si' }, { id: 103, name: 'Gamma', owner: 'Wang Wu', extra: 'e3' }];
  const HIM = [{ id: 177, name: 'Zeta', owner: 'Ada Byron', extra: 'h1' }, { id: 188, name: 'Eta', owner: 'Otto I' }];
  const check = (s, how) => {
    assert.equal(s.stats.lists, 1, how + ': one list');
    const out = shape.fillShape(s, { json: [{ items: HIM }], pathSegs: [], scrub: null });
    assert.equal(bare(out.html), '<table><tbody><tr><td>Zeta</td><td>Ada Byron</td><td><a href="/items/177">Open</a></td></tr><tr><td>Eta</td><td>Otto I</td><td><a href="/items/188">Open</a></td></tr></tbody></table>', how + ': his rows, the common cells only: ' + bare(out.html));
    assert.ok(!/class="x"|e1|e3/.test(JSON.stringify(s)), how + ': the extra cell is not in the shape');
  };
  check(pair(mk(A), mk([{ id: 108, name: 'Delta', owner: 'Zhao Liu', extra: 'e8' }])), 'two accounts');
  const p = perturb.create(), rows2 = p.json(A).slice(0, 2);
  check(single(mk(A), shape.makeRecord({ role: 'admin', path: '/items', calls: [{ url: '/api/items', body: JSON.stringify({ items: rows2 }) }], page: { title: 'Items', css: '', docAttrs: '', bodyClass: '', html: page(rows2) }, star })), 'one account');
});

test('a table that matches no array is left empty and the rest of the page is still shared (also when the two sides show a different number of rows); what the rows showed is nowhere', () => {
  const page = (ids) => `<nav><a href="/projects">Projects</a><span class="who"></span></nav><h1>Items</h1><table><tbody>${ids.map((i) => `<tr><td class="c">Item ${i}</td><td><a href="/items/${i}">Open</a></td><td><i>tag</i><b>x</b><u>y</u></td></tr>`).join('')}</tbody></table><div class="foot">Version 1.2.3</div>`;
  // 答复里的数组比页面上的行多一个（页面只画前几个）：行数对不上数组
  const mk = (shown, total) => shape.makeRecord({ role: 'admin', path: '/p', calls: [{ url: '/auth/me', body: JSON.stringify({ id: 'u_1', display_name: 'Zhang San' }) }, { url: '/api/items', body: JSON.stringify({ items: total.map((id) => ({ id, name: 'Item ' + id })) }) }], page: { title: 'P', css: '', docAttrs: '', bodyClass: '', html: page(shown) }, star });
  const fill = (s) => bare(shape.fillShape(s, { json: [{ id: 'u_9', display_name: 'Wang Wu' }, { items: [] }], pathSegs: [], scrub: null }).html);
  const s = pair(mk([11, 12, 13], [11, 12, 13, 14]), mk([21, 22, 23], [21, 22, 23, 24]));
  assert.equal(s.stats.lists, 0);
  assert.equal(s.stats.tables, 1, 'the table is left empty');
  assert.ok(s.notes.some((x) => / blank-table rows=3/.test(x)), 'the notes say so (count only): ' + s.notes.join(' | '));
  assert.equal(fill(s), '<nav><a href="/projects">Projects</a><span class="who"></span></nav><h1>Items</h1><table><tbody></tbody></table><div class="foot">Version 1.2.3</div>', 'everything around the table is there');
  assert.ok(!JSON.stringify(s).includes('Item 1') && !JSON.stringify(s).includes('/items/1'), 'nothing of what the rows showed is in the shape');
  // 两边行数不同、又对不上数组：一样
  const d = pair(mk([11, 12, 13], [11, 12, 13, 14]), mk([21, 22], [21, 22, 23]));
  assert.equal(d.stats.tables, 1);
  assert.ok(fill(d).includes('<table><tbody></tbody></table>'), 'empty: ' + fill(d));
});

test('relative times ("5 minutes ago") are left empty — also when both collections show the same one; they are not made slots, and an ordinary text that merely contains those words is not touched', () => {
  const mk = (me, ago, sec) => shape.makeRecord({ role: 'admin', path: '/p', calls: [{ url: '/auth/me', body: JSON.stringify({ id: 'u_1', display_name: me }) }, { url: '/api/x', body: JSON.stringify({ seconds_ago: sec }) }], page: { title: 'P', css: '', docAttrs: '', bodyClass: '', html: `<b>${me}</b><span class="ago">${ago}</span><i>Updated</i>` }, star });
  const fill = (s) => bare(shape.fillShape(s, { json: [{ id: 'u_9', display_name: 'Wang Wu' }, { seconds_ago: 9 }], pathSegs: [], scrub: null }).html);
  const s = pair(mk('Zhang San', '5 minutes ago', 300), mk('Li Si', '2 hours ago', 7200));
  assert.equal(fill(s), '<b>Wang Wu</b><span class="ago"></span><i>Updated</i>');
  assert.ok(!JSON.stringify(s).includes('minutes ago') && !JSON.stringify(s).includes('data-rbi-clock'), 'the text of the moment of collection is not kept; it is not a clock either');
  const same = single(mk('Zhang San', 'a month ago', 1), mk('Xybcccccqz', 'a month ago', 9000001)); // 两份碰巧一样
  assert.ok(!JSON.stringify(same).includes('month ago'), 'not kept even then');
  assert.equal(fill(same), '<b>Wang Wu</b><span class="ago"></span><i>Updated</i>');
  const plain = pair(mk('Zhang San', 'Minutes ago matter', 1), mk('Li Si', 'Minutes ago matter', 2));
  assert.equal(plain.stats.blanked, 0, 'an ordinary text is not touched');
});

test('a page where most text cannot be matched is not shared (reason blank): leaving nearly everything empty is no use', () => {
  const cells = (n, pre) => Array.from({ length: n }, (_, i) => `<p>${pre}${i}: ${1000 + i} items</p>`).join('');
  const mk = (html, names) => shape.makeRecord({ role: 'admin', path: '/p', calls: names ? [{ url: '/api/x', body: JSON.stringify({ names }) }] : [], page: { title: 'P', css: '', docAttrs: '', bodyClass: '', html }, star });
  let err = null;
  assert.throws(() => pair(mk('<h1>Board</h1>' + cells(30, 'A')), mk('<h1>Board</h1>' + cells(30, 'B'))), (e) => { err = e; return e.reason === 'blank'; });
  assert.ok(/ blanked=30\/32 /.test(err.info), err.info); // 30 个对不上的格子 + 标题 + 页面标题
  // 一半左右对不上、其余的是数据：照常共用（对得上的填，对不上的留空）
  const mixed = (pre) => '<h1>Board</h1>' + Array.from({ length: 30 }, (_, i) => `<p class="n">${pre}${i}</p>`).join('') + cells(30, pre);
  const names = (pre) => Array.from({ length: 30 }, (_, i) => pre + i);
  const few = pair(mk(mixed('A'), names('A')), mk(mixed('B'), names('B')));
  const fo = bare(shape.fillShape(few, { json: [{ names: ['h0', 'h1'] }], pathSegs: [], scrub: null }).html);
  assert.ok(few.stats.lists === 1 && few.stats.tables === 1 && fo === '<h1>Board</h1><p class="n">h0</p><p class="n">h1</p>', 'the names are a list filled from his own answer; the counts next to them (computed by the page) are left empty: ' + fo + ' ' + JSON.stringify(few.stats));
});

test('residual scan with one account: a value that is in both answers at the same place and on the page is not left as fixed text either — it is a slot, filled only where this person’s answers agree', () => {
  // 两份答复里都有、又没有唯一的指针可绑（同一个值出现在两处）：页面上那几个字不留下，做成带着两处候选的槽
  const mk = (html) => shape.makeRecord({ role: 'admin', path: '/home', calls: [{ url: '/api/x', body: JSON.stringify({ first: 'Shared Project Name', second: 'Shared Project Name', city: 'Metro City' }) }], page: { title: 'Home', css: '', docAttrs: '', bodyClass: '', html }, star });
  const s = single(mk('<i>Shared Project Name</i><u>Metro City</u>'), mk('<i>Shared Project Name</i><u>Metro City</u>'));
  assert.ok(!JSON.stringify(s).includes('Shared Project Name'), 'not in the shape as text');
  const same = shape.fillShape(s, { json: [{ first: 'North Plan', second: 'North Plan', city: 'Harbour Town' }], pathSegs: [], scrub: null });
  assert.equal(bare(same.html), '<i>North Plan</i><u>Harbour Town</u>', 'his own value');
  const differ = shape.fillShape(s, { json: [{ first: 'North Plan', second: 'South Plan', city: 'Harbour Town' }], pathSegs: [], scrub: null });
  assert.ok(differ.unbound >= 1 && !differ.html.includes('Plan'), 'two different values of his own: nothing is written there, and this page is collected for him instead');
});

// ---------- 页面自己排了次序：认出按什么排 ----------
test('a page that sorts its rows by a time of its own (newest first) is shared: the order is recognised from both collections and his rows are filled in that order, from his own times', () => {
  const byTime = (rows) => rows.slice().sort((x, y) => y.at - x.at);
  const page = (rows) => `<ul>${byTime(rows).map((it) => `<li><b>${it.name}</b><small>${it.owner}</small></li>`).join('')}</ul>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/feed', body: JSON.stringify({ items: rows }) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const at = (d) => 1790000000 + d * 86400;
  const A = [{ id: 101, name: 'Alpha', owner: 'Zhang San', at: at(3) }, { id: 102, name: 'Beta', owner: 'Li Si', at: at(9) }, { id: 103, name: 'Gamma', owner: 'Wang Wu', at: at(1) }]; // 答复的次序不是按时间的
  const B = [{ id: 108, name: 'Delta', owner: 'Zhao Liu', at: at(7) }, { id: 109, name: 'Epsilon', owner: 'Sun Qi', at: at(2) }, { id: 110, name: 'Zeta', owner: 'Ada Byron', at: at(5) }];
  const ME = { id: 'u_1', display_name: 'Zhang San', role: 'admin' }, OTHER = { id: 'u_2', display_name: 'Li Si', role: 'admin' };
  const s = pair(rec(ME, A), rec(OTHER, B));
  assert.equal(s.stats.lists, 1, 'the list stays');
  assert.ok(s.notes.some((x) => / sorted by=\/at desc/.test(x)), 'the notes say by what (the key only): ' + s.notes.join(' | '));
  assert.ok(JSON.stringify(s).includes('"ptr":"/at","dir":-1'), 'the rule itself is in the shape (key and direction only)');
  const HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin' }, ROWS = [{ id: 177, name: 'Zeta', owner: 'Otto I', at: at(4) }, { id: 188, name: 'Eta', owner: 'Ada Byron', at: at(12) }, { id: 199, name: 'Theta', owner: 'Ivan IV', at: at(6) }];
  const rowsOf = (h) => [...bare(h).matchAll(/<b>([^<]+)<\/b>/g)].map((m) => m[1]);
  const out = shape.fillShape(s, { json: [HIM, { items: ROWS }], pathSegs: [], scrub: null });
  assert.deepEqual(rowsOf(out.html), ['Eta', 'Theta', 'Zeta'], 'newest first, from his own times: ' + bare(out.html));
  noSecrets(out.html);
  assert.ok(out.unbound === undefined && OWN_IDS(out.html));
  // 来的人的数据里有排不了的（没有那个时间）：说不清怎么排，照常为他收一页
  const bad = shape.fillShape(s, { json: [HIM, { items: [{ id: 1, name: 'Zeta', owner: 'Otto I' }] }], pathSegs: [], scrub: null });
  assert.equal(bad.unbound, 1);
  assert.ok(!bare(bad.html).includes('<li>'), 'the rows are not written in an order that may be wrong: ' + bare(bad.html));
  // 一个账号收两次：换了数据的那一份，时间各挪到别的日子，页面照挪过的时间排——同一条规则两份都对得上
  const p = perturb.create(), fake = p.json({ items: A }), fakeMe = p.json(ME);
  const s2 = single(rec(ME, A), shape.makeRecord({ role: 'admin', path: '/feed', calls: [{ url: '/auth/me', body: JSON.stringify(fakeMe) }, { url: '/api/feed', body: JSON.stringify(fake) }], page: { title: 'Feed', css: '', docAttrs: '', bodyClass: '', html: page(fake.items) }, star }));
  assert.equal(s2.stats.lists, 1, 'with one account too');
  const out2 = shape.fillShape(s2, { json: [HIM, { items: ROWS }], pathSegs: [], scrub: null });
  assert.deepEqual(rowsOf(out2.html), ['Eta', 'Theta', 'Zeta'], 'with one account too: ' + bare(out2.html));
  noSecrets(out2.html);
});

test('a page that groups its rows by a status and sorts inside each group: the rule is recognised; the status values themselves are not written into the shape (only digests), and a status never seen is not guessed', () => {
  const order = ['active', 'paused', 'archived']; // 页面自己的先后：活动的、暂停的、归档的；认不出来的状态排在最后
  const shown = (rows) => rows.slice().sort((x, y) => { const gx = order.indexOf(x.status), gy = order.indexOf(y.status); return (gx < 0 ? 99 : gx) - (gy < 0 ? 99 : gy) || y.at - x.at; });
  const page = (rows) => `<ul>${shown(rows).map((it) => `<li><b>${it.name}</b><small>${it.owner}</small></li>`).join('')}</ul>`;
  const rec = (me, rows) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const at = (d) => 1790000000 + d * 86400;
  const A = [{ id: 101, name: 'Alpha', owner: 'Zhang San', status: 'paused', at: at(3) }, { id: 102, name: 'Beta', owner: 'Li Si', status: 'active', at: at(1) }, { id: 103, name: 'Gamma', owner: 'Wang Wu', status: 'archived', at: at(8) }, { id: 104, name: 'Delta', owner: 'Zhao Liu', status: 'active', at: at(6) }, { id: 105, name: 'Epsilon', owner: 'Sun Qi', status: 'archived', at: at(2) }, { id: 106, name: 'Zeta', owner: 'Ada Byron', status: 'paused', at: at(9) }, { id: 107, name: 'Eta', owner: 'Otto I', status: 'active', at: at(5) }]; // 七行：活动的三个、暂停的两个、归档的两个
  const B = [{ id: 108, name: 'Epsilon', owner: 'Sun Qi', status: 'paused', at: at(2) }, { id: 109, name: 'Zeta', owner: 'Ada Byron', status: 'active', at: at(9) }, { id: 110, name: 'Eta', owner: 'Otto I', status: 'active', at: at(4) }];
  const ME = { id: 'u_1', display_name: 'Zhang San', role: 'admin' }, OTHER = { id: 'u_2', display_name: 'Li Si', role: 'admin' };
  const s = pair(rec(ME, A), rec(OTHER, B));
  assert.equal(s.stats.lists, 1, 'the list stays');
  const said = s.notes.find((x) => / sorted /.test(x)) || '';
  assert.ok(/ by=\/status\(groups=3\) then \/at desc(?: alt=\d+)?(?: \(one account[^)]*\))?$/.test(said), 'the notes say by what (keys and a count only): ' + said);
  const text = JSON.stringify(s);
  for (const w of ['active', 'paused', 'archived']) assert.ok(!text.includes(w), 'the status values are not in the shape: ' + w);
  const HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin' }, ROWS = [{ id: 177, name: 'Zeta', owner: 'Ivan IV', status: 'archived', at: at(2) }, { id: 188, name: 'Eta', owner: 'Otto I', status: 'active', at: at(5) }, { id: 199, name: 'Theta', owner: 'Ada Byron', status: 'active', at: at(7) }];
  const rowsOf = (h) => [...bare(h).matchAll(/<b>([^<]+)<\/b>/g)].map((m) => m[1]);
  const out = shape.fillShape(s, { json: [HIM, { jobs: ROWS }], pathSegs: [], scrub: null });
  assert.deepEqual(rowsOf(out.html), ['Theta', 'Eta', 'Zeta'], 'the active ones first, newest first inside the group, then the archived one: ' + bare(out.html));
  noSecrets(out.html);
  assert.ok(out.unbound === undefined);
  // 一个两边都没见过的状态：说不清它该排在哪一组，照常为他收一页
  const odd = shape.fillShape(s, { json: [HIM, { jobs: [{ id: 1, name: 'Zeta', owner: 'Otto I', status: 'failed', at: at(2) }] }], pathSegs: [], scrub: null });
  assert.equal(odd.unbound, 1);
  assert.ok(!bare(odd.html).includes('<li>'), 'not guessed: ' + bare(odd.html));
  // 一个账号收两次：换了数据的那一份里状态都是假字
  const p = perturb.create(), fake = p.json({ jobs: A }), fakeMe = p.json(ME);
  const s2 = single(rec(ME, A), shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/auth/me', body: JSON.stringify(fakeMe) }, { url: '/api/jobs', body: JSON.stringify(fake) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(fake.jobs) }, star }));
  assert.equal(s2.stats.lists, 1, 'with one account too: ' + JSON.stringify(s2.stats));
  assert.ok((s2.notes || []).some((x) => /one account: recognised on the real page only\)$/.test(x)), 'the notes say that the grouping was recognised on the real page only: ' + (s2.notes || []).join(' | '));
  assert.deepEqual(rowsOf(shape.fillShape(s2, { json: [HIM, { jobs: ROWS }], pathSegs: [], scrub: null }).html), ['Theta', 'Eta', 'Zeta']);
});

// ---------- 各行的结构都不一样的一串 ----------
test('rows whose structure differs from row to row (a cell some rows do not have, a cell with a varying number of tags in it): still one list; the row template keeps the cells every row has, on both sides', () => {
  const chips = (it) => (it.tags || []).map((x) => `<span><span>${x}</span></span>`).join('');
  const page = (rows) => `<table><tbody>${rows.map((it) => `<tr><td>${it.name}</td>${it.note ? '<td class="mid">' + it.note + '</td>' : ''}<td><span><span>${it.status}</span></span>${chips(it)}</td><td>${it.owner}</td></tr>`).join('')}</tbody></table>`; // 中间那一格（备注）有的行没有；状态后面的小标签个数跟着数据变
  const mk = (me, rows) => shape.makeRecord({ role: 'admin', path: '/runs', calls: [{ url: '/auth/me', body: JSON.stringify(me) }, { url: '/api/runs', body: JSON.stringify({ runs: rows }) }], page: { title: 'Runs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const A = [
    { id: 101, name: 'Alpha', owner: 'Zhang San', status: 'active', note: 'n1', tags: ['ta', 'tb'] },
    { id: 102, name: 'Beta', owner: 'Li Si', status: 'active', tags: ['tc'] },
    { id: 103, name: 'Gamma', owner: 'Wang Wu', status: 'paused', note: 'n3' },
    { id: 104, name: 'Delta', owner: 'Zhao Liu', status: 'paused', tags: ['td', 'te', 'tf'] },
  ];
  const B = [{ id: 108, name: 'Epsilon', owner: 'Sun Qi', status: 'active', note: 'n8', tags: ['tx'] }, { id: 109, name: 'Zeta', owner: 'Ada Byron', status: 'paused', tags: ['ty', 'tz'] }];
  const ME = { id: 'u_1', display_name: 'Zhang San', role: 'admin' }, OTHER = { id: 'u_2', display_name: 'Li Si', role: 'admin' };
  const HIM = { id: 'u_9', display_name: 'Wang Wu', role: 'admin' }, ROWS = [{ id: 177, name: 'Eta', owner: 'Ivan IV', status: 'active', note: 'h1', tags: ['t1', 't2'] }, { id: 188, name: 'Theta', owner: 'Otto I', status: 'paused', tags: ['t3'] }];
  const check = (s, how) => {
    assert.equal(s.stats.lists, 1, how + ': one list ' + JSON.stringify(s.stats));
    const out = shape.fillShape(s, { json: [HIM, { runs: ROWS }], pathSegs: [], scrub: null });
    assert.equal(bare(out.html), '<table><tbody><tr><td>Eta</td><td><span><span>active</span></span></td><td>Ivan IV</td></tr><tr><td>Theta</td><td><span><span>paused</span></span></td><td>Otto I</td></tr></tbody></table>', how + ': his rows, the cells every row has (name, status, owner), each aligned where it is in that row: ' + bare(out.html));
    assert.ok(out.unbound === undefined && OWN_IDS(out.html));
    assert.ok(!/class="mid"|>n1<|>n3<|>ta</.test(JSON.stringify(s)), how + ': the cell some rows do not have, and the tags, are not in the shape');
    noSecrets(out.html);
  };
  check(pair(mk(ME, A), mk(OTHER, B)), 'two accounts');
  const p = perturb.create(), fake = p.json({ runs: A }), fakeMe = p.json(ME);
  check(single(mk(ME, A), shape.makeRecord({ role: 'admin', path: '/runs', calls: [{ url: '/auth/me', body: JSON.stringify(fakeMe) }, { url: '/api/runs', body: JSON.stringify(fake) }], page: { title: 'Runs', css: '', docAttrs: '', bodyClass: '', html: page(fake.runs) }, star })), 'one account');
});

test('a list whose row cells are mostly the page’s own computed text (labels written from a status, formatted numbers): those cells are left empty, the rest of the row is shared — one unmatched word does not veto the page', () => {
  const page = (rows) => `<ul>${rows.map((it) => `<li><b>${it.name}</b><small>${it.status === 'on' ? 'Running' : 'Stopped'}</small><i>${it.status === 'on' ? 'Yes' : 'No'}</i><em>${it.status === 'on' ? 'Up' : 'Down'}</em></li>`).join('')}</ul>`; // 四格里只有名字是从答复来的，其余三格是脚本照状态写的
  const rec = (rows) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(rows) }, star });
  const A = [{ id: 101, name: 'Alpha', status: 'on' }, { id: 102, name: 'Beta', status: 'off' }, { id: 103, name: 'Gamma', status: 'on' }, { id: 104, name: 'Delta', status: 'off' }];
  const B = [{ id: 108, name: 'Epsilon', status: 'on' }, { id: 109, name: 'Zeta', status: 'off' }];
  const x = rec(A), y = rec(B);
  const s = shape.extract(x, y, 'single', { perturbed: true });
  assert.equal(s.stats.lists, 1, 'the list stays: the name is this person’s, the computed cells are left empty (docs/twelve-hours.md, rule 3)');
  assert.ok(s.notes.some((n) => / list rows=4\/2 cells=4 blank=3$/.test(n)), 'the notes say how many cells were left empty, out of how many (counts only): ' + s.notes.join(' | '));
  assert.ok(!s.notes.some((n) => /row-blanked/.test(n)), 'the page is not rejected for its empty cells');
  // 抠一页占着边缘太久的：放弃（原因 slow），这一页先按人收；也不再重复地抠
  const late = { perturbed: true, until: Date.now() - 1 };
  assert.throws(() => shape.extract(x, y, 'single', late), (e) => e.reason === 'slow');
  // 行里对不上的（页面排的次序认不出按什么排）：只抠一遍——原因已经在记录里，抹掉哪一处也还是它
  const page2 = (rows, order) => `<ul>${order.map((i) => `<li><b>${rows[i].name}</b></li>`).join('')}</ul>`;
  const rec2 = (rows, order) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/api/jobs', body: JSON.stringify({ jobs: rows }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page2(rows, order) }, star });
  const u = rec2([{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }, { id: 3, name: 'Gamma' }, { id: 4, name: 'Delta' }], [2, 0, 3, 1]), v = rec2([{ id: 8, name: 'Epsilon' }, { id: 9, name: 'Zeta' }, { id: 10, name: 'Eta' }, { id: 11, name: 'Iota' }], [2, 0, 3, 1]);
  assert.throws(() => shape.extract(u, v, 'single', { perturbed: true }), (e) => e.reason === 'text' && e.real === true);
  assert.equal(shape.probe(u, v, 'single', { perturbed: true }).length, 1, 'a row that cannot be matched is not extracted ten more times');
});
test('relative times in list rows ("3 hours ago", "2 days ago"): the cell is not left empty — the shape records which time value of the row it is and how each unit is written (learned from the rows, counts only in the notes), and the filled page carries it on the element (data-rbi-rel) for the visitor’s fixed script to write from his own clock', () => {
  const NOW = 1790000000000;
  const ago = (ms) => { const d = NOW - ms; for (const [s, w] of [[86400000, ' days ago'], [3600000, ' hours ago'], [60000, ' minutes ago']]) if (d >= s) return Math.floor(d / s) + w; return 'just now'; };
  const items = (pre, offs) => offs.map((o, i) => ({ id: 'job_' + (100 + i + offs.length), name: pre + ' ' + i, updated_at: Math.round((NOW - o) / 1000) }));
  const page = (list, odd) => `<table><tbody>${list.slice().sort((x, y) => y.updated_at - x.updated_at).map((it, i) => `<tr><td>${it.name}</td><td class="ago">${i === odd ? '9 days ago' : ago(it.updated_at * 1000)}</td></tr>`).join('')}</tbody></table>`; // 页面照最近更新排：头一行不是答复里的头一个元素，而且是“刚刚”
  const rec = (list, odd) => shape.makeRecord({ role: 'admin', path: '/jobs', calls: [{ url: '/api/jobs', body: JSON.stringify({ jobs: list }) }], page: { title: 'Jobs', css: '', docAttrs: '', bodyClass: '', html: page(list, odd) }, star });
  const A = items('Alpha', [3 * 3600e3, 5 * 864e5, 90 * 60e3, 40 * 3600e3, 26 * 864e5, 20e3]), B = items('Zeta', [7 * 3600e3, 2 * 864e5, 30 * 60e3, 400 * 864e5]);
  const s = single(rec(A), rec(B), { now: NOW });
  assert.equal(s.stats.lists, 1, 'a list: ' + s.notes.join(' | '));
  const found = [];
  (function walk(n) { for (const [k, v] of n.a || []) if (k === 'data-rbi-rel') found.push(v); if (n.row) walk(n.row); for (const c of n.c || []) walk(c); })(s.doc); // 行样子在 row 下面
  assert.equal(found.length, 1, 'one relative cell in the row template, on its element');
  assert.equal(found[0].k + ' ' + found[0].ptr, '0 /updated_at', 'the time value of the row’s own answer');
  assert.deepEqual(found[0].rel.keys.map((x) => [x[0], x[1], x[3]]), [['# minutes ago', 60000, 'p'], ['# hours ago', 3600000, 'p'], ['# days ago', 86400000, 'p']], 'how each unit is written and how long it is (past)');
  assert.equal(found[0].rel.zero, 'just now', 'what the page writes for less than a minute');
  assert.ok(s.notes.some((x) => / relative rows=5\/4 units=3$/.test(x)), 'the notes say how many rows were checked and how many units were learned (counts only): ' + s.notes.join(' | '));
  assert.ok(!JSON.stringify(s).includes('Alpha') && !JSON.stringify(s).includes('Zeta'), 'nothing of the rows is in the shape');
  const out = shape.fillShape(s, { json: [{ jobs: items('Theta', [2 * 3600e3, 10 * 60e3]) }], pathSegs: [], scrub: null });
  const attr = /data-rbi-rel="([^"]*)"/.exec(out.html);
  assert.ok(attr, 'the filled page carries it on the element: ' + bare(out.html));
  const one = JSON.parse(shape.unescape(attr[1]));
  assert.deepEqual([one.at, one.keys.length, one.zero, one.pre], [NOW - 10 * 60e3, 3, 'just now', ''], 'this visitor’s own time value, the ways of writing it');
  assert.ok(!/>\d+ (?:days|hours|minutes) ago</.test(out.html) && /<td class="ago" data-rbi-rel="[^"]*"><\/td>/.test(bare(out.html)), 'no time of the moment of collection is in the page as text: the cell is empty until the visitor’s script writes it from its own clock (only the ways of writing a unit are in the attribute)');
  // 有一行的字对不上任何时间值：这一格留空，元素上什么都不记
  const odd = single(rec(A), rec(B, 2), { now: NOW });
  assert.ok(!JSON.stringify(odd).includes('data-rbi-rel') && bare(shape.fillShape(odd, { json: [{ jobs: items('Theta', [2 * 3600e3, 10 * 60e3]) }], pathSegs: [], scrub: null }).html).includes('<td class="ago"></td>'), 'one row that no time value explains: the cell is left empty, nothing is put on the element');
  assert.ok(odd.notes.some((x) => /relative-blank/.test(x)), 'the notes say so: ' + odd.notes.join(' | '));
});

test('a duration the page works out and writes in its own units (“3小时 15分”, “3分 45秒”, “2天 1小时”): a number of the answer (seconds, or milliseconds) written through units that are not powers of ten. The unit letters are the page’s own; which groups are left out when they are zero is read from the rows, and a row the rule cannot write leaves the cell empty', () => {
  const opts = (text) => Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480, perturbed: true }, text ? { text: true } : {});
  const row = (id, name, ran) => ({ id, name, ran });
  // 页面写时长的办法：天、小时、分、秒，从大到小，整掉零头；keep：0 的那几档也写着，不然最前面、最后面的 0 不写
  const write = (s, keep, round) => { let r = Math[round ? 'round' : 'floor'](Math.abs(s)); const a = [[86400, '天'], [3600, '小时'], [60, '分'], [1, '秒']].map(([u, w]) => { const n = Math.floor(r / u); r -= n * u; return [n, w]; }); if (!keep) { while (a.length > 1 && !a[0][0]) a.shift(); while (a.length > 1 && !a[a.length - 1][0]) a.pop(); } return a.map(([n, w]) => n + w).join(' '); };
  const page = (items, keep, ms, round) => '<ul>' + items.map((it) => '<li><b>' + it.name + '</b><i>' + write(ms ? it.ran / 1000 : it.ran, keep, round) + '</i><u>' + write(ms ? it.ran / 1000 : it.ran, keep, round) + '</u></li>').join('') + '</ul>';
  const rec = (items, keep, ms, round) => shape.makeRecord({ role: 'admin', path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(ZS)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: page(items, keep, ms, round) }, star });
  const pert = perturb.create(); pert.keep = 'admin';
  const fill = (s, items) => bare(shape.fillShape(s, { json: [meOf(WW), { things: items }], pathSegs: [], scrub: null }).html);
  const A = [row(31, 'Birch', 11700), row(12, 'Cedar', 225), row(53, 'Acorn', 176400), row(24, 'Elm', 0), row(45, 'Delta', 45), row(77, 'Fir', 5400), row(88, 'Eta', 33784)]; // 3小时 15分、3分 45秒、2天 1小时、0秒、45秒、1小时 30分、9小时 23分 4秒
  const on = shape.extract(rec(A), rec(pert.json({ things: A }).things), 'single', opts(true));
  assert.deepEqual([on.stats.lists, on.stats.blanked], [1, 0], 'the list stays and nothing is left empty: ' + on.notes.join(' | '));
  const mine = [row(1, 'Ash', 93784), row(2, 'Ivy', 3600), row(3, 'Oak', 7200), row(4, 'Pine', 59)];
  const li = (name, cell) => '<li><b>' + name + '</b><i>' + cell + '</i><u>' + cell + '</u></li>';
  assert.equal(fill(on, mine), '<ul>' + li('Ash', '1天 2小时 3分 4秒') + li('Ivy', '1小时') + li('Oak', '2小时') + li('Pine', '59秒') + '</ul>', 'his own durations, written the way the page writes them: zeros at both ends left out');
  assert.ok(!/"11700"|"176400"|"33784"|"Birch"/.test(JSON.stringify(on.doc)), 'the shape remembers the units and what to leave out, never a number or a name');
  const off = shape.extract(rec(A), rec(pert.json({ things: A }).things), 'single', opts(false));
  assert.ok(off.stats.blanked >= 1 && /<i><\/i><u><\/u>/.test(fill(off, [row(1, 'Ash', 5400)])), 'with the switch off the cells are left empty, as before: ' + off.notes.join(' | '));
  // 毫秒写的；页面把 0 留着（1小时 0分 0秒）
  const msA = A.map((r) => Object.assign({}, r, { ran: r.ran * 1000 }));
  const inMs = shape.extract(rec(msA, true, true), rec(pert.json({ things: msA }).things, true, true), 'single', opts(true));
  assert.deepEqual([inMs.stats.blanked, fill(inMs, mine.map((r) => Object.assign({}, r, { ran: r.ran * 1000 })))], [0, '<ul>' + li('Ash', '1天 2小时 3分 4秒') + li('Ivy', '0天 1小时 0分 0秒') + li('Oak', '0天 2小时 0分 0秒') + li('Pine', '0天 0小时 0分 59秒') + '</ul>'], 'milliseconds in the answer, and a page that keeps its zeros writes them for him too');
  // 毫秒写的，0 省掉；两份的底行上都没有“天”（3小时 15分、2小时 30分）：“天”只在别的行上见得到，从行上的字补上
  const inMsOmit = shape.extract(rec(msA, false, true), rec(pert.json({ things: msA }).things, false, true), 'single', opts(true));
  assert.deepEqual([inMsOmit.stats.blanked, fill(inMsOmit, mine.map((r) => Object.assign({}, r, { ran: r.ran * 1000 })))], [0, '<ul>' + li('Ash', '1天 2小时 3分 4秒') + li('Ivy', '1小时') + li('Oak', '2小时') + li('Pine', '59秒') + '</ul>'], 'the unit the bottom rows never reached is added from the rows that show it: ' + inMsOmit.notes.join(' | '));
  // 页面写到小时为止（没有“天”）。哪一行上见过够得上一天的数照小时写的（2500小时）：来的人的数照小时写
  const hours = (s) => { let r = Math.floor(Math.abs(s)); const a = [[3600, '小时'], [60, '分']].map(([u, w]) => { const n = Math.floor(r / u); r -= n * u; return [n, w]; }); while (a.length > 1 && !a[0][0]) a.shift(); while (a.length > 1 && !a[a.length - 1][0]) a.pop(); return a.map(([n, w]) => n + w).join(' '); };
  const recH = (user, items) => shape.makeRecord({ role: user.role, path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(user)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + items.map((it) => '<li><b>' + it.name + '</b><i>' + hours(it.ran) + '</i></li>').join('') + '</ul>' }, star });
  const HT = [row(31, 'Birch', 7200), row(12, 'Cedar', 5400), row(53, 'Acorn', 90000), row(24, 'Elm', 108000)];
  const toHours = shape.extract(recH(ZS, HT), recH(pert.json(meOf(ZS)), pert.json({ things: HT }).things), 'single', opts(true));
  assert.deepEqual([toHours.stats.blanked, fill(toHours, [row(1, 'Ash', 93784)])], [0, '<ul><li><b>Ash</b><i>26小时 3分</i></li></ul>'], 'a page that stops at hours, seen doing so past a day: his is written in hours too');
  // 都没见过这么大的数：页面写“26小时”还是“1天 2小时”没见过——说不清，这一格留空；够不上的照常写
  const unseen = shape.extract(recH(ZS, [row(31, 'Birch', 11700), row(12, 'Cedar', 5400)]), recH(LS, [row(56, 'Gamma', 7200), row(78, 'Delta', 72000)]), 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, { text: true }));
  assert.deepEqual([unseen.stats.blanked, fill(unseen, [row(1, 'Ash', 93784), row(2, 'Ivy', 7200)])], [0, '<ul><li><b>Ash</b><i></i></li><li><b>Ivy</b><i>2小时</i></li></ul>'], 'past what any row ever showed, the way to write it was never seen: empty');
  // 零头是四舍五入的页面（59.6 秒写成 1分）：整掉、四舍五入、进上去三种，哪一种说得出每一行就记哪一种
  const odd = A.concat([row(9, 'Rowan', 59.6)]);
  const rounded = shape.extract(rec(odd, false, false, true), rec(pert.json({ things: odd }).things, false, false, true), 'single', opts(true));
  assert.deepEqual([rounded.stats.blanked, fill(rounded, [row(9, 'Rowan', 59.6), row(1, 'Ash', 93784)])], [0, '<ul>' + li('Rowan', '1分') + li('Ash', '1天 2小时 3分 4秒') + '</ul>'], 'a page that rounds: read off the rows that carry a fraction');
  // 数都是整秒的三种分不出（写出来都一样）：来的人的数带零头就说不清怎么写，留空；整秒的照常写
  const whole = fill(on, [row(5, 'Yew', 59.6), row(4, 'Pine', 59)]);
  assert.ok(/<b>Yew<\/b><i><\/i><u><\/u>/.test(whole) && /<b>Pine<\/b><i>59秒<\/i>/.test(whole), 'with nothing to tell the ways of rounding apart, a number with a fraction is not written: ' + whole);
  // 两个时间值的差（开始、结束）：答复里没有那个时长本身（只有两个时刻），也是时长槽，填的时候照这个人自己的两个时间算
  const T0 = Date.UTC(2026, 11, 10), span = (r) => ({ id: r.id, name: r.name, started: T0 + r.id * 3600000, ended: T0 + r.id * 3600000 + r.ran * 1000 });
  const TA = A.map(span);
  const recC = (user, items, cell) => shape.makeRecord({ role: user.role, path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(user)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + items.map((it) => '<li><b>' + it.name + '</b><i>' + cell(it) + '</i></li>').join('') + '</ul>' }, star });
  const fromTimes = shape.extract(recC(ZS, TA, (it) => write((it.ended - it.started) / 1000)), recC(pert.json(meOf(ZS)), pert.json({ things: TA }).things, (it) => write((it.ended - it.started) / 1000)), 'single', opts(true));
  assert.deepEqual([fromTimes.stats.blanked, fill(fromTimes, mine.map(span))], [0, '<ul><li><b>Ash</b><i>1天 2小时 3分 4秒</i></li><li><b>Ivy</b><i>1小时</i></li><li><b>Oak</b><i>2小时</i></li><li><b>Pine</b><i>59秒</i></li></ul>'], 'the difference of two times of the row: ' + fromTimes.notes.join(' | '));
  // 别的写法（一行写成“9小时 23分”，后面的秒不要了）：底行上说得通，拿每一行核时有一行核不上——留空，记一笔说每一处在几行上写得出、答复里哪个位置像它（只有位置和个数）
  const oddOne = (it) => (it.ran === 33784 ? '9小时 23分' : write(it.ran));
  const cut2 = shape.extract(recC(ZS, [row(88, 'Eta', 33784), row(31, 'Birch', 11700), row(12, 'Cedar', 225)], oddOne), recC(LS, [row(56, 'Gamma', 7200), row(78, 'Delta', 18000)], oddOne), 'pair', Object.assign({ shape: shapePath, pathShape: '/projects', tzMin: 480 }, { text: true }));
  assert.ok(cut2.stats.lists === 1 && cut2.stats.blanked === 1 && / dur-blank places=1 rows=3 first=one value val=3 txt=3 fit=2 frac=0 like=seconds \/ran=2 of=3 /.test(cut2.notes.join(' | ')) && !/Eta|Birch|Cedar/.test(cut2.notes.join(' ')) && /<b>Ash<\/b><i><\/i>/.test(fill(cut2, [row(1, 'Ash', 93784)])), 'a way of writing that is none of these: the cell is left empty, the notes say which place it almost was and on how many rows it fails (counts and positions only, nothing from the page): ' + cut2.notes.join(' | '));
  // 0 写不写分三处：最前面的、夹在中间的、最后面的。把中间的 0 也省掉的页面（“1天 5秒”“3小时 5秒”）：从行上的字核出来，来的人的数照它写
  const skip = (s) => { let r = Math.floor(Math.abs(s)); const a = [[86400, '天'], [3600, '小时'], [60, '分'], [1, '秒']].map(([u, w]) => { const n = Math.floor(r / u); r -= n * u; return [n, w]; }); return a.filter(([n]) => n).map(([n, w]) => n + w).join(' '); };
  const recS = (user, items, cell) => shape.makeRecord({ role: user.role, path: '/things', calls: [{ url: '/auth/me', body: JSON.stringify(meOf(user)) }, { url: '/api/things', body: JSON.stringify({ things: items }) }], page: { title: 'Things', css: '', docAttrs: '', bodyClass: '', html: '<ul>' + items.map((it) => '<li><b>' + it.name + '</b><i>' + cell(it) + '</i></li>').join('') + '</ul>' }, star });
  const SK = [row(71, 'Fir', 86405), row(19, 'Elm', 10805), row(45, 'Gum', 2700), row(8, 'Fig', 59)]; // 1天 5秒、3小时 5秒、45分、59秒：夹在中间的、最前面的、最后面的 0 都省了
  const skipping = shape.extract(recS(ZS, SK, (it) => skip(it.ran)), recS(pert.json(meOf(ZS)), pert.json({ things: SK }).things, (it) => skip(it.ran)), 'single', opts(true));
  assert.deepEqual([skipping.stats.blanked, fill(skipping, [row(1, 'Ash', 86461), row(2, 'Ivy', 86405), row(3, 'Owl', 2700)])], [0, '<ul><li><b>Ash</b><i>1天 1分 1秒</i></li><li><b>Ivy</b><i>1天 5秒</i></li><li><b>Owl</b><i>45分</i></li></ul>'], 'a page that leaves out the zeros in the middle too: read off the rows that have them: ' + skipping.notes.join(' | '));
  // 同一个位置（夹在中间的 0）有的行写、有的行省：说不清，这一格留空；记一笔说每一处的 0 有几行写着、几行省了（只有个数）
  const MIX = [row(71, 'Fir', 86405), row(19, 'Elm', 3605), row(45, 'Gum', 2700)];
  const mixCell = (it) => (it.ran === 3605 ? '1小时 0分 5秒' : skip(it.ran));
  const mixed = shape.extract(recS(ZS, MIX, mixCell), recS(pert.json(meOf(ZS)), pert.json({ things: MIX }).things, mixCell), 'single', opts(true));
  assert.ok(mixed.stats.lists === 1 && mixed.stats.blanked === 1 && /<b>Ash<\/b><i><\/i>/.test(fill(mixed, [row(1, 'Ash', 93784)])) && / dur-blank [^|]*off=none zeros=L0x3,M0x2,M1x1,T0x1 /.test(mixed.notes.join(' | ')) && !/Fir|Elm|Gum/.test(mixed.notes.join(' ')), 'the same place written as a zero on one row and left out on another: it cannot be told, the cell is left empty, the notes say how many rows write a zero in each place and how many leave it out: ' + mixed.notes.join(' | '));
});
