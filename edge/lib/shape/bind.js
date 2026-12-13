'use strict';
// 两段文字怎么绑到接口答复上：原样、截取、时间、时钟、相对时间、格式化过的数字。不负责表格和列表。
module.exports = function (ops) {
const html = ops.html;
const crypto = ops.crypto;
const { getPtr, W, findStr, flatten, escKey } = ops;
const MARK = ops.MARK;
const zoneLib = ops.zoneLib;
function slotify(t, ctx) {
  const found = ops.findJson(t, ctx);
  if (!found.length) return t;
  if (found.length === 1 && found[0].ptr && found[0].start === 0 && found[0].end === t.length) return found[0].ptr;
  const segs = [];
  let pos = 0;
  for (const f of found) {
    if (!f.ptr) continue;
    if (f.start > pos) segs.push(t.slice(pos, f.start));
    segs.push(f.ptr);
    pos = f.end;
  }
  if (!segs.length) return t;
  if (pos < t.length) segs.push(t.slice(pos));
  return segs;
}
// 这几个段里有几个是槽
const slotCount = (core) => (core && typeof core === 'object' ? (Array.isArray(core) ? core.filter((s) => s && typeof s === 'object').length : 1) : 0);
// e 里值正好是 want 的各个位置（不能成为槽的键不算）
const leavesOf = (e, want) => {
  const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : typeof v === 'boolean' ? String(v) : null);
  const out = [];
  const walk = (v, ptr, key) => {
    const t = str(v);
    if (t !== null) { if (t === want && !ops.isDenyKey(key) && out.length < 32) out.push(ptr); return; }
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, ptr + '/' + i, key));
    else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], ptr + '/' + escKey(k), k);
  };
  walk(e, '', '');
  return out;
};
// 行里的一个字（个位数、单个字母、真假值）：太短，没进“值 → 位置”的表。换个办法：这个答复数组的元素里，哪个位置上的值正好就是它。
// 真实的这一份，第一行的元素上要正好是它（页面上的行就是答复的次序）；另一份的哪个元素上是它都行（换了数据的那份，页面自己排了次序）。
// 好几处都是的都记上（alt），拿每一行再核。整页里（不在列表行里）的不这么认——核不了
function shortSlot(va, vb, ctx) {
  if (!ctx.rel || !ctx.elemsA || !ctx.elemsA.length || !ctx.elemsB || !ctx.elemsB.length) return null;
  const mine = leavesOf(ctx.elemsA[0], va);
  if (!mine.length) return null;
  const theirs = new Set();
  for (const f of ctx.elemsB) for (const q of leavesOf(f, vb)) theirs.add(q);
  const both = mine.filter((q) => theirs.has(q));
  if (!both.length) return null;
  const slot = { k: ctx.arrK, ptr: both[0] };
  if (both.length > 1) slot.alt = both.slice(1).map((q) => [ctx.arrK, q]);
  return slot;
}
// 一段字里单独站着的一个不长的数（前后不是数字、千分位、小数点、百分号）：它在字里的起止。没有回 null
const loneNumber = (t) => { const m = /(^|[^\d.,%])(\d{1,6})(?![\d.,%])/.exec(t); return m ? { start: m.index + m[1].length, end: m.index + m[1].length + m[2].length, text: m[2] } : null; };
// 行里包在字中间的数（“/ 5 条”），或者单独一个太短的数（个位数没进值表），而且页面自己排了次序——头一行不是答复里的头一个元素，shortSlot 找不着。
// 换个办法：两份各自的全部元素里，哪个位置上有元素正好是它（两边同一个位置）。说得上好几处的都记上（alt），拿每一行再核（见 tree.js 的 reconcile）。
// 进了值表的照原来的办法。只在开关开着时认（RBI_SHAPE_TEXT）
function shortNum(va, vb, ctx) {
  if (!ctx.rel || !ctx.text || !ctx.elemsA || !ctx.elemsA.length || !ctx.elemsB || !ctx.elemsB.length) return null;
  const n = loneNumber(va);
  if (!n || ctx.exA.has(n.text)) return null;
  const pre = va.slice(0, n.start), suf = va.slice(n.end);
  if (!vb.startsWith(pre) || !vb.endsWith(suf) || vb.length <= pre.length + suf.length) return null;
  const y = vb.slice(pre.length, vb.length - suf.length);
  if (!/^\d{1,15}$/.test(y) || y === n.text) return null; // 两边一样：分不出是固定的字还是数据，不认
  const mine = new Set();
  for (const e of ctx.elemsA) for (const q of leavesOf(e, n.text)) mine.add(q);
  const both = [];
  for (const e of ctx.elemsB) for (const q of leavesOf(e, y)) if (mine.has(q) && !both.includes(q)) both.push(q);
  if (!both.length) return null;
  const slot = { k: ctx.arrK, ptr: both[0] };
  if (both.length > 1) slot.alt = both.slice(1).map((q) => [ctx.arrK, q]);
  ctx.numSlots = (ctx.numSlots || 0) + 1;
  return [].concat(pre ? [pre] : [], [slot], suf ? [suf] : []);
}
// ---------- 页面自己数出来的个数 ----------
// “共 46 条 / 46 条项目”：字里的数不是答复里的值，是答复里某个数组有几个元素。两份的这段字里数以外的部分一样；两份不一样的那些数，
// 在真实的这一份里正好是某一个数组的长度、在另一份里正好是同一个数组的长度——每个数只说得通一个数组才认。
// 两边一样的数当固定的字（分不出是页面写死的还是数据）。→ 个数槽 { k, ptr, count: true }。只在开关开着时认
function countSlot(va, vb, ctx) {
  if (!ctx.text) return null;
  const cut = (t) => { // 这段字切成：文字、数、文字、数……
    const out = [];
    let last = 0, m;
    const re = /(^|[^\d.,%])(\d{1,6})(?![\d.,%])/g; // 单独站着的一个不长的数（前后不是数字、千分位、小数点、百分号）；长数、小数、带千分位的不切出来，留在文字里
    while ((m = re.exec(t))) {
      const start = m.index + m[1].length, end = start + m[2].length;
      out.push(t.slice(last, start), m[2]);
      last = end;
      re.lastIndex = end;
    }
    if (!out.length) return null;
    out.push(t.slice(last));
    return out;
  };
  const a = cut(va), b = cut(vb);
  if (!a || !b || a.length !== b.length || a.length > 9) return null;
  const bArr = new Map((ctx.B.arrays || []).map((x) => [x.k + ' ' + x.ptr, x.len]));
  const parts = [];
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 2 === 0) { if (a[i] !== b[i]) return null; parts.push(a[i]); continue; } // 数以外的文字两边一样
    if (a[i] === b[i]) { parts.push(a[i]); continue; } // 两边一样的数：当固定的字
    const fit = (ctx.A.arrays || []).filter((x) => x.len === +a[i] && bArr.get(x.k + ' ' + x.ptr) === +b[i]);
    if (fit.length !== 1) return null;
    parts.push({ k: fit[0].k, ptr: fit[0].ptr, count: true });
    changed++;
  }
  if (!changed) return null;
  ctx.numSlots = (ctx.numSlots || 0) + 1;
  return parts;
}
// 两个值不同：整段是答复里的值（同一个指针）就是槽；不然找一个位置——前后的文字两边相同，中间各是答复里的值（同一个指针）。
// 返回 { k, ptr } | [段…] | null
function bindDiff(va, vb, ctx) {
  const whole = ops.pickPtr(ctx.exA.get(va) || ops.EMPTY, ctx.exB.get(vb) || ops.EMPTY);
  if (whole) return whole;
  if (ctx.rel && !ctx.exA.has(va)) { const short = shortSlot(va, vb, ctx); if (short) return short; } // 一个字的值：不在表里，找哪个字段正好是它
  const cands = [];
  const L = va.length;
  if (L <= 160) {
    if (!ctx.firstEx) ctx.firstEx = ops.firstChars(ctx.exA);
    for (let i = 0; i + 2 <= L; i++) {
      if (!ctx.firstEx.has(va[i])) continue;
      for (let j = i + 2; j <= L; j++) { const x = va.slice(i, j); if (ctx.exA.has(x) && ops.jsonBoundary(va, i, x.length)) cands.push({ s: x, start: i, end: j }); }
    }
  } else {
    for (const x of ctx.exA.keys()) { if (x.length > L) continue; const q = va.indexOf(x); if (q >= 0 && ops.jsonBoundary(va, q, x.length)) cands.push({ s: x, start: q, end: q + x.length }); }
  }
  cands.sort((x, y) => (y.end - y.start) - (x.end - x.start)); // 长的先试
  for (const c of cands) {
    const pre = va.slice(0, c.start), suf = va.slice(c.end);
    if (!vb.startsWith(pre) || !vb.endsWith(suf) || vb.length <= pre.length + suf.length) continue;
    const hit = ops.pickPtr(ctx.exA.get(c.s) || ops.EMPTY, ctx.exB.get(vb.slice(pre.length, vb.length - suf.length)) || ops.EMPTY);
    if (!hit) continue;
    return [].concat(pre ? [pre] : [], [hit], suf ? [suf] : []);
  }
  return cutSlot(va, vb, ctx) || dateSlot(va, vb, ctx) || numSlot(va, vb, ctx) || shortNum(va, vb, ctx) || durSlot(va, vb, ctx) || countSlot(va, vb, ctx);
}
// ---------- 格式化过的数字 ----------
// 两份上的字各是“一段字 + 一个数 + 一段字”（见 shape/num.js 的 split），前后的字两边相同；这个数是答复里同一个位置的值照同一种写法写出来的
// → 数字槽 { k, ptr, num: 写法 }。两份的写法合不成一种的不算。整页里有好几个值都说得通的：说不清是哪一个，不算（这一格照旧留空）；
// 行里的都记上（alt），拿每一行再核（见 tree.js 的 reconcile）。写法有两种都说得通的（小数位正好是值自己的）记成 numAlts，行里核；不在行里的按头一种
const NUMY = /[.,%]|[\u4e00-\u9fff\u3400-\u4dbfKkMGT]$/; // 快速筛：千分位、小数位、百分号一样都没有、末尾也不像带单位的字不归这里
const NUM_LISTS = new WeakMap(); // 这一次对齐里两份各自的答复中所有的数：算一次记在 ctx 上
function numListOf(ctx, side) {
  let memo = NUM_LISTS.get(ctx);
  if (!memo) NUM_LISTS.set(ctx, (memo = {}));
  const key = side === 'B' ? 'b' : 'a';
  if (memo[key]) return memo[key];
  const out = [];
  const walk = (v, k, ptr, key2, deny) => {
    if (out.length >= 4000) return;
    if (typeof v === 'number') { if (isFinite(v) && Math.abs(v) < 1e15) out.push({ k, ptr, v }); return; }
    if (typeof v === 'string') { const n = ops.num.numberOf(v); if (isFinite(n) && !(deny && deny(key2, v))) out.push({ k, ptr, v: n }); return; } // 答复里写成数的一串字：页面把它当数用
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, k, ptr + '/' + i, key2, deny)); return; }
    if (v && typeof v === 'object') for (const name of Object.keys(v)) walk(v[name], k, ptr + '/' + escKey(name), name, deny);
  };
  if (ctx.rel) { // 行里：这个答复数组的各个元素，指针相对元素
    const api = ctx.A.apis[ctx.arrK];
    const deny = api ? ops.denyFor(api.pathname) : null;
    for (const e of (side === 'B' ? ctx.elemsB : ctx.elemsA) || []) walk(e, ctx.arrK, '', '', deny);
  } else {
    (side === 'B' ? ctx.B : ctx.A).apis.forEach((api, k) => { // 整页：各个接口；同一个地址前面几次的答复也算（页面上的字可能是照早的那一次画的）
      if (api.data === undefined) return;
      const deny = ops.denyFor(api.pathname);
      walk(api.data, k, '', '', deny);
      for (const d of api.more || []) walk(d, k, '', '', deny);
    });
  }
  memo[key] = out;
  return out;
}
const valueLists = (ctx) => { // 位置 → 这一份在这个位置上取到过的各个值（两份各一张）
  const values = (side) => {
    const m = new Map();
    for (const c of numListOf(ctx, side)) { const l = m.get(c.k + ' ' + c.ptr); if (l) { if (l.length < 64 && !l.includes(c.v)) l.push(c.v); } else m.set(c.k + ' ' + c.ptr, [c.v]); }
    return m;
  };
  return [values('A'), values('B')];
};
function numSlot(va, vb, ctx) {
  if (!ctx.text) return null; // 没开（RBI_SHAPE_TEXT）：这种格子照旧留空
  if (!NUMY.test(va) || !NUMY.test(vb)) return null;
  const a = ops.num.split(va, true), b = ops.num.split(vb, true); // 带量级单位的数（12.3万）也认
  if (!a || !b || a.pre !== b.pre || a.suf !== b.suf) return null; // 数前后的字两边不一样：不是“固定文字包着一个数”
  const [mine, theirs] = valueLists(ctx);
  const places = [];
  for (const [key, la] of mine) {
    const lb = theirs.get(key);
    if (!lb) continue;
    const both = [];
    for (const v of la) {
      const was = ops.num.ways(v, a.token);
      if (!was.length) continue;
      for (const v2 of lb) for (const y of ops.num.ways(v2, b.token)) for (const x of was) { const w = ops.num.merge(x, y); if (w && !both.some((z) => ops.num.same(z, w))) both.push(w); }
    }
    if (both.length) { const sp = key.indexOf(' '); places.push({ k: +key.slice(0, sp), ptr: key.slice(sp + 1), ways: ctx.rel ? rowWays(both) : ops.num.settle(both) }); }
  }
  if (!places.length) return null;
  if (places.length > 1 && !ctx.rel) return null;
  places.sort((x, y) => x.k - y.k || (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : 0));
  const f = places[0], slot = { k: f.k, ptr: f.ptr, num: f.ways[0] };
  if (f.ways.length > 1) slot.numAlts = f.ways.slice(1);
  if (places.length > 1) slot.alt = places.slice(1).map((p) => [p.k, p.ptr].concat(p.ways.slice(0, 1)));
  ctx.numSlots = (ctx.numSlots || 0) + 1;
  return [].concat(a.pre ? [a.pre] : [], [slot], a.suf ? [a.suf] : []);
}
// 行里的写法：千分位看不出来的按分（同 settle）；带量级单位的两种都记着——底行的数不到四位数，看不出 1234.5万 分不分，拿每一行核
const rowWays = (list) => {
  const out = [];
  for (const w0 of list) for (const g of w0.g ? [w0.g] : w0.tiers ? [',', ''] : [',']) { const w = w0.g ? w0 : Object.assign({}, w0, { g }); if (!out.some((z) => ops.num.same(z, w))) out.push(w); }
  return out;
};
// ---------- 算出来的时长 ----------
// “3小时 15分”（见 shape/dur.js）。两份底行的字各是几组“数 + 单位”，单位的字对得上同样几档；答复里同一个位置的值（秒，或者毫秒）照某种“0 写不写”
// 写得出这两行的字 → 时长槽 { k, ptr, dur: { ladder, sep, scale } }。几处都说得通的都记上（alt）；0 写不写、补不补零拿每一行核出来（见 tree.js 的 reconcile）。
// 只在开关开着时认
function durSlot(va, vb, ctx) {
  if (!ctx.text) return null;
  if (va === vb || !/^\D*\d/.test(va) || !/^\D*\d/.test(vb)) return null;
  const a = ops.dur.parse(va), b = ops.dur.parse(vb);
  if (!a || !b || a.pre !== b.pre || a.suf !== b.suf || (a.sep !== null && b.sep !== null && a.sep !== b.sep)) return null;
  const ladder = ops.dur.ladder(a, b);
  if (!ladder) return null;
  const [mine, theirs] = valueLists(ctx), places = [];
  for (const [key, la] of mine) {
    const lb = theirs.get(key);
    if (!lb) continue;
    const sp = key.indexOf(' ');
    for (const scale of [1000, 1]) { // 毫秒、秒
      const fitsA = la.filter((v) => ops.dur.ways(v / scale, ladder, a.groups).length), fitsB = lb.filter((v) => ops.dur.ways(v / scale, ladder, b.groups).length);
      if (fitsA.length && fitsB.length) places.push({ k: +key.slice(0, sp), ptr: key.slice(sp + 1), scale });
    }
  }
  if (!places.length && !ctx.rel) return null;
  if (ctx.rel) { // 行里还说得通的一种：两个时间值的差（开始、结束）。几对都记上，拿每一行核（见 tree.js 的 reconcile）
    const ptrs = (side) => [...new Set(ops.dateListOf(ctx, side).filter((d) => d.k === ctx.arrK).map((d) => d.ptr))];
    const ta = ptrs('A'), tb = new Set(ptrs('B'));
    for (let i = 0; i < ta.length; i++) for (let j = i + 1; j < ta.length; j++) if (tb.has(ta[i]) && tb.has(ta[j])) places.push({ k: ctx.arrK, ptr: ta[i], ptr2: ta[j] });
  }
  if (!places.length) return null;
  if (places.length > 1 && !ctx.rel) return null;
  places.sort((x, y) => x.k - y.k || (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : 0));
  const f = places[0], slot = { k: f.k, ptr: f.ptr, dur: { ladder, sep: a.sep === null ? b.sep : a.sep } };
  if (f.ptr2 !== undefined) slot.ptr2 = f.ptr2; else slot.dur.scale = f.scale;
  if ([a, b].some((p) => p.groups.some((g) => g.d.length > 1 && g.d[0] === '0'))) slot.dur.pad = true;
  if (places.length > 1) slot.alt = places.slice(1).map((p) => (p.ptr2 !== undefined ? [p.k, p.ptr, null, p.ptr2] : [p.k, p.ptr, p.scale]));
  ctx.numSlots = (ctx.numSlots || 0) + 1;
  return [].concat(a.pre ? [a.pre] : [], [slot], a.suf ? [a.suf] : []);
}
// 两边都是“时间写出来的字”（2026/12/10 18:02:14、12-10 18:02 这样的）：答复里同一个值（时间上的一刻）、同一种写法 → 时间槽 { k, ptr, date: 写法 }。
// 写法从常见的那些里认，两份都得对得上。只认出一种才算数；认出好几种的（12/10 分不清是月日还是日月），在列表里再拿每一行核，不在列表里的不认。
// 行里的值从数组的所有元素里找（换了数据的那份，页面上的次序会变）
const DATEY = (t) => /^\d{1,4}([^\w]\d{1,4})+/.test(t) || /^[A-Za-z]{3,9}\.? ?\d{1,2}\b/.test(t) || /^\d{1,2} [A-Za-z]{3,9}\b/.test(t) || /^\d{4}年/.test(t); // 像时间写出来的字：2026/12/10 18:02、12-10 18:02、Dec 10、10 Dec、2026年…
// 这一份的答复里所有“时间上的一刻”和它们的位置。行里是这个答复数组的各个元素（指针相对元素）；整页是各个接口。算一次记在 ctx 上
function dateListOf(ctx, side) {
  const tz = ctx.tzMin || 0, cache = side === 'B' ? 'dateListB' : 'dateListA';
  if (!ctx[cache]) {
    const out = [];
    const walk = (v, k, ptr) => {
      const ms = ops.epochMs(v, tz);
      if (ms !== null) { out.push({ k, ptr, ms }); return; }
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, k, ptr + '/' + i));
      else if (v && typeof v === 'object') for (const key of Object.keys(v)) walk(v[key], k, ptr + '/' + escKey(key));
    };
    const list = ctx.rel ? [(side === 'B' ? ctx.elemsB : ctx.elemsA).map((e) => ({ data: e, k: ctx.arrK }))] : (side === 'B' ? ctx.B : ctx.A).apis.map((x, k) => [{ data: x.data, k }].concat((x.more || []).map((data) => ({ data, k }))));
    for (const group of list) for (const { data, k } of group) if (data !== undefined) walk(data, k, '');
    ctx[cache] = out;
  }
  return ctx[cache];
}
// 写法的骨架（数字都换成 #）：只跟文字骨架相同的写法比，省得每个值把上百种写法都写一遍。带月份名字的写法（Dec 10）总是比
const TPL_SKEL = new Map();
const skelOf = (t) => t.replace(/\d+/g, '#');
const tplSkel = (x) => { let r = TPL_SKEL.get(x); if (r === undefined) { r = skelOf(zoneLib.format({ y: 2026, mo: 1, d: 2, h: 3, mi: 4, s: 5 }, x)); TPL_SKEL.set(x, r); } return r; };
const partsAt = (tzMin) => (ms) => { const d = new Date(ms + tzMin * 60000); return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }; };
// 这一份（A）的答复里像时区的字串，和另一份同一个位置上的值：页面的时间常常照它写。算一次记下。
// 同一个地址取了好几次的，各次的值都算（页面上用的不一定是最后一次的）：同一个位置上两份各自的值两两配对
const ZONE_LISTS = new WeakMap();
function zoneListOf(ctx) {
  const A = ctx.A, B = ctx.B;
  let byB = ZONE_LISTS.get(A);
  if (!byB) { byB = new Map(); ZONE_LISTS.set(A, byB); }
  if (!byB.has(B)) {
    const collect = (rec) => { // 位置 → 这几次取到的、像时区名的各个值
      const map = new Map();
      const walk = (v, k, ptr) => {
        if (typeof v === 'string') { if (zoneLib.valid(v)) { const key = k + ' ' + ptr, l = map.get(key) || []; if (l.length < 3 && !l.includes(v)) l.push(v); map.set(key, l); } return; }
        if (Array.isArray(v)) v.forEach((x, i) => walk(x, k, ptr + '/' + i));
        else if (v && typeof v === 'object') for (const key of Object.keys(v)) walk(v[key], k, ptr + '/' + escKey(key));
      };
      for (let k = 0; k < rec.apis.length; k++) { const api = rec.apis[k]; if (api.data === undefined) continue; walk(api.data, k, ''); for (const d of api.more || []) walk(d, k, ''); }
      return map;
    };
    const mine = collect(A), theirs = collect(B), out = [];
    for (const [key, la] of mine) { // 另一份这个位置上没有时区名的（b: null）：这一份的时间按它写、另一份的没法按它写——对不上，不认
      if (out.length >= 16) break;
      const sp = key.indexOf(' '), k = +key.slice(0, sp), ptr = key.slice(sp + 1), lb = theirs.get(key) || [null];
      for (const a of la) for (const b of lb) out.push({ k, ptr, a, b });
    }
    byB.set(B, out);
  }
  return byB.get(B);
}
function dateSlot(va, vb, ctx) {
  if (!DATEY(va) || !DATEY(vb)) return null;
  const tz = ctx.tzMin || 0, listA = dateListOf(ctx, 'A'), listB = dateListOf(ctx, 'B');
  const bAt = new Map();
  for (const d of listB) { const key = d.k + ' ' + d.ptr; if (bAt.has(key)) bAt.get(key).push(d); else bAt.set(key, [d]); }
  const sk = skelOf(va), tpls = ops.DATE_TPLS.filter((x) => /MMM/.test(x) || tplSkel(x) === sk);
  if (!tpls.length) return null;
  const fit = (pa, pb) => { // pa / pb：两边各自“这一刻的墙上时间”。返回对得上的候选（同一个接口、同一个指针、同一种写法）
    const out = [], seen = new Set(), ca = new Map(), cb = new Map();
    const parts = (c, f, ms) => { let w = c.get(ms); if (!w) { w = f(ms); c.set(ms, w); } return w; };
    for (const d of listA) {
      const others = bAt.get(d.k + ' ' + d.ptr) || [];
      if (!others.length) continue;
      const t = tpls.filter((x) => zoneLib.format(parts(ca, pa, d.ms), x) === va);
      if (!t.length) continue;
      const t2 = t.filter((x) => others.some((o) => zoneLib.format(parts(cb, pb, o.ms), x) === vb));
      const key = d.k + ' ' + d.ptr + ' ' + t2.join('|');
      if (t2.length && !seen.has(key)) { seen.add(key); out.push({ k: d.k, ptr: d.ptr, t: t2 }); }
    }
    return out;
  };
  let cands = fit(partsAt(tz), partsAt(tz)), zone = null; // 先按页面自己的时区认
  if (!cands.length) { // 认不出：时间是不是照答复里的时区设置写的（两份的设置不一样——第二份换了数据，或者两个账号的设置不同）
    const hits = [];
    for (const z of zoneListOf(ctx)) { if (!z.b) continue; const c = fit((ms) => zoneLib.wall(z.a, ms), (ms) => zoneLib.wall(z.b, ms)); if (c.length) hits.push({ z, c }); }
    if (hits.length > 1) return null; // 好几处设置都说得通：说不清跟哪一处走
    if (hits.length === 1) { zone = hits[0].z; cands = hits[0].c; }
  }
  if (!cands.length) return null;
  const groups = new Map(); // 几个值都对得上时，写法相同的归成一组；最大的那组明显最大才算（不然说不清是哪个值）
  for (const c of cands) { const key = c.t.join('|'); groups.set(key, (groups.get(key) || []).concat([c])); }
  const ranked = [...groups.values()].sort((x, y) => y.length - x.length);
  if (ranked.length > 1 && ranked[0].length === ranked[1].length) return null;
  const best = ranked[0];
  // 对得上的写法里，把“只是补零不补零”的那几种并成一种：两份里各部分凑巧都不小于 10 时才分不出来，取补零的（最常见）
  const pad = (t) => (t.match(/MM|DD|HH|mm|ss/g) || []).length, bare = (t) => t.replace(/MM|DD|HH|mm|ss/g, (x) => x[0]);
  let t = best[0].t.slice().sort((x, y) => pad(y) - pad(x));
  if (new Set(t.map(bare)).size > 1 && !ctx.rel) return null; // 真是两种写法：说不清
  if (new Set(t.map(bare)).size === 1) t = [t[0]];
  best.sort((x, y) => x.k - y.k || (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : 0));
  const slot = { k: best[0].k, ptr: best[0].ptr, date: t[0] };
  if (zone) { slot.zone = [zone.k, zone.ptr]; ops.ZONE_USED.set(slot, { a: zone.a, b: zone.b }); } // 时间照答复里的时区设置写：填的时候取这个人自己的设置
  if (t.length > 1) slot.dateAlts = t.slice(1); // 真是两种写法、又在列表里：拿每一行核
  if (best.length > 1) slot.alt = best.slice(1).map((c) => [c.k, c.ptr]);
  ctx.dateSlots = (ctx.dateSlots || 0) + 1;
  return slot;
}
// 答复里的值在页面上只露出一截（头像上的首字母、截短的名字）：两边同一个指针的值、同一个位置上的那几个字。
// 记成带起止位置的槽，填的时候照这个位置取访客自己的值。前后相同的文字照原样留下，但两边的值在同一位上字相同时分界往两边挪：
// 不然固定文字里会留下数据的字（两个账号同姓：“张三”“赵四”显示的前 4 个字母一样）。
// 好几个值都对得上时都记下（alt，四项：接口、指针、起、止）：填的时候它们对这个人的说法一致才填；列表里的行还会拿每一行再核一遍
function cutSlot(va, vb, ctx) {
  let pre = 0;
  while (pre < va.length && pre < vb.length && va[pre] === vb[pre]) pre++;
  let suf = 0;
  while (suf < va.length - pre && suf < vb.length - pre && va[va.length - 1 - suf] === vb[vb.length - 1 - suf]) suf++;
  const ma = va.slice(pre, va.length - suf), mb = vb.slice(pre, vb.length - suf);
  if (!ma || !mb || ma === mb || ma.length > 80 || mb.length > 80) return null;
  const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : null);
  // 这一段在另一份答复里的值：行里，数组的哪个元素里有它都算（换了数据的那份，页面上的次序会变）
  const dataB = (k, ptr) => (ctx.rel ? (ctx.elemsB || [ctx.elemB]).map((e) => str(getPtr(e, ptr))).filter((x) => x !== null) : ctx.B.apis[k] && ctx.B.apis[k].data !== undefined ? [str(getPtr(ctx.B.apis[k].data, ptr))].filter((x) => x !== null) : []);
  const turn = (x, tf) => (tf === 'up' ? x.toUpperCase() : tf === 'lo' ? x.toLowerCase() : x);
  const L = Math.max(ma.length, mb.length); // 露出的长度：一边的值比它短时，露出到值的末尾为止
  const low = ma.toLowerCase(), cands = [];
  for (const [text, list] of ctx.exA) {
    if (text.length < ma.length) continue;
    const tl = text.toLowerCase();
    for (let at = tl.indexOf(low); at >= 0; at = tl.indexOf(low, at + 1)) {
      for (const { k, ptr, arr } of list) {
        // 页面可能把这一截转成了大写、小写、首字母大写：两边都得是同一个转法转出来的（两边露出的长短可以不同：一边的值比截的长度短，露出到值的末尾为止）
        const tfOf = (o) => { const as = text.substr(at, L), bs = o.substr(at, L); return as === ma && bs === mb ? '' : as.toUpperCase() === ma && bs.toUpperCase() === mb ? 'up' : as.toLowerCase() === ma && bs.toLowerCase() === mb ? 'lo' : ops.CAP(as) === ma && ops.CAP(bs) === mb ? 'cap' : null; };
        const hits = dataB(k, ptr).map((o) => ({ o, tf: tfOf(o) })).filter((x) => x.tf !== null);
        if (!hits.length) continue;
        const other = hits[0].o, tf = hits[0].tf;
        let i = at, j = at + L, pa = pre, pb = pre, sa = va.length - suf, sb = vb.length - suf; // 露出的是值的 [i, j)：两边文字里从 pa、pb 起，到 sa、sb 止
        for (;;) { // 两边的值在同一位上字一样，分界就能挪：挪到露出得最多的地方——固定的文字里不留数据的字
          let moved = false;
          if (i > 0 && pa > 0 && pb > 0 && i - 1 < other.length && turn(text[i - 1], tf) === va[pa - 1] && turn(other[i - 1], tf) === vb[pb - 1]) { i--; pa--; pb--; moved = true; }
          if (j < text.length && j < other.length && sa < va.length && sb < vb.length && turn(text[j], tf) === va[sa] && turn(other[j], tf) === vb[sb]) { j++; sa++; sb++; moved = true; }
          if (!moved) break;
        }
        cands.push({ k, ptr, arr, cut: [i, j], tf, pre: va.slice(0, pa), suf: va.slice(sa) });
      }
    }
  }
  // 只留露出得最多的候选：对的那个值总能挪到真正的分界上，碰巧对上的值要两边同时再对上才挪得动。露出得少的，是把分界上的字当成了固定文字。
  // 一样多的里面：不在数组里的优先，再按指针先后
  const longest = cands.reduce((m, c) => Math.max(m, c.cut[1] - c.cut[0]), 0), full = cands.filter((c) => c.cut[1] - c.cut[0] === longest), plain = full.filter((c) => !c.arr);
  const top = plain.length ? plain : full;
  top.sort((x, y) => x.k - y.k || (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : x.cut[0] - y.cut[0]));
  if (!top.length) return null;
  const f = top[0], slot = { k: f.k, ptr: f.ptr, cut: f.cut };
  if (f.tf) slot.tf = f.tf;
  if (top.length > 1) slot.alt = top.slice(1).map((c) => [c.k, c.ptr, c.cut[0], c.cut[1], c.tf]);
  ctx.cuts++;
  return [].concat(f.pre ? [f.pre] : [], [slot], f.suf ? [f.suf] : []);
}
// 两个值 → 槽。返回：字符串（固定）| { k, ptr } | [段…]；对不上时丢掉这一格（ops.DROP），这个属性留不留得住由调用方定
function bindValue(va, vb, ctx, at) {
  if (ctx.A.blocked.has(va) || ctx.B.blocked.has(vb)) ops.rejectAt(ctx, 'blocked', at); // 口令、正文一类的值：不做成槽，也不留下。属性里带着它的（输入框的值一类的），这一页同样不共用
  if (va === vb) { const core = slotify(va, ctx); ctx.slots += slotCount(core); return core; } // 值相同也可能有槽：里面来自接口答复的那几段
  const hit = bindDiff(va, vb, ctx);
  if (hit) { ctx.slots++; return hit; }
  return ops.DROP;
}
// 页面上自己走的时钟：“2026-12-10 14:30:48”一类的字。两次收页隔着几秒，它必然对不上；它也不是数据。
// 这样的一格不留在样子里：留空、记下格式（填的时候写成 data-rbi-clock），访客的固定脚本照访客自己的时间填上、每秒走。
// 认它要严：两边都是规规整整的日期时间（不带别的字），而且都离收页那一刻不远（10 分钟内）。离得远的照旧当“对不上”
const CLOCK = [
  [/^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/, 'y-m-d h:i:s'],
  [/^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})$/, 'y-m-d h:i'],
  [/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/, 'y/m/d h:i:s'],
  [/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2})$/, 'y/m/d h:i'],
  [/^(\d{4})年(\d{1,2})月(\d{1,2})日 (\d{1,2}):(\d{2}):(\d{2})$/, 'y年m月d日 h:i:s'],
  [/^(\d{4})年(\d{1,2})月(\d{1,2})日 (\d{1,2}):(\d{2})$/, 'y年m月d日 h:i'],
  [/^(\d{1,2}):(\d{2}):(\d{2})$/, 'h:i:s'],
  [/^(\d{1,2}):(\d{2})$/, 'h:i'],
];
function clockTime(text, ctx) { // 一段文字 → { t: 时刻, fmt: 写法 }；不像时钟、或离现在太远的 → null
  const got = clockParse(text, ctx.tzMin, ctx.now);
  if (!got || Math.abs(got.t - (ctx.now === undefined ? Date.now() : ctx.now)) > 10 * 60000) return null;
  return Object.assign(got, { fmt: clockFmt(got, null) });
}
// 写法：照各部分有没有补零。只看一段的话，各部分碰巧都是两位数就看不出页面补不补零——再拿另一段（里面的个位数）一起看
function clockFmt(a, b) {
  return a.parts.map((x) => {
    const gi = a.group[x];
    if (gi === undefined) return x;
    if (x === 'y') return 'YYYY';
    return (a.g[gi].length < 2 || (b && b.g[gi].length < 2)) && a.plain[x] ? a.plain[x] : a.long[x];
  }).join('');
}
function clockParse(text, tzMin, nowMs) { // 只看像不像规规整整的日期时间
  const tz = (tzMin || 0) * 60000;
  const nowTz = new Date((nowMs === undefined ? Date.now() : nowMs) + tz); // 页面时区下的“今天”（只有时分秒的写法用）：取抠样子那一刻
  for (const [re, pat] of CLOCK) {
    const m = re.exec(text);
    if (!m) continue;
    const withDate = pat[0] === 'y', withSec = pat.endsWith(':s');
    const g = m.slice(1);
    const date = withDate ? g.slice(0, 3).map(Number) : [nowTz.getUTCFullYear(), nowTz.getUTCMonth() + 1, nowTz.getUTCDate()];
    const time = (withDate ? g.slice(3) : g).map(Number);
    const [y, mo, d] = date, h = time[0], mi = time[1], s = withSec ? time[2] : 0;
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && s <= 59)) return null;
    const t = Date.UTC(y, mo - 1, d, h, mi, s) - tz;
    return { t, pat, parts: pat.split(/([a-z]+)/), group: withDate ? { y: 0, m: 1, d: 2, h: 3, i: 4, s: 5 } : { h: 0, i: 1, s: 2 }, g, long: { m: 'MM', d: 'DD', h: 'HH', i: 'mm', s: 'ss' }, plain: { m: 'M', d: 'D', h: 'H' }, withDate, withSec };
  }
  return null;
}
// 两份上的字各是哪一刻。z 是答复里的时区设置（两份的字各在各自那次的时区里写的）；没有就按页面自己的时区
const instants = (a, b, ctx, z) => {
  if (!z) return [a.t, b.t];
  const now = ctx.now === undefined ? Date.now() : ctx.now;
  const at = (p, name) => zoneLib.instant(name, p.withDate ? { y: +p.g[0], mo: +p.g[1], d: +p.g[2], h: +p.g[3], mi: +p.g[4], s: p.withSec ? +p.g[5] : 0 } : Object.assign(zoneLib.wall(name, now), { h: +p.g[0], mi: +p.g[1], s: p.withSec ? +p.g[2] : 0 }));
  return [at(a, z.a), at(b, z.b)];
};
// 页面的时钟，两种：
//   1 从答复里的“服务器时间”起走的：真实的那份离现在十分钟以内，两份的字各自跟答复里同一个位置的时间差得不多、差的量也差不多（都是收页时走掉的那一两秒）。
//     一个账号收两次时第二份的数据挪到了别的日子，它的起点也跟着挪了——第二份上的字离现在很远。
//     这种在答复里有同一个位置的值，通常是按时间槽绑上了的（绑上以后再标 data-rbi-live，见 alignText）；对不上时间槽的才走这里
//   2 照访客自己的时间走的：两份上的字都离收的时候不远
// 各按“页面自己的时区”和“答复里的时区设置”试。是时钟返回 { clock: 写法, zone?: [接口, 指针] }，不是返回 null
function clockKind(kind, ca, cb, ctx) {
  const a = clockParse(ca, ctx.tzMin, ctx.now), b = clockParse(cb, ctx.tzMin, ctx.now);
  if (!a || !b || a.pat !== b.pat) return null; // 同一种写法（骨架相同；补不补零下面合起来认）
  const now = ctx.now === undefined ? Date.now() : ctx.now, fresh = (t) => now - t > -10 * 60000 && now - t <= 30 * 60000; // 离抠样子这一刻不远：两份是紧接着收的，最多往前半小时；往后十分钟以内（时钟不会走到未来）。
  // 窗口不能宽：时间按设置里的时区写的，按页面时区读会差出好几个小时
  const hit = (ta, tb) => {
    if (!fresh(ta) || (kind === 1 && Math.abs(ta - now) > 10 * 60000)) return false; // 从答复里的时间起走的：真实的那份离现在十分钟以内
    if (fresh(tb)) return true;
    if (kind === 2) return false;
    const near = (ms, t) => Math.abs(ms - t) <= 10 * 60000;
    return dateListOf(ctx, 'A').some((x) => near(x.ms, ta) && dateListOf(ctx, 'B').some((y) => y.k === x.k && y.ptr === x.ptr && near(y.ms, tb) && Math.abs((ta - x.ms) - (tb - y.ms)) <= 5000));
  };
  const run = (z) => { const t = instants(a, b, ctx, z); return t[0] !== null && t[1] !== null && hit(t[0], t[1]); };
  if (run(null)) return { clock: clockFmt(a, b) }; // 先按页面自己的时区认
  for (const z of zoneListOf(ctx)) if (z.b && run(z)) return { clock: clockFmt(a, b), zone: [z.k, z.ptr] }; // 再看是不是照答复里的时区设置写的
  return null;
}
// 相对时间：离收页那一刻多久（"5 minutes ago"、"3小时前"）。访客看的时候早就不对了——不留，也不做成槽
const RELATIVE = /^(?:(?:\d+|a few|a couple(?: of)?|an?|one|few|several|couple(?: of)?)\s*(?:se?c(?:ond)?s?|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?|yrs?)|in \d+\s*(?:se?c(?:ond)?s?|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?)|just now|a moment ago|(?:\d+|几|半)\s*(?:秒|分钟|分|小时|天|日|周|星期|个月|月|年)(?:之?前|后)|刚刚|刚才)(?:\s*ago)?$/i;
// 行里的相对时间（docs/twelve-hours.md 第 3 条）：不留收页那一刻的字，认出它是这一行的答复里哪个时间值、照哪种单位写的，由访客的脚本照他自己的时间填
// 一段字里的数字和它的写法：数字换成 #（“3 小时前” → n = 3、写法“# 小时前”；“in 2 days” → 写法“in # days”）。写法跟着数据认，不写进固定脚本。
// “几”“半”开头的说不清是多久：不认
const relParts = (t) => { const m = /(\d+)/.exec(String(t)); return m && !/[几半]/.test(t) ? { n: +m[1], key: t.slice(0, m.index) + '#' + t.slice(m.index + m[1].length) } : null; };
const REL_SCALES = [1000, 60000, 3600000, 86400000, 604800000, 2629800000, 31557600000]; // 秒、分、时、天、周、月（30.44 天）、年各是多少毫秒
// 这个时间值离 now 多久，照哪几种单位写出来正好是 n：收页到抠样子隔了几秒、页面画得早一点晚一点，差一点算对（秒差得多些）
const relFit = (ms, n, now) => { const d = Math.abs(now - ms), out = []; for (const scale of REL_SCALES) { const v = Math.floor(d / scale); if (Math.abs(v - n) <= (scale < 60000 ? 20 : 1)) out.push(scale); } return out; };
// 一个答复元素里所有“时间上的一刻”和它们的位置
const relTimes = (e, tz) => { const out = []; (function w(v, ptr) { const ms = ops.epochMs(v, tz, true); if (ms !== null) { out.push({ ptr, ms }); return; } if (Array.isArray(v)) v.forEach((x, i) => w(x, ptr + '/' + i)); else if (v && typeof v === 'object') for (const k of Object.keys(v)) w(v[k], ptr + '/' + escKey(k)); })(e, ''); return out; };
// 底行上的字说得通的时间值的位置。底行是答复里的哪个元素不知道（页面自己排了次序，头一行不是头一个元素），所以两份各自的哪个元素上有它都算——
// 两边同一个位置，各自的数各自照某种单位对得上。哪一个真是对的，拿每一行再核（见 relRows）
function relSlot(ca, cb, ctx) {
  if (!ctx.rel || !ctx.elemsA || !ctx.elemsA.length || !ctx.elemsB || !ctx.elemsB.length || ctx.now === undefined) return null;
  const pa = relParts(ca), pb = relParts(cb);
  if (!(RELATIVE.test(ca) && RELATIVE.test(cb))) return null; // 底行上是“刚刚”这一类没有数字的也往下走：位置先放宽，拿每一行核的时候再定
  const now = ctx.now, tz = ctx.tzMin || 0, theirs = new Set();
  for (const e of ctx.elemsB) for (const { ptr, ms } of relTimes(e, tz)) if (!theirs.has(ptr) && (pa && pb ? relFit(ms, pb.n, now).length : true)) theirs.add(ptr);
  const ptrs = [];
  for (const e of ctx.elemsA) for (const { ptr, ms } of relTimes(e, tz)) if (theirs.has(ptr) && !ptrs.includes(ptr) && (pa && pb ? relFit(ms, pa.n, now).length : true)) ptrs.push(ptr);
  return ptrs.length ? { k: ctx.arrK, ptr: ptrs[0], rel: { ptrs } } : null; // 几个位置都说得通时先记着头一个，拿每一行核完了再定
}
function alignText(na, nb, ctx, at) {
  const ta = String(na.v), tb = String(nb.v);
  const ca = ta.trim(), cb = tb.trim();
  if (!ca && !cb) return { t: 'text', v: ta };
  if (ca || cb) ctx.textCells++; // 有字的一格（判断“对不上的占了大半”用）
  const pre = ta.slice(0, ta.length - ta.trimStart().length), suf = ta.slice(ta.trimEnd().length);
  if (RELATIVE.test(ca) || RELATIVE.test(cb)) { // 相对时间：不留收页那一刻的字。行里的认出它是哪个时间值照哪种单位写的，由访客的脚本照他自己的时间填（见 relSlot、relRows）；认不出的这一格留空
    const rel = RELATIVE.test(ca) && RELATIVE.test(cb) ? relSlot(ca, cb, ctx) : null;
    if (!rel) { ctx.blanked++; if (ctx.blanked <= 20) ops.note(ctx, at, 'blank-text', ' relative'); return { t: 'blank' }; }
    ctx.slots++;
    return { x: [].concat(pre ? [pre] : [], [rel], suf ? [suf] : []) };
  }
  if (ctx.A.blocked.has(ca) || ctx.B.blocked.has(cb)) ops.rejectAt(ctx, 'blocked', at); // 口令、正文一类的值：不做成槽。页面上看得到它的，这一页不共用（各看各的）
  let core, withSpace = false;
  if (ca === cb) { core = ctx.rel && !ctx.exA.has(ca) ? shortSlot(ca, cb, ctx) : null; if (!core) core = slotify(ca, ctx); ctx.slots += slotCount(core); } // 行里一个字的值两份一样：也是数据，不能当固定文字留下
  else {
    core = bindDiff(ca, cb, ctx);
    if (!core && (ta !== ca || tb !== cb) && (core = bindDiff(ta, tb, ctx))) withSpace = true; // 带着头尾的空白再对一次：截出来的那一截末尾是空白时，去掉以后两边长短就不一样了
    const bare = !ctx.rel && pre === '' && suf === ''; // 整页里（不在列表行里——行里的时间是数据）、整段就是一个日期时间
    // 整段就是个日期时间，却只对上了答复里某个值的一两截：碰巧的（时钟的秒数跟答复里时间戳的同一位数字一样）。不算绑上了，下面当时钟再看一次
    const cut = (c) => (Array.isArray(c) ? c : [c]).some((x) => x && typeof x === 'object' && x.cut && !x.date); // 对上的只是一截
    if (core && bare && cut(core) && clockParse(ca, ctx.tzMin, ctx.now) && clockParse(cb, ctx.tzMin, ctx.now)) core = null;
    if (!core) {
      const clock = bare ? clockKind(1, ca, cb, ctx) || clockKind(2, ca, cb, ctx) : null; // 对不上：看看是不是时钟（从答复里的时间起走、又对不上时间槽的；照访客自己的时间走的）
      if (clock) { ctx.clocks++; return clock; }
      ctx.blanked++; // 两次不一样、又对不到答复的哪个值：页面自己算出来的字（照状态写的标签、格式化过的数字）。这一格留空，整页其余部分照常抠
      if (ctx.blanked <= 20) ops.note(ctx, at, 'blank-text', ' ' + ops.describe(ctx, at));
      return { t: 'blank' };
    }
    if (bare && core && typeof core === 'object' && core.date && clockKind(1, ca, cb, ctx)) core.live = true; // 这一格收的时候差不多就是“现在”（答复里的服务器时间一类的）：多半是页面上走的时钟。
    // 照数据填，元素上记一下（data-rbi-live）；访客的脚本看填进去的时间是不是也差不多是现在——是就每秒走，早就过去了就照原样留着（上一次登录一类的数据）
    ctx.slots++;
  }
  if (typeof core === 'string') {
    const clock = !ctx.rel && core === ca && clockTime(ca, ctx) && clockTime(cb, ctx) ? clockTime(ca, ctx).fmt : ''; // 值相同、又不是答复里的值：两次收在同一秒的时钟（列表行里的是数据，不当时钟）
    if (clock) { ctx.clocks++; return { clock }; }
    return core || pre || suf ? { t: 'text', v: pre + core + suf } : null;  }
  const segs = [].concat(pre && !withSpace ? [pre] : [], Array.isArray(core) ? core : [core], suf && !withSpace ? [suf] : []);
  return segs.length ? { x: segs } : null;
}

const elRun = (kids) => { // 这一层里的元素：按“同一个骨架挨着”分串，每串几行×几串（长的在前，最多 6 种）。排查用
  const h = new Map();
  let prev = null, n = 0;
  for (const k of kids) {
    const sk = k.tag ? html.skeleton(k) : null;
    if (sk && sk === prev) n++; else { if (n) h.set(n, (h.get(n) || 0) + 1); n = sk ? 1 : 0; prev = sk; }
  }
  if (n) h.set(n, (h.get(n) || 0) + 1);
  return [...h.entries()].sort((x, y) => y[0] - x[0]).slice(0, 6).map(([size, c]) => size + (c > 1 ? '×' + c : '')).join(',') || '-';
};
const skMix = (kids) => { // 这一层里的元素各有哪几种骨架、各几行（多的在前，最多 3 种）。排查用：只有标签
  const h = new Map();
  for (const k of kids) if (k.tag) { const sk = html.skeleton(k); h.set(sk, (h.get(sk) || 0) + 1); }
  return [...h.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([sk, c]) => sk.slice(0, 60) + '×' + c).join(';') || '-';
};
  ops.slotify = slotify;
  ops.shortSlot = shortSlot;
  ops.bindDiff = bindDiff;
  ops.dateListOf = dateListOf;
  ops.zoneListOf = zoneListOf;
  ops.dateSlot = dateSlot;
  ops.cutSlot = cutSlot;
  ops.bindValue = bindValue;
  ops.clockTime = clockTime;
  ops.clockFmt = clockFmt;
  ops.clockParse = clockParse;
  ops.clockKind = clockKind;
  ops.relSlot = relSlot;
  ops.numSlot = numSlot;
  ops.durSlot = durSlot;
  ops.numListOf = numListOf;
  ops.alignText = alignText;
  ops.slotCount = slotCount;
  ops.DATEY = DATEY;
  ops.TPL_SKEL = TPL_SKEL;
  ops.skelOf = skelOf;
  ops.tplSkel = tplSkel;
  ops.partsAt = partsAt;
  ops.ZONE_LISTS = ZONE_LISTS;
  ops.CLOCK = CLOCK;
  ops.instants = instants;
  ops.RELATIVE = RELATIVE;
  ops.relParts = relParts;
  ops.REL_SCALES = REL_SCALES;
  ops.relFit = relFit;
  ops.relTimes = relTimes;
  ops.elRun = elRun;
  ops.skMix = skMix;
};
