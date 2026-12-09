'use strict';
/**
 * dom-mirror 可嵌入 DOM 镜像引擎。进程、端口与 Demo 由宿主管理。
 *
 * 两种模式（客户端可运行时切换）：
 *  - dom   : 真文本 DOM 镜像（默认）——服务端序列化 DOM+CSS，客户端原生渲染
 *            （布局/CSS 动画/悬停/输入全部本地 60fps），增量补丁事件驱动，
 *            结构补丁事件驱动；可选字体混淆（PUA 双映射）
 *  - frame : 像素直出兜底——合成器帧驱动差分，整页 PNG 条带下发（无视频编解码）
 *
 * 链路：客户端浏览器 <--WS--> 宿主接入 --CDP--> 无头Chromium --HTTP--> 配置源站
 */
const fs = require('fs');
const zlib = require('zlib');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const puppeteer = require('puppeteer').default;
const { assetUrl, assetTypeAllowed, assetPathTrick, selectOrigin, createRequestPolicy, requestAllowed, createSameSiteRedirectRule, registrableHost, sameSiteTarget } = require('./lib/policy');
const { fidelityJudge, createFidelityStore, FIDELITY_PASS, FIDELITY_MIN_JUDGED } = require('./lib/fidelity');
const { createVisitorVisibility, messageRevivesPage } = require('./lib/visitor-visibility'); // v0.122 访客看不见时让源站页面退到后台；v0.131 管家消息不复活“访客不在”时释放的页面
const { stripClientComments } = require('./lib/text-utils');
const { SessionStore, Session } = require('./lib/sessions');
const { createSharedPages, HostSocket, shareableUrl, sharedKeyOf, sharedMessageAction, sanitizeQueuedForOwnPage, pathListed } = require('./lib/shared-page'); // v0.150 共看：同一个地址只开一份页面；pathListed：退出到直连的路径判定
const { createHandoff, boundOfRequest, handoffQuery, handoffTicketOf, setCookieHeader, handoffPage, safeDest } = require('./lib/exit-handoff'); // v0.152 登录态交接：退出到直连时把登录状态交给访客自己的浏览器
const { createImagePlaceholder } = require('./lib/image-placeholder'); // v0.156 大图占位：隔离浏览器取到的大图换成同尺寸的空白 SVG
const { frameCropInput, scanDirtyRows, dirtyRects } = require('./lib/frame-codec');
const { createUploads, UPLOAD_CHUNK_BYTES } = require('./lib/uploads');
const { DL_COLLECTOR } = require('./lib/displaylist');
const { createSkpBridge } = require('./lib/skp-bridge');

const { normalizeOptions } = require('./lib/options');
const { createBlockedOriginTracker } = require('./lib/policy-report');
const { createStaticFiles } = require('./lib/static');
const { createTimers } = require('./lib/timers');
const { pageHelpers } = require('./lib/page-helpers');
const input = require('./lib/input');
const xframe = require('./lib/xframe');
const { listCanvases: canvasList, createCanvasSigs } = require('./lib/canvas');

function createMirror(options) {
const config = normalizeOptions(options);
const {
  originUrl: ORIGIN_URL, width: VIEW_W, height: VIEW_H,
  maxSessions: MAX_SESSIONS, sessionGraceMs: SESSION_GRACE_MS,
  allowedOrigins: ALLOWED_ORIGINS, defaultMode: DEFAULT_MODE,
} = config;
const UPLOAD_MAX = config.upload.maxBytes;
const UPLOAD_EXTS = new Set(config.upload.extensions);
const DOWNLOAD_MAX = config.download.maxBytes;
const ORIGIN_BASE = new URL(ORIGIN_URL);
const NO_PAINT = config.noPaint === 'opacity'; // v0.144 dom 模式不绘制（见 options.noPaint）
const logger = config.logger;
try { if (config.capacitySummary) logger.log('[capacity] ' + config.capacitySummary); } catch (e) {} // v0.110
if (NO_PAINT) { try { logger.log('[paint  ] dom pages are not painted (noPaint=opacity)'); } catch (e) {} } // v0.144 截图前临时恢复；frame / dl 模式照旧绘制
try { if (config.sameSiteAllowed) { const site = registrableHost(new URL(config.originUrl).hostname); logger.log('[policy] same-site allowed: on (' + (site ? 'entry -> *.' + site : 'same host only') + ')'); } } catch (e) {} // v0.135
let sharp = null; try { sharp = require('sharp'); } catch (e) { logger.log('[sharp ] unavailable:', e.message); }
// chromiumSandbox=false 仅用于无法提供 user namespace 的环境（渲染进程被攻破即拿到宿主进程权限）
const CHROME_ARGS = [
  ...(config.chromiumSandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox']), '--disable-dev-shm-usage',
  '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--force-color-profile=srgb', '--font-render-hinting=none',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  // v0.72 HTTPS-First 探测禁用：全新（无访问历史）浏览器首访 http-only vhost 时
  // Chromium 自动把导航升级到 https 试探，被拒后整次导航失败（ERR_BLOCKED_BY_CLIENT，
  // yz 源站直开实测）。热页池的访问历史掩盖了冷启动场景——禁用后行为确定性
  // 不依赖池状态；显式 https 链接不受影响
  '--disable-features=CalculateNativeWinOcclusion,HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstModeV2ForEngagedSites',
];
let closed = false;
let closePromise;
const sessionTasks = new Set();
const cleanups = new Set();
const requests = new Set();
function trackRequest(req) {
  requests.add(req);
  req.once('close', () => requests.delete(req));
  return req;
}

const PAGE_HELPERS = pageHelpers(config);
// 会话级 PAGE_HELPERS：按 sessionOrigin 替换源站前缀（多源会话的绝对地址改写与
// /m/o/<b64> 资产下发都依赖它；替换失败时运行态回退仅影响绝对地址）。第二个
// 占位符固定替换为 ORIGIN_URL 缺省源站——短式 /m 只路由到它。
function pageHelpersFor(originPrefix) {
  const esc = JSON.stringify(String(originPrefix)).slice(1, -1);
  return PAGE_HELPERS
    .split('__XY_DEFAULT_PREFIX__').join(JSON.stringify(ORIGIN_BASE.origin).slice(1, -1))
    .split('__XY_ORIGIN_PREFIX__').join(esc);
}

// ---------- 静态文件 ----------
const { sendFile, staticHandler, clear: clearStaticFiles } = createStaticFiles();

// ---------- Chromium：每会话独立实例 ----------
// 共享单例下多标签并发截图会间歇产出错位/幽灵瓦片（像素级实测：瓦片内容与坐标
// 张冠李戴）。使用独立实例；实际容量由宿主按业务测量。
const { createBrowserPool } = require('./lib/browser-pool');
const { createCgroupReader } = require('./lib/cgroup-memory'); // v0.136 容器内存读数
const { createRendererTracker } = require('./lib/renderer-tracker'); // v0.136 页面关闭后收尾渲染进程（宿主显式开启，见该文件头）
// v0.30 实例池（browserPoolSize=0 时为 null，保持一会话一浏览器）
// v0.137 会话浏览器的启动选项：宿主给的附加参数（钉住的源站地址等）追加在基础参数之后——
// launchOptions.args 顶替了基础参数时接在它后面
function sessionLaunchOptions(extraArgs) {
  const options = {
    headless: true, args: CHROME_ARGS, defaultViewport: { width: VIEW_W, height: VIEW_H, deviceScaleFactor: 1 }, ...config.launchOptions,
  };
  if (extraArgs && extraArgs.length) options.args = [...(Array.isArray(config.launchOptions.args) ? config.launchOptions.args : CHROME_ARGS), ...extraArgs];
  return options;
}
const sessionLaunch = (extraArgs) => puppeteer.launch(sessionLaunchOptions(extraArgs));
const browserPool = config.browserPoolSize > 0
  ? createBrowserPool({ size: config.browserPoolSize, launch: sessionLaunch, logger, maxTenants: config.browserPoolTenants, idleHibernateMs: config.browserPoolHibernateMs, maxGroups: config.browserPoolGroups })
  : null;
// v0.136 渲染进程收尾（rendererReap 开启时）：页面关闭 1.5 秒后它的渲染进程还在就结束它——Chromium 自己要 20~30 秒才
// 把它们收走，期间内存不释放。对应不上渲染进程的页面（复用了现成进程、同时在建多个）照旧不处理；非 Linux 容器里
// 读不到 /proc 自动不启用。会话页面一律经 openPage 创建，关闭处调 reapPage
const rendererTracker = config.rendererReap ? (config.rendererTracker || createRendererTracker()) : null;
const activeRendererTracker = rendererTracker && (config.rendererTracker || rendererTracker.enabled()) ? rendererTracker : null;
const openPage = (target) => (activeRendererTracker ? activeRendererTracker.openTracked(target) : target.newPage());
const reapPage = (p) => {
  if (!p || !activeRendererTracker) return;
  try { activeRendererTracker.reap(p).then((r) => { if (r === 'killed') logger.log('[idle  ] renderer reaped after page close'); }, () => {}); } catch (e) {}
};
const skpBridge = createSkpBridge({ shellPath: '/app/dl-a/headless_shell', logger: (m) => logger.log('[skp-bridge] ' + m) });
// v0.32 镜像复用：热页池（单访客专用预热页，免冷启动）+ 源站静态资产跨会话共享缓存
// v0.137：宿主给会话浏览器附加启动参数时不预热热页——热页拿不到宿主为具体请求钉的地址，
// 预热出来的页面会落在没带这组参数的浏览器里
const { createWarmPageManager, warmEnvMatches } = require('./lib/warm-pages');
const { createOriginAssetCache } = require('./lib/origin-asset-cache');
const originAssetCache = config.originAssetCacheMb > 0
  ? createOriginAssetCache({ maxBytes: config.originAssetCacheMb * 1024 * 1024, defaultTtlMs: config.originAssetCacheTtl })
  : null;
const warmPages = config.sessionLaunchArgs ? null : createWarmPageManager({
    helpers: (origin) => { try { return pageHelpersFor(origin); } catch (e) { return null; } },
  browserPool, warmup: config.sessionWarmup, ttlMs: config.sessionWarmupTtl, requestAllowed, logger,
  sameSiteAllowed: config.sameSiteAllowed, // v0.135 同站放行（默认关，与正式会话同语义）
  // v0.118 内存闸门：预算吃紧时不预热（memoryHeadroom 在本文件后面才声明，启动期若被同步
  // 调用到则处于暂时性死区——v0.118 没兜住，实例起不来；此时按"有余量"处理）
  canWarm: () => { try { return memoryHeadroom(); } catch (e) { return true; } },
  // v0.132 热页引导环境：XY_WARM_LANG / XY_WARM_TZ（如 zh-CN / Asia-Shanghai）。热页按它引导，访客环境与之一致
  // 时才能直接接管（只拍快照、不重新导航）；不配置则热页用容器默认环境引导，只有环境恰好相同的访客能接管
  warmLang: String(process.env.XY_WARM_LANG || '').trim().slice(0, 35),
  warmTz: String(process.env.XY_WARM_TZ || '').trim().slice(0, 64),
  // v0.32.5 底色预热：热页就绪即采样回填注入缓存——服务重启后第一访也零白/黑闪
  onReady: (entry) => {
    try {
      pageBodyBg(entry.page).then((bg) => { if (bg) originBgCache.set(new URL(entry.url).origin, bg); }).catch(() => {});
    } catch (e) {}
  },
});
// v0.33.1 启动即预热全部允许源（warm 原本只在首会话才注册——重启后无人访问
// 则底色缓存恒冷、注入恒缺失；现 boot 即热，首访也零闪）
if (warmPages) {
  for (const o of [ORIGIN_URL, ...(ALLOWED_ORIGINS || [])]) {
    try { warmPages.register(o, o); } catch (e) {}
  }
  // 一键接入的新源即时 register；周期兜底补热
  const dynTimer = setInterval(() => {
    for (const o of dynamicOrigins) { try { warmPages.register(o, o + '/'); } catch (e) {} }
  }, 30000);
  if (dynTimer && typeof dynTimer.unref === 'function') dynTimer.unref();
}
// v0.32.2 消白闪：源站底色按源缓存——注入下发 index.html 首绘即源站色
// （meta.bg 只救得了 meta 之后；HTML 自身首绘的白窗要靠注入消灭）
const originBgCache = new Map(); // origin -> css color
const uaInfoCache = new WeakMap(); // v0.133 浏览器实例 → { ua, meta }：UA 与客户端提示不随会话变化，只读一次
function pathname_api(req) { try { return new URL(req.url, 'http://x').pathname; } catch (e) { return ''; } }
// v0.35 一键接入：动态源站注册表——POST /api/sites 即时放行新站点（热页/资产
// 缓存/底色注入按源联动），无需重启改环境变量
const dynamicOrigins = new Set();
const liveAllowed = () => [...ALLOWED_ORIGINS, ...dynamicOrigins]; // selectOrigin 用 includes——必须数组
// v0.66 回源 vhost 改写：ORIGIN_HOST_REWRITE="10.0.0.13:30080=>www.example.com,..."
// 用于按 Host 分发的回源（k8s ingress/nginx 虚机）：会话浏览器按 IP 访问会落默认 404。
const originHostRewrite = new Map(String(process.env.ORIGIN_HOST_REWRITE || '').split(',').map(x => x.trim()).filter(Boolean).map(x => { const i = x.indexOf('=>'); return i > 0 ? [x.slice(0, i).trim(), x.slice(i + 2).trim()] : null; }).filter(Boolean));
// v0.66 会话源站 vhost 规范化：白名单按原始形态校验（RBI_ALLOWED_ORIGINS 配回源地址），
// 通过后导航/资产/会话内部一致改用 vhost 形态（容器 --add-host 把 vhost 解析到回源 IP），
// Host 头天然正确——请求拦截覆盖 Host 对主导航不生效，暖池预热同样受益于此路径。
function normalizeSessionOrigin(o) {
  try {
    const u = new URL(o);
    const vh = originHostRewrite.get(u.host);
    if (!vh) return o;
    u.hostname = vh;
    u.host = vh + (u.port ? ':' + u.port : '');
    return u.origin;
  } catch (e) { return o; }
}
const addDynamicOrigin = (origin) => {
  try {
    const u = new URL(origin);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    const key = u.origin;
    dynamicOrigins.add(key);
    if (warmPages) { try { warmPages.register(key, key + '/'); } catch (e) {} }
    return key;
  } catch (e) { return null; }
};
// v0.137 宿主代选源站：宿主（网关外壳一类）已校验令牌与源站，直接采用它给的源并登记为动态源站——
// 资产下发、热页等后续环节按白名单源站同样对待。取不到或不是 HTTP(S) 源时抛错，由调用方按“不允许”处理
function pickOrigin(req) {
  if (!config.resolveOrigin) return normalizeSessionOrigin(selectOrigin(req.headers['x-rbi-origin'], ORIGIN_URL, liveAllowed()));
  const u = new URL(String(config.resolveOrigin(req)));
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('bad origin');
  const key = u.origin;
  if (!ORIGIN_ALLOWED.has(key) && !dynamicOrigins.has(key)) addDynamicOrigin(key);
  return normalizeSessionOrigin(key);
}

// v0.32.2 消白闪：入口 HTML 注入源站底色（首绘即源站色；<head> 后插一行样式）
let clientHtmlRaw = null;
// v0.36 防泄漏：下发前剥注释（整行 // 与 /* */ 块、HTML 注释整段）——
// 引擎内部版本史/设计注释不该暴露给访客；并注入控制台静默（?xydebug 开启）
// v0.74 改状态机剥除：此前按行首标记过滤，多行 /* */ 的"非 * 开头续行"
// （v0.55 CSS 中文注释实测）残留为裸文本——CSS 解析器把裸文本与下一条
// 规则的选择器合并为非法选择器整条丢弃（body.prod #navWrap 失效 → prod
// 工具栏不浮层化、被镜像层盖住，gen_nav 地址栏跳转点击全落空）。逐块
// 扫 /* 开闭 + 行内完整对剥除 + 行首 // 保持原语义；客户端已核实无字符串
// 内嵌 /* 风险（仅 4 处完整内联对）
// v0.52 快照重放：F5/断线 resume 时 page 静止则原样重放上次快照帧——
// 跳过 snapshotReal 全量（beacon 页实测 247KB CSS 收集 + 全 DOM 序列化 1-3s），
// 刷新白窗从「全量快照耗时」降到一次 RTT。全局预算防 1000 会话各持大帧
const SNAP_REPLAY_BUDGET = 256 * 1024 * 1024;
let snapReplayBytes = 0;
function quickDomSig(p) {
  return p.evaluate(() => {
    // v0.74 表单值指纹：.value 经原型 setter 写入不产生任何 DOM 变更（子文本/
    // 属性都不动），url/els/len 对打字完全无感——resume 的 F5 快照重放曾据此把
    // 打字中途的陈旧快照当"静止页"原样重放（Vikunja 草稿恢复实测：会话页
    // .value 完整 25 字符、重放 payload 停在 10 字符）。指纹只串联各控件值
    // 长度（不含明文），任何字段增删改都使指纹变化。
    let vals = '';
    try {
      for (const el of document.body.querySelectorAll('input, textarea, select')) vals += String((el.value || '')).length + '.';
    } catch (e2) { vals = 'E'; }
    let html = document.documentElement.outerHTML || '';
    try {
      document.querySelectorAll('.mt-console__clock').forEach((el) => { html = html.replace(el.outerHTML, ''); });
    } catch (e3) {}
    return {
      url: location.pathname + location.search,
      els: document.querySelectorAll('*').length,
      len: html.length,
      vals,
    };
  }).catch(() => null);
}

function serveClientHtml(req, res) {
  try {
    if (clientHtmlRaw === null) clientHtmlRaw = stripClientComments(fs.readFileSync(path.join(__dirname, 'client', 'index.html'), 'utf8'));
    // req.rbiOrigin 只在 WS upgrade 设置；GET 请求直接从受信头选源（多租户）
    let origin = ORIGIN_URL;
    try { origin = pickOrigin(req); } catch (e) {}
    const bg = originBgCache.get(origin);
    const bgSafe = bg ? bg.replace(/[^a-z0-9 (),.%#]/gi, '') : '';
    let html = clientHtmlRaw;
    // v0.51 无感模式：embedded 呈现预置 body.prod——此前 prod 类要等 WS meta
    // 到达才追加，首屏 demo 壳（标题/指标/自检面板）闪现后才隐藏，客户可感知
    if (config.presentation === 'embedded') {
      html = html.replace('<body', '<body class="prod"');
    }
    if (bgSafe) {
      // v0.35.2：注入必须同时压 html/body/#mirrorScroll——客户端壳自带
      // body{background:var(--bg)=#0f1420 深色} 与 #mirrorScroll 内联 #fff，
      // meta 到达（prod 类/背景修正）前的窗口里它们各自会盖出一记异色帧：
      // :82（浅色源站）实测「白→黑→白」两跳，用户看到的就是「跳白两下」
      html = html.replace('<html', '<html style="background:' + bgSafe + '"');
      // .canvas-box 基础样式是 #000（像素画布容器）——meta 到达前它也是一块黑板；
      // :82（浅色源站）实测白→黑→白两跳即此。一并纳入首绘底色
      html = html.replace('<head>', '<head><style id="xyBgPre">html,body,#mirrorScroll,.canvas-box{background:' + bgSafe + ' !important}</style>');
    }
    // v0.36 WAF 加固：标题不泄露引擎身份（会话 meta 到达后换成业务页标题）；
    // 控制台静默（内部日志不外泄；?xydebug 供排障）
    html = html.replace(/<title>[^<]*<\/title>/, '<title></title>');
    // v0.40 F7：调试输出只在 XY_DEBUG=1 的部署可用（审计：?xydebug 公开调试面）
  if (process.env.XY_DEBUG !== '1') {
    html = html.replace('<head>', '<head><script>for(const k of ["log","info","debug","trace"]){console[k]=function(){}}</script>');
  } else {
    html = html.replace('<head>', '<head><script>if(!/[?&]xydebug/.test(location.search)){for(const k of ["log","info","debug","trace"]){console[k]=function(){}}}</script>');
  }
    // v0.41 提速：gzip（90KB HTML → ~20KB，导航白窗与 DCL 双降）——90KB 明文
    // 实测占 DCL 250ms 的相当份额；Accept-Encoding 不含 gzip 的客户端原样回退
    // v0.42 信息泄漏：壳页注释里的版本演进史（v0.14~v0.35.1 实测 6 处）中性化
    html = html.replace(/v0\.\d+(?:\.\d+)?/g, '');
    // v0.137 资产会话：还没有 dm_asset cookie 的访客发一个（WS 升级时随请求带上来，据此登记本会话可取的源站）
    if (config.assetSessions && !assetKeyOf(req)) {
      res.setHeader('set-cookie', ASSET_COOKIE + '=' + crypto.randomBytes(18).toString('base64url') + '; Path=/; HttpOnly; SameSite=Strict');
    }
    const raw = Buffer.from(html, 'utf8');
    const wantsGzip = /gzip/i.test(String(req.headers['accept-encoding'] || ''));
    if (wantsGzip && raw.length > 1024) {
      const gz = zlib.gzipSync(raw, { level: 6 });
      if (gz.length < raw.length) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Encoding': 'gzip',
          'Vary': 'Accept-Encoding',
          'Content-Length': gz.length,
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': process.env.XY_ALLOW_FRAMING === '1' ? 'ALLOWALL' : 'SAMEORIGIN',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
          'Content-Security-Policy': "default-src * data: blob:; script-src 'self' 'unsafe-inline'; worker-src blob:; style-src * 'unsafe-inline'; img-src * data: blob:; font-src * data: blob:; connect-src * ws: wss:; object-src 'none'; base-uri 'none'",
        });
        res.end(req.method === 'HEAD' ? undefined : gz);
        return;
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': raw.length,
      // v0.36 WAF 加固：安全响应头
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': process.env.XY_ALLOW_FRAMING === '1' ? 'ALLOWALL' : 'SAMEORIGIN',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      // v0.145 worker-src blob:：访客端后台标签页保活用的 blob: Worker（v0.87）此前一直被这里拦掉
      // （worker-src 缺省回落到 script-src，不含 blob:），后台标签页的心跳从来没发出去过
      'Content-Security-Policy': "default-src * data: blob:; script-src 'self' 'unsafe-inline'; worker-src blob:; style-src * 'unsafe-inline'; img-src * data: blob:; font-src * data: blob:; connect-src * ws: wss:; object-src 'none'; base-uri 'none'",
    });
    res.end(req.method === 'HEAD' ? undefined : raw);
  } catch (e) {
    try { console.error('[bgInject] fail:', e && e.message); } catch (e2) {}
    res.writeHead(500); res.end();
  }
}

// v0.32.2 消白闪：会话页主背景色——白屏期客户端预铺同色底，避免白→深色硬切
// （:81 实测：首帧纯白、次帧完整深色，92.6% 像素跳变 = 用户感知的主闪）。
// 取视口四边中点最上层不透明层的最深色；退化取 body 色
const pageBodyBg = (pg) => pg.evaluate(() => {
  try {
    let best = '';
    const pts = [[innerWidth / 2, 8], [8, innerHeight / 2], [innerWidth - 8, innerHeight / 2], [innerWidth / 2, innerHeight - 8]];
    for (const [x, y] of pts) {
      for (const el of document.elementsFromPoint(x, y)) {
        if (!el || el === document.documentElement || el === document.body) continue;
        const cs = getComputedStyle(el);
        const m = cs.backgroundColor.match(/rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)/);
        if (!m) continue;
        const a = m[4] === undefined ? 1 : parseFloat(m[4]);
        if (a < 0.95) continue;
        const lum = 0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3];
        if (!best || lum < best.lum) best = { lum, css: cs.backgroundColor };
        break;
      }
    }
    if (best) return best.css;
    return getComputedStyle(document.body).backgroundColor || '#ffffff';
  } catch (e) { return '#ffffff'; }
}).catch(() => '#ffffff');

// v0.32 资产缓存回源抓取：10s 超时 + 单体上限（超限中断），失败由调用方放行
const fetchOriginAsset = (u) => new Promise((resolve, reject) => {
  let parsed;
  try { parsed = new URL(u); } catch (e) { reject(e); return; }
  const req = originGet(u, { headers: { 'user-agent': 'rbi-mirror-asset', accept: '*/*' } }, (up) => {
    if ((up.statusCode || 502) < 200 || (up.statusCode || 502) >= 300) { up.resume(); reject(new Error('asset status ' + up.statusCode)); return; }
    const chunks = [];
    let total = 0, over = false;
    up.on('data', (c) => { total += c.length; if (total > originAssetCache.maxEntryBytes) { over = true; try { up.destroy(); } catch (e) {} } else chunks.push(c); });
    up.on('end', () => { if (over) { reject(new Error('asset too large')); return; } resolve({ status: up.statusCode || 200, headers: up.headers, body: Buffer.concat(chunks) }); });
    up.on('error', reject);
  });
  if (!req) { reject(new Error('asset fetch refused')); return; }
  trackRequest(req);
  req.setTimeout(10000, () => req.destroy(new Error('asset fetch timeout')));
  req.on('error', reject);
});

// v0.137 会话浏览器的附加启动参数与分组键：宿主按请求给出（钉住的源站地址）；返回空组 = 不分组。
// 宿主抛错或不返回数组时建不起会话（宿主要钉的地址没钉上，不能照样起浏览器）
function sessionBrowserArgs(req) {
  if (!config.sessionLaunchArgs) return { args: null, group: '' };
  const extra = config.sessionLaunchArgs(req);
  if (extra === undefined || extra === null) return { args: null, group: '' };
  if (!Array.isArray(extra)) throw new TypeError('sessionLaunchArgs must return an array');
  const args = extra.filter((a) => typeof a === 'string' && a.length > 0);
  return { args, group: args.length ? JSON.stringify(args) : '' };
}
// v0.137 宿主为这个会话放行的外部来源（站点设置里的 CDN 等，宿主已按源站守卫校验过）：只收 HTTP(S) 源，
// 记入 /m 代取的放行表，并并入本会话浏览器的请求白名单。宿主抛错或给不出数组 = 没有额外来源
function sessionExtraOrigins(req) {
  if (!config.sessionRequestOrigins) return [];
  let list;
  try { list = config.sessionRequestOrigins(req); } catch (e) { return []; }
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    try {
      const u = new URL(String(item));
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) continue;
      if (!hostOrigins.has(u.origin)) { hostOrigins.add(u.origin); logger.log('[policy] host request origin:', u.origin); }
      out.push(u.origin);
      grantAssetOrigin(req, u.origin);
    } catch (e) {}
  }
  return out;
}

async function launchSessionBrowser(extraArgs) {
  const b = await puppeteer.launch(sessionLaunchOptions(extraArgs));
  b.on('disconnected', () => logger.log('[chrome] session browser disconnected'));
  logger.log('[chrome] per-session launched:', await b.version());
  return b;
}

// ---------- HTTP + WS ----------
// /m/* —— 扩展名及响应类型受限的静态资源代理，不解析或剔除资源内数据。
// 多源会话（x-rbi-origin 白名单）资产以 /m/o/<b64url(origin)>/path 下发，
// 短式 /m/path 固定路由到 ORIGIN_URL 缺省源站（历史形态，缓存友好）。
const ORIGIN_ALLOWED = new Set([ORIGIN_BASE.origin, ...ALLOWED_ORIGINS.map(x => String(x).replace(/\/+$/, ''))]);
// v0.67b 资产代理白名单补 vhost 形态：normalizeSessionOrigin 把会话源站改写为
// vhost 后，客户端以 /m/o/<b64(vhost)>/ 请求资产，而 ORIGIN_ALLOWED 只有回源
// IP 形态 → logo 等静态图 403（:91 实测）。为每个命中改写表的白名单源站
// 追加其 vhost 形态。
for (const x of ALLOWED_ORIGINS) {
  try {
    const u = new URL(String(x).replace(/\/+$/, ''));
    const vh = originHostRewrite.get(u.host);
    if (vh) { u.hostname = vh; u.host = vh + (u.port ? ':' + u.port : ''); ORIGIN_ALLOWED.add(u.origin); }
  } catch (e) {}
}
// v0.135 /m/o 资产代理的源白名单此前只有 ORIGIN_ALLOWED（多源）与动态源两类——REQUEST_ALLOWED_ORIGINS 里的源
// 引擎浏览器能取（接入向导按拦截记录建议运维加的就是这些），访客侧经代理却 403 'asset origin'。跨源样式表
// 没有 ACAO 头时走的正是这条代理退路（v0.112d 的 @import /m/o/…），结果是源站页面有样式、镜像整页没有
//（央视实测：建议加白后对账从 ok 23/24 变成 mismatch 12/24）。运维显式配置的 requestOrigins / 子框架源本就是
// 划定给表现层的资源范围，代理据此放行；开了同站放行时同站子域同理。扩展名与响应类型白名单不变
const PROXY_ORIGIN_POLICY = createRequestPolicy([...config.allowedOrigins, ...config.crossOriginFrameOrigins, ...config.requestOrigins]);
// v0.137 宿主为具体会话放行的外部来源（站点设置里的 CDN 等，经宿主的源站守卫校验过）：/m 代取据此放行
const hostOrigins = new Set();
// v0.137 资产会话（config.assetSessions）：/m 资产代理绑定活跃会话及其源站。入口页下发 HttpOnly 的 dm_asset cookie，
// WS 升级时把 cookie 与该会话的源站登记起来，会话结束（含撤销、保留期过期）即注销——没有会话的请求不能枚举
// 源站静态文件，一个访客也只能取自己会话所属源站的资源
const ASSET_COOKIE = 'dm_asset';
const assetKeys = new Map(); // cookie 值 -> Map(源站 origin -> 活跃会话数)
const assetKeyOf = (req) => {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)dm_asset=([A-Za-z0-9_-]{24})(?:;|$)/);
  return m ? m[1] : null;
};
function holdAsset(key, origin) {
  if (!key || !origin) return;
  const origins = assetKeys.get(key) || new Map();
  origins.set(origin, (origins.get(origin) || 0) + 1);
  assetKeys.set(key, origins);
}
function releaseAsset(key, origin) {
  const origins = assetKeys.get(key);
  if (!origins || !origin) return;
  const n = (origins.get(origin) || 0) - 1;
  if (n > 0) origins.set(origin, n); else origins.delete(origin);
  if (!origins.size) assetKeys.delete(key);
}
// 一个会话用到的源站（会话源站 + 宿主放行的外部来源）登记到该会话访客的 cookie 上；登记册只在新会话建立时建
function grantAssetOrigin(req, origin) {
  const grant = req.xyAssetGrant;
  if (!grant || !origin || grant.origins.has(origin)) return;
  grant.origins.add(origin);
  holdAsset(grant.key, origin);
}
// v0.137 页面只给浏览器导航（config.strictPages）：导航拿入口页，其余请求（切换隔离前打开的旧标签页里
// 真实应用的接口调用）按“登录已过期”回绝，应用自己会整页重载回来。没有 Fetch Metadata 的旧浏览器按
// “接受 text/html 的 GET/HEAD”算导航
function isNavigation(req) {
  const mode = String(req.headers['sec-fetch-mode'] || '');
  const dest = String(req.headers['sec-fetch-dest'] || '');
  if (mode || dest) return mode === 'navigate' || ['document', 'iframe', 'frame'].includes(dest);
  return (req.method === 'GET' || req.method === 'HEAD') && /text\/html/.test(String(req.headers.accept || ''));
}
function notNavigation(res) {
  res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'clear-site-data': '"cache"' });
  res.end(JSON.stringify({ code: 401, msg: '登录状态已过期，请重新登录' }));
}
const proxyOriginAllowed = (u) => ORIGIN_ALLOWED.has(u.origin) || dynamicOrigins.has(u.origin) || hostOrigins.has(u.origin)
  || requestAllowed(u.href, PROXY_ORIGIN_POLICY)
  || (config.sameSiteAllowed && sameSiteTarget(u.href, ORIGIN_URL));
// v0.75 保真哨兵（布局指纹对账）/ v0.76 记忆落盘：按源站记录 dom 车道降级
// 事件——10 分钟窗口内 ≥3 次降级的源站，新会话直接以 frame 起步（站点级
// 兜底，窗口滑出自动恢复）。XY_FIDELITY_OFF=1 整体停用（运维逃生门）。
const FIDELITY_OFF = process.env.XY_FIDELITY_OFF === '1';
// v0.80：保真对账默认只观测不降级（dom 是唯一产品车道，frame 仅人工/站点级
// 兜底——对账失败=告警+记忆，不再自动切 frame）；XY_FIDELITY_DOWNGRADE=1 恢复
const FIDELITY_DOWNGRADE = process.env.XY_FIDELITY_DOWNGRADE === '1';
const fidelityStore = createFidelityStore(require('node:path').join(__dirname, 'fidelity-origins.json'));
const httpBoth = { http: require('http'), https: require('https') };
// v0.137 服务端代取的统一入口：宿主给了代取选项（config.requestOptions：钉住的地址、TLS 校验等）就并进请求；
// 宿主不替这个地址担保（返回空值或抛错）时不发请求，返回 null、回调不触发。未配置时与直接 http.get 完全一致
function originGet(u, options, cb) {
  let extra = {};
  if (config.requestOptions) {
    try { extra = config.requestOptions(String(u)); } catch (e) { extra = null; }
    if (!extra || typeof extra !== 'object') return null;
  }
  // 宿主给的请求头（回源时的 Host 等）与本次代取的请求头合在一起，同名以本次为准
  const merged = { ...extra, ...options };
  if (extra.headers || options.headers) merged.headers = { ...(extra.headers || {}), ...(options.headers || {}) };
  const mod = String(u).startsWith('https:') ? httpBoth.https : httpBoth.http;
  try { return mod.get(u, merged, cb); } catch (e) { return null; }
}
const httpOrigin = ORIGIN_BASE.protocol === 'https:' ? httpBoth.https : httpBoth.http;
// /m 代理路径 → 绝对 URL（obf 网站字体下载等 Node 侧消费方使用）；非代理形态原样返回
function unproxyAsset(u) {
  const s = String(u);
  let mo = s.match(/^\/m\/o\/([A-Za-z0-9_-]+)(\/[^\s?#]*)?(\?[^\s#]*)?$/);
  if (mo) {
    let org = ''; try { org = Buffer.from(mo[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch (e) { return s; }
    return org + (mo[2] || '/') + (mo[3] || '');
  }
  mo = s.match(/^\/m(\/[^\s?#]*)(\?[^\s#]*)?$/);
  if (mo) return ORIGIN_URL.replace(/\/+$/, '') + mo[1] + (mo[2] || '');
  return s;
}
// v0.76 样式表直通配套：css 文件以原始字节经 /m(/m/o) 下发，其中指向白名单
// 源站的绝对 URL 必须改写回代理形态（否则访客端直连内网源站必败）；相对
// URL 不动——浏览器按 css 文件自身地址（代理命名空间内）解析，天然正确。
// 镜像文档在无脚本 iframe 内，html/:root/body 不再改写。
function absToProxy(u) {
  if (!/^https?:\/\//i.test(String(u))) return null;
  try {
    const x = new URL(String(u));
    if (x.username || x.password) return null;
    if (!(ORIGIN_ALLOWED.has(x.origin) || dynamicOrigins.has(x.origin) || hostOrigins.has(x.origin))) return null;
    return '/m/o/' + Buffer.from(x.origin).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') + x.pathname + x.search;
  } catch (e) { return null; }
}
function cssProxyRewrite(cssText) {
  let out = String(cssText).replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (whole, q, u) => {
    const p = absToProxy(u);
    return p ? 'url(' + q + p + q + ')' : whole;
  });
  out = out.replace(/(image-set\(|-webkit-image-set\()\s*(['"])([^'"]+)\2/g, (whole, fn, q, u) => {
    const p = absToProxy(u);
    return p ? fn + ' ' + q + p + q : whole;
  });
  out = out.replace(/@import\s+(?!url\()(['"])([^'"]+)\1/g, (whole, q, u) => {
    const p = absToProxy(u);
    return p ? '@import ' + q + p + q : whole;
  });
  // 镜像是 iframe 里的真实文档，html/:root/body 按源站选择器生效，不再改写成 .xy-body。
  // v0.84 直通字体栈对齐：v0.76 直通遗漏了内联路径的 FONT_ALIGN（v0.35）——
  // 原始字节里的本地字体名（system-ui/Segoe UI/微软雅黑…）在客户端按访客机器
  // 解析、服务端按容器 fontconfig 解析，物理字体不同 → 排版度量漂移 → 保真
  // 锚点失配（Vikunja 实测 3/19）→ 观测模式 15s 重同步死循环、镜像反复重建，
  // 业务回归（create 后等 /m/projects 链接）超时。与内联路径同款替换 + 同款
  // Noto @font-face 注入（重复声明无害，浏览器按 URL 去重）
  if (config.fontAlign === true) {
    const LOCAL_FONTS = 'PingFang SC|Hiragino Sans GB|Microsoft YaHei|微软雅黑|SimHei|黑体|SimSun|宋体|KaiTi|楷体|Source Han Sans SC|思源黑体|Source Han Serif SC|Noto Sans CJK SC|Noto Serif CJK SC|WenQuanYi[a-zA-Z ]*|Heiti SC|STHeiti|LiHei Pro|SF Pro (?:Text|Display)|Helvetica Neue|Segoe UI|Roboto|Ubuntu|Cantarell|system-ui|apple-system|BlinkMacSystemFont';
    const famRe = new RegExp('(["\']?)(' + LOCAL_FONTS + ')\\1', 'i');
    out = out.replace(/font-family\s*:\s*([^;}]+)/gi, (m0, list) => {
      const out2 = [];
      for (let pt of String(list).split(',')) {
        const t = pt.trim();
        if (!t) continue;
        const mm = t.match(/^(['\"]?)([^'\"]+)\1$/);
        const name = mm ? mm[2].trim() : t;
        if (famRe.test(name) || name === 'system-ui' || name === '-apple-system' || name === 'BlinkMacSystemFont' || name === 'Segoe UI' || name === 'Roboto' || name === 'Ubuntu' || name === 'Cantarell' || name === 'Helvetica Neue') {
          if (out2.indexOf('"Noto Sans SC"') < 0) out2.push('"Noto Sans SC"');
        } else if (out2.indexOf(t) < 0) out2.push(t);
      }
      return 'font-family:' + out2.join(', ');
    });
    out += '\n@font-face{font-family:"Noto Sans SC";font-style:normal;font-weight:400;font-display:block;src:url(/f/noto-regular) format("woff2")}'
      + '\n@font-face{font-family:"Noto Sans SC";font-style:normal;font-weight:700;font-display:block;src:url(/f/noto-bold) format("woff2")}';
  }
  return out;
}
// v0.137 /m 代取下发 SVG：image/svg+xml 不再被当作 xml 数据文档拒掉——.svg 本来就在扩展名白名单里，此前却一律
// 403 'asset allowlist'，站点的 <img src="*.svg">、CSS 里的 svg 图标全是裂图。SVG 作为图片嵌入时不执行脚本、
// 不取外部资源；被直接打开或内嵌成文档时，由下面的 CSP 沙箱挡住脚本。
// 响应类型与扩展名对账（config.assetStrictTypes）是可选口径：只对账不匹配的才拦，缺省行为不变
const SVG_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";
const isSvgType = (ct) => /^image\/svg\+xml\b/.test(String(ct || '').toLowerCase());
const svgHeaders = (ct) => (isSvgType(ct) ? { 'content-security-policy': SVG_CSP } : {});
function assetBlocked(pathname, ct, status) {
  const svg = /\.svg$/i.test(pathname) && isSvgType(ct);
  if (status < 200 || status >= 300 || (!svg && /text\/html|json|javascript|xml/.test(ct))) return true;
  return config.assetStrictTypes === true && (!assetTypeAllowed(pathname, ct) || assetPathTrick(pathname));
}
// v0.141 代取被挡下时记一行上游状态：此前访客端只看到一律的 403 "asset allowlist"，上游到底是 404 还是 403、
// 响应类型对不对，网关日志里无从查（排查 Vue 中文站图片裂开时，是抓访客端请求才发现地址被改坏成了 /m/…/https://…）。
// 日志只带主机名与路径末 48 个字符（不带查询串）；同一“状态 + 路径尾”只记第一次与之后每 50 次，防止刷屏
const assetBlockLog = new Map();
function noteAssetBlocked(u, ct, status) {
  try {
    const pn = String(u.pathname || '');
    const key = status + ' ' + pn.slice(-40);
    const n = (assetBlockLog.get(key) || 0) + 1;
    if (assetBlockLog.size > 400) assetBlockLog.clear();
    assetBlockLog.set(key, n);
    if (n === 1 || n % 50 === 0) logger.log('[masset] blocked upstream=' + status + ' ' + u.host + ' …' + pn.slice(-48) + ' type=' + String(ct || '-').slice(0, 32) + (n > 1 ? ' ×' + n : ''));
  } catch (e) {}
}
// 资产与会话绑定（config.assetSessions）时地址对所有访客都一样，只让访客自己的浏览器缓存，不进共享缓存
const ASSET_CACHE_CONTROL = config.assetSessions ? 'private, max-age=300' : 'public, max-age=300';
// v0.25 跨源 iframe 同源化：会话作用域资产代理。secret 为每会话随机值（同 obf
// 字体路由的安全模型），注册表只收该会话源站页面实际嵌入过的源——防开放代理/
// SSRF；扩展名与响应类型限制与 /m 一致
const xframeOrigins = new Map(); // secret -> Set(origin)
function proxyXframeAsset(req, res) {
  let rest = req.url.slice(5); // 去 /m/x/
  const mo = rest.match(/^([0-9a-f]{8,64})\/([A-Za-z0-9_-]+)(\/[^\s?#]*)(\?[^\s#]*)?$/);
  if (!mo) { res.writeHead(403); res.end('xframe route'); return; }
  const allowed = xframeOrigins.get(mo[1]);
  let org = '';
  try { org = Buffer.from(mo[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch (e) {}
  if (!allowed || !org || !allowed.has(org)) { res.writeHead(403); res.end('xframe origin'); return; }
  let base;
  try { base = new URL(org + '/'); } catch (e) { res.writeHead(403); res.end('xframe origin'); return; }
  const u = assetUrl(mo[3] + (mo[4] || ''), base);
  if (!u) { res.writeHead(403); res.end('asset allowlist'); return; }
  const upstream = originGet(u, { headers: { 'user-agent': 'rbi-mirror-asset', accept: req.headers.accept || '*/*' } }, (up) => {
    const ct = (up.headers['content-type'] || '').toLowerCase();
    if (assetBlocked(u.pathname, ct, up.statusCode || 502)) {
      noteAssetBlocked(u, ct, up.statusCode || 502);
      up.resume();
      res.writeHead(403); res.end('asset allowlist');
      return;
    }
    res.writeHead(up.statusCode || 502, {
      'content-type': up.headers['content-type'] || 'application/octet-stream',
      'cache-control': ASSET_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
      ...svgHeaders(ct),
    });
    up.on('error', () => res.destroy());
    up.pipe(res);
  });
  if (!upstream) { res.writeHead(403); res.end('asset allowlist'); return; }
  trackRequest(upstream);
  upstream.setTimeout(12000, () => upstream.destroy(new Error('asset timeout')));
  upstream.on('error', () => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502); res.end('bad gateway');
  });
}
function proxyAsset(req, res) {
  // 白名单：只代理表现层静态资源（CSS url() 引用的图片/字体等）。
  // 不加白名单时 GET /m/ 可直接拉到源站整页明文（含页面内密钥）——击穿"数据不出站"
  let rest = req.url.slice(2);
  let base = ORIGIN_BASE;
  const mo = rest.match(/^\/o\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (mo) {
    let org = null;
    try { org = new URL(Buffer.from(mo[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch (e) {}
    if (!org || !/^https?:$/.test(org.protocol) || !proxyOriginAllowed(org)) { res.writeHead(403); res.end('asset origin'); return; }
    base = new URL(org.origin + '/');
    rest = mo[2] || '/';
  }
  // v0.137 资产会话（config.assetSessions）：请求带的 dm_asset cookie 必须登记着活跃会话，且会话属于这个源站
  if (config.assetSessions) {
    const origins = assetKeys.get(assetKeyOf(req));
    if (!origins) { res.writeHead(403); res.end('asset session'); return; }
    if (!origins.has(base.origin)) { res.writeHead(403); res.end('asset origin'); return; }
  }
  const u = assetUrl(rest, base);
  if (!u) { res.writeHead(403); res.end('asset allowlist'); return; }
  // v0.76 修复：assetUrl 返回 URL 对象，而缓存 Map 按引用匹配——跨请求的新
  // 对象永不命中，/m 路由的共享缓存自 v0.32 起实际零命中（历史 warm 断言的
  // hit 全部来自会话浏览器拦截路径）。规范化为字符串键后首次真正生效。
  const uKey = String(u);
  // v0.76：css 经代理改写（选择子映射/绝对URL）后与源站原始字节不同——必须
  // 与会话浏览器拦截路径（原始键）隔离存取，否则源站页面吃到 .xy-body 改写
  // 版 css 即中毒（Vikunja 建项点击全错实测）
  const cacheKey = /\.css(?:$|\?)/i.test(uKey) ? ('css-rw:' + uKey) : uKey;
  // v0.32 镜像复用：/m/ 表现层资产跨访客共享缓存——命中免回源
  if (originAssetCache) {
    const hit = originAssetCache.get(cacheKey);
    if (hit) {
      try { logger.log('[cache ] m-hit', new URL(u).pathname.slice(0, 70)); } catch (e) {}
      res.writeHead(hit.status, {
        'content-type': hit.headers['content-type'] || 'application/octet-stream',
        'cache-control': ASSET_CACHE_CONTROL,
        'x-content-type-options': 'nosniff',
        ...svgHeaders(hit.headers['content-type']),
      });
      res.end(hit.body);
      return;
    }
  }
  const upstream = originGet(u, { headers: { 'user-agent': 'rbi-mirror-asset', accept: req.headers.accept || '*/*' } }, (up) => {
    const ct = (up.headers['content-type'] || '').toLowerCase();
    if (assetBlocked(u.pathname, ct, up.statusCode || 502)) {
      noteAssetBlocked(u, ct, up.statusCode || 502);
      up.resume();
      res.writeHead(403); res.end('asset allowlist');
      return;
    }
    if (originAssetCache) {
      // 缓冲回填（/m/ 本就限图片/字体小资产）：入库由 put 的保守规则裁决
      // 大小上限对齐 fetchOriginAsset 的 maxEntryBytes——超限即断上游并 502,
      // 防"全量缓冲后再校验"的内存 DoS（实测 200MB 上游 → 网关 RSS +482MB）
      const chunks = [];
      let total = 0, over = false;
      up.on('data', (c) => {
        total += c.length;
        if (total > originAssetCache.maxEntryBytes) {
          over = true;
          try { up.destroy(); } catch (e) {}
          if (!res.headersSent) { try { res.writeHead(502, { 'content-type': 'text/plain' }); } catch (e2) {} try { res.end('asset too large'); } catch (e3) {} } else { try { res.destroy(); } catch (e4) {} }
        } else chunks.push(c);
      });
      up.on('end', () => {
        // 语义合并:v0.76 css 改写入库 + 超限 502(over 在 data handler 置位, 超限
        // 资产不进改写/不入库, 断流即回 502——两修复语义正交相加)
        if (over) {
          if (!res.headersSent) { try { res.writeHead(502, { 'content-type': 'text/plain' }); } catch (e) {} }
          try { res.end('asset too large'); } catch (e2) {}
          return;
        }
        let body = Buffer.concat(chunks);
        // v0.76：css 响应改写后再入库/下发（缓存里存改写后形态，命中零成本）
        if (/^text\/css/.test(ct)) { try { body = Buffer.from(cssProxyRewrite(body.toString('utf8'))); } catch (e) {} }
        originAssetCache.put(cacheKey, { status: up.statusCode || 200, headers: up.headers, body });
        if (!res.headersSent) {
          res.writeHead(up.statusCode || 200, {
            'content-type': up.headers['content-type'] || 'application/octet-stream',
            'cache-control': ASSET_CACHE_CONTROL,
            'x-content-type-options': 'nosniff',
            ...svgHeaders(ct),
          });
        }
        res.end(body);
      });
      up.on('error', () => res.destroy());
      return;
    }
    if (/^text\/css/.test(ct)) {
      // v0.76：无缓存部署下 css 同样要过改写（缓冲后整段转换）
      const chunks2 = [];
      up.on('data', (c) => chunks2.push(c));
      up.on('end', () => {
        let b2 = Buffer.concat(chunks2);
        try { b2 = Buffer.from(cssProxyRewrite(b2.toString('utf8'))); } catch (e) {}
        // v0.137 这条无缓存路径原先不写响应头：没有 content-type 的样式表会被浏览器按 MIME 检查拒掉。头与缓存路径一致
        if (!res.headersSent) {
          res.writeHead(up.statusCode || 200, {
            'content-type': up.headers['content-type'] || 'text/css',
            'cache-control': ASSET_CACHE_CONTROL,
            'x-content-type-options': 'nosniff',
          });
        }
        res.end(b2);
      });
      up.on('error', () => res.destroy());
      return;
    }
    res.writeHead(up.statusCode || 502, {
      'content-type': up.headers['content-type'] || 'application/octet-stream',
      'cache-control': ASSET_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
      ...svgHeaders(ct),
    });
    up.on('error', () => res.destroy());
    up.pipe(res);
  });
  if (!upstream) { res.writeHead(403); res.end('asset allowlist'); return; }
  trackRequest(upstream);
  upstream.setTimeout(12000, () => upstream.destroy(new Error('asset timeout')));
  upstream.on('error', () => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502); res.end('bad gateway');
  });
}

// ---------- 防抓取编码层：字体混淆（会话种子池轮换） ----------
// 原理：镜像文本以 PUA 码点（0xF0000+，随会话种子置换）下发；混淆字体的 cmap 把
// PUA 码点双映射回原字形（原码点保留）——渲染与原生逐位一致（CFF 轮廓原样），
// 但 DOM 文本/复制/爬虫拿到的是乱码。ASCII/西文不混淆（等宽代码块、数字原样），
// 域=CJK 标点(3000-303F)+基本区(4E00-9FFF)+全角(FF00-FFEF)。
// 字体由 tools/build_obf_font.py 在构建期烘焙（种子池 assets/obf/），会话创建即生效
// （零预热）；种子池可扩容，动态按会话构建走同脚本（python3-fonttools）。
const XY_A_ROUTE = process.env.XY_A_ROUTE === '1';
const OBF_ON = config.obfuscate;
// v0.76 样式表直通：默认关闭（opt-in XY_CSS_PASSTHROUGH=1）。v0.84 结案：当年
// "路由切换后补丁 id miss" 真相是直通字节漏做字体栈对齐 → 保真锚点持续失配
// → 观测模式重同步循环反复重建镜像（重建窗口补丁 miss 只是表象）——
// cssProxyRewrite 已补 FONT_ALIGN 同款归一，Vikunja 直通回归转绿
const CSS_PASS = process.env.XY_CSS_PASSTHROUGH === '1' && !OBF_ON;
// v0.178 收 DOM 模式：页面发出的数据请求类型。这些请求不发给源站，交给宿主答复（见请求拦截里的 bridgeAnswer）
const COLLECT_DATA_TYPES = new Set(['xhr', 'fetch', 'eventsource', 'websocket']);
const COLLECT_BODY_MAX = 1024 * 1024; // 交给宿主的请求体上限（字符）：超出的不转，页面收到 413
// 宿主答复里不给页面的响应头：编码与长度对不上（宿主给的是解开的正文），Cookie 不进浏览器（浏览器里不放真凭证）
const COLLECT_SKIP_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'set-cookie']);
const OBF_POOL_DIR = path.join(__dirname, 'assets', 'obf');
const OBF_FAMILIES = ['PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans SC', 'Source Han Sans SC'];
const obfPool = [];
try {
  for (const f of fs.readdirSync(OBF_POOL_DIR).filter(x => /^reg-s\d+\.json$/.test(x)).sort()) {
    const seed = f.match(/s(\d+)\./)[1];
    const permRaw = JSON.parse(fs.readFileSync(path.join(OBF_POOL_DIR, f), 'utf8'));
    const plain = {};
    for (const k of Object.keys(permRaw)) plain[parseInt(k, 16)] = parseInt(permRaw[k], 16);
    obfPool.push({ seed, plain, permJson: path.join(OBF_POOL_DIR, f), reg: path.join(OBF_POOL_DIR, f.replace('.json', '.woff2')), bold: path.join(OBF_POOL_DIR, 'bold-s' + seed + '.woff2') });
  }
  logger.log(`[obf   ] pool: ${obfPool.length} seeds ${OBF_ON ? 'ON' : 'OFF'}${obfPool.length ? '' : '（assets/obf 缺失）'}`);
} catch (e) {
  // v0.157 目录不存在（网关镜像里没有字体池）与空目录是同一回事：按 0 个种子记一行，不再写成“读不到”的告警
  logger.log(`[obf   ] pool: 0 seeds（没有 assets/obf：${e.code || e.message}）`);
}
let obfRR = 0;
const obfSessions = new Map();   // sid -> pool entry（含 .siteFonts 网站字体孪生）
const obfFontCache = new Map();  // 文件路径 -> Buffer（LRU≤8，~3-8MB/项）
const obfTwinCache = new Map();  // url|seed -> Buffer（网站字体 PUA 孪生，LRU≤12）
// 下载源站字体文件（同源静态资源，服务端代取）
function obfFetchFont(url, timeoutMs = 12000) {
  return new Promise((resolve) => {
    try {
      // 多源会话的网站字体可能跨协议（ORIGIN_URL 与 x-rbi-origin 源不同）
      const raw = originGet(url, { timeout: timeoutMs }, (r) => {
        if ((r.statusCode || 0) >= 400) { r.resume(); resolve(null); return; }
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve(Buffer.concat(chunks)));
        r.on('error', () => resolve(null));
      });
      if (!raw) { resolve(null); return; }
      const req = trackRequest(raw);
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch (e) { resolve(null); }
  });
}
// 网站自有字体（艺术字/品牌字/图标字）的 PUA 孪生构建：把会话置换码点追加进
// 网站字体自身的 cmap——被编码的艺术字文本由【网站原字体】渲染，逐位还原。
const { execFile } = require('child_process');

// v0.119 一个有上限的等待：到点未决就按超时拒绝。落选的那个 promise 之后的结果不再有人关心，先接一个空调用，
// 免得它之后再失败时以未处理拒绝冒泡击穿进程
const settleWithin = (promise, ms) => {
  Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);
};
const execFileP = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 20000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout || '') }));
});
async function buildObfTwin(ent, url) {
  const key = url + '|' + ent.seed;
  if (obfTwinCache.has(key)) return obfTwinCache.get(key);
  const buf = await obfFetchFont(url);
  if (!buf || buf.length < 500) return null;
  const h = crypto.createHash('sha1').update(key).digest('hex').slice(0, 12);
  const src = `/tmp/obf-twin-${h}.src`;
  const out = `/tmp/obf-twin-${h}.woff2`;
  require('fs').writeFileSync(src, buf);
  const r = await execFileP('python3', [path.join(__dirname, 'tools', 'build_obf_twins.py'), src, ent.permJson, out]);
  if (!r.ok || !fs.existsSync(out)) { logger.log('[obf   ] twin build fail:', url.slice(-40), r.stdout.slice(0, 80)); return null; }
  const outBuf = fs.readFileSync(out);
  if (obfTwinCache.size >= 12) obfTwinCache.delete(obfTwinCache.keys().next().value);
  obfTwinCache.set(key, outBuf);
  return outBuf;
}
// 通用兜底字体族（页面 CSS 提取不到时的保险；PUA 专用面只接 U+F0000-10FFFF，
// 对未编码字符零影响——任何站点的明文字符一律走访客本机字体，与原生一致）
const OBF_FAMS_DEFAULT = [
  'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Microsoft YaHei UI', '微软雅黑', '微软雅黑 UI',
  'Noto Sans SC', 'Noto Sans CJK SC', 'Source Han Sans SC', 'Source Han Sans CN', '思源黑体',
  'Segoe UI', 'Helvetica Neue', 'Arial', 'SimHei', 'SimSun', '黑体', '宋体',
  'WenQuanYi Micro Hei', 'Droid Sans Fallback',
];
const OBF_FAM_SKIP = new Set(['inherit', 'initial', 'unset', 'revert', 'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'ui-serif', 'ui-monospace', 'ui-rounded', '-apple-system', 'BlinkMacSystemFont', 'math', 'emoji', 'fangsong', 'STKaiti', 'STSong']);
function nextObfSession() {
  if (!OBF_ON || !obfPool.length) return null;
  const sid = crypto.randomUUID().slice(0, 8);
  const ent = obfPool[obfRR++ % obfPool.length];
  obfSessions.set(sid, ent);
  return { sid, plain: ent.plain };
}
// 从页面 CSS 提取全部 font-family 族名（通用引擎：不写死站点字体栈）
function obfFamiliesFromCss(css) {
  const found = new Set(OBF_FAMS_DEFAULT);
  const re = /font-family\s*:\s*([^;}]+)/g;
  let m;
  while ((m = re.exec(css || ''))) {
    for (const raw of m[1].split(',')) {
      const f = raw.trim().replace(/^['"]|['"]$/g, '').trim();
      if (f && f.length <= 48 && !OBF_FAM_SKIP.has(f.toLowerCase()) && !f.startsWith('var(')) found.add(f);
    }
    if (found.size > 90) break;
  }
  return [...found].slice(0, 90);
}
// PUA 专用 @font-face：unicode-range 只接 U+F0000-10FFFF——混淆字体仅渲染被编码的
// 码点，页面其余字符（英文/数字/标点/未编码 CJK）全部走访客本机字体 → 与原生一致。
function obfFacesCss(sid, fams) {
  return fams.map(f =>
    '@font-face{font-family:"' + f + '";src:url(/m/obf/' + sid + '/reg.woff2) format("woff2");font-weight:400;font-display:block;unicode-range:U+F0000-10FFFF}'
    + '@font-face{font-family:"' + f + '";src:url(/m/obf/' + sid + '/bold.woff2) format("woff2");font-weight:700;font-display:block;unicode-range:U+F0000-10FFFF}').join('');
}

function handleRequest(req, res) {
  if (closed) { res.writeHead(503); res.end('mirror closed'); return; }
  if (req.url && req.url.startsWith('/m/obf/')) {
    // 会话混淆字体（池内种子轮换；URL 含会话 id，跨会话不可互换）。
    // site-<i> = 网站自有字体的 PUA 孪生（艺术字逐位还原）
    const mSite = String(req.url).match(/^\/m\/obf\/([0-9a-z-]{4,40})\/site-(\d+)\.woff2$/);
    if (mSite) {
      const ent = obfSessions.get(mSite[1]);
      const sf = ent && ent.siteFonts && ent.siteFonts[+mSite[2]];
      if (!sf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'private, max-age=3600' });
      res.end(sf.buf);
      return;
    }
    const m2 = String(req.url).match(/^\/m\/obf\/([0-9a-z-]{4,40})\/(reg|bold)\.woff2$/);
    const ent = m2 && obfSessions.get(m2[1]);
    if (!ent) { res.writeHead(404); res.end(); return; }
    let buf = obfFontCache.get(m2[2] === 'bold' ? ent.bold : ent.reg);
    if (!buf) {
      try { buf = fs.readFileSync(m2[2] === 'bold' ? ent.bold : ent.reg); }
      catch (e) { res.writeHead(404); res.end(); return; }
      if (obfFontCache.size >= 8) obfFontCache.delete(obfFontCache.keys().next().value);
      obfFontCache.set(m2[2] === 'bold' ? ent.bold : ent.reg, buf);
    }
    res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'public, max-age=86400, immutable' });
    res.end(buf);
    return;
  }
  // v0.21 RUM 尾包：pagehide 时 sendBeacon('/rum')（text/plain，同源免预检）。
  // 只落日志聚合，不解析内容、无跨源暴露
  if (req.method === 'POST' && String(req.url).split('?')[0] === '/rum') {
    // v0.40 F6：rum 信标只收同源（浏览器必带 Origin/Referer 之一且匹配 Host；
    // 裸 curl 灌数据 403）。审计实测：无鉴权收任意数据（204）
    const host = String(req.headers.host || '').toLowerCase();
    const org = String(req.headers.origin || '');
    const ref = String(req.headers.referer || '');
    let sameOrigin = false;
    try { if (org && new URL(org).host.toLowerCase() === host) sameOrigin = true; } catch (e) {}
    try { if (!sameOrigin && ref && new URL(ref).host.toLowerCase() === host) sameOrigin = true; } catch (e) {}
    if (!sameOrigin) { res.writeHead(403, { 'cache-control': 'no-store' }); res.end(); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) { body = body.slice(0, 8192); req.destroy(); } });
    req.on('end', () => {
      // 单行化: 防 CRLF 日志注入(审计完整性)
      try { logger.log('[rum-beacon] ' + body.replace(/\r?\n/g, '\\n')); } catch (e) {}
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
    });
    return;
  }
  // v0.35 一键接入管理端点：POST /api/sites {"origin":"http://x"} 即时接入（热页
  // 预热/资产缓存/底色注入按源联动）；SITE_API_TOKEN 可选防护
  // v0.36 WAF 加固：镜像禁用爬虫索引（robots 全禁）
  if (pathname_api(req) === '/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('User-agent: *\nDisallow: /\n');
    return;
  }
  if (pathname_api(req) === '/api/sites') {
    // v0.42 默认禁用：一键接入是运维动作不是公开能力——未配置 SITE_API_TOKEN
    // 时整体 403（扫描实测：无鉴权可注册任意源+泄露内网源站拓扑）
    const wantToken = process.env.SITE_API_TOKEN || '';
    if (!wantToken) {
      res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'site api disabled (set SITE_API_TOKEN)' }));
      return;
    }
    if (wantToken && req.headers['x-site-token'] !== wantToken) { res.writeHead(403); res.end('token'); return; }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const key = addDynamicOrigin(String(parsed.origin || ''));
          if (!key) { res.writeHead(400); res.end('bad origin'); return; }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, origin: key, warm: !!warmPages }));
          logger.log('[sites ] registered', key);
        } catch (e) { res.writeHead(400); res.end('bad json'); }
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ origins: [...liveAllowed()] }));
    return;
  }
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); } // 网关壳无图标：204 消掉访客控制台每页一条的 404
  if (req.url && req.url.startsWith('/m/x/')) return proxyXframeAsset(req, res);
  // v0.44 P4：资产代理不转发 API 文档路径
  if (req.url && req.url.startsWith('/m/')) {
    try {
      const mp = decodeURIComponent(req.url.split('?')[0]).toLowerCase();
      if (/(?:^|[\\/])(?:openapi|swagger)\.(?:json|yaml)$/i.test(mp) || mp.includes('/docs') || mp.includes('/redoc') || mp.includes('/swagger')) {
        res.writeHead(403, { 'cache-control': 'no-store' }); res.end(); return;
      }
    } catch (e) {}
    return proxyAsset(req, res);
  }
  // v0.84 A-route：CanvasKit 由引擎同源伺服（CSP script-src 'self' 放行）
  if (req.url === '/f/ck.js' || req.url === '/f/ck.wasm') {
    sendFile(req, res, path.join('/app/dl-a', req.url.endsWith('.js') ? 'canvaskit.js' : 'canvaskit.wasm'),
      req.url.endsWith('.js') ? 'application/javascript' : 'application/wasm', 'public, max-age=86400, immutable');
    return;
  }
  if (req.url === '/f/noto-regular' || req.url === '/f/noto-bold') {
    // 与服务端渲染同源的字体下发（WOFF2）：客户端文字度量与像素渲染一致
    // CORS：源站页面（服务端 Chrome 内）注入的 @font-face 会跨源加载这两个文件
    res.setHeader('access-control-allow-origin', '*');
    // 演进：fontconfig TTC(21MB×2) → 提取 SC 单面 OTF → 与 Regular 同覆盖子集 + WOFF2（6.1/10.2MB）
    sendFile(req, res, path.join(__dirname, 'assets', req.url.endsWith('-bold') ? 'NotoSansSC-Bold.woff2' : 'NotoSansSC-Regular.woff2'),
      'font/woff2', 'public, max-age=86400, immutable');
    return;
  }
  // v0.31 真路由：任意业务路径承载镜像客户端（/login、/dashboard/x 深链直开）。
  // 静态文件优先命中；无扩展名或 .html 且未命中的路径回落 index.html，其余资源 404 保持
  // v0.137 页面只给浏览器导航（config.strictPages）：接口调用、脚本、其他资源的请求到不了这里之后——
  // 一律按“登录已过期”回绝；是导航但不是 GET/HEAD 的 405
  if (config.strictPages) {
    if (!isNavigation(req)) return notNavigation(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return; }
  }
  const clientRoot = path.join(__dirname, 'client');
  const serveStatic = staticHandler(clientRoot);
  if (req.method !== 'GET' && req.method !== 'HEAD') return serveStatic(req, res);
  // v0.152 登录态交接：访客的浏览器来到“现在的路径?__rbi_handoff=票据”（这个请求照常经站点自己的代理回到网关）。
  // 票据有效：应答里把隔离浏览器里这时会发给目标地址的 Cookie 种到访客的浏览器上，再跳到目标地址；带本地存储时先落一个同源页面写进去。
  // 票据不对、用过或过期：跳回站点首页（回到镜像里重新来）
  if (handoffs) {
    const ticket = handoffTicketOf(req.url);
    if (ticket !== null) {
      const payload = handoffs.redeem(ticket, boundOfRequest(req));
      if (!payload || !safeDest(payload.dest)) { res.writeHead(302, { location: '/', 'cache-control': 'no-store' }); res.end(); return; }
      const secure = String(req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : '')).split(',')[0].trim().toLowerCase() === 'https';
      const cookies = (payload.cookies || []).map((c) => setCookieHeader(c, { host: visitorHostOf(req), originHost: payload.originHost, secure })).filter((h) => typeof h === 'string');
      if (payload.storage && Object.keys(payload.storage).length) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...(cookies.length ? { 'set-cookie': cookies } : {}) });
        res.end(handoffPage({ dest: payload.dest, storage: payload.storage }));
      } else {
        res.writeHead(302, { location: payload.dest, 'cache-control': 'no-store', ...(cookies.length ? { 'set-cookie': cookies } : {}) });
        res.end();
      }
      try { logger.log('[exit  ] login state handed over (' + cookies.length + ' cookie' + (cookies.length === 1 ? '' : 's') + ') → ' + payload.dest); } catch (e) {}
      return;
    }
  }
  let spaPath = '';
  try { spaPath = decodeURIComponent((req.url || '/').split('?')[0]); } catch { return serveStatic(req, res); }
  const spaExt = path.extname(spaPath);
  if (spaExt && spaExt !== '.html') return serveStatic(req, res);
  const spaFile = path.join(clientRoot, path.normalize(spaPath === '/' ? '/index.html' : spaPath).replace(/^([/\\])+/, ''));
  if (!spaFile.startsWith(clientRoot)) return serveStatic(req, res);
  // v0.32.2 消白闪：入口 HTML 注入源站底色——HTML 首绘即源站色，白窗归零
  if (spaPath === '/' || spaPath === '/index.html') return serveClientHtml(req, res);
  fs.access(spaFile, (err) => {
    if (!err) return serveStatic(req, res);
    serveClientHtml(req, res);
  });
}
// permessage-deflate：JSON 快照/补丁文本高度重复，deflate 通常 5-10× 缩减
// （阈值 512B，小帧不压省 CPU）；浏览器 WS 客户端普遍支持，握手透明协商
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: { threshold: 512 } });
const identities = new WeakMap();
// v0.44 P3：location 消息只带 path+query——源站 IP/主机名不下发给访客
//（审计实测：内网拓扑通过地址栏泄漏）
// v0.138：withHash 时把 # 后面也带上（# 里没有源站主机信息）。此前锚点导航地址栏不变、后退不回上一节、
// 带 # 的深链进不到对应位置、哈希路由的单页应用刷新后丢路由——与访客直连不一致
function mirrorSafeUrl(fullUrl, withHash) {
  try {
    const u = new URL(fullUrl);
    return u.pathname + (u.search || '') + (withHash ? (u.hash || '') : '');
  } catch (e) { return String(fullUrl).slice(0, 200); }
}
// v0.138 访客地址栏路径（可带 # 锚点）套到源站地址上：# 之前是 path?query，# 之后原样带过去
function applyVisitorPath(u, hp) {
  const hi = hp.indexOf('#');
  const pq = hi >= 0 ? hp.slice(0, hi) : hp;
  u.pathname = pq.split('?')[0] || '/';
  u.search = pq.includes('?') ? '?' + pq.slice(pq.indexOf('?') + 1) : '';
  u.hash = hi >= 0 ? hp.slice(hi) : '';
}

// v0.151 访客一进来的地址是不是“该由访客自己的浏览器打开”的路径（config.exitPaths，见 runSession 里的 leaveMirror）。
// 是就返回要去的地址（只带路径），否则 null。形态要求与深链相同：单个 / 开头、不是协议相对地址、没有反斜杠和协议
function entryExitPath(hp, baseUrl) {
  if (!EXIT_PATHS.length) return null;
  hp = String(hp || '');
  if (!hp || hp === '/' || !hp.startsWith('/') || hp.startsWith('//') || hp.includes('\\') || hp.includes('://')) return null;
  try { const u = new URL(baseUrl); applyVisitorPath(u, hp); return pathListed(u.pathname, EXIT_PATHS) ? mirrorSafeUrl(u.href, true) : null; } catch (e) { return null; }
}

function handleUpgrade(req, socket, head) {
  if (closed) { socket.destroy(); return; }
  let pathname = '';
  try { pathname = new URL(req.url, 'http://x').pathname; }
  catch { socket.destroy(); return; }
  if (pathname !== '/ws') { socket.destroy(); return; }
  // v0.40 F1：WS 升级鉴权（配置 sessionAuthToken 时强制）——x-rbi-gateway-token
  // 头（可信代理注入）/ Authorization Bearer / cookie rbi_auth / ?tok= 任一匹配。
  // 审计实测：无凭证裸连即得会话+完整快照+交互能力，maxSessions 还可被占满 DoS
  if (config.sessionAuthToken) {
    const want = config.sessionAuthToken;
    let ok = false;
    const h = req.headers;
    if (h['x-rbi-gateway-token'] === want) ok = true;
    else {
      const auth = h.authorization || '';
      if (/^Bearer\s+/i.test(auth) && auth.replace(/^Bearer\s+/i, '').trim() === want) ok = true;
      else {
        try {
          const cookies = String(h.cookie || '');
          const m = /(?:^|;\s*)rbi_auth=([^;]+)/.exec(cookies);
          if (m && decodeURIComponent(m[1]) === want) ok = true;
        } catch (e) {}
        if (!ok) {
          try { const q = new URL(req.url, 'http://x'); if (q.searchParams.get('tok') === want) ok = true; } catch (e) {}
        }
      }
    }
    if (!ok) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
  }
  // v0.40 F1-DoS：每源 IP 新建会话限流（滑窗分钟；resume 的既有会话不占预算）
  // 全局兜底独立于 per-IP 开关：per-IP=0（不限）时 global 仍须生效——两者在
  // options 注释中各自声明语义（"0=不限制"/"0=关"），嵌套会让全局被连坐关闭
  if (config.sessionRatePerMin > 0 || config.sessionGlobalRatePerMin > 0) {
    const ip = (req.socket && req.socket.remoteAddress) || '?';
    const now = Date.now();
    let ring = wsRateLimiter.get(ip);
    if (!ring) { ring = []; wsRateLimiter.set(ip, ring); }
    while (ring.length && now - ring[0] > 60000) ring.shift();
    if (config.sessionRatePerMin > 0 && ring.length >= config.sessionRatePerMin) {
      try { logger.log('[ws    ] rate-limited (per-ip)', ip); } catch (e) {}
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    // v0.42 全局兜底：DD proxy 多副本（4×endpoint）轮询转发时源 IP 被分摊，
    // per-IP 阈值永不触发（扫描实测 100 连/4.2s 全 101）。全局滑窗不看来源，
    // 单网关总新建速率封顶（默认 240/min=正常峰值 4 倍余量）
    if (config.sessionGlobalRatePerMin > 0) {
      const gring = wsRateLimiter.get('__global__');
      if (gring) {
        while (gring.length && now - gring[0] > 60000) gring.shift();
        if (gring.length >= config.sessionGlobalRatePerMin) {
          try { logger.log('[ws    ] rate-limited (global)', gring.length); } catch (e) {}
          socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        gring.push(now);
      } else wsRateLimiter.set('__global__', [now]);
    }
    ring.push(now);
    if (wsRateLimiter.size > 4096) { // 有界：清最旧条目防内存膨胀
      let k0 = wsRateLimiter.keys().next().value;
      // __global__ 是全局限流唯一计数载体（建于首个连接，插入序最旧之列）：
      // 驱逐它 = 全局窗口静默清零，窗口内全局限流形同虚设——跳过并驱逐下一个
      if (k0 === '__global__') k0 = [...wsRateLimiter.keys()][1];
      wsRateLimiter.delete(k0);
    }
  }
  if (config.getSessionIdentity) {
    try {
      const identity = config.getSessionIdentity(req);
      if (identity && typeof identity.then === 'function') {
        Promise.resolve(identity).catch(() => {});
        throw new TypeError('getSessionIdentity must be synchronous');
      }
      if (typeof identity !== 'string' || !identity.trim()) throw new TypeError('missing session identity');
      identities.set(req, identity);
    } catch {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
  }
  try { req.rbiOrigin = pickOrigin(req); }
  catch { try { logger.log('[ws    ] x-rbi-origin not allowed:', String(req.headers['x-rbi-origin']).slice(0, 60)); } catch (e) {} socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
  // v0.38.1 WAF 防线：浏览器跨站 WS 劫持（CSRF/ws-cross-origin）——直连时
  // Origin 头必须等于本服务源（浏览器不可伪造 Origin）。经 ingress 代理的
  // 合法流量（带可信 x-rbi-origin 标记）跳过：代理链下浏览器 Origin(:81)与
  // 引擎 Host(内网)天然不同。无 Origin 的非浏览器客户端属网络层暴露面：
  // 引擎端口只应部署在 ingress 之后的内网
  const wsOrigin = req.headers.origin;
  if (wsOrigin && req.headers['x-rbi-origin'] && config.mirrorPublicOrigins.length) {
    // v0.40 F3：可信代理路径下的浏览器 Origin 校验——公共镜像源清单（访客真实
    // 访问的源，如 http://gw:81）。此前代理注入 x-rbi-origin 会连 Origin 一起
    // 放行（CSWSH 面：加鉴权后任何站可打跨站 WS）。清单空=维持旧行为
    let okP = false;
    try { okP = config.mirrorPublicOrigins.includes(new URL(wsOrigin).origin); } catch (e) {}
    if (!okP) { try { logger.log('[ws    ] origin not in public mirror origins:', String(wsOrigin).slice(0, 60)); } catch (e) {} socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
  }
  if (wsOrigin && !req.headers['x-rbi-origin']) {
    const host = req.headers.host;
    let ok = false;
    try { ok = host && new URL(wsOrigin).host === String(host).toLowerCase(); } catch (e) {}
    if (!ok) {
      // 引擎直挂（无 ingress）且站点与网关同部署时，浏览器 Origin 可能是配置
      // 源站之一——合法源站集合放行（攻击者域不在集合内，CSRF 防线不变）
      try { const o = new URL(wsOrigin).origin; ok = ORIGIN_ALLOWED.has(o) || dynamicOrigins.has(o); } catch (e) {}
    }
    if (!ok) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

// ---------- 会话 ----------
const wsRateLimiter = new Map(); // v0.40 F1：每 IP 会话创建滑窗（ip→时间戳环）
// v0.88 断线宽限：默认 5 分钟（XY_GRACE_MS 可调）。60s 下内置浏览器每次
// 切面板回来都"会话过期+重登+整页重绘"——resume 机制形同虚设
// v0.107 断线后默认不按时间回收：访客没关页面（休眠、断网、切网络、标签页被浏览器回收后重开）
// 回来凭令牌仍接回原会话。保留中的会话计入 MAX_SESSIONS，满了由 claim() 先淘汰最久未连的
// v0.172 没有单独配置 graceMs / XY_GRACE_MS 时，这里的值就是 sessionGraceMs（文档一直这么写）；
// 只传 sessionGraceMs 的宿主此前设了不生效（会话表一直是 0）。要不限时得明说：graceMs: 0 / XY_GRACE_MS=0
const GRACE_MS = config.graceMs; // v0.110 改为引擎配置项（XY_GRACE_MS / 容量覆盖文件）
const sessionStore = new SessionStore({ limit: MAX_SESSIONS, graceMs: GRACE_MS });
// v0.110 同时开着的页面数上限。每个在线页面是一个 Chromium 渲染进程（业务系统实测 80~100MB/页），
// 内存有硬上限，而会话数可以远大于它。页面名额由本表统一记账：会话拿到页面时登记（最久没有
// 输入的排在前），超出上限就释放它的页面——连接与登录态保留，下一次交互透明复活。断线保留
// 的会话在 XY_RETAIN_PAGE_MS 后自动让出名额（见 armRetainEvict）
const livePages = new Map(); // session -> { lastInputAt(), canEvict(), evict() }（已获名额，含页面装配中的）
const MAX_LIVE_PAGES = Math.max(1, config.maxLivePages | 0);
// 注：Chromium 关闭页面后其渲染进程会滞留约 23 秒（Chrome 156 实测，期间内存不释放）。名额账不记这段
// 滞留，由下面的内存硬保护兜底：预算快满就排队，等滞留的进程退出
// 内存硬保护（名额的最终依据）：名额账是按"页"估的，而页面启动时的瞬态进程、被关闭页面的进程滞留
// 都会短时多占内存（压测：名额 10 时页面进程瞬时冲到 25）。放行前读一次本容器的内存用量（cgroup，
// 同步读，不打断核对与登记的原子性），再放一页的余量（PAGE_MEM_RESERVE，装配中的页面每页预占一份）必须低于预算才放行。
// 预算 = XY_MEMORY_BUDGET_MB，未设则取容器内存上限的 80%；两者都没有（无上限容器）则不设内存保护
// v0.136 读数移到 lib/cgroup-memory.js（v1 也扣可回收的文件缓存，与 v2 同口径）。宿主可用 options.readMemory
// 注入同步读数（返回字节或 null）——测试据此确定性地驱动名额闸门
const cgroupMemory = createCgroupReader();
const readCgroupMemory = () => {
  if (typeof config.readMemory === 'function') { const v = config.readMemory(); return Number.isFinite(v) ? Math.max(0, v) : null; }
  return cgroupMemory.used();
};
const readCgroupLimit = () => cgroupMemory.limit();
const MEMORY_BUDGET_BYTES = config.memoryBudgetMb > 0 ? config.memoryBudgetMb * 1048576 : Math.floor(readCgroupLimit() * 0.8);
// 一页的预计内存 = 装载瞬间的峰值（比稳定后还高）。v0.136 从 120MB 提到 250MB：测试机实测首页副本每个在线页面稳定后约 190MB
// （渲染进程 PSS），装载瞬间约 250MB；按 120MB 估计时 15 人 2 秒内到来一次放行 7 个去装配，用量顶到 1437MB（上限
// 1536MB 的 94%），按 200MB 估计时 30 人 3 秒内到来峰值 1453MB。估计偏大的代价只是放行节奏慢一点（轻页面稳定后按
// 实际用量计，稳态容量不变），偏小则可能冲过容器上限
const PAGE_MEM_RESERVE = 250 * 1048576;
// v0.147 不绘制（v0.144）之后 dom 模式的页面不再解码图片、不占瓦片，装载瞬间也没有高出稳定时的峰值：测试机实测（4GiB / 4 核，
// 公司 www）24 个页面同时装配，内存峰值折合每页约 85MB，稳定后约 75MB。预占仍按 250MB 时，闸门把同时装配的页面数压到开局
// 10 个出头（已有 10 个页面时 7 个、24 个时 3 个）：24 个访客同时到来要分三四波放行，排在后面的排队 15 秒被回绝再重试，
// 首帧最慢 44 秒；不限流时同一批最慢 7.7 秒、峰值 2203MB（预算 3277MB）、没有回绝。所以预占按模式算：dom 模式页面（不绘制）
// 160MB（实测的 2 倍多），frame / dl 模式照旧绘制，仍是 250MB。XY_PAGE_MEM_RESERVE_MB（或容量覆盖文件里的同名键）给了值则
// 两种都用它（设 250 即 v0.146 的放行节奏；单个页面远大于 160MB 的重站点调高）
const PAGE_MEM_RESERVE_MB = config.pageMemReserveMb > 0 ? config.pageMemReserveMb : 0;
const reserveMb = (fallback) => (PAGE_MEM_RESERVE_MB > 0 ? PAGE_MEM_RESERVE_MB : fallback) * 1048576;
const PAGE_MEM_RESERVE_PAINTED = reserveMb(250);
const PAGE_MEM_RESERVE_DOM = NO_PAINT ? reserveMb(160) : PAGE_MEM_RESERVE_PAINTED;
// v0.136 装配中的页面按"一页的预计内存"预占预算。放行那一刻页面还没开始分配内存（装配要 2~9 秒），同一拍排队的
// 会话全部通过内存检查、一起装配，峰值就冲过容器上限——测试机实测（1536MB 上限）：10 人 2 秒内到来峰值 1470MB，
// 名额放开后来 20 人即超限，cgroup OOM 会杀掉浏览器进程，所有在线会话一起断。装配完成（首帧已发）并稳定
// PAGE_SETTLE_MS 后解除预占，此后按 cgroup 里的实际用量计；迟迟不就绪的页面最多预占 PAGE_PROVISIONAL_MAX_MS。
// 预占只放慢放行节奏，不改变稳态容量：稳定下来的页面按实际用量计，仍是"预算−一页余量"能装下多少页
const PAGE_SETTLE_MS = 8000;
// v0.147 不绘制的 dom 页面首帧发出时内存就已到位（测试机各轮峰值与收尾时持平），装配完成 5 秒即解除预占；绘制的页面仍稳定 8 秒
const DOM_PAGE_SETTLE_MS = NO_PAINT ? 5000 : PAGE_SETTLE_MS;
// v0.148 首帧之后的预占额：不绘制的 dom 页面首帧一到，它的内存就已经计入容器用量，稳定期里再留整份预占就是重复计算——一批
// 同时到来的访客里，第二批要等第一批的稳定期（5 秒）过了才放行。实测（4GiB / 4 核，公司 www，24 个同时到来）：第一批 18 个，
// 第二批 6 个在第一批首帧后约 5 秒才进来，首帧落在第 10–17 秒。现在稳定期里只留半个预占当增长余量（实测访客滚动之后每页
// 还会涨 40 多 MB）；绘制的页面（frame / dl，或 noPaint=off 的 dom）首帧之后还在解码图片，稳定期里仍按整份算
const DOM_PAGE_RESERVE_SETTLING = NO_PAINT ? PAGE_MEM_RESERVE_DOM / 2 : PAGE_MEM_RESERVE_DOM;
// v0.151 不绘制的 dom 页面、当前文档 load 之后再过 DOM_LOAD_GRACE_MS：稳定期里的预占减到四分之一（5 秒满了才全免，见 reserveNow）。
// 半个预占是给首帧之后还在装载的子资源留的；load 之后同步装载的都到齐了，剩下的增长余量（访客一上来就滚动时每页还会涨
// 40 多 MB）留四分之一够用。实测（4GiB / 4 核，公司 www，24 个访客同时分叉）：第一批 18 个页面都已装载、各占约 92MB，
// 却还各留 80MB——实际用量加预占 3343MB 超过预算 3277MB，晚来的 6 个要等第一批的 5 秒稳定期逐个过完才放得下
const DOM_PAGE_RESERVE_LOADED = NO_PAINT ? PAGE_MEM_RESERVE_DOM / 4 : PAGE_MEM_RESERVE_DOM;
const DOM_LOAD_GRACE_MS = 1000;
const PAGE_PROVISIONAL_MAX_MS = 60000;
// v0.149 内存不够时让在线的页面让位。此前只有“页面数到了上限”才淘汰最久没有输入的页面；名额没满、内存不够时，新来的
//（或页面已让出、要恢复的）在线会话只能一直排队到超时被回绝——内存里同时放得下的页面数就是连接数的硬上限。现在闸门里排队的
// 在线会话等正在装配 / 稳定期里的页面把预占让出来（最多 PAGE_YIELD_WAIT_MS）之后还是放不下，就让“至少 PAGE_IDLE_YIELD_MS 没有
// 输入”的在线页面里最久没输入的那个让位：连接与登录态保留，访客下次操作时透明复活、回到原来的位置（见 yieldIdlestPage）。
// 会话上限因此可以高于内存里同时放得下的页面数；同时活跃（这段时间里有过输入）的页面数仍受内存限制。
// XY_PAGE_IDLE_YIELD_MS（或容量覆盖文件里的同名键）；0 = 不让位
const PAGE_IDLE_YIELD_MS = config.pageIdleYieldMs > 0 ? config.pageIdleYieldMs : 0;
const PAGE_YIELD_WAIT_MS = 2000;
const PAGE_YIELD_GAP_MS = 500; // 两次让位之间至少隔这么久：等关掉的页面的内存从读数里回落
const POOL_HOST_YIELD_MS = 1000; // v0.151 取实例池要等这么久还没有现成空位：收掉没人看的共用页（它的上下文让出来，见 acquirePooled）
if (PAGE_IDLE_YIELD_MS > 0) { try { logger.log('[capacity] page idle yield: after ' + Math.round(PAGE_IDLE_YIELD_MS / 1000) + 's without input'); } catch (e) {} }
const provisionalPages = () => {
  let n = 0;
  for (const rec of livePages.values()) { try { if (rec.isProvisional()) n++; } catch (e) {} }
  return n;
};
const memoryUsedBytes = () => (MEMORY_BUDGET_BYTES > 0 ? readCgroupMemory() : null);
// memoryTight：不含预占，内存真的不够再放一页（热页让位、日志用这个口径——不能因为有几个页面正在装配就去杀热页）
const memoryTight = () => { const used = memoryUsedBytes(); return used !== null && used + PAGE_MEM_RESERVE > MEMORY_BUDGET_BYTES; };
// v0.147 预占按模式算：要放行的这一页按它自己的模式，装配中的各页按各自的模式；没带预占的登记项（预热热页的 canWarm）按绘制的算
const reserveOf = (rec) => {
  try { const v = rec.memReserve(); if (Number.isFinite(v) && v > 0) return v; } catch (e) {}
  return PAGE_MEM_RESERVE_PAINTED;
};
const provisionalReserve = () => {
  let sum = 0;
  for (const rec of livePages.values()) {
    try {
      // v0.148 登记项自己说此刻还预占多少（首帧之后可能只剩半个）；没这个方法的登记项按老口径：装配中就算整份
      const v = typeof rec.reserveNow === 'function' ? rec.reserveNow() : null;
      if (Number.isFinite(v) && v >= 0) sum += v;
      else if (rec.isProvisional()) sum += reserveOf(rec);
    } catch (e) { sum += PAGE_MEM_RESERVE_PAINTED; }
  }
  return sum;
};
const memoryHeadroom = (rec) => {
  const used = memoryUsedBytes();
  return used === null || used + reserveOf(rec) + provisionalReserve() <= MEMORY_BUDGET_BYTES;
};
// v0.149 不计正在装配 / 稳定期里的页面的预占，内存也不够放这一页：是真的放不下，得让别的页面让位。只是被预占挡住时
// 等那些页面稳定即可，不让任何页面让位
const memoryNoRoom = (rec) => {
  const used = memoryUsedBytes();
  return used !== null && used + reserveOf(rec) > MEMORY_BUDGET_BYTES;
};
// 页面名额闸门：会话要拿页面之前先到这里排队。表里已有 MAX 个名额时，挑一个装配已完成、最久没有
// 输入的其他会话，等它的页面真正关闭再放行；暂时没有可淘汰的（都在装配中）就等，最多 60s 后放行
//（宁可短时超限，也不让会话永远卡住）。放行判断与登记之间没有 await，并发排队的会话不会多放
const PAGE_QUEUE_MAX_MS = config.pageQueueMaxMs > 0 ? config.pageQueueMaxMs : 120000; // 排队上限：超过即放弃（新会话回绝"已满"；已有会话下次交互再试）。v0.135 可配：XY_PAGE_QUEUE_MAX_MS / 容量覆盖文件
if (PAGE_QUEUE_MAX_MS !== 120000) { try { logger.log('[capacity] pageQueueMaxMs=' + PAGE_QUEUE_MAX_MS + ' (default 120000)'); } catch (e) {} } // v0.135
// v0.147 启动日志里写明按哪种预占放行（现场核对用；两种模式都是 250MB、即与 v0.146 相同时不记）
if (PAGE_MEM_RESERVE_DOM !== PAGE_MEM_RESERVE_PAINTED || PAGE_MEM_RESERVE_MB > 0) { try { logger.log('[capacity] page mem reserve: dom ' + (PAGE_MEM_RESERVE_DOM / 1048576) + 'MB' + (NO_PAINT ? ' (not painted)' : '') + ', frame/dl ' + (PAGE_MEM_RESERVE_PAINTED / 1048576) + 'MB'); } catch (e) {} }
// v0.150 没人看的共用页最先让。宿主页面只在有订阅者时不可让位（它一个人对着好多个访客）；最后一个访客走后它还留着
//（给隔一会儿来的下一位用，见 lib/shared-page.js 的空闲回收），这期间真有页面在等名额或内存就把它收掉。
// 挑选与收掉之间没有 await：这时刚订阅上的访客不会被一并赶走（收掉后这份就从登记里拿走了，新来的另起一份）
const closeEmptySharedHost = () => {
  let closed = false;
  for (const [other, otherRec] of livePages) {
    let empty = false;
    try { empty = typeof otherRec.isEmptyShared === 'function' && otherRec.isEmptyShared(); } catch (e) {}
    if (!empty) continue;
    logger.log('[live  ] shared page with no viewers closed for a waiting session (pages ' + livePages.size + '/' + MAX_LIVE_PAGES + ')');
    try { otherRec.yield(); } catch (e) {}
    try { closed = otherRec.isEmptyShared() === false; } catch (e) { closed = false; } // 收掉了才算了结；没收掉的不在这里反复试
    break;
  }
  return closed;
};
// 返回 true = 已持有名额；false = 排队超时（未登记，调用方不得建页面）
const admitLivePage = async (session, rec) => {
  if (livePages.has(session)) return true;
  const t0 = Date.now(); let noticed = false, yielded = false;
  const admit = () => { livePages.set(session, rec); try { rec.markAdmitted(); } catch (e) {} if (noticed) { try { rec.notifyClear(); } catch (e) {} logger.log('[live  ] admitted after queuing ' + (Date.now() - t0) + 'ms (pages ' + livePages.size + '/' + MAX_LIVE_PAGES + ')'); } return true; };
  for (;;) {
    // v0.150 名额或内存不够：先收掉没人看的共用页，再重新判断
    if ((livePages.size >= MAX_LIVE_PAGES || memoryNoRoom(rec)) && closeEmptySharedHost()) continue;
    // v0.118：内存不足先让热页让位——热页池不占名额账也不受预算约束，重站点的几个热页就能把
    // 容器推到预算线之上，真实会话在这里干等 120s 后被回绝（实测 rbi-gen：4 个热页 1.18GiB/1.47GiB，
    // 重启后每个新会话都 "page cap queue timeout"）。让位后本会话走冷路径（多 2~3s），远好于
    // 排队两分钟再被拒。只在首次发现内存不足时让一次。（v0.136：看"不含预占"的口径——只是有几个页面在装配
    // 不算内存不足，否则一波突发到来就会白白把热页杀掉）
    if (!yielded && memoryTight()) {
      yielded = true;
      try { if (warmPages) warmPages.yieldForSession(); } catch (e) {}
      logger.log('[live  ] memory tight: warm pages yielded for session');
    }
    if (memoryHeadroom(rec)) {
      // 有空名额且内存有余量：核对与登记之间没有 await，并发排队的会话不会多放
      if (livePages.size < MAX_LIVE_PAGES) return admit();
      // 名额全是在用的：与最久没有输入（且已过宽限期）的那个原子交换——它出、我进在同一步完成，
      // 并发的排队者看到的仍是"满"，不会一拥而上各淘汰一个；随后等它的页面关闭
      let victim = null;
      for (const [other, otherRec] of livePages) {
        if (!otherRec.canEvict()) continue;
        if (!victim || otherRec.lastInputAt() < victim.rec.lastInputAt()) victim = { other, rec: otherRec };
      }
      if (victim) {
        livePages.delete(victim.other);
        livePages.set(session, rec);
        try { rec.markAdmitted(); } catch (e) {} // v0.136 新页面要重新装配，同样预占
        try { logger.log('[live  ] page cap ' + MAX_LIVE_PAGES + ' reached: swap out least-recent page'); await victim.rec.evict(); } catch (e) {}
        if (noticed) { try { rec.notifyClear(); } catch (e) {} }
        return true;
      }
    }
    if (rec.isDead()) return true; // v0.134 会话已结束就不再登记名额——此前登记后调用方直接收尾，这一条却永远留在名额账里（排队中被结束的会话累计到上限后，所有新会话都排队到超时）
    // v0.134 访客已离开超过保留期、页面还没建出来的排队者：放弃排队并结束会话。保留期默认不按时间回收会话，
    // 离开的访客在引擎眼里仍“活着”——会继续排队，拿到名额后建出一个没人看的页面；而到点释放页面的定时器在
    // “页面还没建出来”时空转掉，这个页面就再没人回收（实测：100 人突发后留下 16 个这样的页面顶满内存预算，
    // 之后来的访客全部排队两分钟后被拒）。15 秒内回来（刷新/断网重连）的访客不受影响，照旧接上原会话
    if (config.retainPageMs > 0 && session.readyState !== 1 && session.detachedAt && Date.now() - session.detachedAt >= config.retainPageMs) {
      logger.log('[live  ] abandon queued session (visitor gone, no page yet)');
      try { session.close(1001, 'abandoned while queued'); } catch (e) {}
      return true;
    }
    if (Date.now() - t0 > PAGE_QUEUE_MAX_MS) {
      logger.log('[live  ] page cap queue timeout (pages ' + livePages.size + '/' + MAX_LIVE_PAGES + ', mem ' + (memoryTight() ? 'tight' : 'ok') + ', loading ' + provisionalPages() + ', waited ' + PAGE_QUEUE_MAX_MS + 'ms)');
      if (noticed) { try { rec.notifyClear(); } catch (e) {} }
      return false;
    }
    if (!noticed && Date.now() - t0 > 1500) { noticed = true; try { rec.notifyBusy(); } catch (e) {} }
    // v0.136 在线访客排队 3 秒还是内存不够：催断线访客留下的保留页面提前让位（自己也已断线的排队者不催——那是在保留期里的会话，催到的只会是它自己）
    if (noticed && session.readyState === 1 && Date.now() - t0 > 3000 && memoryTight()) hastenOldestRetain();
    // v0.149 在线访客排队还是放不下一页：让最久没有输入的在线页面让位（见 PAGE_IDLE_YIELD_MS）。有页面正在装配 / 稳定期里时
    // 先等它把预占让出来（最多 PAGE_YIELD_WAIT_MS）；自己已断线的排队者不去让别人让位（催保留页面也是这条规矩）
    if (PAGE_IDLE_YIELD_MS > 0 && session.readyState === 1 && memoryNoRoom(rec) && (Date.now() - t0 > PAGE_YIELD_WAIT_MS || provisionalPages() === 0)) await yieldIdlestPage();
    await new Promise((r2) => setTimeout(r2, 100));
  }
};
// v0.136 保留期催促：断线访客留下的页面默认保留 retainPageMs 再释放（刷新/断网重连直接接上原页面）。别的访客因为
// 内存不够在闸门里排队时，不必让他等满保留期——把最久之前断线的那个页面的释放提前到 RETAIN_HASTEN_MS 之后，这段时间
// 内回来照旧接上原页面。每 RETAIN_HASTEN_MS+2000 最多催一个：页面真正释放、内存回落后通常一个就够
// （测试机实测：内存顶在预算线上时短访客首屏 p50 8.4 秒 / p95 18 秒，主要是在等前一个访客的 15 秒保留期过去）
const RETAIN_HASTEN_MS = 1500;
const retainingPages = new Set(); // { detachedAt(), isRetaining(), hasten() }，见 runSession 的 retainRec
let lastHastenAt = 0;
const hastenOldestRetain = () => {
  if (Date.now() - lastHastenAt < RETAIN_HASTEN_MS + 2000) return;
  let oldest = null;
  for (const rec of retainingPages) {
    if (!rec.isRetaining()) { retainingPages.delete(rec); continue; }
    if (!oldest || rec.detachedAt() < oldest.detachedAt()) oldest = rec;
  }
  if (oldest && oldest.hasten()) lastHastenAt = Date.now();
};
// v0.149 内存不够时让在线的页面让位（见 PAGE_IDLE_YIELD_MS）。在登记项里挑：在线、装配完成、没有在途传输、至少 minIdleMs 没有
// 输入的页面里最久没有输入的那个。表单里填了内容的页面不让（恢复是重新加载，填了一半的内容会丢），接着看下一个。
// 同一时刻只让一个，两次之间至少隔 PAGE_YIELD_GAP_MS：页面关掉、内存回落后闸门里排着的会话重新判断，还不够再让下一个——
// 并发排队的会话不会一人让出一个。返回 true = 让出了一个
let yieldBusy = false, lastYieldAt = 0;
const yieldIdlestPage = async () => {
  if (yieldBusy || Date.now() - lastYieldAt < PAGE_YIELD_GAP_MS) return false;
  const tried = new Set();
  yieldBusy = true;
  try {
    for (;;) {
      let pick = null;
      for (const [other, otherRec] of livePages) {
        if (tried.has(other)) continue;
        try { if (!otherRec.canYield(PAGE_IDLE_YIELD_MS)) continue; } catch (e) { continue; }
        if (!pick || otherRec.idleFor() > pick.rec.idleFor()) pick = { other, rec: otherRec };
      }
      if (!pick) return false;
      tried.add(pick.other);
      let releasable = false;
      try { releasable = await pick.rec.canRelease(); } catch (e) {}
      if (!releasable) continue;
      try { if (!pick.rec.canYield(PAGE_IDLE_YIELD_MS)) continue; } catch (e) { continue; } // 读页面的这一下里访客动了手：不让了
      logger.log('[live  ] memory tight: idle page yielded for a waiting session (idle ' + Math.round(pick.rec.idleFor() / 1000) + 's, pages ' + livePages.size + '/' + MAX_LIVE_PAGES + ')');
      try { await pick.rec.yield(); } catch (e) {}
      lastYieldAt = Date.now(); // 让完才开始计间隔：等它的内存从读数里回落
      return true;
    }
  } finally { yieldBusy = false; }
};
// v0.149 页面里有没有访客填了内容的表单控件：文本类输入框 / 多行框的值与初始值（value 属性）不同，勾选状态或下拉框的
// 选中项与默认不同。页面脚本自己改了值的也算“有内容”（宁可不让位）。读不出来按“有内容”处理
// v0.150 从共用页分叉出来的页面回到访客看到的位置。自己的页面刚加载完还在页顶，访客点的是共用页上滚到那里的版面。直接跳过去的
// 话，上方还没加载的懒加载块（没写死尺寸的图片、进视口才出现的块）会在之后冒出来把版面顶下去，排着的那一下点击就落在别的
// 元素上。所以先从页顶分段走到目标位置（一路把视口外的懒加载触发一遍），停在目标位置，等上方与视口内的图片加载完（最多 1.5 秒），
// 再校准一次位置；视口里刚触发的懒加载块下一帧才长出来，长出来版面还会动——到位之后等版面不再变，发现被顶回去了就再来一轮。
// pos 为空或在页顶时什么都不做；页面不配合（求值超时）就按跳到不了处理，照常往下建
async function restoreSharedView(page, pos) {
  if (!page || !pos || !(pos.sy || pos.sx)) return;
  let timer = null;
  try {
    await Promise.race([
      page.evaluate(async (p) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const vh = window.innerHeight || 600;
        const step = Math.max(320, vh * 2);
        const H = () => Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
        const go = (x, y) => { try { window.scrollTo({ left: x, top: y, behavior: 'instant' }); } catch (e) { try { window.scrollTo(x, y); } catch (e2) {} } };
        const settle = async () => { let h = H(); for (let i = 0; i < 10; i++) { await sleep(100); if (H() === h) break; h = H(); } };
        const pending = () => Array.from(document.images).filter((im) => !im.complete && im.getBoundingClientRect().top < vh);
        const wait = (im) => new Promise((r) => { im.addEventListener('load', r, { once: true }); im.addEventListener('error', r, { once: true }); });
        for (let y = 0, n = 0; y < p.sy && n < 80; y += step, n++) { go(p.sx, y); await sleep(40); }
        for (let i = 0; i < 8; i++) {
          go(p.sx, p.sy);
          const imgs = pending();
          if (imgs.length) await Promise.race([Promise.all(imgs.map(wait)), sleep(1200)]);
          await settle();
          if (Math.abs(window.scrollY - p.sy) <= 1) break; // 到位了：上面没有更多迟到的内容
        }
        go(p.sx, p.sy);
      }, { sx: pos.sx, sy: pos.sy }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout:sharedScroll')), 8000); }),
    ]);
  } catch (e) {} finally { if (timer) clearTimeout(timer); }
}
function formHasInput() {
  const checkable = /^(checkbox|radio)$/i, ignored = /^(hidden|button|submit|reset|file|image)$/i;
  const fields = document.querySelectorAll('input, textarea');
  for (let i = 0; i < fields.length; i++) {
    const el = fields[i];
    const type = (el.type || 'text').toLowerCase();
    if (ignored.test(type)) continue;
    if (checkable.test(type)) { if (el.checked !== el.defaultChecked) return true; continue; }
    if (el.value !== el.defaultValue) return true;
  }
  const selects = document.querySelectorAll('select');
  for (let i = 0; i < selects.length; i++) {
    const el = selects[i];
    let def = -1;
    for (let j = 0; j < el.options.length; j++) {
      const o = el.options[j];
      if (o.defaultSelected) def = j;
      if (el.multiple && o.selected !== o.defaultSelected) return true;
    }
    if (!el.multiple && el.selectedIndex !== (def < 0 ? 0 : def)) return true;
  }
  return false;
}
const sessionLifecycles = new WeakMap();
const socketIdentities = new WeakMap();
let sessions = 0;
// v0.150 共看：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客都订阅这一份的输出——后来的人不再为这个页面
// 付第二次导航、排版和渲染进程；谁要操作，谁再分出去自己开一份（见 runSession 里名额闸门之前的那一段）。
// 登记、回放与分发在 lib/shared-page.js；这里建的是宿主会话：一个没有访客的普通会话（同一套装配、快照与补丁），
// 输出接到共用页的分发上。它的令牌不登记进会话表——没人能拿着令牌接上这份页面，也不占会话名额。
// 一份共用页里没有任何访客的状态：页面只在它自己的地址上跑，访客的输入一律不进来（进来的都触发分叉）
const SHARED_ON = config.sharedPage === true || typeof config.sharedPage === 'function';
const EXIT_PATHS = config.exitPaths;
// v0.152 登录态交接（RBI_ENGINE_EXIT_HANDOFF，缺省关；见 lib/exit-handoff.js）：登录在隔离浏览器里做完了，退出到直连时把登录状态
//（会话 Cookie、本地存储）交给访客自己的浏览器。只在列了退出路径时才有意义
const EXIT_HANDOFF = config.exitHandoff === true && EXIT_PATHS.length > 0;
const handoffs = EXIT_HANDOFF ? createHandoff() : null;
// 访客进来的主机名（交接的 Cookie 按它重定作用域）：宿主给的函数 config.visitorHost(req)，未配置时取请求自己的 Host。
// 宿主的代理常把 Host 换成网关自己的地址、把访客的主机名放在另一个头里——交给宿主去认。取不到、取错都按“不知道”算（空串），不让交接因此失败
const visitorHostOf = (req) => {
  try { const h = config.visitorHost ? config.visitorHost(req) : req.headers.host; return typeof h === 'string' ? h : ''; } catch (e) { return ''; }
};
const sharedPages = SHARED_ON ? createSharedPages({ logger, maxViewers: config.sharedPageMaxViewers, idleMs: config.sharedPageIdleMs,
  closeHost: (host) => { if (host) host.close(); }, resnapshot: (host) => { if (host) host.resnapshot(); } }) : null;
if (SHARED_ON) { try { logger.log('[shared] on: viewers per page ' + (config.sharedPageMaxViewers > 0 ? config.sharedPageMaxViewers : 'unlimited') + ', page kept ' + Math.round(config.sharedPageIdleMs / 1000) + 's after the last viewer leaves' + (config.sharedPrescroll ? ', lazy-load prescroll on' : '')); } catch (e) {} }
if (EXIT_PATHS.length) { try { logger.log('[exit  ] paths leaving the mirror for the site itself: ' + EXIT_PATHS.join(' ')); } catch (e) {} }
if (EXIT_HANDOFF) { try { logger.log('[exit  ] login state (cookies, local storage) is handed over to the visitor’s own browser on leaving; one ticket, good for 60s'); } catch (e) {} }
const spawnSharedHost = (entry, req, hello) => {
  const socket = new HostSocket((data) => sharedPages.publish(entry, data));
  const ws = new Session(sessionStore, 'shared');
  ws.__xySharedHost = true;
  ws.__xySharedEntry = entry;
  ws.__xySharedHello = hello; // 第一个访客的 hello（地址、视口、语言）：宿主走到取 hello 那一步时交给自己，排出来的版面与订阅者的一致
  ws.attach(socket);
  const lifecycle = { identity: Symbol('shared') };
  sessionLifecycles.set(ws, lifecycle);
  // 宿主用的请求对象：源站、放行的外部来源读得到（沿用第一个访客的），但资产来源不登记到那位访客的 cookie 上
  const hostReq = Object.create(req);
  hostReq.xyAssetGrant = { key: null, origins: new Set() };
  const task = runSession(ws, hostReq, lifecycle);
  lifecycle.task = task;
  sessionTasks.add(task);
  task.finally(() => sessionTasks.delete(task)).catch((error) => logger.log('[shared] host setup failed:', error && error.message));
  // 宿主会话以任何方式结束（出错、被名额闸门换掉、引擎关停）都经 Session 的 close 事件：共用页随之收掉，订阅者各自收到 closed、改建自己的页面
  ws.once('close', () => sharedPages.hostEnded(entry));
  return {
    close: () => { try { ws.close(1000, 'shared page closed'); } catch (e) {} try { if (lifecycle.cleanup) lifecycle.cleanup(); } catch (e) {} },
    resnapshot: () => { try { ws.emit('message', Buffer.from(JSON.stringify({ type: 'mode', mode: 'dom' })), socket); } catch (e) {} },
    repair: (m) => { try { ws.emit('message', Buffer.from(JSON.stringify({ type: 'repair', ids: m.ids })), socket); } catch (e) {} },
  };
};
wss.on('connection', (socket, req) => {
  socketIdentities.set(socket, identities.get(req));
  socket.on('error', () => {});
  const reject = (code) => {
    const messages = {
      SESSION_EXPIRED: '会话已过期或不可恢复，请核对上次提交结果后重新开始',
      SESSION_BUSY: '原连接尚未释放，正在重试',
      SESSION_LIMIT: '会话已满，请稍后重试',
      INVALID_HANDSHAKE: '连接握手无效，请重新开始',
    };
    const terminal = code === 'SESSION_EXPIRED' || code === 'INVALID_HANDSHAKE';
    if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'error', code, terminal, msg: messages[code] }));
    socket.close(terminal ? 1008 : 1013);
  };
  const timer = setTimeout(() => reject('INVALID_HANDSHAKE'), 3000);
  socket.once('close', () => clearTimeout(timer));
  socket.once('message', raw => {
    clearTimeout(timer);
    if (closed || socket.readyState !== 1) return;
    let hello;
    try { hello = JSON.parse(raw.toString()); } catch { reject('INVALID_HANDSHAKE'); return; }
    if (!hello || hello.type !== 'hello') { reject('INVALID_HANDSHAKE'); return; }
    // v0.151 访客一进来就在要退出的路径上（站点把这些路径也分到了隔离里）：不认领会话、不占名额与实例、不建页面，
    // 握手处就请访客自己的浏览器去直连那边（见 entryExitPath）。runSession 里在首跳之前还有一道同样的检查兜底
    if (EXIT_PATHS.length && !hello.resume) {
      const ex = entryExitPath(hello.path, req.rbiOrigin || ORIGIN_URL);
      if (ex) {
        logger.log('[exit  ] leaving the mirror for: ' + ex + ' (at the handshake)');
        socket.send(JSON.stringify({ type: 'exit', url: ex }));
        const closer = setTimeout(() => { try { socket.close(1000, 'left the mirror'); } catch (e) {} }, 1500);
        if (closer.unref) closer.unref();
        return;
      }
    }
    const scope = JSON.stringify([req.rbiOrigin || ORIGIN_URL, req.headers.origin || '', identities.get(req) ?? null]);
    let claimed;
    try { claimed = sessionStore.claim(hello.resume, scope, socket); }
    catch (error) { reject(error.message); return; }
    const { session, resumed } = claimed;
    // v0.107 会话已有别的标签页在线：本连接加入同一个会话（多标签页复用），不挤掉旧连接
    const joined = resumed && session.sockets.size > 1;
    if (!resumed) wss.emit('session', session, req);
    // v0.40 F2：resume 令牌一次性轮换——旧值（可能已被 XSS 窃取）在认领瞬间
    // 失效，新值仅下发给当前连接；客户端 session 消息处理器原位更新存储
    const issuedToken = resumed ? session.rotateToken() : session.token;
    // v0.107 握手应答只发给本连接（会话可能还挂着别的标签页，广播会让它们误以为重新握手）
    socket.send(JSON.stringify({ type: 'session', token: issuedToken, resumed, graceMs: SESSION_GRACE_MS }));
    // v0.107 "加入已在线会话"的标记由服务端写入；客户端自带的同名字段先剥掉，不采信
    if (hello.__xyJoin !== undefined) { delete hello.__xyJoin; raw = Buffer.from(JSON.stringify(hello)); }
    if (joined) { hello.__xyJoin = 1; raw = Buffer.from(JSON.stringify(hello)); }
    session.emit('message', raw, socket);
    if (resumed) session.emit('resume', socket);
  });
});
wss.on('session', (ws, req) => {
  const lifecycle = { identity: identities.get(req) };
  sessionLifecycles.set(ws, lifecycle);
  // v0.137 资产会话：登记访客 cookie 与本会话的源站（之后宿主放行的外部来源也登记到同一份），逻辑会话结束时注销
  if (config.assetSessions) {
    const grant = { key: assetKeyOf(req), origins: new Set() };
    req.xyAssetGrant = grant;
    try { grantAssetOrigin(req, new URL(req.rbiOrigin).origin); } catch (e) {}
    ws.once('close', () => { for (const origin of grant.origins) releaseAsset(grant.key, origin); grant.origins.clear(); });
  }
  const task = runSession(ws, req, lifecycle);
  lifecycle.task = task;
  sessionTasks.add(task);
  task.finally(() => sessionTasks.delete(task)).catch(error => logger.log('[sess  ] setup failed:', error.message));
});
// v0.146 导航只等主框架。puppeteer 的 goto / reload / goBack 连“已开始装载”的子框架一起等：子框架也都到了 DOMContentLoaded
// 才算完（LifecycleWatcher 的判定），哪个跨源框架（广告位常见）的请求挂着不回，就一直等到超时。
// 这里让 puppeteer 的 Promise 与页面主框架自己的 domcontentloaded 事件赛跑：主框架一到就往下走。puppeteer 那边晚些时候
// 因超时拒绝不算错；在 DOMContentLoaded 之前就拒绝的才是导航失败（域名解析不了、被策略拦下……），照原样抛出。
// 首跳、访客点链接、地址栏、前进后退、复活、重载都走这里：挂着的子框架曾让首跳等满 20 秒后判建立失败
function untilMainDcl(page, start) {
  if (typeof page.once !== 'function') return start();
  let onDcl = null;
  const dcl = new Promise((resolve) => { onDcl = () => resolve(); page.once('domcontentloaded', onDcl); });
  let nav;
  try { nav = start(); } catch (e) { try { page.off('domcontentloaded', onDcl); } catch (e2) {} throw e; }
  nav.catch(() => {}); // 晚到的超时不是错；早到的拒绝由下面的 race 照常抛出
  return Promise.race([nav, dcl]).finally(() => { try { page.off('domcontentloaded', onDcl); } catch (e) {} });
}
const gotoDoc = (page, url, timeout = 20000) => untilMainDcl(page, () => page.goto(url, { waitUntil: 'domcontentloaded', timeout }));
async function runSession(ws, req, lifecycle) {
  let sessionProdView = false; // v0.124 访客端是否 prod 布局（镜像铺满窗口）；演示壳布局下镜像盒子是固定尺寸，源站须按它排版
  const timers = createTimers();
  const { setTimeout, clearTimeout, setInterval, clearInterval } = timers;
  sessions++;
  logger.log(`[sess  ] open (${sessions}/${MAX_SESSIONS})`);
  const sharedHost = ws.__xySharedHost === true; // v0.150 共看页的宿主会话：没有访客，页面只为订阅者跑

    let page = null, cdp = null, mode = DEFAULT_MODE;
    let imagePlaceholder = null; // v0.156 大图占位（本会话页面上的一份；见 lib/image-placeholder.js）
    // v0.144 不绘制（config.noPaint）：dom 模式的页面不画（规则在 page-helpers 的 __xyNoPaint 里）；frame / dl 模式照旧绘制。
    // 截图（瓦片/蒙皮/重绘/frame 底板）需要真画面：截前恢复，截完 250ms 内没有下一张再关掉——连着截图的页面不来回切换
    let paintRestoreT = null;
    let paintStreamOn = false; // 动画画布帧流（startCanvasWatch 的 scStart/scStop）开着：这期间页面要画
    const setNoPaint = (on) => (page && typeof page.evaluate === 'function'
      ? withTimeout(page.evaluate((v) => !!(window.__xy && window.__xy.setPaint && window.__xy.setPaint(v)), on), 1500, 'setPaint').catch(() => false)
      : Promise.resolve(false));
    const applyPaintMode = async () => {
      if (!NO_PAINT || !page) return;
      if (paintRestoreT) { timers.clearTimeout(paintRestoreT); paintRestoreT = null; }
      await setNoPaint(mode === 'dom' && !paintStreamOn);
    };
    // 需要真画面的操作做完之后调用：250ms 内没有下一张就关掉绘制（连着截图/帧流的页面不来回切换）
    const armPaintRestore = () => {
      if (!NO_PAINT || mode !== 'dom') return;
      if (paintRestoreT) { timers.clearTimeout(paintRestoreT); paintRestoreT = null; }
      // v0.170 帧流开着的时候不关：帧流要的就是真画面——页面一不画，帧流一帧也来不了。此前常规通道给页面上别的画布
      // 每拍一张截图，250ms 后就把绘制关回去，动画画布从此只在别的画布被重拍的那一小段里有帧（引擎仓库通用性基准
      // canvas：动画位 4 秒 3 次）。停流时 scStop 会把这一次重新排上
      if (paintStreamOn) return;
      paintRestoreT = timers.setTimeout(() => { paintRestoreT = null; if (!dead && page && mode === 'dom') setNoPaint(true); }, 250);
    };
    const captureShot = async (params) => {
      if (!NO_PAINT || mode !== 'dom') return cdp.send('Page.captureScreenshot', params);
      if (!paintRestoreT) await setNoPaint(false);
      try { return await cdp.send('Page.captureScreenshot', params); }
      finally { armPaintRestore(); }
    };
  let fpState = null; // v0.75 布局对账：{seq, ids, timer, fails, pending}
  let sessionBrowser = null;
  let sessionExclusive = (fn) => fn(); // v0.30 池化：同浏览器截图互斥（无池=直通）
  let sessionRelease = null;
  const obfSess = nextObfSession(); // 防抓取字体混淆（dom 模式启用；无池则 null 透明降级）
  let lastInputAt = 0, inputLatMs = null, frameTimes = [], statTimer = null;
  let lastVisitorInputAt = 0; // v0.149 最后一次输入的时刻（noteInput 记）：判断一个页面多久没被操作用这个，lastInputAt 量完延迟即清零
  // v0.13 文件传输：会话临时目录（上传暂存/下载落地），会话结束即删除
  let sessionUploadDir = null, sessionDownloadDir = null;
  let browserCdpDetached = null;
  const sessionUploads = createUploads(config.upload);
  setInterval(() => {
    for (const tid of sessionUploads.expire()) sendJson({ type: 'upload-end', tid, ok: false, error: 'upload expired' });
  }, Math.min(config.upload.idleTimeoutMs, 1000));
  const sessionDownloads = new Map(); // guid -> {name,received}
  // v0.39 会话空闲逐出：无输入超阈值的会话关闭其页面（渲染进程是内存大头），
  // WS 与 BrowserContext 存储（cookie/localStorage）保留——下一命令透明复活。
  // 真实生产 CCU 的空闲偏置（同时活跃 ~5-10%）由此从"每用户一渲染进程"变成
  // 内存上只承载活跃少数；空闲会话只剩 WS 连接 + 会话槽（KB 级）
  let pageEvicted = null; // { url, sx, sy }
  let reviveSource = null; // { context } | { browser }：获取页面工厂（poolHandle/b 在内层块作用域，此处桥接）
  let idleEvictT = null;
  let retainT = null; // v0.110 断线保留期"只留登录态"的页面释放定时器
  let evictDone = null; // v0.110 最近一次在途的页面释放（恢复链/命令链先等它结束，再判断页面是否已让出）
  let pageReady = false; // v0.110 页面装配完成（首帧快照已发）——此后才允许被名额闸门淘汰
  let pageReadyAt = 0; // v0.110 页面最近一次加载完成的时刻（宽限期从这里起算）
  // v0.110 名额淘汰的宽限期：被让出的页面再恢复时是重新加载，内存里的表单输入会丢。页面加载完成
  // 且这 3 秒内没有任何输入，才算"闲着"、才可以被名额闸门淘汰；都在宽限期内就让排队者等一等
  const LIVE_PAGE_GRACE_MS = 3000;
  // v0.150 共看页的宿主会话整个收掉（页面连同宿主会话；订阅者各自收到 closed）。登记项的 evict / yield 都走这里
  const closeSharedHost = () => { try { if (sharedPages) sharedPages.hostEnded(ws.__xySharedEntry); } catch (e) {} };
  // v0.136 预占期：拿到名额起，到页面装配完成（首帧已发）后再稳定 PAGE_SETTLE_MS 为止，这个页面按"一页预计内存"
  // 预占预算（见 admitLivePage 上方）。接过热页的会话内存早已到位，直接解除预占；迟迟不就绪最多预占 PAGE_PROVISIONAL_MAX_MS
  let admittedAt = 0;
  // v0.151 当前文档 load 的时刻（0 = 还没 load，或刚开始一份新文档）。trackDocLoad 挂在页面上：换文档以 DOMContentLoaded 为准——
  // 不能用“导航”事件，页面脚本改写地址（pushState / replaceState）、改 # 也会触发它，而文档并没有换（真实站点几乎都有）
  let docLoadedAt = 0;
  const trackDocLoad = (p) => {
    try { p.on('domcontentloaded', () => { docLoadedAt = 0; }); } catch (e) {}
    try { p.on('load', () => { docLoadedAt = Date.now(); }); } catch (e) {}
  };
  // v0.110 本会话在页面名额表里的登记项：装配中/让出中/导航中/宽限期内的页面不可淘汰
  const liveRec = {
    lastInputAt: () => lastInputAt, isDead: () => dead,
    markAdmitted: () => { admittedAt = Date.now(); },
    markMaterialized: () => { admittedAt = 0; },
    // v0.147 预占与稳定期按本会话的模式算（见 admitLivePage 上方）：dom 不绘制 160MB / 首帧后 5 秒，frame / dl 250MB / 8 秒
    memReserve: () => (mode === 'dom' ? PAGE_MEM_RESERVE_DOM : PAGE_MEM_RESERVE_PAINTED),
    // v0.148 此刻还预占多少（见 admitLivePage 上方）：首帧之前整份；不绘制的 dom 页面首帧之后半个；稳定期过了不再预占
    reserveNow: () => {
      if (!admittedAt || evicting) return 0; // 让出中的页面不再预占（v0.149：pageReady 已清，此前会落回“整份”的口径）
      const now = Date.now();
      const full = mode === 'dom' ? PAGE_MEM_RESERVE_DOM : PAGE_MEM_RESERVE_PAINTED;
      const settling = mode === 'dom' ? DOM_PAGE_RESERVE_SETTLING : PAGE_MEM_RESERVE_PAINTED;
      if (pageReady) {
        if (now - pageReadyAt > (mode === 'dom' ? DOM_PAGE_SETTLE_MS : PAGE_SETTLE_MS)) return 0;
        // v0.151 不绘制的 dom 页面装载完（load + 1 秒）就只剩四分之一预占（见 DOM_PAGE_RESERVE_LOADED）。共用页的宿主不提前：
        // 它首帧之后还要自己走一遍触发懒加载，照旧留半个满 5 秒
        if (!sharedHost && DOM_PAGE_RESERVE_LOADED < DOM_PAGE_RESERVE_SETTLING && docLoadedAt && now - Math.max(docLoadedAt, pageReadyAt) >= DOM_LOAD_GRACE_MS) return DOM_PAGE_RESERVE_LOADED;
        return settling;
      }
      return now - admittedAt <= PAGE_PROVISIONAL_MAX_MS ? full : 0;
    },
    isProvisional: () => {
      if (!admittedAt) return false;
      const now = Date.now();
      return pageReady ? now - pageReadyAt <= (mode === 'dom' ? DOM_PAGE_SETTLE_MS : PAGE_SETTLE_MS) : now - admittedAt <= PAGE_PROVISIONAL_MAX_MS;
    },
    // v0.150 共看页的宿主：有人看时不让位（它一个人对着好多个访客）；一个观众都没有时最先让（见 closeEmptySharedHost）
    canEvict: () => sharedHost ? liveRec.isEmptyShared() : pageReady && !!page && !pageEvicted && !evicting && !domStarting && Date.now() - Math.max(lastInputAt, pageReadyAt) > LIVE_PAGE_GRACE_MS,
    isEmptyShared: () => sharedHost === true && !dead && pageReady && !!page && !pageEvicted && !evicting && !domStarting && sharedPages.viewerCount(ws.__xySharedEntry) === 0,
    evict: () => (sharedHost ? closeSharedHost() : evictPage('cap')),
    // v0.149 内存不够时让位（见 yieldIdlestPage）：在线、装配完成、没有在途传输，且 minIdleMs 内没有任何输入——从首帧或最后
    // 一次输入算起（量输入延迟用的 lastInputAt 用过即清零，不能当“最后一次输入”用）
    canYield: (minIdleMs) => !sharedHost && ws.readyState === 1 && liveRec.canEvict() && sessionDownloads.size === 0 && !sessionUploads.hasPending() && liveRec.idleFor() >= minIdleMs,
    idleFor: () => Date.now() - Math.max(lastVisitorInputAt, pageReadyAt),
    // 表单里填了内容的页面不让（formHasInput）；读不出来按“有内容”处理。宿主的页面从来收不到访客的输入，没有这层顾虑
    canRelease: async () => {
      if (sharedHost) return true;
      if (!page) return false;
      let dirty = true;
      try { dirty = await Promise.race([page.evaluate(formHasInput), new Promise((r2) => setTimeout(() => r2(true), 1000))]); } catch (e) {}
      return dirty !== true;
    },
    yield: () => (sharedHost ? closeSharedHost() : evictPage('idle')),
    // v0.151 名额闸门里排队超过 1.5 秒的提示：分叉出来的访客等的还是“自己的页面”，照旧说“正在为你打开页面”、不断输入
    notifyBusy: () => sendJson(sharedForking ? { type: 'busy', text: '正在为你打开页面…', keep: 1 } : { type: 'busy', text: '当前在线人数较多，正在排队恢复页面…' }), notifyClear: () => sendJson({ type: 'busy', text: '' }),
  };
  let navChain = Promise.resolve();
  let attachPageRuntime = null; // 首次装配后赋值（revive 复用同一装配序列）
  const armIdleEvict = () => {
    if (idleEvictT) clearTimeout(idleEvictT);
    if (sharedHost || !(config.sessionIdleEvictMs > 0) || dead) return; // v0.150 宿主页面从来收不到输入，不按“久无输入”释放（有人没人看由共用页的登记管）
    idleEvictT = setTimeout(() => { evictPage('idle'); }, config.sessionIdleEvictMs);
  };
  // v0.110 断线保留的会话不再占页面：XY_RETAIN_PAGE_MS 后释放页面（BrowserContext 与登录态保留），
  // 访客回来时透明复活（同一上下文重新打开原地址）。短暂断线/刷新在这段时间内仍直接接回原页面
  // v0.136 保留期可被催促（见 hastenOldestRetain）：有人因内存不足排队时，本页面的释放提前到 RETAIN_HASTEN_MS 之后
  let retainHastened = false;
  const retainRec = {
    detachedAt: () => ws.detachedAt || 0,
    isRetaining: () => !!retainT && !dead && !pageEvicted,
    hasten: () => {
      if (!retainT || retainHastened) return false;
      retainHastened = true;
      clearTimeout(retainT);
      retainT = setTimeout(() => { retainT = null; retainingPages.delete(retainRec); evictPage('retain'); }, RETAIN_HASTEN_MS);
      logger.log('[idle  ] retain shortened: a visitor is waiting for memory');
      return true;
    },
  };
  const armRetainEvict = () => {
    if (retainT) clearTimeout(retainT);
    retainT = null;
    retainHastened = false;
    if (!(config.retainPageMs > 0) || dead || pageEvicted) return;
    retainT = setTimeout(() => { retainT = null; retainingPages.delete(retainRec); evictPage('retain'); }, config.retainPageMs);
    retainingPages.add(retainRec);
  };
  let evicting = false; // v0.39.1 逐出重入/看门狗状态
  let keepoutLogged = false; // v0.131 “访客不在时释放的页面”丢弃管家消息：每个会话只记一次，避免刷屏
  // v0.110 统一的页面释放入口（并记下在途 Promise）：reason = idle（在线但久无输入）| retain（断线
  // 保留期满）| cap（在线页面数超上限）
  // v0.122 访客看不见时让源站页面“退到后台”：客户端心跳带 document.visibilityState；标签页在后台满 3 秒
  // 后，在同一 BrowserContext 里把一个空白页置前——源站页面随之变为 hidden，合成/rAF/CSS 动画全部停摆
  // （实测动画密集页 126% CPU → 个位数）。各会话的页面在各自的上下文里，互不影响（已实测）；共用的默认
  // 上下文不这么做（置前空白页会误伤别的页面）。访客切回前台或发来任何输入，先把页面置前再处理。
  // 页面让出/复活、会话结束时一并收拾空白页。
  const visitorVis = createVisitorVisibility({});
  // v0.125 访客在后台满这么久就关闭源站页面（上下文/登录态保留，回来即复活）；0 = 不释放
  const HIDDEN_RELEASE_MS = Math.max(0, parseInt(process.env.XY_HIDDEN_RELEASE_SECS === undefined ? '300' : process.env.XY_HIDDEN_RELEASE_SECS, 10) || 0) * 1000;
  let frontPage = null, hideInFlight = false, focusSession = null, frontPending = false; // focusSession：开过“聚焦页面模拟”的 CDP 会话（预热条目的，按会话生效）
  const closeFrontPage = () => { try { if (frontPage && !frontPage.isClosed()) frontPage.close().catch(() => {}); } catch (e) {} frontPage = null; focusSession = null; visitorVis.reset(); };
  const hidePage = async () => {
    if (!page || dead || pageEvicted || hideInFlight || visitorVis.backgrounded) return;
    hideInFlight = true;
    try {
      const ctx = page.browserContext();
      if (!ctx || ctx === page.browser().defaultBrowserContext()) return;
      // 会话页取走热页时开着“聚焦页面模拟”(warm-pages.js thaw)：开着它页面永远被当作可见，
      // 置前别的标签页藏不住（实测引擎 v0.122 首版：后台阶段 CPU 不降）。先关掉，回来时再开。
      if (focusSession) { try { await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch (e) { focusSession = null; } }
      if (!frontPage || frontPage.isClosed()) { frontPending = true; try { frontPage = await ctx.newPage(); } finally { frontPending = false; } } // 创建期间弹窗防护不要把它当弹窗关掉
      await frontPage.bringToFront();
      await new Promise((r2) => setTimeout(r2, 150)); // 可见性切换异步送达渲染进程
      const vis = await page.evaluate(() => document.visibilityState).catch(() => '?');
      visitorVis.markBackgrounded();
      logger.log('[idle  ] visitor hidden: origin page backgrounded (visibility=' + vis + ')');
    } catch (e) { try { logger.log('[idle  ] background fail: ' + String(e && e.message).slice(0, 80)); } catch (e2) {} }
    finally { hideInFlight = false; }
  };
  const showPage = async () => {
    if (!visitorVis.backgrounded) return;
    visitorVis.markForegrounded();
    try { if (page && !page.isClosed()) await page.bringToFront(); } catch (e) {}
    if (focusSession) { try { await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) {} } // 恢复会话页原有的聚焦模拟
    logger.log('[idle  ] visitor back: origin page foregrounded');
    // v0.125 页面因“访客长时间不在”被释放过：访客一回来就主动复活（同一上下文，登录态保留），不等他点击。
    // revivePage 开头同步清掉 pageEvicted，与消息路径上的 revivePage 不会并发重复
    if (pageEvicted && pageEvicted.reason === 'hidden' && !dead) {
      try { sendJson({ type: 'busy', text: '正在恢复页面…' }); } catch (e) {}
      revivePage().then(() => { try { sendJson({ type: 'busy', text: '' }); } catch (e2) {} }).catch((e) => { try { sendJson({ type: 'busy', text: '' }); } catch (e2) {} });
    }
  };
  const evictPage = (reason) => {
    const p = evictIdlePage(reason);
    evictDone = p.then(() => {}, () => {});
    return p;
  };
  const evictIdlePage = async (reason = 'idle') => {
    if (dead || pageEvicted) return;
    // v0.134 页面还没建出来（会话仍在排队等名额）：保留期定时器不能在这里空转掉——继续等，页面建出来后的下一拍再释放
    if (!page) { if (reason === 'retain') armRetainEvict(); return; }
    if (evicting) { if (reason === 'idle') armIdleEvict(); return; }
    if (reason === 'idle' && collecting) { armIdleEvict(); return; } // v0.178 收 DOM 进行中：页面正在被收，收完再计闲置
    if ((reason === 'idle' || reason === 'hidden') && ws.readyState !== 1) return;
    if (reason === 'idle' && Date.now() - lastInputAt < config.sessionIdleEvictMs) { armIdleEvict(); return; }
    if (reason !== 'cap' && (sessionDownloads.size > 0 || sessionUploads.hasPending())) { if (reason === 'hidden') return; if (reason === 'idle') armIdleEvict(); else armRetainEvict(); return; } // 在途传输安全门(hidden: 下一拍再试)
    if (reason !== 'cap' && domStarting) { if (reason === 'hidden') return; if (reason === 'idle') armIdleEvict(); else armRetainEvict(); return; }
    evicting = true;
    pageReady = false;
    const evUrl = page.url();
    try {
      // 整体 15s 看门狗：swap 抖动/内存高压下 evaluate·detach·close 任一悬挂
      // 都会冻住逐出链（1000 会话实测两轮卡死）——超时强制置逐出态，页面句柄
      // 遗留给会话收尾回收，绝不阻塞其他会话的逐出
      await Promise.race([
        (async () => {
          if (!evUrl || evUrl === 'about:blank') return;
          let sx = 0, sy = 0;
          // v0.110 名额不足的淘汰不再读滚动位置：直接关页面，尽快把名额让出来
          if (reason !== 'cap') { try { const sc = await Promise.race([page.evaluate(() => [window.scrollX, window.scrollY]), new Promise((r2) => setTimeout(() => r2(null), 2000))]); if (sc) { sx = sc[0] | 0; sy = sc[1] | 0; } } catch (e) {} }
          else { sx = lastScrollPos.sx; sy = lastScrollPos.sy; } // v0.143 名额淘汰照样不读页面，但恢复时回到最近一次同步过的位置（此前一律回到页顶）
          if (canvasTimer) { clearInterval(canvasTimer); canvasTimer = null; }
          if (titleTimer) { clearInterval(titleTimer); titleTimer = null; } // v0.72
          if (structTimer) { clearTimeout(structTimer); structTimer = null; }
          structBuf.clear(); lastPatchSent.clear();
          try { await Promise.race([cdp.detach(), new Promise((r2) => setTimeout(r2, 5000))]); } catch (e) {}
          cdp = null;
          const p = page; page = null;
          try { await Promise.race([p.close(), new Promise((r2) => setTimeout(r2, 5000))]); } catch (e) {}
          // v0.136 关闭后收尾渲染进程（开着才是有延时的等待：至多 1.5 秒；对应不上的页面立即返回）。
          // 这里要等它：同一上下文随后可能就为复活新建页面，不能让延迟的结束动作落到新页面上
          if (activeRendererTracker) { try { if (await Promise.race([activeRendererTracker.reap(p), new Promise((r2) => setTimeout(() => r2('timeout'), 2500))]) === 'killed') logger.log('[idle  ] renderer reaped after page close'); } catch (e) {} } // v0.143 这里收掉的也记一行，和 reapPage 同一句文案
          pageEvicted = { url: evUrl, sx, sy, reason };
          logger.log('[idle  ] page evicted (' + reason + '):', String(evUrl).slice(0, 60));
        })(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('evict watchdog')), 15000)),
      ]);
    } catch (e) {
      // 看门狗/异常兜底：强制完成逐出（幂等——正常路径已完成时跳过）
      if (!pageEvicted) {
        try { if (cdp) cdp.detach().catch(() => {}); } catch (e2) {}
        cdp = null;
        const p = page; page = null;
        if (p) { try { p.close().catch(() => {}); } catch (e3) {} }
        closeFrontPage(); // v0.122 让出页面时一并收拾空白页
        reapPage(p); // v0.136
        pageEvicted = { url: evUrl || 'about:blank', sx: 0, sy: 0 };
        logger.log('[idle  ] evict forced:', String(evUrl).slice(0, 60), String(e && e.message).slice(0, 40));
      }
    } finally {
      evicting = false;
      livePages.delete(ws); // v0.110 页面已让出名额
    }
  };
  const revivePage = async () => {
    if (evictDone) { try { await evictDone; } catch (e) {} } // v0.110 让出页面的动作在途：先等它收尾
    if (!pageEvicted || dead) return;
    const ev = pageEvicted; pageEvicted = null;
    const t0 = Date.now();
    // v0.110 重新拿页面名额（超出上限时先释放最久没有输入的其他会话的页面）；排队超时则保持
    //"页面已让出"，下一次交互再试
    if (!(await admitLivePage(ws, liveRec))) { pageEvicted = ev; throw new Error('page cap queue timeout'); }
    if (dead) { livePages.delete(ws); return; } // v0.134 排队期间会话已结束：不再建页面
    // v0.149 因久无输入让位的页面恢复时提示一声：重建要两三秒，这段时间访客看到的是停在原处的旧画面
    //（访客端 prod 模式下 1.5 秒才显示提示，与“访客回来”那条恢复路径同一种提示）
    const restoring = ev.reason === 'idle';
    if (restoring) { try { sendJson({ type: 'busy', text: '正在恢复页面…' }); } catch (e) {} }
    try {
      // 同一 BrowserContext 内重建页面——cookie/localStorage 原样存活（登录态不掉）
      if (!reviveSource) throw new Error('no revive source');
      page = reviveSource.context ? await reviveSource.context.newPage() : await reviveSource.browser.newPage();
      trackDocLoad(page);
      // v0.136 复活出来的新页面不经 openPage（保持 v0.125 的复活路径一字不动）——它对应不上渲染进程，关闭时不收尾
      closeFrontPage(); // v0.122 复活的是新页面，按前台处理
      domExposed = false; // exposeFunction 绑定到页面实例，须对新页面重挂
      if (attachPageRuntime) await Promise.race([
        attachPageRuntime(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('attachPageRuntime timeout (revive)')), 15000)),
      ]);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewW, height: viewH, deviceScaleFactor: DPR, mobile: false }).catch(() => {});
      // v0.114：重建的页面沿用会话的访客颜色偏好（媒体仿真绑定在页面实例上，新页面要重设）
      if (visitorScheme) await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: visitorScheme }] }).catch(() => {});
      // v0.177 新文档一开头就在页顶，页面辅助脚本却是文档一开始就装上的（attachPageRuntime 里的 evaluateOnNewDocument）：每秒一次的
      // 兜底上报落在“文档已经开始、还没滚回原位置”之间就把页顶报给访客——访客的镜像先被拽到页顶、紧接着被拽回来。平时这段只有
      // 几十毫秒（导航到 DOMContentLoaded 的时长），机器慢时几百毫秒。这期间的上报扣住；滚回原位置之后再报，位置与去重键相同，照旧不下发
      scrollHold++;
      try {
        await gotoDoc(page, ev.url).catch(() => {});
        try { await page.evaluate((x, y) => window.scrollTo(x, y), ev.sx, ev.sy); } catch (e) {}
      } finally { scrollHold--; }
      if (mode === 'dl') startDlMirror(); else if (mode === 'dom' || mode === 'frame') await startDomMirror().catch(() => {});
      pageReady = true; pageReadyAt = Date.now(); // v0.110
      try { if (activeRendererTracker) activeRendererTracker.identifyLater(page); } catch (e) {} // v0.143 复活出来的页面同样要认
      logger.log('[idle  ] revived in', Date.now() - t0, 'ms ->', String(ev.url).slice(0, 60));
      armIdleEvict();
    } finally {
      if (restoring) { try { sendJson({ type: 'busy', text: '' }); } catch (e) {} }
    }
  };

  // ===== DL 模式（Display-List 指令流）：采集 → diff → 下发 =====
  // v2：MutationObserver 增量门（页面无变化时 collector 立即 skip）+ 空闲自适应间隔
  // v5：collector 改报部分帧（items 只含本拍变化项）——服务端持全量 dlItems 合并；
  //     partial===false 为全量对账（重建状态 + full 帧）；新增滚动下发与 hit 表透传
  let dlTimer = null, dlPrev = null, dlFirst = true, dlBusy = false, dlSkip = 0, dlUrl = '';
  const dlItems = new Map(); // id → item：服务端全量状态（部分帧合并/对账基准）
  let dlSx = null, dlSy = null; // 上一拍滚动位置基线（导航/停止时重置，重置后首拍只定基线不下发）
  function startDlMirror() {
  if (XY_A_ROUTE) { try { const __u = (typeof page !== 'undefined' && page && page.url) ? page.url() : ORIGIN_URL; skpBridge.start(__u, (obj) => sendJson(obj)); } catch (eA) { logger.log('[skp-bridge] start err', eA.message); } }
    if (dlTimer) return;
    const tickDl = async () => {
      if (dlBusy || !page || dead || mode !== 'dl') return { skipped: true };
      dlBusy = true;
      try {
        // v4：导航检测——URL 变了(含 302 弹回)就重置为全量帧，客户端 store 清空重建
        let curUrl = '';
        try { curUrl = page.url(); } catch (e) {}
        if (curUrl && dlUrl && curUrl !== dlUrl) {
          dlFirst = true; dlPrev = null;
          dlItems.clear(); dlSx = null; dlSy = null; // v5：全量状态与滚动基线一并重置
        }
        if (curUrl) dlUrl = curUrl;
        // P0-1：full 帧只由真全量产生——dlFirst 拍先强制 collector 本拍全量（overflow → partial===false）
        if (dlFirst) await page.evaluate('window.__xyDlOverflow = true').catch(() => {});
        const data = await page.evaluate(`(${DL_COLLECTOR})(${viewW}, ${viewH})`);
        // v5 滚动下发：与上一拍基线不同才发 dlscroll（skip 帧也可能是纯滚动，故在 skip 判定前）
        if (data && Number.isFinite(data.sx) && Number.isFinite(data.sy)) {
          if (dlSx !== null && dlSy !== null && (data.sx !== dlSx || data.sy !== dlSy)) {
            if (mode !== 'dl') return { skipped: true }; // P1-2：在飞复检——采集期间可能已停止/切模式
            sendJson({ type: 'dlscroll', sx: data.sx, sy: data.sy });
          }
          dlSx = data.sx; dlSy = data.sy;
        }
        if (!data || data.skip || !Array.isArray(data.items)) return { skipped: true };
        // P0-1：dlFirst 拍必须拿到真全量（partial===false）才允许发 full；异常时本拍不发任何 dl 帧，
        // dlFirst 保持 true 下一拍重试
        if (dlFirst && data.partial !== false) return { skipped: true };
        const isFull = dlFirst; // 到这里 dlFirst 为真 ⟺ collector 报了真全量
        // P0-2：普通对账拍（partial===false，含 scroll 触发的 overflow）不再当 full——不清 dlPrev、
        // 不置 dlFirst，kind 保持 'patch'，由 hash 二道过滤只发真正变化的 items；dlPrev 清空仅在
        // URL 变化分支发生。dlItems 仍按对账重建（服务端全量状态基准）
        if (data.partial === false) dlItems.clear();
        // v5：removed 由 collector 直接上报；先删后放（同 id 重现时保留新版本）
        const removed = Array.isArray(data.removed) ? data.removed : [];
        for (const id of removed) dlItems.delete(id);
        const proxyIt = (it) => {
          for (const op of it.ops) if (op && op.a === 'im' && op.src && /^https?:/.test(op.src)) { op.src = absToProxy(op.src) || op.src; }
        };
        const cur = new Map(); const changed = [];
        if (dlPrev === null) {
          // P2：dlPrev===null ⟺ 本拍必 full——跳过逐项 stringify+hash，全部视为 changed
          for (const it of data.items) { proxyIt(it); changed.push(it); }
        } else {
          // hash 第二道过滤（collector 已只报变化，防同内容重复下发）；hit 原样参与透传与 hash
          // 报到即记 hash：未变化项保留在 dlPrev，防后续对账拍重复下发
          for (const it of data.items) {
            let h = 0; const s1 = JSON.stringify(it.ops) + '|' + JSON.stringify(it.hit || 0);
            for (let i = 0; i < s1.length; i++) h = (h * 31 + s1.charCodeAt(i)) | 0;
            cur.set(it.id, h);
            if (dlPrev.get(it.id) === h) continue;
            proxyIt(it);
            changed.push(it);
          }
        }
        // P0-3：400 上限只限 patch（full 帧不设限）；patch 截断时只把实际发送的 items 留在 dlPrev
        //（被截掉的不记 hash——下一拍 hash 不同自然重发）
        if (!isFull && changed.length > 400) {
          try { logger.log('[dl   ] frame items overflow:', changed.length, '-> capped at 400'); } catch (e) {}
          const dropped = changed.slice(400);
          changed.length = 400;
          for (const it of dropped) cur.delete(it.id);
        }
        dlPrev = cur; // full 拍为空 Map：下一拍起走 hash 过滤
        for (const it of data.items) dlItems.set(it.id, it); // 与 changed 同引用，proxy 转换已生效
        if (!changed.length && !removed.length && !isFull) return {};
        if (mode !== 'dl') return { skipped: true }; // P1-2：在飞复检——发送前确认仍在 dl 模式
        let dlFonts = null;
        if (isFull && Array.isArray(data.fonts) && data.fonts.length) {
          dlFonts = data.fonts.map((f) => { try { return { fam: f.fam, w: f.w, u: absToProxy(f.u) || f.u }; } catch (e) { return f; } });
        }
        sendJson({ type: 'dl', kind: isFull ? 'full' : 'patch', w: data.w, h: data.h, base: data.base, items: changed, removed, fonts: dlFonts });
        dlFirst = false; // P0-1：仅真 full 帧发出后才清
        return {};
      } catch (e) { return { skipped: true }; }
      finally { dlBusy = false; }
    };
    const step = () => {
      tickDl().then((r) => {
        dlSkip = r && r.skipped ? dlSkip + 1 : 0;
        const delay = dlSkip > 12 ? 2000 : (dlSkip > 6 ? 1000 : 500);
        dlTimer = setTimeout(step, delay);
      }, () => { dlTimer = setTimeout(step, 500); });
    };
    step();
  }
  // v6: 输入回显桥——把 activeElement 的 value 写进 data-xydl-val 属性，MutationObserver 即触发该元素重采
  const __xyDlEchoVal = async (pg) => {
    try {
      await pg.evaluate("(() => { const a = document.activeElement; if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.value) a.setAttribute('data-xydl-val', String(a.value).slice(0, 120)); })()");
    } catch (e) {}
  };

  function stopDlMirror() {
    if (XY_A_ROUTE) skpBridge.stop();
    if (dlTimer) { clearTimeout(dlTimer); dlTimer = null; }
    dlPrev = null; dlFirst = true; dlSkip = 0;
    dlItems.clear(); dlSx = null; dlSy = null; // v5：全量状态与滚动基线一并清空
    sendJson({ type: 'dl', kind: 'off' });
  }

  // v0.107 to 指定时只发给该连接（恢复链路的首帧、握手类应答）；否则广播给会话的全部标签页
  const sendJson = (o, to) => {
    if (to) { try { if (to.readyState === 1) to.send(JSON.stringify(o)); } catch (e) {} return; }
    if (ws.readyState === 1) ws.send(JSON.stringify(o));
  };

  // 逻辑会话终止时清理；普通 WS 断线由 SessionStore 保留到恢复或过期。
  // setup 期间也要登记清理，避免浏览器晚启动后泄漏。
  let dead = false;
  // v0.150 共看：本会话此刻是不是某个共用页的订阅者。{ entry, sub, end }——end(why) 把等在订阅上的会话放行
  //（fork 它要操作了；host 共用页没了；gone 访客走了）
  let sharedWatch = null;
  // v0.151 访客要操作了、自己的页面还在建：这期间他还看着共用页（宿主的输出照常转发），自己的页面发首帧之前才退订（见 releaseSharedHold）。
  // { entry, sub }；sub.forking 置位——登记处数“有人看”时不算他（见 lib/shared-page.js 的 viewerCount）
  let sharedHold = null;
  const releaseSharedHold = () => { const h = sharedHold; if (!h) return; sharedHold = null; try { sharedPages.leave(h.entry, h.sub); } catch (e) {} };
  // v0.151 本会话是从共用页分叉出来的、页面还没建好：名额闸门里的提示说“正在为你打开页面”，不带“排队恢复”的字样，也不断输入
  let sharedForking = false;
  const endSharedWait = (why) => { const w = sharedWatch; if (w) { try { w.end(why); } catch (e) {} } releaseSharedHold(); };
  let setupStage = 'browser'; // v0.137 建会话走到哪一步（browser / navigation / page）：失败时告知宿主（config.onSessionFailure）
  let helloIv = null;
  let lastAliveAt = Date.now(); // v0.30 ws 活性
  let lastCssSig = null; // 样式表集合指纹（1Hz 兜底比对；每次全量快照后置 null 重定基线）
  let lastCssSent = null; // v0.17 带宽：最近一次快照下发 css（相同则省略；hello/恢复后置 null 必发全量）
  let driftStreak = 0, lastDriftHeal = 0; // v0.18 分歧自愈：连续漂移计数与限频
  let lastSnapServerEls = null, driftHealFails = 0, driftMuteUntil = 0; // v0.56：快照口径基准 + 自愈熔断
  let lastCleanAt = 0; // v0.77：连续干净窗口起点（熔断计数衰减用）
  let xframeSecret = null; // v0.25 跨源 iframe 资产代理的会话作用域密钥
  // v0.64 接入向导: 被拦资源域收集——布局漂移的根因是源站资源被拦致渲染
  // 不完整(实测 ruanyifeng 图床被拦 → 偏移 173px), 拦截日志里就有答案。
  // 只做发现+建议, 不自动放行(白名单边界不因流量自主扩大)
  const blockedOrigins = createBlockedOriginTracker({ topN: 10 });
  let xframeBusy = false;
  let xframeTimer = null; // v0.26 跨源 iframe 周期刷新（变化推 outer 补丁）
  let cleanupPromise;
  let cancelHello = () => {};
  let graceT = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    dead = true;
    retainingPages.delete(retainRec); // v0.136
    if (graceT) { clearTimeout(graceT); graceT = null; }
    cancelHello();
    if (idleEvictT) { clearTimeout(idleEvictT); idleEvictT = null; } // v0.39 逐出定时器
    timers.clear();
    cleanupPromise = (async () => {
      sessions--;
      if (obfSess) obfSessions.delete(obfSess.sid);
      if (xframeSecret) xframeOrigins.delete(xframeSecret);
      if (xframeTimer) { clearInterval(xframeTimer); xframeTimer = null; }
      domActive = false;
      // pool-off 保持历史形态（page 与 browser 关闭并行发起——mock 编排按此时序
      // 编写，实测串行拆分会悬挂 close 等待链）；池化时只关上下文不关浏览器
      if (sessionRelease) {
        await Promise.allSettled([page?.close()]);
        reapPage(page); // v0.136 会话终局：上下文随即释放，收尾动作不会再落到别的页面上
        await sessionRelease();
      } else {
        await Promise.allSettled([page?.close(), sessionBrowser?.close()]);
        reapPage(page);
      }
      sessionUploads.clear();
      sessionDownloads.clear();
      if (browserCdpDetached) browserCdpDetached();
      await Promise.allSettled([
        sessionUploadDir ? fsp.rm(sessionUploadDir, { recursive: true, force: true }) : null,
        sessionDownloadDir ? fsp.rm(sessionDownloadDir, { recursive: true, force: true }) : null,
      ]);
      try { const s = blockedOrigins.summary(); if (s) logger.log('[policy] ' + s); } catch (e) {}
      try { const st = imagePlaceholder && imagePlaceholder.stats(); if (st && st.count) logger.log(`[imgph ] ${st.count} large images replaced by same-size placeholders (${st.savedBytes >= 1048576 ? Math.round(st.savedBytes / 1048576) + 'MB' : Math.max(1, Math.round(st.savedBytes / 1024)) + 'KB'} not decoded)`); } catch (e) {} // v0.156 本会话换成空白占位的大图：几张、省了多少解码
      closeFrontPage(); // v0.122 会话结束：关掉退后台用的空白页
      logger.log(`[sess  ] close (${sessions}/${MAX_SESSIONS})`);
    })();
    cleanupPromise.finally(() => cleanups.delete(cleanup)).catch(() => {});
    return cleanupPromise;
  };
  cleanups.add(cleanup);
  lifecycle.cleanup = cleanup;
  // v0.90 修正：v0.88 把宽限挂在了 session 'close'（终局事件）——socket 断开
  // 实际发的是 'detach'（SessionStore.attach 内 socket.once('close') → emit），
  // 导致宽限从未接管、终局清理也不跑，resume 管线半死 → SESSION_BUSY 死循环。
  // 现在拆开：detach（socket断）→ 宽限；close（终局）→ 立即 cleanup
  // v0.99: 断开宽限期内暂停源站页的 CSS 动画。访客已断开（关标签/跳走），页面却仍全速
  // 渲染（动画/轮播），每个离线会话白烧 0.3–0.7 个核长达 5 分钟。只暂停动画、不冻结页面
  // 生命周期：实测生命周期冻结后重页面解冻要数秒才恢复响应（:81 某大屏站点恢复快照 4.6 秒），
  // 而刷新/快速重连正是"断开→立刻恢复"，会被显著拖慢（表现为一刷新之后每步都慢约 5 秒）
  let gracePaused = false;
  const PAUSE_CSS = '*,*::before,*::after{animation-play-state:paused!important}';
  const PAUSE_INJECT = "(()=>{try{if(!document.getElementById('xy-grace-pause')){const s=document.createElement('style');s.id='xy-grace-pause';s.textContent='" + PAUSE_CSS + "';(document.head||document.documentElement).appendChild(s);}}catch(e){}})()";
  const PAUSE_REMOVE = "(()=>{try{const s=document.getElementById('xy-grace-pause');if(s)s.remove();}catch(e){}})()";
  // 摘除暂停样式：走注入时的同一 CDP 会话（命令有序，必排在注入之后）；不阻塞恢复链
  const resumeGracePage = async () => {
    if (!gracePaused) return true;
    gracePaused = false;
    if (!cdp) return true;
    try { await Promise.race([cdp.send('Runtime.evaluate', { expression: PAUSE_REMOVE }), new Promise((r2) => setTimeout(() => r2(null), 1500))]); } catch (e) {}
    return true;
  };
  ws.on('close', () => { livePages.delete(ws); endSharedWait('gone'); try { cleanup(); } catch (eC) {} }); // 终局：store过期/撤销/关停
  ws.on('detach', () => { endSharedWait('gone'); if (XY_A_ROUTE) skpBridge.stop(); // A-route
    try { if (canvasTimer) { clearInterval(canvasTimer); canvasTimer = null; } } catch (e) {}
    if (!dead && !graceT && cdp && page) {
      gracePaused = true;
      try { cdp.send('Runtime.evaluate', { expression: PAUSE_INJECT }).catch(() => {}); } catch (e) {}
    }
    // v0.107 保留期 0 = 不按时间回收页面（访客没关页面就不丢会话），由会话满额淘汰/显式释放收口
    if (!dead && !graceT && GRACE_MS > 0) graceT = setTimeout(() => { graceT = null; try { cleanup(); } catch (e2) {} }, GRACE_MS);
    armRetainEvict(); // v0.110 断线保留期：到点释放页面，只留登录态（访客回来透明复活）
  });
  ws.on('error', () => {});
  // v0.30 会话活性探测：浏览器页销毁后 TCP 半开不触发 close（既有缺陷，
  // 一会话一浏览器时靠 MAX_SESSIONS 冗余掩盖；池化后会占死池位）。
  // 1s 轮询：readyState≥2 直调 cleanup；协议 ping 探活，15s 无活性兜底。
  ws.on('pong', () => { lastAliveAt = Date.now(); });
  // 仅池化模式创建（空转 interval 会吊住"无句柄自然退出"的测试进程——CI
  // 语法 job 实测卡死；pool-off 路径与历史行为完全同构）
  if (browserPool) {
    // 收割条件：readyState=3（握手完毕）且连续 3 次轮询（3s）close 事件仍未
    // 发出——只收"漏发 close"的僵死 socket。readyState=2（客户端主动断连握手
    // 进行中）不干预：close 事件会自然发出走既有清理/宽限链路（恢复测试的
    // 主动断连-重连即此形态，2CPU 下立即 terminate 会掐断恢复窗口）
    let closedTicks = 0;
    let silentLogged = false, closedLogged = false;
    timers.setInterval(() => {
      if (dead) return;
      if (ws.readyState === 3) {
        closedTicks++;
        if (closedTicks >= 3 && !closedLogged) {
          // v0.99: 会话包装对象的 readyState=3 是"已断开、宽限期内"的常态，不是漏发 close
          // 的僵死 socket；此前每秒一行刷满整个宽限期，且 terminate 是空操作。只记一次
          closedLogged = true;
          logger.log('[sess  ] detached (grace window)');
        }
        return;
      }
      closedTicks = 0; closedLogged = false;
      if (Date.now() - lastAliveAt > 15000) {
        // v0.99: 此前每秒一行刷屏，且 ws 是会话包装对象（terminate 是空操作）——真正
        // 的探活/回收在 SessionStore 的心跳与"沉默接管"里，这里只观测、只记一次
        if (!silentLogged) { silentLogged = true; logger.log('[sess  ] client silent (no messages 15s)'); }
        return;
      }
      silentLogged = false;
      try { ws.ping(); } catch (e) {}
    }, 1000);
  }

  // 会话源站：宿主的代理层转发时注入 x-rbi-origin（受信内网头）；直连演示用 ORIGIN_URL
  const sessionOrigin = req.rbiOrigin || ORIGIN_URL;
    let sessHelpers;
    try { sessHelpers = pageHelpersFor(new URL(sessionOrigin).origin); }
    catch (e) { sessHelpers = pageHelpersFor(ORIGIN_BASE.origin); }
    logger.log('[sess  ] origin =', sessionOrigin);
    let prodMode = (sessionOrigin !== ORIGIN_URL) || config.presentation === 'embedded'; // 网关模式/专用实例：访客端隐藏演示壳，只呈现业务页面
    sessionProdView = prodMode; // v0.124

  // 交互后的节流全量重同步定时器
  let domResyncTimer = null;
  // 动画/悬停跟随：脏区域差分循环（仅 frame 模式）
  let diffTimer = null, diffBusy = false, diffTick = 0;
  // v3 dom 模式：canvas 元素按需捕获 / 结构补丁合并窗 / 滚动同步去重
  let canvasTimer = null;
  let titleTimer = null; // v0.72 title 持续同步（SPA 路由切换跟随）
  let structTimer = null; const structBuf = new Map();
  // v0.119 结构补丁的合并窗(毫秒)：按“距上一批发出过了多久”节流，见 __xyPatch 里的批处理定时器
  const STRUCT_MERGE_MS = 150;
  let structSentAt = -Infinity;
  const lastPatchSent = new Map();
  let lastScrollKey = '';
  let lastClientScrollAt = 0; let scrollEchoKeys = []; // v0.120 回声过滤：客户端最近上报过的位置键
  // v0.179 位置键的写法两边统一：访客端上报的 inner 条目是 {id, top, left}、只带这次滚的那个容器，页面上报的 scrollers 条目还带 path、
  // 按文档序列出所有滚过的容器——此前两边直接比 JSON，内部有滚动容器的页面上永远对不上，每秒一次的兜底上报每秒都往下发；
  // 它带着旧位置落到“镜像已经动了、滚动事件还没派发到访客端监听”的那一段里，镜像就被拽回去。只比页面位置和各容器的编号与位置
  const scrollKeyOf = (x, y, list) => {
    const out = [];
    for (const s of (Array.isArray(list) ? list : [])) {
      const tuple = Array.isArray(s);
      const id = tuple ? s[0] : (s && typeof s === 'object' ? (s.id !== undefined ? s.id : s.path) : undefined);
      if (id === undefined || id === null) continue;
      out.push([id, Math.round(Number(tuple ? s[1] : s.top) || 0), Math.round(Number(tuple ? s[2] : s.left) || 0)]);
    }
    out.sort((a, b) => (a[0] > b[0] ? 1 : a[0] < b[0] ? -1 : a[1] - b[1] || a[2] - b[2]));
    return (Number(x) || 0) + ',' + (Number(y) || 0) + '|' + JSON.stringify(out);
  };
  let lastScrollPos = { sx: 0, sy: 0 }; // v0.143 最近一次同步过的窗口滚动位置（页面滚动钩子与客户端上报都记）：名额淘汰不读页面，恢复时回到这里
  let scrollHold = 0; // v0.177 大于 0：让出后重建的页面还没滚回访客的位置（见 revivePage），这期间页面上的滚动上报不下发
  let navOrigins = null; // v0.30 伪路由：requestOrigins 构建后回填（作用域桥接）
  let pendingNav = null; // v0.99: 握手深链导航的在途 Promise——resume 链先等它落地再发 meta/快照
  // v0.99 切页稳定门：导航/路由切换后等源站 DOM 短暂静止再拍全量快照（最多 maxMs），
  // 避免把过渡中间态（侧栏卸载、骨架屏、空地图）拍成整页；等待期间结构补丁不下发
  let settleHold = false;
  const waitSettled = async (quietMs, maxMs) => {
    const t0 = Date.now(); let last = null, lastCh = t0;
    try {
      while (Date.now() - t0 < maxMs) {
        const sig = await withTimeout(quickDomSig(page), 400, 'settle').catch(() => null);
        const now = Date.now();
        const key = sig ? sig.url + '|' + sig.els + '|' + sig.len + '|' + sig.vals : null;
        if (key !== last) { last = key; lastCh = now; }
        else if (now - lastCh >= quietMs) return 'quiet';
        await new Promise((r2) => setTimeout(r2, 90));
      }
    } catch (e) {}
    return 'timeout';
  };
  // v0.178 收 DOM 模式（options.collector）：这个引擎实例不对人，宿主（采集服务）连接进来只为收一份去掉脚本的整页 DOM。
  //   collector  宿主为这个会话给的东西（见下面等 hello 之后那处）：{ storage, data }；宿主不放行的会话不建立
  //   页面里的数据请求不发给源站：fetch / xhr / SSE / WebSocket 一律交给宿主的 data 答复（宿主拿真凭证去取，把结果喂回来），
  //   浏览器里只有 storage 里预置的替身凭证。collect 消息 = 等页面静止再拍一张全量快照（见 handleCommand）
  let collector = null;
  let bridgeIn = 0, bridgeSeq = 0, bridgeLastAt = 0; // 在途的回灌数、累计次数、最近一次回灌开始或结束的时刻
  let collecting = false; // 正在收（等页面静止 + 拍快照）：这期间页面不按闲置让出（见 evictIdlePage）
  // 收 DOM 的页面开场前的两件事：① 页面自己的网络请求不经过服务工作线程（工作线程里发出的请求不在拦截范围里，会绕过宿主直接去源站）；
  // ② 页面脚本开始跑之前把宿主给的本地存储写好（按页面登记 evaluateOnNewDocument，新页面要再做一次；只在会话源站的文档里写）。
  // 首次装配时宿主还没给数据，这次调用发生在等 hello 之后；重建页面时在装配里再调一次
  const seedStorage = async () => {
    if (!collector || !page) return;
    if (cdp) { try { await cdp.send('Network.setBypassServiceWorker', { bypass: true }); } catch (e) {} }
    if (typeof page.evaluateOnNewDocument !== 'function') return;
    const entries = collector.storage;
    if (!entries || !Object.keys(entries).length) return;
    try {
      await withTimeout(page.evaluateOnNewDocument((org, kv) => {
        try { if (location.origin !== org) return; for (const k of Object.keys(kv)) localStorage.setItem(k, kv[k]); } catch (e) {}
      }, new URL(sessionOrigin).origin, entries), 3000, 'seed');
    } catch (e) { logger.log('[collect] storage not seeded: ' + String(e && e.message).slice(0, 80)); }
  };
  const bridgeIsPreflight = (r) => { try { return r.method() === 'OPTIONS' && !!r.headers()['access-control-request-method']; } catch (e) { return false; } };
  // 页面发来的数据请求交给宿主答复。跨源接口的预检（OPTIONS）由引擎自己回：放行只是让浏览器把实际请求发出来，
  // 发不发给源站仍由宿主决定。WebSocket 没法“答复”，直接断开（收 DOM 的页面里没有流）
  const bridgeAnswer = (r) => {
    let headers = {};
    try { headers = r.headers() || {}; } catch (e) {}
    const type = r.resourceType();
    if (type === 'websocket') { logger.log('[collect] websocket refused ' + mirrorSafeUrl(r.url())); try { r.abort('blockedbyclient').catch(() => {}); } catch (e) {} return; }
    if (bridgeIsPreflight(r)) {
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
    const reply = (status, body, extra) => {
      try { r.respond({ status, headers: Object.assign({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, cors, extra || {}), body }); }
      catch (e) { try { r.abort('failed').catch(() => {}); } catch (e2) {} }
    };
    let body = null;
    try { body = r.postData(); } catch (e) {}
    if (typeof body === 'string' && body.length > COLLECT_BODY_MAX) { reply(413, ''); return; }
    const call = { method: r.method(), url: r.url(), headers, type, body: typeof body === 'string' ? body : null };
    bridgeIn++; bridgeSeq++; bridgeLastAt = Date.now();
    const t0 = Date.now();
    let outcome = 'error';
    const finish = () => { bridgeIn--; bridgeLastAt = Date.now(); try { logger.log('[collect] ' + call.method + ' ' + mirrorSafeUrl(call.url) + ' -> ' + outcome + ' +' + (Date.now() - t0) + 'ms'); } catch (e) {} };
    Promise.resolve().then(() => withTimeout(Promise.resolve(collector.data(call)), config.collector.bridgeTimeoutMs, 'bridge'))
      .then((res) => {
        if (!res || typeof res !== 'object') { outcome = 'denied'; reply(403, ''); return; }
        outcome = 'answered';
        const h = {};
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (COLLECT_SKIP_HEADERS.has(String(k).toLowerCase())) continue;
          h[k] = v;
        }
        let b = res.body;
        if (b !== undefined && b !== null && typeof b !== 'string' && !Buffer.isBuffer(b)) b = JSON.stringify(b);
        reply(Number(res.status) || 200, b === undefined || b === null ? '' : b, h);
      }, (e) => {
        outcome = e && /timeout/.test(String(e && e.message)) ? 'timeout' : 'failed';
        reply(outcome === 'timeout' ? 504 : 502, '');
      })
      .then(finish, () => { outcome = 'error'; reply(502, ''); finish(); }); // 上面两步里不会再抛；真抛了也不让它成为没人接的拒绝
  };
  // 等页面静止：在途的数据回灌都回来了、最近 quietMs 没有新的回灌、DOM 也 quietMs 没变。页面一直不静止时最多等 maxWaitMs。
  // 两个窗口从各自的最后一次动静起同时计（数据回来 DOM 才会动，分先后各等一遍是白等一遍）。
  // 返回 'quiet'（静止了）或 'timeout'（等满了）
  const collectorSettle = async (quiet) => {
    const want = Math.min(config.collector.maxWaitMs, Math.max(config.collector.quietMs, Number.isFinite(quiet) ? Math.round(quiet) : 0));
    const t0 = Date.now();
    let lastKey = null, lastCh = t0, how = 'timeout';
    while (Date.now() - t0 < config.collector.maxWaitMs) {
      const sig = await withTimeout(quickDomSig(page), 400, 'settle').catch(() => null);
      const now = Date.now();
      const key = sig ? sig.url + '|' + sig.els + '|' + sig.len + '|' + sig.vals : null;
      if (key !== lastKey) { lastKey = key; lastCh = now; }
      if (bridgeIn === 0 && now - lastCh >= want && now - bridgeLastAt >= want) { how = 'quiet'; break; } // 还有回灌没回来、或它刚回来：不算静止
      const gap = Math.max(lastCh, bridgeLastAt) + want - now;
      await new Promise((r2) => setTimeout(r2, Math.max(15, Math.min(60, bridgeIn > 0 ? 60 : gap, config.collector.maxWaitMs - (now - t0)))));
    }
    logger.log('[collect] settle ' + how + ' ' + (Date.now() - t0) + 'ms (quiet ' + want + 'ms, data calls ' + bridgeSeq + ')');
    return how;
  };
  // v0.103 访客环境模拟：服务端页面的语言区域、界面语言、时区跟随访客。访客 hello 带上
  // lang/langs/tz；返回 true 表示本会话首次或发生了变化（调用方据此决定是否让页面重新引导）
  let visitorEnvKey = '';
  const applyVisitorEnv = async (m) => {
    if (!page || !cdp || !m || typeof m !== 'object') return false;
    const lang = String(m.lang || '').trim().slice(0, 35);
    const langs = String(m.langs || '').trim().slice(0, 200);
    const tz = String(m.tz || '').trim().slice(0, 64);
    if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang)) return false;
    const key = lang + '|' + langs + '|' + tz;
    if (key === visitorEnvKey) return false;
    let changed = false;
    try { await cdp.send('Emulation.setLocaleOverride', { locale: lang }); changed = true; } catch (e) {}
    try { if (/^[A-Za-z]+(_[A-Za-z0-9+]+)*(\/[A-Za-z0-9_+\-]+){1,2}$/.test(tz)) { await cdp.send('Emulation.setTimezoneOverride', { timezoneId: tz }); changed = true; } } catch (e) {}
    if (changed) {
      try {
        // 界面语言与 Accept-Language 跟随访客；UA 字符串与客户端提示原样带回，避免误改 UA 指纹
        // v0.133 UA / 客户端提示只取决于浏览器实例：同一台浏览器只读一次（此前每个会话都要多一次页面求值往返）
        let uaInfo = uaInfoCache.get(page.browser());
        if (!uaInfo) {
          uaInfo = await page.evaluate(async () => {
            const out = { ua: navigator.userAgent, meta: null };
            try {
              if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
                const hi = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'fullVersionList', 'wow64']);
                out.meta = { brands: navigator.userAgentData.brands, fullVersionList: hi.fullVersionList, platform: navigator.userAgentData.platform, platformVersion: hi.platformVersion, architecture: hi.architecture, model: hi.model, mobile: navigator.userAgentData.mobile, bitness: hi.bitness, wow64: hi.wow64 };
              }
            } catch (e) {}
            return out;
          });
          try { uaInfoCache.set(page.browser(), uaInfo); } catch (e) {}
        }
        const acc = /^[A-Za-z0-9,;=\.\-]{1,200}$/.test(langs) ? langs : lang;
        await cdp.send('Emulation.setUserAgentOverride', Object.assign({ userAgent: uaInfo.ua, acceptLanguage: acc }, uaInfo.meta ? { userAgentMetadata: uaInfo.meta } : {}));
      } catch (e) {}
      visitorEnvKey = key;
      logger.log('[env   ] visitor lang=' + lang + ' tz=' + (tz || '-'));
    }
    return changed;
  };
  // v0.114 访客深色模式：现代站点的深色主题通常是脚本启动时按 prefers-color-scheme 决定
  //（给 <html> 写 color-scheme/主题类），样式表里再配 @media (prefers-color-scheme: dark)。
  // 服务端浏览器默认浅色，快照因此定格在浅色——访客开着深色模式看到的镜像仍是白底
  //（news.qq.com 实测：源站正文 rgb(20,20,20)，镜像 #fff，录像逐帧 90% 像素不同）。
  // 把访客偏好作为媒体仿真加到会话页上（与 v0.103 的区域/时区同一时机：先于首跳导航）。
  // 热页是默认浅色下引导的：访客要深色就必须重新引导一遍（返回 true），否则只拍快照。
  // 页面不在（已让出）时只记账，revive 时在 goto 之前补上仿真。
  let visitorScheme = '';
  const applyVisitorScheme = async (m) => {
    if (!m || typeof m !== 'object') return false;
    const want = (m.dark === 1 || m.dark === true || m.dark === '1' || m.dark === 'dark') ? 'dark' : 'light';
    const prev = visitorScheme || 'light';
    visitorScheme = want;
    if (!page || !cdp) return false;
    try { await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: want }] }); } catch (e) { return false; }
    if (prev !== want) logger.log('[env   ] visitor color-scheme=' + want + ' (page booted as ' + prev + ')');
    return prev !== want;
  };
  let statLastChunks = 0;
  let canvasSigsReset = null; // 全量重同步后 canvas 捕获基准失效（画面已变）
  let repairTimes = null; // v0.37 定点修复限频窗口（10s 滑动）
  // 消息队列必须先于一切 await 挂上：ws 库不缓存无监听期间到达的消息，
  // 冷启动（Chrome 拉起数秒）期间的 hello/mode 一旦错过就永久丢失
  const queue = [];
  let dispatchReady = false;
  const handleCommand = async (m) => {
    // 重命令滑窗限流：mode/repaint/navigate/history 每条触发全量快照/全页截图/
    // 回源导航（CPU/带宽放大面），repair/fp 触发页内遍历。实测 200 条合法 mode
    // 洪发把 cmdChain 占死 20s+（基线 ping 1ms → 20s 无响应）——单连接可用性剥夺。
    // 分组限频：会话级滑窗，超出丢弃并回 RATE 错误；轻命令（ping/mouse/scroll）不受限
    if (m && typeof m === 'object') {
      const now = Date.now();
      if (HEAVY_CMDS_HARD.has(m.type)) {
        heavyHardRing = heavyHardRing.filter((t2) => now - t2 < HEAVY_WIN_MS);
        if (heavyHardRing.length >= HEAVY_HARD_MAX) { sendJson({ type: 'error', code: 'RATE', msg: '操作过于频繁，请稍后再试' }); return; }
        heavyHardRing.push(now);
      } else if (HEAVY_CMDS_SOFT.has(m.type)) {
        heavySoftRing = heavySoftRing.filter((t2) => now - t2 < HEAVY_WIN_MS);
        if (heavySoftRing.length >= HEAVY_SOFT_MAX) { sendJson({ type: 'error', code: 'RATE', msg: '操作过于频繁，请稍后再试' }); return; }
        heavySoftRing.push(now);
      }
    }
    // v0.39 空闲逐出后的透明复活：除 ping 外的任何命令先复活（客户端周期
    // ping 每 10s 一次——若触发复活则逐出永不生效）
    if ((pageEvicted || evicting) && m && m.type !== 'ping') { // v0.110 让出页面的动作在途也要走复活
      // v0.131 页面因“访客不在”（后台太久 / 空闲）被释放时，管家类消息（对账应答 fp、定点修复 repair、
      // 全量重同步 mode…）不复活：它们不代表访客在场。此前 v0.76 的持续对账每 45s 发一次 fp-req，后台标签页
      // 的应答到达即复活页面，而后台计时没重置 → 下一秒又被释放 → 新快照再排一次对账……线上实测 22 秒内
      // 源站页面重建 6 次。访客回来（心跳 vis=visible → showPage）或真实输入到来时再复活
      if (!messageRevivesPage(m.type, pageEvicted, evicting, visitorVis.hidden)) {
        if (!keepoutLogged) { keepoutLogged = true; logger.log('[idle  ] page released while visitor away: drop ' + m.type); }
        return;
      }
      logger.log('[idle  ] revive by msg:', m.type);
      try { await revivePage(); } catch (e) { livePages.delete(ws); logger.log('[idle  ] revive fail:', e && e.message); }
    }
    // v0.122 访客可见性：心跳带 vis；非被动类消息一律视为访客在场，页面若已退到后台先置回前台再处理
    if (visitorVis.onMessage(m.type, m.vis, Date.now()) === 'show') { try { await showPage(); } catch (e) {} }
    switch (m.type) {
          case 'ping': {
            sendJson({ type: 'pong', t: m.t });
            // v0.21 RUM：客户端 10s 心跳携带真实会话性能数据（帧时间/交互延迟/
            // 字节分布），落日志聚合（[rum] 行）；sendBeacon 尾包走 POST /rum
            if (m.rum && typeof m.rum === 'object') {
              try { logger.log('[rum] ' + JSON.stringify(m.rum)); } catch (e) {}
            }
            // v0.18：分歧检测（Timelapse/Dolos 思想）——客户端 ping 携带镜像元素
            // 指纹，与源站比对；持续漂移两拍且距上次自愈 >10s → 自动全量重同步。
            // 把"镜像悄悄坏了"变成"自愈+可观测"（sstats 前打一行日志）
            if (m.fp !== undefined && Number.isFinite(m.fp) && mode === 'dom' && domActive && !dead) {
              try {
                const liveFp = await page.evaluate(() => document.body.getElementsByTagName('*').length - document.body.querySelectorAll('script, noscript, template, [data-xy-space]').length);
                // v0.56 口径：实时数与快照基准差在 5% 内（轮询正常演进）用快照基准；
                // 大跳变（导航/大块渲染）仍用实时数
                // v0.86: live 与快照基准差 >5% = 页面自身剧烈演化中（骨架↔列表
                // 切换/流式渲染，/projects 实测 live=5140 snapBase=245 震荡）——补丁
                // 通道在追，拿 live 判镜像漂移必然误伤（镜像永远落后一个补丁 RTT，
                // self-heal 全量重拍循环 = "一直刷新"根因之二）。漂移检测只对
                // "页面静止（live≈snapBase）但镜像没跟上"的场景有意义
                if (lastSnapServerEls !== null && Math.abs(liveFp - lastSnapServerEls) > liveFp * 0.05) break;
                const srvFp = (lastSnapServerEls !== null) ? lastSnapServerEls : liveFp;
                const drift = Math.abs(srvFp - m.fp);
                // v0.77：阈值 2%→8%（下限 4）+ streak≥3 + 30s 间隔——轮询/流式
                // 页（beacon 事件列表 7↔8 行震荡）补丁在途滞后即假漂移，旧参数
                // 每 10s 全量重拍 = 周期性整树重建（用户视角"白一下"+卡）。真
                // 失步（结构性）通常是大差额，8% 依然秒抓
                if (drift > Math.max(4, srvFp * 0.05)) {
                  driftStreak++;
                  if (driftStreak >= 2 && Date.now() - lastDriftHeal > 10000) {
                    // v0.56 熔断：短窗内多次自愈未收敛 = 系统性口径差（快照就不含
                    // 那部分元素）。此时重拍永远无法收敛，只会把页面打成 10s 一次
                    // 整树重建（beacon 实测 snaps 每 10s +1，完全不可用）——静默
                    // 5 分钟，补丁通道继续保鲜内容
                    if (driftHealFails >= 3 && Date.now() < driftMuteUntil) { driftStreak = 0; break; }
                    if (Date.now() - lastDriftHeal < 120000) driftHealFails++;
                    else driftHealFails = 1;
                    lastDriftHeal = Date.now();
                    driftStreak = 0;
                    if (driftHealFails >= 3) driftMuteUntil = Date.now() + 300000;
                    logger.log(`[drift ] self-heal: server=${srvFp}(live=${liveFp},snapBase=${lastSnapServerEls}) mirror=${m.fp} delta=${drift} attempt=${driftHealFails}${driftHealFails >= 3 ? ' MUTED 5min' : ''}`);
                    startDomMirror().catch(() => {});
                  }
                } else {
                  driftStreak = 0;
                  // v0.77：连续干净 5 分钟才清熔断计数（原 ≤2 即清零：震荡页
                  // 每次自愈"成功"都复位，10s 一拍永不升级熔断）
                  if (drift <= 2) { if (!lastCleanAt) lastCleanAt = Date.now(); if (Date.now() - lastCleanAt > 300000) driftHealFails = 0; }
                  else lastCleanAt = 0;
                }
              } catch (e) {}
            }
            break;
          }
          case 'hello': {
            // 会话中 DPR/视口变化（缩放、跨屏、拉窗口）：重新模拟并全量重发瓦片；
            // hello 同时是断线恢复握手——客户端 css 缓存已丢，置空必发全量
            lastCssSent = null;
            // v0.107 加入已在线会话的连接（同一浏览器的新标签页）不改视口与语言环境：会话页
            // 正按首个连接的环境渲染，按新标签页的窗口重排会让另一个标签页的页面跟着变形。
            // __xyJoin 由服务端在握手处写入（客户端自带的不采信）
            const join = m.__xyJoin === 1;
            if (!join) { try { await applyVisitorEnv(m); } catch (e) {} } // v0.103 访客语言区域/时区（恢复握手时可能变化）
            // v0.114：会话中深色偏好变化（系统切换主题）→ 仿真后重载，脚本写的主题标记才会更新
            if (!join && page) {
              try {
                if (await applyVisitorScheme(m)) {
                  try { await untilMainDcl(page, () => page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 })); } catch (e) {}
                  if (mode === 'dom' || mode === 'frame') await startDomMirror();
                }
              } catch (e) {}
            }
            const nd = Math.max(1, Math.min(3, parseFloat(m.dpr) || DPR));
            const nw = Math.max(320, Math.min(2560, parseInt(m.w, 10) || viewW));
            const nh = Math.max(240, Math.min(1600, parseInt(m.h, 10) || viewH));
            const changed = !join && (nd !== DPR || nw !== viewW || nh !== viewH) && page;
            if (!join) { DPR = nd; viewW = nw; viewH = nh; }
            if (changed) {
              try {
                await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewW, height: viewH, deviceScaleFactor: DPR, mobile: false });
                if (mode === 'dom' || mode === 'frame') await startDomMirror();
                sendJson({ type: 'meta', w: viewW, h: viewH, prod: prodMode });
              } catch (e) {}
            }
            // v0.99: 重连/恢复时访客地址栏里的路径优先。此前 hello.path 只在会话首连时
            // 接管首跳，已有会话（resume）时在地址栏输入新路径会被忽略，仍停在旧页面
            if (m.deep === 1) {
              const hp = String(m.path || '');
              try { await resumeGracePage(); } catch (e) {} // v0.99: 先摘除宽限期暂停样式再导航
              if (hp && hp.startsWith('/') && !hp.startsWith('//') && !hp.includes('\\') && !hp.includes('://')) {
                try {
                  const pu = page && page.url() && page.url() !== 'about:blank' ? page.url() : ((pageEvicted && pageEvicted.url) || sessionOrigin);
                  const u2 = new URL(pu);
                  if (mirrorSafeUrl(pu, true) !== hp) {
                    applyVisitorPath(u2, hp); // v0.138 连 # 一起套用
                    if (requestAllowed(u2.href, navOrigins)) {
                      noteInput();
                      logger.log('[nav   ] resume deep-link: ' + pu + ' -> ' + u2.href);
                      if (page) pendingNav = gotoDoc(page, u2.href).catch((eG) => { logger.log('[nav   ] deep-link goto: ' + String(eG && eG.message).slice(0, 80)); });
                      else if (pageEvicted) pageEvicted.url = u2.href;
                    } else logger.log('[nav   ] resume deep-link ignored (not allowed): ' + hp);
                  }
                } catch (e) { logger.log('[nav   ] resume deep-link error: ' + String(e && e.message).slice(0, 80)); }
              }
            }
            break;
          }
          case 'mode': {
            // dom（真文本镜像，默认）↔ frame（像素直出兜底）双向可切
            const next = ['dom', 'frame', 'dl'].includes(m.mode) ? m.mode : 'dom';
            // v0.87: 同模式 mode 重同步地板——陈旧客户端（v0.86 前的 els 口径把
            // shadow 模板计入元素数）每 10s 发 mode 触发全量重拍 = 整树重建循环
            // （用户视角"一直重绘"）。真实模式切换（next!==mode）与首次同步不受
            // 影响；同模式重同步最快 30s 一次，陈旧客户端的循环被打断，漂移由
            // 30s 一次的慢速重同步收敛
            if (next === mode && (mode === 'dom' || mode === 'frame') && Date.now() - lastFullDoneAt < 30000) {
              sendJson({ type: 'mode', mode });
              break;
            }
            // frame → dom：帧差分循环与帧流必须死亡（dom 无帧率不变式）
            if (mode === 'frame' && next !== 'frame') {
              if (diffTimer) { clearInterval(diffTimer); diffTimer = null; }
              cdp.send('Page.stopScreencast').catch(() => {});
            }
            // dl ↔ 其它：DL 采集循环只在 dl 模式存活
            if (mode === 'dl' && next !== 'dl') stopDlMirror();
            mode = next;
            // v0.156 切到截图模式：访客看的就是隔离页面的画面，已经换成空白占位的 <img> 取回真实图片
            if (next === 'frame') { try { if (imagePlaceholder) imagePlaceholder.repair('screenshot mode'); } catch (eP) {} }
            try {
              await cdp.send('Page.stopScreencast').catch(() => {});
              // v0.142 startDomMirror 不再抛错，改为返回是否拍成；模式切换没拍成照旧告诉访客（下面 catch 里发）
              // v0.166 等推迟的那次拍完（见 deferFull）：此前落在防抖窗就按“没拍成”报错，服务端却已经切了模式
              if (next === 'dl') startDlMirror(); else if (!(await startDomMirror(true))) throw new Error('全量快照未完成');
              sendJson({ type: 'mode', mode });
            } catch (e) {
              sendJson({ type: 'error', msg: `模式 ${next} 启动失败: ${e.message}` });
            }
            break;
          }
          case 'dom': {
            noteInput();
            if (m.kind === 'click') logger.log('[dbg] dom click ref=' + (m.id !== undefined ? '#' + m.id : m.path));
            const ok = await input.domAction(page, m);
            if (!ok && mode === 'dom') {
              // 防御不变式：失败只做瓦片化全量重同步；明文快照在任何模式下都不下发
              await startDomMirror().catch(() => {});
            }
            // 输入后不再做防抖全量重发：差分循环（140ms）+ 结构补丁已覆盖一切视觉
            // 跟进，而全量重建会吞掉重建窗口内的点击（实测登录按钮点击落在 700ms
            // 防抖重建里被静默丢弃 → 登录"点了没反应"）。结构漂移由元素数指纹兜底。
            break;
          }
          case 'repair': {
            // v0.37 定点修复：客户端补丁 id miss 上报缺失 id，服务端对缺失节点的
            // 父元素序列化 inner 补丁原位重建——代替全量重同步（实测仪表盘 25s
            // 122 次 miss→3 次全量重建：图表闪黑+每次 2MB；修复收敛到 O(子树)）。
            // 限频：≤8 次/10s；full:true（父级过大）时客户端自行回落全量
            const nowRp = Date.now();
            repairTimes = (repairTimes || []).filter((t) => nowRp - t < 10000);
            if (repairTimes.length >= 8) break;
            const ids = Array.isArray(m.ids) ? m.ids.filter((n) => Number.isInteger(n)).slice(0, 12) : [];
            if (!ids.length || !page || mode !== 'dom' || !domActive) break;
            repairTimes.push(nowRp);
            try {
              const patches = await withTimeout(page.evaluate((list) => window.__xy.repairNodes(list), ids), 1500, 'repair').catch(() => null);
              try { logger.log('[repair] ids=' + ids.length + ' -> ' + (patches ? patches.length + ' patch' : 'null')); } catch (e) {}
              if (patches && patches.length) {
                const full = patches.some((p2) => p2.full);
                const real = patches.filter((p2) => !p2.full && p2.id !== undefined && typeof p2.inner === 'string');
                if (real.length && ws.readyState === 1) {
                  const pl = JSON.stringify({ type: 'dom-patches', patches: real, ep: snapEpoch }); // v0.89
                  ws.send(pl);
                  ws._bytes = (ws._bytes || 0) + pl.length;
                  ws._chunks = (ws._chunks || 0) + 1;
                }
                if (full) startDomMirror().catch(() => {}); // 父级过大：定点不可行，回落全量
              }
            } catch (e) {}
            break;
          }
          case 'fp': {
            // v0.75 布局对账回执：与 fpMeasure 的 live 几何比对；过期 seq（导航/
            // 重拍后旧回执）直接忽略
            if (FIDELITY_OFF || mode !== 'dom' || !domActive || !fpState || m.seq !== fpState.seq) break;
            if (fpState.timer) { clearTimeout(fpState.timer); fpState.timer = null; }
            const cmap = new Map();
            for (const s of (Array.isArray(m.samples) ? m.samples : [])) {
              if (s && Number.isInteger(s.id)) cmap.set(s.id, s);
            }
            let srvFp = null;
            try { srvFp = await withTimeout(page.evaluate((list) => window.__xy.fpMeasure(list), fpState.ids), 2500, 'fpMeasure').catch(() => null); } catch (e) {}
            if (!srvFp || !Array.isArray(srvFp.samples)) break; // 会话浏览器忙/逐出：本轮作罢（下次快照再对）
            // v0.76 页总高：只作日志观测不参与判定——.xy-body 与源站 body 的
            // scrollHeight 不是同构量（视口高布局 800 vs 406 实测），滚动时序再
            // 掺入后误报率不可接受；整页塌陷由锚点几何全失配天然覆盖
            const v = fidelityJudge(srvFp.samples, cmap, fpState.dims, {
              trap: process.env.XY_FIDELITY_TRAP === '1',
            });
            const match = v.match, judged = v.judged;
            if (!judged) break;
            if (judged < FIDELITY_MIN_JUDGED) { logger.log('[fidelity] skip busy (judged=' + judged + ' unstable=' + v.unstable + ')'); fpState.fails = 0; break; }
            if (match / judged >= FIDELITY_PASS) {
              logger.log('[fidelity] layout ok ' + match + '/' + judged + (v.unstable ? ' (unstable ' + v.unstable + ')' : ''));
              fpState.fails = 0;
              // v0.76 持续对账：静默会话 45s 后再抽查一轮（新快照/降级/断开重置
              // fpState，链条自然断开；SPA 路由切换后的晚到碎裂由此覆盖）
              scheduleFp(fpState.anchors, 45000, 0);
              break;
            }
            fpState.fails++;
            logger.log('[fidelity] layout mismatch ' + match + '/' + judged + ' (fail #' + fpState.fails + ')');
            // v0.126 诊断：对账失败时打失配锚点明细（标签 + 源站/访客端尺寸），通用性问题（字体/广告位/懒加载）不再靠猜
            if (v.bad && v.bad.length) {
              let tags = null;
              try { tags = await withTimeout(page.evaluate((ids) => ids.map((i) => { const n = window.__xy.find(i); if (!n || n.nodeType !== 1) return null; return n.tagName.toLowerCase() + (n.id ? '#' + String(n.id).slice(0, 16) : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\s+/).slice(0, 2).join('.') : ''); }), v.bad.map((b) => b.id)), 1500, 'fpTags').catch(() => null); } catch (e) {}
              logger.log('[fidelity] mismatch detail: ' + v.bad.map((b, i) => '#' + b.id + (tags && tags[i] ? ' ' + tags[i] : '') + ' live ' + b.w + 'x' + b.h + ' client ' + (b.cw === null ? 'none' : b.cw + 'x' + b.ch)).join(' | '));
            }
            if (fpState.fails >= 2) {
              const whyFp = 'layout ' + match + '/' + judged;
              fpState = null;
              await fidelityDowngrade(whyFp);
            } else {
              scheduleFp(fpState.anchors, 1500, fpState.fails); // 复测一次：等晚到资源落位（带基准几何）
            }
            break;
          }
          case 'navigate': {
            if (XY_A_ROUTE && skpBridge) skpBridge.setUrl(m.url);
            // v0.30 伪路由：地址栏跳转。仅允许会话源站白名单内的目标（与请求
            // 拦截同语义）；相对地址按当前页解析，裸主机名自动补 http://
            noteInput();
            try {
              let u = String(m.url || '').trim();
              if (!u) break;
              if (!/^[a-z][a-z0-9+.-]*:/i.test(u) && !u.startsWith('/') && !u.startsWith('//') && /^[^/\s]+\.[^/\s]+/.test(u)) u = 'http://' + u;
              const parsed = new URL(u, page.url());
              if (!['http:', 'https:'].includes(parsed.protocol)) { sendJson({ type: 'nav-blocked', msg: '仅支持 http/https 地址' }); break; }
              // v0.45 P4：navigate 通道同样拦截 API 文档路径
              try {
                const np = parsed.pathname.toLowerCase();
                if (/(?:^|[\\/])(?:openapi|swagger)\.(?:json|yaml)$/i.test(np) || np === '/docs' || np === '/redoc' || np === '/swagger' || np.startsWith('/docs/') || np.startsWith('/redoc/')) {
                  sendJson({ type: 'nav-blocked', msg: 'API 文档不可经镜像访问' });
                  break;
                }
              } catch (e) {}
              if (!navOrigins || !requestAllowed(parsed.href, navOrigins)) { sendJson({ type: 'nav-blocked', msg: '目标地址不在允许范围内' }); break; }
              if (leaveMirror(parsed.href)) break; // v0.150 地址栏里填的就是要退出的路径：不在镜像里打开
              await gotoDoc(page, parsed.href).catch(() => {});
              sendJson({ type: 'location', url: mirrorSafeUrl(page.url(), true) });
            } catch (e) { sendJson({ type: 'nav-blocked', msg: '导航失败: ' + e.message }); }
            break;
          }
          case 'history': {
            noteInput();
            try {
              // v0.104 访客浏览器的后退/前进（m.delta=在访客历史栈上走的步数，m.path=访客地址栏路径）：
              // 在会话页面自己的历史栈上走同样的步数，应用内路由状态（草稿、滚动位置、未保存
              // 输入）得以保留。此前客户端把 popstate 当 navigate 发来，整页重新加载，状态全丢。
              // 两边栈条目靠 history 钩子的 push/replace 上报一一对应；走完路径对不上再按地址栏兜底
              if (Number.isInteger(m.delta) && m.delta !== 0 && cdp && page) {
                try {
                  const h = await cdp.send('Page.getNavigationHistory');
                  const to = h.currentIndex + m.delta;
                  if (to >= 0 && to < h.entries.length && to !== h.currentIndex) {
                    const en = h.entries[to];
                    await cdp.send('Page.navigateToHistoryEntry', en.entryId !== undefined ? { entryId: en.entryId } : { entryId: en.id });
                  }
                } catch (eH) {}
                const want = String(m.path || '');
                const pathOf = () => { try { return mirrorSafeUrl(page.url(), true); } catch (e) { return ''; } }; // v0.138 连 # 一起比
                for (let i = 0; i < 6 && pathOf() !== want; i++) await new Promise((r2) => setTimeout(r2, 60));
                const safe = want.startsWith('/') && !want.startsWith('//') && !want.includes('\\') && !want.includes('://');
                if (safe && pathOf() !== want) {
                  const uH = new URL(sessionOrigin); applyVisitorPath(uH, want);
                  if (requestAllowed(uH.href, navOrigins)) { logger.log('[nav   ] history fallback: ' + pathOf() + ' -> ' + want); await gotoDoc(page, uH.href).catch(() => {}); }
                }
              } else {
                const fn = m.dir === 'forward' ? page.goForward : page.goBack;
                await untilMainDcl(page, () => fn.call(page, { waitUntil: 'domcontentloaded', timeout: 15000 })).catch(() => {});
                // 历史栈底防护：池化 context 的 newPage 初始 about:blank 残留在栈底，
                // 业务首页再退会落入空白镜像（原生浏览器首页本就不可退）——原地弹回
                if (page.url() === 'about:blank') {
                  const back = m.dir === 'forward' ? page.goBack : page.goForward;
                  await untilMainDcl(page, () => back.call(page, { waitUntil: 'domcontentloaded', timeout: 15000 })).catch(() => {});
                }
              }
              sendJson({ type: 'location', url: mirrorSafeUrl(page.url(), true) });
            } catch (e) {}
            break;
          }
          case 'mouse':
            if (m.action !== 'move') noteInput();
            await input.mouse(page, cdp, m);
            break;
          case 'domclick': {
            // 合成点击等价转发：客户端 el.click() 无指针手势，服务端对同锚点
            // 元素执行 el.click()——与源站直连的程序化点击同语义
            noteInput();
            try {
              const dcRes = await page.evaluate((id) => {
                try {
                  let el = window.__xy ? window.__xy.find(id) : null;
                  if (el && el.nodeType === 3) el = el.parentElement;
                  if (el && el.click) { window.__xyTrustedAt = Date.now(); el.click(); return 'OK:' + el.tagName; } // v0.145 明确点按：手势判定放行 5 秒（见 winOpenOverride）
                  return 'MISS';
                } catch (e) { return 'ERR:' + e.message; }
              }, m.id).catch((e) => 'REJ:' + e.message);
              try { logger.log('[dbg] domclick id=' + m.id + ' -> ' + dcRes); } catch (e2) {}
            } catch (e) {}
            break;
          }
          case 'collect': {
            // v0.178 收 DOM 模式：访客的操作已经转给页面了（dom / key / mouse / scroll …），现在要这一刻的整页 DOM。
            // 先等页面静止（在途的数据回灌都回来了、DOM 一阵不变；m.wait = 至少等这么久，页面隔一会儿才发请求时用），
            // 再拍一张全量快照（dom-snapshot，带样式），最后回 collect-done。不是收 DOM 的会话没有这张快照可收：回错误，什么都不做
            if (!collector) { sendJson({ type: 'error', code: 'NOT_COLLECTOR', msg: '这个会话不收 DOM' }); break; }
            noteInput();
            collecting = true;
            let settled = 'timeout', shot;
            try {
              settled = await collectorSettle(m.wait);
              shot = await startDomMirror(true);
            } finally { collecting = false; }
            sendJson({ type: 'collect-done', id: m.id, ok: shot === true, settled, path: page ? mirrorSafeUrl(page.url(), true) : '' });
            break;
          }
          case 'key':
            noteInput();
            await input.key(cdp, m);
            break;
          case 'dnd':
            noteInput();
            await input.dnd(page, m).catch(() => {});
            break;
          case 'touch':
            noteInput();
            await input.touch(cdp, m).catch(() => {});
            break;
          case 'composition':
            noteInput();
            // v5 DL 模式 IME 定位：客户端带 m.x/m.y（最近点击坐标）→ 先物理点击聚焦再合成；
            // dom 模式不发 x/y，此前置无副作用。lib/input.js 的 focusRef(id/path) 不动。
            if (m && Number.isFinite(m.x) && Number.isFinite(m.y)) {
              await page.mouse.click(m.x, m.y).catch(() => {});
              delete m.x; delete m.y;
            }
            await input.composition(page, cdp, m).catch(err => sendJson({ type: 'error', msg: 'composition failed: ' + err.message }));
            await __xyDlEchoVal(page); // v6: 把合成文本写入属性触发 DL 采集回显
            break;
          case 'composition-commit':
            noteInput();
            // v5 DL 模式 IME 定位：同 composition——前置点击聚焦，坐标用完即删
            if (m && Number.isFinite(m.x) && Number.isFinite(m.y)) {
              await page.mouse.click(m.x, m.y).catch(() => {});
              delete m.x; delete m.y;
            }
            await input.compositionCommit(page, cdp, m).catch(err => sendJson({ type: 'error', msg: 'composition commit failed: ' + err.message }));
            await __xyDlEchoVal(page); // v6: 上屏文本写入属性触发 DL 采集回显
            break;
          case 'upload-begin': {
            // 镜像文件上传（v0.13）：客户端 File → WS 分块 → 会话临时目录 →
            // puppeteer uploadFile（DOM.setFileInputFiles）→ 远端 change
            const tid = String(m.tid || '');
            // v0.40 F5：文件名含路径分隔符显式拒绝（此前 basename 静默收口——
            // 安全上等效，但对审计/客户端契约不透明；穿越尝试应当被看见）
            const rawName = String(m.name || '');
            if (rawName && (rawName.includes('/') || rawName.includes('\\') || rawName !== path.basename(rawName))) {
              sendJson({ type: 'upload-accept', tid, ok: false, error: 'invalid filename' });
              try { logger.log('[up    ] rejected traversal filename:', JSON.stringify(rawName.slice(0, 60))); } catch (e) {}
              break;
            }
            const name = path.basename(rawName);
            const size = m.size;
            const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
            if (!tid || !name || !ext || !UPLOAD_EXTS.has(ext.toLowerCase())) {
              sendJson({ type: 'upload-accept', tid, ok: false, error: 'extension not allowed' });
              break;
            }
            try {
              sessionUploads.begin(tid, { name, size, fid: m.fid });
              sendJson({ type: 'upload-accept', tid, ok: true, maxChunk: UPLOAD_CHUNK_BYTES });
            } catch (error) { sendJson({ type: 'upload-accept', tid, ok: false, error: error.message }); }
            break;
          }
          case 'upload-chunk': {
            const tid = String(m.tid || '');
            try { sessionUploads.append(tid, m.b64); }
            catch (error) { sendJson({ type: 'upload-end', tid, ok: false, error: error.message }); }
            break;
          }
          case 'upload-end': {
            const tid = String(m.tid || '');
            noteInput();
            try {
              const st = sessionUploads.finish(tid);
              const buf = Buffer.concat(st.chunks);
              if (buf.length !== st.size) throw new Error('size mismatch');
              if (!sessionUploadDir) sessionUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-upload-'));
              // 会话私有目录 + name 已 basename 收口：直接用原文件名，远端页面
              // 读到的 files[0].name 与访客本地选择一致（uuid 前缀会污染业务文件名）
              const fp = path.join(sessionUploadDir, st.name);
              fs.writeFileSync(fp, buf);
              // 按 id 找回源站 file input，CDP 设置文件并触发 change
              const ref = st.fid;
              const handle = await page.evaluateHandle((r) => window.__xy.find(r), ref);
              const el = handle.asElement ? handle.asElement() : null;
              if (!el || !el.uploadFile) { await handle.dispose(); throw new Error('file input not found'); }
              await el.uploadFile(fp);
              await handle.dispose();
              await page.evaluate((r) => {
                const el2 = window.__xy.find(r);
                if (el2) el2.dispatchEvent(new Event('change', { bubbles: true }));
              }, ref).catch(() => {});
              logger.log('[up    ] stored:', st.name, buf.length, 'bytes');
              sendJson({ type: 'upload-end', tid, ok: true, name: st.name, size: buf.length });
            } catch (err) {
              sendJson({ type: 'upload-end', tid, ok: false, error: String(err && err.message || err) });
            }
            break;
          }
          case 'scrolltop':
            await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
            break;
          case 'repaint': {
            // 本地投机孔回落：客户端孔关闭后请求该区域按服务端当前画面重绘
            // （单张瓦片，消除 putImageData 复原与服务端瓦片的竞态）
            noteInput();
            try {
              const shotR = await sessionExclusive(() => captureShot({ format: 'png' })); // v0.144 截图经 captureShot：截前恢复绘制
              const tileR = await page.evaluate((b64, x, y, w, h, d) => {
                return new Promise((res) => {
                  const im = new Image();
                  im.onload = () => {
                    const vx = Math.round((x - window.scrollX) * d), vy = Math.round((y - window.scrollY) * d);
                    const vw = Math.min(Math.round(w * d), im.width - vx), vh = Math.min(Math.round(h * d), im.height - vy);
                    if (vw < 1 || vh < 1 || vx < 0 || vy < 0) { res(null); return; }
                    const c = document.createElement('canvas');
                    c.width = vw; c.height = vh;
                    c.getContext('2d').drawImage(im, vx, vy, vw, vh, 0, 0, vw, vh);
                    res({ w: vw, h: vh, cssX: x, cssY: y, cssW: vw / d, cssH: vh / d, url: c.toDataURL('image/png') });
                  };
                  im.onerror = () => res(null);
                  im.src = 'data:image/png;base64,' + b64;
                });
              }, shotR.data, Math.max(0, m.x || 0), Math.max(0, m.y || 0), Math.max(2, m.w || 2), Math.max(2, m.h || 2), DPR).catch(() => null);
              if (tileR && ws.readyState === 1) {
                const pr = JSON.stringify({ type: 'anim-tiles', tiles: [tileR] });
                ws.send(pr);
                ws._bytes = (ws._bytes || 0) + pr.length;
              }
            } catch (e) {}
            break;
          }
          case 'scroll':
            noteInput();
            await input.scroll(page, m).catch(() => {});
            // 键同步：服务端镜像后的页面滚动钩子会产出同位置 ping，
            // 去重键先记为本次上报值，避免 RTT 后回拽
            lastScrollKey = scrollKeyOf(m.x, m.y, m.inner); // v0.179 与页面上报同一个写法
            lastScrollPos = { sx: Number(m.x) | 0, sy: Number(m.y) | 0 }; // v0.143
            // v0.120 记下这条上报：2s 内同位置的 ping 一律视为回声
            lastClientScrollAt = Date.now();
            scrollEchoKeys.push({ key: lastScrollKey, t: lastClientScrollAt });
            if (scrollEchoKeys.length > 16) scrollEchoKeys.shift();
            break;
        }
  };
  const handleRaw = async (raw) => {
    if (dead) return;
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    try {
      await handleCommand(m);
    } catch (e) {
      // 不透传内部错误细节(CDP 方法名/协议错误可被访客探测实现)——完整错误
      // 只进服务端日志, 访客侧收通用文案
      try { logger.log('[cmd-err]', String(e && e.message).replace(/\r?\n/g, '\\n')); } catch (e2) {}
      sendJson({ type: 'error', msg: '事件处理异常，本次操作已忽略' });
    }
  };
  let snapReplay = null; // v0.52 快照重放缓存（本会话最近一次全量帧+DOM签名）
  let lastSnapDomSig = null; // v0.55 导航重拍链门控：最近一次全量快照完成时的 DOM 签名
  // 重命令限流参数（见 handleCommand 开头注释）：硬组=重资源回源/重建，软组=页内遍历
  const HEAVY_WIN_MS = 2000, HEAVY_HARD_MAX = 3, HEAVY_SOFT_MAX = 12;
  const HEAVY_CMDS_HARD = new Set(['mode', 'navigate', 'history']);
  const HEAVY_CMDS_SOFT = new Set(['repaint', 'repair', 'fp', 'domclick', 'ping']);
  let heavyHardRing = [], heavySoftRing = [];
  let cmdChain = Promise.resolve();
  // 命令队列背压：串行链积压上限——洪发时闭包持有 raw 无界堆积 = 内存 DoS 面；
  // 正常交互积压个位数，400 足够安全余量
  let pendingCmds = 0;
  const enqueue = (raw) => {
    if (pendingCmds >= 400) return;
    pendingCmds++;
    cmdChain = cmdChain.then(() => handleRaw(raw)).catch(() => {}).finally(() => { pendingCmds--; });
  };
  ws.on('message', (raw, from) => {
    lastAliveAt = Date.now();
    // ping 旁路：纯活性 ping 不排串行命令链——cmdChain 积压时 pong 延迟会触发
    // 服务端 15s 活性检查误杀健康会话（积压 → pong 迟到 → 判死回收，自我强化）。
    // 携带负载的 ping（rum 性能数据 / fp 分歧指纹）不入此路——它们有副作用
    // （[rum] 日志聚合 / 漂移自动重同步），必须走 handleCommand 完整处理；
    // ping 已入软组限流，防带 fp 洪发重放页内全元素统计的 CPU 放大
    if (raw.length <= 128) {
      try {
        const p = JSON.parse(raw.toString());
        if (p && p.type === 'ping' && p.rum === undefined && p.fp === undefined) { sendJson({ type: 'pong', t: p.t }, from); return; } // v0.107 pong 只回给发 ping 的标签页
      } catch (e) {}
    }
    if (sharedWatch && sharedPeekMessage(sharedWatch, raw)) return; // v0.150 共看的订阅者：只看不点的消息在这里处理掉
    if (dispatchReady) enqueue(raw); else queue.push(Buffer.from(raw));
  });
  // v0.150 共看时访客发来的消息。滚动只记位置（共用页面不跟着任何访客滚；分叉后自己的页面回到那里；宿主在 frame 模式时
  // 订阅者滚不动，滚动按操作算）；鼠标移动、活性 ping、管家消息不理会；定点修复的请求转给宿主（同一棵页面树，修好大家都好）；
  // 调整窗口后重发的 hello 换一份共用页（见订阅处）。其余都是操作：触发分叉，消息留在队列里，等自己的页面建好后照常处理
  const sharedPeekMessage = (watch, raw) => {
    let m = null;
    try { m = JSON.parse(raw.toString()); } catch (e) { return true; }
    const action = sharedMessageAction(m, watch.entry.frame);
    if (action === 'record') { watch.sub.scrolled = true; watch.sub.sx = Number(m.x) | 0; watch.sub.sy = Number(m.y) | 0; return true; }
    if (action === 'repair') { try { if (watch.entry.host) watch.entry.host.repair(m); } catch (e) {} return true; }
    if (action === 'rehello') { if (!watch.forked) { watch.forked = true; try { watch.end('rehello'); } catch (e) {} } return false; }
    if (action !== 'fork') return true;
    if (!watch.forked) { watch.forked = true; logger.log('[shared] viewer acts (' + m.type + '): opening a page of its own'); try { watch.end('fork'); } catch (e) {} }
    return false;
  };
  // v0.150 共看页的懒加载：只看不点的访客不带动共用页面滚，视口外的图片、按需加载的块永远等不到。宿主的首帧发出之后，
  // 页面自己从上到下走一遍再回顶部（最多 40 步；页高越走越长的（无限流）再长 12 屏就停）；期间的滚动不转发给订阅者
  const startSharedPrescroll = () => {
    if (!config.sharedPrescroll || !sharedPages || !ws.__xySharedEntry) return;
    const entry = ws.__xySharedEntry;
    global.setTimeout(async () => {
      if (dead || !page || mode !== 'dom') return;
      sharedPages.mute(entry);
      try {
        const steps = await withTimeout(page.evaluate(async (vh) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const H = () => Math.max(document.documentElement ? document.documentElement.scrollHeight : 0, document.body ? document.body.scrollHeight : 0);
          const start = H(); let y = 0, n = 0;
          try { window.scrollTo(0, 0); await sleep(80); } catch (e) {}
          while (n < 40) {
            const h = H();
            if (y + vh >= h || h > start + vh * 12) break;
            y += Math.max(320, Math.round(vh * 0.8)); window.scrollTo(0, y); n++;
            await sleep(150);
          }
          await sleep(200);
          try { window.scrollTo(0, 0); } catch (e) {}
          return n;
        }, Math.max(240, viewH)), 15000, 'prescroll').catch(() => -1);
        logger.log('[shared] lazy-load prescroll: ' + (steps < 0 ? 'timed out' : steps + ' step' + (steps === 1 ? '' : 's')));
      } catch (e) {}
      finally { sharedPages.unmute(entry); }
    }, 600);
  };
  const noteInput = () => { lastInputAt = Date.now(); lastVisitorInputAt = lastInputAt; armIdleEvict(); };
  // v0.150 退出到直连：这个地址是不是“该由访客自己的浏览器打开”的路径（config.exitPaths：登录后的业务页面……）。是就告诉访客端
  // 离开镜像去那里（exit 消息，只带路径），返回 true。与网关的按路径分流配合：这些路径不配进网关的路径清单，访客到了那里就是直连。
  // 镜像里的页面从不去这些路径——请求在拦截处就取消了
  // v0.152 登录态交接（RBI_ENGINE_EXIT_HANDOFF，见 lib/exit-handoff.js）：登录是在隔离浏览器里做的（登录页、输账号密码、提交表单都在这里），
  // 这时不只请访客去直连，还要把登录状态带过去——读出这时会发给目标地址的 Cookie（和这个源站的本地存储），登记一张一次性票据，
  // 请访客自己的浏览器打开“现在的路径?__rbi_handoff=票据”；网关在那个应答里把 Cookie 种到访客的浏览器上，再跳到目标地址。
  // 共看页的宿主不做（它没有任何访客的状态，照旧只发退出）
  let exitSentAt = 0;
  let handoffBusy = false;
  let rbiPath = ''; // 访客最近待着的一个不在退出清单里的路径：交接的请求落在它上面（这个路径照常经站点自己的代理回到网关）
  const handoffAndLeave = async (u, why) => {
    if (handoffBusy || dead || !page || !handoffs) return;
    handoffBusy = true;
    const dest = mirrorSafeUrl(u.href, true);
    let cookies = [], storage = {};
    try { const got = cdp ? await withTimeout(cdp.send('Network.getCookies', { urls: [u.href] }), 3000, 'handoff-cookies') : null; cookies = got && Array.isArray(got.cookies) ? got.cookies : []; } // 这时会发给目标地址的那些（含 HttpOnly 的），不是这个浏览器里的全部
    catch (e) { cookies = []; logger.log('[exit  ] the cookies could not be read (' + String(e && e.message).slice(0, 100) + '); nothing is handed over'); }
    try {
      const got = await withTimeout(page.evaluate(() => { const o = {}; try { for (let i = 0; i < localStorage.length && i < 200; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } } catch (e) {} return o; }), 2000, 'handoff-storage');
      if (got && typeof got === 'object') {
        let size = 0;
        for (const k of Object.keys(got)) { const v = got[k]; if (typeof v === 'string' && size + k.length + v.length <= 262144) { storage[k] = v; size += k.length + v.length; } } // 本地存储最多带 256KB
      }
    } catch (e) { storage = {}; }
    if (dead || ws.readyState !== 1) return;
    let originHost = ''; try { originHost = new URL(sessionOrigin).hostname; } catch (e) {}
    const ticket = handoffs.issue(dest, cookies, storage, originHost, boundOfRequest(req));
    const n = Object.keys(storage).length;
    logger.log('[exit  ] leaving the mirror for: ' + dest + ' (' + why + '; login state handed over: ' + cookies.length + ' cookie' + (cookies.length === 1 ? '' : 's') + (n ? ', ' + n + ' local storage item' + (n === 1 ? '' : 's') : '') + ')');
    sendJson({ type: 'exit', url: handoffQuery(rbiPath || '/', ticket) });
    // v0.154 交接出去之后这个会话就结束了。隔离浏览器里的页面这时已经停在登录后的页面上（表单提交的那种整页换成了登录后的页面，
    // 单页应用那种是同一份文档切到了登录后的视图），带着登录状态。此前它照旧进断线保留期：访客一分钟内再打开登录页（或按后退回到
    // 镜像那一页）会把它认领回来，镜像里显示的是登录后的业务页而不是登录页（公司一个单页应用上实测：再打开 /login，地址栏变成
    // /projects、镜像里两千多个节点、没有登录框），那一页还占着名额。现在请访客走了就把会话收掉——令牌作废、页面立刻释放；访客
    // 那边存的旧令牌下次握手换来的是一次全新会话（客户端遇到失效的令牌会自己重连一次）。票据不挂在会话上，收掉会话不影响交接
    try { setTimeout(() => { try { ws.close(1000, 'left the mirror'); } catch (e) {} }, 1500); } catch (e) {}
  };
  const leaveMirror = (href, method, why) => {
    if (!EXIT_PATHS.length) return false;
    let u;
    try { u = new URL(String(href)); } catch (e) { return false; }
    if (!pathListed(u.pathname, EXIT_PATHS) || !navOrigins || !requestAllowed(u.href, navOrigins)) return false; // navOrigins：requestOrigins 建好后的回填（作用域桥接）
    if (handoffs && page && !sharedHost) {
      // v0.152 表单提交到登录后的路径（登录这一下本身多半就是）不取消：让它发出去，登录后的页面出来时再交接（见 domcontentloaded 那一处）
      if (method && method !== 'GET') return false;
      handoffAndLeave(u, why || (method ? method + ' cancelled' : 'cancelled')).catch(() => {});
      return true;
    }
    exitSentAt = Date.now();
    logger.log('[exit  ] leaving the mirror for: ' + mirrorSafeUrl(u.href, true) + (why ? ' (' + why + ')' : method ? ' (' + method + ' cancelled)' : ''));
    sendJson({ type: 'exit', url: mirrorSafeUrl(u.href, true) });
    return true;
  };
  ws.on('close', () => { if (snapReplay) { snapReplayBytes -= snapReplay.payload.length; snapReplay = null; } });
  ws.on('resume', (socket) => {
    if (!dispatchReady || dead) {
      // v0.53 半初始化/已死会话不可恢复：runSession 在装配期被 15s 活性回收后，
      // Session 对象仍在 grace 窗口内可被 claim——此时 resume 若静默 return，
      // 客户端收过 'session' 消息后永远等不到 meta/快照/重试（实测页面卡死）。
      // 显式回 terminal 错误：客户端降级逻辑清令牌，换全新会话
      // v0.107 只断开这一条连接（会话可能还挂着别的标签页）
      try { socket.send(JSON.stringify({ type: 'error', code: 'SESSION_EXPIRED', terminal: true, msg: '会话已过期或不可恢复，请核对上次提交结果后重新开始' })); } catch (e) {}
      try { socket.close(1008); } catch (e2) {}
      return;
    }
    cmdChain = cmdChain.then(async () => {
      if (dead || ws.readyState !== 1) return;
      if (graceT) { clearTimeout(graceT); graceT = null; } // v0.88: 认领即取消宽限回收
      if (retainT) { clearTimeout(retainT); retainT = null; } // v0.110 认领即取消"只留登录态"的页面释放
      try { await resumeGracePage(); } catch (e) {} // v0.99: 摘除宽限期暂停样式
      if (pendingNav) { const pn = pendingNav; pendingNav = null; try { await pn; } catch (e) {} } // v0.99: 先等握手深链导航落地
      const wasEvicted = pageEvicted; // v0.52：evict 后 revive 的 page 上下文全新，不可重放
      if (pageEvicted) { try { await revivePage(); } catch (e) { livePages.delete(ws); logger.log('[idle  ] revive fail:', e && e.message); } }
      if (domStarting) await domStarting;
      // v0.107 新标签页加入已在线的会话：首帧只发给它，不动其他标签页的补丁基线/重拍定时器
      //（那是给"断线后恢复"清场用的；在线会话清了会让别的标签页丢掉在途补丁）
      const joining = ws.sockets && ws.sockets.size > 1;
      { const bgNow = await pageBodyBg(page); try { originBgCache.set(new URL(sessionOrigin).origin, bgNow); } catch (e) {}
        sendJson({ type: 'meta', w: viewW, h: viewH, title: await page.title(), maxSessions: MAX_SESSIONS, mode, prod: prodMode, warm: false, bg: bgNow }, socket); }
      sendJson({ type: 'location', url: mirrorSafeUrl(page.url(), true) }, socket);
      if (!joining) {
        structBuf.clear(); lastPatchSent.clear();
        cancelFull(); lastFullDoneAt = 0;
        if (typeof headChurnT === 'number' || headChurnT) { clearTimeout(headChurnT); headChurnT = null; }
        lastHeadSig = null;
      }
      // v0.52 快照重放：page 未被回收且 DOM 签名与缓存快照一致（静止页 F5 的
      // 常态）→ 原样重放缓存帧，跳过全量快照。签名含 url/元素数/文档长度，
      // 任一变化（导航/动态内容）自动落回全量路径，正确性不受影响
      let replayed = false;
      if (!wasEvicted && snapReplay && page) {
        const sig2 = await quickDomSig(page);
        if (sig2 && snapReplay.sig
            && sig2.url === snapReplay.sig.url
            && sig2.els === snapReplay.sig.els
            && sig2.len === snapReplay.sig.len
            && sig2.vals === snapReplay.sig.vals) { // v0.74 值指纹不符禁重放
          socket.send(snapReplay.payload); // v0.107 首帧只发给发起恢复的连接
          ws._bytes = (ws._bytes || 0) + snapReplay.payload.length;
          ws._chunks = (ws._chunks || 0) + 1;
          replayed = true;
          logger.log('[snap ] replay', Math.round(snapReplay.payload.length / 1024) + 'KB (F5 fast path)');
        }
      }
      // v0.74 resume 稳定期：断线重连瞬间，新 socket 的排队消息（hello 重派/
      // ping）与会话侧定时器（导航重拍链/瓦片循环）在快照发起点交错——Vikunja
      // frame 模式实测毫秒级竞态（打字后重连偶发陈旧半截草稿下发；在决策点
      // 插入一次 evaluate 往返即稳定通过=窗口极窄）。此处显式让出一拍再重拍
      if (!replayed) { await new Promise((r2) => setTimeout(r2, 25)); await startDomMirror(); }
      sendJson({ type: 'sync-ready' }, socket); // v0.107
      if ((mode === 'dom' || mode === 'frame') && !canvasTimer) startCanvasWatch(); // v0.88: 宽限期静音的画布捕获重臂
    }).catch(() => { try { socket.close(1011, 'resume failed'); } catch (e) {} }); // v0.107 只断这一条连接
  });


  // ---------- DOM 镜像通道 ----------
  let domActive = false, domExposed = false;
  let snapEpoch = 0; // v0.89 补丁时栅：每次全量快照换代+1；客户端据此丢弃
  // 打在旧树上的在途补丁（resume 风暴窗口曾把旧代 append 落到新树=重复内容
  let DPR = 1;
  let viewW = VIEW_W, viewH = VIEW_H;
  let pendingFrame = null, lastFrameAt = 0, lastFrameAt2 = 0; // 合成器帧回调缓存（编码-解码范式帧源）
  let domStartAt = 0; // 全量快照起点（死锁自愈计时）
  let patchChain = Promise.resolve();

  let domStarting = null;
  // 全链路超时：截图/evaluate 在复杂页面可能挂起（实测 34 秒死锁——domStarting
  // 永真 → 差分循环被 guard 跳过 → 视觉更新全停，直到全量重同步偶然复活）。
  // 所有重操作的 await 必须有超时兜底。
  const withTimeout = (p2, ms, tag2) => Promise.race([
    p2,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + (tag2 || 'op'))), ms)),
  ]);
  let lastFullDoneAt = 0, fullDebounceT = null, pendingFull = false;
  let fullDeferred = null; // v0.166 被推迟的那次全量快照：{ promise, done }，见 deferFull
  let lastFullFailAt = 0; // v0.142 上一次全量快照没拍成的时刻（0=上一拍成功）
  // v0.166 排定一次推迟的全量快照，返回“排定的这次拍完”的 promise（拍成为 true，没拍成为 false）。
  // 此前三处各自起定时器、立刻返回：推迟的这一次没有结果可给，而 v0.142 起“拍没拍成”靠返回值判断——
  // 落进防抖窗（上一张全量完成不到 700ms）的调用拿到的是空值，被当成“没拍成”。
  // 切换模式正落在这一格：访客点了“像素直出”，服务端已经切过去、帧差分循环在跑，访客端却收到
  // “启动失败”、停在 dom 模式（热页起会话时首帧 200ms 就到了，随后那一下点击必中）；保真降级同一条路。
  //   已有排定的定时器就共用它；到点时又落进防抖窗，就接着等新排定的那次，它拍完会一并通知
  const deferFull = (ms) => {
    if (!fullDebounceT) {
      const mine = { promise: null, done: null };
      mine.promise = new Promise((r) => { mine.done = r; });
      const prev = fullDeferred;
      fullDeferred = mine;
      fullDebounceT = setTimeout(() => {
        fullDebounceT = null;
        const inner = startDomMirror();
        if (fullDeferred && fullDeferred.promise === inner) return;
        Promise.resolve(inner).then((ok) => mine.done(!!ok), () => mine.done(false));
      }, ms);
      if (prev) mine.promise.then((v) => prev.done(v)); // 更早排定的那次被取消过、还有人在等：这次拍完一并通知
    }
    return fullDeferred.promise;
  };
  // v0.166 取消排定的全量：等它的调用点拿到 false（会话恢复时原样重拍，不留悬着的等待）
  const cancelFull = () => {
    if (fullDebounceT) { clearTimeout(fullDebounceT); fullDebounceT = null; }
    if (fullDeferred) { const d = fullDeferred; fullDeferred = null; d.done(false); }
  };
  const FULL_FAIL_BACKOFF_MS = 5000;
  // v0.32.4 防 head-churn 抖动：图表库（ECharts 等）周期性向 <head> 重注入相同样式，
  // 曾每 ~2.5s 触发一次整页全量快照重建（:82 某大屏站点「乱抖」根因）。策略：
  // 样式集合签名未变 → 丢弃；变了 → 全量但 15s 地板 + 尾部一次性兜底
  let lastHeadSig = null, headChurnT = null;
  const headSig = () => page.evaluate(() => {
    try {
      const st = [...document.head.querySelectorAll('style')];
      return st.map(s => { const t = s.textContent || ''; return t.length + ':' + t.slice(0, 24) + '|' + t.slice(-24); }).join('~');
    } catch (e) { return null; }
  }).catch(() => null);
  // v0.75 布局指纹对账：快照送达后抽查客户端渲染几何（w/h，与滚动位置无关）。
  // 客户端按 fp-req 携带的 data-xy-id 从 mirrorIds 回读自己的排版结果上报，
  // 服务端与会话浏览器同 id 的 live 几何比对——dom 车道从"希望对"升级为
  // "验证对"。≥70% 样本落在 max(6px,4%) 容差内判通过；不过先复测一次（字体/
  // 图片晚到是常态），连续两败 → 本会话降级 frame + 记源站降级事件。
  function scheduleFp(anchors, delayMs, carryFails) {
    if (FIDELITY_OFF || mode !== 'dom' || !Array.isArray(anchors) || anchors.length < 6) return;
    if (fpState && fpState.timer) clearTimeout(fpState.timer);
    const anc = anchors.slice(0, 24).filter((x) => x && Number.isInteger(x.id));
    // dims：快照时刻基准几何——对账先过"稳定性过滤"（live 漂移=页面自身改的，
    // 剔除；vlist/SPA 持续增删行时两侧测量时刻不同，不过滤会把页面演化误判
    // 成镜像漂移 → 误降级，CI 冷 runner 实测 gen_vlist 复现）
    const dims = new Map(anc.map((x) => [x.id, x]));
    fpState = { seq: (fpState ? fpState.seq : 0) + 1, ids: anc.map((x) => x.id), anchors: anc, dims, fails: carryFails || 0, timer: null, pending: true };
    fpState.timer = setTimeout(() => {
      if (!fpState || !fpState.pending) return;
      try {
        // v0.131 页面已释放就不发对账请求：没有源站页面可量，而访客端的应答在旧规则下会把“访客不在”时释放的页面复活
        if (mode === 'dom' && domActive && ws && ws.readyState === 1 && page && !pageEvicted) sendJson({ type: 'fp-req', seq: fpState.seq, ids: fpState.ids });
        else fpState.pending = false;
      } catch (e) { fpState.pending = false; }
    }, delayMs || 1800);
  }
  const orgOf = () => { try { return new URL(page.url()).origin; } catch (e) { try { return new URL(sessionOrigin).origin; } catch (e2) { return null; } } };
  async function fidelityDowngrade(why) {
    if (mode !== 'dom') return;
    // v0.80：默认观测模式——不切车道、不 mark（mark 会触发站点冷却=变相自动
    // 降级）；但镜像已判失真时不该放任冻结——dom 内全量重同步重新收敛
    //（限频 15s；dnd 结构小漂移（<结构阈值）正是靠本通道自愈的，v0.79 由
    // frame 降级顺带完成，观测模式必须显式补上）
    if (!FIDELITY_DOWNGRADE) {
      // v0.82 观测模式熔断：重同步后失配形貌不变（同 match/judged）= 结构性
      // 失配（视口差异/字体度量/动画区域几何），重拍永远无法收敛——只会把动
      // 态页打成 15s 一次整树重建（实测某大屏站点：snaps 每 45s+1、闪屏不可用、
      // CPU/带宽双爆）。连续 2 轮相似失配 → 静默 10 分钟，补丁通道继续保鲜。
      const nowOb = Date.now();
      const sig = String(why).replace(/\s+/g, ' ');
      if (fidelityDowngrade.__sig === sig) fidelityDowngrade.__repeat = (fidelityDowngrade.__repeat || 0) + 1;
      else { fidelityDowngrade.__sig = sig; fidelityDowngrade.__repeat = 0; }
      if ((fidelityDowngrade.__repeat || 0) >= 2) {
        fidelityDowngrade.__muteUntil = nowOb + 600000;
        if (nowOb - (fidelityDowngrade.__muteLog || 0) > 600000) {
          fidelityDowngrade.__muteLog = nowOb;
          try { logger.log('[fidelity] OBSERVE mute 10min (structural mismatch, patches keep flow) why=' + why); } catch (eD) {}
        }
        return;
      }
      if (fidelityDowngrade.__muteUntil && nowOb < fidelityDowngrade.__muteUntil) return;
      if (nowOb - (fidelityDowngrade.__lastResync || 0) > 15000) {
        fidelityDowngrade.__lastResync = nowOb;
        try { logger.log('[fidelity] OBSERVE resync-dom origin=' + orgOf() + ' why=' + why); } catch (eD) {}
        startDomMirror().catch(() => {});
      }
      return;
    }
    const org = (() => { try { return new URL(page.url()).origin; } catch (e) { try { return new URL(sessionOrigin).origin; } catch (e2) { return null; } } })();
    fidelityStore.mark(org);
    logger.log('[fidelity] downgrade dom->frame origin=' + org + ' why=' + why);
    mode = 'frame';
    // v0.156 截图模式访客看的就是隔离页面的画面：已经换成空白占位的 <img> 取回真实图片，之后取到的图不再换
    try { if (imagePlaceholder) imagePlaceholder.repair('screenshot mode'); } catch (eP) {}
    try {
      await cdp.send('Page.stopScreencast').catch(() => {});
      // v0.142 同上：没拍成走 catch，访客端收到“保真降级 frame 启动失败”
      if (!(await startDomMirror(true))) throw new Error('全量快照未完成'); // v0.166 同上：等推迟的那次
      sendJson({ type: 'mode', mode });
    } catch (e) {
      sendJson({ type: 'error', msg: `保真降级 frame 启动失败: ${e.message}` });
    }
  }
  // v0.166 wait=true：推迟的那次也要等到拍完再给结果（切换模式、保真降级这类“拍完才告诉访客切好了”的调用点）；
  // 其余调用点照旧立刻返回——它们不看结果，等的话只是白白拖慢自己后面的步骤
  function startDomMirror(wait) {
    if (dead || ws.readyState !== 1 || !page) return Promise.resolve();
    // 重入保护：多个调用点（模式切换/交互回退/补丁重同步）可能并发到达；
    // 两个 snapshotTiles 在同一 live 页上交错会让彼此的底板含占位空白。
    // 被吞触发必须补发（pendingFull）：full 补丁（如 head 注入懒加载样式表的
    // noPath:HEAD）到达时若正有快照在飞，直接 return 会把触发消费掉且无人重排
    // ——实测 Assistant css 注入被吞一次后镜像动画样式永久缺失。
    if (domStarting) { pendingFull = true; return domStarting; }
    // v0.142 上一次没拍成后的 5s 内不再起拍（首帧除外：建会话的首帧有自己的重试）。全量触发来自好几处
    //（样式集合变化 1Hz 巡检、补丁冲刷里带 full 的、切页兜底、漂移自愈），各自节流不一样；快照一直超限的
    // 页面上它们会背靠背地重拍——每次 10s 起步，源站页面主线程一直在跑 snapshotReal。到点补拍一次，这期间的触发不丢
    if (pageReady && lastFullFailAt && Date.now() - lastFullFailAt < FULL_FAIL_BACKOFF_MS) {
      deferFull(FULL_FAIL_BACKOFF_MS - (Date.now() - lastFullFailAt) + 30);
      return Promise.resolve(false);
    }
    // 防抖：SPA 登录/路由切换会连发全量触发（head 注入样式 noPath:HEAD、
    // +600/+1500ms 导航重试、补丁 miss 客户端重同步），实测 4 秒内 6 次全量
    // 快照——重建窗口互相吞点击、镜像反复闪旧页。700ms 窗口内合并为一次。
    // v0.29：重应用（SOC 大屏）head 持续变更（childList:noPath:HEAD 样式注入）
    // 会周期性触发全量重同步——1.4MB 级快照连发。防抖窗口 700→2000ms：内容
    // 增量仍走补丁通道实时下发，全量重发只作低频兜底（尾部触发保证终态一致）。
    const since = Date.now() - lastFullDoneAt;
    if (since < 700) {
      const deferred = deferFull(700 - since + 30);
      return wait ? deferred : Promise.resolve(); // v0.166
    }
    domStartAt = Date.now();
    logger.log('[dbg] startDomMirror <- ' + (new Error().stack.split('\n')[2] || '?').trim().replace(/^at /, ''));
    // v0.142 全量快照链在这里收口，解决 false=没拍成；调用方按需要看这个结果。
    // 此前是 try/finally 不接错：doStartDomMirror 任何一步超时（snapshotReal 上限 10s）都变成拒绝
    // 原样抛给调用方，而防抖定时器、补丁冲刷、切页链这些调用点有的没接——一处没接就是未处理拒绝，
    // Node 默认直接退出进程。实测新浪重页一次 timeout:snapshot 把整个网关带崩，所有站点的会话一起掉
    domStarting = (async () => {
      let ok = true;
      try { await doStartDomMirror(); lastFullFailAt = 0; }
      catch (e) {
        // 失败只记一行：镜像保持上一次快照，补丁通道照常；下一次全量触发（导航兜底/样式变化/漂移自愈）再拍
        ok = false; lastFullFailAt = Date.now();
        try { logger.log('[dom   ] start failed: ' + String((e && e.message) || e).slice(0, 120)); } catch (eL) {}
      }
      finally {
        domStarting = null; lastFullDoneAt = Date.now();
        if (pendingFull) {
          pendingFull = false;
          deferFull(60);
        }
      }
      return ok;
    })();
    return domStarting;
  }
  // v0.146 三个上行绑定（补丁、滚动、画布指令）趁页面还是空白页先挂好，见 attachPageRuntime 开头；这里是兜底：
  // 那时没挂上才在这里再挂一次，并且每次都带超时。
  // 不能在页面载入后随手挂：puppeteer 的 exposeFunction 会等页面里每一个“已开始装载”的框架——给框架 Runtime.addBinding、
  // 在它的主世界里求值，哪个框架迟迟没有执行上下文就一直等。跨源广告框架很常见：测试机实测 CSDN 首页里有 9 个框架时，
  // 三次 exposeFunction 各等了 30 秒，首帧 90 秒出不来（页面主线程并不忙，快照本身 180 毫秒）。
  // 空白页只有主框架，毫秒级；之后的文档由预载脚本自动带上绑定。
  // 同一个页面上重复挂会报“已存在”，所以在途的那一次共用
  let exposing = null;
  const exposeUpstreamBindings = () => {
    if (domExposed || typeof page.exposeFunction !== 'function') return Promise.resolve(true);
    if (!exposing) {
      exposing = (async () => {
        if (!domExposed) {
          await withTimeout(page.exposeFunction('__xyPatch', (patches) => {
            if (!domActive || ws.readyState !== 1) return;
            // 串行化处理，避免并发截图竞态
              patchChain = patchChain.then(async () => {
              try {
              // v0.99 切页稳定门：等源站 DOM 静止期间结构补丁不下发（随后的全量快照覆盖），
              // 只放行轻量补丁（导航/主题/属性/选区/焦点）
              if (settleHold) {
                const light = patches.filter(p => p && (p.docClass !== undefined || p.__xyNav !== undefined || p.__xyProp !== undefined || p.__xySel !== undefined || p.__xyFocus !== undefined));
                if (!light.length) return;
                patches = light;
              }
              // 轻量主题补丁：html class 变更直改镜像根类名，不进重同步链
              // v0.99: SPA 路由切换上报（page-helpers 的 history 钩子）→ 立即推 location：
              // 客户端据此结束导航进度条、同步地址栏，不再等快照或 8s 超时
              const navPatch = patches.find(p => p && p.__xyNav !== undefined);
              if (navPatch && page) { try { sendJson({ type: 'location', url: mirrorSafeUrl(page.url(), true), hist: navPatch.__xyNavMode }); } catch (eN) {} } // v0.104 带上栈变化方式
              const dcPatch = patches.find(p => p && p.docClass !== undefined);
              if (dcPatch) sendJson({ type: 'doc-class', cls: dcPatch.docClass, attrs: dcPatch.docAttrs, style: dcPatch.docStyle, bcls: dcPatch.bodyClass, battrs: dcPatch.bodyAttrs, bstyle: dcPatch.bodyStyleAttr }); // v0.115 <html> 内联 style // v0.129 body 的 class/属性/内联 style
              let rest = patches.filter(p => p && p.docClass === undefined && p.__xyNav === undefined);
              // v0.17：属性补丁（程序化 checked/value）直发，不进结构差分
              const propPatches = rest.filter(p => p.__xyProp);
              if (propPatches.length && domActive && ws.readyState === 1) {
                sendJson({ type: 'dom-props', props: propPatches.map(p => p.__xyProp) });
              }
              rest = rest.filter(p => p.__xyProp === undefined && p.__xySel === undefined && p.text === undefined && p.append === undefined && p.attrs === undefined);
              // v0.17：选区补丁单独下发
              const selPatch = patches.find(p => p && p.__xySel);
              if (selPatch && domActive && ws.readyState === 1) sendJson({ type: 'dom-sel', ...selPatch.__xySel });
              // v0.18：焦点同步单独下发
              const focusPatch = patches.find(p => p && p.__xyFocus);
              if (focusPatch && domActive && ws.readyState === 1) sendJson({ type: 'focus-sync', id: focusPatch.__xyFocus.id });
              rest = rest.filter(p => p.__xyFocus === undefined);
              // v0.17 带宽：文本节点级/追加型补丁直发（O(增量) 而非 O(容器)）；
              // 追加先行——同批中文本补丁可能指向刚追加内容的子节点，顺序保证注册先于定位
              const appendPatches = patches.filter(p => p && p.append !== undefined);
              const textPatches = patches.filter(p => p && p.text !== undefined);
              // v0.102 追加/文本补丁改变了容器内容却不经过 lastPatchSent——清掉该容器的去重基线。
              // 否则之后一条合法的 inner（如"清空表格体"）会与陈旧基线同串而被吞（空→追加→再空）
              for (const p of appendPatches) if (p.id !== undefined) lastPatchSent.delete('o#' + p.id + ':i');
              for (const p of textPatches) if (p.id !== undefined) lastPatchSent.delete('o#' + p.id + ':i');
              if ((appendPatches.length || textPatches.length) && domActive && ws.readyState === 1) {
                sendJson({ type: 'dom-patches', patches: appendPatches.concat(textPatches), ep: snapEpoch }); // v0.89
              }
              // v0.29：属性补丁 O(1) 直发（不进瓦片批——无 DOM 重读，几十字节）
              const attrsPatches = patches.filter(p => p && p.attrs !== undefined);
              if (attrsPatches.length && domActive && ws.readyState === 1) {
                sendJson({ type: 'dom-patches', patches: attrsPatches, ep: snapEpoch }); // v0.89
              }
              if (!rest.length) return;
                if (rest.some(p => p && p.full)) {
                  const whys = patches.filter(p => p && p.full).map(p => p.why || '?');
                  const headOnly = whys.length > 0 && whys.every(w => /noPath:(HEAD|STYLE|TITLE|META|LINK|BASE)/.test(w));
                  if (headOnly) {
                    // 同样式集合的纯 churn 直接丢弃；变了才全量（15s 地板，churn 周期
                    // 重试 + 尾部兜底保证终态一致；body 内容由补丁通道持续保鲜）
                    const sig = await headSig();
                    if (sig !== null) {
                      if (sig === lastHeadSig) { logger.log('[dbg] head churn dropped (styles unchanged)'); return; }
                      if (Date.now() - lastFullDoneAt < 15000) {
                        if (!headChurnT) headChurnT = setTimeout(() => { headChurnT = null; startDomMirror().catch(() => {}); }, 15000 - (Date.now() - lastFullDoneAt) + 50);
                        return;
                      }
                      lastHeadSig = sig;
                    }
                  } else {
                    logger.log('[dbg] full patch why:', whys.slice(0, 3).join(' | ').slice(0, 200));
                  }
                  // 全量重同步也必须走瓦片化路径（明文快照在瓦片模式下是防御漏洞）
                  await startDomMirror();
                  return;
                }
                // v3：dom 与 frame 同路径——结构+瓦片补丁（均零明文）。60ms 合并窗 +
                // 同路径去重（流式回复逐字变更只保留最新态），每批一次整页截图统一
                // tileize。事件驱动：静止页零消息、零流量，不存在任何帧率概念。
                // v0.119 这批变更到来前缓冲区是否为空——是，说明它是一阵变更的开始
                const burstStart = structBuf.size === 0;
                for (const p of rest) {
                  if (!p || (p.id === undefined && p.path === undefined)) continue;
                  const key = (p.id !== undefined) ? '#' + p.id : p.path;
                  // outer 含子树：同目标 outer 与 inner 在合并窗内相遇时保留 outer
                  const kind2 = (p.outer !== undefined) ? 'outer' : 'inner';
                  if (kind2 === 'inner' && structBuf.get(key) === 'outer') continue;
                  structBuf.set(key, kind2);
                }
                // v0.29：合并窗 60→150ms——持续变更型仪表盘（SOC 大屏）瓦片批
                // 16/s（每批整页截图+PNG 切块）是带宽与 CPU 双大头；150ms（≈6.7fps）
                // 对背景构件视觉足够，文本/值通道不受此窗影响
                // v0.119 节流而非固定延迟：距上一批发出已满一个合并窗（150ms），这一批立即下发；其余攒到窗尾。
                // 每个窗至多一批，发送频率与原来固定攒 150ms 相同；但空闲后的第一批变更不再多等一个窗——
                // 点击、按键之后页面的第一下反应就是这一批（此前实测点击到内容上屏 188ms，其中这 150ms 占了大半）。
                if (structTimer) return;
                structTimer = setTimeout(async () => {
                  structTimer = null;
                  if (dead || ws.readyState !== 1) { structBuf.clear(); return; }
                  structSentAt = performance.now();
                  const batch = [...structBuf.entries()].map(([key, kind2]) => ({ key, [kind2]: 1 }));
                  structBuf.clear();
                  // 异步兜底：截图超时/导航销毁上下文一旦以 unhandled rejection
                  // 冒泡会击穿整个网关进程（Node>=15 默认退出）
                  try { await tilesPatches(batch); } catch (e) { logger.log('[patch] batch err:', e && e.message); }
                }, Math.max(0, STRUCT_MERGE_MS - (performance.now() - structSentAt)));
              } catch (e) {}
            });
          }), 8000, 'exposePatch');
          try {
            await withTimeout(page.exposeFunction('__xyScrollPing', (st) => {
              if (!domActive || ws.readyState !== 1 || mode !== 'dom') return;
              if (scrollHold) return; // v0.177 重建的页面还在页顶、没滚回访客的位置：这时候的“位置”不是访客该在的地方
              const key = scrollKeyOf(st.sx, st.sy, st.scrollers);
              if (key === lastScrollKey) return;
              // v0.120 回声过滤：多帧滚动动画里较早的上报晚到时，ping 与最新键不同但仍是回声，
              // 2s 内客户端上报过的任何位置都不回推；每秒一次的兜底强制 ping 在客户端刚滚动过
              // 1.5s 内不下发——此时服务端位置只会等于或落后于客户端，回推只会把镜像拽回
              const nowPing = Date.now();
              scrollEchoKeys = scrollEchoKeys.filter((k) => nowPing - k.t < 2000);
              if (scrollEchoKeys.some((k) => k.key === key)) return;
              if (st && st.force && nowPing - lastClientScrollAt < 1500) return;
              lastScrollKey = key;
              lastScrollPos = { sx: Number(st.sx) | 0, sy: Number(st.sy) | 0 }; // v0.143
              sendJson({ type: 'scroll-sync', sx: st.sx, sy: st.sy, scrolls: st.scrollers || [] });
            }), 8000, 'exposePing');
          } catch (e) {}
          // v0.14：canvas 2D 指令流上行通道（60ms 合并批量下发 canvas-ops）
          try {
            await withTimeout(page.exposeFunction('__xyCanvasOps', (batches) => {
              if (!domActive || ws.readyState !== 1 || mode !== 'dom') return;
              if (!Array.isArray(batches)) return;
              const payload = JSON.stringify({ type: 'canvas-ops', batches });
              if (payload.length > 512 * 1024) return; // 防御：异常巨批丢弃（正常批 << 64KiB）
              ws.send(payload);
              ws._bytes = (ws._bytes || 0) + payload.length;
              ws._chunks = (ws._chunks || 0) + 1;
            }), 8000, 'exposeCanvas');
          } catch (e) {}
          domExposed = true;
        }
        return true;
      })().finally(() => { exposing = null; });
    }
    return exposing;
  };
  async function doStartDomMirror() {
    const tSnap0 = Date.now(); // v0.99: 快照分步计时（>600ms 记一行 [snap] timing）
    let tSnapA = tSnap0, tSnapB = 0, tSnapC = 0;
    // v0.146 首拍之前分段计时（注入、绘制模式、绑定、观察者、预取）：首拍之前超过 2 秒时记一行各段用了多少。
    // 测试机实测 CSDN 首帧前等了 90 秒，[snap] timing 只看得出 pre 很长，看不出停在哪一段
    const preT = { helpers: 0, paint: 0, expose: 0, helpers2: 0, observer: 0, xframe: 0, dpr: 0 };
    let preT0 = Date.now();
    const preMark = (step) => { const n = Date.now(); preT[step] += n - preT0; preT0 = n; };
    // v0.38 首注入加超时+失败可见：此前裸 await——页面繁忙悬挂或注入源语法
    // 坏（模板字面量转义事故实测）都被静默吞掉，会话从此零快照零补丁
    await withTimeout(page.evaluate(sessHelpers), 8000, 'helpers').catch((e) => {
      logger.log('[dom   ] helpers inject fail:', e && e.message);
    });
    preMark('helpers');
    // v0.144 不绘制跟着模式走：dom 不画，frame / dl 照旧。页面新建或导航后 helpers 重新装的样式表缺省是不画，这里按会话模式定下来
    try { await applyPaintMode(); } catch (e) {}
    preMark('paint');
    if (obfSess && mode === 'dom') {
      // 编码表注入源站页（sanitizeClone 序列化时置换文本码点）
      await withTimeout(page.evaluate((m) => { window.__xyObfMap = m; }, obfSess.plain), 8000, 'obfmap').catch(() => {});
    }
    await exposeUpstreamBindings();
    preMark('expose');
    domActive = true;
    // observer 先挂后拍（关键顺序）：原实现快照之后才挂 observer，快照期间二次
    // 导航（POST→302→落地页）会让快照发出旧内容且新文档上无任何 observer——
    // 该会话从此零补丁零触发（实测 css 永久冻结的一种成因）。先挂可观测窗口
    // 覆盖整个快照期；PAGE_HELPERS 注入加超时防导航竞态悬挂。
    await withTimeout(page.evaluate(sessHelpers), 8000, 'helpers').catch((e) => {
      logger.log('[dom   ] helpers inject fail:', e && e.message);
    });
    preMark('helpers2');
    // v0.165 文档身份标记：只在这里（服务端主动装配镜像时）写，不随“新文档脚本”带入——导航处理里据此分辨“只是 # 后面变了”与“同一个地址重新加载”
    try { await withTimeout(page.evaluate(() => { window.__xyDoc = document; }), 4000, 'docmark'); } catch (e) {}
    // v0.139 这一步与下面的 DPR 写入原先是不带超时的 await：页面主线程被源站脚本长时间占住时（淘宝首页实测
    // 40 多秒不出首帧、也不报错）会话就一直停在这里。现在各给 8 秒，超时按“没挂上”继续往下拍
    await withTimeout(page.evaluate(() => {
      // v0.27 修复：attachShadow 包装器引用的 window.__xyObserveShadow 此前
      // 从未被赋值（历史空引用）——注入后创建的影子根（含 closed）一直没挂
      // observer，closed 组件的动态变化对镜像不可见
      if (window.__xy && window.__xy.observeShadow) window.__xyObserveShadow = window.__xy.observeShadow;
      if (window.__xy && window.__xy.observeIframe) window.__xyObserveIframe = window.__xy.observeIframe;
      if (window.__xyObs) window.__xyObs.disconnect();
      window.__xyObs = new MutationObserver((recs) => {
        try { if (window.__xyBlobTouched) window.__xyBlobTouched(recs); } catch (e) {}
        let out = [];
        try { out = window.__xy.patchesOf(recs) || []; } catch (e) {} // v0.101
        if (out.length) window.__xyPatch(out);
      });
      window.__xyObs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      // v0.17：属性 setter 劫持队列（程序化 checked/value 变更）60ms 合并下发
      if (window.__xyPropTimer) clearInterval(window.__xyPropTimer);
      window.__xyPropTimer = setInterval(() => {
        if (!window.__xyPropQ || !window.__xyPropQ.size) return;
        const out = [...window.__xyPropQ.values()];
        window.__xyPropQ.clear();
        window.__xyPatch(out.map((p) => ({ __xyProp: p })));
      }, 60);
      // v0.17：媒体元素状态（播放/暂停/seek/音量/进度）并入同一通道；
      // timeupdate 1s 节流（暂停/seek/音量事件即时）
      if (!window.__xyMediaHooked) {
        window.__xyMediaHooked = true;
        let lastT = 0;
        const mediaPing = (el) => {
          try {
            if (!el || !el.tagName || !/^(VIDEO|AUDIO)$/.test(el.tagName)) return;
            if (!window.__xy || !window.__xyPropQ) return;
            const id = window.__xy.idOf(el);
            if (id === null) return;
            window.__xyPropQ.set(id, { id, media: { paused: el.paused, t: el.currentTime, muted: el.muted, vol: el.volume } });
          } catch (e) {}
        };
        for (const ev of ['play', 'pause', 'seeked', 'volumechange']) window.addEventListener(ev, (e) => mediaPing(e.target), true);
        window.addEventListener('timeupdate', (e) => {
          const now = Date.now();
          if (now - lastT < 1000) return;
          lastT = now;
          mediaPing(e.target);
        }, true);
      }
      // v0.17：选区镜像——selectionchange 150ms 节流。镜像内容在客户端 shadow
      // root 内，文档级 Selection API 无法跨边界设置；改为下发选区矩形
      // （Range.getClientRects + 滚动偏移 → 页面坐标），客户端绝对定位高亮层
      // 呈现（随镜像文档流滚动）。搜索高亮/表格选择类业务由此跟随。
      if (!window.__xySelHooked) {
        window.__xySelHooked = true;
        let selT = null, lastSelKey = '';
        document.addEventListener('selectionchange', () => {
          if (selT) return;
          selT = setTimeout(() => {
            selT = null;
            try {
              const s = document.getSelection();
              if (!s || s.rangeCount === 0 || s.isCollapsed) return;
              const r = s.getRangeAt(0);
              const rects = [];
              for (const rc of r.getClientRects()) {
                if (rects.length >= 200) break;
                if (rc.width < 1 || rc.height < 1) continue;
                rects.push([Math.round(rc.left + window.scrollX), Math.round(rc.top + window.scrollY), Math.round(rc.width), Math.round(rc.height)]);
              }
              if (!rects.length) return;
              const key = JSON.stringify(rects);
              if (key === lastSelKey) return;
              lastSelKey = key;
              window.__xyPatch([{ __xySel: { rects } }]);
            } catch (e) {}
          }, 150);
        });
      }
      // v0.18：焦点同步——源站 JS 聚焦字段（autofocus/校验定位）时镜像跟随光标。
      // 300ms 节流；body/无焦点发 null
      if (!window.__xyFocusHooked) {
        window.__xyFocusHooked = true;
        let fT = null, lastF = undefined;
        const ping = () => {
          fT = null;
          try {
            const ae = document.activeElement;
            const id = (ae && ae !== document.body && ae !== document.documentElement && window.__xy) ? window.__xy.idOf(ae) : null;
            if (id === lastF) return;
            lastF = id;
            window.__xyPatch([{ __xyFocus: { id } }]);
          } catch (e) {}
        };
        window.addEventListener('focusin', () => { if (!fT) fT = setTimeout(ping, 300); }, true);
        window.addEventListener('focusout', () => { if (!fT) fT = setTimeout(ping, 300); }, true);
      }
      // v0.14：现存 shadow root 全量兜底观察（attachShadow patch 覆盖此后新建的）
      if (window.__xy && window.__xy.observeShadows) window.__xy.observeShadows();
      // v0.14：现存同源 iframe 文档观察（load 钩子覆盖此后加载的）
      if (window.__xy && window.__xy.observeIframes) window.__xy.observeIframes();
    }), 8000, 'observer').catch(() => {});
    preMark('observer');
  // v0.26：force=true 重抓既有条目（周期刷新通道）；返回内容发生变化的 url 列表
  async function prepareXframes(force) {
      // v0.26 prepareXframes(force)：跨源 iframe 同源化——服务端代理抓取（无访客凭据，6s/512KB，仅
      // text/html）→ 页内 sanitize（剥 script/事件属性，资产 URL 改写为
      // /m/x/<secret>/<b64(origin)>）→ 存 window.__xyXframe，sanitizeClone 的
      // iframe 分支用它替代占位块。secret 每会话随机；origin 注册表限定"本会话
      // 源站实际嵌入过的源"（防开放代理）。抓取失败保持占位回退
      if (dead || xframeBusy || !config.crossOriginFrameOrigins.length) return [];
      xframeBusy = true;
      let xframeChanged = [];
      try {
        const xfCand = await withTimeout(page.evaluate(xframe.listCandidates, !!force), 4000, 'xfcand');
        if (dead) return [];
        if (xfCand.length) {
          if (!xframeSecret) {
            xframeSecret = crypto.randomBytes(12).toString('hex');
            if (!xframeOrigins.has(xframeSecret)) xframeOrigins.set(xframeSecret, new Set());
          }
          const origins = xframeOrigins.get(xframeSecret);
          const htmls = [];
          for (const raw of xfCand) {
            try {
              const url = new URL(raw, sessionOrigin);
              if (dead || url.username || url.password || !config.crossOriginFrameOrigins.includes(url.origin)) continue;
              const abs = url.href;
              const html = await xframe.fetchHtml(abs, trackRequest);
              if (html && !dead) { origins.add(new URL(abs).origin); htmls.push({ url: abs, html }); }
            } catch (e) {}
          }
          if (htmls.length) {
            await withTimeout(page.evaluate(xframe.storeSanitized, htmls, xframeSecret), 4000, 'xfstore').then((ch) => { xframeChanged = ch || []; }).catch(() => {});
          }
        }
      } catch (e) {}
      finally { xframeBusy = false; }
      return xframeChanged;
  }
    // v0.25/0.26：跨源 iframe 同源化内容预取（首拍全量），周期刷新定时器对
    // 变化条目推宿主 outer 补丁（客户端整替 iframe，srcdoc 随新内容到达）
    try { await prepareXframes(false); } catch (e) {}
    preMark('xframe');
    if (!xframeTimer) {
      // 显式解析（此前 '0' 被 || 吞成 15000，setInterval(fn,0) 还会退化为疯转）：
      // 0=禁用周期刷新，非法/缺省 15000
      const xframeRefreshMs = Number(process.env.XFRAME_REFRESH_MS ?? 15000);
      if (Number.isFinite(xframeRefreshMs) && xframeRefreshMs > 0) {
        xframeTimer = setInterval(async () => {
          if (mode !== 'dom' || !domActive || dead || !page || ws.readyState !== 1) return;
          try {
            const changed = await prepareXframes(true);
            if (!changed || !changed.length) return;
            const patches = await withTimeout(page.evaluate((urls) => {
              const out = [];
              for (const f of document.body.querySelectorAll('iframe')) {
                if (urls.includes(f.src)) out.push({ id: window.__xy.idOf(f), outer: window.__xy.sanitizeClone(f).outerHTML });
              }
              return out;
            }, changed), 5000, 'xframePush').catch(() => null);
            if (patches && patches.length && ws.readyState === 1) sendJson({ type: 'dom-patches', patches });
          } catch (e) {}
        }, xframeRefreshMs);
      }
    }
    // v4：dom 快照零截图（文本/输入框外观由客户端原生渲染，字体由源站 CSS 自带）。
    // frame 模式仍需整页截图作条带底板。
    await withTimeout(page.evaluate((d) => { window.__xyDpr = d; }, DPR), 8000, 'dpr').catch(() => {});
    tSnapA = Date.now(); // helpers 注入 + observer 挂载 + xframe 预取 完成
    preMark('dpr');
    if (tSnapA - tSnap0 >= 2000) logger.log('[snap   ] pre slow: ' + Object.keys(preT).map((k) => k + '=' + preT[k]).join(' ') + ' (total ' + (tSnapA - tSnap0) + 'ms)');
    if (mode === 'frame') {
      try {
        const shotF = await withTimeout(sessionExclusive(() => captureShot({ format: 'png', captureBeyondViewport: true })), 8000, 'frameSheet');
        await withTimeout(page.evaluate((b64) => { window.__xyFrameShot = b64; }, shotF.data), 8000, 'frameshot');
      } catch (e) { await withTimeout(page.evaluate(() => { window.__xyFrameShot = null; }), 4000, 'frameshotClr').catch(() => {}); }
    }
    // v0.178 收 DOM 的会话样式表走直通（快照里是 /m 引用，由采集方去源站取）：内联路径要靠页面里的脚本 fetch 样式表文本，
    // 而收 DOM 模式下页面的 fetch 是数据请求、都交给宿主答复——样式表文本取不到，快照里的样式就成了空的
    const snap = await withTimeout(page.evaluate((wf, pt) => window.__xy.snapshotReal(wf, pt), mode === 'frame', collector ? true : CSS_PASS), 10000, 'snapshot');
    tSnapB = Date.now(); // 页内 snapshotReal（CSS 采集 + 整树 sanitizeClone + 锚点）完成
    // v0.139 这两条只是写日志的诊断，原先却不带超时地排在快照下发之前：主线程一卡，拍好的快照也发不出去
    try {
      const diag = await withTimeout(page.evaluate(() => window.__xyCssDiag || null), 1500, 'snapdiag').catch(() => null);
      if (diag) logger.log(`[snapcss] ${diag.url} links=${diag.hrefs.length}(${diag.hrefs.map(h => h.split('/').pop()).join(',')}) kf=${diag.kf} cssLen=${diag.styleLen + diag.linkLen}`);
    } catch (e) {}
    try {
      const foc = await withTimeout(page.evaluate(() => document.activeElement ? (document.activeElement.tagName + '#' + (document.activeElement.id || '')) : 'none'), 1500, 'snapfocus').catch(() => 'n/a');
      logger.log('[dom   ] post-snapshot focus:', foc);
    } catch (e) {}
    let siteFaces = '';
    if (obfSess && mode === 'dom') {
      // 网站自有 @font-face（艺术字/品牌字）：解析 family/weight/src 字体 URL，
      // 为每个字体构建 PUA 孪生（构建失败则优雅跳过——该族 PUA 文本落到栈内
      // 后续 MiSans 面，普通黑体渲染而非豆腐）
      const ent = obfSessions.get(obfSess.sid);
      const siteFonts = [];
      const ffRe = /@font-face\s*\{([^}]*)\}/g;
      let fm;
      while ((fm = ffRe.exec(snap.css)) && siteFonts.length < 6) {
        const blk = fm[1];
        const fam = (blk.match(/font-family\s*:\s*['"]?([^;'"]+?)['"]?\s*(?:;|$)/) || [])[1];
        let url = (blk.match(/src\s*:[^;]*?url\((['"]?)([^)'"]+?\.(?:woff2|woff|ttf|otf))\1/i) || [])[2];
        if (!fam || !url || /^data:/i.test(url)) continue;
        try { url = new URL(unproxyAsset(url), sessionOrigin).href; } catch (e) { continue; }
        const wRaw = ((blk.match(/font-weight\s*:\s*([^;]+)/) || [])[1] || '400').trim();
        const w = /^\d+$/.test(wRaw) ? wRaw : '400';
        if (siteFonts.some(x => x.fam === fam && x.w === w)) continue;
        siteFonts.push({ fam, w, url });
      }
      const built = [];
      for (const sf of siteFonts) {
        const buf = await buildObfTwin(ent, sf.url);
        if (buf && buf.length > 500) built.push({ fam: sf.fam, w: sf.w, buf });
      }
      if (built.length) {
        ent.siteFonts = built;
        siteFaces = built.map((x, i) =>
          '@font-face{font-family:"' + x.fam.replace(/"/g, '') + '";src:url(/m/obf/' + obfSess.sid + '/site-' + i + '.woff2) format("woff2");font-weight:' + x.w + ';font-display:block;unicode-range:U+F0000-10FFFF}').join('');
        logger.log(`[obf   ] site-font twins: ${built.map(x => x.fam + '/' + Math.round(x.buf.length / 1024) + 'KB').join(', ')}`);
      } else ent.siteFonts = null;
    }
    const obfCssBlock = (obfSess && mode === 'dom') ? (obfFacesCss(obfSess.sid, obfFamiliesFromCss(snap.css)) + siteFaces) : '';
    // css 内 url() 已在快照采集时按所属样式表基址改写为 /m(/m/o) 代理路径。
    // v0.17 带宽：css 与上次快照相同（SPA 路由切换常态）则不再重发——导航兜底
    // 重拍的快照从 ~css+html 缩到 ~html；hello（含断线恢复）后重置必发全量
    const cssFixed = snap.css + obfCssBlock;
    const cssSame = !collector && (lastCssSent !== null && lastCssSent === cssFixed); // v0.178 收 DOM 的会话每张快照都带样式：采集方不留会话状态，每张都要能用
    if (!cssSame) lastCssSent = cssFixed;
    let snapPath0 = ''; try { snapPath0 = mirrorSafeUrl(page.url()); } catch (eP) {}
    const payload = JSON.stringify(Object.assign({ type: 'dom-snapshot', ep: snapEpoch + 1, path: snapPath0, css: cssSame ? undefined : cssFixed, cssSame: cssSame || undefined, html: snap.html, title: snap.title, w: viewW, h: viewH, tiles: snap.tiles || [], frame: snap.frame || null, docClass: snap.docClass || '', docAttrs: snap.docAttrs || '', bodyStyle: snap.bodyStyle || '', bodyClass: snap.bodyClass || '', bodyAttrs: snap.bodyAttrs || '', bodyStyleAttr: snap.bodyStyleAttr === undefined ? null : snap.bodyStyleAttr, sx: snap.sx || 0, sy: snap.sy || 0, scrollers: snap.scrollers || [], bodyId: snap.bodyId, docStyle: snap.docStyle, docType: snap.docType })); // v0.175 docType：源站的文档类型；快照里没有这个字段（undefined）时 JSON 里不出现，客户端照旧按 <!DOCTYPE html> 建
    ws.send(payload);
    ws._bytes = (ws._bytes || 0) + payload.length;
    ws._chunks = (ws._chunks || 0) + 1;
    snapEpoch++; // v0.89: 快照已发，后续补丁属新一代
    // v0.99: 全量快照重建了客户端整棵树——补丁去重基线与 kidKeep 基线必须同时清零。
    // 此前 lastPatchSent 跨快照保留：与快照前内容相同的 inner 补丁被当成"重复"静默丢弃
    //（新对话页实测：快照②拍在"侧栏卸载"的过渡态，随后侧栏重挂的 inner 补丁与快照①
    // 之后那条内容一致 → 被去重 → 镜像永久缺侧栏，直到约 20s 后漂移自愈）
    lastPatchSent.clear();
    // v0.139 快照下发之后的几步（清补丁基线、记签名与元素数、重放缓存的签名）也都带超时：它们原先可以无限等，
    // 而 sync-ready 与输入分发要等这一步整个返回——主线程卡住时访客看得见画面却点不动
    try { await withTimeout(page.evaluate(() => { if (window.__xyKids) window.__xyKids.clear(); if (window.__xyKidsIds) window.__xyKidsIds.clear(); if (window.__xyKidsNodes) window.__xyKidsNodes.clear(); }), 3000, 'kids').catch(() => {}); } catch (e) {}
    // 占用的预算，再在全局预算内缓存；超预算（其他会话占满）则放弃缓存，
    // resume 退化为全量——功能无损，仅少一次加速
    if (snapReplay) { snapReplayBytes -= snapReplay.payload.length; snapReplay = null; }
    { const sigR = await withTimeout(quickDomSig(page), 1500, 'snapSig').catch(() => null); if (sigR) lastSnapDomSig = sigR; } // v0.55 门控基线（无条件记录）
    // v0.56 drift 基准：记录快照完成时刻的服务端元素数——漂移检测以此为口径。
    // 此前用实时数：beacon 页 2s 轮询让 DOM 持续演进，快照永远落后 → 假漂移
    // 151 元素 → 10s 一次自愈重拍 → 无限重建循环（页面完全不可用）
    try { lastSnapServerEls = await withTimeout(page.evaluate(() => document.body.getElementsByTagName('*').length - document.body.querySelectorAll('script, noscript, template, [data-xy-space]').length), 1500, 'snapEls').catch(() => null); } catch (e2) {}
    if (payload.length <= 2 * 1024 * 1024 && snapReplayBytes + payload.length <= SNAP_REPLAY_BUDGET) {
      // v0.53：重放帧必须自带 css——resume 的客户端是新文档（lastCss=null），
      // cssSame 压缩掉的 css 若缺席，客户端 buildMirror(css=null) 直接失败
      try {
        const cacheObj = JSON.parse(payload);
        cacheObj.css = cssFixed; delete cacheObj.cssSame;
        const fullPayload = JSON.stringify(cacheObj);
        const sig = await withTimeout(quickDomSig(page), 1500, 'replaySig').catch(() => null);
        if (sig && fullPayload.length <= 2 * 1024 * 1024) { snapReplay = { payload: fullPayload, sig }; snapReplayBytes += fullPayload.length; }
      } catch (e) {}
    }
    // v0.75 布局对账：快照落位（客户端构建+字体/图片在途）给 1.8s，随后抽查
    if (mode === 'dom' && Array.isArray(snap.fpFid) && snap.fpFid.length >= 6) scheduleFp(snap.fpFid);
    // v0.48 像素蒙皮：快照后立即截全页图发给客户端叠加在镜像 DOM 之上——
    // 文字是服务端 Linux Chromium 光栅化的位图，访客端不再自行渲染文字
    // → 视觉 100% 还原。DOM 层 pointer-events 正常处理交互（打字/点击/
    // 悬停），蒙皮 pointer-events:none 不挡事件。默认 XY_PIXEL_SKIN=1 开启
    if (process.env.XY_PIXEL_SKIN === '1' && mode === 'dom' && page) {
      try {
        const skin = await withTimeout(sessionExclusive(() => captureShot({
          format: 'jpeg', quality: 80,
          clip: { x: 0, y: 0, width: viewW, height: viewH, scale: 1 },
        })), 3000, 'pixelSkin').catch(() => null);
        if (skin && ws.readyState === 1) {
          const skinPl = JSON.stringify({ type: 'pixel-skin', url: 'data:image/jpeg;base64,' + skin.data, w: viewW, h: viewH });
          ws.send(skinPl);
          ws._bytes = (ws._bytes || 0) + skinPl.length;
        }
      } catch (e) {}
    }
    // v0.47 零延迟 flush：快照期间 observer 累积的变更立即序列化下发——
    // 补丁在同一个 WS tick 背靠背到达（客户端先处理快照再处理补丁，中间
    // 不再有 150ms 空窗）。消除"深色空壳→内容渐现"的分批出现
    if (structBuf.size > 0) {
      const batch = [...structBuf.entries()].map(([key, kind2]) => ({ key, [kind2]: 1 }));
      structBuf.clear();
      if (structTimer) { clearTimeout(structTimer); structTimer = null; }
      tilesPatches(batch).catch(() => {});
    }
    logger.log('[dom   ] mirror started');
    // v0.128 诊断（XY_ORIGIN_DIAG=1）：源站运行时环境快照，与访客端 sitediag 打印的同一组值对比，定位“两端布局状态不同”的站点
    if (process.env.XY_ORIGIN_DIAG === '1') {
      try {
        const dg = await withTimeout(page.evaluate(() => {
          const qs = ['(max-width: 768px)', '(max-width: 960px)', '(max-width: 1280px)', '(pointer: coarse)', '(hover: none)', '(prefers-reduced-motion: reduce)'];
          const fsRules = []; const walkFs = (rules, ctx) => { for (const r of rules) { try { if (r.cssRules && r.type !== 1) { walkFs(r.cssRules, ctx + (r.conditionText ? '@' + (r.type === 4 ? 'media' : 'supports') + '(' + r.conditionText + ') ' : '')); continue; } if (r.selectorText && r.style && r.style.fontSize && /(^|[\s,>+~])(html|:root)(?![\w-])/.test(r.selectorText)) fsRules.push(ctx + r.selectorText.slice(0, 60) + ' {font-size:' + r.style.fontSize + '}'); } catch (e) {} } };
          let sheetsN = 0, accN = 0; for (const sh of document.styleSheets) { sheetsN++; try { walkFs(sh.cssRules, ''); accN++; } catch (e) {} }
          return { iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio, hc: document.documentElement.className.slice(0, 80), bc: document.body.className.slice(0, 80),
            hs: (document.documentElement.getAttribute('style') || '').slice(0, 160), bs: (document.body.getAttribute('style') || '').slice(0, 160),
            hfs: getComputedStyle(document.documentElement).fontSize, bfs: getComputedStyle(document.body).fontSize, bz: getComputedStyle(document.body).zoom,
            vv: window.visualViewport ? [Math.round(visualViewport.width), Math.round(visualViewport.height), visualViewport.scale] : null,
            mq: qs.map((q) => q + '=' + matchMedia(q).matches).join(' '), sheets: sheetsN, accessible: accN, fsRules: fsRules.slice(0, 12) };
        }), 2000, 'originDiag').catch(() => null);
        if (dg) logger.log('[diag  ] origin ' + JSON.stringify(dg));
      } catch (e) {}
    }
    tSnapC = Date.now();
    if (tSnapC - tSnap0 > 600) logger.log('[snap   ] timing total=' + (tSnapC - tSnap0) + 'ms pre=' + (tSnapA - tSnap0) + ' real=' + (tSnapB - tSnapA) + ' post=' + (tSnapC - tSnapB) + ' html=' + Math.round((snap.html || '').length / 1024) + 'KB css=' + Math.round((snap.css || '').length / 1024) + 'KB payload=' + Math.round(payload.length / 1024) + 'KB tiles=' + ((snap.tiles || []).length));
    // v0.116：基线取"快照那一刻"的签名。此前置 null、由下一拍 1Hz 采样重定——快照拍完到下一拍
    // 之间（最长 1s）注入的样式被当成基线的一部分，永远不会触发重拍。CSS-in-JS 的 SPA 恰恰
    // 在 DOMContentLoaded 后一两秒内集中注入 <style>（news.qq.com 首页：快照 cssLen=136，
    // 源站随后注入 33 个 <style>），镜像 DOM 层因此永远缺样式。
    lastCssSig = (snap && snap.cssSig) || null;
    // v3：dom 模式无帧流（客户端本地渲染，更新全部事件驱动——补丁/滚动同步/
    // canvas 元素捕获）；帧差分通道仅属于显式 frame（像素直出）模式
    if (mode === 'frame') {
      startDiffLoop();
      // captureBeyondViewport 截图会中断 Page.screencast 帧流——重启
      cdp.send('Page.stopScreencast').catch(() => {});
      setTimeout(() => { if (mode === 'frame') cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }).catch(() => {}); }, 80);
    } else {
      if (canvasSigsReset) canvasSigsReset(); // 重同步后旧基准必然失配（防"画面变化但比对为同"冻结）
      startCanvasWatch();
    }
  }

  // 结构+瓦片补丁（v3）：一批变更合并为一次整页截图；每个变更子树在页面内
  // tileize（文本→带服务端像素背景的等大占位，元素锚定）后以 inner/outer 下发。
  // 客户端替换后瓦片随镜像文档流排版——无坐标、无图层、无帧率，零明文。
  async function tilesPatches(patches) {
    if (!page) return; // v0.39 页面被空闲逐出：补丁序列化挂起（复活后全量重同步）
    if (patches.some(p => p && p.full)) { await startDomMirror(); return; }
    // 祖先后代去重：祖先 innerHTML 已含后代最终态；按深度排序祖先优先，
    // 后到的祖先会移除已收入的其后代（深度沿用 path 计算；id 版本 path 恒存在）
    const sorted = [...patches].filter(p => p && p.key !== undefined && (p.inner !== undefined || p.outer !== undefined))
      .sort((a, b) => String(a.path ?? '').split('/').length - String(b.path ?? '').split('/').length);
    const items = [];
    for (const p of sorted) {
      const pp = String(p.path ?? p.key);
      if (items.some(q => pp === q.path || pp.startsWith(q.path + '/'))) continue;
      for (let k = items.length - 1; k >= 0; k--) {
        if (items[k].path.startsWith(pp + '/')) items.splice(k, 1);
      }
      items.push({ key: p.key, path: pp, outer: p.outer !== undefined ? 1 : undefined, inner: p.outer !== undefined ? undefined : 1 });
    }
    if (!items.length) return;
    const out = await withTimeout(page.evaluate(async (list) => {
      const out2 = [];
      // v0.38.1 补丁通道 blob 内联：快照后新建的 blob 引用走补丁透传到访客端
      // 必然加载失败（异步 toBlob 晚于首帧快照，secprobe 实测）。序列化前解析
      // ——同步预检零选择器命中即零开销；命中才跑（≤400ms race，预算上限同快照）
      try {
        if (document.body && document.body.querySelector('[src^="blob:"], [href^="blob:"], [poster^="blob:"]')) {
          await Promise.race([window.__xyResolveBlobs(), new Promise((r3) => setTimeout(r3, 400))]);
        }
      } catch (e) {}
      // v0.23 窗口平移检测：inner 补丁先与上次下发的子元素序列比对——虚拟滚动
      // 整窗重建的形态是 old.slice(k) ≡ new 前段（下移，删头+尾部新增）或反向
      // （上移）。命中则发 O(增量) 的 delHead+append / prepend+delTail，不命中
      // 回退整段 inner。prev 序列按容器 id 记忆（≤32 容器防内存）
      if (!window.__xyKids) window.__xyKids = new Map();
      if (!window.__xyKidsIds) window.__xyKidsIds = new Map(); // v0.123 各容器上次下发时每个子元素的 id（与 __xyKids 同步维护）
      if (!window.__xyKidsNodes) window.__xyKidsNodes = new Map(); // v0.126 各容器上次下发时每个子元素对应的源站节点对象（判断“内容相同但被重挂载”）
      const xyNormH = (arr) => { let h = 0; const s = arr.join(''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }; // v0.89: 基线指纹
      for (const it of list) {
        try {
          const ref = (it.key !== undefined && String(it.key)[0] === '#') ? Number(String(it.key).slice(1)) : it.path;
          let live = window.__xy.find(ref);
          if (!live) continue;
          if (live.nodeType === 3) live = live.parentElement;
          if (!live || live.nodeType !== 1) continue;
          // v0.37 flush 期连接校验：入队时还挂在树上、flush 时已离体的节点
          //（图表库 dispose 竞态）镜像端必 miss——离体零视觉价值，丢弃
          if (live.isConnected === false) continue;
          const cl = window.__xy.sanitizeClone(live);
          if (it.outer !== undefined) {
            const html = cl.outerHTML;
            if (html) out2.push({ id: ref, path: it.path, outer: html });
            continue;
          }
          const kids = [...cl.children].map(c2 => c2.outerHTML);
          // 比对用规范化串：虚拟滚动每轮整窗重建，data-xy-id 随元素新建而变化，
          // 内容本体相同——剥离 id 属性后比对（发送内容保留原串，新行携带新 id）
          const norm = (h2) => h2.replace(/ data-xy-id="\d+"/g, '');
          const kidsN = kids.map(norm);
          const kidsKey = (typeof ref === 'number' ? '#' + ref : 'p' + it.path) + ':kids';
          const prev = window.__xyKids.get(kidsKey);
          const kidsIds = kids.map((h4) => { const m4 = / data-xy-id="(\d+)"/.exec(h4); return m4 ? Number(m4[1]) : 0; }); // v0.123
          const prevIds = window.__xyKidsIds.get(kidsKey) || [];
          const prevNodes = window.__xyKidsNodes.get(kidsKey) || []; // v0.126
          // v0.126 与克隆子元素一一对齐的源站子元素（sanitizeClone 会删掉 script/noscript/template/meta）
          const liveKids = [...live.children].filter((n5) => !/^(SCRIPT|NOSCRIPT|TEMPLATE|META)$/.test(n5.tagName));
          if (prev && prev.length >= 4 && kidsN.length >= 4 && window.__xyKids.size <= 32) {
            // 下移检测：old.slice(k) ≡ new[0..len-k)
            let shift = 0;
            for (let k = 1; k <= prev.length - 4; k++) {
              if (prev.slice(k).every((h3, i) => h3 === kidsN[i]) && prev.length - k <= kidsN.length) { shift = k; break; }
            }
            if (shift > 0) {
              const tail = kids.slice(prev.length - shift).join('');
              const ph = xyNormH(prev); // v0.89: 携带服务端认定的客户端子元素基线指纹
              const idsNow = kidsIds.slice(); for (let i4 = 0; i4 < prev.length - shift && i4 < kidsIds.length; i4++) { if (prevIds[i4 + shift] && window.__xy.restamp(live.children[i4], prevIds[i4 + shift])) idsNow[i4] = prevIds[i4 + shift]; } // v0.123 保留段沿用旧 id
              window.__xyKids.set(kidsKey, kidsN); window.__xyKidsIds.set(kidsKey, idsNow); window.__xyKidsNodes.set(kidsKey, liveKids.slice(0, kidsN.length)); // v0.126
              if (tail) out2.push({ id: typeof ref === 'number' ? ref : undefined, path: it.path, delHead: shift, append: tail, ph });
              else out2.push({ id: typeof ref === 'number' ? ref : undefined, path: it.path, delHead: shift, ph });
              continue;
            }
            // 上移检测：new 尾段 ≡ old[0..len-k)
            let shift2 = 0;
            for (let k = 1; k <= prev.length - 4; k++) {
              if (prev.slice(0, prev.length - k).every((h3, i) => h3 === kidsN[i + k]) && prev.length - k <= kidsN.length) { shift2 = k; break; }
            }
            if (shift2 > 0) {
              const head = kids.slice(0, shift2).join('');
              const ph = xyNormH(prev); // v0.89
              const idsNow = kidsIds.slice(); for (let i4 = 0; i4 < prev.length - shift2 && i4 + shift2 < kidsIds.length; i4++) { if (prevIds[i4] && window.__xy.restamp(live.children[i4 + shift2], prevIds[i4])) idsNow[i4 + shift2] = prevIds[i4]; } // v0.123 保留段沿用旧 id
              window.__xyKids.set(kidsKey, kidsN); window.__xyKidsIds.set(kidsKey, idsNow); window.__xyKidsNodes.set(kidsKey, liveKids.slice(0, kidsN.length)); // v0.126
              if (head) out2.push({ id: typeof ref === 'number' ? ref : undefined, path: it.path, prepend: head, delTail: shift2, ph });
              else out2.push({ id: typeof ref === 'number' ? ref : undefined, path: it.path, delTail: shift2, ph });
              continue;
            }
            // v0.24 LCS 子序列编辑脚本（kidKeep/kidIns）：覆盖窗口边界与混合
            // 批次形态（纯平移检测的回退场景）。规范化串整数化后 O(n·m) DP
            // （n,m≤64），keep=旧序索引（客户端按新序重排并复用保留节点），
            // ins=[新序位置, 原始 html]。仅元素子节点容器可用（文本节点不参与
            // children 序列，混入会丢内容）；编码比整窗省 30%+ 才启用
            const elOnly = [...cl.childNodes].every((n2) => n2.nodeType === 1);
            if (elOnly && kidsN.length <= 64 && prev.length <= 64) {
              const idMap = new Map();
              const a = prev.map((s2) => { if (!idMap.has(s2)) idMap.set(s2, idMap.size); return idMap.get(s2); });
              const b = kidsN.map((s2) => { if (!idMap.has(s2)) idMap.set(s2, idMap.size); return idMap.get(s2); });
              const n2 = a.length, m2 = b.length;
              const dp = [];
              for (let i2 = 0; i2 <= n2; i2++) dp.push(new Int32Array(m2 + 1));
              for (let i2 = n2 - 1; i2 >= 0; i2--) for (let j2 = m2 - 1; j2 >= 0; j2--) dp[i2][j2] = a[i2] === b[j2] ? dp[i2 + 1][j2 + 1] + 1 : Math.max(dp[i2 + 1][j2], dp[i2][j2 + 1]);
              const keepIdx = [];
              const keptNew = [];
              let i3 = 0, j3 = 0;
              while (i3 < n2 && j3 < m2) {
                if (a[i3] === b[j3]) { keepIdx.push(i3); keptNew.push(j3); i3++; j3++; }
                else if (dp[i3 + 1][j3] >= dp[i3][j3 + 1]) i3++;
                else j3++;
              }
              const keptSet = new Set(keptNew);
              const insOps = [];
              for (let jj = 0; jj < m2; jj++) if (!keptSet.has(jj)) insOps.push([jj, kids[jj]]);
              const encSize = keepIdx.length * 3 + insOps.reduce((s3, x2) => s3 + x2[1].length + 6, 0) + 40;
              const innerLen = cl.innerHTML.length;
              if (keepIdx.length >= 2 && encSize < innerLen * 0.7) {
                const idsNow = kidsIds.slice(); for (let k4 = 0; k4 < keepIdx.length; k4++) { const oi = keepIdx[k4], ni = keptNew[k4]; if (prevIds[oi] && live.children[ni] && window.__xy.restamp(live.children[ni], prevIds[oi])) idsNow[ni] = prevIds[oi]; } // v0.123 沿用的子节点沿用旧 id
                // v0.126 保留段里“内容相同、但源站已把它重挂载（节点对象变了）”的新序位置：客户端沿用了旧元素，
                // CSS 入场动画不会像源站那样重放——带上 kidRe 让客户端对这些元素子树重启动画（切会话/切列表时源站的典型行为）
                const kidRe = []; for (let k4 = 0; k4 < keepIdx.length; k4++) { const oi = keepIdx[k4], ni = keptNew[k4]; if (prevNodes[oi] && prevNodes[oi] !== liveKids[ni]) kidRe.push(ni); }
                window.__xyKids.set(kidsKey, kidsN); window.__xyKidsIds.set(kidsKey, idsNow); window.__xyKidsNodes.set(kidsKey, liveKids.slice(0, kidsN.length)); // v0.126
                const op = { id: typeof ref === 'number' ? ref : undefined, path: it.path, kidKeep: keepIdx, kidIns: insOps, kidTotal: m2, ph: xyNormH(prev) }; if (kidRe.length) op.kidRe = kidRe; // v0.89 // v0.126
                out2.push(op);
                continue;
              }
            }
          }
          window.__xyKids.set(kidsKey, kidsN); window.__xyKidsIds.set(kidsKey, kidsIds); window.__xyKidsNodes.set(kidsKey, liveKids.slice(0, kidsN.length)); // v0.123 // v0.126
          const html = cl.innerHTML;
          if (html) {
            // v0.126 内容与上次下发完全相同、但源站把子节点重挂载了（节点对象变了，典型：切会话时 innerHTML 重新赋值同样内容）：
            // 这条 inner 会被 node 侧按内容去重丢弃，镜像沿用旧子树 → 入场动画不像源站那样重放。打上 re 标记，
            // node 侧去重命中时改发一条只重启动画的轻量补丁（单子节点容器走不到 kidKeep/kidRe，必须在这里处理）
            const remount = !!(prev && prev.length === kidsN.length && prevNodes.length === kidsN.length && prev.every((h5, i5) => h5 === kidsN[i5]) && liveKids.some((n6, i6) => prevNodes[i6] !== n6));
            const op = { id: typeof ref === 'number' ? ref : undefined, path: it.path, inner: html }; if (remount) op.re = 1; // v0.126
            out2.push(op);
          }
        } catch (e) {}
      }
      return out2;
    }, items), 5000, 'patchReal').catch((e) => { logger.log('[patch] real err:', e && e.message); return null; });
    if (!out || !out.length) return;
    if (ws.readyState !== 1) return;
    // 轮询自更新常产生逐字节相同的结果（像素一致 → data URL 一致）：
    // 与上次已下发比对，全同批次直接跳过（省带宽与客户端重排）
    if (lastPatchSent.size > 500) lastPatchSent.clear();
    const restarts = []; // v0.126 内容重复但源站重挂载了子树的 inner：改成只重启动画的轻量补丁
    const out2 = out.filter(p => {
      const key = (p.id !== undefined ? 'o#' + p.id : 'p:' + (p.path ?? '')) + (p.outer !== undefined ? ':o' : ':i');
      // v0.23：inner 去重用规范化串（剥离 data-xy-id）——虚拟滚动整窗重建时
      // 内容相同但元素新建导致 id 全变，原文比对必然 miss 而重复整窗下发
      const html = p.outer !== undefined ? p.outer : (p.inner !== undefined ? p.inner.replace(/ data-xy-id="\d+"/g, '') : JSON.stringify(p));
      if (lastPatchSent.get(key) === html) { if (p.re && p.inner !== undefined && p.id !== undefined) restarts.push({ id: p.id, re: 1 }); return false; } // v0.126
      lastPatchSent.set(key, html);
      return true;
    });
    if (restarts.length) out2.push(...restarts); // v0.126
    if (!out2.length) return;
    const payload = JSON.stringify({ type: 'dom-patches', patches: out2, ep: snapEpoch }); // v0.89: 携带时栅
    ws.send(payload);
    ws._bytes = (ws._bytes || 0) + payload.length;
    ws._chunks = (ws._chunks || 0) + 1;
  }

  // v3 dom 模式：canvas 元素按需捕获。仅当页面存在视口内 canvas 时才截图，
  // 且逐元素比对像素（sharp raw 或字节级），无变化零下发——静止 canvas（软件
  // GL 下的 WebGL）零流量。v0.22 自适应节奏：可见动画画布升到 ~8fps 快档
  // （120ms tick），静止画布指数退避不变；rAF 门改相邻 tick 差分（无 260ms
  // 阻塞），捕获列表 600ms 缓存，每秒捕获总数预算 12 封顶 CPU
  let skinTimer = null;
  let skinLastData = null;
  function startCanvasWatch() {
    if (canvasTimer) return;
    // v0.48 像素蒙皮刷新：每 2 秒截全页图，与上次不同才发（静止页面零流量）
    if (process.env.XY_PIXEL_SKIN === '1') {
      if (skinTimer) clearInterval(skinTimer);
      skinTimer = setInterval(async () => {
        if (mode !== 'dom' || !domActive || dead || !page || !cdp || ws.readyState !== 1) return;
        try {
          const skin = await withTimeout(sessionExclusive(() => captureShot({
            format: 'jpeg', quality: 80,
            clip: { x: 0, y: 0, width: viewW, height: viewH, scale: 1 },
          })), 3000, 'skinTick').catch(() => null);
          if (!skin) return;
          const key = skin.data.length; // 长度作为快速变化检测
          if (skinLastData && Math.abs(key - skinLastData) < 100) return; // 未变化
          skinLastData = key;
          const skinPl = JSON.stringify({ type: 'pixel-skin', url: 'data:image/jpeg;base64,' + skin.data, w: viewW, h: viewH });
          ws.send(skinPl);
          ws._bytes = (ws._bytes || 0) + skinPl.length;
        } catch (e) {}
      }, 2000);
      if (skinTimer && typeof skinTimer.unref === 'function') skinTimer.unref();
    }
    const sigs = createCanvasSigs();
    canvasSigsReset = sigs.clear;
    // v0.37 缓冲直读失真检测：WebGL 族（无 preserveDrawingBuffer）toDataURL 恒为
    // 等长空白——注入前创建的 GL 上下文无 __xyCtxGL 标记（首跳注入晚于页面脚本）。
    // 收敛策略：直读结果连续 2 拍不变且 rAF 在动（像素必在变=直读在说谎）→ 本
    // id 永久切回截图通道（合成面为真）。2D 画布直读忠实，不会命中
    const dataUrlBlank = new Map();
    const glSticky = new Set();
    let canvasBusy = false;
    let rafLast = { n: -1, at: 0 };
    let listCache = { at: 0, list: null };
    const captureTimes = [];
    // v0.70 全局捕获预算（次/秒，默认 12）：多画布页面（5+ 图表）相互挤占时的
    // 总闸门。XY_TILE_CAPTURE_PER_SEC，1-120，非法回退 12。
    const CAPTURE_PER_SEC = Math.min(120, Math.max(1, parseInt(process.env.XY_TILE_CAPTURE_PER_SEC ?? '12', 10) || 12));
    // v0.63 瓦片字节预算：滚动 60s 窗口内 canvas-tile 线上字节超预算时按画布
    // 节流（每画布 1.5s 惩罚窗，窗口回落即自动恢复）。动画 WebGL 大画布在
    // DPR>1 时实测 76MB/min，占满访客链路 → 输入延迟 P95 达 1s（beacon 态势图）
    const tileBytes = [];
    const budgetHold = new Map();
    // 显式解析（此前 || 链把合法 '0' 吞成默认 18）：0=禁用字节预算门（与
    // canvasOpsBudget '0=不限' 同语义），非法/缺省回退 18
    const TILE_BUDGET_MB = parseInt(process.env.XY_TILE_BUDGET_MB ?? '', 10);
    const TILE_BUDGET = (Number.isFinite(TILE_BUDGET_MB) && TILE_BUDGET_MB >= 0 ? TILE_BUDGET_MB : 18) * 1048576;

    // v0.64 动画画布快速通道：连续 2 拍内容变化 + rAF 活跃 = 动画中。
    // 截图通道切半分辨率 JPEG（瓦片 ~25-60KB，同字节预算内帧率 x5+）；
    // 静态画布与 2D 直读（透明叠加层）保持全分辨率 PNG，保真优先。
    // 实测 beacon 态势图：300KB PNG 瓦片在 18MB/min 预算下仅 ~0.9fps，地球呈
    // 冻结-跳变；JPEG@q50/0.5x 后预算内可达 ~5-7fps（慢速旋转视觉连续）。
    const animStreak = new Map();
    const animLastChange = new Map(); // v0.83 最近内容变化时刻（内容率快道的速率信号）
    const lastFmt = new Map(); // v0.169 每个画布上一张的拍法（见循环里 fmt）
    const vidLast = new Map(); // v0.72 video 帧节流（sigKey→上次捕获时刻）
    const ANIM_SCALE = Math.min(1, Math.max(0.25, parseFloat(process.env.XY_TILE_ANIM_SCALE || '0.5') || 0.5));
    const ANIM_QUALITY = Math.min(95, Math.max(20, parseInt(process.env.XY_TILE_ANIM_QUALITY || '50', 10) || 50));
    // v0.65 动画帧流：存在动画画布时启动 CDP startScreencast（浏览器侧 JPEG 编码、
    // 无逐拍截图往返），服务端裁剪到画布区域作为瓦片下发——同浏览器截图互斥与
    // 串行捕获环 ~600ms/轮的限制不再约束动画帧率。流激活期间上层动画叠加画布
    // 置 1px 透明占位（合成流已含其像素），停流后常规瓦片通道自动恢复真值。
    const ANIM_FPS = Math.min(30, Math.max(2, parseInt(process.env.XY_TILE_ANIM_FPS || '4', 10) || 4)); // v0.91: 8→4，动画画布流量减半（实测 95min 128MB）
    // v0.70 帧流源采样 everyNthFrame（默认 4：60fps 源 → 15fps 事件流，再由
    // ANIM_FPS 节流下发）。高刷/省 CPU 场景可调。XY_TILE_ANIM_EVERY_NTH，1-30。
    const ANIM_EVERY_NTH = Math.min(30, Math.max(1, parseInt(process.env.XY_TILE_ANIM_EVERY_NTH ?? '4', 10) || 4));
    let scOn = false, scLastSend = 0, scTarget = null, scBlank = new Set(), scLastAnimAt = 0, scGen = 0;
    const BLANK_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    let scHandler = null;
    async function scStop() {
      if (!scOn) return;
      scOn = false; scTarget = null; scBlank = new Set(); paintStreamOn = false;
      try { if (scHandler) cdp.off('Page.screencastFrame', scHandler); scHandler = null; } catch (e) {}
      try { await cdp.send('Page.stopScreencast'); } catch (e) {}
      try { sigs.clear(); } catch (e) {} // 停流后首拍强制真值
      armPaintRestore(); // v0.144 帧流期间页面是画着的（见 scStart），停流后回到不绘制
    }
    function scStart(target, blanks) {
      try {
        const myGen = ++scGen;
        scHandler = async (ev) => {
          if (myGen !== scGen) return; // v0.65 代际防重：旧流 handler 一律失效
          try { cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {}); } catch (e) {}
          if (!scOn || !scTarget || ws.readyState !== 1) return;
          const nowF = Date.now();
          if (nowF - scLastSend < Math.floor(1000 / ANIM_FPS)) return;
          scLastSend = nowF;
          try {
            const buf = Buffer.from(ev.data, 'base64');
            const meta = sharp ? await sharp(buf).metadata() : null;
            if (!meta || !meta.width || !meta.height) return;
            const scaleX = meta.width / Math.max(1, viewW), scaleY = meta.height / Math.max(1, viewH);
            // 无滚动页 offset=0；有滚动时区域可能偏移——裁剪钳制到帧内，停流自愈
            let cl = Math.max(0, Math.round(scTarget.x * scaleX));
            let ct = Math.max(0, Math.round(scTarget.y * scaleY));
            let cw = Math.min(meta.width - cl, Math.max(2, Math.round(scTarget.w * scaleX)));
            let ch = Math.min(meta.height - ct, Math.max(2, Math.round(scTarget.h * scaleY)));
            if (cw < 2 || ch < 2) return;
            const out = await sharp(buf).extract({ left: cl, top: ct, width: cw, height: ch }).jpeg({ quality: ANIM_QUALITY }).toBuffer();
            const b64 = out.toString('base64');
            const pl = JSON.stringify({ type: 'canvas-tile', id: scTarget.id, path: scTarget.path, x: Math.round(scTarget.x), y: Math.round(scTarget.y), w: Math.round(scTarget.w), h: Math.round(scTarget.h), url: 'data:image/jpeg;base64,' + b64 });
            // v0.91: 帧流接入字节预算——scStart 通道此前绕过 TILE_BUDGET（动画页
            // 8fps×15-60KB 实测 120-480KB/s，95min 会话 128MB=卡顿主源）。超预算
            // 本帧丢弃（帧流丢帧无害，画面降频而非卡死）
            {
              const nb2 = Date.now();
              while (tileBytes.length && nb2 - tileBytes[0].t > 60000) tileBytes.shift();
              let tsum2 = 0; for (const tb2 of tileBytes) tsum2 += tb2.b;
              if (TILE_BUDGET > 0 && tsum2 + pl.length > TILE_BUDGET) return;
            }
            if (ws.readyState === 1) { ws.send(pl); ws._bytes = (ws._bytes || 0) + pl.length; ws._chunks = (ws._chunks || 0) + 1; tileBytes.push({ t: Date.now(), b: pl.length }); }
            while (tileBytes.length && Date.now() - tileBytes[0].t > 60000) tileBytes.shift();
          } catch (e) {}
        };
        cdp.on('Page.screencastFrame', scHandler);
        scOn = true; scTarget = target; scBlank = new Set(blanks); paintStreamOn = true;
        if (paintRestoreT) { timers.clearTimeout(paintRestoreT); paintRestoreT = null; }
        // v0.144 dom 模式的页面平时不画，帧流要的是真画面：先恢复绘制再开流，流开着期间一直画着（scStop 后再关）
        const stream = () => cdp.send('Page.startScreencast', { format: 'jpeg', quality: ANIM_QUALITY, maxWidth: Math.max(160, Math.round(viewW * Math.min(DPR, 1.5) * ANIM_SCALE)), maxHeight: Math.max(120, Math.round(viewH * Math.min(DPR, 1.5) * ANIM_SCALE)), everyNthFrame: ANIM_EVERY_NTH }).catch(async () => { await scStop(); });
        if (NO_PAINT && mode === 'dom') setNoPaint(false).then(stream, stream); else stream();
        for (const b of scBlank) { // 叠加画布置透明占位（合成流已含其像素）
          const pl = JSON.stringify({ type: 'canvas-tile', id: b.id, path: b.path, x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h), url: BLANK_PNG });
          if (ws.readyState === 1) { ws.send(pl); ws._bytes = (ws._bytes || 0) + pl.length; }
        }
      } catch (e) { try { scStop(); } catch (e2) {} }
    }
    canvasTimer = setInterval(async () => {
      if (canvasBusy) return;
      if (mode !== 'dom' || !domActive || dead || !page || !cdp || ws.readyState !== 1) return;
      if (Date.now() - lastInputAt < 150) return; // v0.57 输入避让：键入/点击的补丁优先于画布捕获
      canvasBusy = true;
      try {
        const now = Date.now();
        // 捕获列表 600ms 缓存（坐标为页面绝对值，滚动安全；可见性过滤随之）
        if (!listCache.list || now - listCache.at > 600) {
          const fresh = await withTimeout(page.evaluate(canvasList), 1500, 'canvasList').catch(() => null);
          if (fresh === null) return;
          listCache = { at: now, list: fresh };
        }
        const list = listCache.list;
        if (process.env.XY_DBG_TILE && list.length) { try { logger.log('[dbgtile] tick list=' + list.length + ' sigs=' + sigs.size); } catch (e) {} }
        if (!list.length) { if (sigs.size) sigs.clear(); return; }
        // rAF 活动门（轻量差分版）：相邻 tick 采样 __xyRafCount，300ms 无增量
        // = 动画循环停转 → canvas 必然静止零捕获（静止 canvas 的持续捕获曾是
        // CPU 大头：实测 34-47%）
        const rafN = await withTimeout(page.evaluate(() => window.__xyRafCount || 0), 400, 'rafN').catch(() => null);
        if (rafN === null) return;
        let rafActive = false;
        // v0.72 video 旁路 rAF 门：视频播放不依赖页面 rAF（纯 <video> 页 rAF 静止），
        // 页内有可见 video 就保持捕获循环存活；静止视频由 sig 指数退避收敛成本
        // v0.83 内容率旁路：rAF 停转但画布内容仍在变（ECharts 类"短动画长静止"
        // 轮询图表）不应整拍跳过——上一拍 streak>=2 的画布视为内容活跃，继续捕获
        // 并允许进入 JPEG 快道（带宽仍受 TILE_BUDGET/CAPTURE_PER_SEC 双闸约束）
        const contentActive = list.some((it) => { const k = it.id !== undefined ? it.id : it.path; const lc = animLastChange.get(k) || 0; return lc && Date.now() - lc < 15000; });
        if (rafN === rafLast.n) {
          const frozenFor = Date.now() - rafLast.at;
          if (frozenFor > 300 && !contentActive && !list.some((it) => it.kind === 'elbit' && it.fresh) && !list.some((it) => it.kind === 'video') && !list.some((it) => it.hot)) {
            // v0.83b 探测捕获：rAF 停转不再是硬门——每 2s 放行一拍探测（静态页由
            // 画布自身退避 450ms→3600ms 与预算闸兜底 CPU）。此前硬 return 拦在
            // streak 建立之前，某大屏站点图表曾永无 tile（鸡生蛋）
            const probeOk = Date.now() - (rafLast.probeAt || 0) >= 2000;
            if (!probeOk) return;
            rafLast.probeAt = Date.now();
          }
        } else { rafActive = true; rafLast = { n: rafN, at: Date.now() }; }
        if (contentActive) rafActive = true;
        else { rafActive = true; rafLast = { n: rafN, at: Date.now() }; }
        if (contentActive) rafActive = true;
        // v0.65 动画集合（含 streak 判定）——用于帧流目标与占位集
        const animItems = list.filter((it) => it.kind !== 'elbit' && it.kind !== 'video' && (rafActive || contentActive) && (animStreak.get(it.id !== undefined ? it.id : it.path) || 0) >= 2); // v0.72 video 不进帧流（非 canvas 合成面）
        if (animItems.length) {
          scLastAnimAt = Date.now();
          if (!scOn) {
            const target = animItems[0]; // 列表序=DOM 序，取最底动画层承载合成流
            const blanks = animItems.slice(1);
            scStart(target, blanks);
          }
        } else if (scOn && Date.now() - scLastAnimAt > 2500) {
          scStop(); // 动画停 2.5s：停流，常规瓦片通道恢复真值
        }
        const nowMs = Date.now();
        while (captureTimes.length && nowMs - captureTimes[0] > 1000) captureTimes.shift();
        // v0.80 诊断：每个位图兜底画布的 opaque 原因一次性记录（why 由
        // listCanvases 携带：2D 包装器写入的 __xyOpaqueWhy2d / native=未包装）
        if (!startCanvasWatch.__whyLog) startCanvasWatch.__whyLog = new Set();
        for (const it of list) {
          if (it.why !== undefined && it.id !== undefined && !startCanvasWatch.__whyLog.has(it.id)) {
            startCanvasWatch.__whyLog.add(it.id);
            try { logger.log('[canvas] bitmap-fallback id=' + it.id + ' why=' + it.why); } catch (eL) {}
          }
          // 未变化画布指数退避：450ms→900→1800→3600 封顶；一变化即复位
          // （v0.14：键改为节点 id——影子内画布 path 可为 null）
          const sigKey = it.id !== undefined ? it.id : it.path;
          // v0.37 hot（空白烘焙槽/预算热点）旁路退避：urgent 槽必须在下一拍拿到真值
          if (scOn && scTarget && sigKey === scTarget.id) continue; // v0.65 帧流承载
          if (scOn && [...scBlank].some((b) => b.id === sigKey)) continue; // v0.65 透明占位中
          if (!sigs.due(sigKey, nowMs) && !it.hot) continue;
          // v0.72 video 帧率节流：循环 120ms，video 最低间隔 200ms（≈5fps）；
          // 全局另受 CAPTURE_PER_SEC 与 60s 字节预算约束
          if (it.kind === 'video') { const lt = vidLast.get(sigKey) || 0; if (Date.now() - lt < 200) continue; }
          // 每秒捕获预算（≤12）：快档动画画布不挤占整页；预算内按列表序优先
          if (captureTimes.length >= CAPTURE_PER_SEC) break; // v0.70 env 化
          // v0.63 字节预算门：超限时每画布至少间隔 1.5s（urgent 静态变更最多延迟
          // 一个惩罚窗，动画画布自动降档；窗口 60s 回落即恢复原节奏）
          {
            const nb = Date.now();
            while (tileBytes.length && nb - tileBytes[0].t > 60000) tileBytes.shift();
            let tsum = 0; for (const tb of tileBytes) tsum += tb.b;
            if (TILE_BUDGET > 0 && tsum >= TILE_BUDGET) {
              const hold = budgetHold.get(sigKey) || 0;
              if (nb < hold) continue;
              budgetHold.set(sigKey, nb + 1500);
              continue;
            }
          }
          // v0.37 canvas tile 默认画布缓冲直读（toDataURL）：截图 clip 依赖合成面，
          // 视口外/内部滚动容器未合成区域截出来是空白（实测仪表盘图表下半在
          // 内部滚动容器折叠线下，空白 tile 反把快照好帧覆盖回空白）。缓冲直读
          // 与合成无关且为原生分辨率（不受 scale 1.5 上限）。例外走截图：
          // ①WebGL 族（__xyCtxGL——无 preserveDrawingBuffer 时 toDataURL 恒空白）
          // ②注入前创建的 GL 上下文无标记——直读连续 2 拍不变且 rAF 在动
          //（像素在变=直读说谎）→ glSticky 永久切截图（收敛自愈）
          // ③读取失败（污染）。elbit（DOM 区域）同走截图
          const viaData = it.kind !== 'elbit' && it.kind !== 'video' && it.id !== undefined && !glSticky.has(sigKey); // v0.72 video 无 canvas 缓冲可直读
          let shot = null;
          let usedData = false;
          // v0.64 动画快速通道判定（streak 来自此前各拍；截图后 sig record 再更新）
          const animStreakN = animStreak.get(sigKey) || 0;
          const lcKey = animLastChange.get(sigKey) || 0;
          const animFast = it.kind !== 'elbit' && (rafActive || contentActive) && animStreakN >= 1 && lcKey && Date.now() - lcKey < 15000;
          // v0.77 快车道分级：streak 2-4 = 慢更新（轮询仪表盘 2s 一刷）——全分辨率
          // q85（每秒至多一两帧，带宽无压力，文字/图表必须清晰）；streak≥5 = 真动画
          // 才降半档走 ANIM_SCALE/ANIM_QUALITY（带宽优先）。beacon 实测模糊根因：
          // 仪表盘被误判进真动画档（半分辨率 q50 拉伸 2x）
          const animHot = animFast && animStreakN >= 5;
          // v0.80：大画布（≥200k px²，beacon 覆盖层 996×600=597k）真动画档
          // 提质 0.75/q70——worker 渲染画布永远走位图，半分辨率 q50 在文字/弧线
          // 上就是"模糊条"本体；带宽代价受既有字节预算门约束
          //（声明须在 animHot 之后——TDZ：先引用后声明会炸掉整个捕获循环）
          const animBig = animHot && it.w * it.h >= 200000;
          // v0.72 video fast lane：播放中（帧连续变化 streak≥1）JPEG@ANIM_QUALITY
          // 半分辨率；首帧/静止保持 PNG 全分辨率（海报帧保真）
          const vidFast = it.kind === 'video' && (animStreak.get(sigKey) || 0) >= 1;
          if (viaData) {
            // v0.43 tile 通道同样合成 CSS 底色（透明底 canvas 的 toDataURL 透明
            // 像素会在客户端 img 上透出白底——与源站视觉不一致）
            const dataUrl = await withTimeout(page.evaluate((idv, fast, dscale) => {
              const suspPrev = window.__xyOpsSuspend; window.__xyOpsSuspend = true; // v0.58 捕获期挂起指令采集
              try {
                const c = window.__xy.find(idv);
                if (!c || c.tagName !== 'CANVAS' || c.__xyCtxGL) return null;
                const cs = getComputedStyle(c);
                const bg = cs.backgroundColor;
                if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
                  const oc = document.createElement('canvas');
                  oc.width = c.width || 300; oc.height = c.height || 150;
                  const octx = oc.getContext('2d');
                  octx.fillStyle = bg;
                  octx.fillRect(0, 0, oc.width, oc.height);
                  octx.drawImage(c, 0, 0);
                  return oc.toDataURL('image/png'); // v0.58：直读回退 PNG——色块类图形 JPEG 反超（对照实测 +15%），复杂图走截图通道 JPEG
                }
                // v0.64b 动画 2D 叠加层：透明底不能上 JPEG（会黑底），改为半分辨率
                // 离屏降采样 PNG——保 alpha 且字节 ~1/4、编码与 sig 同步变廉，
                // 捕获环串行节奏下的实际帧率显著提升（beacon 弧线层实测）
                if (fast && c.width >= 400) {
                  try {
                    const sc = document.createElement('canvas');
                    const sw = Math.max(1, Math.round((c.width || 300) * dscale));
                    const sh = Math.max(1, Math.round((c.height || 150) * dscale));
                    sc.width = sw; sc.height = sh;
                    const sctx = sc.getContext('2d');
                    sctx.imageSmoothingEnabled = true;
                    sctx.drawImage(c, 0, 0, sw, sh);
                    return sc.toDataURL('image/png');
                  } catch (e2) { /* 降采样失败回退全分辨率 */ }
                }
                return c.toDataURL('image/png');
              } catch (e) { return null; } finally { window.__xyOpsSuspend = suspPrev; }
            }, it.id, animHot, ANIM_SCALE), 1500, 'canvasData').catch(() => null);
            if (dataUrl && dataUrl.length > 40) {
              // v0.57：直读产物 mime 两态（透明底 PNG / 合成底色 JPEG）——从 dataUrl
              // 前缀提取真实 mime，服务端拼 data URL 才能正确解码
              shot = { data: dataUrl.slice(dataUrl.indexOf(',') + 1), mime: dataUrl.slice(5, dataUrl.indexOf(';')) || 'image/png' };
              usedData = true;
            }
          }
          if (!shot) {
            // v0.34 高 DPR 流畅性：瓦片捕获 scale 上限 1.5——客户端按 CSS 尺寸拉伸
            // 绘制，捕获分辨率只影响清晰度不影响布局；200% 缩放下瓦片字节 ~44%↓、
            // 编解码 CPU 同步降（DPR2 实测 canvas-tile 1.6MB/12s 为第二大流量）
            // v0.59 回退 PNG：JPEG/80 对图表/文字有可见块状噪声（GL 态势图与 elbit
            // closed-shadow 瓦片共用此通道，登录后页面图表区域与源站产生色差——
            // 保真优先；流量优化由 v0.58 canvas-ops 泄漏修复承担（实测 -50%）
            shot = await withTimeout(sessionExclusive(() => captureShot({
              format: (animFast || vidFast) ? 'jpeg' : 'png',
              ...((animFast || vidFast) ? { quality: (animBig || vidFast) ? 70 : ((animHot || vidFast) ? ANIM_QUALITY : 85) } : {}),
              clip: { x: it.x, y: it.y, width: it.w, height: it.h, scale: Math.min(1, 1.5 / DPR) * (animBig ? Math.max(ANIM_SCALE, 0.75) : ((animHot || vidFast) ? ANIM_SCALE : 1)) },
              captureBeyondViewport: true,
            })), 3000, 'canvasShot').catch(() => null);
          }
          if (!shot) continue;
          captureTimes.push(Date.now());
          if (it.kind === 'video') vidLast.set(sigKey, Date.now()); // v0.72
          let sig = null;
          try {
            if (sharp) {
              const { info, data } = await sharp(Buffer.from(shot.data, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
              sig = { w: info.width, h: info.height, data };
            } else sig = { w: 0, h: 0, data: Buffer.from(shot.data, 'base64') };
          } catch (e) {}
          // v0.169 拍法：这一张是直读还是截图、PNG 还是 JPEG、多大分辨率。拍法不同的两张没有可比性——解码出来的像素必然不同
          //（JPEG 有压缩噪声，半分辨率直读连尺寸都不一样）。第一张都是全分辨率 PNG，第二张起只要第一张算“变过”就换拍法
          //（v0.83 内容率快道），于是拍过两张的静止画布也连续变化到 2，被判成动画：帧流（像素直出的动画通道）按文档序
          // 取第一个当目标，不动的画布排前面时就被选上，真正在动的那个被置成透明占位（引擎仓库通用性基准 canvas：
          // 动画位 4 秒 0 次更新）。拍法换了的这一张：瓦片照发（内容可能真的变了），只重建比对基线，连续变化计数不动
          const fmt = (usedData ? 'data' : 'shot') + ':' + String(shot.mime || ((animFast || vidFast) ? 'image/jpeg' : 'image/png')) + ':' + (sig ? sig.w + 'x' + sig.h : '?');
          const prevFmt = lastFmt.get(sigKey);
          if (sig) lastFmt.set(sigKey, fmt);
          const switched = !!sig && prevFmt !== undefined && prevFmt !== fmt;
          let changed = false;
          if (switched) sigs.baseline(sigKey, sig, Date.now(), it.kind === 'elbit');
          else changed = sigs.record(sigKey, sig, Date.now(), { elbit: it.kind === 'elbit' });
          if (!switched && !changed) {
            animStreak.set(sigKey, Math.max(0, (animStreak.get(sigKey) || 0) - 1)); // v0.83 静止衰减（间歇变化图表可累计）
            // 直读失真收敛：rAF 在动但直读内容连续不变 → 切截图通道
            if (usedData) {
              const n = (dataUrlBlank.get(sigKey) || 0) + 1;
              dataUrlBlank.set(sigKey, n);
              if (n >= 2 && rafActive) { glSticky.add(sigKey); dataUrlBlank.delete(sigKey); try { logger.log('[canvas] dataUrl stale x' + n + ' + rAF active -> screenshot mode id=' + sigKey + ' why=' + (it.why || '-')); } catch (e) {} }
            } else dataUrlBlank.delete(sigKey);
            continue;
          }
          if (!switched) {
            if (usedData) dataUrlBlank.delete(sigKey);
            animStreak.set(sigKey, (animStreak.get(sigKey) || 0) + 1); // v0.64 连续变化计数
            animLastChange.set(sigKey, Date.now()); // v0.83 速率信号
          }
          if (process.env.XY_DBG_TILE) { try { logger.log('[dbgtile] id=' + sigKey + ' kind=' + (it.kind || 'canvas') + ' via=' + (usedData ? 'data' : 'shot') + ' len=' + (shot ? shot.data.length : 'null')); } catch (e) {} }
          if (ws.readyState === 1) {
            // v0.37 附带几何（x,y,w,h 页面绝对值）：图表库 reinit 会换 canvas 元素
            //（id 随之而变），镜像端按 id 找不到时用几何回退定位同位 img 并重绑 id
            const pl = JSON.stringify({ type: 'canvas-tile', id: it.id, path: it.path, x: Math.round(it.x), y: Math.round(it.y), w: Math.round(it.w), h: Math.round(it.h), url: 'data:' + (String(shot.mime || ((animFast || vidFast) ? 'image/jpeg' : 'image/png'))) + ';base64,' + shot.data });
            ws.send(pl);
            ws._bytes = (ws._bytes || 0) + pl.length;
            ws._chunks = (ws._chunks || 0) + 1;
            tileBytes.push({ t: Date.now(), b: pl.length }); // v0.63 计入字节预算窗口
          }
        }
      } catch (e) {} finally { canvasBusy = false; }
    }, 120);
    // v0.72 title 持续同步：SPA 路由切换会改写 <title>，此前仅 WS meta 首帧携带，
    // 镜像标签页标题停在初始值（实测某登录页：镜像 "App" vs 源站 "App - 控制台"）
    if (!titleTimer) {
      let lastTitle = null, lastUrl = null;
      titleTimer = setInterval(async () => {
        if (dead || !page || ws.readyState !== 1) return;
        // v0.99: 会话 URL 轮询兜底——history 钩子漏报（注入前/异常）时 ≤1s 内补推 location
        try { const uNow = page.url(); if (uNow !== lastUrl) { const first = lastUrl === null; lastUrl = uNow; if (!first) sendJson({ type: 'location', url: mirrorSafeUrl(uNow, true) }); } } catch (e) {}
        try {
          const t = await withTimeout(page.title(), 800, 'title').catch(() => null);
          if (t && t !== lastTitle) { lastTitle = t; sendJson({ type: 'title', title: t }); }
        } catch (e) {}
      }, 1000);
    }
  }

  async function stopDomMirror() {
    domActive = false;
    if (titleTimer) { clearInterval(titleTimer); titleTimer = null; } // v0.72
    try { scStop(); } catch (e) {} // v0.65 会话停时停帧流
    try { await page.evaluate(() => { if (window.__xyObs) { window.__xyObs.disconnect(); window.__xyObs = null; } }); } catch {}
  }

  // 动画/悬停跟随：视口差分循环（dom 模式）。全量快照/交互重同步期间跳过，
  // 首帧只建基准；无变化零下发。瓦片为不透明底板裁片，位移动画的新旧位置都在
  // 差分区域内，客户端直接覆盖即可，无需清理旧瓦片。
  function startDiffLoop() {
    // 编码-解码范式差分通道 v2（仅 frame 像素直出模式）：合成器帧回调 → sharp
    // 进程内解码/比较/裁剪/编码。dom 模式不进入此通道——dom 是客户端本地渲染，
    // 更新全部事件驱动（补丁/滚动/元素捕获），不存在帧率。
    if (diffTimer || mode !== 'frame') return;
    if (mode === 'frame') {
      cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }).catch(() => {});
    }
    let prevRaw = null, prevW = 0, prevH = 0;   // 上一帧 raw 像素（BGRA）
    let lastAnnSX = 0, lastAnnSY = 0, lastScrolls = '[]', lastHoles = '[]';
    let metaAt = 0, meta = { holes: [], scrollers: [], sx: 0, sy: 0 };

    const diffFrame = async (b64) => {
      if (!sharp) return null;
      // ensureAlpha：合成器 PNG 可能为 3 通道（RGB），Uint32 视图按 4 字节/像素索引
      // 会越界读 undefined → 恒等误判（实测 tiles=0 的根因）。恒定 RGBA 后视图对齐。
      const framePng = Buffer.from(b64, 'base64');
      const img = sharp(framePng).ensureAlpha();
      const { info, data } = await img.raw().toBuffer({ resolveWithObject: true });
      const W = info.width, H = info.height, CH = info.channels;
      if (!prevRaw || prevW !== W || prevH !== H) {
        prevRaw = data; prevW = W; prevH = H;
        return { tiles: [{ w: W, h: H, cssX: Math.round(meta.sx || 0), cssY: Math.round(meta.sy || 0),
          cssW: W / DPR, cssH: H / DPR, url: 'data:image/png;base64,' + b64 }], full: true };
      }
      const { dirtyRows, any } = scanDirtyRows(data, prevRaw, W, H, CH);
      prevRaw = data; prevW = W; prevH = H;
      if (!any) return { tiles: [] };
      const tiles = [];
      for (const [rx, ry, rw, rh] of dirtyRects(dirtyRows, W, H)) {
        if (rw < 2 || rh < 2) continue;
        const png = await frameCropInput(sharp, framePng, { info, data }).extract({ left: rx, top: ry, width: rw, height: rh }).png({ compressionLevel: 3 }).toBuffer();
        tiles.push({ w: rw, h: rh, cssX: Math.round(rx / DPR) + Math.round(meta.sx || 0), cssY: Math.round(ry / DPR) + Math.round(meta.sy || 0), cssW: rw / DPR, cssH: rh / DPR, url: 'data:image/png;base64,' + png.toString('base64') });
      }
      return { tiles };
    };

    const fetchMeta = async (inputActive) => {
      // 轻量 evaluate：只拿 holes/scrollers/scroll 位置（无大参数）
      try {
        const r = await Promise.race([
          page.evaluate((ia) => {
            const out = { holes: [], scrollers: [], sx: window.scrollX, sy: window.scrollY };
            try { out.scrollers = window.__xy.scrollers(); } catch (e) {}
            try {
              const maskAnims = true;
              let area = 0;
              const push = (r2, el) => {
                if (r2.width < 2 || r2.height < 2) return;
                if (el && (el.textContent || '').trim()) return;
                const d = window.__xyDpr || 1;
                const x0 = Math.max(0, Math.floor(r2.left * d)), y0 = Math.max(0, Math.floor(r2.top * d));
                const W2 = window.innerWidth * d, H2 = window.innerHeight * d;
                const x1 = Math.min(W2, Math.ceil((r2.left + r2.width) * d)), y1 = Math.min(H2, Math.ceil((r2.top + r2.height) * d));
                if (x1 <= x0 || y1 <= y0) return;
                out.holes.push([Math.round(x0 / d) + Math.round(window.scrollX), Math.round(y0 / d) + Math.round(window.scrollY), Math.round((x1 - x0) / d), Math.round((y1 - y0) / d)]);
                area += (x1 - x0) * (y1 - y0);
              };
              for (const a2 of document.getAnimations()) {
                if (a2.playState !== 'running') continue;
                const el = a2.effect && a2.effect.target;
                if (!el || !el.getBoundingClientRect) continue;
                if (el.querySelector && el.querySelector('canvas, svg, video, iframe')) continue;
                push(el.getBoundingClientRect(), el);
              }
              const ae = document.activeElement;
              if (ia && ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') && !ae.disabled) push(ae.getBoundingClientRect(), null);
              if (area > window.innerWidth * window.innerHeight * 0.8) out.holes = [];
            } catch (e) {}
            return out;
          }, inputActive),
          new Promise((_, rej) => setTimeout(() => rej(new Error('meta timeout')), 1500)),
        ]).catch(() => null);
        if (r) meta = r;
      } catch (e) {}
    };
    let pfSeen = 0, pfLogged = 0;
    diffTimer = setInterval(async () => {
      if (diffBusy) return;
      if (dead || mode !== 'frame' || !domActive || !page || !cdp || ws.readyState !== 1) return;
      pfSeen++; if (pfSeen % 62 === 0) { logger.log('[diffv2] tick ok, pfLogged=' + pfLogged); pfLogged = 0; }
      if (domStarting) {
        if (!domStartAt) domStartAt = Date.now();
        else if (Date.now() - domStartAt > 8000) { domStarting = null; domStartAt = 0; }
        else return;
      } else domStartAt = 0;
      const pf = pendingFrame;
      pendingFrame = null;
      // 帧流 watchdog：有活动（近期输入/动画周期内）但 5 秒无帧 = 帧流已断，重启
      if (!pf) {
        if (Date.now() - lastFrameAt2 > 5000 && (Date.now() - lastInputAt) < 60000) {
          lastFrameAt2 = Date.now();
          cdp.send('Page.stopScreencast').catch(() => {});
          cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }).catch(() => {});
          logger.log('[diffv2] screencast watchdog restarted');
        }
        return;
      }
      lastFrameAt2 = Date.now();
      pfLogged++;
      diffBusy = true;
      try {
        // 每 ~200ms 刷新一次 meta（holes/scrollers/scroll）
        const now = Date.now();
        if (now - metaAt > 200) { metaAt = now; fetchMeta(!!lastInputAt && (Date.now() - lastInputAt < 800)); }
        const out = await diffFrame(pf.data).catch((e2) => { logger.log('[diffv2] frame err:', e2 && e2.message); return null; });
        if (!out) return;
        const holesNow = JSON.stringify(meta.holes || []);
        const holesMoved = holesNow !== lastHoles;
        const scrollsNow = JSON.stringify(meta.scrollers || []);
        const innerMoved = scrollsNow !== lastScrolls;
        const scrollMoved = Math.abs((meta.sx || 0) - lastAnnSX) > 1 || Math.abs((meta.sy || 0) - lastAnnSY) > 1;
        if ((out.tiles && out.tiles.length) || scrollMoved || innerMoved || holesMoved) {
          const payload = JSON.stringify({ type: 'anim-tiles', tiles: out.tiles || [], holes: meta.holes || [], sx: meta.sx || 0, sy: meta.sy || 0, scrolls: meta.scrollers || [] });
          if (ws.readyState === 1) {
            ws.send(payload);
            ws._bytes = (ws._bytes || 0) + payload.length;
            ws._chunks = (ws._chunks || 0) + 1;
            lastAnnSX = meta.sx || 0; lastAnnSY = meta.sy || 0; lastScrolls = scrollsNow; lastHoles = holesNow;
          }
        }
      } catch (e) {}
      finally { diffBusy = false; }
    }, 16);
  }

  // v0.150 共看用：取队列里的第一条 hello（最多等 3 秒）。计时用会话定时器以外的：会话若在这期间被清理，等会话定时器就永远等不到
  const takeHelloForShared = async () => {
    for (const end = Date.now() + 3000; ; ) {
      const i = queue.findIndex((r) => { try { return JSON.parse(r.toString()).type === 'hello'; } catch (e) { return false; } });
      if (i >= 0) { const raw = queue.splice(i, 1)[0]; try { return { raw, hello: JSON.parse(raw.toString()) }; } catch (e) { return null; } }
      if (dead || Date.now() > end) return null;
      await new Promise((r2) => global.setTimeout(r2, 20));
    }
  };
  // 这个访客能不能共看、共看哪一份：地址得是允许打开的、没有查询串（或宿主说可以），且不是别的标签页来加入的
  const sharedEligible = (hello, spec) => {
    if (!hello || typeof hello !== 'object' || hello.__xyJoin === 1) return null;
    let u; try { u = new URL(sessionOrigin); } catch (e) { return null; }
    const hp = String(hello.path || '');
    if (hp && hp !== '/' && hp.startsWith('/') && !hp.startsWith('//') && !hp.includes('\\') && !hp.includes('://')) {
      try { applyVisitorPath(u, hp); } catch (e) { return null; }
    }
    if (!requestAllowed(u.href, new Set([u.origin]))) return null;
    const info = { origin: u.origin, url: u.href, path: u.pathname };
    let ok;
    try { ok = typeof config.sharedPage === 'function' ? config.sharedPage(info) !== false : shareableUrl(u.href); } catch (e) { ok = false; }
    if (!ok) return null;
    if (EXIT_PATHS.length && pathListed(u.pathname, EXIT_PATHS)) return null; // v0.150 要退出的路径不在镜像里打开，更不共用
    let extra = [];
    // 宿主为这个会话放行的外部来源（站点的 CDN 等）：登记到访客自己的 cookie 上——只订阅的访客不走建页面那段，
    // 不登记的话他取共用页快照里 /m/o/<CDN 源>/ 的图片字体会被 403（config.assetSessions）
    try { extra = sessionExtraOrigins(req); } catch (e) { extra = []; }
    return { key: sharedKeyOf(sessionOrigin, spec.group, JSON.stringify(Array.isArray(extra) ? extra : []), hello, u.href), label: u.origin + u.pathname + (u.hash || ''), url: u.href };
  };

  try {
    // v0.137 宿主钉给本会话浏览器的启动参数与分组键（见 sessionBrowserArgs）
    const launchSpec = sessionBrowserArgs(req);
    // v0.150 共看：同一地址、同一视口与语言环境的只看不点的访客订阅同一份页面，不在这里建页面。
    // 订阅到三种结局：fork（访客要操作了）——往下走照常建自己的页面，等它建好再处理排着的操作，页面回到访客看到的位置；
    // closed（共用页没了）——也往下走自己建；gone（访客走了）——到此为止。
    // 订阅期间访客调整了窗口（rehello）：按新的视口重新找一份共用页，找不到也往下走自己建
    let sharedFrom = null;
    if (sharedPages && DEFAULT_MODE === 'dom' && sharedHost) {
      // 宿主自己：把第一个访客的 hello（地址、视口、语言与订阅者一致）交到这里，取回、放回队首，往下照常建页面——它不订阅
      try { ws.emit('message', Buffer.from(JSON.stringify(ws.__xySharedHello || {})), ws.socket); } catch (e) {}
      const own = await takeHelloForShared();
      if (own) queue.unshift(own.raw);
    } else if (sharedPages && DEFAULT_MODE === 'dom') {
      // 判定要访客的 hello（地址、视口、语言）：原路径是在页面建好之后才等它，这里先取来用，用完放回队首
      const taken = await takeHelloForShared();
      let helloRaw = taken ? taken.raw : null, hello = taken ? taken.hello : null;
      for (;;) {
        let sub = null, entry = null;
        const share = hello ? sharedEligible(hello, launchSpec) : null;
        if (share) {
          try { entry = sharedPages.acquire(share.key, share.label, (e) => spawnSharedHost(e, req, hello), share.url); } catch (e) { entry = null; logger.log('[shared] page could not be opened: ' + String(e && e.message).slice(0, 80)); }
          if (entry) {
            sub = { relay: (data) => { if (!dead && ws.readyState === 1) ws.send(data); }, scrolled: false, sx: 0, sy: 0, end: null };
            if (!sharedPages.join(entry, sub)) { logger.log('[shared] page is full, opening a page of its own: ' + share.label); sub = null; }
          }
        }
        let outcome = null;
        if (entry && sub) {
          outcome = await new Promise((resolve) => { sub.end = resolve; sharedWatch = { entry, sub, end: resolve, forked: false }; });
          sharedWatch = null;
          // v0.151 分叉的不在这里退订：往下建自己页面的这段时间还看着共用页，首帧发出之前才退（见 releaseSharedHold）。访客已经走了的照旧退掉
          if (outcome !== 'fork' || dead || ws.readyState !== 1) sharedPages.leave(entry, sub);
        }
        if (outcome === 'gone') return;
        if (outcome === 'full') { // v0.150 共用页在名额闸门前排到了头：这位访客等的就是它，同样回绝
          logger.log('[shared] page could not get a slot: viewer refused');
          try { sendJson({ type: 'error', code: 'SESSION_LIMIT', terminal: true, msg: '当前在线页面已满，请稍后重试' }); ws.close(1013); } catch (e) {}
          return;
        }
        if (outcome !== 'rehello') {
          if (outcome === 'fork') {
            sharedFrom = { sx: sub.sx, sy: sub.sy };
            sub.forking = true; sharedHold = { entry, sub }; sharedForking = true;
            for (let i = queue.length - 1; i >= 0; i--) { const kept = sanitizeQueuedForOwnPage(queue[i]); if (kept === null) queue.splice(i, 1); else queue[i] = kept; }
            // keep：访客端只提示、不断输入。不带它的话访客端会丢弃之后的一切输入，一次点击的“抬起”多半就落在提示到达之后
            sendJson({ type: 'busy', text: '正在为你打开页面…', keep: 1 });
          }
          break;
        }
        // 访客端调整窗口后重发的 hello 不带地址：补上正在看的那一页，按新的视口再找一份（找不到就自己建，也是建在这一页上）
        const again = await takeHelloForShared();
        if (!again) break;
        helloRaw = again.raw; hello = again.hello;
        if (hello && entry && entry.url && hello.path === undefined) { try { const eu = new URL(entry.url); hello.path = eu.pathname + eu.search + eu.hash; helloRaw = Buffer.from(JSON.stringify(hello)); } catch (e) {} }
        logger.log('[shared] viewer resized: looking for a page laid out for the new viewport');
      }
      if (helloRaw) queue.unshift(helloRaw);
    }
    // v0.30：池化时会话取常驻浏览器的独立上下文（隔离 cookie/存储），结束只关
    // 上下文不关浏览器；无池保持历史一会话一浏览器
    let poolHandle = null;
    let b;
    let warmEntry = null; // v0.32 镜像复用：热页命中时免 context 创建与冷加载
    // v0.110 页面名额闸门：拿到名额才去取页面（热页/新建），没有名额就在这里排队；排队超时按
    //"已满"回绝——绝不无名额硬建页面（内存有硬上限）
    if (!(await admitLivePage(ws, liveRec))) {
      logger.log('[live  ] reject new session: page cap full');
      if (sharedHost) { try { sharedPages.markFull(ws.__xySharedEntry); } catch (e) {} } // v0.150 订阅者等的是同一个名额：随宿主一起回绝，不各自再排一遍
      try { sendJson({ type: 'error', code: 'SESSION_LIMIT', terminal: true, msg: '当前在线页面已满，请稍后重试' }); ws.close(1013); } catch (e) {}
      return;
    }
    if (dead) return;
    if (browserPool && warmPages) {
      try { warmPages.register(sessionOrigin, sessionOrigin); } catch (e) {}
      try {
        warmEntry = warmPages.take(sessionOrigin);
        if (warmEntry) {
          poolHandle = warmEntry.handle;
          page = warmEntry.page;
          try { page.off('request', warmEntry.reqHandler); } catch (e2) {}
          // v0.135 预热期被拦的源并入本会话的接入向导统计：此前预热路径不留任何拦截记录，热页接管的会话看不到
          // “该补哪些 requestOrigins”（高德实测整页只剩 57 个节点、日志里却一条拦截都没有）
          try { for (const [o, n] of warmEntry.blocked || []) { for (let i = 0; i < n; i++) blockedOrigins.record(o); } } catch (e2) {}
          b = poolHandle.browser;
          sessionExclusive = poolHandle.exclusive;
          sessionRelease = poolHandle.release;
          logger.log('[warm  ] take', warmEntry.url, 'age', Date.now() - warmEntry.loadedAt, 'ms');
          liveRec.markMaterialized(); // v0.136 热页的内存早已计入容器用量，不再预占（解冻失败转冷路径时重新预占）
          // v0.99: 热页入库时是冻结的，取走即解冻；解冻后页面仍不可执行则丢弃走冷路径
          // 防御：仅当热页模块带 thaw（与本文件同步部署）时才解冻；否则热页也不会被冻结
          if (warmEntry.frozen && typeof warmPages.thaw === 'function') {
            const thawOk = await Promise.race([warmPages.thaw(warmEntry), new Promise((r2) => setTimeout(() => r2(false), 6000))]);
            if (!thawOk) {
              logger.log('[warm  ] thaw failed -> cold path');
              try { page.close().catch(() => {}); } catch (e3) {}
              try { await sessionRelease(); } catch (e3) {}
              warmEntry = null; poolHandle = null; page = null; b = null; sessionExclusive = null; sessionRelease = null;
              liveRec.markAdmitted();
            } else { logger.log('[warm  ] thawed'); focusSession = warmEntry.cdp; } // v0.122 thaw 开了“聚焦页面模拟”（按 CDP 会话生效）：退后台时要经这个会话关掉
          }
        }
      } catch (e) {
        logger.log('[warm  ] take fail:', e && e.message);
        warmEntry = null; poolHandle = null;
      }
    }
    if (browserPool && !warmEntry) {
      // v0.32 镜像复用：冷路径启动——预热立即让位（中止在途/释放库存），
      // 真实访客绝不等在预热后面（小池下预热隐形占位曾致会话 20s 干等）
      if (warmPages) { try { warmPages.yieldForSession(); } catch (e) {} }
      // v0.30 自愈：newPage 20s 竞速——宿主高压下实测池浏览器可能连接存活但
      // newPage 永久悬挂；超时逐出该实例重取一次，仍败回退独立浏览器保证会话必达
      // v0.151 实例池满租、要等别人释放时：没人看的共用页不占着上下文（它一个观众都没有——剩下的都是正在分叉、自己页面在建的——就让，
      // 见 closeEmptySharedHost）。取用超过 POOL_HOST_YIELD_MS 还没拿到、此刻也没有现成空位才收；有空位、或在起一台新的，照常
      const acquirePooled = (group) => new Promise((resolve, reject) => {
        const t = setTimeout(() => { try { if (typeof browserPool.hasFree === 'function' && !browserPool.hasFree(group)) closeEmptySharedHost(); } catch (e) {} }, POOL_HOST_YIELD_MS);
        browserPool.acquire(group).then((h) => { clearTimeout(t); resolve(h); }, (e) => { clearTimeout(t); reject(e); });
      });
      const takePooled = () => Promise.race([
        (async () => {
          const h = await acquirePooled(launchSpec.group);
          const page = await openPage(h.context);
          return { h, page };
        })(),
        // 竞速覆盖 acquire+createBrowserContext+newPage 全链（实测悬挂点可在
        // 任一环——宿主高压下 createBrowserContext 也曾永久挂起）
        new Promise((_, rej) => setTimeout(() => rej(new Error('pool acquire timeout')), 20000)),
      ]);
      try {
        ({ h: poolHandle, page } = await takePooled());
      } catch (e) {
        logger.log('[pool  ] acquire retry after:', e && e.message);
        if (poolHandle) { const bad = poolHandle.browser; await poolHandle.release().catch(() => {}); browserPool.evict(bad); poolHandle = null; }
        else browserPool.evictIdle();
        try {
          // v0.39.1 二次尝试放宽到 60s：内存高压下 20s 超时属常态（不是池坏死），
          // 直接回落独立浏览器会绕过池超发上限形成第二股无界浏览器风暴
          const h2 = await Promise.race([
            (async () => { const hb = await acquirePooled(launchSpec.group); const page = await openPage(hb.context); return { h: hb, page }; })(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('pool acquire timeout (60s)')), 60000)),
          ]);
          ({ h: poolHandle, page } = h2);
        } catch (e2) {
          if (config.browserPoolStrict) {
            // v0.39.1 严格池：不回落独立浏览器（无界内存源，1000 会话实测基线
            // 膨胀到 13 台的泄漏点）——继续等池释放，浏览器总数由 pool+超发
            // 上限硬性封顶（内存有界优先于个别会话时延）
            logger.log('[pool  ] strict: keep waiting for pool release');
            ({ h: poolHandle, page } = await new Promise((res, rej) => {
              const tWatch = setInterval(() => { if (dead) { clearInterval(tWatch); rej(new Error('session closed')); } }, 5000);
              (async () => {
                try {
                  const hb = await acquirePooled(launchSpec.group);
                  const page = await openPage(hb.context);
                  clearInterval(tWatch);
                  res({ h: hb, page });
                } catch (e3) { clearInterval(tWatch); rej(e3); }
              })();
            }));
          } else {
            logger.log('[pool  ] fallback to standalone browser:', e2 && e2.message);
            if (poolHandle) { await poolHandle.release().catch(() => {}); poolHandle = null; }
          }
        }
      }
      if (poolHandle) {
        b = poolHandle.browser;
        sessionExclusive = poolHandle.exclusive;
        sessionRelease = poolHandle.release;
      } else {
        b = await launchSessionBrowser(launchSpec.args);
      }
    } else if (!browserPool) {
      b = await launchSessionBrowser(launchSpec.args);
    }
    if (dead) { if (poolHandle) await poolHandle.release(); else await b.close(); return; }
    sessionBrowser = b;
    // 弹窗不镜像且不受页面拦截约束：除会话页面外新建的页面一律关闭
    b.on('targetcreated', (t) => {
      if (!page || t.type() !== 'page' || t === page.target()) return;
      if (frontPending || (frontPage && t === frontPage.target())) return; // v0.122 退后台用的空白页（hidePage 正在创建/已创建）不算弹窗
      // v0.30：池化时同浏览器还有其他会话的上下文——只关本上下文的弹窗
      if (poolHandle && t.browserContext && t.browserContext() !== poolHandle.context) return;
      t.page().then((p) => p && p.close()).catch(() => {});
    });
    b.on('disconnected', () => {
      if (dead) return;
      sendJson({ type: 'error', code: 'SESSION_EXPIRED', terminal: true, msg: '服务端浏览器已关闭，请核对上次提交结果后重新开始' });
      ws.close(1011, 'browser closed');
    });
    if (!page) page = poolHandle ? await openPage(poolHandle.context) : await openPage(b);
    trackDocLoad(page); // v0.151 记下文档 load 的时刻（稳定期的预占用）。挂在这一行之后：实例池里取的、新建的、热页接管的页面都经过这里
    // 源站页面的 alert/confirm/prompt/beforeunload 是同步阻塞对话框——headless
    // 下无处理器则永久挂起 → 页面冻结 → 快照 evaluate 永不返回 → 镜像"连接中"
    // (实测: 源站含一个 alert(1) 即复现)。自动关闭对话框, 镜像不因弹窗冻结
    page.on('dialog', (d) => {
      try { logger.log(`[dialog] ${d.type()} ${String(d.message()).slice(0, 60)}`); d.dismiss().catch(() => {}); } catch (e) {}
    });
    reviveSource = poolHandle ? { context: poolHandle.context } : { browser: b }; // v0.39 复活用页面工厂
    if (dead) { await page.close(); return; }
    // v0.39 页面运行时装配提取为可重入函数：空闲逐出后的复活须对新页面
    // 重挂同一序列（CDP 会话/请求拦截/监听器/下载行为/指纹统计）。
    // statTimer 幂等（会话级一个）；requestOrigins 每次按会话源重建（幂等）
    attachPageRuntime = async () => {
    // v0.27 closed shadow 捕获：attachShadow 补丁在页面任何脚本之前安装
    //（evaluateOnNewDocument），parse 期创建的 closed root 也进注册表——此前
    // helpers 在 networkidle0 后注入，注入前创建的 closed root 永远拿不到引用。
    // 注册表：WeakMap(host→root) + 有界数组（全量注入后补挂 observer 用）。
    // 声明式 <template shadowrootmode="closed">（HTML 解析器直接挂载，不调
    // attachShadow）规范上无回调，仍不可观测——见 FIDELITY.md 边界定案。
    // （宿主单测以仅含 createCDPSession/close 的 mock page 驱动——能力守卫）
    // v0.146 上行绑定趁页面还是空白页先挂好（新页面只有主框架，见 exposeUpstreamBindings）。这里没挂成不判失败：首拍前还有一次兜底
    try { await withTimeout(exposeUpstreamBindings(), 8000, 'expose'); } catch (e) { logger.log('[dom   ] upstream bindings at attach: ' + String(e && e.message).slice(0, 80)); }
    if (typeof page.evaluateOnNewDocument === 'function') await page.evaluateOnNewDocument(() => {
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
    });
    cdp = await page.createCDPSession();
    if (dead) return;
    // 请求白名单（默认拒绝）：服务端浏览器只访问会话源站与显式允许的源，访客无法
    // 借源站链接/跳转/表单把它当作内网跳板。puppeteer 拦截同时覆盖跨站 iframe（OOPIF）
    // v0.38 策略对象化：requestOrigins 支持 https://*.cdn.example 后缀通配——真实
    // 站点资源普遍走独立 CDN 域，逐子域枚举不可行（百度 pss.bdstatic.com 实测全被拦）
    // v0.38.1 WAF 红线：公共后缀/单 label 通配基座被策略层拒绝——此处告警输出，
    // 拒绝条目永不放宽为任何匹配
    // v0.137 宿主为这个会话放行的外部来源（站点设置里的 CDN 等）一并并入（精确源，经宿主的源站守卫校验）
    const requestOrigins = createRequestPolicy([new URL(sessionOrigin).origin, ...config.crossOriginFrameOrigins, ...config.requestOrigins, ...sessionExtraOrigins(req)]);
    if (requestOrigins.rejected.length) logger.log('[policy] REJECTED wildcard entries (public-suffix/invalid base):', requestOrigins.rejected.join(' '));
    navOrigins = requestOrigins;
    // v0.135 同站放行（默认关）：① 主框架的服务端跳转链，链首在白名单内且每一跳与会话源站同注册域 → 继续，
    // 落地源入白名单（落地页自己的脚本/接口要能加载）。匿名访客流程（weibo.com → passport.weibo.com）、
    // 裸域转 www、http 转 https 此前全被当成越权导航 abort，页面停在 about:blank、镜像整页空白。
    // ② 同站子域的子资源/接口（见下方拦截器）。访客点链接/输地址/表单发起的导航不在跳转链里，仍按原白名单（NAVIGATION_BLOCKED）
    const sameSite = config.sameSiteAllowed ? createSameSiteRedirectRule(sessionOrigin) : null;
    if (sameSite && warmEntry) { try { for (const o of warmEntry.landedOrigins || []) { requestOrigins.exact.add(o); sameSite.land(o + '/'); } } catch (e) {} } // 热页已跟着跳转落地的源
    if (typeof page.setRequestInterception === 'function') {
      await page.setRequestInterception(true);
      // v0.156 大图占位（lib/image-placeholder.js，缺省开；阈值 0 关）：隔离浏览器取到的图解码后超过阈值的，换成同尺寸的空白 SVG——
      // 隔离页面不绘制，像素没有人看，可浏览器照样会在某些时刻把图整张解码出来、堵住主线程（公司 www：点目录后站点重新取站点图标，
      // 一张 3000×3000 的 PNG，主线程卡 109ms；见该文件头）。只在 dom 模式换；页面里有画布、文件选择框或脚本把图交给画布时模块自己关闸
      if (Number(config.imagePlaceholderBytes) > 0) {
        try { imagePlaceholder = createImagePlaceholder({ cdp, logger, thresholdBytes: Number(config.imagePlaceholderBytes), active: () => mode === 'dom' }); await withTimeout(imagePlaceholder.enable(), 3000, 'imagePlaceholder'); }
        catch (e) { try { logger.log('[imgph ] not enabled:', String(e && e.message).slice(0, 80)); } catch (e2) {} imagePlaceholder = null; }
      }
      // 弹窗的首个请求发生在新页面上、不经过本页拦截。v0.72 起不再"吞掉"而是改
      // 同页导航：window.open / target=_blank 类交互在镜像里从"无任何反馈"变为
      // current-tab 跳转——主框架导航管线（源站白名单/NAVIGATION_BLOCKED/导航
      // 同步/客户端跟随）全部生效；javascript:/data:/blob: 等非导航协议仍丢弃。
      // evaluateOnNewDocument 只对"下一次"导航生效：热页池接管的当前文档在装配
      // 前已加载、注入不回溯（实测热页会话里 window.open 走原生弹新标签，引擎
      // 无感知）——当前文档再直接补挂一次（__xyNoWinOpen 幂等守卫）。
      const winOpenOverride = () => {
        if (window.__xyNoWinOpen) return;
        window.__xyNoWinOpen = true;
        const navSelf = (u) => {
          try {
            if (typeof u !== 'string' || !u || /^(javascript|data|blob|mailto|tel|about):/i.test(u.trim())) return;
            const abs = new URL(u, location.href).href;
            if (abs !== location.href) location.href = abs;
          } catch (e) {}
        };
        // v0.145 只认访客的操作：window.open 在"用户手势有效期内"才改成当前页跳转；页面脚本自己在定时器、
        // 握手脚本、埋点里调用的 window.open 返回 null、不动当前页——与真实浏览器"拦截弹窗"时的表现一致。
        // 此前不分场合一律跳转：站点脚本自己开窗时主页面被带走（工行首页的反爬脚本调用 window.open
        // 后等它的弹窗，镜像停在加载页 68 个节点；按手势区分后 2842 个）。target=_blank 的合成点击
        // （脚本 .click()）同理：没有手势就不动，可信点击或手势有效期内照旧。
        // 手势不能用 navigator.userActivation 判：引擎每秒在页面里求值多次，puppeteer 的 page.evaluate 自带
        // userGesture，页面的"手势有效"几乎恒为真（用例实测：加载 0.5 秒后的脚本开窗仍被放行）——
        // 改为自己记最近一次可信输入事件（访客的点按/按键经 CDP 派发）的时间，之后 5 秒内算手势有效。
        // 访客端转来的合成操作（domclick、按元素的输入/选择）是对这个元素的明确操作，同样记一笔
        const mark = (e) => { if (e.isTrusted) window.__xyTrustedAt = Date.now(); };
        for (const evn of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown', 'click']) window.addEventListener(evn, mark, true);
        const activated = (e) => {
          if (e && e.isTrusted === true) return true;
          let t = window.__xyTrustedAt || 0;
          try { if (window.top !== window && window.top.__xyTrustedAt > t) t = window.top.__xyTrustedAt; } catch (e2) {} // 同源子框架与顶层共享手势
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
      if (typeof page.evaluateOnNewDocument === 'function') await page.evaluateOnNewDocument(winOpenOverride);
      // v0.78：helpers 同样早注册——此前仅导航后 page.evaluate 补注，页面脚本
      // 先于注入跑（hasXy=0 实测），canvas getContext 全部错过指令流包装，
      // 2D 靠 warm 侥幸、WebGL 直接全量位图（beacon 地球模糊的时序根因）。
      // 脚本自带幂等守卫，双注无害
      if (typeof page.evaluateOnNewDocument === 'function') { try { await page.evaluateOnNewDocument(sessHelpers); } catch (eH) {} }
      try { await page.evaluate(winOpenOverride); } catch (e) {}
      if (collector) await seedStorage(); // v0.178 重建的页面（首次装配时宿主还没给数据，见下面等 hello 之后那处）
      page.on('request', (r) => {
        // v0.159 页面已经让出去了才到的请求（会话结束时的逐出：先记下 page = null，再关页面，这中间页面还在发的请求照样进这里）：
        // 没有页面可归属，直接取消。此前接着往下走，到下面读 page.mainFrame() 时 page 已是 null，抛出来成了一条没人接的异步错误
        // （外部站点实测：微软首页的会话结束时，页面里的框架还在往被策略拦下的地址跳）
        if (!page) { try { r.abort('aborted').catch(() => {}); } catch (e) {} return; }
        // v0.178 收 DOM 模式：页面发的数据请求（fetch / xhr / SSE / WebSocket，连同跨源接口的预检）不发给源站——先于白名单，
        // 白名单里的源也拿不到。宿主答复的给页面，宿主不转的页面收到 403（见 bridgeAnswer）
        if (collector && (COLLECT_DATA_TYPES.has(r.resourceType()) || bridgeIsPreflight(r))) { bridgeAnswer(r); return; }
        // v0.150 退出到直连：主框架要去登录这类路径——请求在这里取消（页面留在原处，什么都没发给源站，表单提交也是），
        // 改由访客自己的浏览器直接打开站点的这个地址（见 leaveMirror）
        try { if (EXIT_PATHS.length && r.isNavigationRequest() && r.frame() === page.mainFrame() && leaveMirror(r.url(), r.method())) { r.abort('aborted').catch(() => {}); return; } } catch (e) {}
        // v0.45 P4 修复：API 文档拦截必须在 requestAllowed 之前——
        // 白名单源的请求走 requestAllowed→continue→return 先退出，
        // 此前的检查在 else 分支等于只拦非白名单源（对已登录会话完全无效，
        // 子智能体实测 /docs /openapi.json 全放行）
        try {
          const uPath = new URL(r.url()).pathname.toLowerCase();
          if (/(?:^|[\\/])(?:openapi|swagger)\.(?:json|yaml)$/i.test(uPath) || uPath === '/docs' || uPath === '/redoc' || uPath === '/swagger' || uPath.startsWith('/docs/') || uPath.startsWith('/redoc/')) {
            r.abort(r.isNavigationRequest() && r.frame() === page.mainFrame() ? 'aborted' : 'blockedbyclient').catch(() => {});
            try { logger.log('[policy] api-docs blocked:', uPath.slice(0, 40)); } catch (e) {}
            return;
          }
        } catch (e) {}
        if (requestAllowed(r.url(), requestOrigins)) {
          // v0.66 vhost 回源改写：白名单命中且配置了映射 → 以真实站点 Host 转发
          try {
            const rwH = originHostRewrite.get(new URL(r.url()).host);
            if (rwH) { r.continue({ headers: Object.assign({}, r.headers(), { Host: rwH }) }).catch(() => {}); return; }
          } catch (e) {}
          // v0.32 镜像复用：源站静态资产跨会话共享缓存命中——本地回填免回源
          // 带 Cookie 的请求（登录后鉴权资产）一律绕过缓存直连：网关侧抓取不带
          // 凭据，源站可能回 200 登录页 HTML——当 JS 回给浏览器即中毒（Vikunja
          // 恢复回归实测）；也是跨用户内容污染的载体
          if (originAssetCache && r.method() === 'GET' && !r.headers()['cookie'] && originAssetCache.isCacheableUrl(r.url())) {
            const hit = originAssetCache.get(r.url());
            if (hit) {
              r.respond({ status: hit.status, headers: hit.headers, body: hit.body }).catch(() => {});
              try { logger.log('[cache ] hit', new URL(r.url()).pathname.slice(0, 70)); } catch (e) {}
              return;
            }
            // 未命中：网关侧回源抓取（拦截开启时 response.body() 对部分响应永不
            // settle，捕获式入库不可靠）——入库成功直接回给会话浏览器，失败放行
            fetchOriginAsset(r.url()).then((got) => {
              if (originAssetCache.put(r.url(), got)) {
                const e2 = originAssetCache.get(r.url());
                if (e2) {
                  try { logger.log('[cache ] fill', new URL(r.url()).pathname.slice(0, 70)); } catch (e) {}
                  r.respond({ status: e2.status, headers: e2.headers, body: e2.body }).catch(() => {});
                  return;
                }
              }
              r.continue().catch(() => {});
            }).catch(() => r.continue().catch(() => {}));
            return;
          }
          r.continue().catch(() => {}); return;
        }
        if (sameSite && r.isNavigationRequest() && r.frame() === page.mainFrame() && sameSite.allows(r, (href) => requestAllowed(href, requestOrigins))) {
          const o = new URL(r.url()).origin;
          if (!requestOrigins.exact.has(o)) { requestOrigins.exact.add(o); sameSite.land(r.url()); logger.log('[policy] same-site redirect ->', o); }
          r.continue().catch(() => {}); return;
        }
        // v0.135 同站放行（默认关，与上一条同一个开关）：发往同站子域的子资源/接口——站点自己的静态域、接口域。
        // 子框架导航不在此列（仍按 crossOriginFrameOrigins 配置）
        if (sameSite && !r.isNavigationRequest() && sameSiteTarget(r.url(), sessionOrigin)) { r.continue().catch(() => {}); return; }
        logger.log('[policy] blocked', r.resourceType(), r.url().slice(0, 90));
        try { blockedOrigins.record(new URL(r.url()).origin, r.resourceType()); } catch (e) {}
        // 主框架导航用 aborted：取消而不提交错误页，页面停留原处；子框架与子资源用
        // blockedbyclient（iframe 落到跨源错误页，镜像按跨源占位处理）
        const mainNav = r.isNavigationRequest() && r.frame() === page.mainFrame();
        r.abort(mainNav ? 'aborted' : 'blockedbyclient').catch(() => {});
        if (mainNav) sendJson({ type: 'error', code: 'NAVIGATION_BLOCKED', msg: '目标地址不在允许范围内' });
      });
    }
    // 会话页面的接口请求状态；耗时 = 请求进入拦截到收到响应（定位接口慢在链路还是页面内）
    // v0.152 登录态交接开着：表单提交到登录后的路径没有被取消（见 leaveMirror），登录后的页面在隔离浏览器里出来了——这时交接；
    // 别的页面只记下地址：交接的请求要落在访客最近待着的、不在退出清单里的那个路径上
    if (handoffs && !sharedHost) {
      const notePath = () => {
        try {
          const cu = new URL(page.url());
          if (cu.protocol !== 'http:' && cu.protocol !== 'https:') return;
          if (pathListed(cu.pathname, EXIT_PATHS)) handoffAndLeave(cu, 'form submitted'); else rbiPath = mirrorSafeUrl(cu.href, false);
        } catch (e) {}
      };
      notePath(); // 接手时页面已经在的地址（热页、已经打开的页面）
      page.on('domcontentloaded', notePath);
    }
    // v0.153 单页应用登录后不改文档、只在前端切地址（pushState / replaceState，如 /login → /dashboard）：没有主框架请求可拦。
    // 页面内切到退出清单里的路径同样算“要去登录后的页面”——自己的会话交接着离开，共看页照旧只发退出（看的人一起走）；
    // 切到别的路径只记下地址（交接的请求要落在访客最近待着的、不在退出清单里的那个路径上）
    if (EXIT_PATHS.length && cdp) {
      let mainFrameId = '';
      const inPage = (ev) => {
        try {
          const iu = new URL(String(ev && ev.url));
          if (dead || !page || !ev || ev.frameId !== mainFrameId || (iu.protocol !== 'http:' && iu.protocol !== 'https:')) return;
          if (!leaveMirror(iu.href, 'GET', 'in-page navigation') && handoffs && !sharedHost) rbiPath = mirrorSafeUrl(iu.href, false);
        } catch (e) {}
      };
      try { mainFrameId = (await cdp.send('Page.getFrameTree')).frameTree.frame.id; await cdp.send('Page.enable'); cdp.on('Page.navigatedWithinDocument', inPage); }
      catch (e) { logger.log('[exit  ] in-page address switches are not watched on this page (' + String(e && e.message).slice(0, 80) + ')'); }
    }
    page.on('request', (r) => { try { r.__xyT0 = Date.now(); } catch (e) {} });
    page.on('response', (r) => {
      try {
        const u = r.url();
        if (r.status() >= 300 || /assistant|api|auth/.test(u)) {
          const t0 = r.request().__xyT0;
          logger.log('[net   ]', r.status(), r.request().method(), u.slice(0, 90), t0 ? '+' + (Date.now() - t0) + 'ms' : '');
        }
      } catch (e) {}
    });
    page.on('requestfailed', (r) => { try { if (/assistant|api|auth/.test(r.url())) logger.log('[netfail]', r.method(), r.url().slice(-60), r.failure() && r.failure().errorText); } catch (e) {} });
    page.on('pageerror', (e) => { try { logger.log('[pageerr]', String(e && e.message).slice(0, 140)); } catch (e2) {} });

    // 下载通道（v0.13）：源站下载落地会话临时目录，完成后按 ≤48KiB 分块回传并
    // 立即删除服务端文件。文件名 basename 收口 + resolve 目录包含校验（防逃逸）。
    try {
      if (browserCdpDetached) { try { await browserCdpDetached(); } catch (e0) {} }
      const browserCdp = await sessionBrowser.target().createCDPSession();
      if (!sessionDownloadDir) sessionDownloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-dl-'));
      // v0.30：池化时按 browserContextId 限定下载目录——同浏览器多会话互不串扰
      const dlOpts = { behavior: 'allow', downloadPath: sessionDownloadDir, eventsEnabled: true };
      if (poolHandle && poolHandle.context && poolHandle.context.id) dlOpts.browserContextId = poolHandle.context.id;
      await browserCdp.send('Browser.setDownloadBehavior', dlOpts);
      browserCdpDetached = () => browserCdp.detach().catch(() => {});
    } catch (e) { logger.log('[dl    ] behavior set fail:', e.message); }
    // CDP 事件按域分发：Page.downloadWillBegin/Progress 需要 Page.enable，
    // puppeteer 的独立 CDP 会话默认不启用事件域
    await cdp.send('Page.enable').catch(() => {});
    cdp.on('Page.downloadWillBegin', (ev) => {
      if (dead || ws.readyState !== 1) return;
      const name = path.basename(String(ev.suggestedFilename || 'download.bin'));
      logger.log('[dl    ] willBegin:', name);
      sessionDownloads.set(ev.guid, { name, received: 0 });
      sendJson({ type: 'download-begin', id: ev.guid, name });
    });
    cdp.on('Page.downloadProgress', (ev) => {
      const st = sessionDownloads.get(ev.guid);
      if (!st) return;
      if (ev.state === 'inProgress') {
        st.received = ev.receivedBytes || 0;
        if (st.received > DOWNLOAD_MAX || ev.totalBytes > DOWNLOAD_MAX) {
          cdp.send('Browser.cancelDownload', { guid: ev.guid }).catch(() => {});
        }
        return;
      }
      sessionDownloads.delete(ev.guid);
      if (ev.state === 'canceled') {
        sendJson({ type: 'download-end', id: ev.guid, ok: false, error: 'canceled' });
        return;
      }
      if (ev.state !== 'completed' || dead || ws.readyState !== 1) return;
      (async () => {
        try {
          const dir = path.resolve(sessionDownloadDir);
          const fp = path.resolve(sessionDownloadDir, st.name);
          if (fp !== dir && !fp.startsWith(dir + path.sep)) throw new Error('bad download path');
          const size = (await fsp.stat(fp)).size;
          if (size > DOWNLOAD_MAX) { await fsp.rm(fp, { force: true }); throw new Error('size limit ' + DOWNLOAD_MAX); }
          const buf = await fsp.readFile(fp);
          await fsp.rm(fp, { force: true }).catch(() => {});
          if (buf.length > DOWNLOAD_MAX) throw new Error('size limit ' + DOWNLOAD_MAX);
          sendJson({ type: 'download-begin', id: ev.guid, name: st.name, size: buf.length });
          const CHUNK = 48 * 1024;
          for (let off = 0; off < buf.length; off += CHUNK) {
            if (dead || ws.readyState !== 1) return;
            sendJson({ type: 'download-chunk', id: ev.guid, b64: buf.subarray(off, off + CHUNK).toString('base64') });
          }
          sendJson({ type: 'download-end', id: ev.guid, ok: true, name: st.name, size: buf.length });
          logger.log('[dl    ] delivered:', st.name, buf.length, 'bytes');
        } catch (err) {
          sendJson({ type: 'download-end', id: ev.guid, ok: false, error: String(err && err.message || err) });
        }
      })();
    });


    cdp.on('Page.screencastFrame', async ({ data, sessionId }) => {
      try {
        const now = Date.now();
        if (lastInputAt) { inputLatMs = now - lastInputAt; lastInputAt = 0; }
        frameTimes.push(now);
        // 编码-解码范式（frame 模式）：合成器每帧变化即推（60fps 帧回调驱动差分）。
        // 帧存 pendingFrame，差分循环 32ms 消费；立即 ack 保持帧流。
        // 静止时无帧 = 零 CPU 零流量。dom 模式不订阅帧流，不会走到这里。
        pendingFrame = { data, at: now };
        setTimeout(() => { cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {}); }, 0);
      } catch (e) { /* session may be closing */ }
    });

    if (!statTimer) statTimer = setInterval(() => {
      if (dead || ws.readyState !== 1) return;
      if (!page) { sendJson({ type: 'sstats', fps: 0, mr: 0, inLat: inputLatMs, mode, els: 0 }); return; } // v0.39 逐出期
      const now = Date.now();
      frameTimes = frameTimes.filter(t => now - t < 1000);
      const mr = (ws._chunks || 0) - statLastChunks; statLastChunks = ws._chunks || 0;
      // v3：dom 无帧流——上报下行消息速率（帧语义只属于像素流模式）；
      // 每秒兜底触发一次滚动同步 ping（捕获监听遗漏的初始态/漂移）
      // v0.122 同一次求值里顺带暂停源站页面上新出现的无限循环动画（dom 模式；见 page-helpers __xyPauseInfinite）
      if (mode === 'dom' && domActive) { page.evaluate(() => { if (window.__xyScrollPingNow) window.__xyScrollPingNow(true); if (window.__xyPauseInfinite) window.__xyPauseInfinite(); }).catch(() => {}); }
      if (visitorVis.wantHide(now)) hidePage(); // v0.122 访客标签页在后台满 3 秒 → 源站页面退到后台
      // v0.125 退到后台满 HIDDEN_RELEASE_MS 还没回来 → 关掉页面，只留上下文（登录态保留）；访客回来时 showPage 立即复活
      if (HIDDEN_RELEASE_MS > 0 && visitorVis.backgrounded && page && !pageEvicted && !evicting && Date.now() - visitorVis.hiddenAt >= HIDDEN_RELEASE_MS) evictPage('hidden');
      // 结构指纹 + CSS 集合指纹（必须在 .then 内取值再上报：elCount 闭包竞态
      // 曾使 sstats.els 恒为 0、客户端 els-drift 重同步雷达整体失活）。
      // CSS 兜底：SPA 懒加载样式表注入 head 可能错过 observer（导航竞态/触发
      // 被吞）——实测 Assistant css（17 个入场 keyframes）不下发则镜像动画全灭。
      // 集合变化即触发全量重同步；成功快照后由 doStartDomMirror 重定基线，
      // 失败则保持脏态每秒重试，不提前更新基线。
      if ((mode === 'dom' || mode === 'frame') && domActive && !domStarting) {
        page.evaluate(() => document.body ? document.body.querySelectorAll(':not(script):not(noscript):not(template)').length : 0)
          .then(async (n) => {
            let sig = null;
            try {
              sig = await page.evaluate(() => {
                // v0.116：优先用 helpers 注入的 cssSig（与快照基线同一函数，含 <style> 文本总长）
                if (window.__xy && typeof window.__xy.cssSig === 'function') return window.__xy.cssSig();
                const links = [...document.querySelectorAll('link[rel~="stylesheet"]')].map(l => l.getAttribute('href')).filter(Boolean); // v0.127 ~= 按 token 匹配（与 helpers.cssSig 一致）
                // v0.15：adoptedStyleSheets 内容哈希签名（replace/replaceSync 改内容
                // 不一定改规则数，逐规则字符级哈希；1Hz 一次开销可忽略）
                let adopted = '';
                try {
                    for (const s2 of (document.adoptedStyleSheets || [])) {
                      if (s2.__xyNoPaint) continue; // v0.144 引擎自己的不绘制样式表不计入（与 helpers.cssSig 同口径）
                      try {
                        for (const r of s2.cssRules) {
                          const t = r.cssText;
                          let h = 0;
                          for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
                          adopted += h.toString(36) + ',';
                        }
                      } catch (e) {}
                    }
                } catch (e) {}
                return links.join('|') + '#' + document.querySelectorAll('style').length + '#' + adopted;
              });
            } catch (e) {}
            if (sig !== null) {
              if (lastCssSig === null) lastCssSig = sig;
              else if (sig !== lastCssSig) {
                logger.log('[snapcss] set changed:', String(lastCssSig).slice(0, 90), '->', sig.slice(0, 90));
                startDomMirror().catch(() => {});
              }
            }
            sendJson({ type: 'sstats', fps: frameTimes.length, mr, inLat: inputLatMs, mode, els: n });
          })
          .catch(() => sendJson({ type: 'sstats', fps: frameTimes.length, mr, inLat: inputLatMs, mode, els: 0 }));
      } else {
        sendJson({ type: 'sstats', fps: frameTimes.length, mr, inLat: inputLatMs, mode, els: 0 });
      }
    }, 1000);

    // 主框架导航（登录跳转/表单提交等）：重新注入镜像管线并全量重发，
    // 否则登录成功跳转后镜像冻结在旧页面（访客视角=点了没反应）。
    // SPA 登录后是异步引导：立即快照只拍到骨架，内容 1-3 秒后才到——
    // 补丁路径与骨架代理碰撞错位且不报 miss。导航后 +2.5s/+7s 定时重拍兜底。
    // v0.119 主框架上一次的地址：用来判断这次导航是不是只变了 # 之后的部分(锚点)
    let lastMainFrameUrl = '';
    try { lastMainFrameUrl = page.mainFrame().url(); } catch (e) {}
    page.on('framenavigated', (frame) => {
      try {
        // v0.30 pseudo-route
        if (frame === page.mainFrame() && ws.readyState === 1) { try { sendJson({ type: 'location', url: mirrorSafeUrl(frame.url(), true) }); } catch (e2) {} }
        if (frame !== page.mainFrame()) return;
        const navUrl = frame.url();
        const hashOnly = navUrl.split('#')[0] === lastMainFrameUrl.split('#')[0];
        lastMainFrameUrl = navUrl;
        if (!domActive || ws.readyState !== 1) return;
        navChain = navChain.then(async () => {
          try {
            // v0.119 锚点导航(同文档，只变 # 之后的部分)不整页重拍：文档没有被替换，观察器仍在，
            // 滚动走 scroll-sync，页面自己的反应照常走补丁。此前任何导航都先扣住结构补丁、等 DOM
            // 静止再整页重拍，之后还有三拍兜底——点一下页内锚点镜像也要闪一下、慢半拍。
            // 镜像辅助对象是随文档注入的：它还在说明文档没被替换；整页跳转/刷新后的新文档里没有它，
            // 上下文更替中求值会失败或超时——后两种都按整页跳转处理，走下面的原流程。
            // v0.165 文档没被替换才算锚点导航，看的是文档身份标记（doStartDomMirror 写的 window.__xyDoc === document），不再只看辅助对象在不在：
            // 辅助对象 v0.78 起随“新文档脚本”带入，同一个地址重新加载之后它照样在——点站点的 logo 回到当前页、表单提交后回到同一个地址，
            // 地址去掉 # 之后与上次相同，被当成锚点导航直接返回：新文档上没有观察器、也没有重拍，镜像停在重新加载之前的那一页。
            // 求值失败（上下文正在更替）同样按整页跳转处理，此前这里的异常把整个导航处理带走了
            const anchorOnly = hashOnly
              ? await settleWithin(page.evaluate(() => Boolean(window.__xy && typeof window.__xy.find === 'function' && window.__xyDoc === document)).catch(() => false), 800).catch(() => false)
              : false;
            if (anchorOnly) return;
            await page.evaluate(sessHelpers).catch(() => {});
            // v0.99 切页稳定门：等源站 DOM 短暂静止（≤900ms）再拍——此前导航一提交就拍，
            // 过渡中间态（旧页退出动画/侧栏卸载/骨架屏）被拍成整页快照，随后再被后续
            // 快照/补丁改写，表现为闪一下、半截页面
            if (mode === 'dom' || mode === 'frame') { settleHold = true; try { await waitSettled(160, 450); } catch (e) {} finally { settleHold = false; } await startDomMirror(); }
            // v0.55 消"闪三次"：+600/+1500 兜底重拍此前无条件执行——动态页三次
            // 快照内容渐进不同（去重失效）→ 整树重建 3 次 = 页面闪 3 下。
            // 门控：DOM 签名（url/元素数/文档长度）与最近一次快照一致 = 页面
            // 静止，跳过重拍；变了才重拍（真有渐进渲染，重建合理）
            // v0.99: 兜底重拍改为"DOM 仍在变 → 等它短暂静止（≤1.5s）再拍"，并经 navChain
            // 串行（多拍不重叠）；加一拍 +3000 覆盖过渡后期才挂回的内容（新对话页侧栏）
            for (const d of [600, 1500, 3000]) {
              setTimeout(async () => {
                if (dead || !domActive || ws.readyState !== 1) return;
                navChain = navChain.then(async () => {
                  if (dead || !domActive || ws.readyState !== 1) return;
                  try {
                    const sig = await quickDomSig(page);
                    if (sig && lastSnapDomSig
                        && sig.url === lastSnapDomSig.url
                        && sig.els === lastSnapDomSig.els
                        && sig.len === lastSnapDomSig.len
                        && sig.vals === lastSnapDomSig.vals) {
                      logger.log('[snap] retry skip ' + sig.url);
                      return;
                    } // v0.74 值变化不算静止
                  } catch (e2) {}
                  settleHold = true;
                  try { await waitSettled(250, 1500); } catch (e3) {} finally { settleHold = false; }
                  startDomMirror().catch(() => {});
                }).catch(() => {});
              }, d);
            }
          } catch (e) {}
        });
      } catch (e) {}
    });
    };
    // v0.39.1 装配超时：内存高压下 createCDPSession/setRequestInterception 可能
    // 悬挂——未完成装配的会话持有页面却永不进入逐出管辖（1000 会话实测泄漏源）。
    // 超时抛错走会话失败收口（页面释放），绝不无限挂起
    const tConn0 = Date.now(); // v0.133 连接分步计时起点（页面已就位，开始装配运行时）
    await Promise.race([
      attachPageRuntime(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('attachPageRuntime timeout')), 30000)),
    ]);
    const tConnAttach = Date.now();

    // 等客户端上报 DPR（超时回落 1）：服务端按访客 DPR 渲染 → 瓦片 1:1 显示 → 构造性一致
    const hello = await new Promise((res) => {
      cancelHello = () => res({ dpr: 1 });
      if (dead) { cancelHello(); return; }
      // v0.133 hello 在冷启动/热页接管期间就已入队：先查一次再进 100ms 轮询——此前每个新会话都要白等一个轮询刻度
      const t = setTimeout(() => { clearInterval(helloIv); res({ dpr: 1 }); }, 3000);
      const takeHello = () => {
        const i = queue.findIndex((r) => { try { return JSON.parse(r.toString()).type === 'hello'; } catch { return false; } });
        if (i < 0) return;
        clearInterval(helloIv); clearTimeout(t);
        try { res(JSON.parse(queue.splice(i, 1)[0].toString())); } catch { res({ dpr: 1 }); }
      };
      helloIv = setInterval(takeHello, 100);
      takeHello();
    });
    const tConnHello = Date.now();
    if (dead) return;
    // v0.178 收 DOM 模式：宿主按 hello 决定这个会话建不建、页面里预置什么（替身凭证）、数据请求交给谁答复。
    // 宿主不放行（返回空值或抛错）：会话到此为止，页面还没有打开任何东西
    if (config.collector) {
      let given = null;
      try { given = await withTimeout(Promise.resolve(config.collector.sessionData(hello)), 5000, 'collector'); }
      catch (e) { logger.log('[collect] session data error: ' + String(e && e.message).slice(0, 80)); }
      if (!given || typeof given.data !== 'function') {
        logger.log('[collect] session refused by host' + (given ? ' (no data hook)' : '') + ' ' + mirrorSafeUrl(String(hello.path || '/')));
        sendJson({ type: 'error', code: 'COLLECTOR_DENIED', terminal: true, msg: '会话未获准建立' });
        try { await cleanup(); } catch (e) {}
        try { ws.close(1008, 'collector denied'); } catch (e) {}
        return;
      }
      const seed = {};
      for (const [k, v] of Object.entries(given.storage && typeof given.storage === 'object' ? given.storage : {})) {
        if (k && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) seed[k] = String(v); // 只要原样的键值
      }
      collector = { data: given.data, storage: seed };
      await seedStorage(); // 赶在首跳导航之前：页面脚本一开始跑就能读到
    }
    DPR = Math.max(1, Math.min(3, parseFloat(hello.dpr) || 1));
    // 首次 hello 同时带回访客视口：服务端按访客真实视口渲染，镜像才与直连构图一致
    if (hello.w) viewW = Math.max(320, Math.min(2560, parseInt(hello.w, 10) || viewW));
    if (hello.h) viewH = Math.max(240, Math.min(1600, parseInt(hello.h, 10) || viewH));
    // v0.124 演示壳布局：镜像盒子是固定的 1280x800，源站页面必须按镜像盒子的尺寸排版——此前按访客窗口尺寸，
    // 响应式布局两边不同，保真度校验每页必败（实测 9/21、11/18）并反复触发整页重同步重建镜像
    if (!sessionProdView && hello.mw && hello.mh) { viewW = Math.max(320, Math.min(2560, parseInt(hello.mw, 10) || viewW)); viewH = Math.max(240, Math.min(1600, parseInt(hello.mh, 10) || viewH)); }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: viewW, height: viewH, deviceScaleFactor: DPR, mobile: false });
    // v0.103 访客环境模拟必须先于首跳导航/首次快照：页面脚本一启动就按区域/时区建排序器、选语言、读本地时间
    let visitorEnvChanged = false;
    try { visitorEnvChanged = await applyVisitorEnv(hello); } catch (e) {}
    // v0.132 热页命中时要不要重新引导，只取决于访客的语言/时区是否与热页引导时一致。applyVisitorEnv 的返回值
    // 表示“这次设置了仿真”，每个会话首次调用必为 true——v0.103 起下面的快路径因此一次都没走到，热页每次都被
    // 重新导航一遍（实测热页命中 0.92s 与冷启动 0.88s 相同）。访客没报有效语言时保持原判定
    if (warmEntry && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(String(hello.lang || '').trim())) visitorEnvChanged = !warmEnvMatches(hello, warmEntry.env);
    // v0.114 访客深色模式同样先于首跳导航：访客要深色时热页（浅色下引导的）必须重新引导
    let schemeReboot = false;
    try { schemeReboot = await applyVisitorScheme(hello); } catch (e) {}
    const tConnEnv = Date.now();
    // v0.31 真路由：访客深链路径接管首跳（仅非根路径且形态安全——单个 / 开头、
    // 无协议与反斜杠，防 //host 协议相对地址逃逸出会话源站）
    let initialUrl = sessionOrigin;
    {
      const hp = String(hello.path || '');
      if (hp && hp !== '/' && hp.startsWith('/') && !hp.startsWith('//') && !hp.includes('\\') && !hp.includes('://')) {
      try {
        const u = new URL(sessionOrigin);
        applyVisitorPath(u, hp); // v0.138 连 # 一起套用（带锚点的深链直达对应位置、哈希路由直达）
        if (requestAllowed(u.href, new Set([u.origin]))) initialUrl = u.href;
        } catch (e) {}
      }
    }
    // v0.150 访客一进来就在要退出的路径上（站点把这些路径也分到了隔离里）：不建页面，直接请访客的浏览器去直连那边；稍后收掉这个会话
    if (leaveMirror(initialUrl)) {
      try { setTimeout(() => { try { ws.close(1000, 'left the mirror'); } catch (e) {} }, 1500); } catch (e) {}
      return;
    }
    // v0.31 入场动画保真：DCL 即开流。networkidle0 等完整静默，挂载入场动画
    // （框架加动画类→animationend 即移除类）早已结束，首帧快照只余终态，访客
    // 永远看不到动画；从 DCL 起拍首帧，入场序列经快照+补丁在访客端完整重放
    // v0.32 镜像复用：热页命中且访客未深链（initialUrl 未变）时免首跳——热页
    // 即源站入口导航后的稳态，首帧从「快照+WS」起步
    // v0.103 热页是在默认环境下引导的；访客区域/时区与默认不同就不能只拍快照——按原入口重新
    // 引导一遍（根路径 → 应用自己重定向，与热页原路径一致），页面脚本才会按访客环境初始化
    if (warmEntry && !visitorEnvChanged && !schemeReboot && initialUrl === sessionOrigin && (Date.now() - warmEntry.loadedAt) <= config.sessionWarmupTtl) {
      logger.log('[warm  ] snapshot-only takeover:', page.url());
    } else {
      // v0.100 热页 + 深链：热页是"根路径 -> 应用重定向"进来的，history.state 带着重定向来源
      //（实测：from=/），sessionStorage 也可能有残留；同 URL 重新导航会原样保留它们。访客
      // 却是在新标签页里直接输入这个路径，没有这些状态——实测直接打开 /login 登录后回到 /
      //（无侧栏欢迎页），源站同样操作是去 /projects。导航前把两者清成新标签页的样子
      if (warmEntry && page) { try { await page.evaluate(() => { try { history.replaceState(null, ''); } catch (e) {} try { sessionStorage.clear(); } catch (e) {} }); } catch (e) {} }
      setupStage = 'navigation';
      await gotoDoc(page, initialUrl);
      setupStage = 'page';
    }
    // v0.150 从共用页分叉出来的：自己的页面回到访客看到的位置（见 restoreSharedView），首帧快照里带着这个位置，访客端不用跳一下
    await restoreSharedView(page, sharedFrom);
    const tConnNav = Date.now();
    { const bgNow = await pageBodyBg(page); try { originBgCache.set(new URL(sessionOrigin).origin, bgNow); } catch (e) {}
      const ttl = await page.title();
      releaseSharedHold(); // v0.151 从共用页分叉出来的：自己的页面马上发首帧，这之前刚退订——共用页的输出不会排进自己页面的消息里
      sendJson({ type: 'meta', w: viewW, h: viewH, title: ttl, maxSessions: MAX_SESSIONS, mode, prod: prodMode, warm: !!warmEntry, bg: bgNow });
    }
    // v0.74 首连即发 location：客户端工具栏 unhide（prod 顶部唤出热区）与伪地址
    // 栏同步都挂在 location 处理器上——此前仅导航/恢复路径发送，纯浏览会话的
    // 工具栏永远 hidden、hover 唤出失效（gen_nav 实测 navGo 点击落空）
    try { sendJson({ type: 'location', url: mirrorSafeUrl(page.url(), true) }); } catch (e) {}
    // v0.75 保真哨兵站点级兜底：该源站 10 分钟窗口内已 3 次 dom 降级 → 本会话
    // 直接 frame 起步（每页先碎一次再降级对用户是重复伤害）
    if (mode === 'dom' && !FIDELITY_OFF) {
      try {
        if (FIDELITY_DOWNGRADE && fidelityStore.hot(new URL(sessionOrigin).origin)) {
          mode = 'frame';
          logger.log('[fidelity] origin cooldown -> frame ' + sessionOrigin);
          try { if (imagePlaceholder) imagePlaceholder.repair('screenshot mode'); } catch (eP) {} // v0.156 同上
        }
      } catch (e) {}
    }
    if (mode === 'dom' || mode === 'frame') {
      // v0.178 收 DOM 的会话：首拍之前同样等页面静止——单页应用先是骨架，数据经宿主回灌回来才上屏
      if (collector && mode === 'dom') await collectorSettle();
      // v0.142 首帧快照没拍成，先在本会话内重试：重页刚加载完主线程最忙，首拍超限（snapshotReal 上限 10s）
      // 不代表这个页面拍不出来——隔 1.5s 再拍，页面多半已经安静。此前首拍一超时整个会话直接判建立失败，
      // 访客端重连、新会话从导航重来，重页在高负载下会一直循环在这里。两次重试都不行才走建立失败
      let firstOk = await startDomMirror();
      for (let attempt = 1; firstOk === false && !dead && ws.readyState === 1 && attempt <= 2; attempt++) {
        logger.log(`[dom   ] first snapshot retry ${attempt}/2`);
        // 用会话定时器以外的计时：会话若在这 1.5s 里被清理，会话定时器已被清空，等它就永远等不到
        await new Promise((r) => { const tm = global.setTimeout(r, 1500); if (tm.unref) tm.unref(); });
        if (dead || ws.readyState !== 1) break;
        firstOk = await startDomMirror();
      }
      if (firstOk === false && !dead && ws.readyState === 1) throw new Error('首次快照未完成（页面繁忙，已重试 2 次）');
    }
    // v0.133 连接分步计时（每个会话建立记一行，首屏慢在哪一段一眼可见）：attach=页面运行时装配 hello=等访客 hello
    // env=访客环境（区域/时区/UA/深色） nav=首跳导航或热页接管（含 meta） snap=首个整页快照
    try { const tConnEnd = Date.now(); logger.log('[conn  ] first snapshot ' + (warmEntry ? 'warm ' : 'cold ') + 'attach=' + (tConnAttach - tConn0) + ' hello=' + (tConnHello - tConnAttach) + ' env=' + (tConnEnv - tConnHello) + ' nav=' + (tConnNav - tConnEnv) + ' snap=' + (tConnEnd - tConnNav) + ' total=' + (tConnEnd - tConn0) + 'ms'); } catch (e) {}
    if (mode === 'frame') { try { sendJson({ type: 'mode', mode: 'frame' }); } catch (e) {} }
    pageReady = true; pageReadyAt = Date.now(); // v0.110 首帧已发：宽限期起算，此后可被名额闸门淘汰
    try { if (activeRendererTracker) activeRendererTracker.identifyLater(page); } catch (e) {} // v0.143 首帧之后在后台认出这个页面的渲染进程，关闭时好收尾

    dispatchReady = true;
    for (const raw of queue.splice(0)) enqueue(raw);
    sendJson({ type: 'sync-ready' });
    if (sharedFrom) { sharedFrom = null; sharedForking = false; sendJson({ type: 'busy', text: '' }); } // v0.150 分叉出来的页面建好了：撤掉“正在打开”
    if (sharedHost) startSharedPrescroll(); // v0.150 共看页不跟着任何访客滚：懒加载的内容自己走一遍
    armIdleEvict(); // v0.39 首帧就绪即开始计空闲（noteInput 每次交互重置）
    // v0.32.2 消白闪：sync-ready 后重采样底色——meta 期 SPA 可能未挂载只采到
    // body 浅色（:81 实测米白）；此刻快照已落 MAIN 必在，修正注入缓存并推送
    timers.setTimeout(async () => {
      try {
        if (dead || ws.readyState !== 1) return;
        const bgLate = await pageBodyBg(page);
        const oKey = new URL(sessionOrigin).origin;
        if (bgLate && bgLate !== originBgCache.get(oKey)) {
          originBgCache.set(oKey, bgLate);
          sendJson({ type: 'bg', bg: bgLate });
        }
      } catch (e) {}
    }, 600);

  } catch (e) {
    // v0.137 通知宿主这次建会话败在哪一步（访客自己走了、连接已断的不算：那不是站点的问题）
    if (config.onSessionFailure && !dead && ws.readyState === 1) {
      let failedOrigin = null;
      try { failedOrigin = new URL(sessionOrigin).origin; } catch (e2) {}
      try { config.onSessionFailure(failedOrigin, setupStage, e); } catch (e2) {}
    }
    try { logger.log('[sess  ] setup error (' + setupStage + '): ' + String(e && e.message).replace(/[\r\n]+/g, ' ').slice(0, 160)); } catch (e2) {} // v0.150 失败原因进日志（此前只有访客端看得到）
    sendJson({ type: 'error', msg: '会话建立失败: ' + e.message });
    try { await cleanup(); } catch {}
    try { ws.close(); } catch {}
  }
}

function waitForRevokedClose(socket) {
  if (!socket || socket.readyState === 3) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => socket.terminate(), 1000);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

async function revokeSessions(selected) {
  const pending = [];
  for (const session of selected) {
    const sockets = [...session.sockets]; // v0.107 会话可能挂着多个标签页
    session.close(4001, 'SESSION_REVOKED');
    for (const socket of sockets) pending.push(waitForRevokedClose(socket));
    const lifecycle = sessionLifecycles.get(session);
    pending.push(lifecycle?.task, lifecycle?.cleanup());
  }
  await Promise.allSettled(pending);
  return selected.length;
}

async function revokeSession(token) {
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('token must be a non-empty string');
  const session = sessionStore.entries.get(token);
  return (await revokeSessions(session ? [session] : [])) > 0;
}

async function revokeIdentity(identity) {
  if (typeof identity !== 'string' || !identity.trim()) throw new TypeError('identity must be a non-empty string');
  const selected = [...sessionStore.entries.values()].filter(session => sessionLifecycles.get(session)?.identity === identity);
  const result = revokeSessions(selected);
  const pending = [result];
  // Includes authenticated transports that have not sent their first hello yet.
  for (const socket of wss.clients) {
    if (socketIdentities.get(socket) === identity && socket.readyState === 1) {
      socket.close(4001, 'SESSION_REVOKED');
      pending.push(waitForRevokedClose(socket));
    }
  }
  await Promise.all(pending);
  return result;
}

function close() {
  if (closePromise) return closePromise;
  closed = true;
  if (sharedPages) sharedPages.close(); // v0.150 共用页连同宿主一起收（宿主的清理在 cleanups 里，幂等）
  closePromise = (async () => {
    for (const session of [...sessionStore.entries.values()]) session.close(1001, 'mirror closing');
    for (const socket of wss.clients) socket.terminate();
    for (const request of requests) request.destroy();
    await Promise.allSettled([...sessionTasks, ...[...cleanups].map(cleanup => cleanup())]);
    if (warmPages) await warmPages.stop(); // v0.32 热页库存释放（在池收口前）
    if (browserPool) await browserPool.close(); // v0.30 常驻浏览器统一收口
    await new Promise(resolve => wss.close(resolve));
    obfSessions.clear();
    obfFontCache.clear();
    obfTwinCache.clear();
    clearStaticFiles();
  })();
  return closePromise;
}

  // v0.137 宿主读取当前占用（网关外壳的容量接口/排空）：会话数含断线保留的，limit 为配置上限
  const stats = () => ({ sessions: sessionStore.entries.size, limit: config.maxSessions, livePages: livePages.size, closed });
  return { handleRequest, handleUpgrade, revokeSession, revokeIdentity, close, stats };
}

module.exports = { createMirror };
