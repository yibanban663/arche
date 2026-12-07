'use strict';
/**
 * 网关外壳的内核适配（dom-mirror 引擎 v0.137 起提供这些宿主接口）。
 *
 * 外层宿主（services/rbi-gateway 的 main.js：令牌校验、健康检查、容量与排空、源站守卫）不变，
 * 它按原内核的接口调用这里，这里把接口接到当前引擎上：
 *   createMirror(options) → { handleRequest, handleUpgrade, drain, capacity, warmStats, sessionStats,
 *                             frameIdleStats, refreshRoutes, revokeBindingPolicy, close,
 *                             revokeSession, revokeIdentity }
 *
 * 宿主交给内核、原样转给引擎的几样（都发生在令牌校验之后）：
 *   resolveOrigin          会话源站（proxy 注入的 x-rbi-origin；引擎不再按白名单挑，登记为动态源站）
 *   lookup                 服务端代取用的 dns.lookup（宿主的源站守卫：钉住的地址、拒绝集）
 *   requestOptions         回源端口与 TLS 校验（站点地址与实际源站分开时）
 *   sessionLaunchArgs      钉给本会话 Chromium 的源站地址（--host-resolver-rules）与证书公钥白名单；
 *                          引擎的实例池按这组参数分组——参数相同的会话才共用一台浏览器
 *   req.rbiRequestOrigins  宿主放行并钉过的外部来源（站点的 CDN 等），并入该会话的请求白名单
 *   onSessionFailure       建不起会话的站点：宿主让它的页面暂时回退
 *   x-rbi-host             访客进来的主机名（proxy 注入；交接的 Cookie 按它重定作用域，见下）
 *
 * 环境变量（都可不设；RBI_OURS_ 前缀的旧名字仍然认，引擎入库前的测试栈与已有配置不用改）：
 *   RBI_ENGINE_POOL=0            不用实例池，一个会话一台 Chromium（原内核的资源模型）；缺省用池
 *   RBI_ENGINE_HIBERNATE_SECS    没有会话的浏览器闲置多少秒后关闭（缺省 120）
 *   RBI_ENGINE_QUEUE_MS          页面名额或内存不足时，新会话最多排队多少毫秒再回绝（缺省 15000）
 *   RBI_ENGINE_RENDERER_REAP=0   页面关闭后不收尾它的渲染进程（缺省收尾）
 *   RBI_ENGINE_NO_PAINT=0        dom 模式照旧绘制（缺省不绘制）
 *   RBI_ENGINE_ELBIT=1           空且透明的盒子按区域截位图兜底（缺省关）：声明式 closed shadow 宿主的内容拿不到，只有这条路能看见；
 *                                代价是页面上的空盒子（占位条、骨架屏之类）也会被截成位图、变化时重截
 *   RBI_ENGINE_IDLE_YIELD_SECS   内存不够、有访客在排队时，让“这么久没有操作”的在线页面里最久没操作的那个让位（缺省 120；0 = 不让位）
 *   RBI_ENGINE_SHARED_PAGE=1     共看：同一个地址只看不点的访客共用服务端上的一份页面（缺省关；见下一条）
 *   RBI_ENGINE_SHARED_PAGE_ONLY  共看只开在这些地址上：逗号分隔，每项是“主机”或“主机/路径”（不设 = 所有没有查询串的地址）
 *   RBI_ENGINE_SHARED_MAX_VIEWERS / RBI_ENGINE_SHARED_IDLE_SECS / RBI_ENGINE_SHARED_PRESCROLL
 *                                每份共用页最多多少个访客（缺省不限）/ 最后一个访客走后页面留多少秒（缺省 30）/ 要不要让共用页自己走一遍触发懒加载（缺省要）
 *   RBI_ENGINE_EXIT_PATHS        页面要去这些路径（登录后的业务页面，如 /app）时不在镜像里打开，访客自己的浏览器直接打开站点的这个地址（缺省没有）
 *   RBI_ENGINE_EXIT_HANDOFF=1    退出到直连时把登录状态交给访客自己的浏览器：登录在隔离浏览器里做完，离开时把会话 Cookie 和本地存储带过去（缺省关）
 *   RBI_ENGINE_IMAGE_PLACEHOLDER_MB  大图占位（v0.156，缺省 16；0 = 关）：隔离浏览器取到的图解码后超过这个数（MB）的，换成同尺寸的空白 SVG——
 *                                隔离页面不绘制，可大图在带变换动画的图层里会被浏览器同步解码、堵住主线程，解码出来的位图还常驻内存；访客照常拿到真实图片
 *
 * 与原内核的差别（宿主侧的表现）：
 *   - 热页预热、CSS 直通、frame 空闲冻结、宿主自管的浏览器池（RBI_POOL）不启用；/metrics 里这些指标恒为 0
 *   - 进程里装了未处理拒绝的兜底（只记日志、不退出）：内核与宿主同进程，内核里一处漏接不该带走全部会话
 *   - 内存不够时让久没操作的在线页面让位（RBI_ENGINE_IDLE_YIELD_SECS）：会话上限可以高于内存里同时放得下的页面数
 */
const { createMirror: createEngine } = require('../server');
const { installRejectionGuard } = require('../lib/process-guard');
const { shareableUrl, prefixMatches } = require('../lib/shared-page'); // v0.150 共看只开在哪些地址上

const GROUP_CAP = 256;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 新名字优先；没设时认旧名字（RBI_OURS_*，入库前的叫法）。值不是范围内的整数一律按缺省
function envInt(name, fallback, min, max) {
  const legacy = process.env[name.replace(/^RBI_ENGINE_/, 'RBI_OURS_')];
  const raw = process.env[name] !== undefined && process.env[name] !== '' ? process.env[name] : legacy;
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}
// 站点确实到不了：解析不了、连不上、连上即断、网络不通。访客自己取消的导航（ERR_ABORTED）
// 和被请求策略拦下的（ERR_BLOCKED_BY_CLIENT）不算
const SITE_UNREACHABLE = /net::ERR_(?!ABORTED\b|BLOCKED_BY_CLIENT\b)[A-Z_]+|\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|TIMEDOUT)\b/;

function createMirror(options) {
  const logger = options.logger || console;
  // v0.142 内核跑在宿主进程里：未处理拒绝记日志、不让进程退出（见 lib/process-guard.js）。
  // 实测重页一次快照超时的未处理拒绝把宿主进程整个带崩，所有站点的会话一起掉
  installRejectionGuard(logger);
  const maxSessions = options.maxSessions;
  const pooled = envInt('RBI_ENGINE_POOL', 1, 0, 1) === 1;
  const hibernateSecs = envInt('RBI_ENGINE_HIBERNATE_SECS', 120, 0, 3600);
  const queueMs = envInt('RBI_ENGINE_QUEUE_MS', 15000, 1000, 600000);
  // v0.143 页面关闭后收尾它的渲染进程，缺省开（RBI_ENGINE_RENDERER_REAP=0 关）。Chromium 关掉页面后渲染进程滞留 20~30 秒、
  // 每个一百多 MiB，一批访客走了内存迟迟不回落；开着时建页面串行（同一拍到来的页面每个晚两三百毫秒起步）。
  // 测试机实测（4GiB / 4 核，公司 www）：10 个同时到内存峰值 2.6GiB（关着 3.3GiB），16 个同时到 3.2GiB（关着 3.9GiB，离上限
  // 只剩 135MiB）；访客走后内存 15 秒回到底（关着 30 秒以上）；首帧中位不变或更快，排队超时被回绝的次数更少
  const rendererReap = envInt('RBI_ENGINE_RENDERER_REAP', 1, 0, 1) === 1;
  // v0.144 dom 模式不绘制，缺省开（RBI_ENGINE_NO_PAINT=0 关）：访客的浏览器按同一份 DOM/CSS 自己渲染，服务端的绘制、
  // 光栅化、合成没人看。测试机实测单个页面空转（访客不动）0.29 核 → 0.01 核，CSS 动画页 0.16 → 0.02，canvas 逐帧页 0.55 → 0.04；
  // GPU 进程（占网关 CPU 的 29~39%）基本闲下来。服务端截图前临时恢复，frame 模式照旧绘制
  const noPaint = envInt('RBI_ENGINE_NO_PAINT', 1, 0, 1) === 1 ? 'opacity' : 'off';
  // v0.168 位图兜底缺省关（RBI_ENGINE_ELBIT=1 开）：文字、表格列、空盒子由镜像文档自己画，位图只留给 canvas 与 video。
  // 开了之后空且透明的盒子按区域截图。站点的组件用声明式 closed shadow DOM（<template shadowrootmode="closed">）时可以开
  const elbit = envInt('RBI_ENGINE_ELBIT', 0, 0, 1) === 1;
  // v0.149 内存不够时让久没操作的在线页面让位，缺省 120 秒（RBI_ENGINE_IDLE_YIELD_SECS=0 关）。内存里同时放得下的页面数是连接数的
  // 硬上限：测试机实测（4GiB / 4 核，公司 www）稳定约 30 页，之后再来的访客都是排队 15 秒被回绝。让位后连接与登录态保留，
  // 访客下次操作时透明复活、回到原来的位置（两三秒）；表单里填了内容的页面不让。会话上限因此可以高于同时放得下的页面数
  const idleYieldMs = envInt('RBI_ENGINE_IDLE_YIELD_SECS', 120, 0, 3600) * 1000;
  // v0.150 共看：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客都看这一份，谁操作谁再分出去自己开一份。
  // 缺省关（RBI_ENGINE_SHARED_PAGE=1 打开）；RBI_ENGINE_SHARED_PAGE_ONLY 限定在哪些地址上开（逗号分隔，每项是“主机”或“主机/路径”，
  // 不设 = 所有没有查询串的地址）。配合宿主按路径分流（rbi_paths 只放门户路径）：登录前在隔离里看，登录后走直连——
  // 共看的页面上要去登录等路径时，RBI_ENGINE_EXIT_PATHS 里的路径由访客自己的浏览器直接打开
  const sharedOn = envInt('RBI_ENGINE_SHARED_PAGE', 0, 0, 1) === 1;
  const sharedOnly = String(process.env.RBI_ENGINE_SHARED_PAGE_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 64);
  const sharedPage = !sharedOn ? false : (info) => shareableUrl(info.url) && (!sharedOnly.length || sharedOnly.some((p) => prefixMatches(info.url, p)));

  // 宿主给的源站：空值照原样交给引擎（引擎按“不允许”处理）
  const resolveOrigin = (req) => {
    const given = options.resolveOrigin(req);
    return given === undefined || given === null ? '' : String(given);
  };
  // 服务端代取：走宿主的源站守卫（钉住的地址、拒绝集、回源端口与 TLS 校验）；守卫不担保的地址不取
  const requestOptions = (url) => {
    let extra = {};
    if (typeof options.requestOptions === 'function') {
      try { extra = options.requestOptions(String(url)); } catch (e) { return null; }
      if (!extra || typeof extra !== 'object') return null;
    }
    return { ...(typeof options.lookup === 'function' ? { lookup: options.lookup } : {}), ...extra };
  };
  // 会话 Chromium 的启动参数：宿主钉的源站地址在前；http 源站再按安全源站对待（原内核同款——
  // 访客经 https 进来，页面脚本按 https 环境写的接口在服务端浏览器里照常可用）
  const sessionLaunchArgs = (req) => {
    const args = options.sessionLaunchArgs ? [...options.sessionLaunchArgs(req)] : [];
    let origin;
    try { origin = new URL(req.rbiOrigin); } catch (e) { return args; }
    if (origin.protocol === 'http:' && !/[,*]/.test(origin.hostname)) {
      args.push(`--unsafely-treat-insecure-origin-as-secure=${origin.origin}`);
    }
    return args;
  };
  const sessionRequestOrigins = (req) => (Array.isArray(req.rbiRequestOrigins) ? req.rbiRequestOrigins : []);
  // v0.152 登录态交接：访客进来的主机名。宿主的代理（proxy）把请求转给网关时把 Host 换成网关的内部地址，访客的主机名放在 X-RBI-Host 里
  //（proxy 自己注入：访客带来的同名头先被剥掉）——交接的 Cookie 按它重定作用域，域 Cookie 只种给访客正在说话的这台主机或它的上级域。
  // 没有这个头的（测试栈直接连网关）取请求自己的 Host
  const visitorHost = (req) => { const given = req.headers['x-rbi-host']; return typeof given === 'string' && given ? given : req.headers.host; };
  // 建不起会话：浏览器没起来，或首页因网络取不到——宿主让这个站点暂时回退。
  // 首页取到之后的失败（页面脚本、快照）只算这一个会话；访客自己走了的不通知（引擎已滤掉）
  const onSessionFailure = (origin, stage, error) => {
    if (typeof options.onSessionFailure !== 'function') return;
    const message = String((error && error.message) || '');
    if (stage === 'browser' || (stage === 'navigation' && SITE_UNREACHABLE.test(message))) options.onSessionFailure(origin);
  };
  // 宿主配置里写错的外部来源（REQUEST_ORIGINS 按逗号拆出来的）跳过，不让一行笔误拦住整个网关
  const requestOrigins = [];
  for (const item of options.requestOrigins || []) {
    try {
      const u = new URL(String(item));
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password) requestOrigins.push(u.origin);
    } catch (e) { logger.log('[engine] request origin ignored:', String(item).slice(0, 60)); }
  }

  const engine = createEngine({
    originUrl: 'http://rbi-gateway.invalid/', // 占位：宿主对每个请求都给源站，引擎自己的缺省源站用不上
    presentation: 'embedded',
    defaultMode: options.defaultMode === 'frame' ? 'frame' : 'dom',
    maxSessions,
    sessionGraceMs: options.sessionGraceMs,
    graceMs: options.sessionGraceMs, // 断线保留多久与宿主的会话宽限一致：保留中的会话占着名额，容量接口才报得准
    width: options.width, height: options.height,
    requestOrigins,
    chromiumSandbox: options.chromiumSandbox,
    logger,
    resolveOrigin, requestOptions, sessionLaunchArgs, sessionRequestOrigins, onSessionFailure,
    visitorHost, // v0.152 登录态交接：访客进来的主机名（X-RBI-Host）
    // 页面只给浏览器导航（其余请求按登录过期回 401 JSON）；/m 资产代理只对有会话的访客开放；代取的响应类型
    // 必须与资产扩展名一致——都与原内核一致
    strictPages: true, assetSessions: true, assetStrictTypes: true,
    // 资源模型：带宿主启动参数的会话按参数分组，一组一台浏览器（最多 maxSessions 组）；没有会话的浏览器闲置后关闭。
    // v0.143 每台浏览器的上下文数跟着会话上限走（至少 4、最多 64）：每个会话——包括页面已让出、只留登录态的——都占着一个
    // 上下文；写死 4 个时会话上限超过 2×4=16 就有会话在取池处干等、20 秒后超发新浏览器（每台约 250MB），40 个会话要 10 台。
    // 测试机实测每台 20 个上下文时 40 个会话 2 台就够。容量覆盖文件（CHROME_TENANTS / BROWSER_POOL）仍可压过这里
    browserPoolSize: pooled ? 2 : 0,
    browserPoolTenants: pooled ? Math.max(4, Math.min(64, Math.ceil(maxSessions / 2))) : 4,
    browserPoolHibernateMs: pooled ? hibernateSecs * 1000 : 0,
    browserPoolGroups: Math.max(2, Math.min(GROUP_CAP, maxSessions)),
    pageQueueMaxMs: queueMs,
    pageIdleYieldMs: idleYieldMs,
    sharedPage,
    sharedPageMaxViewers: envInt('RBI_ENGINE_SHARED_MAX_VIEWERS', 0, 0, 100000),
    sharedPageIdleMs: envInt('RBI_ENGINE_SHARED_IDLE_SECS', 30, 0, 3600) * 1000,
    sharedPrescroll: envInt('RBI_ENGINE_SHARED_PRESCROLL', 1, 0, 1) === 1,
    exitPaths: String(process.env.RBI_ENGINE_EXIT_PATHS || '').split(',').map((s) => s.trim()).filter(Boolean),
    exitHandoff: envInt('RBI_ENGINE_EXIT_HANDOFF', 0, 0, 1) === 1, // v0.152 登录态交接
    // v0.156 大图占位，缺省 16MB（RBI_ENGINE_IMAGE_PLACEHOLDER_MB=0 关）：隔离浏览器取到的图解码后超过这个数的，换成同尺寸的空白 SVG。
    // 隔离页面不绘制，像素没有人看；可图在带变换动画的图层里时浏览器照样会同步解码它——实测公司 www 点目录往下滚，隔离页面的主线程
    // 一次卡 106ms（其中解码 66ms），两张标志图解码后共 150 多 MB 常驻。访客照常拿到真实图片
    imagePlaceholderBytes: envInt('RBI_ENGINE_IMAGE_PLACEHOLDER_MB', 16, 0, 1024) * 1024 * 1024,
    elbit, // v0.168 缺省关
    rendererReap,
    noPaint,
  });

  // 排空：宿主收到停机通知时调用。此后不再接新会话，等现有会话自然结束（最长 timeoutMs）
  let draining = false;
  let drainPromise = null;
  function drain(timeoutMs) {
    if (drainPromise) return drainPromise;
    draining = true;
    drainPromise = (async () => {
      const deadline = Date.now() + timeoutMs;
      while (engine.stats().sessions > 0 && Date.now() < deadline) await sleep(250);
    })();
    return drainPromise;
  }

  return {
    handleRequest: engine.handleRequest,
    handleUpgrade(req, socket, head) {
      if (draining) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
      engine.handleUpgrade(req, socket, head);
    },
    drain,
    capacity: () => {
      const { sessions, limit, closed } = engine.stats();
      return { used: sessions, limit, draining: draining || closed };
    },
    // 没启用的功能：给宿主一份全零的读数，指标格式不变
    warmStats: () => ({ hits: 0, misses: 0, warm: 0, warming: 0, created: 0, failed: 0, reclaimed: 0, expired: 0 }),
    sessionStats: () => ({
      cleanupTimeouts: 0, entriesByReason: new Map(), capacityRejectionsByReason: new Map(),
      startupBuckets: new Map(), startupCount: 0, startupSeconds: 0, endsByReason: new Map(),
    }),
    frameIdleStats: () => ({ freezes: 0, frozen: 0, thaw: { buckets: new Map(), count: 0, seconds: 0 } }),
    refreshRoutes() {},
    revokeBindingPolicy() {},
    revokeSession: engine.revokeSession,
    revokeIdentity: engine.revokeIdentity,
    close: () => engine.close(),
  };
}

module.exports = { createMirror };
