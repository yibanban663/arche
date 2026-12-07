'use strict';
// v0.159 页面让出去之后才到的请求：会话结束时引擎逐出页面——先记下“页面没了”（page = null），再关页面，这中间页面还在发的请求
// 照样会进拦截回调。此前回调接着往下走，读到 page.mainFrame() 时 page 已经是 null，抛出来成了一条没人接的异步错误
// （外部站点实测：微软首页的会话结束时，页面还在往被策略拦下的统计地址发请求）。现在：直接取消这个请求，不抛错。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 页面脚本不停地做两件事：往一个不在放行清单里的地址发请求（子资源），再往页面里插一个指向同类地址的 iframe（子框架导航）——
// 策略都会拦下。只有导航类请求会在回调里读到页面（判断是不是主框架），所以让出页面的那一小段时间里一定要有导航请求在途
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#tall{height:1200px;background:#eee}</style></head><body><div id="tall">top</div>'
  + '<script>var n = 0; setInterval(function () { n++; try { fetch("https://stats.invalid/ping?t=" + n, { mode: "no-cors" }).catch(function () {}); } catch (e) {}'
  + ' var f = document.createElement("iframe"); f.width = 2; f.height = 2; f.src = "https://stats.invalid/frame?t=" + n; document.body.appendChild(f);'
  + ' var old = document.querySelectorAll("iframe"); if (old.length > 6) old[0].remove(); }, 20);<\/script></body></html>';

test('v0.159: the interception handler gives up on a request whose page is already gone, before anything reads the page', () => {
  const handler = serverSource.slice(serverSource.indexOf("page.on('request', (r) => {"), serverSource.indexOf("if (requestAllowed(r.url(), requestOrigins)) {"));
  assert.ok(handler.length > 0, 'the interception handler exists');
  assert.ok(handler.includes("if (!page) { try { r.abort('aborted').catch(() => {}); } catch (e) {} return; }"), 'the first thing the handler does is cancel a request that has no page any more');
  assert.ok(serverSource.includes("const mainNav = r.isNavigationRequest() && r.frame() === page.mainFrame();"), 'the main-frame check further down is unchanged');
  assert.ok(handler.indexOf('if (!page) {') < handler.indexOf('leaveMirror(r.url(), r.method())'), 'the check comes before the first place that reads the page');
});

test('v0.159: a page that is given up while the site is still sending requests leaves no unhandled rejection behind', { timeout: 60000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  const rejections = [];
  const onRejection = (e) => { rejections.push(String(e && e.message || e).slice(0, 120)); };
  process.on('unhandledRejection', onRejection);
  t.after(() => { process.off('unhandledRejection', onRejection); });
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, retainPageMs: 150, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  let ready = false, rejected = null;
  ws.on('error', () => {});
  ws.on('message', (d) => { let m; try { m = JSON.parse(String(d)); } catch (e) { return; } if (m.type === 'sync-ready') ready = true; if (m.type === 'error') rejected = m; });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' }));
  const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(50); return check(); };
  assert.ok(await until(() => ready || !!rejected, 20000), 'the page reaches the visitor' + (rejected ? ' — ' + rejected.msg : '') + '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-20).map((l) => l.slice(0, 160)).join('\n'));
  // 策略已经在拦页面发出的请求（说明拦截回调在正常工作）
  assert.ok(await until(() => lines.some((l) => l.includes('[policy] blocked')), 5000), 'the requests are flowing and being blocked' + '\n--- engine log ---\n' + lines.slice(-12).map((l) => l.slice(0, 160)).join('\n'));
  const blockedBefore = lines.filter((l) => l.includes('[policy] blocked')).length;
  ws.terminate();
  assert.ok(await until(() => lines.some((l) => l.includes('page evicted')), 8000), 'the page is given up after the visitor leaves' + '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-20).map((l) => l.slice(0, 160)).join('\n'));
  await sleep(800);
  assert.equal(rejections.length, 0, 'nothing is left as an unhandled rejection: ' + rejections.join(' | '));
  assert.ok(lines.filter((l) => l.includes('[policy] blocked')).length > blockedBefore, 'requests kept coming in until the page was closed');
});
