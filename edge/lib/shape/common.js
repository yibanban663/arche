'use strict';
// 记录一份收下来的页、以及整页共用的常数。不负责对文字、对表格。
module.exports = function (ops) {
const html = ops.html;
const crypto = ops.crypto;
const { getPtr, W, findStr, flatten, escKey } = ops;
const MARK = ops.MARK;
const zoneLib = ops.zoneLib;
const EMPTY = [];
const DROP = Symbol('drop');
// 链接、资源地址一类的属性：填进去的值只许是站内路径的那一种
const URL_ATTR = new Set(['href', 'src', 'action', 'formaction', 'poster', 'data', 'xlink:href', 'background', 'cite', 'longdesc', 'usemap', 'ping']);
// 不能成为槽的键（口令、令牌一类的）
const DENY = new Set(['password', 'passwd', 'pwd', 'pass', 'secret', 'token', 'accesstoken', 'refreshtoken', 'idtoken', 'apikey', 'privatekey', 'credential', 'cookie', 'sessionkey', 'signature', 'salt', 'otp', 'captcha', 'authorization', 'clientsecret', 'secretkey', 'pw', 'passwordhash', 'newpassword', 'oldpassword']);
const DENY_SUFFIX = ['password', 'token', 'secret', 'apikey', 'privatekey'];
const IDENT = new Set(['/display_name', '/username']); // 登录结果里的这两项：别的接口里已经有了也记上（导航上的显示名绑得到登录结果）
const isDenyKey = (k) => { const n = String(k || '').toLowerCase().replace(/[^a-z0-9]/g, ''); return DENY.has(n) || DENY_SUFFIX.some((s) => n.endsWith(s) && n.length <= s.length + 8); };
// 会话一类的接口里的正文：不做槽
const MSG_API = /\/(messages?|conversations?|chats?|dialogs?)(\/|\?|$)/i;
const MSG_KEY = /^(content|body|text|message|msg|prompt|answer|response|output|input|reasoning|thinking|delta|chunks?|messages|html|markdown)$/i;
const LONG = 200; // 这么长的、或带换行的字符串当成正文：不做槽
const BUDGET_MS = 5000, PROBE_MS = 6000; // 抠一页最多占着边缘这么久；被拒以后再把拦着的几处找出来，最多再占这么久（毫秒）。过了，这一页先按人收
const denyFor = (pathname) => (key, v) => isDenyKey(key) || v.length >= LONG || v.indexOf('\n') >= 0 || (MSG_API.test(pathname) && MSG_KEY.test(String(key)));

function reject(reason, at, extra) {
  const e = new Error('shape rejected: ' + reason);
  e.reason = reason; e.at = at || '';
  if (extra && extra.api !== undefined) e.api = extra.api; // 只记接口名，不记查询串、不记业务原文
  if (extra && extra.info) e.info = String(extra.info).slice(0, 200); // 排查用的一句：只有个数、位置、参数的名字
  throw e;
}
const isWord = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';

// 被拒的位置长什么样——只给排查用的元数据：标签、类名、两边文字或属性值的长度、几个判断。不给文字本身
const FAKE_STR = MARK, FAKE_NUM = /(?:^|[^\d.])9\d{6,}(?:\.\d+)?(?![\d])/;
const kindOf = (t) => (!t ? 'empty' : /^[\s\d.,:;/%\-–—]*$/.test(t) ? 'num' : /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(t) || /^\d{1,2}:\d{2}/.test(t) ? 'datetime' : /\d/.test(t) ? 'digits+text' : 'text');
const script = (ch) => (/\p{Script=Han}/u.test(ch) ? 'han' : /[A-Z]/.test(ch) ? 'Lu' : /[a-z]/.test(ch) ? 'll' : /[0-9]/.test(ch) ? 'nd' : 'other');
// 时间上的一刻 → 毫秒：纪元秒、纪元毫秒，或 ISO 写法的字符串（没带时区的按页面自己的时区算）。
// 认的时候挑得严（1973 年起；别的数字不当时间是时间）；填的时候是时间槽了，数字不那么挑（大的当毫秒，别的当秒）
function epochMs(v, tzMin, any) {
  if (typeof v === 'number' && isFinite(v)) { if (any) return Math.abs(v) >= 1e11 ? v : v * 1000; if (v >= 1e8 && v < 4e9) return v * 1000; if (v >= 1e11 && v < 4e13) return v; return null; }
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(v);
  if (!m) return null;
  const z = m[7] ? (m[7] === 'Z' ? 0 : (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(-2))) * (m[7][0] === '-' ? -1 : 1)) : tzMin;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - z * 60000;
}
// 照写法把一刻写成字（按页面自己的时区：跟 UTC 差多少分钟）。YYYY MM M DD D HH H mm m ss s 是各个部分，别的照原样
function fmtMs(ms, tpl, tzMin) {
  const d = new Date(ms + tzMin * 60000);
  return zoneLib.format({ y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }, tpl);
}
// 常见的时间写法：月在前、日在前的都有（同一个值两种写法写出来一样的，只有月和日相同的日子）
const DATE_TPLS = (() => { const out = ['HH:mm:ss', 'H:m:s', 'HH:mm', 'H:m', 'MMM D, YYYY', 'D MMM YYYY', 'MMM D, YYYY HH:mm', 'MMM D HH:mm', 'MMM D', 'D MMM']; for (const d of ['YYYY-MM-DD', 'YYYY-M-D', 'YYYY/MM/DD', 'YYYY/M/D', 'YYYY.MM.DD', 'YYYY年M月D日', 'YYYY年MM月DD日', 'MM-DD', 'M-D', 'MM/DD', 'M/D', 'MM.DD', 'DD/MM/YYYY', 'D/M/YYYY', 'DD-MM-YYYY', 'DD/MM', 'D/M', 'DD-MM', 'D-M', 'DD.MM']) { out.push(d); for (const t of ['HH:mm:ss', 'H:m:s', 'HH:mm', 'H:m']) { out.push(d + ' ' + t); out.push(d + 'T' + t); } } return out; })();
// 排查用：这一段字是不是答复里某个“时间上的一刻”照某种写法写出来的。只出个数和写法的名字：date=这一份对上的个数/另一份在同一个位置也对上的个数 写法
function dateSource(ctx, ta, tb, tzMin) {
  // 只跟文字骨架相同的写法比（见 dateSlot），答复里的时刻列表算一次（见 dateListOf）：这一段是排查用的，不能比抠样子本身还贵
  // （行多、时间值也多的一张列表页：每留空一格就把所有时间值用七十几种写法各写一遍，一页抠了好几秒）
  const tpls = DATE_TPLS.filter((x) => /MMM/.test(x) || ops.tplSkel(x) === ops.skelOf(ta));
  if (!tpls.length) return ' date=0/0';
  let hitA = 0, hitBoth = 0;
  const names = new Set(), bAt = new Map();
  for (const d of ops.dateListOf(ctx, 'B')) { const key = d.k + ' ' + d.ptr; if (bAt.has(key)) bAt.get(key).push(d); else bAt.set(key, [d]); }
  for (const d of ops.dateListOf(ctx, 'A')) {
    const t = tpls.filter((x) => fmtMs(d.ms, x, tzMin) === ta);
    if (!t.length) continue;
    hitA++;
    names.add(t[0]);
    if ((bAt.get(d.k + ' ' + d.ptr) || []).some((o) => t.some((x) => fmtMs(o.ms, x, tzMin) === tb))) hitBoth++;
  }
  return ' date=' + hitA + '/' + hitBoth + (names.size ? ' ' + [...names].slice(0, 3).join('|') : '');
}
const skeleton = (t) => String(t == null ? '' : t).trim().slice(0, 24).replace(/[0-9]/g, '9').replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A').replace(/\p{Script=Han}/gu, 'C').replace(/[\u3040-\u30ff]/g, 'J').replace(/\s+/g, '_').replace(/[^9aACJ.,:;/%+\-_()#@*]/g, 'x'); // 一段字长什么样：数字 9、小写 a、大写 A、汉字 C、假名 J、空白 _，常用的标点留着，别的都是 x（排查用：看不出写了什么）
function describe(ctx, at) {
  try {
    const keyName = (ptr) => { const last = String(ptr).split('/').pop(); return /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(last) ? last : '#'; }; // 位置的最后一段是键名才给看
    const cls = (v) => typeof v === 'number' ? (v >= 1e8 && v < 4e9 ? 'sec' : v >= 1e11 && v < 4e13 ? 'ms' : 'num' + (v < 0 ? '-' : '') + String(Math.abs(v)).split('.')[0].length + (Number.isInteger(v) ? '' : '.5')) : typeof v !== 'string' ? 'x' : MARK.test(v) ? 'mark' : /^\d{4}-\d{2}-\d{2}$/.test(v) ? 'day' : /[Zz]$/.test(v) ? 'isoZ' : /[+-]\d{2}:?\d{2}$/.test(v) ? 'isoOff' : /^\d{4}-\d{2}-\d{2}[T ]/.test(v) ? 'iso' : 'str' + v.length; // 一个值是什么类型（只有类型和位数）
    const m = /^(.*?)(?:\[(@[^\]]+)\])?$/.exec(String(at || ''));
    const attr = m[2] ? m[2].slice(1) : '';
    const idx = m[1].split('/').filter((x) => x !== '').map(Number);
    const node = (doc) => {
      let n = { tag: '#doc', a: [], c: doc.c }, parent = null;
      for (const i of idx) { if (!Number.isInteger(i)) return {}; parent = n; n = shapeKids(n)[i]; if (!n) return {}; }
      return { n, parent };
    };
    const A = node(ctx.A.doc), B = node(ctx.B.doc), a = A.n, b = B.n;
    const layout = (par) => (par && par.tag ? shapeKids(par).map((c) => (c.tag ? 'e:' + c.tag.toLowerCase() : 't' + String(c.v).trim().length)).join('|') : '-'); // 这一层里各个子节点：文字多长、什么标签
    const text = (n) => (n ? (n.tag ? (n.c || []).filter((c) => !c.tag).map((c) => String(c.v)).join('') : String(n.v)) : '');
    const val = (n) => (attr && n && n.tag ? String(html.attr(n, attr) == null ? '' : html.attr(n, attr)) : text(n));
    const ta = val(a), tb = val(b);
    const kind = kindOf;
    const low = new Set();
    for (const s of ctx.A.low || (ctx.A.low = [...ctx.A.exact.keys()].map((x) => x.toLowerCase()))) low.add(s); // 算一次记在这一份上
    const head = (n) => (n && n.tag ? n.tag.toLowerCase() + (String(html.attr(n, 'class') || '').trim() ? '.' + String(html.attr(n, 'class')).trim().split(/\s+/).filter(Boolean).slice(0, 5).join('.') : '') : n ? '#text' : '-');
    const arrs = (ctx.A.arrays || []).map((x) => x.len).sort((x, y) => y - x); // 答复里各个数组有多长（只有个数）
    let more = '';
    if (!attr && ta.trim() && ta.trim() !== tb.trim()) {
      if (ta.trim().length <= 3) { // 很短的一段：答复里有几个值以这个字开头，其中几个在另一份的同一个位置也对得上
        let one = 0, both = 0;
        for (const [t, l] of ctx.A.exact) {
          if (!t[0] || t[0].toLowerCase() !== ta.trim()[0].toLowerCase()) continue;
          one++;
          if (l.some((q) => { const o = ctx.B.apis[q.k] && ctx.B.apis[q.k].data !== undefined ? getPtr(ctx.B.apis[q.k].data, q.ptr) : undefined; return typeof o === 'string' && o[0] && o[0].toLowerCase() === tb.trim()[0].toLowerCase(); })) both++;
        }
        more += ' starts=' + one + '/' + both + ' script=' + script(ta.trim()[0]) + '/' + script(tb.trim()[0]);
      }
      if (ta.trim().length >= 5) more += dateSource(ctx, ta.trim(), tb.trim(), ctx.tzMin);
      const sa = ta.trim(), sb = tb.trim(), pa = ctx.A.exact.get(sa) || EMPTY, pb = ctx.B.exact.get(sb) || [];
      const lastIdx = (q) => { const m2 = /(\d+)(?=\/|$)/.exec(String(q || '')); return m2 ? m2[1] : '-'; };
      more += ' exact=' + (pa.length ? 1 : 0) + '/' + (pb.length ? 1 : 0) + ' ptrs=' + pa.length + '/' + pb.length + ' pair=' + pa.filter((q) => pb.some((r) => r.k === q.k && r.ptr === q.ptr)).length + ' elem=' + lastIdx(pa.length ? pa[0].ptr : '-') + '/' + lastIdx(pb.length ? pb[0].ptr : '-');
      if (!pa.length) { // 不是答复里的值本身：是某个值的一截？只是大小写不同？
        let pre = 0, suf = 0, inner = 0, twin = null;
        for (const t of ctx.A.exact.keys()) {
          if (t.length > sa.length && t.startsWith(sa)) pre++; else if (t.length > sa.length && t.endsWith(sa)) suf++; else if (t.length > sa.length && t.indexOf(sa) >= 0) inner++;
          if (!twin && t.toLowerCase() === sa.toLowerCase()) twin = t;
        }
        more += ' partOf=' + pre + '/' + suf + '/' + inner;
        if (twin) { const pos = []; for (let i = 0; i < sa.length; i++) if (sa[i] !== twin[i]) pos.push(i); more += ' caseDiff=' + pos.length + '@' + pos.slice(0, 4).join(',') + ' lenDiff=' + (twin.length - sa.length); }
      }
      const when = (t) => { const q = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t); return q ? Math.round((Date.UTC(+q[1], +q[2] - 1, +q[3], +q[4], +q[5], +(q[6] || 0)) - (ctx.tzMin || 0) * 60000 - (ctx.now === undefined ? Date.now() : ctx.now)) / 360000) / 10 : 'x'; }; // 离现在几个小时
      more += ' layout=' + layout(A.parent) + '/' + layout(B.parent) + ' clock=' + when(sa) + '/' + when(sb) + 'h';
      if (when(sa) !== 'x' && when(sb) !== 'x') { // 离各自答复里最近的一个时间差几秒；两边最近的那两个在不在同一个位置
        const tz2 = ctx.tzMin || 0, ms2 = (t) => { const q = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t); return Date.UTC(+q[1], +q[2] - 1, +q[3], +q[4], +q[5], +(q[6] || 0)) - tz2 * 60000; };
        const bestOf = (list, t) => list.reduce((b, d) => (Math.abs(d.ms - t) < Math.abs(b.ms - t) ? d : b), { ms: Infinity, k: -1, ptr: '' });
        const la2 = ops.dateListOf(ctx, 'A'), lb2 = ops.dateListOf(ctx, 'B'), ba = bestOf(la2, ms2(sa)), bb = bestOf(lb2, ms2(sb));
        more += ' dates=' + la2.length + '/' + lb2.length + ' near=' + (isFinite(ba.ms) ? Math.round((ms2(sa) - ba.ms) / 1000) : 'x') + '/' + (isFinite(bb.ms) ? Math.round((ms2(sb) - bb.ms) / 1000) : 'x') + 's samePtr=' + (ba.k === bb.k && ba.ptr === bb.ptr ? 1 : 0);
        const at2 = (side, d) => { // 这个位置上的值：整页是各个接口；行里是这个答复数组的各个元素
          if (!ctx.rel) { const api = (side === 'B' ? ctx.B : ctx.A).apis[d.k]; return api && api.data !== undefined ? [getPtr(api.data, d.ptr)] : []; }
          return (side === 'B' ? ctx.elemsB : ctx.elemsA).map((e) => getPtr(e, d.ptr)).filter((v) => v !== undefined);
        };
        const bOf = new Map(lb2.map((d) => [d.k + ' ' + d.ptr, d])), mA2 = ms2(sa), mB2 = ms2(sb), bv = bOf.get(ba.k + ' ' + ba.ptr);
        const gapOf = (side, d, t) => at2(side, d).map((v) => epochMs(v, ctx.tzMin)).filter((ms) => ms !== null).map((ms) => Math.round((t - ms) / 1000)).sort((x, y) => Math.abs(x) - Math.abs(y))[0];
        more += ' src=' + (isFinite(ba.ms) ? ba.k + ':' + keyName(ba.ptr) + ':' + cls(at2('A', ba)[0]) + '+' + Math.round((mA2 - ba.ms) / 1000) : 'x') + (bv ? ' b=' + cls(at2('B', bv)[0]) + '+' + gapOf('B', bv, mB2) : ' b=none'); // 两边最近的那两个位置上的值是什么类型、这段字离它几秒
        let best2 = null; // 这段字两边差了多少：跟哪个位置的值两边差的一样
        for (const d of la2) { const e = bOf.get(d.k + ' ' + d.ptr); if (!e) continue; const gap = Math.abs((e.ms - d.ms) - (mB2 - mA2)); if (!best2 || gap < best2.gap) best2 = { gap, d, e }; }
        if (best2) more += ' shift=' + keyName(best2.d.ptr) + ':gap=' + Math.round(best2.gap / 1000) + 's+' + Math.round((mA2 - best2.d.ms) / 1000) + '/' + gapOf('B', best2.e, mB2);
        if (!ctx.rel) { // 答复里像时区的值（只记键名和类型）；第二份页面上假的字有几个在第二份的答复里
          let zones = 0; const tzKeys = [], bApi = (k) => (ctx.B.apis[k] && ctx.B.apis[k].data !== undefined ? ctx.B.apis[k].data : undefined);
          const walk2 = (v, k, ptr) => {
            if (typeof v === 'string') { if (!MARK.test(v) && v.length >= 3 && v.length <= 40) { try { new Intl.DateTimeFormat('en', { timeZone: v }); zones++; if (tzKeys.length < 8 && !tzKeys.some((q) => q.k === k && q.ptr === ptr)) tzKeys.push({ k, ptr }); } catch (e) {} } return; }
            if (!v || typeof v !== 'object') return;
            if (!Array.isArray(v) && tzKeys.length < 8 && /tz$|timezone|time_zone|zone$|utc|offset/i.test(String(ptr).split('/').pop()) && !tzKeys.some((q) => q.k === k && q.ptr === ptr)) tzKeys.push({ k, ptr });
            if (Array.isArray(v)) v.forEach((x, i) => walk2(x, k, ptr + '/' + i)); else for (const key2 of Object.keys(v)) walk2(v[key2], k, ptr + '/' + escKey(key2));
          };
          for (let k = 0; k < ctx.A.apis.length; k++) if (ctx.A.apis[k].data !== undefined) walk2(ctx.A.apis[k].data, k, '');
          if (zones || tzKeys.length) more += ' tz=zones:' + zones + (tzKeys.length ? ' ' + tzKeys.slice(0, 6).map((q) => keyName(q.ptr) + ':' + cls(getPtr(ctx.A.apis[q.k].data, q.ptr)) + '>' + cls(bApi(q.k) === undefined ? undefined : getPtr(bApi(q.k), q.ptr))).join(',') : '');
          let ft = 0, ff = 0; const walk3 = (n) => { if (!n) return; if (!n.tag) { const t = String(n.v || '').trim(); if (MARK.test(t)) { ft++; if (ctx.B.exact.has(t)) ff++; } return; } (n.c || []).forEach(walk3); };
          walk3(ctx.B.doc);
          more += ' fake=' + ff + '/' + ft;
        }
      }
    }
    return 'node=' + head(a) + (head(b) !== head(a) ? '/' + head(b) : '') + (attr ? ' attr=@' + attr : '') + ' len=' + ta.trim().length + '/' + tb.trim().length + ' shape=' + skeleton(ta) + '/' + skeleton(tb)
      + ' kids=' + (a && a.tag ? shapeKids(a).length : '-') + '/' + (b && b.tag ? shapeKids(b).length : '-')
      + (ta.trim() ? ' sameCI=' + (ta.trim().toLowerCase() === tb.trim().toLowerCase()) + ' fakeInB=' + FAKE_STR.test(tb) + ' fakeNumInB=' + FAKE_NUM.test(tb) + ' inJsonCI=' + low.has(ta.trim().toLowerCase()) + ' kind=' + kind(ta.trim()) + '/' + kind(tb.trim()) : '')
      + ' arrays=' + arrs.length + (arrs.length ? ' lens=' + arrs.slice(0, 8).join(',') : '')
      + (ctx.listNote && ctx.listNote.length ? ' notes=[' + ctx.listNote.slice(-3).map((x) => x.slice(0, 170)).join(' | ') + ']' : '') + more;
  } catch (e) { return 'node=?'; }
}
function note(ctx, at, what, meta) { // 抠的过程中拿掉了什么（排查用：结构位置、标签、类名、个数）
  if (!ctx.notes) return;
  ctx.notes.push(at + ' ' + what + (meta || ''));
  if (ctx.notes.length > 60) ctx.notes.shift();
}
const pageNote = note; // listNode 里有一个同名的局部函数（记“试认列表的经过”），那里要记到整页的记录上时用这一个
function rejectAt(ctx, reason, at, note) {
  const e = new Error('shape rejected: ' + reason);
  e.reason = reason; e.at = at || '';
  e.info = describe(ctx, at) + (note || ''); // 日志里只有结构位置和这些元数据，没有业务原文
  if (note) e.note = String(note).trim(); // 附注单独也带着
  throw e;
}
// 两边各找指针：两边对得上的（同一个接口、同一个指针）。不在数组里的优先（导航上的名字同时在每一行里出现，取「当前用户」那一处）；
// 剩下还有好几个对得上：说不清是哪一个，都记上（alt），填的时候这几处对这个人的值一样才填，不一样留空
function pickPtr(pa, pb) {
  const pairs = [];
  for (const a of pa || EMPTY) for (const b of pb || EMPTY) if (a.k === b.k && a.ptr === b.ptr && !pairs.some((p) => p.k === a.k && p.ptr === a.ptr)) pairs.push({ k: a.k, ptr: a.ptr, arr: !!a.arr });
  if (!pairs.length) return null;
  let cands = pairs.filter((p) => !p.arr);
  if (!cands.length) { if (pairs.length !== 1) return null; cands = pairs; } // 只在数组元素里对得上、还不止一处的：说不清是哪一处，不绑
  cands.sort((x, y) => x.k - y.k || (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : 0));
  const first = cands[0];
  return cands.length === 1 ? { k: first.k, ptr: first.ptr } : { k: first.k, ptr: first.ptr, alt: cands.slice(1).map((p) => [p.k, p.ptr]) };
}
const CLASH = Symbol('clash'); // 几处对这个人的值不一样
const CAP = (x) => (x ? x[0].toUpperCase() + x.slice(1) : x); // 页面常把标题、名字的首字母写成大写
// 槽的值：主指针的值（只露出值的一截的槽：照记下的起止位置取）。还记着别的候选时，候选里对这个人有值、却和主指针不一样的：说不清该用哪个
// 一个接口的答复里，时间槽记下的那个位置上的时区名。没有、或不是时区名：null（说不清怎么写）
const zoneValue = (data, q) => { if (!q || !q.zone || !data) return null; const v = getPtr(data, q.zone[1]); return zoneLib.valid(v) ? v : null; }; // data：那个接口的答复
// 认时间槽的时候对上的、两份各自的时区值。跟着槽对象走，不进样子。
// 同一个地址取了好几次时各次的时区可能不一样，页面上用的是哪一次不一定——所以记下对上的那个，核对每一行时用它
const ZONE_USED = new WeakMap();
const zoneUsed = (q, side, rec) => { const u = ZONE_USED.get(q); if (u && u[side]) return u[side]; const api = rec.apis[q.zone[0]]; return zoneValue(api && api.data, q); };
// zoneOf：时间槽的时区跟答复里的设置走的（s.zone = [接口, 指针]）时，给出这个人自己的时区名；没有、或不是时区名 → 这个人的说不清怎么填
function slotGet(s, json, rel, tz, zoneOf) {
  if (s.count) { // 页面自己数出来的个数（见 bind.js 的 countSlot）：这个人那一份里这个数组有几个元素。不是数组：说不清怎么填（这一格留空）
    const v = getPtr(rel || json[s.k], s.ptr);
    return Array.isArray(v) ? String(v.length) : undefined;
  }
  if (s.dur) { // 算出来的时长（见 bind.js 的 durSlot）：这个人的这个值（秒，或者毫秒；或者两个时间值的差）照认出的档、“零头怎么整”“0 写不写”写出来。不是数、说不清怎么写：这一格留空；几处候选写出来不一样的：说不清是哪一处
    const one = (k, ptr, scale, ptr2) => {
      let n;
      if (ptr2 !== undefined) { const a = epochMs(getPtr(rel || json[k], ptr), tz || 0, true), b = epochMs(getPtr(rel || json[k], ptr2), tz || 0, true); if (a === null || b === null) return undefined; n = Math.abs(a - b) / 1000; }
      else { const v = ops.num.numberOf(getPtr(rel || json[k], ptr)); if (!isFinite(v)) return undefined; n = v / (scale || 1); }
      return ops.dur.render(n, s.dur) || undefined;
    };
    const v = one(s.k, s.ptr, s.dur.scale, s.ptr2);
    if (v === undefined) return v;
    for (const alt of s.alt || []) { const w = one(alt[0], alt[1], alt[2] === null ? 1 : alt[2], alt[2] === null ? alt[3] : undefined); if (w !== undefined && w !== v) return CLASH; }
    return v;
  }
  if (s.num) { // 格式化过的数字（见 bind.js 的 numSlot）：这个人的这个值，照认出的写法写出来。不是数：说不清怎么填（这一格留空）；几处候选对这个人的值写出来不一样的：说不清是哪一处
    const one = (k, ptr, way) => { const n = ops.num.numberOf(getPtr(rel || json[k], ptr)); return isFinite(n) ? ops.num.write(n, way) : undefined; };
    const v = one(s.k, s.ptr, s.num);
    if (v === undefined) return v;
    for (const alt of s.alt || []) { const w = one(alt[0], alt[1], alt.length > 2 ? alt[2] : s.num); if (w !== undefined && w !== v) return CLASH; }
    return v;
  }
  if (s.enum) { // 页面照一个值写出来的字（见 tree.js 的 enumCells）：这个人的这个值在对照表里才写；不在：说不清怎么写（这一格留空）。几处候选写出来的字不一样的：说不清是哪一处
    const one = (q) => { const raw = getPtr(rel || json[q.k], q.ptr); if (raw === null || raw === undefined || typeof raw === 'object') return undefined; const key = ops.groupId(ops.sortKey(raw, tz) || ['x', String(raw)]); const hit = q.enum.find((e) => e[0] === key); return hit ? hit[1] : undefined; };
    const v = one(s);
    if (v === undefined) return v;
    for (const alt of s.alt || []) { const w = one({ k: alt[0], ptr: alt[1], enum: alt[2] }); if (w !== undefined && w !== v) return CLASH; }
    return v;
  }
  const zone = s.date && s.zone ? (zoneOf ? zoneOf(s) : null) : null;
  const one = (k, ptr, cut, tf, date) => {
    const raw = getPtr(rel || json[k], ptr);
    if (date) { const ms = epochMs(raw, tz || 0, true); if (ms === null) return CLASH; return zone ? zoneLib.format(zoneLib.wall(zone, ms), date) : fmtMs(ms, date, tz || 0); } // 时间槽：照写法把这一刻写出来（按页面自己的时区；跟设置走的按这个人的设置）。不是时间上的一刻：说不清
    let v = typeof raw === 'string' ? raw : typeof raw === 'number' && isFinite(raw) ? String(raw) : typeof raw === 'boolean' ? String(raw) : undefined;
    if (v !== undefined && cut) v = v.slice(cut[0], cut[1]);
    return tf === 'up' ? String(v).toUpperCase() : tf === 'lo' ? String(v).toLowerCase() : tf === 'cap' ? CAP(String(v)) : v; // 只露出值的一截的槽照记下的起止位置取；页面把这一截转成大写、小写、首字母大写的（tf），填的时候照样转
  };
  if (s.dateAlts) return CLASH; // 时间的写法还没认准
  if (s.date && s.zone && !zone) return CLASH;
  const v = one(s.k, s.ptr, s.cut, s.tf, s.date);
  if (v === undefined || v === CLASH) return v;
  for (const alt of s.alt || []) { const w = one(alt[0], alt[1], alt.length > 2 ? [alt[2], alt[3]] : null, alt.length > 4 ? alt[4] : '', s.date); if (w !== undefined && w !== v) return CLASH; }
  return v;
}
// 一个槽用到的接口：主指针的，加上别的候选的
const apisOf = (s) => [s.k, ...(s.alt || []).map((x) => x[0])].concat(s.zone ? [s.zone[0]] : []);

// 根元素（html、body）上的属性：快照给的是一段已转义的 "名字=值" 串，加上各自的 class、style
function rootAttrs(text, cls, style) {
  const out = [];
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text || '')))) if (!/^on/i.test(m[1]) && m[1] !== 'class' && m[1] !== 'style') out.push([m[1].toLowerCase(), html.decode(m[2])]);
  if (cls) out.push(['class', String(cls)]);
  if (style) out.push(['style', String(style)]);
  return out;
}
const isHidden = (n) => n.tag && n.tag.toLowerCase() === 'input' && String(html.attr(n, 'type') || '').toLowerCase() === 'hidden';
const shapeKids = (el) => (el.c || []).filter((n) => !isHidden(n)); // 隐藏的输入框不进样子

// ---------- 一份收下来的页 ----------
// page 同边缘给访客拼文档用的那一份数据；calls 是这次收页时转过的接口答复，按第一次出现的次序 [{ url, body }]（同一个地址取最后一次）
function makeRecord({ role, path, page, calls, star }) {
  const full = String(path || '/').split('#')[0];
  const qi = full.indexOf('?');
  const pathname = qi < 0 ? full : full.slice(0, qi);
  const segs = pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch (e) { return s; } });
  const stars = [];
  segs.forEach((s, i) => { if (star(s)) stars.push(i); });
  let body;
  try { body = html.parse(String(page.html || '')); } catch (e) { reject('large'); }
  const doc = { tag: '#doc', a: [], c: [
    { tag: '#html', a: rootAttrs(page.docAttrs, page.docClass, page.docStyle), c: [] },
    { tag: '#title', a: [], c: [{ t: 'text', v: String(page.title || '') }] },
    { tag: '#body', a: rootAttrs(page.bodyAttrs, page.bodyClass, page.bodyStyleAttr), c: body },
  ] };
  const apis = [], index = new Map(), exact = new Map(), blocked = new Set(), arrays = [];
  for (const c of calls || []) {
    if (c.url === ops.LOGIN_API) { // 登录结果当成最后一个“接口”，只做后备
      let d = null;
      try { d = JSON.parse(Buffer.isBuffer(c.body) ? c.body.toString('utf8') : String(c.body || '')); } catch (e) { d = null; }
      if (d && typeof d === 'object' && !apis.some((a) => a.login)) apis.push({ url: ops.LOGIN_API, login: true, pathname: '@login', data: d });
      continue;
    }
    let u;
    try { u = new URL(String(c.url || ''), 'http://x'); } catch (e) { continue; }
    const key = u.pathname + u.search;
    const parse = (b) => { let d = null; try { d = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf8') : String(b || '')); } catch (e) { d = null; } return d && typeof d === 'object' ? d : null; };
    const data = parse(c.body);
    if (!data) continue;
    const more = (c.more || []).map(parse).filter(Boolean); // 同一个地址这一次取了好几次：前面几次的答复也留着（页面上的字可能是照早的那一次画的）
    const found = apis.find((a) => a.url === key);
    if (found) { found.data = data; found.more = found.more.concat(more); } // 同一个地址取了多次：按最后一次算
    else apis.push({ url: key, pathname: u.pathname, data, more });
  }
  if (apis.length > 200) reject('large');
  const put = (map, s, k, p, onlyNew, earlier) => { // onlyNew：只做后备的（登录结果），别的接口里已经有了就不记；earlier：前面几次的答复，同一个位置上已经记了的不再记
    let l = map.get(s);
    if (!l) { if (map.size >= 200000) return; l = []; map.set(s, l); }
    else if (onlyNew && !IDENT.has(p.ptr)) return;
    else if (earlier && l.some((q) => q.k === k && q.ptr === p.ptr)) return;
    if (l.length < 128) l.push({ k, ptr: p.ptr, arr: p.arr });
  };
  apis.forEach((a, k) => {
    let f;
    try { f = flatten(a.data, denyFor(a.pathname)); } catch (e) { reject('large'); }
    const onlyNew = !!a.login;
    for (const [s, l] of f.index) for (const p of l) put(index, s, k, p, onlyNew);
    for (const [s, l] of f.exact) for (const p of l) put(exact, s, k, p, onlyNew);
    for (const s of f.blocked) blocked.add(s);
    for (const arr of f.arrays) if (arrays.length < 50000) arrays.push({ k, ptr: arr.ptr, len: arr.len });
    for (const d of a.more || []) { // 前面几次的答复：只补最后一次里没有的（同一个位置上不一样的值——走动过的“服务器时间”一类的）。行数、列表照最后一次
      let f2;
      try { f2 = flatten(d, denyFor(a.pathname)); } catch (e) { reject('large'); }
      for (const [s, l] of f2.index) for (const q of l) put(index, s, k, q, false, true);
      for (const [s, l] of f2.exact) for (const q of l) put(exact, s, k, q, false, true);
      for (const s of f2.blocked) blocked.add(s);
    }
  });
  return { role: String(role || ''), path: full, pathname, segs, stars, doc, css: String(page.css || ''), docType: page.docType, apis, index, exact, blocked, arrays, strings: [...index.keys()] };
}

// ---------- 对齐、抠槽 ----------
const firstChars = (map) => { const s = new Set(); for (const k of map.keys()) s.add(k[0]); return s; };
// 查表：exA / exB 看值是不是答复里的某个值；ixA / ixB 在一段文字里找来自答复的那几段
function makeCtx(A, B, mode, over) {
  return Object.assign({ mode, A, B, exA: A.exact, exB: B.exact, ixA: A.index, ixB: B.index, stringsA: A.strings, first: A.first || (A.first = firstChars(A.index)) /* 算一次记在这一份上 */, rel: false, dropped: 0, slots: 0, lists: 0, clocks: 0, cuts: 0, dateSlots: 0, blanked: 0, textCells: 0, tables: 0, notes: [], now: over && over.now !== undefined ? over.now : Date.now(), tzMin: (over && over.tzMin) || 0 }, over || {});
}
// 一个值的两头不能紧挨着别的字母数字（接口里有 "name"，页面上是 "Username"——那不是它）
function jsonBoundary(text, start, len) {
  if (isWord(text[start]) && start > 0 && isWord(text[start - 1])) return false;
  if (isWord(text[start + len - 1]) && start + len < text.length && isWord(text[start + len])) return false;
  return true;
}
// 一段文字里来自接口答复的那几段：各自在两边都有对得上的指针才是槽；对不上的留在固定文字里，由残留扫描去拒
function findJson(t, ctx) {
  const L = t.length;
  if (L < 4) return EMPTY;
  const cand = [];
  const consider = (s, start) => cand.push({ start, end: start + s.length, ptr: pickPtr(ctx.ixA.get(s) || EMPTY, ctx.ixB.get(s) || EMPTY) });
  if (L <= 160) {
    for (let i = 0; i + 4 <= L; i++) {
      if (!ctx.first.has(t[i])) continue;
      for (let j = i + 4; j <= L; j++) { const s = t.slice(i, j); if (ctx.ixA.has(s) && jsonBoundary(t, i, s.length)) consider(s, i); }
    }
  } else {
    for (const s of ctx.stringsA) {
      if (s.length > L) continue;
      let p = t.indexOf(s);
      while (p >= 0) { if (jsonBoundary(t, p, s.length)) consider(s, p); p = t.indexOf(s, p + 1); }
    }
  }
  cand.sort((x, y) => x.start - y.start || y.end - x.end);
  const out = [];
  let end = -1;
  for (const c of cand) if (c.start >= end) { out.push(c); end = c.end; }
  return out;
}
// 值相同：整段留下，但里面来自接口答复的那几段做成槽（两次之间、两个账号之间碰巧一样的数据不留在样子里）
  ops.reject = reject;
  ops.epochMs = epochMs;
  ops.fmtMs = fmtMs;
  ops.dateSource = dateSource;
  ops.describe = describe;
  ops.note = note;
  ops.rejectAt = rejectAt;
  ops.pickPtr = pickPtr;
  ops.slotGet = slotGet;
  ops.rootAttrs = rootAttrs;
  ops.makeRecord = makeRecord;
  ops.makeCtx = makeCtx;
  ops.jsonBoundary = jsonBoundary;
  ops.findJson = findJson;
  ops.EMPTY = EMPTY;
  ops.DROP = DROP;
  ops.URL_ATTR = URL_ATTR;
  ops.DENY = DENY;
  ops.DENY_SUFFIX = DENY_SUFFIX;
  ops.IDENT = IDENT;
  ops.isDenyKey = isDenyKey;
  ops.MSG_API = MSG_API;
  ops.MSG_KEY = MSG_KEY;
  ops.LONG = LONG;
  ops.BUDGET_MS = BUDGET_MS;
  ops.PROBE_MS = PROBE_MS;
  ops.denyFor = denyFor;
  ops.isWord = isWord;
  ops.FAKE_STR = FAKE_STR;
  ops.kindOf = kindOf;
  ops.script = script;
  ops.skeleton = skeleton;
  ops.DATE_TPLS = DATE_TPLS;
  ops.pageNote = pageNote;
  ops.CLASH = CLASH;
  ops.CAP = CAP;
  ops.zoneValue = zoneValue;
  ops.ZONE_USED = ZONE_USED;
  ops.zoneUsed = zoneUsed;
  ops.apisOf = apisOf;
  ops.isHidden = isHidden;
  ops.shapeKids = shapeKids;
  ops.firstChars = firstChars;
};
