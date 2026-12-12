'use strict';
// 页面文字里出现的源站地址换成圆点（源站自己的业务数据里也会带着这个地址）。只换标签之间的文字，不碰属性值。
// 边缘的主线程和净化用的线程（tidy-worker.js）用的是这一个：两边净化出来的必须一模一样。
//   make(源站地址) → 给净化用的函数；取不到主机名回 null（没什么可换的）
function make(origin) {
  let host = '';
  try { host = new URL(String(origin || '')).hostname; } catch (e) { host = ''; }
  if (!host) return null;
  return (text) => {
    if (typeof text !== 'string' || text.indexOf(host) < 0) return text;
    return text.split(/(<[^>]*>)/).map((part, i) => (i % 2 === 0 ? part.split(host).join('••••••••') : part)).join(''); // 偶数段是标签之间的文字
  };
}
module.exports = { make };
