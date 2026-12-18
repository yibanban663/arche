'use strict';
// 发给访客的文档记在他名下（会话里）。他下一次带着编号来，边缘拿这一份当底（edge.js 的 deltaOf）、认出他手上是边缘发给他的真页（edge.js 的 heldReal）。
//   每个会话留最近发给他的 keep 份。预取替他先备着、提前发给他的那几份（spare）缺省也记在这一摊里——和以前一模一样。预取得勤的时候，他正在看的那一份就被挤出去了：
//   下一下点击带着它的编号回来，边缘找不到：不接着用他留着的真页、重新打开（慢）。
//   separate 开着时两摊分开记、各留最近 keep 份：预取发得再多，也不挤他正在看的那一份。
//   of：先看他真正要的那一摊，再看预取的那一摊，再看按内容指纹记的那一份（numbers：账号 + 编号 → 那一份，见 edge.js 的 docNumberOf）
const crypto = require('crypto');
function note(session, r, o) {
  if (!session || !r || typeof r !== 'object' || typeof r.html !== 'string') return null;
  if (!r.id) r.id = crypto.randomBytes(5).toString('hex'); // 10 个字符
  const name = o && o.separate === true && o.spare === true ? 'spares' : 'docs';
  const m = session[name] || (session[name] = new Map());
  m.delete(r.id);
  m.set(r.id, r);
  const keep = o && Number.isInteger(o.keep) && o.keep > 0 ? o.keep : 6;
  while (m.size > keep) m.delete(m.keys().next().value);
  return r.id;
}
function of(session, id, numbers) {
  if (!session || typeof id !== 'string' || !id) return null;
  const own = session.docs ? session.docs.get(id) : null;
  if (own) return own;
  const spare = session.spares ? session.spares.get(id) : null;
  if (spare) return spare;
  if (!numbers) return null;
  const byNumber = numbers.get(String(session.owner) + '|' + id);
  return byNumber ? byNumber.r : null;
}
module.exports = { note, of };
