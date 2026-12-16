'use strict';
// 路径里哪一段算编号。清单、样子都按路径形态记（编号的段落记成 *）：认得越全，带编号的请求越不会当成“没学过的接口”被拒（页面收到 403，
// 多半显示成“没有权限”），带编号的页越不会当成“没走过的页”打不开。
//   缺省认三种写法：纯数字、长的十六进制或 UUID、字母_数字（proj_12）。
//   styles：另认一种——8 位以上的字母数字混排、里面既有字母又有数字（随机生成的编号多半长这样）。缺省不认：
//     清单、样子都是按形态记的，认法一变，以前按老认法记下的就对不上。
//   patterns：站点配置点名的写法。一个站点的编号长什么样只有它自己知道——比如大小写混着的 8 位字母。通用的认法认不出这种，也不该猜：
//     猜错会把普通的词当成编号，带编号的规则就管到别的接口上。
const BASE = /^(?:[0-9a-f-]{12,}|\d+|[a-z]+_\d+)$/i;
const MIXED = /^[A-Za-z0-9]{8,}$/;
// 一条写法 → 正则。正则去掉 g / y（它们留着上一次查到的地方，第二次查就不对了）；字符串当成正则的写法；别的、成不了正则的：回 null
function toPattern(p) {
  try { return p instanceof RegExp ? new RegExp(p.source, p.flags.replace(/[gy]/g, '')) : typeof p === 'string' ? new RegExp(p) : null; } catch (e) { return null; }
}
// 站点配置给的一串写法 → 正则的列表。不是列表、有一条成不了正则：回 null（站点配置那一边照这个报错）
function toPatterns(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const p of list) { const r = toPattern(p); if (!r) return null; out.push(r); }
  return out;
}
function makeIsId(styles, patterns) {
  const extra = (Array.isArray(patterns) ? patterns : []).map(toPattern).filter(Boolean);
  return (seg) => BASE.test(seg) || (!!styles && MIXED.test(seg) && /[A-Za-z]/.test(seg) && /[0-9]/.test(seg)) || extra.some((r) => r.test(seg));
}
// 路径的形态：编号的段落记成 *（/projects/proj_12 → /projects/*）。一段先按解码后的写法看。查询、锚点由调用方先去掉。
//   只看头一个参数：有的地方拿它当 map 的回调，序号、整个数组会跟着传进来
function shapeWith(isId) {
  return (p) => shaped(isId, p, null);
}
// 同上，另外把 given（一个集合）里的段落也当编号：这个站自己交给这个人的值（lib/offered.js，RBI_ID_OFFERED）。
//   单独一个函数，上面那一个一个字不动
function shapeWithGiven(isId, given) {
  return (p) => shaped(isId, p, given);
}
function shaped(isId, p, given) {
  const out = [];
  for (const raw of String(p || '/').split('/')) {
    if (!raw) continue;
    let seg = raw;
    try { seg = decodeURIComponent(raw); } catch (e) {}
    out.push(isId(seg) || !!(given && typeof given.has === 'function' && given.has(seg)) ? '*' : seg);
  }
  return '/' + out.join('/');
}
module.exports = { makeIsId, shapeWith, shapeWithGiven, toPatterns };
