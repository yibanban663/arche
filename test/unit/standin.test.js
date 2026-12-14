'use strict';
// 替身令牌：结构保真。页面自己的脚本解 JWT 读 role/permissions 再画菜单，
// 随机串会让它画成“没有权限”；这里按真令牌的结构克隆，身份类字段换假名。
const test = require('node:test');
const assert = require('node:assert');
const standin = require('../../edge/lib/standin');

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const decode = (t) => {
  const [h, p] = t.split('.');
  const un = (s) => JSON.parse(Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  return { head: un(h), body: un(p) };
};
const jwt = (payload, head) => b64u(head || { alg: 'HS256', typ: 'JWT' }) + '.' + b64u(payload) + '.sig';

test('JWT：角色与权限原样保留，身份换成假名', () => {
  const real = jwt({ sub: 'u-1', name: '张三', email: 'z@example.test', role: 'admin', permissions: ['read', 'write'], exp: 1999999999, iat: 1999990000, tenant: 't1' });
  const out = standin.standIn(real, { username: 'zhangsan' }, { salt: 'sid' });
  const { body } = decode(out);
  assert.equal(body.role, 'admin');
  assert.deepEqual(body.permissions, ['read', 'write']);
  assert.equal(body.tenant, 't1');
  assert.equal(body.exp, 1999999999);
  assert.notEqual(body.sub, 'u-1');
  assert.notEqual(body.name, '张三');
  assert.notEqual(body.email, 'z@example.test');
  assert.match(body.sub, /^p[0-9a-f]{12}$/);
  assert.equal(out.split('.').length, 3);
});

test('JWT：同一个会话里假名稳定，换会话就不同', () => {
  const real = jwt({ sub: 'u-1', role: 'user' });
  const a = decode(standin.standIn(real, {}, { salt: 's1' })).body.sub;
  const b = decode(standin.standIn(real, {}, { salt: 's1' })).body.sub;
  const c = decode(standin.standIn(real, {}, { salt: 's2' })).body.sub;
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('JWT：没有 exp/iat 时补上，jti 每次不同', () => {
  const real = jwt({ sub: 'u-1', role: 'user' });
  const a = decode(standin.standIn(real, {}, { salt: 's' })).body;
  const b = decode(standin.standIn(real, {}, { salt: 's' })).body;
  assert.equal(typeof a.exp, 'number');
  assert.ok(a.exp > Math.floor(Date.now() / 1000));
  assert.notEqual(a.jti, b.jti);
});

test('claimsOf：角色保留，身份是假名', () => {
  const real = jwt({ sub: 'u-1', username: 'zhangsan', role: 'admin', exp: 1999999999 });
  const c = standin.claimsOf(real);
  assert.equal(c.role, 'admin');
  assert.notEqual(c.username, 'zhangsan');
  assert.match(c.sub, /^p[0-9a-f]{12}$/);
});

test('roleOf：role、roles[0]、scope 三种写法', () => {
  assert.equal(standin.roleOf(jwt({ role: 'admin' })), 'admin');
  assert.equal(standin.roleOf(jwt({ roles: ['ops', 'dev'] })), 'ops');
  assert.equal(standin.roleOf(jwt({ scope: 'read write' })), 'read');
  assert.equal(standin.roleOf('opaque-token'), '');
});

test('不透明令牌：缺省给随机两段；开了真令牌开关就给真的', () => {
  const saved = process.env.RBI_REAL_TOKEN_IN_ENGINE;
  delete process.env.RBI_REAL_TOKEN_IN_ENGINE;
  const fake = standin.standIn('opaque-real-token', {}, { salt: 's' });
  assert.notEqual(fake, 'opaque-real-token');
  assert.equal(fake.split('.').length, 2);
  process.env.RBI_REAL_TOKEN_IN_ENGINE = '1';
  try {
    assert.equal(standin.standIn('opaque-real-token', {}, { salt: 's' }), 'opaque-real-token');
  } finally {
    if (saved === undefined) delete process.env.RBI_REAL_TOKEN_IN_ENGINE; else process.env.RBI_REAL_TOKEN_IN_ENGINE = saved;
  }
});
