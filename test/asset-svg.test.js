'use strict';
// v0.137 /m 代取的响应口径：
//   .svg（image/svg+xml）照常下发并带 CSP 沙箱——此前被当成 xml 数据文档一律 403，站点的 svg 图片全是裂图
//   assetStrictTypes   响应类型必须与资产扩展名一致（网关原内核的口径），路径里带 ';' 的不代理
//   无缓存路径的样式表也写响应头（原先没有 content-type，浏览器会按 MIME 检查拒掉）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createMirror } = require('..');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#08c"/></svg>');
const SVG_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";
const FILES = {
  '/logo.svg': ['image/svg+xml', SVG],
  '/logo-plain.svg': ['image/svg+xml; charset=utf-8', SVG],
  '/page.svg': ['text/html', '<html><script>1</script></html>'], // 挂着 svg 名的页面
  '/data.svg': ['text/xml', '<svg/>'], // 当 xml 数据下发的 svg
  '/fake.png': ['image/svg+xml', SVG], // 图片名、SVG 内容
  '/a.png': ['image/png', PNG],
  '/text.png': ['text/plain', 'hello'],
  '/none.png': ['', 'raw'],
  '/f.ttf': ['application/octet-stream', 'font'],
  '/s.css': ['text/css; charset=utf-8', 'body{color:red}'],
  '/oct.css': ['application/octet-stream', 'body{}'],
  '/v.mp4': ['video/mp4', 'mp4'],
  '/x.php;a.css': ['text/css', 'body{}'],
  '/x.php%3ba.css': ['text/css', 'body{}'],
};
const hits = [];
const origin = http.createServer((req, res) => {
  const file = FILES[req.url.split('?')[0]];
  hits.push(req.url);
  if (!file) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, file[0] ? { 'content-type': file[0] } : {});
  res.end(file[1]);
});
origin.listen(0, '127.0.0.1');
let site = ''; // http://site.test:<端口>：这个域名解析不出来，靠宿主给的 lookup 指到本机
const lookup = (hostname, options, cb) => {
  if (typeof options === 'function') cb = options;
  if (options && options.all) cb(null, [{ address: '127.0.0.1', family: 4 }]); else cb(null, '127.0.0.1', 4);
};
test.after(async () => { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); });

async function host(t, options) {
  if (!origin.listening) await once(origin, 'listening');
  site = 'http://site.test:' + origin.address().port;
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:1/', browserPoolSize: 0, logger: { log() {} }, allowedOrigins: [site], requestOptions: () => ({ lookup }), ...options });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => { await mirror.close(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, asset: (name) => get(base + '/m/o/' + Buffer.from(site).toString('base64url') + name) };
}
function get(url) {
  return new Promise((resolve) => {
    http.get(url, (res) => {
      const body = [];
      res.on('data', (c) => body.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(body).toString() }));
    }).on('error', (e) => resolve({ status: 0, headers: {}, body: '', err: e.message }));
  });
}
const refused = (r) => { assert.equal(r.status, 403); assert.equal(r.body, 'asset allowlist'); assert.equal(r.headers['content-security-policy'], undefined, '被拒的响应不带 CSP'); };

test('v0.137 /m 代取下发 SVG：image/svg+xml 不再按 xml 拒掉，带 CSP 沙箱原样下发；缺省口径不变', { timeout: 20000 }, async (t) => {
  const { asset } = await host(t, {});
  const logo = await asset('/logo.svg');
  assert.equal(logo.status, 200);
  assert.equal(logo.headers['content-type'], 'image/svg+xml');
  assert.equal(logo.headers['content-security-policy'], SVG_CSP);
  assert.equal(logo.headers['x-content-type-options'], 'nosniff');
  assert.equal(logo.headers['cache-control'], 'public, max-age=300', '未与会话绑定时缓存头照旧');
  assert.equal(logo.body, SVG.toString(), '内容原样，不解析不剔除');
  const plain = await asset('/logo-plain.svg?v=3');
  assert.equal(plain.status, 200, '带查询串的 svg');
  assert.equal(plain.headers['content-security-policy'], SVG_CSP);
  assert.equal(plain.body, SVG.toString());
  for (const name of ['/page.svg', '/data.svg', '/fake.png']) refused(await asset(name));
  const png = await asset('/a.png');
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-security-policy'], undefined, '位图不带 CSP');
  assert.equal(png.headers['content-type'], 'image/png');
  // 缺省不做类型对账：原行为不变
  assert.equal((await asset('/text.png')).headers['content-type'], 'text/plain');
  assert.equal((await asset('/none.png')).status, 200);
  assert.equal((await asset('/x.php;a.css')).status, 200);
  const css = await asset('/s.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8', '无缓存路径的样式表也写 content-type');
  assert.equal(css.headers['x-content-type-options'], 'nosniff');
  assert.equal(css.headers['cache-control'], 'public, max-age=300');
});

test('v0.137 assetStrictTypes：响应类型必须与扩展名一致；字体可以是 octet-stream；路径里带 ; 的不代理', { timeout: 20000 }, async (t) => {
  const { asset } = await host(t, { assetStrictTypes: true });
  for (const name of ['/text.png', '/none.png', '/oct.css', '/x.php;a.css', '/x.php%3ba.css', '/page.svg', '/data.svg', '/fake.png']) refused(await asset(name));
  assert.ok(hits.includes('/x.php%3ba.css'), '对账发生在源站应答之后');
  for (const name of ['/a.png', '/f.ttf', '/s.css', '/v.mp4']) assert.equal((await asset(name)).status, 200, name);
  const logo = await asset('/logo.svg');
  assert.equal(logo.status, 200, '类型对得上的 svg 照常下发');
  assert.equal(logo.headers['content-security-policy'], SVG_CSP);
  assert.equal(logo.body, SVG.toString());
});

test('v0.137 开着资产缓存时：首次与缓存命中的 SVG 都带 CSP，命中不再回源', { timeout: 20000 }, async (t) => {
  const { asset } = await host(t, { originAssetCacheMb: 4 });
  const first = await asset('/logo.svg');
  assert.equal(first.status, 200);
  assert.equal(first.headers['content-security-policy'], SVG_CSP);
  const before = hits.length;
  const again = await asset('/logo.svg');
  assert.equal(again.status, 200);
  assert.equal(again.headers['content-security-policy'], SVG_CSP, '缓存命中也带 CSP');
  assert.equal(again.headers['content-type'], 'image/svg+xml');
  assert.equal(again.body, SVG.toString());
  assert.equal(hits.length, before, '命中没有回源');
  assert.equal((await asset('/a.png')).headers['content-security-policy'], undefined);
});
