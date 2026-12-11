'use strict';
// 只有一个账号时的第二份对照（docs/role-shape.md：“一个账号用新的浏览器上下文收两次”）。
// 同一个账号收两次，两页一模一样，光靠对比分不出哪些文字是数据、哪些是页面固定的：页面自己算出来、格式化过的内容
// （金额、日期、状态字、编号拼出来的链接）两次都一样，会被当成固定文字留在共用的样子里。
// 所以第二次收的时候，把交给那一页的接口答复换一份：结构不变，值都换掉。跟着数据变的文字在真、假两页上就不一样了，
// 对不上的整页不共用。只改交给收 DOM 那一页的答复（在边缘内存里），不碰源站，不往外发。
const zoneLib = require('./zone');
const MARK = /^(?:[a-z][A-Z]){4}$/; // 一段假的字符串的样子：小写、大写交替
const ZONES = ['Asia/Shanghai', 'Asia/Tokyo', 'Asia/Dubai', 'Asia/Kolkata', 'Europe/Moscow', 'America/Phoenix', 'America/Bogota', 'Australia/Brisbane', 'Africa/Lagos', 'Asia/Jakarta', 'Pacific/Honolulu', 'America/Argentina/Buenos_Aires']; // 时区名换成这些个里的一个：都没有夏令时，跟 UTC 的差各不相同
const BASE = 9000000; // 数字都加到这个数以上：跟原来的数字差得远
const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/; // ISO 写法的时间
function create() {
  const self = { n: 0, keep: '', avoid: null }; // avoid：页面自己的时区跟 UTC 差的分钟数——别换成跟它一样的（换了也看不出页面的时间是不是跟设置走）
  // 一个时区名换成另一个时区名。还是个时区，页面照它写时间；换成别的字串，页面就照不了设置写了（退回 UTC 一类），第二份的时间全对不上
  self.zone = (v) => {
    const now = Date.now(), mine = zoneLib.offset(v, now);
    for (let i = 0; i < 12; i++) {
      const z = ZONES[mix(next()) % ZONES.length];
      if (z === v) continue;
      const o = zoneLib.offset(z, now);
      if (o === mine || (self.avoid !== null && o === self.avoid)) continue;
      return z;
    }
    return ZONES[0] === v ? ZONES[1] : ZONES[0];
  };
  const next = () => ++self.n;
  // 一段假的字符串：八个字母，小写、大写交替（qMfNbXkT 这样）。每一位取自编号的一个散列值，看着互不相关；
  // 撞上了就换下一个编号，每一段都不一样。每一位都跟着编号变——页面上只露出值的一截（头像上的首字母）时，
  // 也认得出是哪一个值的哪一截。大小写交替：页面把这一截原样显示、转成全大写、全小写、首字母大写，写出来的字各不相同
  const mix = (x) => { let h = Math.imul(x ^ 0x9e3779b9, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; return (h ^ (h >>> 16)) >>> 0; };
  const used = new Set();
  self.mark = () => {
    for (;;) {
      const m = next(), d = [];
      for (let i = 0; i < 8; i++) d.push(mix(m * 8 + i) % 26);
      const out = d.map((x, i) => String.fromCharCode((i % 2 ? 65 : 97) + x)).join('');
      if (!used.has(out)) { used.add(out); return out; }
    }
  };
  // 时间上的一刻挪到另一刻：两天以上、四百天以内，方向随机。不然页面写出来的日期成了 1970 年的，跟真数据对不出“这一格是时间写出来的”
  const shiftSec = () => { const off = mix(next()) % 34560000 + 172800; return mix(next()) % 2 ? off : -off; };
  const wall = (sec, time, zone) => { // 照原来的写法（有没有时分秒、有没有小数、带不带时区）写回去。time 是时间那一段（连前面的 T 或空格），zone 是时区那一段
    const d = new Date(sec * 1000), p = (n) => (n < 10 ? '0' : '') + n;
    const date = d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
    if (!time) return date;
    const t = /^\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.exec(time.slice(1)), k = t[2] ? t[2].length - 1 : 0; // 小数几位
    return date + time[0] + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + (t[1] ? ':' + p(d.getUTCSeconds()) : '') + (k ? '.' + (d.getUTCMilliseconds() / 1000).toFixed(k).slice(2) : '') + (zone || '');
  };
  const walk = (v) => {
    if (typeof v === 'string') { // 空、一个字符的分不清，也不打紧；self.keep（角色）不换
      if (v.length < 2 || v === self.keep) return v;
      if (zoneLib.valid(v)) return self.zone(v);
      const m = ISO.exec(v);
      return m ? wall(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000 + shiftSec(), m[4] === undefined ? '' : v.slice(10, m[8] ? v.length - m[8].length : undefined), m[8]) : self.mark();
    }
    if (typeof v === 'number') { // 整数还是整数；时间上的一刻（纪元秒、纪元毫秒）挪到另一刻
      if (!Number.isFinite(v)) return v;
      const k = next(), sec = v >= 1e8 && v < 4e9, msec = v >= 1e11 && v < 4e13; // 纪元秒（1973 年起）、纪元毫秒
      if (sec || msec) { const unit = msec ? 1000 : 1, whole = Math.floor(v / unit) + shiftSec(); return Number.isInteger(v) ? whole * unit : whole * unit + (v % 1); }
      return Number.isInteger(v) ? BASE + k : BASE + k + 0.5;
    }
    if (typeof v === 'boolean') return !v;
    if (Array.isArray(v)) {
      const rows = v.length >= 3 && v.every((x) => x && typeof x === 'object' && !Array.isArray(x)); // 三个以上的一串对象：当它是数据行，去掉最后一行（行数也是数据）
      const out = v.map(walk);
      if (rows) out.pop();
      return out;
    }
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
    return v;
  };
  self.json = (data) => walk(data);
  // 一份答复正文 → 换过数据的正文。不是带结构的数据的（文字、网页片段一类的）：换成一段等长的占位，页面上显示出来的就不是原来的内容
  self.body = (buf) => {
    let data = null;
    try { data = JSON.parse(buf.toString('utf8')); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') return Buffer.from('x'.repeat(Math.min(buf.length, 8192)), 'utf8');
    return Buffer.from(JSON.stringify(walk(data)), 'utf8');
  };
  return self;
}
module.exports = { create, MARK };
