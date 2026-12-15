'use strict';
// 静止窗口（收 DOM 的服务的 RBI_QUIET_MS，缺省 300 毫秒 = 以前）：访客等着的收页，页面静止多久算静止。宿主调小它，访客少等一会儿。
//   为抠样子收的那几次不跟着缩（要整页）：边缘在那种任务上自己带了 300。
//   看的是开着 RBI_DEBUG 时每一次收页那一行里的 settle（等静止用了多少毫秒）：访客等着的收页和后台为抠样子收的那一次。
// 引擎经收 DOM 的服务（缺省）和开在边缘自己进程里（RBI_ENGINE=local，边缘读同一个变量）各核一遍。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

const settles = (stack, kind) => stack.logs.join('').split('\n').filter((l) => l.includes(' timing ' + kind + ' ')).map((l) => Number((/ settle=(\d+)/.exec(l) || [])[1])).filter((n) => Number.isFinite(n));

for (const mode of ['remote', 'local']) {
  test('RBI_QUIET_MS: with the window turned down a capture the visitor waits for settles as soon as the page is still, while the collection for shapes keeps a window of its own (' + mode + ')', { timeout: 600000 }, async (t) => {
    const stack = await startStack(Object.assign({ quietMs: 1, debug: true }, mode === 'local' ? { engine: 'local' } : {}));
    t.after(() => stack.stop());
    const a1 = await stack.login('admin1');
    const r = await stack.req('POST', '/rbi/page', { cookie: a1.cookie, body: { path: '/projects' } });
    assert.ok(r.status === 200 && r.json.ok === true, 'collected for him' + stack.tail());
    const fg = settles(stack, 'fg');
    assert.ok(fg.length >= 1, 'a line for the capture he waited for' + stack.tail());
    // 后台那几次里有的收到一半给访客让了路（那一行里的 settle 是半截）：看收完的那一次
    assert.ok(await stack.until(async () => Math.max(0, ...settles(stack, 'bg')) >= 290, 120000), 'the background collection for the shape, with a window of its own (300ms)' + stack.tail());
    const bg = Math.max(...settles(stack, 'bg'));
    // 他的页面要到自己不动了才算静止：源站的数据一段一段回来，机器慢些二百多毫秒才停（量到过 203–290，整套一起跑时 315）。所以不卡绝对的数，
    //   只要求和为抠样子收的那一次至少差 100 毫秒——那一回带着 300 的窗口，他的窗口要是没调小，两回会差不多
    assert.ok(fg[0] <= bg - 100, 'his window was turned down to 1ms: his capture settled after ' + fg[0] + 'ms, the collection after ' + bg + 'ms' + stack.tail());
    assert.deepEqual((await stack.admin('GET', '/rbi/admin/state')).json.stats.captured, { first: 1 }, 'nothing else about it changed: his page was captured for the same reason as always' + stack.tail());
  });
}
