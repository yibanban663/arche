'use strict';
// Zero-dependency RESP2 Redis client over node:net / node:tls (supports AUTH, SELECT, GET/SET/DEL, PUBLISH/SUBSCRIBE, auto-reconnect).
const net = require('node:net');
const tls = require('node:tls');

function parseRedisUrl(raw) {
  const u = new URL(String(raw || '').trim());
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') throw new TypeError('RBI_REDIS_URL must start with redis:// or rediss://');
  const dbMatch = /^\/(\d+)$/.exec(u.pathname || '');
  return {
    tls: u.protocol === 'rediss:',
    host: u.hostname || '127.0.0.1',
    port: u.port ? Number(u.port) : 6379,
    username: u.username ? decodeURIComponent(u.username) : '',
    password: u.password ? decodeURIComponent(u.password) : '',
    db: dbMatch ? Number(dbMatch[1]) : 0,
  };
}

function encodeCmd(args) {
  const parts = ['*' + args.length + '\r\n'];
  for (let i = 0; i < args.length; i++) {
    const buf = Buffer.isBuffer(args[i]) ? args[i] : Buffer.from(String(args[i]), 'utf8');
    parts.push('$' + buf.length + '\r\n');
    parts.push(buf);
    parts.push('\r\n');
  }
  return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8'))));
}

// Streaming RESP2 parser returning { values, rest }
function parseResp(buf) {
  const values = [];
  let offset = 0;
  function readLine(pos) {
    const idx = buf.indexOf('\r\n', pos);
    if (idx < 0) return null;
    return { line: buf.toString('utf8', pos, idx), next: idx + 2 };
  }
  function decodeAt(pos) {
    if (pos >= buf.length) return null;
    const prefix = buf[pos];
    if (prefix === 43 || prefix === 45 || prefix === 58) { // '+', '-', ':'
      const l = readLine(pos + 1);
      if (!l) return null;
      if (prefix === 43) return { val: l.line, next: l.next };
      if (prefix === 58) return { val: Number(l.line), next: l.next };
      const err = new Error(l.line);
      err.isRedisError = true;
      return { val: err, next: l.next };
    }
    if (prefix === 36) { // '$'
      const l = readLine(pos + 1);
      if (!l) return null;
      const len = Number(l.line);
      if (len < 0) return { val: null, next: l.next };
      if (l.next + len + 2 > buf.length) return null;
      return { val: buf.toString('utf8', l.next, l.next + len), next: l.next + len + 2 };
    }
    if (prefix === 42) { // '*'
      const l = readLine(pos + 1);
      if (!l) return null;
      const count = Number(l.line);
      if (count < 0) return { val: null, next: l.next };
      const arr = [];
      let cur = l.next;
      for (let i = 0; i < count; i++) {
        const item = decodeAt(cur);
        if (!item) return null;
        arr.push(item.val);
        cur = item.next;
      }
      return { val: arr, next: cur };
    }
    throw new Error('Invalid RESP2 prefix byte: ' + prefix);
  }
  while (offset < buf.length) {
    const item = decodeAt(offset);
    if (!item) break;
    values.push(item.val);
    offset = item.next;
  }
  return { values, rest: offset > 0 ? buf.subarray(offset) : buf };
}

function createRedisClient(url, opts) {
  const cfg = parseRedisUrl(url);
  const o = opts || {};
  const cmdTimeoutMs = Number(o.timeoutMs) || 3000;
  const log = typeof o.log === 'function' ? o.log : () => {};

  let sock = null, closed = false, connected = false, buf = Buffer.alloc(0);
  let reconnectTimer = null, pingTimer = null, backoff = 200;
  const inflight = [];
  const queued = [];

  function failPending(err) {
    while (inflight.length) {
      const it = inflight.shift();
      clearTimeout(it.timer);
      it.reject(err);
    }
  }

  function writeCmd(args) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error('redis client closed'));
      const item = {
        args,
        resolve,
        reject,
        timer: setTimeout(() => {
          const i1 = queued.indexOf(item);
          if (i1 >= 0) queued.splice(i1, 1);
          const i2 = inflight.indexOf(item);
          if (i2 >= 0) inflight.splice(i2, 1);
          reject(new Error('redis command timeout'));
        }, cmdTimeoutMs),
      };
      if (item.timer.unref) item.timer.unref();
      if (connected && sock && !sock.destroyed) {
        inflight.push(item);
        try { sock.write(encodeCmd(args)); } catch (e) { inflight.pop(); clearTimeout(item.timer); reject(e); }
      } else {
        queued.push(item);
        if (!sock && !reconnectTimer) connect();
      }
    });
  }

  function flushQueue() {
    while (queued.length && connected && sock && !sock.destroyed) {
      const it = queued.shift();
      inflight.push(it);
      try { sock.write(encodeCmd(it.args)); } catch (e) { inflight.pop(); clearTimeout(it.timer); it.reject(e); }
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return;
    const wait = backoff;
    backoff = Math.min(2000, Math.round(backoff * 1.6));
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, wait);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function connect() {
    if (closed || sock) return;
    const s = cfg.tls
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.createConnection({ host: cfg.host, port: cfg.port });
    sock = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 15000);

    const handshake = [];
    if (cfg.password) handshake.push(cfg.username ? ['AUTH', cfg.username, cfg.password] : ['AUTH', cfg.password]);
    if (cfg.db > 0) handshake.push(['SELECT', String(cfg.db)]);
    let hsRemaining = handshake.length;

    const onReady = () => {
      if (closed || sock !== s) return;
      connected = true;
      backoff = 200;
      flushQueue();
      if (!pingTimer) {
        pingTimer = setInterval(() => {
          if (connected && !closed) writeCmd(['PING']).catch(() => {});
        }, 25000);
        if (pingTimer.unref) pingTimer.unref();
      }
    };

    s.on('connect', () => {
      if (closed || sock !== s) return;
      buf = Buffer.alloc(0);
      if (hsRemaining === 0) return onReady();
      for (const hc of handshake) {
        try { s.write(encodeCmd(hc)); } catch (e) { s.destroy(e); return; }
      }
    });

    s.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      let parsed;
      try { parsed = parseResp(buf); } catch (e) { log('redis parse error:', e.message); s.destroy(e); return; }
      buf = parsed.rest;
      for (const val of parsed.values) {
        if (hsRemaining > 0) {
          hsRemaining--;
          if (val instanceof Error) { log('redis handshake error:', val.message); s.destroy(val); return; }
          if (hsRemaining === 0) onReady();
          continue;
        }
        const it = inflight.shift();
        if (!it) continue;
        clearTimeout(it.timer);
        if (val instanceof Error) it.reject(val); else it.resolve(val);
      }
    });

    const onDrop = () => {
      if (sock === s) sock = null;
      connected = false;
      failPending(new Error('redis disconnected'));
      scheduleReconnect();
    };
    s.on('error', () => {});
    s.on('close', onDrop);
  }

  // Dedicated Pub/Sub subscriber socket
  let subSock = null, subTimer = null, subBuf = Buffer.alloc(0);
  const subs = new Map(); // channel -> Set<fn>

  function connectSub() {
    if (closed || subSock || subs.size === 0) return;
    const s = cfg.tls
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.createConnection({ host: cfg.host, port: cfg.port });
    subSock = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 15000);
    s.on('connect', () => {
      if (closed || subSock !== s) return;
      subBuf = Buffer.alloc(0);
      if (cfg.password) s.write(encodeCmd(cfg.username ? ['AUTH', cfg.username, cfg.password] : ['AUTH', cfg.password]));
      if (cfg.db > 0) s.write(encodeCmd(['SELECT', String(cfg.db)]));
      const chans = [...subs.keys()];
      if (chans.length) s.write(encodeCmd(['SUBSCRIBE', ...chans]));
    });
    s.on('data', (chunk) => {
      subBuf = subBuf.length ? Buffer.concat([subBuf, chunk]) : chunk;
      let parsed;
      try { parsed = parseResp(subBuf); } catch (e) { s.destroy(e); return; }
      subBuf = parsed.rest;
      for (const val of parsed.values) {
        if (Array.isArray(val) && val[0] === 'message' && typeof val[1] === 'string') {
          const set = subs.get(val[1]);
          if (set) for (const fn of set) { try { fn(val[2], val[1]); } catch (e) {} }
        }
      }
    });
    const onSubDrop = () => {
      if (subSock === s) subSock = null;
      if (!closed && subs.size > 0 && !subTimer) {
        subTimer = setTimeout(() => { subTimer = null; connectSub(); }, 500);
        if (subTimer.unref) subTimer.unref();
      }
    };
    s.on('error', () => {});
    s.on('close', onSubDrop);
  }

  connect();

  return {
    get connected() { return connected; },
    cmd: writeCmd,
    get: (k) => writeCmd(['GET', k]),
    setEx: (k, ttlSec, v) => writeCmd(['SET', k, v, 'EX', String(Math.max(1, Math.round(ttlSec)))]),
    set: (k, v) => writeCmd(['SET', k, v]),
    del: (k) => writeCmd(['DEL', k]),
    publish: (ch, msg) => writeCmd(['PUBLISH', ch, msg]),
    subscribe: (ch, fn) => {
      let set = subs.get(ch);
      const fresh = !set;
      if (!set) { set = new Set(); subs.set(ch, set); }
      set.add(fn);
      if (subSock && !subSock.destroyed && fresh) {
        try { subSock.write(encodeCmd(['SUBSCRIBE', ch])); } catch (e) {}
      } else {
        connectSub();
      }
    },
    close: () => {
      closed = true;
      connected = false;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (subTimer) { clearTimeout(subTimer); subTimer = null; }
      failPending(new Error('redis client closed'));
      while (queued.length) { const it = queued.shift(); clearTimeout(it.timer); it.reject(new Error('redis client closed')); }
      if (sock) { try { sock.destroy(); } catch (e) {} sock = null; }
      if (subSock) { try { subSock.destroy(); } catch (e) {} subSock = null; }
    },
  };
}

module.exports = { parseRedisUrl, encodeCmd, parseResp, createRedisClient };
