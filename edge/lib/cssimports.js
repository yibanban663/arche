'use strict';
// 样式里指向本站源站的 @import，换成样式表正文。
// 引擎（收 DOM 模式）对同源的样式表不下发正文，样式里只留一句 @import url(/m/<路径>)（或 /m/o/<源站的编码>/<路径>）：
// 正文由采集方自己去源站取。这里只认指回本站源站的写法；别的不碰，留给净化去删（样式只由边缘给，不从别的地址再拉）。
// 取回来的正文里的地址（url( )、嵌套的 @import）按样式表自己的地址解析：本站源站的改成 /m/<路径> 的写法（边缘的资源入口认这种写法），
// 别站的原样留着，净化会去掉。@import 带媒体条件的，正文包进 @media。取不到的、循环引用的那一句原样留着，净化会删掉。
// 取正文的事由调用方给（fetch(路径) → 正文或 null），这里不自己发请求。不含任何站点的东西：站点只体现为“本站源站”这一个地址。
const { cssUnescape, URL_IN_CSS } = require('./clean');

const IMPORT = /@import\s+(?:url\(\s*(["']?)([^"')\s]+)\1\s*\)|(["'])([^"']+)\3)\s*([^;{}]{0,200})\s*;/gi; // @import url(x) / @import "x"，后面可以跟媒体条件
const URLTOK = URL_IN_CSS; // url( ) 的写法直接用 clean.js 的那一个（不带引号的地址里可以有转义），两处不会走样
const maskComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')); // 注释里的不动：把注释换成同样长度的空格，只用来判断位置

// 一个地址是不是本站源站上的资源：是，给出它在源站上的路径；不是，给 null
function ownPath(ref, origin) {
  const r = String(ref || '').trim();
  let m;
  if ((m = /^\/m\/o\/([A-Za-z0-9_-]+)(\/[^#]*)$/.exec(r))) { // /m/o/<源站的编码>/<路径>：解出来必须是本站源站，别站的不碰
    let o = '';
    try { o = Buffer.from(m[1] + '='.repeat((4 - (m[1].length % 4)) % 4), 'base64url').toString('utf8'); } catch (e) { return null; }
    try { return new URL(o).origin === origin ? m[2] : null; } catch (e) { return null; }
  }
  // /m/<路径>：页面自己那个源站。/m/o/、/m/x/ 开头是引擎给外站资源用的写法（见 clean.js），不算本站的路径
  if (/^\/m\/[^/\\]/.test(r) && !/^\/m\/[ox]\//i.test(r)) return r.slice(2);
  return null;
}
const plain = (p) => p.startsWith('/') && !p.includes('\\') && !p.includes('//') && !/(^|\/)\.\.(\/|$|\?|#)/.test(p);
// 只取源站上一个正常的路径（编码过的 ../ 也算不正常；编码坏掉的也不要）
function safe(p) {
  if (!plain(p)) return false;
  try { return plain(decodeURIComponent(p.split('?')[0])); } catch (e) { return false; }
}

// 一段样式里的 url( )：本站源站的改成 /m/<路径>（按这张样式表自己的地址解析相对地址），其余原样
function rewrite(text, base, origin) {
  return String(text || '').replace(URLTOK, (m, q1, q2, bare) => {
    const u = q1 !== undefined ? q1 : q2 !== undefined ? q2 : bare;
    const raw = String(u).trim();
    if (!raw || /^(?:data|blob|about):/i.test(raw) || raw.startsWith('#')) return m;
    let a = null;
    try { a = new URL(cssUnescape(raw), base); } catch (e) { a = null; }
    if (!a || a.origin !== origin) return m; // 别站的、解不出来的：留着，净化会去掉
    return 'url("' + ('/m' + a.pathname + a.search).replace(/["\\\n\f\r]/g, '') + '")';
  });
}

// css：引擎给的样式（各张样式表之间用分段的记号隔开）。fetch：取源站上的样式表正文。origin：本站源站（协议 + 主机 + 端口）
async function inline(css, fetch, origin, seen) {
  const s = String(css || '');
  if (s.indexOf('@import') < 0) return s;
  seen = seen || new Set();
  const mask = maskComments(s);
  const re = new RegExp(IMPORT.source, 'gi');
  let out = '', last = 0, m;
  while ((m = re.exec(s))) {
    out += s.slice(last, m.index);
    last = m.index + m[0].length;
    const ref = m[2] !== undefined ? m[2] : m[4];
    const media = String(m[5] || '').trim();
    const p = mask[m.index] === '@' ? ownPath(ref, origin) : null; // 注释里的、不指本站源站的：不碰
    if (!p || !safe(p) || seen.has(p)) { out += m[0]; continue; } // 已经换过一次的不再换（循环引用、重复引用都留这一句给净化删）
    seen.add(p);
    let text = null;
    try { text = await fetch(p); } catch (e) { text = null; }
    if (typeof text !== 'string' || !text) { out += m[0]; continue; } // 取不到：留着，净化会删掉
    let body = rewrite(text, origin + p, origin);
    body = await inline(body, fetch, origin, seen); // 嵌套的 @import 也这么换
    out += media && media.toLowerCase() !== 'all' ? '@media ' + media + ' {\n' + body + '\n}' : body;
  }
  return out + s.slice(last);
}

module.exports = { inline, ownPath, rewrite, safe, IMPORT, URLTOK };
