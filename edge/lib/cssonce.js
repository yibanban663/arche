'use strict';
// 样式只走一趟（RBI_CSS_ONCE，缺省关；见 edge.js 的 forScript / textFor、docs/EDGE.md“样式只走一趟”）。
//   页内换上来的整份答复，样式正文只在他手上还没有的时候带：固定脚本每次请求说一句 cssh（手上装的样式的记号）；
//   这一份的样式记号和它一样，正文就不带、只带记号。整页打开进来的文档照旧带着样式，文档里一行 rbi-css 记着记号。
//   没有样式的页（空串）不算：照旧带着空的。只发变了的那几处的答复本来就不带样式（见 edge.js 的 deltaJson）
const crypto = require('crypto');
// 一份页面的样式记号：样式正文的指纹（只有字母数字）。没有样式的是空串
const cssHash = (page) => { const css = page && typeof page.css === 'string' ? page.css : ''; return css ? crypto.createHash('sha1').update(css).digest('hex').slice(0, 16) : ''; };
// 他问的那一句：请求体里的 cssh，或者问号后面的。不成形的当没说
const asked = (b, u) => { const v = b && typeof b.cssh === 'string' ? b.cssh : u ? u.searchParams.get('cssh') : ''; return typeof v === 'string' && /^[0-9a-f]{16}$/.test(v) ? v : ''; };
// 发给固定脚本的一份：回要写成 JSON 的对象。extra 是答复里另外要带的（early、follow、ttl 这些）。
//   有样式：多带一个记号 cssh；他说的记号和这一份的一样，正文不带。没有样式、他没说、说的不一样：原样带着正文
function wirePage(page, cssh, extra) {
  const h = cssHash(page);
  if (!h) return extra ? Object.assign({}, page, extra) : page;
  const out = Object.assign({}, page, extra || {}, { cssh: h });
  if (cssh && cssh === h) delete out.css;
  return out;
}
module.exports = { cssHash, asked, wirePage };
