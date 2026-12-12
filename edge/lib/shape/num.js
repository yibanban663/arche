'use strict';
// 格式化过的数字。页面把答复里的数照自己的写法写出来：千分位（1,234,567）、固定的小数位（12.50）、百分号（12.5%，答复里是 0.125）、
// 正数前面带加号（+3.00）。原样的数（1234、12.5）不归这里：那种字本身就是答复里的值，原来的办法认得。
// 这里只有纯计算：
//   split(一段文字)       → { pre, token, suf }：前后各是哪段字、中间那个写出来的数；不是“一段字 + 一个数 + 一段字”的回 null
//   ways(值, token)       → 照哪几种写法，这个值写出来正是这个数（先后有讲究：小数位照值自己的那种在前）
//   merge(写法, 写法)      → 两份各自认出的写法合成为一种；合不到一起（小数位、百分号不一样）回 null
//   write(值, 写法)       → 照一种写法把值写出来；写不了的回 undefined
// 写法 { g, d, sign, pct }：
//   g     千分位的记号。',' = 分；'' = 不分（四位数以上也没分，看得出来）；0 = 看不出来（两边的数都不到一千）。合的时候能定就定，定不了按分
//   d     小数位。>= 0：固定这么多位（少了补零、多了四舍五入）；-1：有几位写几位（最多三位，多了四舍五入）
//   sign  正数前面带加号。1 = 带；false = 不带（正数上看出来的）；0 = 看不出来（这个值不是正数）
//   pct   乘一百、后面加百分号
const TOKEN = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?/g;
const isWord = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
const NUMERIC = /^-?\d{1,15}(?:\.\d{1,10})?$/;
function split(text) {
  const t = String(text);
  let hit = null;
  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(t))) {
    const before = m.index > 0 ? t[m.index - 1] : '', after = t[m.index + m[0].length] || '';
    if (before && (isWord(before) || ',.%+-'.includes(before))) continue; // 紧挨着别的字母数字、千分位、小数点，或者是一个范围的两头（5-3.50-6）：不是单独的一个数（版本号 v1.50、编错位的 12345,678）
    if (after && (/\d/.test(after) || ',.%-'.includes(after))) continue;
    if (!/,|\.\d|%/.test(m[0])) continue; // 千分位、小数位、百分号一样都没有：原样的数，不归这里
    if (hit) return null; // 一段文字里有两个数：说不清哪一个是
    hit = m;
  }
  if (!hit) return null;
  const end = hit.index + hit[0].length;
  return { pre: t.slice(0, hit.index), token: hit[0], suf: t.slice(end) };
}
// 这个值自己有几位小数。指数写法的、小数位太多的：-1（不跟“有几位写几位”对）
function decimals(x) {
  if (typeof x !== 'number' || !isFinite(x)) return -1;
  const s = String(x);
  if (s.length > 24 || !/^-?\d+(?:\.\d+)?$/.test(s)) return -1;
  const i = s.indexOf('.');
  return i < 0 ? 0 : s.length - i - 1;
}
function write(value, way) {
  if (typeof value !== 'number' || !isFinite(value) || Math.abs(value) >= 1e15) return undefined;
  const x = way.pct ? value * 100 : value;
  if (!isFinite(x) || Math.abs(x) >= 1e15) return undefined;
  let s = Math.abs(x).toFixed(way.d < 0 ? 3 : way.d);
  if (way.d < 0 && s.indexOf('.') >= 0) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (way.g) {
    const i = s.indexOf('.'), head = (i < 0 ? s : s.slice(0, i)).replace(/\B(?=(\d{3})+(?!\d))/g, way.g);
    s = head + (i < 0 ? '' : s.slice(i));
  }
  return (x < 0 ? '-' : x > 0 && way.sign === 1 ? '+' : '') + s + (way.pct ? '%' : ''); // 零不带加号：页面写加号多是“正数才写”
}
const same = (a, b) => !!a && !!b && a.g === b.g && a.d === b.d && a.sign === b.sign && !!a.pct === !!b.pct;
function ways(value, token) {
  const m = /^([+-]?)(\d[\d,]*)(?:\.(\d+))?%?$/.exec(token);
  if (!m || typeof value !== 'number' || !isFinite(value)) return [];
  if (m[1] === '-' ? value >= 0 : m[1] === '+' ? value < 0 : false) return [];
  const pct = token.endsWith('%'), fd = m[3] ? m[3].length : 0, digits = m[2].replace(/,/g, '').length;
  // 加号：正数前面见了加号是 1；见了不带加号的正数是不带（false）；值不是正数的看不出来（0）
  const base = { g: m[2].indexOf(',') >= 0 ? ',' : digits > 3 ? '' : 0, d: -1, sign: m[1] === '+' ? 1 : value > 0 ? false : 0, pct };
  const own = decimals(pct ? value * 100 : value), out = [];
  if (fd > 0) { if (own === fd) out.push(base); out.push(Object.assign({}, base, { d: fd })); } // 小数位正好是值自己的：两种写法写出来一样，照值自己的在前
  else { out.push(base); if (own !== 0) out.push(Object.assign({}, base, { d: 0 })); } // 没有小数位：值本来就是整数，或者页面把它四舍五入成整数
  return out.filter((w) => write(value, w) === token);
}
function merge(a, b) {
  if (!a || !b || a.d !== b.d || !!a.pct !== !!b.pct) return null; // 小数位、百分号不一样：不是同一种写法
  if (a.g && b.g && a.g !== b.g) return null; // 一边分、一边不分
  if (a.sign !== b.sign && a.sign !== 0 && b.sign !== 0) return null; // 一边带加号、一边不带（都是正数上看出来的）
  return { g: a.g || b.g, d: a.d, sign: a.sign === 0 ? b.sign : a.sign, pct: !!a.pct }; // 看不出来的那一样，按另一份看得出来的
}
// 两份合出来的几种写法：千分位看不出来的按分（分了位的页面多），一样的并成一种
const settle = (list) => {
  const out = [];
  for (const w0 of list) { const w = w0.g ? w0 : Object.assign({}, w0, { g: ',' }); if (!out.some((x) => same(x, w))) out.push(w); }
  return out;
};
// 一个值是不是能照写法写的数（答复里是数，或者写成数的样子的一串字）；不是回 NaN
const numberOf = (raw) => (typeof raw === 'number' ? raw : typeof raw === 'string' && NUMERIC.test(raw) ? Number(raw) : NaN);
module.exports = { split, ways, merge, settle, write, same, numberOf, decimals };
