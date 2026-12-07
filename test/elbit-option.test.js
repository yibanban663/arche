'use strict';
// v0.168 位图兜底（elbit）的开关要自洽。
// 选项与文档一直写的是“缺省开、elbit:false / XY_ELBIT=0 关”，而页面辅助脚本里把谓词写死成了关：宿主要开也开不了，
// 声明式 closed shadow 宿主（<template shadowrootmode="closed">，解析器直接挂载、引用截获不到）的影子内容在镜像里是空盒子。
// 现在缺省关、显式开：elbit: true（宿主接口）、XY_ELBIT=1（演示服务）、RBI_ENGINE_ELBIT=1（网关适配）。
// 缺省关是这条线本来的做法（文字、表格列、空盒子由镜像文档自己画，位图只留给 canvas 与 video），这里只是把它写明。
// 真实 Chromium 的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');
const { pageHelpers } = require('../lib/page-helpers');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = 'http://127.0.0.1:9/'; // normalizeOptions 只要求是个合法的 http 地址

test('v0.168: elbit is off by default, switches on explicitly, and reaches the page helpers either way', () => {
  assert.equal(normalizeOptions({ originUrl: ORIGIN }).elbit, false, 'off by default — what this line has actually been doing');
  assert.equal(normalizeOptions({ originUrl: ORIGIN, elbit: true }).elbit, true, 'on when asked');
  assert.throws(() => normalizeOptions({ originUrl: ORIGIN, elbit: 'yes' }), TypeError);
  const base = { canvasOpsBudget: 200, canvasStream: false, fontAlign: true, glOpsBudget: 50, glStream: false, maskInputTypes: ['password'], redactAttributes: [], noPaint: 'opacity' };
  const off = pageHelpers(base), on = pageHelpers({ ...base, elbit: true });
  assert.ok(off.includes('const __xyElbitOn = false;'), 'the helpers are built with the predicate off when the option is absent');
  assert.ok(on.includes('const __xyElbitOn = true;'), 'and with it on when the option is true');
  assert.doesNotThrow(() => new Function(on));
  const predicate = on.slice(on.indexOf('window.__xyElbitPred = __xyElbitOn ? ((el) => {'), on.indexOf('window.__xyElbitPred = __xyElbitOn ? ((el) => {') + 1900);
  assert.ok(predicate.includes("if (el.children.length || el.textContent.trim()) return false;"), 'only empty boxes qualify');
  assert.ok(predicate.includes('if (r.width < 16 || r.height < 16 || r.height > 400) return false;'), 'of UI size — the 400px cap keeps long empty columns out');
  assert.ok(predicate.includes("return cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none'"), 'and only transparent ones');
  assert.ok(read('demo/server.js').includes("elbit: process.env.XY_ELBIT === '1',"), 'the demo server turns it on with XY_ELBIT=1');
  const adapter = read('gateway/mirror.js');
  assert.ok(adapter.includes("const elbit = envInt('RBI_ENGINE_ELBIT', 0, 0, 1) === 1;"), 'the gateway adapter with RBI_ENGINE_ELBIT=1, off by default');
  assert.ok(adapter.includes('    elbit, // v0.168 缺省关\n    rendererReap,\n    noPaint,\n  });'), 'and passes it to the engine');
});

// 一个声明式 closed 宿主，旁边放一个同样空、同样透明的普通盒子：开了兜底之后两个都会被截成位图（这就是缺省关的原因）
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:20px;background:#fff}#host,#plain{display:block;width:200px;margin:0 0 12px}</style></head><body>'
  + '<div id="host"><template shadowrootmode="closed"><div style="height:30px;background:#369;color:#fff">closed</div></template></div>'
  + '<div id="plain" style="height:30px"></div></body></html>';

async function visitorPage(t, engine) {
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const origin = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(PAGE); return; }
    res.writeHead(404); res.end();
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 2, readMemory: () => null, obfuscate: false,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } }, ...engine });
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
  await vp.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const frameOf = async () => (await vp.$('#mirrorFrame')).contentFrame();
  const state = async () => { const f = await frameOf(); const out = {}; for (const id of ['host', 'plain']) { const el = await f.$('#' + id); out[id] = el ? await el.evaluate((e) => ({ mark: e.getAttribute('data-xy-elbit'), minH: e.style.minHeight, bg: (e.style.backgroundImage || '').slice(0, 22), h: Math.round(e.getBoundingClientRect().height) })) : null; } return out; };
  // 镜像文档不带脚本，里面的定时器不跑：等待一律在这边反复求值
  const until = async (pred, ms) => { for (let i = 0; i < Math.ceil(ms / 100); i++) { const s = await state().catch(() => null); if (s && s.host && pred(s)) return s; await sleep(100); } return null; };
  const tail = (s) => '\n--- mirror state ---\n' + JSON.stringify(s) + '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net') && !l.startsWith('[rum')).slice(-12).map((l) => l.slice(0, 150)).join('\n');
  return { until, state, tail };
}

test('v0.168: off by default the declarative closed host stays an empty box; switched on it is marked and gets its picture as a bitmap', { timeout: 120000 }, async (t) => {
  const off = await visitorPage(t, {});
  if (!off) return;
  const s0 = await off.until((s) => s.plain.h === 30 && s.host !== null, 15000); // 关着的时候宿主是个 0 高的空盒子，拿旁边的普通盒子确认镜像已出来
  assert.ok(s0, 'the mirror shows the page' + off.tail(await off.state().catch(() => null)));
  assert.equal(s0.host.mark, null, 'off: the host is not marked' + off.tail(s0));
  assert.equal(s0.host.h, 0, 'off: an empty box — the closed content cannot be rebuilt natively (this is what the switch is for)' + off.tail(s0));

  const on = await visitorPage(t, { elbit: true });
  if (!on) return;
  const s1 = await on.until((s) => s.host.mark === '1' && /^url\("data:image\/png/.test(s.host.bg), 15000);
  assert.ok(s1, 'on: the host is marked with the source-side height and its region arrives as a bitmap' + on.tail(await on.state().catch(() => null)));
  assert.equal(s1.host.minH, '30px');
  assert.ok(s1.host.h >= 30, 'the bitmap has a box to sit in' + on.tail(s1));
  assert.equal(s1.plain.mark, '1', 'the same heuristics also catch an ordinary empty transparent box next to it — which is why this is off by default' + on.tail(s1));
});
