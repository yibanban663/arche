'use strict';
// 打开一个地址、页面自己的脚本把人带到别的页（单页应用常见：打开根地址，脚本一看没登录就换到登录页）：
//   边缘给访客的是落地那一页。落地页和他要的地址不一样时，文档里多写一行它真正的路径（rbi-path），固定脚本以它为准：地址栏就是那一页的，
//   之后在页里打字，换上来的帧算“还在这一页”——焦点不丢、每个字都到。地址一样的（绝大多数请求）文档里没有这一行。
//   不这样时：固定脚本按地址栏记的是打开的那个地址，第一帧回来说自己在登录页，被当成“去了别的页”，焦点不恢复、
//   手上没发出去的输入全丢（打十个字只到一两个）。源站自己用 302 把人带走的（匿名访问受保护的页）边缘本来就是回 302，不在这条里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findChrome } = require('../support/stack');
const puppeteer = require('puppeteer').default;

const EDGE_DIR = path.join(__dirname, '..', '..', 'edge');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

test('the page’s own script takes him to another page when it opens: the document says where it really is, the address bar follows, and typing in it keeps the focus and every character', { timeout: 240000 }, async (t) => {
  const origin = http.createServer((req, res) => {
    const u = String(req.url || '').split('?')[0];
    if (u === '/start') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!DOCTYPE html><html><head><title>Start</title><script>location.replace("/login");</script></head><body><h1>Start</h1></body></html>'); return; }
    if (u === '/login') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!DOCTYPE html><html><head><title>Sign in</title></head><body><h1>Sign in</h1><form method="post" action="/login"><input id="name" name="name" autocomplete="off"><input id="pass" name="pass" type="password"><button type="submit">Sign in</button></form></body></html>'); return; }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no such page');
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'rbi-landing-'));
  const env = Object.assign({}, process.env, {
    RBI_ORIGIN: 'http://127.0.0.1:' + origin.address().port + '/', RBI_COLLECT_SECRET: 'test-secret-0123456789abcdef-only-for-tests', RBI_ADMIN_SECRET: 'test-admin-secret-0123456789abcdef',
    RBI_ZEROCONF: '1', RBI_ENGINE: 'local', RBI_NO_SANDBOX: '1', RBI_CHROME: (await findChrome()) || '', RBI_UX_MODE: 'universal', RBI_STATE_DIR: state, RBI_PORT: String(port),
  });
  delete env.RBI_SITE;
  const child = spawn(process.execPath, ['edge.js'], { cwd: EDGE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  let browser = null;
  t.after(() => { if (browser) browser.close().catch(() => {}); child.kill('SIGKILL'); origin.close(); });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) { try { up = (await fetch('http://127.0.0.1:' + port + '/healthz')).status === 200; } catch (e) { up = false; } if (!up) await sleep(200); }
  assert.ok(up, 'the edge started: ' + log.join('').slice(-400));

  // 文档里写着它真正的路径（收下来的那一页在哪儿）
  const doc = await (await fetch('http://127.0.0.1:' + port + '/start')).text();
  assert.match(doc, /<meta name="rbi-path" content="\/login">/, 'the document says where it really is');

  // 他照着自己的地址要的那一页：没有这一行（地址就是他要的；这样的文档和以前一个字节不差）
  const plain = await (await fetch('http://127.0.0.1:' + port + '/login')).text();
  assert.doesNotMatch(plain, /rbi-path/, 'a page he asked for by its own address carries no such line');

  // 真浏览器：打开 /start，落在登录页；地址栏是登录页的；在输入框里打字，字都在、焦点还在
  browser = await puppeteer.launch({ headless: true, args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] });
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + port + '/start', { waitUntil: 'load', timeout: 90000 });
  await page.waitForSelector('#name', { timeout: 90000 });
  await sleep(1500);
  assert.equal(new URL(page.url()).pathname, '/login', 'the address bar is the page’s own');
  await page.click('#name');
  await sleep(400);
  await page.keyboard.type('abcdefghij', { delay: 120 });
  await sleep(3000);
  const got = await page.evaluate(() => ({ value: document.getElementById('name') ? document.getElementById('name').value : null, active: document.activeElement ? document.activeElement.id : '' }));
  assert.equal(got.value, 'abcdefghij', 'every character he typed is there');
  assert.equal(got.active, 'name', 'and the field still has the focus');
});
