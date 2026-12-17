'use strict';
// 收一页带着画布上画好的画（RBI_CANVAS_BITMAP，缺省关）：页面自己用 2D 画上去的图，访客看不看得见。
// 缺省（老做法）：画布留着，只是一个空的 <canvas>，带着“指令流”的记号——那是给会重放绘制指令的客户端预备的，收一页交出去的文档没有人重放，访客看到一块空白。
// 开着：画布换成一张图片，真浏览器里画着页面画的那两块图，颜色对得上。
const test = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer').default;
const { startStack, findChrome, until } = require('../support/stack');

// 一个登录的人向边缘要 /draw（合成站点的画布页：两块画布，页面自己用 2D 画上一蓝一白、一块红的图）
async function drawn(stack) {
  const who = await stack.login('admin1');
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/draw' } });
  assert.equal(r.status, 200, 'he asks for the page with the canvases' + stack.tail());
  assert.equal(r.json.ok, true, stack.tail());
  return { who, doc: r.json };
}
const pictures = (html) => [...String(html).matchAll(/<img[^>]*data-xy-canvas="1"[^>]*>/g)].map((m) => (/src="data:image\/png;base64,([^"]*)"/.exec(m[0]) || [])[1] || '');
const canvases = (html) => (String(html).match(/<canvas[\s>]/g) || []).length;

test('off (the default): the canvases stay as they were — empty <canvas> elements with the command-stream mark, no picture goes along', { timeout: 300000 }, async () => {
  const stack = await startStack({ noShapes: true });
  try {
    const { doc } = await drawn(stack);
    assert.equal(canvases(doc.html), 2, 'two canvases, as the page has them');
    assert.deepEqual(pictures(doc.html), [], 'no picture of what was drawn on them');
    assert.equal((String(doc.html).match(/data-xy-canvas-stream="1"/g) || []).length, 2, 'the mark for a client that replays the drawing commands — the document this library hands out has nobody who does');
  } finally { await stack.stop(); }
});

test('on: every canvas is handed over as a picture of what the page drew on it — and in a real browser that is what he sees', { timeout: 300000 }, async (t) => {
  const stack = await startStack({ noShapes: true, canvasBitmap: true });
  t.after(() => stack.stop());
  const { who, doc } = await drawn(stack);
  const pics = pictures(doc.html);
  assert.equal(canvases(doc.html), 0, 'no empty canvas is left');
  assert.equal(pics.length, 2, 'a picture for each canvas');
  assert.ok(pics.every((s) => s.length > 100), 'each one carries a picture' + pics.map((s) => s.length).join('/'));
  const browser = await puppeteer.launch({ headless: true, executablePath: await findChrome(), args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  t.after(() => browser.close().catch(() => {}));
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setCookie({ name: 'rbi_sid', value: /rbi_sid=([0-9a-f]+)/.exec(who.cookie)[1], domain: '127.0.0.1', path: '/' });
  await page.goto(stack.url + '/draw', { waitUntil: 'load', timeout: 60000 });
  // 两张图片都在了：各是多大、上面两处是什么颜色（画到一块画布上读回来；颜色是页面自己画上去的那几种）
  const seen = await until(async () => page.evaluate(() => {
    const ps = [...document.querySelectorAll('img[data-xy-canvas]')];
    if (ps.length !== 2 || ps.some((p) => !p.complete)) return null;
    return ps.map((p, i) => { const c = document.createElement('canvas'); c.width = p.naturalWidth; c.height = p.naturalHeight; const x = c.getContext('2d'); x.drawImage(p, 0, 0); const at = (px, py) => [...x.getImageData(px, py, 1, 1).data].slice(0, 3).join(','); return i === 0 ? { w: p.naturalWidth, h: p.naturalHeight, a: at(60, 40), b: at(20, 15) } : { w: p.naturalWidth, h: p.naturalHeight, a: at(30, 30), b: at(5, 5) }; });
  }), 30000, 100);
  assert.ok(seen, 'the two pictures are there' + JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('img[data-xy-canvas], canvas')].map((p) => p.tagName + ' ' + (p.naturalWidth || p.width) + 'x' + (p.naturalHeight || p.height)))));
  assert.deepEqual(seen[0], { w: 120, h: 60, a: '18,82,134', b: '255,255,255' }, 'the first: the page\u2019s own blue, with the white block where it drew it');
  assert.deepEqual(seen[1], { w: 40, h: 40, a: '232,64,42', b: '232,64,42' }, 'the second: red all over (two spots inside it)');
});
