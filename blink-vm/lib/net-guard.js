'use strict';
// Shared Network Safety, DNS-Pinned SSRF Guard, Bounded Async Decompression & Signed Asset Helpers for Arche 3.4.4
//   1. Shared keep-alive HTTP/HTTPS agents to avoid ephemeral port exhaustion under 1,000+ concurrent tabs.
//   2. Comprehensive SSRF guard:
//        - Blocks loopback, RFC1918, link-local, CGNAT, IPv6 private/mapped/ULA/NAT64 ranges
//        - Blocks single-label internal/Docker hostnames (e.g. redis, elasticsearch, manage-backend)
//        - DNS-pinned safeExternalLookup() validates resolved IP BEFORE TCP connect -> eliminates DNS Rebinding!
//   3. Streaming bounded async decompression (decompressBounded) -> eliminates Gzip/Brotli Zip-Bomb OOM & event-loop stalls.
//   4. HMAC-SHA256 signed external asset tokens (/rbi/x/<b64url>.<sig>) -> eliminates unauthenticated open proxy abuse.
//   5. Strict SVG active-content filter (isSafeSvgContent) -> eliminates SVG script/event-handler XSS.
//   6. Bounded LRU map insertion helper.

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const dns = require('node:dns');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const ALLOW_PRIVATE_EXTERNAL = process.env.SPLIT_ALLOW_PRIVATE_EXTERNAL === '1';
const MAX_UPSTREAM_BODY_BYTES = Math.max(1024 * 1024, Number(process.env.SPLIT_MAX_UPSTREAM_BYTES || 25 * 1024 * 1024));
const MAX_ASSET_DECOMPRESSED_BYTES = Math.max(1024 * 1024, Number(process.env.SPLIT_MAX_ASSET_BYTES || 15 * 1024 * 1024));

const sharedHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });
const sharedHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 256, keepAliveMsecs: 15000 });

function isPrivateIpv4(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true;           // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;  // RFC1918 172.16.0.0/12 (Docker bridge default!)
  if (a === 192 && b === 0 && c === 0) return true;  // IETF protocol assignments
  if (a === 192 && b === 168) return true;           // RFC1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark 198.18.0.0/15
  if (a >= 224) return true;                         // Multicast / reserved
  return false;
}

function isPrivateIpv6(rawIp) {
  let host = String(rawIp || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host || host === '::' || host === '::1') return true;
  if (/^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(host)) return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // ULA fc00::/7
  if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true; // Link-local fe80::/10
  if (host.startsWith('ff')) return true; // Multicast ff00::/8
  if (host.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix
  if (host.startsWith('100::')) return true; // Discard prefix
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
  if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
  if (host.startsWith('::ffff:')) return true; // Hex form of IPv4-mapped IPv6
  if (host.startsWith('::') && /\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const m = /(\d+\.\d+\.\d+\.\d+)$/.exec(host);
    if (m) return isPrivateIpv4(m[1]);
  }
  return false;
}

function isBlockedIp(rawIp) {
  if (ALLOW_PRIVATE_EXTERNAL) return false;
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver === 6) return isPrivateIpv6(ip);
  return true;
}

function isBlockedExternalHost(rawHostname) {
  if (ALLOW_PRIVATE_EXTERNAL) return false;
  let host = String(rawHostname || '').trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  // Strip trailing DNS root dot (e.g. "localhost." or "redis.")
  host = host.replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.localdomain')
    || host.endsWith('.lan')
    || host.endsWith('.home.arpa')
  ) {
    return true;
  }
  // Reject ambiguous numeric/octal/hex IPv4 encodings (e.g. 2130706433, 0x7f000001, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true;
  if (/^0\d+\./.test(host) || /\.0x[0-9a-f]+/i.test(host)) return true;
  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateIpv4(host);
  if (ipVer === 6) return isPrivateIpv6(host);
  // Reject ALL single-label internal / Docker service hostnames (e.g. "redis", "elasticsearch", "manage-backend")
  if (!host.includes('.')) return true;
  return false;
}

// DNS-pinned safe lookup for Node http.request / https.request / ws:
// Resolves hostname once, verifies EVERY resolved IP against isBlockedIp(), and hands the validated IP
// directly to net.connect -> structurally eliminates DNS Rebinding and internal hostname SSRF!
function safeExternalLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof options === 'function') {
    cb = options;
    opts = {};
  }
  const wantAll = Boolean(opts && opts.all);
  if (ALLOW_PRIVATE_EXTERNAL) {
    return dns.lookup(hostname, opts || {}, cb);
  }
  if (isBlockedExternalHost(hostname)) {
    const err = new Error('SSRF blocked private/internal host: ' + hostname);
    err.code = 'ERR_SSRF_BLOCKED_HOST';
    return process.nextTick(() => cb(err));
  }
  const lookupOpts = { all: true, verbatim: true };
  if (opts && (opts.family === 4 || opts.family === 6)) lookupOpts.family = opts.family;
  dns.lookup(hostname, lookupOpts, (err, addresses) => {
    if (err) return cb(err);
    const list = Array.isArray(addresses) ? addresses : [];
    if (!list.length) {
      const noAddr = new Error('DNS returned no addresses for ' + hostname);
      noAddr.code = 'ENOTFOUND';
      return cb(noAddr);
    }
    for (const entry of list) {
      if (!entry || isBlockedIp(entry.address)) {
        const blk = new Error('SSRF blocked resolved private IP for ' + hostname);
        blk.code = 'ERR_SSRF_BLOCKED_IP';
        return cb(blk);
      }
    }
    if (wantAll) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

// Streaming bounded async decompression: prevents Gzip/Brotli/Deflate Zip-Bomb OOM & event-loop freeze!
function decompressBounded(rawBuf, contentEncoding, maxOutBytes = MAX_UPSTREAM_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const ce = String(contentEncoding || '').trim().toLowerCase();
    if (!ce || ce === 'identity' || !rawBuf || !rawBuf.length) {
      return resolve(rawBuf || Buffer.alloc(0));
    }
    let stream = null;
    if (ce.includes('gzip')) stream = zlib.createGunzip();
    else if (ce.includes('br')) stream = zlib.createBrotliDecompress();
    else if (ce.includes('deflate')) stream = zlib.createInflate();
    else return resolve(rawBuf);

    const chunks = [];
    let total = 0;
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      try { stream.destroy(); } catch (e) {}
      reject(err);
    };
    const finishOk = (buf) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxOutBytes) {
        const e = new Error('decompressed body exceeded limit');
        e.code = 'ERR_DECOMPRESS_LIMIT';
        return finishErr(e);
      }
      chunks.push(chunk);
    });
    stream.on('end', () => finishOk(Buffer.concat(chunks)));
    stream.on('error', (err) => finishErr(err));
    stream.end(rawBuf);
  });
}

// Strict active-content filter for SVG payloads (blocks script tags, event handlers, foreignObject, javascript: URIs)
function isSafeSvgContent(buf) {
  if (!buf || !buf.length) return false;
  const txt = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const head = txt.slice(0, 1024).trimStart();
  if (!(head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head)))) {
    return false;
  }
  if (/<\s*(?:script|foreignobject|iframe|embed|object|applet|meta|base)\b/i.test(txt)) return false;
  if (/\bon[a-z]{2,}\s*=/i.test(txt)) return false;
  if (/(?:javascript|vbscript)\s*:/i.test(txt)) return false;
  if (/data\s*:\s*text\/html/i.test(txt)) return false;
  return true;
}

// HMAC-SHA256 signed external asset URL token: "<b64url(url)>.<16hex>"
function signExternalAssetB64(b64Url, secret) {
  if (!b64Url || !secret) return '';
  const sig = crypto.createHmac('sha256', String(secret)).update('ext-asset:' + String(b64Url)).digest('hex').slice(0, 16);
  return `${b64Url}.${sig}`;
}

function signExternalAssetUrl(urlStr, secret) {
  const raw = String(urlStr || '').trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  const b64 = Buffer.from(raw, 'utf8').toString('base64url');
  return signExternalAssetB64(b64, secret);
}

function verifySignedExternalAssetToken(token, secret) {
  const raw = String(token || '').trim();
  if (!raw || !secret) return { ok: false, url: '', reason: 'missing' };
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return { ok: false, url: '', reason: 'unsigned' };
  const b64 = raw.slice(0, dot);
  const sig = raw.slice(dot + 1).toLowerCase();
  if (!/^[a-f0-9]{16}$/.test(sig)) return { ok: false, url: '', reason: 'bad_sig_format' };
  const expected = crypto.createHmac('sha256', String(secret)).update('ext-asset:' + b64).digest('hex').slice(0, 16);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, url: '', reason: 'bad_sig' };
  }
  let url = '';
  try { url = Buffer.from(b64, 'base64url').toString('utf8'); } catch (e) {}
  if (!/^https?:\/\//i.test(url)) return { ok: false, url: '', reason: 'bad_url' };
  return { ok: true, url };
}

// Sign every unsigned "<assetPrefix>/x/<b64url>" occurrence inside a string (attributes, CSS rules, HTML snapshots)
function signExternalAssetUrlsInText(str, assetPrefix, secret) {
  const s = String(str || '');
  if (!s || !secret) return s;
  const pfx = String(assetPrefix || '/rbi').replace(/\/+$/, '') + '/x/';
  if (!s.includes(pfx) && !s.includes('/x/')) return s;
  const esc = pfx.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(${esc})([A-Za-z0-9_-]+)(?:\\.([a-fA-F0-9]{16}))?`, 'g');
  return s.replace(re, (m, prefix, b64, existingSig) => {
    if (existingSig) return m;
    return prefix + signExternalAssetB64(b64, secret);
  });
}

// Sign every unsigned /rbi/x/<b64url> emitted by Blink inside outgoing binary DOM opcodes
// (keeps COOKIE_SECRET strictly inside Node — NEVER exposed into server-side Chromium JS!)
function signExternalAssetUrlsInOps(ops, assetPrefix, secret) {
  if (!Array.isArray(ops) || !secret) return ops;
  const pfx = String(assetPrefix || '/rbi').replace(/\/+$/, '') + '/x/';
  const signVal = (v) => (typeof v === 'string' && v.includes(pfx) ? signExternalAssetUrlsInText(v, assetPrefix, secret) : v);
  const walk = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const op = arr[i];
      if (!Array.isArray(op)) continue;
      const code = op[0];
      if (code === 2 && op[2] === 0 && op[4] && typeof op[4] === 'object') { // OP.CREATE element
        for (const k of Object.keys(op[4])) op[4][k] = signVal(op[4][k]);
      } else if (code === 5 && typeof op[3] === 'string') { // OP.ATTR
        op[3] = signVal(op[3]);
      } else if (code === 6 && typeof op[2] === 'string') { // OP.TEXT (e.g. inline <style>)
        op[2] = signVal(op[2]);
      } else if (code === 12 && typeof op[4] === 'string') { // OP.CSSRULE
        op[4] = signVal(op[4]);
      } else if (code === 1 && op[1] && typeof op[1] === 'object') { // OP.INIT
        if (Array.isArray(op[1].headNodes)) walk(op[1].headNodes);
        if (Array.isArray(op[1].bodyNodes)) walk(op[1].bodyNodes);
        if (Array.isArray(op[1].adoptedCss)) {
          for (let j = 0; j < op[1].adoptedCss.length; j++) op[1].adoptedCss[j] = signVal(op[1].adoptedCss[j]);
        }
      }
    }
  };
  walk(ops);
  return ops;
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
  MAX_ASSET_DECOMPRESSED_BYTES,
  isPrivateIpv4,
  isPrivateIpv6,
  isBlockedIp,
  isBlockedExternalHost,
  safeExternalLookup,
  decompressBounded,
  isSafeSvgContent,
  signExternalAssetB64,
  signExternalAssetUrl,
  verifySignedExternalAssetToken,
  signExternalAssetUrlsInText,
  signExternalAssetUrlsInOps,
  lruSet,
  isCacheableStaticResponse,
};
