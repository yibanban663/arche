'use strict';
// 大的回答按访客浏览器收得下的压着发：收得下 br 的给 br，只收得下 gzip 的给 gzip，都不收的原样给。
//   同一份东西压一次、留着用：先后用几种问法要，各自都是对的。不启动浏览器（只登录一次、收一页）。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { startStack } = require('../support/stack');

// 要一回，回的是字节、状态码、应答头。encoding = 浏览器说自己收得下哪种压缩（不给就是不收）
const get = (stack, p, encoding, cookie) => new Promise((resolve, reject) => {
  const r = http.request({ hostname: '127.0.0.1', port: new URL(stack.url).port, path: p, headers: Object.assign({}, encoding ? { 'accept-encoding': encoding } : {}, cookie ? { cookie } : {}) }, (res) => {
    const ch = [];
    res.on('data', (c) => ch.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(ch) }));
  });
  r.on('error', reject);
  r.end();
});

test('a big answer is sent the way the visitor’s browser takes it: br when it takes br (the smaller one), gzip when it only takes gzip, as it is when it takes neither — and the same thing asked for in several ways is right every time', { timeout: 300000 }, async (t) => {
  const stack = await startStack({});
  t.after(() => stack.stop());
  const page = await get(stack, '/login');
  const src = /<script src="(\/rbi-[0-9A-Za-z]+\.js)"/.exec(page.body.toString('utf8'));
  assert.ok(src, 'the login page refers to the fixed script' + stack.tail());

  const plain = await get(stack, src[1]);
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined, 'one that takes nothing compressed gets it as it is');
  assert.ok(plain.body.length > 20000, 'the script is big enough to be worth compressing (' + plain.body.length + ' bytes)');

  const br = await get(stack, src[1], 'br');
  assert.equal(br.headers['content-encoding'], 'br', 'one that takes br gets br');
  assert.deepEqual(zlib.brotliDecompressSync(br.body), plain.body, 'and it is the same script');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  const gz = await get(stack, src[1], 'gzip');
  assert.equal(gz.headers['content-encoding'], 'gzip', 'one that takes only gzip gets gzip');
  assert.deepEqual(zlib.gunzipSync(gz.body), plain.body);
  const both = await get(stack, src[1], 'gzip, br');
  assert.equal(both.headers['content-encoding'], 'br', 'one that takes both gets br');
  assert.deepEqual(zlib.brotliDecompressSync(both.body), plain.body);
  const odd = await get(stack, src[1], 'identity');
  assert.equal(odd.headers['content-encoding'], undefined, 'one that says it takes only identity gets it as it is');
  assert.deepEqual(odd.body, plain.body);
  assert.ok(br.body.length <= plain.body.length * 0.4, 'br takes it to less than 40% of what it was (' + br.body.length + ' of ' + plain.body.length + ')');
  assert.ok(br.body.length < gz.body.length, 'and br is smaller than gzip (' + br.body.length + ' vs ' + gz.body.length + ')');
  const after = await get(stack, src[1]);
  assert.equal(after.headers['content-encoding'], undefined, 'after all that, one that takes nothing compressed still gets it as it is');
  assert.deepEqual(after.body, plain.body);

  // 小的不压（合成站点的页面文档不到 2 KB）：说收得下 br 也原样给，和不说一样
  const who = await stack.login('admin2');
  const doc = await get(stack, '/projects', null, who.cookie);
  assert.equal(doc.status, 200, 'he opens the list' + stack.tail());
  assert.ok(doc.body.length < 2048, 'the document of the synthetic site is small (' + doc.body.length + ' bytes)');
  const docBr = await get(stack, '/projects', 'br', who.cookie);
  assert.equal(docBr.status, 200, stack.tail());
  assert.equal(docBr.headers['content-encoding'], undefined, 'a small document is not worth compressing: it goes as it is');
  assert.deepEqual(docBr.body, doc.body);
});
