'use strict';
// 接着用留着的页时，先把这一页记到新的任务名下、再解冻（keptJobFirst，缺省关；见 lib/engine.js 的 takeKept）。这一层只核选项和环境变量
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');

test('the option: only a boolean, off by default', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).keptJobFirst, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', keptJobFirst: true }).keptJobFirst, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', keptJobFirst: '1' }), /keptJobFirst must be a boolean/);
});

test('the collector service reads RBI_KEPT_JOB_FIRST (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).keptJobFirst, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_KEPT_JOB_FIRST: '1' })).keptJobFirst, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_KEPT_JOB_FIRST: 'true' })).keptJobFirst, false, 'only 1 counts');
});
