'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { parseRedisUrl, encodeCmd, parseResp, createRedisClient } = require('../../edge/lib/redis');
const { deriveKey, sealJson, openJson, serializeSession, deserializeSession, createStateStore } = require('../../edge/lib/statestore');

function startMockRedis(password = '') {
  const kv = new Map();
  const subs = new Map(); // channel -> Set<socket>
  const encBulk = (s) => s === null ? '$-1\r\n' : '$' + Buffer.byteLength(s, 'utf8') + '\r\n' + s + '\r\n';
  const conns = new Set();
  const server = net.createServer((sock) => {
    conns.add(sock);
    sock.on('close', () => conns.delete(sock));
    let buf = Buffer.alloc(0);
    let authed = !password;
    let db = 0;
    const keyOf = (k) => db + ':' + k;
    sock.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const p = parseResp(buf);
      buf = p.rest;
      for (const req of p.values) {
        if (!Array.isArray(req) || !req.length) continue;
        const cmd = String(req[0]).toUpperCase();
        if (cmd === 'AUTH') {
          const pass = req.length >= 3 ? req[2] : req[1];
          if (pass === password) { authed = true; sock.write('+OK\r\n'); }
          else sock.write('-WRONGPASS invalid\r\n');
          continue;
        }
        if (!authed) { sock.write('-NOAUTH required\r\n'); continue; }
        if (cmd === 'SELECT') { db = Number(req[1]) || 0; sock.write('+OK\r\n'); }
        else if (cmd === 'PING') sock.write('+PONG\r\n');
        else if (cmd === 'GET') sock.write(encBulk(kv.has(keyOf(req[1])) ? kv.get(keyOf(req[1])) : null));
        else if (cmd === 'SET') { kv.set(keyOf(req[1]), String(req[2])); sock.write('+OK\r\n'); }
        else if (cmd === 'DEL') { const existed = kv.delete(keyOf(req[1])) ? 1 : 0; sock.write(':' + existed + '\r\n'); }
        else if (cmd === 'SUBSCRIBE') {
          for (let i = 1; i < req.length; i++) {
            const ch = String(req[i]);
            if (!subs.has(ch)) subs.set(ch, new Set());
            subs.get(ch).add(sock);
            sock.write('*3\r\n$9\r\nsubscribe\r\n' + encBulk(ch) + ':1\r\n');
          }
        } else if (cmd === 'PUBLISH') {
          const ch = String(req[1]), msg = String(req[2]);
          const targets = subs.get(ch) || new Set();
          for (const ts of targets) {
            if (!ts.destroyed) ts.write('*3\r\n$7\r\nmessage\r\n' + encBulk(ch) + encBulk(msg));
          }
          sock.write(':' + targets.size + '\r\n');
        } else sock.write('-ERR unknown ' + cmd + '\r\n');
      }
    });
    sock.on('close', () => { for (const set of subs.values()) set.delete(sock); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      port: server.address().port,
      kv,
      close: () => new Promise((r) => { for (const c of conns) { try { c.destroy(); } catch (e) {} } server.close(r); }),
    });
  }));
}

test('RESP2 parser handles split chunks, coalesced frames, UTF-8 Chinese strings, nil, and errors', () => {
  const raw = Buffer.concat([
    Buffer.from('+OK\r\n:42\r\n$-1\r\n-ERR boom\r\n'),
    encodeCmd(['SET', 'k', '中文会话值']),
  ]);
  // Feed byte-by-byte / partial chunks
  const half1 = raw.subarray(0, 17);
  const half2 = raw.subarray(17);
  const p1 = parseResp(half1);
  const p2 = parseResp(Buffer.concat([p1.rest, half2]));
  const all = p1.values.concat(p2.values);
  assert.equal(all[0], 'OK');
  assert.equal(all[1], 42);
  assert.equal(all[2], null);
  assert.ok(all[3] instanceof Error && all[3].message.includes('ERR boom'));
  assert.deepEqual(all[4], ['SET', 'k', '中文会话值']);

  const u = parseRedisUrl('redis://:my%20pass@127.0.0.1:6380/7');
  assert.equal(u.password, 'my pass');
  assert.equal(u.port, 6380);
  assert.equal(u.db, 7);
});

test('AES-256-GCM session sealing hides all plaintext cookies/JWTs and rejects tampered blobs or wrong keys', () => {
  const k1 = deriveKey('secret-key-alpha-0123456789');
  const k2 = deriveKey('secret-key-other-0123456789');
  const sess = {
    sid: 's0w0-' + 'a'.repeat(48),
    token: 'eyJhbGciOiJIUzI1NiJ9.REAL_JWT_SECRET.sig',
    cookies: new Map([['JSESSIONID', 'TOP_SECRET_COOKIE_999']]),
    fakeStorage: { auth_token: 'xy_tok_fake' },
    tokenSwaps: [['xy_tok_fake', 'REAL_LS_TOKEN_888']],
    user: { username: 'alice', role: 'admin' },
    owner: 'alice',
    at: Date.now(),
  };
  const blob = sealJson(k1, serializeSession(sess));
  assert.ok(blob.startsWith('enc1.'));
  assert.ok(!blob.includes('TOP_SECRET_COOKIE_999'));
  assert.ok(!blob.includes('REAL_JWT_SECRET'));
  assert.ok(!blob.includes('REAL_LS_TOKEN_888'));

  const restored = deserializeSession(openJson(k1, blob));
  assert.equal(restored.sid, sess.sid);
  assert.equal(restored.token, sess.token);
  assert.equal(restored.cookies.get('JSESSIONID'), 'TOP_SECRET_COOKIE_999');
  assert.deepEqual(restored.tokenSwaps, sess.tokenSwaps);
  assert.equal(openJson(k2, blob), null, 'wrong key must fail GCM verification');
  assert.equal(openJson(k1, blob.slice(0, -4) + 'AAAA'), null, 'tampered ciphertext must fail GCM verification');
});

test('createStateStore syncs encrypted sessions and Pub/Sub manifest/logout across two independent nodes', async (t) => {
  const mock = await startMockRedis('rbi-pass-123');
  t.after(() => mock.close());
  const url = `redis://:rbi-pass-123@127.0.0.1:${mock.port}/7`;
  const sA = createStateStore({ redisUrl: url, secret: 'cluster-secret-0123456789', prefix: 't1:', nodeId: 'nodeA' });
  const sB = createStateStore({ redisUrl: url, secret: 'cluster-secret-0123456789', prefix: 't1:', nodeId: 'nodeB' });
  t.after(() => { sA.close(); sB.close(); });

  const eventsB = [];
  sB.onSync((ev) => eventsB.push(ev));
  await new Promise((r) => setTimeout(r, 80));

  // Save session on Node A -> load on Node B
  const sid = 's0w0-' + 'b'.repeat(48);
  const ok = await sA.saveSession({ sid, token: 'tok_secret_42', cookies: new Map([['sid', 'ck_secret_42']]), user: { username: 'bob', role: 'admin' }, owner: 'bob', at: Date.now() }, 60000);
  assert.equal(ok, true);
  // Confirm Redis raw value is encrypted!
  const rawStored = mock.kv.get('7:t1:sess:' + sid);
  assert.ok(rawStored && rawStored.startsWith('enc1.') && !rawStored.includes('tok_secret_42') && !rawStored.includes('ck_secret_42'));

  const loadedOnB = await sB.loadSession(sid);
  assert.equal(loadedOnB.token, 'tok_secret_42');
  assert.equal(loadedOnB.cookies.get('sid'), 'ck_secret_42');

  // Manifest Pub/Sub sync A -> B
  await sA.saveJson('manifest', { learn: false, rules: { 'GET /api/items': { n: 2 } } });
  await sA.deleteSession(sid);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(eventsB.some((e) => e.kind === 'manifest'), 'Node B received manifest sync event');
  assert.ok(eventsB.some((e) => e.kind === 'logout' && e.sid === sid), 'Node B received logout broadcast');
  assert.equal(await sB.loadSession(sid), null, 'deleted session gone from Redis');
});
