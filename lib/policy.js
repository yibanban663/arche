'use strict';

const ASSET_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|css|woff2?|ttf|otf|eot|mp4|webm)$/i;

function assetUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (url.origin !== base.origin || url.username || url.password || !ASSET_RE.test(url.pathname)) return null;
    return url;
  } catch { return null; }
}

// v0.137 资产响应类型与扩展名对账（引擎配置 assetStrictTypes）：图片就得是 image/*、.svg 得是 image/svg+xml、
// .css 得是 text/css——挂在资产样式路径后面的脚本（PATH_INFO、/x.php/a.png）不能以 text/plain 或不带类型蒙混过关。
// 字体常以 application/octet-stream 或不带类型下发，只有字体允许；其余资产没有这样下发的
const ASSET_TYPES = [
  [/\.(png|jpe?g|gif|webp|avif|ico|bmp)$/i, /^image\//],
  [/\.svg$/i, /^image\/svg\+xml$/],
  [/\.css$/i, /^text\/css$/],
  [/\.(woff2?|ttf|otf|eot)$/i, /^(font\/|application\/(x-)?font-|application\/vnd\.ms-fontobject$|application\/octet-stream$|$)/],
  [/\.(mp4|webm)$/i, /^(video|audio)\//],
];
function assetTypeAllowed(pathname, contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const rule = ASSET_TYPES.find(([ext]) => ext.test(pathname));
  return Boolean(rule && rule[1].test(type));
}
// ';'（矩阵参数，/x.php;.css）及其编码形态能让脚本冒充资产
const assetPathTrick = (pathname) => /;|%3b/i.test(pathname);

function selectOrigin(header, fallback, allowed) {
  if (!header) return fallback;
  const url = new URL(String(header));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !allowed.includes(url.origin)) {
    throw new Error('origin not allowed');
  }
  return url.origin + '/';
}

// v0.38 请求白名单策略对象：真实站点资源普遍走独立 CDN 域（bdstatic/hdslb/
// githubusercontent…），逐子域枚举不可行。条目支持协议钉死的后缀通配：
//   https://www.baidu.com     精确 origin
//   https://*.bdstatic.com    任意子域 + 裸域，同协议、无端口（label 边界安全：
//                             xbdstatic.com 不匹配 .bdstatic.com）
// WAF 红线：通配基座必须是注册域——公共后缀（com/cn/co.uk…）或单 label 一律
// 拒绝（*.com 等于放行全网）；拒绝降级为精确条目处理（永不放宽）。
// 传入 Set 时按旧语义仅精确匹配（内部单点调用兼容）
const PUBLIC_SUFFIX = new Set([
  'com', 'net', 'org', 'gov', 'edu', 'mil', 'int', 'io', 'co', 'info', 'biz', 'me', 'tv', 'cc', 'xyz', 'top', 'cn', 'jp', 'uk', 'ru', 'de', 'fr', 'kr', 'us', 'in', 'au', 'ca', 'br', 'it', 'nl', 'se', 'ch', 'tw', 'hk', 'sg', 'vn', 'th', 'id', 'ph', 'my', 'tr', 'ar', 'mx', 'es', 'pt', 'pl', 'ua', 'ir', 'sa', 'ae', 'eg', 'za', 'ng', 'ke',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'co.jp', 'ne.jp', 'or.jp', 'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'com.hk', 'com.tw', 'com.sg', 'com.my', 'co.in', 'co.kr', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.ru', 'org.ru', 'net.ru', 'gov.ru',
]);
function wildcardBaseOk(d) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(d)) return false; // ≥2 labels、合法字符
  const labels = d.split('.');
  const twoLabelTld = labels.slice(-2).join('.');
  if (PUBLIC_SUFFIX.has(d)) return false;            // *.com / *.co.uk
  if (PUBLIC_SUFFIX.has(twoLabelTld) && labels.length <= 2) return false; // *.uk 类
  return true;
}
function createRequestPolicy(entries) {
  const exact = new Set();
  const suffix = new Map(); // protocol -> Set<registrable domain>
  const rejected = [];
  for (const entry of entries || []) {
    const v = String(entry).trim().replace(/\/+$/, '');
    const m = /^https?:\/\/\*\.(.+)$/i.exec(v);
    if (m) {
      const base = m[1].toLowerCase();
      if (!wildcardBaseOk(base)) { rejected.push(v); continue; }
      const proto = v.slice(0, v.indexOf('*')).toLowerCase().replace('//', ''); // 'https:' / 'http:'
      if (!suffix.has(proto)) suffix.set(proto, new Set());
      suffix.get(proto).add(base);
    } else if (v) {
      // 带 * 却不成形的条目（如 https://*evil）一律拒绝：精确入库虽在实践中
      // 难以命中（* 主机不可解析），WAF 语义上错误配置就该显式失败而非惰性
      if (v.includes('*')) { rejected.push(v); continue; }
      exact.add(v);
    }
  }
  return { exact, suffix, rejected };
}

// v0.135 同站放行（默认关闭）：真实站点的入口跳转很普遍——匿名访客流程（weibo.com → passport.weibo.com）、
// 裸域转 www、http 转 https。v0.134 及之前跳出会话源站的主文档一律按白名单外导航 abort，页面停在
// about:blank，镜像整页空白（weibo 实测 27 次全拦）；站点的静态域/接口域同理（*.amap.com 的脚本被拦，
// 高德实测只剩 57 个节点）。开关开启后放行两类：① 「主框架 + 服务端跳转链 + 链首在白名单内 + 每一跳与
// 入口同一注册域」；② 发往同站子域的子资源/接口。访客点链接/输地址/表单提交发起的导航不在跳转链里，
// 子框架导航也不在第 ② 类里，仍按原白名单。请求白名单是 WAF 红线——由宿主显式开启，库层缺省不开
// 注册域 = 公共后缀 + 一个标签（weibo.com / passport.weibo.com → weibo.com）。算不出的主机一律 null：
// 未知后缀、IP、单标签主机名，以及泛解析服务（nip.io / sslip.io 的主机名里带 IP 字面量——按同站放行
// 等于放行任意私有地址）
function registrableHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => /^[a-z0-9-]+$/.test(l))) return null;
  const two = labels.slice(-2).join('.');
  const suffix = PUBLIC_SUFFIX.has(two) ? two : PUBLIC_SUFFIX.has(labels[labels.length - 1]) ? labels[labels.length - 1] : null;
  if (!suffix) return null;
  const n = suffix.split('.').length;
  if (labels.length <= n) return null;
  // 注册域左侧的标签里出现 IP 字面量（如 192-0-2-10.nip.io / a.192-0-2-10.nip.io）→ 不算注册域
  if (labels.slice(0, -n - 1).some((l) => /^(\d{1,3}(-\d{1,3}){3}|\d{1,3})$/.test(l))) return null;
  return labels.slice(-(n + 1)).join('.');
}

// 跳转目标是否与入口同站：同一注册域，且目标端口为空或与入口相同——同站不同端口的服务不算同一站点。
// 算不出注册域时（IP / 单标签主机名）只认同一主机且端口不变：仅 http 转 https 这类
function sameSiteTarget(target, start) {
  try {
    const a = new URL(target), b = new URL(start);
    if (!['http:', 'https:'].includes(a.protocol) || a.username || a.password) return false;
    const ra = registrableHost(a.hostname), rb = registrableHost(b.hostname);
    if (ra ? ra !== rb : a.hostname !== b.hostname) return false;
    return ra ? (!a.port || a.port === b.port) : a.port === b.port;
  } catch (e) { return false; }
}

// 同站跳转判定器：每个入口（会话/热页）一个。redirectChain 是服务端跳转链（不含被判定请求本身），
// 链首必须已在会话白名单内、其后每一跳都与入口同站才放行。放行的落地源记进 landedOrigins——
// 落地页自己的脚本/接口要从这个源加载，调用方把它并入会话白名单
function createSameSiteRedirectRule(startUrl, { enabled = true } = {}) {
  const landed = new Set();
  let start;
  try { start = new URL(startUrl).href; } catch (e) { enabled = false; }
  return {
    landedOrigins: landed,
    allows(request, startAllowed) {
      if (!enabled || typeof request.redirectChain !== 'function') return false;
      try {
        const chain = request.redirectChain();
        if (!chain.length || !startAllowed(chain[0].url())) return false;
        for (const hop of chain.slice(1)) if (!sameSiteTarget(hop.url(), start)) return false;
        return sameSiteTarget(request.url(), start);
      } catch (e) { return false; }
    },
    land(href) { try { landed.add(new URL(href).origin); } catch (e) {} },
  };
}

// 服务端浏览器请求白名单：HTTP(S) 只放行列入 origins 的源（无 URL 凭据），
// data/blob/about 为页内资源；其余 scheme 一律拒绝
function requestAllowed(value, origins) {
  try {
    const url = new URL(value);
    if (['data:', 'blob:', 'about:'].includes(url.protocol)) return true;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
    if (origins instanceof Set) return origins.has(url.origin);
    const exact = origins && origins.exact;
    if (exact && exact.has(url.origin)) return true;
    const suffix = origins && origins.suffix;
    if (suffix && suffix.size) {
      const set = suffix.get(url.protocol);
      if (set && !url.port) {
        const host = url.hostname.toLowerCase();
        for (const d of set) {
          if (host === d || host.endsWith('.' + d)) return true;
        }
      }
    }
    return false;
  } catch { return false; }
}

module.exports = { assetUrl, assetTypeAllowed, assetPathTrick, selectOrigin, createRequestPolicy, requestAllowed, registrableHost, sameSiteTarget, createSameSiteRedirectRule };
