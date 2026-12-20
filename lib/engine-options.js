'use strict';
// 引擎（lib/engine.js）的选项：只管“收一页”用得着的几样。
// 这个库不监听端口、不按访客留会话：宿主（边缘）要新收一页时调一次，拿回一份没有源站脚本的文档，这次的浏览器就关掉。
// 例外只有宿主自己开的一样（keepAliveMs）：收完的一页冻着留一小会儿，只交给宿主说的同一个 key 的下一次收页。

function httpUrl(value, name) {
  let u;
  try { u = new URL(String(value)); } catch (e) { throw new TypeError(name + ' must be an http(s) URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError(name + ' must be an http(s) URL');
  if (u.username || u.password) throw new TypeError(name + ' must not carry credentials');
  return u;
}

function normalizeEngineOptions(options) {
  const o = options || {};
  if (typeof o !== 'object' || Array.isArray(o)) throw new TypeError('options must be an object');
  if (o.originUrl === undefined || o.originUrl === null || o.originUrl === '') throw new TypeError('originUrl is required');
  const origin = httpUrl(o.originUrl, 'originUrl');
  const int = (name, value, fallback, min, max) => {
    const v = value === undefined || value === null ? fallback : value;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new TypeError(name + ' must be an integer from ' + min + ' to ' + max);
    return v;
  };
  const bool = (name, value, fallback) => {
    const v = value === undefined || value === null ? fallback : value;
    if (typeof v !== 'boolean') throw new TypeError(name + ' must be a boolean');
    return v;
  };
  const strings = (name, value) => {
    const v = value === undefined || value === null ? [] : value;
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw new TypeError(name + ' must be an array of strings');
    return v.slice();
  };
  const requestOrigins = strings('requestOrigins', o.requestOrigins).map((x) => httpUrl(x, 'requestOrigins entry').origin);
  const launchOptions = o.launchOptions === undefined || o.launchOptions === null ? {} : o.launchOptions;
  if (typeof launchOptions !== 'object' || Array.isArray(launchOptions)) throw new TypeError('launchOptions must be an object');
  const logger = o.logger === undefined || o.logger === null ? console : o.logger;
  if (!logger || typeof logger.log !== 'function') throw new TypeError('logger must have a log function');
  const viewportIn = o.viewport === undefined || o.viewport === null ? {} : o.viewport;
  if (typeof viewportIn !== 'object' || Array.isArray(viewportIn)) throw new TypeError('viewport must be an object');
  const viewport = {
    width: int('viewport.width', viewportIn.width, 1400, 320, 2560),
    height: int('viewport.height', viewportIn.height, 900, 240, 1600),
  };
  const chromiumSandbox = bool('chromiumSandbox', o.chromiumSandbox, true);
  const quietMs = int('quietMs', o.quietMs, 300, 0, 60000); // 页面静止多久算静止
  // 长的那个静止窗口：宿主说了这一页往常有几个数据请求（任务上的 expectCalls）、这一次还没到这个数的时候用它（见 lib/capture.js 的 windowNow）。
  //   不给就是和 quietMs 一样——那就没有“长的”这回事，行为和以前一模一样。给了比 quietMs 还小的也按 quietMs 算
  const quietLongMs = Math.max(quietMs, int('quietLongMs', o.quietLongMs, quietMs, 0, 60000));
  // “先发一帧”里页面变了之后稳多久，这一张才值得先发（毫秒，见 lib/capture.js 的 changed）。缺省 120，和以前一模一样；调小了先发得更早，页面还没画完就先发出去的机会也多
  const quietLocalMs = int('quietLocalMs', o.quietLocalMs, 0, 0, 2000);
  const keepHotMs = int('keepHotMs', o.keepHotMs, 0, 0, 120000);
  const leanMedia = bool('leanMedia', o.leanMedia, false);
  const v8MaxOldSpaceMb = int('v8MaxOldSpaceMb', o.v8MaxOldSpaceMb, 0, 0, 4096);
  const browserMaxRenders = int('browserMaxRenders', o.browserMaxRenders, 0, 0, 100000);
  const pressureFreezeRatio = 0.72;
  const pressureEvictRatio = 0.84;
  const earlyHoldMs = int('earlyHoldMs', o.earlyHoldMs, 120, 30, 1200);
  // “先发一帧”不先发拆旧的那一下（百分数，见 lib/capture.js 的 changed）：页面变了之后元素的个数掉到原来的这个比例以下，是旧的一块拆了、新的还没画上，
  //   这一张不先发。缺省 0：不看，和以前一模一样
  const tornShare = int('tornShare', o.tornShare, 0, 0, 90);
  // 留着的页解冻以后让它重新被看见（见 lib/capture.js 的 thaw）。缺省关：解冻还是和以前一样，只做原来的一步
  const thawVisible = bool('thawVisible', o.thawVisible, false);
  // 藏起来、重新被看见的那两下不让页面知道（见 lib/capture.js 的 freeze / thaw）。缺省关：页面照常收到 visibilitychange、focus 这些事件，和以前一模一样
  const thawQuiet = bool('thawQuiet', o.thawQuiet, false);
  // 等页面静止、看它变没变、拍一张，都在页面里的同一回做（见 lib/capture.js 的 settleWatch / changedWatch）。缺省关：宿主那边来回问、另发一条拍，和以前一模一样
  const pageWatch = bool('pageWatch', o.pageWatch, false);
  // 接着用留着的页时，那一页还在冻的路上（宿主刚放手说留、冻住那一步还没做完）就等它冻好（见 lib/engine.js 的 takeKept）。
  //   缺省关：找不着留着的页就当没有、另开一页，和以前一模一样
  const keepWait = bool('keepWait', o.keepWait, false);
  // 接着用留着的页时，先把这一页记到这一次的任务名下、再解冻（见 lib/engine.js 的 takeKept）。
  //   缺省关：先解冻、后记，和以前一模一样——解冻那一下页面里排着的定时器去要数据，带的还是上一回的任务
  const keptJobFirst = bool('keptJobFirst', o.keptJobFirst, false);
  // 收下来的文档带着画布上画好的画（画布换成一张图片，见 lib/page-helpers.js 里 canvas 换成 img 的那一段）。
  //   缺省关：画布照旧只留一个空的 <canvas>、带着“指令流”的记号——那是给会重放绘制指令的客户端预备的；收一页交出去的文档没有人重放，访客看到的是一块空白
  const canvasBitmap = bool('canvasBitmap', o.canvasBitmap, false);
  // 正文里的样式块（<style>）里的地址照样式正文那一份的规矩改写（见 lib/page-helpers.js 的 sanitizeClone）。
  //   缺省关：照旧原样带走，和以前一模一样——访客的浏览器照源站的写法去要，同站的碰巧能要到，别家地址的直接找上门
  const styleUrls = bool('styleUrls', o.styleUrls, false);
  // 没有协议的地址（//host/…，协议相对的写法）：同站的照同一条规矩改写成 /m/…，别的主机名照旧不留。
  //   缺省关：原样留着——边缘净化时 // 开头的地址当外站地址去掉（和以前一模一样），源站自己的图片、样式也丢
  const protoUrls = bool('protoUrls', o.protoUrls, false);
  // 对骨架那一步在页面里直接算（见 lib/page-helpers.js 的 skelFast）。
  //   缺省关：页面脚本和以前一模一样（窗口上不多东西，snapshotReal 的结果也不多一样），每一回都拍一张
  const skelFast = bool('skelFast', o.skelFast, false);
  // 真正拦截并阻断页面发起的 WebSocket（页面脚本层 + 本地出口代理层双层封堵）。缺省开（安全修复）；传 false / RBI_WS_BLOCK=0 可回退旧行为
  const blockWebSocket = bool('blockWebSocket', o.blockWebSocket, true);
  return {
    originUrl: origin.href,
    origin: origin.origin,
    requestOrigins,
    maxConcurrent: int('maxConcurrent', o.maxConcurrent, 8, 1, 256), // 同时在收的页面上限：到了就回绝（排不排队由宿主定）
    quietMs,
    quietLongMs,
    quietLocalMs,
    keepHotMs,
    leanMedia,
    v8MaxOldSpaceMb,
    browserMaxRenders,
    pressureFreezeRatio,
    pressureEvictRatio,
    earlyHoldMs,
    tornShare,
    thawVisible,
    thawQuiet,
    pageWatch,
    keepWait,
    keptJobFirst,
    canvasBitmap,
    styleUrls,
    protoUrls,
    skelFast,
    blockWebSocket,
    maxWaitMs: int('maxWaitMs', o.maxWaitMs, 8000, 100, 120000), // 页面一直不静止时最多等多久
    bridgeTimeoutMs: int('bridgeTimeoutMs', o.bridgeTimeoutMs, 15000, 500, 120000), // 等宿主答复一个数据请求最多多久
    stepTimeoutMs: int('stepTimeoutMs', o.stepTimeoutMs, 20000, 1000, 120000), // 打开一页最多多久
    snapshotTimeoutMs: int('snapshotTimeoutMs', o.snapshotTimeoutMs, 10000, 1000, 60000), // 拍一张文档最多多久
    bodyMaxChars: int('bodyMaxChars', o.bodyMaxChars, 1024 * 1024, 1024, 8 * 1024 * 1024), // 交给宿主的请求体上限（字符）：超出的不转，页面收到 413
    keepAliveMs: int('keepAliveMs', o.keepAliveMs, 0, 0, 3600000), // 收完的一页最多留多久（毫秒），留给同一个 key 的下一次收页。0：不留，收完就关
    keepAliveMax: int('keepAliveMax', o.keepAliveMax, 8, 0, 256), // 同时最多留几页；到了先关留得最久的那一页
    warmPages: int('warmPages', o.warmPages, 0, 0, 8), // 没事的时候先备几张空白页（新的上下文、新的页，谁也没用过），下一次收页直接拿。0：不备（每次收页现开）
    warmPageMaxAgeMs: int('warmPageMaxAgeMs', o.warmPageMaxAgeMs, 60000, 100, 3600000), // 备好的空白页放多久就不用了：关掉换一张
    warmPrepare: bool('warmPrepare', o.warmPrepare, false), // 备空白页的时候把开场里和这一次任务无关的几样也先装好（见 lib/capture.js 的 prepare）。缺省关：备的只是空白的上下文和页，那几样照旧每次收页时装
    chromiumSandbox, // 关掉只在拿不到用户命名空间的环境里用：渲染进程被攻破就拿到宿主进程的权限
    viewport,
    page: { // 页面里的辅助脚本（lib/page-helpers.js）要知道的几样。缺省值与以前的引擎一致
      noPaint: 'opacity', // 收的是文档，不用画：页面不绘制，省处理器
      canvasStream: !canvasBitmap, // 装不装画布的钩子。缺省装，和以前一模一样（收一页用不上它上报的指令，只是画布因此留着空的）；canvasBitmap 开着时不装，画布走“换成图片”的那一条
      canvasOpsBudget: 100000,
      glOpsBudget: 2000000,
      glStream: false,
      elbit: false,
      fontAlign: false,
      redactAttributes: [],
      maskInputTypes: [],
      thawQuiet, // 藏起来、重新被看见的那两下不往下发事件的那一道（要 thawQuiet 开着才装）
      pageWatch, // 在页面里看着、看够了当场拍的那一段（要 pageWatch 开着才装）
      styleUrls, // 正文里的样式块改写地址的那一句（要 styleUrls 开着才带）
      protoUrls, // 协议相对的地址（//host/…）里同站的也照同一条规矩改写的那一句（要 protoUrls 开着才带）
      skelFast, // 只为对骨架：页面里直接算的那一份（要 skelFast 开着才装、才挂到 window.__xy 上）
    },
    logger,
    launch: {
      headless: true,
      args: [
        ...(chromiumSandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox']), '--disable-dev-shm-usage',
        '--disable-gpu', '--disable-software-rasterizer', '--hide-scrollbars', '--mute-audio',
        '--disable-extensions', '--disable-background-networking', '--disable-sync',
        '--disable-component-update', '--disable-default-apps', '--disable-domain-reliability',
        '--metrics-recording-only', '--no-first-run',
        ...(v8MaxOldSpaceMb > 0 ? ['--js-flags=--max-old-space-size=' + v8MaxOldSpaceMb] : []),
        '--force-color-profile=srgb', '--font-render-hinting=none',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 全新（没有访问历史）的浏览器第一次打开只有 http 的站点时，Chromium 会自己先升级到 https 试一下，被拒就整次导航失败。关掉
        '--disable-features=CalculateNativeWinOcclusion,HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstModeV2ForEngagedSites,Translate,MediaRouter,OptimizationHints,AudioServiceOutOfProcess',
      ],
      defaultViewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: 1 },
      ...launchOptions,
    },
  };
}

module.exports = { normalizeEngineOptions };
