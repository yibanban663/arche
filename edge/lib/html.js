'use strict';
// 边缘用的 HTML 解析与写回。只吃一种输入：引擎快照里由浏览器序列化出来的正文（成对、转义规范），
// 建一棵树，抠完样子再写回去。不是通用解析器：不去纠正残缺的标记。
//   parse(src)            → 节点数组。元素 { tag, a: [[名字, 值]], c: [子节点] }；文字 { t: 'text', v }
//   serialize(nodes)      → 写回成正文。文字与属性值照 HTML 的写法转义；事件属性不写
//   kids(el)              → 元素的子元素，跳过 script / noscript / template（与访客固定脚本数结构位置时的跳过规则相同）
//   skeleton(node)        → 只看标签的骨架（元素与子元素），不看文字与属性
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']); // 内容原样，直到结束标签
const RC = new Set(['textarea', 'title']); // 内容里的转义要还原
const SKIP = new Set(['script', 'noscript', 'template']);
const MAX_NODES = 400000;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const cp = (n) => (!isFinite(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff) ? '\ufffd' : String.fromCodePoint(n));
function decode(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z][a-z0-9]*));/gi, (m, hex, dec, name) => {
    if (hex) return cp(parseInt(hex, 16));
    if (dec) return cp(parseInt(dec, 10));
    return Object.prototype.hasOwnProperty.call(ENT, name.toLowerCase()) ? ENT[name.toLowerCase()] : m;
  });
}
const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');
const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\u00a0/g, '&nbsp;');

function parse(src) {
  const root = { tag: '#', a: [], c: [] };
  const stack = [root];
  let i = 0, nodes = 0;
  const n = src.length;
  const push = (node) => { stack[stack.length - 1].c.push(node); if (++nodes > MAX_NODES) throw new Error('html too large'); };
  const isWs = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { if (i < n) push({ t: 'text', v: decode(src.slice(i)) }); break; }
    if (lt > i) push({ t: 'text', v: decode(src.slice(i, lt)) });
    i = lt;
    if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i + 4); i = e < 0 ? n : e + 3; continue; } // 注释不进树
    if (src.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && !isWs(src[j]) && src[j] !== '>') j++;
      const name = src.slice(i + 2, j).toLowerCase();
      while (j < n && src[j] !== '>') j++;
      i = j + 1;
      // 图形里的元素名有大小写（linearGradient、clipPath、feGaussianBlur）：开始标签留着原样，配对时两边都不分大小写。
      // 以前按原样比，这种元素的结束标签配不上，它后面的兄弟元素全成了它的子元素（比如跟着 clipPath 的图形不再画出来）
      for (let s = stack.length - 1; s > 0; s--) if (stack[s].tag.toLowerCase() === name) { stack.length = s; break; }
      continue;
    }
    if (!/[A-Za-z]/.test(src[i + 1])) { push({ t: 'text', v: '<' }); i++; continue; }
    let j = i + 1;
    while (j < n && !isWs(src[j]) && src[j] !== '/' && src[j] !== '>') j++;
    const foreign = stack.some((s) => s.tag === 'svg' || s.tag === 'math');
    const tag = foreign ? src.slice(i + 1, j) : src.slice(i + 1, j).toLowerCase();
    const low0 = tag.toLowerCase();
    const attrs = [];
    let selfClose = false, closed = false;
    while (j < n) {
      while (j < n && isWs(src[j])) j++;
      if (j >= n) break;
      if (src[j] === '>') { j++; closed = true; break; }
      if (src[j] === '/') { if (src[j + 1] === '>') { selfClose = true; j += 2; closed = true; break; } j++; continue; }
      let k = j;
      while (k < n && !isWs(src[k]) && src[k] !== '=' && src[k] !== '/' && src[k] !== '>') k++;
      const name = src.slice(j, k);
      j = k;
      while (j < n && isWs(src[j])) j++;
      let value = '';
      if (src[j] === '=') {
        j++;
        while (j < n && isWs(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") { const e = src.indexOf(q, j + 1); value = src.slice(j + 1, e < 0 ? n : e); j = e < 0 ? n : e + 1; }
        else { let e = j; while (e < n && !isWs(src[e]) && src[e] !== '>') e++; value = src.slice(j, e); j = e; }
      }
      if (name) attrs.push([foreign || low0 === 'svg' || low0 === 'math' ? name : name.toLowerCase(), decode(value)]);
    }
    i = j;
    if (!closed && j >= n) { push({ t: 'text', v: '<' }); i = lt + 1; continue; } // 没写完的标签当文字
    const low = tag.toLowerCase();
    if (!closed) selfClose = true;
    const el = { tag, a: attrs, c: [] };
    push(el);
    if (VOID.has(low) || selfClose) continue;
    if (RAW.has(low) || RC.has(low)) { // 内容原样到结束标签
      const m = new RegExp('</' + low + '(?=[\\s/>]|$)', 'ig');
      m.lastIndex = i;
      const mm = m.exec(src);
      const end = mm ? mm.index : n;
      if (low === 'textarea' && src[i] === '\n') i++; // 紧跟开始标签的第一个换行不算内容
      el.c.push({ t: 'text', v: RC.has(low) ? decode(src.slice(i, end)) : src.slice(i, end), raw: !RC.has(low) });
      if (!mm) i = n;
      else { const e = src.indexOf('>', end); i = e < 0 ? n : e + 1; }
      continue;
    }
    if ((low === 'textarea' || low === 'pre') && src[i] === '\n') i++; // 紧跟在开始标签后的第一个换行，浏览器不算内容
    stack.push(el);
  }
  return root.c;
}

function attr(el, name) { for (const [k, v] of el.a) if (k === name) return v === undefined ? '' : v; return undefined; }
function setAttr(el, name, value) { for (const p of el.a) if (p[0] === name) { p[1] = value; return; } el.a.push([name, value]); }
function delAttr(el, name) { el.a = el.a.filter((p) => p[0] !== name); }

function one(node) {
  if (!node.tag) return node.raw ? String(node.v) : escText(node.v);
  const low = node.tag.toLowerCase();
  let out = '<' + node.tag;
  for (const [k, v] of node.a) {
    if (!k || /^on/i.test(k) || !/^[^\s"'>/]+$/.test(k) || v === undefined || v === null) continue;
    out += ' ' + k + '="' + escAttr(v) + '"';
  }
  out += '>';
  if (VOID.has(low)) return out;
  const kids = node.c || [];
  if ((low === 'textarea' || low === 'pre') && kids.length && !kids[0].tag && !kids[0].raw && String(kids[0].v).startsWith('\n')) out += '\n'; // 写回时补上浏览器会略过的那一个
  for (const k of kids) out += one(k);
  return out + '</' + node.tag + '>';
}
const serialize = (nodes) => (nodes || []).map(one).join('');

const kids = (el) => (el.c || []).filter((n) => n.tag && !SKIP.has(n.tag.toLowerCase()));
const SKELS = new WeakMap(); // 一个元素的骨架：算一次记在元素上（收下来的元素不会被改：改的只是对出来的样子）
function skeleton(node) {
  if (!node.tag) return '';
  let s = SKELS.get(node);
  if (s === undefined) { const k = kids(node); s = node.tag.toLowerCase() + (k.length ? '(' + k.map(skeleton).join(',') + ')' : ''); SKELS.set(node, s); }
  return s;
}
module.exports = { parse, serialize, kids, skeleton, attr, setAttr, delAttr, decode, escAttr, VOID, SKIP };
