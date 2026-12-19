'use strict';
// 边缘内存 Cookie 罐：用于协议级代理登录（Cookie 会话 / 表单登录 / SSO 回调），
// 源站的 Set-Cookie 全部截留在边缘内存，访客浏览器只拿到边缘自己的 HttpOnly rbi_sid。

function parseSetCookies(rawList, jar) {
  const map = jar instanceof Map ? jar : new Map();
  if (!Array.isArray(rawList)) return map;
  for (const raw of rawList) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const parts = raw.split(';');
    const first = parts[0] || '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!name || /[\r\n\s;]/.test(name)) continue;
    let expired = false;
    for (let i = 1; i < parts.length; i++) {
      const attr = parts[i].trim();
      const m = /^max-age\s*=\s*(-?\d+)$/i.exec(attr);
      if (m && Number(m[1]) <= 0) expired = true;
      const e = /^expires\s*=\s*(.+)$/i.exec(attr);
      if (e) {
        const ts = Date.parse(e[1]);
        if (Number.isFinite(ts) && ts <= Date.now()) expired = true;
      }
    }
    if (expired) map.delete(name);
    else map.set(name, val);
  }
  return map;
}

function cookieHeader(jar) {
  if (!(jar instanceof Map) || jar.size === 0) return '';
  const out = [];
  for (const [k, v] of jar.entries()) out.push(k + '=' + v);
  return out.join('; ');
}

module.exports = { parseSetCookies, cookieHeader };
