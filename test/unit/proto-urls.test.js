'use strict';
// 没有协议的地址（//host/…，协议相对的写法）里的改写（protoUrls，缺省关；见 lib/page-helpers.js 的 toProxyUrl / fixUrl、edge/lib/clean.js 的 rebase）。
//   这一层核：选项、环境变量、交给页面的脚本里那一道门、净化那一层的规矩。
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const { pageHelpers } = require('../../lib/page-helpers');
const clean = require('../../edge/lib/clean');

test('the option: only a boolean, off by default', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).protoUrls, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', protoUrls: true }).protoUrls, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', protoUrls: '1' }), /protoUrls must be a boolean/);
});

test('the collector service reads RBI_PROTO_URLS (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).protoUrls, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_PROTO_URLS: '1' })).protoUrls, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_PROTO_URLS: 'true' })).protoUrls, false, 'only 1 counts');
});

test('the page script: protocol-relative addresses are only resolved and rewritten behind a gate that is shut by default and open with the option on', () => {
  const T_FALSE = "    if (/^\\/\\//.test(v) && !false) return null;";
  const T_TRUE = "    if (/^\\/\\//.test(v) && !true) return null;";
  const F_FALSE = "    if (v.startsWith('//')) { if (!false) return v; const pp = toProxyUrl(v, base || location.href); return pp === null ? v : pp; }";
  const F_TRUE = "    if (v.startsWith('//')) { if (!true) return v; const pp = toProxyUrl(v, base || location.href); return pp === null ? v : pp; }";
  const off = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test' }).page), on = pageHelpers(normalizeEngineOptions({ originUrl: 'http://example.test', protoUrls: true }).page);
  assert.ok(off.includes(T_FALSE) && off.includes(F_FALSE), 'off: both places leave a protocol-relative address as it is, as before');
  assert.ok(on.includes(T_TRUE) && on.includes(F_TRUE), 'on: both places resolve it first');
});

test('the edge cleaner: a protocol-relative address of the site itself becomes a path only with the switch on; another host is dropped either way', () => {
  clean.setOrigin('https://www.example.test');
  clean.setProto(false);
  assert.equal(clean.rebase('//www.example.test/img/q.png'), null, 'off: dropped as an outside address, as before');
  clean.setProto(true);
  assert.equal(clean.rebase('//www.example.test/img/q.png'), '/img/q.png', 'on: the site\u2019s own host becomes a path');
  assert.equal(clean.rebase('//www.example.test'), '/', 'the bare host becomes the root path');
  assert.equal(clean.rebase('//cdn.example.test/img/q.png'), null, 'another host is still dropped');
  clean.setProto(false);
});
