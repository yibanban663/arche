'use strict';
// 接着用留着的页时，那一页还在冻的路上就等它冻好（keepWait，缺省关；见 lib/engine.js 的 takeKept / keepPage）。这一层只核选项和环境变量
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');

test('the option: only a boolean, off by default', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).keepWait, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', keepWait: true }).keepWait, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', keepWait: '1' }), /keepWait must be a boolean/);
});

test('the collector service reads RBI_KEEP_WAIT (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).keepWait, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_KEEP_WAIT: '1' })).keepWait, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_KEEP_WAIT: 'true' })).keepWait, false, 'only 1 counts');
});
