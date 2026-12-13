'use strict';
// 算出来的时长（体验计划 C 流，同在 RBI_SHAPE_TEXT 后面）：答复里的一个数（秒，或者毫秒）页面照自己的写法写出来——“3小时 15分”“2天 1小时”。
// 单位的换算不是十的整次方，写法上有几处得看页面自己的：这里都不猜，拿每一行核出来。
//   档（ladder）：单位的字是页面自己的，认的换算只有这几种——天、小时、分、秒（汉字，或者缩写），从大到小；两份底行上见到的几档是起头，别的行上见得到的（底行不到一天，别的行有“天”）从行上的字补
//   0 写不写：值是 0 的那一档写不写，分三处——最前面的、夹在中间的、最后面的；哪一行写着 0 就是“写”，哪一行把它省了就是“不写”，核不出来的按“不写”（常见的写法；夹在中间的核不出来按“写”）
//   （“1天 5秒”是把中间的 0 也省了的页面；有的页面省、有的页面写，三种各记各的。同一个位置上有的行写、有的行省：说不清，这一格留空）
//   补零（pad）：哪一行写着 05 这样的就是补
//   写成带小数的（1.5小时）、千分位的、不是这几种单位的都不认，照旧留空
//   头一档不是天的（只见过小时、分钟），来的人的数够得上更大的一档：页面写“26小时”还是“1天 2小时”没见过——哪一行上见过这么大的数照头一档写的（capped）才写，不然说不清，这一格留空
// 数是答复里的一个数（秒，或者毫秒），或者两个时间值的差（开始、结束）。每一行（两份的）都得照它自己的值写出页面上实际的字才认（见 tree.js 的 reconcile）；填的时候见 common.js 的 slotGet
const HAN = '[\\u4e00-\\u9fff\\u3400-\\u4dbf]';
const HAN_RUN = new RegExp('^' + HAN + '+');
const HAN_ANY = new RegExp(HAN);
const UNITS = [[86400, ['天', '日']], [3600, ['小时', '时']], [60, ['分钟', '分']], [1, ['秒']]]; // 汉字的单位：长的先对上（分钟 先于 分）
const WORDS = UNITS.flatMap(([r, ws]) => ws.map((w) => [w, r]));
const LATIN = { d: 86400, day: 86400, days: 86400, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, s: 1, sec: 1, secs: 1, second: 1, seconds: 1 };
// 0 写不写的八种（一个三位的数）：4 = 最前面的 0 写，2 = 夹在中间的 0 写，1 = 最后面的 0 写
const BITS = [4, 2, 1];
const DEFAULT_ZEROS = 2; // 核不出来的按：最前面、最后面的 0 不写，夹在中间的 0 写

// 一段字 → { pre, groups: [{ n, d, r, w }], sep, suf }。数后面紧跟单位的字；组和组之间隔着同样的一串（空格、逗号）；最后面的字只能在最后一组的后面
function parse(text) {
  const s = String(text);
  let i = s.search(/\d/);
  if (i < 0) return null;
  const pre = s.slice(0, i), groups = [];
  let sep = null, suf = '';
  for (;;) {
    const m = /^\d{1,7}/.exec(s.slice(i));
    if (!m) return null;
    const d = m[0], n = +d;
    i += d.length;
    const rest = s.slice(i);
    let r = 0, w = '';
    const run = HAN_RUN.exec(rest);
    if (run) { for (const [word, radix] of WORDS) if (run[0].startsWith(word) && word.length > w.length) { w = word; r = radix; } }
    else { const lat = /^[A-Za-z]+/.exec(rest); if (lat && LATIN[lat[0].toLowerCase()]) { w = lat[0]; r = LATIN[lat[0].toLowerCase()]; } }
    if (!r) return null;
    i += w.length;
    groups.push({ n, d, r, w });
    const tail = s.slice(i), next = tail.search(/\d/);
    if (next < 0) { suf = tail; break; }
    const between = tail.slice(0, next);
    if (/[A-Za-z]/.test(between) || HAN_ANY.test(between)) return null; // 组和组之间只有分隔，没有别的字
    if (sep === null) sep = between; else if (sep !== between) return null;
    i += between.length;
  }
  if (groups.length === 1 && groups[0].w.length === 1 && /[A-Za-z]/.test(groups[0].w)) return null; // 单独一个“5m”：说不清是分钟还是别的，不认
  for (let g = 1; g < groups.length; g++) if (groups[g - 1].r <= groups[g].r) return null; // 从大到小
  return { pre, groups, sep, suf };
}

// 两份底行 → 这一带的几档（从大到小，每档写法只有一种）。前后的字、分隔两边要一样
function ladder(a, b) {
  const map = new Map();
  for (const p of [a, b]) for (const g of p.groups) { if (map.has(g.r) && map.get(g.r) !== g.w) return null; map.set(g.r, g.w); }
  return [...map.entries()].sort((x, y) => y[0] - x[0]);
}

// 零头怎么整：整掉、四舍五入、进上去（MODES）。拿每一行核出来；行上分不出的几种都记着，填的时候这个数照它们写出来一样才写（见 render）
const MODES = ['floor', 'round', 'ceil'];
const whole = (seconds, mode) => Math[mode === 'round' ? 'round' : mode === 'ceil' ? 'ceil' : 'floor'](Math.abs(seconds) + (mode === 'floor' ? 1e-7 : 0));
const frac = (seconds) => Math.abs(Math.abs(seconds) - Math.round(Math.abs(seconds))) > 1e-7; // 带零头的数（秒以下还有）
// 这么多秒 → 每一档各几
function parts(seconds, lad, mode) {
  let r = whole(seconds, mode);
  return lad.map(([u, w]) => { const n = Math.floor(r / u); r -= n * u; return { n, w }; });
}
// 值是 0 的那些档写不写，照 zeros（三位的数，见 BITS）。都是 0 的：最前面的 0 不写就一路去到只剩最小的那一档，最后面的 0 不写就一路去到只剩最大的那一档；两处都写的照全写
function cut(all, zeros) {
  let first = -1, last = -1;
  for (let i = 0; i < all.length; i++) if (all[i].n) { if (first < 0) first = i; last = i; }
  if (first < 0) { const g = all.slice(); if (!(zeros & 4)) while (g.length > 1) g.shift(); if (!(zeros & 1)) while (g.length > 1) g.pop(); return g; }
  return all.filter((x, i) => x.n || (i < first ? zeros & 4 : i > last ? zeros & 1 : zeros & 2));
}
// 页面上这一行写的几组，照哪几种“零头怎么整、0 写不写”说得通：[{ zeros, mode }]
const same = (g, groups) => g.length === groups.length && g.every((x, i) => x.n === groups[i].n && x.w === groups[i].w);
function ways(seconds, lad, groups) {
  const out = [];
  for (const mode of MODES) { const all = parts(seconds, lad, mode); for (let zeros = 0; zeros < 8; zeros++) if (same(cut(all, zeros), groups)) out.push({ zeros, mode }); }
  return out;
}
// 写出来。头一档不是天、而这个数够得上更大的一档的（见过的只有小时、分钟，他的够上一天）：哪一行上见过这么大的数照头一档写的（capped）才写；不然没见过页面怎么写，不写（null，这一格留空）。
// 零头怎么整记着好几种的（行上分不出）：这个数照它们写出来得一样才写，不一样说不清，不写
const NEXT = { 3600: 86400, 60: 3600, 1: 60 };
const floor0 = (seconds) => Math.floor(Math.abs(seconds) + 1e-7);
// 这个人照哪种“0 写不写”写：样子里记的三位（每一位核出来了是 1 / 0，核不出来是 null → 按缺省）；这一版之前记的是最前面、最后面的两位
function zerosOf(t) {
  if (Array.isArray(t.zeros)) return BITS.reduce((m, bit, i) => m | (t.zeros[i] === null || t.zeros[i] === undefined ? (bit & DEFAULT_ZEROS) : t.zeros[i] ? bit : 0), 0);
  if (t.lead === undefined && t.trail === undefined) return DEFAULT_ZEROS;
  return (t.lead === 'keep' ? 4 : 0) | 2 | (t.trail === 'keep' ? 1 : 0);
}
const text = (seconds, t, mode) => cut(parts(seconds, t.ladder, mode), zerosOf(t)).map((x) => (t.pad && x.n < 10 ? '0' : '') + x.n + x.w).join(t.sep || '');
function render(seconds, t) {
  const modes = t.modes || ['floor'];
  if (!t.capped && t.ladder.length && NEXT[t.ladder[0][0]] && floor0(seconds) >= NEXT[t.ladder[0][0]]) return null;
  const out = new Set(modes.map((m) => text(seconds, t, m)));
  return out.size === 1 ? out.values().next().value : null;
}

module.exports = { parse, ladder, ways, render, NEXT, MODES, frac, BITS, DEFAULT_ZEROS, zerosOf, cut, parts };
