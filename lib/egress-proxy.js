'use strict';
// 引擎浏览器的本地出口代理（只绑回环 127.0.0.1:0，零外部依赖）：
//   1. 真正拦截并阻断 WebSocket 握手（Upgrade: websocket）：Puppeteer 的 request interception 抓不到 WS 握手，
//      即使页面通过 Worker / iframe 绕过页面脚本层的 WebSocket 封禁，网络层依然在这里直接返回 403 并掐断连接；
//   2. 在网络层二次执行白名单（createRequestPolicy）：非白名单源的 HTTP 请求与 HTTPS/WSS CONNECT 隧道一律 403 拒绝。
const http = require('node:http');
const net = require('node:net');
const { createRequestPolicy, requestAllowed } = require('./policy');

function createEgressProxy({ origin, requestOrigins = [], blockWebSocket = true, onWsBlocked = null, logger = console } = {}) {
  const policy = createRequestPolicy([origin, ...requestOrigins]);
  const sockets = new Set();
  const stats = { requests: 0, blocked: 0, wsBlocked: 0, connects: 0, connectBlocked: 0 };

  function track(sock) {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  }

  function isWsUpgrade(req) {
    const up = String(req.headers && req.headers.upgrade || '').toLowerCase();
    return up.split(',').some((s) => s.trim() === 'websocket');
  }

  function denySocket(socket, code = 403, msg = 'Forbidden') {
    try {
      if (!socket.destroyed) socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch (e) {}
    try { socket.destroy(); } catch (e) {}
  }

  const server = http.createServer((req, res) => {
    stats.requests++;
    if (blockWebSocket && isWsUpgrade(req)) {
      stats.wsBlocked++;
      if (typeof onWsBlocked === 'function') { try { onWsBlocked(String(req.url || '')); } catch (e) {} }
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('WebSocket blocked by RBI');
      try { req.socket.destroy(); } catch (e) {}
      return;
    }
    let u;
    try {
      const raw = String(req.url || '');
      u = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, 'http://' + String(req.headers.host || 'invalid.invalid'));
    } catch (e) {
      stats.blocked++;
      res.writeHead(400, { connection: 'close' });
      res.end('Bad Request');
      return;
    }
    if (!requestAllowed(u.href, policy)) {
      stats.blocked++;
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' });
      res.end('Blocked by RBI egress policy');
      return;
    }
    const headers = Object.assign({}, req.headers);
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      method: req.method,
      path: u.pathname + u.search,
      headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => {
      try { req.socket.destroy(); } catch (e) {}
      try { res.destroy(); } catch (e) {}
    });
    req.pipe(up);
  });

  server.on('connection', track);

  server.on('upgrade', (req, socket) => {
    track(socket);
    if (blockWebSocket) {
      stats.wsBlocked++;
      if (typeof onWsBlocked === 'function') { try { onWsBlocked(String(req.url || '')); } catch (e) {} }
    } else {
      stats.blocked++;
    }
    denySocket(socket, 403, 'WebSocket Blocked');
  });

  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket);
    stats.connects++;
    const target = String(req.url || '');
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(target);
    if (!m) { stats.connectBlocked++; return denySocket(clientSocket, 400, 'Bad Request'); }
    const host = m[1], port = Number(m[2]);
    const checkUrl = port === 443 ? `https://${host}/` : `https://${host}:${port}/`;
    const checkHttp = port === 80 ? `http://${host}/` : `http://${host}:${port}/`;
    if (!requestAllowed(checkUrl, policy) && !requestAllowed(checkHttp, policy)) {
      stats.connectBlocked++;
      return denySocket(clientSocket, 403, 'Forbidden');
    }
    const upstreamSocket = net.connect(port, host.replace(/^\[|\]$/g, ''), () => {
      track(upstreamSocket);
      try {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      } catch (e) {
        try { upstreamSocket.destroy(); } catch (e2) {}
        try { clientSocket.destroy(); } catch (e2) {}
      }
    });
    upstreamSocket.on('error', () => denySocket(clientSocket, 502, 'Bad Gateway'));
    clientSocket.on('error', () => { try { upstreamSocket.destroy(); } catch (e) {} });
  });

  server.on('clientError', (err, socket) => denySocket(socket, 400, 'Bad Request'));

  let started = null;
  let port = 0;

  async function start() {
    if (started) return started;
    started = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        server.unref();
        port = server.address().port;
        resolve({ host: '127.0.0.1', port, url: `http://127.0.0.1:${port}` });
      });
    });
    return started;
  }

  async function close() {
    for (const s of sockets) { try { s.destroy(); } catch (e) {} }
    sockets.clear();
    if (!started) return;
    await new Promise((resolve) => { try { server.close(() => resolve()); } catch (e) { resolve(); } });
    started = null;
    port = 0;
  }

  return { start, close, stats, get port() { return port; } };
}

module.exports = { createEgressProxy };
