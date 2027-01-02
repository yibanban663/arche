'use strict';
// Arche 3.4.1 Authenticated WebSocket Relay (100% per-user isolated cookies & Bearer/Query token injection)
//   In iframe-mux & shared-shard modes, Chromium shares a BrowserContext across users, so native
//   WebSocket upgrades cannot safely use a shared Chromium cookie jar or forbidden CDP Fetch headers.
//   Instead, our server-side Blink bridge routes WebSocket upgrades to this local 127.0.0.1 relay
//   with a per-session random key; the relay looks up ONLY that session's live credStore (cookies &
//   realToken), enforces SSRF protection on external WS hosts, and pipes frames bidirectionally.

const http = require('node:http');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const { isBlockedExternalHost, safeExternalLookup } = require('./net-guard');

function createAuthWsRelay() {
  const pending = new Map();  // one-time tok -> upgrade spec
  const sessions = new Map(); // sessionKey -> { origin, originHost, credStore, insecure, upstreamHost, upstreamPort, serverName }
  let port = 0;

  const srv = http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('WebSocket upgrade required');
  });

  const wss = new WebSocket.WebSocketServer({
    server: srv,
    handleProtocols: (protocols) => {
      for (const p of protocols) return p;
      return false;
    },
  });

  function resolveSpecFromReq(req) {
    let u;
    try {
      u = new URL(req.url || '/', 'http://127.0.0.1');
    } catch (e) {
      return null;
    }

    const tok = String(u.searchParams.get('t') || '');
    if (tok) {
      const spec = pending.get(tok);
      pending.delete(tok);
      if (!spec || (Date.now() - spec.createdAt) > 20000) return null;
      return spec;
    }

    const key = String(u.searchParams.get('k') || '');
    const rawTarget = String(u.searchParams.get('u') || '');
    if (!key || !rawTarget) return null;
    const sess = sessions.get(key);
    if (!sess) return null;

    let tu;
    try {
      tu = new URL(rawTarget);
    } catch (e) {
      return null;
    }
    if (tu.protocol !== 'ws:' && tu.protocol !== 'wss:') return null;

    const sameOrigin = tu.host === sess.originHost;
    if (!sameOrigin && isBlockedExternalHost(tu.hostname)) {
      return { blocked: true };
    }

    let targetUrl = tu.href;
    let cookieHeader = '';
    let authorization = '';
    const cred = sess.credStore;
    if (sameOrigin && cred) {
      if (cred.fakeToken && cred.realToken && targetUrl.includes(cred.fakeToken)) {
        targetUrl = targetUrl.split(cred.fakeToken).join(cred.realToken);
      }
      if (cred.cookies && cred.cookies.size > 0) {
        cookieHeader = [...cred.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      }
      if (cred.realToken) {
        authorization = 'Bearer ' + cred.realToken;
      }
    }

    let hostHeader = '';
    let servername = '';
    if (sameOrigin && sess.upstreamHost) {
      try {
        const pinned = new URL(targetUrl);
        hostHeader = pinned.host;
        servername = sess.serverName || pinned.hostname;
        pinned.hostname = sess.upstreamHost;
        if (sess.upstreamPort) pinned.port = String(sess.upstreamPort);
        targetUrl = pinned.href;
      } catch (e) {}
    } else if (sameOrigin && sess.serverName) {
      servername = sess.serverName;
    }

    const protoRaw = req.headers && req.headers['sec-websocket-protocol'];
    const protocols = protoRaw ? String(protoRaw).split(',').map((x) => x.trim()).filter(Boolean) : [];

    return {
      targetUrl,
      sameOrigin,
      origin: sess.origin || tu.origin,
      cookieHeader,
      authorization,
      hostHeader,
      servername,
      protocols,
      insecure: Boolean(sameOrigin && sess.insecure),
    };
  }

  wss.on('connection', (clientWs, req) => {
    const spec = resolveSpecFromReq(req);
    if (!spec || spec.blocked) {
      try { clientWs.close(1008, spec && spec.blocked ? 'blocked private host' : 'invalid relay key'); } catch (e) {}
      return;
    }

    const headers = { origin: spec.origin };
    if (spec.hostHeader) headers.host = spec.hostHeader;
    if (spec.cookieHeader) headers.cookie = spec.cookieHeader;
    if (spec.authorization) headers.authorization = spec.authorization;

    const wsOpts = { headers, handshakeTimeout: 10000 };
    if (!spec.sameOrigin) wsOpts.lookup = safeExternalLookup;
    if (spec.insecure) wsOpts.rejectUnauthorized = false;
    if (spec.servername) wsOpts.servername = spec.servername;

    const upWs = spec.protocols && spec.protocols.length
      ? new WebSocket(spec.targetUrl, spec.protocols, wsOpts)
      : new WebSocket(spec.targetUrl, wsOpts);

    const earlyMsgs = [];
    let upOpen = false;

    upWs.on('open', () => {
      upOpen = true;
      while (earlyMsgs.length) {
        const [data, isBinary] = earlyMsgs.shift();
        try { upWs.send(data, { binary: isBinary }); } catch (e) {}
      }
    });

    clientWs.on('message', (data, isBinary) => {
      if (upOpen && upWs.readyState === WebSocket.OPEN) {
        try { upWs.send(data, { binary: isBinary }); } catch (e) {}
      } else if (earlyMsgs.length < 64) {
        earlyMsgs.push([data, isBinary]);
      }
    });

    upWs.on('message', (data, isBinary) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        try { clientWs.send(data, { binary: isBinary }); } catch (e) {}
      }
    });

    const closeBoth = (code, reason) => {
      const safeCode = (typeof code === 'number' && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015) ? code : 1000;
      try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(safeCode, reason); } catch (e) {}
      try { if (upWs.readyState === WebSocket.OPEN || upWs.readyState === WebSocket.CONNECTING) upWs.close(safeCode, reason); } catch (e) {}
    };

    clientWs.on('close', (c, r) => closeBoth(c, r));
    upWs.on('close', (c, r) => closeBoth(c, r));
    clientWs.on('error', () => closeBoth(1011));
    upWs.on('error', () => closeBoth(1011));
  });

  const gc = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pending.entries()) {
      if (now - v.createdAt > 25000) pending.delete(k);
    }
  }, 15000);
  if (gc.unref) gc.unref();

  return {
    start() {
      return new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          port = srv.address().port;
          resolve(port);
        });
      });
    },
    getPort() { return port; },
    registerSession(opts) {
      if (!port || !opts) return '';
      let originHost = String(opts.originHost || '');
      if (!originHost && opts.origin) {
        try { originHost = new URL(opts.origin).host; } catch (e) {}
      }
      const key = crypto.randomBytes(16).toString('hex');
      sessions.set(key, {
        origin: String(opts.origin || ''),
        originHost,
        credStore: opts.credStore || null,
        insecure: Boolean(opts.insecure),
        upstreamHost: opts.upstreamHost || '',
        upstreamPort: opts.upstreamPort || 0,
        serverName: opts.serverName || '',
      });
      return key;
    },
    unregisterSession(key) {
      if (key) sessions.delete(String(key));
    },
    registerUpgrade(opts) {
      if (!port) return '';
      let targetUrl = String(opts.targetUrl || '');
      let u;
      try { u = new URL(targetUrl); } catch (e) { return ''; }
      if (!opts.sameOrigin && isBlockedExternalHost(u.hostname)) return '';
      if (opts.fakeToken && opts.realToken && targetUrl.includes(opts.fakeToken)) {
        targetUrl = targetUrl.split(opts.fakeToken).join(opts.realToken);
      }
      let cookieHeader = '';
      if (opts.sameOrigin && opts.cookies && opts.cookies.size > 0) {
        cookieHeader = [...opts.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      }
      let authorization = '';
      if (opts.sameOrigin && opts.realToken) {
        authorization = 'Bearer ' + opts.realToken;
      }
      const tok = crypto.randomBytes(16).toString('hex');
      pending.set(tok, {
        targetUrl,
        sameOrigin: Boolean(opts.sameOrigin),
        origin: opts.origin || u.origin,
        cookieHeader,
        authorization,
        protocols: Array.isArray(opts.protocols) ? opts.protocols : [],
        insecure: Boolean(opts.insecure),
        createdAt: Date.now(),
      });
      return `ws://127.0.0.1:${port}/?t=${tok}`;
    },
    close() {
      clearInterval(gc);
      sessions.clear();
      pending.clear();
      try { wss.close(); } catch (e) {}
      try { srv.close(); } catch (e) {}
    },
  };
}

module.exports = { createAuthWsRelay };
