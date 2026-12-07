'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { SessionStore } = require('../lib/sessions');

class Socket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(raw) { this.sent.push(raw); }
  close() { this.readyState = 3; this.emit('close'); }
}
const store = options => new SessionStore({ limit: 2, graceMs: 1000, heartbeatMs: 0, ...options });

test('resume keeps logical session and does not buffer or replay commands', () => {
  const registry = store();
  const a = new Socket();
  const { session } = registry.claim(undefined, 'origin-a', a);
  const commands = [];
  session.on('message', raw => commands.push(raw));
  a.emit('message', '{"type":"key","key":"Enter"}');
  a.close();
  session.send('discarded offline update');
  const b = new Socket();
  const resumed = registry.claim(session.token, 'origin-a', b);
  assert.equal(resumed.session, session);
  assert.equal(resumed.resumed, true);
  assert.deepEqual(commands, ['{"type":"key","key":"Enter"}']);
  assert.deepEqual(b.sent, []);
  a.emit('message', '{"type":"key","key":"Enter"}');
  assert.equal(commands.length, 1);
  session.close();
});

// v0.107 同一用户的多个标签页同时复用一个会话：持有效令牌的第二条连接直接加入在线会话
//（此前抛 SESSION_BUSY，新标签页只能把旧连接挤下线或另起新会话）；恢复仍绑定 scope
test('a second connection with a valid token joins the live session; resume stays bound to scope', () => {
  const registry = store();
  const a = new Socket();
  const { session } = registry.claim(undefined, 'origin-a', a);
  const b = new Socket();
  const joined = registry.claim(session.token, 'origin-a', b);
  assert.equal(joined.session, session);
  assert.equal(joined.resumed, true);
  assert.equal(session.sockets.size, 2);
  assert.equal(session.readyState, 1);
  session.send('broadcast');
  assert.deepEqual(a.sent, ['broadcast']);
  assert.deepEqual(b.sent, ['broadcast']);
  assert.throws(() => registry.claim(session.token, 'origin-b', new Socket()), /SESSION_EXPIRED/);
  assert.throws(() => registry.claim('invalid', 'origin-a', new Socket()), /SESSION_EXPIRED/);
  // 关掉一条连接，会话仍在线；最后一条断开后才进入保留
  a.close();
  assert.equal(session.readyState, 1);
  assert.equal(session.socket, b);
  b.close();
  assert.equal(session.socket, null);
  session.close();
  assert.equal(registry.entries.size, 0);
});

// v0.107 "重新开始"结束整个会话：其余在线连接先收到终局通知再断开，令牌随即失效
test('release ends the whole session and notifies every attached connection', () => {
  const registry = store();
  const a = new Socket();
  const { session } = registry.claim(undefined, 'origin-a', a);
  const b = new Socket();
  registry.claim(session.token, 'origin-a', b);
  const closes = [];
  a.close = () => { a.readyState = 3; closes.push('a'); };
  b.close = () => { b.readyState = 3; closes.push('b'); };
  a.emit('message', '{"type":"release"}');
  assert.equal(session.closed, true);
  assert.deepEqual(closes.sort(), ['a', 'b']);
  for (const socket of [a, b]) {
    const notices = socket.sent.map(raw => JSON.parse(raw)).filter(message => message.type === 'error');
    assert.deepEqual(notices.map(message => message.code), ['SESSION_RELEASED']);
    assert.equal(notices[0].terminal, true);
  }
  assert.equal(registry.entries.size, 0);
  assert.throws(() => registry.claim(session.token, 'origin-a', new Socket()), /SESSION_EXPIRED/);
});

// v0.36 会话复用语义：grace（断线等待）会话不再占死上限——满额时逐最旧 grace
// 让新访客进来（此前刷新/关页数次即 SESSION_LIMIT，线上实测 8 次耗尽）；被逐
// 会话的令牌不可再恢复，正常过期路径保持原语义
test('detached sessions are evictable at limit (v0.36), expired token cannot resume', async () => {
  const registry = store({ limit: 1, graceMs: 30 });
  const socket = new Socket();
  const first = registry.claim(undefined, 'origin-a', socket).session;
  socket.close();
  assert.equal(first.socket, null);
  // 满额但唯一占位者处于 grace：新会话接管，旧会话被逐
  const second = registry.claim(undefined, 'origin-a', new Socket()).session;
  assert.ok(second && second !== first);
  assert.equal(first.closed, true);
  assert.equal(registry.entries.size, 1);
  assert.throws(() => registry.claim(first.token, 'origin-a', new Socket()), /SESSION_EXPIRED/);
  // 正常过期：detach 后超过 grace 自动关闭，令牌失效
  const closed = once(second, 'close');
  second.socket.close();
  let deadline;
  try {
    await Promise.race([closed, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('expiration timeout')), 2000); })]);
  } finally { clearTimeout(deadline); }
  assert.equal(registry.entries.size, 0);
  assert.throws(() => registry.claim(second.token, 'origin-a', new Socket()), /SESSION_EXPIRED/);
});

test('release terminates only the attached session and runs cleanup once', () => {
  const registry = store();
  const a = new Socket();
  const first = registry.claim(undefined, 'same-account', a).session;
  const second = registry.claim(undefined, 'same-account', new Socket()).session;
  assert.notEqual(first.token, second.token);
  let closed = 0;
  first.on('close', () => closed++);
  a.emit('message', '{"type":"release"}');
  first.close();
  assert.equal(closed, 1);
  assert.equal(second.readyState, 1);
  assert.equal(registry.entries.size, 1);
  second.close();
});

test('heartbeat terminates a silent transport and eventually reclaims its session', async () => {
  const registry = store({ heartbeatMs: 5, graceMs: 10 });
  const socket = new Socket();
  let pings = 0;
  socket.ping = () => { pings++; };
  socket.terminate = () => socket.close();
  const { session } = registry.claim(undefined, 'origin-a', socket);
  let deadline;
  try {
    await Promise.race([
      once(session, 'close'),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('heartbeat timeout')), 1000); }),
    ]);
  } finally { clearTimeout(deadline); }
  assert.equal(pings, 1);
  assert.equal(socket.readyState, 3);
  assert.equal(registry.entries.size, 0);
});
