'use strict';
// 这一页往常有几个数据请求：边缘照自己转过的记着，只记个数。按“谁的角色 + 哪一页（路径的形态）”分开记，各留最近几次。
//   这个数交给引擎（任务上的 expectCalls）：还没到这个数，引擎等长的那个静止窗口；到了就是这一次平常的窗口（见 lib/capture.js 的 windowNow）。
//   宿主没开长窗口时这里的东西没人用。
//   为什么“最近几次都一样”才认：个数说小了，就会在最后几个请求还没发出去的时候不再等长的，拍下半截的页；说大不了——不到那个数就照长窗口等，只是慢。
//   个数时多时少的页（地图瓦片一类）认不出一个“往常”，就永远照长窗口等，和没有这回事一样快不了，也慢不了。
//   记的只有个数和“哪个角色、哪一页的形态”，不带页面上的字、不带地址。只放在内存里：边缘重新起一遍就重新记
function createCallLog(opts) {
  const o = opts || {};
  const keep = o.keep > 0 ? Math.round(o.keep) : 8, need = o.need > 0 ? Math.round(o.need) : 3, maxKeys = o.maxKeys > 0 ? o.maxKeys : 4000;
  const log = new Map(); // 角色|页面形态 → 最近几次的个数（旧的在前）
  return {
    // 这个人、这一页往常有几个数据请求。记的还不够、或者最近几次不一样：null（说不准）
    expect(key) {
      const h = log.get(String(key || ''));
      if (!h || h.length < need) return null;
      const last = h.slice(-need);
      return last.every((n) => n === last[0]) ? last[0] : null;
    },
    // 收完了一回：记下这一回转了几个（转给源站的、没转的都算——引擎那边数的是“问了几次”）
    note(key, calls) {
      const n = Math.round(Number(calls));
      if (!(n >= 0) || !Number.isFinite(n)) return;
      const k = String(key || ''), h = log.get(k) || [];
      h.push(n);
      if (h.length > keep) h.shift();
      if (!log.has(k) && log.size >= maxKeys) log.delete(log.keys().next().value);
      log.set(k, h);
    },
    size: () => log.size,
  };
}

// 这一回怎么等（边缘照这个给任务带东西）。long = 长窗口，short = 到齐之后只等这么久，base = 平常的静止窗口（都是毫秒）
//   长窗口没开（不比 base 大）：什么都不带，和以前一模一样——短的也不单开，学的时候要是拍了个半截，学到的个数就小了，会一直错下去
//   开着：往常几个还说不准 → 任务上带长窗口（学的时候仔细等）；说得准了 → 带 expectCalls，到了之后只等短的（short 不比 base 小就是平常的）
function plan(log, key, o) {
  const long = Number(o && o.long), base = Number(o && o.base), short = Number(o && o.short);
  if (!(long > base)) return {};
  const usual = log.expect(key);
  if (usual === null) return { quiet: long };
  const out = { expectCalls: usual };
  if (short < base) out.quiet = short;
  return out;
}

module.exports = { createCallLog, plan };
