'use strict';
// 引擎（lib/engine.js）的选项：只管“收一页”用得着的几样。
// 这个库不监听端口、不按访客留会话：宿主（边缘）要新收一页时调一次，拿回一份没有源站脚本的文档，这次的浏览器就关掉。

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
  return {
    originUrl: origin.href,
    origin: origin.origin,
    requestOrigins,
    maxConcurrent: int('maxConcurrent', o.maxConcurrent, 8, 1, 256), // 同时在收的页面上限：到了就回绝（排不排队由宿主定）
    quietMs: int('quietMs', o.quietMs, 300, 0, 60000), // 页面静止多久算静止
    maxWaitMs: int('maxWaitMs', o.maxWaitMs, 8000, 100, 120000), // 页面一直不静止时最多等多久
    bridgeTimeoutMs: int('bridgeTimeoutMs', o.bridgeTimeoutMs, 15000, 500, 120000), // 等宿主答复一个数据请求最多多久
    stepTimeoutMs: int('stepTimeoutMs', o.stepTimeoutMs, 20000, 1000, 120000), // 打开一页最多多久
    snapshotTimeoutMs: int('snapshotTimeoutMs', o.snapshotTimeoutMs, 10000, 1000, 60000), // 拍一张文档最多多久
    bodyMaxChars: int('bodyMaxChars', o.bodyMaxChars, 1024 * 1024, 1024, 8 * 1024 * 1024), // 交给宿主的请求体上限（字符）：超出的不转，页面收到 413
    chromiumSandbox, // 关掉只在拿不到用户命名空间的环境里用：渲染进程被攻破就拿到宿主进程的权限
    viewport,
    page: { // 页面里的辅助脚本（lib/page-helpers.js）要知道的几样。缺省值与以前的引擎一致
      noPaint: 'opacity', // 收的是文档，不用画：页面不绘制，省处理器
      canvasStream: true,
      canvasOpsBudget: 100000,
      glOpsBudget: 2000000,
      glStream: false,
      elbit: false,
      fontAlign: false,
      redactAttributes: [],
      maskInputTypes: [],
    },
    logger,
    launch: {
      headless: true,
      args: [
        ...(chromiumSandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox']), '--disable-dev-shm-usage',
        '--disable-gpu', '--hide-scrollbars', '--mute-audio',
        '--force-color-profile=srgb', '--font-render-hinting=none',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 全新（没有访问历史）的浏览器第一次打开只有 http 的站点时，Chromium 会自己先升级到 https 试一下，被拒就整次导航失败。关掉
        '--disable-features=CalculateNativeWinOcclusion,HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstModeV2ForEngagedSites',
      ],
      defaultViewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: 1 },
      ...launchOptions,
    },
  };
}

module.exports = { normalizeEngineOptions };
