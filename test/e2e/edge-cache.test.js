'use strict';
// 短缓存有上限（docs/EDGE.md 的 RBI_PAGE_CACHE_MAX，缺省 200 份；另有按大小的一道：一共 64 MB）。到了上限先丢放得最久的；
//   有人要过一份、它又成了新的。整份环境里把上限调到 2 份来看。不启动浏览器。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startStack } = require('../support/stack');

test('the short cache has a cap: past it the one left unused longest is dropped first, and one that was asked for again counts as fresh', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ pageCacheMax: 2, pageTtlMs: 30000, noShapes: true }); // 上限 2 份；新鲜期调长（缺省 5 秒），免得这几下做完第一份自己过期了；不收样子（有了样子页就是照样子填的，数不了收了几次）
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  const open = (k) => stack.req('GET', '/projects?k=' + k, { cookie: who.cookie });
  const counted = async () => { const s = (await stack.admin('GET', '/rbi/admin/state')).json.stats; return { renders: s.renders, hits: s.cacheHit }; };
  for (const k of [1, 2]) assert.equal((await open(k)).status, 200, 'opens' + stack.tail());
  const a = await counted();
  assert.equal((await open(1)).status, 200); // 还新鲜：就是缓存里那一份
  assert.equal((await open(3)).status, 200); // 第三份：第一份刚要过，丢的是第二份
  const b = await counted();
  assert.equal(b.renders, a.renders + 1, 'one new capture for the third, none for the one that was still cached');
  assert.equal(b.hits, a.hits + 1, 'and one cache hit');
  assert.equal((await open(1)).status, 200); // 第一份还在：短缓存里那一份
  assert.equal((await open(2)).status, 200); // 第二份已经丢了：重新收
  const c = await counted();
  assert.equal(c.renders, b.renders + 1, 'the one dropped was collected again, the one kept was not' + stack.tail());
  assert.equal(c.hits, b.hits + 1);
});
