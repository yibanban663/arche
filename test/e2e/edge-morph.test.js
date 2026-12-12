'use strict';
// 原地换（docs/EDGE.md“原地换”，RBI_MORPH，缺省关着）。真实浏览器里跑固定脚本（public/rbi.js）。
//   还在这一页的操作回来时，以前是 body 下面整个换掉：页内点一下也闪（指着的元素、正在跑的动画都从头来）。
//   开着：和手上的对着改——标签对得上的元素原地留着，只改属性和文字；多出来的插进来，少了的拿掉。去别的页照旧整页换。
//   核对：换完之后的 DOM，和“把同一份整页换上去”得到的一模一样（比的是规范化之后的两棵树，不改结果）。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, sleep } = require('../support/stack');

// 页面里用的两样：__norm(root) 把一棵树写成规范化的一串（属性排过序；固定脚本自己加的属性、自己的节点、时钟那一格里的字不算）；
// __fresh(html) 把一份文档解析在一边（不挂在文档上）。两边都过 __norm，一样就是“整页换上去也是这个 DOM”
const TOOLS = () => {
  const ser = (n) => {
    if (n.nodeType === 3) return JSON.stringify(n.data);
    if (n.nodeType !== 1) return n.nodeType === 8 ? '<!--' + n.data + '-->' : '<?' + n.nodeType + '>';
    const names = n.getAttributeNames(), own = names.some((k) => k === 'data-rbi-bar' || k === 'data-rbi-note');
    if (own) return '';
    const at = names.filter((k) => k !== 'data-rbi-dirty' && k !== 'data-rbi-armed').sort().map((k) => k + '=' + JSON.stringify(n.getAttribute(k))).join(' ');
    const clock = ['data-rbi-clock', 'data-rbi-live', 'data-rbi-rel'].some((k) => names.includes(k)); // 这一格的字是页面上自己走的时钟填的，新的一份里是空的
    return '<' + n.tagName + (at ? ' ' + at : '') + '>' + (clock ? '' : Array.prototype.map.call(n.childNodes, ser).join('')) + '</' + n.tagName + '>';
  };
  window.__norm = (root) => Array.prototype.map.call(root.childNodes, ser).join('');
  window.__fresh = (html) => { const b = document.createElement('body'); b.innerHTML = html; return b; };
};

async function open(stack, t) {
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const who = await stack.login('admin2'); // 他的四行：Bravo、Banner、Birch；“Load more”再来一行 Beech
  const ctx = await browser.createBrowserContext();
  t.after(() => ctx.close().catch(() => {}));
  const page = await ctx.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  const problems = [], answers = [], asks = []; // asks：每一次交回的操作（种类、编号或位置、值——合成站点的数据）
  page.on('pageerror', (e) => problems.push('page error: ' + String(e && e.message || e).slice(0, 100)));
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/rbi/act') { try { asks.push((JSON.parse(r.postData() || '{}').actions || []).map((a) => a.kind + ':' + (a.id || '') + ':' + (a.path || []) + (a.value !== undefined ? '=' + a.value : '')).join(' ')); } catch (e) { asks.push('?'); } } });
  page.on('response', (r) => { if (new URL(r.url()).pathname === '/rbi/act') r.json().then((j) => answers.push(j && typeof j.html === 'string' ? j.html : null), () => answers.push(null)); });
  await page.goto(stack.url + '/projects', { waitUntil: 'load', timeout: 60000 });
  await page.evaluate(TOOLS);
  const view = () => page.evaluate(() => {
    const trs = [...document.querySelectorAll('tbody tr')], shown = trs.filter((tr) => !tr.hidden), dbg = window.__rbiDebug ? window.__rbiDebug() : null;
    return { path: location.pathname, rows: trs.length, shown: shown.length, shownName: shown[0] ? shown[0].cells[0].textContent : '', names: trs.map((tr) => tr.cells[0].textContent),
      q: (document.querySelector('#q') || {}).value || '', sq: (document.querySelector('#sq') || {}).value || '', focus: document.activeElement ? document.activeElement.id : '',
      pMore: (document.querySelector('#more') || {}).__probe || null, pQ: (document.querySelector('#q') || {}).__probe || null, pRows: trs.map((tr) => tr.__probe || null), // eslint-disable-line no-underscore-dangle -- 记号（见 probe）：元素还是不是原来那一个；没有记号的是 null
      swaps: dbg ? dbg.swaps : null, morphs: dbg ? dbg.morphs : null, morphFail: dbg ? dbg.morphFail : null, busy: !!(dbg && dbg.busy), more: !!document.querySelector('#more'),
      bodyClass: document.body.className, bodyPad: document.body.style.paddingTop }; // body 自己的 class 和样式：原地换不动它们
  });
  const idle = (pred, ms) => until(async () => { const v = await view().catch(() => null); return v && !v.busy && pred(v) ? v : null; }, ms || 90000, 100);
  // 手上的 DOM 是不是就是“整页换上去”的那一份：拿这一步的回答（边缘给的文档）在一边解析出来比。回答是另起一线读出来的，等它到了再比：
  // 交回去几次就要读到几次——慢机器上最后一份答复印下来比页面上换好还晚一步，不等齐会拿上一份来比。调用的地方都要 await：比完再做下一步，
  // 不然核对会拖到后面几步才做，比的是别的时刻的页面
  let seen = 0;
  const same = async () => { // 回 { ok, 差在哪 }：不过的时候第一处差在第几个字、两边各是什么样（合成站点的数据）
    await until(() => answers.length > seen && answers.length >= asks.length, 15000, 50); seen = answers.length;
    const html = answers[answers.length - 1];
    if (typeof html !== 'string') return { ok: false, where: 0, mine: '', theirs: 'the edge gave no document', lens: [0, 0] };
    return page.evaluate((h) => {
      const a = window.__norm(document.body), b = window.__norm(window.__fresh(h));
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return { ok: a === b, where: i, mine: a.slice(Math.max(0, i - 80), i + 160), theirs: b.slice(Math.max(0, i - 80), i + 160), lens: [a.length, b.length] };
    }, html);
  };
  // 核对不过就红，红的时候说清第一处差在哪儿。合成站点的 body 自己带着 class 和样式的时候（bodyAttrs），每一步还看它们还在不在
  const assertSame = async (label) => {
    const s = await same();
    assert.ok(s.ok, label + (s.ok ? '' : ' — first difference at ' + s.where + ' of ' + s.lens.join('/') + ': he has ' + JSON.stringify(s.mine) + ' | a fresh parse of the same document gives ' + JSON.stringify(s.theirs)));
    if (stack.origin.st.bodyAttrs) { const v = await view(); assert.deepEqual([v.bodyClass, v.bodyPad], ['with-a-class', '1px'], label + ' — and the body keeps its own class and style'); }
  };
  const probe = (sel, v) => page.evaluate((s, x) => { const el = document.querySelector(s); if (el) el.__probe = x; }, sel, v); // eslint-disable-line no-underscore-dangle
  const probeRows = () => page.evaluate(() => { [...document.querySelectorAll('tbody tr')].forEach((tr, i) => { tr.__probe = 'r' + i; }); }); // eslint-disable-line no-underscore-dangle
  return { page, problems, answers, asks, view, idle, assertSame, probe, probeRows };
}

test('off (the default): an action that keeps him on the page still replaces the whole body; the document carries no marker for it', { timeout: 600000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  stack.origin.st.form = true;
  const p = await open(stack, t);
  assert.ok(!/name="rbi-morph"/.test((await stack.req('GET', '/projects', { cookie: (await stack.login('admin2')).cookie })).text), 'no marker in the document');
  const first = await p.idle((v) => v.path === '/projects' && v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  await p.probe('#more', 'more');
  await p.probeRows();
  await p.page.click('#more');
  const more = await p.idle((v) => v.rows === 4);
  assert.ok(more, 'one more row' + stack.tail());
  assert.equal(more.swaps, 1);
  assert.equal(more.morphs, 0);
  assert.equal(more.pMore, null, 'the element is a new one: the whole body was replaced');
  assert.equal(more.pRows[0], null);
  await p.assertSame('and what he has is what a whole-body replace of the same document gives (so the comparison used below can tell)');
});

test('with it on: an action that keeps him on the page changes the page in place — elements that are still there stay (no flash), rows added or removed are told apart, what he typed and the focus stay; going to another page replaces the whole body; if changing in place fails, the whole body is replaced instead', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ morph: true });
  t.after(() => stack.stop());
  const st = stack.origin.st;
  st.form = true;
  st.fewer = true;
  st.bodyAttrs = true; // body 自己带 class 和样式：原地换不许动它们
  assert.ok(/<meta name="rbi-morph" content="1">/.test((await stack.req('GET', '/projects', { cookie: (await stack.login('admin2')).cookie })).text), 'the marker is in the document');
  const p = await open(stack, t);
  const first = await p.idle((v) => v.path === '/projects' && v.rows === 3);
  assert.ok(first, 'he opens the list' + stack.tail());
  assert.equal(first.swaps, 0);
  await p.probe('#more', 'more');
  await p.probe('#q', 'q');
  await p.probeRows(); // r0 Bravo、r1 Banner、r2 Birch
  let v;

  // 边输边筛：行还在，只是藏起来（属性改了）；输入框还是那一个，焦点没丢
  await p.page.click('#q');
  await p.page.type('#q', 'an');
  v = await p.idle((x) => x.q === 'an' && x.shown === 1 && x.shownName === 'Banner' && x.morphs === 1);
  assert.ok(v, 'filtered as he types' + stack.tail());
  assert.equal(v.swaps, 0, 'the body was not replaced');
  assert.equal(v.pQ, 'q', 'the box he typed in is still the same element');
  assert.equal(v.focus, 'q', 'the focus never left the box');
  assert.deepEqual(v.pRows, ['r0', 'r1', 'r2'], 'a hidden row is the same row, only hidden');
  assert.equal(v.pMore, 'more');
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');

  // 停了停，又改了框里的字（退两格再输两个字）：这一回看得见的是另一行
  await p.page.click('#q');
  await p.page.keyboard.press('End');
  await p.page.keyboard.press('Backspace');
  await p.page.keyboard.press('Backspace');
  await p.page.type('#q', 'ir');
  v = await p.idle((x) => x.q === 'ir' && x.shown === 1 && x.shownName === 'Birch' && x.morphs === 2);
  assert.ok(v, 'the filter follows what is in the box now' + stack.tail());
  assert.equal(v.swaps, 0);
  assert.deepEqual(v.pRows, ['r0', 'r1', 'r2']);
  assert.equal(v.focus, 'q');
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');

  // 行多出来了（末尾插一行）：原来的都还在，新的一行是新的
  await p.page.click('#more');
  v = await p.idle((x) => x.rows === 4 && x.morphs === 3);
  assert.ok(v, 'one more row' + stack.tail());
  assert.deepEqual(v.names, ['Bravo', 'Banner', 'Birch', 'Beech']);
  assert.equal(v.swaps, 0);
  assert.equal(v.pRows[3], null, 'the new row is new');
  assert.equal(v.pMore, 'more', 'the button he clicked is still the same element');
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');

  // 行少了（最前面的两行删掉）：后面的认出来是后面的，不是把第一行的内容改成第三行
  await p.probeRows(); // r0 Bravo（藏）、r1 Banner（藏）、r2 Birch、r3 Beech（藏）
  await p.page.click('#fewer');
  v = await p.idle((x) => x.rows === 2 && x.morphs === 4);
  assert.ok(v, 'two rows gone' + stack.tail());
  assert.deepEqual(v.names, ['Birch', 'Beech']);
  assert.equal(v.swaps, 0);
  assert.deepEqual(v.pRows, ['r2', 'r3'], 'the row that is now first is the row that was third');
  assert.equal(v.shownName, 'Birch', 'and it is still the one he sees');
  assert.equal(v.pMore, 'more');
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');

  // 表单里输了字（停顿到了交出去一回），再提交：都是原地改。提交之后看得见的是另一行
  await p.page.click('#sq');
  await p.page.type('#sq', 'ee');
  v = await p.idle((x) => x.sq === 'ee' && x.morphs === 5);
  assert.ok(v, 'what he typed in the form was handed over' + stack.tail());
  assert.equal(v.swaps, 0);
  assert.equal(v.focus, 'sq', 'the focus never left the box');
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');
  await p.page.click('#sgo');
  v = await p.idle((x) => x.sq === 'ee' && x.shown === 1 && x.shownName === 'Beech' && x.morphs === 6);
  assert.ok(v, 'submitted with what he typed' + stack.tail());
  assert.equal(v.swaps, 0);
  assert.deepEqual(v.pRows, ['r2', 'r3']);
  await p.assertSame('the page he has is what a whole-body replace of the same document would give');

  // 去别的页：照旧整页换
  await p.page.click('a[href="/admin"]');
  v = await p.idle((x) => x.path === '/admin' && !x.more);
  assert.ok(v, 'the admin page' + stack.tail());
  assert.equal(v.swaps, 1, 'going to another page replaces the whole body');
  assert.equal(v.morphs, 6);
  await p.page.goBack();
  v = await p.idle((x) => x.path === '/projects' && x.rows === 3); // 他在这一页上做过操作：回来是新打开的一页，三行
  assert.ok(v, 'back on the list' + stack.tail());
  assert.equal(v.swaps, 2);

  // 原地改到一半出错：整页换上去，页面是对的，不出错；下一下照旧原地改
  await p.page.evaluate(() => { window.__childNodes = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes'); Object.defineProperty(Node.prototype, 'childNodes', { get() { throw new Error('changed under him'); }, configurable: true }); });
  await p.page.click('#more');
  await sleep(4000);
  await p.page.evaluate(() => { Object.defineProperty(Node.prototype, 'childNodes', window.__childNodes); });
  v = await p.idle((x) => x.rows === 4);
  assert.ok(v, 'the click still comes through' + stack.tail());
  assert.equal(v.morphFail, 1, 'changing in place failed once');
  assert.equal(v.swaps, 3, 'and the whole body was replaced instead');
  assert.equal(v.morphs, 6);
  assert.equal(v.pMore, null, 'the elements are new ones');
  await p.assertSame('and the page he has is what the edge gave');
  await p.probe('#more', 'again');
  await p.page.click('#more');
  v = await p.idle((x) => x.rows > (v.rows));
  assert.ok(v, stack.tail());
  assert.equal(v.morphs, 7, 'the next one changes in place again');
  assert.equal(v.pMore, 'again');

  // 上一次还没回来又输了字：换完还在框里、没丢，输入框还是那一个；接着交出去（这一回又原地改一次）
  st.slow['/api/projects?offset=3&limit=2'] = 2500;
  await p.probe('#q', 'q2'); // 上面整页换过，元素都是新的：重新做记号
  await p.page.click('#more');
  await p.page.click('#q');
  await p.page.type('#q', 'an');
  v = await p.idle((x) => x.rows === 6 && x.morphs === 9 && x.shown === 1, 60000);
  st.slow = {};
  assert.ok(v, 'the click and what he typed came back' + stack.tail());
  assert.equal(v.swaps, 3);
  assert.equal(v.q, 'an', 'what he typed while it was on its way is still in the box');
  assert.equal(v.shownName, 'Banner', 'and it was handed over after all');
  assert.equal(v.focus, 'q');
  assert.equal(v.pQ, 'q2', 'the box is still the same element');
  await p.assertSame('and the page he has is what the edge gave');
  assert.deepEqual(p.problems, [], 'nothing went wrong in his browser');
});
