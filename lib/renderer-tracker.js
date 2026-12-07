'use strict';
// v0.136 页面 → 渲染进程的对应，以及页面关闭后的“收尾”。只对 Linux 容器里的 Chromium 有意义；读不到 /proc（非 Linux、
// 权限不够）时所有接口静默返回 unknown/false，行为与此前完全一致。
// 背景：page.close() 之后 Chromium 的渲染进程并不立刻退出（测试机实测约 24 秒才退），期间它占的内存还在，
// 页面名额的周转被拖慢——一批访客走了，内存迟迟不回落，下一批要等它们的渲染进程退干净才进得来。
// 对应（v0.143 改用 CPU 印记）：此前记“建页面窗口里新出现的渲染进程”，不可靠——Chromium 常备备用渲染进程，
// 新页面可能直接用上它（页面的渲染进程是老的），同时再起一个新的备用进程（新出现的那个不是页面的）；
// /proc/stat 的 btime 也只精确到秒。现在：首帧发出去一会儿之后，让页面主线程空转几拍（每拍约 80 毫秒，拍与拍之间
// 歇 60 毫秒），同时读本容器里所有渲染进程的 CPU 时间——每拍都在涨、拍与拍之间几乎不涨的恰好一个，就是它。
// 页面自己正忙着（动画、定时器）就对不上，记 unknown，不收尾。同一时刻只做一个页面的对应（排成队），
// 两个页面同时打拍子会互相混淆。
// 收尾时只在“进程还在、启动时刻没变、仍是渲染进程”三个条件都成立时才结束它——宁可不加速，也绝不结束错进程。
// 开关：options.rendererReap（环境变量 XY_RENDERER_REAP=1），引擎自身缺省关——关着时这里的一切都不接线。
const RENDERER_MARK = '--type=renderer';
// 在页面主线程里空转 hold 毫秒（墙钟时间）。被调度挤占时实际用到的 CPU 会少，判据里留了余量
const BURN = (hold) => { const t = performance.now(); while (performance.now() - t < hold) { /* busy */ } };

function createRendererTracker({ fs = require('node:fs'), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), kill = (pid, sig) => process.kill(pid, sig),
  pulses = 4, pulseMs = 80, gapMs = 60, minPulseTicks = 3, maxIdleTicks = 2, reapDelayMs = 500, identifyDelayMs = 1500 } = {}) {
  // /proc/<pid>/stat：去掉 pid 与 (comm) 之后，第 12、13 项是 CPU 时间（utime、stime），第 20 项是启动时刻（开机后的滴答数）
  const readStat = (pid) => {
    try {
      const txt = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const f = txt.slice(txt.lastIndexOf(')') + 2).split(' ');
      const start = Number(f[19]), cpu = Number(f[11]) + Number(f[12]);
      return Number.isFinite(start) && Number.isFinite(cpu) ? { start, cpu } : null;
    } catch (e) { return null; } // 进程刚退出：正常
  };
  // 本容器里的 Chromium 渲染进程：pid → { start, cpu }。读不到返回 null
  const list = () => {
    let names;
    try { names = fs.readdirSync('/proc'); } catch (e) { return null; }
    const out = new Map();
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      try { if (!fs.readFileSync('/proc/' + name + '/cmdline', 'utf8').includes(RENDERER_MARK)) continue; } catch (e) { continue; }
      const st = readStat(name);
      if (st) out.set(Number(name), st);
    }
    return out;
  };
  const info = new WeakMap(); // page → { pid, start }
  let chain = Promise.resolve();
  // 排队：同一时刻只有一个页面在打拍子（建页面不排进来，见 openTracked）；上一步出岔不影响后面的
  const enqueue = (fn) => { const run = chain.then(fn, fn); chain = run.then(() => {}, () => {}); return run; };

  // 给这个页面的渲染进程打拍子。返回 pid；对不上返回 null
  async function identify(page) {
    try {
      const first = list();
      if (!first) return null;
      const steps = []; // 相邻两张表之间的一段时间：{ from, to, kind: 'pulse' | 'idle' }
      let prev = first;
      for (let k = 0; k < pulses; k++) {
        await page.evaluate(BURN, pulseMs);
        const now = list();
        if (!now) return null;
        steps.push({ from: prev, to: now, kind: 'pulse' });
        prev = now;
        if (k < pulses - 1) {
          await sleep(gapMs);
          const next = list();
          if (!next) return null;
          steps.push({ from: prev, to: next, kind: 'idle' });
          prev = next;
        }
      }
      const score = new Map(); // pid → { pulse, idle, seen, start }
      for (const step of steps) {
        for (const [pid, v] of step.to) {
          const a = step.from.get(pid);
          if (!a) continue; // 这一段里才出现（或已经不在）的不算：自始至终都在的才是候选
          const sc = score.get(pid) || { pulse: 0, idle: 0, seen: 0, start: v.start };
          sc[step.kind] += Math.max(0, v.cpu - a.cpu);
          sc.seen++;
          score.set(pid, sc);
        }
      }
      const hits = [];
      for (const [pid, sc] of score) {
        if (sc.seen !== steps.length) continue;
        if (sc.pulse >= pulses * minPulseTicks && sc.idle <= maxIdleTicks) hits.push({ pid, start: sc.start });
      }
      if (hits.length !== 1) return null;
      info.set(page, hits[0]);
      return hits[0].pid;
    } catch (e) { return null; } // 页面已经关了 / 正在导航：对不上
  }

  const tracker = {
    enabled: () => list() !== null,
    // 建页面（v0.151 不再排进对应的队列）。对应按 CPU 印记找，不依赖建页面的先后；排进去的话，后来的页面要等队列里每个页面的
    // 对应（各约半秒）做完才开——同时装配的页面越多排得越久（测试机 24 个访客同时分叉：18 个在装配时，晚来的建页面排了 4–6 秒）
    openTracked(target) { return target.newPage(); },
    // 首帧之后过一会儿再对应（那时页面通常已经静下来）；返回的 Promise 不必等。页面先关了就是对不上
    identifyLater(page, delayMs = identifyDelayMs) {
      return new Promise((resolve) => {
        const run = () => enqueue(() => identify(page)).then(resolve, () => resolve(null));
        // 不等的直接排进队列：unref 的零延时定时器在 Node 20 上等不到事件循环再来一圈（进程里没有别的活在撑着时，这个 Promise 就永远悬着）
        if (!(delayMs > 0)) { queueMicrotask(run); return; }
        const timer = setTimeout(run, delayMs);
        if (timer.unref) timer.unref();
      });
    },
    pid: (page) => { const i = info.get(page); return i ? i.pid : null; },
    // 页面关闭后收尾：先等 delayMs（给 Chromium 一点时间自己收；测试机上它并不收，约 24 秒后才退），仍在的同一个渲染进程就结束它。
    // 让出名额的路径要等这一步（至多 2.5 秒），所以延迟不宜长。
    // 返回 'unknown'（没对应上）| 'gone'（已退出）| 'changed'（pid 被别的进程复用/已不是渲染进程）| 'killed'
    async reap(page, delayMs = reapDelayMs) {
      const i = info.get(page);
      if (!i) return 'unknown';
      info.delete(page);
      try { await sleep(delayMs); } catch (e) { return 'gone'; }
      const cur = list();
      if (!cur) return 'unknown';
      if (!cur.has(i.pid)) {
        // 不在渲染进程表里：进程已经没了是 gone；pid 还在但已经是别的进程（或不再是渲染进程）是 changed
        try { fs.readFileSync('/proc/' + i.pid + '/cmdline', 'utf8'); return 'changed'; } catch (e) { return 'gone'; }
      }
      if (cur.get(i.pid).start !== i.start) return 'changed';
      try { kill(i.pid, 'SIGKILL'); return 'killed'; } catch (e) { return 'gone'; }
    },
  };
  return tracker;
}

module.exports = { createRendererTracker };
