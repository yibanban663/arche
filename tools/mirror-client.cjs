'use strict';
// 验证脚本进镜像文档的小工具（docker 一遍的各个 verify-*.cjs 共用）。
// 镜像是入口页里 #mirrorFrame（同源、不带脚本的沙箱 iframe）内的真实文档，源站的 <body> 就是镜像文档的 <body>。
// 等待、取值、点击、输入都经这里的函数落到镜像文档上：
//   mirrorDoc.waitForFunction(page, fn, options, ...args)   与 puppeteer 的 page 同名方法参数一致，只是多一个开头的 page
//   mirrorDoc.view(page)                                     返回带同名方法的对象：一段流程既跑“直连源站”又跑“镜像”的脚本里按模式二选一
// 三处与 puppeteer 自带的不一样，都因为这个文档不带脚本、且是入口页稍后才换进来的：
//   1. 它里面定时器与动画帧回调都不跑——puppeteer 的 waitForFunction / waitForSelector / locator 靠页面内轮询，
//      条件一开始不成立就永远等不到。这里的等待一律由 Node 这边反复求值（options.polling 是数字就按它定间隔）。
//   2. 进镜像之前先等它里面有了内容（与后面的等待共用同一个 options.timeout，缺省 30 秒；一直没建出来就报错）。
//   3. 交给 evaluate 的函数里不要等 Promise / 定时器：要取数、要等，拆成几次求值或回到入口页去做。
const { setTimeout: sleep } = require('node:timers/promises');
const { TimeoutError } = require('puppeteer');

const DEFAULT_TIMEOUT = 30000, DEFAULT_POLLING = 50;
const frames = new WeakMap(); // page → 镜像所在 frame（入口页重建镜像不换 frame；页面关掉后随 page 回收）
const until = (timeout) => Date.now() + (timeout === undefined || timeout === null || timeout === 0 ? DEFAULT_TIMEOUT : timeout);
const intervalOf = (polling) => (typeof polling === 'number' && polling > 0 ? polling : DEFAULT_POLLING);

async function frame(page, deadline = until()) {
  const hit = frames.get(page);
  if (hit && !hit.detached) return hit;
  for (;;) {
    // 入口页这边：#mirrorFrame 已经排进了布局（入口页建镜像的前后会把装它的盒子摘出布局树，那一刻元素点不到）
    const shown = await page.evaluate(() => { const f = document.getElementById('mirrorFrame'); if (!f) return false; const r = f.getBoundingClientRect(), cs = getComputedStyle(f); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden'; }).catch(() => false);
    if (shown) {
      const f = await page.$('#mirrorFrame').then((h) => h.contentFrame()).catch(() => null);
      // 镜像文档这边：已经不是开头那个空白文档，里面有了内容
      const ok = f ? await f.evaluate(() => location.href !== 'about:blank' && !!(document.body && document.body.children.length)).catch(() => false) : false;
      if (ok) { frames.set(page, f); return f; }
    }
    if (Date.now() > deadline) throw new TimeoutError('mirror document did not appear (#mirrorFrame)');
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

async function waitForFunction(page, fn, options = {}, ...args) {
  const deadline = until(options && options.timeout);
  const interval = intervalOf(options && options.polling);
  const f = await frame(page, deadline);
  for (;;) {
    try { if (await f.evaluate(fn, ...args)) return await f.evaluateHandle(fn, ...args); } catch (e) { /* 镜像重建的瞬间上下文会换掉：接着等 */ }
    if (Date.now() + interval > deadline) throw new TimeoutError('Waiting failed: ' + (options && options.timeout) + 'ms exceeded');
    await sleep(Math.max(1, Math.min(interval, deadline - Date.now())));
  }
}

// 找到元素为止（Node 这边反复找）。selector 是字符串按选择器找，是函数就取它的返回值。
async function waitForElement(page, selector, options = {}) {
  const deadline = until(options && options.timeout);
  const f = await frame(page, deadline);
  for (;;) {
    let h = null;
    try { h = typeof selector === 'function' ? await f.evaluateHandle(selector) : await f.$(selector); } catch (e) { h = null; }
    if (h) {
      let present = true;
      try { present = await h.evaluate((el) => !!el); } catch (e) { present = false; }
      if (present && !(options && options.visible)) return h;
      if (present) {
        let box = null;
        try { box = await h.boundingBox(); } catch (e) { box = null; }
        if (box && box.width > 0 && box.height > 0) return h;
      }
    }
    if (Date.now() > deadline) throw new TimeoutError('Waiting for selector ' + (typeof selector === 'string' ? selector : '(function)') + ' failed');
    await sleep(Math.min(DEFAULT_POLLING, Math.max(1, deadline - Date.now())));
  }
}

const direct = (name) => async (page, ...args) => (await frame(page))[name](...args);                       // 不用等的：现取现做
// 整页重建会把刚找到的元素换掉——句柄已经不在文档里，puppeteer 点的时候报“点不到”。重新找一次再做。
const GONE = /not clickable|not an Element|detached|No element found|Cannot find context|ExecutionContext was destroyed/;
const onElement = (name, pick) => async (page, selector, ...args) => {
  const deadline = Date.now() + DEFAULT_TIMEOUT;
  for (;;) {
    const h = await waitForElement(page, selector, { timeout: Math.max(1, deadline - Date.now()) });
    try { return await h[name](...pick(args)); }
    catch (e) { if (!GONE.test(String(e && e.message)) || Date.now() > deadline) throw e; await sleep(50); }
  }
}; // 先找到元素再做
const mirrorDoc = {
  frame,
  evaluate: direct('evaluate'),
  evaluateHandle: direct('evaluateHandle'),
  $eval: async (page, selector, fn, ...args) => (await frame(page)).$eval(selector, fn, ...args),
  $$eval: async (page, selector, fn, ...args) => (await frame(page)).$$eval(selector, fn, ...args),
  waitForFunction,
  waitForSelector: waitForElement,
  click: onElement('click', (a) => a),
  hover: onElement('hover', () => []),
  focus: onElement('focus', () => []),
  type: onElement('type', (a) => a),
  select: onElement('select', (a) => a),
  // 与 puppeteer 的 locator 同形：locator(selector).setTimeout(ms).click()（等它可见，再点；可见与否只用来等，点本身与 click 一致）
  locator: (page, selector) => {
    let timeout;
    const self = {
      setTimeout: (ms) => { timeout = ms; return self; },
      click: async (options) => { await waitForElement(page, selector, { timeout, visible: true }); return mirrorDoc.click(page, selector, options); },
    };
    return self;
  },
};
mirrorDoc.view = (page) => {
  const v = {};
  for (const name of ['evaluate', 'evaluateHandle', '$eval', '$$eval', 'waitForFunction', 'waitForSelector', 'click', 'hover', 'focus', 'type', 'select', 'locator']) v[name] = (...args) => mirrorDoc[name](page, ...args);
  return v;
};
module.exports = mirrorDoc;
