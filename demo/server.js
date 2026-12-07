'use strict';

const http = require('node:http');
const path = require('node:path');
const { createStaticFiles } = require('../lib/static');
const { installRejectionGuard } = require('../lib/process-guard');

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

// v0.134：未设置/空 → undefined（库层缺省）；其余按数字解析（非法值由库层拒绝启动，与旧行为一致）
function rateFromEnv(raw) {
  return raw === undefined || raw === '' ? undefined : Number(raw);
}

async function startDemo(createMirror = require('..').createMirror) {
  const files = createStaticFiles();
  // v0.31 anim 基准用：/__delay/<ms> 可控延迟响应（拖住 networkidle0 静默判定，
  // 让「首帧等静默」与「首帧 DCL 起流」两种语义在本用例下红绿可判）
  const originStatic = files.staticHandler(path.join(__dirname, '..', 'protected'));
  const origin = http.createServer((req, res) => {
    let dm = null;
    try { dm = new URL(req.url, 'http://x').pathname.match(/^\/(__delay)\/(\d+)$/); } catch (e) {}
    if (dm) {
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end('ok'); }, Math.min(30000, Number(dm[2]) || 0));
      return;
    }
    originStatic(req, res);
  });
  const servers = [origin];
  let mirror;
  let closing;
  const close = () => closing ??= (async () => {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    await mirror?.close();
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
    files.clear();
  })();
  const stop = () => { close().catch(error => { console.error(error); process.exitCode = 1; }); };
  try {
    await listen(origin, Number(process.env.ORIGIN_PORT ?? 8077), '127.0.0.1');
    mirror = createMirror({
      originUrl: process.env.ORIGIN_URL || `http://127.0.0.1:${origin.address().port}/`,
      width: Number(process.env.VIEW_W ?? 1280),
      height: Number(process.env.VIEW_H ?? 800),
      maxSessions: Number(process.env.MAX_SESSIONS ?? 3),
      sessionGraceMs: Number(process.env.SESSION_GRACE_MS ?? 60000),
      allowedOrigins: (process.env.RBI_ALLOWED_ORIGINS || '').split(/[\s,]+/).map(v => v.trim()).filter(Boolean),
      crossOriginFrameOrigins: (process.env.XFRAME_ALLOWED_ORIGINS || '').split(/[\s,]+/).map(v => v.trim()).filter(Boolean),
      requestOrigins: (process.env.REQUEST_ALLOWED_ORIGINS || '').split(/[\s,]+/).map(v => v.trim()).filter(Boolean),
      // v0.135 同站放行（默认关——请求白名单是 WAF 红线）：ORIGIN_ALLOW_SAME_SITE=1 时放行 ① 入口主文档的服务端跳转链
      //（每一跳与源站同一注册域：匿名访客流程 / 裸域转 www / http 转 https）② 发往同站子域的子资源/接口
      sameSiteAllowed: process.env.ORIGIN_ALLOW_SAME_SITE === '1',
      // v0.136 页面关闭后收尾渲染进程（默认关）：RENDERER_REAP=1 时，页面关闭 1.5 秒后它的渲染进程还在就结束它。
      // 内存顶在预算线上时页面名额周转快 5~10 倍（不必等 Chromium 20~30 秒后才收走渲染进程）
      rendererReap: process.env.RENDERER_REAP === '1',
      defaultMode: process.env.DEFAULT_MODE || 'dom',
      presentation: process.env.PROD_PRESENTATION === '1' ? 'embedded' : 'demo',
      // v0.36.2：混淆改为显式开启（OBFUSCATE=1）。此前默认开——池缺省时自动降级
      // 掩盖了这一点；池子烘焙进镜像后默认翻转，所有断言中文明文的回归全红。
      // 库层默认仍为 true（宿主显式关）；运行面显式开是运维自觉的 WAF 姿态
      obfuscate: process.env.OBFUSCATE === '1',
      canvasStream: process.env.CANVAS_STREAM !== '0',
      glOpsBudget: process.env.XY_GL_OPS_BUDGET !== undefined ? Number(process.env.XY_GL_OPS_BUDGET) : 2000000,
      glStream: process.env.XY_GL_STREAM === '1',
      // v0.168 位图兜底缺省关，XY_ELBIT=1 开（此前写的是 XY_ELBIT=0 关、缺省开，而内核里实际恒关）
      elbit: process.env.XY_ELBIT === '1',
      chromiumSandbox: process.env.CHROMIUM_SANDBOX !== '0',
      // v0.38 租户制：并发会话共享常驻 Chromium（BrowserContext 隔离）——池默认
      // 按"会话数/租户上限"缩放（至少 2 保冗余；8 会话×4 租户 → 2 台，此前 4 台）
      browserPoolSize: process.env.BROWSER_POOL !== undefined ? Number(process.env.BROWSER_POOL) : Math.max(2, Math.ceil((Number(process.env.MAX_SESSIONS) || 3) / (Number(process.env.CHROME_TENANTS) || 4))),
      browserPoolTenants: process.env.CHROME_TENANTS !== undefined ? Number(process.env.CHROME_TENANTS) : 4,
      // v0.38.2 空闲休眠：CHROME_HIBERNATE_SECS 秒无租户的浏览器整台关闭（0=常驻）
      browserPoolHibernateMs: process.env.CHROME_HIBERNATE_SECS !== undefined ? Number(process.env.CHROME_HIBERNATE_SECS) * 1000 : 0,
      // v0.39 会话空闲逐出：SESSION_IDLE_EVICT_SECS 秒无输入的会话关页面（0=常驻）
      sessionIdleEvictMs: process.env.SESSION_IDLE_EVICT_SECS !== undefined ? Number(process.env.SESSION_IDLE_EVICT_SECS) * 1000 : 0,
      browserPoolStrict: process.env.POOL_STRICT === '1',
      // v0.40 审计加固：F1 鉴权令牌与限流 / F3 公共镜像源清单 / F7 调试门
      sessionAuthToken: process.env.SESSION_AUTH_TOKEN || '',
      // v0.134：限流缺省交给库层（v0.110 起为 600/3000）。此前这里写死 60/240，而入口随镜像烘焙、不随挂载的 lib
      // 更新——环境变量不设就把库层调高后的缺省整个盖掉，v0.110 的修复在容器里从未生效
      sessionRatePerMin: rateFromEnv(process.env.SESSION_RATE_PER_MIN),
      sessionGlobalRatePerMin: rateFromEnv(process.env.SESSION_GLOBAL_RATE_PER_MIN),
      mirrorPublicOrigins: (process.env.MIRROR_PUBLIC_ORIGINS || '').split(/[\s,]+/).map(v => v.trim()).filter(Boolean),
      // v0.32 镜像复用：热页与源站资产缓存（演示/生产默认开；0 关）
      sessionWarmup: process.env.SESSION_WARMUP !== undefined ? Number(process.env.SESSION_WARMUP) : 1,
      sessionWarmupTtl: Number(process.env.SESSION_WARMUP_TTL) || 90000,
      originAssetCacheMb: process.env.ORIGIN_ASSET_CACHE_MB !== undefined ? Number(process.env.ORIGIN_ASSET_CACHE_MB) : 32,
      originAssetCacheTtl: Number(process.env.ORIGIN_ASSET_CACHE_TTL) || 120000,
      sessionGraceMs: Number(process.env.SESSION_GRACE_MS) || 60000,
      maskInputTypes: (process.env.MASK_INPUT_TYPES || '').split(/[\s,]+/).map(v => v.trim()).filter(Boolean),
    });
    const server = http.createServer(mirror.handleRequest);
    servers.push(server);
    server.on('upgrade', mirror.handleUpgrade);
    await listen(server, Number(process.env.DEMO_PORT ?? 8088), '0.0.0.0');
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    console.log(`[origin] protected site on 127.0.0.1:${origin.address().port} (loopback only)`);
    console.log(`[demo  ] listening on 0.0.0.0:${server.address().port}`);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (require.main === module) {
  installRejectionGuard(console); // v0.142 常驻进程：未处理拒绝记日志、不退出
  startDemo().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { startDemo, rateFromEnv };
