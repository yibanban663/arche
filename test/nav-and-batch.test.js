'use strict';
// v0.119 的两条不变量（读源码断言，与仓库里其它修复类测试同一做法）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('v0.119: structural patches are throttled, not held back by a fixed merge window', () => {
  // 距上一批发出已满一个合并窗的变更立即下发，其余攒到窗尾：每个窗至多一批，发送频率不变，
  // 但空闲后的第一批不再白等 150ms（点击到内容上屏此前实测 188ms）。
  assert.ok(src.includes('const STRUCT_MERGE_MS = 150;'), 'the merge window is a named constant');
  assert.ok(src.includes('}, Math.max(0, STRUCT_MERGE_MS - (performance.now() - structSentAt)));'), 'the batch timer waits only for the rest of the window');
  assert.ok(src.includes('structSentAt = performance.now();'), 'a sent batch restarts the window');
  assert.ok(!/structTimer = setTimeout\([\s\S]{0,1400}\}, 150\);/.test(src), 'no fixed 150 ms hold is left on the structural batch timer');
});

test('v0.119: an anchor navigation takes no full snapshot and holds no patches', () => {
  assert.ok(src.includes("const hashOnly = navUrl.split('#')[0] === lastMainFrameUrl.split('#')[0];"), 'hash-only navigation is recognised');
  // v0.165 起“只是锚点导航”还要看文档身份（同一个地址重新加载时地址也不变，见 same-url-reload.test.js）；捷径本身不变
  assert.ok(/const anchorOnly = hashOnly[\s\S]{0,420}if \(anchorOnly\) return;\s*await page\.evaluate\(sessHelpers\)/.test(src),
    'a same-document hash navigation returns before the rebuild; anything else still re-injects the helpers and rebuilds');
});
