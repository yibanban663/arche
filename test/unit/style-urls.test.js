'use strict';
// 正文里的样式块里的地址改写（styleUrls，缺省关；见 lib/page-helpers.js 的 sanitizeClone）。这一层只核选项、环境变量和交给页面的脚本
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const { pageHelpers } = require('../../lib/page-helpers');

test('the option: only a boolean, off by default', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).styleUrls, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', styleUrls: true }).styleUrls, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', styleUrls: '1' }), /styleUrls must be a boolean/);
});

test('the collector service reads RBI_STYLE_URLS (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).styleUrls, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_STYLE_URLS: '1' })).styleUrls, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_STYLE_URLS: 'true' })).styleUrls, false, 'only 1 counts');
});

test('the page script: the sentence that rewrites the addresses inside the body\u2019s style blocks is behind a gate that is shut by default and open with the option on; the rewriting itself is the one the style text has always used', () => {
  const gate = (s) => /\n      if \((true|false)\) clone\.querySelectorAll\('style'\)\.forEach\(\(n\) => \{ const t = n\.textContent; if \(!t\) return; try \{ const fixed = cssUrlRewrite\(t, base\);/.exec(s);
  const off = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test' }).page), on = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test', styleUrls: true }).page);
  assert.ok(gate(off) && gate(on), 'the gate is in the script');
  assert.equal(gate(off)[1], 'false', 'off by default: the style blocks in the body go along as they are, as before');
  assert.equal(gate(on)[1], 'true', 'on: their addresses are rewritten');
  for (const s of [off, on]) {
    assert.ok(s.includes('function cssUrlRewrite(cssText, cssBase) {'), 'the rewriting is the one used for the style text');
    assert.ok(s.includes("clone.querySelectorAll('script,noscript,template').forEach(n => n.remove());"), 'and it comes after the elements that never travel are taken out');
  }
});
