'use strict';
// Arche 3.0 Phase 1 — Production True-Blink Rasterless Split-Browser Server
//   - Least-Loaded Multi-Browser Pool (OS-isolated createBrowserContext per user + real userns sandbox!)
//   - Linux KSM auto-merge preload (libarche_ksm.so) + V8 --optimize-for-size
//   - 3-Tier Adaptive Thermal Lifecycle:
//       Hot -> Warm Freeze (CDP critical memory purge + GC + frozen + Linux SIGSTOP, ~3ms wake, 100% drafts kept!)
//           -> Cold Dehydration (close BrowserContext -> 0 MB, keep 2 KB Edge credStore)
//   - Zero origin JS served to visitor (403 on scripts, strict MIME allowlist on /m/ and /x/ CDN assets)

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const puppeteer = require('puppeteer');
const { TrueBlinkSession, sharedImageStubCache, sharedStaticCache } = require('./lib/blink-session');
const { SAFE_ASSET_EXT } = require('./lib/protocol');
const { createPhantomEngine } = require('./lib/phantom');

const ORIGIN = String(process.env.SPLIT_ORIGIN || 'http://10.1.1.192').replace(/\/+$/, '');
const ORIGIN_URL = new URL(ORIGIN);
const PORT = Number(process.env.SPLIT_PORT || 18210);
const BIND = process.env.SPLIT_BIND || '0.0.0.0';
const PHANTOM_ON = process.env.SPLIT_PHANTOM_DOM !== '0';
const PHANTOM_AI_SHIELD = process.env.SPLIT_PHANTOM_AI_SHIELD !== '0';
const WAF_RISK_SHIELD_THRESHOLD = Number(process.env.SPLIT_WAF_RISK_THRESHOLD || 50);
const WAF_ALERT_WEBHOOK = String(process.env.SPLIT_WAF_ALERT_WEBHOOK || '');
const STATIC_SNAPSHOT_TTL_MS = Number(process.env.SPLIT_STATIC_TTL_MS || 60000);
const PHANTOM_SECRET = process.env.SPLIT_SECRET || crypto.randomBytes(24).toString('hex');
const WARM_FREEZE_MS = Number(process.env.SPLIT_WARM_FREEZE_MS || 45000);
const COLD_HIBERNATE_MS = Number(process.env.SPLIT_COLD_HIBERNATE_MS || 300000);
const BG_WARM_MS = Number(process.env.SPLIT_BG_WARM_MS || 3000);
const BG_COLD_MS = Number(process.env.SPLIT_BG_COLD_MS || 15000);
const PRESSURE_WARM_MS = Number(process.env.SPLIT_PRESSURE_WARM_MS || 15000);
const PRESSURE_COLD_MS = Number(process.env.SPLIT_PRESSURE_COLD_MS || 90000);
const MEM_BUDGET_MB = Number(process.env.SPLIT_MEM_BUDGET_MB || 3200);
const ISOLATION_MODE = String(process.env.SPLIT_ISOLATION_MODE || 'shared-shard').trim().toLowerCase(); // 'shared-shard' | 'strict-process'
const BROWSER_POOL_SIZE = Math.max(1, Math.min(12, Number(process.env.SPLIT_BROWSER_POOL || 4)));
const SHARDS_PER_BROWSER = Math.max(1, Math.min(8, Number(process.env.SPLIT_SHARDS_PER_BROWSER || 4)));
const MAX_HOT_PER_USER = Number(process.env.SPLIT_MAX_HOT_PER_USER || 2);
const MAX_ACTIVE_SESSIONS = Number(process.env.SPLIT_MAX_ACTIVE || 1200);
const DROP_WS_ON_COLD = process.env.SPLIT_DROP_WS_ON_COLD !== '0';
const USE_BEGIN_FRAME_CONTROL = process.env.SPLIT_BEGIN_FRAME !== '0';
const USE_V8_LITE_MODE = process.env.SPLIT_V8_LITE !== '0';
const CHROME_NO_SANDBOX = process.env.SPLIT_CHROME_NO_SANDBOX === '1';
const KSM_PRELOAD_PATH = process.env.SPLIT_KSM_PRELOAD || '';

const phantomEngine = createPhantomEngine(PHANTOM_SECRET);
const CLIENT_JS = fs.readFileSync(path.join(__dirname, 'public', 'split-client.js'));

const credBySid = new Map();
const sessionBySid = new Map();
const activeSessions = new Set();
const pendingDownloads = new Map();
const assetCache = new Map();
const staticSnapshotCache = new Map(); // path -> { html, at, title }
const securityAlerts = []; // ring buffer (last 200 WAF/Xuying alerts)
const serverStats = {
  jsBlocked: 0, assetsServed: 0, totalConnections: 0, uploadsTotal: 0, pressureMode: false,
  aiTrapsTriggered: 0, staticSnapshotsServed: 0, shieldEscalations: 0,
};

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
      r.on('error', () => {});
      r.end(body);
    } catch (e) {}
  }
}

// L0 Zero-WS / Zero-Renderer Static Clean Snapshot Generator (for WAF-routed low-risk public pages!)
async function buildStaticCleanSnapshot(targetPath, sid) {
  const cleanPath = (typeof targetPath === 'string' && targetPath.startsWith('/') && !targetPath.startsWith('//')) ? targetPath : '/';
  const cached = staticSnapshotCache.get(cleanPath);
  let baseHtml = '';
  if (cached && (Date.now() - cached.at) < STATIC_SNAPSHOT_TTL_MS) {
    baseHtml = cached.html;
  } else {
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
        rq.continue().catch(() => {});
      });
      await page.goto(ORIGIN + cleanPath, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await new Promise((r) => setTimeout(r, 450));
      baseHtml = await page.evaluate((originStr) => {
        const o = new URL(originStr);
        const toB64 = (s) => { try { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); } catch (e) { return ''; } };
        const rwUrl = (raw) => {
          const p = String(raw || '').trim();
          if (!p || p.startsWith('/m/') || p.startsWith('/x/') || /^(?:data:|blob:|#|mailto:|tel:)/i.test(p)) return p;
          try {
            const u = new URL(p, location.href);
            if (u.origin === o.origin) return '/m' + u.pathname + u.search;
            if (u.protocol === 'http:' || u.protocol === 'https:') return '/x/' + toB64(u.href);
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
      }, ORIGIN);
      if (staticSnapshotCache.size >= 100) staticSnapshotCache.delete(staticSnapshotCache.keys().next().value);
      staticSnapshotCache.set(cleanPath, { html: baseHtml, at: Date.now() });
    } finally {
      await ctx.close().catch(() => {});
    }
  }
  // Apply per-session PhantomDOM PUA digit encryption onto the cached clean static HTML (0 Blink cost!)
  let outHtml = baseHtml;
  if (PHANTOM_ON && sid) {
    const c = phantomEngine.getSessionCipher(sid);
    const phTag = `<style data-xuying-l0="1">@font-face{font-family:'${c.family}';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}body{font-family:'${c.family}',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}</style>`;
    outHtml = phantomEngine.encodeTextNodes(outHtml, c.perm);
    outHtml = outHtml.includes('</head>') ? outHtml.replace('</head>', phTag + '</head>') : (phTag + outHtml);
  }
  serverStats.staticSnapshotsServed++;
  return Buffer.from(outHtml, 'utf8');
}

const pool = []; // Array<{ idx, browser, active }>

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
  const isShared = ISOLATION_MODE === 'shared-shard';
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
    '--disable-features=BackForwardCache,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,LocalNetworkAccessChecks,Translate,MediaRouter,OptimizationHints,PaintHolding',
    '--js-flags=' + jsFlags,
  ];
  if (isShared) args.push('--process-per-site');
  if (USE_BEGIN_FRAME_CONTROL) args.push('--enable-begin-frame-control');
  if (CHROME_NO_SANDBOX) args.push('--no-sandbox', '--disable-setuid-sandbox');
  const env = Object.assign({}, process.env);
  if (KSM_PRELOAD_PATH && fs.existsSync(KSM_PRELOAD_PATH)) {
    env.LD_PRELOAD = KSM_PRELOAD_PATH;
  }
  const b = await puppeteer.launch({ headless: 'shell', args, env });
  const shards = [];
  if (isShared) {
    for (let si = 0; si < SHARDS_PER_BROWSER; si++) {
      const ctx = await b.createBrowserContext();
      shards.push({ idx: si, ctx, active: 0, peakActive: 0, closedSinceGc: 0, recycling: false });
    }
  }
  const slot = { idx, browser: b, active: 0, shards };
  b.on('disconnected', () => {
    console.error(`[arche-3.2] browser[${idx}] disconnected, respawning...`);
    setTimeout(() => {
      launchRasterlessBrowser(idx).then((ns) => { pool[idx] = ns; }).catch(() => {});
    }, 500);
  });
  return slot;
}

// Least-loaded healthy browser + shard scheduler (evenly spreads pages across all Renderer OS shards!)
function pickBrowserSlot() {
  let best = null;
  for (const slot of pool) {
    if (!slot || !slot.browser || !slot.browser.connected) continue;
    if (!best || slot.active < best.active) best = slot;
  }
  return best;
}

function pickShardSlot() {
  if (ISOLATION_MODE !== 'shared-shard') {
    const slot = pickBrowserSlot();
    return slot ? { slot, shard: null } : null;
  }
  let best = null;
  for (const slot of pool) {
    if (!slot || !slot.browser || !slot.browser.connected || !slot.shards) continue;
    for (const shard of slot.shards) {
      if (shard.recycling || !shard.ctx) continue;
      if (!best || shard.active < best.shard.active) best = { slot, shard };
    }
  }
  return best;
}

function parseSid(cookieHdr) {
  const m = /(?:^|;\s*)split_sid=([a-f0-9]{24,64})/.exec(String(cookieHdr || ''));
  return m ? m[1] : '';
}

function getOrCreateCred(sid) {
  let c = credBySid.get(sid);
  if (!c) {
    c = { realToken: '', fakeToken: '', cookies: new Map(), storage: {}, at: Date.now() };
    credBySid.set(sid, c);
  }
  c.at = Date.now();
  return c;
}

// 3-Tier Adaptive Thermal Sweeper + Background Tab Fast Dehydration (3s Warm / 15s Cold + Idle-WS-Drop!)
const sweeper = setInterval(() => {
  const now = Date.now();
  const chrome = getChromePssStats();
  const pressure = MEM_BUDGET_MB > 0 && chrome.pssMB >= MEM_BUDGET_MB * 0.7;
  serverStats.pressureMode = pressure;
  const effWarmMs = pressure ? Math.min(WARM_FREEZE_MS, PRESSURE_WARM_MS) : WARM_FREEZE_MS;
  const effColdMs = pressure ? Math.min(COLD_HIBERNATE_MS, PRESSURE_COLD_MS) : COLD_HIBERNATE_MS;

  for (const s of activeSessions) {
    if (s.closed) continue;
    const idle = now - s.lastActivityAt;
    if (s.hidden && s.hiddenAt > 0) {
      const hiddenFor = now - s.hiddenAt;
      if (BG_COLD_MS > 0 && s.state !== 'cold' && hiddenFor >= BG_COLD_MS) {
        s.coldHibernate({ dropWs: DROP_WS_ON_COLD }).catch(() => {});
        continue;
      } else if (BG_WARM_MS > 0 && s.state === 'hot' && hiddenFor >= BG_WARM_MS) {
        s.warmFreeze().catch(() => {});
        continue;
      }
    }
    if (effColdMs > 0 && s.state !== 'cold' && idle >= effColdMs) {
      s.coldHibernate({ dropWs: DROP_WS_ON_COLD }).catch(() => {});
    } else if (effWarmMs > 0 && s.state === 'hot' && idle >= effWarmMs) {
      s.warmFreeze().catch(() => {});
    }
  }
  for (const [tok, rec] of pendingDownloads.entries()) {
    if (now - rec.at > 120000) pendingDownloads.delete(tok);
  }
  if (credBySid.size > 8000) {
    for (const [sid, c] of credBySid.entries()) {
      if (now - c.at > 7200000) credBySid.delete(sid);
    }
  }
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

function buildShellHtml(sid, wafRiskScore, wafAction) {
  let phStyle = '';
  let phMeta = '';
  if (PHANTOM_ON && sid) {
    const c = phantomEngine.getSessionCipher(sid);
    // Register BOTH per-session polymorphic family AND fallback alias 'XyPh' so rewritten external CSS inherits seamlessly
    phStyle = `<style data-split-shell="1">@font-face{font-family:'${c.family}';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}@font-face{font-family:'XyPh';src:url('data:font/ttf;base64,${c.b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}body{font-family:'${c.family}','XyPh',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}</style>`;
  }
  if (wafRiskScore > 0 || wafAction) {
    phMeta = `<meta name="arche-waf" content="risk=${Number(wafRiskScore) || 0};act=${String(wafAction || '').replace(/[^a-z0-9_-]/gi, '')}" data-split-shell="1">`;
  }
  return Buffer.from(
    '<!doctype html><html lang="zh-CN"><head>'
    + '<meta charset="utf-8" data-split-shell="1">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1" data-split-shell="1">'
    + '<title data-split-shell="1">Arche 3.0 True-Blink Split-VM</title>'
    + phMeta
    + phStyle
    + '<script src="/rbi-split.js" defer data-split-shell="1"></script>'
    + '</head><body></body></html>',
    'utf8'
  );
}

const FORBIDDEN_ASSET_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.map', '.html', '.htm', '.xhtml', '.shtml', '.php', '.jsp', '.asp', '.aspx', '.json', '.xml']);
const DOCUMENT_PAGE_EXT = new Set(['.html', '.htm', '.shtml', '.xhtml', '.php', '.jsp', '.asp', '.aspx', '.do', '.action', '.cfm', '.cgi']);
const SAFE_ASSET_MIME_RE = /^(?:text\/css|image\/|font\/|application\/(?:font-|x-font-|vnd\.ms-fontobject)|audio\/|video\/)/i;

// Magic-byte verification when legacy/gov servers return image/font/CSS with application/octet-stream or text/plain
function sniffSafeAssetMime(buf, ext) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) return 'image/x-icon';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4D) return 'image/bmp';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'wOF2') return 'font/woff2';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'wOFF') return 'font/woff';
  if (buf.length >= 4 && ((buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) || buf.toString('ascii', 0, 4) === 'OTTO')) return 'font/ttf';
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  if ((head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head))) && !/<script\b/i.test(buf.toString('utf8'))) {
    return 'image/svg+xml';
  }
  if (ext === '.css' && !/^\s*(?:<!doctype|<html|<script|function\b|var\b|const\b|let\b|\{[\s\r\n]*")/i.test(head)) {
    return 'text/css; charset=utf-8';
  }
  return '';
}

function proxySafeAsset(req, res, targetUrlStr, isExternal, redirectsLeft = 3, isFavicon = false) {
  let targetUrl;
  try { targetUrl = isExternal ? new URL(targetUrlStr) : new URL(targetUrlStr, ORIGIN); } catch (e) { res.writeHead(400); return res.end('bad asset url'); }
  if (isExternal && /^(?:127\.|169\.254\.|0\.0\.0\.0|localhost|\[::1\])/i.test(targetUrl.hostname)) {
    res.writeHead(403); return res.end('blocked');
  }
  const cleanPath = targetUrl.pathname;
  const ext = path.posix.extname(cleanPath).toLowerCase();
  if (FORBIDDEN_ASSET_EXT.has(ext) || (ext && !SAFE_ASSET_EXT.has(ext))) {
    serverStats.jsBlocked++;
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Blocked by Arche 3.0 True-RBI: origin scripts never leave the server');
  }
  const sid = parseSid(req.headers.cookie);
  const cred = (!isExternal && sid) ? credBySid.get(sid) : null;
  const cacheKey = targetUrl.href;
  const cached = assetCache.get(cacheKey);
  if (cached && (Date.now() - cached.at) < 300000) {
    serverStats.assetsServed++;
    res.writeHead(cached.status, {
      'content-type': cached.contentType,
      'content-length': cached.body.length,
      'cache-control': 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    });
    return res.end(cached.body);
  }
  const reqHeaders = {
    accept: '*/*',
    'accept-encoding': 'identity',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    referer: ORIGIN + '/',
  };
  if (cred && cred.cookies && cred.cookies.size > 0) {
    reqHeaders.cookie = [...cred.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  if (cred && cred.realToken) {
    reqHeaders.authorization = 'Bearer ' + cred.realToken;
  }
  const mod = targetUrl.protocol === 'https:' ? https : http;
  const upReq = mod.request({
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
    method: 'GET',
    path: targetUrl.pathname + targetUrl.search,
    headers: reqHeaders,
  }, (upRes) => {
    if ([301, 302, 303, 307, 308].includes(upRes.statusCode) && upRes.headers.location && redirectsLeft > 0) {
      upRes.resume();
      const nextUrl = new URL(upRes.headers.location, targetUrl.href);
      const nextIsExt = nextUrl.origin !== ORIGIN_URL.origin;
      return proxySafeAsset(req, res, nextIsExt ? nextUrl.href : (nextUrl.pathname + nextUrl.search), nextIsExt, redirectsLeft - 1, isFavicon);
    }
    const status = upRes.statusCode || 200;
    if (status >= 400) {
      upRes.resume();
      if (isFavicon) {
        res.writeHead(204, { 'cache-control': 'public, max-age=3600' });
        return res.end();
      }
      // Pass through real upstream 404/5xx instead of turning missing assets into false 403s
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
    upRes.on('data', (c) => chunks.push(c));
    upRes.on('end', () => {
      let out = Buffer.concat(chunks);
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
      }
      serverStats.assetsServed++;
      const isCss = mime === 'text/css' || ext === '.css';
      if (isCss && status === 200) {
        let css = out.toString('utf8');
        const rewriteCssRef = (p) => {
          const trimmed = String(p || '').trim();
          if (!trimmed || trimmed.startsWith('/m/') || trimmed.startsWith('/x/') || trimmed.startsWith('data:') || trimmed.startsWith('#')) return trimmed;
          try {
            const resolved = new URL(trimmed, targetUrl.href);
            if (resolved.origin === ORIGIN_URL.origin) return `/m${resolved.pathname}${resolved.search}`;
            if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
              return `/x/${Buffer.from(resolved.href, 'utf8').toString('base64url')}`;
            }
          } catch (e) {}
          return trimmed;
        };
        css = css.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (m, q, p) => `url(${q}${rewriteCssRef(p)}${q})`);
        css = css.replace(/@import\s+(['"])([^'"]+)\1/gi, (m, q, p) => `@import ${q}${rewriteCssRef(p)}${q}`);
        if (PHANTOM_ON) {
          css = css.replace(/(font-family\s*:\s*)([^;{}]+)/gi, (m, pfx, val) => (val.includes('XyPh') ? m : `${pfx}'XyPh',${val}`));
        }
        out = Buffer.from(css, 'utf8');
      }
      if (status === 200 && out.length <= 2 * 1024 * 1024 && assetCache.size < 400) {
        assetCache.set(cacheKey, { status, contentType: ct, body: out, at: Date.now() });
      }
      res.writeHead(status, {
        'content-type': ct,
        'content-length': out.length,
        'cache-control': 'public, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      res.end(out);
    });
  });
  upReq.setTimeout(10000, () => upReq.destroy());
  upReq.on('error', () => { if (!res.headersSent) { res.writeHead(isFavicon ? 204 : 502); res.end(isFavicon ? '' : 'upstream error'); } });
  upReq.end();
}

function getStats() {
  const mem = process.memoryUsage();
  const chrome = getChromePssStats();
  let hot = 0, warm = 0, cold = 0, totalEvents = 0, totalUs = 0, sigstopBound = 0;
  for (const s of activeSessions) {
    if (s.state === 'warm') warm++;
    else if (s.state === 'cold') cold++;
    else hot++;
    if (s.rendererPid > 0) sigstopBound++;
    totalEvents += s.stats.events;
    totalUs += s.stats.totalUs;
  }
  return {
    ok: pool.some((s) => s && s.browser && s.browser.connected),
    engine: `arche-3.2-true-blink (${ISOLATION_MODE === 'shared-shard' ? 'Shared-Shard Reuse + Virtual Storage' : 'Strict OS-Process'} + KSM v3 + Xuying PhantomDOM 2.0)`,
    isolationMode: ISOLATION_MODE,
    origin: ORIGIN,
    browserPool: pool.filter((s) => s && s.browser && s.browser.connected).length,
    shardPool: pool.reduce((sum, s) => sum + ((s && s.shards) ? s.shards.length : 0), 0),
    perBrowserActive: pool.map((s) => (s ? s.active : 0)),
    rasterless: USE_BEGIN_FRAME_CONTROL,
    pressureMode: serverStats.pressureMode,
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
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const p = u.pathname;

  if (p === '/split-client.js' || p === '/rbi-split.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(CLIENT_JS);
  }
  if (p === '/healthz' || p === '/rbi/healthz') {
    const st = getStats();
    res.writeHead(st.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ ok: st.ok, engine: 'arche-3.0-true-blink', pool: st.browserPool, rasterless: st.rasterless, activeSessions: st.activeSessions, hot: st.hotSessions, warm: st.warmFrozenSessions, cold: st.coldHibernatedSessions, blinkPssMB: st.blinkPssMB, ksmSavedMB: st.ksmSavedMB }));
  }
  if (p === '/split/stats' || p === '/rbi/stats') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(getStats(), null, 2));
  }
  if (p === '/split/alerts' || p === '/rbi/alerts') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ total: securityAlerts.length, aiTrapsTriggered: serverStats.aiTrapsTriggered, jsBlocked: serverStats.jsBlocked, alerts: securityAlerts.slice(-50) }, null, 2));
  }
  if (p === '/split/policy' || p === '/rbi/policy') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      engine: 'arche-3.0-true-blink + xuying-phantomdom-2.0',
      phantomDom: PHANTOM_ON,
      aiShield: PHANTOM_AI_SHIELD,
      wafRiskShieldThreshold: WAF_RISK_SHIELD_THRESHOLD,
      staticSnapshotTtlMs: STATIC_SNAPSHOT_TTL_MS,
      tiers: {
        L0_static: 'X-Waf-Action: static (0 WS, 0 Renderer, clean static HTML + PhantomDOM PUA)',
        L1_rbi: 'Default (OS-isolated True-Blink + PhantomDOM PUA + polymorphic attrs + AI honeypot)',
        L2_shield: `X-Waf-Risk-Score >= ${WAF_RISK_SHIELD_THRESHOLD} or X-Waf-Action: shield (Full AI-Shield: PUA + ZWC text fragmentation + honeypot tarpit)`,
      },
    }, null, 2));
  }
  if (p === '/split/static' || p === '/rbi/static') {
    let sid = parseSid(req.headers.cookie) || crypto.randomBytes(16).toString('hex');
    const targetP = u.searchParams.get('path') || '/';
    buildStaticCleanSnapshot(targetP, sid).then((htmlBuf) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': SHELL_CSP,
        'x-content-type-options': 'nosniff',
        'x-arche-tier': 'L0-static-clean',
      });
      res.end(htmlBuf);
    }).catch((err) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('static snapshot error: ' + (err && err.message || err));
    });
    return;
  }
  if (p === '/metrics') {
    const st = getStats();
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
    return res.end([
      `arche_blink_up ${st.ok ? 1 : 0}`,
      `arche_blink_browser_pool ${st.browserPool}`,
      `arche_blink_sessions_active ${st.activeSessions}`,
      `arche_blink_sessions_hot ${st.hotSessions}`,
      `arche_blink_sessions_warm_frozen ${st.warmFrozenSessions}`,
      `arche_blink_sessions_cold_hibernated ${st.coldHibernatedSessions}`,
      `arche_blink_renderers ${st.blinkRenderers}`,
      `arche_blink_pss_bytes ${Math.round(st.blinkPssMB * 1048576)}`,
      `arche_blink_ksm_saved_bytes ${Math.round(st.ksmSavedMB * 1048576)}`,
      `arche_blink_pressure_mode ${st.pressureMode ? 1 : 0}`,
      `arche_blink_js_blocked_total ${st.jsBlocked}`,
      `arche_blink_avg_compute_us ${st.avgServerUs}`,
      '',
    ].join('\n'));
  }
  if ((p === '/split/upload' || p === '/rbi/upload') && req.method === 'POST') {
    const sid = parseSid(req.headers.cookie);
    const sess = sessionBySid.get(sid);
    if (!sess) { res.writeHead(404); return res.end('no session'); }
    const chunks = [];
    let total = 0;
    req.on('data', (c) => { total += c.length; if (total <= 20 * 1024 * 1024) chunks.push(c); });
    req.on('end', async () => {
      try {
        const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const files = (j.files || []).map((f) => ({ name: f.name, body: Buffer.from(f.b64 || '', 'base64') }));
        const ok = await sess.handleFileUpload(j.inputNid, files);
        if (ok) serverStats.uploadsTotal++;
        res.writeHead(ok ? 200 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      } catch (e) {
        res.writeHead(400); res.end('bad upload');
      }
    });
    return;
  }
  if (p === '/split/download' || p === '/rbi/download') {
    const sid = parseSid(req.headers.cookie);
    const tok = String(u.searchParams.get('token') || '');
    const rec = pendingDownloads.get(tok);
    if (!rec || rec.sid !== sid || Date.now() - rec.at > 120000) {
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
  if (p.startsWith('/m/')) return proxySafeAsset(req, res, p.slice(2) + u.search, false);
  if (p.startsWith('/rbi/m/')) return proxySafeAsset(req, res, p.slice(6) + u.search, false);
  if (p.startsWith('/x/') || p.startsWith('/rbi/x/')) {
    const rawEnc = p.startsWith('/rbi/x/') ? p.slice(7) : p.slice(3);
    let extUrl = '';
    try { extUrl = Buffer.from(rawEnc, 'base64url').toString('utf8'); } catch (e) {}
    if (!/^https?:\/\//i.test(extUrl)) { res.writeHead(400); return res.end('bad ext asset'); }
    return proxySafeAsset(req, res, extUrl, true);
  }
  if (p === '/favicon.ico' || p === '/favicon.svg') return proxySafeAsset(req, res, p, false, 3, true);
  const reqExt = path.posix.extname(p).toLowerCase();
  if (reqExt) {
    if (SAFE_ASSET_EXT.has(reqExt)) {
      return proxySafeAsset(req, res, p + u.search, false);
    }
    if (!DOCUMENT_PAGE_EXT.has(reqExt)) {
      serverStats.jsBlocked++;
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end('Forbidden static file');
    }
  }

  let sid = parseSid(req.headers.cookie);
  const wafAction = String(req.headers['x-waf-action'] || '').trim().toLowerCase();
  const wafRiskScore = Number(req.headers['x-waf-risk-score'] || 0) || 0;
  if (wafAction === 'block') {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Blocked by Xuying WAF + Arche 3.0');
  }
  if (wafAction === 'static') {
    const l0Sid = sid || crypto.randomBytes(16).toString('hex');
    buildStaticCleanSnapshot(p + u.search, l0Sid).then((htmlBuf) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': SHELL_CSP,
        'x-content-type-options': 'nosniff',
        'x-arche-tier': 'L0-static-clean',
      });
      res.end(htmlBuf);
    }).catch(() => {
      res.writeHead(502); res.end('static snapshot failed');
    });
    return;
  }
  const hdrs = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': SHELL_CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'x-arche-tier': (wafAction === 'shield' || wafRiskScore >= WAF_RISK_SHIELD_THRESHOLD) ? 'L2-xuying-shield' : 'L1-true-blink',
  };
  if (!sid) {
    sid = crypto.randomBytes(16).toString('hex');
    hdrs['set-cookie'] = `split_sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7200`;
  }
  res.writeHead(200, hdrs);
  res.end(buildShellHtml(sid, wafRiskScore, wafAction));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024,
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 3 } },
});

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname !== '/split/ws' && u.pathname !== '/rbi/ws') { socket.destroy(); return; }
  let liveHot = 0;
  for (const s of activeSessions) if (s.state !== 'cold') liveHot++;
  if (liveHot >= MAX_ACTIVE_SESSIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const picked = pickShardSlot();
  if (!picked) { socket.destroy(); return; }
  const { slot, shard } = picked;
  const sid = parseSid(req.headers.cookie) || crypto.randomBytes(16).toString('hex');
  if (socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true);

  wss.handleUpgrade(req, socket, head, (ws) => {
    serverStats.totalConnections++;
    slot.active++;
    if (shard) {
      shard.active++;
      if (shard.active > shard.peakActive) shard.peakActive = shard.active;
    }
    const credStore = getOrCreateCred(sid);
    const startPath = u.searchParams.get('path') || '/';
    const w = Number(u.searchParams.get('w')) || 1280;
    const h = Number(u.searchParams.get('h')) || 800;
    const phCipher = PHANTOM_ON ? phantomEngine.getSessionCipher(sid) : null;
    const acceptLanguage = String(req.headers['accept-language'] || 'zh-CN,zh;q=0.9,en;q=0.8');
    const wsRisk = Number(req.headers['x-waf-risk-score'] || u.searchParams.get('risk') || 0) || 0;
    const wsAct = String(req.headers['x-waf-action'] || u.searchParams.get('act') || '').trim().toLowerCase();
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
    const sess = new TrueBlinkSession({
      sid,
      tabId,
      origin: ORIGIN,
      browser: slot.browser,
      sharedContext: shard ? shard.ctx : null,
      virtualStorage: Boolean(shard),
      credStore,
      phantomCipher: phCipher,
      phantomPerm: phCipher ? phCipher.perm : null,
      phantomFragment: phantomEngine.fragmentTextForAiShield,
      aiShieldLevel,
      wafRiskScore: wsRisk,
      onSecurityAlert: recordSecurityAlert,
      w, h,
      acceptLanguage,
      useBeginFrameControl: USE_BEGIN_FRAME_CONTROL,
      onSend: (buf) => { if (ws.readyState === 1) ws.send(buf, { binary: true }); },
      onDropWs: () => { if (ws.readyState === 1) ws.close(1000, 'idle-dehydrated'); },
      onDownload: (dl) => {
        const tok = crypto.randomBytes(12).toString('hex');
        pendingDownloads.set(tok, Object.assign({ sid, at: Date.now() }, dl));
        return tok;
      },
    });
    activeSessions.add(sess);
    sessionBySid.set(sid, sess);

    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch (e) { return; }
      sess.handleClientMessage(msg);
    });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      slot.active = Math.max(0, slot.active - 1);
      if (shard) {
        shard.active = Math.max(0, shard.active - 1);
        shard.closedSinceGc = (shard.closedSinceGc || 0) + 1;
        if (shard.closedSinceGc >= 8 && shard.active > 0) {
          shard.closedSinceGc = 0;
          const peer = [...activeSessions].find((s) => !s.closed && s !== sess && s.sharedContext === shard.ctx && s.cdp);
          if (peer && peer.cdp) {
            peer.cdp.send('Memory.simulatePressureNotification', { level: 'moderate' }).catch(() => {});
            peer.cdp.send('HeapProfiler.collectGarbage').catch(() => {});
          }
        }
      }
      activeSessions.delete(sess);
      if (sessionBySid.get(sid) === sess) sessionBySid.delete(sid);
      sess.close().then(async () => {
        // When a shard drains back to 0 active tabs after handling load, recycle its BrowserContext
        // so Chromium immediately releases 100% of V8/PartitionAlloc pages back to Linux OS!
        if (shard && shard.active === 0 && shard.peakActive >= 4 && !shard.recycling && slot.browser && slot.browser.connected) {
          shard.recycling = true;
          const oldCtx = shard.ctx;
          try {
            shard.ctx = await slot.browser.createBrowserContext();
            shard.peakActive = 0;
            shard.closedSinceGc = 0;
            if (oldCtx) await oldCtx.close().catch(() => {});
          } catch (e) {
            if (!shard.ctx) shard.ctx = oldCtx;
          } finally {
            shard.recycling = false;
          }
        }
      }).catch(() => {});
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);

    sess.start(startPath).catch((err) => {
      console.error('[arche-3.0] session start failed:', err && err.message || err);
      cleanup();
      if (ws.readyState === 1) ws.close(1011, 'blink session failed');
    });
  });
});

(async () => {
  for (let i = 0; i < BROWSER_POOL_SIZE; i++) {
    pool.push(await launchRasterlessBrowser(i));
  }
  server.listen(PORT, BIND, () => {
    console.log(`[arche-3.0-true-blink] listening on http://${BIND}:${PORT} -> ${ORIGIN} (pool=${BROWSER_POOL_SIZE}, ksm=${Boolean(KSM_PRELOAD_PATH)}, warm=${WARM_FREEZE_MS}ms, cold=${COLD_HIBERNATE_MS}ms)`);
  });
})().catch((e) => { console.error(e); process.exit(1); });
