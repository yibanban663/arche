'use strict';
// 这一页往常有几个数据请求：边缘照自己转过的记着，只记个数。按“谁的角色 + 哪一页（路径的形态）”分开记，各留最近几次。
//   这个数交给引擎（任务上的 expectCalls）：还没到这个数，引擎等长的那个静止窗口；到了就是这一次平常的窗口（见 lib/capture.js 的 windowNow）。
//   宿主没开长窗口时这里的东西没人用。
//   为什么“最近几次都一样”才认：个数说小了，就会在最后几个请求还没发出去的时候不再等长的，拍下半截的页；说大不了——不到那个数就照长窗口等，只是慢。
//   个数时多时少的页（地图瓦片一类）认不出一个“往常”，就永远照长窗口等，和没有这回事一样快不了，也慢不了。
//   记的只有个数和“哪个角色、哪一页的形态”，不带页面上的字、不带地址。缺省只放在内存里：边缘重新起一遍就重新记。
//   两样可开的（都缺省关，边缘上分别是 RBI_CALLS_SOON、RBI_CALLS_FILE）：
//     soon   两回就认：记满两回就说，说的是最近几回里最大的那个。只会比看见过的回数大、不会小——少的那一回到不了它，照旧仔细等，拍不到半截；
//            到了大的那一回才只等短的。时多时少的页也就有一半的回数能快，另一半照旧等长的
//     file   记到盘上：边缘重新起一遍不用从头学。文件里连着源站外壳的指纹（setShell，见 edge.js 的 shellFingerprint）：对不上的不留——
//            源站换了版本，往常几个可能变了；以后核出来变了也全清
const fs = require('node:fs');
const path = require('node:path');

function createCallLog(opts) {
  const o = opts || {};
  const keep = o.keep > 0 ? Math.round(o.keep) : 8, need = o.need > 0 ? Math.round(o.need) : 3, maxKeys = o.maxKeys > 0 ? o.maxKeys : 4000;
  const soon = o.soon === true, least = soon ? Math.min(2, need) : need; // least：记满几回才可能说得准
  const file = o.file ? String(o.file) : '', saveMs = o.saveMs > 0 ? Math.round(o.saveMs) : 2000, say = typeof o.log === 'function' ? o.log : () => {};
  const log = new Map(); // 角色|页面形态 → 最近几次的个数（旧的在前）
  let shell = null, loaded = 0, timer = null, dirty = false;
  const expect = (key) => {
    const h = log.get(String(key || ''));
    if (!h || h.length < least) return null;
    const last = h.slice(-need);
    if (!soon) return last.every((n) => n === last[0]) ? last[0] : null;
    return Math.max.apply(null, last);
  };
  const put = (k, h) => { // 这一页的最近几次记下（多了的去掉）；页数到了上限，最早记的那一页让出来
    while (h.length > keep) h.shift();
    if (!log.has(k) && log.size >= maxKeys) log.delete(log.keys().next().value);
    log.set(k, h);
  };
  const save = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!file) return;
    dirty = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.tmp' + (process.env.RBI_WORKER_PREFIX ? ('.' + process.env.RBI_WORKER_PREFIX + process.pid) : '');
      fs.writeFileSync(tmp, JSON.stringify({ shell, at: Date.now(), log: Object.fromEntries(log) }));
      fs.renameSync(tmp, file);
    } catch (e) { dirty = true; say('calls not saved: ' + String((e && e.message) || e).slice(0, 80)); }
  };
  const later = () => { // 记完一回不马上写：隔一会儿再写，连着来的几回并成一次
    dirty = true;
    if (!file || timer) return;
    timer = setTimeout(() => { timer = null; if (dirty) save(); }, saveMs);
    if (typeof timer.unref === 'function') timer.unref();
  };
  const api = {
    // 这个人、这一页往常有几个数据请求。记的还不够、或者（缺省的规矩）最近几次不一样：null（说不准）
    expect,
    // 收完了一回：记下这一回转了几个（转给源站的、没转的都算——引擎那边数的是“问了几次”）
    note(key, calls) {
      const n = Math.round(Number(calls));
      if (!(n >= 0) || !Number.isFinite(n)) return;
      const k = String(key || '');
      put(k, (log.get(k) || []).concat([n]));
      later();
    },
    size: () => log.size,
    known: () => { let n = 0; for (const k of log.keys()) if (expect(k) !== null) n++; return n; }, // 已经说得准平常几个的有几页
    last: (key) => { const h = log.get(String(key || '')); return h && h.length ? h[h.length - 1] : null; }, // 上一回收页问了几个数据请求（这一页没记过：null）
    state: () => ({ keys: log.size, known: api.known(), loaded, file: !!file }), // keys：记着几页；loaded：这一回启动时从盘上读进来几页
    // 源站外壳的指纹（见 edge.js 的 shellFingerprint）。只在记到盘上时有用：头一回调用把盘上那份读进来（指纹一样才要；读盘之前就已经记下的几回接在后面，不丢），
    // 以后指纹变了（源站换了版本）就全清。没给 file：什么都不做
    setShell(fp) {
      if (!file) return;
      const now = fp ? String(fp) : '';
      if (shell !== null) {
        if (now === shell) return;
        shell = now;
        log.clear();
        loaded = 0;
        save();
        say('the shell changed: the usual numbers of data calls start over');
        return;
      }
      shell = now;
      let j = null;
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { j = null; }
      if (!j || typeof j !== 'object' || j.shell !== now || !j.log || typeof j.log !== 'object' || Array.isArray(j.log)) return;
      const mine = new Map(log);
      log.clear();
      for (const [k, v] of Object.entries(j.log)) {
        if (typeof k !== 'string' || !Array.isArray(v)) continue;
        const h = v.filter((n) => Number.isInteger(n) && n >= 0);
        if (h.length) put(k, h);
      }
      for (const [k, h] of mine) put(k, (log.get(k) || []).concat(h));
      loaded = log.size;
    },
    // 现在就写盘（平时记完一回隔一会儿再写）。没给 file：什么都不做
    flush: save,
    // 全清（清单、样子都不要了的时候一起，见 edge.js 的 /rbi/admin/forget）：内存里清，盘上马上也清
    clear() { log.clear(); loaded = 0; save(); },
  };
  return api;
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
