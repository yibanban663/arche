'use strict';
// v0.167 closed shadow DOM 组件内部变了，镜像要跟着变。
// 补丁路径的原地合并（v0.94：同标签元素复用、原地改属性和子节点）靠“旧元素有影子根 / 新内容里有声明式影子模板”认出影子宿主、改为整体替换。
// closed 的两头都认不出来：旧元素的 element.shadowRoot 是 null，新内容里的 <template shadowrootmode="closed"> 解析（setHTMLUnsafe）
// 时已经被消费成影子根。于是宿主被原地合并：新解析出来的影子根被丢掉，旧的留在原地——注入之后才建的组件不显示，
// 组件内部切换（选中态、展开、换文案）镜像一律不动（引擎仓库的通用性基准 cshadow 三项不过）。
// 现在解析时给声明式影子模板的宿主打记号（data-xy-sroot），合并前按记号认宿主。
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
const client = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('v0.167: shadow hosts are marked when the fragment is parsed, and the in-place merge refuses them — closed ones included', () => {
  assert.ok(client.includes("const SHADOW_MARK = 'data-xy-sroot';"), 'the mark has a name');
  const mark = client.slice(client.indexOf('const markShadowHosts = (root) => {'), client.indexOf('const markShadowHosts = (root) => {') + 700);
  assert.ok(mark.includes("if (el.hasAttribute('shadowrootmode')) {") && mark.includes("host.setAttribute(SHADOW_MARK, el.getAttribute('shadowrootmode') || '')"), 'the parent of a declarative shadow template is marked with its mode');
  assert.ok(mark.includes('if (el.content) markShadowHosts(el.content);'), 'nested templates are walked too');
  assert.ok(client.includes('      markShadowHosts(pre.content); // v0.167'), 'the mark is written in the inert pre-parse, which every fragment goes through');
  const morph = client.slice(client.indexOf('  function morphNode(a, b) {'), client.indexOf('  function morphNode(a, b) {') + 900);
  assert.ok(morph.includes('if (isShadowHost(a) || isShadowHost(b)) return false;'), 'morphNode refuses hosts on either side');
  assert.ok(client.includes('el.shadowRoot || el.hasAttribute(SHADOW_MARK) || el.querySelector(\'template[shadowrootmode]\')'), 'a host is: an open root, the mark, or a template still waiting to be parsed');
  // 三个不看返回值的调用点都看了：outer 补丁的顶层、按 id 对齐的合并
  assert.ok(client.includes('next.tagName === el.tagName && morphNode(el, next) !== false) { /* 已原地合并 */ }'), 'an outer patch replaces the element when the merge is refused');
  assert.ok(client.includes('if (old && morphNode(old, n) === true) { keep.add(old); el.appendChild(old); }'), 'and so does the aligned merge of an inner patch');
  assert.ok(!/if \(old\) \{ morphNode\(old, n\); keep\.add\(old\);/.test(client), 'no call site ignores the refusal any more');
});

test('v0.167: a closed shadow component that changes inside is replaced in the mirror — both one made before and one made after the first snapshot', { timeout: 90000 }, async (t) => {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return; }
  await probe.close().catch(() => {});
  // 两个 closed 宿主：#pre 在页面脚本里建（点一下切换内部盒子的高度），#post 在注入之后点按钮才建。
  // 影子根从外面查不到，只能量宿主自己的高度：内部盒子撑出来的
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (req.url !== '/') { res.end('<!doctype html><html><head></head><body></body></html>'); return; }
    res.end('<!doctype html><html><head><meta charset="utf-8"><style>body{margin:20px;font:16px sans-serif}#pre,#post{display:block;width:200px;border:1px solid #99a;margin:0 0 12px}</style></head><body>'
      + '<div id="pre" title="pre"></div><div id="post"></div><button id="mk">make</button>'
      + '<script>'
      + '(function () { const host = document.getElementById("pre"); const sr = host.attachShadow({ mode: "closed" });'
      + '  sr.innerHTML = \'<div class="box" style="height:20px;background:#2c7">pre</div>\';'
      + '  host.addEventListener("click", function () { const box = sr.querySelector(".box"); box.style.height = box.style.height === "200px" ? "20px" : "200px"; });'
      + '})();'
      + 'document.getElementById("mk").addEventListener("click", function () { const host = document.getElementById("post");'
      + '  const sr = host.attachShadow({ mode: "closed" }); sr.innerHTML = \'<div class="box" style="height:120px;background:#369">post</div>\'; });'
      + '</script></body></html>');
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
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
  let patches = 0;
  const cdp = await vp.createCDPSession();
  await cdp.send('Network.enable');
  cdp.on('Network.webSocketFrameReceived', ({ response }) => { try { const j = JSON.parse(response.payloadData); if (j.type === 'dom-patches' && Array.isArray(j.patches)) patches += j.patches.filter((p) => p && p.outer !== undefined).length; } catch (e) {} });
  const frameOf = async () => (await vp.$('#mirrorFrame')).contentFrame();
  // 镜像文档不带脚本，里面的定时器不跑：等待一律在这边反复求值
  const until = async (read, want, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { if ((await vp.$('#mirrorFrame').catch(() => null)) && await read(await frameOf().catch(() => null)).catch(() => null) === want) return true; await sleep(100); } return false; };
  const height = (id) => async (f) => { const el = await f.$(id); return el ? Math.round(await el.evaluate((e) => e.getBoundingClientRect().height)) : null; };
  const now = async (id) => { try { return await height(id)(await frameOf()); } catch (e) { return null; } };
  const click = async (id) => { const h = await (await frameOf()).$(id); await h.click(); };
  const tail = (extra) => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-16).map((l) => l.slice(0, 150)).join('\n')
    + '\n--- outer patches received: ' + patches + ' ---' + (extra ? '\n' + extra : '');
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  assert.ok(await until(async (f) => (await height('#pre')(f)) !== null, true, 15000), 'the mirror shows the page' + tail());
  // 首帧：#pre 的影子内容已经撑开（2px 边框 + 20px 盒子）；#post 还没有影子根，只剩边框
  assert.equal(await now('#pre'), 22, 'the closed root of #pre is built with the first snapshot' + tail());
  assert.equal(await now('#post'), 2, '#post has no shadow root yet' + tail());
  await sleep(1200); // 过了首拍之后 700ms 的合并窗口，下数才准

  // 组件内部切换：服务端闭包把盒子改成 200px → 宿主 outer 补丁 → 镜像里的宿主要换成一个影子根是新的
  await click('#pre');
  assert.ok(await until(height('#pre'), 202, 8000), 'after the component toggles inside, the mirror host follows' + tail('#pre is ' + (await now('#pre'))));
  // 再切回去：同一个宿主的第二次更新
  await click('#pre');
  assert.ok(await until(height('#pre'), 22, 8000), 'and back' + tail('#pre is ' + (await now('#pre'))));

  // 注入之后才建的 closed 组件
  await click('#mk');
  assert.ok(await until(height('#post'), 122, 8000), 'a closed root created after the first snapshot shows up' + tail('#post is ' + (await now('#post'))));
  assert.ok(patches >= 3, 'three host patches were sent for three changes' + tail());
});
