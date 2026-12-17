'use strict';
// 收下来的文档带着画布上画好的画（canvasBitmap，缺省关；见 lib/page-helpers.js 里画布换成图片的那一段）。这一层只核选项、环境变量和交给页面的脚本
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const { pageHelpers } = require('../../lib/page-helpers');

test('the option: only a boolean, off by default; the page script keeps its canvas hook as before, and loses it only when the option is on', () => {
  const off = normalizeEngineOptions({ originUrl: 'http://example.test' });
  assert.equal(off.canvasBitmap, false);
  assert.equal(off.page.canvasStream, true, 'as before');
  const on = normalizeEngineOptions({ originUrl: 'http://example.test', canvasBitmap: true });
  assert.equal(on.canvasBitmap, true);
  assert.equal(on.page.canvasStream, false, 'no hook: the canvas goes the way of the picture');
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', canvasBitmap: '1' }), /canvasBitmap must be a boolean/);
});

test('the collector service reads RBI_CANVAS_BITMAP (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).canvasBitmap, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_CANVAS_BITMAP: '1' })).canvasBitmap, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_CANVAS_BITMAP: 'true' })).canvasBitmap, false, 'only 1 counts');
});

test('the page script: the canvas hook is behind the same gate as before; with the option on the gate is shut, and the part that turns a canvas into a picture is in the script either way', () => {
  const gate = (s) => /\n  if \(!window\.__xyCanvasPatched && (true|false)\) \{\n/.exec(s);
  const off = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test' }).page), on = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test', canvasBitmap: true }).page);
  assert.ok(gate(off) && gate(on), 'the gate is in the script');
  assert.equal(gate(off)[1], 'true', 'off by default: the hook is installed, as before');
  assert.equal(gate(on)[1], 'false', 'on: the hook is not installed');
  for (const s of [off, on]) {
    assert.ok(s.includes("img.setAttribute('data-xy-canvas', '1');"), 'the part that replaces a canvas by a picture of it');
    assert.ok(s.includes('window.__xyCanvasSlotKey = (el) =>'), 'and what that part needs are there whether the hook is installed or not');
  }
});
