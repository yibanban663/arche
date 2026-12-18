'use strict';
// 发出去之前的净化（引擎仓库 docs/twelve-hours.md 第 6 条）。按人收的整页、样子填好的页，都先解析成树，去掉不该出去的，再写回。
// 访客的浏览器本来就有一份 CSP 挡着这些；这里再把它们从文档里拿掉，不靠 CSP 兜底。
//   元素不留：script、noscript、template、iframe、frame、frameset、object、embed、applet、base、link、meta
//   属性不留：事件属性、srcdoc；取值是 javascript: 一类协议的；外站的资源地址（带协议、带主机名的，和引擎改写成的 /m/o/…、/m/x/…；源站自己的绝对地址改成只有路径的写法）。
//     srcset 里只留站内的那几格；data: 的图片留给 src、srcset、poster
//   内嵌图形（svg）整个留着：指到页里（#编号）、指到站内文件（/m/…#编号）的照留；动画元素改的是事件属性的不留
//   样式（style 属性、<style>、样式段）里：外站的 url( )、@import、expression( ) 一类不留
//   文字：写回时照 HTML 转义；标签之间文字里的源站地址由调用方给的 scrub 换掉（属性值不换）
// 只做纯计算。解析不了的抛错（reason = clean）：这一页不给。
const html = require('./html');

const DROP_EL = new Set(['script', 'noscript', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'link', 'meta', 'portal', 'fencedframe']);
const URL_ATTR = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'xlink:href', 'background', 'cite', 'longdesc', 'ping', 'dynsrc', 'lowsrc', 'classid', 'codebase', 'archive', 'manifest', 'usemap']);
const IMAGE_ATTR = new Set(['src', 'srcset', 'poster']);
const PAINT_ATTR = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker', 'marker-start', 'marker-mid', 'marker-end', 'cursor']); // SVG 里能指到别的文档的几个：取值里的地址按样式里的规矩来
const ANIMATE = new Set(['animate', 'set', 'animatemotion', 'animatetransform']); // SVG 的动画元素：能把别的属性改成一个地址
const SCRIPT_SCHEME = /^(?:javascript|vbscript|livescript|mocha|jscript|ecmascript):/i;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const IMAGE_DATA = /^data:image\//i; // 图片上下文里浏览器不跑脚本
const SEG = '/*__xy_css_segment_v76__*/'; // 引擎把样式分段用的记号

// 浏览器读地址之前做的整理：去掉制表、换行，去掉头尾的空白和控制字符
const norm = (u) => String(u == null ? '' : u).replace(/[\t\n\r\f]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
// 源站自己的地址（协议加主机加端口，不带尾部的斜杠）。源站页里写成这种带主机名的绝对地址的，改成只有路径的写法：访客那边只认边缘的地址
let ORIGIN = '';
let PROTO = false; // 协议相对的地址（//host/…）里源站自己的那一些也认（setProto；缺省关：照旧当外站地址不留）
function setOrigin(o) { ORIGIN = String(o || '').replace(/\/+$/, '').toLowerCase(); }
function setProto(on) { PROTO = on === true; }
// 一个地址留不留、留成什么。留的只有：路径、查询、锚点（/ 开头但不是 //，或者相对的），没有协议、没有主机名。
// 引擎把外站的资源改写成 /m/o/…、/m/x/…：边缘不给这两种，所以也不算站内的。不留返回 null
function rebase(u) {
  let s = norm(u);
  if (ORIGIN && s.toLowerCase().startsWith(ORIGIN)) {
    const rest = s.slice(ORIGIN.length);
    if (!rest || rest[0] === '/' || rest[0] === '?' || rest[0] === '#') s = rest || '/';
  }
  if (PROTO && ORIGIN && s.startsWith('//')) { // 没有协议的地址里源站自己的那一些：比主机那一段
    const hp = ORIGIN.replace(/^https?:/, '');
    if (hp && s.toLowerCase().startsWith(hp)) {
      const rest2 = s.slice(hp.length);
      if (!rest2 || rest2[0] === '/' || rest2[0] === '?' || rest2[0] === '#') s = rest2 || '/';
    }
  }
  if (!s || s.startsWith('//') || s.includes('\\')) return null;
  if (s.startsWith('/')) return /^\/m\/[ox]\//i.test(s) ? null : s;
  return ANY_SCHEME.test(s) ? null : s;
}
const inSite = (u) => rebase(u) !== null;
// 图片的位置（src、srcset、poster）还多留一种：data: 的图片。不留返回 null
const keptUrl = (u) => { const r = rebase(u); return r !== null ? r : IMAGE_DATA.test(norm(u)) ? String(u) : null; };
// 样式里的转义（\68 ttps: 这种写法就是 https:）：判地址之前先还原
const cssUnescape = (s) => String(s || '').replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?/g, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return ''; } }).replace(/\\(.)/g, '$1');
const URL_IN_CSS = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|((?:[^'")\s\\]|\\[0-9a-fA-F]{1,6}[ \t\n\r\f]?|\\.)+))\s*\)/gi; // 不带引号的地址里可以有转义（\68 ttps: 就是 https:）

// 一整段样式（<style> 里的、引擎给的样式段）
function cssText(css, count) {
  let out = String(css || '').replace(/\/\*[\s\S]*?\*\//g, ''); // 注释不要：里面的地址不算，也免得注释把后面的规则藏起来
  out = out.replace(/@import[^;{}]*(?:;|(?=[}]))/gi, () => (count.css++, '')); // 样式都由边缘给，不从别的地址再拉
  const kept = [];
  out = out.replace(URL_IN_CSS, (m, q1, q2, bare) => {
    const u = q1 !== undefined ? q1 : q2 !== undefined ? q2 : bare;
    const raw = cssUnescape(u).trim();
    let keep = null;
    if (!raw || IMAGE_DATA.test(norm(raw))) keep = m; // 数据地址的图片（里面可以带着 xmlns='http://www.w3.org/2000/svg'，那不是取资源）、空地址：原样
    else { const r = rebase(raw); if (r !== null) keep = r === raw ? m : 'url("' + r.replace(/["\\\n\r\f]/g, '') + '")'; } // 源站自己的绝对地址改成站内的写法
    if (keep !== null) { kept.push(keep); return '\u0001' + (kept.length - 1) + '\u0001'; } // 先摘出来：下面扫外站地址时不碰它里面
    count.css++;
    return 'none';
  });
  out = out.replace(/(?:https?:)?\/\/[^\s'"()\[\]{}<>\\,;]+/g, () => (count.css++, 'none')); // 不带 url( ) 直接写字符串的地址（字体的 src 一类）
  out = out.replace(/expression\s*\(/gi, () => (count.css++, 'x-'));
  out = out.replace(/(^|[;{}\s])((?:-ms-)?behaviou?r|-moz-binding)\s*:/gi, (m, pre) => { count.css++; return pre + 'x-'; }); // 只拿这两个属性本身（scroll-behavior 一类不是它）
  out = out.replace(/</g, '\\3c '); // 样式里不留下尖括号：文档里就不会出现脚本标签的字样（留下的 url( ) 里面是地址，不动）
  return out.replace(/\u0001(\d+)\u0001/g, (m, i) => kept[+i]);
}
// 按分号拆开，括号、引号里面的分号不算
function splitDecls(text) {
  const out = [];
  let depth = 0, quote = null, cur = '';
  for (const ch of String(text || '')) {
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}
// style 属性里的一条条声明（里面的地址、expression( ) 一类按整段样式的规矩来）
function decls(text, count) {
  const out = [];
  for (const part of splitDecls(text)) {
    const s = part.trim();
    if (!s) continue;
    const ci = s.indexOf(':');
    const prop = (ci < 0 ? '' : s.slice(0, ci)).replace(/[^a-z-]/gi, '').toLowerCase();
    if (ci >= 0 && /^(?:behavior|-moz-binding|-ms-behavior)$/.test(prop)) { count.css++; continue; }
    out.push(cssText(s, count));
  }
  return out.join('; ');
}
// srcset：几格候选，逗号分开。只留站内的（和 data: 的图片）；一格都不剩，这个属性不留
function srcset(text, count) {
  const out = [];
  const re = /(\S+)(\s+[0-9.]+[wxh])?(?:\s*,\s*|\s*$)/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const u = keptUrl(m[1]);
    if (u !== null) out.push(u + (m[2] || ''));
    else count.url++;
  }
  return out.length ? out.join(', ') : null;
}
// 一个属性留不留、留成什么。不留返回 undefined
function keepAttr(tag, name, value, count) {
  if (value === undefined || value === null) return ''; // 没有值的属性（disabled 一类）
  const low = String(name).toLowerCase(), el = String(tag).toLowerCase();
  if (/^on/i.test(name)) { count.event++; return undefined; } // 事件属性
  if (low === 'srcdoc') { count.el.iframe = (count.el.iframe || 0) + 1; return undefined; }
  const flat = String(value).replace(/[\t\n\r\f]/g, '').replace(/^[\u0000-\u0020]+/, '');
  if (SCRIPT_SCHEME.test(flat)) { count.scheme++; return undefined; } // javascript: 一类：写在哪个属性里都不留
  if (ANIMATE.has(el) && low !== 'attributename' && ANY_SCHEME.test(flat)) { count.scheme++; return undefined; } // attributeName 说的是改哪个属性，不是地址（老写法 xlink:href 里带着冒号）
  if (low === 'srcset') { const kept = srcset(flat, count); return kept === null ? undefined : kept; }
  if (low === 'style') return decls(flat, count);
  // 给脚本读的 data-* 属性：取值是个地址的（带协议的、外站的、引擎改写的外站地址）也按地址算——访客那边没有脚本去读它。
  // 边缘自己用的几个（data-rbi-clock="HH:mm:ss" 一类）不是地址，照留
  if (PAINT_ATTR.has(low)) { const v = cssText(flat, count); return v.trim() ? v : undefined; }
  if (/^data-/i.test(low) && /^(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|\/m\/[ox]\/|javascript:|vbscript:|data:|blob:|file:)/i.test(flat)) { const r = rebase(flat); if (r !== null) return r; count.url++; return undefined; }
  if (URL_ATTR.has(low)) {
    const r = IMAGE_ATTR.has(low) ? keptUrl(flat) : rebase(flat); // 图片的位置还留 data: 的图片
    if (r === null) { count.url++; return undefined; } // 外站的资源地址，或者带协议的链接
    return r;
  }
  return String(value);
}
function walk(nodes, count, scrub) {
  const out = [];
  for (const n of nodes || []) {
    // 原样文字的元素（xmp 一类）也按文字转义写回；style 的内容按样式净化
    if (!n.tag) { out.push({ t: 'text', v: scrub ? scrub(String(n.v)) : String(n.v) }); continue; }
    const low = n.tag.toLowerCase();
    if (DROP_EL.has(low)) { count.el[low] = (count.el[low] || 0) + 1; continue; }
    // 动画改的是事件属性（<animate attributeName="onclick" to="…">）：这是换一条路往页面上写事件属性，整个元素不留
    if (ANIMATE.has(low) && (n.a || []).some(([name, value]) => String(name).toLowerCase() === 'attributename' && /^on/i.test(norm(value)))) { count.event++; continue; }
    const el = { tag: n.tag, a: [], c: low === 'style' ? [{ t: 'text', v: cssText((n.c || []).map((x) => (x.tag ? '' : String(x.v))).join(''), count), raw: true }] : walk(n.c, count, scrub) };
    const seen = new Set();
    for (const [name, value] of n.a || []) {
      if (seen.has(name)) continue; // 同一个属性出现两次：浏览器只认头一个
      seen.add(name);
      const v = keepAttr(n.tag, name, value, count);
      if (v !== undefined) el.a.push([name, v]);
    }
    out.push(el);
  }
  return out;
}
// 根元素（html、body）上的属性：引擎给的是一段已转义的 "名字=值" 串（class、style 另走）
function rootAttrs(text, count) {
  const out = [];
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const name = m[1].toLowerCase();
    if (name === 'class' || name === 'style') continue;
    const v = keepAttr('html', name, html.decode(m[2]), count);
    if (v !== undefined) out.push(name + '="' + html.escAttr(v) + '"');
  }
  return out.join(' ');
}
const blank = () => ({ pages: 0, el: Object.create(null), event: 0, scheme: 0, url: 0, css: 0 });
// 一份收下来的页（或者填好的一页）→ 同样的一份数据，净化过。多一项 cleaned：拿掉了哪些（只有个数）
function page(p, opt) {
  const o = opt || {};
  const count = blank();
  count.pages = 1;
  let body;
  try { body = html.parse(String(p.html || '')); } catch (e) { const err = new Error('page cannot be cleaned'); err.reason = 'clean'; throw err; }
  const scrub = typeof o.scrub === 'function' ? o.scrub : null;
  return {
    title: scrub ? scrub(String(p.title || '')) : String(p.title || ''),
    html: html.serialize(walk(body, count, scrub)),
    css: String(p.css || '').split(SEG).map((s) => cssText(s, count)).join(SEG),
    docAttrs: rootAttrs(p.docAttrs, count), bodyAttrs: rootAttrs(p.bodyAttrs, count),
    docStyle: decls(String(p.docStyle || ''), count), bodyStyleAttr: decls(String(p.bodyStyleAttr || ''), count),
    docClass: String(p.docClass || ''), bodyClass: String(p.bodyClass || ''),
    docType: typeof p.docType === 'string' && /^<!DOCTYPE [^<>]{1,200}>$/i.test(p.docType) ? p.docType : '<!DOCTYPE html>',
    cleaned: count,
  };
}
// 几份的个数合在一起（给统计用）
function add(into, c) {
  if (!c) return into;
  into.pages += c.pages;
  for (const [k, v] of Object.entries(c.el)) into.el[k] = (into.el[k] || 0) + v;
  for (const k of ['event', 'scheme', 'url', 'css']) into[k] += c[k];
  return into;
}
module.exports = { page, inSite, rebase, setOrigin, setProto, cssText, cssUnescape, URL_IN_CSS, decls, srcset, blank, add, DROP_EL, URL_ATTR, SEG };
