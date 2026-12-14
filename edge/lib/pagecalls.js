'use strict';
// 页 → 这一页在收页时真的转发过的接口。
//
// 填页、重放时只放行“这一页记录过的那几条”加上全局清单里的旧条目。这样页面自己发起的
// 权限、角色、当前用户一类接口，在第一次收页时就自动进了这一页的清单，不用人配，也不用
// 站点配置里点名——换一个源站同样成立。
//
// 全局清单（manifest.rules）保留：旧数据兼容，侦察模式下仍然往里记。

function bump(table, key, extra) {
  const e = table[key] || (table[key] = { n: 0 });
  e.n++;
  if (extra && typeof extra === 'object') Object.assign(e, extra);
  return e;
}

function pageEntry(manifest, page) {
  if (!manifest.pages || typeof manifest.pages !== 'object') manifest.pages = {};
  const p = manifest.pages[page] || (manifest.pages[page] = { n: 0, rules: {} });
  if (!p.rules || typeof p.rules !== 'object') p.rules = {};
  return p;
}

// keys：这一页这一次收页转发过的接口（"GET /path" 这样的写法）
// opts.global：同时记进全局清单（侦察模式）
function record(manifest, page, keys, opts) {
  const o = opts || {};
  if (typeof page !== 'string' || !page) return null;
  const p = pageEntry(manifest, page);
  for (const key of keys || []) {
    if (typeof key !== 'string' || !key) continue;
    bump(p.rules, key);
    if (o.global) bump(manifest.rules, key);
  }
  p.lastOk = Date.now();
  return p;
}

function allows(manifest, page, key) {
  const p = manifest && manifest.pages && manifest.pages[page];
  return !!(p && p.rules && typeof p.rules[key] === 'object' && p.rules[key]);
}

// 填样子时只知道接口、不知道是哪一页记的：任何一页记过这一条就放行。
// 填的时候取的接口是样子自己记下来的（抠样子时核对过），不是页面随便要的。
function anyAllows(manifest, key) {
  const pages = manifest && manifest.pages;
  if (!pages || typeof pages !== 'object') return false;
  for (const p of Object.values(pages)) {
    if (p && p.rules && typeof p.rules[key] === 'object' && p.rules[key]) return true;
  }
  return false;
}

module.exports = { pageEntry, record, allows, anyAllows, bump };
