'use strict';
// 接口答复（JSON）与指针。把一份答复摊平成“字符串 → 它出现的位置”，按指针取值。
//   指针的写法同 JSON Pointer：/items/0/name。数组与对象的键都记位置
//   index   短到无法区分的字符串不进这张表（W < 4：一个汉字算 2，别的算 1）。在页面文字里找“哪一段来自答复”用它
//   exact   两个账号（或两次采集）的值不同、要看它是不是答复里的某个值时用它（W >= 2）
//   数字按写出来的样子进表（42 → "42"，W 的算法同上）：页面上的数字、地址里的编号多是它。真假值不进表。
//   deny(键, 值) 为真的字符串不进表，记进 blocked：这些值不能成为槽（口令一类的键、很长的或带换行的正文）
const MAX_DEPTH = 40, MAX_NODES = 300000, MAX_STR = 100000;
const escKey = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');
const unq = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~');

function getPtr(data, ptr) {
  if (typeof ptr !== 'string' || ptr === '') return data;
  let cur = data;
  for (const part of ptr.split('/').slice(1)) {
    if (cur === null || cur === undefined) return undefined;
    const key = unq(part);
    if (Array.isArray(cur)) cur = cur[Number(key)];
    else cur = cur[key];
  }
  return cur;
}

function W(s) { let w = 0; for (const ch of s) w += ch.codePointAt(0) > 0x2e7f ? 2 : 1; return w; }

const isWord = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_';
// 一个值出现在文字里：它的两头不能紧挨着别的字母数字（接口里有 "name"，页面上是 "Username"——那不是它）
function boundaryOk(text, start, len) {
  if (isWord(text[start]) && start > 0 && isWord(text[start - 1])) return false;
  if (isWord(text[start + len - 1]) && start + len < text.length && isWord(text[start + len])) return false;
  return true;
}
function findStr(text, s) {
  let p = text.indexOf(s);
  while (p >= 0) { if (boundaryOk(text, p, s.length)) return p; p = text.indexOf(s, p + 1); }
  return -1;
}

// → { index, exact: Map<字符串, [{ ptr, arr }]>, blocked: Set<字符串>, arrays: [{ ptr, len }], strings: [字符串] }   arr = 在某个数组里面；arrays 记每个数组（顶层数组的指针是空串）
function flatten(data, deny) {
  const index = new Map(), exact = new Map(), blocked = new Set(), arrays = [];
  let nodes = 0;
  const add = (map, s, p) => {
    if (map.size >= MAX_STR && !map.has(s)) return;
    const l = map.get(s);
    if (l) { if (l.length < 64) l.push(p); } else map.set(s, [p]);
  };
  const walk = (v, ptr, key, depth, arr) => {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw new Error('json too large');
    if (typeof v === 'string') {
      const w = W(v);
      if (w >= 2 && v.length <= MAX_STR) {
        if (deny && deny(key, v)) blocked.add(v);
        else { const p = { ptr, arr }; add(exact, v, p); if (w >= 4) add(index, v, p); }
      }
    } else if (typeof v === 'number') {
      if (Number.isFinite(v)) { const t = String(v), tw = W(t); if (tw >= 2 && !(deny && deny(key, t))) { const p = { ptr, arr }; add(exact, t, p); if (tw >= 4) add(index, t, p); } }
    } else if (Array.isArray(v)) {
      arrays.push({ ptr, len: v.length }); // 答复本身就是一个数组的（指针是空串）也记
      for (let i = 0; i < v.length; i++) walk(v[i], ptr + '/' + i, key, depth + 1, true);
    } else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) walk(v[k], ptr + '/' + escKey(k), k, depth + 1, arr);
    }
  };
  walk(data, '', '', 0, false);
  return { index, exact, blocked, arrays, strings: [...index.keys()] };
}
module.exports = { getPtr, W, boundaryOk, findStr, flatten, escKey };
