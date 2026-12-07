'use strict';
// v0.136：页面名额闸门的内存预占——放行那一刻页面还没开始分配内存（装配要 2~9 秒），同一拍排队的会话此前全部
// 通过内存检查、一起装配，峰值冲过容器上限（测试机实测 1536MB 上限：10 人 2 秒内到来峰值 1470MB；名额放开后来 20 人
// 即超限，cgroup OOM 杀掉浏览器进程）。现在装配中的页面按"一页预计内存"预占预算，页面稳定后按实际用量计。
// 另：容器内存读数移到 lib/cgroup-memory.js（v1 也扣可回收的文件缓存），宿主可注入读数（options.readMemory）。
// v0.147：预占按模式算——dom 模式不绘制 160MB（实测的 2 倍多）、首帧后 5 秒解除；frame / dl 照旧绘制，仍 250MB / 8 秒；
// XY_PAGE_MEM_RESERVE_MB 给了值则各模式都用它。
// v0.148：不绘制的 dom 页面首帧之后、稳定期里只按半个预占计（它的内存此时已计入容器用量）。
// v0.149：内存不够时让最久没有输入的在线页面让位（访客下次操作时透明复活）；表单里填了内容的不让；并发排队的会话不会一人让出一个。
// v0.151：不绘制的 dom 页面、当前文档 load 之后 1 秒，稳定期里的预占减到四分之一（5 秒满了才全免）；共用页的宿主照旧。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');
const { createCgroupReader } = require('../lib/cgroup-memory');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const MB = 1048576;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HTML = '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif}</style></head><body><p>v0.147 settle</p></body></html>';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f6b0000000049454e44ae426082', 'hex');
// 页面里带一张图：delayMs > 0 时过这么久才回（文档的 load 跟着推迟）；delayMs < 0 时永远不回（load 永远不来）
const withImage = (delayMs) => ({ html: HTML + '<img src="/img.png">', route: (req, res) => {
  if (!req.url.startsWith('/img.png')) return false;
  if (delayMs >= 0) { const tm = setTimeout(() => { try { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); } catch (e) {} }, delayMs); if (tm.unref) tm.unref(); }
  return true;
} });

// 会话停在“拿着名额、页面还没建出来”：launch 返回一个 newPage 永远挂着的假浏览器；close() 之后让 newPage 报错，
// 装配 Promise 得以收尾——否则引擎 close() 等这些会话的装配，测试进程退不出去
function stuckBrowser(t) {
  const original = puppeteer.launch;
  puppeteer.launch = async () => {
    let closing = false;
    return {
      on() {}, version: async () => 'stuck/1.0',
      newPage: () => new Promise((_, reject) => { const tick = setInterval(() => { if (closing) { clearInterval(tick); reject(new Error('browser closed')); } }, 20); tick.unref(); }),
      close: async () => { closing = true; },
    };
  };
  t.after(() => { puppeteer.launch = original; });
}

// 把进程时钟拨快（引擎跑在本测试进程里）：预占到期(60 秒)不用真等。用完复原
function fastForward(t, ms) {
  const real = Date.now;
  let shift = 0;
  Date.now = () => real() + shift;
  t.after(() => { Date.now = real; });
  return (by) => { shift += by; };
}

// 没给 opts.html：会话停在“拿着名额、页面还没建出来”，读数由 cfg.readMemory 注入。
// 给了 opts.html：起一个真实的源站，用真实 Chromium 装配（读数照样注入）；opts.html 是函数时按请求路径给页面
async function host(t, cfg, opts = {}) {
  const logs = [];
  const t0 = Date.now();
  let origin = null; let originUrl = 'http://127.0.0.1:1/';
  if (opts.html) {
    origin = http.createServer((req, res) => {
      // opts.route(req, res)：自己应答某些请求（慢图、永远不回的图……），返回 true 表示处理过了
      try { if (opts.route && opts.route(req, res)) return; } catch (e) {}
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(typeof opts.html === 'function' ? opts.html(req.url) : opts.html); });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    originUrl = 'http://127.0.0.1:' + origin.address().port + '/';
    let probe = null;
    try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
    catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
    await probe.close().catch(() => {});
  }
  const mirror = createMirror({ originUrl, browserPoolSize: 0, chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, logger: { log: (l) => logs.push('[' + String(Date.now() - t0).padStart(6, ' ') + 'ms] ' + String(l)) }, ...cfg });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => {
    await mirror.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (origin) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const open = (path) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify(path ? { type: 'hello', dpr: 1, w: 1280, h: 800, path } : { type: 'hello', dpr: 1, w: 1280, h: 800 })));
    next((m) => m.type === 'session' || m.type === 'error', 6000).then((m) => resolve({ ws, type: m.type, code: m.code, next, seen: () => inbox.map((x) => x.type + (x.code ? ':' + x.code : x.text ? ':text' : '')).join(','), texts: (type) => inbox.filter((x) => x.type === type).map((x) => x.text) }), reject);
  });
  const count = (text) => logs.filter((l) => l.includes(text)).length;
  const lines = (text) => logs.filter((l) => l.includes(text));
  const logsTail = () => logs.slice(-14).map((l) => l.replace(/\s+/g, ' ').slice(0, 70)).join(' | ');
  const dump = () => logs.slice(-45).map((l) => l.replace(/\s+/g, ' ').slice(0, 210)).join('\n     '); // 失败时看引擎日志的尾部
  const at = (text) => { const l = logs.find((x) => x.includes(text)); const m = l && /^\[\s*(\d+)ms\]/.exec(l); return m ? Number(m[1]) : null; }; // 某种日志第一次出现的时刻（相对 t0，毫秒）
  const lastAt = (text) => { const l = logs.filter((x) => x.includes(text)).pop(); const m = l && /^\[\s*(\d+)ms\]/.exec(l); return m ? Number(m[1]) : null; }; // 最后一次出现的时刻
  return { open, count, lines, logsTail, dump, t0, at, lastAt };
}

const queued = (m) => m.type === 'busy' && !!m.text;
const rejected = (m) => m.type === 'error' && m.code === 'SESSION_LIMIT';

test('v0.136 突发到来的一批访客不会同时通过内存闸门：装配中的页面按一页预计内存预占', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  // 已用 790MB / 预算 1228MB：不绘制的 dom 页面预占 160MB（v0.147）——放得下同时装配 2 个（790+160×2=1110；第 3 个要 1270，放不下）。
  // 按 v0.146 的 250MB 时只放得下 1 个（第 2 个要 1290）
  const { open, count, logsTail } = await host(t, { memoryBudgetMb: 1228, maxSessions: 100, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 790 * MB });
  assert.equal(count('[capacity] page mem reserve: dom 160MB (not painted), frame/dl 250MB'), 1, '启动日志写明按模式的预占');
  const clients = await Promise.all(Array.from({ length: 12 }, () => open()));
  assert.ok(clients.every((c) => c.type === 'session'));
  await sleep(1500);
  // 修复前（v0.136 之前）：读数不变，12 个全部通过检查一起去装配（真实环境里随后一起分配内存、冲过容器上限）
  assert.equal(count('per-session launched'), 2, '只有 2 个拿到名额去装配');
  // 其余在排队（收到“正在排队”提示；哪两个拿到名额与连接顺序无关，按“收到提示的连接数”数）；预占不算“内存不足”，不该去杀热页
  const busy = await Promise.all(clients.map((c) => c.next(queued, 5000).then(() => true, () => false)));
  assert.equal(busy.filter(Boolean).length, 10, '其余 10 个都在排队；各连接收到的消息: ' + clients.map((c) => c.ws.readyState + '[' + c.seen() + ']').join(' ') + ' ; 日志尾部: ' + logsTail());
  assert.equal(count('memory tight'), 0);
  assert.equal(count('page cap queue timeout'), 0);
  for (const c of clients) c.ws.terminate();
});

test('v0.136 页面稳定后按实际用量计：预占解除、内存涨上来之后只再放得下 1 个，其余排队到超时被回绝', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  const tick = fastForward(t);
  let usedMb = 790;
  const { open, count } = await host(t, { memoryBudgetMb: 1228, maxSessions: 100, maxLivePages: 40, pageQueueMaxMs: 60000, readMemory: () => usedMb * MB });
  const clients = await Promise.all(Array.from({ length: 12 }, () => open()));
  await sleep(1500);
  assert.equal(count('per-session launched'), 2); // v0.147：不绘制的 dom 页面预占 160MB，790+160×2 ≤ 1228
  // 这两个页面的内存到位（各 +90MB → 970MB）；迟迟不就绪的页面预占最多 60 秒——时钟拨过 61 秒
  usedMb = 970; tick(61000);
  await sleep(1200);
  // 970 + 160（这个新页面自己的预占）≤ 1228，再放 1 个；之后 970 + 160×2 > 1228：没有余量同时装配两个
  assert.equal(count('per-session launched'), 3);
  assert.equal(count('memory tight'), 0, '970+250 ≤ 1228：内存并不紧张，只是没有余量同时装配两个');
  // 剩下 9 个排队超过上限(60 秒)被回绝“已满”（连接随之关闭；回绝消息已在各自的收件箱里）
  const rest = clients.filter((c) => c.ws.readyState === 3);
  assert.equal(rest.length, 9);
  assert.equal(clients.filter((c) => c.ws.readyState === 1).length, 3);
  for (const c of rest) await c.next(rejected, 500);
  assert.equal(count('page cap queue timeout'), 9);
  for (const c of clients) c.ws.terminate();
});

test('v0.147 照旧绘制的页面仍按 250MB 预占：noPaint=off 时 790/1228 只放得下同时装配 1 个', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  const { open, count } = await host(t, { noPaint: 'off', memoryBudgetMb: 1228, maxSessions: 100, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 790 * MB });
  assert.equal(count('[capacity] page mem reserve'), 0, '两种模式都是 250MB（与 v0.146 相同）时不记这一行');
  const clients = await Promise.all(Array.from({ length: 6 }, () => open()));
  await sleep(1500);
  assert.equal(count('per-session launched'), 1, '790 + 250×2 = 1290 > 1228：第 2 个放不下（不绘制时放得下 2 个）');
  assert.equal(count('page cap queue timeout'), 0);
  for (const c of clients) c.ws.terminate();
});

test('v0.147 frame 模式的会话照旧绘制，按 250MB 预占：900/1228 只放 1 个（dom 不绘制时放 2 个）', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  const { open, count } = await host(t, { defaultMode: 'frame', memoryBudgetMb: 1228, maxSessions: 100, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 900 * MB });
  const clients = await Promise.all(Array.from({ length: 6 }, () => open()));
  await sleep(1500);
  assert.equal(count('per-session launched'), 1, '900 + 250×2 = 1400 > 1228（dom 不绘制：900 + 160×2 = 1220，放 2 个）');
  for (const c of clients) c.ws.terminate();
});

test('v0.147 XY_PAGE_MEM_RESERVE_MB 给了值则各模式都按它预占：300 时 790/1228 只放 1 个', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  const { open, count } = await host(t, { pageMemReserveMb: 300, memoryBudgetMb: 1228, maxSessions: 100, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 790 * MB });
  assert.equal(count('[capacity] page mem reserve: dom 300MB (not painted), frame/dl 300MB'), 1);
  const clients = await Promise.all(Array.from({ length: 6 }, () => open()));
  await sleep(1500);
  assert.equal(count('per-session launched'), 1, '790 + 300 = 1090 ≤ 1228 放 1 个；790 + 300×2 = 1390 > 1228：第 2 个放不下（缺省 160 时放得下 2 个）');
  for (const c of clients) c.ws.terminate();
});

test('v0.147 pageMemReserveMb：缺省 0（按模式取 160 / 250）；宿主选项 > 环境变量 > 默认，越界回落；容量覆盖文件里的同名键也认', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const saved = process.env.XY_PAGE_MEM_RESERVE_MB;
  try {
    delete process.env.XY_PAGE_MEM_RESERVE_MB;
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageMemReserveMb, 0);
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', pageMemReserveMb: 250 }).pageMemReserveMb, 250);
    process.env.XY_PAGE_MEM_RESERVE_MB = '200';
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageMemReserveMb, 200);
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', pageMemReserveMb: 250 }).pageMemReserveMb, 250);
    process.env.XY_PAGE_MEM_RESERVE_MB = '-5'; // 低于下限：回落缺省
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageMemReserveMb, 0);
    delete process.env.XY_PAGE_MEM_RESERVE_MB;
    const file = path.join(os.tmpdir(), 'xy-capacity-reserve-' + process.pid + '.env');
    fs.writeFileSync(file, 'XY_PAGE_MEM_RESERVE_MB=250\n');
    try { assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', capacityFile: file }).pageMemReserveMb, 250); } finally { fs.unlinkSync(file); }
    assert.ok(!normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).capacitySummary.includes('pageMemReserveMb'), '容量摘要一行只说会话与页面数');
  } finally {
    if (saved === undefined) delete process.env.XY_PAGE_MEM_RESERVE_MB; else process.env.XY_PAGE_MEM_RESERVE_MB = saved;
  }
});

test('v0.149 pageIdleYieldMs：缺省 0（不让位）；宿主选项 > 环境变量 > 默认，越界回落；容量覆盖文件里的同名键也认', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const saved = process.env.XY_PAGE_IDLE_YIELD_MS;
  try {
    delete process.env.XY_PAGE_IDLE_YIELD_MS;
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageIdleYieldMs, 0);
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', pageIdleYieldMs: 120000 }).pageIdleYieldMs, 120000);
    process.env.XY_PAGE_IDLE_YIELD_MS = '30000';
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageIdleYieldMs, 30000);
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', pageIdleYieldMs: 120000 }).pageIdleYieldMs, 120000);
    process.env.XY_PAGE_IDLE_YIELD_MS = '3600001'; // 高于上限：回落缺省
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).pageIdleYieldMs, 0);
    delete process.env.XY_PAGE_IDLE_YIELD_MS;
    const file = path.join(os.tmpdir(), 'xy-capacity-yield-' + process.pid + '.env');
    fs.writeFileSync(file, 'XY_PAGE_IDLE_YIELD_MS=90000\n');
    try { assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', capacityFile: file }).pageIdleYieldMs, 90000); } finally { fs.unlinkSync(file); }
    assert.ok(!normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).capacitySummary.includes('pageIdleYieldMs'), '容量摘要一行只说会话与页面数');
  } finally {
    if (saved === undefined) delete process.env.XY_PAGE_IDLE_YIELD_MS; else process.env.XY_PAGE_IDLE_YIELD_MS = saved;
  }
});

test('v0.147 不绘制的 dom 页面首帧后 5 秒解除预占，照旧绘制的 8 秒：稳定期没过时第二个会话一直排队（页面迟迟不 load 的照旧等满）', { timeout: 120000 }, async (t) => {
  const tick = fastForward(t);
  // 固定读数 / 预算 1228MB：放得下“新页面自己的预占”，放不下“新页面 + 一个稳定期里的页面”
  //（dom 不绘制读数 1000MB：1000+160 ≤ 1228 < 1000+160×2；照旧绘制读数 900MB：900+250 ≤ 1228 < 900+250×2）
  // 页面里那张图永远不回：文档不会 load，v0.151 的提前减预占不生效
  for (const [engine, usedMb, settleMs, label] of [[{}, 1000, 5000, '不绘制的 dom 页面'], [{ noPaint: 'off' }, 900, 8000, '照旧绘制的 dom 页面']]) {
    const h = await host(t, { ...engine, memoryBudgetMb: 1228, maxSessions: 8, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => usedMb * MB }, withImage(-1));
    if (!h) return;
    const { open, count, logsTail } = h;
    const a = await open();
    assert.equal(a.type, 'session', '第一个访客拿到会话' + logsTail());
    await a.next((m) => m.type === 'dom-snapshot', 20000); // 首帧已发：此后算稳定期
    const readyAt = Date.now();
    const b = await open();
    await b.next(queued, 6000); // b 在排队：a 的页面还在预占
    assert.equal(count('per-session launched'), 1, label + '：首帧后的稳定期里不放行第二个会话');
    const since = Date.now() - readyAt;
    if (since < settleMs - 1500) {
      tick(settleMs - 1200 - since);
      await sleep(400);
      assert.equal(count('per-session launched'), 1, label + '：稳定期没过，仍在排队');
      tick(2000);
    } else {
      tick(settleMs + 1000); // 机器慢、真实时间已经过去大半：只核对稳定期过了之后放行
    }
    for (const end = Date.now() + 10000; count('per-session launched') < 2 && Date.now() < end;) await sleep(100);
    assert.equal(count('per-session launched'), 2, label + '：稳定期一过就放行' + logsTail());
    a.ws.terminate(); b.ws.terminate();
  }
});

test('v0.151 不绘制的 dom 页面装载完（load 之后 1 秒）稳定期的预占就减到四分之一：第二个会话不必等满 5 秒', { timeout: 90000 }, async (t) => {
  // 固定读数 1000MB / 预算 1228MB：放得下“新页面自己的预占 + 一个装载完的页面的四分之一预占”（1000+160+40=1200），
  // 放不下“新页面 + 一个还在装载 / 刚 load 的页面的半个预占”（1240）。时钟不拨快。页面里那张图 3 秒后才回：
  // 首帧（DOMContentLoaded）早就发了，文档要到图回来才 load
  const h = await host(t, { memoryBudgetMb: 1228, maxSessions: 8, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 1000 * MB }, withImage(3000));
  if (!h) return;
  const { open, count, logsTail, lastAt } = h;
  const a = await open();
  assert.equal(a.type, 'session', '第一个访客拿到会话' + logsTail());
  await a.next((m) => m.type === 'dom-snapshot', 20000);
  const readyOff = Date.now() - h.t0; // 首帧已发
  const b = await open();
  await sleep(400);
  assert.equal(count('per-session launched'), 1, '第一个页面还在装载（图没回来）：第二个会话在排队' + logsTail());
  assert.equal(count('admitted after queuing'), 0);
  for (const end = Date.now() + 15000; count('admitted after queuing') < 1 && Date.now() < end;) await sleep(50);
  assert.equal(count('admitted after queuing'), 1, '装载完就放行' + logsTail());
  const gap = lastAt('admitted after queuing') - readyOff;
  assert.ok(gap < 4600, '没有等满 5 秒的稳定期：首帧之后 ' + gap + ' 毫秒放行' + logsTail());
  assert.ok(gap >= 1000, 'load 之后至少过了 1 秒（首帧之后 ' + gap + ' 毫秒放行）');
  for (const end = Date.now() + 10000; count('per-session launched') < 2 && Date.now() < end;) await sleep(100);
  assert.equal(count('per-session launched'), 2, logsTail());
  a.ws.terminate(); b.ws.terminate();
});

test('v0.151 页面取自实例池、页面脚本改写地址（replaceState / pushState）的也一样：装载完就减预占', { timeout: 90000 }, async (t) => {
  // 与上一条同一组读数。两处曾漏掉的情形：① 走实例池的会话页面在取用时已建好，“装载完”的监听要挂在所有路径都经过的地方；
  // ② 页面脚本在 load 之后改写地址（真实站点几乎都有）会触发“导航”事件——换文档只能以 DOMContentLoaded 为准，否则标记被清掉、只能等满 5 秒。
  // 图 1 秒后回（load 约在导航后 1.1 秒），2 秒、2.5 秒时各改写一次地址
  const REWRITE = HTML + '<img src="/img.png"><script>setTimeout(function () { history.replaceState({ r: 1 }, "", "/?r=1"); }, 2000);setTimeout(function () { history.pushState({ r: 2 }, "", "/?r=2"); }, 2500);</script>';
  const h = await host(t, { memoryBudgetMb: 1228, maxSessions: 8, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 1000 * MB, browserPoolSize: 1 },
    { html: REWRITE, route: withImage(1000).route });
  if (!h) return;
  const { open, count, logsTail, lastAt } = h;
  const a = await open();
  assert.equal(a.type, 'session', '第一个访客拿到会话' + logsTail());
  await a.next((m) => m.type === 'dom-snapshot', 20000);
  assert.equal(count('per-session launched'), 0, '页面取自实例池（不是一会话一浏览器）' + logsTail());
  const readyOff = Date.now() - h.t0;
  const b = await open();
  await sleep(400);
  assert.equal(count('admitted after queuing'), 0, '第一个页面还在装载（图没回来）：第二个会话在排队' + logsTail());
  for (const end = Date.now() + 15000; count('admitted after queuing') < 1 && Date.now() < end;) await sleep(50);
  assert.equal(count('admitted after queuing'), 1, '装载完就放行' + logsTail());
  const gap = lastAt('admitted after queuing') - readyOff;
  assert.ok(gap < 4600, '页面脚本改写了地址也不受影响，没有等满 5 秒的稳定期：首帧之后 ' + gap + ' 毫秒放行' + logsTail());
  a.ws.terminate(); b.ws.terminate();
});

test('v0.148 首帧之后不绘制的 dom 页面按半个预占计：装得下就立刻放行下一个，不等稳定期', { timeout: 90000 }, async (t) => {
  // 固定读数 980MB / 预算 1228MB：放得下“一个装配中的整份预占 + 一个首帧后的半个预占”（980+160+80=1220），放不下两份整份（1300）。
  // 时钟不拨快：第二个会话在第一个的首帧之后、稳定期（5 秒）之内就该放行
  const h = await host(t, { memoryBudgetMb: 1228, maxSessions: 8, maxLivePages: 40, pageQueueMaxMs: 120000, readMemory: () => 980 * MB }, { html: HTML });
  if (!h) return;
  const { open, count, logsTail } = h;
  const a = await open();
  await a.next((m) => m.type === 'dom-snapshot', 20000);
  await sleep(700);
  const b = await open();
  for (const end = Date.now() + 10000; count('per-session launched') < 2 && Date.now() < end;) await sleep(100);
  assert.equal(count('per-session launched'), 2, '第一个页面首帧之后只剩半个预占，第二个会话不必等稳定期' + logsTail());
  assert.equal(b.seen().includes('busy:text'), false, '第二个会话没有收到排队提示' + logsTail());
  a.ws.terminate(); b.ws.terminate();
});

// ---- v0.149 内存不够时让最久没有输入的在线页面让位 ----
// 带一张空表单的长页面；/dirty 上页面脚本把一个输入框填上字（算“有内容”，不让位）。读数由测试给：
// 读数 = base − 350MB × 已经让出的页面数（让出一个，内存就回落一截）
const FORM = '<form action=""><input id="q" name="q"><textarea id="n"></textarea><select id="s"><option>a</option><option>b</option></select><label><input type="checkbox" id="c"> c</label></form>';
const TALL = (script) => '<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font:16px sans-serif}section{height:600px}</style></head><body><p id="h">v0.149</p>' + '<section>block</section>'.repeat(12) + FORM + '<script>' + script + '</script></body></html>';
const yieldHtml = (url) => TALL(url.startsWith('/dirty') ? "document.getElementById('q').value='draft';" : '');
const snapshot = (m) => m.type === 'dom-snapshot';
const yielded = 'idle page yielded for a waiting session';
const until = async (check, ms) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(25); return check(); };
// 每一步等什么都写明：机器慢的时候，失败信息里看得出卡在哪一步
// step 绑在 yieldHost 的返回值上（见下）
async function yieldHost(t, cfg = {}) {
  const mem = { base: 1000, evicted: () => 0 };
  const h = await host(t, { memoryBudgetMb: 1228, maxSessions: 8, maxLivePages: 40, pageQueueMaxMs: 20000, pageIdleYieldMs: 1000,
    readMemory: () => (mem.base - 350 * mem.evicted()) * MB, ...cfg }, { html: yieldHtml });
  if (!h) return null;
  mem.evicted = () => h.count(yielded);
  return Object.assign(h, { base: (mb) => { mem.base = mb; }, step: (what) => (p) => p.catch((e) => { throw new Error(what + ' 没等到：' + (e && e.message) + '\n     --- engine log tail ---\n     ' + h.dump()); }) });
}

test('v0.149 内存不够时让最久没有输入的在线页面让位：填了内容的表单不让，接着看下一个', { timeout: 240000 }, async (t) => {
  const h = await yieldHost(t);
  if (!h) return;
  assert.equal(h.count('[capacity] page idle yield: after 1s without input'), 1, '启动日志写明多久没输入可以让位');
  const a = await h.step('打开 a')(h.open()); // 最久没输入；表单是空的
  await h.step('a 的首帧')(a.next(snapshot, 60000));
  const c = await h.step('打开 c')(h.open('/dirty')); // 填了内容：不让
  await h.step('c 的首帧')(c.next(snapshot, 60000));
  const d = await h.step('打开 d')(h.open()); // 最近才有首帧
  await h.step('d 的首帧')(d.next(snapshot, 60000));
  await sleep(1300); // 三个页面都满 1 秒没输入
  h.base(1200); // 1200 + 160 > 1228：放不下新的一页
  const b = await h.step('打开 b')(h.open());
  assert.ok(await until(() => h.count(yielded) === 1, 10000), '有人排队、内存不够：让出一个' + h.logsTail());
  await h.step('b 的首帧')(b.next(snapshot, 60000));
  await sleep(1300);
  h.base(1550); // 扣掉已让出的那一个还是 1200：再来一个仍然放不下
  const e = await h.step('打开 e')(h.open());
  assert.ok(await until(() => h.count(yielded) === 2, 10000), '下一个排队的还能让出一个' + h.logsTail());
  await h.step('e 的首帧')(e.next(snapshot, 60000));
  await sleep(500);
  const gone = h.lines('page evicted (idle)');
  assert.equal(gone.length, 2, '一共让出两个' + h.logsTail());
  assert.ok(!gone.some((l) => l.includes('dirty')), '填了内容的页面始终没让：' + JSON.stringify(gone.map((l) => l.trim().slice(-14))) + h.logsTail());
  assert.equal(h.count('page cap queue timeout'), 0, '新来的两个都进来了，没有被回绝' + h.logsTail());
  for (const s of [a, c, d, b, e]) s.ws.terminate();
});

test('v0.149 让了位的页面在访客下次操作时恢复：回到原来的位置、收到新快照，恢复期间有一声提示', { timeout: 240000 }, async (t) => {
  const h = await yieldHost(t);
  if (!h) return;
  const a = await h.step('打开 a')(h.open());
  await h.step('a 的 sync-ready')(a.next((m) => m.type === 'sync-ready', 60000));
  a.ws.send(JSON.stringify({ type: 'scroll', x: 0, y: 2400 }));
  await sleep(700);
  h.base(1200);
  const b = await h.step('打开 b')(h.open());
  assert.ok(await until(() => h.count(yielded) === 1, 10000), 'a 满 1 秒没输入、内存又放不下 b：a 让位' + h.logsTail());
  await h.step('b 的首帧')(b.next(snapshot, 60000));
  a.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'ArrowDown' }));
  a.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'ArrowDown' }));
  assert.ok(await until(() => h.count('revived in') === 1, 20000), 'a 一操作，页面就重建' + h.logsTail());
  assert.equal(h.count('page evicted (idle)'), 1, '恢复 a 时读数回落过、放得下，没有再让谁的位' + h.logsTail());
  const synced = await a.next((m) => m.type === 'scroll-sync' && m.sy >= 2000, 20000).then(() => true, () => false);
  assert.ok(synced, '重建之后按一次方向键，位置还在 2400 附近' + h.logsTail());
  assert.ok(await a.next(snapshot, 10000).then(() => true, () => false), '重建的页面发来了新的快照' + h.logsTail());
  const notes = a.texts('busy');
  assert.ok(notes.includes('正在恢复页面…') && notes.lastIndexOf('') > notes.indexOf('正在恢复页面…'), '恢复期间有一声提示、恢复完就撤掉：' + JSON.stringify(notes) + h.logsTail());
  a.ws.terminate(); b.ws.terminate();
});

test('v0.149 没有可以让位的页面时照旧：排队到上限被回绝，谁的页面都不动', { timeout: 90000 }, async (t) => {
  // 还不满阈值的不让：阈值 10 秒，排队 3 秒就到上限
  let h = await yieldHost(t, { pageIdleYieldMs: 10000, pageQueueMaxMs: 3000 });
  if (!h) return;
  let a = await h.step('打开 a')(h.open());
  await h.step('a 的首帧')(a.next(snapshot, 60000));
  h.base(1200);
  let b = await h.step('打开 b')(h.open());
  await h.step('b 被回绝')(b.next(rejected, 12000));
  assert.equal(h.count(yielded), 0, '页面要满 10 秒没输入才可以让位' + h.logsTail());
  assert.equal(h.count('page evicted'), 0, '谁的页面都没动' + h.logsTail());
  a.ws.terminate(); b.ws.terminate();
  // 关着（0）时谁都不让
  h = await yieldHost(t, { pageIdleYieldMs: 0, pageQueueMaxMs: 3000 });
  if (!h) return;
  assert.equal(h.count('[capacity] page idle yield'), 0, '关着时不记启动日志');
  a = await h.step('关着时打开 a')(h.open());
  await h.step('关着时 a 的首帧')(a.next(snapshot, 60000));
  await sleep(1300);
  h.base(1200);
  b = await h.step('关着时打开 b')(h.open());
  await h.step('关着时 b 被回绝')(b.next(rejected, 12000));
  assert.equal(h.count(yielded), 0, '关着时即使页面很久没输入也不让位' + h.logsTail());
  assert.equal(h.count('page evicted'), 0);
  a.ws.terminate(); b.ws.terminate();
});

test('v0.149 并发排队的会话不会一人让出一个：两个同时排队，让出一个就都放得下', { timeout: 240000 }, async (t) => {
  const h = await yieldHost(t);
  if (!h) return;
  const a1 = await h.step('打开 a1')(h.open()); await h.step('a1 的首帧')(a1.next(snapshot, 60000));
  const a2 = await h.step('打开 a2')(h.open()); await h.step('a2 的首帧')(a2.next(snapshot, 60000));
  await sleep(1300);
  h.base(1200); // 两个页面都满 1 秒没输入；让出一个之后读数 850，850 + 160×2 ≤ 1228：两个都放得下
  const [b1, b2] = await Promise.all([h.open(), h.open()]);
  await h.step('b1 的首帧')(b1.next(snapshot, 60000)); await h.step('b2 的首帧')(b2.next(snapshot, 60000));
  await sleep(1500);
  assert.equal(h.count(yielded), 1, '只让出一个' + h.logsTail());
  assert.equal(h.count('page evicted (idle)'), 1, '另一个页面还在' + h.logsTail());
  for (const c of [a1, a2, b1, b2]) c.ws.terminate();
});

test('v0.136 内存真的不够时：热页让位、照旧排队、超时回绝；读不到数则不设内存保护', { timeout: 30000 }, async (t) => {
  stuckBrowser(t);
  // 1200 + 250 > 1228：真的放不下一页（排队上限 3 秒：先收到排队提示，再超时回绝）
  let used = 1200 * MB;
  const { open, count } = await host(t, { memoryBudgetMb: 1228, maxSessions: 100, pageQueueMaxMs: 3000, readMemory: () => used });
  const a = await open();
  await a.next(queued, 6000);
  await a.next(rejected, 8000);
  assert.equal(count('memory tight'), 1, '内存真的不够：记一次热页让位');
  assert.equal(count('page cap queue timeout'), 1);
  assert.equal(count('per-session launched'), 0, '没有任何页面被建出来');
  a.ws.terminate();
  // 读数无效（NaN）= 读不到：不设内存保护，12 个照常拿名额
  used = NaN;
  const many = await Promise.all(Array.from({ length: 12 }, () => open()));
  await sleep(1500);
  assert.equal(count('per-session launched'), 12);
  for (const c of many) c.ws.terminate();
});

test('v0.136 有人因内存不足排队时，催最久之前断线的保留页面提前释放；没人排队不催；每 3.5 秒最多催一个', { timeout: 40000 }, async (t) => {
  stuckBrowser(t);
  // 1200 + 120 > 1228：真的放不下一页
  const { open, count } = await host(t, { memoryBudgetMb: 1228, maxSessions: 100, pageQueueMaxMs: 60000, retainPageMs: 15000, readMemory: () => 1200 * MB });
  const a = await open();
  a.ws.terminate(); // A 断线：会话进入 15 秒保留期。此刻没人在排队，不该催
  await sleep(2500);
  assert.equal(count('retain shortened'), 0);
  const b = await open(); // B 因内存不足排队
  await b.next(queued, 6000);
  await sleep(2000); // B 排队满 3 秒 → 催 A 的保留页面提前释放
  assert.equal(count('retain shortened'), 1);
  const c = await open(); await c.next(queued, 6000);
  c.ws.terminate(); // C 也断线进入保留期
  await sleep(600);
  assert.equal(count('retain shortened'), 1, '上一个催促后 3.5 秒内不再催（等页面真正释放、内存回落）');
  await sleep(3500);
  assert.equal(count('retain shortened'), 2, '下一个周期再催一个');
  b.ws.terminate();
});

test('v0.136 options.readMemory 必须是函数', () => {
  assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', readMemory: 1 }), /readMemory/);
  assert.equal(typeof normalizeOptions({ originUrl: 'http://127.0.0.1:1/', readMemory: () => 1 }).readMemory, 'function');
  assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).readMemory, undefined);
});

test('v0.136 容器内存读数：v1 也扣可回收的文件缓存（与 v2 同口径）；无上限、读不到的边界', () => {
  const mk = (files) => ({ readFileSync: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } });
  // cgroup v2：memory.current 扣 inactive_file（total_inactive_file 不算，\b 挡住）
  let r = createCgroupReader(mk({ '/sys/fs/cgroup/memory.current': String(1000 * MB), '/sys/fs/cgroup/memory.stat': 'anon 600\ninactive_file ' + (200 * MB) + '\ntotal_inactive_file 5\n', '/sys/fs/cgroup/memory.max': String(1536 * MB) }));
  assert.equal(r.used(), 800 * MB); assert.equal(r.limit(), 1536 * MB);
  // v2 无上限：memory.max 的内容是 "max"
  r = createCgroupReader(mk({ '/sys/fs/cgroup/memory.current': '1', '/sys/fs/cgroup/memory.max': 'max\n' }));
  assert.equal(r.limit(), 0);
  // cgroup v1（测试机这种）：usage_in_bytes 扣 total_inactive_file——修复前不扣，大流量后文件缓存被当成已用
  r = createCgroupReader(mk({ '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(1309 * MB), '/sys/fs/cgroup/memory/memory.stat': 'rss 894\ninactive_file 1\ntotal_cache 413\ntotal_inactive_file ' + (300 * MB) + '\n', '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(1536 * MB) }));
  assert.equal(r.used(), 1009 * MB); assert.equal(r.limit(), 1536 * MB);
  // v1 无上限：接近 2^63 的数
  r = createCgroupReader(mk({ '/sys/fs/cgroup/memory/memory.usage_in_bytes': '5', '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' }));
  assert.equal(r.used(), 5); assert.equal(r.limit(), 0);
  // 都读不到：用量 null（调用方按不设保护处理）、上限 0
  r = createCgroupReader(mk({}));
  assert.equal(r.used(), null); assert.equal(r.limit(), 0);
  // 缓存比用量还大（统计不同步）→ 0，不出负数
  r = createCgroupReader(mk({ '/sys/fs/cgroup/memory.current': '10', '/sys/fs/cgroup/memory.stat': 'inactive_file 50\n' }));
  assert.equal(r.used(), 0);
});
