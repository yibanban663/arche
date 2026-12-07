'use strict';
// v0.124 的不变量：源站页面按镜像盒子的实际可视尺寸排版（演示壳 1280x800；prod=窗口）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), client = rd('client/index.html');

test('v0.124: the client reports the mirror box size with hello, measured from the box (or its inline size when hidden)', () => {
  const i = client.indexOf('const mirrorBoxSize = () => {');
  assert.ok(i > 0, 'mirrorBoxSize exists');
  const m = /const mirrorBoxSize = \(\) => \{([\s\S]*?)\n  \};\n/.exec(client);
  assert.ok(m, 'mirrorBoxSize body found');
  const mk = (el) => new Function('document', 'return (() => {' + m[1] + '\n})();')({ getElementById: () => el });
  assert.deepEqual(mk({ style: { width: '1280px', height: '800px' }, getBoundingClientRect: () => ({ width: 0, height: 0 }) }), { w: 1280, h: 800 }, 'hidden box (demo layout at hello time): inline size');
  assert.deepEqual(mk({ style: { width: '1280px', height: '800px' }, getBoundingClientRect: () => ({ width: 1580.4, height: 753 }) }), { w: 1580, h: 753 }, 'visible box: measured size wins');
  assert.equal(mk(null), null); assert.equal(mk({ style: { width: '', height: '' }, getBoundingClientRect: () => ({ width: 0, height: 0 }) }), null);
  assert.ok(client.includes("mw: (mirrorBoxSize() || {}).w, mh: (mirrorBoxSize() || {}).h, path:"), 'hello carries mw/mh');
});

test('v0.124: the server lays the origin out at the mirror box size only for the demo shell layout', () => {
  assert.ok(server.includes('let sessionProdView = false;'), 'per-session flag');
  assert.ok(server.includes('sessionProdView = prodMode;'), 'flag follows prodMode');
  assert.ok(server.includes('if (!sessionProdView && hello.mw && hello.mh) { viewW = Math.max(320, Math.min(2560, parseInt(hello.mw, 10) || viewW)); viewH = Math.max(240, Math.min(1600, parseInt(hello.mh, 10) || viewH)); }'), 'demo layout uses the mirror box size');
});
