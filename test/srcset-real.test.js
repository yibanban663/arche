'use strict';
// v0.140 srcset 改写（真实浏览器：合成源站页经引擎镜像，看镜像文档里的属性）。
// 此前 fixSrcset 找空白用的正则在模板字符串里丢了反斜杠（/\s/ 运行时成了 /s/），每个候选地址被从第一个字母 s 处切开：
// https://cdn.example/x.avif 变成 /m/https://cdn.example/x.avif，代取 404，<picture><source srcset="https://…"> 的图片整张裂开。
// 没有可用 Chromium 时跳过。XY_TEST_CHROME 指定两个浏览器（会话页、访客页）用的 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<picture><source id="s1" srcset="https://cdn.example/a.avif" type="image/avif"><img id="p1" src="/x.png"></picture>
<picture><source id="s2" srcset="/b.avif" type="image/avif"><img id="p2" src="/x.png"></picture>
<picture><source id="s3" srcset="//cdn.example/c.avif" type="image/avif"><img id="p3" src="/x.png"></picture>
<img id="i1" srcset="https://cdn.example/d.avif 1x, https://cdn.example/d2.avif 2x" src="/x.png">
<img id="i2" srcset="/e.avif 1x, /e2.avif 2x" src="/x.png">
<img id="i3" srcset="/assets/s/a.avif 1x, /assets/s/a2.avif 2x" src="/x.png">
<img id="i4" src="https://cdn.example/f.png">
<img id="i5" srcset="__ORIGIN__/g.avif 1x, __ORIGIN__/g2.avif 2x" src="/x.png">
</body></html>`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('v0.140: srcset candidates are rewritten as whole URLs — third-party absolute ones stay as they are, same-origin ones go through the proxy, descriptors survive', { timeout: 60000 }, async (t) => {
  let html = PAGE;
  const origin = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
    res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  const site = 'http://127.0.0.1:' + origin.address().port;
  html = PAGE.split('__ORIGIN__').join(site);
  const mirror = createMirror({ originUrl: site + '/', browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() {} } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'domcontentloaded' });
  const t0 = Date.now();
  for (;;) {
    const ok = await page.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; return !!(d && d.getElementById('i5')); }).catch(() => false);
    if (ok) break;
    if (Date.now() - t0 > 20000) assert.fail('镜像文档没有建好');
    await sleep(100);
  }
  await sleep(600);
  const got = await page.evaluate(() => {
    const d = document.querySelector('#mirrorFrame').contentDocument;
    const at = (id, a) => { const e = d.getElementById(id); return e ? e.getAttribute(a) : null; };
    return { s1: at('s1', 'srcset'), s2: at('s2', 'srcset'), s3: at('s3', 'srcset'), i1: at('i1', 'srcset'), i2: at('i2', 'srcset'), i3: at('i3', 'srcset'), i4: at('i4', 'src'), i5: at('i5', 'srcset'), p1: at('p1', 'src') };
  });
  // 第三方绝对地址：原样保留（历史行为：第三方资源访客端直连），一个字符都不能多不能少
  assert.equal(got.s1, 'https://cdn.example/a.avif');
  assert.equal(got.i1, 'https://cdn.example/d.avif 1x, https://cdn.example/d2.avif 2x');
  assert.equal(got.i4, 'https://cdn.example/f.png');
  // 协议相对地址：原样
  assert.equal(got.s3, '//cdn.example/c.avif');
  // 同站地址：接代理前缀；描述符照旧；路径里的字母 s 不再被当成断点
  assert.equal(got.s2, '/m/b.avif');
  assert.equal(got.i2, '/m/e.avif 1x, /m/e2.avif 2x');
  assert.equal(got.i3, '/m/assets/s/a.avif 1x, /m/assets/s/a2.avif 2x');
  assert.equal(got.i5, '/m/g.avif 1x, /m/g2.avif 2x');
  assert.equal(got.p1, '/m/x.png');
  // 镜像文档里不许再出现“代理前缀后面又跟了一个绝对地址”的畸形形态
  const bad = await page.evaluate(() => { const d = document.querySelector('#mirrorFrame').contentDocument; let n = 0; for (const el of d.querySelectorAll('*')) for (const a of el.attributes) if (/\/m(?:\/o\/[A-Za-z0-9_-]+)?\/https?:\/\//.test(a.value || '')) n++; return n; });
  assert.equal(bad, 0);
});
