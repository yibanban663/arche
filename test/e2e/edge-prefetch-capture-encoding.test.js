'use strict';
// 先替访客收一页备着的那几份回答，页面大到值得压缩、浏览器又说自己收得下压缩的时候，也得是 200、压好了的（docs/EDGE.md“预取”，RBI_PREFETCH_CAPTURE）：
//   ① 他真要某一页时正好接上正在替他收的那一回（got.spec）；② 换上去之后固定脚本再要回来的那一份（带着 real 来要）。
//   v0.61.0 里这一行把“压一次”的那个函数传成了别的，这样的回答全回 500：浏览器里收得下压缩、页面又大到 2 KB 以上才碰得到，合成站点的页平时太小，
//   所以以前的用例没看见。这里不启动浏览器：直接发请求，带上浏览器那样的 accept-encoding，样式垫长（cssPad）让回答够大。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { startStack, sleep } = require('../support/stack');

// 要一回，回的是字节、状态码、应答头和解开来的正文。encoding = 浏览器说自己收得下哪种压缩
function post(stack, encoding, cookie, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request({ hostname: '127.0.0.1', port: new URL(stack.url).port, method: 'POST', path: '/rbi/page', headers: Object.assign({ 'content-type': 'application/json', 'content-length': data.length }, encoding ? { 'accept-encoding': encoding } : {}, cookie ? { cookie } : {}) }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(ch), enc = res.headers['content-encoding'];
        let text = raw;
        try { if (enc === 'gzip') text = zlib.gunzipSync(raw); else if (enc === 'br') text = zlib.brotliDecompressSync(raw); } catch (e) {}
        let json = null;
        try { json = JSON.parse(text.toString('utf8')); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json, decoded: text.length > 0 && (text.length !== raw.length || !enc) });
      });
    });
    r.on('error', reject);
    r.end(data);
  });
}
const wholeOf = async (stack) => (await stack.admin('GET', '/rbi/admin/state')).json;

test('collected ahead of time and big enough to be worth compressing: the copy handed out from the capture under way and the one asked for with real come back 200, compressed, whole', { timeout: 600000 }, async (t) => {
  const stack = await startStack({ prefetch: true, prefetchCapture: true, prefetchTtlMs: 8000 });
  t.after(() => stack.stop());
  stack.origin.st.cssPad = 200; // 每一页的回答都带着样式：大到值得压缩
  const first = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: first.cookie, body: { path: '/admin' } });
  assert.equal(r.json.ok, true, 'learn the page' + stack.tail());
  assert.equal((await stack.admin('POST', '/rbi/admin/learn', { on: false })).status, 200);
  assert.equal((await stack.admin('POST', '/rbi/admin/per-person', { page: '/admin', on: true })).status, 200, 'collected per person: no shape is used');
  await sleep(5500); // 学清单时留给他的那一页到期
  const a1 = await stack.login('admin1');

  // ① 他真要这一页，正好接上正在替他收的那一回
  const warming = post(stack, 'gzip', a1.cookie, { path: '/admin', warm: true });
  await sleep(150);
  const joined = await post(stack, 'gzip', a1.cookie, { path: '/admin' });
  const w = await warming;
  assert.equal(w.status, 200, 'asked for ahead of time' + stack.tail());
  assert.equal(w.json.real, true);
  assert.ok(Buffer.byteLength(JSON.stringify(w.json)) >= 2048, 'the answer is big enough to be compressed: ' + Buffer.byteLength(JSON.stringify(w.json)) + ' ' + Object.keys(w.json).map((k) => k + ':' + String(w.json[k] === undefined ? '-' : w.json[k]).length).join(','));
  assert.equal(joined.status, 200, 'the page he asked for, from the capture under way' + stack.tail());
  assert.equal(joined.headers['content-encoding'], 'gzip', 'compressed the way the browser takes it');
  assert.equal(joined.decoded, true, 'and it opens again whole');
  assert.equal(joined.json && joined.json.ok, true);
  assert.equal(joined.json.real, true, 'as it was collected');
  assert.ok(joined.raw.length < Buffer.byteLength(JSON.stringify(joined.json)), 'smaller on the wire than it is');

  // ② 换上去之后固定脚本再要回来的那一份（带着 real 来要的）
  const back = await post(stack, 'br', a1.cookie, { path: '/admin', refresh: true, real: true });
  assert.equal(back.status, 200, 'asked for again with real' + stack.tail());
  assert.equal(back.headers['content-encoding'], 'br');
  assert.equal(back.decoded, true);
  assert.equal(back.json && back.json.ok, true);
  assert.match(String(back.json.h), /^[A-Za-z0-9]{12}$/, 'with the fingerprint of the page');
  assert.equal(back.json.real, undefined, 'an ordinary answer otherwise');
  assert.equal((await wholeOf(stack)).stats.renderFail, 0, 'nothing failed');
  assert.ok(!stack.logs.join('').includes('request failed'), 'no failed request in the edge log' + stack.tail());
});
