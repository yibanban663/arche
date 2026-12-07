'use strict';
// v0.142 全量快照失败不许带走进程，也不许让会话无声无息地挂着。
// 现场（测试机的临时网关跑外部站点，新浪重页）：一次 snapshotReal 超过 10s 上限 → doStartDomMirror 抛 timeout:snapshot →
// startDomMirror 是 try/finally 不接错，拒绝原样抛给调用方，而防抖定时器/补丁冲刷/切页链里有调用点没接 →
// 未处理拒绝 → Node 退出，整个网关（所有站点的会话）一起掉。
// 现在的约定：
//   ① startDomMirror 永不拒绝：拍成 true、没拍成 false，并记一行 [dom   ] start failed
//   ② 首帧快照没拍成先在本会话内重试两次（隔 1.5s），都不行才按“会话建立失败”收场（访客端本来就会重连）
//   ③ 首帧之后没拍成：5s 内不再起拍（全量触发来自样式巡检、补丁冲刷、切页兜底等多处，否则会背靠背地重拍，
//      每次10s 起步占着源站页面主线程）；到点补拍一次
//   ④ 网关适配层给进程装未处理拒绝的兜底：记日志、不退出
// 真实浏览器的三个用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const after = require('node:test').after;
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
const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'mirror.js'), 'utf8');

// 本文件运行期间进程里出现的未处理拒绝都记下来：任何用例结束时都不许有
const stray = [];
const record = (error) => stray.push(error);
process.on('unhandledRejection', record);
after(() => { process.removeListener('unhandledRejection', record); assert.deepEqual(stray.map(String), [], 'no unhandled rejection in this process'); });

// 合成源站页：页面脚本给 window.__xy 装一个 setter，引擎注入辅助对象时立刻把 snapshotReal 包一层。
// firstBlockMs>0：第一次调用先空转这么久再干活（首帧超限）。
// slowCalls>0：首帧拍完 1s 后页面往 head 里加一个 <style>（样式集合变了 → 引擎全量重拍），此后前 slowCalls 次调用
// 都空转 blockMs（怎么拍都超限），之后恢复正常。辅助对象只注入一次（再注入见到 __xy 已存在就返回），
// 所以“重试能不能过”取决于包的这一层放不放行
function pageHtml({ firstBlockMs = 0, slowCalls = 0, blockMs = 10600 }) {
  // slowCalls >= 100000：从头到尾都超限（建会话的三次尝试全败）
  const fromStart = slowCalls >= 100000;
  return `<!doctype html><html><head><meta charset="utf-8"><title>busy</title></head><body><h1 id="h">slow page</h1><p>content</p><script>
(function () {
  var val, first = ${firstBlockMs}, slowLeft = ${slowCalls}, blockMs = ${blockMs}, calls = 0, armed = ${fromStart};
  Object.defineProperty(window, '__xy', {
    configurable: true,
    get: function () { return val; },
    set: function (x) {
      val = x;
      if (!x || typeof x.snapshotReal !== 'function' || x.snapshotReal.__busyWrapped) return;
      var orig = x.snapshotReal;
      var wrapped = function () {
        if (calls++ === 0 && first > 0) { var tf = Date.now(); while (Date.now() - tf < first) {} }
        if (armed && slowLeft > 0) { slowLeft--; var t0 = Date.now(); while (Date.now() - t0 < blockMs) {} }
        var r = orig.apply(this, arguments);
        if (calls === 1 && ${slowCalls} > 0 && !${fromStart}) setTimeout(function () {
          armed = true;
          var s = document.createElement('style'); s.id = 'churn'; s.textContent = 'body{--churn:1}';
          document.head.appendChild(s);
        }, 1000);
        return r;
      };
      wrapped.__busyWrapped = true;
      x.snapshotReal = wrapped;
    }
  });
})();
</script></body></html>`;
}

async function openSession(t, html) {
  let served = html;
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(served); return; }
    res.writeHead(200, { 'content-type': 'image/png' }); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let browser = null;
  try { browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  const lines = [];
  const t0 = Date.now();
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {},
    // 只测快照失败语义，不测内存名额闸门：带内存上限的测试容器里会话可能排队
    readMemory: () => null, logger: { log() { lines.push({ at: Date.now() - t0, text: Array.prototype.map.call(arguments, (a) => String(a)).join(' ') }); } } });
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
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws`);
  t.after(() => socket.terminate());
  await once(socket, 'open');
  const messages = [];
  let closed = null;
  socket.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch (e) {} });
  socket.on('close', (code, reason) => { closed = { code, reason: String(reason) }; });
  socket.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' }));
  const texts = () => lines.map((l) => l.text);
  return { lines, texts, messages, socket, isClosed: () => closed };
}

const count = (texts, text) => texts.filter((l) => l.includes(text)).length;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('v0.142: startDomMirror never rejects — a failed snapshot is logged and reported as false', () => {
  const at = serverSource.indexOf('try { await doStartDomMirror(); lastFullFailAt = 0; }');
  assert.ok(at > 0, 'doStartDomMirror is awaited inside startDomMirror');
  assert.ok(/^\s*catch \(e\) \{/.test(serverSource.slice(at + 'try { await doStartDomMirror(); lastFullFailAt = 0; }'.length)), 'the await is followed by catch, not a bare finally');
  const block = serverSource.slice(at, serverSource.indexOf('return domStarting;', at));
  assert.ok(block.includes('return ok;') && block.includes("logger.log('[dom   ] start failed: '"), 'failure is logged and the function resolves to false');
  assert.ok(block.includes('ok = false; lastFullFailAt = Date.now();'), 'a failure is remembered for the back-off');
  assert.equal((serverSource.match(/doStartDomMirror\(/g) || []).length, 2, 'doStartDomMirror itself is only called from this one place');
  // 防抖定时器里的调用也要接：定时器回调里的拒绝没人接。v0.166 起推迟的那次经 deferFull 起拍，拍成没拍成都兑现给等它的人
  assert.ok(serverSource.includes('Promise.resolve(inner).then((ok) => mine.done(!!ok), () => mine.done(false))'), 'the deferred snapshot call is settled on fulfilment and on rejection alike');
  assert.equal((serverSource.match(/fullDebounceT = setTimeout\(/g) || []).length, 1, 'and the debounce timer is started in that one place only');
});

test('v0.142: after the first frame a failed full snapshot is not retried for 5s, and one trailing retry is kept', () => {
  const branch = serverSource.indexOf('if (pageReady && lastFullFailAt && Date.now() - lastFullFailAt < FULL_FAIL_BACKOFF_MS) {');
  assert.ok(branch > 0, 'the back-off branch exists');
  assert.ok(serverSource.includes('const FULL_FAIL_BACKOFF_MS = 5000;'), 'back-off is 5s');
  const body = serverSource.slice(branch, serverSource.indexOf('}', serverSource.indexOf('return Promise.resolve(false);', branch)));
  assert.ok(body.includes('deferFull(FULL_FAIL_BACKOFF_MS - (Date.now() - lastFullFailAt) + 30);'), 'a trailing retry is scheduled for the moment the back-off ends');
  assert.ok(body.includes('return Promise.resolve(false);'), 'and the call itself reports "not done" rather than success');
  // 首帧不受退避影响：建会话那一段发生在 pageReady 置真之前
  const setup = serverSource.indexOf('let firstOk = await startDomMirror();');
  assert.ok(setup > 0 && serverSource.indexOf('pageReady = true; pageReadyAt = Date.now(); // v0.110 首帧已发', setup) > setup, 'the first-frame start runs before pageReady becomes true');
  assert.ok(branch < serverSource.indexOf('function doStartDomMirror()'), 'the branch sits at the top of startDomMirror');
});

test('v0.142: the first snapshot is retried in-session twice before the session is declared failed', () => {
  assert.ok(serverSource.includes("[dom   ] first snapshot retry ${attempt}/2"), 'each retry is logged');
  assert.ok(serverSource.includes('for (let attempt = 1; firstOk === false && !dead && ws.readyState === 1 && attempt <= 2; attempt++)'), 'at most two retries, only while the visitor is still there');
  assert.ok(serverSource.includes("if (firstOk === false && !dead && ws.readyState === 1) throw new Error('首次快照未完成（页面繁忙，已重试 2 次）');"), 'giving up goes through the existing setup-failure path');
  // 重试间隔不走会话定时器：会话被清理时会话定时器已被清空，等它就永远等不到
  const pause = serverSource.indexOf('await new Promise((r) => { const tm = global.setTimeout(r, 1500); if (tm.unref) tm.unref(); });');
  assert.ok(pause > serverSource.indexOf('first snapshot retry') && pause < serverSource.indexOf("throw new Error('首次快照未完成"), 'the pause sits between the retry log and the retry itself');
});

test('v0.142: the gateway adapter installs the unhandled-rejection guard once and the guard only logs', async () => {
  const { installRejectionGuard } = require('../lib/process-guard');
  const before = process.listeners('unhandledRejection');
  const logged = [];
  try {
    assert.equal(installRejectionGuard({ log(line) { logged.push(String(line)); } }), true, 'the first call installs the listener');
    const added = process.listeners('unhandledRejection').filter((l) => !before.includes(l));
    assert.equal(added.length, 1, 'exactly one listener is added');
    assert.equal(installRejectionGuard(console), false, 'a second call does not add another listener');
    assert.equal(process.listeners('unhandledRejection').filter((l) => !before.includes(l)).length, 1);
    // 直接调这个监听器（真造一个未处理拒绝会被 node:test 记成用例失败——运行器自己也在盯这类事件）
    const listener = added[0];
    assert.doesNotThrow(() => listener(new Error('synthetic rejection')));
    listener(new Error('second'));
    listener(null);
    listener('plain text');
    assert.equal(logged.length, 4, 'every rejection is logged');
    assert.ok(logged[0].startsWith('[warn  ] unhandled rejection (process keeps running): Error: synthetic rejection'), logged[0]);
    assert.ok(logged[3].endsWith(': plain text'), logged[3]);
  } finally {
    // 本文件其余用例靠“进程里出现未处理拒绝即失败”来判断，测完把兜底摘掉
    for (const listener of process.listeners('unhandledRejection')) if (!before.includes(listener) && listener !== record) process.removeListener('unhandledRejection', listener);
    assert.equal(process.listeners('unhandledRejection').filter((l) => !before.includes(l)).length, 0, 'the listener is removable');
  }
  assert.ok(adapterSource.includes('installRejectionGuard(logger);'), 'the adapter installs the guard with the host logger');
  const hook = fs.readFileSync(path.join(__dirname, '..', 'lib', 'process-guard.js'), 'utf8');
  assert.ok(!hook.includes("process.on('uncaughtException'"), 'an uncaught exception is not swallowed: that is the case where process state is really unknown');
});

test('v0.142: a first snapshot that exceeds the 10s cap is retried in-session and the visitor gets the page', { timeout: 90000 }, async (t) => {
  const s = await openSession(t, pageHtml({ firstBlockMs: 10600 }));
  if (!s) return;
  let snapshot = null;
  for (const end = Date.now() + 60000; !snapshot && Date.now() < end;) { snapshot = s.messages.find((m) => m.type === 'dom-snapshot') || null; if (!snapshot) await sleep(100); }
  const texts = s.texts();
  const shown = '\n--- engine log ---\n' + texts.filter((l) => !l.startsWith('[net')).slice(0, 60).map((l) => l.slice(0, 160)).join('\n');
  assert.ok(snapshot, 'the visitor receives a snapshot' + shown);
  assert.equal(count(texts, '[dom   ] start failed: timeout:snapshot'), 1, 'exactly one failed attempt is logged' + shown);
  assert.equal(count(texts, '[dom   ] first snapshot retry 1/2'), 1, 'one in-session retry' + shown);
  assert.equal(count(texts, '[dom   ] first snapshot retry 2/2'), 0, 'no second retry was needed' + shown);
  assert.ok(texts.findIndex((l) => l.includes('start failed')) < texts.findIndex((l) => l.includes('retry 1/2')), 'the retry follows the failure');
  assert.equal(count(texts, '[conn  ] first snapshot cold'), 1, 'the connection timing line is still written once');
  assert.equal(s.isClosed(), null, 'the visitor connection stays open');
});

test('v0.142: when every attempt exceeds the cap the session ends in the ordinary setup-failure way — no crash, no silent hang', { timeout: 120000 }, async (t) => {
  const s = await openSession(t, pageHtml({ slowCalls: 100000 }));
  if (!s) return;
  for (const end = Date.now() + 90000; !s.isClosed() && Date.now() < end;) await sleep(100);
  const texts = s.texts();
  const shown = '\n--- engine log ---\n' + texts.filter((l) => !l.startsWith('[net')).slice(0, 60).map((l) => l.slice(0, 160)).join('\n');
  assert.ok(s.isClosed(), 'the visitor connection is closed in the end' + shown);
  assert.equal(count(texts, '[dom   ] start failed: timeout:snapshot'), 3, 'first attempt + two retries all timed out' + shown);
  assert.equal(count(texts, '[dom   ] first snapshot retry 1/2'), 1);
  assert.equal(count(texts, '[dom   ] first snapshot retry 2/2'), 1);
  assert.equal(count(texts, '[conn  ] first snapshot'), 0, 'no snapshot was ever delivered');
  const error = s.messages.find((m) => m.type === 'error');
  assert.ok(error, 'the visitor is told why');
  assert.equal(error.msg, '会话建立失败: 首次快照未完成（页面繁忙，已重试 2 次）');
  assert.equal(s.messages.some((m) => m.type === 'sync-ready'), false, 'sync-ready is never sent without a first snapshot');
  assert.equal(count(texts, '[sess  ] close ('), 1, 'the session is cleaned up once');
});

test('v0.142: after the first frame, a page whose resnapshot keeps timing out is retried at 5s intervals, not back to back', { timeout: 120000 }, async (t) => {
  // 首帧正常；1s 后页面改样式集合（引擎全量重拍），接下来两次重拍都超限，第三次恢复正常
  const s = await openSession(t, pageHtml({ slowCalls: 2 }));
  if (!s) return;
  let texts = [];
  for (const end = Date.now() + 95000; Date.now() < end;) {
    await sleep(250);
    texts = s.texts();
    if (s.messages.filter((m) => m.type === 'dom-snapshot').length >= 2) break;
  }
  // 恢复后再留 6s：样式基线已重定，不许再有失败
  await sleep(6000);
  texts = s.texts();
  const fails = s.lines.filter((l) => l.text.includes('[dom   ] start failed: timeout:snapshot'));
  const shown = '\n--- engine log ---\n' + texts.filter((l) => !l.startsWith('[net')).slice(0, 80).map((l) => l.slice(0, 160)).join('\n');
  assert.ok(s.messages.filter((m) => m.type === 'dom-snapshot').length >= 2, 'a resnapshot eventually succeeds and reaches the visitor' + shown);
  assert.equal(fails.length, 2, 'the two slow attempts failed, the third one passed' + shown);
  const gap = fails[1].at - fails[0].at;
  assert.ok(gap >= 10000 + 4700, 'the second attempt starts no earlier than 5s after the first failure (gap ' + gap + 'ms)' + shown);
  assert.equal(count(texts, '[conn  ] first snapshot cold'), 1, 'the first frame was never affected');
  assert.equal(s.isClosed(), null, 'the visitor connection stays open the whole time');
});
