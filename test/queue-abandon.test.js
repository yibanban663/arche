'use strict';
// v0.134：访客在排队等页面名额时离开——保留期满后放弃排队并结束会话，不再建出没人看的“僵尸页面”把内存预算顶满；
// 排队中被结束的会话不再在页面名额账里留下永远不删的记录。
// 回归背景（测试机实测）：100 个新访客 50 秒内到来，87 个排队中离开；他们的排队请求没有取消，陆续拿到名额建出页面，
// 而到点释放页面的定时器在“页面还没建出来”时已空转掉——16 个没人看的页面把 1.5GB 的预算占满，之后 40 个访客全部排队两分钟后被拒。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function host(t, cfg) {
  const logs = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:1/', browserPoolSize: 0, logger: { log: (l) => logs.push(String(l)) }, ...cfg });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  t.after(async () => {
    await mirror.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  // 连接并（可带令牌）发 hello，等到握手应答为止。会话已被结束时握手本身就是终局错误（没有 session 消息）；
  // 会话还在（哪怕仍在排队）则先收到 session(resumed=true)——排队中的会话尚未就绪，之后的恢复会被引擎按既有行为拒绝，不在本组断言范围
  const open = (resume) => new Promise((resolve, reject) => {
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
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', resume, dpr: 1, w: 1280, h: 800 })));
    next((m) => m.type === 'session' || m.type === 'error', 6000).then((m) => resolve({ ws, token: m.token, type: m.type, code: m.code, resumed: m.resumed, next }), reject);
  });
  const count = (text) => logs.filter((l) => l.includes(text)).length;
  return { open, count };
}

const queued = (m) => m.type === 'busy' && !!m.text;

test('v0.134 排队中离开的访客：保留期满后放弃排队并结束会话；在线排队的访客不受影响', { timeout: 20000 }, async (t) => {
  stuckBrowser(t);
  // 内存预算 1MB：人人都在排队等名额，不会走到浏览器装配。读数由测试给（已用 2MB）：没有 cgroup 的机器上读不到数，闸门就形同虚设
  const { open, count } = await host(t, { memoryBudgetMb: 1, retainPageMs: 400, readMemory: () => 2 * 1048576 });
  const a = await open(); const b = await open();
  assert.equal(a.type, 'session'); assert.equal(b.type, 'session');
  await a.next(queued, 6000); await b.next(queued, 6000);
  b.ws.terminate(); // 访客 B 关掉标签页
  await sleep(1500);
  assert.equal(count('abandon queued session'), 1);
  assert.equal(count('[sess  ] close'), 1, '只有 B 的会话被结束，A 的还在排队');
  // B 超过保留期才回来：会话已结束 → 握手即终局错误，客户端据此换新会话
  const b2 = await open(b.token);
  assert.equal(b2.type, 'error'); assert.equal(b2.code, 'SESSION_EXPIRED');
  a.ws.terminate(); b2.ws.terminate();
});

test('v0.134 保留期设为 0（断线后不释放页面）时不放弃排队：离开再回来的访客仍能认领原会话', { timeout: 20000 }, async (t) => {
  stuckBrowser(t);
  const { open, count } = await host(t, { memoryBudgetMb: 1, retainPageMs: 0, readMemory: () => 2 * 1048576 });
  const a = await open();
  assert.equal(a.type, 'session');
  await a.next(queued, 6000);
  a.ws.terminate();
  await sleep(1200);
  assert.equal(count('abandon queued session'), 0);
  assert.equal(count('[sess  ] close'), 0);
  const a2 = await open(a.token);
  assert.equal(a2.type, 'session'); assert.equal(a2.resumed, true);
  a2.ws.terminate();
});

test('v0.134 排队中被结束的会话不在页面名额账里留死记录：之后的新访客仍能直接拿到名额', { timeout: 20000 }, async (t) => {
  stuckBrowser(t);
  const { open } = await host(t, { maxLivePages: 1, graceMs: 400 });
  const a = await open(); // 拿走唯一的名额
  assert.equal(a.type, 'session');
  const b = await open(); // 排队
  await b.next(queued, 6000);
  b.ws.send(JSON.stringify({ type: 'release' })); // 访客点“重新开始”：会话在排队中被结束
  await once(b.ws, 'close');
  await sleep(600);
  a.ws.terminate(); // A 也离开：保留期(graceMs)400ms 后会话结束、名额归还
  await sleep(1300);
  const c = await open();
  assert.equal(c.type, 'session');
  // 修复前：B 的死记录占着唯一名额，C 会收到“正在排队”的提示
  const cQueued = await c.next(queued, 2600).then(() => true, () => false);
  assert.equal(cQueued, false);
  c.ws.terminate();
});
