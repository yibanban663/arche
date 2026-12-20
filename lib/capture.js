'use strict';
// 收一页（lib/capture.js）。引擎（lib/engine.js）每收一页起一个这样的对象，收完就关。
//   · 新的浏览器上下文：cookie、本地存储都是空的，这次收完连同页面一起关掉；
//   · 页面脚本开始跑之前，把宿主给的本地存储写好（里面是替身凭证，真凭证不经过这里）；
//   · 页面自己的网络请求不经过服务工作线程，只许去源站和宿主点名的几个源（缺省拒绝）；页面的数据请求
//     （fetch / xhr / SSE）不发给源站，交给宿主答复——宿主拿真凭证去取，把结果喂回来；
//   · WebSocket 不在其中：请求拦截看不到它的握手，它是从引擎的浏览器直接连出去的（bridge 里那一支等着它，可它不来）。
//     这里拦不住，只数着——这一页开过几条（liveCut），拍下来的那一张带着这个数，宿主记一笔；
//   · 页面静止以后拍一张没有源站脚本的文档；宿主转来的操作在页面上重放，操作之后再拍一张。
//   · 各段用了多少毫秒（times，只有数）跟着拍下来的那一张交给宿主：宿主加起来看访客等的时间花在哪。
// 这里没有任何“按人”的东西：宿主给什么路径就开什么。也不留会话：close() 之后什么都不剩。
// 宿主说留（lib/engine.js 的 keepAliveMs）的时候，收完的一页可以冻着留一小会儿，只交给宿主说的同一个 key 的下一次收页（again）：见 freeze、at。
const { createRequestPolicy, requestAllowed } = require('./policy');
const input = require('./input');

const DATA_TYPES = new Set(['xhr', 'fetch', 'eventsource', 'websocket']);
const LEAN_GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const SKIP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'set-cookie']);
const UPSTREAM_BINDINGS = ['__xyCanvasOps'];

// 页面脚本跑之前封死 WebSocket（ws:// 和 wss:// 都在这里被原地阻断，源站收到 0 次握手；配合引擎出口代理做网络层双保险）
const WS_BLOCK_OVERRIDE = () => {
  if (window.__xyWsSealed) return;
  window.__xyWsSealed = true;
  class BlockedWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      this.url = String(url || '');
      this.protocol = '';
      this.extensions = '';
      this.bufferedAmount = 0;
      this.binaryType = 'blob';
      this.readyState = 3;
      this.onopen = null; this.onmessage = null; this.onerror = null; this.onclose = null;
      try { if (typeof window.__xyWsBlocked === 'function') window.__xyWsBlocked(this.url); } catch (e) {}
      setTimeout(() => {
        try {
          const errEv = new Event('error');
          if (typeof this.onerror === 'function') this.onerror(errEv);
          this.dispatchEvent(errEv);
        } catch (e) {}
        try {
          const closeEv = typeof CloseEvent === 'function'
            ? new CloseEvent('close', { code: 1006, reason: 'blocked by rbi', wasClean: false })
            : Object.assign(new Event('close'), { code: 1006, reason: 'blocked by rbi', wasClean: false });
          if (typeof this.onclose === 'function') this.onclose(closeEv);
          this.dispatchEvent(closeEv);
        } catch (e) {}
      }, 0);
    }
    send() {}
    close() {}
  }
  BlockedWebSocket.CONNECTING = 0; BlockedWebSocket.OPEN = 1; BlockedWebSocket.CLOSING = 2; BlockedWebSocket.CLOSED = 3;
  BlockedWebSocket.prototype.CONNECTING = 0; BlockedWebSocket.prototype.OPEN = 1; BlockedWebSocket.prototype.CLOSING = 2; BlockedWebSocket.prototype.CLOSED = 3;
  try { Object.defineProperty(window, 'WebSocket', { value: BlockedWebSocket, writable: false, configurable: false }); } catch (e) { window.WebSocket = BlockedWebSocket; }
}; // 页面里的辅助脚本往引擎上报用的一个绑定（画布指令流）。收一页用不着上报，空着就行

class EngineError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}
const withTimeout = (promise, ms, what) => {
  let timer = null;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new EngineError('TIMEOUT', what + ' did not finish in ' + ms + 'ms')), ms); });
  if (timer && timer.unref) timer.unref();
  return Promise.race([Promise.resolve(promise), guard]).finally(() => clearTimeout(timer));
};
const safePath = (p) => { const s = String(p || ''); return s && s.length <= 2000 && s[0] === '/' && s[1] !== '/' && !s.includes('\\') && !s.includes('://') ? s : null; };
const safeUrl = (fullUrl) => { try { const u = new URL(fullUrl); return u.pathname + u.search + u.hash; } catch (e) { return String(fullUrl).slice(0, 200); } }; // 只有路径、查询、锚点：源站的主机名不出去
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 一串操作连着重放时，两步之间等这一步带出来的数据请求（见 drain）：先看这么一会儿有没有请求发出来；有就等它回来，回来之后这么一会儿没有新的才算完；一共最多等这么久
const PACE_LOOK_MS = 40, PACE_QUIET_MS = 150, PACE_MAX_MS = 2000;
const clampInt = (v, fallback, min, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= min && n <= max ? n : fallback; };
// 这一次收页各段用了多少毫秒（整数）。ctx 开上下文和页面；setup 开场（页面脚本跑之前装的几样、视口）；goto 打开；settle 等它静止（第一张之前）；
//   shot 拍（几张加在一起）；act 操作和等它带出来的数据请求；wait 操作之后等静止；calls / callMs 数据请求几次、一共等了多久（几个同时等的各算各的）。
//   段和段之间有没算进去的（宿主拿第一张核对骨架的那一会儿），不求加起来等于整次。接着用留着的页时从头数（countAgain）
//   short 不是毫秒：这一次收页里有几回是“宿主说的往常的数据请求已经到齐、没等长的那个静止窗口”就拍的（0 = 一回也没有；见 windowNow）
const timing = () => ({ ctx: 0, setup: 0, goto: 0, settle: 0, shot: 0, act: 0, wait: 0, calls: 0, callMs: 0, short: 0 }); // watch（页面里拍了几张，见 takeWatched）只有真拍了才有这一段：关着时这几样和以前一模一样
async function timed(times, key, run) { const t = Date.now(); try { return await run(); } finally { times[key] += Date.now() - t; } } // 这一段出错了也算

function readJob(job) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw new EngineError('BAD_JOB', 'job must be an object');
  const path = safePath(job.path);
  if (!path) throw new EngineError('BAD_PATH', 'job.path must be a path on the origin (one leading slash)');
  if (typeof job.data !== 'function') throw new EngineError('BAD_JOB', 'job.data must be a function');
  const storage = {};
  for (const [k, v] of Object.entries(job.storage && typeof job.storage === 'object' && !Array.isArray(job.storage) ? job.storage : {})) {
    if (k && typeof k === 'string' && k.length <= 200 && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) storage[k] = String(v).slice(0, 65536); // 只要原样的键值
  }
  const actions = Array.isArray(job.actions) ? job.actions.slice(0, 80).filter((a) => a && typeof a === 'object' && !Array.isArray(a)) : [];
  return {
    path, storage, actions,
    data: job.data,
    precheck: typeof job.precheck === 'function' ? job.precheck : null, // 拍第一张以后先问宿主：操作还重放不重放（返回 false 就只把第一张给宿主）
    settle: clampInt(job.settle, 0, 0, 8000), // 要求多等一会儿页面静止（毫秒）：一边没画完、重收一对时用
    quiet: job.quiet === undefined ? null : clampInt(job.quiet, null, 0, 60000), // 这一次收页页面静止多久算静止（毫秒）。不给（或不成形）就用引擎的 quietMs：宿主把引擎的调小给访客省时间，抠样子那种任务自己带上原来那个
    expectCalls: job.expectCalls === undefined ? null : clampInt(job.expectCalls, null, 1, 100000), // 这一页往常有几个数据请求（宿主照它自己的记录给；只有个数）。还没到这个数，静止窗口是长的那个（引擎的 quietLongMs）；到了就是这一次平常的。不给就没有长的这回事
    dpr: clampInt(job.dpr, 1, 1, 3),
    width: clampInt(job.width, null, 320, 2560),
    height: clampInt(job.height, null, 240, 1600),
    lang: String(job.lang || '').trim().slice(0, 35),
    langs: String(job.langs || '').trim().slice(0, 200),
    tz: String(job.tz || '').trim().slice(0, 64),
    // 留着的页（宿主开了 keepAliveMs 才有用）：key = 这一页是谁的，keep() 之后只交给同一个 key 的下一次收页；
    // again = 这一次收页接着用留着的那一页（true：不管它停在哪儿，停错了地方宿主先把它开到要的路径上）
    key: typeof job.key === 'string' && job.key ? job.key.slice(0, 200) : null,
    again: job.again === true ? true : null,
  };
}

// 页面脚本之前装上：closed shadow root 的登记（拍文档时要看得到它里面的东西）
const EARLY_SHADOW = () => {
  if (window.__xyEarlyShadow) return;
  window.__xyEarlyShadow = true;
  try {
    window.__xyClosedRoots = new WeakMap();
    window.__xyClosedList = [];
    const orig = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const sr = orig.call(this, init);
      try {
        if (sr && init && init.mode === 'closed') {
          window.__xyClosedRoots.set(this, sr);
          if (window.__xyClosedList.length < 64) window.__xyClosedList.push({ host: this, root: sr });
        }
      } catch (e) {}
      return sr;
    };
  } catch (e) {}
};

// 弹窗改成在当前页跳转：收的是一页，新开的页面没有人管
const WIN_OPEN_OVERRIDE = () => {
  if (window.__xyNoWinOpen) return;
  window.__xyNoWinOpen = true;
  const navSelf = (u) => {
    try {
      if (typeof u !== 'string' || !u || /^(javascript|data|blob|mailto|tel|about):/i.test(u.trim())) return;
      const abs = new URL(u, location.href).href;
      if (abs !== location.href) location.href = abs;
    } catch (e) {}
  };
  const mark = (e) => { if (e.isTrusted) window.__xyTrustedAt = Date.now(); }; // 只认真实的操作：页面脚本自己在定时器里调 window.open 的不开
  for (const evn of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown', 'click']) window.addEventListener(evn, mark, true);
  const activated = (e) => {
    if (e && e.isTrusted === true) return true;
    let t = window.__xyTrustedAt || 0;
    try { if (window.top !== window && window.top.__xyTrustedAt > t) t = window.top.__xyTrustedAt; } catch (e2) {}
    return t > Date.now() - 5000;
  };
  window.open = (u) => { if (activated()) navSelf(u); return null; };
  const newWindow = (t) => t && !/^_(self|parent|top)$/i.test(t);
  window.addEventListener('click', (e) => {
    const el = e.target && e.target.closest && e.target.closest('a[target],area[target]');
    if (el && newWindow(el.getAttribute('target')) && activated(e)) { e.preventDefault(); navSelf(el.getAttribute('href')); }
  }, true);
  window.addEventListener('submit', (e) => {
    const el = e.target && e.target.closest && e.target.closest('form[target]');
    if (el && newWindow(el.getAttribute('target'))) el.removeAttribute('target'); // 自然按 _self 提交
  }, true);
};

// 页面此刻的样子：地址、元素个数、文档长度、各个输入框里值的长度（只有长度）。判断“页面静没静止”用
const DOM_SIG = () => {
  let vals = '';
  try { for (const el of document.body.querySelectorAll('input, textarea, select')) vals += String((el.value || '')).length + '.'; } catch (e2) { vals = 'E'; }
  const html = document.documentElement.outerHTML || '';
  return { url: location.pathname + location.search, els: document.querySelectorAll('*').length, len: html.length, vals };
};

// 元素的先后次序（只有标签名，压成一段数）：与骨架同一副眼光。拍一张之前、之后各读一回，两回一样，这一张就是“此刻的页面”——
// 之后再看一眼还是这个数，页面就没动过，这一张可以当现在的用
const TAG_SIG = () => {
  const all = document.querySelectorAll('*');
  let a = 2166136261, b = 1363184961;
  for (let i = 0; i < all.length; i++) {
    const t = all[i].localName;
    for (let j = 0; j < t.length; j++) { a = Math.imul(a ^ t.charCodeAt(j), 16777619); b = Math.imul(b ^ t.charCodeAt(j), 16777619); }
    a = Math.imul(a ^ 47, 16777619); b = Math.imul(b ^ 47, 16777619); // 47 = “/”
  }
  return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
};
const sigKey = (s) => (s ? s.url + '|' + s.els + '|' + s.len + '|' + s.vals : null); // DOM_SIG 压成一段字，好比

const EARLY_HOLD_MS = 120; // “先发一帧”（见 changed）：页面变了之后稳了这么久，这一张才值得先发。缺省值：宿主可以在引擎选项里给（earlyHoldMs；收 DOM 的服务读 RBI_EARLY_HOLD_MS）
const TORN_WAIT_MS = 1200; // 拆旧的那一下不当停稳（见 settleDown）：元素的个数掉到上一张的那个比例以下（tornShare）的页面，要一直这么久没变才算静止
const MORE_GAP_MS = 400; // 接着发（见 changed 的 loose）：页面一直在变、没有停下来的时候，最多隔这么久也回 true——源站上访客看到的就是一直在变
const MORE_MIN_ELS = 16; // 接着发：和上一张比，元素的个数至少差这么多才算“变了”（只差几个的——一行提示换了两个字——不值得访客白换一次）。
const MORE_MIN_CHARS = 400; // 元素个数没差这么多时，文档长度差这么多字符也算（一大段字换了的）
// 在页面里看着、看够了当场拍的那一条（pageWatch，缺省关；页面里那一段见 lib/page-helpers.js 的 watch）。规矩、数都交给页面，等它把那一张交回来
function watchNow(o) { return window.__xy.watch(o); }
function watchTake(mode) { return window.__xy.watchTake(mode); }
function watchStop(mode) { const r = window.__xyWatches; if (r && typeof r[mode] === 'function') r[mode](); } // 叫停页面上看着的那一个（它自己多半已经收了）
function bridgeNote(o) { // 在途的数据请求：页面里看着的那一个也要知道（晚一步，只往“多等一会儿”那边偏）
  if (!window.__xyBridge) window.__xyBridge = { n: 0, last: -1e12, calls: 0 };
  const ks = Object.keys(o);
  for (let i = 0; i < ks.length; i++) window.__xyBridge[ks[i]] = o[ks[i]];
}

// 因超时拒绝不算错；在 DOMContentLoaded 之前就拒绝的才是导航失败（域名解析不了、被拦下……），照原样抛出
function untilMainDcl(page, start) {
  let onDcl = null;
  const dcl = new Promise((resolve) => { onDcl = () => resolve(); page.once('domcontentloaded', onDcl); });
  let nav;
  try { nav = start(); } catch (e) { try { page.off('domcontentloaded', onDcl); } catch (e2) {} throw e; }
  nav.catch(() => {}); // 晚到的超时不是错；早到的拒绝由下面的 race 照常抛出
  return Promise.race([nav, dcl]).finally(() => { try { page.off('domcontentloaded', onDcl); } catch (e) {} });
}

class CaptureSession {
  constructor(config, browser, job, log) {
    this.config = config;
    this.browser = browser;
    this.job = readJob(job);
    this.log = log;
    this.helpers = config.helpers || '';
    this.page = null;
    this.context = null;
    this.cdp = null;
    this.policy = null;
    this.bridgeIn = 0; // 在途的数据请求（已经交给宿主、答复还没交到页面手里的）：还有就没完，不算静止
    this.bridgeSeq = 0;
    this.bridgeLive = new Set(); // 在途的那几个的序号（drain 只等某一步操作之后开始的那些：页面上自己一直在问的不算）
    this.bridgeLastAt = 0; // 最近一次数据请求开始或结束的时刻
    this.actSeq = 0; // 最近一步操作做之前，数据请求到第几个了（见 drain）
    this.dead = false;
    this.closed = false;
    this.closePromise = null;
    this.onClose = null;
    this.snapshots = 0;
    this.liveCut = 0; // 这一页开过几条实时连接（WebSocket）：拦不住（见文件开头），只数着。拍下来的那一张带着这个数
    this.shotSig = null; // 最近一张拍的时候页面的样子（元素的次序，见 TAG_SIG）；拍了之后页面动过就当不了“此刻的页面”
    this.shotDom = null; // 最近一张拍完时文档的样子（DOM_SIG）：操作之后变了没有，“先发一帧”拿它当基准（见 changed）
    this.shotPath = null;
    this.frozen = false; // 留着的时候是冻住的（见 freeze）
    this.shown = false; // 解冻以后“让它重新被看见”的那一条还开着（见 thaw；再冻回去之前先撤掉，见 freeze）
    this.parked = false; // 热留页停放中（未冻住，见 keepHotMs）：后台定时请求暂挂，不打过期任务
    this.parkedWake = [];
    this.actCallsBefore = null;
    this.watchGen = 0;
    this.proxyDoc = !!(job && job.proxyDoc === true); // SSR 文档级代理：主文档导航经由宿主注入真实 Cookie，Collector 零凭证
    this.reused = false; // 这一页是留着又被下一次收页接着用的
    this.keepTimer = null; // 引擎给的：到时间把留着的这一页关掉
    this.lastShot = null; // 最近拍成的那一张（见 lastSnapshot）
    this.readyShot = null; // 页面里看着、看够了顺手拍的那一张（pageWatch，见 takeWatched）：宿主紧接着要的那一张就是它，拿走就没了
    this.skelSig = null; // 最近一回“只为对骨架”读的时候页面是哪一副样子（元素次序，见 service/channel.js 的 collect 带 skel）：隔一会儿再读时，从那一回起没再动过就不再拍
    this.skelLast = null; // 那一回读到的骨架
    this.skelFastOk = false; // 快的骨架（RBI_SKEL_FAST，见 lib/page-helpers.js 的 skelFast）这一页能不能用：真拍下来的一张核过、一样才成（见 service/channel.js 的 noteFast）
    this.times = timing(); // 各段用了多少毫秒（见上）：拍下来的那一张带着
  }

  get alive() { return !this.dead && !this.closed && !!this.page && !this.page.isClosed(); } // 页面还在：浏览器断过、被人关过就不在
  // 这一页是不是停在要的这条路径上（路径、查询相同；# 后面的不算）
  at(path) {
    try { const have = new URL(this.page.url()), want = new URL(path, have.href); return have.protocol !== 'about:' && have.pathname === want.pathname && have.search === want.search; } catch (e) { return false; }
  }
  // 留着的时候把页面冻住：不跑脚本、不发请求，样子停在拍完最后一张的那一刻。再用之前先解冻。
  // 留着的页不会拿上一次的任务号去要数据（冻着就发不出请求），也不会自己变
  park() {
    this.parked = true;
    this.watchGen++;
    this.readyShot = null;
    try { this.stopWatch('settle'); this.stopWatch('change'); } catch (e) {}
  }
  unpark() {
    this.parked = false;
    this.watchGen++;
    if (!Array.isArray(this.parkedWake) || !this.parkedWake.length) return;
    const list = this.parkedWake.splice(0);
    for (const fn of list) { try { fn(); } catch (e) {} }
  }
  waitUnpark() {
    if (!this.parked || this.dead) return Promise.resolve();
    return new Promise((resolve) => { this.parkedWake.push(resolve); });
  }
  async freeze() {
    if (!this.alive || !this.cdp) throw new EngineError('CLOSED', 'the page is not open');
    // 藏起来、冻住这一下先不说（thawQuiet，见 quietWake）：冻住本身页面也会被告知“看不见了”
    if (this.config && this.config.thawQuiet) await this.quietWake('hold');
    // 上一回解冻时让它重新被看见的那一条（见 thaw）还开着：先撤掉。开着它这一页冻不住（定时器照跑）。撤不掉就抛出去：这一页不留（见 service/channel.js 的 close）
    if (this.shown) { this.shown = false; await withTimeout(this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }), 3000, 'hiding the page again'); }
    if (this.config && this.config.leanMedia === true) await withTimeout(this.cdp.send('Memory.forciblyPurgeJavaScriptMemory'), 1500, 'purging js memory').catch(() => {});
    await withTimeout(this.cdp.send('Page.setWebLifecycleState', { state: 'frozen' }), 5000, 'freezing the page');
    this.frozen = true;
  }
  // 藏起来、重新被看见的那两下不让页面知道（thawQuiet，缺省关；thawVisible 开着才有这两下）。浏览器给页面发 visibilitychange、focus、blur 这些事件，
  //   页面当作“访客切走了标签页、又切回来”，不少页面这时候去问数据。留着的页对访客来说一直开着：这两下是我们带出来的，不是访客做的。
  //   实验室站点上量到：解冻的那一下页面去要自己的地址，边缘不给（它不是这一页记下的数据接口），页面弹一个出错提示——访客手上是照样子填的页时，
  //   这一个提示让“点之前对骨架”对不上，这一下点击就不重放（照旧给他真实页面）。做法：页面脚本跑之前装好一道（lib/page-helpers.js），
  //   window.__xyQuietWake 为真的那一小会儿这几样事件不往下发。解冻以后立起来，两秒以后放下；冻回去之前也立起来（藏起来、冻住那两下同样不说），一直到下一次解冻。
  //   'hold'：立起来、不放下。页里没有这一道（脚本没装上）也就什么都不拦，和以前一样
  async quietWake(how) {
    if (!this.page) return;
    const hold = how === 'hold';
    try {
      await withTimeout(hold ? this.page.evaluate(function wakeHold() { clearTimeout(window.__xyQuietWakeT); window.__xyQuietWake = true; }) : this.page.evaluate(function wakeQuiet() { window.__xyQuietWake = true; clearTimeout(window.__xyQuietWakeT); window.__xyQuietWakeT = setTimeout(() => { window.__xyQuietWake = false; }, 2000); }), 2000, 'quieting the wake-up').catch(() => {});
    } catch (e) {}
  }
  async thaw() {
    this.unpark();
    if (!this.frozen) return;
    await withTimeout(this.cdp.send('Page.setWebLifecycleState', { state: 'active' }), 5000, 'thawing the page');
    // 解冻以后让它重新被看见（thawVisible，缺省关）。冻的时候浏览器先把这一页藏了起来才冻得住，解冻没有还回来：这一页还是“看不见的”——
    //   动画帧不跑、尺寸观察器不通知。页面上要量过尺寸、走过动画帧才画出来的东西（连线、小地图、懒渲染的那些）就一直画不出来，拍下来的那一张上没有它们
    //   （实验室站点上量到：一页少四百多个元素）。让它重新被看见这些才照常跑。浏览器不认这一条命令（老版本）：不做，和以前一样
    if (this.config && this.config.thawVisible) {
      if (this.config.thawQuiet) await this.quietWake('quiet'); // 冻着的页跑不了脚本：解冻了才立得起来；赶在让它被看见之前
      try { await withTimeout(this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }), 3000, 'showing the page again'); this.shown = true; } catch (e) {}
    }
    this.frozen = false;
  }
  // 留着的页接着用：计时从头数。访客等的是这一回，开上下文、打开那几段是上一回的，这一回是 0
  countAgain() { this.times = timing(); this.actCallsBefore = null; }

  // 开场里和这一次任务无关的几样：页面脚本跑之前要装的三段（closed shadow root 的登记、拍文档的辅助脚本、window.open 的替身）、自己的 CDP 会话、
  //   网络事件、请求拦截、三个上行绑定、不走服务工作线程。备好的空白页上可以先装好（lib/engine.js 的 blankReady 调下面的 prepare）；
  //   装过的页 setup 里就不再装。装的还是这几样，一个不少，只是挪到没人等的时候装
  async installBase() {
    const { config, page } = this;
    const step = config.stepTimeoutMs;
    if (typeof page.evaluateOnNewDocument === 'function') {
      await page.evaluateOnNewDocument(EARLY_SHADOW);
      if (this.helpers) { try { await page.evaluateOnNewDocument(this.helpers); } catch (e) {} } // 拍文档的辅助脚本（lib/page-helpers.js）跟着每一个新文档走
      await page.evaluateOnNewDocument(WIN_OPEN_OVERRIDE);
      if (config.blockWebSocket !== false) await page.evaluateOnNewDocument(WS_BLOCK_OVERRIDE);
    }
    try { await page.evaluate(WIN_OPEN_OVERRIDE); } catch (e) {}
    this.cdp = await withTimeout(page.createCDPSession(), step, 'cdp session');
    try { await withTimeout(this.cdp.send('Network.enable'), step, 'network events'); } catch (e) {}
    if (typeof page.setRequestInterception === 'function') await withTimeout(page.setRequestInterception(true), step, 'request interception');
    // 三个上行绑定趁页面还是空白页先挂好：页面载入以后再挂，会等页面里每一个“已经开始装载的框架”，哪个框架迟迟不执行就一直等
    if (typeof page.exposeFunction === 'function') {
      if (config.blockWebSocket !== false) {
        try { await withTimeout(page.exposeFunction('__xyWsBlocked', (url) => { try { if (typeof page.__xyOnWsBlocked === 'function') page.__xyOnWsBlocked(url); } catch (e) {} }), 8000, 'binding __xyWsBlocked'); }
        catch (e) { this.log('[capture] binding not exposed: __xyWsBlocked ' + String(e && e.message).slice(0, 80)); }
      }
      for (const name of UPSTREAM_BINDINGS) {
        try { await withTimeout(page.exposeFunction(name, () => {}), 8000, 'binding ' + name); }
        catch (e) { this.log('[capture] binding not exposed: ' + name + ' ' + String(e && e.message).slice(0, 80)); }
      }
    }
    try { await this.cdp.send('Network.setBypassServiceWorker', { bypass: true }); } catch (e) {} // 页面自己的网络请求不经过服务工作线程（工作线程里发出的请求不在拦截范围里）
  }

  // 备好的空白页（停在 about:blank，谁也没用过）上先装开场里和任务无关的几样：装好的那一张 setup 里就不再装。回这一页的 CDP 会话，备的时候留在这张页上。
  //   只在宿主开了 warmPrepare 时由引擎调。页上什么都不带：替身凭证、视口、区域、时区还是每一次收页按那一次的任务装
  static async prepare(page, config, log) {
    page.setDefaultTimeout(config.stepTimeoutMs);
    const one = new CaptureSession(config, null, { path: '/', data() {} }, log); // 只借它的 installBase：要的是 config 里的几样和日志
    one.page = page;
    await one.installBase();
    return one.cdp;
  }

  // 开场：新的上下文、新的页面，页面脚本跑之前要装的几样，视口、区域、时区。
  //   blank = 引擎事先备好的空白页（新的上下文、里面一个新的页，停在 about:blank，见 lib/engine.js）：页还在就用它，省掉现开的那一下；
  //   备的时候装过那几样的（prepared），这里就只装这一次任务自己的几样；没装过的照旧全装
  async setup(blank) {
    const { config, job } = this;
    const step = config.stepTimeoutMs;
    const t0 = Date.now();
    const ready = blank && blank.page && !blank.page.isClosed() ? blank : null;
    this.context = ready ? ready.context : await withTimeout(this.browser.createBrowserContext(), step, 'new browser context');
    const context = this.context;
    this.page = ready ? ready.page : await withTimeout(context.newPage(), step, 'new page');
    this.times.ctx = Date.now() - t0;
    const t1 = Date.now();
    const page = this.page;
    page.setDefaultTimeout(step);
    page.on('dialog', (d) => { try { if (process.env.RBI_DIALOG_ACCEPT === '1' && d.type() === 'confirm') d.accept().catch(() => {}); else d.dismiss().catch(() => {}); } catch (e) {} }); // 源站页面的提示框（alert 一类）：没有人去点，页面就一直挂着。关掉
    context.on('targetcreated', (t) => { try { if (t.type() !== 'page') return; t.page().then((p) => { if (p && p !== page) p.close().catch(() => {}); }).catch(() => {}); } catch (e) {} }); // 弹出的新页面不收，关掉
    const done = !!(ready && ready.prepared && ready.cdp); // 备的时候已经装过
    if (done) this.cdp = ready.cdp; else await this.installBase();
    // 实时连接只数不拦（见文件开头）：Network 域一开，每一条 WebSocket 建立的时候有一个事件
    page.__xyOnWsBlocked = () => { this.liveCut++; };
    this.cdp.on('Network.webSocketCreated', () => { this.liveCut++; });
    // 请求白名单（缺省拒绝）：引擎的浏览器只去源站与宿主点名的几个源，页面不能借它当跳板
    this.policy = createRequestPolicy([config.origin, ...config.requestOrigins]);
    if (this.policy.rejected.length) this.log('[policy] REJECTED wildcard entries (public-suffix/invalid base): ' + this.policy.rejected.join(' '));
    page.on('request', (r) => { this.onRequest(r).catch(() => {}); });
    await this.seedStorage();
    const width = job.width || config.viewport.width, height = job.height || config.viewport.height;
    this.width = width; this.height = height;
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: job.dpr, mobile: false });
    await this.applyEnv(); // 先于首跳导航：页面脚本一启动就按区域、时区建排序器、选语言、读本地时间
    this.times.setup = Date.now() - t1;
    return this;
  }

  // 收 DOM 的页面开场前的一件事：页面脚本开始跑之前把宿主给的本地存储写好（按页面登记 evaluateOnNewDocument，新文档要再做一次；只在源站的文档里写）。
  //   （“页面自己的网络请求不经过服务工作线程”那一件在 installBase 里，备好的页上备的时候就设过了）
  async seedStorage() {
    const page = this.page;
    if (!page || !this.cdp) return;
    if (typeof page.evaluateOnNewDocument !== 'function') return;
    const entries = this.job.storage;
    if (!Object.keys(entries).length) return;
    try {
      await withTimeout(page.evaluateOnNewDocument((org, kv) => {
        try { if (location.origin !== org) return; for (const k of Object.keys(kv)) localStorage.setItem(k, kv[k]); } catch (e) {}
      }, this.config.origin, entries), 3000, 'seeding storage');
    } catch (e) { this.log('[capture] storage not seeded: ' + String(e && e.message).slice(0, 80)); }
  }

  async applyEnv() {
    const { job, cdp, page } = this;
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(job.lang)) return false;
    let changed = false;
    try { await cdp.send('Emulation.setLocaleOverride', { locale: job.lang }); changed = true; } catch (e) {}
    try { if (/^[A-Za-z]+(_[A-Za-z0-9+]+)*(\/[A-Za-z0-9_+\-]+){1,2}$/.test(job.tz)) { await cdp.send('Emulation.setTimezoneOverride', { timezoneId: job.tz }); changed = true; } } catch (e) {}
    if (!changed) return false;
    try {
      // 界面语言与 Accept-Language 跟着给的语言；UA 字符串与客户端提示原样带回，免得改了 UA 指纹
      const uaInfo = await page.evaluate(async () => {
        const out = { ua: navigator.userAgent, meta: null };
        try {
          if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
            const hi = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64']);
            out.meta = { brands: navigator.userAgentData.brands, fullVersionList: hi.fullVersionList, platform: navigator.userAgentData.platform, platformVersion: hi.platformVersion, architecture: hi.architecture, model: hi.model, mobile: navigator.userAgentData.mobile, bitness: hi.bitness, wow64: hi.wow64 };
          }
        } catch (e) {}
        return out;
      });
      const acc = /^[A-Za-z0-9,;=\.\-]{1,200}$/.test(job.langs) ? job.langs : job.lang;
      await cdp.send('Emulation.setUserAgentOverride', Object.assign({ userAgent: uaInfo.ua, acceptLanguage: acc }, uaInfo.meta ? { userAgentMetadata: uaInfo.meta } : {}));
    } catch (e) {}
    return true;
  }

  isPreflight(r) { try { return r.method() === 'OPTIONS' && !!r.headers()['access-control-request-method']; } catch (e) { return false; } }

  // 页面发来的每一个请求。数据请求交给宿主；别的只许去白名单里的源
  async onRequest(r) {
    if (this.dead || !this.page) { try { r.abort('aborted').catch(() => {}); } catch (e) {} return; }
    const type = r.resourceType();
    if (DATA_TYPES.has(type) || this.isPreflight(r)) return this.bridge(r, type); // 先于白名单：白名单里的源也拿不到。宿主答复的给页面，宿主不转的页面收到 403
    let url = '';
    try { url = r.url(); } catch (e) {}
    if (this.proxyDoc && type === 'document' && r.isNavigationRequest() && requestAllowed(url, this.policy)) {
      return this.bridge(r, type);
    }
    if (this.config && this.config.leanMedia === true && /^https?:\/\//i.test(url)) {
      if (type === 'image') {
        try { r.respond({ status: 200, contentType: 'image/gif', body: LEAN_GIF_1X1 }).catch(() => {}); } catch (e) {}
        return;
      }
      if (type === 'font' || type === 'media') {
        try { r.respond({ status: 204, body: '' }).catch(() => {}); } catch (e) {}
        return;
      }
    }
    if (requestAllowed(url, this.policy)) { try { r.continue().catch(() => {}); } catch (e) {} return; }
    let mainNav = false;
    try { mainNav = r.isNavigationRequest() && r.frame() === this.page.mainFrame(); } catch (e) { mainNav = false; }
    try { r.abort(mainNav ? 'aborted' : 'blockedbyclient').catch(() => {}); } catch (e) {} // 主框架导航用 aborted：取消而不落到错误页，页面留在原处
    if (mainNav) this.navBlocked = true;
  }

  // 页面发来的数据请求交给宿主答复。跨源接口的预检（OPTIONS）由引擎自己回：放行只是让浏览器把实际请求发出来，发不发给源站仍由宿主决定。
  // WebSocket 没法“答复”。它其实不走这里（握手不经过请求拦截，见文件开头）；万一来了，断开
  async bridge(r, type) {
    let headers = {};
    try { headers = r.headers() || {}; } catch (e) {}
    if (type === 'websocket') { try { r.abort('blockedbyclient').catch(() => {}); } catch (e) {} return; }
    if (this.isPreflight(r)) {
      try {
        r.respond({ status: 204, headers: {
          'access-control-allow-origin': headers.origin || '*',
          'access-control-allow-methods': String(headers['access-control-request-method']).slice(0, 100),
          'access-control-allow-headers': String(headers['access-control-request-headers'] || '').slice(0, 400),
          ...(headers['access-control-request-private-network'] ? { 'access-control-allow-private-network': 'true' } : {}),
          'access-control-max-age': '600',
        } }).catch(() => {});
      } catch (e) {}
      return;
    }
    // 跨源的接口：页面要读得到答复，响应得带跨源头。请求能到宿主就是宿主放行的，带页面的源没问题
    const cors = headers.origin ? { 'access-control-allow-origin': headers.origin, vary: 'Origin', 'access-control-allow-credentials': 'true' } : {};
    // 交出“把答复交给浏览器”这件事的应许：它完成了这个请求才算结束（在那之前页面还没拿到答复，可能马上就发下一个）
    const reply = (status, body, extra) => {
      try { return withTimeout(r.respond({ status, headers: Object.assign({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, cors, extra || {}), body }), 5000, 'handing the answer to the page').catch(() => {}); }
      catch (e) { try { r.abort('failed').catch(() => {}); } catch (e2) {} return Promise.resolve(); }
    };
    let body = null;
    try { body = r.postData(); } catch (e) {}
    if (typeof body === 'string' && body.length > this.config.bodyMaxChars) { reply(413, ''); return; }
    if (this.parked) {
      await this.waitUnpark();
      if (this.dead) { try { r.abort('aborted').catch(() => {}); } catch (e) {} return; }
    }
    const call = { method: r.method(), url: r.url(), headers, type, body: typeof body === 'string' ? body : null };
    const seq = ++this.bridgeSeq, t0 = Date.now();
    this.bridgeIn++; this.bridgeLive.add(seq); this.bridgeLastAt = t0;
    if (this.config && this.config.pageWatch) this.noteBridge(false);
    let outcome = 'error';
    const finish = () => { this.bridgeIn--; this.bridgeLive.delete(seq); this.bridgeLastAt = Date.now(); this.times.calls++; this.times.callMs += this.bridgeLastAt - t0; if (this.config && this.config.pageWatch) this.noteBridge(true); try { this.log('[capture] ' + call.method + ' ' + safeUrl(call.url) + ' -> ' + outcome + ' +' + (Date.now() - t0) + 'ms'); } catch (e) {} };
    const timedOut = (e) => !!(e && (e.code === 'TIMEOUT' || /timeout/i.test(String(e && e.message)))); // 宿主没在时限里答复：504；宿主自己出错：502
    Promise.resolve().then(() => withTimeout(Promise.resolve(this.job.data(call)), this.config.bridgeTimeoutMs, 'host answer'))
      .then((res) => {
        if (this.dead) { outcome = 'closed'; try { r.abort('aborted').catch(() => {}); } catch (e) {} return; }
        if (!res || typeof res !== 'object') { outcome = 'denied'; return reply(403, ''); }
        outcome = 'answered';
        const h = {};
        for (const [k, v] of Object.entries(res.headers || {})) { if (SKIP_HEADERS.has(String(k).toLowerCase())) continue; h[k] = v; }
        let b = res.body;
        if (b !== undefined && b !== null && typeof b !== 'string' && !Buffer.isBuffer(b)) b = JSON.stringify(b);
        return reply(Number(res.status) || 200, b === undefined || b === null ? '' : b, h);
      }, (e) => { outcome = timedOut(e) ? 'timeout' : 'failed'; return reply(outcome === 'timeout' ? 504 : 502, ''); })
      .then(finish, () => { outcome = 'error'; return reply(502, '').then(finish); });
  }

  // 在途的数据请求开始、结束都告诉页面里看着的那一个（pageWatch）。不等它回：这只是一笔小数，页面忙的时候晚一步到，只往“多等一会儿”那边偏
  noteBridge(done) {
    if (!this.page) return;
    const o = done ? { n: this.bridgeIn, last: Date.now(), calls: this.times.calls } : { n: this.bridgeIn };
    try { this.page.evaluate(bridgeNote, o).catch(() => {}); } catch (e) {}
  }
  // 打开源站上的这一页（只去白名单里的源）
  async goto() {
    const { config, job, page } = this;
    const u = new URL(config.originUrl);
    const hi = job.path.indexOf('#');
    const before = hi >= 0 ? job.path.slice(0, hi) : job.path, hash = hi >= 0 ? job.path.slice(hi + 1) : null;
    const qi = before.indexOf('?');
    u.pathname = (qi >= 0 ? before.slice(0, qi) : before) || '/';
    u.search = qi >= 0 ? before.slice(qi) : '';
    u.hash = hash !== null ? hash : '';
    if (!requestAllowed(u.href, new Set([u.origin]))) throw new EngineError('BAD_PATH', 'path is not on the origin');
    this.navBlocked = false;
    this.liveCut = 0;
    this.readyShot = null; // 要打开别的页了：页面里顺手拍的那一张不算了
    try { await timed(this.times, 'goto', () => untilMainDcl(page, () => page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: config.stepTimeoutMs }))); }
    catch (e) { throw this.navBlocked ? new EngineError('NAVIGATION_BLOCKED', 'the page was not allowed to open') : e; } // 要的地址（或源站跳去的地方）不在许可的源里
    if (this.navBlocked) throw new EngineError('NAVIGATION_BLOCKED', 'the page was not allowed to open');
    return safeUrl(page.url());
  }

  // 等页面静止。算在哪一段看是第一张之前（settle）还是操作之后（wait：见 service/channel.js 的 collect）
  async settle(quiet) { return timed(this.times, this.snapshots ? 'wait' : 'settle', () => this.config && this.config.pageWatch ? this.settleWatch(quiet) : this.settleDown(quiet)); }

  // 静止窗口：这一次收页页面静止多久算静止。任务上带了（quiet）就是它，没带就是引擎的 quietMs（缺省 300 毫秒）
  quietBase() { const q = this.job.quiet; return q === null || q === undefined ? this.config.quietMs : q; }

  // 这一会儿用哪个静止窗口。长的（引擎的 quietLongMs）只在两件事都成立时用：宿主说了这一页往常有几个数据请求（expectCalls），这一次还没到这个数。
  //   为什么要有长的：有的应用加载是两段式——先发几个请求，自己停一会儿（可以比窗口还长），再发几个。窗口比这段停顿短，就会在半截拍下来。
  //   往常那几个是宿主照自己的记录给的（它知道这个人的这一页往常什么样），这里只认一个数。宿主想省“到齐之后”那一段，在任务上把 quiet 调小就是。
  //   引擎没给长的（quietLongMs 等于 quietMs）、任务没带数、或者已经到了这个数：都是这一次平常的窗口（任务的 quiet，没有就是 quietMs），和以前一模一样
  windowNow() {
    const base = this.quietBase(), n = this.job.expectCalls;
    return n !== null && this.config.quietLongMs > base && this.times.calls < n ? this.config.quietLongMs : base;
  }

  // 在途的数据请求都回来了、最近一个静止窗口没有新的请求、DOM 也有一个静止窗口没变（宿主另外要求多等的 quiet 也算在内）。页面一直不静止时最多等 maxWaitMs。
  // 返回 'quiet'（静止了）或 'timeout'（等满了）
  // 读不到页面此刻的样子（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上，从读到那一刻起计时。
  // 读不到的结果不能当成“没变”——页面刚打开最忙的那一会儿读不到，一串数据请求还没发完就判成静止，拍下的是没画完的页
  async settleDown(quiet) {
    const { config, page } = this;
    const extra = Number.isFinite(quiet) ? Math.round(quiet) : 0;
    const base = this.shotDom, baseEls = this.snapshots > 0 && base ? Number(base.els) || 0 : 0; // 上一张（操作之前的那一张）上有多少个元素；第一张之前没有可比的
    const baseKey = this.snapshots > 0 && base ? base.url + '|' + base.els + '|' + base.len + '|' + base.vals : null;
    const localMs = this.snapshots > 0 && config && config.quietLocalMs > 0 ? config.quietLocalMs : 0;
    const share = config && Number.isFinite(config.tornShare) ? config.tornShare : 0;
    const t0 = Date.now();
    let lastKey = null, lastCh = t0;
    while (Date.now() - t0 < config.maxWaitMs) {
      const sig = await withTimeout(page.evaluate(DOM_SIG), 400, 'page signature').catch(() => null);
      const now = Date.now();
      const key = sig ? sig.url + '|' + sig.els + '|' + sig.len + '|' + sig.vals : null;
      if (key !== lastKey) { lastKey = key; lastCh = now; }
      const torn = share > 0 && baseEls > 0 && sig && Number(sig.els) * 100 < baseEls * share;
      const localFast = localMs > 0 && baseKey && key && key !== baseKey && !torn && this.bridgeIn === 0 && this.actCallsBefore !== null && this.times.calls === this.actCallsBefore;
      const win = localFast ? Math.min(this.windowNow(), localMs) : this.windowNow();
      const want = Math.min(config.maxWaitMs, Math.max(win, extra, torn ? TORN_WAIT_MS : 0)); // 每一回重新问：往常的数据请求到齐了，从这会儿起就不等长的了
      if (lastKey !== null && this.bridgeIn === 0 && now - lastCh >= want && now - this.bridgeLastAt >= want) { // 还有请求没回来、或者它刚回来：不算静止
        if (this.job.expectCalls !== null && want <= this.quietBase()) this.times.short++; // 宿主说了往常几个，而且这一回没等长的：数一笔
        return 'quiet';
      }
      const gap = Math.max(lastCh, this.bridgeLastAt) + want - now;
      await sleep(Math.max(15, Math.min(60, this.bridgeIn > 0 ? 60 : gap, config.maxWaitMs - (now - t0))));
    }
    return 'timeout';
  }

  // 在页面里看着、静止了当场拍（pageWatch，见 lib/page-helpers.js 的 watch）。规矩和 settleDown 一样，只是看和拍都在页面里的同一回做：
  //   不用来回问、不用另发一条“拍一张”——那两条都得排在页面自己的任务后面等，页面正忙的时候一等几百毫秒。
  //   页面上没有这一道、这一条没回来、或者看着的中途被叫停：照以前那样（settleDown）。页面里拍不成（r.err）：静止照旧算，那一张让宿主照以前那样拍（见 snapshot）。
  //   拍到的那一张记在 readyShot 上，宿主紧接着要的那一张（snapshot）就是它，不再拍一回
  async settleWatch(quiet) {
    const { config, page } = this;
    const extra = Number.isFinite(quiet) ? Math.round(quiet) : 0;
    const base = this.shotDom, baseEls = this.snapshots > 0 && base ? Number(base.els) || 0 : 0;
    const baseKey = this.snapshots > 0 && base ? base.url + '|' + base.els + '|' + base.len + '|' + base.vals : null;
    const quietLocal = this.snapshots > 0 && config.quietLocalMs > 0 && this.actCallsBefore !== null ? config.quietLocalMs : 0;
    const watchArgs = { mode: 'settle', quiet: this.quietBase(), quietLong: config.quietLongMs, expectCalls: this.job.expectCalls, calls: this.times.calls, extra, share: config.tornShare, baseEls, tornWait: TORN_WAIT_MS, maxWait: config.maxWaitMs };
    if (quietLocal > 0) { watchArgs.quietLocal = quietLocal; watchArgs.baseKey = baseKey; watchArgs.actCallsBefore = this.actCallsBefore; }
    const r = await this.watch(watchArgs, config.maxWaitMs + config.snapshotTimeoutMs + 5000, undefined, (x) => {
      const lf = quietLocal > 0 && this.bridgeIn === 0 && this.actCallsBefore !== null && this.times.calls === this.actCallsBefore;
      return this.stillQuiet(x, Math.max(lf ? Math.min(this.windowNow(), quietLocal) : this.windowNow(), extra));
    }); // calls：这一回收页到眼下问了几个数据请求——页面里从它起算，他留着的那一页上一回留下的不算
    if (r === undefined || r === null) { if (!this.alive) throw new EngineError('CLOSED', 'the page is not open'); return this.settleDown(quiet); } // 页面上没有这一道、起不来、被叫停、宿主对眼对不上：照以前那样等
    if (r.err) return r.settled === 'timeout' ? 'timeout' : 'quiet';
    if (!r.snap || typeof r.snap.html !== 'string') return this.settleDown(quiet);
    this.takeWatched(r);
    return r.settled === 'quiet' ? 'quiet' : 'timeout';
  }
  // 在页面里起一个看着的，然后一小会儿一回问它“有结果没有”（一条立刻就回的小命令）。宿主手里不挂一条等结果的命令：挂着的时候它只能等，想对一眼、想叫停都得等那一条回来
  //   回 undefined = 页面上没有这一道、起不来、或者宿主对眼对不上（ok）：照以前那样；null = 看到时限还没有结果、或者中途被叫停：什么都不拍；别的就是页面交回来的那一张
  //   ok：那一张交回来了，宿主对一眼才用（见 stillQuiet）。对不上就回 undefined
  async watch(o, limit, until, ok) {
    const { page } = this;
    const gen = this.watchGen;
    try { await withTimeout(page.evaluate(watchNow, o), Math.min(limit, 8000), 'watch start'); }
    catch (e) { if (!this.alive) throw e; return undefined; }
    const end = Date.now() + limit, gap = o.mode === 'settle' ? 15 : 10;
    for (;;) {
      if (!this.alive) throw new EngineError('CLOSED', 'the page is not open');
      if (this.parked || this.watchGen !== gen) return null;
      if (until && until.done) { if (this.watchGen === gen) this.stopWatch(o.mode); return null; } // 停稳的那一边先到了：不拍了
      await sleep(gap);
      let r, lag = 0;
      const sent = Date.now();
      try { r = await withTimeout(page.evaluate(watchTake, o.mode), 2000, 'watch result'); lag = Date.now() - sent; }
      catch (e) { if (!this.alive) throw e; r = undefined; }
      if (r === null) return null; // 页面上那一个自己被叫停了、什么都没拍（多半是等静止的那一边先收了）：不拍了，不等时限
      if (r !== undefined) { // 等的这工夫停稳的那一边先到了：这一张不用。宿主对眼对不上（ok）：也不用，照以前那样
        if (until && until.done) { this.stopWatch(o.mode); return null; }
        if (lag > 50 && ok) await sleep(30); // 问结果的那一条回得慢：这一会儿路堵着，跟在它后面的事（页面新发的请求到宿主）可能还在路上——量到过晚 2 毫秒才到。等一小会儿再对眼
        if (ok && !ok(r)) { this.stopWatch(o.mode); return undefined; }
        return r;
      }
      if (Date.now() >= end) { this.stopWatch(o.mode); return null; }
    }
  }
  stopWatch(mode) { const page = this.page; if (!page) return; try { page.evaluate(watchStop, mode).catch(() => {}); } catch (e) {} }
  // 页面里拍的那一张交回来了，宿主对一眼：这一会儿没有在途的数据请求、离最后一个回来有一个窗口（want）、页面此刻的样子和那一张上记的一样（问结果的那一条顺手读的一份，r.now）。
  //   为什么：页面里那一个判“静止”，在途的请求数是宿主告诉它的。浏览器那一会儿没把宿主的命令、页面新发的请求送出去（合成站点上量到一回 385–500 毫秒，头一回收页 10 回里有 1 回）：
  //   宿主还不知道有请求在途，页面里的那一个就按“静止了”拍了。和以前一样——静止只能建立在宿主亲眼读到的一张上
  stillQuiet(r, want) {
    if (this.bridgeIn > 0 || Date.now() - this.bridgeLastAt < want) return false;
    const a = r.now, b = r.dom;
    if (!a || !b) return true; // 页面脚本里没有顺手读的那一份：只看上面两样
    return a.url === b.url && a.els === b.els && a.len === b.len && a.vals === b.vals;
  }
  // 页面里顺手拍的那一张就是最近的一张：该记的都记上（和 takeSnapshot 一样），等着宿主来拿（snapshot）
  takeWatched(r) {
    const snap = r.snap;
    this.snapshots++;
    this.times.watch = (this.times.watch || 0) + 1; // 这一段只在页面里真拍过才有（关着时计时那几样不多出一样来）
    this.times.shot += Number(r.ms) || 0;
    if (r.short) this.times.short++;
    this.shotSig = r.tag || null;
    this.shotDom = r.dom || null;
    this.shotPath = safeUrl(this.page.url());
    this.lastShot = {
      path: this.shotPath, title: snap.title, html: snap.html, css: String(snap.css || ''), w: this.width, h: this.height,
      docClass: snap.docClass || '', docAttrs: snap.docAttrs || '', docStyle: snap.docStyle, bodyClass: snap.bodyClass || '', bodyAttrs: snap.bodyAttrs || '',
      bodyStyleAttr: snap.bodyStyleAttr === undefined ? null : snap.bodyStyleAttr, docType: snap.docType, live: this.liveCut,
      skelFast: typeof snap.skelFast === 'string' ? snap.skelFast : null, // 页面里顺手算的那一份（只为对骨架；不交给宿主）
      timing: Object.assign({}, this.times),
    };
    this.readyShot = Object.assign({}, this.lastShot);
    return this.readyShot;
  }

  // 拍一张：没有源站脚本的整页文档（样式表只留一句指向源站的 @import，正文由宿主自己去取）。用的毫秒记在 shot 上
  async snapshot() {
    if (this.readyShot) { const shot = this.readyShot; this.readyShot = null; shot.timing = Object.assign({}, this.times); this.lastShot.timing = shot.timing; return shot; } // 页面里已经顺手拍好了（见 takeWatched）：就是它
    const shot = await timed(this.times, 'shot', () => this.takeSnapshot());
    shot.timing = Object.assign({}, this.times); // 拍完了才知道这一张自己用了多久：带上的数到这一张拍完为止
    this.lastShot.timing = shot.timing;
    return shot;
  }
  async takeSnapshot() {
    const { config, page } = this;
    if (this.helpers) await withTimeout(page.evaluate(this.helpers), 8000, 'helpers'); // 再装一遍（脚本自己带幂等守卫）：当前这份文档是导航来的也要有
    if (config.page.noPaint === 'opacity') await withTimeout(page.evaluate(() => !!(window.__xy && window.__xy.setPaint && window.__xy.setPaint(true))), 1500, 'paint mode').catch(() => false); // 收的是文档，不用画
    const sig0 = await withTimeout(page.evaluate(TAG_SIG), 400, 'page signature').catch(() => null);
    const snap = await withTimeout(page.evaluate(() => window.__xy.snapshotReal(true)), config.snapshotTimeoutMs, 'snapshot');
    const tag = sig0 ? await withTimeout(page.evaluate(TAG_SIG), 400, 'page signature').catch(() => null) : null; // 各自读各自的：页面里看不见这外面定义的别的函数
    const dom = tag ? await withTimeout(page.evaluate(DOM_SIG), 400, 'page signature').catch(() => null) : null;
    this.snapshots++;
    if (!snap || typeof snap.html !== 'string') throw new EngineError('SNAPSHOT', 'snapshot returned no document');
    this.skelSig = null; this.skelLast = null; // 新的一张：以前为对骨架读过的那一副不作数了
    this.shotSig = tag; // 拍的过程中页面动了（或者读不到）：这一张不算“此刻的页面”
    this.shotDom = dom; // 这一张拍完时文档的样子：“先发一帧”拿它当基准，操作之后变了没有（见 changed）
    this.shotPath = safeUrl(page.url());
    this.lastShot = {
      path: this.shotPath, title: snap.title, html: snap.html, css: String(snap.css || ''), w: this.width, h: this.height,
      docClass: snap.docClass || '', docAttrs: snap.docAttrs || '', docStyle: snap.docStyle, bodyClass: snap.bodyClass || '', bodyAttrs: snap.bodyAttrs || '',
      bodyStyleAttr: snap.bodyStyleAttr === undefined ? null : snap.bodyStyleAttr, docType: snap.docType, live: this.liveCut,
      skelFast: typeof snap.skelFast === 'string' ? snap.skelFast : null, // 页面里顺手算的那一份（只为对骨架；不交给宿主）
      timing: Object.assign({}, this.times), // 到这一张为止各段用了多少毫秒（只有数）
    };
    return Object.assign({}, this.lastShot);
  }

  // 只为对骨架拍的一张（宿主只要骨架、不要正文，见 service/channel.js 的 collect 带 skel）：拍的还是上面那一张——骨架要拿真页面的文档算，宿主那边算的是同一个函数。
  //   不再装一遍辅助脚本：同一份文档里上一张刚装过（装不上、拍不成就抛出去，宿主照旧等静止再拍）。
  //   这一张不记成“最近的一张”、不交给宿主：宿主手里还是它原来那一张，对不上以后等静止再拍的那一回拿到的才是新的一张（那一回才不会被说成“没动过”）
  async skeletonShot() {
    const { config, page } = this;
    if (config.page.noPaint === 'opacity') await withTimeout(page.evaluate(() => !!(window.__xy && window.__xy.setPaint && window.__xy.setPaint(true))), 1500, 'paint mode').catch(() => false);
    const snap = await timed(this.times, 'shot', () => withTimeout(page.evaluate(() => window.__xy.snapshotReal(true)), config.snapshotTimeoutMs, 'snapshot')); // 用的工夫照记在拍的那一段里：访客等的就是它
    this.snapshots++;
    if (!snap || typeof snap.html !== 'string') throw new EngineError('SNAPSHOT', 'snapshot returned no document');
    return snap.html;
  }

  // 快的：页面里直接算（见 lib/page-helpers.js 的 skelFast）。页面上没有这一道、碰见内嵌框架、出错：null——宿主照旧拍一张
  async skeletonFast() {
    if (this.dead || !this.page) return null;
    return withTimeout(this.page.evaluate(() => (window.__xy && typeof window.__xy.skelFast === 'function' ? window.__xy.skelFast() : null)), 3000, 'skeleton').catch(() => null);
  }

  // 最近拍成的那一张（一张也没拍过就是 null）。留着的页是拍完就冻住的，冻着就不会变：接着用它的时候不必再等它静止、再拍一张，
  // 这一张就是它的样子（见 service/channel.js）。带上的计时是此刻的（接着用是从头数的，见 countAgain），不是上一回的
  lastSnapshot() { return this.lastShot ? Object.assign({}, this.lastShot, { timing: Object.assign({}, this.times) }) : null; }

  // 第一张拍不成（页面正忙）隔 1.5 秒再试，最多两次
  async firstSnapshot() {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(1500);
      try { return await this.snapshot(); } catch (e) { last = e; this.log('[capture] first snapshot attempt ' + (attempt + 1) + ' failed: ' + String(e && e.message).slice(0, 80)); }
    }
    throw last;
  }

  // 最近一张拍了之后页面动过没有。没动过（元素的次序还是那个样，中间没有做过操作，也没有数据请求在途或者刚回来）才是 true：
  // 这一张就是此刻的页面，宿主可以直接拿它核对，不用再等、再拍。读不到此刻的样子、这一张拍的时候页面就在动，都算动过
  async unchangedSinceShot() {
    if (!this.shotQuiet()) return false;
    const now = await this.pageSig();
    return !!now && now === this.shotSig;
  }
  // 上面那一条拆成的两半（“只要骨架”的那一回先看便宜的一半，见 service/channel.js 的 collect 带 skel）：
  //   shotQuiet：最近一张拍了之后没做过操作，也没有数据请求在途或者刚回来。pageSig：此刻的元素次序（只有数）；读不到是 null
  shotQuiet() { return !!this.shotSig && !this.dead && !!this.page && !(this.bridgeIn > 0 || Date.now() - this.bridgeLastAt < this.quietBase()); }
  async pageSig() { if (this.dead || !this.page) return null; return withTimeout(this.page.evaluate(TAG_SIG), 400, 'page signature').catch(() => null); }

  // 打开一页也先发一帧（见 service/channel.js 的 hello）：页面打开之后、还没静止，先记下此刻的样子（DOM_SIG）当基准——之后 changed 拿它比“变了没有”
  async noteDom() { this.shotDom = await withTimeout(this.page.evaluate(DOM_SIG), 400, 'page signature').catch(() => null); }

  // 最近一张拍完之后，文档的样子变过没有（给“先发一帧”用，见 service/channel.js 的 collect）。
  //   变了、而且变了之后稳了一会儿（EARLY_HOLD_MS 里读出来一个样，也没有数据请求在途、刚回来）：回 true——这一张值得先发。
  //     刚变的那一瞬多半是半截（旧的拆了、新的还没画上），发了访客白换一次
  //   maxMs 里没变：false。变了、可到 maxMs 还没稳（还有数据在路上、页面一直在动）：也回 true——变了总比没变强，稳的那一张随后就到
  //   until 是同时等着页面静止的那一个（settle）：它先等到了，这里就不看了，回 false——停稳的那一张马上就到，不用再多拍一张
  //   比的是 DOM_SIG（地址、元素个数、文档长度、各个输入框里值的长度）——文字变了、元素多了少了都算；读不到此刻的样子算没变。
  //   操作刚交出去的那一瞬页面多半还没动：所以是等着它变，不是看一眼就走
  //   不先发拆旧的那一下（tornShare，缺省 0 = 不看）：有的页面点下去先把旧的一块整个拆了，元素的个数掉到原来的这个比例以下（停稳的那一张来了才回来）。
  //     这样的头一张先发出去，访客手上白闪一屏空白。所以它不算“变了”，拿它当新的基准接着看：之后画上来的那一张稳了一会儿才回 true；
  //     一直是拆掉的样子直到 maxMs：回 false，什么都不先发（停稳的那一张照旧）。原来那一份数不出元素个数（读不到）就没有可比的，和以前一样
  //   loose（接着发的那些回看用，见 service/channel.js 的 moreFrames）：变了之后稳了一会儿就回 true，不看数据请求在不在途、刚回来——
  //     头一帧已经发出去了，之后本来就是一段一段地发；源站上也是一边还在取、一边一段一段画出来的。页面的数据请求多半是一个接一个地在途，
  //     要等“没有在途的”才认稳，中间那几段就都看不到（实验室站点上量到：2.5 秒里一回都没稳过，直到时限才回）。头一帧的那一回不带 loose，照旧。
  //     loose 时另有两条：和上一张比元素的个数差得不够多的不算“变了”（MORE_MIN_ELS：一行提示换了两个字，不值得访客白换一次）；
  //     页面一直在变、没有停下来的时候，最多隔 MORE_GAP_MS 也回 true（内容一段一段流进来的那种：源站上看到的就是一直在变，等“稳”等不到）
  // 页面里看着“变了没有”、变了稳了一会儿当场拍（pageWatch，见 lib/page-helpers.js 的 watch）。规矩和 changedPoll 一样，看和拍在页面里的同一回做。
  //   停稳的那一边先到了（until.done）：不拍。页面上没有这一道、这一条没回来、或者页面里拍不成：照以前那样（changedPoll）
  async changed(maxMs, until, loose) {
    if (!this.config || !this.config.pageWatch) return CaptureSession.prototype.changedPoll.call(this, maxMs, until, loose);
    const { page, config } = this;
    const base = this.shotDom;
    if (!base || this.dead || !page) return false;
    const hold = Number.isFinite(config.earlyHoldMs) ? Math.round(config.earlyHoldMs) : EARLY_HOLD_MS;
    const r = await this.watch({ mode: 'change', base, hold, share: config.tornShare, loose: loose === true, maxMs, gapMs: MORE_GAP_MS, minEls: MORE_MIN_ELS, minChars: MORE_MIN_CHARS }, maxMs + config.snapshotTimeoutMs + 5000, until); // 先发的、接着发的都是中间帧，停稳的那一张随后就到：不对眼（对一眼只会把好端端的中间帧扔掉）
    if (r === undefined) { if (this.dead || !page) return false; return CaptureSession.prototype.changedPoll.call(this, maxMs, until, loose); } // 页面上没有这一道、起不来、宿主对眼对不上：照以前那样看
    if (r === null) return false; // 看到时限没变、或者中途被叫停了（停稳的那一边先到了）：什么都不拍
    if (r.moved !== true) return false;
    if (!r.snap || typeof r.snap.html !== 'string') return CaptureSession.prototype.changedPoll.call(this, maxMs, until, loose);
    this.takeWatched(r);
    return true;
  }
  async changedPoll(maxMs, until, loose) {
    const base = this.shotDom, t0 = Date.now();
    if (!base || this.dead || !this.page) return false;
    let was = sigKey(base), wasEls = Number(base.els) || 0;
    const hold = this.config && Number.isFinite(this.config.earlyHoldMs) ? Math.round(this.config.earlyHoldMs) : EARLY_HOLD_MS; // 宿主给了就用它（30–1200），没给就是缺省的
    const share = this.config && Number.isFinite(this.config.tornShare) ? this.config.tornShare : 0;
    const torn = (sig) => share > 0 && wasEls > 0 && Number(sig.els) * 100 < wasEls * share;
    const easy = loose === true, baseEls = wasEls; // baseEls：上一张上有多少个元素——“值得再发一张”拿它比
    const worth = (sig) => !easy || Math.abs((Number(sig && sig.els) || 0) - baseEls) >= MORE_MIN_ELS || Math.abs((Number(sig && sig.len) || 0) - (Number(base.len) || 0)) >= MORE_MIN_CHARS;
    let moved = false, key = null, since = 0, worthSeen = false;
    for (;;) {
      const now = await withTimeout(this.page.evaluate(DOM_SIG), 400, 'page signature').catch(() => null);
      const t = Date.now(), k = now ? sigKey(now) : null;
      if (this.dead || !this.page || (until && until.done)) return false;
      if (k && k !== was) {
        if (torn(now)) { was = k; wasEls = Number(now.els) || 0; moved = false; key = null; since = 0; } // 拆旧的那一下：不算，从它往后接着看
        else {
          moved = true;
          if (worth(now)) worthSeen = true;
          if (k !== key) { key = k; since = t; }
          else if ((worth(now) && ((easy || (this.bridgeIn === 0 && t - this.bridgeLastAt >= hold)) && t - since >= hold)) || t - t0 >= maxMs) return true;
        }
      }
      if (easy && worthSeen && t - t0 >= MORE_GAP_MS) return true; // 一直在变、没有停下来：最多隔这么久也拍一张
      if (t - t0 >= maxMs) return moved;
      await sleep(hold < EARLY_HOLD_MS ? 10 : 20); // 等得比缺省短：看得勤一点
    }
  }


  // 零配置 SPA 登录捕获：仅在宿主显式请求 captureStorage 时读取本页 localStorage 键值（限 32 项 / 16KB），绝不下发访客浏览器
  // Tier-3 脱水检查点：捕获当前页面的滚动位置与非敏感表单输入（严格跳过 password/hidden/secret 字段）
  async captureCheckpoint() {
    if (this.dead || !this.page) return null;
    try {
      return await withTimeout(this.page.evaluate(() => {
        const SENS = /pass|pwd|secret|token|otp|cvv|cvc|card|ssn|pin|auth|key/i;
        const inputs = [];
        const els = document.querySelectorAll('input, textarea, select');
        for (let i = 0; i < els.length && inputs.length < 40; i++) {
          const el = els[i];
          const tag = String(el.tagName || '').toUpperCase();
          const type = String(el.type || 'text').toLowerCase();
          if (type === 'password' || type === 'hidden' || type === 'file') continue;
          const id = el.id ? String(el.id).slice(0, 120) : '';
          const name = el.name ? String(el.name).slice(0, 120) : '';
          if (!id && !name) continue;
          if (SENS.test(id) || SENS.test(name)) continue;
          if (type === 'checkbox' || type === 'radio') {
            if (el.checked) inputs.push({ tag, type, id, name, checked: true, value: String(el.value || '').slice(0, 120) });
          } else {
            const v = String(el.value || '');
            if (v) inputs.push({ tag, type, id, name, value: v.slice(0, 1024) });
          }
        }
        const sx = Math.max(0, Math.round(window.scrollX || 0));
        const sy = Math.max(0, Math.round(window.scrollY || 0));
        if (!inputs.length && !sx && !sy) return null;
        return { path: location.pathname + location.search, scroll: { x: sx, y: sy }, inputs, at: Date.now() };
      }), 1500, 'captureCheckpoint');
    } catch (e) { return null; }
  }

  // Tier-3 复水恢复：在预热空白页打开后回填非敏感表单输入与滚动位置（兼容 React/Vue 受控组件）
  async restoreCheckpoint(cp) {
    if (this.dead || !this.page || !cp || typeof cp !== 'object') return false;
    try {
      return await withTimeout(this.page.evaluate((state) => {
        let restored = 0;
        const setNative = (el, val) => {
          const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && typeof desc.set === 'function') desc.set.call(el, val);
          else el.value = val;
        };
        const list = Array.isArray(state.inputs) ? state.inputs : [];
        for (let i = 0; i < list.length; i++) {
          const it = list[i];
          let el = it.id ? document.getElementById(it.id) : null;
          if (!el && it.name) {
            const matches = document.getElementsByName(it.name);
            if (it.type === 'radio' && it.value) {
              for (let j = 0; j < matches.length; j++) if (matches[j].value === it.value) { el = matches[j]; break; }
            } else el = matches[0] || null;
          }
          if (!el) continue;
          const type = String(el.type || 'text').toLowerCase();
          if (type === 'password' || type === 'hidden' || type === 'file') continue;
          if (type === 'checkbox' || type === 'radio') {
            el.checked = it.checked === true;
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } else if (typeof it.value === 'string') {
            setNative(el, it.value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          restored++;
        }
        if (state.scroll && (state.scroll.x || state.scroll.y)) {
          try { window.scrollTo(state.scroll.x || 0, state.scroll.y || 0); } catch (e) {}
        }
        return restored > 0 || !!(state.scroll && (state.scroll.x || state.scroll.y));
      }, cp), 1500, 'restoreCheckpoint');
    } catch (e) { return false; }
  }

  async readStorage() {
    if (this.dead || !this.page) return null;
    try {
      return await withTimeout(this.page.evaluate(() => {
        const out = {};
        let total = 0, n = 0;
        for (let i = 0; i < window.localStorage.length && n < 32; i++) {
          const k = window.localStorage.key(i);
          if (!k || k.length > 120) continue;
          const v = window.localStorage.getItem(k);
          if (typeof v !== 'string' || !v.length || v.length > 4096) continue;
          total += k.length + v.length;
          if (total > 16384) break;
          out[k] = v;
          n++;
        }
        return n > 0 ? out : null;
      }), 1500, 'readStorage');
    } catch (e) { return null; }
  }

  // 一次操作（宿主转来的）：按结构位置或编号点按、输入、选择；按键。操作本身的毫秒记在 act 上
  async act(m) { if (this.actCallsBefore === null) this.actCallsBefore = this.times.calls; return timed(this.times, 'act', () => this.actNow(m)); }
  async actNow(m) {
    if (!m || typeof m !== 'object' || this.dead) return false;
    this.shotSig = null; // 做了操作，页面接下来可能要变（数据请求还没登记上、DOM 还没动的那一瞬也算）：最近一张不再算“此刻的页面”
    this.skelSig = null; this.skelLast = null; // 同上：为对骨架读过的那一副也不作数了
    this.readyShot = null; // 做了操作：之前顺手拍的那一张不作数了
    if (!(m.type === 'key' || m.kind === 'key') || m.action !== 'up') this.actSeq = this.bridgeSeq; // 这一步之前，数据请求到第几个了（见 drain）。抬键和按下是同一步
    if (m.type === 'key' || m.kind === 'key') { await input.key(this.cdp, m); return true; }
    if (m.kind === 'drag') return await withTimeout(input.drag(this.page, this.cdp, m), Math.max(configStep(this), 8000), 'drag').catch(() => false) === true;
    if (m.kind === 'wheel') return await withTimeout(input.wheel(this.page, this.cdp, m), configStep(this), 'wheel').catch(() => false) === true;
    if (m.kind === 'upload') return await withTimeout(input.upload(this.page, m), Math.max(configStep(this), 10000), 'upload').catch(() => false) === true;
    const ok = await withTimeout(input.domAction(this.page, m), configStep(this), 'action').catch(() => false);
    return ok === true;
  }

  // 宿主给的一串操作（job.actions）：click / input / change 按位置或编号；key 按下再抬起。
  //   一步做完、它带出来的数据请求都回来了（见 drain），下一步才做。访客真做的时候是看得到这一步的结果才做下一步的
  async replay(list) {
    for (const a of list) {
      if (a.type === 'key' || a.kind === 'key') { await this.act(Object.assign({}, a)); await this.act(Object.assign({}, a, { action: 'up' })); }
      else await this.act(a);
      if (a !== list[list.length - 1]) await this.drain();
    }
  }

  // 一步操作之后：它带出来的数据请求都回来了、回来之后一小会儿没有新的，才算这一步做完，下一步才轮到（见 replay；收 DOM 的服务那一条路见 service/channel.js 的 more）。
  //   连着重放时紧接着做下一步，下一步会落空：头一下点开的东西还没画出来（它要等数据请求回来），或者筛选用的是还没回来的那一批行。
  //   这一步之前就在途的请求不算（页面上自己一直在轮询的那种）；这一步没带出请求来，只白等开头那一小会儿。最多等 PACE_MAX_MS，页面没了就不等了。
  //   “这一步带出来的”从这一步做之前数起（actSeq）：请求多半是这一步的脚本当场发出来的，等这一步返回再数就晚了
  //   等的毫秒和操作本身记在一起（act）
  async drain() { return timed(this.times, 'act', () => this.drainNow()); }
  async drainNow() {
    const seq = this.actSeq || 0, t0 = Date.now();
    while (Date.now() - t0 < PACE_LOOK_MS) await sleep(Math.max(5, Math.min(15, PACE_LOOK_MS - (Date.now() - t0))));
    if (this.dead || this.bridgeSeq <= seq) return;
    while (!this.dead && Date.now() - t0 < PACE_MAX_MS) {
      const fresh = [...this.bridgeLive].some((s) => s > seq);
      if (!fresh && Date.now() - this.bridgeLastAt >= PACE_QUIET_MS) return;
      await sleep(Math.max(15, Math.min(60, fresh ? 60 : this.bridgeLastAt + PACE_QUIET_MS - Date.now())));
    }
  }

  // 整件事：打开 → 等静止 → 拍第一张 →（宿主先对一眼：对不上就只给这一张）→ 重放操作 → 再等静止 → 再拍一张
  async run() {
    const { job } = this;
    await this.goto();
    const settled0 = await this.settle(0);
    const first = await this.firstSnapshot();
      if (job.precheck && !(await job.precheck(first))) return Object.assign({}, first, { settled: settled0, dropped: true });
    if (job.actions.length) {
      await this.replay(job.actions);
      const settled = await this.settle(0); // 操作之后等静止：用的也是这一次的静止窗口（见 quietBase），不另外钉死 300 毫秒
      return Object.assign({}, await this.snapshot(), { settled });
    }
    if (job.settle > 0) { // 没有操作、只要求多等一会儿页面静止的（为抠样子重收的那一对）
      const settled = await this.settle(job.settle);
      return Object.assign({}, await this.snapshot(), { settled });
    }
    return Object.assign({}, first, { settled: settled0 });
  }

  // 收尾：页面连同上下文一起关。什么都不留
  close() {
    if (this.closePromise) return this.closePromise;
    this.dead = true;
    this.unpark();
    this.closed = true;
    const context = this.context;
    this.closePromise = (async () => {
      try { if (this.page) this.page.removeAllListeners('request'); } catch (e) {}
      if (context) {
        try { await withTimeout(context.close(), 5000, 'close'); }
        catch (e) { try { context.close().catch(() => {}); } catch (e2) {} }
      }
      if (this.onClose) { const f = this.onClose; this.onClose = null; try { f(); } catch (e) {} }
    })();
    return this.closePromise;
  }
}
const configStep = (sess) => sess.config.stepTimeoutMs;

module.exports = { CaptureSession, EngineError, withTimeout, safePath, readJob };
