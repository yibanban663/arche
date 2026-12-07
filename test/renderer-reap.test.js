'use strict';
// v0.143 渲染进程收尾（真实 Chromium、真实 /proc）：页面关闭后两秒左右它的渲染进程就退出，不滞留 20~30 秒。
// 没有可用 Chromium、或读不到 /proc（非 Linux 容器）时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>#tall{height:6000px;background:linear-gradient(#fff,#333)}</style></head><body><div id="tall">top</div></body></html>';

// 本测试进程拉起的那些 Chromium 的渲染进程：pid → 常驻内存（MiB）。按祖先进程归属过滤（同一容器里别的用例
// 也各有自己的浏览器）。读不到 /proc 返回 null
function ownRenderers() {
  let names;
  try { names = fs.readdirSync('/proc'); } catch (e) { return null; }
  const parent = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try { const text = fs.readFileSync('/proc/' + name + '/stat', 'utf8'); parent.set(Number(name), Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1])); } catch (e) {}
  }
  const mine = (pid) => { for (let i = 0; i < 20 && pid > 1; i++) { if (pid === process.pid) return true; pid = parent.get(pid); if (!pid) return false; } return false; };
  const out = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name) || !mine(Number(name))) continue;
    try {
      if (!fs.readFileSync('/proc/' + name + '/cmdline', 'utf8').includes('--type=renderer')) continue;
      const rss = /VmRSS:\s+(\d+) kB/.exec(fs.readFileSync('/proc/' + name + '/status', 'utf8'));
      out.set(Number(name), rss ? Number(rss[1]) / 1024 : 0);
    } catch (e) {} // 进程刚退出：正常
  }
  return out;
}

test('v0.143: with renderer reaping on, a closed page’s renderer is gone within seconds instead of lingering 20–30s', { timeout: 60000 }, async (t) => {
  if (!ownRenderers()) { t.skip('读不到 /proc（非 Linux 容器）'); return; }
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, retainPageMs: 300, rendererReap: true,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, readMemory: () => null,
    logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  t.after(() => socket.terminate());
  let ready = false;
  socket.on('message', (raw) => { try { if (JSON.parse(raw.toString()).type === 'sync-ready') ready = true; } catch (e) {} });
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' }));
  for (const end = Date.now() + 20000; !ready && Date.now() < end;) await sleep(100);
  assert.ok(ready, '访客拿到首帧' + '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-15).map((l) => l.slice(0, 140)).join('\n'));
  // 首帧之后 1.5 秒引擎才在后台认这个页面的渲染进程（让页面主线程空转几拍），再留出打拍子的时间
  await sleep(3200);
  const live = ownRenderers();
  assert.ok(live && live.size >= 1, '这个会话的浏览器有渲染进程');
  const [pagePid, pageRss] = [...live].sort((a, b) => b[1] - a[1])[0]; // 最大的那个是装着页面的（备用渲染进程很小）
  assert.ok(pageRss >= 15, '页面渲染进程的常驻内存 ' + pageRss.toFixed(0) + ' MiB');
  socket.terminate(); // 访客离开：300ms 后页面释放（retainPageMs），再过 500ms 左右收尾渲染进程
  await sleep(450); // 页面已经关了、收尾还没到点：这时渲染进程还在，说明 Chromium 自己没在关页面的当下收走它
  const lingered = !!ownRenderers().has(pagePid);
  let gone = false;
  for (const end = Date.now() + 12000; Date.now() < end;) { await sleep(200); if (!ownRenderers().has(pagePid)) { gone = true; break; } }
  const reaped = lines.filter((l) => l.includes('renderer reaped after page close')).length;
  assert.ok(gone, '页面关闭后十几秒内它的渲染进程退出了（pid ' + pagePid + '）' + '\n--- engine log ---\n' + lines.filter((l) => l.startsWith('[idle')).slice(-8).join('\n'));
  // 关页面 150ms 后还在的，是收尾结束的（引擎记一行）；那之前就已经没的，是 Chromium 自己收走的
  if (lingered) assert.equal(reaped, 1, '是收尾结束的，记了一行'); else assert.equal(reaped, 0, 'Chromium 自己收走的，不算收尾');
});
