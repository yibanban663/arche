'use strict';
// Stateless Edge Cluster Redis Store:
//   - AES-256-GCM encrypted shared session storage (zero plaintext cookies/JWTs in Redis)
//   - Shared manifest / shapes / calls JSON storage with <2ms Pub/Sub hot sync across Edge nodes
const crypto = require('node:crypto');
const { createRedisClient } = require('./redis');

function deriveKey(secret) {
  return crypto.createHash('sha256').update('arche-session-enc-v1:' + String(secret || '')).digest();
}

function sealJson(key, obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const pt = Buffer.from(JSON.stringify(obj), 'utf8');
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'enc1.' + iv.toString('base64url') + '.' + tag.toString('base64url') + '.' + ct.toString('base64url');
}

function openJson(key, blob) {
  if (typeof blob !== 'string' || !blob.startsWith('enc1.')) return null;
  const parts = blob.split('.');
  if (parts.length !== 4) return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ct = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
    return JSON.parse(pt.toString('utf8'));
  } catch (e) {
    return null;
  }
}

function serializeSession(s) {
  if (!s || typeof s !== 'object') return null;
  return {
    sid: s.sid,
    token: s.token || null,
    cookies: s.cookies instanceof Map ? [...s.cookies.entries()] : (Array.isArray(s.cookies) ? s.cookies : null),
    fakeStorage: s.fakeStorage && typeof s.fakeStorage === 'object' ? s.fakeStorage : null,
    tokenSwaps: Array.isArray(s.tokenSwaps) ? s.tokenSwaps : null,
    fake: s.fake || null,
    claims: s.claims || null,
    user: s.user || {},
    owner: s.owner || '',
    nav: s.nav || null,
    checkpoint: s.checkpoint || null,
    test: s.test === true ? true : undefined,
    at: Number(s.at) || Date.now(),
  };
}

function deserializeSession(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.sid !== 'string') return null;
  const out = {
    sid: raw.sid,
    token: raw.token || null,
    fake: raw.fake || '',
    claims: raw.claims || null,
    user: raw.user || {},
    owner: raw.owner || '',
    at: Number(raw.at) || Date.now(),
    skel: new Map(),
  };
  if (Array.isArray(raw.cookies)) out.cookies = new Map(raw.cookies);
  if (raw.fakeStorage && typeof raw.fakeStorage === 'object') out.fakeStorage = raw.fakeStorage;
  if (Array.isArray(raw.tokenSwaps)) out.tokenSwaps = raw.tokenSwaps;
  if (raw.nav) out.nav = raw.nav;
  if (raw.checkpoint && typeof raw.checkpoint === 'object') out.checkpoint = raw.checkpoint;
  if (raw.test === true) out.test = true;
  return out;
}

function createStateStore(options) {
  const o = options || {};
  const url = String(o.redisUrl || '').trim();
  if (!url) return null;
  const key = deriveKey(o.secret || '');
  const prefix = String(o.prefix || 'arche:').replace(/[^A-Za-z0-9:_-]/g, '').slice(0, 64) || 'arche:';
  const nodeId = String(o.nodeId || crypto.randomBytes(6).toString('hex'));
  const log = typeof o.log === 'function' ? o.log : () => {};
  const syncChan = prefix + 'sync';
  const client = createRedisClient(url, { timeoutMs: o.timeoutMs || 2500, log });
  const metrics = { sessSaved: 0, sessLoaded: 0, sessHits: 0, sessMisses: 0, stateSaved: 0, stateLoaded: 0, pubSent: 0, subRecv: 0, errors: 0 };

  const sessKey = (sid) => prefix + 'sess:' + sid;
  const stateKey = (name) => prefix + 'state:' + name;

  async function publish(kind, extra) {
    try {
      await client.publish(syncChan, JSON.stringify(Object.assign({ src: nodeId, kind }, extra || {})));
      metrics.pubSent++;
    } catch (e) { metrics.errors++; }
  }

  return {
    nodeId,
    prefix,
    async saveSession(sess, ttlMs) {
      const data = serializeSession(sess);
      if (!data) return false;
      try {
        const enc = sealJson(key, data);
        const ttlSec = Math.max(60, Math.ceil((Number(ttlMs) || 8 * 3600 * 1000) / 1000));
        await client.setEx(sessKey(sess.sid), ttlSec, enc);
        metrics.sessSaved++;
        return true;
      } catch (e) {
        metrics.errors++;
        return false;
      }
    },
    async loadSession(sid) {
      if (typeof sid !== 'string' || !sid) return null;
      metrics.sessLoaded++;
      try {
        const blob = await client.get(sessKey(sid));
        if (!blob) { metrics.sessMisses++; return null; }
        const raw = openJson(key, blob);
        const sess = deserializeSession(raw);
        if (sess) metrics.sessHits++; else metrics.sessMisses++;
        return sess;
      } catch (e) {
        metrics.errors++;
        return null;
      }
    },
    async deleteSession(sid) {
      if (typeof sid !== 'string' || !sid) return;
      try {
        await client.del(sessKey(sid));
        await publish('logout', { sid });
      } catch (e) { metrics.errors++; }
    },
    async saveJson(name, obj) {
      try {
        await client.set(stateKey(name), JSON.stringify(obj));
        metrics.stateSaved++;
        await publish(name);
        return true;
      } catch (e) {
        metrics.errors++;
        return false;
      }
    },
    async loadJson(name) {
      try {
        const raw = await client.get(stateKey(name));
        if (!raw) return null;
        metrics.stateLoaded++;
        return JSON.parse(raw);
      } catch (e) {
        metrics.errors++;
        return null;
      }
    },
    onSync(handler) {
      if (typeof handler !== 'function') return;
      client.subscribe(syncChan, (msg) => {
        let ev = null;
        try { ev = JSON.parse(msg); } catch (e) { return; }
        if (!ev || ev.src === nodeId) return;
        metrics.subRecv++;
        try { handler(ev); } catch (e) {}
      });
    },
    stats: () => Object.assign({ enabled: true, connected: client.connected, prefix }, metrics),
    close: () => client.close(),
  };
}

module.exports = { deriveKey, sealJson, openJson, serializeSession, deserializeSession, createStateStore };
