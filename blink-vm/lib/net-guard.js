'use strict';
// Shared Network Safety & Connection Pool Helpers for Arche 3.3
//   1. Shared keep-alive HTTP/HTTPS agents to avoid ephemeral port exhaustion under 1,000+ concurrent tabs.
//   2. Comprehensive SSRF host filter for cross-origin / external fetches (blocks loopback, RFC1918,
//      link-local, CGNAT, IPv6 private/mapped ranges unless SPLIT_ALLOW_PRIVATE_EXTERNAL=1).
//   3. Bounded LRU map insertion helper (prevents unbounded growth and permanent cache-freeze).

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const ALLOW_PRIVATE_EXTERNAL = process.env.SPLIT_ALLOW_PRIVATE_EXTERNAL === '1';
const MAX_UPSTREAM_BODY_BYTES = Math.max(1024 * 1024, Number(process.env.SPLIT_MAX_UPSTREAM_BYTES || 25 * 1024 * 1024));

const sharedHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });
const sharedHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;           // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true;           // RFC1918 192.168.0.0/16
  if (a >= 224) return true;                         // Multicast / reserved
  return false;
}

function isBlockedExternalHost(rawHostname) {
  if (ALLOW_PRIVATE_EXTERNAL) return false;
  let host = String(rawHostname || '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // Reject ambiguous numeric/octal/hex single-integer IPv4 forms (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateIpv4(host);
  if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) {
      return true; // ULA fc00::/7 or link-local fe80::/10
    }
    const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
    if (host.startsWith('::ffff:')) return true; // hex form of IPv4-mapped IPv6
  }
  return false;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function isCacheableStaticResponse(headers, bodyLen, maxBodyBytes = 4 * 1024 * 1024) {
  if (bodyLen <= 0 || bodyLen > maxBodyBytes) return false;
  if (!headers) return true;
  if (headers['set-cookie']) return false;
  const cc = String(headers['cache-control'] || '').toLowerCase();
  if (cc.includes('private') || cc.includes('no-store')) return false;
  return true;
}

module.exports = {
  sharedHttpAgent,
  sharedHttpsAgent,
  MAX_UPSTREAM_BODY_BYTES,
  isBlockedExternalHost,
  lruSet,
  isCacheableStaticResponse,
};
