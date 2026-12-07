'use strict';
// v0.172 断线保留时长跟着 sessionGraceMs，除非单独配置过。
// 会话表改看单独的 graceMs（v0.107，缺省 0 = 不限时）之后，sessionGraceMs 只剩“原样告诉访客端”一个用处：
// 直接把 sessionGraceMs 交给引擎的宿主设了不生效——会话永不过期（访客端却被告知“宽限 N 毫秒”），断线访客的浏览器
// 上下文一直不释放，过了宽限期访客端也等不到“重新开始”（引擎仓库的打包宿主用例：生命周期检查 25 秒内上下文没全关；
// 过期后显式重新开始那一步超时）。文档一直写的是 sessionGraceMs 管断线保留。现在没有单独配置 graceMs 时它就是保留时长；
// 要不限时得明说：graceMs: 0 / XY_GRACE_MS=0（容量覆盖文件里的 XY_GRACE_MS 同理）。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = 'http://127.0.0.1:9/'; // normalizeOptions 只要求是个合法的 http 地址
const PAGE = '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>grace</h1><p>text</p></body></html>';

test('v0.172: the retain time follows sessionGraceMs unless graceMs is configured on its own', async (t) => {
  assert.equal(normalizeOptions({ originUrl: ORIGIN }).graceMs, 60000, 'neither given: the documented default of sessionGraceMs');
  assert.equal(normalizeOptions({ originUrl: ORIGIN }).sessionGraceMs, 60000);
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 2500 }).graceMs, 2500, 'a host that only passes sessionGraceMs gets it');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 0 }).graceMs, 0, '0: no time limit — the session store only starts a timer for a value greater than 0, so 0 means the same for sessionGraceMs as for graceMs');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 2500, graceMs: 0 }).graceMs, 0, 'an explicit graceMs wins — 0 means unlimited');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 2500, graceMs: 90000 }).graceMs, 90000);
  // 环境变量：给了合法值就以它为准；非法值照旧忽略（回落到跟着 sessionGraceMs）
  const prev = process.env.XY_GRACE_MS;
  t.after(() => { if (prev === undefined) delete process.env.XY_GRACE_MS; else process.env.XY_GRACE_MS = prev; });
  process.env.XY_GRACE_MS = '0';
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 2500 }).graceMs, 0, 'XY_GRACE_MS=0 keeps the old unlimited behaviour for a whole deployment');
  process.env.XY_GRACE_MS = 'soon';
  assert.equal(normalizeOptions({ originUrl: ORIGIN, sessionGraceMs: 2500 }).graceMs, 2500, 'an invalid XY_GRACE_MS is ignored');
  delete process.env.XY_GRACE_MS;
  // 容量覆盖文件：只写 SESSION_GRACE_MS 时两个值一起走；写了 XY_GRACE_MS 就以它为准
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-grace-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
  const file = path.join(dir, 'capacity.env');
  fs.writeFileSync(file, 'SESSION_GRACE_MS=1500\n');
  const viaFile = normalizeOptions({ originUrl: ORIGIN, capacityFile: file });
  assert.deepEqual([viaFile.sessionGraceMs, viaFile.graceMs], [1500, 1500]);
  fs.writeFileSync(file, 'SESSION_GRACE_MS=1500\nXY_GRACE_MS=0\n');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, capacityFile: file }).graceMs, 0);
});

async function host(t, cfg, html) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } }, ...cfg });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); await new Promise((resolve) => origin.close(resolve));
  });
  // 连接并（可带令牌）发 hello，等到握手应答为止。令牌只留在内存里，不进任何输出
  const open = (resume) => new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
    const inbox = []; const waiters = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) waiters.splice(k, 1); rej(new Error('message timeout')); }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', resume, dpr: 1, w: 800, h: 600, path: '/' })));
    next((m) => m.type === 'session' || m.type === 'error', 6000).then((m) => resolve({ ws, token: m.token, type: m.type, code: m.code, resumed: m.resumed, next }), reject);
  });
  const closed = () => lines.filter((l) => l.includes('[sess  ] close')).length;
  return { open, closed, tail: () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-10).map((l) => l.replace(/token[^ ]*/g, 'token…').slice(0, 150)).join('\n') };
}

test('v0.172: with only sessionGraceMs given, a visitor who leaves for longer than that finds the session expired', { timeout: 60000 }, async (t) => {
  const h = await host(t, { sessionGraceMs: 400 }, PAGE);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  await a.next((m) => m.type === 'sync-ready', 20000);
  assert.equal(h.closed(), 0);
  a.ws.terminate();
  // 回来得比宽限期晚：会话已结束，握手就是终局错误（访客端据此请访客点“重新开始”，不会悄悄变成新会话）
  await sleep(1500);
  const back = await h.open(a.token);
  assert.equal(back.type, 'error', 'the old token is no longer accepted' + h.tail());
  assert.equal(back.code, 'SESSION_EXPIRED');
  assert.equal(h.closed(), 1, 'the session was closed for good once the grace ran out — its page and browser context are released' + h.tail());
  back.ws.terminate();
});

test('v0.172: graceMs: 0 said out loud keeps a detached session for good', { timeout: 60000 }, async (t) => {
  const h = await host(t, { sessionGraceMs: 400, graceMs: 0 }, PAGE);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  await a.next((m) => m.type === 'sync-ready', 20000);
  a.ws.terminate();
  await sleep(1200);
  const back = await h.open(a.token);
  assert.equal(back.type, 'session', 'well past sessionGraceMs the session is still there' + h.tail());
  assert.equal(back.resumed, true);
  assert.equal(h.closed(), 0);
  back.ws.terminate();
});
