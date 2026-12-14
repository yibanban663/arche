'use strict';
// 页 → 这一页自己请求过的接口：第一次收页自动记下，填页时只放行这一页记录过的。
// 这样页面自己发起的权限/角色接口不用人配，换源站、换页面也不用改。
const test = require('node:test');
const assert = require('node:assert');
const pagecalls = require('../../edge/lib/pagecalls');

test('记在页名下：这一页放行，别的页不放行', () => {
  const m = { pages: {}, rules: {} };
  pagecalls.record(m, '/projects', new Set(['GET /projects', 'GET /api/v1/me/permissions']));
  assert.equal(pagecalls.allows(m, '/projects', 'GET /api/v1/me/permissions'), true);
  assert.equal(pagecalls.allows(m, '/reports', 'GET /api/v1/me/permissions'), false);
  assert.equal(pagecalls.pageEntry(m, '/projects').rules['GET /projects'].n, 1);
});

test('同一页多记几次：计数累加，最近成功时间更新', () => {
  const m = { pages: {}, rules: {} };
  pagecalls.record(m, '/projects', ['GET /projects']);
  pagecalls.record(m, '/projects', ['GET /projects', 'GET /api/v1/meta']);
  const p = pagecalls.pageEntry(m, '/projects');
  assert.equal(p.rules['GET /projects'].n, 2);
  assert.equal(p.rules['GET /api/v1/meta'].n, 1);
  assert.ok(p.lastOk > 0);
});

test('opts.global：同时写全局清单；不写时不写', () => {
  const m = { pages: {}, rules: {} };
  pagecalls.record(m, '/projects', ['GET /projects'], { global: false });
  assert.equal(m.rules['GET /projects'], undefined);
  pagecalls.record(m, '/projects', ['GET /projects'], { global: true });
  assert.equal(m.rules['GET /projects'].n, 1);
});

test('旧清单的页没有 rules 对象：补上再记', () => {
  const m = { pages: { '/projects': { n: 3 } }, rules: {} };
  pagecalls.record(m, '/projects', ['GET /projects']);
  assert.equal(pagecalls.allows(m, '/projects', 'GET /projects'), true);
  assert.equal(m.pages['/projects'].n, 3); // 收页次数由边缘自己加，这里只补接口表
});

test('没有这一页、没有这一条：都不放行', () => {
  const m = { pages: {}, rules: {} };
  assert.equal(pagecalls.allows(m, '/projects', 'GET /projects'), false);
  pagecalls.record(m, '/projects', ['GET /projects']);
  assert.equal(pagecalls.allows(m, '/projects', 'GET /other'), false);
});

test('anyAllows：填样子时按接口找，任何一页记过就放行', () => {
  const m = { pages: {}, rules: {} };
  pagecalls.record(m, '/projects', ['GET /api/v1/me/permissions']);
  assert.equal(pagecalls.anyAllows(m, 'GET /api/v1/me/permissions'), true);
  assert.equal(pagecalls.anyAllows(m, 'GET /not-recorded'), false);
  assert.equal(pagecalls.anyAllows({ pages: null }, 'GET /api/v1/me/permissions'), false);
});
