'use strict';
// Arche 3.3 — Production True-Blink Rasterless Split-Browser Server
//   - Multi-Site Dynamic Routing (100% Xuying DynamicDefend contract: POST /rbi/admin/sites + X-RBI-* headers + 421 re-sync)
//   - 3 Isolation Modes:
//       * iframe-mux    : multi-tenant host reuse, 1 CDP session/host, per-frameId credStore isolation + auto-fallback
//       * shared-shard  : ~4.35 MB/hot app, 1,200 pure-hot in 8 GB, virtualized storage + empty-shard BrowserContext recycle
//       * strict-process: 1 OS-isolated BrowserContext per user
//   - Stateless Redis RESP2 Cold-Dehydration Bus (SPLIT_REDIS_URL) for horizontal multi-node WAF clustering
//   - Xuying 3-Tier Risk Routing: L0 Static Clean Snapshot (+ /rbi-lazy.js on-demand upgrade) / L1 True-Blink / L2 AI-Shield
//   - Linux KSM v3 auto-merge preload (libarche_ksm.so) + V8 --lite-mode --optimize-for-size
//   - Zero origin JS served to visitor (403 on scripts, strict MIME allowlist on /rbi/m/ & /rbi/x/ CDN assets)

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
let puppeteer;
let usingPuppeteerCore = false;
try {
  puppeteer = require('puppeteer');
} catch (e) {
  puppeteer = require('puppeteer-core');
  usingPuppeteerCore = true;
}

const { TrueBlinkSession, sharedImageStubCache, sharedStaticCache } = require('./lib/blink-session');
const { IframeMuxHost, IframeMuxSession, muxIncompatibleOrigins } = require('./lib/iframe-mux');
const { createSiteRegistry } = require('./lib/site-registry');
const { createStateStore } = require('./lib/state-store');
const { createDosGuard } = require('./lib/dos-guard');
const { SAFE_ASSET_EXT } = require('./lib/protocol');
const { createPhantomEngine } = require('./lib/phantom');
const { createAuthWsRelay } = require('./lib/ws-relay');
const {
  sharedHttpAgent,
  sharedHttpsAgent,
  MAX_UPSTREAM_BODY_BYTES,
  MAX_ASSET_DECOMPRESSED_BYTES,
  isBlockedExternalHost,
  safeExternalLookup,
  decompressBounded,
  isSafeSvgContent,
  signExternalAssetUrl,
  verifySignedExternalAssetToken,
  signExternalAssetUrlsInText,
  lruSet,
  isCacheableStaticResponse,
} = require('./lib/net-guard');
const authWsRelay = createAuthWsRelay();

function readSecretEnv(name) {
  const filePath = String(process.env[name + '_FILE'] || '').trim();
  if (filePath) {
    try { return fs.readFileSync(filePath, 'utf8').trim(); } catch (e) {}
  }
  return String(process.env[name] || '').trim();
}

const STRICT_MULTI_SITE = process.env.SPLIT_MULTI_SITE_STRICT === '1';
const TRUST_PROXY_HEADERS = process.env.SPLIT_TRUST_PROXY_HEADERS !== '0';
const INTERNAL_PROXY_SECRET = readSecretEnv('SPLIT_INTERNAL_PROXY_SECRET');
const DEFAULT_ORIGIN = String(process.env.SPLIT_ORIGIN || (STRICT_MULTI_SITE ? '' : 'http://10.1.1.192')).replace(/\/+$/, '');
const PORT = Number(process.env.SPLIT_PORT || 18210);
const BIND = process.env.SPLIT_BIND || '0.0.0.0';
const ADMIN_SECRET = readSecretEnv('SPLIT_ADMIN_SECRET') || readSecretEnv('DD_RBI_ARCH_ADMIN_SECRET');
const ASSET_PREFIX = String(process.env.SPLIT_ASSET_PREFIX || '/rbi').replace(/\/+$/, '');
const REDIS_URL = String(process.env.SPLIT_REDIS_URL || '').trim();
const REDIS_TTL_SEC = Number(process.env.SPLIT_REDIS_TTL_SEC || 7200);
const L0_LAZY_PUBLIC = process.env.SPLIT_L0_LAZY_PUBLIC === '1';
const L0_MAX_CONCURRENT = Math.max(1, Math.min(16, Number(process.env.SPLIT_L0_MAX_CONCURRENT || 4)));
const L0_MAX_QUEUE = Math.max(4, Math.min(64, Number(process.env.SPLIT_L0_MAX_QUEUE || 16)));
const CLIENT_OFFLOAD = process.env.SPLIT_CLIENT_OFFLOAD === '1';
const PHANTOM_ON = process.env.SPLIT_PHANTOM_DOM !== '0';
const PHANTOM_AI_SHIELD = process.env.SPLIT_PHANTOM_AI_SHIELD !== '0';
const WAF_RISK_SHIELD_THRESHOLD = Number(process.env.SPLIT_WAF_RISK_THRESHOLD || 50);
const WAF_ALERT_WEBHOOK = String(process.env.SPLIT_WAF_ALERT_WEBHOOK || '');
const STATIC_SNAPSHOT_TTL_MS = Number(process.env.SPLIT_STATIC_TTL_MS || 60000);
const PHANTOM_SECRET = readSecretEnv('SPLIT_SECRET') || crypto.randomBytes(24).toString('hex');
const WARM_FREEZE_MS = Number(process.env.SPLIT_WARM_FREEZE_MS || (CLIENT_OFFLOAD ? 25000 : 45000));
const COLD_HIBERNATE_MS = Number(process.env.SPLIT_COLD_HIBERNATE_MS || (CLIENT_OFFLOAD ? 60000 : 300000));
const BG_WARM_MS = Number(process.env.SPLIT_BG_WARM_MS || 3000);
const BG_COLD_MS = Number(process.env.SPLIT_BG_COLD_MS || 15000);
const PRESSURE_WARM_MS = Number(process.env.SPLIT_PRESSURE_WARM_MS || 15000);
const PRESSURE_COLD_MS = Number(process.env.SPLIT_PRESSURE_COLD_MS || (CLIENT_OFFLOAD ? 25000 : 90000));
const MAX_COLD_PER_SWEEP = Math.max(1, Number(process.env.SPLIT_MAX_COLD_PER_SWEEP || 16));
const IDLE_MUX_HOST_MS = Number(process.env.SPLIT_IDLE_MUX_HOST_MS || 60000);
const PRESSURE_IDLE_MUX_HOST_MS = Number(process.env.SPLIT_PRESSURE_IDLE_MUX_HOST_MS || 15000);
function detectContainerMemoryMB() {
  if (process.platform !== 'linux') return 0;
  const readBytes = (p) => {
    try {
      const s = fs.readFileSync(p, 'utf8').trim();
      if (!s || s === 'max') return 0;
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0 || n > 1e14) return 0; // ignore unlimited sentinel (~9e18)
      return n;
    } catch (e) { return 0; }
  };
  const bytes = readBytes('/sys/fs/cgroup/memory.max') || readBytes('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  return bytes > 0 ? Math.round(bytes / 1048576) : 0;
}

const CONTAINER_MEM_MB = detectContainerMemoryMB();
const MEM_BUDGET_MB = (() => {
  if (process.env.SPLIT_MEM_BUDGET_MB !== undefined && String(process.env.SPLIT_MEM_BUDGET_MB).trim() !== '') {
    return Number(process.env.SPLIT_MEM_BUDGET_MB);
  }
  return CONTAINER_MEM_MB > 0 ? Math.max(1024, Math.round(CONTAINER_MEM_MB * 0.78)) : 3200;
})();
const RAW_ISOLATION_MODE = String(process.env.SPLIT_ISOLATION_MODE || 'hybrid').trim().toLowerCase();
const ISOLATION_MODE = RAW_ISOLATION_MODE === 'strict' ? 'strict-process' : RAW_ISOLATION_MODE; // 'hybrid' | 'iframe-mux' | 'shared-shard' | 'strict-process'
const AUTH_ISOLATION_MODE = String(process.env.SPLIT_AUTH_ISOLATION || 'shared-shard').trim().toLowerCase(); // 'shared-shard' | 'strict-process'
const STATE_ALLOW_PLAINTEXT = process.env.SPLIT_STATE_ALLOW_PLAINTEXT === '1';
const ASSET_STRICT_SIGN = process.env.SPLIT_ASSET_STRICT_SIGN !== '0';
const STEALTH_MODE = process.env.SPLIT_STEALTH_MODE === '1';
const WS_MAX_PAYLOAD_BYTES = Math.max(32768, Number(process.env.SPLIT_WS_MAX_PAYLOAD || 256 * 1024));
const WS_MSG_BURST = Math.max(30, Number(process.env.SPLIT_WS_MSG_BURST || 240));
const WS_MSG_PER_SEC = Math.max(20, Number(process.env.SPLIT_WS_MSG_PER_SEC || 150));
const BROWSER_POOL_SIZE = Math.max(1, Math.min(12, Number(process.env.SPLIT_BROWSER_POOL || 4)));
const SHARDS_PER_BROWSER = Math.max(1, Math.min(8, Number(process.env.SPLIT_SHARDS_PER_BROWSER || 4)));
const MUX_MAX_SLOTS = Math.max(10, Math.min(200, Number(process.env.SPLIT_MUX_MAX_SLOTS || 100)));
const MUX_HOSTS_PER_BROWSER = Math.max(1, Math.min(8, Number(process.env.SPLIT_MUX_HOSTS_PER_BROWSER || 4)));
const MAX_HOT_PER_USER = Number(process.env.SPLIT_MAX_HOT_PER_USER || 3);
const MAX_ACTIVE_SESSIONS = Number(process.env.SPLIT_MAX_ACTIVE || 2500);
const WS_STRICT_AUTH = process.env.SPLIT_WS_STRICT_AUTH !== '0';
const WAKE_BURST_SID = Number(process.env.SPLIT_WAKE_BURST_SID || 4);
const WAKE_PER_MIN_SID = Number(process.env.SPLIT_WAKE_PER_MIN_SID || 6);
const WAKE_BURST_IP = Number(process.env.SPLIT_WAKE_BURST_IP || 16);
const WAKE_PER_MIN_IP = Number(process.env.SPLIT_WAKE_PER_MIN_IP || 30);
const AUTH_POOL_RESERVE_RATIO = Number(process.env.SPLIT_AUTH_POOL_RESERVE || 0.80);
const MAX_ANON_HOT_PER_IP = Number(process.env.SPLIT_MAX_ANON_HOT_PER_IP || 8);
const COOKIE_SECRET = readSecretEnv('SPLIT_COOKIE_SECRET') || ADMIN_SECRET || PHANTOM_SECRET;
const COOKIE_NAME = (() => {
  const custom = String(process.env.SPLIT_COOKIE_NAME || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (custom) return custom;
  if (STEALTH_MODE) {
    return '_s' + crypto.createHmac('sha256', COOKIE_SECRET).update('arche-stealth-cookie-v1').digest('hex').slice(0, 10);
  }
  return 'split_sid';
})();
const STATE_ENC_SECRET = readSecretEnv('SPLIT_STATE_ENC_SECRET') || readSecretEnv('SPLIT_COOKIE_SECRET') || ADMIN_SECRET || '';
const SECRETS_SEPARATED = Boolean(
  ADMIN_SECRET && COOKIE_SECRET && STATE_ENC_SECRET &&
  ADMIN_SECRET !== COOKIE_SECRET &&
  ADMIN_SECRET !== STATE_ENC_SECRET &&
  COOKIE_SECRET !== STATE_ENC_SECRET
);
const SECRETS_STRONG = Boolean(
  SECRETS_SEPARATED &&
  ADMIN_SECRET.length >= 32 &&
  COOKIE_SECRET.length >= 32 &&
  STATE_ENC_SECRET.length >= 32
);
const DROP_WS_ON_COLD = process.env.SPLIT_DROP_WS_ON_COLD !== '0';
const USE_BEGIN_FRAME_CONTROL = process.env.SPLIT_BEGIN_FRAME !== '0';
const USE_V8_LITE_MODE = process.env.SPLIT_V8_LITE !== '0';
const CHROME_NO_SANDBOX = process.env.SPLIT_CHROME_NO_SANDBOX === '1';
const KSM_PRELOAD_PATH = process.env.SPLIT_KSM_PRELOAD || '';
const DOWNLOAD_POLICY = String(process.env.SPLIT_DOWNLOAD_POLICY || 'allow').trim().toLowerCase(); // 'allow' | 'block'
const CHROME_EXECUTABLE_PATH = (() => {
  if (process.env.SPLIT_CHROME_EXECUTABLE_PATH) return process.env.SPLIT_CHROME_EXECUTABLE_PATH;
  if (!usingPuppeteerCore) return '';
  const candidates = process.platform === 'win32'
    ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ]
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return '';
})();

const siteRegistry = createSiteRegistry({
  defaultOrigin: DEFAULT_ORIGIN,
  trustProxyHeaders: TRUST_PROXY_HEADERS,
  strictMultiSite: STRICT_MULTI_SITE,
  authValidator: INTERNAL_PROXY_SECRET ? hasValidInternalProxyAuth : null,
});
const stateStore = createStateStore({
  redisUrl: REDIS_URL,
  ttlSec: REDIS_TTL_SEC,
  encSecret: STATE_ENC_SECRET,
  strictEncrypted: !STATE_ALLOW_PLAINTEXT,
});
const dosGuard = createDosGuard({
  secret: COOKIE_SECRET,
  cookieName: COOKIE_NAME,
  trustProxyHeaders: TRUST_PROXY_HEADERS,
  wsStrictAuth: WS_STRICT_AUTH,
  wakeBurstSid: WAKE_BURST_SID,
  wakePerMinSid: WAKE_PER_MIN_SID,
  wakeBurstIp: WAKE_BURST_IP,
  wakePerMinIp: WAKE_PER_MIN_IP,
  authPoolReserveRatio: AUTH_POOL_RESERVE_RATIO,
  maxAnonHotPerIp: MAX_ANON_HOT_PER_IP,
});
const phantomEngine = createPhantomEngine(PHANTOM_SECRET);
const CLIENT_JS = fs.readFileSync(path.join(__dirname, 'public', 'split-client.js'));
const LAZY_JS = fs.readFileSync(path.join(__dirname, 'public', 'l0-lazy.js'));

const sessionByKey = new Map(); // `${siteId}:${sid}` -> latest active session
const sessionByTabId = new Map(); // tabId -> exact tab session (prevents multi-tab upload misrouting!)
const activeSessions = new Set();
const pendingDownloads = new Map();
const inFlightUploads = new Set(); // sid -> prevents concurrent 20MB upload RAM amplification!
const assetCache = new Map();
const staticSnapshotCache = new Map(); // `${siteId}:${pathOnly}` -> { html, at }
const staticSnapshotInflight = new Map(); // `${siteId}:${pathOnly}` -> Promise<string> (single-flight coalescing!)
let l0ActiveRenders = 0;
const l0WaitQueue = [];
const securityAlerts = []; // ring buffer (last 200 WAF/Xuying alerts)
const serverStats = {
  jsBlocked: 0, assetsServed: 0, totalConnections: 0, uploadsTotal: 0, pressureMode: false,
  aiTrapsTriggered: 0, staticSnapshotsServed: 0, shieldEscalations: 0,
  muxSessionsStarted: 0, muxFallbacks: 0, muxHostsIdleReclaimed: 0, sitesMisdirected421: 0,
  sameUserAffinityHits: 0, draftsPreserved: 0, draftsRestored: 0, authPromotions: 0,
  unsignedAssetsBlocked: 0, unsafeSvgBlocked: 0, l0QueueRejected: 0,
};

function isLoopbackReq(req) {
  const remote = String((req && req.socket && req.socket.remoteAddress) || '');
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function hasProxyForwardHeaders(req) {
  const h = req && req.headers;
  if (!h) return false;
  return Boolean(
    h['x-forwarded-for'] || h['x-real-ip'] ||
    h['x-rbi-client-ip'] || h['x-rbi-host'] || h['x-rbi-site'] ||
    h['x-rbi-origin'] || h['x-rbi-upstream'] || h['x-rbi-server-name'] ||
    h['x-rbi-risk-level'] || h['x-waf-action']
  );
}

function checkAdminSecret(req) {
  if (hasProxyForwardHeaders(req)) return false;
  if (!ADMIN_SECRET) return isLoopbackReq(req);
  const provided = String((req && req.headers && req.headers['x-admin-secret']) || '').trim();
  const a = Buffer.from(ADMIN_SECRET, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Protect internal telemetry/stats/alerts/policy/metrics from public exposure via reverse proxy:
// Allow if valid X-Admin-Secret is presented, OR direct loopback access with zero proxy-forwarded headers.
function checkInternalAccess(req) {
  const provided = String((req && req.headers && req.headers['x-admin-secret']) || '').trim();
  if (ADMIN_SECRET && provided) {
    const a = Buffer.from(ADMIN_SECRET, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    return false;
  }
  if (hasProxyForwardHeaders(req)) return false;
  return isLoopbackReq(req);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) { req.destroy(); return reject(new Error('body too large')); }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function hasValidInternalProxyAuth(req) {
  if (!INTERNAL_PROXY_SECRET) return false;
  const provided = String((req && req.headers && req.headers['x-rbi-proxy-auth']) || '').trim();
  if (!provided) return false;
  const a = Buffer.from(INTERNAL_PROXY_SECRET, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function canTrustProxyHeaders(req) {
  if (!TRUST_PROXY_HEADERS) return false;
  if (INTERNAL_PROXY_SECRET) return hasValidInternalProxyAuth(req);
  return true;
}

function normalizeHostPort(rawHost, protoHint) {
  let h = String(rawHost || '').trim().toLowerCase();
  if (!h) return '';
  if (h.endsWith(':80') && protoHint !== 'https:') h = h.slice(0, -3);
  else if (h.endsWith(':443') && protoHint === 'https:') h = h.slice(0, -4);
  return h;
}

// Strict Same-Origin verifier for WebSocket upgrades & POST /rbi/upload (eliminates CSWSH & CSRF!)
function isSameSiteOrigin(req, requireOriginHeader = false) {
  const originHdr = String((req && req.headers && req.headers.origin) || '').trim();
  if (!originHdr) return !requireOriginHeader;
  if (originHdr.toLowerCase() === 'null') return false;
  let ou;
  try { ou = new URL(originHdr); } catch (e) { return false; }
  if (ou.protocol !== 'http:' && ou.protocol !== 'https:') return false;
  const trustHdrs = canTrustProxyHeaders(req);
  const rawHost = String((trustHdrs && req.headers['x-rbi-host']) || (req && req.headers && req.headers.host) || '').trim();
  if (!rawHost) return false;
  return normalizeHostPort(ou.host, ou.protocol) === normalizeHostPort(rawHost, ou.protocol);
}

// SECURITY INVARIANT: NEVER read WAF action or risk score from untrusted client URL query strings (?act=/?risk=)!
// Only trusted internal proxy headers (or cryptographically signed ws_ticket on WS upgrade) may supply WAF decisions.
function parseWafDecision(req) {
  if (!canTrustProxyHeaders(req)) return { wafAction: '', wafRiskScore: 0 };
  const act = String((req && req.headers && req.headers['x-waf-action']) || '').trim().toLowerCase();
  let risk = Number((req && req.headers && req.headers['x-waf-risk-score']) || 0) || 0;
  const lvlRaw = String((req && req.headers && req.headers['x-rbi-risk-level']) || '').trim().toLowerCase();
  if (lvlRaw) {
    let lvlScore = 0;
    if (/^[1-5]$/.test(lvlRaw)) lvlScore = Number(lvlRaw) * 20;
    else if (lvlRaw === 'low') lvlScore = 20;
    else if (lvlRaw === 'medium' || lvlRaw === 'med') lvlScore = 50;
    else if (lvlRaw === 'high') lvlScore = 80;
    else if (lvlRaw === 'critical' || lvlRaw === 'severe') lvlScore = 100;
    if (lvlScore > risk) risk = lvlScore;
  }
  return { wafAction: act, wafRiskScore: risk };
}

function recordSecurityAlert(alert) {
  const entry = Object.assign({ at: new Date().toISOString() }, alert);
  securityAlerts.push(entry);
  if (securityAlerts.length > 200) securityAlerts.shift();
  if (entry.type === 'ai_honeypot_triggered') serverStats.aiTrapsTriggered++;
  if (WAF_ALERT_WEBHOOK) {
    try {
      const wu = new URL(WAF_ALERT_WEBHOOK);
      const body = Buffer.from(JSON.stringify(entry), 'utf8');
      const mod = wu.protocol === 'https:' ? https : http;
      const r = mod.request({ hostname: wu.hostname, port: wu.port || (wu.protocol === 'https:' ? 443 : 80), method: 'POST', path: wu.pathname + wu.search, headers: { 'content-type': 'application/json', 'content-length': body.length } });
      r.setTimeout(5000, () => r.destroy());
      r.on('error', () => {});
      r.end(body);
    } catch (e) {}
  }
}

// Bounded Concurrency Semaphore for L0 Static Snapshot rendering (prevents Chromium exhaustion DoS!)
function acquireL0RenderSlot() {
  if (l0ActiveRenders < L0_MAX_CONCURRENT) {
    l0ActiveRenders++;
    return Promise.resolve(true);
  }
  if (l0WaitQueue.length >= L0_MAX_QUEUE) {
    serverStats.l0QueueRejected++;
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      const idx = l0WaitQueue.indexOf(entry);
      if (idx >= 0) l0WaitQueue.splice(idx, 1);
      serverStats.l0QueueRejected++;
      resolve(false);
    }, 8000);
    l0WaitQueue.push(entry);
  });
}

function releaseL0RenderSlot() {
  if (l0WaitQueue.length > 0) {
    const next = l0WaitQueue.shift();
    if (next.timer) clearTimeout(next.timer);
    next.resolve(true);
    return;
  }
  l0ActiveRenders = Math.max(0, l0ActiveRenders - 1);
}

// L0 Zero-WS / Zero-Renderer Static Clean Snapshot Generator (with optional /rbi-lazy.js on-demand upgrade!)
async function buildStaticCleanSnapshot(site, targetPath, sid, withLazyUpgrade = true, wsTicket = '', clientIp = 'unknown') {
  const rawPath = (typeof targetPath === 'string' && targetPath.startsWith('/') && !targetPath.startsWith('//')) ? targetPath : '/';
  // SECURITY INVARIANT: Strip arbitrary query strings from L0 cache key & navigation target
  // to structurally eliminate ?cb=1..N unauthenticated cache-busting Chromium OOM DoS!
  const qIdx = rawPath.indexOf('?');
  const cleanPath = (qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath) || '/';
  const cacheKey = `${site.id}:${cleanPath}`;
  const cached = staticSnapshotCache.get(cacheKey);
  let baseHtml = '';
  if (cached && (Date.now() - cached.at) < STATIC_SNAPSHOT_TTL_MS) {
    baseHtml = cached.html;
  } else {
    let inflight = staticSnapshotInflight.get(cacheKey);
    if (!inflight) {
      const ipGate = dosGuard.consumeL0Miss(clientIp);
      if (!ipGate.ok) {
        const err = new Error('L0 snapshot rate limit exceeded');
        err.statusCode = 429;
        err.retryAfterSec = ipGate.retryAfterSec || 5;
        throw err;
      }
      const acquired = await acquireL0RenderSlot();
      if (!acquired) {
        const err = new Error('L0 snapshot renderer saturated');
        err.statusCode = 503;
        err.retryAfterSec = 2;
        throw err;
      }
      inflight = (async () => {
        const slot = pickBrowserSlot();
        if (!slot) throw new Error('no browser pool ready');
        const ctx = await slot.browser.createBrowserContext();
        try {
          const page = await ctx.newPage();
          await page.setViewport({ width: 1280, height: 800 });
          await page.setRequestInterception(true);
          page.on('request', (rq) => {
            const rt = rq.resourceType();
            if (rt === 'image' || rt === 'font' || rt === 'media') return rq.abort().catch(() => {});
            try {
              const ru = new URL(rq.url());
              if (ru.protocol !== 'http:' && ru.protocol !== 'https:') return rq.abort('blockedbyclient').catch(() => {});
              if (ru.origin !== site.originUrl.origin && isBlockedExternalHost(ru.hostname)) {
                return rq.abort('blockedbyclient').catch(() => {});
              }
            } catch (e) {
              return rq.abort('blockedbyclient').catch(() => {});
            }
            rq.continue().catch(() => {});
          });
          const navBase = site.upstreamHost
            ? `${site.originUrl.protocol}//${site.upstreamHost}${site.upstreamPort ? ':' + site.upstreamPort : ''}`
            : site.origin;
          if (site.upstreamHost) {
            await page.setExtraHTTPHeaders({ host: site.originUrl.host }).catch(() => {});
          }
          await page.goto(navBase + cleanPath, { waitUntil: 'domcontentloaded', timeout: 20000 });
          // Wait for React/Vue SPA hydration instead of blind short sleep so L0 snapshot is never an empty root!
          await page.waitForFunction(() => {
            const b = document.body;
            if (!b) return false;
            return (b.innerText || '').trim().length >= 8 || b.querySelectorAll('input,button,a[href],form,table').length >= 2;
          }, { timeout: 2500 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 180));
          const rendered = await page.evaluate((originStr, assetPrefix) => {
            const o = new URL(originStr);
            const mPfx = (assetPrefix || '/rbi') + '/m';
            const xPfx = (assetPrefix || '/rbi') + '/x/';
            const toB64 = (s) => { try { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); } catch (e) { return ''; } };
            const rwUrl = (raw) => {
              const p = String(raw || '').trim();
              if (!p || p.startsWith('/m/') || p.startsWith('/x/') || p.startsWith(mPfx + '/') || p.startsWith(xPfx) || /^(?:data:|blob:|#|mailto:|tel:)/i.test(p)) return p;
              try {
                const u = new URL(p, location.href);
                if (u.origin === o.origin) return mPfx + u.pathname + u.search;
                if (u.protocol === 'http:' || u.protocol === 'https:') return xPfx + toB64(u.href);
              } catch (e) {}
              return p;
            };
            document.querySelectorAll('script,noscript,iframe,frame,object,embed,link[rel="modulepreload"],link[rel="manifest"]').forEach((el) => el.remove());
            document.querySelectorAll('*').forEach((el) => {
              for (const a of Array.from(el.attributes)) {
                const k = a.name.toLowerCase();
                if (k.startsWith('on') || ((k === 'href' || k === 'src' || k === 'action') && /^\s*(?:javascript|vbscript):/i.test(a.value))) {
                  el.removeAttribute(a.name);
                  continue;
                }
                if (k === 'src' || k === 'poster') el.setAttribute(a.name, rwUrl(a.value));
                else if (k === 'srcset') el.setAttribute(a.name, a.value.split(',').map((pt) => { const t = pt.trim(); const sp = t.search(/\s/); return sp < 0 ? rwUrl(t) : rwUrl(t.slice(0, sp)) + t.slice(sp); }).join(', '));
                else if (k === 'href' && el.tagName === 'LINK') el.setAttribute(a.name, rwUrl(a.value));
                else if (k === 'href' && el.tagName === 'A') {
                  try {
                    const au = new URL(a.value, location.href);
                    if (au.origin === o.origin) el.setAttribute('href', au.pathname + au.search + au.hash);
                  } catch (e) {}
                }
              }
            });
            return '<!doctype html>' + document.documentElement.outerHTML;
          }, site.origin, ASSET_PREFIX);
          const signedHtml = signExternalAssetUrlsInText(rendered, ASSET_PREFIX, COOKIE_SECRET);
          if (staticSnapshotCache.size >= 100) staticSnapshotCache.delete(staticSnapshotCache.keys().next().value);
          staticSnapshotCache.set(cacheKey, { html: signedHtml, at: Date.now() });
          return signedHtml;
        } finally {
          await ctx.close().catch(() => {});
          releaseL0RenderSlot();
        }
      })().finally(() => {
        staticSnapshotInflight.delete(cacheKey);
      });
      staticSnapshotInflight.set(cacheKey, inflight);
    }
    baseHtml = await inflight;
  }
  // Apply per-session PhantomDOM PUA digit encryption onto the cached clean static HTML (0 Blink cost!)
  let outHtml = baseHtml;
  let injectTags = '';
  if (PHANTOM_ON && sid) {
    const c = phantomEngine.getSessionCipher(sid);
    injectTags += `<style data-split-shell="1" data-xuying-l0="1">@font-face{font-family:'${c.family}';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}@font-face{font-family:'XyPh';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}body{font-family:'${c.family}','XyPh',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}</style>`;
    outHtml = phantomEngine.encodeTextNodes(outHtml, c.perm);
  }
  if (wsTicket) {
    const tkName = STEALTH_MODE ? 'x-tk' : 'arche-ws-ticket';
    injectTags += `<meta name="${tkName}" content="${String(wsTicket).replace(/[^a-zA-Z0-9._-]/g, '')}" data-split-shell="1">`;
  }
  if (withLazyUpgrade) {
    injectTags += '<script src="/rbi-lazy.js" defer data-split-shell="1"></script>';
  }
  if (injectTags) {
    outHtml = outHtml.includes('</head>') ? outHtml.replace('</head>', injectTags + '</head>') : (injectTags + outHtml);
  }
  serverStats.staticSnapshotsServed++;
  return Buffer.from(outHtml, 'utf8');
}

const pool = []; // Array<{ idx, browser, active, shards, muxHosts: Map<origin, IframeMuxHost[]> }>

function getChromePssStats() {
  if (process.platform !== 'linux') return { pssMB: 0, renderers: 0, ksmSavedMB: 0 };
  let kb = 0, renderers = 0, ksmSavedMB = 0;
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (!cmd.includes('chrom')) continue;
        if (cmd.includes('--type=renderer')) renderers++;
        const sm = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
        const m = /^Pss:\s+(\d+)\s+kB/m.exec(sm);
        if (m) kb += Number(m[1]);
      } catch (e) {}
    }
    if (fs.existsSync('/sys/kernel/mm/ksm/pages_sharing')) {
      const sh = Number(fs.readFileSync('/sys/kernel/mm/ksm/pages_sharing', 'utf8').trim()) || 0;
      ksmSavedMB = +((sh * 4) / 1024).toFixed(1);
    }
  } catch (e) {}
  return { pssMB: +(kb / 1024).toFixed(1), renderers, ksmSavedMB };
}

async function launchRasterlessBrowser(idx) {
  const isShared = ISOLATION_MODE === 'shared-shard' || ISOLATION_MODE === 'iframe-mux' || ISOLATION_MODE === 'hybrid';
  const jsFlags = USE_V8_LITE_MODE
    ? `--lite-mode --optimize-for-size --max-old-space-size=${isShared ? 512 : 64} --single-threaded-gc`
    : `--optimize-for-size --max-old-space-size=${isShared ? 512 : 128}`;
  const args = [
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-gpu-compositing',
    '--disable-software-rasterizer',
    '--disable-gl-drawing-for-tests',
    '--disable-accelerated-2d-canvas',
    '--disable-webgl',
    '--disable-webgl2',
    '--disable-remote-fonts',
    '--disable-canvas-aa',
    '--disable-2d-canvas-clip-aa',
    '--disable-checker-imaging',
    '--disable-threaded-animation',
    '--disable-threaded-scrolling',
    '--mute-audio',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-speech-api',
    '--disable-notifications',
    '--disable-print-preview',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-default-apps',
    '--no-first-run',
    '--no-default-browser-check',
    '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    '--disable-features=BackForwardCache,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks,Translate,MediaRouter,OptimizationHints,PaintHolding',
    '--js-flags=' + jsFlags,
  ];
  const useNewHeadless = process.env.SPLIT_CHROME_HEADLESS === 'new' ||
    (usingPuppeteerCore && CHROME_EXECUTABLE_PATH && !/headless[-_]?shell/i.test(CHROME_EXECUTABLE_PATH));
  if (isShared) args.push('--process-per-site');
  if (USE_BEGIN_FRAME_CONTROL && !useNewHeadless) args.push('--enable-begin-frame-control');
  if (CHROME_NO_SANDBOX) args.push('--no-sandbox', '--disable-setuid-sandbox');
  // Scrub all Arche/WAF secrets & Redis URLs from Chromium child process environment!
  const env = Object.assign({}, process.env);
  for (const k of Object.keys(env)) {
    if (/(?:SECRET|TOKEN|PASS|REDIS|AUTH_KEY|ADMIN|COOKIE)/i.test(k)) delete env[k];
  }
  if (KSM_PRELOAD_PATH && fs.existsSync(KSM_PRELOAD_PATH)) {
    env.LD_PRELOAD = KSM_PRELOAD_PATH;
  }
  const launchOpts = { headless: useNewHeadless ? true : 'shell', args, env };
  if (process.env.SPLIT_CHROME_DUMPIO === '1') launchOpts.dumpio = true;
  if (CHROME_EXECUTABLE_PATH) launchOpts.executablePath = CHROME_EXECUTABLE_PATH;
  const b = await puppeteer.launch(launchOpts);
  const shards = [];
  if (ISOLATION_MODE === 'shared-shard' || ISOLATION_MODE === 'hybrid') {
    for (let si = 0; si < SHARDS_PER_BROWSER; si++) {
      const ctx = await b.createBrowserContext();
      shards.push({ idx: si, ctx, active: 0, peakActive: 0, closedSinceGc: 0, recycling: false });
    }
  }
  const slot = { idx, browser: b, active: 0, shards, muxHosts: new Map() };
  b.on('disconnected', () => {
    console.error(`[arche-3.3] browser[${idx}] disconnected, respawning...`);
    setTimeout(() => {
      launchRasterlessBrowser(idx).then((ns) => { pool[idx] = ns; }).catch(() => {});
    }, 500);
  });
  return slot;
}

// Least-loaded healthy browser scheduler
function pickBrowserSlot() {
  let best = null;
  for (const slot of pool) {
    if (!slot || !slot.browser || !slot.browser.connected) continue;
    if (!best || slot.active < best.active) best = slot;
  }
  return best;
}

function pickShardSlot(sid) {
  if (ISOLATION_MODE === 'strict-process') {
    const slot = pickBrowserSlot();
    return slot ? { slot, shard: null } : null;
  }
  // Same-User Shard Affinity: pin all tabs of the same sid to the SAME Chrome Renderer & V8 Isolate!
  if (sid) {
    for (const s of activeSessions) {
      if (s.closed || s.sid !== sid || !s.sharedContext) continue;
      for (const slot of pool) {
        if (!slot || !slot.browser || !slot.browser.connected || !slot.shards) continue;
        const found = slot.shards.find((sh) => !sh.recycling && sh.ctx === s.sharedContext);
        if (found) {
          serverStats.sameUserAffinityHits++;
          return { slot, shard: found };
        }
      }
    }
  }
  let best = null;
  for (const slot of pool) {
    if (!slot || !slot.browser || !slot.browser.connected || !slot.shards) continue;
    for (const shard of slot.shards) {
      if (shard.recycling || !shard.ctx) continue;
      if (!best || shard.active < best.shard.active) best = { slot, shard };
    }
  }
  if (best) return best;
  const slot = pickBrowserSlot();
  return slot ? { slot, shard: null } : null;
}

// Least-loaded IframeMuxHost scheduler per (origin + pinned upstream) with Same-User Host Affinity!
function pickMuxHost(site, sid) {
  const hostKey = `${site.origin}|${site.upstreamHost || ''}:${site.upstreamPort || 0}`;

  // Same-User Host Affinity: reuse the EXACT same Chrome WebContents / V8 bytecode cache for all tabs of this sid!
  if (sid) {
    for (const s of activeSessions) {
      if (s.closed || s.sid !== sid || !(s instanceof IframeMuxSession) || !s.host) continue;
      const h = s.host;
      if (!h.recycling && h.activeCount < h.maxSlots && h.origin === site.origin) {
        for (const slot of pool) {
          if (!slot || !slot.browser || !slot.browser.connected) continue;
          const list = slot.muxHosts.get(hostKey) || [];
          if (list.includes(h)) {
            serverStats.sameUserAffinityHits++;
            return { slot, host: h };
          }
        }
      }
    }
  }

  let bestHost = null;
  let bestSlot = null;
  let totalHostsForOrigin = 0;

  for (const slot of pool) {
    if (!slot || !slot.browser || !slot.browser.connected) continue;
    const list = slot.muxHosts.get(hostKey) || [];
    totalHostsForOrigin += list.length;
    for (const h of list) {
      if (h.recycling || h.activeCount >= h.maxSlots) continue;
      if (!bestHost || h.activeCount < bestHost.activeCount) {
        bestHost = h;
        bestSlot = slot;
      }
    }
  }

  // Reuse existing host if it has plenty of headroom, or spawn a new host on the least-loaded browser
  const maxTotalHosts = Math.max(1, pool.length * MUX_HOSTS_PER_BROWSER);
  if (bestHost && (bestHost.activeCount < Math.ceil(MUX_MAX_SLOTS * 0.75) || totalHostsForOrigin >= maxTotalHosts)) {
    return { slot: bestSlot, host: bestHost };
  }

  const slot = pickBrowserSlot();
  if (!slot) return bestHost ? { slot: bestSlot, host: bestHost } : null;

  // Multi-site idle IframeMuxHost LRU eviction: prevents unbounded BrowserContext growth
  // when hosting 50~1000 distinct origins on one Arche instance!
  const maxTotalHostsPerBrowser = Math.max(8, MUX_HOSTS_PER_BROWSER * 3);
  let allIdle = [];
  let totalOnSlot = 0;
  for (const [k, arr] of slot.muxHosts.entries()) {
    totalOnSlot += arr.length;
    for (const h of arr) {
      if (!h.recycling && h.activeCount === 0) allIdle.push({ key: k, host: h });
    }
  }
  if (totalOnSlot >= maxTotalHostsPerBrowser && allIdle.length > 0) {
    allIdle.sort((a, b) => (a.host.lastUsedAt || 0) - (b.host.lastUsedAt || 0));
    const evictCount = Math.min(allIdle.length, (totalOnSlot - maxTotalHostsPerBrowser) + 2);
    for (let ei = 0; ei < evictCount; ei++) {
      const vic = allIdle[ei];
      const arr = slot.muxHosts.get(vic.key);
      if (arr) {
        const idx = arr.indexOf(vic.host);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) slot.muxHosts.delete(vic.key);
      }
      vic.host.destroy().catch(() => {});
    }
  }

  let list = slot.muxHosts.get(hostKey);
  if (!list) { list = []; slot.muxHosts.set(hostKey, list); }
  if (list.length >= MUX_HOSTS_PER_BROWSER && bestHost) {
    return { slot: bestSlot, host: bestHost };
  }
  const host = new IframeMuxHost({
    id: `b${slot.idx}_h${list.length}_${site.id}`,
    browser: slot.browser,
    origin: site.origin,
    upstreamHost: site.upstreamHost,
    upstreamPort: site.upstreamPort,
    serverName: site.serverName,
    insecure: site.insecure,
    useBeginFrameControl: USE_BEGIN_FRAME_CONTROL,
    assetPrefix: ASSET_PREFIX,
    maxSlots: MUX_MAX_SLOTS,
    authWsRelay,
  });
  list.push(host);
  return { slot, host };
}

function parseSid(cookieHdr) {
  const parsed = dosGuard.parseSignedSidCookie(cookieHdr);
  if (WS_STRICT_AUTH) return parsed.signed ? parsed.sid : '';
  return parsed.tampered ? '' : parsed.sid;
}

const COOKIE_SECURE_FORCE = process.env.SPLIT_COOKIE_SECURE === '1';

function isHttpsReq(req) {
  if (COOKIE_SECURE_FORCE) return true;
  if (!req) return false;
  if (req.socket && req.socket.encrypted) return true;
  const xfp = String((req.headers && (req.headers['x-forwarded-proto'] || req.headers['x-rbi-proto'])) || '').toLowerCase();
  return xfp.split(',')[0].trim() === 'https';
}

function makeSignedSidCookieHeader(cookieVal, req) {
  return `${COOKIE_NAME}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isHttpsReq(req) ? '; Secure' : ''}`;
}

// 3-Tier Adaptive Thermal Sweeper + Background Tab Fast Dehydration (3s Warm / 15s Cold + Idle-WS-Drop!)
const sweeper = setInterval(() => {
  const now = Date.now();
  const chrome = getChromePssStats();
  const pressure = MEM_BUDGET_MB > 0 && chrome.pssMB >= MEM_BUDGET_MB * 0.7;
  serverStats.pressureMode = pressure;
  const effWarmMs = pressure ? Math.min(WARM_FREEZE_MS, PRESSURE_WARM_MS) : WARM_FREEZE_MS;
  const effColdMs = pressure ? Math.min(COLD_HIBERNATE_MS, PRESSURE_COLD_MS) : COLD_HIBERNATE_MS;

  const coldCandidates = [];
  for (const s of activeSessions) {
    if (s.closed) continue;
    const idle = now - s.lastActivityAt;
    if (s.hidden && s.hiddenAt > 0) {
      const hiddenFor = now - s.hiddenAt;
      if (BG_COLD_MS > 0 && s.state !== 'cold' && hiddenFor >= BG_COLD_MS) {
        coldCandidates.push({ s, age: hiddenFor + 1000000 });
        continue;
      } else if (BG_WARM_MS > 0 && s.state === 'hot' && hiddenFor >= BG_WARM_MS) {
        s.warmFreeze().catch(() => {});
        continue;
      }
    }
    if (effColdMs > 0 && s.state !== 'cold' && idle >= effColdMs) {
      coldCandidates.push({ s, age: idle });
    } else if (effWarmMs > 0 && s.state === 'hot' && idle >= effWarmMs) {
      s.warmFreeze().catch(() => {});
    }
  }
  // Smooth rate-limited cold dehydration (oldest idle first) prevents 700% CPU spikes when hundreds cross idle TTL together!
  if (coldCandidates.length > 0) {
    coldCandidates.sort((a, b) => b.age - a.age);
    const maxThisTick = pressure ? (MAX_COLD_PER_SWEEP * 2) : MAX_COLD_PER_SWEEP;
    const limit = Math.min(coldCandidates.length, maxThisTick);
    for (let i = 0; i < limit; i++) {
      coldCandidates[i].s.coldHibernate({ dropWs: DROP_WS_ON_COLD }).catch(() => {});
    }
  }
  for (const [tok, rec] of pendingDownloads.entries()) {
    if (now - rec.at > 120000) pendingDownloads.delete(tok);
  }
  for (const [ck, ce] of assetCache.entries()) {
    if (now - ce.at > 300000) assetCache.delete(ck);
  }
  for (const [sk, se] of staticSnapshotCache.entries()) {
    if (now - se.at > STATIC_SNAPSHOT_TTL_MS) staticSnapshotCache.delete(sk);
  }
  // Idle IframeMuxHost TTL reclaim: release empty single-visitor multi-site BrowserContexts (~95 MB each) after idle TTL!
  const effIdleHostMs = pressure ? Math.min(IDLE_MUX_HOST_MS, PRESSURE_IDLE_MUX_HOST_MS) : IDLE_MUX_HOST_MS;
  if (effIdleHostMs > 0) {
    for (const slot of pool) {
      if (!slot || !slot.muxHosts) continue;
      for (const [hk, list] of slot.muxHosts.entries()) {
        for (let i = list.length - 1; i >= 0; i--) {
          const h = list[i];
          if (!h || h.recycling || h.activeCount > 0) continue;
          if ((now - (h.lastUsedAt || 0)) >= effIdleHostMs) {
            list.splice(i, 1);
            if (h.ready || h.ctx) {
              serverStats.muxHostsIdleReclaimed++;
              h.destroy(true).catch(() => {});
            }
          }
        }
        if (list.length === 0) slot.muxHosts.delete(hk);
      }
    }
  }
  stateStore.pruneLocal(8000, 7200000);
  dosGuard.prune();
}, 2000);
if (sweeper.unref) sweeper.unref();

const SHELL_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'self'",
].join('; ');

function buildShellHtml(sid, wafRiskScore, wafAction, wsTicket) {
  let phStyle = '';
  let phMeta = '';
  let tkMeta = '';
  if (PHANTOM_ON && sid) {
    const c = phantomEngine.getSessionCipher(sid);
    phStyle = `<style data-split-shell="1">@font-face{font-family:'${c.family}';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}@font-face{font-family:'XyPh';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}body{font-family:'${c.family}','XyPh',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}</style>`;
  }
  if (!STEALTH_MODE && (wafRiskScore > 0 || wafAction)) {
    phMeta = `<meta name="arche-waf" content="risk=${Number(wafRiskScore) || 0};act=${String(wafAction || '').replace(/[^a-z0-9_-]/gi, '')}" data-split-shell="1">`;
  }
  if (wsTicket) {
    const tkName = STEALTH_MODE ? 'x-tk' : 'arche-ws-ticket';
    tkMeta = `<meta name="${tkName}" content="${String(wsTicket).replace(/[^a-zA-Z0-9._-]/g, '')}" data-split-shell="1">`;
  }
  return Buffer.from(
    '<!doctype html><html lang="zh-CN"><head>'
    + '<meta charset="utf-8" data-split-shell="1">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1" data-split-shell="1">'
    + `<title data-split-shell="1">${STEALTH_MODE ? '' : 'Arche 3.4 True-Blink Split-VM'}</title>`
    + phMeta
    + tkMeta
    + phStyle
    + '<script src="/rbi-split.js" defer data-split-shell="1"></script>'
    + '</head><body></body></html>',
    'utf8'
  );
}

const FORBIDDEN_ASSET_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.map', '.html', '.htm', '.xhtml', '.shtml', '.php', '.jsp', '.asp', '.aspx', '.json', '.xml']);
const DOCUMENT_PAGE_EXT = new Set(['.html', '.htm', '.shtml', '.xhtml', '.php', '.jsp', '.asp', '.aspx', '.do', '.action', '.cfm', '.cgi']);
const SAFE_ASSET_MIME_RE = /^(?:text\/css|image\/|font\/|application\/(?:font-|x-font-|vnd\.ms-fontobject)|audio\/|video\/)/i;

const ASSET_SANDBOX_CSP = "default-src 'none'; sandbox";

function sniffSafeAssetMime(buf, ext) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' && /^(?:avif|avis|mif1|heic|heix)$/i.test(buf.toString('ascii', 8, 12))) return 'image/avif';
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) return 'image/x-icon';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4D) return 'image/bmp';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'wOF2') return 'font/woff2';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'wOFF') return 'font/woff';
  if (buf.length >= 4 && ((buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) || buf.toString('ascii', 0, 4) === 'OTTO')) return 'font/ttf';
  if (ext === '.eot' && buf.length >= 36 && buf[34] === 0x4C && buf[35] === 0x50) return 'application/vnd.ms-fontobject';
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  if (isSafeSvgContent(buf)) {
    return 'image/svg+xml';
  }
  if (ext === '.css' && !/^\s*(?:<!doctype|<html|<script|function\b|var\b|const\b|let\b|\{[\s\r\n]*")/i.test(head)) {
    return 'text/css; charset=utf-8';
  }
  return '';
}

function proxySafeAsset(req, res, targetUrlStr, isExternal, redirectsLeft = 3, isFavicon = false, site = null, noRefererRetry = false) {
  const effSite = site || siteRegistry.resolveForRequest(req);
  if (!effSite) {
    serverStats.sitesMisdirected421++;
    res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Misdirected Request: site not registered');
  }
  let targetUrl;
  try { targetUrl = isExternal ? new URL(targetUrlStr) : new URL(targetUrlStr, effSite.origin); } catch (e) { res.writeHead(400); return res.end('bad asset url'); }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    res.writeHead(403); return res.end('blocked');
  }
  if (isExternal && isBlockedExternalHost(targetUrl.hostname)) {
    res.writeHead(403); return res.end('blocked');
  }
  const cleanPath = targetUrl.pathname;
  const ext = path.posix.extname(cleanPath).toLowerCase();
  // Pre-block known script/document extensions immediately; let dot-in-ID image/CDN URLs (e.g. Bing ODLS.xxx)
  // proceed to the strict response MIME allowlist + magic-byte sniffer so 0 JS/HTML ever passes!
  if (FORBIDDEN_ASSET_EXT.has(ext)) {
    serverStats.jsBlocked++;
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(STEALTH_MODE ? 'Forbidden' : 'Blocked by Arche 3.3 True-RBI: origin scripts never leave the server');
  }
  const sid = parseSid(req.headers.cookie);
  const cred = (!isExternal && sid) ? stateStore.getSync(effSite.id, sid) : null;
  const hasAuthCreds = Boolean(!isExternal && cred && ((cred.cookies && cred.cookies.size > 0) || cred.realToken));
  const cacheKey = isExternal ? targetUrl.href : `${effSite.id}:${targetUrl.href}`;
  const cached = !hasAuthCreds ? assetCache.get(cacheKey) : null;
  if (cached && (Date.now() - cached.at) < 300000) {
    serverStats.assetsServed++;
    res.writeHead(cached.status, {
      'content-type': cached.contentType,
      'content-length': cached.body.length,
      'cache-control': 'public, max-age=3600',
      'content-security-policy': ASSET_SANDBOX_CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
    });
    return res.end(cached.body);
  }
  const acceptHdr = ext === '.css'
    ? 'text/css,*/*;q=0.1'
    : 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';
  const reqHeaders = {
    accept: acceptHdr,
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  };
  if (!noRefererRetry) reqHeaders.referer = effSite.origin + '/';
  if (cred && cred.cookies && cred.cookies.size > 0) {
    reqHeaders.cookie = [...cred.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  if (cred && cred.realToken) {
    reqHeaders.authorization = 'Bearer ' + cred.realToken;
  }
  const mod = targetUrl.protocol === 'https:' ? https : http;
  const pinUpstream = Boolean(!isExternal && effSite.upstreamHost);
  if (pinUpstream) reqHeaders.host = targetUrl.host;
  const reqOpts = {
    hostname: pinUpstream ? effSite.upstreamHost : targetUrl.hostname,
    port: pinUpstream ? (effSite.upstreamPort || targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80)) : (targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80)),
    method: 'GET',
    path: targetUrl.pathname + targetUrl.search,
    headers: reqHeaders,
    agent: targetUrl.protocol === 'https:' ? (effSite.insecure ? undefined : sharedHttpsAgent) : sharedHttpAgent,
  };
  if (isExternal) reqOpts.lookup = safeExternalLookup;
  if (targetUrl.protocol === 'https:' && !isExternal) {
    if (effSite.serverName || pinUpstream) reqOpts.servername = effSite.serverName || targetUrl.hostname;
    if (effSite.insecure) reqOpts.rejectUnauthorized = false;
  }
  const upReq = mod.request(reqOpts, (upRes) => {
    upRes.on('error', () => { if (!res.headersSent) { res.writeHead(isFavicon ? 204 : 502); res.end(isFavicon ? '' : 'upstream stream error'); } });
    if ([301, 302, 303, 307, 308].includes(upRes.statusCode) && upRes.headers.location && redirectsLeft > 0) {
      upRes.resume();
      const nextUrl = new URL(upRes.headers.location, targetUrl.href);
      const nextIsExt = nextUrl.origin !== effSite.originUrl.origin;
      return proxySafeAsset(req, res, nextIsExt ? nextUrl.href : (nextUrl.pathname + nextUrl.search), nextIsExt, redirectsLeft - 1, isFavicon, effSite, noRefererRetry);
    }
    const status = upRes.statusCode || 200;
    if (status === 403 && isExternal && !noRefererRetry) {
      upRes.resume();
      return proxySafeAsset(req, res, targetUrlStr, isExternal, redirectsLeft, isFavicon, effSite, true);
    }
    if (status >= 400) {
      upRes.resume();
      if (isFavicon) {
        res.writeHead(204, { 'cache-control': 'public, max-age=3600' });
        return res.end();
      }
      res.writeHead(status === 403 ? 404 : status, { 'content-type': 'text/plain' });
      return res.end('Upstream asset unavailable: ' + status);
    }
    const rawCt = String(upRes.headers['content-type'] || 'application/octet-stream');
    const rawMime = rawCt.split(';')[0].trim().toLowerCase();
    const isHardBlockedMime = /javascript|ecmascript|html|json/i.test(rawMime);
    const isDirectlySafeMime = !isHardBlockedMime && SAFE_ASSET_MIME_RE.test(rawMime);
    const canSniff = !isHardBlockedMime && !isDirectlySafeMime && (/^(?:application\/octet-stream|binary\/octet-stream|text\/plain|application\/xml|text\/xml|)$/.test(rawMime));
    if (!isDirectlySafeMime && !canSniff) {
      serverStats.jsBlocked++;
      upRes.resume();
      if (isFavicon) {
        res.writeHead(204, { 'cache-control': 'public, max-age=3600' });
        return res.end();
      }
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Blocked non-asset MIME: ' + rawMime);
    }
    const chunks = [];
    let totalBytes = 0;
    let tooLarge = false;
    upRes.on('data', (c) => {
      totalBytes += c.length;
      if (totalBytes > MAX_UPSTREAM_BODY_BYTES) {
        tooLarge = true;
        upRes.destroy();
        if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain' }); res.end('Upstream asset too large'); }
        return;
      }
      chunks.push(c);
    });
    upRes.on('end', async () => {
      if (tooLarge || res.headersSent) return;
      let out = Buffer.concat(chunks);
      const ce = String(upRes.headers['content-encoding'] || '').trim().toLowerCase();
      if (ce && out.length) {
        try {
          out = await decompressBounded(out, ce, MAX_ASSET_DECOMPRESSED_BYTES);
        } catch (e) {
          if (e && e.code === 'ERR_DECOMPRESS_LIMIT') {
            serverStats.jsBlocked++;
            if (!res.headersSent) { res.writeHead(413, { 'content-type': 'text/plain' }); res.end('Upstream asset decompressed size exceeded'); }
            return;
          }
        }
      }
      let ct = rawCt;
      let mime = rawMime;
      if (!isDirectlySafeMime) {
        const sniffed = sniffSafeAssetMime(out, ext);
        if (!sniffed) {
          serverStats.jsBlocked++;
          if (isFavicon) {
            res.writeHead(204, { 'cache-control': 'public, max-age=3600' });
            return res.end();
          }
          res.writeHead(403, { 'content-type': 'text/plain' });
          return res.end('Blocked non-asset payload: ' + rawMime);
        }
        ct = sniffed;
        mime = sniffed.split(';')[0].trim().toLowerCase();
      } else if (mime === 'image/svg+xml' || ext === '.svg') {
        // SECURITY INVARIANT: Inspect SVG active content EVEN when upstream explicitly declares image/svg+xml!
        if (!isSafeSvgContent(out)) {
          serverStats.jsBlocked++;
          serverStats.unsafeSvgBlocked++;
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Blocked active SVG payload');
        }
      }
      serverStats.assetsServed++;
      const isCss = mime === 'text/css' || ext === '.css';
      if (isCss && status === 200) {
        let css = out.toString('utf8');
        const mPfx = `${ASSET_PREFIX}/m`;
        const xPfx = `${ASSET_PREFIX}/x/`;
        const rewriteCssRef = (p) => {
          const trimmed = String(p || '').trim();
          if (!trimmed || trimmed.startsWith('/m/') || trimmed.startsWith('/x/') || trimmed.startsWith(mPfx + '/') || trimmed.startsWith(xPfx) || trimmed.startsWith('data:') || trimmed.startsWith('#')) return trimmed;
          try {
            const resolved = new URL(trimmed, targetUrl.href);
            if (resolved.origin === effSite.originUrl.origin) return `${mPfx}${resolved.pathname}${resolved.search}`;
            if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
              const signedTok = signExternalAssetUrl(resolved.href, COOKIE_SECRET);
              return signedTok ? `${xPfx}${signedTok}` : trimmed;
            }
          } catch (e) {}
          return trimmed;
        };
        css = css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (m, q, p) => `url(${q}${rewriteCssRef(p)}${q})`);
        css = css.replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, p) => `@import ${q}${rewriteCssRef(p)}${q}`);
        if (PHANTOM_ON) {
          const ffBlocks = [];
          css = css.replace(/@font-face\s*\{[^}]*\}/gi, (m) => { ffBlocks.push(m); return `__ARCHE_FF_${ffBlocks.length - 1}__`; });
          css = css.replace(/(font-family\s*:\s*)([^;{}]+)/gi, (m, pfx, val) => (val.includes('XyPh') ? m : `${pfx}'XyPh',${val}`));
          css = css.replace(/(\bfont\s*:\s*[^;{}]*?\b\d+(?:\.\d+)?(?:px|pt|em|rem|%|vw|vh|ex|ch)(?:\s*\/\s*[\d.a-z%]+)?\s+)([^;{}]+)/gi, (m, pfx, val) => (val.includes('XyPh') ? m : `${pfx}'XyPh',${val}`));
          if (ffBlocks.length) css = css.replace(/__ARCHE_FF_(\d+)__/g, (_, i) => ffBlocks[Number(i)]);
        }
        out = Buffer.from(css, 'utf8');
      }
      const upCc = String(upRes.headers['cache-control'] || '').toLowerCase();
      const canShareAsset = status === 200
        && isCacheableStaticResponse(upRes.headers, out.length, 2 * 1024 * 1024)
        && (!hasAuthCreds || upCc.includes('public'));
      if (canShareAsset) {
        lruSet(assetCache, cacheKey, { status, contentType: ct, body: out, at: Date.now() }, 400);
      }
      res.writeHead(status, {
        'content-type': ct,
        'content-length': out.length,
        'cache-control': canShareAsset ? 'public, max-age=3600' : 'private, no-store',
        'content-security-policy': ASSET_SANDBOX_CSP,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'SAMEORIGIN',
      });
      res.end(out);
    });
  });
  upReq.setTimeout(10000, () => upReq.destroy());
  upReq.on('error', (err) => {
    if (res.headersSent) return;
    if (err && (err.code === 'ERR_SSRF_BLOCKED_HOST' || err.code === 'ERR_SSRF_BLOCKED_IP')) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('blocked private host');
    }
    res.writeHead(isFavicon ? 204 : 502);
    res.end(isFavicon ? '' : 'upstream error');
  });
  upReq.end();
}

function getStats() {
  const mem = process.memoryUsage();
  const chrome = getChromePssStats();
  let hot = 0, warm = 0, cold = 0, authPoolActive = 0, anonPoolActive = 0, totalEvents = 0, totalUs = 0, sigstopBound = 0, muxActive = 0;
  for (const s of activeSessions) {
    if (s.state === 'warm') warm++;
    else if (s.state === 'cold') cold++;
    else hot++;
    if (s.state !== 'cold') {
      if (s.isAuthenticated) authPoolActive++;
      else anonPoolActive++;
    }
    if (s.rendererPid > 0) sigstopBound++;
    if (s instanceof IframeMuxSession) muxActive++;
    totalEvents += s.stats.events;
    totalUs += s.stats.totalUs;
  }
  let muxHostsTotal = 0;
  let hostBatchesDispatched = 0;
  let hostBatchEventsTotal = 0;
  let hostGcRuns = 0;
  for (const slot of pool) {
    if (!slot || !slot.muxHosts) continue;
    for (const list of slot.muxHosts.values()) {
      muxHostsTotal += list.length;
      for (const h of list) {
        if (h && h.batchStats) {
          hostBatchesDispatched += h.batchStats.batchesDispatched || 0;
          hostBatchEventsTotal += h.batchStats.eventsBatched || 0;
        }
        if (h && h.gcRuns) hostGcRuns += h.gcRuns;
      }
    }
  }
  const modeLabel = ISOLATION_MODE === 'iframe-mux'
    ? 'Iframe-Mux 3.3 (Host Reuse + Auto-Fallback)'
    : (ISOLATION_MODE === 'shared-shard' ? 'Shared-Shard Reuse + Virtual Storage' : 'Strict OS-Process');
  return {
    ok: pool.some((s) => s && s.browser && s.browser.connected),
    engine: `arche-3.3-true-blink (${modeLabel} + Multi-Site + Redis Bus + Xuying PhantomDOM 2.0)`,
    isolationMode: ISOLATION_MODE,
    defaultOrigin: DEFAULT_ORIGIN || null,
    strictMultiSite: STRICT_MULTI_SITE,
    sitesRegistered: siteRegistry.size(),
    sitesMisdirected421: serverStats.sitesMisdirected421,
    assetPrefix: ASSET_PREFIX,
    l0LazyPublic: L0_LAZY_PUBLIC,
    clientOffload: CLIENT_OFFLOAD,
    coldHibernateMs: COLD_HIBERNATE_MS,
    warmFreezeMs: WARM_FREEZE_MS,
    maxColdPerSweep: MAX_COLD_PER_SWEEP,
    hostBatchesDispatched,
    hostBatchEventsTotal,
    hostBatchAvgSize: hostBatchesDispatched > 0 ? +(hostBatchEventsTotal / hostBatchesDispatched).toFixed(2) : 0,
    hostGcRuns,
    stateStore: stateStore.stats(),
    browserPool: pool.filter((s) => s && s.browser && s.browser.connected).length,
    shardPool: pool.reduce((sum, s) => sum + ((s && s.shards) ? s.shards.length : 0), 0),
    muxHostsTotal,
    muxActiveSessions: muxActive,
    muxSessionsStarted: serverStats.muxSessionsStarted,
    muxFallbacks: serverStats.muxFallbacks,
    muxHostsIdleReclaimed: serverStats.muxHostsIdleReclaimed,
    muxIncompatibleOrigins: [...muxIncompatibleOrigins],
    perBrowserActive: pool.map((s) => (s ? s.active : 0)),
    rasterless: USE_BEGIN_FRAME_CONTROL,
    containerMemMB: CONTAINER_MEM_MB,
    memBudgetMB: MEM_BUDGET_MB,
    pressureMode: serverStats.pressureMode,
    assetCacheSize: assetCache.size,
    activeSessions: activeSessions.size,
    hotSessions: hot,
    warmFrozenSessions: warm,
    coldHibernatedSessions: cold,
    sigstopBoundSessions: sigstopBound,
    totalConnections: serverStats.totalConnections,
    jsBlocked: serverStats.jsBlocked,
    assetsServed: serverStats.assetsServed,
    uploadsTotal: serverStats.uploadsTotal,
    cachedStatic: sharedStaticCache.size,
    cachedImageHeaders: sharedImageStubCache.size,
    nodeRssMB: +(mem.rss / 1048576).toFixed(1),
    blinkPssMB: chrome.pssMB,
    blinkRenderers: chrome.renderers,
    ksmPreload: Boolean(KSM_PRELOAD_PATH && fs.existsSync(KSM_PRELOAD_PATH)),
    ksmSavedMB: chrome.ksmSavedMB || 0,
    avgServerUs: totalEvents ? Math.round(totalUs / totalEvents) : 0,
    totalEvents,
    phantom: PHANTOM_ON,
    phantomAiShield: PHANTOM_AI_SHIELD,
    wafRiskShieldThreshold: WAF_RISK_SHIELD_THRESHOLD,
    aiTrapsTriggered: serverStats.aiTrapsTriggered,
    shieldEscalations: serverStats.shieldEscalations,
    staticSnapshotsServed: serverStats.staticSnapshotsServed,
    staticSnapshotsCached: staticSnapshotCache.size,
    authPoolActive,
    anonPoolActive,
    maxHotPerUser: MAX_HOT_PER_USER,
    sameUserAffinityHits: serverStats.sameUserAffinityHits,
    draftsPreserved: serverStats.draftsPreserved,
    draftsRestored: serverStats.draftsRestored,
    authPromotions: serverStats.authPromotions,
    unsignedAssetsBlocked: serverStats.unsignedAssetsBlocked,
    unsafeSvgBlocked: serverStats.unsafeSvgBlocked,
    l0QueueRejected: serverStats.l0QueueRejected,
    secretsSeparated: SECRETS_SEPARATED,
    secretsStrong: SECRETS_STRONG,
    dosGuard: dosGuard.stats(),
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const p = u.pathname;

  if (p === '/split-client.js' || p === '/rbi-split.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(CLIENT_JS);
  }
  if (p === '/rbi-lazy.js' || p === '/split-lazy.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(LAZY_JS);
  }
  if (p === '/healthz' || p === '/rbi/healthz') {
    const st = getStats();
    const isInternal = checkInternalAccess(req);
    res.writeHead(st.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    if (!isInternal) {
      return res.end(JSON.stringify({ ok: st.ok }));
    }
    return res.end(JSON.stringify({
      ok: st.ok, engine: 'arche-3.3-true-blink', mode: st.isolationMode, pool: st.browserPool,
      sites: st.sitesRegistered, rasterless: st.rasterless, activeSessions: st.activeSessions,
      hot: st.hotSessions, warm: st.warmFrozenSessions, cold: st.coldHibernatedSessions,
      blinkPssMB: st.blinkPssMB, ksmSavedMB: st.ksmSavedMB, stateBackend: st.stateStore.backend,
    }));
  }
  if (p === '/split/stats' || p === '/rbi/stats') {
    if (!checkInternalAccess(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(getStats(), null, 2));
  }
  if (p === '/split/alerts' || p === '/rbi/alerts') {
    if (!checkInternalAccess(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ total: securityAlerts.length, aiTrapsTriggered: serverStats.aiTrapsTriggered, jsBlocked: serverStats.jsBlocked, alerts: securityAlerts.slice(-50) }, null, 2));
  }
  if (p === '/split/policy' || p === '/rbi/policy') {
    if (!checkInternalAccess(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      engine: 'arche-3.3-true-blink + xuying-phantomdom-2.0',
      isolationMode: ISOLATION_MODE,
      multiSite: { strict: STRICT_MULTI_SITE, registered: siteRegistry.size(), adminEndpoint: '/rbi/admin/sites' },
      stateBus: stateStore.stats(),
      l0LazyPublic: L0_LAZY_PUBLIC,
      phantomDom: PHANTOM_ON,
      aiShield: PHANTOM_AI_SHIELD,
      wafRiskShieldThreshold: WAF_RISK_SHIELD_THRESHOLD,
      staticSnapshotTtlMs: STATIC_SNAPSHOT_TTL_MS,
      tiers: {
        L0_static: 'X-Waf-Action: static or SPLIT_L0_LAZY_PUBLIC=1 (0 WS, 0 Renderer, clean static HTML + PhantomDOM PUA + /rbi-lazy.js on-demand upgrade)',
        L1_rbi: 'Default (True-Blink Iframe-Mux / Shared-Shard + PhantomDOM PUA + polymorphic attrs + AI honeypot)',
        L2_shield: `X-Waf-Risk-Score >= ${WAF_RISK_SHIELD_THRESHOLD} or X-RBI-Risk-Level >= 3 or X-Waf-Action: shield (Full AI-Shield: PUA + ZWC text fragmentation + honeypot tarpit)`,
      },
    }, null, 2));
  }

  // Xuying Native Multi-Site Dynamic Registration Admin API: /rbi/admin/* (INTERNAL ONLY — NEVER externally reachable!)
  if (p === '/rbi/admin' || p.startsWith('/rbi/admin/')) {
    if (hasProxyForwardHeaders(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
    }
    if (!checkAdminSecret(req)) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    }
    if (req.method === 'GET' && p === '/rbi/admin/sites') {
      const list = siteRegistry.listSites();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, strictMultiSite: STRICT_MULTI_SITE, count: list.length, sites: list }, null, 2));
    }
    if (req.method === 'POST' && p === '/rbi/admin/sites') {
      readJsonBody(req).then((body) => {
        const rec = siteRegistry.registerSite(body);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, site: { id: rec.id, hosts: rec.hosts, origin: rec.origin, serverName: rec.serverName, insecure: rec.insecure, uxMode: rec.uxMode, l0LazyPublic: Boolean(rec.l0LazyPublic) } }));
      }).catch((err) => {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err && err.message || 'bad request' }));
      });
      return;
    }
    if (req.method === 'DELETE' && p.startsWith('/rbi/admin/sites/')) {
      const targetId = decodeURIComponent(p.slice('/rbi/admin/sites/'.length));
      const removed = siteRegistry.removeSite(targetId);
      res.writeHead(removed ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: removed, id: targetId }));
    }
    res.writeHead(p === '/rbi/admin/sites' ? 405 : 404, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: false, error: p === '/rbi/admin/sites' ? 'method not allowed' : 'not found' }));
  }

  if (p === '/metrics') {
    if (!checkInternalAccess(req)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('unauthorized');
    }
    const st = getStats();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    return res.end([
      `arche_blink_up ${st.ok ? 1 : 0}`,
      `arche_blink_browser_pool ${st.browserPool}`,
      `arche_blink_sites_registered ${st.sitesRegistered}`,
      `arche_blink_mux_hosts ${st.muxHostsTotal}`,
      `arche_blink_sessions_active ${st.activeSessions}`,
      `arche_blink_sessions_hot ${st.hotSessions}`,
      `arche_blink_sessions_warm_frozen ${st.warmFrozenSessions}`,
      `arche_blink_sessions_cold_hibernated ${st.coldHibernatedSessions}`,
      `arche_blink_renderers ${st.blinkRenderers}`,
      `arche_blink_pss_bytes ${Math.round(st.blinkPssMB * 1048576)}`,
      `arche_blink_node_rss_bytes ${Math.round(st.nodeRssMB * 1048576)}`,
      `arche_blink_mem_budget_bytes ${Math.round(st.memBudgetMB * 1048576)}`,
      `arche_blink_ksm_saved_bytes ${Math.round(st.ksmSavedMB * 1048576)}`,
      `arche_blink_pressure_mode ${st.pressureMode ? 1 : 0}`,
      `arche_blink_static_snapshots_served_total ${st.staticSnapshotsServed}`,
      `arche_blink_js_blocked_total ${st.jsBlocked}`,
      `arche_blink_ws_unauth_blocked_total ${st.dosGuard.wsRejectedUnauth + st.dosGuard.wsRejectedBadTicket}`,
      `arche_blink_wake_storm_blocked_total ${st.dosGuard.wakeStormBlockedSid + st.dosGuard.wakeStormBlockedIp}`,
      `arche_blink_anon_evictions_total ${st.dosGuard.anonPoolEvictions}`,
      `arche_blink_avg_compute_us ${st.avgServerUs}`,
      '',
    ].join('\n'));
  }

  // Resolve site for all site-scoped routes below; return 421 Misdirected Request if unknown in strict multi-site mode!
  const site = siteRegistry.resolveForRequest(req);
  if (!site) {
    serverStats.sitesMisdirected421++;
    res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(STEALTH_MODE ? 'Misdirected Request' : 'Misdirected Request: site not registered in Arche 3.3');
  }

  if (p === '/split/static' || p === '/rbi/static') {
    const allowedStatic = L0_LAZY_PUBLIC || Boolean(site.l0LazyPublic) || checkInternalAccess(req) || canTrustProxyHeaders(req) && String(req.headers['x-waf-action'] || '').toLowerCase() === 'static';
    if (!allowedStatic) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(STEALTH_MODE ? 'Forbidden' : 'L0 static endpoint disabled for this site');
    }
    let sid = parseSid(req.headers.cookie);
    let setCookieVal = '';
    if (!sid) {
      const minted = dosGuard.mintSignedSid();
      sid = minted.sid;
      setCookieVal = minted.cookieValue;
    }
    const clientIpStatic = dosGuard.extractClientIp(req);
    const targetP = u.searchParams.get('path') || '/';
    const lazy = u.searchParams.get('lazy') !== '0';
    const wsTicketL0 = dosGuard.mintWsTicket(sid, site.id, clientIpStatic);
    buildStaticCleanSnapshot(site, targetP, sid, lazy, wsTicketL0, clientIpStatic).then((htmlBuf) => {
      const hdrs = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': SHELL_CSP,
        'x-content-type-options': 'nosniff',
      };
      if (!STEALTH_MODE) hdrs['x-arche-tier'] = 'L0-static-clean';
      if (setCookieVal) hdrs['set-cookie'] = makeSignedSidCookieHeader(setCookieVal, req);
      res.writeHead(200, hdrs);
      res.end(htmlBuf);
    }).catch((err) => {
      const code = (err && err.statusCode) || 502;
      const eh = { 'content-type': 'text/plain; charset=utf-8' };
      if (err && err.retryAfterSec) eh['retry-after'] = String(err.retryAfterSec);
      res.writeHead(code, eh);
      res.end(STEALTH_MODE ? 'Service Unavailable' : ('static snapshot error: ' + (err && err.message || err)));
    });
    return;
  }

  if ((p === '/split/upload' || p === '/rbi/upload') && req.method === 'POST') {
    const sid = parseSid(req.headers.cookie);
    if (!sid) { res.writeHead(403); return res.end('unauthorized'); }
    // Strict CSRF defense: require matching same-site Origin (if present) AND either Origin or X-Requested-With header!
    const hasXrw = String(req.headers['x-requested-with'] || '').trim().toLowerCase() === 'arche-rbi';
    if (!isSameSiteOrigin(req, !hasXrw)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'origin_forbidden' }));
    }
    if (inFlightUploads.has(sid)) {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'upload_in_flight' }));
    }
    inFlightUploads.add(sid);
    let releasedUpload = false;
    const releaseUpload = () => { if (!releasedUpload) { releasedUpload = true; inFlightUploads.delete(sid); } };
    req.on('close', releaseUpload);
    const chunks = [];
    let total = 0;
    let rejected = false;
    req.on('data', (c) => {
      total += c.length;
      if (total > 20 * 1024 * 1024) {
        if (!rejected) {
          rejected = true;
          releaseUpload();
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'payload too large' }));
          req.destroy();
        }
        return;
      }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (rejected) return;
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        let sess = null;
        if (j.tabId) {
          const cand = sessionByTabId.get(String(j.tabId));
          if (!cand || cand.closed || cand.sid !== sid || cand.siteId !== site.id) {
            res.writeHead(403, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'tab_mismatch' }));
          }
          sess = cand;
        } else {
          const fallback = sessionByKey.get(`${site.id}:${sid}`);
          if (fallback && !fallback.closed) sess = fallback;
        }
        if (!sess) { res.writeHead(404); return res.end('no session'); }
        const files = (j.files || []).map((f) => ({ name: f.name, body: Buffer.from(f.b64 || '', 'base64') }));
        const ok = await sess.handleFileUpload(j.inputNid, files);
        if (ok) serverStats.uploadsTotal++;
        res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      } catch (e) {
        res.writeHead(400); res.end('bad upload');
      } finally {
        releaseUpload();
      }
    });
    return;
  }
  if (p === '/split/download' || p === '/rbi/download') {
    if (DOWNLOAD_POLICY === 'block') {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Blocked by Arche 3.4 download policy');
    }
    const sid = parseSid(req.headers.cookie);
    const tok = String(u.searchParams.get('token') || '');
    const rec = pendingDownloads.get(tok);
    if (!rec || rec.sid !== sid || rec.siteId !== site.id || Date.now() - rec.at > 120000) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('download expired');
    }
    pendingDownloads.delete(tok);
    res.writeHead(200, {
      'content-type': rec.contentType,
      'content-disposition': rec.contentDisposition,
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    return res.end(rec.body);
  }
  if (p.startsWith('/m/')) return proxySafeAsset(req, res, p.slice(2) + u.search, false, 3, false, site);
  if (p.startsWith('/rbi/m/')) return proxySafeAsset(req, res, p.slice(6) + u.search, false, 3, false, site);
  if (p.startsWith('/x/') || p.startsWith('/rbi/x/')) {
    const rawEnc = p.startsWith('/rbi/x/') ? p.slice(7) : p.slice(3);
    let extUrl = '';
    if (ASSET_STRICT_SIGN) {
      const verified = verifySignedExternalAssetToken(rawEnc, COOKIE_SECRET);
      if (!verified.ok) {
        serverStats.unsignedAssetsBlocked++;
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end(STEALTH_MODE ? 'Forbidden' : 'Forbidden: unsigned external asset token');
      }
      extUrl = verified.url;
    } else {
      const dot = rawEnc.lastIndexOf('.');
      const b64Part = dot > 0 ? rawEnc.slice(0, dot) : rawEnc;
      try { extUrl = Buffer.from(b64Part, 'base64url').toString('utf8'); } catch (e) {}
    }
    if (!/^https?:\/\//i.test(extUrl)) { res.writeHead(400); return res.end('Bad Request'); }
    return proxySafeAsset(req, res, extUrl, true, 3, false, site);
  }
  if (p === '/favicon.ico' || p === '/favicon.svg') return proxySafeAsset(req, res, p, false, 3, true, site);
  const reqExt = path.posix.extname(p).toLowerCase();
  if (reqExt) {
    if (SAFE_ASSET_EXT.has(reqExt)) {
      return proxySafeAsset(req, res, p + u.search, false, 3, false, site);
    }
    if (!DOCUMENT_PAGE_EXT.has(reqExt)) {
      serverStats.jsBlocked++;
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Forbidden static file');
    }
  }

  let sid = parseSid(req.headers.cookie);
  let setCookieVal = '';
  const clientIp = dosGuard.extractClientIp(req);
  const { wafAction, wafRiskScore } = parseWafDecision(req);
  if (wafAction === 'block') {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(STEALTH_MODE ? 'Forbidden' : 'Blocked by Xuying WAF + Arche 3.3');
  }
  const credLocal = sid ? stateStore.getSync(site.id, sid) : null;
  const hasAuth = Boolean(credLocal && (credLocal.realToken || (credLocal.cookies && credLocal.cookies.size > 0)));
  const shouldServeL0 = wafAction === 'static'
    || ((L0_LAZY_PUBLIC || Boolean(site.l0LazyPublic)) && req.method === 'GET' && !hasAuth && wafAction !== 'rbi' && wafAction !== 'shield' && wafRiskScore < WAF_RISK_SHIELD_THRESHOLD);
  if (shouldServeL0) {
    if (!sid) {
      const minted = dosGuard.mintSignedSid();
      sid = minted.sid;
      setCookieVal = minted.cookieValue;
    }
    const wsTicketL0 = dosGuard.mintWsTicket(sid, site.id, clientIp, { wafAction, wafRiskScore });
    buildStaticCleanSnapshot(site, p + u.search, sid, true, wsTicketL0, clientIp).then((htmlBuf) => {
      const hdrs = {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': SHELL_CSP,
        'x-content-type-options': 'nosniff',
      };
      if (!STEALTH_MODE) hdrs['x-arche-tier'] = 'L0-static-clean';
      if (setCookieVal) hdrs['set-cookie'] = makeSignedSidCookieHeader(setCookieVal, req);
      res.writeHead(200, hdrs);
      res.end(htmlBuf);
    }).catch((err) => {
      const code = (err && err.statusCode) || 502;
      const eh = { 'content-type': 'text/plain; charset=utf-8' };
      if (err && err.retryAfterSec) eh['retry-after'] = String(err.retryAfterSec);
      res.writeHead(code, eh);
      res.end(STEALTH_MODE ? 'Service Unavailable' : 'static snapshot failed');
    });
    return;
  }
  const hdrs = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': SHELL_CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
  };
  if (!STEALTH_MODE) {
    hdrs['x-arche-tier'] = (wafAction === 'shield' || wafRiskScore >= WAF_RISK_SHIELD_THRESHOLD) ? 'L2-xuying-shield' : 'L1-true-blink';
  }
  if (!sid) {
    const minted = dosGuard.mintSignedSid();
    sid = minted.sid;
    setCookieVal = minted.cookieValue;
    hdrs['set-cookie'] = makeSignedSidCookieHeader(setCookieVal, req);
  }
  const wsTicket = dosGuard.mintWsTicket(sid, site.id, clientIp, { wafAction, wafRiskScore });
  res.writeHead(200, hdrs);
  res.end(buildShellHtml(sid, wafRiskScore, wafAction, wsTicket));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 } },
});

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname !== '/split/ws' && u.pathname !== '/rbi/ws') { socket.destroy(); return; }
  const site = siteRegistry.resolveForRequest(req);
  if (!site) {
    serverStats.sitesMisdirected421++;
    socket.write('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  // Strict Same-Origin verification on WebSocket upgrade (blocks Cross-Site WebSocket Hijacking / CSWSH!)
  if (!isSameSiteOrigin(req, false)) {
    dosGuard.recordOriginRejected();
    recordSecurityAlert({ type: 'ws_origin_blocked', origin: String(req.headers.origin || ''), site: site.id });
    socket.write(`HTTP/1.1 403 Forbidden\r\n${STEALTH_MODE ? '' : 'X-RBI-Error: origin_mismatch\r\n'}Connection: close\r\n\r\n`);
    socket.destroy();
    return;
  }

  // Layer 1 Anti-DoS: Strict HMAC-signed split_sid or short-lived ws_ticket enforcement (0ms, 0MB, 0 Chrome!)
  const auth = dosGuard.authorizeWsUpgrade(req, u, site.id);
  if (!auth.ok) {
    recordSecurityAlert({ type: 'ws_unauth_blocked', reason: auth.reason, ip: auth.clientIp, site: site.id });
    socket.write(
      `HTTP/1.1 ${auth.status || 403} Forbidden\r\n`
      + `X-RBI-Challenge-Required: ${auth.reason}\r\n`
      + 'Cache-Control: no-store\r\n'
      + 'Connection: close\r\n\r\n'
    );
    socket.destroy();
    return;
  }
  const sid = auth.sid;
  const clientIp = auth.clientIp;

  // Layer 2 Anti-DoS: Cold-Wake & Tab-Thrash Token Bucket (defeats 50-tab Wake-Storm at 0 CPU!)
  // Charges token ONLY when this sid is waking from cold dehydration OR thrashing past MAX_HOT_PER_USER!
  const sameUserLiveNow = [];
  let liveHot = 0;
  let anonHotTotal = 0;
  let anonHotThisIp = 0;
  for (const s of activeSessions) {
    if (s.closed || s.state === 'cold') continue;
    liveHot++;
    if (!s.isAuthenticated) {
      anonHotTotal++;
      if (s.clientIp === clientIp) anonHotThisIp++;
    }
    if (s.sid === sid) sameUserLiveNow.push(s);
  }
  const isWakeOrThrash = dosGuard.hasRecentColdEviction(sid) || (MAX_HOT_PER_USER > 0 && sameUserLiveNow.length >= MAX_HOT_PER_USER);
  if (isWakeOrThrash) {
    const wakeGate = dosGuard.consumeColdWake(sid, clientIp);
    if (!wakeGate.ok) {
      recordSecurityAlert({ type: 'wake_storm_blocked', scope: wakeGate.scope, sid: sid.slice(0, 12), ip: clientIp, site: site.id, retryAfterSec: wakeGate.retryAfterSec });
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n'
        + `X-RBI-Challenge-Required: ${wakeGate.reason}\r\n`
        + `Retry-After: ${wakeGate.retryAfterSec}\r\n`
        + 'Cache-Control: no-store\r\n'
        + 'Connection: close\r\n\r\n'
      );
      socket.destroy();
      return;
    }
  }

  // Layer 3 Anti-DoS: Smart Dual-Pool Admission (80% reserved for authenticated users + per-IP anon cap!)
  // SECURITY INVARIANT: X-RBI-Trust: auth is ONLY trusted when authenticated by INTERNAL_PROXY_SECRET!
  const credLocalSync = stateStore.getSync(site.id, sid);
  const isAuthenticated = Boolean(
    (credLocalSync && (credLocalSync.realToken || (credLocalSync.cookies && credLocalSync.cookies.size > 0)))
    || (hasValidInternalProxyAuth(req) && String(req.headers['x-rbi-trust'] || '').toLowerCase() === 'auth')
  );
  const anonSoftLimit = Math.max(4, Math.floor(MAX_ACTIVE_SESSIONS * (1 - dosGuard.authPoolReserveRatio)));

  if (!isAuthenticated) {
    if (anonHotThisIp >= dosGuard.maxAnonHotPerIp) {
      dosGuard.recordAnonIpCap();
      recordSecurityAlert({ type: 'anon_ip_cap_blocked', ip: clientIp, anonHotThisIp, site: site.id });
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\n'
        + 'X-RBI-Challenge-Required: anon_ip_flood\r\n'
        + 'Retry-After: 10\r\n'
        + 'Cache-Control: no-store\r\n'
        + 'Connection: close\r\n\r\n'
      );
      socket.destroy();
      return;
    }
    if (liveHot >= MAX_ACTIVE_SESSIONS || (liveHot >= Math.floor(MAX_ACTIVE_SESSIONS * 0.85) && anonHotTotal >= anonSoftLimit)) {
      dosGuard.recordAnonRejected();
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\n'
        + 'X-RBI-Pool-Saturated: anon\r\n'
        + 'Retry-After: 5\r\n'
        + 'Connection: close\r\n\r\n'
      );
      socket.destroy();
      return;
    }
  } else if (liveHot >= MAX_ACTIVE_SESSIONS) {
    // Authenticated business user arrives at full capacity -> evict oldest anonymous session to honor 80% auth SLA!
    const oldestAnon = [...activeSessions]
      .filter((s) => !s.closed && s.state !== 'cold' && !s.isAuthenticated)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0];
    if (oldestAnon) {
      dosGuard.recordAnonEviction();
      oldestAnon.coldHibernate({ dropWs: DROP_WS_ON_COLD }).catch(() => {});
    } else {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
  }

  // Zero-Trust Hybrid Tenant Isolation:
  //   - In 'hybrid' mode: anonymous visitors use ultra-dense hardened iframe-mux; authenticated users ALWAYS run
  //     in isolated top-level Pages (shared-shard or strict-process) so origin XSS can NEVER cross tenant DOMs!
  let useMux = (ISOLATION_MODE === 'iframe-mux' || (ISOLATION_MODE === 'hybrid' && !isAuthenticated))
    && !muxIncompatibleOrigins.has(site.origin);
  let slot = null;
  let shard = null;
  let muxHost = null;
  if (useMux) {
    const pickedMux = pickMuxHost(site, sid);
    if (pickedMux) {
      slot = pickedMux.slot;
      muxHost = pickedMux.host;
    } else {
      useMux = false;
    }
  }
  if (!useMux) {
    if (ISOLATION_MODE === 'iframe-mux') serverStats.muxFallbacks++;
    const forceStrict = ISOLATION_MODE === 'strict-process' || (ISOLATION_MODE === 'hybrid' && AUTH_ISOLATION_MODE === 'strict-process');
    const picked = forceStrict ? (() => { const sl = pickBrowserSlot(); return sl ? { slot: sl, shard: null } : null; })() : pickShardSlot(sid);
    if (!picked) { socket.destroy(); return; }
    slot = picked.slot;
    shard = picked.shard;
  }

  if (socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true);

  wss.handleUpgrade(req, socket, head, async (ws) => {
    serverStats.totalConnections++;
    slot.active++;
    if (shard) {
      shard.active++;
      if (shard.active > shard.peakActive) shard.peakActive = shard.active;
    }

    const credStore = await stateStore.load(site.id, sid);
    if (ws.readyState !== 1) {
      slot.active = Math.max(0, slot.active - 1);
      if (shard) shard.active = Math.max(0, shard.active - 1);
      return;
    }
    const isAuthLoaded = isAuthenticated || Boolean(credStore && (credStore.realToken || (credStore.cookies && credStore.cookies.size > 0)));
    // If Redis hydrated an authenticated credStore in hybrid mode, immediately switch off iframe-mux BEFORE mount!
    if (ISOLATION_MODE === 'hybrid' && useMux && isAuthLoaded) {
      slot.active = Math.max(0, slot.active - 1);
      useMux = false;
      muxHost = null;
      const forceStrict = AUTH_ISOLATION_MODE === 'strict-process';
      const pickedIso = forceStrict ? (() => { const sl = pickBrowserSlot(); return sl ? { slot: sl, shard: null } : null; })() : pickShardSlot(sid);
      if (!pickedIso) { ws.close(1013, 'no slot'); return; }
      slot = pickedIso.slot;
      shard = pickedIso.shard;
      slot.active++;
      if (shard) {
        shard.active++;
        if (shard.active > shard.peakActive) shard.peakActive = shard.active;
      }
    }

    const startPath = u.searchParams.get('path') || '/';
    const w = Number(u.searchParams.get('w')) || 1280;
    const h = Number(u.searchParams.get('h')) || 800;
    const phCipher = PHANTOM_ON ? phantomEngine.getSessionCipher(sid) : null;
    const acceptLanguage = String(req.headers['accept-language'] || 'zh-CN,zh;q=0.9,en;q=0.8');
    // Combine trusted proxy headers with cryptographically signed ws_ticket WAF metadata (never raw URL ?act=/?risk=!)
    const hdrDec = parseWafDecision(req);
    const wsAct = hdrDec.wafAction || auth.wafAction || '';
    const wsRisk = Math.max(hdrDec.wafRiskScore || 0, auth.wafRiskScore || 0);
    let aiShieldLevel = 0;
    if (PHANTOM_ON) {
      if (wsAct === 'shield' || wsRisk >= WAF_RISK_SHIELD_THRESHOLD) {
        aiShieldLevel = 2;
        serverStats.shieldEscalations++;
      } else if (PHANTOM_AI_SHIELD) {
        aiShieldLevel = 1;
      }
    }

    // Per-User Hot Tab Hard Quota (Anti-Multi-Tab DoS): LRU-dehydrate oldest excess tabs for this sid!
    if (MAX_HOT_PER_USER > 0) {
      const sameUserLive = [...activeSessions]
        .filter((s) => !s.closed && s.sid === sid && s.state !== 'cold')
        .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
      while (sameUserLive.length >= MAX_HOT_PER_USER) {
        const victim = sameUserLive.shift();
        if (victim) victim.coldHibernate({ dropWs: DROP_WS_ON_COLD }).catch(() => {});
      }
    }

    const tabId = sid + ':' + crypto.randomBytes(4).toString('hex');
    const commonOpts = {
      sid,
      siteId: site.id,
      tabId,
      clientIp,
      isAuthenticated: isAuthLoaded,
      credStore,
      stateStore,
      assetSignSecret: COOKIE_SECRET,
      phantomCipher: phCipher,
      phantomPerm: phCipher ? phCipher.perm : null,
      phantomFragment: phantomEngine.fragmentTextForAiShield,
      aiShieldLevel,
      wafRiskScore: wsRisk,
      onSecurityAlert: recordSecurityAlert,
      onColdEvict: (evSid) => dosGuard.markColdEviction(evSid),
      onBeforeColdWake: (wSid, wIp) => dosGuard.consumeColdWake(wSid, wIp),
      onDraftEvent: (kind) => {
        if (kind === 'preserved') serverStats.draftsPreserved++;
        else if (kind === 'restored') serverStats.draftsRestored++;
      },
      onRateLimited: (gate) => {
        recordSecurityAlert({ type: 'wake_storm_blocked', scope: gate.scope, sid: sid.slice(0, 12), ip: clientIp, site: site.id, retryAfterSec: gate.retryAfterSec });
        setTimeout(() => { if (ws.readyState === 1) ws.close(4429, gate.reason || 'wake_storm'); }, 40);
      },
      w, h,
      acceptLanguage,
      onSend: (buf) => { if (ws.readyState === 1) ws.send(buf, { binary: true }); },
      onDropWs: () => { if (ws.readyState === 1) ws.close(1000, 'idle-dehydrated'); },
      onDownload: (dl) => {
        const tok = crypto.randomBytes(12).toString('hex');
        pendingDownloads.set(tok, Object.assign({ sid, siteId: site.id, at: Date.now() }, dl));
        return tok;
      },
    };

    const sessKey = `${site.id}:${sid}`;
    let sess = null;
    let curSlot = slot;
    let curShard = shard;
    let promoting = false;

    const promoteMuxToIsolated = () => {
      if (promoting || cleaned || ISOLATION_MODE !== 'hybrid' || !(sess instanceof IframeMuxSession)) return;
      promoting = true;
      // Defer slightly so the login XHR response finishes updating the client DOM/route before seamless handoff!
      setTimeout(async () => {
        if (cleaned || ws.readyState !== 1 || !(sess instanceof IframeMuxSession)) { promoting = false; return; }
        const forceStrict = AUTH_ISOLATION_MODE === 'strict-process';
        const pickedIso = forceStrict ? (() => { const sl = pickBrowserSlot(); return sl ? { slot: sl, shard: null } : null; })() : pickShardSlot(sid);
        if (!pickedIso) { promoting = false; return; }
        const oldSess = sess;
        const oldSlot = curSlot;
        const newSlot = pickedIso.slot;
        const newShard = pickedIso.shard;
        const newSess = new TrueBlinkSession(Object.assign({}, commonOpts, {
          isAuthenticated: true,
          origin: site.origin,
          upstreamHost: site.upstreamHost,
          upstreamPort: site.upstreamPort,
          serverName: site.serverName,
          insecure: site.insecure,
          assetPrefix: ASSET_PREFIX,
          browser: newSlot.browser,
          sharedContext: newShard ? newShard.ctx : null,
          virtualStorage: Boolean(newShard),
          useBeginFrameControl: USE_BEGIN_FRAME_CONTROL,
          authWsRelay,
        }));
        newSlot.active++;
        if (newShard) {
          newShard.active++;
          if (newShard.active > newShard.peakActive) newShard.peakActive = newShard.active;
        }
        try {
          const livePath = (typeof oldSess.captureLivePath === 'function')
            ? await oldSess.captureLivePath().catch(() => oldSess.lastPath)
            : oldSess.lastPath;
          const handoffPath = livePath || oldSess.lastPath || startPath || '/';
          await newSess.start(handoffPath);
          if (cleaned || ws.readyState !== 1) {
            newSlot.active = Math.max(0, newSlot.active - 1);
            if (newShard) newShard.active = Math.max(0, newShard.active - 1);
            await newSess.close().catch(() => {});
            return;
          }
          sess = newSess;
          curSlot = newSlot;
          curShard = newShard;
          activeSessions.delete(oldSess);
          activeSessions.add(newSess);
          sessionByTabId.set(tabId, newSess);
          if (sessionByKey.get(sessKey) === oldSess) sessionByKey.set(sessKey, newSess);
          oldSlot.active = Math.max(0, oldSlot.active - 1);
          serverStats.authPromotions++;
          await oldSess.close().catch(() => {});
        } catch (e) {
          newSlot.active = Math.max(0, newSlot.active - 1);
          if (newShard) newShard.active = Math.max(0, newShard.active - 1);
          await newSess.close().catch(() => {});
        } finally {
          promoting = false;
        }
      }, 250);
    };

    if (useMux && muxHost) {
      serverStats.muxSessionsStarted++;
      sess = new IframeMuxSession(Object.assign({}, commonOpts, {
        host: muxHost,
        onAuthAcquired: ISOLATION_MODE === 'hybrid' ? promoteMuxToIsolated : null,
      }));
    } else {
      sess = new TrueBlinkSession(Object.assign({}, commonOpts, {
        origin: site.origin,
        upstreamHost: site.upstreamHost,
        upstreamPort: site.upstreamPort,
        serverName: site.serverName,
        insecure: site.insecure,
        assetPrefix: ASSET_PREFIX,
        browser: slot.browser,
        sharedContext: shard ? shard.ctx : null,
        virtualStorage: Boolean(shard),
        useBeginFrameControl: USE_BEGIN_FRAME_CONTROL,
        authWsRelay,
      }));
    }

    activeSessions.add(sess);
    sessionByKey.set(sessKey, sess);
    sessionByTabId.set(tabId, sess);

    const wsLimiter = dosGuard.createWsRateLimiter(WS_MSG_BURST, WS_MSG_PER_SEC);
    ws.on('message', (raw) => {
      const rl = wsLimiter.take();
      if (!rl.ok) {
        if (rl.violations >= 25) {
          recordSecurityAlert({ type: 'ws_message_flood', sid: sid.slice(0, 12), ip: clientIp, site: site.id, violations: rl.violations });
          try { ws.close(4429, 'ws_rate_limit'); } catch (e) {}
        }
        return;
      }
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch (e) { return; }
      if (sess) sess.handleClientMessage(msg);
    });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      curSlot.active = Math.max(0, curSlot.active - 1);
      if (curShard) {
        curShard.active = Math.max(0, curShard.active - 1);
        curShard.closedSinceGc = (curShard.closedSinceGc || 0) + 1;
        if (curShard.closedSinceGc >= 8 && curShard.active > 0) {
          curShard.closedSinceGc = 0;
          const peer = [...activeSessions].find((s) => !s.closed && s !== sess && s.sharedContext === curShard.ctx && s.cdp);
          if (peer && peer.cdp) {
            peer.cdp.send('Memory.simulatePressureNotification', { level: 'moderate' }).catch(() => {});
            peer.cdp.send('HeapProfiler.collectGarbage').catch(() => {});
          }
        }
      }
      activeSessions.delete(sess);
      sessionByTabId.delete(tabId);
      if (sessionByKey.get(sessKey) === sess) {
        // Re-point sessionByKey to another live tab of this same user if one exists!
        const sibling = [...activeSessions].find((s) => !s.closed && s.siteId === site.id && s.sid === sid);
        if (sibling) sessionByKey.set(sessKey, sibling);
        else sessionByKey.delete(sessKey);
      }
      const closingSess = sess;
      const closingSlot = curSlot;
      const closingShard = curShard;
      closingSess.close().then(async () => {
        if (closingShard && closingShard.active === 0 && closingShard.peakActive >= 4 && !closingShard.recycling && closingSlot.browser && closingSlot.browser.connected) {
          closingShard.recycling = true;
          const oldCtx = closingShard.ctx;
          try {
            closingShard.ctx = await closingSlot.browser.createBrowserContext();
            closingShard.peakActive = 0;
            closingShard.closedSinceGc = 0;
            if (oldCtx) await oldCtx.close().catch(() => {});
          } catch (e) {
            if (!closingShard.ctx) closingShard.ctx = oldCtx;
          } finally {
            closingShard.recycling = false;
          }
        }
      }).catch(() => {});
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    sess.start(startPath).catch((err) => {
      console.error('[arche-3.3] session start failed:', err && err.message || err);
      cleanup();
      if (ws.readyState === 1) ws.close(1011, 'blink session failed');
    });
  });
});

let shuttingDown = false;
async function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[arche-3.3-true-blink] received ${sig}, flushing ${activeSessions.size} sessions & shutting down...`);
  clearInterval(sweeper);
  const forceTimer = setTimeout(() => process.exit(0), 6000);
  if (forceTimer.unref) forceTimer.unref();
  try { server.close(); } catch (e) {}
  try {
    const flushes = [];
    for (const s of activeSessions) {
      if (s.closed) continue;
      flushes.push(stateStore.save(s.siteId, s.sid, s.credStore, s.lastPath).catch(() => {}));
      flushes.push(s.close().catch(() => {}));
    }
    await Promise.allSettled(flushes);
    await Promise.allSettled(pool.map((slot) => (slot && slot.browser ? slot.browser.close().catch(() => {}) : Promise.resolve())));
    authWsRelay.close();
    stateStore.close();
  } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  console.error('[arche-3.4] uncaughtException (contained):', err && err.message || err);
});
process.on('unhandledRejection', (err) => {
  console.error('[arche-3.4] unhandledRejection (contained):', err && err.message || err);
});

(async () => {
  await authWsRelay.start().catch(() => {});
  for (let i = 0; i < BROWSER_POOL_SIZE; i++) {
    pool.push(await launchRasterlessBrowser(i));
  }
  server.listen(PORT, BIND, () => {
    console.log(`[arche-3.4.5-true-blink] listening on http://${BIND}:${PORT} (mode=${ISOLATION_MODE}, authIso=${AUTH_ISOLATION_MODE}, stealth=${STEALTH_MODE}, cookie=${COOKIE_NAME}, defaultOrigin=${DEFAULT_ORIGIN || 'multi-site-strict'}, pool=${BROWSER_POOL_SIZE}, memBudgetMB=${MEM_BUDGET_MB}, containerMemMB=${CONTAINER_MEM_MB}, redis=${Boolean(REDIS_URL)}, l0Lazy=${L0_LAZY_PUBLIC}, assetStrictSign=${ASSET_STRICT_SIGN}, ksm=${Boolean(KSM_PRELOAD_PATH)}, secretsSeparated=${SECRETS_SEPARATED}, secretsStrong=${SECRETS_STRONG})`);
    if (ADMIN_SECRET && !SECRETS_STRONG) {
      console.warn('[arche-security] WARNING: configure 3 distinct >=32-char random secrets via SPLIT_ADMIN_SECRET_FILE, SPLIT_COOKIE_SECRET_FILE, and SPLIT_STATE_ENC_SECRET_FILE');
    }
  });
})().catch((e) => { console.error(e); process.exit(1); });
