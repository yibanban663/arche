'use strict';
// 边缘用的 HTML 解析与写回（基于标准 WHATWG HTML5 解析器 parse5）：
//   parse(src)            → 节点数组。元素 { tag, a: [[名字, 值]], c: [子节点] }；文字 { t: 'text', v }
//   serialize(nodes)      → 写回成正文。文字与属性值照 HTML 规范转义；事件属性不写；RAW 文本防标签逃逸
//   kids(el)              → 元素的子元素，跳过 script / noscript / template（与访客固定脚本数结构位置时的跳过规则相同）
//   skeleton(node)        → 只看标签的骨架（元素与子元素），不看文字与属性
const parse5 = require('parse5');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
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
  const input = String(src || '');
  if (!input) return [];
  // 快速 DoS 防护：在调用 parse5 分配 AST 前先扫一遍开标签数，超过 MAX_NODES 立刻拒掉
  let est = 0;
  for (let idx = input.indexOf('<'); idx >= 0; idx = input.indexOf('<', idx + 1)) {
    const nxt = input.charCodeAt(idx + 1);
    if ((nxt >= 65 && nxt <= 90) || (nxt >= 97 && nxt <= 122)) {
      if (++est > MAX_NODES) throw new Error('html too large');
    }
  }
  const fullDoc = /^\s*(?:<!doctype\b|<html\b)/i.test(input);
  const frag = fullDoc ? parse5.parse(input) : parse5.parseFragment(input);
  let nodes = 0;

  function convertList(list, parentLow) {
    const out = [];
    if (!list) return out;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n) continue;
      if (n.nodeName === '#text') {
        if (++nodes > MAX_NODES) throw new Error('html too large');
        if (parentLow && RAW.has(parentLow)) out.push({ t: 'text', v: n.value, raw: true });
        else out.push({ t: 'text', v: n.value });
      } else if (n.tagName) {
        if (++nodes > MAX_NODES) throw new Error('html too large');
        const attrs = [];
        if (Array.isArray(n.attrs)) {
          for (let j = 0; j < n.attrs.length; j++) {
            const a = n.attrs[j];
            const name = a.prefix ? a.prefix + ':' + a.name : a.name;
            attrs.push([name, a.value]);
          }
        }
        const low = n.tagName.toLowerCase();
        const rawKids = (low === 'template' && n.content && Array.isArray(n.content.childNodes))
          ? n.content.childNodes
          : n.childNodes;
        const el = { tag: n.tagName, a: attrs, c: convertList(rawKids, low) };
        out.push(el);
      }
      // #comment / #documentType 不进树
    }
    return out;
  }

  return convertList(frag.childNodes, '');
}

function attr(el, name) { for (const [k, v] of el.a) if (k === name) return v === undefined ? '' : v; return undefined; }
function setAttr(el, name, value) { for (const p of el.a) if (p[0] === name) { p[1] = value; return; } el.a.push([name, value]); }
function delAttr(el, name) { el.a = el.a.filter((p) => p[0] !== name); }

function safeRaw(v, parentLow) {
  const s = String(v);
  if (!parentLow) return s;
  return s.replace(new RegExp('</(' + parentLow + ')(?=[\\s/>]|$)', 'gi'), '<\\/$1');
}

function one(node, parentLow) {
  if (!node.tag) return node.raw ? safeRaw(node.v, parentLow) : escText(node.v);
  const low = node.tag.toLowerCase();
  let out = '<' + node.tag;
  for (const [k, v] of node.a) {
    if (!k || /^on/i.test(k) || !/^[^\s"'>/]+$/.test(k) || v === undefined || v === null) continue;
    out += ' ' + k + '="' + escAttr(v) + '"';
  }
  out += '>';
  if (VOID.has(low)) return out;
  const kids = node.c || [];
  if ((low === 'textarea' || low === 'pre') && kids.length && !kids[0].tag && !kids[0].raw && String(kids[0].v).startsWith('\n')) out += '\n';
  for (const k of kids) out += one(k, low);
  return out + '</' + node.tag + '>';
}
const serialize = (nodes) => (nodes || []).map((n) => one(n, '')).join('');

const kids = (el) => (el.c || []).filter((n) => n.tag && !SKIP.has(n.tag.toLowerCase()));
const SKELS = new WeakMap();
function skeleton(node) {
  if (!node.tag) return '';
  let s = SKELS.get(node);
  if (s === undefined) { const k = kids(node); s = node.tag.toLowerCase() + (k.length ? '(' + k.map(skeleton).join(',') + ')' : ''); SKELS.set(node, s); }
  return s;
}
module.exports = { parse, serialize, kids, skeleton, attr, setAttr, delAttr, decode, escAttr, VOID, SKIP };
