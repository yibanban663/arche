'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCollectorPool } = require('../../edge/lib/pool');
const { renderPrometheusMetrics } = require('../../edge/lib/metrics');

test('collectorPool maintains sid sticky affinity, trips circuit breaker on failures, skips dead node in 0ms, and auto-recovers after cooldown', () => {
  let clock = 10000;
  const urls = ['ws://c1:18136/ws', 'ws://c2:18136/ws', 'ws://c3:18136/ws'];
  const pool = createCollectorPool(urls, { failThreshold: 2, baseCooldownMs: 5000, maxCooldownMs: 20000, now: () => clock });

  const first = pool.pick('sid-alpha', 0);
  assert.equal(pool.pick('sid-alpha', 0), first, 'same sid sticks to same healthy collector');

  pool.onStart(first); pool.onError(first, true);
  assert.equal(pool.pick('sid-alpha', 0), first, 'still healthy before threshold');
  pool.onStart(first); pool.onError(first, true);

  const st1 = pool.stats().find((x) => x.url === first);
  assert.equal(st1.healthy, false);
  assert.equal(st1.state, 'open');
  assert.equal(st1.trips, 1);
  assert.equal(st1.openRemainingMs, 5000);

  const rerouted = pool.pick('sid-alpha', 0);
  assert.notEqual(rerouted, first, 'tripped collector must be skipped on attempt=0');

  clock += 5001;
  assert.equal(pool.pick('sid-alpha', 0), first, 'half-open probe allowed after cooldown');
  pool.onStart(first); pool.onSuccess(first);
  const st2 = pool.stats().find((x) => x.url === first);
  assert.equal(st2.healthy, true);
  assert.equal(st2.completed, 1);
});

test('renderPrometheusMetrics formats valid Prometheus 0.0.4 exposition across multiple sites & collectors', () => {
  const out = renderPrometheusMetrics([
    {
      site: 'erp',
      sessions: 12,
      running: 3,
      queued: 1,
      maxPar: 10,
      stats: { renderOk: 100, renderFail: 2, busy: 1, denied: 4, renderMs: 9500, renders: 102 },
      shapes: { shapes: { 'a': {}, 'b': {} }, stats: { fill: 88 } },
      redis: { enabled: true, connected: true, sessHits: 17, errors: 0 },
      collectors: [{ url: 'ws://c1:18136/ws', healthy: true, inFlight: 2, errors: 0, trips: 0 }],
    },
    {
      site: 'oa',
      sessions: 5,
      running: 1,
      queued: 0,
      maxPar: 6,
      stats: { renderOk: 40, renderFail: 0, busy: 0, denied: 0, renderMs: 3200, renders: 40 },
      shapes: null,
      redis: { enabled: false },
      collectors: [{ url: 'ws://c2:18136/ws', healthy: false, inFlight: 0, errors: 3, trips: 1 }],
    },
  ]);
  assert.ok(out.includes('# TYPE arche_edge_up gauge\narche_edge_up 1'));
  assert.ok(out.includes('arche_sessions_active{site="erp"} 12'));
  assert.ok(out.includes('arche_site_max_par{site="oa"} 6'));
  assert.ok(out.includes('arche_shape_fills_total{site="erp"} 88'));
  assert.ok(out.includes('arche_redis_connected{site="erp"} 1'));
  assert.ok(out.includes('arche_redis_connected{site="oa"} 0'));
  assert.ok(out.includes('arche_collector_healthy{site="oa",collector="ws://c2:18136/ws"} 0'));
  assert.ok(out.includes('arche_collector_trips_total{site="oa",collector="ws://c2:18136/ws"} 1'));
});
