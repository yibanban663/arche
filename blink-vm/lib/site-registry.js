'use strict';
// Arche 3.3 Multi-Site Dynamic Registry (100% compatible with Xuying DynamicDefend rbi_arche_sites.go!)
//   Supports:
//     1. POST /rbi/admin/sites  (X-Admin-Secret auth, body: { id, hosts, origin, uxMode, serverName, insecure })
//     2. GET  /rbi/admin/sites  & DELETE /rbi/admin/sites/:id
//     3. Per-request trusted proxy headers from Xuying newRbiArcheProxy:
//          X-RBI-Site, X-RBI-Origin, X-RBI-Host, X-RBI-Upstream, X-RBI-Server-Name, X-RBI-Upstream-Insecure
//     4. Standalone single-site fallback via SPLIT_ORIGIN (zero breaking changes!)

function normalizeHostKey(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('://')) {
    try { s = new URL(s).host.toLowerCase(); } catch (e) {}
  }
  s = s.replace(/\/.*$/, '');
  return s;
}

function hostWithoutDefaultPort(h) {
  return String(h || '').replace(/:(?:80|443)$/, '');
}

function parseUpstream(raw, protocol) {
  const s = String(raw || '').trim();
  if (!s) return { upstream: '', upstreamHost: '', upstreamPort: 0 };
  try {
    const withScheme = /^https?:\/\//i.test(s) ? s : `${protocol === 'https:' ? 'https' : 'http'}://${s}`;
    const u = new URL(withScheme);
    return {
      upstream: s,
      upstreamHost: u.hostname,
      upstreamPort: Number(u.port) || (protocol === 'https:' ? 443 : 80),
    };
  } catch (e) {
    return { upstream: '', upstreamHost: '', upstreamPort: 0 };
  }
}

function createSiteRegistry(opts) {
  const o = opts || {};
  const defaultOriginRaw = String(o.defaultOrigin || '').replace(/\/+$/, '');
  const trustProxyHeaders = o.trustProxyHeaders !== false;
  const authValidator = typeof o.authValidator === 'function' ? o.authValidator : null;
  const strictMultiSite = Boolean(o.strictMultiSite);
  const byId = new Map();
  const byHost = new Map();

  let defaultSite = null;
  if (defaultOriginRaw) {
    try {
      const u = new URL(defaultOriginRaw);
      defaultSite = {
        id: 'default',
        hosts: [],
        origin: u.origin,
        originUrl: u,
        serverName: '',
        insecure: false,
        uxMode: 'universal',
        updatedAt: Date.now(),
      };
    } catch (e) {}
  }

  function registerSite(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('invalid site spec');
    const rawOrigin = String(spec.origin || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(rawOrigin)) throw new Error('origin must start with http:// or https://');
    let u;
    try { u = new URL(rawOrigin); } catch (e) { throw new Error('invalid origin url'); }
    const id = normalizeHostKey(spec.id || (Array.isArray(spec.hosts) && spec.hosts[0]) || u.host);
    if (!id) throw new Error('missing site id');
    const hostList = Array.isArray(spec.hosts) && spec.hosts.length ? spec.hosts : [id];
    const normHosts = [...new Set(hostList.map(normalizeHostKey).filter(Boolean))];
    if (!normHosts.includes(id)) normHosts.unshift(id);

    // Clean stale host mappings if re-registering an existing site id
    const prev = byId.get(id);
    if (prev) {
      for (const h of prev.hosts) {
        if (byHost.get(h) === prev) byHost.delete(h);
        const np = hostWithoutDefaultPort(h);
        if (byHost.get(np) === prev) byHost.delete(np);
      }
    }

    const up = parseUpstream(spec.upstream, u.protocol);
    const rec = {
      id,
      hosts: normHosts,
      origin: u.origin,
      originUrl: u,
      upstream: up.upstream,
      upstreamHost: up.upstreamHost,
      upstreamPort: up.upstreamPort,
      serverName: String(spec.serverName || '').trim(),
      insecure: Boolean(spec.insecure),
      uxMode: String(spec.uxMode || 'universal'),
      l0LazyPublic: Boolean(spec.l0LazyPublic),
      updatedAt: Date.now(),
    };
    byId.set(id, rec);
    for (const h of normHosts) {
      byHost.set(h, rec);
      const np = hostWithoutDefaultPort(h);
      if (np && !byHost.has(np)) byHost.set(np, rec);
    }
    return rec;
  }

  function removeSite(idRaw) {
    const id = normalizeHostKey(idRaw);
    const prev = byId.get(id);
    if (!prev) return false;
    byId.delete(id);
    for (const h of prev.hosts) {
      if (byHost.get(h) === prev) byHost.delete(h);
      const np = hostWithoutDefaultPort(h);
      if (byHost.get(np) === prev) byHost.delete(np);
    }
    return true;
  }

  function listSites() {
    return [...byId.values()].map((s) => ({
      id: s.id,
      hosts: s.hosts,
      origin: s.origin,
      serverName: s.serverName,
      insecure: s.insecure,
      uxMode: s.uxMode,
      l0LazyPublic: Boolean(s.l0LazyPublic),
      updatedAt: s.updatedAt,
    }));
  }

  // Resolve target site for an incoming HTTP or WebSocket upgrade request.
  // Returns { id, origin, originUrl, serverName, insecure } or null (caller should answer 421).
  function resolveForRequest(req) {
    const hdrs = (req && req.headers) || {};
    const allowProxyHdrs = trustProxyHeaders && (!authValidator || authValidator(req));
    const rbiSite = allowProxyHdrs ? normalizeHostKey(hdrs['x-rbi-site']) : '';
    const rbiOrigin = allowProxyHdrs ? String(hdrs['x-rbi-origin'] || '').trim().replace(/\/+$/, '') : '';
    const rbiUpstream = allowProxyHdrs ? String(hdrs['x-rbi-upstream'] || '').trim() : '';
    const rbiServerName = allowProxyHdrs ? String(hdrs['x-rbi-server-name'] || '').trim() : '';
    const rbiInsecure = allowProxyHdrs && String(hdrs['x-rbi-upstream-insecure'] || '').trim() === '1';
    const hostKey = normalizeHostKey((allowProxyHdrs && hdrs['x-rbi-host']) || hdrs.host);

    // 1. If trusted X-RBI-Origin header is supplied by Xuying proxy, honor it AND pin TCP dialing to X-RBI-Upstream
    //    so public domains pointing at WAF never loop back into WAF (supports 48+ vhosts on 1 internal IP)!
    if (rbiOrigin && /^https?:\/\//i.test(rbiOrigin)) {
      try {
        const u = new URL(rbiOrigin);
        const siteId = rbiSite || hostKey || u.host.toLowerCase();
        const existing = byId.get(siteId) || byHost.get(hostKey);
        const up = parseUpstream(rbiUpstream || (existing ? existing.upstream : ''), u.protocol);
        if (existing && existing.origin === u.origin && !rbiUpstream && !rbiServerName && !rbiInsecure) {
          return existing;
        }
        return {
          id: siteId,
          hosts: hostKey ? [hostKey] : [siteId],
          origin: u.origin,
          originUrl: u,
          upstream: up.upstream,
          upstreamHost: up.upstreamHost,
          upstreamPort: up.upstreamPort,
          serverName: rbiServerName || (existing ? existing.serverName : ''),
          insecure: rbiInsecure || (existing ? existing.insecure : false),
          uxMode: existing ? existing.uxMode : 'universal',
        };
      } catch (e) {}
    }

    // 2. Lookup by X-RBI-Site or Host in dynamic registry (populated by POST /rbi/admin/sites)
    if (rbiSite && byId.has(rbiSite)) return byId.get(rbiSite);
    if (hostKey) {
      if (byHost.has(hostKey)) return byHost.get(hostKey);
      const np = hostWithoutDefaultPort(hostKey);
      if (np && byHost.has(np)) return byHost.get(np);
    }

    // 3. In strict multi-site mode, return null -> server responds 421 so Xuying re-registers the site!
    if (strictMultiSite) return null;
    return defaultSite;
  }

  return {
    registerSite,
    removeSite,
    listSites,
    resolveForRequest,
    defaultSite,
    size: () => byId.size,
  };
}

module.exports = { createSiteRegistry, normalizeHostKey };
