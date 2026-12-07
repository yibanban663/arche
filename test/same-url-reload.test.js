'use strict';
// v0.165 同一个地址重新加载之后，镜像要跟着换到新的一页。
// 主框架导航的处理里有一条捷径（v0.119）：地址去掉 # 之后与上次相同、镜像辅助对象还在，就当作页内锚点导航直接返回——文档没有被替换，
// 观察器还在，不必整页重拍。辅助对象 v0.78 起随“新文档脚本”带入，同一个地址重新加载之后它照样在：点站点的 logo 回到当前页、
// 表单提交后回到同一个地址，都被当成锚点导航，新文档上没有观察器也没有重拍，镜像停在重新加载之前的那一页
//（引擎仓库的验证脚本 verify-assets 实测：点指向当前地址的链接之后 3.5 秒内 0 次重拍）。
// 现在看文档身份：装配镜像时在页面窗口上记下当前文档（window.__xyDoc = document，只在这一处写），标记还是当前文档才算锚点导航。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('v0.165: only a navigation that keeps the same document is treated as an anchor navigation', () => {
  const at = serverSource.indexOf('const anchorOnly = hashOnly');
  const check = serverSource.slice(at, serverSource.indexOf('if (anchorOnly) return;', at));
  assert.ok(at > 0 && check.length < 900, 'the navigation handler decides with anchorOnly');
  assert.ok(check.includes('window.__xyDoc === document'), 'the decision looks at the identity of the document, not only at the helper object');
  assert.ok(check.includes('.catch(() => false), 800).catch(() => false)'), 'an evaluation that fails while the context is being replaced counts as a full navigation');
  assert.equal(serverSource.split('window.__xyDoc = document;').length - 1, 1, 'the document mark is written in exactly one place');
  const mark = serverSource.indexOf('window.__xyDoc = document;');
  const startAt = serverSource.indexOf('async function doStartDomMirror() {');
  assert.ok(startAt > 0 && mark > startAt && mark - startAt < 6000, '…when the mirror is put onto the page from the server side — not from the script that runs in every new document');
  assert.ok(!/evaluateOnNewDocument\([^)]*__xyDoc/.test(serverSource), 'nothing that runs in every new document writes it');
});

test('v0.165: a link to the current address reloads the page in the mirror; an anchor link still does not re-snapshot', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  // 源站每请求一次 / 都换一个序号（长度不变：重拍门控的签名看不出区别，只能靠导航后的即时重拍把新页面带过来）
  let loads = 0;
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (req.url.startsWith('/other')) { res.end('<!doctype html><html><head><meta charset="utf-8"></head><body><p id="o">other page</p></body></html>'); return; }
    if (req.url !== '/') { res.end('<!doctype html><html><head></head><body></body></html>'); return; } // 站点图标之类的请求不计
    loads++;
    res.end('<!doctype html><html><head><meta charset="utf-8"><style>body{margin:20px;font:16px sans-serif}a{margin-right:24px}</style></head><body>'
      + '<a id="self" href="/">reload</a><a id="anchor" href="#sec">anchor</a><a id="other" href="/other">other</a>'
      + '<div id="n">load ' + loads + ' of page</div><div id="sec" style="height:1200px"></div></body></html>');
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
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
  let snapshots = 0, lastSnapN = null;
  const cdp = await vp.createCDPSession();
  await cdp.send('Network.enable');
  // 收到的每个整页快照里 #n 那一行是什么（夹具自己的内容）
  cdp.on('Network.webSocketFrameReceived', ({ response }) => { try { const j = JSON.parse(response.payloadData); if (j.type !== 'dom-snapshot') return; snapshots++; const m = /id="n"[^>]*>([^<]*)</.exec(j.html || ''); lastSnapN = m ? m[1] : null; } catch (e) {} });
  const frameOf = async () => (await vp.$('#mirrorFrame')).contentFrame();
  // 镜像文档不带脚本，里面的定时器不跑：等待一律在这边反复求值
  const until = async (read, want, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { if ((await vp.$('#mirrorFrame').catch(() => null)) && await read(await frameOf()).catch(() => null) === want) return true; await sleep(100); } return false; };
  const text = (id) => async (f) => { const el = await f.$(id); return el ? (await el.evaluate((e) => e.textContent.trim())) : null; };
  const click = async (id) => { const h = await (await frameOf()).$(id); await h.click(); };
  const tail = (extra) => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-16).map((l) => l.slice(0, 150)).join('\n')
    + '\n--- snapshots ' + snapshots + ', last one carries #n=' + lastSnapN + ', origin loaded ' + loads + ' times' + (extra ? ', ' + extra : '') + ' ---\n';
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  assert.ok(await until(async (f) => (await text('#n')(f)) !== null, true, 15000), 'the mirror shows the page' + tail());
  await sleep(1200); // 过了首拍之后 700ms 的合并窗口，下数才准
  const snaps0 = snapshots, n0 = await text('#n')(await frameOf());
  assert.match(n0, /^load \d+ of page$/);

  // 锚点链接：文档没有被替换，不该整页重拍（v0.119 的捷径照旧）
  await click('#anchor');
  await sleep(2000);
  assert.equal(await text('#n')(await frameOf()), n0, 'the anchor link keeps the page');
  assert.equal(snapshots, snaps0, 'an anchor link does not re-snapshot' + tail());

  // 指向当前地址的链接：源站重新加载（序号变），镜像要换到新的一页
  const loads0 = loads;
  await click('#self');
  const moved = await until(async (f) => { const s = await text('#n')(f); return s !== null && s !== n0; }, true, 8000);
  const mirrorN = await text('#n')(await frameOf().catch(() => null)).catch(() => null);
  assert.ok(moved, 'after reloading the same address the mirror shows the new load' + tail('mirror #n=' + mirrorN));
  assert.ok(loads > loads0, 'the origin was requested again');
  assert.ok(snapshots > snaps0 && lastSnapN === mirrorN, 'the new document was snapshotted and that is what the mirror shows' + tail());

  // 对照：去别的路径照旧
  await click('#other');
  assert.ok(await until(text('#o'), 'other page', 8000), 'a link to another path still moves the mirror' + tail());
});
