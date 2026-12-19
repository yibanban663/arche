'use strict';
// 只发变了的那一块（RBI_DELTA）。手上的那一份和新的一份都是边缘净化好的正文，这里算出“哪几处变了”：
//   每个元素里，子元素对得上（标签一样，先后次序也一样）的留着，只往下比；对不上的那几段（连着的几个子节点，文字也算）整段换成新的。
//   对得上的元素自己的属性变了：把它新的属性整份给出（固定脚本先摘光、再按次序放上，写回去和整份换上去的一模一样）。
//   位置是结构位置（从 body 往下数子元素的序号，和点击用的是同一种）；“第几段”说的是手上的那一份里这个元素的第几个子节点起、几个。
// 变得太多、太大的不算：回 null，照旧发整份。只做纯计算，不带会话、不带页面以外的任何东西。
const html = require('./html');

const MAX_OPS = 400; // 一份里最多几处：再多不如整份
const MAX_CELLS = 1000000; // 一个元素里两边子元素各几百上千个：不找对得上的了，这一层整段换（和固定脚本原地换的上限一样）
const SKIP_FINGER = new Set(['script', 'noscript', 'template', 'meta']); // 数结构时跳过的（和固定脚本数结构位置时跳过的一样）

// 子树里的字压成一个数（只用来比“一样不一样”，给“两边子节点怎么对着”挑对得上的多的那一串）
function wordsOf() {
  const cache = new WeakMap();
  const hash = (s) => { let h = 9; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 387420489); return h; };
  const one = (n) => {
    if (!n.tag) return hash(String(n.v));
    let h = cache.get(n);
    if (h === undefined) { h = 9; for (const c of n.c) h = Math.imul(h ^ one(c), 387420489); cache.set(n, h); }
    return h;
  };
  return one;
}
// 两边的子元素怎么对着：按标签找最长的一串“先后次序一样的”；一样长的几串里挑字对得上的多的那串。回一个表：手上的第几个对着新的第几个，对不上的是 -1。
//   和固定脚本原地换里的 align 是同一个算法（public/rbi.js）：行多了一行、少了一行，前后的行还对着原来那一行
function align(a, b, words) {
  const n = a.length, m = b.length, of = new Int32Array(n).fill(-1);
  if (!n || !m || n * m > MAX_CELLS) return of;
  const W = m + 1, T = new Uint16Array((n + 1) * W), ka = a.map(keyOf), kb = b.map(keyOf), ta = a.map(words), tb = b.map(words);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    let best = Math.max(T[(i + 1) * W + j], T[i * W + j + 1]);
    if (ka[i] === kb[j]) best = Math.max(best, T[(i + 1) * W + j + 1] + (ta[i] === tb[j] ? 2 : 1));
    T[i * W + j] = best;
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (ka[i] === kb[j] && T[i * W + j] === T[(i + 1) * W + j + 1] + (ta[i] === tb[j] ? 2 : 1)) { of[i] = j; i++; j++; }
    else if (T[(i + 1) * W + j] >= T[i * W + j + 1]) i++; else j++;
  }
  return of;
}
const keyOf = (n) => n.tag; // 只看标签：类名变了（点开、选中）的元素还是那一个元素，该留着只改属性
const sameAttrs = (a, b) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);

// 新的一份的结构压成一行（元素个数 + 标签次序的数）。固定脚本放完了照同一个算法数手上的，对不上就不算数、照旧要整份（见 public/rbi.js 的 finger）
function finger(nodes) {
  let n = 0, h = 9;
  const stack = [];
  const push = (c) => { for (let i = c.length - 1; i >= 0; i--) if (c[i].tag) stack.push(c[i]); };
  push(nodes);
  while (stack.length) {
    const e = stack.pop();
    if (SKIP_FINGER.has(e.tag.toLowerCase())) continue;
    n++;
    const t = e.tag.toUpperCase();
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 387420489);
    h = Math.imul(h ^ 124, 387420489);
    push(e.c || []);
  }
  return n + ':' + h;
}

// baseText：访客手上那一份的正文（净化好的）；nextText：新的一份的正文（净化好的）。
// 回 { ops, bytes, fp }，或者 null（变得太多太大）。ops 按手上的那一份数结构位置（和点击的位置同一种写法；空的是 body 自己），从浅到深：
//   { p: 位置, a: [[名字, 值], …] }            这个元素的属性整份换成这些
//   { p: 位置, f: 第几个子节点起, n: 几个, h: 新的那一段 }   这个元素里从第 f 个子节点起的 n 个，换成这一段（n 是 0 就是插进去）
function diffInner(baseText, nextText, maxOps) {
  const next = String(nextText || '');
  let A, B;
  try { A = html.parse(String(baseText || '')); B = html.parse(next); } catch (e) { return null; }
  const ops = [];
  let bytes = 0, over = false;
  const budget = Math.max(4096, Math.round(next.length * 0.3)); // 变了的加起来超过新的一份的三成：不值得，整份
  const words = wordsOf();
  const fullCache = new WeakMap();
  const hStr = (h, s) => { for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 387420489); return h; };
  const treeHash = (n) => {
    if (!n.tag) return hStr(17, String(n.v));
    let h = fullCache.get(n);
    if (h !== undefined) return h;
    h = hStr(31, n.tag);
    if (n.a) for (const p of n.a) { h = hStr(Math.imul(h ^ 1, 387420489), String(p[0])); h = hStr(Math.imul(h ^ 2, 387420489), String(p[1])); }
    if (n.c) for (const c of n.c) h = Math.imul(h ^ treeHash(c), 387420489);
    fullCache.set(n, h);
    return h;
  };
  const tooMuch = (size) => { bytes += size; if (ops.length > maxOps || bytes > budget) over = true; return over; };
  const region = (path, f, n, oldNodes, newNodes) => {
    const a = html.serialize(oldNodes), b = html.serialize(newNodes);
    if (a === b) return;
    if (tooMuch(b.length + 24)) return;
    ops.push({ p: path, f, n, h: b });
  };
  const walk = (a, b, path) => { // 对上了的两个元素：先 O(1) 比整棵子树哈希，完全一致直接跳过
    if (treeHash(a) === treeHash(b) && (a.c || []).length === (b.c || []).length && sameAttrs(a.a, b.a)) return;
    if (!sameAttrs(a.a, b.a)) {
      const list = b.a.map((p) => [p[0], String(p[1])]);
      if (tooMuch(list.reduce((s, p) => s + p[0].length + p[1].length + 8, 0))) return;
      ops.push({ p: path, a: list });
    }
    kids(a, b, path);
  };
  const kids = (a, b, path) => {
    const ka = html.kids(a), kb = html.kids(b), ca = a.c || [], cb = b.c || [];
    const ia = new Map(ca.map((x, i) => [x, i])), ib = new Map(cb.map((x, i) => [x, i]));
    const of = align(ka, kb, words);
    let pa = -1, pb = -1; // 到这里为止对上了的最后一个元素，在手上的、新的里各是第几个子节点
    for (let i = 0; i < ka.length && !over; i++) {
      const j = of[i];
      if (j < 0) continue;
      const ea = ia.get(ka[i]), eb = ib.get(kb[j]);
      region(path, pa + 1, ea - pa - 1, ca.slice(pa + 1, ea), cb.slice(pb + 1, eb)); // 两个对上了的元素之间的一段
      walk(ka[i], kb[j], path ? path + '/' + i : String(i));
      pa = ea; pb = eb;
    }
    if (!over) region(path, pa + 1, ca.length - pa - 1, ca.slice(pa + 1), cb.slice(pb + 1)); // 最后一个对上了的元素后面的一段
  };
  kids({ tag: '#', a: [], c: A }, { tag: '#', a: [], c: B }, '');
  return over ? { ops: [], bytes: bytes, over: bytes > budget ? 'bytes' : ops.length > maxOps ? 'ops' : 'cells' } : { ops, bytes, fp: finger(B) };
}

// 变得太多太大（变的加起来超过新的一份的三成、处数太多、比的工作量太大）：不算，回 null，调用方照旧发整份。
//   info 给了的话，把是哪一样（over）、加起来多少字节（bytes）记在它上面，给排查用（只有代码和数）
//   maxOps：一份里最多几处，不给就是 MAX_OPS（400）。宿主可以给大的（edge/edge.js 的 RBI_DELTA_MAX_OPS）：页面一段一段画出来的，
//   后面那一帧比他手上那一帧多出几百上千个小改动，每处都不大——按 400 就改成发整份了，访客要整份解析、再换页面
function diff(baseText, nextText, info, maxOps) {
  const out = diffInner(baseText, nextText, Number.isInteger(maxOps) && maxOps > 0 ? maxOps : MAX_OPS);
  if (!out) return null;
  if (out.over) { if (info) { info.over = out.over; info.bytes = out.bytes; } return null; }
  return out;
}
module.exports = { diff, finger };
