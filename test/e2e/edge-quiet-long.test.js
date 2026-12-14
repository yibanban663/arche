'use strict';
// 这个人的这一页往常有几个数据请求——没到齐等长的静止窗口，到齐了只等短的（RBI_QUIET_LONG_MS 开着才有这回事；不带 = 以前那样，每一回都等这一个窗口）。
//   有的应用加载是两段式：先问几个数据接口，自己停一会儿，再问几个。窗口调小是调不动的——会在它自己停着的那一会儿拍到半截。
//   合成站点多三页两段式加载的页（都是先问三个、再问两个，连 /auth/me、/api/meta 一共七个）：
//     /late   头三个回来之后停 550 毫秒，中间（350 毫秒时）页面上变一次；
//     /late2  停 350 毫秒，中间页面不变——平常的 300 毫秒跨不过去，没有长的窗口就是半截；
//     /late3  停 350 毫秒，早早就变过一次（150 毫秒时）——从那次变化起等平常的 300 毫秒稳稳跨得过，拿来核“不带长窗口时和以前一样”。
//   这个人的同一页收过三回、三回个数都一样，边缘才认“往常七个”；头三回没数可依，任务上带的是长窗口（600 毫秒，学的时候仔细等）。
//   看的是开着 RBI_DEBUG 时每一次收页那一行里的 expect（这一回带了几个）、short（这一回有没有“到齐了、没等长的”）、settle（等静止用了多少毫秒）。
//   时间上只核必然成立的下限（页面自己停的 + 窗口）和第四回比学的时候快多少，不核上限：机器快慢不定。
// 经收 DOM 的服务（缺省）和开在边缘自己进程里（RBI_ENGINE=local）各核一遍；不带长窗口时和以前一模一样也核一遍。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const LONG = 600, SHORT = 60; // 毫秒
// 页面上变一次的时刻、后两个接口发出去的时刻（都从头三个回来那一刻算，毫秒）
const PAGES = { '/late': { change: 350, burst: 550 }, '/late2': { change: 0, burst: 350 } };
const lines = (stack, page) => stack.logs.join('').split('\n').filter((l) => l.includes(' timing fg ') && l.includes(' ' + page + ' '));
const num = (l, key) => Number((new RegExp('(?:^| )' + key + '=(\\d+)').exec(l) || [])[1]);

async function four(stack, page) {
  const who = await stack.login('admin1');
  const docs = [];
  for (const q of ['a', 'b', 'c', 'd']) { // 地址各不相同：短缓存里没有现成的，四回都是为他收的
    const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: page + '?x=' + q } });
    assert.ok(r.status === 200 && r.json.ok === true, 'collected for him' + stack.tail());
    docs.push(r.json);
  }
  for (const d of docs) assert.ok(/first 3/.test(d.html) && /second 2/.test(d.html), 'the whole page, both rounds of data in it: ' + stack.tail());
  const ls = lines(stack, page);
  assert.equal(ls.length, 4, 'a line for each of his four captures' + stack.tail());
  const of = (key) => ls.map((l) => num(l, key));
  return { expect: of('expect'), short: of('short'), settle: of('settle'), calls: of('calls') };
}

for (const [mode, page] of [['remote', '/late'], ['local', '/late'], ['remote', '/late2']]) {
  test('RBI_QUIET_LONG_MS (' + mode + ', ' + page + '): three careful captures teach the usual number of data calls; from then on the long window is waited only until they are all in, then the short one', { timeout: 600000 }, async (t) => {
    const stack = await startStack(Object.assign({ debug: true, noShapes: true, quietLongMs: LONG, quietShortMs: SHORT }, mode === 'local' ? { engine: 'local' } : {}));
    t.after(() => stack.stop());
    const r = await four(stack, page);
    assert.deepEqual(r.calls, [7, 7, 7, 7], 'seven data calls each time: never a page half done');
    assert.deepEqual(r.expect, [0, 0, 0, 7], 'nothing to go by the first three times; the usual number the fourth');
    assert.deepEqual(r.short, [0, 0, 0, 1], 'the long window was waited out exactly three times');
    const least = PAGES[page].change + LONG; // 学的时候：页面上变了之后至少等满长窗口（下限，只会多不会少）
    assert.ok(r.settle.slice(0, 3).every((s) => s >= least), 'learning: the page’s own pause and then the long window: ' + r.settle.join(' / ') + 'ms, at least ' + least);
    assert.ok(r.settle[3] < Math.min(...r.settle.slice(0, 3)) - 300, 'the fourth: only the short window once the usual calls were all in: ' + r.settle.join(' / ') + 'ms');
  });
}

test('RBI_QUIET_LONG_MS not given: the one window every time, as before (short one given too — on its own it does nothing)', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ debug: true, noShapes: true, quietShortMs: SHORT });
  t.after(() => stack.stop());
  const r = await four(stack, '/late3');
  assert.deepEqual(r.calls, [7, 7, 7, 7]);
  assert.deepEqual(r.expect, [0, 0, 0, 0], 'never a number on the job');
  assert.deepEqual(r.short, [0, 0, 0, 0]);
  assert.ok(r.settle.every((s) => s >= 150 + 300), 'the page’s own pause and then the ordinary window, four times: ' + r.settle.join(' / ') + 'ms');
});
