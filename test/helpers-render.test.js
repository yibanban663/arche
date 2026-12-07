'use strict';
// v0.112c：lib/page-helpers.js 整体是一个模板字符串，node --check 只验证外壳，
// 验证不了真正下发到页面的那段代码。这里把 helpers 渲染出来并按 JS 解析。
// v0.112 在模板里写了 /\+/g（经字符串转义成 /+/g）就是这样漏过全部单测，到线上才
// 表现为 "[dom] helpers inject fail: Invalid regular expression"。
const test = require('node:test');
const assert = require('node:assert/strict');
const { pageHelpers } = require('../lib/page-helpers');

const CONFIG = {
  canvasOpsBudget: 200, canvasStream: false, fontAlign: true, glOpsBudget: 50,
  glStream: false, maskInputTypes: ['password'], redactAttributes: [],
};

test('pageHelpers(): rendered helper source parses as JavaScript', () => {
  const src = pageHelpers(CONFIG);
  assert.equal(typeof src, 'string');
  assert.ok(src.length > 1000);
  assert.doesNotThrow(() => new Function(src));
});

test('pageHelpers(): origin placeholders survive rendering for pageHelpersFor()', () => {
  const src = pageHelpers(CONFIG);
  assert.ok(src.includes('__XY_ORIGIN_PREFIX__'));
  assert.ok(src.includes('__XY_DEFAULT_PREFIX__'));
});
