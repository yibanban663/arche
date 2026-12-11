'use strict';
// 时区：答复里的设置（比如用户资料里的 "Asia/Shanghai"）。页面的时间常常照它写，不照浏览器自己的时区。
// 这里是纯计算：这个名字认不认得、某一刻在那个时区是几点几分（墙上时间）、墙上时间对应哪一刻、照写法写成字。
// 抠样子、填、换数据三处共用。不碰网络、不碰文件
const PARTS = { year: 'y', month: 'mo', day: 'd', hour: 'h', minute: 'mi', second: 's' };
// 时区名的样子：带斜杠的（洲/城市），或者几个不带斜杠的老名字。不像的直接不算，省得每个字串都去构造一遍
const LOOKS = /^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)+$|^(?:UTC|GMT|Zulu|Universal|PRC|ROC|ROK|GB|NZ|W-SU|Iran|Israel|Japan|Egypt|Cuba|Hongkong|Iceland|Jamaica|Kwajalein|Libya|Singapore|Turkey|EET|CET|MET|WET|[ECMP][SD]T\d?[A-Z]*)$/;
let cache = new Map(); // 时区名 → 用来取各个部分的格式器（认不得的是 null）
function formatter(zone) {
  if (typeof zone !== 'string' || !LOOKS.test(zone)) return null;
  let f = cache.get(zone);
  if (f === undefined) {
    if (cache.size > 600) cache = new Map();
    try { f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { f = null; }
    cache.set(zone, f);
  }
  return f;
}
const valid = (zone) => !!formatter(zone);
// 某一刻在那个时区的墙上时间 { y, mo, d, h, mi, s }
function wall(zone, ms) {
  const f = formatter(zone), o = {};
  if (!f) return null;
  for (const p of f.formatToParts(new Date(ms))) if (PARTS[p.type]) o[PARTS[p.type]] = +p.value;
  o.h %= 24; // 有的版本午夜给 24
  return o;
}
// 那个时区在这一刻跟 UTC 差多少分钟
function offset(zone, ms) {
  const w = wall(zone, ms);
  if (!w) return null;
  return Math.round((Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000) / 60000);
}
// 墙上时间 → 哪一刻（那个时区里是这个几点几分）。有夏令时的时区一天里差值会变，所以对两次
function instant(zone, f) {
  const guess = Date.UTC(f.y, f.mo - 1, f.d, f.h, f.mi, f.s), o1 = offset(zone, guess);
  if (o1 === null) return null;
  const t = guess - o1 * 60000, o2 = offset(zone, t);
  return o2 === null ? null : guess - o2 * 60000;
}
// 照写法把墙上时间写成字：YYYY MM M DD D HH H mm m ss s 是各个部分，别的照原样
function format(w, tpl) {
  const p = (n) => (n < 10 ? '0' : '') + n, mo = w.mo, da = w.d, h = w.h, mi = w.mi, se = w.s;
  return tpl.replace(/YYYY|MMM|MM|M|DD|D|HH|H|mm|m|ss|s/g, (t) => ({ YYYY: w.y, MM: p(mo), MMM: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][mo - 1], M: mo, DD: p(da), D: da, HH: p(h), H: h, mm: p(mi), m: mi, ss: p(se), s: se })[t]);
}
module.exports = { valid, wall, offset, instant, format };
