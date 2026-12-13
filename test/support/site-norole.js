'use strict';
// 测试用的站点配置的第二种（support/site.js 看着比）：源站登录结果里其实有角色，这里不交给边缘——登录结果里的 user 没有 role。
// 页面上却按角色画导航（页面脚本读本地存储里的 acme-role）：storage 照源站说的角色预置它，只是不让边缘拿它当角色。
// “用导航当角色”的用例（e2e/universal-role-fingerprint.test.js）用它：名字都是中性的。
const roles = new Map(); // 用户名 → 源站说的角色。只给 storage 预置本地存储用
module.exports = {
  origin: 'http://127.0.0.1:1/',
  loginPath: '/login',
  homePath: '/projects',
  loginRequest: (username, password) => ({ method: 'POST', path: '/auth/login', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) }),
  loginResult: (status, json) => (status === 200 && json && typeof json.token === 'string' && json.token
    ? (roles.set(String(json.username || ''), String(json.role || '')), { token: json.token, user: { username: String(json.username || ''), display_name: String(json.display_name || '') } })
    : { status, msg: json && typeof json.detail === 'string' ? String(json.detail) : '' }),
  storage: (s) => ({ 'acme-token': s.fake, 'acme-username': s.user.username, 'acme-display-name': s.user.display_name, 'acme-role': roles.get(s.user.username) || '' }),
  held: ['/settings', '/dashboard'],
  shellRules: ['GET /auth/me'],
  viewport: { w: 1400, h: 900 },
  locale: { lang: 'zh-CN', tz: 'Asia/Shanghai' },
};
