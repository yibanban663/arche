'use strict';
// v0.173 会话过期之后，带“重新开始”的提示条要立刻显示。
// v0.106 起 prod 入口页断线重连后的 1.5 秒内不显示提示条（一两秒内自愈的断线，访客无感）。可这条规则不分情形：
// 会话过期（访客端收到终局错误、要点“重新开始”）、被其他标签页接管、已撤销——这些不会再自动重连的状态也先藏 1.5 秒。
// “重新开始”按钮就在提示条里：按钮自己已标记为显示，整条提示条却是 display:none，访客干等 1.5 秒才看得到，
// 脚本按“按钮可见”往下走时点不到它（引擎仓库的恢复用例：过期后显式重新开始）。
// 现在只对还会自动重连的断线才这样藏。真实 Chromium 的用例没有可用 Chromium 时跳过。
// XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const fs = require('node:fs');
const path = require('node:path');
const client = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = '<!doctype html><html><head><meta charset="utf-8"></head><body><h1 id="h">restart</h1><p>text</p></body></html>';

test('v0.173: the notice is only held back while a reconnect is still going to happen', () => {
  const at = client.indexOf('function availability(online, text) {');
  assert.ok(at > 0, 'availability exists');
  const body = client.slice(at, client.indexOf('\n  }\n', at));
  assert.ok(body.includes("if (!online && document.body.classList.contains('prod') && retryAllowed) {"), 'the 1.5s hold-back is for disconnects that will reconnect on their own');
  const terminal = client.slice(client.indexOf("if (j.terminal) {"), client.indexOf("if (j.terminal) {") + 1500);
  assert.ok(terminal.includes('retryAllowed = false;') && terminal.indexOf('retryAllowed = false;') < terminal.indexOf('availability(false, j.msg);'), 'a terminal error rules out reconnecting before it reports, so the notice comes up at once');
  assert.ok(terminal.includes("m('newSession').hidden = false;"), 'with the restart button');
});

test('v0.173: after the session expires the restart button is on screen the moment it is offered, and it starts a new session', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const GRACE = 500;
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, sessionGraceMs: GRACE, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] });
  t.after(async () => {
    await browser.close().catch(() => {});
    await mirror.close().catch(() => {});
    server.closeAllConnections(); origin.closeAllConnections();
    await new Promise((resolve) => server.close(resolve)); await new Promise((resolve) => origin.close(resolve));
  });
  const vp = await browser.newPage();
  await vp.setViewport({ width: 800, height: 600 });
  await vp.bringToFront();
  // 测试专用的打断：__blockReconnect 为真时，新开的连接在打开的那一刻就被关掉（访客端自己的逻辑看不到它）。
  // 会话令牌只比“是不是同一个”，不输出
  await vp.evaluateOnNewDocument(() => {
    const Native = WebSocket;
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args);
        window.__testSocket = this;
        this.addEventListener('open', (event) => { if (window.__blockReconnect) { event.stopImmediatePropagation(); this.close(); } });
        this.addEventListener('message', (event) => {
          let m; try { m = JSON.parse(event.data); } catch (e) { return; }
          if (m.type === 'session') window.__sessionProof = m.token;
        });
      }
    };
  });
  const online = () => vp.waitForFunction(() => document.querySelector('#connectionNotice').hidden && !document.querySelector('#mirrorScroll').inert, { timeout: 30000 });
  const state = () => vp.evaluate(() => ({ noticeHidden: document.querySelector('#connectionNotice').hidden, inert: document.querySelector('#mirrorScroll').inert,
    offered: !document.querySelector('#newSession').hidden, buttonHeight: Math.round(document.querySelector('#newSession').getBoundingClientRect().height), sameProof: null }));
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-10).map((l) => l.slice(0, 150)).join('\n');
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await online();
  const frameOf = async () => (await vp.$('#mirrorFrame')).contentFrame();
  // 镜像文档不带脚本，里面的定时器不跑：等待一律在这边反复求值（整页重建的一瞬文档会换掉，读失败就接着等）
  const until = async (pred, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { let ok = false; try { ok = await pred(await frameOf()); } catch (e) {} if (ok) return true; await sleep(100); } return false; };
  assert.ok(await until(async (f) => !!(await f.$('#h')), 15000), 'the mirror shows the page' + tail());
  const proof = () => vp.evaluate(() => window.__sessionProof);
  const first = await proof();
  // 访客断开，且一直不许重连；过了宽限期会话过期
  await vp.evaluate(() => { window.__blockReconnect = true; window.__testSocket.close(); });
  await vp.waitForFunction(() => !document.querySelector('#connectionNotice').hidden && document.querySelector('#mirrorScroll').inert, { timeout: 30000 });
  await sleep(GRACE + 500);
  await vp.evaluate(() => { window.__blockReconnect = false; });
  await vp.waitForFunction(() => !document.querySelector('#newSession').hidden, { timeout: 20000 });
  const offered = await state();
  assert.equal(offered.inert, true, 'an expired session does not go on' + tail());
  assert.equal(offered.noticeHidden, false, 'the notice is on screen the moment the restart is offered — not 1.5s later' + JSON.stringify(offered) + tail());
  assert.ok(offered.buttonHeight > 0, 'and so is the button' + JSON.stringify(offered) + tail());
  assert.equal(await proof(), first, 'the expired session did not silently become a new one' + tail());
  await vp.click('#newSession'); // 点得到
  await online();
  assert.ok(await until(async (f) => !!(await f.$('#h')), 20000), 'the restarted session shows the page again' + tail());
  assert.notEqual(await proof(), first, 'the manual restart makes a new session' + tail());
});
