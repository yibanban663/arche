'use strict';
// 测试用的合成站点（test/support/origin.js 照它的约定来）：名字都是中性的。
module.exports = {
  origin: 'http://127.0.0.1:1/', // 会被环境变量 RBI_ORIGIN 换成这一次起的那个合成源站
  loginPath: '/login',
  homePath: '/projects',
  loginRequest: (username, password) => ({ method: 'POST', path: '/auth/login', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) }),
  loginResult: (status, json) => (status === 200 && json && typeof json.token === 'string' && json.token
    ? { token: json.token, user: { username: String(json.username || ''), display_name: String(json.display_name || ''), role: String(json.role || '') } }
    : { status, msg: json && typeof json.detail === 'string' ? String(json.detail) : '' }),
  storage: (s) => ({ 'acme-token': s.fake, 'acme-username': s.user.username, 'acme-display-name': s.user.display_name, 'acme-role': s.user.role }),
  held: ['/settings', '/dashboard'], // 两页空壳：预收的起点里多了它们，带操作打开时不重放
  shellRules: ['GET /auth/me'], // 空壳页面只放行“当前用户”这一个接口
  ...(process.env.SITE_IDS ? { ids: process.env.SITE_IDS.split('|') } : {}), // 编号的写法：startStack({ siteIds: '写法|写法' }) 点名了才有这一项（缺省没有）
  viewport: { w: 1400, h: 900 },
  locale: { lang: 'zh-CN', tz: 'Asia/Shanghai' },
};
