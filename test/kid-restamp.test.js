'use strict';
// v0.123 的不变量：差分补丁判“沿用”的子节点，服务端必须把旧 id 重新盖章到新节点上（两边 id 一致，点击才能命中）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), helpers = rd('lib/page-helpers.js');

test('v0.123: restamp moves an id from the detached node to the new node in both maps', () => {
  const m = /restamp\(node, id\) \{([\s\S]*?)\n    \},\n/.exec(helpers);
  assert.ok(m, 'restamp exists in the page hook');
  const old = { nodeType: 1, __xyNid: 32 }, fresh = { nodeType: 1, __xyNid: 51 };
  const XY_ID2NODE = new Map([[32, old], [51, fresh]]), XY_NODE2ID = new WeakMap([[old, 32], [fresh, 51]]);
  const restamp = new Function('XY_ID2NODE', 'XY_NODE2ID', 'return function (node, id) {' + m[1] + '\n};')(XY_ID2NODE, XY_NODE2ID);
  assert.equal(restamp(fresh, 32), true);
  assert.equal(fresh.__xyNid, 32, 'the new node now carries the old id');
  assert.equal(XY_ID2NODE.get(32), fresh, 'find(32) resolves to the new node');
  assert.equal(XY_NODE2ID.get(fresh), 32);
  assert.equal(old.__xyNid, undefined, 'the detached node loses the id');
  assert.equal(XY_NODE2ID.has(old), false);
  assert.equal(restamp(null, 7), false); assert.equal(restamp({ nodeType: 1 }, 0), false); assert.equal(restamp({ nodeType: 3 }, 7), false);
  const same = { nodeType: 1, __xyNid: 32 }; XY_ID2NODE.set(32, same);
  assert.equal(restamp(same, 32), true); assert.equal(same.__xyNid, 32, 're-stamping the node that already owns the id is a no-op');
});

test('v0.123: every children-diff path that reuses old nodes re-stamps them; full replaces record the ids they sent', () => {
  assert.ok(server.includes('if (!window.__xyKidsIds) window.__xyKidsIds = new Map();'), 'the id ledger exists');
  assert.ok(server.includes('const prevIds = window.__xyKidsIds.get(kidsKey) || [];'), 'previous ids are read next to the previous fingerprints');
  assert.equal((server.match(/window\.__xy\.restamp\(live\.children\[/g) || []).length, 3, 'delHead, prepend and kidKeep paths re-stamp the kept nodes');
  assert.equal((server.match(/window\.__xyKidsIds\.set\(kidsKey, idsNow\)/g) || []).length, 3, 'each reusing path records the ids it now believes in');
  assert.ok(server.includes('window.__xyKids.set(kidsKey, kidsN); window.__xyKidsIds.set(kidsKey, kidsIds);'), 'a full inner replace records the ids in the html it sends');
  assert.ok(server.includes('if (window.__xyKidsIds) window.__xyKidsIds.clear();'), 'the ledger is reset with the fingerprint baseline on every full snapshot');
  assert.ok(helpers.includes("if (window.__xyKidsIds) window.__xyKidsIds.set('#' + idOf(parent) + ':kids', [...parent.children].map(c => c.__xyNid || 0));"), 'repairNodes keeps the ledger in step with the fingerprints it rewrites');
});
