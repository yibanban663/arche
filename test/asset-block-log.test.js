'use strict';
// v0.141 /m 代取被挡下时，网关日志记一行上游状态：
// 此前访客端只看到一律的 403 "asset allowlist"，上游到底是 404 还是 403、响应类型对不对，日志里无从查
//（排查 Vue 中文站图片裂开时，是抓访客端请求才发现地址被改坏成了 /m/…/https://…）。
// 日志只带主机名与路径末尾，不带查询串；同一“状态 + 路径尾”只记第一次与之后每 50 次
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createMirror } = require('..');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');
const origin = http.createServer((req, res) => {
  const p = req.url.split('?')[0];
  if (p === '/missing.png') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
  if (p === '/page.png') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<html><script>1</script></html>'); return; }
  if (p === '/forbidden.png') { res.writeHead(403, { 'content-type': 'text/html' }); res.end('no'); return; }
  if (p === '/ok.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return; }
  res.writeHead(404); res.end();
});
origin.listen(0, '127.0.0.1');
const lookup = (hostname, options, cb) => {
  if (typeof options === 'function') cb = options;
  if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
};
test.after(async () => { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); });

function get(url) {
  return new Promise((resolve) => {
    http.get(url, (res) => {
      const body = [];
      res.on('data', (c) => body.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(body).toString() }));
    }).on('error', (e) => resolve({ status: 0, body: '', err: e.message }));
  });
}

test('v0.141: a blocked asset proxy request logs the upstream status and type once, without the query string', { timeout: 20000 }, async (t) => {
  if (!origin.listening) await once(origin, 'listening');
  const site = 'http://site.test:' + origin.address().port;
  const logs = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:1/', browserPoolSize: 0, logger: { log(l) { logs.push(String(l)); } }, allowedOrigins: [site], requestOptions: () => ({ lookup }) });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => { await mirror.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const asset = (name) => get('http://127.0.0.1:' + server.address().port + '/m/o/' + Buffer.from(site).toString('base64url') + name);
  const blocked = (logs) => logs.filter((l) => l.startsWith('[masset] blocked '));

  // 上游 404 / 上游 200 但类型是页面 / 上游 403：访客端都是同一句 403 asset allowlist，日志里要分得清
  for (const name of ['/missing.png', '/page.png', '/forbidden.png']) {
    const r = await asset(name);
    assert.equal(r.status, 403, name); assert.equal(r.body, 'asset allowlist', name);
  }
  let lines = blocked(logs);
  assert.equal(lines.length, 3, '每个被挡下的地址记一行');
  assert.ok(lines.some((l) => l.includes('upstream=404 site.test:' + origin.address().port + ' …/missing.png type=text/plain')), lines.join(' | '));
  assert.ok(lines.some((l) => l.includes('upstream=200 site.test:' + origin.address().port + ' …/page.png type=text/html; charset=utf-8')), lines.join(' | '));
  assert.ok(lines.some((l) => l.includes('upstream=403 site.test:' + origin.address().port + ' …/forbidden.png type=text/html')), lines.join(' | '));

  // 同一个地址再失败两次：不再重复记
  for (let i = 0; i < 2; i++) assert.equal((await asset('/missing.png')).status, 403);
  assert.equal(blocked(logs).length, 3, '同一状态 + 路径尾只记第一次');

  // 正常下发的资产不记
  assert.equal((await asset('/ok.png')).status, 200);
  assert.equal(blocked(logs).length, 3);

  // 查询串不进日志
  assert.equal((await asset('/missing.png?token=SECRET-TOKEN-123')).status, 403);
  assert.ok(!logs.some((l) => l.includes('SECRET-TOKEN-123')), '日志里不出现查询串');
});
