'use strict';
// Arche 3.3 Anti-DoS & Wake-Storm Guard
//   1. HMAC-SHA256 signed split_sid cookies (prevents forged sid rotation to bypass MAX_HOT_PER_USER)
//   2. Short-lived HMAC-signed ws_ticket (bound to sid + siteId + clientIp + exp)
//   3. Dual-layer Cold-Wake Token Bucket (per-sid + per-IP) -> blocks 50-tab Wake-Storm at 0 CPU / 0 Chrome launches
//      and signals Xuying proxy via X-RBI-Challenge-Required: wake_storm to revoke dd_clearance & escalate PoW/captcha!
//   4. Smart Dual-Pool Admission Helper (80% reserved for authenticated/trusted users, per-IP anon cap)

const crypto = require('node:crypto');

class TokenBucket {
  constructor(capacity, refillPerMin) {
    this.capacity = Math.max(1, Number(capacity) || 4);
    this.refillPerMs = Math.max(0.00001, (Number(refillPerMin) || 6) / 60000);
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
    this.lastTouch = this.lastRefill;
  }

  take(cost = 1, now = Date.now()) {
    const elapsed = Math.max(0, now - this.lastRefill);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
      this.lastRefill = now;
    }
    this.lastTouch = now;
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return { ok: true, remaining: Math.floor(this.tokens), retryAfterSec: 0 };
    }
    const deficit = cost - this.tokens;
    const retryAfterSec = Math.max(1, Math.ceil((deficit / this.refillPerMs) / 1000));
    return { ok: false, remaining: 0, retryAfterSec };
  }
}

function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return 'unknown';
  if (ip.includes(',')) ip = ip.split(',')[0].trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1') ip = '127.0.0.1';
  return ip || 'unknown';
}

function createDosGuard(opts = {}) {
  const secret = String(opts.secret || crypto.randomBytes(32).toString('hex'));
  const trustProxyHeaders = opts.trustProxyHeaders !== false;
  const wsStrictAuth = opts.wsStrictAuth !== false; // default TRUE: raw unauthenticated WS -> 403!
  const wsTicketTtlSec = Math.max(30, Number(opts.wsTicketTtlSec || 300));
  const wakeBurstSid = Math.max(1, Number(opts.wakeBurstSid || 4));
  const wakePerMinSid = Math.max(1, Number(opts.wakePerMinSid || 6));
  const wakeBurstIp = Math.max(2, Number(opts.wakeBurstIp || 16));
  const wakePerMinIp = Math.max(2, Number(opts.wakePerMinIp || 30));
  const coldWindowMs = Math.max(10000, Number(opts.coldWindowMs || 600000));
  const authPoolReserveRatio = Math.min(0.95, Math.max(0.5, Number(opts.authPoolReserveRatio || 0.80)));
  const maxAnonHotPerIp = Math.max(1, Number(opts.maxAnonHotPerIp || 8));

  const sidBuckets = new Map(); // sid -> TokenBucket
  const ipBuckets = new Map();  // ip -> TokenBucket
  const coldSids = new Map();   // sid -> lastColdEvictionMs

  const stats = {
    wsRejectedUnauth: 0,
    wsRejectedBadTicket: 0,
    wakeStormBlockedSid: 0,
    wakeStormBlockedIp: 0,
    anonPoolEvictions: 0,
    anonPoolRejected: 0,
    anonIpCapRejected: 0,
  };

  function hmacHex(purpose, payload, len = 16) {
    return crypto.createHmac('sha256', secret).update(purpose + ':' + payload).digest('hex').slice(0, len);
  }

  function safeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    } catch (e) {
      return false;
    }
  }

  function extractClientIp(req) {
    if (trustProxyHeaders && req && req.headers) {
      const rbiIp = req.headers['x-rbi-client-ip'];
      if (rbiIp) return normalizeIp(rbiIp);
      const xff = req.headers['x-forwarded-for'];
      if (xff) return normalizeIp(xff);
      const xri = req.headers['x-real-ip'];
      if (xri) return normalizeIp(xri);
    }
    return normalizeIp(req && req.socket && req.socket.remoteAddress);
  }

  // Signed split_sid cookie: "<32hex>.<16hex>"
  function mintSignedSid() {
    const raw = crypto.randomBytes(16).toString('hex');
    return { sid: raw, cookieValue: `${raw}.${hmacHex('sid', raw, 16)}` };
  }

  function signExistingSid(rawSid) {
    const clean = String(rawSid || '').trim();
    if (!/^[a-f0-9]{24,64}$/i.test(clean)) return '';
    return `${clean}.${hmacHex('sid', clean, 16)}`;
  }

  function parseSignedSidCookie(cookieHdr) {
    const m = /(?:^|;\s*)split_sid=([a-f0-9]{24,64})(?:\.([a-f0-9]{16}))?/i.exec(String(cookieHdr || ''));
    if (!m) return { sid: '', signed: false, raw: '' };
    const rawSid = m[1];
    const sig = m[2] || '';
    if (!sig) return { sid: rawSid, signed: false, raw: rawSid };
    const expected = hmacHex('sid', rawSid, 16);
    if (safeEqualHex(sig.toLowerCase(), expected)) {
      return { sid: rawSid, signed: true, raw: `${rawSid}.${sig}` };
    }
    return { sid: '', signed: false, raw: '', tampered: true };
  }

  // Short-lived WS admission ticket: "<b64url(json)>.<16hex>"
  function mintWsTicket(sid, siteId, clientIp) {
    const exp = Math.floor(Date.now() / 1000) + wsTicketTtlSec;
    const payload = Buffer.from(JSON.stringify({
      s: String(sid || ''),
      st: String(siteId || 'default'),
      ip: normalizeIp(clientIp),
      e: exp,
    }), 'utf8').toString('base64url');
    const sig = hmacHex('ws', payload, 16);
    return `${payload}.${sig}`;
  }

  function verifyWsTicket(token, expectedSiteId, clientIp) {
    const raw = String(token || '').trim();
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'malformed' };
    const payload = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    const expected = hmacHex('ws', payload, 16);
    if (!safeEqualHex(sig.toLowerCase(), expected)) return { ok: false, reason: 'bad_sig' };
    let data;
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch (e) {
      return { ok: false, reason: 'bad_json' };
    }
    if (!data || !data.s || !data.e) return { ok: false, reason: 'missing_fields' };
    if (Number(data.e) < Math.floor(Date.now() / 1000)) return { ok: false, reason: 'expired' };
    if (expectedSiteId && data.st && data.st !== expectedSiteId) return { ok: false, reason: 'site_mismatch' };
    const normIp = normalizeIp(clientIp);
    if (data.ip && data.ip !== 'unknown' && normIp !== 'unknown' && data.ip !== normIp) {
      return { ok: false, reason: 'ip_mismatch' };
    }
    return { ok: true, sid: String(data.s) };
  }

  // Authorize a /rbi/ws WebSocket upgrade:
  //   - In strict mode (default): MUST present EITHER a valid HMAC-signed split_sid cookie OR a valid ws_ticket!
  //   - Prevents raw ws://target/rbi/ws bypass of Xuying PoW/captcha AND blocks forged split_sid rotation!
  function authorizeWsUpgrade(req, urlObj, siteId) {
    const clientIp = extractClientIp(req);
    const cookieRes = parseSignedSidCookie(req && req.headers ? req.headers.cookie : '');
    const ticketParam = urlObj ? urlObj.searchParams.get('t') : '';

    if (cookieRes.tampered) {
      stats.wsRejectedUnauth++;
      return { ok: false, status: 403, reason: 'tampered_sid', clientIp };
    }
    if (cookieRes.signed && cookieRes.sid) {
      return { ok: true, sid: cookieRes.sid, via: 'signed_cookie', clientIp };
    }
    if (ticketParam) {
      const vt = verifyWsTicket(ticketParam, siteId, clientIp);
      if (vt.ok) {
        return { ok: true, sid: vt.sid, via: 'ws_ticket', clientIp };
      }
      stats.wsRejectedBadTicket++;
      return { ok: false, status: 403, reason: 'invalid_ticket_' + vt.reason, clientIp };
    }
    if (!wsStrictAuth) {
      const fallbackSid = cookieRes.sid || crypto.randomBytes(16).toString('hex');
      return { ok: true, sid: fallbackSid, via: 'legacy_open', clientIp };
    }
    stats.wsRejectedUnauth++;
    return { ok: false, status: 403, reason: 'ws_unauth', clientIp };
  }

  function markColdEviction(sid) {
    if (!sid) return;
    coldSids.set(sid, Date.now());
  }

  function hasRecentColdEviction(sid) {
    if (!sid) return false;
    const at = coldSids.get(sid);
    if (!at) return false;
    if (Date.now() - at > coldWindowMs) {
      coldSids.delete(sid);
      return false;
    }
    return true;
  }

  function consumeColdWake(sid, clientIp) {
    const now = Date.now();
    const sKey = String(sid || 'anon');
    const ipKey = normalizeIp(clientIp);

    let sb = sidBuckets.get(sKey);
    if (!sb) {
      sb = new TokenBucket(wakeBurstSid, wakePerMinSid);
      sidBuckets.set(sKey, sb);
    }
    const sr = sb.take(1, now);
    if (!sr.ok) {
      stats.wakeStormBlockedSid++;
      return { ok: false, scope: 'sid', retryAfterSec: sr.retryAfterSec, reason: 'wake_storm' };
    }

    let ib = ipBuckets.get(ipKey);
    if (!ib) {
      ib = new TokenBucket(wakeBurstIp, wakePerMinIp);
      ipBuckets.set(ipKey, ib);
    }
    const ir = ib.take(1, now);
    if (!ir.ok) {
      stats.wakeStormBlockedIp++;
      return { ok: false, scope: 'ip', retryAfterSec: ir.retryAfterSec, reason: 'wake_storm_ip' };
    }
    return { ok: true, remainingSid: sr.remaining, remainingIp: ir.remaining };
  }

  function prune() {
    const now = Date.now();
    for (const [k, b] of sidBuckets.entries()) {
      if (now - b.lastTouch > 600000) sidBuckets.delete(k);
    }
    for (const [k, b] of ipBuckets.entries()) {
      if (now - b.lastTouch > 600000) ipBuckets.delete(k);
    }
    for (const [k, at] of coldSids.entries()) {
      if (now - at > coldWindowMs) coldSids.delete(k);
    }
  }

  return {
    wsStrictAuth,
    authPoolReserveRatio,
    maxAnonHotPerIp,
    wakeBurstSid,
    wakePerMinSid,
    wakeBurstIp,
    wakePerMinIp,
    extractClientIp,
    mintSignedSid,
    signExistingSid,
    parseSignedSidCookie,
    mintWsTicket,
    verifyWsTicket,
    authorizeWsUpgrade,
    markColdEviction,
    hasRecentColdEviction,
    consumeColdWake,
    prune,
    recordAnonEviction: () => { stats.anonPoolEvictions++; },
    recordAnonRejected: () => { stats.anonPoolRejected++; },
    recordAnonIpCap: () => { stats.anonIpCapRejected++; },
    stats: () => Object.assign({}, stats, {
      wsStrictAuth,
      trackedSidBuckets: sidBuckets.size,
      trackedIpBuckets: ipBuckets.size,
      recentColdSids: coldSids.size,
    }),
  };
}

module.exports = { createDosGuard, TokenBucket, normalizeIp };
