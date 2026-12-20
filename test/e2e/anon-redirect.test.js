'use strict';
// 只给了回源地址（零配置）：没登录的人打开一页，源站用 302 把他带到站内另一页，目标地址里带着百分号编码的参数
//   （单点登录的回调地址、state，带空格或中文的搜索词都是这样）。边缘回给访客的 Location 必须和源站给的一模一样。
//   不这样时：边缘把目标再编码一遍（encodeURI 会把 % 写成 %25），访客跟着过去，源站收到的参数解码一次还是编码的样子，
//   身份提供方判定回调地址非法——整条单点登录在第一跳就断了。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findChrome } = require('../support/stack');

const EDGE_DIR = path.join(__dirname, '..', '..', 'edge');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
}

test('an anonymous open that the origin redirects inside the site: the visitor is sent to exactly the address the origin gave — what is already percent-escaped is not escaped again', { timeout: 180000 }, async (t) => {
  const TARGET = '/cb?next=' + encodeURIComponent('/home/x y') + '&state=abc123';
  const seen = [];
  const origin = http.createServer((req, res) => {
    seen.push(String(req.url || ''));
    const u = String(req.url || '').split('?')[0];
    if (u === '/start') { res.writeHead(302, { location: TARGET }); res.end(); return; }
    if (u === '/cb') {
      const next = new URL(req.url, 'http://x').searchParams.get('next');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>Continue</title></head><body><h1>Continue</h1><p id="r">next is ' + (next === '/home/x y' ? 'intact' : 'broken') + '</p></body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no such page');
  });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'rbi-anon-redirect-'));
  const env = Object.assign({}, process.env, {
    RBI_ORIGIN: 'http://127.0.0.1:' + origin.address().port + '/', RBI_COLLECT_SECRET: 'test-secret-0123456789abcdef-only-for-tests', RBI_ADMIN_SECRET: 'test-admin-secret-0123456789abcdef',
    RBI_ZEROCONF: '1', RBI_ENGINE: 'local', RBI_NO_SANDBOX: '1', RBI_CHROME: (await findChrome()) || '', RBI_UX_MODE: 'universal', RBI_STATE_DIR: state, RBI_PORT: String(port),
  });
  delete env.RBI_SITE;
  const child = spawn(process.execPath, ['edge.js'], { cwd: EDGE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  child.stdout.on('data', (d) => log.push(String(d)));
  child.stderr.on('data', (d) => log.push(String(d)));
  t.after(() => { child.kill('SIGKILL'); origin.close(); });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) { try { up = (await fetch('http://127.0.0.1:' + port + '/healthz')).status === 200; } catch (e) { up = false; } if (!up) await sleep(200); }
  assert.ok(up, 'the edge started: ' + log.join('').slice(-400));

  // 第一跳：边缘照源站说的把访客带过去，地址一个字符都不改
  const first = await fetch('http://127.0.0.1:' + port + '/start', { redirect: 'manual' });
  assert.equal(first.status, 302, 'the visitor is redirected');
  assert.equal(first.headers.get('location'), TARGET, 'to exactly the address the origin gave');

  // 第二跳：照这个地址去要，源站收到的参数是完好的
  const page = await fetch('http://127.0.0.1:' + port + TARGET);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /next is intact/, 'the origin got the parameter as it gave it');
  assert.ok(seen.some((u) => u === '/cb?next=%2Fhome%2Fx%20y&state=abc123'), 'the origin was asked for exactly that address');
});
