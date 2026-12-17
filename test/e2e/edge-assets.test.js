'use strict';
// 静态资源（docs/EDGE.md）：只给收过的页面、样式里引用到的站内文件——图片、图标文件、字体、样式、媒体。
// 源站的脚本文件、没有哪一页引用过的文件、名字像图片其实是个页面的、别的站的，一律不给。
// 第一条不开浏览器：看边缘对 /m/… 的应答；第二条在真浏览器里看画没画出来、要了什么
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until, PNG } = require('../support/stack');

// 一个登录的人向边缘要 /graphics（合成站点的图形页）：边缘照常为他收这一页，页面里引用到的文件从此在清单里
async function graphics(stack) {
  const who = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/graphics' } });
  assert.equal(r.status, 200, 'he asks for the page with the graphics' + stack.tail());
  assert.equal(r.json.ok, true, stack.tail());
  return { who, doc: r.json };
}

test('a picture, an icon file and a font that a collected page refers to are given through /m/ — and nothing else is: a file no page refers to, the origin’s script file, a page behind a picture’s name, a file of another host', { timeout: 300000 }, async () => {
  const stack = await startStack({ noShapes: true });
  try {
    const { doc } = await graphics(stack);
    assert.match(doc.html, /<img[^>]*id="pic"[^>]*src="\/m\/img\/q\.png"/, 'the engine wrote the picture’s address as /m/…');
    assert.match(doc.html, /<use[^>]*id="ic-a"[^>]*href="\/m\/icons\.svg#i"/, 'the icon file’s address written relative, with the number of the icon after #');
    assert.match(doc.html, /<use[^>]*id="ic-b"[^>]*href="\/m\/icons\.svg#i"/, 'and written from the root');
    assert.match(doc.html + doc.css, /url\("?\/m\/fonts\/f\.woff2"?\)/, 'the font’s address in the style block');
    const get = (p, headers) => stack.req('GET', p, { headers });
    const png = await get('/m/img/q.png');
    assert.equal(png.status, 200, png.status + stack.tail());
    assert.equal(png.headers['content-type'], 'image/png');
    assert.equal(Number(png.headers['content-length']), PNG.length, 'the picture itself, whole');
    assert.deepEqual({ nosniff: png.headers['x-content-type-options'], csp: png.headers['content-security-policy'], vary: png.headers.vary, cors: png.headers['access-control-allow-origin'] }, { nosniff: 'nosniff', csp: "default-src 'none'; style-src 'unsafe-inline'", vary: 'Accept-Encoding', cors: '*' }, 'opened as a document it may not run anything either');
    const svg = await get('/m/icons.svg');
    assert.equal(svg.status, 200, svg.status + stack.tail());
    assert.equal(svg.headers['content-type'], 'image/svg+xml');
    assert.ok(svg.text.includes('<symbol id="i"'), 'the icon file itself');
    const font = await get('/m/fonts/f.woff2');
    assert.deepEqual([font.status, font.headers['content-type'], font.text], [200, 'font/woff2', 'wOF2-only-a-marker'], 'a font of the origin goes through' + stack.tail());
    assert.equal((await get('/m/img/q.png', { 'accept-encoding': 'br, gzip' })).headers['content-encoding'], undefined, 'a picture is not compressed again');
    assert.equal((await get('/m/img/other.png')).status, 404, 'no page refers to it');
    assert.equal(stack.origin.st.hits['other-png'] || 0, 0, 'the edge did not even ask the origin for it');
    assert.equal((await get('/m/img/page.png')).status, 404, 'the origin gives a page behind that name: not a picture, not given');
    assert.equal((await get('/assets/app-' + stack.origin.st.shellJs + '.js')).status, 404, 'the origin’s script file');
    assert.equal((await get('/m/o/' + Buffer.from('http://elsewhere.example').toString('base64url') + '/img/q.png')).status, 404, 'a file of another host, in the engine’s rewritten form');
    assert.equal((await get('/img/../state/manifest.json')).status, 404, 'not through /m/');
    const head = await stack.req('HEAD', '/m/icons.svg');
    assert.deepEqual([head.status, head.text.length], [200, 0], 'HEAD: the headers, no body');
  } finally { await stack.stop(); }
});

test('in a real browser: the picture, the icon of the icon file and the font of the origin come through the edge and are used; the one behind whose name the origin gives a page stays broken; nothing else is asked', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true });
  t.after(() => stack.stop());
  const { who } = await graphics(stack);
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const asked = []; // 这一个浏览器向边缘要了什么（路径、状态码）
  page.on('response', (r) => { if (new URL(r.url()).origin === new URL(stack.url).origin) asked.push(new URL(r.url()).pathname + ' ' + r.status()); });
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  await page.goto(stack.url + '/graphics', { waitUntil: 'load', timeout: 60000 });
  const seen = await until(async () => {
    const v = await page.evaluate(() => {
      const pic = document.querySelector('#pic'), notpic = document.querySelector('#notpic'), boxOf = (sel) => { const u = document.querySelector(sel); if (!u) return null; const b = u.getBBox(); return { w: b.width, h: b.height }; };
      return { pic: pic ? { complete: pic.complete, w: pic.naturalWidth, h: pic.naturalHeight } : null, notpic: notpic ? { complete: notpic.complete, w: notpic.naturalWidth } : null, a: boxOf('#ic-a'), b: boxOf('#ic-b') };
    });
    return v.pic && v.notpic ? v : null;
  }, 30000, 100);
  assert.ok(seen, 'the page with its pictures' + JSON.stringify(asked));
  assert.deepEqual(seen.pic, { complete: true, w: 1, h: 1 }, 'the picture came through whole');
  assert.deepEqual(seen.notpic, { complete: true, w: 0 }, 'the origin gives a page behind that name: it stays a broken picture');
  const drawn = await until(async () => { const v = await page.evaluate(() => ['#ic-a', '#ic-b'].map((sel) => { const b = document.querySelector(sel).getBBox(); return { w: b.width, h: b.height }; })); return v.every((b) => b.w > 0) ? v : null; }, 30000, 100); // 图标文件是另取的：取回来才画得出来
  assert.deepEqual(drawn, [{ w: 8, h: 8 }, { w: 8, h: 8 }], 'both icons are taken out of the icon file and drawn (a box of 8×8, not nothing)');
  // 字体：样式正文那一份（改写过的写法）和正文里带的那一份 <style>（缺省原样带走）是同一条 @font-face 的两份，先后生效——按改写过的写法去要的那一回什么时候来，看机器忙不忙。等它
  const fontAsked = await until(async () => (asked.includes('/m/fonts/f.woff2 200') ? true : null), 15000, 100);
  for (const [p, s] of [['/m/img/q.png', 200], ['/m/icons.svg', 200], ['/m/fonts/f.woff2', 200], ['/m/img/page.png', 404]]) assert.ok(fontAsked && asked.includes(p + ' ' + s), p + ' ' + s + ' was asked — ' + asked.join(', '));
  assert.ok(!asked.some((a) => a.startsWith('/m/img/other.png')), 'the file no page refers to was not asked for');
  assert.ok(asked.filter((a) => /\.js /.test(a)).every((a) => /^\/rbi(?:-[0-9a-f]{12})?\.js /.test(a)), 'the only script asked for is the edge’s own: ' + asked.join(', '));
});
