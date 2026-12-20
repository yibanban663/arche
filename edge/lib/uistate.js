'use strict';
// Zero-Chromium Pure-UI State-Transition Learner & Applier (v0.98.0):
//   Observes /rbi/act clicks that trigger ZERO origin API calls (calls === 0), ZERO writes,
//   and stay on the same page. If the before->after DOM diff modifies ONLY safe UI attributes
//   (class, style, hidden, open, aria-*, data-state/open/active, disabled, tabindex) on existing
//   data-xy-id elements with ZERO added/changed/removed text nodes or elements, it is mathematically
//   impossible to leak cross-user business data. After 2 consistent observations, subsequent clicks
//   execute directly in Edge memory in <1ms with 0 Collector Chromium slots!

const html = require('./html');

const SAFE_UI_ATTRS = new Set([
  'class', 'style', 'hidden', 'open', 'disabled', 'tabindex',
  'aria-expanded', 'aria-selected', 'aria-hidden', 'aria-pressed', 'aria-checked', 'aria-current',
  'data-state', 'data-open', 'data-active', 'data-selected', 'data-expanded', 'data-collapsed',
]);

const UNSAFE_STYLE_RE = /url\s*\(|expression\s*\(|@import|javascript:|vbscript:|behavior\s*:/i;

function isSafeAttrPair(name, val) {
  const k = String(name || '').toLowerCase();
  if (!SAFE_UI_ATTRS.has(k)) return false;
  if (val === null || val === undefined) return true;
  const s = String(val);
  if (s.length > 512) return false;
  if (k === 'style' && UNSAFE_STYLE_RE.test(s)) return false;
  return true;
}

// Walk parse5-backed html.js tree and collect:
//   - structure + text signature (to prove 0 text/element mutations)
//   - map of data-xy-id -> Map<attrName, attrVal>
function inspectTree(markup) {
  let root;
  try { root = html.parse(String(markup || '')); } catch (e) { return null; }
  const sigParts = [];
  const byId = new Map();
  const walk = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      if (n.t === 'text') {
        sigParts.push('T:' + String(n.v || ''));
        continue;
      }
      if (!n.tag) continue;
      const tag = String(n.tag).toLowerCase();
      let xyId = null;
      const attrs = new Map();
      if (Array.isArray(n.a)) {
        for (let j = 0; j < n.a.length; j++) {
          const [ak, av] = n.a[j];
          const k = String(ak || '').toLowerCase();
          if (k === 'data-xy-id') xyId = String(av);
          attrs.set(k, av === undefined ? '' : String(av));
        }
      }
      sigParts.push('<' + tag + (xyId ? '#' + xyId : '') + '>');
      if (xyId !== null) byId.set(xyId, { node: n, attrs });
      if (Array.isArray(n.c) && n.c.length) walk(n.c);
      sigParts.push('</' + tag + '>');
    }
  };
  walk(root);
  return { root, sig: sigParts.join('\u0001'), byId };
}

// Compute strict safe-UI attribute-only delta between beforeHtml and afterHtml.
// Returns null if ANY text node, element structure, or non-safe attribute changed.
function computeSafeUiDelta(beforeHtml, afterHtml) {
  if (typeof beforeHtml !== 'string' || typeof afterHtml !== 'string') return null;
  if (!beforeHtml || !afterHtml || beforeHtml === afterHtml) return null;
  const a = inspectTree(beforeHtml);
  const b = inspectTree(afterHtml);
  if (!a || !b) return null;
  if (a.sig !== b.sig) return null; // Zero tolerance: any text or tag structure change rejects!
  if (a.byId.size !== b.byId.size) return null;

  const ops = [];
  for (const [xyId, aRec] of a.byId.entries()) {
    const bRec = b.byId.get(xyId);
    if (!bRec) return null;
    const allKeys = new Set([...aRec.attrs.keys(), ...bRec.attrs.keys()]);
    const beforeMap = {};
    const afterMap = {};
    let changed = false;
    for (const k of allKeys) {
      const av = aRec.attrs.has(k) ? aRec.attrs.get(k) : null;
      const bv = bRec.attrs.has(k) ? bRec.attrs.get(k) : null;
      if (av === bv) continue;
      if (!isSafeAttrPair(k, av) || !isSafeAttrPair(k, bv)) return null;
      beforeMap[k] = av;
      afterMap[k] = bv;
      changed = true;
    }
    if (changed) ops.push({ id: xyId, before: beforeMap, after: afterMap });
  }
  if (!ops.length || ops.length > 64) return null;
  return ops;
}

function deltaFingerprint(ops) {
  return JSON.stringify(ops);
}

// Apply a learned safe-UI delta to currentHtml if every precondition matches.
// Supports forward (before -> after) or reverse (after -> before) transitions.
function applySafeUiDelta(currentHtml, ops, reverse) {
  const tree = inspectTree(currentHtml);
  if (!tree) return null;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const rec = tree.byId.get(op.id);
    if (!rec) return null;
    const expect = reverse ? op.after : op.before;
    for (const [k, ev] of Object.entries(expect)) {
      const cur = rec.attrs.has(k) ? rec.attrs.get(k) : null;
      if (cur !== ev) return null;
    }
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const rec = tree.byId.get(op.id);
    const target = reverse ? op.before : op.after;
    const nextAttrs = [];
    const seen = new Set();
    for (const [ak, av] of (rec.node.a || [])) {
      const k = String(ak || '').toLowerCase();
      if (Object.prototype.hasOwnProperty.call(target, k)) {
        seen.add(k);
        if (target[k] !== null) nextAttrs.push([ak, target[k]]);
      } else {
        nextAttrs.push([ak, av]);
      }
    }
    for (const [k, tv] of Object.entries(target)) {
      if (!seen.has(k) && tv !== null) nextAttrs.push([k, tv]);
    }
    rec.node.a = nextAttrs;
  }
  return html.serialize(tree.root);
}

function actionKeyOf(actions) {
  if (!Array.isArray(actions) || actions.length !== 1) return null;
  const a = actions[0];
  if (!a || a.kind !== 'click') return null;
  const target = typeof a.path === 'string' && a.path ? 'p:' + a.path : (a.id !== undefined ? 'i:' + String(a.id) : '');
  if (!target) return null;
  return target + (a.mark ? '|' + String(a.mark).slice(0, 48) : '');
}

function createUiStateCache(opts) {
  const o = opts || {};
  const confirmCount = Math.max(1, Number(o.confirmCount) || 2);
  const maxRules = Math.max(16, Number(o.maxRules) || 512);
  const rules = new Map();       // ruleKey -> { ops, reversible, hits, at }
  const candidates = new Map();  // ruleKey -> { fp, ops, count, revCount }
  const rejected = new Set();    // ruleKey that ever made API call / write / text change
  const stats = { learned: 0, hits: 0, misses: 0, rejected: 0 };

  const makeKey = (role, pageShape, actKey) => String(role || '') + '\u0000' + String(pageShape || '') + '\u0000' + String(actKey || '');

  function observe({ role, pageShape, actions, calls, wrote, landed, beforePath, beforeHtml, afterHtml }) {
    const actKey = actionKeyOf(actions);
    if (!actKey || !pageShape) return false;
    const k = makeKey(role, pageShape, actKey);
    if (rejected.has(k)) return false;

    const stayed = String(landed || '').split('#')[0] === String(beforePath || '').split('#')[0];
    if (calls > 0 || wrote === true || !stayed) {
      rules.delete(k);
      candidates.delete(k);
      rejected.add(k);
      stats.rejected++;
      return false;
    }

    const ops = computeSafeUiDelta(beforeHtml, afterHtml);
    if (!ops) {
      // Non-attribute-only mutation (e.g. text/element added): permanently mark ineligible
      rules.delete(k);
      candidates.delete(k);
      rejected.add(k);
      stats.rejected++;
      return false;
    }

    const fp = deltaFingerprint(ops);
    const existing = rules.get(k);
    if (existing) {
      // Check if this is the exact reverse toggle (after -> before)!
      const revOps = existing.ops.map((x) => ({ id: x.id, before: x.after, after: x.before }));
      if (deltaFingerprint(revOps) === fp) {
        existing.reversible = true;
        return true;
      }
      if (deltaFingerprint(existing.ops) !== fp) {
        // Non-deterministic behavior: revoke rule!
        rules.delete(k);
        rejected.add(k);
        stats.rejected++;
      }
      return false;
    }

    const cand = candidates.get(k);
    if (cand && cand.fp === fp) {
      cand.count++;
    } else if (cand) {
      // Check if second click toggled back (reversible pair!)
      const revOps = cand.ops.map((x) => ({ id: x.id, before: x.after, after: x.before }));
      if (deltaFingerprint(revOps) === fp) {
        cand.revCount = (cand.revCount || 0) + 1;
      } else {
        candidates.set(k, { fp, ops, count: 1, revCount: 0 });
        return false;
      }
    } else {
      candidates.set(k, { fp, ops, count: 1, revCount: 0 });
    }

    const cur = candidates.get(k);
    if (cur.count >= confirmCount || (cur.count >= 1 && cur.revCount >= 1)) {
      if (rules.size >= maxRules) rules.delete(rules.keys().next().value);
      rules.set(k, { ops: cur.ops, reversible: cur.revCount >= 1, hits: 0, at: Date.now() });
      candidates.delete(k);
      stats.learned++;
      return true;
    }
    return false;
  }

  function tryApply({ role, pageShape, actions, currentHtml }) {
    const actKey = actionKeyOf(actions);
    if (!actKey || !pageShape || typeof currentHtml !== 'string') return null;
    const k = makeKey(role, pageShape, actKey);
    const rule = rules.get(k);
    if (!rule) return null;
    let nextHtml = applySafeUiDelta(currentHtml, rule.ops, false);
    if (nextHtml === null && rule.reversible) {
      nextHtml = applySafeUiDelta(currentHtml, rule.ops, true);
    }
    if (nextHtml === null) {
      stats.misses++;
      return null;
    }
    rule.hits++;
    stats.hits++;
    return { html: nextHtml, reversible: rule.reversible };
  }

  function invalidateRole(role) {
    const pfx = String(role || '') + '\u0000';
    for (const k of [...rules.keys()]) if (k.startsWith(pfx)) rules.delete(k);
    for (const k of [...candidates.keys()]) if (k.startsWith(pfx)) candidates.delete(k);
  }

  function getStats() {
    return {
      rules: rules.size,
      candidates: candidates.size,
      learned: stats.learned,
      hits: stats.hits,
      misses: stats.misses,
      rejected: stats.rejected,
    };
  }

  return { observe, tryApply, invalidateRole, stats: getStats };
}

module.exports = {
  createUiStateCache,
  computeSafeUiDelta,
  applySafeUiDelta,
  actionKeyOf,
};
