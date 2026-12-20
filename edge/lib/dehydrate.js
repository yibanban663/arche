'use strict';
// Tier-3 Stateless Interactive Session Dehydration & Rehydration (v0.98.0):
//   Shrinks an ~85MB idle Chromium tab down to a <4KB JSON checkpoint (scroll position +
//   non-sensitive form inputs) stored in Edge / AES-256-GCM Redis session.
//   Strictly excludes passwords, hidden fields, and secret-like inputs.

const SENSITIVE_NAME_RE = /pass|pwd|secret|token|otp|cvv|cvc|card|ssn|pin|auth|key/i;
const MAX_INPUTS = 40;
const MAX_VAL_LEN = 1024;
const MAX_BYTES = 8192;

function sanitizeCheckpoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const p = typeof raw.path === 'string' ? raw.path.trim() : '';
  if (!p || !p.startsWith('/') || p.startsWith('//') || p.includes('://') || p.includes('\\') || p.length > 512) return null;

  const sc = raw.scroll && typeof raw.scroll === 'object' ? raw.scroll : {};
  const scroll = {
    x: Number.isFinite(Number(sc.x)) && Number(sc.x) >= 0 ? Math.min(100000, Math.round(Number(sc.x))) : 0,
    y: Number.isFinite(Number(sc.y)) && Number(sc.y) >= 0 ? Math.min(500000, Math.round(Number(sc.y))) : 0,
  };

  const inputs = [];
  if (Array.isArray(raw.inputs)) {
    for (let i = 0; i < raw.inputs.length && inputs.length < MAX_INPUTS; i++) {
      const it = raw.inputs[i];
      if (!it || typeof it !== 'object') continue;
      const tag = String(it.tag || '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') continue;
      const type = String(it.type || 'text').toLowerCase();
      if (type === 'password' || type === 'hidden' || type === 'file') continue;
      const id = typeof it.id === 'string' ? it.id.slice(0, 120) : '';
      const name = typeof it.name === 'string' ? it.name.slice(0, 120) : '';
      if (!id && !name) continue;
      if (SENSITIVE_NAME_RE.test(id) || SENSITIVE_NAME_RE.test(name)) continue;

      const rec = { tag, type };
      if (id) rec.id = id;
      if (name) rec.name = name;
      if (type === 'checkbox' || type === 'radio') {
        rec.checked = it.checked === true;
        if (typeof it.value === 'string' && it.value) rec.value = it.value.slice(0, 120);
      } else if (tag === 'SELECT') {
        if (typeof it.value === 'string') rec.value = it.value.slice(0, MAX_VAL_LEN);
      } else {
        if (typeof it.value === 'string') rec.value = it.value.slice(0, MAX_VAL_LEN);
      }
      inputs.push(rec);
    }
  }

  const out = { path: p, scroll, inputs, at: Number(raw.at) || Date.now() };
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_BYTES) {
    out.inputs = out.inputs.slice(0, 10);
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_BYTES) out.inputs = [];
  }
  return out;
}

module.exports = { sanitizeCheckpoint, SENSITIVE_NAME_RE };
