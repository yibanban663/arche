'use strict';

const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');

// v0.107 一个会话可同时挂多条在线连接：同一浏览器的多个标签页复用同一个会话（看到同一个
// 服务端页面，哪个标签页都能操作），关掉其中一个不影响其余。此前一会话一连接，新标签页
// 只能把旧连接挤下线（v0.106 的"接管"）。广播类消息发给所有连接；只针对某一条连接的
// 应答（握手应答、活性 pong、恢复链路的首帧）由 'message' / 'resume' 事件带上来源连接
class Session extends EventEmitter {
  constructor(store, scope) {
    super();
    this.store = store;
    this.scope = scope;
    this.token = randomBytes(32).toString('base64url');
    this.sockets = new Set(); // 全部在线连接（含正在关闭的）
    this.socket = null; // 任一打开的连接；全部断开后为 null（"未在线"的判据）
    this.closed = false;
    this.expires = null;
    this.expiresAt = null;
    this.detachedAt = 0; // 最近一次全部连接断开的时刻（会话满额时按它淘汰最久未连的）
    this.heartbeats = new Map(); // 连接 -> 协议 ping 定时器
  }

  get readyState() {
    let worst = 3;
    for (const s of this.sockets) {
      if (s.readyState === 1) return 1;
      if (s.readyState < worst) worst = s.readyState;
    }
    return worst;
  }
  send(data) {
    for (const socket of this.sockets) {
      if (socket.readyState !== 1) continue;
      try { socket.send(data); } catch (e) {}
    }
  }
  attach(socket) {
    clearTimeout(this.expires);
    this.expires = null;
    this.expiresAt = null;
    this.sockets.add(socket);
    if (!this.socket) this.socket = socket;
    let alive = true;
    const heartbeat = this.store.heartbeatMs > 0 ? setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      alive = false;
      socket.ping();
    }, this.store.heartbeatMs) : null;
    heartbeat?.unref();
    if (heartbeat) this.heartbeats.set(socket, heartbeat);
    socket.on('pong', () => { alive = true; });
    socket.on('error', () => {});
    socket.on('message', raw => {
      if (!this.sockets.has(socket) || this.closed) return;
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message?.type === 'release') { this.release(); return; }
      this.emit('message', raw, socket);
    });
    socket.once('close', () => {
      const beat = this.heartbeats.get(socket);
      if (beat) { clearInterval(beat); this.heartbeats.delete(socket); }
      if (!this.sockets.delete(socket) || this.closed) return;
      this.socket = [...this.sockets].find((s) => s.readyState === 1) || null;
      if (this.socket) return; // 还有别的标签页在线，会话照常
      this.detachedAt = Date.now();
      this.emit('detach');
      // v0.107 保留期 0 = 不按时间回收（访客没关页面就不丢会话），只由会话满额淘汰
      const graceMs = this.store.graceMs;
      if (!(graceMs > 0)) return;
      this.expiresAt = this.detachedAt + graceMs;
      this.expires = setTimeout(() => this.close(), graceMs);
      this.expires.unref();
    });
  }

  // v0.40 F2：resume 令牌一次性轮换——被窃取的旧令牌至多可用一次（认领即
  // 换新，新令牌只随 session 消息下发给当前在线连接；旧值立刻从索引失效）
  rotateToken() {
    this.store.entries.delete(this.token);
    this.token = randomBytes(32).toString('base64url');
    this.store.entries.set(this.token, this);
    return this.token;
  }

  // v0.107 访客在任一标签页点"重新开始"：其余标签页先收到终局通知再断开——客户端据此停在
  // "重新开始"上，不会各自悄悄新建会话
  release() {
    if (this.closed) return;
    for (const socket of this.sockets) {
      try { if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'error', code: 'SESSION_RELEASED', terminal: true, msg: '会话已结束（在其他标签页点了"重新开始"）' })); } catch (e) {}
    }
    this.close(4003, 'session released');
  }

  close(code = 1000, reason = 'session ended') {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expires);
    for (const beat of this.heartbeats.values()) clearInterval(beat);
    this.heartbeats.clear();
    this.store.entries.delete(this.token);
    const sockets = [...this.sockets];
    this.sockets.clear();
    this.socket = null;
    for (const socket of sockets) {
      try { socket.close(code, reason); } catch (e) { try { socket.terminate(); } catch (e2) {} }
    }
    this.emit('close');
  }
}

class SessionStore {
  constructor({ limit, graceMs = 60000, heartbeatMs = 10000 }) {
    this.entries = new Map();
    this.limit = limit;
    this.graceMs = graceMs;
    this.heartbeatMs = heartbeatMs;
  }

  claim(token, scope, socket) {
    let session;
    if (token !== undefined) {
      session = typeof token === 'string' && this.entries.get(token);
      if (session && session.expiresAt !== null && session.expiresAt <= Date.now()) session.close();
      if (!session || session.closed || session.scope !== scope) throw new Error('SESSION_EXPIRED');
      // v0.107 会话在线时新连接直接加入（多标签页复用同一会话），不再有"原连接尚未释放"/
      // "接管"两种状态
    } else {
      if (this.entries.size >= this.limit) {
        // v0.36 会话复用：entries 含保留中（断线等待恢复）会话——它们不该占死
        // 上限（刷新/关页 8 次即耗尽）。满额时先逐最久未连的保留会话，仅当全部
        // 活跃（有 socket）才真正拒绝
        let oldest = null;
        for (const s of this.entries.values()) {
          if (s.socket === null && !s.closed) {
            if (!oldest || s.detachedAt < oldest.detachedAt) oldest = s;
          }
        }
        if (!oldest) throw new Error('SESSION_LIMIT');
        try { oldest.close(1001, 'session evicted (limit)'); } catch (e) {}
      }
      session = new Session(this, scope);
      this.entries.set(session.token, session);
    }
    session.attach(socket);
    return { session, resumed: token !== undefined };
  }
}

module.exports = { SessionStore, Session }; // v0.150 Session：共看页的宿主会话直接建，不登记进会话表
