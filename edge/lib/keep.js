'use strict';
// 他交来一串操作（list），他留着的那一页（mine，见 edge.js 的 collectPage）接着用不用：接着用的话还要做哪几步（见 edge.js 的 collectPage、docs/EDGE.md“接着用他留着的真页”）。
//   接不上的回 null：那一页重新打开到这条路径，整串从头做一遍。
//   pre     他带回来的骨架（预取、导航学习放宽开着时固定脚本每一回都带）：有它，接着用时先对着留着的那一页对骨架（对不上照旧不重放，见 edge.js 的 collect）
//   bare    那一页是刚替他备下的（见 edge.js 的 preparePage）：上面什么都没做过，带着骨架也接着用
//   keepReal / real   接着用他留着的真页（RBI_KEEP_REAL，缺省关）：开着、他手上那一份又是边缘发给他的真页（不是照样子填的）、这一串又是固定脚本说好了“都是落到这一页以后做的”（real 怎么算，见 edge.js 的 heldReal），
//            带着骨架也接着用。以前（缺省）带着骨架就只剩“刚备下的”那一种：预取、导航学习放宽一开，之后的每一下都把那一页重新打开、整串从头做一遍。
//            老的固定脚本（开关打开以前就加载在他页面里的）不说这句话，照旧重新打开——它交回来的一串开头还带着带他去别的页的那几步，在留着的那一页上做不了
const sameAct = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isValue = (a) => a.kind === 'input' || a.kind === 'change';
// 他留着的那一页上已经替他做过 done 这几步，这一回交来的是 list 这一串：接着用那一页的话还要做哪几步？接不上回 null（那一页重新打开，整串从头做一遍）。
//   接得上的两种：list 正好是在 done 后面又添了几步（做过的不再做一遍）；或者中间有几个输入、选择只是值变了——他停了停又改了框里的字。
//   固定脚本交来的一串里位置不挪（点按往后添，输入只改自己那一项的值），所以对的是同一个位置上的同一个控件：在那一页上把改了的值重设一遍，再做新添的几步。
//   这比从头做一遍贴他真做过的：点过“查询”再改框里的字，从头做会拿新的字替他再查一遍，源站上他看到的是查出来的那一页。
//   点按变了的（位置、编号不一样）接不上：那是另一串了
function carries(done, list) {
  if (done.length > list.length) return null;
  const todo = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i], b = i < done.length ? done[i] : null;
    if (b && sameAct(a, b)) continue;
    if (b && (!isValue(b) || !isValue(a) || a.kind !== b.kind || String(a.id) !== String(b.id) || JSON.stringify(a.path) !== JSON.stringify(b.path))) return null;
    todo.push(a);
  }
  return { todo };
}
// 回 { todo }（接着用：还要做这几步），或者 null（重新打开）
function carryPlan(mine, list, o) {
  const opts = o || {};
  if (!mine || mine.path !== opts.full) return null;
  const allowed = !opts.pre || opts.bare === true || (opts.keepReal === true && opts.real === true);
  if (!allowed) return null;
  const c = carries(mine.applied || [], list);
  return c ? { todo: c.todo } : null;
}
module.exports = { carries, carryPlan };
