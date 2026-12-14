'use strict';
// 替身令牌：结构保真。
//
// 真令牌只在边缘。引擎页面里要放一份“像真令牌”的东西：页面自己的脚本会解 JWT 读
// role / permissions / scope 再决定画什么菜单。原来给的是一串随机字符，这类页面在
// 引擎里就会画成“没有权限”。这里按真令牌的结构克隆一份：
//   - 角色、权限、范围、过期时间、签发者这类 claim 原样保留（这个角色本来就能看到）；
//   - 身份类 claim（sub / uid / email / name …）按会话换成稳定的假名，不把真身份写进页面；
//   - 不透明令牌克隆不了：要么按开关放真令牌（RBI_REAL_TOKEN_IN_ENGINE=1），要么退回随机串。
//
// 只做解码与重编码，不验签、不签名：页面端只解码的站点能用；页面端要验签的站点，
// 只能用真令牌模式（见 docs/EDGE.md）。
const crypto = require('crypto');

// 身份类 claim：值换成假名
const ID_KEYS = new Set([
  'sub', 'uid', 'user', 'userid', 'user_id', 'id', 'email', 'mail', 'name', 'username',
  'preferred_username', 'display_name', 'displayname', 'nickname', 'phone', 'mobile',
  'avatar', 'picture', 'given_name', 'family_name', 'real_name', 'realname',
]);

// 角色/权限类 claim：原样保留
const KEEP_KEYS = new Set([
  'role', 'roles', 'permission', 'permissions', 'scope', 'scopes', 'authority', 'authorities',
  'exp', 'iat', 'nbf', 'iss', 'aud', 'azp', 'typ', 'jti', 'tenant', 'tenant_id', 'org', 'org_id',
]);

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function isJwt(token) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  try {
    const head = JSON.parse(unb64u(parts[0]).toString('utf8'));
    const body = JSON.parse(unb64u(parts[1]).toString('utf8'));
    return !!head && typeof head === 'object' && !!body && typeof body === 'object';
  } catch (e) { return false; }
}

function pseudo(value, salt) {
  return 'p' + crypto.createHmac('sha256', String(salt || '')).update(String(value)).digest('hex').slice(0, 12);
}

// 深拷贝一份 payload，把身份类字段换成假名；角色/权限类不动
function anonymize(value, salt, key, depth) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => anonymize(v, salt, key, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = anonymize(v, salt, k, depth + 1);
    return out;
  }
  if (typeof value === 'string' && key && ID_KEYS.has(String(key).toLowerCase()) && value) return pseudo(value, salt);
  return value;
}

function decode(token) {
  const parts = String(token).split('.');
  const head = JSON.parse(unb64u(parts[0]).toString('utf8'));
  const body = JSON.parse(unb64u(parts[1]).toString('utf8'));
  return { head, body, sig: parts[2] || '' };
}

function claimsOf(token) {
  if (!isJwt(token)) return {};
  try {
    const { body } = decode(token);
    return anonymize(body, 'claims', '', 0);
  } catch (e) { return {}; }
}

// 从真令牌里取角色：role 字符串、roles 数组的第一项、或者 scope 的第一个词
function roleOf(token) {
  if (!isJwt(token)) return '';
  try {
    const { body } = decode(token);
    if (typeof body.role === 'string' && body.role) return body.role;
    if (Array.isArray(body.roles) && typeof body.roles[0] === 'string') return body.roles[0];
    if (typeof body.scope === 'string' && body.scope) return body.scope.split(/\s+/)[0];
    return '';
  } catch (e) { return ''; }
}

function randomFake() {
  const hex = (n) => { let s = ''; while (s.length < n) s += crypto.randomBytes(24).toString('hex'); return s.slice(0, n); };
  return hex(26) + '.' + hex(71);
}

// 页面里放的那一份。salt 用会话自己的东西（owner/username），同一个会话里假名稳定。
function standIn(realToken, user, opts) {
  const o = opts || {};
  if (isJwt(realToken)) {
    try {
      const { head, body, sig } = decode(realToken);
      const cloned = anonymize(body, o.salt || '', '', 0);
      if (typeof cloned.exp !== 'number') cloned.exp = Math.floor(Date.now() / 1000) + 3600;
      if (typeof cloned.iat !== 'number') cloned.iat = Math.floor(Date.now() / 1000);
      cloned.jti = crypto.randomBytes(12).toString('hex');
      return b64u(Buffer.from(JSON.stringify(head))) + '.' + b64u(Buffer.from(JSON.stringify(cloned))) + '.' + sig;
    } catch (e) { /* 解不开就按不透明令牌走 */ }
  }
  if (process.env.RBI_REAL_TOKEN_IN_ENGINE === '1' && realToken) return String(realToken);
  return randomFake();
}

module.exports = { standIn, claimsOf, roleOf, isJwt, randomFake, pseudo, ID_KEYS, KEEP_KEYS };
