'use strict';
// v0.136 / v0.143 页面 → 渲染进程的对应与关闭后的收尾（lib/renderer-tracker.js）。
// v0.143 起对应用 CPU 印记：让页面主线程空转几拍，每拍都在涨、拍间歇里几乎不涨的渲染进程才是它的——此前按“建页面窗口里
// 新出现的进程”来认，在池化的 Chromium 上会认成替补进程（新页面直接用上老的备用进程，同时再起一个新的备用进程）。
// /proc 用假文件系统模拟；页面用假对象（evaluate 时让指定进程的 CPU 时间涨，模拟空转）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const puppeteer = require('puppeteer').default;
const { WebSocket } = require('ws');
const { createMirror } = require('..');
const { normalizeOptions } = require('../lib/options');
const { createRendererTracker } = require('../lib/renderer-tracker');

// procs: { pid: { pid, cmd, start, cpu } }；start 是启动时刻（开机后的滴答数），cpu 是 CPU 时间（滴答数）。
// /proc/<pid>/stat 去掉 pid 与 (comm) 之后：第 12、13 项 utime、stime，第 20 项启动时刻
function fakeProc(procs) {
  return {
    readdirSync: (p) => { if (p !== '/proc') throw new Error('ENOENT'); return ['cpuinfo', '1', ...Object.keys(procs)]; },
    readFileSync: (p) => {
      const m = /^\/proc\/(\d+)\/(cmdline|stat)$/.exec(p);
      if (!m || !procs[m[1]]) throw new Error('ENOENT');
      const pr = procs[m[1]];
      if (m[2] === 'cmdline') return pr.cmd;
      return pr.pid + ' (chrome (beta)) S 1 1 1 0 -1 4194560 10 0 0 0 ' + Math.floor(pr.cpu) + ' 0 0 0 20 0 3 0 ' + pr.start + ' 0 0\n';
    },
  };
}
const R = (pid, start, cpu = 0) => ({ pid: String(pid), cmd: '/opt/chrome --type=renderer --lang=zh-CN\0', start, cpu });
const GPU = (pid) => ({ pid: String(pid), cmd: '/opt/chrome --type=gpu-process\0', start: 1, cpu: 0 });
const bump = (procs, pid, by) => { procs[pid].cpu += by; };
const PULSES = ['pulse', 'idle', 'pulse', 'idle', 'pulse', 'idle', 'pulse'];

test('v0.143 对应：空转几拍里每拍都在涨、拍间歇里不涨的渲染进程才是页面的；闲着的替补进程、一直在忙的邻居都不算', async () => {
  const procs = { 1: GPU(1), 10: R(10, 1000), 11: R(11, 2000), 12: R(12, 2100) }; // 10 替补（闲着）、11 页面的、12 忙碌的邻居
  const order = [];
  const tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => { order.push('idle'); bump(procs, 12, 2); } });
  const page = { evaluate: async () => { order.push('pulse'); bump(procs, 11, 8); bump(procs, 12, 2); } };
  assert.equal(tr.enabled(), true, '读得到 /proc');
  assert.equal(await tr.identifyLater(page, 0), 11);
  assert.deepEqual(order, PULSES, '四拍、三个间歇');
  assert.equal(tr.pid(page), 11);
});

test('v0.143 对不上就记 unknown：页面自己正忙着、不止一个在涨、一个都不涨、页面没法执行脚本、中途才出现的进程', async () => {
  // 页面自己在间歇里也在用 CPU（动画、定时器）：它的间歇不干净
  let procs = { 11: R(11, 2000) };
  let tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => { bump(procs, 11, 2); } });
  assert.equal(await tr.identifyLater({ evaluate: async () => { bump(procs, 11, 8); } }, 0), null, '页面自己正忙着');
  // 两个进程每拍都涨、间歇都干净（两个页面同时打拍子）：分不出
  procs = { 11: R(11, 2000), 12: R(12, 2100) };
  tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => {} });
  assert.equal(await tr.identifyLater({ evaluate: async () => { bump(procs, 11, 8); bump(procs, 12, 8); } }, 0), null, '不止一个在涨');
  // 一个都不涨（脚本没跑起来）：unknown
  procs = { 11: R(11, 2000) };
  tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => {} });
  assert.equal(await tr.identifyLater({ evaluate: async () => {} }, 0), null, '一个都不涨');
  // 页面已经关了 / 正在导航：evaluate 抛错 → unknown，不往上抛
  procs = { 11: R(11, 2000) };
  tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => {} });
  assert.equal(await tr.identifyLater({ evaluate: async () => { throw new Error('Execution context was destroyed'); } }, 0), null, '页面没法执行脚本');
  // 中途才出现的进程（比如新的替补）：不在第一张表里，不是候选
  procs = { 11: R(11, 2000) };
  tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => { if (!procs[13]) procs[13] = R(13, 3000); } });
  const late = { evaluate: async () => { if (procs[13]) bump(procs, 13, 8); } };
  assert.equal(await tr.identifyLater(late, 0), null, '中途才出现的进程不算');
  assert.equal(tr.pid(late), null);
});

test('v0.143 收尾只在进程还在、启动时刻没变、仍是渲染进程时结束它；没对应的页面不动', async () => {
  const procs = { 10: R(10, 1000) };
  const killed = [];
  const tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => {}, kill: (pid, sig) => { killed.push([pid, sig]); delete procs[pid]; } });
  const page = { evaluate: async () => { bump(procs, 10, 8); } };
  assert.equal(await tr.identifyLater(page, 0), 10);
  assert.equal(await tr.reap(page), 'killed', '关闭后还在 → 结束它');
  assert.deepEqual(killed, [[10, 'SIGKILL']]);
  assert.equal(await tr.reap(page), 'unknown', '同一条记录只收尾一次');
  assert.equal(await tr.reap({ id: 99 }), 'unknown', '没对应上的页面');

  // Chromium 自己在延迟内把进程收走了 → gone，不发信号
  procs[12] = R(12, 6000);
  const page2 = { evaluate: async () => { bump(procs, 12, 8); } };
  await tr.identifyLater(page2, 0);
  const pending = tr.reap(page2, 1500);
  delete procs[12];
  assert.equal(await pending, 'gone');
  // pid 被别的进程复用（启动时刻变了）→ changed，不发信号
  procs[13] = R(13, 7000);
  const page3 = { evaluate: async () => { bump(procs, 13, 8); } };
  await tr.identifyLater(page3, 0);
  const pending3 = tr.reap(page3, 1500);
  procs[13] = R(13, 9000);
  assert.equal(await pending3, 'changed');
  // 那个 pid 已经不是渲染进程了 → changed（list 里没有它）
  procs[14] = R(14, 7500);
  const page4 = { evaluate: async () => { bump(procs, 14, 8); } };
  await tr.identifyLater(page4, 0);
  const pending4 = tr.reap(page4, 1500);
  procs[14] = GPU(14);
  assert.equal(await pending4, 'changed');
  assert.deepEqual(killed, [[10, 'SIGKILL']], '后三种情况都没有结束任何进程');
});

test('v0.151 建页面不排进对应的队列：同时来的页面同时建、不排在别的页面的对应后面；对应之间仍是一个一个来；建失败不碍别的', async () => {
  const procs = {};
  const tr = createRendererTracker({ fs: fakeProc(procs), sleep: async () => {} });
  const events = [];
  let live = 0, maxLive = 0;
  const target = (name, fail) => ({
    newPage: () => new Promise((resolve, reject) => {
      live++; maxLive = Math.max(maxLive, live);
      setTimeout(() => { live--; events.push(name); if (fail) reject(new Error('context gone')); else resolve({ name }); }, 20);
    }),
  });
  const pages = await Promise.all([tr.openTracked(target('a')), tr.openTracked(target('b')), tr.openTracked(target('c'))]);
  assert.deepEqual(pages.map((p) => p.name), ['a', 'b', 'c']);
  assert.equal(maxLive, 3, '三个页面同时在建，不是一个建完再建下一个');
  await assert.rejects(tr.openTracked(target('x', true)), /context gone/);
  assert.equal((await tr.openTracked(target('d'))).name, 'd', '一个建失败不碍别的');
  // 有页面的对应正卡着（第一拍求值不返回）：这时来的页面照常开，不排在它后面
  //（测试机 24 个访客同时分叉：18 个在装配时，晚来的建页面排了 4–6 秒）
  let releaseEval = null, hold = true;
  const identifying = tr.identifyLater({ evaluate: () => new Promise((resolve) => { if (hold) releaseEval = resolve; else resolve(); }) }, 0);
  for (let i = 0; i < 20 && !releaseEval; i++) await new Promise((r) => setImmediate(r));
  assert.equal(typeof releaseEval, 'function', '对应已经开始了');
  assert.equal((await tr.openTracked(target('e'))).name, 'e', '建页面不等对应');
  hold = false; releaseEval({}); // 放行：后面几拍不再卡
  assert.equal(await identifying, null, '没有渲染进程 → 对不上');
  // 两个页面的对应不同时打拍子（会互相混淆）：一个做完另一个才开始
  let busy = 0, maxBusy = 0;
  const gated = () => ({ evaluate: async () => { busy++; maxBusy = Math.max(maxBusy, busy); await new Promise((r) => setTimeout(r, 5)); busy--; } });
  await Promise.all([tr.identifyLater(gated(), 0), tr.identifyLater(gated(), 0)]);
  assert.equal(maxBusy, 1, '同一时刻只有一个页面在打拍子');
});

test('v0.136 非 Linux / 读不到 /proc：不启用，建页面照常，对应与收尾静默返回 unknown', async () => {
  const fs = { readdirSync: () => { throw new Error('ENOENT'); }, readFileSync: () => { throw new Error('ENOENT'); } };
  const tr = createRendererTracker({ fs });
  assert.equal(tr.enabled(), false);
  let made = 0;
  const page = await tr.openTracked({ newPage: async () => ({ id: ++made }) });
  assert.equal(page.id, 1);
  assert.equal(await tr.identifyLater(page, 0), null);
  assert.equal(tr.pid(page), null);
  assert.equal(await tr.reap(page), 'unknown');
});

// ---- 引擎接线：会话页面经 openTracked 创建、首帧之后 identifyLater、关闭处调 reap；关着时这些都不碰 ----
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function host(t, options) {
  const mirror = createMirror({ browserPoolSize: 0, originUrl: 'http://127.0.0.1:1/', logger: { log() {} }, ...options });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => {
    await mirror.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { mirror, url: `ws://127.0.0.1:${server.address().port}/ws` };
}
async function hello(t, url) {
  const socket = new WebSocket(url);
  t.after(() => socket.terminate());
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'hello', dpr: 1, w: 1280, h: 800 }));
  await once(socket, 'message');
  return socket;
}
// 假浏览器：newPage 返回一个停在导航里的页面（页面创建已完成、导航不结束），关闭页面即打断导航
function stuckNavigation(t) {
  const original = puppeteer.launch;
  const started = deferred();
  const navigation = deferred();
  const page = new EventEmitter();
  const cdp = new EventEmitter();
  cdp.send = async () => ({});
  page.createCDPSession = async () => cdp;
  page.goto = () => { started.resolve(); return navigation.promise; };
  let closed = 0;
  page.close = async () => { closed++; navigation.reject(new Error('navigation interrupted')); };
  const browser = new EventEmitter();
  browser.version = async () => 'test browser';
  browser.newPage = async () => page;
  browser.close = async () => {};
  puppeteer.launch = async () => browser;
  t.after(() => { puppeteer.launch = original; });
  return { started, page, closed: () => closed };
}

test('v0.136 引擎接线：开着收尾时会话页面经 openTracked 创建、关闭时调 reap（没到首帧就不对应）；关着时这些都不碰', { timeout: 15000 }, async (t) => {
  const calls = [];
  const fake = { openTracked: async (target) => { calls.push('open'); return target.newPage(); }, identifyLater: async () => { calls.push('identify'); return null; }, reap: async () => { calls.push('reap'); return 'killed'; } };
  const nav = stuckNavigation(t);
  const { mirror, url } = await host(t, { rendererReap: true, rendererTracker: fake });
  hello(t, url);
  await nav.started.promise;
  await mirror.close();
  assert.equal(nav.closed(), 1, '页面被关闭');
  assert.deepEqual(calls, ['open', 'reap'], '导航没结束、没有首帧：不做对应');

  calls.length = 0;
  const nav2 = stuckNavigation(t);
  const second = await host(t, { rendererReap: false, rendererTracker: fake });
  hello(t, second.url);
  await nav2.started.promise;
  await second.mirror.close();
  assert.equal(nav2.closed(), 1);
  assert.deepEqual(calls, [], '关着时不经过注入的跟踪器');
});

test('v0.136 options：rendererReap 缺省关、XY_RENDERER_REAP=1 开、非布尔报错；rendererTracker 必须带 openTracked/identifyLater/reap', () => {
  const previous = process.env.XY_RENDERER_REAP;
  try {
    delete process.env.XY_RENDERER_REAP;
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).rendererReap, false);
    process.env.XY_RENDERER_REAP = '1';
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/' }).rendererReap, true);
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', rendererReap: false }).rendererReap, false, '宿主选项优先于环境变量');
    assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', rendererReap: 'yes' }), /rendererReap/);
    assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', rendererTracker: {} }), /rendererTracker/);
    assert.throws(() => normalizeOptions({ originUrl: 'http://127.0.0.1:1/', rendererTracker: { openTracked() {}, reap() {} } }), /identifyLater/, 'v0.143 起还要有 identifyLater');
    const tracker = { openTracked() {}, identifyLater() {}, reap() {} };
    assert.equal(normalizeOptions({ originUrl: 'http://127.0.0.1:1/', rendererTracker: tracker }).rendererTracker, tracker);
  } finally {
    if (previous === undefined) delete process.env.XY_RENDERER_REAP; else process.env.XY_RENDERER_REAP = previous;
  }
});
