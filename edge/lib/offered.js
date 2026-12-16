'use strict';
// 编号不用人写（RBI_ID_OFFERED，缺省关）。认法认不出的一段（见 ids.js），是这个站自己交给这个人的，就当它是编号：
//   出现在转给他的数据答复里（列表那一类接口的答复），或者出现在发给他的页面的站内链接里。
//   一个站点的编号长什么样只有它自己知道——它自己拿出来过，就不用人再写一遍，源站换了写法也不断。
//   只收像编号的（idLike）：词、带个小数字的词不收——词不当编号，猜错会把普通的词当成编号，带编号的规则就管到别的接口上。
//   每个人一份，只留在内存里、有条数上限；不写进清单、样子、日志。别人手里的不算他的。
const LIKE = /^[A-Za-z0-9_-]{8,40}$/;
function idLike(v) {
  if (typeof v !== 'string' || !LIKE.test(v)) return false;
  if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return false; // 字母、数字都得有：纯数字本来就算编号；只有字母的多半是个词
  const runs = (v.match(/[0-9]+/g) || []).length, digits = (v.match(/[0-9]/g) || []).length;
  return /[A-Z]/.test(v) || /[-_]/.test(v) || digits >= 5 || runs >= 3; // 随机生成的样子：有大写、有分隔符、数字有一长串、或者字母数字交错
}
// 答复里的字符串值：一层一层走到底（深的、多的不走了）。值里带着斜杠的（多半是个地址）不看里面
function values(node, out, depth) {
  if (!node || typeof node !== 'object' || depth > 6) return;
  if (Array.isArray(node)) {
    for (const v of node) { if (out.length >= 300) return; if (typeof v === 'string') { if (idLike(v)) out.push(v); } else values(v, out, depth + 1); }
    return;
  }
  for (const k of Object.keys(node)) { if (out.length >= 300) return; const v = node[k]; if (typeof v === 'string') { if (idLike(v)) out.push(v); } else values(v, out, depth + 1); }
}
// 页面正文里的站内链接（别的站的不算）：路径里像编号的那几段。一页正文有一两兆，用找子串的办法走一遍（比正则快得多），每一份发出去的页面都要走
const NEEDLE = 'href="';
function linkIds(htmlText, out) {
  let i = 0;
  while (out.length < 1000) {
    i = htmlText.indexOf(NEEDLE, i);
    if (i < 0) return;
    const from = i + NEEDLE.length, end = htmlText.indexOf('"', from);
    if (end < 0) return;
    const href = htmlText.slice(from, end);
    i = end + 1;
    if (!href.startsWith('/') || href.startsWith('//')) continue; // 站内的才算：协议相对的（//别的站）不算
    for (const seg of href.split(/[?#]/)[0].split('/')) if (idLike(seg)) { out.push(seg); if (out.length >= 1000) return; }
  }
}
// 一个人一份；满了的时候最早交出的那个让位；人多了最久没来的那个人整份忘掉
function createOffered(opts) {
  const o = opts || {};
  const per = o.per > 0 ? o.per : 2000, owners = o.owners > 0 ? o.owners : 2000;
  const by = new Map();
  function add(owner, list) {
    if (typeof owner !== 'string' || !owner || !list.length) return;
    let set = by.get(owner);
    if (set) by.delete(owner); else { while (by.size >= owners) by.delete(by.keys().next().value); set = new Set(); }
    by.set(owner, set);
    for (const v of list) { if (set.has(v)) continue; if (set.size >= per) set.delete(set.values().next().value); set.add(v); }
  }
  return {
    idLike,
    page(owner, htmlText) { if (typeof htmlText !== 'string' || htmlText.length > 8 * 1024 * 1024 || htmlText.indexOf('href="/') < 0) return; const out = []; linkIds(htmlText, out); add(owner, out); },
    answer(owner, body) { if (!body || typeof body !== 'object') return; const out = []; values(body, out, 0); add(owner, out); },
    json(owner, buf) { if (!buf || typeof buf.length !== 'number' || !buf.length || buf.length > 1024 * 1024) return; let j; try { j = JSON.parse(buf.toString('utf8')); } catch (e) { return; } this.answer(owner, j); }, // 一兆以上的答复不看：解析一遍要工夫，带编号的列表答复用不着这么大
    set(owner) { return by.get(owner) || null; },
    size() { return by.size; },
  };
}
module.exports = { createOffered, idLike };
