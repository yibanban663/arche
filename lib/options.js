'use strict';
const { normalizePathList } = require('./shared-page'); // v0.150 退出到直连的路径清单

// v0.110 容量覆盖文件：镜像内置容器的环境变量在创建时就固定了，调上限得重建容器。宿主可以在
// XY_CAPACITY_FILE（默认 <工作目录>/xy-capacity.env）里按 KEY=VALUE 覆盖容量相关配置——更新
// 文件并重启即可。键名沿用宿主环境变量名：
//   MAX_SESSIONS / CHROME_TENANTS / BROWSER_POOL / CHROME_HIBERNATE_SECS / SESSION_IDLE_EVICT_SECS /
//   SESSION_RATE_PER_MIN / SESSION_GLOBAL_RATE_PER_MIN / SESSION_GRACE_MS（断线保留；没有单独配 XY_GRACE_MS 时它就是保留时长，v0.172）/
//   XY_GRACE_MS（断线保留毫秒，0=不限时；单独配置时以它为准）/ XY_MAX_LIVE_PAGES（同时开着的页面上限）/
//   XY_RETAIN_PAGE_MS（断线后多久释放页面只留登录态）/ XY_MEMORY_BUDGET_MB（容器内存预算，0=取上限的 80%）/
//   XY_PAGE_QUEUE_MAX_MS（v0.135：名额或内存不足时新会话最多排队多少毫秒，超过即回绝“已满”；缺省 120000）/
//   XY_PAGE_MEM_RESERVE_MB（v0.147：装配中的页面各预占多少内存；0=按模式取缺省，见 server.js 的 PAGE_MEM_RESERVE）/
//   XY_PAGE_IDLE_YIELD_MS（v0.149：内存不够时让“这么久没有输入”的在线页面里最久没输入的那个让位；0=不让位）
// 非法的行/值一律忽略并在启动日志里指出（不让一个手误把引擎拦在启动前）
const CAPACITY_FILE_KEYS = {
  MAX_SESSIONS: 'maxSessions', CHROME_TENANTS: 'browserPoolTenants', BROWSER_POOL: 'browserPoolSize',
  SESSION_RATE_PER_MIN: 'sessionRatePerMin', SESSION_GLOBAL_RATE_PER_MIN: 'sessionGlobalRatePerMin',
  SESSION_GRACE_MS: 'sessionGraceMs', XY_GRACE_MS: 'graceMs', XY_MAX_LIVE_PAGES: 'maxLivePages', XY_RETAIN_PAGE_MS: 'retainPageMs',
  XY_MEMORY_BUDGET_MB: 'memoryBudgetMb', XY_PAGE_QUEUE_MAX_MS: 'pageQueueMaxMs', XY_PAGE_MEM_RESERVE_MB: 'pageMemReserveMb',
  XY_PAGE_IDLE_YIELD_MS: 'pageIdleYieldMs',
};
const CAPACITY_FILE_SECS = { CHROME_HIBERNATE_SECS: 'browserPoolHibernateMs', SESSION_IDLE_EVICT_SECS: 'sessionIdleEvictMs' };

function readCapacityOverrides(file) {
  const out = {};
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const where = file || process.env.XY_CAPACITY_FILE || path.join(process.cwd(), 'xy-capacity.env');
    if (!fs.existsSync(where)) return out;
    for (const raw of fs.readFileSync(where, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (!m || !(m[1] in CAPACITY_FILE_KEYS || m[1] in CAPACITY_FILE_SECS)) { console.error('[capacity] unknown key ignored: ' + line.slice(0, 60)); continue; }
      out[m[1]] = m[2].trim();
    }
    console.error('[capacity] overrides loaded from ' + where + ' (' + Object.keys(out).length + ' keys)');
  } catch (e) { console.error('[capacity] override file unreadable: ' + String(e && e.message)); }
  return out;
}

function integer(value, fallback, min, max, name) {
  value ??= fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function httpUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('origin URLs must use HTTP(S) without credentials');
  }
  return url;
}

function normalizeTransferOptions(value, name, maxBytesDefault, maxBytesMax, extensionsDefault) {
  if (value === undefined) value = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  const maxBytes = value.maxBytes === undefined ? maxBytesDefault
    : integer(value.maxBytes, maxBytesDefault, 1, maxBytesMax, `${name}.maxBytes`);
  let extensions = extensionsDefault;
  if (value.extensions !== undefined) {
    if (!Array.isArray(value.extensions) || !value.extensions.length
      || value.extensions.some(item => typeof item !== 'string' || !/^[a-z0-9]{1,12}$/i.test(item))) {
      throw new TypeError(`${name}.extensions must be a non-empty array of extension strings`);
    }
    extensions = [...new Set(value.extensions.map(item => item.toLowerCase()))];
  }
  return { maxBytes, extensions };
}

function normalizeOptions(options = {}) {
  const originUrl = httpUrl(options.originUrl).href;
  const defaultMode = options.defaultMode ?? 'dom';
  if (!['dom', 'frame', 'dl'].includes(defaultMode)) throw new TypeError('defaultMode must be dom, frame or dl');
  const presentation = options.presentation ?? 'embedded';
  if (!['embedded', 'demo'].includes(presentation)) throw new TypeError('presentation must be embedded or demo');
  const allowedOrigins = options.allowedOrigins ?? [];
  if (!Array.isArray(allowedOrigins)) throw new TypeError('allowedOrigins must be an array');
  const crossOriginFrameOrigins = options.crossOriginFrameOrigins ?? [];
  if (!Array.isArray(crossOriginFrameOrigins)) throw new TypeError('crossOriginFrameOrigins must be an array');
  const requestOrigins = options.requestOrigins ?? [];
  if (!Array.isArray(requestOrigins)) throw new TypeError('requestOrigins must be an array');
  const logger = options.logger ?? console;
  if (typeof logger.log !== 'function') throw new TypeError('logger.log must be a function');
  const obfuscate = options.obfuscate ?? true;
  if (typeof obfuscate !== 'boolean') throw new TypeError('obfuscate must be a boolean');
  const canvasStream = options.canvasStream ?? true;
  // v0.168 缺省 false：DOM 区域（文字、表格列、空盒子）由镜像文档自己画，不截位图。此前这里写的是缺省 true，而页面辅助脚本
  // 里把谓词写死成了关——开关名存实亡，宿主要开也开不了。现在两边一致：缺省关，显式 elbit: true 才开（开了之后空且透明的
  // 盒子按区域截位图：声明式 closed shadow 宿主的影子内容拿不到，只有这一条路能看见）
  const elbit = options.elbit ?? false;
  if (typeof elbit !== 'boolean') throw new TypeError('elbit must be a boolean');
  // v0.35 字体环境对齐：本地字体名规范化为投递字库（两端排版收敛的总根治疗）
  // v0.55：默认 false——v0.35 已定调 opt-in（客户端有源站声明的本地字体，
  // 注入 Noto webfont 反而劫持字体解析，实测 5.1% 像素差全部来自文字渲染）
  const fontAlign = options.fontAlign ?? false;
  if (typeof fontAlign !== 'boolean') throw new TypeError('fontAlign must be a boolean');
  if (typeof canvasStream !== 'boolean') throw new TypeError('canvasStream must be a boolean');
  // v0.29：2D 指令流每画布 10s 滚动字节预算（超限自动转位图捕获，0=不限）
  const canvasOpsBudget = options.canvasOpsBudget ?? 100000;
  const glOpsBudget = options.glOpsBudget ?? 2000000;
  const glStream = options.glStream ?? false;
  if (typeof canvasOpsBudget !== 'number' || !(canvasOpsBudget >= 0)) throw new TypeError('canvasOpsBudget must be a non-negative number');
  if (typeof glOpsBudget !== 'number' || !(glOpsBudget >= 0)) throw new TypeError('glOpsBudget must be a non-negative number');
  if (typeof glStream !== 'boolean') throw new TypeError('glStream must be a boolean');
  const chromiumSandbox = options.chromiumSandbox ?? true;
  // v0.32 镜像复用：热页池与源站资产缓存（库默认关——宿主显式开启；演示/生产开）
  const sessionWarmup = options.sessionWarmup ?? 0;
  if (!Number.isInteger(sessionWarmup) || sessionWarmup < 0 || sessionWarmup > 4) throw new TypeError('sessionWarmup must be an integer between 0 and 4');
  const sessionWarmupTtl = options.sessionWarmupTtl ?? 90000;
  if (!Number.isInteger(sessionWarmupTtl) || sessionWarmupTtl < 1000 || sessionWarmupTtl > 600000) throw new TypeError('sessionWarmupTtl must be an integer between 1000 and 600000');
  const originAssetCacheMb = options.originAssetCacheMb ?? 0;
  if (typeof originAssetCacheMb !== 'number' || originAssetCacheMb < 0 || originAssetCacheMb > 1024) throw new TypeError('originAssetCacheMb must be a number between 0 and 1024');
  const originAssetCacheTtl = options.originAssetCacheTtl ?? 120000;
  if (!Number.isInteger(originAssetCacheTtl) || originAssetCacheTtl < 1000 || originAssetCacheTtl > 3600000) throw new TypeError('originAssetCacheTtl must be an integer between 1000 and 3600000');
  // v0.156 大图占位：隔离浏览器取到的图解码后（宽×高×4）超过这个字节数的，换成同尺寸的空白 SVG（lib/image-placeholder.js）。
  // 缺省 16MB（约 400 万像素）：只管导出尺寸过大的标志、背景图这类；0 = 关
  const imagePlaceholderBytes = options.imagePlaceholderBytes ?? require('./image-placeholder').DEFAULT_THRESHOLD_BYTES;
  if (typeof imagePlaceholderBytes !== 'number' || !(imagePlaceholderBytes >= 0) || imagePlaceholderBytes > 1024 * 1024 * 1024) throw new TypeError('imagePlaceholderBytes must be a number between 0 and 1073741824');
  if (typeof chromiumSandbox !== 'boolean') throw new TypeError('chromiumSandbox must be a boolean');
  // v0.30 实例池：常驻浏览器数（上下文复用；0=一会话一浏览器的历史形态）
  const browserPoolSize = options.browserPoolSize ?? 2;
  if (typeof browserPoolSize !== 'number' || !(browserPoolSize >= 0)) throw new TypeError('browserPoolSize must be a non-negative number');
  // v0.38 租户制：每浏览器并发会话（BrowserContext）上限——并发会话共享常驻
  // Chromium，隔离边界是上下文（cookie/存储独立）
  const browserPoolTenants = integer(options.browserPoolTenants, 4, 1, 4096, 'browserPoolTenants');
  // v0.38.2 空闲休眠：0 租户闲置超过该毫秒数的浏览器整台关闭（含池基线）——
  // 空闲足迹归零，来流量按需拉起。0=关闭（基线浏览器常驻，保热复用免冷启）
  const browserPoolHibernateMs = integer(options.browserPoolHibernateMs, 0, 0, 3600000, 'browserPoolHibernateMs');
  // v0.39 会话空闲逐出：无输入超过该毫秒数的会话关闭其页面（释放渲染进程——
  // 内存大头），WS/上下文存储保留，下一命令透明复活（同上下文 cookie/登录态
  // 存活）。生产 CCU 的空闲偏置（同时活跃 ~5-10%）由此变成内存上的少数。
  // 0=关闭（页面常驻）
  const sessionIdleEvictMs = integer(options.sessionIdleEvictMs, 0, 0, 3600000, 'sessionIdleEvictMs');
  // v0.39.1 严格池模式：满租无限等池，浏览器总数硬性受控，不回落独立浏览器
  const browserPoolStrict = options.browserPoolStrict === true;
  // v0.135 同站放行：① 入口主文档的服务端跳转链每一跳与会话源站同一注册域（匿名访客流程 / 裸域转 www /
  // http 转 https）② 发往同站子域的子资源/接口。见 lib/policy.js。默认关——请求白名单是 WAF 红线，宿主显式开启
  const sameSiteAllowed = options.sameSiteAllowed ?? false;
  if (typeof sameSiteAllowed !== 'boolean') throw new TypeError('sameSiteAllowed must be a boolean');
  // v0.40 审计加固 F1：WS 升级鉴权令牌（x-rbi-gateway-token / Authorization
  // Bearer / cookie rbi_auth / ?tok= 任一匹配即过；空=开放——demo/测试拓扑）
  const sessionAuthToken = typeof options.sessionAuthToken === 'string' ? options.sessionAuthToken : '';
  if (sessionAuthToken && sessionAuthToken.length < 16) throw new TypeError('sessionAuthToken must be >= 16 chars');
  // F1-DoS：每源 IP 每分钟新建 WS 会话上限（0=不限制）
  // v0.110 默认 60/240 → 600/3000：内网里多个用户常共用一个出口 IP，每分钟 60 个新会话在
  // 上班高峰一开门就会被拒（SESSION_LIMIT 之前的另一道不合理的闸）
  const sessionRatePerMin = integer(options.sessionRatePerMin, 600, 0, 100000, 'sessionRatePerMin');
  // v0.42 全局会话创建滑窗（代理多副本分摊源 IP 时的兜底；0=关）
  const sessionGlobalRatePerMin = integer(options.sessionGlobalRatePerMin, 3000, 0, 1000000, 'sessionGlobalRatePerMin');
  // F3：经可信代理（x-rbi-origin 在场）时的浏览器 Origin 允许清单（公共镜像源，
  // 如 http://192.0.2.32:81）——杀 CSWSH：代理注入信任标记不该连 Origin 一起放行
  const mirrorPublicOrigins = (options.mirrorPublicOrigins ?? []).map(v => httpUrl(v).origin);
  const maskInputTypes = options.maskInputTypes ?? [];
  if (!Array.isArray(maskInputTypes) || maskInputTypes.some(t => typeof t !== 'string' || !/^[a-z0-9-]{1,20}$/i.test(t))) {
    throw new TypeError('maskInputTypes must be an array of input type strings');
  }
  const launchOptions = options.launchOptions ?? {};
  if (typeof launchOptions !== 'object' || Array.isArray(launchOptions)) {
    throw new TypeError('launchOptions must be an object');
  }
  const attributes = options.redactAttributes ?? [];
  if (!Array.isArray(attributes) || attributes.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9:_-]*$/i.test(name))) {
    throw new TypeError('redactAttributes must be an array of attribute names');
  }
  if (options.getSessionIdentity !== undefined && typeof options.getSessionIdentity !== 'function') {
    throw new TypeError('getSessionIdentity must be a synchronous function');
  }
  // v0.137 宿主代选源站（网关外壳一类的宿主）：宿主校验过令牌与源站后直接给出该请求的会话源站，
  // 引擎不再按 x-rbi-origin 白名单挑选，其余环节（资产下发、热页）与白名单源站同样对待。未配置时行为不变
  if (options.resolveOrigin !== undefined && typeof options.resolveOrigin !== 'function') {
    throw new TypeError('resolveOrigin must be a function');
  }
  // v0.137 宿主代取选项：服务端代取源站资源（/m 资产、底色探测、字体）前调用，返回值并入 http.get 的选项
  // （lookup、TLS 校验等）；返回空值或抛错表示这次不取。同步函数。未配置时行为不变
  if (options.requestOptions !== undefined && typeof options.requestOptions !== 'function') {
    throw new TypeError('requestOptions must be a function');
  }
  // v0.137 会话浏览器的附加启动参数（宿主为具体请求钉住的源站地址等）：每个会话请求调用一次，返回的参数追加到
  // Chromium 启动参数上；实例池按这组参数分组——参数相同的会话才共用一台浏览器，参数变了另起一台。配置后不再
  // 预热热页（热页拿不到宿主为具体请求钉的地址）。同步函数。未配置时行为不变
  if (options.sessionLaunchArgs !== undefined && typeof options.sessionLaunchArgs !== 'function') {
    throw new TypeError('sessionLaunchArgs must be a function');
  }
  // v0.137 建会话失败时通知宿主（网关外壳据此让该站点暂时回退直连）：onSessionFailure(origin, stage, error)，
  // stage 为 browser（浏览器没起来）/ navigation（首页取不到）/ page（首页取到后的装配失败）。同步、只通知不等待。
  // 访客自己离开、连接已断的失败不通知。未配置时行为不变
  if (options.onSessionFailure !== undefined && typeof options.onSessionFailure !== 'function') {
    throw new TypeError('onSessionFailure must be a function');
  }
  // v0.137 宿主为具体会话放行的外部来源（站点设置里的 CDN 等；宿主已按自己的源站守卫校验过）：
  // sessionRequestOrigins(req) 返回 HTTP(S) 源的数组，并入该会话浏览器的请求白名单与 /m 代取的放行表（只收精确源）。
  // 这是请求白名单的宿主入口——只有受信宿主（校验过令牌与来源的那一层）才该配置。同步函数。未配置时行为不变
  if (options.sessionRequestOrigins !== undefined && typeof options.sessionRequestOrigins !== 'function') {
    throw new TypeError('sessionRequestOrigins must be a function');
  }
  // v0.152 登录态交接：访客进来的主机名从哪里取——同步函数 visitorHost(req) → “主机名[:端口]”，交接的 Cookie 按它重定作用域。
  // 网关一类宿主的代理把请求转给引擎时会把 Host 换成网关自己的内部地址、把访客的主机名放在另一个头里（例如 X-RBI-Host）；
  // 这时按请求自己的 Host 算，域 Cookie 会全被当成别的站点的而丢掉。未配置时取请求自己的 Host。
  // 这是受信入口——只有校验过令牌与来源的那一层（宿主）给出的值才该用
  if (options.visitorHost !== undefined && typeof options.visitorHost !== 'function') {
    throw new TypeError('visitorHost must be a function');
  }
  // v0.178 收 DOM 模式（宿主是“只收 DOM”的采集服务时配置；这个引擎实例不对人）。未配置时行为不变
  //   collector = { sessionData, quietMs = 300, maxWaitMs = 8000, bridgeTimeoutMs = 15000 }
  //   sessionData(hello)：宿主按 hello（访客要开的路径、宿主自己的字段）决定这个会话建不建，同步或异步返回
  //     { storage: { 键: 值 }, data(call) } 或 null。storage 在页面脚本开始跑之前写进会话源站的本地存储
  //     （放替身令牌一类的非真凭证，真凭证留在宿主）；data(call) 答复页面发出的数据请求（fetch / xhr / SSE），
  //     call = { method, url, headers, type, body }，返回 { status, headers, body }（正文须是解开的：不带 content-encoding），
  //     返回空值 = 不转，页面收到 403。返回 null 或抛错：这个会话不建立。
  //     配置之后页面里的数据请求不再发给源站——宿主不答复的请求页面拿不到
  //   quietMs      数据回灌与 DOM 都静止这么久才算“页面静止”（collect 消息的 wait 可以调高）
  //   maxWaitMs    页面一直不静止时最多等这么久
  //   bridgeTimeoutMs 宿主答复的超时，页面收到 504
  let collectorConfig;
  if (options.collector !== undefined) {
    const c = options.collector;
    if (typeof c !== 'object' || c === null || Array.isArray(c) || typeof c.sessionData !== 'function') {
      throw new TypeError('collector must be an object with a sessionData function');
    }
    const quietMs = integer(c.quietMs, 300, 50, 5000, 'collector.quietMs');
    const maxWaitMs = integer(c.maxWaitMs, 8000, 200, 60000, 'collector.maxWaitMs');
    if (maxWaitMs < quietMs) throw new TypeError('collector.maxWaitMs must not be smaller than collector.quietMs');
    collectorConfig = {
      sessionData: c.sessionData,
      quietMs,
      maxWaitMs,
      bridgeTimeoutMs: integer(c.bridgeTimeoutMs, 15000, 100, 120000, 'collector.bridgeTimeoutMs'),
    };
  }
  // v0.137 网关一类宿主的页面与资产访问约束（默认都关；宿主显式开启）：
  //   strictPages    只有浏览器导航（Fetch Metadata 的 navigate / document·iframe·frame；没有 Fetch Metadata 的
  //                  客户端按“接受 text/html 的 GET/HEAD”）才下发入口页；其余请求（切换隔离前打开的旧标签页里
  //                  真实应用发出的接口调用等）回 401 JSON 并清掉站点缓存，让应用按“登录过期”整页重载
  //   assetSessions  /m 资产代理只对有会话的访客开放：入口页下发 HttpOnly 的 dm_asset cookie，WS 升级时把 cookie
  //                  与该会话的源站登记起来，会话结束即注销——没有会话的请求取不到源站静态文件，一个访客也
  //                  只能取自己会话源站的资源
  const strictPages = options.strictPages === true;
  const assetSessions = options.assetSessions === true;
  // v0.137 /m 代取的响应类型必须与资产扩展名一致（图片是 image/*、.svg 是 image/svg+xml、.css 是 text/css，
  // 字体可以是 application/octet-stream 或不带类型）；路径里带 ';' 的不代理。缺省关，对账只拦 text/html、
  // json、javascript、xml（.svg 的 image/svg+xml 例外）。网关的原内核是开着这道对账的
  const assetStrictTypes = options.assetStrictTypes === true;
  // v0.136 容器内存用量读数注入（同步函数，返回字节或 null=读不到）：测试驱动名额闸门、特殊环境替代 cgroup 用。
  // 不是容量参数，不进环境变量与容量覆盖文件
  if (options.readMemory !== undefined && typeof options.readMemory !== 'function') {
    throw new TypeError('readMemory must be a synchronous function');
  }
  // v0.136 页面关闭后收尾渲染进程（Chromium 自己要 20~30 秒才收走，期间内存不释放）。引擎缺省关；宿主显式开启（网关适配层缺省开，v0.143）。
  // options.rendererTracker 仅供测试注入（须带 openTracked / identifyLater / reap 三个函数）
  const rendererReap = options.rendererReap ?? (process.env.XY_RENDERER_REAP === '1');
  if (typeof rendererReap !== 'boolean') throw new TypeError('rendererReap must be a boolean');
  if (options.rendererTracker !== undefined && (typeof options.rendererTracker !== 'object' || typeof options.rendererTracker.openTracked !== 'function'
    || typeof options.rendererTracker.identifyLater !== 'function' || typeof options.rendererTracker.reap !== 'function')) {
    throw new TypeError('rendererTracker must provide openTracked(), identifyLater() and reap()');
  }
  // v0.144 dom 模式不绘制：访客的浏览器按同一份 DOM/CSS 自己渲染，服务端的绘制、光栅化、合成没人看——页面根元素透明
  //（排版、点击命中、光标定位、焦点、IntersectionObserver、canvas 取像素都不受影响）。实测单页空转 0.29 核 → 0.01 核，
  // CSS 动画页 -85%，canvas 逐帧页 -92%。服务端截图前临时恢复；frame / dl 模式照旧绘制。
  // 'off' = 照旧绘制。缺省开；XY_NO_PAINT=0 关（demo 直接起引擎时用）
  const noPaint = options.noPaint ?? (process.env.XY_NO_PAINT === '0' ? 'off' : 'opacity');
  if (noPaint !== 'off' && noPaint !== 'opacity') throw new TypeError("noPaint must be 'off' or 'opacity'");
  const upload = normalizeTransferOptions(options.upload, 'upload', 8 * 1024 * 1024, 64 * 1024 * 1024,
    ['txt', 'md', 'csv', 'json', 'log', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip']);
  const download = normalizeTransferOptions(options.download, 'download', 32 * 1024 * 1024, 128 * 1024 * 1024, []);
  upload.maxTotalBytes = integer(options.upload?.maxTotalBytes, upload.maxBytes * 2, 1, 256 * 1024 * 1024, 'upload.maxTotalBytes');
  upload.maxConcurrent = integer(options.upload?.maxConcurrent, 2, 1, 8, 'upload.maxConcurrent');
  upload.idleTimeoutMs = integer(options.upload?.idleTimeoutMs, 30000, 100, 300000, 'upload.idleTimeoutMs');
  // v0.150 共看：true / false，或宿主给的判定函数；环境变量 XY_SHARED_PAGE=1 打开。缺省关
  const sharedPage = options.sharedPage !== undefined ? options.sharedPage : (process.env.XY_SHARED_PAGE === '1' ? true : false);
  if (typeof sharedPage !== 'boolean' && typeof sharedPage !== 'function') throw new TypeError('sharedPage must be a boolean or a function');
  // v0.150 退出到直连的路径清单（数组或逗号分隔）：只要以单个 / 开头的路径，去掉结尾的 / 与通配符
  const exitPaths = normalizePathList(options.exitPaths !== undefined ? options.exitPaths : process.env.XY_EXIT_PATHS);
  // v0.152 登录态交接：退出到直连时把登录状态（这时会发给目标地址的 Cookie、源站的本地存储）交给访客自己的浏览器。
  // true / false，环境变量 XY_EXIT_HANDOFF=1 打开。缺省关——关着时只请访客去直连，登录状态不跟过去
  const exitHandoff = options.exitHandoff !== undefined ? options.exitHandoff : process.env.XY_EXIT_HANDOFF === '1';
  if (typeof exitHandoff !== 'boolean') throw new TypeError('exitHandoff must be a boolean');
  // v0.178 收 DOM 模式不与热页、共看同开：热页是已经引导好的文档，存储没法赶在页面脚本之前预置；共看是给访客看的
  if (collectorConfig && sessionWarmup > 0) throw new TypeError('collector cannot be combined with warm pages');
  if (collectorConfig && sharedPage !== false) throw new TypeError('collector cannot be combined with shared viewing');
  const config = {
    originUrl, defaultMode, presentation, logger,
    // v0.150 共看：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客订阅这一份的输出，谁操作谁再分出去自己开一份
    //（见 server.js 的共看一节）。true / false，或一个函数 ({ origin, url, path }) => 能不能共看。缺省关。
    // 退出到直连：服务端页面要去这些路径（登录后的业务页面）时不在镜像里打开，让访客自己的浏览器直接打开站点的这个地址——配合宿主按路径分流，
    // 登录前在隔离里、登录后走直连。缺省空
    // v0.152 登录态交接（exitHandoff）：打开时，登录在隔离浏览器里做完，离开时把登录状态交给访客自己的浏览器（见 lib/exit-handoff.js）。缺省关
    sharedPage,
    sharedPageMaxViewers: envInt('XY_SHARED_MAX_VIEWERS', 0, 0, 100000, options.sharedPageMaxViewers),
    sharedPageIdleMs: envInt('XY_SHARED_IDLE_MS', 30000, 0, 3600000, options.sharedPageIdleMs),
    sharedPrescroll: envInt('XY_SHARED_PRESCROLL', 1, 0, 1, options.sharedPrescroll) === 1,
    exitPaths,
    exitHandoff,
    allowedOrigins: allowedOrigins.map(value => httpUrl(value).origin),
    crossOriginFrameOrigins: crossOriginFrameOrigins.map(value => httpUrl(value).origin),
    requestOrigins: requestOrigins.map(value => httpUrl(value).origin),
    width: integer(options.width, 1280, 320, 2560, 'width'),
    height: integer(options.height, 800, 240, 1600, 'height'),
    maxSessions: integer(options.maxSessions, 3, 1, Number.MAX_SAFE_INTEGER, 'maxSessions'),
    sessionGraceMs: integer(options.sessionGraceMs, 60000, 0, 300000, 'sessionGraceMs'),
    obfuscate, launchOptions, canvasStream, canvasOpsBudget, glOpsBudget, glStream, browserPoolSize, browserPoolTenants, browserPoolHibernateMs, sessionIdleEvictMs, browserPoolStrict, sameSiteAllowed, sessionAuthToken, sessionRatePerMin, sessionGlobalRatePerMin, mirrorPublicOrigins, elbit, chromiumSandbox,
    sessionWarmup, sessionWarmupTtl, originAssetCacheMb, originAssetCacheTtl, imagePlaceholderBytes, fontAlign,
    maskInputTypes: new Set(maskInputTypes.map(t => t.toLowerCase())),
    redactAttributes: [...new Set(attributes.map(name => name.toLowerCase()))],
    getSessionIdentity: options.getSessionIdentity,
    resolveOrigin: options.resolveOrigin, requestOptions: options.requestOptions,
    sessionLaunchArgs: options.sessionLaunchArgs, browserPoolGroups: integer(options.browserPoolGroups, 8, 1, 256, 'browserPoolGroups'),
    onSessionFailure: options.onSessionFailure, sessionRequestOrigins: options.sessionRequestOrigins,
    visitorHost: options.visitorHost, // v0.152 登录态交接：访客进来的主机名；未配置时引擎取请求自己的 Host
    collector: collectorConfig, // v0.178 收 DOM 模式；未配置时为 undefined
    strictPages, assetSessions, assetStrictTypes,
    readMemory: options.readMemory,
    rendererReap, rendererTracker: options.rendererTracker, noPaint,
    upload, download,
    // v0.110 容量：断线保留时长（0=不限时，只由会话满额淘汰）；同时开着的页面上限；断线后多久
    // 释放页面只留登录态。宿主选项 > 环境变量 > 默认值；非法值回落默认
    // v0.172 没有单独配置时与 sessionGraceMs 一致（见下面 graceConfigured）：文档一直写的是 sessionGraceMs 管断线保留
    graceMs: envInt('XY_GRACE_MS', 0, 0, 7 * 24 * 3600 * 1000, options.graceMs),
    maxLivePages: envInt('XY_MAX_LIVE_PAGES', 40, 1, 100000, options.maxLivePages),
    retainPageMs: envInt('XY_RETAIN_PAGE_MS', 15000, 0, 3600 * 1000, options.retainPageMs),
    // 内存预算（MB）：页面名额放行前，容器内存用量 + 一页的预占（见 pageMemReserveMb）必须低于它；0 = 取容器内存上限的 80%
    memoryBudgetMb: envInt('XY_MEMORY_BUDGET_MB', 0, 0, 1048576, options.memoryBudgetMb),
    // v0.135：名额/内存不足时新会话的排队上限（毫秒）。缺省沿用 120000；线上满载时让访客干等两分钟才被告知“已满”
    // 并不合理，建议 30000 左右。宿主选项 > 环境变量 > 默认值
    pageQueueMaxMs: envInt('XY_PAGE_QUEUE_MAX_MS', 120000, 1000, 600000, options.pageQueueMaxMs),
    // v0.147：名额闸门给“装配中的页面”预占的内存（MB）。0 = 按模式取缺省（dom 模式不绘制时 160，其余 250，见 server.js）；
    // 给了值则各模式都用它——单个页面远大于 160MB 的重站点调高；设 250 即 v0.146 的放行节奏
    pageMemReserveMb: envInt('XY_PAGE_MEM_RESERVE_MB', 0, 0, 65536, options.pageMemReserveMb),
    // v0.149：内存不够、有在线会话在闸门里排队时，让“这么多毫秒没有任何输入”的在线页面里最久没输入的那个让位
    //（见 server.js 的 PAGE_IDLE_YIELD_MS）。0 = 不让位（排队到超时被回绝）。宿主选项 > 环境变量 > 默认值
    pageIdleYieldMs: envInt('XY_PAGE_IDLE_YIELD_MS', 0, 0, 3600000, options.pageIdleYieldMs),
  };
  const result = { ...config };
  // v0.110 容量覆盖文件最后生效（见文件头说明）
  const overrides = readCapacityOverrides(options.capacityFile);
  for (const [envName, key] of Object.entries(CAPACITY_FILE_KEYS)) {
    if (overrides[envName] === undefined) continue;
    const value = Number(overrides[envName]);
    if (!Number.isInteger(value) || value < 0) { console.error('[capacity] invalid value ignored: ' + envName + '=' + overrides[envName]); continue; }
    result[key] = value;
  }
  for (const [envName, key] of Object.entries(CAPACITY_FILE_SECS)) {
    if (overrides[envName] === undefined) continue;
    const value = Number(overrides[envName]);
    if (!Number.isInteger(value) || value < 0) { console.error('[capacity] invalid value ignored: ' + envName + '=' + overrides[envName]); continue; }
    result[key] = value * 1000;
  }
  if (overrides.MAX_SESSIONS !== undefined) result.maxSessions = Math.max(1, result.maxSessions | 0);
  if (overrides.XY_MAX_LIVE_PAGES !== undefined) result.maxLivePages = Math.max(1, result.maxLivePages | 0);
  // v0.172 断线保留时长跟着 sessionGraceMs，除非单独配置过（宿主选项 graceMs、环境变量 XY_GRACE_MS、容量覆盖文件里的 XY_GRACE_MS，三者任一且合法）。
  // v0.107 起会话表改看单独的 graceMs、缺省 0（不限时），sessionGraceMs 只原样告诉访客端：直接把 sessionGraceMs 交给引擎的宿主
  // 从此设了不生效——会话永不过期（访客端却被告知“宽限 N 毫秒”），断线访客的浏览器上下文一直不释放，过了宽限期也不会
  // 提示“重新开始”（引擎仓库的打包宿主用例：生命周期检查 25 秒内上下文没全关、过期后“重新开始”不出）。
  // 要不限时得明说：graceMs: 0 / XY_GRACE_MS=0
  const graceGiven = (v) => Number.isInteger(v) && v >= 0 && v <= 7 * 24 * 3600 * 1000;
  const graceEnv = process.env.XY_GRACE_MS;
  const graceConfigured = graceGiven(options.graceMs)
    || (graceEnv !== undefined && graceEnv !== '' && graceGiven(Number(graceEnv)))
    || (overrides.XY_GRACE_MS !== undefined && graceGiven(Number(overrides.XY_GRACE_MS)));
  if (!graceConfigured) result.graceMs = result.sessionGraceMs;
  // 容量摘要：由引擎在启动时写进日志（options 层不直接输出，保持纯函数风格）
  result.capacitySummary = 'sessions<=' + result.maxSessions + ' livePages<=' + result.maxLivePages + ' contexts/browser<=' + result.browserPoolTenants + ' browsers<=' + result.browserPoolSize + ' retainPageMs=' + result.retainPageMs + ' graceMs=' + result.graceMs + ' idleEvictMs=' + result.sessionIdleEvictMs + ' newSessions/min=' + result.sessionRatePerMin + '(per IP)/' + result.sessionGlobalRatePerMin + '(global)';
  return result;
}

// 整数型配置：宿主选项 > 环境变量 > 默认值；非法值回落默认
function envInt(name, fallback, min, max, option) {
  if (option !== undefined) { try { return integer(option, fallback, min, max, name); } catch (e) { return fallback; } }
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) { console.error('[capacity] invalid env ignored: ' + name + '=' + raw); return fallback; }
  return value;
}

module.exports = { normalizeOptions };
