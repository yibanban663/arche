'use strict';
// 样子里认“页面自己写出来的字”（docs/EDGE.md“页面自己写出来的字”，RBI_SHAPE_TEXT，缺省关着）。不开浏览器：只看边缘给的文档。
//   合成站点的 /wallet 页把接口给的余额照自己的写法写出来（千分位、两位小数）；/deals 页是一张列表，每行的状态是页面照答复里的值写出来的字。
//   答复里都没有页面上这个字，对不上答复的哪个值，原来这些格子留空。
//   开着：同角色的另一个人拿到的还是按样子填好的页，写着他自己的余额、他每一行的状态（连着跟着状态变的 class）；关着（缺省）：这些格子是空的，跟原来一样。
//   样子只有一个账号的做法抠出来（第二份是换了数据收的：见 docs/role-shape.md）。样子文件里没有谁的余额和名字
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, stripClock } = require('../support/stack');

const CELL = /<b id="bal"([^>]*)>([^<]*)<\/b>/; // 余额那一格
const LIST = /<ul class="deals">[\s\S]*?<\/ul>/; // 那张列表（里面没有别的列表）
const bare = (h) => String(h).replace(/ data-xy-id="r[0-9]+"/g, ''); // 填好的文档带着边缘自己编的元素编号：比标签之前先去掉
// 那张列表填出来的样子：三行的状态字和它的 class（[字, 跟着变的那个类名]）
const NAMES = ['Charlie', 'Charm', 'Chinook'];
const rows = (...cells) => '<ul class="deals">' + cells.map((c, i) => '<li><b>' + NAMES[i] + '</b><i class="st' + (c[1] ? ' ' + c[1] : '') + '">' + c[0] + '</i></li>').join('') + '</ul>';
async function pages(o) {
  const stack = await startStack(o);
  try {
    const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
    const pageState = async (p) => { const s = (await whole()).shapes; return s && s.pages.find((x) => x.role === 'admin' && x.page === p); };
    const first = await stack.login('admin1');
    for (const p of ['/projects', '/wallet', '/deals']) { // 学出清单、关掉侦察（见 edge-workers.test.js）
      const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
      assert.equal(r.status, 200, 'learn ' + p + stack.tail());
    }
    assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
    for (const p of ['/wallet', '/deals']) assert.ok(await stack.until(async () => { const x = await pageState(p); return x && !x.failed; }, 180000), 'the shape of ' + p + stack.tail());
    const third = await stack.login('admin3'); // 同角色的另一个人：样子填好的页
    const open = async (p) => { const r = await stack.req('POST', '/rbi/page', { cookie: third.cookie, body: { path: p } }); assert.equal(r.status === 200 && r.json.ok === true, true, p + stack.tail()); return r; };
    const wallet = await open('/wallet'), deals = await open('/deals');
    const m = CELL.exec(wallet.json.html), l = LIST.exec(bare(deals.json.html));
    assert.ok(m && l, 'both cells are there' + stack.tail());
    const onDisk = () => { try { const d = JSON.parse(stack.shapesFile()); return ['/wallet', '/deals'].every((p) => (d.shapes || []).some((x) => x[1] && x[1].pathShape === p)); } catch (e) { return false; } };
    assert.ok(await stack.until(onDisk, 15000), 'both shapes are in the shapes file'); // 写盘晚一步（合着 2 秒内的改动一起写）：等两页的样子都落了盘，下面的断言才不是对着一份空表
    return { filled: [wallet.json.filled, deals.json.filled], html: wallet.json.html, cell: m[2], list: l[0], nums: (await pageState('/wallet')).nums, enums: (await pageState('/deals')).enums, shapes: stack.shapesFile() };
  } finally { await stack.stop(); }
}

test('the text a page writes itself (RBI_SHAPE_TEXT, off by default): on, a third person of the role gets his own amount and his own row statuses with the class that follows the status, written the page’s way, in the pages filled from the shape; off, those cells are empty as before — the rest of the document is the same', { timeout: 900000 }, async () => {
  const off = await pages({}), on = await pages({ shapeText: true });
  for (const w of [off, on]) {
    assert.deepEqual(w.filled, [true, true], 'both filled from the shape');
    assert.ok(bare(w.html).indexOf('<h1>Wallet</h1><p class="bal">Balance: <b id="bal">') >= 0, 'the page around the cell is there: ' + bare(w.html).slice(0, 900));
    assert.ok(w.html.indexOf('1,234,567.50') < 0 && w.html.indexOf('Alice Admin') < 0 && w.html.indexOf('Alpha') < 0, 'nobody else’s amount or name');
    for (const s of ['1,234,567.50', '987,654.25', 'Alice Admin', 'Alpha', 'Charlie', 'Chinook', 'On hold']) assert.ok(w.shapes.indexOf(s) < 0, 'not in the shapes file: an amount, a name, the default word for a value the table does not have');
  }
  assert.equal(off.cell, '', 'off: the amount is left empty');
  assert.deepEqual([off.nums, off.enums, on.nums, on.enums], [0, 0, 1, 1], 'the counts say how many cells are amounts and status words the page wrote');
  assert.equal(on.cell, '987,654.25', 'on: his own amount, the way the page writes it');
  assert.equal(off.list, rows([''], [''], ['']), 'off: the status cells are left empty, and only the class every row has stays');
  assert.equal(on.list, rows(['Stopped', 'st-off'], ['Running', 'st-on'], ['']), 'on: his own statuses the page’s way, with the class that follows; a status the table never saw: empty, only the class every row has');
  assert.ok(on.shapes.indexOf('Running') >= 0 && on.shapes.indexOf('Stopped') >= 0 && on.shapes.indexOf('st-on') >= 0, 'the tables keep the page’s own words and class names');
  assert.equal(stripClock(on.html), stripClock(off.html).replace(CELL, '<b id="bal"$1>987,654.25</b>'), 'apart from that cell the two documents are the same');
});
