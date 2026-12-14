'use strict';
// 收 DOM 的服务另起进程时从环境变量读的那一份设置（service/collector.js 的 settingsFromEnv）：
//   缺省值和以前一样；RBI_QUIET_MS（静止窗口）读得到；不成形的值报得出是哪一项
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { settingsFromEnv } = require('../../service/collector');

const base = { RBI_ORIGIN: 'https://example.test', RBI_COLLECT_SECRET: '0123456789abcdef' };

test('settings read from the environment: the defaults are what they were, and only what was set is used', () => {
  const s = settingsFromEnv(base);
  assert.deepEqual([s.originUrl, s.secret, s.edgeUrl, s.maxConcurrent, s.requestOrigins, s.keepAliveMs, s.keepAliveMax, s.warmPages, s.quietMs],
    ['https://example.test', '0123456789abcdef', undefined, 16, [], 20000, 8, 0, 300]);
  const t = settingsFromEnv(Object.assign({}, base, { RBI_QUIET_MS: '150', RBI_WARM_PAGES: '2', RBI_EDGE_URL: 'http://127.0.0.1:9', RBI_REQUEST_ORIGINS: ' https://a.test, ,https://b.test', RBI_MAX_PAGES: '7', RBI_KEEP_PAGE_MS: '0' }));
  assert.deepEqual([t.quietMs, t.warmPages, t.edgeUrl, t.requestOrigins, t.maxConcurrent, t.keepAliveMs], [150, 2, 'http://127.0.0.1:9', ['https://a.test', 'https://b.test'], 7, 0]);
});

test('settings that do not hold up are refused with the name of the variable: the origin, the secret, numbers that are not whole numbers of 0 or more, a window past a minute', () => {
  assert.throws(() => settingsFromEnv({}), /RBI_ORIGIN must be/);
  assert.throws(() => settingsFromEnv({ RBI_ORIGIN: 'https://example.test' }), /RBI_COLLECT_SECRET must be/);
  for (const v of ['x', '-1', '1.5']) assert.throws(() => settingsFromEnv(Object.assign({}, base, { RBI_QUIET_MS: v })), /RBI_QUIET_MS must be a whole number/, 'RBI_QUIET_MS=' + v);
  assert.throws(() => settingsFromEnv(Object.assign({}, base, { RBI_QUIET_MS: '60001' })), /RBI_QUIET_MS must be .*60000/);
  assert.throws(() => settingsFromEnv(Object.assign({}, base, { RBI_WARM_PAGES: '-2' })), /RBI_WARM_PAGES must be a whole number/);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_QUIET_MS: '0', RBI_KEEP_PAGE_MS: '' })).quietMs, 0, 'an empty value is “not set”; 0 is a value');
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_KEEP_PAGE_MS: '' })).keepAliveMs, 20000);
});
