'use strict';
// 导航的样子 → 一串指纹（“用导航当角色”，RBI_ROLE_FP，见 docs/EDGE.md）。登录结果里没告诉边缘这个人是什么角色时用：
// 同一角色的人打开页面，导航里的链接指向哪几类路径是一样的；不同角色往往差一两项。往后的样子就按这个指纹分组，不按一个谁都在的“没角色”组。
//   取导航一类的容器（nav、header、aside、menu，role="navigation"，class 里带着 nav / menu / sidebar / topbar / navbar 的元素）里站内链接的路径形态：
//   编号一类的段落记成 *，去掉查询和锚点。页面上链接最多的那个容器算这一页的导航；它里面的路径形态去重、排序，取摘要。
//   没有这样的容器、或者里面一条站内链接都没有的：回 null（这一页不拿来当角色）
// 只有路径的形态进指纹：页面上任何一个字的原文都不进，也不写日志
const crypto = require('node:crypto');
const html = require('./html');

const NAV_TAG = new Set(['nav', 'header', 'aside', 'menu']);
const NAV_CLASS = /(?:^|[\s_-])(?:nav|menu|sidebar|topbar|navbar)(?:$|[\s_-])/i;
const SAME_ORIGIN = /^\/[^/\\]/;
const inSite = (href) => (href === '/' || SAME_ORIGIN.test(href)) && !href.includes('://') && !/[\\\s]/.test(href);

// 返回 { fp, links }，或者 null。links = 这个容器的站内链接去重之后有几条（调用方拿它比：看到更多的才换组）
function navFingerprint(bodyHtml, shape) {
  let root;
  try { root = html.parse(String(bodyHtml || '')); } catch (e) { return null; }
  const toShape = typeof shape === 'function' ? shape : (p) => p;
  const boxes = []; // 每一个导航容器各自的一组路径形态（外面的容器连里面的容器一起算）
  const walk = (n, box) => {
    if (!n || !n.tag) return;
    const tag = String(n.tag).toLowerCase(), cls = String(html.attr(n, 'class') || '');
    let mine = box;
    if (NAV_TAG.has(tag) || html.attr(n, 'role') === 'navigation' || NAV_CLASS.test(cls)) { mine = new Set(); boxes.push(mine); }
    if (tag === 'a' && mine) {
      const href = String(html.attr(n, 'href') || '');
      if (inSite(href)) mine.add(toShape(href.split(/[?#]/)[0]));
    }
    for (const c of n.c || []) walk(c, mine);
  };
  for (const n of root) walk(n, null);
  let best = null;
  for (const b of boxes) if (b.size && (!best || b.size > best.size)) best = b;
  if (!best) return null;
  const own = [...best].sort();
  return { fp: crypto.createHash('sha256').update(own.join('\n')).digest('hex').slice(0, 16), links: own.length };
}
// 这个人的分组要不要按这一页改（have = 他现在的分组，没有就是 null）：还没有的，这一页有导航就分；有了的，看到链接更多的导航才换——
//   两个角色落地页的导航一样、别的页才不一样时，不会一直凑成一组。改了回新的分组，没改回 null
function nextGroup(nav, have) {
  if (!nav || (have && have.links >= nav.links)) return null;
  return { fp: 'fp:' + nav.fp, links: nav.links };
}
module.exports = { navFingerprint, nextGroup };
