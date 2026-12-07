'use strict';
// v0.121 的两条不变量：拖拽锚点平移一次手势只测一次；本地滚不动的滚轮转发给源站（passive）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const input = require('../lib/input');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('v0.121: the anchor translation is measured once per gesture and reused (a moving anchor no longer runs away)', async () => {
  // 伪造的源站页面：锚点元素每次被测量都向右挪 10px——模拟“被拖的元素跟着指针走”
  let anchorLeft = 95, measures = 0;
  const page = { evaluate: async () => { measures++; const r = { dx: anchorLeft - 90, dy: 0 }; anchorLeft += 10; return r; } };
  const sent = []; const cdp = { send: async (method, params) => { sent.push([params.type, params.x]); } };
  const anchor = { aid: 7, ax: 90, ay: 40 };
  await input.mouse(page, cdp, Object.assign({ action: 'down', x: 100, y: 50, button: 'left' }, anchor));
  for (let i = 1; i <= 5; i++) await input.mouse(page, cdp, Object.assign({ action: 'move', x: 100 + i * 10, y: 50, buttons: 1 }, anchor));
  await input.mouse(page, cdp, Object.assign({ action: 'up', x: 150, y: 50, button: 'left' }, anchor));
  assert.equal(measures, 1, 'the anchor is measured once for the whole gesture');
  assert.deepEqual(sent.map((s) => s[1]), [105, 115, 125, 135, 145, 155, 155], 'every event lands at the client coordinate plus the constant offset measured at pointer-down (down, 5 moves, up)');
  assert.equal(sent[0][0], 'mousePressed'); assert.equal(sent[sent.length - 1][0], 'mouseReleased');
  // 下一次手势重新测量
  anchorLeft = 140; measures = 0; sent.length = 0;
  await input.mouse(page, cdp, Object.assign({ action: 'down', x: 100, y: 50, button: 'left' }, anchor));
  await input.mouse(page, cdp, Object.assign({ action: 'move', x: 110, y: 50, buttons: 1 }, anchor));
  await input.mouse(page, cdp, Object.assign({ action: 'up', x: 110, y: 50, button: 'left' }, anchor));
  assert.equal(measures, 1); assert.deepEqual(sent.map((s) => s[1]), [150, 160, 160]);
  // 中途接上的拖动（没有按下消息）：测一次后同样复用
  measures = 0; sent.length = 0;
  await input.mouse(page, cdp, Object.assign({ action: 'move', x: 200, y: 50, buttons: 1 }, anchor));
  await input.mouse(page, cdp, Object.assign({ action: 'move', x: 210, y: 50, buttons: 1 }, anchor));
  assert.equal(measures, 1); assert.equal(sent.length, 2);
});

test('v0.121: a wheel over an area that cannot scroll locally is forwarded to the origin (passively)', () => {
  const client = rd('client/index.html');
  const i = client.indexOf('// v0.121 滚轮转发');
  assert.ok(i > 0, 'the wheel-forwarding listener exists');
  const block = client.slice(i, i + 3200);
  assert.ok(block.includes("send({ type: 'mouse', action: 'wheel', x: e.clientX, y: e.clientY"), 'the wheel is forwarded with its mirror coordinates');
  assert.ok(block.includes('}, { passive: true, capture: true });'), 'the listener is passive so native scrolling is never blocked');
  assert.ok(block.includes('if (hit) return;'), 'a locally scrollable area keeps the wheel');
  assert.ok(client.includes('forwardWheel(mirrorRoot);'), 'the main mirror document registers the wheel forwarder (the nested-iframe wiring alone never sees it)');
  assert.ok(block.includes('n !== root && n !== doc.body; n = n.parentElement'), 'the document scroller is tested separately from inner containers (body overflow propagates to the viewport)');
});
