'use strict';
// 站点配置的例子。换一个站点就照这样写一个模块，启动边缘时 RBI_SITE 指向它：
//   RBI_SITE=/path/to/site.js node edge/edge.js
// 这里只有地址、登录、登录结果里怎么取出角色、空壳路径这几样，不写凭证。站点自己的名字、路径、字段名只出现在这个文件里：
// 边缘入口和 lib/ 里搜不到它们。
// 不带这个模块也能起（RBI_ZEROCONF=1，只给 RBI_ORIGIN）：这时登不了，其余按缺省，见 docs/EDGE.md“只给回源地址”。
//   origin        源站地址。环境变量 RBI_ORIGIN 给了就用它（验收时把边缘指向另一层用）
//   loginPath     没登录的人去的那一页
//   homePath      登录之后落地的第一页：每个角色都给
//   loginRequest  替访客向源站换令牌的请求。方法、路径、头、请求体照源站自己的来
//   loginResult   从源站的答复里取出 { token, user: { username, display_name, role } }；没换到就回 { status, msg }
//   storage       引擎页面里预置的本地存储（页面脚本一开始就读它）。s.fake 是替身令牌（随机字符串，形态照真令牌），
//                 s.user 是登录结果里的那几样：这里只放界面要显示的非凭证信息。源站页面认哪些键名，这里就写哪些
//   held          只留空壳的页面：照常渲染，但页面自己的数据接口一个都不转
//   shellRules    空壳页面、登录页也放行的接口（“方法 + 路径形态”）：外壳（导航、当前用户、站点信息）要用的
//   ids           这个站点的编号长什么样，几条正则（或正则的写法），可给可不给。清单、样子都按路径形态记，编号那一段记成 *；
//                 通用的认法只认纯数字、长的十六进制或 UUID、字母_数字。站点的编号是别的写法（大小写混着的 8 位字母这一种）就在这里点名，
//                 不点名的话带编号的页打不开、带编号的请求被拒（页面收到 403，多半显示成“没有权限”）。写法要收紧到只剩编号：
//                 把普通的词也点成编号，带编号的那几条规则就管到别的接口上
//   viewport      引擎页面的视口（像素）
//   locale        引擎页面的语言和时区：页面脚本按它排版、读本地时间。tzOffsetMin 是时区偏移（分钟），不给就按 tz 算
module.exports = {
  origin: 'https://example.test/',
  loginPath: '/login',
  homePath: '/home',
  loginRequest: (username, password) => ({ method: 'POST', path: '/api/session', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) }),
  loginResult: (status, json) => (status === 200 && json && typeof json.token === 'string' && json.token
    ? { token: json.token, user: { username: String(json.username || ''), display_name: String(json.display_name || ''), role: String(json.role || '') } }
    : { status, msg: json && typeof json.message === 'string' ? String(json.message) : '' }),
  storage: (s) => ({ 'acme-token': s.fake, 'acme-username': s.user.username, 'acme-display-name': s.user.display_name, 'acme-role': s.user.role }),
  held: ['/settings'],
  shellRules: ['GET /api/me', 'GET /api/site'],
  ids: [], // 例：编号是“小写字母开头、8 位、里面有大写”的写法： ids: ['^(?=[a-z])(?=.*[A-Z])[A-Za-z]{8}$']
  viewport: { w: 1400, h: 900 },
  locale: { lang: 'en-US', tz: 'UTC' },
};
