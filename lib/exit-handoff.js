'use strict';
// v0.152 登录态交接：退出到直连时把登录状态交给访客自己的浏览器。
// 登录在隔离浏览器里做（登录页、输账号密码、提交表单都在隔离里），登录状态（Cookie、本地存储）也在那里。页面要去“登录后的路径”
//（退出清单）时，引擎把这时会发给目标地址的 Cookie（和这个源站的本地存储）登记成一张一次性票据，请访客自己的浏览器打开
// “现在的路径 + ?__rbi_handoff=<票据>”；这个请求照常经站点自己的代理回到网关，网关在应答里把 Cookie 种到访客的浏览器上，再跳到
// 目标地址——访客落地时就是已登录状态，之后全是直连。
// 这里只管票据与应答的拼装，不碰浏览器：
//   createHandoff()             票据登记处：issue 登记、redeem 兑换（只能兑一次，且只给登记时的那个站点和访客）、过期的自动清
//   handoffQuery(path, ticket)  访客要打开的地址：现在的路径加一个查询参数
//   setCookieHeader(cookie, o)  一条 Cookie 的 Set-Cookie（按访客进来的主机名重定作用域）
//   handoffPage(payload)        带本地存储时先落一个同源页面把它们写进去，再跳转（跳转不靠脚本）
const crypto = require('node:crypto');

const PARAM = '__rbi_handoff';
const TICKET = /^[a-f0-9]{48}$/;
const NAME_OK = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BAD = /[\x00-\x20\x7f;,\\"]/;

function createHandoff(opts = {}) {
  const ttlMs = Number.isInteger(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : 60000;
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 4096;
  const randomBytes = opts.randomBytes || ((n) => crypto.randomBytes(n));
  const now = opts.now || Date.now;
  const tickets = new Map(); // 票据 -> { dest, cookies, storage, originHost, bound, expiresAt }，按登记的先后
  return {
    // 登记一张票据。dest 是登录后要去的地址（以单个 / 开头的路径）；cookies 是这时会发给它的 Cookie；storage 是源站的本地存储（字符串对）；
    // bound 是这个会话的站点和访客（代理注入的 x-rbi-origin、x-rbi-visitor）。票据会出现在地址栏和访问日志里，
    // 只认 bound 是为了让看到它的别人（别的访客、别的站点）兑不走这份登录状态
    issue(dest, cookies, storage, originHost, bound) {
      for (const [k, v] of tickets) { if (v.expiresAt > now()) break; tickets.delete(k); } // 过期的清掉
      while (tickets.size >= max) tickets.delete(tickets.keys().next().value); // 太多了丢最早的
      const t = randomBytes(24).toString('hex');
      tickets.set(t, { dest: String(dest), cookies: Array.isArray(cookies) ? cookies : [], storage: storage && typeof storage === 'object' ? storage : {}, originHost: String(originHost || ''), bound: boundOf(bound), expiresAt: now() + ttlMs });
      return t;
    },
    // 兑换：只有登记过、没兑过、没过期、站点和访客都与登记时相同的才算；兑过即作废。对不上的不作废，原访客还能兑
    redeem(t, bound) {
      if (typeof t !== 'string' || !TICKET.test(t)) return null;
      const p = tickets.get(t);
      if (!p) return null;
      const b = boundOf(bound);
      if (b.origin !== p.bound.origin || b.visitor !== p.bound.visitor) return null;
      tickets.delete(t);
      return p.expiresAt > now() ? p : null;
    },
    size() { return tickets.size; },
  };
}

// 站点和访客：取自代理注入的受信头，缺了就是空串（空串只和空串相等）
function boundOf(b) {
  return { origin: String((b && b.origin) || ''), visitor: String((b && b.visitor) || '') };
}
// 一个请求带的站点和访客（代理注入的 x-rbi-origin、x-rbi-visitor）
function boundOfRequest(req) {
  const h = (req && req.headers) || {};
  return boundOf({ origin: h['x-rbi-origin'], visitor: h['x-rbi-visitor'] });
}

// 访客要打开的地址：就在访客现在的路径上（这个路径照常经站点自己的代理回到网关），加一个查询参数。# 后面的不带
function handoffQuery(pathWithQuery, ticket) {
  const pq = String(pathWithQuery || '/');
  const before = pq.split('#')[0];
  return before + (before.includes('?') ? '&' : '?') + PARAM + '=' + ticket;
}
// 一个请求地址里带的票据；没有这个参数返回 null
function handoffTicketOf(url) {
  try { return new URL(String(url), 'http://x').searchParams.get(PARAM); } catch (e) { return null; }
}

// 一条 Cookie 的 Set-Cookie。Playwright 给的 domain：带前导点的是域 Cookie，不带的是只属于一台主机的。
// 隔离浏览器可能是按内部源站的主机名访问站点的，这时 Cookie 的主机名是源站的；访客是从站点自己的主机名进来的（o.host）。
//   只属于一台主机、而这台主机就是源站的主机名，或就是访客这边的主机名 → 不写 Domain（属于访客正在说话的这台主机）
//   域 Cookie，或者主机名是访客这边主机名本身或它的上级域 → 照原样写 Domain（对这个主机名是合法的）
//   其余（别的站点的 Cookie）→ null，不给
// 名字与取值里不能有控制字符和分隔符；已经过期的、认不出的路径不给。访客是 https 进来的一律加 Secure（o.secure）
function setCookieHeader(c, o = {}) {
  if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !NAME_OK.test(c.name) || typeof c.value !== 'string' || BAD.test(c.value)) return null;
  let host = '';
  try { if (o.host) host = new URL('http://' + String(o.host)).hostname.toLowerCase(); } catch (e) { host = ''; }
  const d = String(c.domain || '').toLowerCase();
  const dotted = d.startsWith('.');
  const dom = dotted ? d.slice(1) : d;
  // 不写 Domain（属于访客正在说话的这台主机）：只属于一台主机的 Cookie，而这台主机是访客这边的，或是源站的（隔离浏览器按源站的主机名访问时）
  // 照原样写 Domain：域 Cookie，且这台主机就是访客这边主机名的上级域（或就是它）。访客那边的主机名不知道时域 Cookie 照原样给，由浏览器判断；
  // 只属于别的主机的 Cookie 不提升成域 Cookie——不给
  let domain = null;
  if (!dotted && ((host && dom === host) || (dom && dom === String(o.originHost || '').toLowerCase()))) domain = null;
  else if (dotted && (!host || host === dom || host.endsWith('.' + dom))) domain = dom;
  else return null;
  const path = typeof c.path === 'string' && c.path.startsWith('/') && !BAD.test(c.path) ? c.path : '/';
  const nowSec = (o.now || Date.now()) / 1000;
  let maxAge = -1;
  if (Number.isFinite(c.expires) && c.expires > 0) { maxAge = Math.floor(c.expires - nowSec); if (maxAge <= 0) return null; }
  const site = /^(strict|lax|none)$/i.test(String(c.sameSite || '')) ? String(c.sameSite).toLowerCase() : '';
  let h = c.name + '=' + c.value + '; Path=' + path;
  if (domain) h += '; Domain=' + domain;
  if (maxAge > 0) h += '; Max-Age=' + maxAge;
  if (c.httpOnly === true) h += '; HttpOnly';
  if (c.secure === true || o.secure === true || site === 'none') h += '; Secure'; // SameSite=None 的浏览器只认带 Secure 的
  if (site) h += '; SameSite=' + site[0].toUpperCase() + site.slice(1);
  return h;
}

// 目标地址必须是本站上的路径：以单个 / 开头（// 开头的是“协议相对地址”，会把访客带到别的主机去）
function safeDest(dest) {
  const d = String(dest || '');
  return /^\/(?![\/\\])/.test(d) && !/[\x00-\x20\\]/.test(d) ? d : null;
}

// 带本地存储时的应答页面：同源、不缓存、不发 Referer。脚本把本地存储写进去；跳转不靠脚本——排在脚本后面的 meta refresh：
// 宿主的代理若给页面加了不让内联脚本的内容安全策略、或访客关了脚本，页面照样走到目标地址（只是本地存储没带过去）。
// 跳转只有这一处：目标地址不会被请求两次。数据以 JSON 嵌在 script 里：< 与两个行分隔符转义，页面里的字符串结束不了这个 script；
// 目标地址在属性里按 HTML 转义（& 和引号），浏览器取出来还是原来的地址
function handoffPage(payload) {
  const dest = safeDest(payload && payload.dest);
  if (!dest) throw new TypeError('dest must be a path on this site');
  const data = JSON.stringify({ s: payload.storage || {} }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex"><title></title>'
    + '<script>(function(){var x=' + data + ';try{var s=window.localStorage;Object.keys(x.s).forEach(function(k){s.setItem(k,x.s[k]);});}catch(e){}})();</script>'
    + '<meta http-equiv="refresh" content="0;url=' + dest.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '"></head><body></body></html>';
}

module.exports = { createHandoff, boundOfRequest, handoffQuery, handoffTicketOf, setCookieHeader, handoffPage, safeDest, PARAM, TICKET };
