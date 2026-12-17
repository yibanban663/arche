'use strict';
// 正文里的样式块里的地址改写（RBI_STYLE_URLS，缺省关）：页面的脚本写在 body 里的 <style>，里面的地址访客的浏览器照哪一种写法去要。
// 缺省（老做法）：这一份原样带走——访客的浏览器照源站的写法去要（同站的碰巧能要到：资源入口认得同一条路；别家地址的直接找上门）。
// 开着：照样式正文那一份的规矩改写（同站的 → /m/…，相对的按这一页的地址算），访客的浏览器只按改写过的写法去要。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until } = require('../support/stack');

// 一个登录的人向边缘要 /styles（合成站点的样式块页：body 里一个 <style>，字体地址写着 /fonts/…，背景图地址写着相对的 img/…）
async function styled(stack) {
  const who = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/styles' } });
  assert.equal(r.status, 200, 'he asks for the page with the style block' + stack.tail());
  assert.equal(r.json.ok, true, stack.tail());
  return { who, doc: r.json };
}
const block = (html) => (/<style[^>]*>([^<]*)<\/style>/.exec(String(html)) || [])[1] || '';
const askedFonts = (page) => page.evaluate(() => performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => /fonts\/f\.woff2|img\/q\.png$/.test(p)).sort());

test('off (the default): the style block in the body goes along as it is — the addresses in it are the origin\u2019s own writing, as before', { timeout: 300000 }, async () => {
  const stack = await startStack({ noShapes: true });
  try {
    const { doc } = await styled(stack);
    const b = block(doc.html);
    assert.ok(b.includes('url(/fonts/f.woff2)'), 'the font, the way the origin writes it' + JSON.stringify(b));
    assert.ok(b.includes('url(img/q.png)'), 'the background picture, relative, the way the origin writes it');
    assert.match(String(doc.css), /url\((['"]?)\/m\/fonts\/f\.woff2\1\)/, 'the style text (which travels in its own field) has it rewritten, as before');
  } finally { await stack.stop(); }
});

test('on: the addresses in the style block in the body are rewritten the way the style text has always been — and in a real browser that is the only writing asked for', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true, styleUrls: true });
  t.after(() => stack.stop());
  const { who, doc } = await styled(stack);
  const b = block(doc.html);
  assert.match(b, /url\((['"]?)\/m\/fonts\/f\.woff2\1\)/, 'the font, rewritten');
  assert.match(b, /url\((['"]?)\/m\/img\/q\.png\1\)/, 'the background picture, relative, resolved against this page and rewritten');
  assert.doesNotMatch(b, /url\((['"]?)\/fonts\/f\.woff2\1?/, 'nothing left in the origin\u2019s own writing' + JSON.stringify(b));
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  await page.goto(stack.url + '/styles', { waitUntil: 'load', timeout: 60000 });
  await until(async () => page.evaluate(() => (document.querySelector('#bs') ? true : null)), 30000, 100);
  await page.evaluate(() => document.fonts.ready.then(() => true));
  await new Promise((done) => setTimeout(done, 1500)); // 两样都可能要：等一会儿，让按老写法去的那一种也有机会出现
  assert.deepEqual(await askedFonts(page), ['/m/fonts/f.woff2', '/m/img/q.png'], 'asked for in the rewritten writing only');
  const bg = await page.evaluate(() => getComputedStyle(document.querySelector('#bs')).backgroundImage);
  assert.match(bg, /\/m\/img\/q\.png/, 'the background picture\u2019s address as the browser has it');
});
