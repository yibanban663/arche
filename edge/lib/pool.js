'use strict';
// Collector sticky routing + active circuit breaker pool:
// - Sticky FNV-1a routing by sid across healthy collectors (preserves hot-keep page affinity)
// - Automatic circuit breaker skips dead/unreachable collectors in 0ms with exponential cooldown
// - Half-open probe recovery when cooldown elapses; per-collector metrics for /rbi/admin/state & /metrics

function fnv1a(str) {
  let h = 2166136261;
  const s = String(str || 'anon');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function createCollectorPool(urls, opts) {
  const o = opts || {};
  const list = Array.isArray(urls) ? urls.map((u) => String(u || '').trim()).filter(Boolean) : [];
  const failThreshold = Math.max(1, Number(o.failThreshold) || 2);
  const baseCooldownMs = Math.max(200, Number(o.baseCooldownMs) || 5000);
  const maxCooldownMs = Math.max(baseCooldownMs, Number(o.maxCooldownMs) || 30000);
  const now = typeof o.now === 'function' ? o.now : Date.now;

  const nodes = list.map((url) => ({
    url,
    failures: 0,
    openUntil: 0,
    cooldownMs: baseCooldownMs,
    trips: 0,
    inFlight: 0,
    completed: 0,
    errors: 0,
    lastErrorAt: 0,
  }));
  const byUrl = new Map(nodes.map((n) => [n.url, n]));

  function isHealthy(n, t) {
    return t >= n.openUntil;
  }

  function pick(sid, attempt) {
    if (!nodes.length) return '';
    if (nodes.length === 1) return nodes[0].url;
    const t = now();
    const start = fnv1a(sid) % nodes.length;
    const ordered = [];
    for (let i = 0; i < nodes.length; i++) ordered.push(nodes[(start + i) % nodes.length]);
    const healthy = ordered.filter((n) => isHealthy(n, t));
    const idx = Math.max(0, Number(attempt) || 0);
    if (healthy.length) return healthy[idx % healthy.length].url;
    // All collectors currently open: fall back to the one closest to recovery so cluster never deadlocks
    const fallback = ordered.slice().sort((a, b) => a.openUntil - b.openUntil);
    return fallback[idx % fallback.length].url;
  }

  function onStart(url) {
    const n = byUrl.get(url);
    if (n) n.inFlight++;
  }

  function onSuccess(url) {
    const n = byUrl.get(url);
    if (!n) return;
    if (n.inFlight > 0) n.inFlight--;
    n.completed++;
    n.failures = 0;
    n.openUntil = 0;
    n.cooldownMs = baseCooldownMs;
  }

  function onError(url, countFailure) {
    const n = byUrl.get(url);
    if (!n) return;
    if (n.inFlight > 0) n.inFlight--;
    n.errors++;
    n.lastErrorAt = now();
    if (countFailure === false) return;
    n.failures++;
    if (n.failures >= failThreshold) {
      n.openUntil = n.lastErrorAt + n.cooldownMs;
      n.trips++;
      n.cooldownMs = Math.min(maxCooldownMs, n.cooldownMs * 2);
      n.failures = 0;
    }
  }

  function stats() {
    const t = now();
    return nodes.map((n) => {
      const ok = isHealthy(n, t);
      return {
        url: n.url,
        healthy: ok,
        state: ok ? 'closed' : 'open',
        inFlight: n.inFlight,
        completed: n.completed,
        errors: n.errors,
        trips: n.trips,
        openRemainingMs: ok ? 0 : Math.max(0, n.openUntil - t),
      };
    });
  }

  return { urls: list.slice(), pick, onStart, onSuccess, onError, stats };
}

module.exports = { createCollectorPool, fnv1a };
