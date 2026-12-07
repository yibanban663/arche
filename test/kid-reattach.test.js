'use strict';
// v0.126 的不变量：差分补丁判“沿用”的子节点里，源站其实已重挂载（节点对象变了）的位置要随补丁告诉客户端（kidRe），
// 客户端对沿用元素子树重启 CSS 动画，让入场动画像源站一样重放；虚拟滚动的平移路径不带 kidRe
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), client = rd('client/index.html'), helpers = rd('lib/page-helpers.js');
const { fidelityJudge } = require('../lib/fidelity');

test('v0.126: fidelityJudge reports which anchors mismatched (live vs client size, or a missing client sample)', () => {
  const dims = new Map([[1, { w: 100, h: 50 }], [2, { w: 200, h: 80 }], [3, { w: 300, h: 120 }], [4, { w: 10, h: 10 }], [5, { w: 400, h: 400 }]]);
  const srvFp = [{ id: 1, w: 100, h: 50 }, { id: 2, w: 200, h: 80 }, { id: 3, w: 300, h: 120 }, { id: 4, w: 10, h: 10 }, { id: 5, w: 400, h: 400 }];
  const client = new Map([[1, { w: 100, h: 50 }], [2, { w: 200, h: 40 }], [4, { w: 30, h: 10 }], [5, { w: 400, h: 400 }]]);
  const v = fidelityJudge(srvFp, client, dims, {});
  assert.deepEqual({ match: v.match, judged: v.judged, unstable: v.unstable }, { match: 2, judged: 5, unstable: 0 }, '1 and 5 match; 2 (height), 3 (no client sample) and 4 (width) do not');
  assert.deepEqual(v.bad, [{ id: 2, w: 200, h: 80, cw: 200, ch: 40 }, { id: 3, w: 300, h: 120, cw: null, ch: null }, { id: 4, w: 10, h: 10, cw: 30, ch: 10 }]);
  assert.equal(fidelityJudge(srvFp, new Map(srvFp.map((s) => [s.id, { w: s.w, h: s.h }])), dims, {}).bad.length, 0, 'all match → empty detail');
  assert.ok(server.includes("logger.log('[fidelity] mismatch detail: ' + v.bad.map("), 'the server logs the detail when a fidelity round fails');
});

test('v0.126: the server keeps a node ledger next to the id ledger on every children-diff path', () => {
  assert.ok(server.includes('if (!window.__xyKidsNodes) window.__xyKidsNodes = new Map();'), 'the node ledger exists');
  assert.ok(server.includes('const prevNodes = window.__xyKidsNodes.get(kidsKey) || [];'), 'previous nodes are read next to the previous ids');
  assert.equal((server.match(/window\.__xyKidsNodes\.set\(kidsKey, liveKids\.slice\(0, kidsN\.length\)\)/g) || []).length, 4, 'delHead, prepend, kidKeep and full-inner paths all record the nodes they now believe in');
  assert.ok(server.includes('if (window.__xyKidsNodes) window.__xyKidsNodes.clear();'), 'the node ledger is reset with the fingerprint baseline on every full snapshot');
  assert.ok(helpers.includes("if (window.__xyKidsNodes) window.__xyKidsNodes.set('#' + idOf(parent) + ':kids', [...parent.children].filter((c) => !/^(SCRIPT|NOSCRIPT|TEMPLATE|META)$/.test(c.tagName)));"), 'repairNodes keeps the node ledger in step with the fingerprints it rewrites');
});

test('v0.126: only the LCS kidKeep path emits kidRe, and only for kept slots whose origin node object changed', () => {
  const m = /const kidRe = \[\]; for \(let k4 = 0; k4 < keepIdx\.length; k4\+\+\) \{ const oi = keepIdx\[k4\], ni = keptNew\[k4\]; if \(prevNodes\[oi\] && prevNodes\[oi\] !== liveKids\[ni\]\) kidRe\.push\(ni\); \}\n[\s\S]*?const op = \{[^\n]*\}; if \(kidRe\.length\) op\.kidRe = kidRe;/.exec(server);
  assert.ok(m, 'kidRe is computed from the kept pairs and attached to the kidKeep op only when non-empty');
  assert.equal((server.match(/out2\.push\(\{[^\n]*kidRe/g) || []).length, 0, 'the shift and full-inner pushes never carry kidRe (only the LCS op object does)');
  assert.equal((server.match(/op\.kidRe = kidRe/g) || []).length, 1, 'exactly one place attaches kidRe');
  // 决策规则本身：同一对象 → 不重放；换了对象 → 重放；基线缺失(首次) → 不重放
  const rule = (prevNode, liveNode) => !!(prevNode && prevNode !== liveNode);
  const a = {}, b = {};
  assert.equal(rule(a, a), false); assert.equal(rule(a, b), true); assert.equal(rule(undefined, b), false); assert.equal(rule(null, b), false);
});

test('v0.126: restartCssAnims toggles only animated nodes, forces a style flush in between, and restores inline values', () => {
  const m = /const restartCssAnims = \(root, includeRoot = true\) => \{([\s\S]*?)\n  \};\n/.exec(client);
  assert.ok(m, 'restartCssAnims exists in the client');
  const log = [];
  const mkStyle = (anim, prio) => { const s = { v: anim, p: prio || '' }; return { state: s,
    getPropertyValue: (k) => { assert.equal(k, 'animation'); return s.v; }, getPropertyPriority: () => s.p,
    setProperty: (k, v, p) => { assert.equal(k, 'animation'); s.v = v; s.p = p || ''; log.push(['set', v]); }, removeProperty: () => { s.v = ''; s.p = ''; log.push(['remove']); } }; };
  const mkNode = (name, anim, inline, prio) => ({ nodeType: 1, isConnected: true, name, style: mkStyle(inline, prio), offsetWidth: 1,
    querySelectorAll: () => childrenOf(name) });
  const childrenOf = (name) => name === 'root' ? [mkNode('kid1', '', '', ''), mkNode('kid2', '', '', ''), mkNode('kid3', '', 'pop 1s', 'important')] : [];
  const win = { getComputedStyle: (n) => ({ animationName: n.name === 'root' || n.name === 'kid2' || n.name === 'kid3' ? 'fade' : 'none' }) };
  const root = mkNode('root', '', '', '');
  root.ownerDocument = { defaultView: win };
  Object.defineProperty(root, 'offsetWidth', { get() { log.push(['reflow']); return 1; } });
  const fn = new Function('return function (root, includeRoot = true) {' + m[1] + '\n};')();
  assert.equal(fn(root), 3, 'root, kid2 and kid3 have CSS animations; kid1 (none) is left alone');
  assert.deepEqual(log, [['set', 'none'], ['set', 'none'], ['set', 'none'], ['reflow'], ['remove'], ['remove'], ['set', 'pop 1s']], 'all toggled to none, one forced flush, then each inline value restored in the same order (kid3 had an important inline animation)');
  assert.equal(root.style.state.v, '', 'root had no inline animation → none again'); assert.equal(childrenOf('root')[1].style.state.v, '');
  assert.equal(childrenOf('root')[2].style.state.v, 'pop 1s'); assert.equal(childrenOf('root')[2].style.state.p, 'important'); assert.equal(childrenOf('root')[0].style.state.v, '', 'kid1 was never touched');
  log.length = 0;
  assert.equal(fn(root, false), 2, 'container-style re op: the container itself is not re-mounted, so its own animation is left alone');
  assert.deepEqual(log, [['set', 'none'], ['set', 'none'], ['reflow'], ['remove'], ['set', 'pop 1s']], 'only kid2 and kid3 toggled');
  assert.equal(fn({ nodeType: 1, isConnected: false }), 0, 'detached root is ignored'); assert.equal(fn(null), 0); assert.equal(fn({ nodeType: 3 }), 0);
  const noWin = mkNode('root', '', '', ''); assert.equal(fn(noWin), 0, 'no defaultView → nothing to do');
});

test('v0.126: an inner that is content-identical to the last one but re-mounted on the origin is flagged, and dedupe turns it into a restart op', () => {
  const m = /const remount = !!\(prev && prev\.length === kidsN\.length && prevNodes\.length === kidsN\.length && prev\.every\(\(h5, i5\) => h5 === kidsN\[i5\]\) && liveKids\.some\(\(n6, i6\) => prevNodes\[i6\] !== n6\)\);\n(\s*)const op = \{[^\n]*\}; if \(remount\) op\.re = 1;/.exec(server);
  assert.ok(m, 'the full-inner fallback flags a re-mount with an identical fingerprint list');
  // 规则本身：指纹列表逐一相同 + 节点对象有变化 → 重挂载；任一不满足 → 不是
  const rule = (prev, kidsN, prevNodes, liveKids) => !!(prev && prev.length === kidsN.length && prevNodes.length === kidsN.length && prev.every((h, i) => h === kidsN[i]) && liveKids.some((n, i) => prevNodes[i] !== n));
  const a = {}, b = {};
  assert.equal(rule(['<p>'], ['<p>'], [a], [b]), true, 'same html, new node object → re-mount');
  assert.equal(rule(['<p>'], ['<p>'], [a], [a]), false, 'same node object → nothing to replay');
  assert.equal(rule(['<p>'], ['<q>'], [a], [b]), false, 'content differs → a normal inner rebuild');
  assert.equal(rule(undefined, ['<p>'], [], [b]), false, 'no baseline (right after a snapshot) → nothing to replay');
  assert.equal(rule(['<p>'], ['<p>'], [], [b]), false, 'node ledger missing → nothing to replay');
  assert.ok(server.includes("if (lastPatchSent.get(key) === html) { if (p.re && p.inner !== undefined && p.id !== undefined) restarts.push({ id: p.id, re: 1 }); return false; }"), 'a deduped re-flagged inner becomes a restart op instead of being dropped');
  assert.ok(server.includes('if (restarts.length) out2.push(...restarts);'), 'restart ops join the batch');
  const c = /if \(p\.re !== undefined && p\.inner === undefined && p\.outer === undefined && p\.kidKeep === undefined && p\.delHead === undefined && p\.delTail === undefined && p\.append === undefined && p\.prepend === undefined\) \{ try \{ restartCssAnims\(el, false\); \} catch \(e2\) \{\} continue; \}/.exec(client);
  assert.ok(c, 'the client restarts animations on the target subtree for a bare re op');
  assert.ok(client.slice(0, c.index).includes("if (!el) throw new Error('id miss');"), 'applied right after the target resolves');
});

test('v0.126: the client restarts animations for kidRe slots after the kidKeep reorder, and nothing else consumes kidRe', () => {
  const m = /if \(Array\.isArray\(p\.kidRe\) && p\.kidRe\.length\) \{ for \(const ri of p\.kidRe\) \{ if \(Number\.isInteger\(ri\) && finalNodes\[ri\]\) \{ try \{ restartCssAnims\(finalNodes\[ri\]\); \} catch \(e2\) \{\} \} \} \}\n(\s*)continue;/.exec(client);
  assert.ok(m, 'kidRe is applied right before the kidKeep branch continues');
  const i = m.index, after = client.slice(i + m[0].length);
  assert.ok(client.slice(0, i).includes("if (p.kidKeep !== undefined) {"), 'the application lives inside the kidKeep branch');
  assert.equal((after.match(/kidRe/g) || []).length, 0, 'no other patch type reads kidRe');
});
