'use strict';
// 对照结果怎么变成样子、残留怎么拒绝、访客的数据怎么填回去。
module.exports = function (ops) {
const html = ops.html;
const crypto = ops.crypto;
const { getPtr, W, findStr, flatten, escKey } = ops;
const MARK = ops.MARK;
const zoneLib = ops.zoneLib;
const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch (e) { return s; } };
const enc = (s) => encodeURIComponent(String(s));
// 接口地址拆成：分隔符 { lit }（原样写回）、一段 { seg }（还原成未转义的写法，填的时候再转义）
function urlTokens(url) {
  const qi = url.indexOf('?');
  const pathPart = qi < 0 ? url : url.slice(0, qi), query = qi < 0 ? '' : url.slice(qi + 1);
  const toks = [];
  pathPart.split('/').forEach((raw, idx) => { if (idx) toks.push({ lit: '/' }); toks.push({ seg: dec(raw) }); });
  if (qi >= 0) {
    toks.push({ lit: '?' });
    query.split('&').forEach((pair, idx) => {
      if (idx) toks.push({ lit: '&' });
      const eq = pair.indexOf('=');
      if (eq < 0) toks.push({ seg: dec(pair) });
      else { toks.push({ lit: enc(dec(pair.slice(0, eq))) + '=' }); toks.push({ seg: dec(pair.slice(eq + 1)) }); }
    });
  }
  return toks;
}
const isLit = (t) => typeof t === 'object' && t !== null && typeof t.lit === 'string';
// 一段里：带编号的页面路径里那几段的原值出现在哪里，哪里就是“取访客这次地址里的那一段”
function urlParts(text, rec) {
  for (const i of rec.stars) if (rec.segs[i] && text === rec.segs[i]) return [{ path: i }];
  let parts = [text];
  for (const i of rec.stars) {
    const v = rec.segs[i];
    if (!v || W(v) < 3 || v.length >= text.length) continue;
    const next = [];
    for (const part of parts) {
      if (typeof part !== 'string') { next.push(part); continue; }
      let rest = part;
      while (rest) { const p = rest.indexOf(v); if (p < 0) break; if (p) next.push(rest.slice(0, p)); next.push({ path: i }); rest = rest.slice(p + v.length); }
      if (rest || !part) next.push(rest);
    }
    parts = next;
  }
  return parts;
}
const sameParts = (pa, pb) => pa.length === pb.length && pa.every((x, n) => (typeof x === 'string' ? x === pb[n] : !!(pb[n] && typeof pb[n] === 'object' && x.path !== undefined && pb[n].path === x.path)));
// 一小段地址：整段正好是答复里的某个值（账号自己的编号）就成为槽；再看看段里面有没有来自答复的值
function slotSeg(text, ctx) {
  const hit = ops.pickPtr(ctx.exA.get(text) || ops.EMPTY, ctx.exB.get(text) || ops.EMPTY);
  if (hit) return [hit];
  const r = ops.slotify(text, ctx);
  return typeof r === 'string' ? [r] : Array.isArray(r) ? r : r ? [r] : [];
}
// 这一样子记下的接口：次序两边要一样；分隔符都要一样；每一段要么相同，要么是两边各自的一个答复里的值（同一个指针）。对不上就不共用
function recipeOf(A, B, ctx) {
  if (A.apis.length !== B.apis.length) ops.reject('apis', '', { api: A.apis.length + '/' + B.apis.length });
  const out = [];
  for (let i = 0; i < A.apis.length; i++) {
    if (A.apis[i].login || B.apis[i].login) { // 登录结果：不取，边缘自己有
      if (!A.apis[i].login || !B.apis[i].login) ops.reject('apis', '', { api: 'login' });
      out.push([LOGIN_API]);
      continue;
    }
    const name = { api: ctx.apiName ? ctx.apiName(A.apis[i].pathname) : A.apis[i].pathname };
    const ta = urlTokens(A.apis[i].url), tb = urlTokens(B.apis[i].url);
    const parts = [];
    let ok = ta.length === tb.length, diffs = 0;
    const diffNames = []; // 排查用：哪几段不一样（查询里参数的名字；不出值）
    const nameOf = (j) => { for (let k = j - 1; k >= 0; k--) if (isLit(ta[k])) return ta[k].lit.replace(/^[?&]/, '').replace(/=$/, '') || 'path'; return 'path'; };
    for (let j = 0; ok && j < ta.length; j++) {
      const t = ta[j], u = tb[j];
      if (isLit(t) || isLit(u)) { if (!isLit(t) || !isLit(u) || t.lit !== u.lit) { ok = false; diffNames.push('lit@' + j + ':' + (isLit(t) ? t.lit.replace(/[^a-zA-Z_/?&=.\d-]/g, '?').slice(0, 24) : '-')); } else parts.push(t); continue; }
      const pa = urlParts(t.seg, A), pb = urlParts(u.seg, B);
      if (sameParts(pa, pb)) { for (const x of pa) parts.push(...(typeof x === 'string' ? slotSeg(x, ctx) : [x])); continue; }
      diffs++; // 两边不同：只有一段不同才行，那一段里嵌着账号自己的编号一类的值
      diffNames.push(nameOf(j));
      if (diffNames.length > 4) { ok = false; break; }
      const d = ops.bindDiff(t.seg, u.seg, ctx);
      if (!d) { ok = false; diffNames.push('unbound'); break; }
      for (const x of (Array.isArray(d) ? d : [d])) parts.push(...(typeof x === 'string' ? urlParts(x, A) : [x]));
    }
    if (diffs > 1) ok = false;
    if (!ok) ops.reject('api-url', '', Object.assign(name, { info: ' tokens=' + ta.length + '/' + tb.length + ' diff=' + diffNames.join(',') }));
    out.push(parts);
  }
  return out;
}

// 残留扫描：接口答复里出现过的业务字符串，除了短到无法区分的，都不得还留在样子里。留下了就不发布，退回按人收。
//   两个账号的：两边的都查。一个账号、第二份换了数据的：两份的答复也都查，只有一种不算——第二份（换了数据）的同一个位置上
//   已经是别的值了，页面上却没跟着变：那几个字不是从答复来的（标题里的站点名，答复里恰好也有同样的值）。
//   第二份的同一个位置上还是这个值的，是没换过的数据（角色）；两份页面都照它写出来的字是数据，一样不留
function residual(out, A, B, mode) {
  const corpus = [], where = [];
  const walk = (n, at) => {
    if (n.l) { walk(n.row, at + '/row'); return; }
    if (n.x) { for (const s of n.x) if (typeof s === 'string') { corpus.push(s); where.push(at); } return; }
    if (n.t === 'text') { corpus.push(n.v); where.push(at); return; }
    for (const [name, v] of n.a || []) {
      if (name === 'class') continue; // 类名来自站点的样式表；两边都有的才留下
      for (const s of (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])) { corpus.push(s); where.push(at + '[@' + name + ']'); }
    }
    let i = 0;
    for (const c of n.c || []) { if (c.e || c.l || c.t === 'text' && c.v.trim() || c.x) walk(c, at + '/' + i++); else walk(c, at); }
  };
  out.doc.c.forEach((n, i) => walk(n, '/' + i)); // 位置跟别的拒绝同一种写法：从文档根往下数（正文是 /2）
  out.apis.forEach((segs, k) => { for (const s of segs) if (typeof s === 'string' || (s && typeof s.lit === 'string')) { corpus.push(typeof s === 'string' ? s : s.lit); where.push('@api' + k); } });
  const text = corpus.join('\n');
  const seen = new Set();
  const stays = (s) => (A.index.get(s) || []).concat(A.exact.get(s) || []).some((q) => { const api = B.apis[q.k]; return !!api && api.data !== undefined && getPtr(api.data, q.ptr) === s; }); // 第二份的同一个位置上还是这个值
  for (const s of mode === 'single' ? [...A.blocked, ...B.blocked, ...A.strings.filter(stays)] : [...A.strings, ...B.strings, ...A.blocked, ...B.blocked]) {
    if (seen.has(s)) continue;
    seen.add(s);
    const p = findStr(text, s);
    if (p < 0) continue;
    let at = '', acc = 0;
    for (let i = 0; i < corpus.length; i++) { if (p >= acc && p < acc + corpus[i].length + 1) { at = where[i]; break; } acc += corpus[i].length + 1; }
    ops.reject('residue', at); // 日志里只有结构位置，没有业务原文
  }
}
// 样子用到哪些接口（槽绑着的，加上接口地址里的槽要先取到的）
function neededApis(shape) {
  const need = new Set();
  const walk = (n) => {
    if (!n) return;
    if (n.l) { need.add(n.l.k); walk(n.row); return; }
    if (n.x) { for (const s of n.x) if (typeof s !== 'string') for (const k of ops.apisOf(s)) need.add(k); return; }
    if (n.t === 'text') return;
    for (const [, v] of n.a || []) for (const s of (Array.isArray(v) ? v : [v])) if (s && typeof s === 'object' && s.k !== undefined) for (const k of ops.apisOf(s)) need.add(k);
    for (const c of n.c || []) walk(c);
  };
  walk(shape.doc);
  for (let grew = true; grew;) { // 接口地址里的槽要先取到别的接口
    grew = false;
    for (const k of [...need]) for (const s of shape.apis[k] || []) if (s && typeof s === 'object' && s.k !== undefined) for (const k2 of ops.apisOf(s)) if (!need.has(k2)) { need.add(k2); grew = true; }
  }
  return [...need].sort((x, y) => x - y);
}
// 样子里的站内链接（按路径形态）：这个角色从自己的页面上走得到的地方
function linksOf(shape, shapeFn) {
  const out = new Set();
  const walk = (n) => {
    if (!n) return;
    if (n.l) { walk(n.row); return; }
    if (n.e) {
      for (const [name, v] of n.a || []) {
        if (name !== 'href') continue;
        let p = '';
        if (typeof v === 'string') p = v;
        else if (Array.isArray(v)) { const first = v.find((s) => typeof s === 'string') || ''; p = v.length > 1 && !/[?#]/.test(first) ? first + '0' : first; } // 槽在里面：这一段当编号算
        p = String(p).split(/[?#]/)[0];
        if (p.startsWith('/') && !p.startsWith('//')) out.add(shapeFn(p));
      }
      for (const c of n.c || []) walk(c);
    }
  };
  walk(shape.doc);
  return [...out];
}

// ---------- 两份 → 样子 ----------
function extract(A, B, mode, opts) {
  const o = opts || {};
  if (mode === 'single' && o.perturbed !== true) ops.reject('unperturbed'); // 一个账号收两次：第二份必须是换了数据收的
  if (mode === 'pair' && A === B) ops.reject('accounts');
  const ctx = ops.makeCtx(A, B, mode, { apiName: o.apiName, now: o.now, tzMin: o.tzMin, text: o.text === true, until: o.until || Date.now() + ops.BUDGET_MS }); // 占着边缘的时间有上限：过了这一页先按人收。text：认不认页面自己写出来的字（缺省不认，照旧留空）
  if (A.css !== B.css) { // 样式两边就不一样：说不好里面有没有带着谁的东西。排查用：各多长、第几个字起不一样、各在第几段（不出内容）
    const ca = String(A.css), cb = String(B.css), sep = '/*__xy_css_segment_v76__*/';
    let first = 0;
    while (first < ca.length && first < cb.length && ca[first] === cb[first]) first++;
    ops.reject('css', '', { info: ' len=' + ca.length + '/' + cb.length + ' first-diff=' + first + ' seg=' + ca.slice(0, first).split(sep).length + '/' + cb.slice(0, first).split(sep).length });
  }
  const doc = ops.alignEl(A.doc, B.doc, ctx, '');
  if (ctx.textCells >= 20 && ctx.blanked * 10 > ctx.textCells * 6) { // 对不上的字占了大半：这一页是照数据画的，留空没有意义，照常按人收
    const e = new Error('shape rejected: blank');
    e.reason = 'blank'; e.at = ''; e.info = ' blanked=' + ctx.blanked + '/' + ctx.textCells + ' tables=' + ctx.tables + ' cuts=' + ctx.cuts;
    throw e;
  }
  const out = { v: 1, role: A.role, pathShape: o.pathShape || '', css: A.css, docType: A.docType, doc, apis: recipeOf(A, B, ctx), recipes: {}, at: Date.now(), stats: { slots: ctx.slots, lists: ctx.lists, dropped: ctx.dropped, clocks: ctx.clocks, cuts: ctx.cuts, dates: ctx.dateSlots || 0, nums: ctx.numSlots || 0, enums: ctx.enumSlots || 0, blanked: ctx.blanked, tables: ctx.tables }, notes: ctx.notes.slice(0, 40), tz: ctx.tzMin || 0 };
  residual(out, A, B, mode);
  out.needed = neededApis(out);
  out.links = linksOf(out, o.shape || ((p) => p));
  return out;
}

// ---------- 排查用 ----------
// 一份抠不出来时，把拦住它的那几处（最多 10 处）都找出来：抹掉一处再看下一处。只记结构位置和元数据。被拒的页照样不共用
function blankAt(A, B, at) {
  const m = /^(.*?)(?:\[(@[^\]]+)\])?$/.exec(String(at || ''));
  if (m[1].includes('/row')) return false;
  const idx = m[1].split('/').filter((x) => x !== '').map(Number);
  const node = (doc) => { let n = { tag: '#doc', a: [], c: doc.c }; for (const i of idx) { if (!Number.isInteger(i)) return null; n = ops.shapeKids(n)[i]; if (!n) return null; } return n; };
  const a = node(A.doc), b = node(B.doc);
  if (!a || !b) return false;
  if (m[2]) { if (!a.tag || !b.tag) return false; a.a = a.a.filter((x) => x[0] !== m[2].slice(1)); b.a = b.a.filter((x) => x[0] !== m[2].slice(1)); return true; }
  if (!a.tag && !b.tag) { a.v = ''; b.v = ''; return true; }
  if (a.tag && b.tag) { let n = 0; for (const p of [a, b]) p.c = (p.c || []).map((c) => (c.tag || String(c.v) === ' ' ? c : (n++, { t: 'text', v: ' ' }))); return n > 0; } // 抹不动（行里的字都在格子里面）：再来一遍还是它
  return false;
}
function probe(A, B, mode, opts) {
  const out = [];
  const until = Date.now() + ops.PROBE_MS;
  for (let i = 0; i < 10; i++) {
    try { extract(A, B, mode, Object.assign({}, opts, { until })); break; } catch (e) { out.push(e); if (!e || !e.reason || e.reason === 'slow' || e.real || !blankAt(A, B, e.at)) break; } // 行里对不上的（real）原因已经带在记录里；占得太久的、抹不动一处的，再来一遍还是它
  }
  return out;
}

// ---------- 骨架（只看标签；连着的相同兄弟算一个，列表有几行不影响）----------
function skel(node, shapeMode) {
  const tag = shapeMode ? node.e : node.tag;
  if (!tag) return '';
  let kids;
  if (shapeMode) kids = node.c.filter((c) => c.e || c.l).map((c) => (c.l ? skel(c.row, true) : skel(c, true)));
  else kids = html.kids(node).filter((c) => !(c.tag === 'input' && /^hidden$/i.test(String(html.attr(c, 'type') || '')))).map((c) => skel(c, false)); // 隐藏的输入框样子里不留，比对时也不算
  const uniq = [];
  for (const k of kids) if (uniq[uniq.length - 1] !== k) uniq.push(k);
  return tag.toLowerCase() + (uniq.length ? '(' + uniq.join(',') + ')' : '');
}
const skelOfHtml = (htmlText) => { let nodes; try { nodes = html.parse(String(htmlText || '')); } catch (e) { return null; } return nodes.filter((n) => n.tag).map((n) => skel(n, false)).join(','); };
const skelOfShape = (shape) => { const b = shape.doc.c.find((n) => n.e === '#body'); return b ? b.c.filter((c) => c.e || c.l).map((c) => (c.l ? skel(c.row, true) : skel(c, true))).join(',') : ''; };

// ---------- 填 ----------
// json[k] = 这个访客自己的凭证取回的第 k 个接口答复。缺的槽留空，不留任何旧账号的原文。
// 填出来的每个元素带着边缘自己编的元素编号（data-xy-id="r序号"）：访客的固定脚本靠它认元素；操作按结构位置重放，不用这个号
// ms（要量才给）= 一个空对象：回来时 ms.bind 是绑槽、校验、排列表用的毫秒数，ms.doc 是拼整份文档（序列化）用的——路 B 探路先量填页的时间里各段占多少
function fillShape(shape, { json, pathSegs, scrub, ms }) {
  const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : typeof v === 'boolean' ? String(v) : '');
  let unbound = 0, seq = 0;
  const now = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now());
  const t1 = ms ? now() : 0;
  const tz = shape.tz || 0; // 页面自己的时区：时间槽照它写
  const zoneOf = (q) => ops.zoneValue(json[q.zone[0]], q); // 这个人的时区设置
  const slotVal = (s, rel) => { const v = ops.slotGet(s, json, rel, tz, zoneOf); if (v === ops.CLASH) { unbound++; return ''; } return str(v); };
  const inst = (node, rel) => {
    const el = { tag: node.e, a: [], c: [] };
    for (const [name, v] of node.a) {
      const isUrl = ops.URL_ATTR.has(String(name).toLowerCase());
      const piece = (x) => (/^[^\s/\\?#&=%<>"'`]+$/.test(x) ? x : ''); // 填在链接、资源地址的一段里的：不能带地址分隔符、尖括号一类的字符
      const fromSlot = (s) => { const x = slotVal(s, rel); return /[<>]/.test(x) ? '' : x; }; // 填进去会产生标记的，丢掉留空
      let raw;
      if (typeof v === 'string') raw = v;
      else if (Array.isArray(v)) {
        const first = v.find((s) => typeof s === 'string') || '';
        const inSite = first.startsWith('/') && !first.startsWith('//'); // 只允许填回模板里已经有的那种站内路径
        raw = v.map((s) => (typeof s === 'string' ? s : isUrl ? (inSite ? piece(fromSlot(s)) : '') : fromSlot(s))).join('');
        if (name === 'class') raw = raw.replace(/\s+/g, ' ').trim(); // 类名里照对照表写的那一段可以是空的（这个人的值不在表里）：多出来的空格去掉
      } else if (v && typeof v === 'object' && v.rel) { // 相对时间的一格：这个人自己的时间值（毫秒）、各种单位的写法记在元素上，字由访客的脚本照他的时间写
        if (ops.slotGet(v, json, rel, tz, zoneOf) === ops.CLASH) { unbound++; continue; } // 几处候选对这个人说的不一样：说不清
        const ms = ops.epochMs(getPtr(rel || json[v.k], v.ptr), tz, true); // 取原来的值（slotGet 给的是写出来的字，时间值在这儿要的是数或者 ISO 写法）
        if (ms === null) continue; // 这一行没有这个时间值：这一格留空
        el.a.push([name, JSON.stringify({ at: ms, keys: v.rel.keys, zero: v.rel.zero || '', pre: v.pre || '', suf: v.suf || '' })]);
        continue;
      } else if (v && typeof v === 'object') {
        const x = fromSlot(v);
        if (isUrl) { raw = /^\/[^/\\\s<>"'`]*$/.test(x) ? x : undefined; if (raw === undefined) continue; } // 整个值就是一个槽：必须是站内路径。javascript: 一类的丢掉
        else raw = x;
      } else continue;
      if (name === 'data-rbi-tz' && !zoneLib.valid(raw)) { unbound++; raw = ''; } // 这个人的时区设置没有、或不是时区名：时钟照不了设置写，这一页不共用
      el.a.push([name, raw]);
    }
    for (const ch of node.c) {
      if (ch.l) {
        let arr = ch.l.rel ? getPtr(rel, ch.l.ptr) : getPtr(json[ch.l.k], ch.l.ptr);
        if (!Array.isArray(arr) || !arr.length) continue;
        if (ch.l.sort) { const s = ops.sortedElems(arr, ch.l.sort, tz); if (!s) { unbound++; continue; } arr = s; } // 页面自己排了次序的：照记下的规则排。这个人的数据里有排不了的（没有那个值）：说不清，照常为他收一页
        const n = Math.min(arr.length, 5000);
        for (let i = 0; i < n; i++) { if (i && ch.sep) el.c.push({ t: 'text', v: ch.sep }); const row = inst(ch.row, arr[i]); if (row) el.c.push(row); }
        continue;
      }
      if (ch.t === 'blank') continue; // 留空的格：什么都不写
      const text = ch.t === 'text' ? ch.v : ch.x ? ch.x.map((s) => (typeof s === 'string' ? s : s.rel ? '' : slotVal(s, rel))).join('') : null; // 相对时间的一格文字留空：访客的脚本照他自己的时间写
      if (text !== null) { if (text) el.c.push({ t: 'text', v: scrub ? scrub(text) : text }); continue; }
      const k = inst(ch, rel);
      if (k) el.c.push(k);
    }
    if (node.e.charCodeAt(0) !== 35) el.a.push(['data-xy-id', 'r' + (++seq)]); // 固定脚本靠元素编号认“这个元素能点、能输入”：这里重新编一遍，用边缘自己的号（引擎的编号不进样子，也不会跟它混）
    return el;
  };
  const root = inst(shape.doc, null);
  if (ms) ms.bind = now() - t1;
  const pick = (el) => { const attrs = [], cls = [], style = []; for (const [k, v] of el.a) { if (k === 'class') cls.push(v); else if (k === 'style') style.push(v); else attrs.push(k + '="' + html.escAttr(v) + '"'); } return { attrs: attrs.join(' '), cls: cls.join(' '), style: style.join(' ') }; };
  const find = (tag) => root.c.find((n) => n.tag === tag) || { a: [], c: [] };
  const H = pick(find('#html')), B = pick(find('#body'));
  const title = find('#title').c.map((n) => (n.t === 'text' ? n.v : '')).join('');
  const page = { title: scrub ? scrub(title) : title, html: html.serialize(find('#body').c), css: shape.css, docType: shape.docType, docAttrs: H.attrs, docClass: H.cls, docStyle: H.style, bodyAttrs: B.attrs, bodyClass: B.cls, bodyStyleAttr: B.style };
  if (unbound) page.unbound = unbound; // 有说不清怎么填的槽：调用方照常为这个人收一页
  if (ms) ms.doc = now() - t1 - ms.bind;
  return page;
}
// 接口地址：样子里的模板 + 访客这次地址里的各段 + 前面已取到的答复。取不到的回 null（这个接口不取）
function resolveUrl(segs, pathSegs, json) {
  const enc = (s) => encodeURIComponent(String(s));
  let out = '';
  for (const s of segs) {
    if (typeof s === 'string') { out += enc(s); continue; }
    if (s.lit !== undefined) { out += s.lit; continue; }
    if (s.path !== undefined) { if (pathSegs[s.path] === undefined) return null; out += enc(pathSegs[s.path]); continue; }
    const v = ops.slotGet(s, json, null);
    if ((typeof v !== 'string' && typeof v !== 'number') || !/^[^\s/\\?#&=%]+$/.test(String(v))) return null;
    out += enc(v);
  }
  return out;
}
const segsOf = (full) => String(full || '/').split('?')[0].split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch (e) { return s; } });
const LOGIN_API = '@login'; // 登录结果当成最后一个“接口”：导航上的显示名取不到「当前用户」接口时，绑到这里

// 一个地址按“这一次打开的地址”拆成模板：只有路径里编号的那几段成为槽。给同一页别的地址（查询不同）记接口地址用
function urlTpl(url, full, star) {
  const segs = segsOf(full), stars = [];
  segs.forEach((x, i) => { if (star(x)) stars.push(i); });
  const rec = { segs, stars }, out = [];
  for (const t of urlTokens(url)) out.push(...(isLit(t) ? [t] : urlParts(t.seg, rec)));
  return out;
}
const hasAcct = (segs) => (segs || []).some((x) => x && typeof x === 'object' && x.k !== undefined); // 地址里嵌着账号自己的编号
// 接口是哪一个：路径（会变的那几段记成 *）+ 查询的名字（值不算）
function apiIdentity(segs) {
  let path = '', inQuery = false;
  const q = [];
  for (const x of segs || []) {
    if (isLit(x)) { if (x.lit === '?') inQuery = true; else if (!inQuery) path += x.lit; else if (x.lit !== '&') q.push([x.lit, '']); continue; }
    if (inQuery) { if (q.length) q[q.length - 1][1] = '*'; continue; }
    path += '*';
  }
  return path + (q.length ? '?' + q.map((y) => y[0] + y[1]).sort().join('&') : '');
}
// 一份正文里一共有几个元素（两份收下来的页比一比“画得全不全”用）
function weight(htmlText) {
  let n = 0;
  try {
    const walk = (list) => { for (const k of list || []) if (k.tag) { n++; walk(k.c); } };
    walk(html.parse(String(htmlText || '')));
  } catch (e) { return 0; }
  return n;
}
  ops.urlTokens = urlTokens;
  ops.urlParts = urlParts;
  ops.slotSeg = slotSeg;
  ops.recipeOf = recipeOf;
  ops.residual = residual;
  ops.neededApis = neededApis;
  ops.linksOf = linksOf;
  ops.extract = extract;
  ops.blankAt = blankAt;
  ops.probe = probe;
  ops.skel = skel;
  ops.fillShape = fillShape;
  ops.resolveUrl = resolveUrl;
  ops.urlTpl = urlTpl;
  ops.apiIdentity = apiIdentity;
  ops.weight = weight;
  ops.dec = dec;
  ops.enc = enc;
  ops.isLit = isLit;
  ops.sameParts = sameParts;
  ops.skelOfHtml = skelOfHtml;
  ops.skelOfShape = skelOfShape;
  ops.segsOf = segsOf;
  ops.LOGIN_API = LOGIN_API;
  ops.hasAcct = hasAcct;
};
