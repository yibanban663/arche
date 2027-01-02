'use strict';
// Arche 3.3 Stateless Cold-Dehydration Session Bus (Zero-Dependency Redis RESP2 Client + In-Memory Fallback)
//   Enables horizontal multi-node WAF clustering:
//     - Node A dehydrates an idle/background session -> saves { realToken, fakeToken, cookies, storage, lastPath } to Redis
//     - Visitor clicks again and WAF routes them to Node B -> Node B hydrates state from Redis in <1ms!
//   When SPLIT_REDIS_URL is unset, transparently falls back to an in-memory LRU Map with identical async API.

const net = require('node:net');
const crypto = require('node:crypto');

function encodeRespCommandBuf(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const a of args) {
    const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from(`$${b.length}\r\n`, 'utf8'), b, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

// Parse one complete RESP2 reply from buffer; returns { value, nextOffset } or null if incomplete
function parseRespReply(buf, offset = 0) {
  if (offset >= buf.length) return null;
  const type = buf[offset];
  const crlf = buf.indexOf('\r\n', offset + 1);
  if (crlf < 0) return null;
  if (type === 43) { // '+' Simple String
    return { value: buf.toString('utf8', offset + 1, crlf), nextOffset: crlf + 2 };
  }
  if (type === 45) { // '-' Error
    return { error: new Error(buf.toString('utf8', offset + 1, crlf)), nextOffset: crlf + 2 };
  }
  if (type === 58) { // ':' Integer
    return { value: Number(buf.toString('utf8', offset + 1, crlf)), nextOffset: crlf + 2 };
  }
  if (type === 36) { // '$' Bulk String
    const len = Number(buf.toString('utf8', offset + 1, crlf));
    if (len === -1) return { value: null, nextOffset: crlf + 2 };
    const start = crlf + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.toString('utf8', start, end), nextOffset: end + 2 };
  }
  return null;
}

class MiniRedisClient {
  constructor(redisUrl) {
    const u = new URL(redisUrl);
    this.host = u.hostname || '127.0.0.1';
    this.port = Number(u.port) || 6379;
    this.password = u.password ? decodeURIComponent(u.password) : '';
    this.db = u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) || 0 : 0;
    this.sock = null;
    this.connected = false;
    this.connecting = null;
    this.rxBuf = Buffer.alloc(0);
    this.queue = [];
  }

  async ensureConnected() {
    if (this.connected && this.sock && !this.sock.destroyed) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      const onErr = (err) => {
        this.connected = false;
        this.connecting = null;
        this._failAll(err);
        reject(err);
      };
      sock.once('error', onErr);
      sock.once('connect', async () => {
        sock.off('error', onErr);
        this.sock = sock;
        this.connected = true;
        this.rxBuf = Buffer.alloc(0);
        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('close', () => { this.connected = false; this.sock = null; this._failAll(new Error('redis closed')); });
        sock.on('error', (e) => { this.connected = false; this._failAll(e); });
        try {
          if (this.password) await this._rawCmd(['AUTH', this.password]);
          if (this.db > 0) await this._rawCmd(['SELECT', String(this.db)]);
          this.connecting = null;
          resolve();
        } catch (authErr) {
          sock.destroy();
          this.connecting = null;
          reject(authErr);
        }
      });
    });
    return this.connecting;
  }

  _failAll(err) {
    while (this.queue.length) {
      const p = this.queue.shift();
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  _onData(chunk) {
    this.rxBuf = this.rxBuf.length ? Buffer.concat([this.rxBuf, chunk]) : chunk;
    let offset = 0;
    while (this.queue.length > 0) {
      const parsed = parseRespReply(this.rxBuf, offset);
      if (!parsed) break;
      offset = parsed.nextOffset;
      const item = this.queue.shift();
      clearTimeout(item.timer);
      if (parsed.error) item.reject(parsed.error);
      else item.resolve(parsed.value);
    }
    if (offset > 0) this.rxBuf = this.rxBuf.subarray(offset);
  }

  _rawCmd(args) {
    return new Promise((resolve, reject) => {
      if (!this.sock || this.sock.destroyed) return reject(new Error('not connected'));
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((x) => x.resolve === resolve);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new Error('redis timeout'));
      }, 3000);
      this.queue.push({ resolve, reject, timer });
      this.sock.write(encodeRespCommandBuf(args));
    });
  }

  async cmd(args) {
    await this.ensureConnected();
    return this._rawCmd(args);
  }

  close() {
    if (this.sock) { try { this.sock.destroy(); } catch (e) {} this.sock = null; }
    this.connected = false;
  }
}

function serializeCred(cred, lastPath) {
  return JSON.stringify({
    realToken: cred.realToken || '',
    fakeToken: cred.fakeToken || '',
    cookies: cred.cookies ? [...cred.cookies.entries()] : [],
    storage: cred.storage || {},
    drafts: cred.drafts || {},
    lastPath: lastPath || cred.lastPath || '/',
    at: Date.now(),
  });
}

function hydrateCred(rawJson) {
  const j = JSON.parse(rawJson);
  return {
    realToken: String(j.realToken || ''),
    fakeToken: String(j.fakeToken || ''),
    cookies: new Map(Array.isArray(j.cookies) ? j.cookies : []),
    storage: (j.storage && typeof j.storage === 'object') ? j.storage : {},
    drafts: (j.drafts && typeof j.drafts === 'object') ? j.drafts : {},
    lastPath: String(j.lastPath || '/'),
    at: Number(j.at) || Date.now(),
  };
}

function deriveEncKey(secret) {
  if (!secret) return null;
  return crypto.createHash('sha256').update('arche3-state-store-v1:' + String(secret)).digest();
}

function encryptPayload(plainStr, key) {
  if (!key) return plainStr;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plainStr, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'enc1.' + iv.toString('base64url') + '.' + tag.toString('base64url') + '.' + ct.toString('base64url');
}

function decryptPayload(rawStr, key, strictEncrypted = false) {
  if (!rawStr || typeof rawStr !== 'string') return '';
  if (!rawStr.startsWith('enc1.')) {
    if (strictEncrypted && key) throw new Error('plaintext state rejected when strict encryption is enabled');
    return rawStr;
  }
  if (!key) throw new Error('encrypted state payload requires encSecret');
  const parts = rawStr.split('.');
  if (parts.length !== 4) throw new Error('malformed encrypted state payload');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function createStateStore(opts) {
  const o = opts || {};
  const redisUrl = String(o.redisUrl || '').trim();
  const ttlSec = Math.max(60, Number(o.ttlSec) || 7200);
  const keyPrefix = String(o.keyPrefix || 'arche:sess:');
  const encKey = deriveEncKey(o.encSecret || '');
  const strictEncrypted = Boolean(encKey) && (o.strictEncrypted !== false);
  const localMap = new Map();
  let redis = null;
  if (redisUrl) {
    try { redis = new MiniRedisClient(redisUrl); } catch (e) {}
  }
  const stats = { backend: redis ? 'redis' : 'memory', encrypted: Boolean(encKey), strictEncrypted, redisHits: 0, redisSaves: 0, redisErrors: 0 };

  function makeKey(siteId, sid) {
    return `${keyPrefix}${siteId || 'default'}:${sid}`;
  }

  function getSync(siteId, sid) {
    const k = makeKey(siteId, sid);
    let c = localMap.get(k);
    if (!c) {
      c = { realToken: '', fakeToken: '', cookies: new Map(), storage: {}, drafts: {}, lastPath: '/', at: Date.now() };
      localMap.set(k, c);
    }
    if (!c.drafts || typeof c.drafts !== 'object') c.drafts = {};
    c.at = Date.now();
    return c;
  }

  async function load(siteId, sid) {
    const k = makeKey(siteId, sid);
    const existing = localMap.get(k);
    if (redis) {
      try {
        const raw = await redis.cmd(['GET', k]);
        if (raw) {
          const plain = decryptPayload(raw, encKey, strictEncrypted);
          stats.redisHits++;
          const hydrated = hydrateCred(plain);
          if (existing) {
            // Merge IN-PLACE so multiple live tabs of the same (siteId, sid) share ONE canonical credStore reference!
            if (hydrated.realToken && !existing.realToken) existing.realToken = hydrated.realToken;
            if (hydrated.fakeToken && !existing.fakeToken) existing.fakeToken = hydrated.fakeToken;
            for (const [ck, cv] of hydrated.cookies.entries()) {
              if (!existing.cookies.has(ck)) existing.cookies.set(ck, cv);
            }
            existing.storage = Object.assign({}, hydrated.storage, existing.storage || {});
            existing.drafts = Object.assign({}, hydrated.drafts, existing.drafts || {});
            if (!existing.lastPath || existing.lastPath === '/') existing.lastPath = hydrated.lastPath || '/';
            existing.at = Date.now();
            return existing;
          }
          localMap.set(k, hydrated);
          return hydrated;
        }
      } catch (e) {
        stats.redisErrors++;
      }
    }
    return getSync(siteId, sid);
  }

  async function save(siteId, sid, cred, lastPath) {
    const k = makeKey(siteId, sid);
    if (lastPath) cred.lastPath = lastPath;
    cred.at = Date.now();
    localMap.set(k, cred);
    if (redis) {
      try {
        const payload = encryptPayload(serializeCred(cred, lastPath), encKey);
        await redis.cmd(['SETEX', k, String(ttlSec), payload]);
        stats.redisSaves++;
      } catch (e) {
        stats.redisErrors++;
      }
    }
  }

  function pruneLocal(maxEntries = 8000, maxAgeMs = 7200000) {
    const now = Date.now();
    for (const [k, c] of localMap.entries()) {
      if (now - c.at > maxAgeMs) localMap.delete(k);
    }
    while (localMap.size > maxEntries) {
      localMap.delete(localMap.keys().next().value);
    }
  }

  return {
    getSync,
    load,
    save,
    pruneLocal,
    close: () => { if (redis) redis.close(); },
    stats: () => Object.assign({ localCached: localMap.size, redisConnected: Boolean(redis && redis.connected) }, stats),
  };
}

module.exports = { createStateStore, MiniRedisClient, parseRespReply, encodeRespCommandBuf, encryptPayload, decryptPayload, deriveEncKey };
