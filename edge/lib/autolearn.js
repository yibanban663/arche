'use strict';
// S2 通用性引擎（观察元数据 + 首访自动入表 + 升级自愈）：
//   - 严守红线：只收结构元数据（键名/类型哈希/大小），绝不落盘任何正文、业务值或凭据；
//   - 自动入表只放行同源只读 GET/HEAD/OPTIONS，写操作永远不进静态自动放行清单；
//   - 排除登出/改密/注销等危险路径，带每分钟限速与上限防风暴；
//   - 接口 JSON 出现密钥类字段名（secret/api_key/password 等）时自动标记该页为敏感页（不建共享模板，退回按人收）。
const crypto = require('node:crypto');

const DANGEROUS_PATH_RE = /(?:^|\/)(?:logout|log-out|signout|sign-out|password|passwd|reset-password|change-password|delete-account|revoke)(?:\/|$)/i;
const SENSITIVE_KEY_RE = /(?:^|[_-])(?:secret|private[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|credential)(?:$|[_-])/i;

function isDangerousPath(p) {
  const s = String(p || '').split(/[?#]/)[0];
  return !s || DANGEROUS_PATH_RE.test(s);
}

// 只抽取 JSON 键名与值类型骨架，不读取任何业务值（返回 { hash, sensitive, keyCount } 或 null）
function schemaFingerprint(buf) {
  if (!buf || !buf.length || buf.length > 2 * 1024 * 1024) return null;
  let obj;
  try { obj = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object') return null;
  let sensitive = false;
  let keyCount = 0;
  function walk(v, depth) {
    if (depth > 6) return '*';
    if (v === null) return 'null';
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      return '[' + walk(v[0], depth + 1) + ']';
    }
    const t = typeof v;
    if (t !== 'object') return t[0]; // s/n/b
    const keys = Object.keys(v).sort().slice(0, 64);
    const parts = [];
    for (const k of keys) {
      keyCount++;
      if (SENSITIVE_KEY_RE.test(k)) sensitive = true;
      parts.push(k + ':' + walk(v[k], depth + 1));
    }
    return '{' + parts.join(',') + '}';
  }
  const sig = walk(obj, 0);
  const hash = crypto.createHash('sha1').update(sig).digest('hex').slice(0, 16);
  return { hash, sensitive, keyCount };
}

function createAutoLearner(opts = {}) {
  const maxPagesPerMin = opts.maxPagesPerMin || 12;
  const maxPages = opts.maxPages || 200;
  const maxRules = opts.maxRules || 500;
  const healCooldownMs = opts.healCooldownMs || 30000;

  const pageWindow = [];
  const apis = new Map();
  const pagesSeen = new Set();
  const stalePages = new Set();
  const healCooldown = new Map();

  let drifts = 0;
  let lastChange = null;
  let lastShellHash = null;
  let lastShellChange = null;
  let healState = 'idle';
  let healSince = null;
  let recovered = 0;

  const admittedPages = new Set();
  function canLearnPage(sp, manifest) {
    if (!sp || isDangerousPath(sp)) return false;
    if (admittedPages.has(sp)) return true;
    const pageCount = Object.keys((manifest && manifest.pages) || {}).length;
    if (pageCount >= maxPages) return false;
    const now = Date.now();
    while (pageWindow.length && now - pageWindow[0] > 60000) pageWindow.shift();
    if (pageWindow.length >= maxPagesPerMin) return false;
    pageWindow.push(now);
    admittedPages.add(sp);
    return true;
  }

  function canLearnRule(manifest) {
    return Object.keys((manifest && manifest.rules) || {}).length < maxRules;
  }

  function markStale(sp) {
    if (!sp) return;
    stalePages.add(sp);
    if (healState !== 'healing') {
      healState = 'healing';
      healSince = new Date().toISOString();
    }
  }

  function observeApi({ page, rule, status, contentType, size, bodyBuf, schemaHash }) {
    const now = new Date().toISOString();
    if (page) pagesSeen.add(page);
    if (!rule) return { firstSeen: false, drifted: false, sensitive: false, schemaHash: null };
    let fp = null;
    if (bodyBuf && /json/i.test(String(contentType || ''))) fp = schemaFingerprint(bodyBuf);
    const hash = (fp && fp.hash) || (typeof schemaHash === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(schemaHash) ? schemaHash : null);
    const sensitive = !!(fp && fp.sensitive);

    const prev = apis.get(rule);
    if (!prev) {
      const pSet = new Set();
      if (page) pSet.add(page);
      apis.set(rule, { schemaHash: hash, size: Number(size) || 0, pages: pSet, at: now, count: 1 });
      if (apis.size > 2000) apis.delete(apis.keys().next().value);
      return { firstSeen: true, drifted: false, sensitive, schemaHash: hash };
    }
    prev.count++;
    prev.at = now;
    if (page) prev.pages.add(page);
    let drifted = false;
    if (hash && prev.schemaHash && hash !== prev.schemaHash) {
      drifted = true;
      drifts++;
      lastChange = now;
      prev.schemaHash = hash;
      for (const p of prev.pages) markStale(p);
    } else if (hash && !prev.schemaHash) {
      prev.schemaHash = hash;
    }
    if (size) prev.size = Number(size) || prev.size;
    return { firstSeen: false, drifted, sensitive, schemaHash: hash, affectedPages: drifted ? [...prev.pages] : [] };
  }

  function noteShellChange(shellHash) {
    const h = String(shellHash || '').trim();
    if (!h) return false;
    if (!lastShellHash) { lastShellHash = h; return false; }
    if (h === lastShellHash) return false;
    lastShellHash = h;
    drifts++;
    const now = new Date().toISOString();
    lastChange = now;
    lastShellChange = now;
    healState = 'healing';
    healSince = now;
    for (const p of pagesSeen) stalePages.add(p);
    return true;
  }

  function canHeal(sp) {
    const now = Date.now();
    const last = healCooldown.get(sp) || 0;
    if (now - last < healCooldownMs) return false;
    healCooldown.set(sp, now);
    return true;
  }

  function noteHealed(sp) {
    if (!sp) return;
    if (stalePages.delete(sp)) recovered++;
    if (stalePages.size === 0) {
      healState = 'idle';
      healSince = null;
    }
  }

  function state() {
    return {
      observation: {
        pages: pagesSeen.size,
        apis: apis.size,
        drifts,
        lastChange,
      },
      heal: {
        state: healState,
        since: healSince,
        recovered,
        stalePages: [...stalePages],
        lastShellChange,
      },
    };
  }

  return { isDangerousPath, schemaFingerprint, canLearnPage, canLearnRule, observeApi, noteShellChange, canHeal, noteHealed, state };
}

module.exports = { isDangerousPath, schemaFingerprint, createAutoLearner };
