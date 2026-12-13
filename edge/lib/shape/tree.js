'use strict';
// 两棵页面怎么对齐：元素、临时多出来的一块、表格和列表。文字怎么绑交给 bind。
module.exports = function (ops) {
const html = ops.html;
const crypto = ops.crypto;
const { getPtr, W, findStr, flatten, escKey } = ops;
const MARK = ops.MARK;
const zoneLib = ops.zoneLib;
function alignEl(a, b, ctx, path) {
  if (String(a.tag).toLowerCase() !== String(b.tag).toLowerCase()) { ctx.cut++; return null; } // 同一个位置上两边标签不一样：对不上，这一块剪掉、留空
  if (a.tag === 'ops.script') ops.rejectAt(ctx, 'ops.script', path);
  const out = { e: a.tag, a: [], c: [] };
  const names = new Set([...a.a.map((x) => x[0]), ...b.a.map((x) => x[0])]);
  for (const name of names) {
    if (/^on/i.test(name) || name === 'data-xy-id') continue; // 事件属性不进样子；引擎的元素编号由边缘在填好的文档里重新编
    const va = html.attr(a, name), vb = html.attr(b, name);
    if (name === 'class') { // 两边都有的那些留下
      const tb = new Set(String(vb || '').split(/\s+/));
      const common = String(va || '').split(/\s+/).filter((t) => t && tb.has(t));
      if (common.length) out.a.push(['class', common.join(' ')]);
      continue;
    }
    if (va === undefined || vb === undefined) { if (va !== vb) ctx.dropped++; continue; } // 只有一边有：不共用
    const bound = ops.bindValue(va, vb, ctx, path + '[@' + name + ']');
    if (bound === ops.DROP) { ctx.dropped++; continue; } // 对不上：这一项不留（编号、给脚本读的数据、链接、输入框的值、提示都一样——这一格留空，页面其余部分照常）
    out.a.push([name, bound]);
  }
  const add = (kid) => { // 时钟那一格：文字不留，元素上记下写法（时间照答复里的时区设置写的，再记下取哪里的时区）。收的时候差不多是“现在”的时间槽：记下写法（data-rbi-live）
    if (!kid) return;
    if (kid.clock) { out.a.push(['data-rbi-clock', kid.clock]); if (kid.zone) out.a.push(['data-rbi-tz', { k: kid.zone[0], ptr: kid.zone[1] }]); out.c.push({ t: 'text', v: '' }); return; }
    const rs = kid.x ? kid.x.filter((x) => x && typeof x === 'object' && x.rel) : [];
    if (rs.length) { // 相对时间的一格：这个时间值、各种单位的写法记在元素上（填的时候写成 data-rbi-rel），字由访客的脚本写。一个元素上只能记一格
      const i = kid.x.indexOf(rs[0]);
      if (rs.length === 1 && kid.x.every((x) => typeof x === 'string' || x === rs[0]) && !out.a.some((x) => x[0] === 'data-rbi-rel')) { rs[0].pre = kid.x.slice(0, i).join(''); rs[0].suf = kid.x.slice(i + 1).join(''); out.a.push(['data-rbi-rel', rs[0]]); out.c.push({ t: 'text', v: '' }); return; }
      out.c.push({ t: 'blank' }); return;
    }
    const one = kid.x && kid.x.length === 1 ? kid.x[0] : null;
    if (one && typeof one === 'object' && one.live) { out.a.push(['data-rbi-live', one.date]); if (one.zone) out.a.push(['data-rbi-tz', { k: one.zone[0], ptr: one.zone[1] }]); }
    out.c.push(kid);
  };
  const rowTop = !!ctx.rowTop;
  ctx.rowTop = false; // “这一层是一行”的记号只给这一层自己用
  layer(ops.shapeKids(a), ops.shapeKids(b), String(a.tag), out, add, ctx, path, 0, rowTop);
  return out;
}
// 某一层的子节点 → 放进 out。from 是这一层的头一个子节点在 path 下面的序号（列表前、列表后的固定部分各算半层，序号接着数）
//   先认列表（见 tryList）：认出来了，行前、行后的固定部分各自再当一层来做（里面还可以有列表）；
//   认不出列表：逐个对（个数不同的见 mixKids）。对完还留着“看着是数据行、却对不上数组”的一串（见 rowsChain）：行数是数据，留不得——
//   这一张表留空，页面其余部分照常抠。一行自己的格子不套这条：几个格子结构一样（三列纯文字的表）是常事，不丢数据
function layer(la, lb, tag, out, add, ctx, path, from, rowTop) {
  const pos = [], hitAt = [], use = []; // 每个子节点：对完落在 out.c 的哪里、这一格有没有对到数据、是不是两边对上的一格
  const priorFail = ctx.rowFail;
  ctx.rowFail = null;
  let list = null, listErr = null;
  try { list = tryList({ tag, a: [], c: la }, { tag, a: [], c: lb }, ctx, path, rowTop, from); }
  catch (e) { // 认列表认到一半对不上（行里的字对不到答复、页面自己排了次序……）：口令、正文、没画完还是整页不共用；其余的当“对不上数组的表”处理——这一张表留空
    if (!e.reason || rowTop || e.reason === 'blocked' || e.reason === 'ops.script' || e.reason === 'unfinished' || e.reason === 'slow') throw e;
    listErr = e;
    ops.note(ctx, path, 'list-failed ' + e.reason + '@' + String(e.at || '').slice(path.length), ' ' + (e.note ? e.note + ' ' : '') + String(e.info || '').replace(/^node=\S+/, '').slice(0, 120));
  }
  const rowFail = ctx.rowFail;
  ctx.rowFail = priorFail;
  if (list) { // 这一层是列表：行前面的固定部分、行样子、行后面的固定部分
    layer(list.pre, list.preB, tag, out, add, ctx, path, from, rowTop);
    out.c.push(list.node);
    layer(list.tail, list.tailB, tag, out, add, ctx, path, from + list.pre.length + 1, rowTop);
    return;
  }
  if (la.length !== lb.length) mixKids(la, lb, out, pos, hitAt, use, add, ctx, path, from, rowTop);
  else for (let i = 0; i < la.length; i++) {
    pos[i] = out.c.length;
    const before = ctx.slots + ctx.dropped + ctx.blanked;
    add(alignNode(la[i], lb[i], ctx, path + '/' + (from + i)));
    hitAt[i] = ctx.slots + ctx.dropped + ctx.blanked > before;
    use[i] = !!la[i].tag && !!lb[i].tag;
  }
  pos[la.length] = out.c.length;
  if (rowTop) return;
  const run = listErr && listErr.run ? listErr.run : null; // 认列表没认成的那一串行：这一张表留空
  const ra = run ? la.filter((x) => x.tag && !html.SKIP.has(x.tag.toLowerCase())) : [];
  const first = run ? la.indexOf(ra[run.s]) : -1, last = run ? la.indexOf(ra[run.s + run.n - 1]) : -1;
  const blanked = (pos.table || []).some(([f, t]) => first >= f && last <= t); // 子节点个数不同时前面已经整张表留空了
  if (run && first >= 0 && last >= first) { // 对得上一个数组的一串行，却填不成（页面自己排了次序，又认不出按什么排……）：三行以上的这一页不共用，不留一张没有这张表的页；一两行的当对不上数组，这一张表留空
    if (run.n >= 3 && listErr.real && !ctx.inRow) throw listErr;
    if (!blanked) blankRun(out, pos, first, last - first + 1, ctx, path + '/' + (from + first), listErr); // 子节点个数不同时前面已经整张表留空了
  }
  else { const chain = ctx.inRow ? null : rowsChain(la, use, hitAt); if (chain) blankRun(out, pos, chain.s, chain.n, ctx, path + '/' + (from + chain.s), rowFail); } // 看着是数据行，却对不上哪个数组：行数留不得
}
// 两边对上的子元素里，挨着的一串同一个骨架的，有几个带着数据：够格当“数据行”的一串（不少于三行、至少两行带着数据；有几串取最长的），没有返回 null
function rowsChain(nodes, use, hitAt) {
  let prevEl = -1, chain = null, best = null;
  const close = () => { if (chain && chain.n >= 3 && chain.gained >= 2 && (!best || chain.n > best.n)) best = chain; chain = null; };
  for (let i = 0; i < nodes.length; i++) {
    if (!use[i]) continue; // 文字，或者只在一边有的（已经剪掉）
    if (prevEl >= 0 && html.skeleton(nodes[i]) === html.skeleton(nodes[prevEl])) { chain.n++; if (hitAt[i]) chain.gained++; } else { close(); chain = { s: i, n: 1, gained: hitAt[i] ? 1 : 0 }; }
    prevEl = i;
  }
  close();
  return best;
}
function alignNode(na, nb, ctx, path) {
  if (ctx.until && Date.now() > ctx.until) ops.rejectAt(ctx, 'slow', path); // 占着边缘太久了：这一页先按人收
  if (!!na.tag !== !!nb.tag || String(na.tag).toLowerCase() !== String(nb.tag).toLowerCase()) { // 同一个位置上两边一个是文字、一个是元素，或者标签不一样：对不上，这一格两边都剪掉、留空
    if (!ctx.rowTop) { // 其中一边是一大块、里面带着列表，另一边几乎是空的：没画完，不拿去抠（见 mixKids）
      const sa = na.tag ? sizeOf(na) : 0, sb = nb.tag ? sizeOf(nb) : 0, big = sa >= sb ? na : nb;
      if (Math.min(sa, sb) < 4 && Math.max(sa, sb) >= 20 && big.tag && hasList(big)) ops.rejectAt(ctx, 'unfinished', path, ' size=' + sa + '/' + sb);
    }
    ctx.cut++;
    return null;
  }
  return na.tag ? alignEl(na, nb, ctx, path) : ops.alignText(na, nb, ctx, path);
}
// 这一层里看着是数据行（挨着的一串同一个骨架、好几个带着数据）、却对不上哪个数组：这一张表留空（这一串整串不留），页面其余部分照常抠
function blankRun(out, pos, s, n, ctx, path, why) {
  for (let i = s + n - 1; i >= s; i--) out.c.splice(pos[i], pos[i + 1] - pos[i]);
  ctx.tables++;
  ops.note(ctx, path, 'blank-table', ' rows=' + n + (why ? ' ' + why.reason + ' ' + (why.note || String(why.info || '').replace(/^node=\S+/, '').slice(0, 160)) : ''));
}
const sigOf = (n) => { // 一种子元素：标签 + 头一个类名
  if (!n.tag) return '';
  const first = String(html.attr(n, 'class') || '').trim().split(/\s+/).filter(Boolean)[0];
  return n.tag + '.' + (first || '');
};
function sizeOf(el) { // 这个元素里一共有几个元素（自己算在内）
  let n = 1;
  for (const k of el.c || []) if (k.tag) n += sizeOf(k);
  return n;
}
// 这一块里有没有列表：某一层有挨着的三个以上同一个骨架的子元素
function hasList(el) {
  const kids = html.kids(el);
  let run = 1;
  for (let i = 0; i < kids.length; i++) {
    if (hasList(kids[i])) return true;
    if (i && html.skeleton(kids[i]) === html.skeleton(kids[i - 1])) { if (++run >= 3) return true; } else run = 1;
  }
  return false;
}
// 两边子节点个数不同（列表前面认过了，没认成）。三种情况：
//   1 一边的这一层几乎是空的、另一边有一大块（主区域没画出来：数据还没回来就拍了）——这一对没收完，不拿去抠：抛出去，调用方重收一对
//   2 同一种的子元素（标签、头一个类名相同）两边个数不同、又不止两三个：这是一张表，行数是数据，却对不上数组——这一张表留空
//   3 其余：对得上的照常对（按“同一种”找出次序一致的最长一串）；只在一边出现的那一块（侧栏、抽屉、临时面板）剪掉，这一格留空，不因为它整页失败
function mixKids(la, lb, out, pos, hitAt, use, add, ctx, path, from, rowTop) {
  const sa = la.reduce((n, k) => n + (k.tag ? sizeOf(k) : 0), 0), sb = lb.reduce((n, k) => n + (k.tag ? sizeOf(k) : 0), 0);
  if (!rowTop && !ctx.inRow && Math.min(sa, sb) < 4 && Math.max(sa, sb) >= 20) ops.rejectAt(ctx, 'unfinished', path, ' el=' + ops.elRun(la) + '/' + ops.elRun(lb) + ' size=' + sa + '/' + sb);
  const n = la.length, m = lb.length, count = (list) => { const h = new Map(); for (const k of list) if (k.tag) { const s = sigOf(k); h.set(s, (h.get(s) || 0) + 1); } return h; };
  const ca = count(la), cb = count(lb);
  const pairs = new Array(n).fill(-1); // 这一边的第几个 ↔ 另一边的第几个
  if (n * m <= 4000000) {
    const kind = (k) => (k.tag ? sigOf(k) : (String(k.v).trim() ? '#' + String(k.v) : '')); // 只有空白的文字不参与配对
    const ua = la.map(kind), ub = lb.map(kind), W = m + 1, L = new Uint32Array((n + 1) * W); // 最长的公共次序
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * W + j] = ua[i] && ua[i] === ub[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (ua[i] && ua[i] === ub[j]) { pairs[i] = j; i++; j++; }
      else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) i++; else j++;
    }
  } else for (let i = 0; i < Math.min(n, m); i++) if (la[i].tag && lb[i].tag && sigOf(la[i]) === sigOf(lb[i])) pairs[i] = i; // 太多了不逐个找：前面的照位置对
  const table = new Set(), told = new Set(); // 情况 2：同一种的两边个数不同、又不止两三个
  for (let i = 0; i < n; i++) if (la[i].tag && !rowTop && !ctx.inRow) { const s = sigOf(la[i]), x = ca.get(s) || 0, y = cb.get(s) || 0; if (x !== y && Math.max(x, y) >= 3) table.add(s); }
  let ws = []; // 元素之间只有空白的文字：跟着后面留下的那一格走
  for (let i = 0; i < n; i++) {
    const k = la[i];
    pos[i] = out.c.length;
    use[i] = false;
    hitAt[i] = false;
    const drop = (what) => { ws = []; ops.note(ctx, path + '/' + (from + i), what, k.tag ? ' ' + sigOf(k) + ' size=' + sizeOf(k) : ' len=' + String(k.v).trim().length); };
    if (!k.tag) {
      if (!String(k.v).trim()) { ws.push(k.v); continue; }
      if (pairs[i] < 0) { ctx.cut++; drop('cut-text'); continue; } // 只在一边有的字：剪掉，这一格留空
      const before = ctx.slots + ctx.dropped + ctx.blanked;
      out.c.push(ops.alignText(k, lb[pairs[i]], ctx, path + '/' + (from + i)));
      hitAt[i] = ctx.slots + ctx.dropped + ctx.blanked > before;
      ws = [];
      continue;
    }
    const s = sigOf(k);
    if (table.has(s)) { // 这一张表留空
      if (!told.has(s)) { told.add(s); ctx.tables++; ops.note(ctx, path, 'blank-table', ' ' + s + ' rows=' + (ca.get(s) || 0) + '/' + (cb.get(s) || 0)); }
      { const r = pos.table && pos.table[pos.table.length - 1]; if (r && r[1] === i - 1) r[1] = i; else (pos.table = pos.table || []).push([i, i]); } // 记下留空的范围（挨着的连成一段）
      ws = [];
      continue;
    }
    if (pairs[i] < 0) { ctx.cut++; drop('cut'); continue; } // 只在这边有的一块（侧栏、抽屉、临时面板）：剪掉，这一格留空
    for (const w of ws) out.c.push({ t: 'text', v: w });
    ws = [];
    const before = ctx.slots + ctx.dropped + ctx.blanked;
    add(alignNode(k, lb[pairs[i]], ctx, path + '/' + (from + i)));
    hitAt[i] = ctx.slots + ctx.dropped + ctx.blanked > before;
    use[i] = true;
  }
}

// 某一层的子元素里有一串挨着的、同一个骨架的行，个数与某个数组的长度相同：这是列表（这一层还可以有固定的开头、结尾，比如一个标题）。
// 留一行当行样子，行里的值绑到数组元素上的相对指针。行前、行后的固定部分跟着一起返回，由调用方照常对齐；不是列表返回 null。
// 两份里至少有一份看到这一行重复过（不少于两行）才算；两份各只有一行的，可能只是一张卡片
// 一串挨着的行里，头尾上也可能有固定的几行（写法跟数据行一样的一条“新建”）：头、尾各留几行当固定的，从少到多各试一遍
const EDGES = [[0, 0], [1, 0], [0, 1], [1, 1], [2, 0], [0, 2], [2, 1], [1, 2], [2, 2]];
// 两行算同一种：骨架一样；或者格子不一样多——少的那几格是多出来的那几格的开头几格，格子里的块也是这样（depth 层以内）。
// 有的行多一个可选的格子，格子里的标签块有的行多几个：还是同一张表
function compat(x, y, depth) {
  if (x.tag !== y.tag) return false;
  if (html.skeleton(x) === html.skeleton(y)) return true;
  if (!depth) return false;
  const kx = html.kids(x), ky = html.kids(y), n = Math.min(kx.length, ky.length);
  if (n < 1 || kx.length === ky.length) return false; // 格子一样多却不一样：不是“多几格”
  for (let i = 0; i < n; i++) if (!compat(kx[i], ky[i], depth - 1)) return false;
  return true;
}
function tryList(a, b, ctx, path, rowTop, from) {
  ctx.listNote = []; // 这一层试认列表的经过（排查用，只有位置和元数据）
  const la = ops.shapeKids(a), lb = ops.shapeKids(b);
  const elems = (list) => list.filter((n) => n.tag && !html.SKIP.has(n.tag.toLowerCase()));
  const ra = elems(la), rb = elems(lb);
  if (!ra.length || !rb.length) return null;
  const runs = []; // 每一串挨着的、同一个骨架的子元素
  for (let i = 0; i < ra.length;) {
    let j = i + 1;
    for (; j < ra.length && compat(ra[j], ra[i], 2); j++); // 同一种的行挨着算一串
    runs.push({ s: i, n: j - i });
    i = j;
  }
  // 同一串里按“标签 + 头一个类名”再分成几小串，也各试一遍：挨着的两串标签相同、类名不同（一张表后面跟着另一组），整串对不上数组时分开能对上
  for (const { s, n } of runs.slice()) {
    if (n < 4) continue;
    for (let i = s; i < s + n;) {
      let j = i + 1;
      for (; j < s + n && sigOf(ra[j]) === sigOf(ra[i]); j++);
      if (j - i >= 2) runs.push({ s: i, n: j - i, sub: true });
      i = j;
    }
  }
  // 一整段挨着、标签相同的元素（格子里小标签的个数跟着数据变，各行的骨架都不一样，上面分不成一串）：整段也当一串试一遍，放在后面试
  for (let i = 0; i < ra.length;) {
    let j = i + 1;
    for (; j < ra.length && ra[j].tag === ra[i].tag; j++);
    if (j - i >= 2 && !runs.some((r) => !r.sub && !r.loose && r.s === i && r.n === j - i)) runs.push({ s: i, n: j - i, loose: true });
    i = j;
  }
  runs.sort((x, y) => (x.loose ? 2 : x.sub ? 1 : 0) - (y.loose ? 2 : y.sub ? 1 : 0) || y.n - x.n); // 整串的先试，长的先试；整段同标签的最后试
  const same = (x, y) => html.skeleton(x) === html.skeleton(y);
  let first = null, failRun = null; // 没认成的那一串行（留空用）
  const tried = new Set(); // 同样的那几行只试一遍（整串的、按类名分的、同标签的会重复）：被拒的那一遍不便宜
  for (const { s, n, loose } of runs) {
    if (rowTop && !(s === 0 && n === ra.length)) continue; // 一行的各个格子不是列表——除非这一行的子元素全是同一种
    const tail = ra.length - s - n, nb = rb.length - tail;
    if (nb < s + 1 || (n < 2 && nb - s < 2)) continue; // 两份合起来，这一行至少重复过一次
    if (!ra.slice(0, s).every((r, i) => same(r, rb[i])) || !ra.slice(s + n).every((r, i) => same(r, rb[nb + i]))) continue; // 行前、行后的固定部分两边要一样
    if (!loose && !rb.slice(s, nb).every((r) => compat(r, ra[s], 2))) continue; // 另一份的这些行也都是同一种（整段同标签的那一串只看标签）
    for (const [p, q] of EDGES) {
      const m = n - p - q, m2 = nb - p - q;
      if (m < 1 || m2 < 1 || (m < 2 && m2 < 2)) continue; // 留下的行：两份合起来至少重复过一次
      const pre = la.slice(0, la.indexOf(ra[s + p])), preB = lb.slice(0, lb.indexOf(rb[s + p])), post = la.slice(la.indexOf(ra[s + n - q - 1]) + 1), postB = lb.slice(lb.indexOf(rb[nb - q - 1]) + 1);
      if (pre.length !== preB.length || post.length !== postB.length) continue;
      if (ctx.until && Date.now() > ctx.until) ops.rejectAt(ctx, 'slow', path); // 占着边缘太久了：这一页先按人收
      const mark = ((from || 0) + la.indexOf(ra[s + p])) + '/' + m + '/' + m2;
      if (tried.has(mark)) continue; // 这几行试过了
      tried.add(mark);
      let node;
      try { node = listNode(ra.slice(s + p, s + n - q), rb.slice(s + p, nb - q), a, ctx, path, (from || 0) + la.indexOf(ra[s + p])); } catch (e) { if (!e.reason || e.reason === 'slow') throw e; if (!first || (e.real && !first.real)) failRun = { s: s + p, n: n - p - q }; first = !first || (e.real && !first.real) ? e : first; ctx.rowFail = ctx.rowFail || e; continue; }
      if (node) return { node, pre, preB, tail: post, tailB: postB };
    }
  }
  if (first) { first.run = failRun; throw first; }
  return null;
}
// 这些行是不是某个答复数组的元素：是的话对出一行行样子。两边行数不同、却对不上数组：这一层是数据，留不得
function listNode(rowsA, rowsB, a, ctx, path, start) {
  const rowPath = path + '/' + start; // 这一行在页面上的真实位置
  const cands = ctx.A.arrays.filter((arr) => arr.len === rowsA.length);
  const note = (why, arr) => { ctx.listNote = (ctx.listNote || []).concat([path + ' ' + (arr ? (arr.ptr || '/') + ' ' : '') + why]).slice(-4); };
  if (!cands.length) { note('rows=' + rowsA.length + '/' + rowsB.length + ' no-array'); return null; }
  let last = null, seen = 0;
  for (const arr of cands) {
    const ea = getPtr(ctx.A.apis[arr.k].data, arr.ptr), eb = getPtr(ctx.B.apis[arr.k].data, arr.ptr);
    if (!Array.isArray(ea) || ea.length !== rowsA.length || !Array.isArray(eb) || eb.length !== rowsB.length) { note('len=' + (Array.isArray(ea) ? ea.length : 'x') + '/' + (Array.isArray(eb) ? eb.length : 'x'), arr); continue; }
    seen++;
    // 行里只认这个答复数组的元素里的值：指针是相对元素的下标。从所有元素里找——页面上第几行不一定是答复里的第几个元素
    // （换了数据的那份，页面照假数据排序，次序会变）
    const over = (list, deny) => {
      const ix = new Map(), ex = new Map();
      const add = (m, t, q) => { const l = m.get(t); if (l) { if (l.length < 64) l.push(q); } else m.set(t, [q]); };
      let ok = true;
      for (const el of list) { let f; try { f = flatten(el, deny); } catch (e) { ok = false; break; } for (const [t, l] of f.exact) for (const q of l) add(ex, t, { k: arr.k, ptr: q.ptr, arr: q.arr }); for (const [t, l] of f.index) for (const q of l) add(ix, t, { k: arr.k, ptr: q.ptr, arr: q.arr }); }
      return ok ? { ix, ex, strings: [...ix.keys()] } : null;
    };
    const wa = over(ea, ops.denyFor(ctx.A.apis[arr.k].pathname)), wb = over(eb, ops.denyFor(ctx.B.apis[arr.k].pathname));
    if (!wa || !wb) continue;
    const rowCtx = ops.makeCtx(ctx.A, ctx.B, ctx.mode, { rel: true, rowTop: true, ixA: wa.ix, ixB: wb.ix, exA: wa.ex, exB: wb.ex, stringsA: wa.strings, first: ops.firstChars(wa.ix), elemsA: ea, elemsB: eb, arrK: arr.k, now: ctx.now, tzMin: ctx.tzMin, until: ctx.until, text: ctx.text });
    let row;
    try { row = rowTemplate(rowsA, rowsB, rowCtx, rowPath, (w) => note(w, arr)); }
    catch (e) { if (e.reason && e.reason !== 'unfinished' && e.reason !== 'blocked' && e.reason !== 'slow') { last = e; note('tpl ' + e.reason + '@' + String(e.at || '').slice(rowPath.length) + ' ' + String(e.info || '').replace(/^node=\S+/, '').slice(0, 110), arr); if (e.reason === 'text' && e.info) last.info += rowOffsets(rowsA, rowsB, ea, eb, String(e.at || '').slice(rowPath.length), ctx.tzMin); continue; } throw e; }
    if (!row) continue; // 行样子一格都对不上（原因记在 listNote 里）
    if (!rowCtx.slots) { note('no-slots', arr); continue; }
    const zA = (q) => ops.zoneUsed(q, 'a', ctx.A), zB = (q) => ops.zoneUsed(q, 'b', ctx.B); // 行里的时间跟时区设置走的：两份各自的时区
    const orderA = rowOrder(row, rowsA, ea, ctx.tzMin, zA), orderB = rowOrder(row, rowsB, eb, ctx.tzMin, zB); // 页面上的第几行是答复里的第几个元素
    let sort = null, ea2 = ea, eb2 = rowsB.map((r, i) => eb[orderB[i] >= 0 ? orderB[i] : i]); // 页面上第几行是答复里的第几个元素（ea2、eb2：按页面上的次序排好的元素）
    if (orderA.some((x, i) => x >= 0 && x !== i)) { // 页面自己排了次序（真实的这一份上，次序就跟答复不一样）：按什么排的要认得出来，填的时候照它排
      sort = sortRule(ea, eb, orderA, orderB, ctx.tzMin, ctx.mode, ctx.until); // 两份都按它排得出页面上的次序才算（换了数据的那一份也得对得上：碰巧次序一致的字段不算）
      if (!sort) { try { ops.rejectAt(ctx, 'text', rowPath, ' reordered=1 rows=' + rowsA.length + ' no-sort-rule ' + sortTried); } catch (e) { e.real = true; throw e; } } // 认不出：填出来次序会不一样，这一页不共用
      ops.pageNote(ctx, rowPath, 'sorted', ' by=' + sort.note);
      ea2 = sortedElems(ea, sort.by, ctx.tzMin) || ea2;
      eb2 = sortedElems(eb, sort.byB || sort.by, ctx.tzMin) || eb2;
    }
    if (!varying(row, rowsA, rowsB, ea2, eb2, ctx.tzMin, zA, zB)) { note('same', arr); continue; } // 各行都一样：那是固定的几块，不是数据
    reconcile(row, rowsA, rowsB, ea2, eb2, rowPath, ctx.tzMin, zA, zB, ctx);
    const nEnum = enumCells(row, rowsA, rowsB, ea2, eb2, rowPath, arr.k, ctx, rowCtx, (w) => ops.pageNote(ctx, rowPath, 'enum', ' ' + w)); // 留空的格里，是“页面照一个值写出来的字”的：记下对照表，这一格也成槽
    const blanks0 = ctx.blanked; // 核对每一行以后留空的格记在整页的账上，行里的留空数要加上这一段
    try { checkRows(row, rowsA, ea2, rowPath, ctx, 'A'); checkRows(row, rowsB, eb2, rowPath, ctx, 'B'); } catch (e) { if (e.reason === 'text' || e.reason === 'list') { e.real = true; last = e; ctx.rowFail = e; note('check ' + String(e.at || '').slice(rowPath.length) + ' ' + String(e.info || '').replace(/^node=\S+/, '').replace(/arrays=\d+ lens=[\d,]*/, '').slice(0, 110), arr); continue; } throw e; } // 留空以后行样子里一个槽都不剩：这个数组不对
    const rowBlank = rowCtx.blanked + (ctx.blanked - blanks0);
    blankKinds(row, rowsA, rowsB, rowPath, ctx); // 排查用：留空的格，两份各行的字长什么样（只有字符类别的骨架和见过几行）
    ops.pageNote(ctx, rowPath, 'list', ' rows=' + rowsA.length + '/' + rowsB.length + ' cells=' + rowCtx.textCells + ' blank=' + rowBlank + (sort ? ' sorted' : '')); // 认出了一个列表：几行、几格文字、几格留空（只有个数）
    ctx.slots += rowCtx.slots; ctx.dropped += rowCtx.dropped; ctx.cuts += rowCtx.cuts; ctx.dateSlots += rowCtx.dateSlots || 0; ctx.numSlots = (ctx.numSlots || 0) + (rowCtx.numSlots || 0); ctx.enumSlots = (ctx.enumSlots || 0) + nEnum; ctx.blanked += rowCtx.blanked; ctx.textCells += rowCtx.textCells; ctx.tables += rowCtx.tables; ctx.lists++;
    ctx.listNote = [];
    for (const x of rowCtx.notes) ops.pageNote(ctx, '', x); // 行里拿掉了什么：并回整页的记录（这里的 note 是记“试认列表的经过”的那个同名的局部函数，得用整页的那个）
    const after = (a.c || [])[(a.c || []).indexOf(rowsA[0]) + 1]; // 第一行后面的空白：照原样留在行与行之间
    return { l: Object.assign({ k: arr.k, ptr: arr.ptr, rel: ctx.rel }, sort ? { sort: sort.by } : {}), row, sep: after && !after.tag && !String(after.v).trim() ? String(after.v) : '' }; // 页面自己排了次序的：记下按什么排
  }
  if (seen && rowsA.length !== rowsB.length) throw last || Object.assign(new Error('shape rejected: list'), { reason: 'list', at: path }); // 两边行数不同、却对不上数组：这一层是数据，留不得
  return null;
}
// 一行里各个槽的值
function rowSignature(tpl, elem, tz, zoneOf) {
  const vals = [];
  const walk = (n) => {
    if (!n || n.l) return;
    const val = (s) => { const v = ops.slotGet(s, null, elem, tz, zoneOf); return v === ops.CLASH ? '' : v; };
    if (n.x) { for (const s of n.x) if (typeof s !== 'string') vals.push(val(s)); return; }
    for (const [, v] of n.a || []) for (const s of (Array.isArray(v) ? v : [v])) if (s && typeof s === 'object' && s.k !== undefined) vals.push(val(s));
    for (const c of n.c || []) walk(c);
  };
  walk(tpl);
  return vals.join('|');
}
const varying = (tpl, ra, rb, ea, eb, tz, zA, zB) => { const s = new Set(); for (let i = 0; i < ra.length; i++) s.add(rowSignature(tpl, ea[i], tz, zA)); for (let j = 0; j < rb.length; j++) s.add(rowSignature(tpl, eb[j], tz, zB)); return s.size > 1; };
// ---------- 行样子 ----------
// 一行的子节点对到底行的子节点上：元素按骨架一一对应（最长的公共次序），文字节点跟文字节点对应。
// 对不上的（格子里的块跟着数据变多变少）两边各剩下几个元素：标签一样、里面的标签序列最像的配成一对。底行有、这一行没有的：-1
function lcsMap(kb, kr) { // 两个序列按相等的元素一一对应（最长的公共次序）：kb 的第几个对应 kr 的第几个，对应不上 -1
  const n = kb.length, m = kr.length, map = new Array(n).fill(-1);
  if (n * m > 40000) { for (let i = 0; i < Math.min(n, m); i++) if (kb[i] === kr[i]) map[i] = i; return map; } // 太多了不逐个找：前面的照位置对
  const W = m + 1, L = new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * W + j] = kb[i] === kr[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (kb[i] === kr[j]) { map[i] = j; i++; j++; }
    else if (L[(i + 1) * W + j] > L[i * W + j + 1] || (L[(i + 1) * W + j] === L[i * W + j + 1] && kb[i].length <= kr[j].length)) i++; else j++; // 跳过哪个更好就跳过哪个；一样好时留着更具体的那个元素等它的对手
  }
  return map;
}
const TAG_LIST = new WeakMap(); // 一个元素里面的标签序列（算一次记在元素上：每一行都要按底行对格子）
function alignCells(base, row) {
  const bk = ops.shapeKids(base), rk = ops.shapeKids(row), n = bk.length;
  if (base === row) return bk.map((_, i) => i);
  const keyOf = (k) => (k.tag ? 'e' + html.skeleton(k) : 't');
  const kb = bk.map(keyOf), kr = rk.map(keyOf), map = lcsMap(kb, kr), m = rk.length;
  const leftB = [], leftR = [], used = new Set(map.filter((x) => x >= 0));
  for (let i = 0; i < n; i++) if (map[i] < 0 && bk[i].tag) leftB.push(i);
  for (let j = 0; j < m; j++) if (!used.has(j) && rk[j].tag) leftR.push(j);
  if (leftB.length && leftR.length) {
    const tags = (el) => { let out = TAG_LIST.get(el); if (!out) { out = []; (function w(x) { for (const c of ops.shapeKids(x)) if (c.tag) { out.push(String(c.tag).toLowerCase()); w(c); } })(el); TAG_LIST.set(el, out); } return out; };
    const tb = leftB.map((i) => tags(bk[i])), tr = leftR.map((j) => tags(rk[j])), tagOf = leftB.map((i) => String(bk[i].tag).toLowerCase());
    for (let a = 0; a < leftB.length; a++) {
      let best = -1, score = 0.15;
      for (let b = 0; b < leftR.length; b++) {
        if (String(rk[leftR[b]].tag).toLowerCase() !== tagOf[a]) continue;
        const s = !tb[a].length && !tr[b].length ? 1 : lcsLen(tb[a], tr[b]) / Math.max(1, tb[a].length, tr[b].length);
        if (s > score) { score = s; best = b; }
      }
      if (best >= 0) { map[leftB[a]] = leftR[best]; leftR.splice(best, 1); tr.splice(best, 1); }
    }
  }
  return map;
}
function lcsLen(a, b) { // 两个标签序列最长的公共次序有多长（都截到 60 个：只是比像不像）
  const x = a.slice(0, 60), y = b.slice(0, 60), W = y.length + 1, L = new Uint16Array((x.length + 1) * W);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i * W + j] = x[i] === y[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
  return L[0];
}
// 行样子：两边各取一行当底（格子数最多见的那种行里最常见的），一格一格地对。
//   各行的格子不一样多、格子里的块也不一样多：只留两边每一行都有的那几格（每一行按底行对格子），多出来的格子不进样子
//   这一行自己的子元素全是同一种的（一行就是一小串）：照旧整行对，里面可以再是列表
// 行样子里每个格子记着它是底行的第几格（ROW_CELLS）：核对每一行时按它对，不按先后位置
const ROW_CELLS = new WeakMap(), ROW_MAPS = new WeakMap();
function rowTemplate(rowsA, rowsB, ctx, rowPath, tell) {
  const base = (rows) => {
    const cnt = rows.map((r) => ops.shapeKids(r).length), h = new Map();
    for (const c of cnt) h.set(c, (h.get(c) || 0) + 1);
    let mc = cnt[0], mk = -1;
    for (const [c, k] of h) if (k > mk || (k === mk && c < mc)) { mc = c; mk = k; }
    const sk = new Map();
    for (const r of rows) if (ops.shapeKids(r).length === mc) sk.set(html.skeleton(r), (sk.get(html.skeleton(r)) || 0) + 1);
    let best = null;
    for (const r of rows) if (ops.shapeKids(r).length === mc && (!best || sk.get(html.skeleton(r)) > sk.get(html.skeleton(best)))) best = r;
    return best;
  };
  const ba = base(rowsA), bb = base(rowsB), ka = ops.shapeKids(ba).filter((c) => c.tag), kb = ops.shapeKids(bb).filter((c) => c.tag);
  const sameKind = (k) => k.length >= 2 && k.every((c) => compat(c, k[0], 2));
  if (sameKind(ka) && sameKind(kb)) return alignEl(ba, bb, ctx, rowPath); // 这一行自己的子元素全是同一种：照旧整行对
  const pair = alignCells(ba, bb), kb2 = ops.shapeKids(bb);
  ctx.rowTop = false;
  ctx.inRow = true; // 以下是行样子的格子：格子里的块跟着数据变多变少是常事，不按“一张表”“没画完”处理
  const row = alignEl({ tag: ba.tag, a: ba.a, c: [] }, { tag: bb.tag, a: bb.a, c: [] }, ctx, rowPath); // 这一行自己的属性
  if (!row) return null;
  const of = new Map();
  let dropped = 0;
  ops.shapeKids(ba).forEach((cell, i) => {
    if (pair[i] < 0 || rowsA.concat(rowsB).some((r) => alignCells(ba, r)[i] < 0)) { dropped++; return; } // 另一份的底行、或者有一行没有这一格：不进样子
    const kid = alignNode(cell, kb2[pair[i]], ctx, rowPath + '/' + i);
    if (!kid) return;
    // 格子里的块也跟着数据变多变少的（小标签）：各行的这一格里没有的那个位置上的块，不进样子
    const mine = rowsA.concat(rowsB).map((r) => { const k = alignCells(ba, r)[i]; return k < 0 ? [] : ops.shapeKids(ops.shapeKids(r)[k]).filter((c) => c.tag).map((c) => String(c.tag).toLowerCase()); });
    const tags = kid.c ? kid.c.filter((c) => c.e).map((c) => String(c.e).toLowerCase()) : [];
    if (tags.length) {
      const keep = tags.map((_, j) => mine.every((t) => lcsMap(tags, t)[j] >= 0));
      let j = -1;
      kid.c = kid.c.filter((c) => { if (!c.e) return true; j++; return keep[j]; });
    }
    row.c.push(kid); of.set(kid, i);  });
  tell('cells=' + row.c.length + '/' + ops.shapeKids(ba).length + ' dropped=' + dropped);
  return row.c.length ? (ROW_CELLS.set(row, { base: ba, of }), row) : null;
}
// 行样子里的每一格文字对到每一行上：{ 模板里的这一格, 它在模板里的上一层, 各行实际的字, 各行的答复元素, fits: 这一行有没有这一格 }
//   各行的格子不一样多、格子里的块不一样多的：每一行按底行对格子（alignCells），不按先后位置
function rowCells(tpl, rows, elems, at, want) { // want：要哪几种格（缺省是带着字或者槽的；看留空的格时另给）
  const kidsOf = (n) => (n.c || []).filter((c) => !ops.isHidden(c));
  const out = [];
  const info = ROW_CELLS.get(tpl);
  let memo = ROW_MAPS.get(tpl);
  if (info && !memo) ROW_MAPS.set(tpl, (memo = new WeakMap()));
  const maps = rows.map((r) => { if (!info || !r) return null; let m = memo.get(r); if (!m) memo.set(r, (m = alignCells(info.base, r))); return m; });
  const walk = (t, rs, es, p, top) => {
    const tk = kidsOf(t);
    for (let i = 0; i < tk.length; i++) {
      const tn = tk[i];
      if (tn.l) continue;
      let fits, cellOf;
      if (top && info) { // 行样子的格子
        const bi = info.of.get(tn);
        fits = rs.map((r, j) => !!r && !!maps[j] && maps[j][bi] >= 0);
        cellOf = (j) => (maps[j] && maps[j][bi] >= 0 ? kidsOf(rs[j])[maps[j][bi]] : null);
      } else { fits = rs.map((r) => !!r && i < kidsOf(r).length); cellOf = (j) => kidsOf(rs[j])[i]; }
      if (!fits.some(Boolean)) continue;
      if (want ? want(tn) : tn.t === 'text' || tn.x) out.push({ tn, up: t, at: p + '/' + i, texts: rs.map((r, j) => (fits[j] ? String((cellOf(j) || {}).v || '') : '')), es, fits, els: rs }); // els：各行的这一格（照一个值写出来的字外面那个元素的 class 跟着值变不改，要看它）
      else if (tn.e) {
        const next = [], es2 = [];
        rs.forEach((r, j) => { if (!fits[j]) return; const c = cellOf(j); if (c) { next.push(c); es2.push(es[j]); } });
        walk(tn, next, es2, p + '/' + i, false);
      }
    }
  };
  walk(tpl, rows, elems, at, true);
  return out;
}
// ---------- 页面自己排了次序 ----------
// 一个值怎么比：时间上的一刻（纪元、ISO）按毫秒，数字按大小，真假按 0/1，文字按字码。比不了的 null
function sortKey(v, tz) {
  if (typeof v === 'boolean') return ['n', v ? 1 : 0];
  if (typeof v === 'number') return isFinite(v) ? ['n', v] : null;
  if (typeof v !== 'string' || !v) return null;
  const ms = ops.epochMs(v, tz);
  if (ms !== null) return ['n', ms];
  return /^-?\d+(?:\.\d+)?$/.test(v) ? ['n', Number(v)] : ['s', v];
}
const GIDS = new Map(); // 分组用的值：文字只记摘要，样子里不留原文。同一个值只算一次
const groupId = (v) => { if (!v) return 'n'; if (v[0] !== 's') return 'n' + v[1]; let g = GIDS.get(v[1]); if (!g) { if (GIDS.size > 20000) GIDS.clear(); GIDS.set(v[1], (g = 's' + crypto.createHash('sha1').update(v[1]).digest('hex').slice(0, 12))); } return g; };
// 一条规则 = { ptr: 元素里的指针, dir: 1 从小到大 / -1 从大到小, groups?: 取值 → 先后 }。几条规则：前面的优先
// 排好以后各个位置上是原来的第几个元素；有一个元素比不了（没有那个值、不在表里）返回 null：说不清怎么排
const KEYS = new WeakMap(); // 一列值各元素的比较键（算一次）：排序规则要试几百遍，别每遍都重算
const keysOf = (list, ptr, tz) => { let m = KEYS.get(list); if (!m) KEYS.set(list, (m = new Map())); let k = m.get(ptr); if (!k) m.set(ptr, (k = list.map((e) => sortKey(getPtr(e, ptr), tz)))); return k; };
function sortedIdx(list, by, tz) {
  const out = list.map((_, i) => i);
  for (let i = by.length - 1; i >= 0; i--) {
    const one = by[i], col = keysOf(list, one.ptr, tz);
    const keys = col.map((v) => { if (!v) return null; if (!one.groups) return v; const r = one.groups[groupId(v)]; return r === undefined ? null : ['n', r]; });
    if (keys.some((k) => !k)) return null;
    out.sort((x, y) => { const a = keys[x], b = keys[y]; return one.dir * (a[0] === 'n' ? a[1] - b[1] : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0); });
  }
  return out;
}
const sortedElems = (list, by, tz) => { const p = sortedIdx(list, by, tz); return p ? p.map((i) => list[i]) : null; };
let sortTried = ''; // 排查用：试了多少种、各在哪一份上对得上（只有指针、方向、个数）
// 页面上的次序跟答复不一样：找出按元素里的哪个值排的。两份（真实的、换了数据的）都按它排得出页面上的次序才算。
// 一条规则认不出，再找两条的：先按一个取值分组（组 的先后照页面上的次序记下来），组里再按别的排
const SORT_MEMO = new WeakMap(); // 同一个数组的同一种页面次序，规则只找一遍：试认列表会把同一串行试好几遍
function sortRule(ea, eb, orderA, orderB, tz, mode, until) {
  let memo = SORT_MEMO.get(ea);
  if (!memo) SORT_MEMO.set(ea, (memo = new Map()));
  const key = mode + '|' + orderA.join(',') + '|' + orderB.join(',') + '|' + eb.length;
  const hit = memo.get(key);
  if (hit) { sortTried = hit.tried; return hit.rule; }
  const rule = sortRuleFind(ea, eb, orderA, orderB, tz, mode, until);
  memo.set(key, { rule, tried: sortTried });
  return rule;
}
function sortRuleFind(ea, eb, orderA, orderB, tz, mode, until) {
  const paths = new Set();
  ea.slice(0, 6).forEach((e) => { (function walk(v, p, d) { if (d > 4 || paths.size > 200) return; if (Array.isArray(v)) v.forEach((x, i) => walk(x, p + '/' + i, d + 1)); else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(v[k], p + '/' + escKey(k), d + 1); else paths.add(p); })(e, '', 0); });
  const fits = (order, perm) => { const pos = []; perm.forEach((e, k) => { pos[e] = k; }); return order.every((e, i) => e < 0 || pos[e] === i); }; // 对不上是哪个元素的行（几行的字一样）不核
  const name = (ptr, dir) => ptr + (dir < 0 ? ' desc' : ' asc');
  const rankOf = (ptr) => { const v = sortKey(getPtr(ea[0], ptr), tz), raw = getPtr(ea[0], ptr); return v[0] === 's' ? 2 : typeof raw === 'number' ? 1 : 0; }; // 时间、数字的字段优先于文字的
  const found = [];
  let tried = 0, onlyA = '', onlyB = '';
  for (const ptr of paths) for (const dir of [1, -1]) {
    tried++;
    const by = [{ ptr, dir }], pa = sortedIdx(ea, by, tz), pb = sortedIdx(eb, by, tz);
    if (!pa || !pb) continue;
    const okA = fits(orderA, pa), okB = fits(orderB, pb);
    if (okA && okB) found.push({ by, byB: null, rank: rankOf(ptr), note: name(ptr, dir) });
    else if (okA) onlyA = onlyA || name(ptr, dir);
    else if (okB) onlyB = onlyB || name(ptr, dir);
  }
  sortTried = 'tried=' + tried + (onlyA ? ' A-only=' + onlyA : '') + (onlyB ? ' B-only=' + onlyB : '');
  if (found.length) { found.sort((x, y) => x.rank - y.rank); return { by: found[0].by, byB: null, note: found[0].note + (found.length > 1 ? ' alt=' + (found.length - 1) : '') }; }
  const distinct = (list, ptr) => { const h = new Set(); for (const e of list) { const v = sortKey(getPtr(e, ptr), tz); if (!v) return 0; h.add(groupId(v)); if (h.size > 12) return 0; } return h.size; };
  // 能当“组”的字段：真实的这一份里有重复的取值（每个值各成一组的，什么样的次序都对得上，不算）。两个账号的做法里另一份也要有
  // 一个账号的做法里，换了数据的那一份上文字值各不相同（分不出组）：分组只能照真实的那一份认——要认得足够清楚才算（不少于 6 行、至少两组各有两行以上）
  const both = mode !== 'single';
  const groups = [...paths].filter((p) => distinct(ea, p) >= 2 && distinct(ea, p) < ea.length && (!both || (distinct(eb, p) >= 2 && (distinct(eb, p) < eb.length || eb.length <= 2))));
  const ranksOf = (list, order, ptr) => { const r = {}; for (let i = 0; i < order.length; i++) { const e = order[i]; if (e < 0) continue; const id = groupId(sortKey(getPtr(list[e], ptr), tz)); if (r[id] === undefined) r[id] = Object.keys(r).length; } return r; };
  let pairs = 0;
  for (const g of groups) {
    const gA = ranksOf(ea, orderA, g), gB = ranksOf(eb, orderB, g);
    const sizes = {}; for (const e of ea) { const id = groupId(sortKey(getPtr(e, g), tz)); sizes[id] = (sizes[id] || 0) + 1; }
    for (const ptr of paths) for (const dir of [1, -1]) {
      if (ptr === g) continue;
      pairs++;
      if (until && !(pairs & 127) && Date.now() > until) { sortTried += ' budget'; return null; } // 占着边缘太久了：不找了
      const byA = [{ ptr: g, dir: 1, groups: gA }, { ptr, dir }], byB = [{ ptr: g, dir: 1, groups: gB }, { ptr, dir }];
      const pa = sortedIdx(ea, byA, tz), pb = both ? sortedIdx(eb, byB, tz) : true;
      const strong = both || (ea.length >= 6 && Object.values(sizes).filter((x) => x >= 2).length >= 2); // 真实的这一份上分组看得清楚
      if (pa && pb && fits(orderA, pa) && (both ? fits(orderB, pb) : strong)) found.push({ by: byA, byB, rank: rankOf(ptr), note: g + '(groups=' + Object.keys(gA).length + ') then ' + name(ptr, dir) + (both ? '' : ' (one account: recognised on the real page only)') });
    }
  }
  sortTried += ' group-keys=' + groups.length + ' pairs=' + pairs;
  if (found.length) { found.sort((x, y) => x.rank - y.rank); return { by: found[0].by, byB: found[0].byB, note: found[0].note + (found.length > 1 ? ' alt=' + (found.length - 1) : '') }; }
  return null;
}
// 位置的最后一段：是键名才给看
const keyNameOf = (ptr) => String(ptr).split('/').pop().replace(/[^A-Za-z0-9_]/g, '').slice(0, 24); // 位置的最后一段：是键名才给看
function slotsLeft(n) {
  if (!n) return 0;
  if (n.l) return 1 + slotsLeft(n.row);
  if (n.x) return n.x.filter((s) => s && typeof s === 'object').length;
  let k = 0;
  for (const [, v] of n.a || []) for (const s of (Array.isArray(v) ? v : [v])) if (s && typeof s === 'object' && s.k !== undefined) k++;
  for (const c of n.c || []) k += slotsLeft(c);
  return k;
}

// 排查用（只有元数据）：行里这一格的时间字，每一行离它那个元素的答复里最近的时间值差几秒，各种差值各有多少行（两边）。
// 差值都一样（比如正好 8 小时）= 页面照另一个时区写的
function rowOffsets(rowsA, rowsB, ea, eb, rel, tz) {
  try {
    const idx = String(rel || '').split('/').filter((x) => x !== '').map(Number);
    if (!idx.length || idx.some((x) => !Number.isInteger(x))) return '';
    const textAt = (row) => { let n = row; for (const i of idx) { if (!n || !n.tag) return null; n = ops.shapeKids(n)[i]; } return n && !n.tag ? String(n.v).trim() : null; };
    const msOf = (t) => { const q = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(t || '')); return q ? Date.UTC(+q[1], +q[2] - 1, +q[3], +q[4], +q[5], +(q[6] || 0)) - tz * 60000 : null; };
    const times = (e) => { const out = []; const walk = (v) => { const ms = ops.epochMs(v, tz); if (ms !== null) { out.push(ms); return; } if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const key of Object.keys(v)) walk(v[key]); }; walk(e); return out; };
    const hist = (rows, tt) => {
      const h = new Map();
      for (const r of rows) {
        const t = msOf(textAt(r));
        if (t === null) continue;
        let best = null;
        for (const list of tt) for (const ms of list) if (best === null || Math.abs(ms - t) < Math.abs(best - t)) best = ms;
        if (best === null) continue;
        const d = Math.round((t - best) / 60000);
        h.set(d, (h.get(d) || 0) + 1);
      }
      return [...h.entries()].sort((x, y) => y[1] - x[1] || Math.abs(x[0]) - Math.abs(y[0])).slice(0, 4).map(([d, n]) => d * 60 + 's×' + n).join(',') || '-';
    };
    return ' offs=A:' + hist(rowsA, ea.map(times)) + ' B:' + hist(rowsB, eb.map(times));
  } catch (e) { return ''; }
}
// 行样子对到每一行上核一遍（两个账号各自的行、各自的答复）：
//   按固定文字留下的格，各行都得一样；是槽的格，这一行页面上实际的字要等于按这一行的答复填出来的字。
//   核不上的那一格是脚本算出来的字（照状态写的标签、格式化过的数字），填出来会和页面上不一样——这一格在行样子里留空，其余的格照常。
//   留空以后行样子里一个槽都不剩：这一串不是照数组填得出来的，这一张表留空（抛出去）
function checkRows(tpl, rows, elems, path, ctx, side) {
  const own = side === 'B' ? ctx.B : ctx.A; // 这一份数据自己的表
  const zoneOf = (q) => ops.zoneUsed(q, side === 'B' ? 'b' : 'a', own); // 行里的时间跟时区设置走的：这一份的时区
  const text = (s, e) => { const v = ops.slotGet(s, null, e, ctx.tzMin, zoneOf); return v === ops.CLASH || v === undefined ? '' : v; };
  let blanks = 0;
  for (const { tn, up, at, texts, es, fits } of rowCells(tpl, rows, elems, path)) {
    if (tn.t === 'text' && !tn.v && (up.a || []).some((x) => x[0] === 'data-rbi-rel')) continue; // 相对时间的一格：拿每一行核过了（见 relRows），字由访客的脚本写
    const fill = (i) => (tn.t === 'text' ? tn.v : tn.x.map((x) => (typeof x === 'string' ? x : text(x, es[i]))).join(''));
    const enums = tn.x ? tn.x.filter((x) => x && typeof x === 'object' && x.enum) : [];
    const outside = (i) => enums.length > 0 && enums.every((x) => ops.slotGet(x, null, es[i], ctx.tzMin, zoneOf) === undefined); // 照一个值写出来的字（见 enumCells）：这一行的值不在对照表里，本来就该留空，不算核不上
    const wrong = (i) => fits[i] && !outside(i) && texts[i].trim() !== (tn.t === 'text' ? String(tn.v) : fill(i)).trim(); // 这一行核不上。两边的字都去了首尾的空白再比（页面在格子的头尾留个空格是常事），和拿每一行核写法的时候一样
    const j = tn.t === 'text' ? texts.findIndex((v, i) => v.trim() && wrong(i)) : texts.findIndex((v, i) => wrong(i));
    if (j < 0) continue;
    const shown = texts[j].trim(), want = fill(j).trim(); // 核不上的那一行：页面上实际的字、按这一行的答复该填出来的字
    const differ = texts.filter((v, i) => wrong(i)).length; // 一共几行核不上（只有个数）：一行的是数据变了，行行都是的是指针找错了
    const i = up.c.indexOf(tn);
    if (i >= 0) up.c[i] = { t: 'blank' }; // 这一格在行样子里留空
    blanks++;
    ops.note(ctx, at, 'blank-cell', ' side=' + side + ' row=' + j + '/' + texts.length + ' shown=' + shown.length + ' filled=' + want.length + ' shownInJson=' + own.exact.has(shown) + ' shownFake=' + ops.FAKE_STR.test(shown) + ' kind=' + ops.kindOf(shown) + '/' + ops.kindOf(want) + (tn.x && tn.x.some((x) => x && typeof x === 'object') ? ' key=' + keyNameOf(tn.x.find((x) => x && typeof x === 'object').ptr) : ' fixed=1') + ' differ=' + differ + '/' + texts.length);
  }
  ctx.blanked += blanks;
  if (blanks && !slotsLeft(tpl)) ops.rejectAt(ctx, 'list', path, ' no-slots-left');
}

// 页面上的第几行是答复里的第几个元素：按行样子里的槽找——各个槽的值都对得上的那个元素（不分大小写）。说不准的是 -1
function rowOrder(row, rows, elems, tz, zoneOf) {
  const text = (q, e) => { const v = ops.slotGet(q, null, e, tz, zoneOf); return v === ops.CLASH || v === undefined ? null : v; };
  return rows.map((r) => {
    const cells = rowCells(row, [r], [null], '').filter((c) => c.tn.x && c.tn.x.some((x) => typeof x !== 'string'));
    if (!cells.length) return -1;
    let best = -1, bestScore = 0, ties = 0;
    elems.forEach((e, i) => {
      let score = 0;
      for (const { tn, texts } of cells) { const shown = texts[0].trim(), want = tn.x.map((x) => (typeof x === 'string' ? x : text(x, e))); if (shown && shown.toLowerCase() === want.join('').trim().toLowerCase()) score++; }
      if (score > bestScore) { bestScore = score; best = i; ties = 0; } else if (score && score === bestScore) ties++;
    });
    return ties ? -1 : best;
  });
}
// 行里的一个槽（值的一截，或整段的值）拿每一行核一遍：
//   值有好几个候选时，只留按每一行的答复填出来、跟这一行页面上实际的字一样的；
//   页面把这一截转了样（首字母大写、全大写、全小写）而第一行上看不出来时（它本来就是这个样），照别的行把它认出来
// 一格相对时间拿每一行核一遍（真实的这一份的行、换了数据的那一份的行，各自的答复）：每一行页面上实际的字，都得是这一行答复里同一个位置上的
// 时间值照某种单位写出来的。单位的写法跟着数据认：一种写法头一回见到时要只有一种单位说得通；记下的写法再出现，要按那种单位对得上。
// “刚刚”这一类没有数字的：那个时间值离收页不到一分钟才说得通，写法记下来（填的时候不到一分钟也这么写）。
// 不少于三行、两份各有两行对得上，其中至少两行是照已经认得的写法对上的，才算认出来了；认不出、或者好几个位置都说得通：这一格在行样子里留空
function relRows(s, tn, up, cells, ctx) {
  const now = ctx.now === undefined ? Date.now() : ctx.now, tz = ctx.tzMin || 0, at = cells.length ? cells[0].at : '';
  const good = [];
  for (const ptr of s.rel.ptrs) {
    const keys = {}, hi = {}, sign = {}; // 写法 → 单位（毫秒）；这种写法见过的最大的时间差；写的是过去的（p）还是往后的（f）
    const cnt = [0, 0], known = [0, 0], pending = [];
    let zero = '', bad = false;
    const meet = (si, ms, p, fit) => {
      if (keys[p.key] === undefined) { if (!fit.length) { bad = true; return; } pending.push([si, ms, p, fit]); return; } // 这种写法头一回见到：等别的行一起定
      if (!fit.includes(keys[p.key])) { bad = true; return; }
      cnt[si]++; known[si]++;
      hi[p.key] = Math.max(hi[p.key] || 0, Math.abs(now - ms)); sign[p.key] = sign[p.key] || (ms > now ? 'f' : 'p');
    };
    cells.forEach((c, i) => {
      const si = Math.min(i, 1);
      for (let j = 0; j < c.es.length; j++) {
        if (!c.fits[j]) continue;
        const t = String(c.texts[j]).trim(), ms = ops.epochMs(getPtr(c.es[j], ptr), tz, true), p = ops.relParts(t);
        if (ms === null) { if (p) bad = true; continue; } // 这一行的答复里没有这个时间值，页面上却写着多久以前：不是它
        if (!p) { if (ops.RELATIVE.test(t)) { if (Math.abs(now - ms) < 60000) zero = zero || t; else bad = true; } continue; } // “刚刚”“几天前”：没有数字可核。离收页不到一分钟的记下写法
        meet(si, ms, p, ops.relFit(ms, p.n, now));
      }
    });
    for (let round = 0; pending.length && round < 2; round++) { // 头一回见到的写法：别的行认下来以后照它核；还认不下来的，只有一种单位说得通才认
      for (let i = 0; i < pending.length; i++) {
        const [si, ms, p, fit] = pending[i];
        if (keys[p.key] === undefined && fit.length !== 1) continue;
        if (keys[p.key] === undefined) { keys[p.key] = fit[0]; cnt[si]++; hi[p.key] = Math.max(hi[p.key] || 0, Math.abs(now - ms)); sign[p.key] = ms > now ? 'f' : 'p'; }
        else meet(si, ms, p, fit);
        pending.splice(i--, 1);
      }
    }
    if (bad || pending.length || known[0] + known[1] < 2 || cnt[0] < 2 || cnt[1] < 2) continue;
    good.push({ ptr, zero, cnt, keys: Object.keys(keys).map((k) => [k, keys[k], hi[k] || 0, sign[k] || 'p']).sort((x, y) => x[1] - y[1]) });
  }
  const i = up.c.indexOf(tn);
  if (good.length === 1) {
    s.ptr = good[0].ptr;
    s.rel = { keys: good[0].keys, zero: good[0].zero };
    ops.note(ctx, at, 'relative', ' rows=' + good[0].cnt[0] + '/' + good[0].cnt[1] + ' units=' + good[0].keys.length); // 核过几行、认出几种写法（只有个数）
    return;
  }
  if (i >= 0) up.c[i] = { t: 'blank' }; // 认不出：这一格留空，元素上什么都不记
  up.a = (up.a || []).filter((x) => x[1] !== s);
  ops.note(ctx, at, 'relative-blank', ' places=' + s.rel.ptrs.length + ' ok=' + good.length);
}
// 一个时长槽的候选拿每一行核（reconcile 里用）：零头怎么整 × 0 写不写（三处）说得通的、补不补零、分隔、几档、头一档到不到顶。有一行核不上：null。
//   0 写不写的三处（最前面的、夹在中间的、最后面的，见 shape/dur.js 的 BITS）各记“写 / 不写 / 核不出来”：哪一行写着 0 就是“写”，哪一行把它省了就是“不写”；
//   同一个位置上既有行写、又有行省：说不清，核不上
//   核的过程中从行上补了档的（底行上没有“秒”，头一行正好不带秒数）：补完从头再核一遍——补上“秒”以后那一行可能就核不上了
function durFit(c, es, texts, fits, s, pre, suf, tz) {
  const every = []; // 还说得通的：零头怎么整 × 0 写不写
  for (const mode of ops.dur.MODES) for (let zeros = 0; zeros < 8; zeros++) every.push({ mode, zeros });
  const allowed = (f) => (s.dur.modes === undefined || s.dur.modes.includes(f.mode)) // 从全部起；另一份已经核出来的接着用（两份各核一遍）
    && (s.dur.zeros === undefined || ops.dur.BITS.every((bit, i) => s.dur.zeros[i] == null || !!(f.zeros & bit) === !!s.dur.zeros[i]))
    && (s.dur.zeros !== undefined || ((s.dur.lead === undefined || !!(f.zeros & 4) === (s.dur.lead === 'keep')) && (s.dur.trail === undefined || !!(f.zeros & 1) === (s.dur.trail === 'keep')))); // 这一版之前的样子记的是最前面、最后面的两位
  let ok, pad, sep, lad = s.dur.ladder, top = 0, grown = false;
  for (let round = 0; ; round++) {
    ok = every.filter(allowed);
    pad = s.dur.pad === true ? true : null; sep = s.dur.sep; top = 0; grown = false;
    for (let j = 0; j < es.length && ok.length; j++) {
      if (!fits[j]) continue;
      const n = secondsOf(es[j], c, tz), p = n === null ? null : ops.dur.parse(texts[j].trim());
      if (n === null || !p || String(p.pre).replace(/^\s+/, '') !== pre || String(p.suf).replace(/\s+$/, '') !== suf || (p.sep !== null && sep !== null && p.sep !== sep)) { ok = []; break; } // 这一行不是这样的几组，或者前后的字、分隔不一样
      if (sep === null) sep = p.sep;
      const more = p.groups.filter((g) => !lad.some((x) => x[0] === g.r)); // 档：别的行上见得到底行没有的档（底行不到一天，别的行有“天”），从这一行的字上补
      if (more.length) { lad = more.map((g) => [g.r, g.w]).concat(lad).sort((x, y) => y[0] - x[0]); grown = true; }
      const w = ops.dur.ways(n, lad, p.groups);
      ok = ok.filter((f) => w.some((g) => g.mode === f.mode && g.zeros === f.zeros));
      if (ok.length) top = Math.max(top, Math.floor(Math.abs(n) + 1e-7)); // 核得上的行里最大的那个数（秒）：够得上头一档上面一档的数见过了，头一档就是到顶的
      for (const g of p.groups) { // 补不补零：哪一行写着 05 就是补，哪一行只写一位就是不补；两边都有就说不清
        const is = g.d.length > 1 && g.d[0] === '0' ? true : g.d.length === 1 ? false : null;
        if (is !== null && is !== pad) { if (pad === null) pad = is; else ok = []; }
      }
    }
    if (!ok.length || !grown || round >= 4) break;
  }
  const zeros = ops.dur.BITS.map((bit) => (ok.every((f) => f.zeros & bit) ? 1 : ok.every((f) => !(f.zeros & bit)) ? 0 : null)); // 三处各是写（1）、不写（0）、核不出来（null）
  return ok.length ? Object.assign({}, c, { modes: ops.dur.MODES.filter((m) => ok.some((f) => f.mode === m)), zeros, pad, sep, lad, capped: !!ops.dur.NEXT[lad[0][0]] && top >= ops.dur.NEXT[lad[0][0]] }) : null;
}
// 核不上的一行长什么样（排查用，只有这些）：页面上写的是哪几档、哪几档是 0、各几位数；照这一处算出来是哪几档、哪几档是 0。不带数
const UNIT_CODE = { 86400: 'D', 3600: 'H', 60: 'M', 1: 'S' };
function durPattern(p, lad, n) {
  const one = (x) => (UNIT_CODE[x.r] || 'U') + (x.n ? 'n' + String(x.n).length : 'z') + (x.d && x.d.length > 1 && x.d[0] === '0' ? 'p' : '');
  const part = ops.dur.parts(n, lad, 'floor');
  return 'page=' + p.groups.map(one).join('.') + ' value=' + lad.map(([u], i) => one({ n: part[i].n, r: u, d: '' })).join('.');
}
// 这一行上“0 写不写”的证据（排查用）：照这一处算出来是 0 的那一档在最前面（L）、夹在中间（M）、还是最后面（T）；页面上写着它（1）还是省了（0）
function durZeros(p, lad, n) {
  const part = ops.dur.parts(n, lad, 'floor'), shown = new Set(p.groups.map((g) => g.r));
  let first = -1, last = -1;
  lad.forEach(([u], i) => { if (part[i].n) { if (first < 0) first = i; last = i; } });
  if (first < 0) return [];
  return lad.map(([u], i) => (part[i].n ? null : (i < first ? 'L' : i > last ? 'T' : 'M') + (shown.has(u) ? 1 : 0))).filter(Boolean);
}
// 这一行的时长是多少秒：答复里的一个数（秒，或者毫秒），或者两个时间值的差（见 bind.js 的 durSlot）。取不到：null
function secondsOf(e, c, tz) {
  if (c.ptr2 === undefined) { const n = ops.num.numberOf(getPtr(e, c.ptr)); return isFinite(n) ? n / (c.scale || 1) : null; }
  const a = ops.epochMs(getPtr(e, c.ptr), tz), b = ops.epochMs(getPtr(e, c.ptr2), tz);
  return a === null || b === null ? null : Math.abs(a - b) / 1000;
}
// 一格时长留空了：答复里哪些位置像这个时长（只有位置和几行对得上）。每一行拿它自己的元素核——
//   数：值是这一行时长的多少倍（秒、毫秒、分、小时、天）；时间：哪两个的差是它、从哪一刻到此刻是它。对得上的行不到一半的不报
function durWhy(es, texts, fits, pre, suf, tz, now) {
  const key = (name) => String(name).replace(/~/g, '~0').replace(/\//g, '~1');
  const leaf = (e) => {
    const out = [];
    const walk = (v, ptr) => {
      if (out.length >= 300) return;
      if (typeof v === 'number' || typeof v === 'string') { out.push([ptr, v]); return; }
      if (Array.isArray(v)) { v.forEach((x, i) => walk(x, ptr + '/' + i)); return; }
      if (v && typeof v === 'object') for (const name of Object.keys(v)) walk(v[name], ptr + '/' + key(name));
    };
    walk(e, '');
    return out;
  };
  const near = (a, b) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-6);
  const hits = new Map();
  const add = (what) => hits.set(what, (hits.get(what) || 0) + 1);
  let rows = 0;
  for (let j = 0; j < es.length && rows < 200; j++) {
    if (!fits[j]) continue;
    const p = ops.dur.parse(texts[j].trim());
    if (!p || String(p.pre).replace(/^\s+/, '') !== pre || String(p.suf).replace(/\s+$/, '') !== suf) continue;
    const t = p.groups.reduce((sum, g) => sum + g.n * g.r, 0);
    if (!(t > 0)) continue;
    rows++;
    const times = [];
    for (const [ptr, v] of leaf(es[j])) {
      if (typeof v === 'number' && isFinite(v)) {
        if (near(v, t)) add('seconds ' + ptr);
        if (near(v, t * 1000)) add('ms ' + ptr);
        if (near(v, t / 60)) add('minutes ' + ptr);
        if (near(v, t / 3600)) add('hours ' + ptr);
      }
      const ms = typeof v === 'number' || typeof v === 'string' ? ops.epochMs(v, tz) : null;
      if (ms !== null) { if (times.length < 40) times.push([ptr, ms]); if (near((now - ms) / 1000, t)) add('since ' + ptr); }
    }
    for (let i = 0; i < times.length; i++) for (let q = i + 1; q < times.length; q++) if (near(Math.abs(times[i][1] - times[q][1]) / 1000, t)) add('diff ' + times[i][0] + '|' + times[q][0]);
  }
  const top = [...hits].filter((x) => x[1] * 2 >= rows).sort((x, y) => y[1] - x[1]).slice(0, 6);
  return ' like=' + (top.length ? top.map((x) => x[0] + '=' + x[1]).join('; ').slice(0, 400) : 'none') + ' of=' + rows;
}
function reconcile(row, rowsA, rowsB, ea, eb, path, tz, zA, zB, ctx) {
  const val = (c, e) => { const v = ops.slotGet(c, null, e, tz); return v === undefined || v === ops.CLASH ? null : v; };
  const all = rowCells(row, rowsA, ea, path).concat(rowCells(row, rowsB, eb, path));
  for (const { tn, up, texts, es, fits } of all) {
    const rel = (up.a || []).filter((x) => x[0] === 'data-rbi-rel').map((x) => x[1]); // 相对时间的一格：槽记在元素上（data-rbi-rel），格子里的文字留空
    if (rel.length && tn.t === 'text' && !tn.v) { if (Array.isArray(rel[0].rel.ptrs)) { rel[0].rel.done = true; relRows(rel[0], tn, up, all.filter((c) => c.tn === tn), ctx); } continue; } // 拿每一行核一遍（见 relRows）；核完的位置已经定了，另一份的那一遍不再核
    const segs = tn.x, slots = segs ? segs.filter((x) => typeof x !== 'string') : [];
    if (slots.length !== 1) continue;
    const s = slots[0];
    if (s.dateAlts) { // 时间的写法还没认准：拿每一行核，只留对每一行都对得上的那一种
      const zone = s.zone ? (es === ea ? zA : zB) : null, name = zone ? zone(s) : null; // 跟时区设置走的：这一份的时区
      const keep = [s.date].concat(s.dateAlts).filter((t) => es.every((e, j) => { if (!fits[j]) return true; const ms = ops.epochMs(getPtr(e, s.ptr), tz), w = ms === null || (s.zone && !name) ? null : zone ? zoneLib.wall(name, ms) : null, v = ms === null ? null : zone ? (w ? zoneLib.format(w, t) : null) : ops.fmtMs(ms, t, tz); return v === null || texts[j].trim() === segs.map((x) => (x === s ? v : x)).join('').trim(); }));
      delete s.dateAlts;
      if (keep.length === 1) s.date = keep[0];
      continue;
    }
    if (s.date) continue;
    if (s.dur) { // 算出来的时长（见 bind.js 的 durSlot）：哪一处、秒还是毫秒（或者两个时间值的差）、零头怎么整、0 写不写、补不补零，拿每一行核（durFit）——只留对每一行（这一行的答复里有这个值的）都写得出页面上实际的字的
      const lead0 = (x) => String(x || '').replace(/^\s+/, ''), tail0 = (x) => String(x || '').replace(/\s+$/, '');
      const pre = lead0(typeof segs[0] === 'string' ? segs[0] : ''), suf = tail0(typeof segs[segs.length - 1] === 'string' ? segs[segs.length - 1] : '');
      const cands = [s].concat(s.alt || []).map((q) => {
        const pair = q.k === undefined ? q[2] === null : s.ptr2 !== undefined; // 两个时间值的差：alt 里记成 [接口, 位置, null, 位置]
        return { k: q.k !== undefined ? q.k : q[0], ptr: q.ptr !== undefined ? q.ptr : q[1], ptr2: pair ? (q.k !== undefined ? s.ptr2 : q[3]) : undefined, scale: pair ? 1 : q.k !== undefined ? s.dur.scale : q[2] };
      });
      const keep = [];
      for (const c of cands) { const fit = durFit(c, es, texts, fits, s, pre, suf, tz); if (fit) keep.push(fit); }
      if (!keep.length) { // 哪一处都写不出某一行的字：这一格留空，其余的格照常（另一份的那一遍不再记）。记一笔：每一个候选各在几行上取到数、写得出，答复里哪个位置像它（只有位置和个数，见 durWhy）
        const i = up.c.indexOf(tn);
        if (i < 0) continue;
        up.c[i] = { t: 'blank' };
        ctx.blanked++;
        const cnt = cands.map(() => [0, 0, 0, 0]); // 每一个候选各记四个数：几行取到了数、几行的字是前后一样的几组、几行写得出、几行带着零头
        for (let j = 0; j < es.length; j++) {
          if (!fits[j]) continue;
          cands.forEach((c, q) => {
            const n = secondsOf(es[j], c, tz);
            if (n === null) return;
            cnt[q][0]++;
            const p = ops.dur.parse(texts[j].trim());
            if (!p || lead0(p.pre) !== pre || tail0(p.suf) !== suf) return; // 这一行不是这样的几组，或者前后的字不一样
            cnt[q][1]++;
            if (ops.dur.frac(n)) cnt[q][3]++;
            if (ops.dur.ways(n, s.dur.ladder, p.groups).length) cnt[q][2]++;
          });
        }
        const off = new Map(), zero = new Map(); // 核不上的行长什么样（见 durPattern，不带数）；0 写不写的证据（见 durZeros）。只在写得出的行数最多的那几个候选上看
        const top = Math.max(...cnt.map((r) => r[2]));
        cands.forEach((c, q) => {
          if (cnt[q][2] < top) return;
          for (let j = 0; j < es.length; j++) {
            if (!fits[j]) continue;
            const n = secondsOf(es[j], c, tz), p = n === null ? null : ops.dur.parse(texts[j].trim());
            if (n === null || !p || lead0(p.pre) !== pre || tail0(p.suf) !== suf) continue;
            if (ops.dur.ways(n, s.dur.ladder, p.groups).length) { for (const tag of durZeros(p, s.dur.ladder, n)) zero.set(tag, (zero.get(tag) || 0) + 1); continue; }
            const k = durPattern(p, s.dur.ladder, n);
            off.set(k, (off.get(k) || 0) + 1);
          }
        });
        ops.note(ctx, path, 'dur-blank', ' places=' + cands.length + ' rows=' + es.length + ' first=' + (cands[0].ptr2 !== undefined ? 'two times' : 'one value') + ' val=' + cnt.map((r) => r[0]).join(',') + ' txt=' + cnt.map((r) => r[1]).join(',') + ' fit=' + cnt.map((r) => r[2]).join(',') + ' frac=' + cnt.map((r) => r[3]).join(',') + durWhy(es, texts, fits, pre, suf, tz, ctx.now) + ' off=' + ([...off].sort((x, y) => y[1] - x[1]).slice(0, 4).map((x) => x[0] + ' x' + x[1]).join('; ') || 'none') + ' zeros=' + ([...zero].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map((x) => x[0] + 'x' + x[1]).join(',') || 'none'));
        if (!slotsLeft(row)) ops.rejectAt(ctx, 'list', path, ' no-slots-left');
        continue;
      }
      const best = keep[0];
      s.k = best.k; s.ptr = best.ptr;
      if (best.ptr2 !== undefined) s.ptr2 = best.ptr2; else { delete s.ptr2; s.dur.scale = best.scale; }
      s.dur.sep = best.sep; s.dur.ladder = best.lad; s.dur.capped = best.capped; s.dur.modes = best.modes;
      if (best.pad !== null) s.dur.pad = best.pad;
      s.dur.zeros = best.zeros; delete s.dur.lead; delete s.dur.trail; // 0 写不写的三处：核得出来的是写（1）或不写（0），核不出来是 null（填的时候按缺省）
      const rest = keep.slice(1).filter((x) => x.k !== best.k || x.ptr !== best.ptr || x.ptr2 !== best.ptr2); // 别处也说得通的都记着：填的时候这个人在几处写出来不一样就留空
      if (rest.length) s.alt = rest.map((x) => (x.ptr2 !== undefined ? [x.k, x.ptr, null, x.ptr2] : [x.k, x.ptr, x.scale])); else delete s.alt;
      continue;
    }
    if (s.num) { // 格式化过的数字（见 bind.js 的 numSlot）：哪一处、照哪一种写法，拿每一行核——只留对每一行（这一行的答复里有这个值的）都填得出页面上实际的字的
      const cands = [];
      for (const q of [s].concat(s.alt || [])) {
        const k = q.k !== undefined ? q.k : q[0], ptr = q.ptr !== undefined ? q.ptr : q[1];
        for (const t of (q === s ? [s.num].concat(s.numAlts || []) : [q[2] || s.num])) if (!cands.some((c) => c.k === k && c.ptr === ptr && ops.num.same(c.t, t))) cands.push({ k, ptr, t });
      }
      const shown = (c) => { // 这一处照这种写法，对每一行（这一行的答复里有这个值的）都填得出页面上实际的字
        for (let j = 0; j < es.length; j++) { if (!fits[j]) continue; const v = val({ k: c.k, ptr: c.ptr, num: c.t }, es[j]); if (v !== null && texts[j].trim() !== segs.map((x) => (x === s ? v : x)).join('').trim()) return false; }
        return true;
      };
      const keep = cands.filter(shown);
      // 带量级单位的（见 shape/num.js 的 tiers）：底行上只见得到它那一档（万）。别的行够上了更大的一档的（底行 12.3万，别的行 2.3亿），
      // 照那一行写的字把那一档补上，再拿每一行核。前后的字对不上的行、值不是数的行不拿来补
      const pre = typeof segs[0] === 'string' ? segs[0] : '', suf = typeof segs[segs.length - 1] === 'string' ? segs[segs.length - 1] : '';
      for (const c of cands) {
        if (!c.t.tiers || keep.includes(c)) continue;
        for (let j = 0; j < es.length; j++) {
          if (!fits[j]) continue;
          const text = texts[j].trim();
          if ((pre && text.indexOf(pre) !== 0) || (suf && text.slice(text.length - suf.length) !== suf)) continue;
          const n = ops.num.numberOf(getPtr(es[j], c.ptr));
          if (!isFinite(n)) continue;
          for (const y of ops.num.ways(n, text.slice(pre.length, text.length - suf.length))) {
            const m = ops.num.merge(c.t, y);
            if (!m || m.tiers.length <= c.t.tiers.length) continue;
            if (!keep.some((x) => ops.num.same(x.t, m)) && shown({ k: c.k, ptr: c.ptr, t: m })) keep.push({ k: c.k, ptr: c.ptr, t: m });
          }
        }
      }
      if (!keep.length) { const i = up.c.indexOf(tn); if (i >= 0) up.c[i] = { t: 'blank' }; ops.note(ctx, path, 'num-blank', ' places=' + cands.length + ' rows=' + es.length); continue; } // 哪一处都填不出某一行的字：这一格留空，其余的格照常
      const best = keep[0];
      s.k = best.k; s.ptr = best.ptr; s.num = best.t;
      const ways = keep.filter((c) => c.k === best.k && c.ptr === best.ptr);
      if (ways.length > 1) s.numAlts = ways.slice(1).map((c) => c.t); else delete s.numAlts; // 这一处还认不准的写法：另一份的行再核一遍
      const rest = keep.filter((c) => c.k !== best.k || c.ptr !== best.ptr);
      if (rest.length) s.alt = rest.map((c) => [c.k, c.ptr, c.t]); else delete s.alt; // 别处也说得通的都记着：填的时候这个人在几处的值写出来不一样就留空
      continue;
    }
    const was = s.tf || '';
    const cands = [];
    for (const q of [s].concat(s.alt || [])) for (const tf of ['', was, 'cap', 'up', 'lo']) {
      const c = { k: q.k !== undefined ? q.k : q[0], ptr: q.ptr !== undefined ? q.ptr : q[1], cut: s.cut, tf };
      if (!cands.some((x) => x.k === c.k && x.ptr === c.ptr && x.tf === c.tf)) cands.push(c);
    }
    const keep = cands.filter((c) => { // 对每一行（这一行的答复里有这个值的）都填得出页面上实际的字
      for (let j = 0; j < es.length; j++) { if (!fits[j]) continue; const v = val(c, es[j]); if (v !== null && texts[j].trim() !== segs.map((x) => (x === s ? v : x)).join('').trim()) return false; }
      return true;
    });
    if (!keep.length || keep.length === cands.length) continue;
    keep.sort((x, y) => ((y.k === s.k && y.ptr === s.ptr && y.tf === was) ? 1 : 0) - ((x.k === s.k && x.ptr === s.ptr && x.tf === was) ? 1 : 0) || (x.tf ? 1 : 0) - (y.tf ? 1 : 0));
    const best = keep[0];
    s.k = best.k; s.ptr = best.ptr;
    if (best.tf) s.tf = best.tf; else delete s.tf;
    const rest = keep.slice(1).filter((c) => c.tf === best.tf); // 转法不同的不记成候选：留着只会让说不清的情况变多
    if (rest.length) s.alt = s.cut ? rest.map((c) => [c.k, c.ptr, c.cut[0], c.cut[1], c.tf]) : rest.map((c) => [c.k, c.ptr]); else delete s.alt;
  }
}

// 排查用：行样子里留空的每一格，两份各行的字长什么样——字符类别的骨架和各见过几行（看不出写了什么）
function blankKinds(row, rowsA, rowsB, path, ctx) {
  const blank = (tn) => tn.t === 'blank';
  const there = new Map(rowCells(row, rowsB, rowsB.map(() => null), path, blank).map((c) => [c.tn, c]));
  for (const c of rowCells(row, rowsA, rowsA.map(() => null), path, blank)) {
    const count = new Map();
    for (const t of c.texts.concat((there.get(c.tn) || { texts: [] }).texts)) { const s = ops.skeleton(t); if (s) count.set(s, (count.get(s) || 0) + 1); }
    const top = [...count].sort((x, y) => y[1] - x[1]);
    ops.pageNote(ctx, c.at, 'blank-kinds', ' ' + top.slice(0, 6).map(([s, n]) => s + ' x' + n).join(', ') + (top.length > 6 ? ' (+' + (top.length - 6) + ' more)' : ''));
  }
}
// ---------- 页面照一个值写出来的字 ----------
// 行里的一格是页面脚本照这一行某个字段的值写出来的字（状态 Running / Stopped）。答复里没有这个字，原来的办法绑不上，这一格留空；
// 两份底行上碰巧写的是同一个字的，样子里先留着这个字，核对每一行（checkRows）时才看得出别的行不一样、留空。核对之前先看一遍：说得成对照表的，这一格就是槽
// 把两份的每一行放在一起看：哪个字段满足“同一个值在哪一行里写出来的字都一样”，而且至少两个不同的值、每个值在两行以上见过（或者两份里都见过）——
// 它就是“值 → 写出来的字”的对照表。样子里只记这张表：值记摘要（groupId，见上），字是页面自己的写法，不是谁的数据。
// 来的人的值不在表里：这一格留空。好几个字段都说得通的都记上（alt）：这个人在几处写出来的字不一样就留空。
// 写出来的字里带着哪一份答复里的值（“某某的订单”这样拼出来的）的、是口令一类的键的、太长的：不做这张表。
// 返回改成了几格
const ENUM_VALUES = 12, ENUM_LABEL = 40;
function enumCells(row, rowsA, rowsB, ea, eb, path, k, ctx, rowCtx, tell) {
  if (!ctx.text) return 0; // 没开（RBI_SHAPE_TEXT）：这种格子照旧留空
  const want = (tn) => tn.t === 'blank' || tn.t === 'text'; // 留空的格；两份底行上碰巧是同一个字的格也算——别的行上不是这个字，核对每一行时才留空（见 checkRows）
  const mine = rowCells(row, rowsA, ea, path, want);
  if (!mine.length) return 0;
  const other = new Map(rowCells(row, rowsB, eb, path, want).map((x) => [x.tn, x])); // 同一个格子在那一份上的各行（哪一行都没有这一格的，那一份里就没有它）
  const paths = new Set(), deny = ops.denyFor(ctx.A.apis[k].pathname); // 元素里各个值的位置（标量，深到四层；口令一类的键不要）
  const walk = (v, p, key, d) => {
    if (paths.size > 300) return;
    if (v === null || v === undefined) return;
    if (typeof v === 'object') { if (d >= 4) return; if (Array.isArray(v)) v.slice(0, 3).forEach((x, i) => walk(x, p + '/' + i, key, d + 1)); else for (const name of Object.keys(v)) walk(v[name], p + '/' + escKey(name), name, d + 1); return; }
    if (typeof v === 'string' && deny(key, v)) return;
    paths.add(p);
  };
  for (const e of ea.slice(0, 8).concat(eb.slice(0, 8))) walk(e, '', '', 0);
  if (!paths.size) return 0;
  const safe = new Map(); // 写出来的字能不能留在样子里（它自己不是哪一份答复里的值）：算一次
  const labelOk = (label) => {
    if (safe.has(label)) return safe.get(label);
    let ok = label.length <= ENUM_LABEL && label.indexOf('\n') < 0 && !ctx.A.blocked.has(label) && !ctx.B.blocked.has(label);
    if (ok) for (const s of ctx.A.strings.concat(ctx.B.strings)) if (s.length <= label.length && findStr(label, s) >= 0) { ok = false; break; }
    safe.set(label, ok);
    return ok;
  };
  let found = 0;
  const keyOf = (raw) => ops.groupId(ops.sortKey(raw, ctx.tzMin) || ['x', String(raw)]); // 一个值的记号：文字记摘要，数字、真假照大小（和给访客填的时候同一个算法）
  for (const here of mine) {
    const { tn, up } = here, there = other.get(tn);
    if (!there || up.c.indexOf(tn) < 0 || (up.a || []).some((x) => x[0] === 'data-rbi-rel')) continue;
    const fixed = tn.t === 'text', sides = [[here, ea, 0], [there, eb, 1]], cands = [], labels = new Set(), kinds = []; // fixed：两份底行上写的同一个字，留在行样子里了；每一行写的字都一样的那种（固定的字）不动
    for (const [cell] of sides) { const own = new Set(); for (let j = 0; j < cell.texts.length; j++) if (cell.fits[j]) { own.add(cell.texts[j].trim()); labels.add(cell.texts[j].trim()); } kinds.push(own.size); }
    if (Math.min(kinds[0], kinds[1]) > ENUM_VALUES || labels.size < (fixed ? 2 : 1)) continue; // 写出来的字种类太多的（名字这一类：两份都是一行一个字）：先排掉，不对它一张张试对照表。只看一份的（换了数据的那一份认不得的值一行写一个“字.值”）不排：另一份也许只有一两种
    for (const p of paths) {
      const table = new Map(), seen = new Map(), own = new Map(); // own：这个值写出来的字是页面自己的（不是答复里的值，也不是拿答复里的值拼出来的）
      let ok = true;
      for (const [cell, , which] of sides) {
        for (let j = 0; j < cell.es.length && ok; j++) {
          if (!cell.fits[j]) continue;
          const raw = getPtr(cell.es[j], p), label = cell.texts[j].trim();
          if (raw === null || raw === undefined || typeof raw === 'object' || !label) { ok = false; break; }
          const key = keyOf(raw);
          if (table.has(key) ? table.get(key) !== label : table.size >= 400) { ok = false; break; } // 同一个值写出来的字不一样；值的种类太多
          table.set(key, label);
          // 换了数据的那一份，页面照它的规矩在认不得的值旁边写的就是那个值（“字.值”）：这种字不进表，不用管它带不带答复里的值；进表的字才要求是页面自己的
          if (!own.has(key)) own.set(key, label !== String(raw) && labelOk(label));
          const was = seen.get(key) || [0, 0];
          was[which]++;
          seen.set(key, was);
        }
      }
      const keep = ok ? [...table].filter(([key]) => { const n = seen.get(key); return own.get(key) && (Math.max(n[0], n[1]) >= 2 || (n[0] >= 1 && n[1] >= 1)); }) : []; // 见得够多的值才进表：一份里两行以上，或者两份里都见过。只见过一行的说不准（一个账号收两次时第二份的值是换过的，各不相同）
      // 至少一个见得够多的值，写出来的字至少两种。真实的数据里只见过一个值（一种状态）的：另一份换了数据的行写出了别的字，也算看出了“字跟着值变”。
      // 每一行都是同一个字的是固定的字，不动它；见得够多的几个值写出来都是同一个字的，说不清，不认
      if (!keep.length || keep.length > ENUM_VALUES || new Set(table.values()).size < 2 || (keep.length > 1 && new Set(keep.map((x) => x[1])).size < 2)) continue;
      cands.push({ ptr: p, table: keep });
    }
    if (!cands.length) continue;
    cands.sort((x, y) => (x.ptr < y.ptr ? -1 : x.ptr > y.ptr ? 1 : 0));
    const slot = { k, ptr: cands[0].ptr, enum: cands[0].table };
    if (cands.length > 1) slot.alt = cands.slice(1).map((x) => [k, x.ptr, x.table]);
    up.c[up.c.indexOf(tn)] = { x: [slot] };
    const worn = badgeClass(sides, cands[0], k, keyOf, labelOk); // 徽章：这一格外面那个元素的 class 也照这一个值变
    if (worn) { const i = up.a.findIndex((x) => x[0] === 'class'); if (i >= 0) up.a.splice(i, 1); up.a.push(['class', worn]); }
    rowCtx.slots++;
    if (!fixed && rowCtx.blanked > 0) rowCtx.blanked--;
    found++;
    tell('enum values=' + cands[0].table.length + ' places=' + cands.length + ' rows=' + here.es.length + '/' + there.es.length + (worn ? ' class' : ''));
  }
  return found;
}
// 徽章：照一个值写出来的那一格，外面那个元素的 class 也照这个值变（badge on / badge off）。两份底行都有的类名原来就留在元素上，跟着值变的那几个没了（颜色、底色跟着丢）。
// 各值的 class 在每一行上都一样、类名都是页面自己的（不是答复里的值）、跟着值变的那一段不是空的，才对得出：回 class 的值（固定的一段、照同一张对照表写的一段、固定的一段），对不出回 null
function badgeClass(sides, cand, k, keyOf, own) {
  const keys = new Set(cand.table.map((x) => x[0])), worn = new Map();
  for (const [cell] of sides) {
    for (let j = 0; j < cell.es.length; j++) {
      if (!cell.fits[j]) continue;
      const raw = getPtr(cell.es[j], cand.ptr), key = keyOf(raw);
      if (!keys.has(key)) continue; // 这个值不在表里（换过的数据、只见过一行的）：说不上它的 class
      const tokens = String(html.attr(cell.els[j], 'class') || '').trim().split(/\s+/).filter(Boolean);
      if (!tokens.length || !tokens.every((t) => t !== String(raw) && /^[A-Za-z_][\w-]*$/.test(t) && own(t)) || (worn.has(key) && worn.get(key).join(' ') !== tokens.join(' '))) return null; // 同一个值的 class 在两行上不一样；类名不是页面自己的
      worn.set(key, tokens);
    }
  }
  if (worn.size !== keys.size) return null;
  const lists = [...worn.values()];
  let pre = 0;
  while (lists.every((l) => l[pre] !== undefined && l[pre] === lists[0][pre])) pre++;
  let suf = 0;
  while (lists.every((l) => l.length - 1 - suf >= pre && l[l.length - 1 - suf] === lists[0][lists[0].length - 1 - suf])) suf++;
  const mid = (l) => l.slice(pre, l.length - suf).join(' ');
  if (lists.every((l) => !mid(l))) return null;
  const parts = [];
  if (pre) parts.push(lists[0].slice(0, pre).join(' ') + ' ');
  parts.push({ k, ptr: cand.ptr, enum: [...worn].map(([key, l]) => [key, mid(l)]) });
  if (suf) parts.push(' ' + lists[0].slice(lists[0].length - suf).join(' '));
  return parts;
}

  ops.alignEl = alignEl;
  ops.layer = layer;
  ops.rowsChain = rowsChain;
  ops.alignNode = alignNode;
  ops.blankRun = blankRun;
  ops.sizeOf = sizeOf;
  ops.hasList = hasList;
  ops.mixKids = mixKids;
  ops.compat = compat;
  ops.tryList = tryList;
  ops.listNode = listNode;
  ops.rowSignature = rowSignature;
  ops.lcsMap = lcsMap;
  ops.alignCells = alignCells;
  ops.lcsLen = lcsLen;
  ops.rowTemplate = rowTemplate;
  ops.rowCells = rowCells;
  ops.sortKey = sortKey;
  ops.sortedIdx = sortedIdx;
  ops.sortRule = sortRule;
  ops.sortRuleFind = sortRuleFind;
  ops.slotsLeft = slotsLeft;
  ops.rowOffsets = rowOffsets;
  ops.checkRows = checkRows;
  ops.rowOrder = rowOrder;
  ops.relRows = relRows;
  ops.reconcile = reconcile;
  ops.enumCells = enumCells;
  ops.sigOf = sigOf;
  ops.EDGES = EDGES;
  ops.varying = varying;
  ops.TAG_LIST = TAG_LIST;
  ops.ROW_CELLS = ROW_CELLS;
  ops.GIDS = GIDS;
  ops.groupId = groupId;
  ops.KEYS = KEYS;
  ops.keysOf = keysOf;
  ops.sortedElems = sortedElems;
  ops.SORT_MEMO = SORT_MEMO;
  ops.keyNameOf = keyNameOf;
};
