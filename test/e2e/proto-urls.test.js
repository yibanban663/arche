'use strict';
// 没有协议的地址（//host/…）里的改写（RBI_PROTO_URLS，缺省关）：合成站点 /proto 页的正文里一张 <img src="//<源站主机>/img/q.png"> 和一个 style 属性里的 url(//<源站主机>/img/q.png)。
//   缺省（老做法）：两个都不改写——到了边缘的净化那一步，// 开头的地址当外站地址去掉：图片没有地址、样式里的地址也没了。
//   开着：两个都照同一条规矩改写成 /m/…；真浏览器里图片加载出来，只按改写过的写法去要。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until } = require('../support/stack');

async function protoed(stack) {
  const who = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/proto' } });
  assert.equal(r.status, 200, 'he asks for the page with the protocol-relative addresses' + stack.tail());
  assert.equal(r.json.ok, true, stack.tail());
  return { who, doc: r.json };
}
const imgTag = (html) => (/<img[^>]*\bid="pi"[^>]*>/.exec(String(html)) || [])[0] || '';

test('off (the default): the protocol-relative addresses are not rewritten, and the edge cleaner takes them out — the picture has no address, as before', { timeout: 300000 }, async () => {
  const stack = await startStack({ noShapes: true });
  try {
    const { doc } = await protoed(stack);
    const img = imgTag(doc.html);
    assert.ok(img, 'the picture tag is on the page' + stack.tail());
    assert.doesNotMatch(img, /\bsrc=/, 'no address left on the picture: the protocol-relative one was taken out as an outside address' + stack.tail());
    assert.doesNotMatch(String(doc.html), /\/m\/img\/q\.png/, 'nothing was rewritten to the asset proxy');
  } finally { await stack.stop(); }
});

test('on: both addresses are rewritten the way the rest have always been — and in a real browser the picture loads from the rewritten address only', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true, protoUrls: true });
  t.after(() => stack.stop());
  const { who, doc } = await protoed(stack);
  const img = imgTag(doc.html);
  assert.match(img, /\bsrc="\/m\/img\/q\.png"/, 'the picture, rewritten' + JSON.stringify(img));
  assert.match(String(doc.html), /url\((['"]?)\/m\/img\/q\.png\1\)/, 'the style attribute, rewritten');
  assert.doesNotMatch(String(doc.html), /url\((['"]?)\/\//, 'nothing left in the protocol-relative writing');
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  await page.goto(stack.url + '/proto', { waitUntil: 'load', timeout: 60000 });
  await until(async () => page.evaluate(() => { const i = document.querySelector('#pi'); return !!(i && i.complete && i.naturalWidth > 0); }), 30000, 100);
  const asked = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => /img\/q\.png$/.test(p)));
  assert.deepEqual(asked, ['/m/img/q.png'], 'asked for in the rewritten writing only');
  const bg = await page.evaluate(() => getComputedStyle(document.querySelector('#pb')).backgroundImage);
  assert.match(bg, /\/m\/img\/q\.png/, 'the style attribute\u2019s address as the browser has it');
});
