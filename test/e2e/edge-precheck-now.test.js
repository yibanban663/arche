'use strict';
// 对骨架那一步不等静止（RBI_PRECHECK_NOW，缺省关；见 docs/EDGE.md“让路以后接着用他留着的页”）。
//   他带着操作的这一回收完之前又交了新的操作（输字不等：上一回让路）：接着用他留着的那一页时，边缘先拿那一页对骨架（对不上照旧给他真实页面、操作不重放）。
//   以前：那一页从上一张之后动过（多半还在加载），先等它静止（不少于 200 毫秒和静止窗口）再拍一张来对——快的第二下要白等；
//   等到的如果已经是换了骨架的页面（先发的那一帧和内容不是一副骨架），对不上，这一下就不重放了
//   开着：先拍现在这一张来对。对得上马上做；对不上照旧等静止再对一回，还对不上照旧不重放。规矩没有放宽：每一回重放之前都对过一张真页面的骨架
//   合成站点：GO、接着用他留着的真页、先发一帧、输字不等都开着；/admin 的数据接口要一秒半才回（st.slow）。点了“去 /admin”先发的那一帧是清单页的样子（地址已经换了），
//   一秒半以后才是 /admin 的内容。前四条不启动浏览器：照固定脚本的办法直接发 /rbi/act。
//   ① 关着（缺省）：先发的那一帧到了马上再点：等那一页静止才对骨架，对的是已经换成 /admin 内容的页面——对不上，不重放（和以前一样）
//   ② 开着：先拍现在这一张（还是先发的那一帧的样子）对：对得上，第二下马上在真页面上做了（不到一秒；以前是白等一秒半再丢掉）
//   ③ 开着：骨架本来就不对：现在的这一张对不上，照旧等静止再对一回，还不对——不重放，把真实页面给他
//   ④ 开着：第二下做成了以后停稳的那一张照旧给（/admin 的内容），两下都在留着的页上做
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, pathOfId, sleep } = require('../support/stack');
const shapeLib = require('../../edge/lib/shape.js');

const ON = { go: true, goLearn: true, delta: true, keepReal: true, earlyFrame: true, earlyHoldMs: 60, typeStream: true, debug: true };
const NOW = { precheckNow: true, keepWait: true }; // 开着的几条连“还在冻的路上就等它冻好”也开着：让路那一回不让重开（那一件事另有它的用例）
const at = (html, id) => ({ kind: 'click', path: pathOfId(String(html || ''), id) });
const NOT_THIS_PAGE = shapeLib.skelOfHtml('<!doctype html><html><head><title>elsewhere</title></head><body><section><article><b>x</b></article></section></body></html>');

// 他登录、打开 /projects（为他自己收的真页，带着编号）。act 照固定脚本交操作：带手上这一页的骨架（不给就是这一页自己的）、带它的编号、带 here、要整份
async function busy(t, opts) {
  const stack = await startStack(Object.assign({}, ON, opts || {}));
  t.after(() => stack.stop());
  stack.origin.st.slow['/api/admin/stats'] = 1500; // /admin 的数据接口要一秒半才回
  const who = await stack.login('admin2');
  const open = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.ok(open.status === 200 && open.json && open.json.ok === true && open.json.filled !== true, 'a real page of his own' + stack.tail());
  const act = async (page, base, actions, skel) => {
    const r = await stack.req('POST', '/rbi/act', { cookie: who.cookie, body: { base, actions, skel: skel || shapeLib.skelOfHtml(page.html), doc: page.id, full: true, here: true } });
    assert.equal(r.status, 200, stack.tail());
    assert.ok(r.json && r.json.ok === true, String(r.json && r.json.msg) + stack.tail());
    assert.equal(typeof r.json.html, 'string', 'the whole page came back' + stack.tail());
    return r.json;
  };
  const asks = () => stack.origin.st.hits['/api/admin/stats'] || 0; // /admin 的数据接口被问了几回
  const stats = async () => (await stack.admin('GET', '/rbi/admin/state')).json.stats;
  // 点“去 /admin”，先发的那一帧到了马上交第二下。回来：第二下的答复、第二下交出去到 /admin 的数据接口第二次被问到的毫秒数（没等到：-1）、第二下等了多久
  const quick = async (second) => {
    const c1 = await act(open.json, '/projects', [at(open.json.html, 'toadmin')]);
    assert.equal(c1.early, true, 'the first picture went first' + JSON.stringify({ early: c1.early, path: c1.path }) + stack.tail());
    assert.equal(c1.path, '/admin', 'the address changed; the picture is still the list' + stack.tail());
    const a0 = asks(), sent = Date.now();
    let back = false; // 第二下的答复回来了：以后源站再被问 /admin 的数据就是别的事了（后台为抠样子收的），不算第二下
    const pending = Promise.resolve().then(() => second(c1)).finally(() => { back = true; });
    let made = -1;
    for (let i = 0; i < 600 && made < 0 && !back; i++) { if (asks() - a0 >= 1) made = Date.now() - sent; else await sleep(10); }
    const c2 = await pending;
    return { c1, c2, made, took: Date.now() - sent };
  };
  // 先发的可能是中间帧：跟着票走到停稳的那一张（只有标记）
  const settled = async (c) => {
    let x = c;
    for (let i = 0; i < 80 && x && x.early === true && typeof x.follow === 'string'; i++) {
      const n = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { follow: x.follow, full: true } });
      assert.equal(n.status, 200, stack.tail());
      x = n.json;
      await sleep(50);
    }
    return x;
  };
  const ADMIN = '<ul class="stats"'; // /admin 的内容（清单页上没有这一块）
  const tags = (h) => String(h || '').replace(/>[^<]*</g, '><').slice(0, 500); // 只有标记（答复不对时看一眼结构）
  return { stack, who, page: open.json, act, stats, quick, settled, ADMIN, tags };
}

test('off (the default): he clicks again as soon as the first picture is there — the page is waited for first, and by then it is another page: the skeleton does not match and the click is not replayed, as before', { timeout: 300000 }, async (t) => {
  const p = await busy(t);
  const r = await p.quick((there) => p.act(there, '/admin', [at(there.html, 'toadmin')]));
  t.diagnostic('off: the second click reached the page after ' + r.made + ' ms; the answer came after ' + r.took + ' ms'); // 只有数
  assert.equal(r.c2.drop, true, 'not replayed: by the time the page was still, it showed the admin page, not what he sees' + JSON.stringify({ path: r.c2.path, made: r.made, took: r.took }) + p.stack.tail());
  assert.equal(r.c2.path, '/admin');
  assert.ok(r.took >= 900, 'it waited for the data first: ' + r.took + ' ms');
});

test('on: the picture as it is now is taken to check with — it is what he sees: the second click is made on the page he kept right away', { timeout: 300000 }, async (t) => {
  const p = await busy(t, NOW);
  const s0 = await p.stats();
  const r = await p.quick((there) => p.act(there, '/admin', [at(there.html, 'toadmin')]));
  t.diagnostic('on: the second click reached the page after ' + r.made + ' ms; the answer came after ' + r.took + ' ms'); // 只有数
  assert.equal(r.c2.drop, undefined, 'replayed' + JSON.stringify({ path: r.c2.path, made: r.made, took: r.took }) + p.stack.tail());
  assert.equal(r.c2.path, '/admin');
  assert.ok(r.made >= 0, 'the page asked for its data a second time: the click was made' + JSON.stringify({ made: r.made }) + p.stack.tail());
  assert.ok(r.made < 900, 'and quickly — nobody waited for the page to be still (' + r.made + ' ms)');
  const s1 = await p.stats();
  assert.deepEqual([s1.againIn - s0.againIn, s1.againFresh - s0.againFresh], [2, 0], 'both clicks on the page he kept; nothing opened again');
  assert.equal(s1.precheckNow - s0.precheckNow, 1, 'checked once with the picture as it was then; nobody waited for the page');
  const last = await p.settled(r.c2);
  assert.notEqual(last && last.early, true, 'the settled picture came in the end' + JSON.stringify({ early: last && last.early, follow: typeof (last && last.follow) }));
  assert.ok(String(last.html).includes(p.ADMIN), 'with the admin page on it' + p.tags(last.html) + p.stack.tail());
});

test('on: a skeleton that is not this page at all — the picture as it is now does not match either, the page is waited for and checked again as before, and the click is still not replayed (the real page is given)', { timeout: 300000 }, async (t) => {
  const p = await busy(t, NOW);
  const s0 = await p.stats();
  const r = await p.quick((there) => p.act(there, '/admin', [at(there.html, 'toadmin')], NOT_THIS_PAGE));
  assert.equal(r.c2.drop, true, 'not replayed' + JSON.stringify({ path: r.c2.path, made: r.made, took: r.took }) + p.stack.tail());
  assert.equal(typeof r.c2.html, 'string', 'the real page came');
  assert.ok(String(r.c2.html).includes(p.ADMIN), 'the page as it was once still' + p.tags(r.c2.html) + p.stack.tail());
  assert.ok(r.took >= 900, 'checked again after waiting for the page, not dropped on the spot: ' + r.took + ' ms');
  assert.equal(r.made, -1, 'the click was never made on the page');
  const s1 = await p.stats();
  assert.equal(s1.precheck - s0.precheck, 1, 'one mismatch, as before');
  assert.equal(s1.precheckAgain - s0.precheckAgain, 1, 'checked again once');
  assert.deepEqual([s1.againIn - s0.againIn, s1.againFresh - s0.againFresh], [2, 0], 'looked at on the page he kept; nothing opened again');
});

test('on: his second click made right away — the picture that settles afterwards still follows (the admin page with its data), and nothing is opened again', { timeout: 300000 }, async (t) => {
  const p = await busy(t, Object.assign({ moreFrames: 2 }, NOW));
  const s0 = await p.stats();
  const r = await p.quick((there) => p.act(there, '/admin', [at(there.html, 'toadmin')]));
  assert.equal(r.c2.drop, undefined, 'replayed' + JSON.stringify({ path: r.c2.path, made: r.made, took: r.took }) + p.stack.tail());
  const last = await p.settled(r.c2);
  assert.notEqual(last && last.early, true, 'the settled picture came in the end' + JSON.stringify({ early: last && last.early, follow: typeof (last && last.follow) }));
  assert.ok(String(last.html).includes(p.ADMIN), 'the admin page with its data' + p.tags(last.html) + p.stack.tail());
  const s1 = await p.stats();
  assert.deepEqual([s1.againIn - s0.againIn, s1.againFresh - s0.againFresh], [2, 0], 'both clicks on the page he kept; nothing opened again');
});
