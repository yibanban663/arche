'use strict';
// Zero-dependency Prometheus text exposition format (0.0.4) renderer for standalone Edge & multi-site Cluster.

function escLabel(v) {
  return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function fmtLabels(obj) {
  if (!obj) return '';
  const parts = [];
  for (const [k, v] of Object.entries(obj)) parts.push(`${k}="${escLabel(v)}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function renderPrometheusMetrics(siteSnapshots) {
  const list = Array.isArray(siteSnapshots) ? siteSnapshots : [siteSnapshots];
  const lines = [];
  const emitHeader = (name, type, help) => {
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${type}`);
  };
  const emit = (name, val, labels) => {
    lines.push(`${name}${fmtLabels(labels)} ${num(val)}`);
  };

  emitHeader('arche_edge_up', 'gauge', 'Whether the Arche Edge process is healthy and serving.');
  emit('arche_edge_up', 1);

  emitHeader('arche_sessions_active', 'gauge', 'Active authenticated visitor sessions in Edge memory.');
  for (const s of list) emit('arche_sessions_active', s.sessions, { site: s.site || 'default' });

  emitHeader('arche_pages_running', 'gauge', 'Currently in-flight Collector page renders.');
  for (const s of list) emit('arche_pages_running', s.running, { site: s.site || 'default' });

  emitHeader('arche_pages_queued', 'gauge', 'Page renders waiting in the Edge concurrency queue.');
  for (const s of list) emit('arche_pages_queued', s.queued, { site: s.site || 'default' });

  emitHeader('arche_site_max_par', 'gauge', 'Configured concurrency quota (maxPar) for the site.');
  for (const s of list) emit('arche_site_max_par', s.maxPar, { site: s.site || 'default' });

  emitHeader('arche_renders_total', 'counter', 'Total Collector page renders by outcome.');
  for (const s of list) {
    const st = (s.stats && typeof s.stats === 'object') ? s.stats : {};
    const site = s.site || 'default';
    emit('arche_renders_total', st.renderOk, { site, status: 'ok' });
    emit('arche_renders_total', st.renderFail, { site, status: 'fail' });
    emit('arche_renders_total', st.busy, { site, status: 'busy' });
    emit('arche_renders_total', st.denied, { site, status: 'denied' });
  }

  emitHeader('arche_render_duration_ms_sum', 'counter', 'Cumulative Collector render time in milliseconds.');
  emitHeader('arche_render_duration_ms_count', 'counter', 'Total count of completed Collector renders.');
  for (const s of list) {
    const st = (s.stats && typeof s.stats === 'object') ? s.stats : {};
    const site = s.site || 'default';
    emit('arche_render_duration_ms_sum', st.renderMs, { site });
    emit('arche_render_duration_ms_count', st.renders, { site });
  }

  emitHeader('arche_shapes_total', 'gauge', 'Learned shared DOM templates (shapes) currently loaded.');
  emitHeader('arche_shape_fills_total', 'counter', 'Total page requests served directly from learned templates without Chromium.');
  for (const s of list) {
    const site = s.site || 'default';
    const sh = s.shapes && typeof s.shapes === 'object' ? s.shapes : null;
    const shapeCount = sh && sh.shapes ? Object.keys(sh.shapes).length : (Array.isArray(sh) ? sh.length : 0);
    const fillCount = sh && sh.stats ? sh.stats.fill : 0;
    emit('arche_shapes_total', shapeCount, { site });
    emit('arche_shape_fills_total', fillCount, { site });
  }

  emitHeader('arche_redis_connected', 'gauge', '1 if Redis stateless store is enabled and connected, else 0.');
  emitHeader('arche_redis_session_hits_total', 'counter', 'Total sessions hydrated from Redis across Edge nodes.');
  emitHeader('arche_redis_errors_total', 'counter', 'Total Redis store errors.');
  for (const s of list) {
    const site = s.site || 'default';
    const r = (s.redis && typeof s.redis === 'object') ? s.redis : {};
    emit('arche_redis_connected', r.enabled && r.connected ? 1 : 0, { site });
    emit('arche_redis_session_hits_total', r.sessHits, { site });
    emit('arche_redis_errors_total', r.errors, { site });
  }

  const colRows = [];
  for (const s of list) {
    const site = s.site || 'default';
    const cols = Array.isArray(s.collectors) ? s.collectors : [];
    for (const c of cols) colRows.push({ site, c });
  }
  if (colRows.length) {
    emitHeader('arche_collector_healthy', 'gauge', '1 if collector circuit breaker is closed/healthy, 0 if tripped open.');
    emitHeader('arche_collector_inflight', 'gauge', 'In-flight render jobs on this collector.');
    emitHeader('arche_collector_errors_total', 'counter', 'Total collector connection/render errors.');
    emitHeader('arche_collector_trips_total', 'counter', 'Total times circuit breaker tripped open for this collector.');
    for (const { site, c } of colRows) {
      const lbl = { site, collector: c.url || 'unknown' };
      emit('arche_collector_healthy', c.healthy ? 1 : 0, lbl);
      emit('arche_collector_inflight', c.inFlight, lbl);
      emit('arche_collector_errors_total', c.errors, lbl);
      emit('arche_collector_trips_total', c.trips, lbl);
    }
  }

  emitHeader('arche_uistate_hits_total', 'counter', 'Interactive clicks served directly from learned zero-Chromium UI transition cache.');
  emitHeader('arche_uistate_rules', 'gauge', 'Number of verified pure-UI transition rules currently loaded.');
  emitHeader('arche_fast_fills_total', 'counter', 'Template-filled pages served via verified zero-parse5 fast-fill path.');
  emitHeader('arche_dehydrated_restores_total', 'counter', 'Evicted sessions seamlessly rehydrated from Tier-3 checkpoints.');
  for (const s of list) {
    const site = s.site || 'default';
    const st = (s.stats && typeof s.stats === 'object') ? s.stats : {};
    const ui = (s.uistate && typeof s.uistate === 'object') ? s.uistate : {};
    emit('arche_uistate_hits_total', ui.hits, { site });
    emit('arche_uistate_rules', ui.rules, { site });
    emit('arche_fast_fills_total', st.fastFills, { site });
    emit('arche_dehydrated_restores_total', st.dehydratedRestores, { site });
  }

  return lines.join('\n') + '\n';
}

module.exports = { renderPrometheusMetrics, escLabel };
