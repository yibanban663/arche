'use strict';
// v0.166 切换模式落在全量快照的防抖窗里（上一张全量完成不到 700ms）也必须切成功。
// 此前被推迟的那次快照没有结果可给，切换处理把它当成“没拍成”：访客端收到“启动失败”、停在 dom 模式，
// 服务端却已经切过去、帧差分循环在跑（帧流照发，没人按像素模式收）。热页起会话时首帧 200ms 就到，
// 访客随后点“像素直出”必中。保真降级走同一条路。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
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
const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:#fff;color:#123} #a{position:absolute;left:20px;top:20px;width:200px;height:120px;background:#c33}
</style></head><body><div id="a"></div><p style="margin:200px 20px 0;width:600px;font:16px/1.5 sans-serif">模式切换用例的页面文字</p></body></html>`;

test('v0.166: the mode switch and the fidelity downgrade are the two callers that wait for a deferred full snapshot', () => {
  // v0.178：收 DOM 的 collect 消息是第三个——它也要把“拍成没拍成”告诉采集方
  assert.equal((source.match(/await startDomMirror\(true\)/g) || []).length, 3, 'the callers that report the result (mode switch, fidelity downgrade, and since v0.178 the collect message) wait for the deferred snapshot');
  assert.ok(/case 'mode': \{[\s\S]{0,1500}await startDomMirror\(true\)\)\) throw new Error\('全量快照未完成'\);\s*sendJson\(\{ type: 'mode', mode \}\);/.test(source), 'the mode switch reports success only after a snapshot really completed');
  assert.ok(source.includes("if (!(await startDomMirror(true))) throw new Error('全量快照未完成'); // v0.166 同上：等推迟的那次"), 'so does the fidelity downgrade');
  assert.ok(source.includes('return wait ? deferred : Promise.resolve();'), 'callers that do not look at the result still return at once inside the debounce window');
  // 排定的那次有结果可给，且三处起定时器的地方都经它：任何一处绕开，等结果的调用点就可能等到一个永远不兑现的 promise
  assert.equal((source.match(/fullDebounceT = setTimeout\(/g) || []).length, 1, 'only deferFull starts the deferred snapshot timer');
  assert.equal((source.match(/clearTimeout\(fullDebounceT\)/g) || []).length, 1, 'and only cancelFull cancels it — it also answers whoever is waiting');
  assert.ok(source.includes('cancelFull(); lastFullDoneAt = 0;'), 'the resume path, which used to clear the timer by itself, goes through cancelFull');
});

async function host(t, html) {
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  let last = null;
  const open = async () => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = []; const seen = []; const t0 = Date.now();
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      seen.push({ at: Date.now() - t0, type: m.type, mode: m.mode, msg: m.msg, frame: !!(m.frame && Array.isArray(m.frame.tiles)) });
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    const first = await next((m) => m.type === 'session' || m.type === 'error', 6000);
    last = { type: first.type, next, seen, send: (o) => ws.send(JSON.stringify(o)), stop: () => { clearInterval(ping); ws.terminate(); } };
    return last;
  };
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 150)).join('\n')
    + '\n--- messages seen (ms, type, mode) ---\n' + JSON.stringify((last ? last.seen : []).map((s) => [s.at, s.type, s.mode]));
  return { open, tail, lines };
}

test('v0.166: switching modes right after a full snapshot still switches — the visitor is told, and the sheet of the new mode follows', { timeout: 90000 }, async (t) => {
  const h = await host(t, PAGE);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  const domSnap = await a.next((m) => m.type === 'dom-snapshot', 20000);
  assert.equal(!!(domSnap.frame && domSnap.frame.tiles), false, 'the first sheet is a dom snapshot');
  await a.next((m) => m.type === 'sync-ready', 20000);
  // 此刻离首帧拍完只过了几毫秒：这一下切换落进防抖窗
  a.send({ type: 'mode', mode: 'frame' });
  const toFrame = await a.next((m) => m.type === 'mode' || m.type === 'error', 8000);
  assert.equal(toFrame.type, 'mode', 'the visitor is told the switch happened — not “启动失败”' + h.tail());
  assert.equal(toFrame.mode, 'frame');
  const sheet = await a.next((m) => m.type === 'dom-snapshot' && !!(m.frame && Array.isArray(m.frame.tiles)), 8000);
  assert.ok(sheet.frame.tiles.length >= 1, 'the pixel-mode sheet follows' + h.tail());
  // 像素模式那张全量刚拍完就切回去：同样落在防抖窗
  a.send({ type: 'mode', mode: 'dom' });
  const toDom = await a.next((m) => m.type === 'mode' || m.type === 'error', 8000);
  assert.equal(toDom.type, 'mode', 'and back' + h.tail());
  assert.equal(toDom.mode, 'dom');
  await a.next((m) => m.type === 'dom-snapshot' && !(m.frame && m.frame.tiles), 8000);
  await sleep(400);
  assert.ok(!a.seen.some((m) => m.type === 'error'), 'no error message at all' + h.tail());
  a.stop();
});
