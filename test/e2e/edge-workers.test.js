'use strict';
// 净化放进 worker 线程池（docs/EDGE.md“净化放进线程”，RBI_SANITIZE_WORKERS，缺省关着）。不开浏览器：只看边缘给的文档。
//   开着时边缘给的文档要和关着时一字不差——样子填好的页、按人收的页、带着脚本和外站地址要净化的页；计数里说有几页是在线程里做的
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack, until, sleep } = require('../support/stack');

const FIELDS = ['title', 'html', 'css', 'docAttrs', 'bodyAttrs', 'docStyle', 'bodyStyleAttr', 'docClass', 'bodyClass', 'docType'];
// 时间那一格里的字是填的那一刻的时间（data-rbi-clock、data-rbi-live、data-rbi-rel 的元素；页面上由访客的时钟自己走）：两套环境前后跑，各是各的时刻。比的时候不算
const strip = (h) => {
  const s = String(h);
  let out = '', last = 0, m, skip = false;
  const re = /<[^>]*>/g;
  while ((m = re.exec(s))) {
    out += skip ? '' : s.slice(last, m.index);
    skip = m[0].charAt(1) !== '/' && /\sdata-rbi-(?:clock|live|tz|rel)(?=[\s=>])/.test(m[0]);
    out += m[0];
    last = m.index + m[0].length;
  }
  return (out + (skip ? '' : s.slice(last))).replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'T'); // 合成站点的时钟写出来的时刻：按人收的页里就是收那一刻的字
};
// 学出清单、关掉侦察、等列表页的样子有了（见 edge-prefetch.test.js）；管理页和 /dirty 不用样子（按人收：谁来了都为他收一页）
async function ready(stack) {
  const whole = async () => (await stack.admin('GET', '/rbi/admin/state')).json;
  const first = await stack.login('admin1');
  for (const p of ['/projects', '/admin', '/dirty']) {
    const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: p } });
    assert.equal(r.status, 200, 'learn ' + p + stack.tail());
  }
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  for (const p of ['/admin', '/dirty']) assert.equal((await stack.admin('POST', '/rbi/admin/per-person', { page: p, on: true })).status, 200, 'per-person ' + p);
  assert.ok(await stack.until(async () => { const x = (await whole()).shapes.pages.find((y) => y.role === 'admin' && y.page === '/projects'); return x && !x.failed; }, 180000), 'the shape for the list page' + stack.tail());
  return whole;
}
// 同样的步骤做一遍：谁来了要哪几页。回每一页边缘给的数据（只取文档那几项）和计数
async function documents(o) {
  const stack = await startStack(o);
  try {
    stack.origin.st.dirty = true;
    const whole = await ready(stack);
    const out = {};
    const get = async (key, name, p) => {
      const r = await stack.req('POST', '/rbi/page', { cookie: (await stack.login(name)).cookie, body: { path: p } }); // 页内换页的那一个接口：回这一页的数据（净化过的）
      assert.equal(r.status, 200, name + ' asks for ' + p + stack.tail());
      assert.equal(r.json.ok, true, name + ' asks for ' + p + stack.tail());
      const d = {};
      for (const f of FIELDS) d[f] = r.json[f];
      out[key] = d;
    };
    await get('list', 'admin3', '/projects'); // 同角色的另一个人：样子填好的页
    await get('admin', 'admin3', '/admin'); // 按人收的页
    await get('dirty', 'admin3', '/dirty'); // 带着脚本、事件属性、外站地址的一页：要净化
    await get('list2', 'admin2', '/projects'); // 再一个人：另一份数据填的页
    out.stats = (await whole()).stats;
    return out;
  } finally { await stack.stop(); }
}

test('with the threads on (off by default) the edge gives exactly the documents it gives with them off — a page filled from the shape, a page collected for the person and a page that needs cleaning — and says how many went through the threads', { timeout: 600000 }, async () => {
  const off = await documents({});
  const on = await documents({ sanitizeWorkers: 2 });
  const where = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return 'first difference at ' + i + ' of ' + a.length + '/' + b.length + ': ' + JSON.stringify(a.slice(Math.max(0, i - 60), i + 120)) + ' vs ' + JSON.stringify(b.slice(Math.max(0, i - 60), i + 120)); }; // 合成站点的数据
  for (const k of ['list', 'admin', 'dirty', 'list2']) {
    assert.ok(off[k].html.length > 200, k + ' is a page' + (off[k].html.length));
    for (const f of FIELDS) assert.equal(strip(on[k][f]), strip(off[k][f]), k + '.' + f + ': the same with the threads on — ' + where(String(on[k][f]), String(off[k][f])));
  }
  assert.ok(off.dirty.html.indexOf('<script') < 0 && off.dirty.html.indexOf('elsewhere.example') < 0, 'the page that needed cleaning was cleaned');
  assert.ok(off.dirty.html.indexOf('srcdoc') < 0, 'and its frame attribute is gone too');
  assert.equal(off.stats.pool, undefined, 'off: nothing in the counts about threads');
  assert.deepEqual({ size: on.stats.pool.size, fallback: on.stats.pool.fallback, rebuilt: on.stats.pool.rebuilt, refused: on.stats.pool.refused }, { size: 2, fallback: 0, rebuilt: 0, refused: 0 });
  assert.ok(on.stats.pool.done >= 4, 'every page went through a thread: ' + on.stats.pool.done);
});
