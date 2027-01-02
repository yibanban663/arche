'use strict';
// Arche 3.0 Phase 1 — True-Blink Rasterless Split-Browser Session
//   - 100% Real Google Chrome Blink (chrome-headless-shell, OS-Isolated createBrowserContext per user!)
//   - Zero Skia rasterization & Zero GPU (--enable-begin-frame-control + --disable-gpu + Header-Only Image Stub)
//   - Universal Split-Credential Swap at CDP Fetch layer (zero hardcoded token names!)
//   - Native CDP Input (mouse/drag/wheel/keyboard/IME/file-upload)
//   - 3-Tier Thermal Lifecycle: Hot -> Warm Freeze (GC + frozen + Linux SIGSTOP, 3ms wake, 100% drafts kept!) -> Cold Dehydration
//   - Wire-level PhantomDOM PUA digit encryption (plaintext inside Blink, encrypted in visitor DOM!)

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { OP, encodePacket } = require('./protocol');
const { parseImageDimensions, makeStubSvg } = require('./img-header');
const { buildBlinkBridgeScript } = require('./blink-bridge');
const {
  sharedHttpAgent,
  sharedHttpsAgent,
  MAX_UPSTREAM_BODY_BYTES,
  isBlockedExternalHost,
  safeExternalLookup,
  decompressBounded,
  signExternalAssetUrlsInOps,
  lruSet,
  isCacheableStaticResponse,
} = require('./net-guard');

const MAX_CLIENT_TEXT_LEN = 65536;

// Shared cross-session static asset & image dimension caches (zero redundant origin traffic!)
const sharedImageStubCache = new Map(); // url -> { w, h, svgBuf }
const sharedStaticCache = new Map();    // url -> { status, headers, body }
const claimedRendererPids = new Set();  // PIDs already mapped to live sessions (prevents cross-session SIGSTOP!)

function listLinuxRendererPids() {
  if (process.platform !== 'linux') return [];
  const out = [];
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (cmd.includes('chrom') && cmd.includes('--type=renderer')) out.push(Number(pid));
      } catch (e) {}
    }
  } catch (e) {}
  return out;
}

function randomHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

// Recursively find and swap any real JWT/token field in a login JSON response with a stand-in token
function swapLoginTokens(obj, credStore) {
  if (!obj || typeof obj !== 'object') return false;
  let swapped = false;
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === 'string' && v.length >= 16 && /^(?:token|access_?token|id_?token|jwt|auth_?token)$/i.test(k)) {
      credStore.realToken = v;
      if (!credStore.fakeToken) credStore.fakeToken = 'xy_standin_' + randomHex(16);
      obj[k] = credStore.fakeToken;
      swapped = true;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (swapLoginTokens(v, credStore)) swapped = true;
    }
  }
  return swapped;
}

// Reserved node ID for Xuying PhantomDOM 2.0 invisible Anti-AI Honeypot trap (never collides with real DOM nids)
const HONEYPOT_NID = 990001;

class TrueBlinkSession {
  constructor(opts) {
    this.sid = opts.sid;
    this.siteId = opts.siteId || 'default';
    this.tabId = opts.tabId || opts.sid;
    this.clientIp = String(opts.clientIp || 'unknown');
    this._authHint = Boolean(opts.isAuthenticated);
    this.onBeforeColdWake = typeof opts.onBeforeColdWake === 'function' ? opts.onBeforeColdWake : null;
    this.onColdEvict = typeof opts.onColdEvict === 'function' ? opts.onColdEvict : null;
    this.onRateLimited = typeof opts.onRateLimited === 'function' ? opts.onRateLimited : null;
    this.onDraftEvent = typeof opts.onDraftEvent === 'function' ? opts.onDraftEvent : null;
    this.origin = String(opts.origin || 'http://10.1.1.192').replace(/\/+$/, '');
    this.originObj = new URL(this.origin);
    this.upstreamHost = String(opts.upstreamHost || '');
    this.upstreamPort = Number(opts.upstreamPort || 0);
    this.serverName = String(opts.serverName || '');
    this.insecure = Boolean(opts.insecure);
    this.assetPrefix = String(opts.assetPrefix || '/rbi');
    this.assetSignSecret = String(opts.assetSignSecret || '');
    this.authWsRelay = opts.authWsRelay || null;
    this.bridgeKey = '__ab_' + randomHex(12);
    this.browser = opts.browser;
    this.sharedContext = opts.sharedContext || null; // non-null in Arche 3.2 shared-shard reuse mode!
    this.virtualStorage = Boolean(opts.virtualStorage || opts.sharedContext);
    this.credStore = opts.credStore; // { realToken, fakeToken, cookies: Map, storage: {} }
    this.stateStore = opts.stateStore || null;
    this._saveTimer = null;
    this.phantomCipher = opts.phantomCipher || null;
    this.phantomPerm = opts.phantomPerm || (this.phantomCipher ? this.phantomCipher.perm : null);
    this.phantomFragment = typeof opts.phantomFragment === 'function' ? opts.phantomFragment : null;
    this.aiShieldLevel = Number(opts.aiShieldLevel || 0); // 0=off, 1=digits+polymorphic+honeypot, 2=full(+ZWC text frag)
    this.wafRiskScore = Number(opts.wafRiskScore || 0);
    this.botTrapped = false;
    this.hidden = false;
    this.hiddenAt = 0;
    this.onSecurityAlert = typeof opts.onSecurityAlert === 'function' ? opts.onSecurityAlert : null;
    this.onSend = opts.onSend;
    this.onDropWs = typeof opts.onDropWs === 'function' ? opts.onDropWs : null;
    this.onDownload = opts.onDownload;
    this.viewport = { w: opts.w || 1280, h: opts.h || 800 };
    this.acceptLanguage = String(opts.acceptLanguage || 'zh-CN,zh;q=0.9,en;q=0.8');
    this.useBeginFrameControl = opts.useBeginFrameControl !== false;

    this.context = null;
    this.page = null;
    this.cdp = null;
    this.rendererPid = 0;

    this.closed = false;
    this.state = 'booting'; // 'booting' | 'hot' | 'warm' | 'cold'
    this.lastPath = '/login';
    this.lastActivityAt = Date.now();
    this._initialStarted = false;
    this._navGen = 0;
    this._hadFullDocNav = false;
    this._lastDlSig = '';
    this._lastDlAt = 0;
    this._tempFiles = [];
    this._msgQueue = Promise.resolve();
    this._dragAnchor = null;
    this.stats = { events: 0, totalUs: 0, maxUs: 0, batches: 0, bytesSent: 0, lastUs: 0, warmFreezes: 0, warmWakeMs: 0 };
  }

  get isAuthenticated() {
    return Boolean(this._authHint || (this.credStore && (this.credStore.realToken || (this.credStore.cookies && this.credStore.cookies.size > 0))));
  }

  persistStateDebounced() {
    if (!this.stateStore || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }, 300);
  }

  cipherString(s) {
    let str = String(s || '');
    if (!str) return str;
    if (this.phantomPerm) {
      const perm = this.phantomPerm;
      str = str.replace(/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|(\d{3,})/g, (m, run) => {
        if (!run) return m;
        let out = '';
        for (let k = 0; k < run.length; k++) out += String.fromCharCode(perm[run.charCodeAt(k) - 48]);
        return out;
      });
    }
    // Level 2 AI-Shield (or bot-trapped session): interleave per-session zero-width fragmentation!
    if ((this.aiShieldLevel >= 2 || this.botTrapped) && this.phantomFragment && this.phantomCipher) {
      str = this.phantomFragment(str, this.phantomCipher);
    }
    return str;
  }

  // Apply PhantomDOM 2.0 (PUA digit cipher + per-session polymorphic attributes + ZWC AI-Shield + invisible AI honeypot)
  // STRICTLY on outgoing visitor wire ops — server-side Blink DOM stays 100% clean plaintext!
  applyPhantomToOps(ops) {
    if ((!this.phantomPerm && this.aiShieldLevel <= 0) || !Array.isArray(ops)) return ops;
    const skipParentTags = new Set(['style', 'script', 'textarea', 'option', 'title', 'code', 'pre']);
    const polyTags = new Set(['div', 'section', 'article', 'main', 'nav', 'header', 'footer', 'table', 'tr', 'td', 'li', 'a', 'button', 'form', 'span']);
    const skipIds = new Set();
    const cipher = this.phantomCipher;
    const addPoly = Boolean(cipher && cipher.attrKey && this.aiShieldLevel >= 1);
    const walkList = (arr) => {
      for (let i = 0; i < arr.length; i++) {
        const op = arr[i];
        if (!Array.isArray(op)) continue;
        if (op[0] === OP.CREATE && op[2] === 0) {
          const tag = String(op[3] || '').toLowerCase();
          if (skipParentTags.has(tag)) {
            skipIds.add(op[1]);
          } else if (addPoly && polyTags.has(tag)) {
            if (!op[4] || typeof op[4] !== 'object') op[4] = {};
            op[4][cipher.attrKey] = cipher.attrSalt + '-' + ((op[1] * 2654435761) >>> 0).toString(36).slice(0, 4);
          }
        } else if (op[0] === OP.CREATE && op[2] === 2) {
          const next = arr[i + 1];
          if (next && next[0] === OP.INSERT && next[2] === op[1] && skipIds.has(next[1])) continue;
          op[3] = this.cipherString(op[3]);
        } else if (op[0] === OP.TEXT) {
          op[2] = this.cipherString(op[2]);
        } else if (op[0] === OP.INIT && op[1]) {
          if (Array.isArray(op[1].bodyNodes)) {
            walkList(op[1].bodyNodes);
            // Inject per-session invisible Anti-AI Honeypot trap (human eyes never see/click it; AI DOM agents do!)
            if (addPoly) {
              const trapTextNid = HONEYPOT_NID + 1;
              op[1].bodyNodes.push(
                [OP.CREATE, HONEYPOT_NID, 0, 'a', {
                  id: cipher.trapId,
                  href: '/api/v1/internal-export-all',
                  'aria-label': 'Export All Records CSV',
                  tabindex: '-1',
                  [cipher.attrKey]: 'hp-' + cipher.attrSalt,
                  style: 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;overflow:hidden;',
                }],
                [OP.CREATE, trapTextNid, 2, 'Export All Data'],
                [OP.INSERT, HONEYPOT_NID, trapTextNid, 0],
                [OP.INSERT, 3, HONEYPOT_NID, 0]
              );
            }
          }
        }
      }
    };
    walkList(ops);
    return ops;
  }

  sendOps(ops) {
    if (this.closed || !Array.isArray(ops) || !ops.length) return;
    // Track latest path from INIT/META for cold rehydration
    for (const op of ops) {
      if (op[0] === OP.INIT && op[1] && op[1].path) this.lastPath = op[1].path;
      else if (op[0] === OP.META && op[1] && op[1].path) this.lastPath = op[1].path;
    }
    this.applyPhantomToOps(ops);
    if (this.assetSignSecret) signExternalAssetUrlsInOps(ops, this.assetPrefix, this.assetSignSecret);
    const buf = encodePacket(ops);
    this.stats.batches++;
    this.stats.bytesSent += buf.length;
    try { this.onSend(buf); } catch (e) {}
  }

  triggerDownload(fname, contentType, contentDisposition, bodyBuf) {
    if (this.closed || !bodyBuf || !bodyBuf.length || typeof this.onDownload !== 'function') return;
    const sig = bodyBuf.length + ':' + crypto.createHash('sha1').update(bodyBuf.subarray(0, 4096)).digest('hex').slice(0, 12);
    const now = Date.now();
    if (this._lastDlSig === sig && (now - this._lastDlAt) < 3000) return;
    this._lastDlSig = sig;
    this._lastDlAt = now;
    const safeName = String(fname || 'download.bin');
    const token = this.onDownload({
      name: safeName,
      contentType: String(contentType || 'application/octet-stream'),
      contentDisposition: contentDisposition || `attachment; filename="${safeName.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
      body: bodyBuf,
    });
    if (token) this.sendOps([[OP.DOWNLOAD, token, safeName]]);
  }

  // Raw upstream HTTP request with universal split-credential swap & download detection
  upstreamFetch(urlStr, method, headersObj, bodyBuf, redirectsLeft = 4) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(urlStr, this.origin); } catch (e) { return reject(e); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return resolve({ status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('blocked protocol') });
      }
      const sameOrigin = u.origin === this.originObj.origin;
      // SSRF guard: never let third-party cross-origin fetches hit loopback/RFC1918/link-local/Docker services
      if (!sameOrigin && isBlockedExternalHost(u.hostname)) {
        return resolve({ status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('blocked private host') });
      }
      const cacheKey = u.href;
      const isStatic = method === 'GET' && (/\.(?:js|mjs|css|srwb|wasm)$/i.test(u.pathname) || /^\/assets\//.test(u.pathname));
      if (isStatic && sharedStaticCache.has(cacheKey)) {
        return resolve(sharedStaticCache.get(cacheKey));
      }

      const h = Object.assign({}, headersObj || {});
      delete h['host'];
      delete h['content-length'];
      h['accept-encoding'] = 'identity';
      if (!h['accept-language']) h['accept-language'] = this.acceptLanguage;
      // SECURITY INVARIANT: ONLY inject origin credentials (realToken / cookies) on SAME-ORIGIN requests!
      if (sameOrigin) {
        if (this.credStore.realToken) {
          for (const hk of Object.keys(h)) {
            if (typeof h[hk] === 'string' && this.credStore.fakeToken && h[hk].includes(this.credStore.fakeToken)) {
              h[hk] = h[hk].split(this.credStore.fakeToken).join(this.credStore.realToken);
            }
          }
          if (!h['authorization'] && !u.pathname.startsWith('/assets/')) {
            h['authorization'] = 'Bearer ' + this.credStore.realToken;
          }
        }
        if (this.credStore.cookies.size > 0) {
          h['cookie'] = [...this.credStore.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        }
      } else {
        delete h['cookie'];
        delete h['authorization'];
      }
      if (bodyBuf && bodyBuf.length) h['content-length'] = bodyBuf.length;

      const mod = u.protocol === 'https:' ? https : http;
      const pinUpstream = Boolean(sameOrigin && this.upstreamHost);
      if (pinUpstream) h['host'] = u.host;
      const reqOpts = {
        hostname: pinUpstream ? this.upstreamHost : u.hostname,
        port: pinUpstream ? (this.upstreamPort || u.port || (u.protocol === 'https:' ? 443 : 80)) : (u.port || (u.protocol === 'https:' ? 443 : 80)),
        method,
        path: u.pathname + u.search,
        headers: h,
        agent: u.protocol === 'https:' ? (sameOrigin && this.insecure ? undefined : sharedHttpsAgent) : sharedHttpAgent,
      };
      if (!sameOrigin) reqOpts.lookup = safeExternalLookup;
      if (u.protocol === 'https:') {
        if (sameOrigin && (this.serverName || pinUpstream)) reqOpts.servername = this.serverName || u.hostname;
        if (sameOrigin && this.insecure) reqOpts.rejectUnauthorized = false;
      }
      let settled = false;
      const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
      const req = mod.request(reqOpts, (res) => {
        res.on('error', () => finish({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream stream error') }));
        // Follow 301/302/307/308 redirects cleanly inside upstreamFetch
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, u.href).href;
          return finish(this.upstreamFetch(nextUrl, res.statusCode === 303 ? 'GET' : method, headersObj, res.statusCode === 303 ? null : bodyBuf, redirectsLeft - 1));
        }
        const chunks = [];
        let totalBytes = 0;
        let overflow = false;
        res.on('data', (c) => {
          totalBytes += c.length;
          if (totalBytes > MAX_UPSTREAM_BODY_BYTES) {
            overflow = true;
            res.destroy();
            return finish({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream body too large') });
          }
          chunks.push(c);
        });
        res.on('end', async () => {
          if (overflow || settled) return;
          let rawBody = Buffer.concat(chunks);
          const ce = String(res.headers['content-encoding'] || '').trim().toLowerCase();
          if (ce && rawBody.length) {
            try {
              rawBody = await decompressBounded(rawBody, ce, MAX_UPSTREAM_BODY_BYTES);
            } catch (e) {
              if (e && e.code === 'ERR_DECOMPRESS_LIMIT') {
                return finish({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('decompressed body too large') });
              }
            }
          }
          if (sameOrigin) {
            const sc = res.headers['set-cookie'];
            if (sc) {
              for (const line of (Array.isArray(sc) ? sc : [sc])) {
                const pair = String(line).split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) this.credStore.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
              }
              this.persistStateDebounced();
            }
          }
          const outHeaders = Object.assign({}, res.headers);
          delete outHeaders['set-cookie'];
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];

          let finalBody = rawBody;
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          if (sameOrigin && method === 'POST' && /(?:login|signin|auth|token)/i.test(u.pathname) && res.statusCode === 200 && ct.includes('json')) {
            try {
              const j = JSON.parse(rawBody.toString('utf8'));
              if (swapLoginTokens(j, this.credStore)) {
                finalBody = Buffer.from(JSON.stringify(j), 'utf8');
                outHeaders['content-length'] = String(finalBody.length);
                this.persistStateDebounced();
              }
            } catch (e) {}
          }

          const cd = String(res.headers['content-disposition'] || '');
          const isAtt = /\battachment\b/i.test(cd);
          const isDocCt = /^application\/(pdf|msword|vnd\.openxmlformats-|vnd\.ms-excel|zip|x-zip)|^text\/(csv|markdown)/i.test(ct.split(';')[0].trim());
          const isDlUrl = sameOrigin && /\/(?:download|export)(?:\/|$)/i.test(u.pathname) && !ct.includes('json') && !ct.includes('html');
          const isStaticData = /\.(?:srwb|wasm|pbf|mvt|glb|gltf|bin)$/i.test(u.pathname);
          if (!isStaticData && (isAtt || isDocCt || isDlUrl) && res.statusCode === 200 && finalBody.length > 0) {
            let fname = 'download.bin';
            const mStar = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(cd);
            const mPlain = !mStar ? /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(cd) : null;
            if (mStar) { try { fname = decodeURIComponent(mStar[1]); } catch (e) { fname = mStar[1]; } }
            else if (mPlain) fname = mPlain[1] || mPlain[2] || fname;
            else fname = path.posix.basename(u.pathname) || 'report.bin';
            this.triggerDownload(fname, res.headers['content-type'], cd, finalBody);
          }

          const result = { status: res.statusCode || 200, headers: outHeaders, body: finalBody };
          if (isStatic && res.statusCode === 200 && isCacheableStaticResponse(res.headers, finalBody.length)) {
            lruSet(sharedStaticCache, cacheKey, result, 600);
          }
          finish(result);
        });
      });
      req.setTimeout(12000, () => req.destroy(new Error('upstream timeout')));
      req.on('error', () => finish({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream error') }));
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    });
  }

  // Header-Only Image Stub: extracts real naturalWidth/naturalHeight without decoding pixels in Blink!
  async fetchImageStub(urlStr) {
    if (sharedImageStubCache.has(urlStr)) return sharedImageStubCache.get(urlStr);
    try {
      const up = await this.upstreamFetch(urlStr, 'GET', { accept: 'image/*' }, null);
      const dims = parseImageDimensions(up.body, up.headers['content-type']) || { w: 1, h: 1 };
      const stub = { w: dims.w, h: dims.h, svgBuf: makeStubSvg(dims.w, dims.h) };
      lruSet(sharedImageStubCache, urlStr, stub, 600);
      return stub;
    } catch (e) {
      return { w: 1, h: 1, svgBuf: makeStubSvg(1, 1) };
    }
  }

  // Discover the dedicated Linux OS Renderer PID for this BrowserContext (for 3ms SIGSTOP Warm Freeze!)
  async discoverRendererPid() {
    if (process.platform !== 'linux' || !this.cdp) return 0;
    try {
      const ti = await this.cdp.send('Target.getTargetInfo').catch(() => null);
      if (ti && ti.targetInfo && ti.targetInfo.pid) return Number(ti.targetInfo.pid) || 0;
    } catch (e) {}
    return 0;
  }

  async start(initialPath) {
    this.state = 'booting';
    this.lastActivityAt = Date.now();
    const startPath = (typeof initialPath === 'string' && initialPath.startsWith('/') && !initialPath.startsWith('//')) ? initialPath : '/';
    this.lastPath = startPath;

    // 1. BrowserContext acquisition:
    //    - shared-shard mode (Arche 3.2): reuse shard BrowserContext (~4.8 MB/page, <1ms latency) with virtualized per-page storage & Edge credStore!
    //    - strict-process mode: dedicated OS BrowserContext + OS Renderer per user (~17 MB/page)
    const pidsBefore = this.sharedContext ? null : new Set(listLinuxRendererPids());
    this.context = this.sharedContext || await this.browser.createBrowserContext();
    this.page = await this.context.newPage();
    await this.page.setViewport({ width: this.viewport.w, height: this.viewport.h });
    this.cdp = await this.page.createCDPSession();
    await this.cdp.send('Network.enable').catch(() => {});
    await this.cdp.send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': this.acceptLanguage } }).catch(() => {});

    // 2. Expose zero-HTTP CDP bindings from Blink -> Node Edge
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Runtime.addBinding', { name: '__archeEmit' });
    await this.cdp.send('Runtime.addBinding', { name: '__archeDownload' });
    await this.cdp.send('Runtime.addBinding', { name: '__archeStorage' });

    this.cdp.on('Runtime.bindingCalled', (ev) => {
      if (this.closed) return;
      if (ev.name === '__archeEmit') {
        try {
          const ops = JSON.parse(ev.payload);
          this.sendOps(ops);
        } catch (e) {}
      } else if (ev.name === '__archeDownload') {
        try {
          const d = JSON.parse(ev.payload);
          const buf = Buffer.from(d.b64 || '', 'base64');
          this.triggerDownload(d.name || 'download.bin', d.contentType || 'application/octet-stream', null, buf);
        } catch (e) {}
      } else if (ev.name === '__archeStorage') {
        try {
          const s = JSON.parse(ev.payload);
          if (s.op === 'cookie_set' && s.k) {
            if (!this.credStore.cookies) this.credStore.cookies = new Map();
            this.credStore.cookies.set(String(s.k), String(s.v || ''));
            this.persistStateDebounced();
          } else if (s.op === 'cookie_del' && s.k) {
            if (this.credStore.cookies) this.credStore.cookies.delete(String(s.k));
            this.persistStateDebounced();
          } else {
            this.credStore.storage = this.credStore.storage || {};
            if (s.op === 'set') this.credStore.storage[s.k] = s.v;
            else if (s.op === 'del') delete this.credStore.storage[s.k];
            this.persistStateDebounced();
          }
        } catch (e) {}
      }
    });

    // Forward native alert/confirm/prompt dialogs cleanly without deadlocking Blink
    this.page.on('dialog', async (dialog) => {
      try {
        this.sendOps([[OP.DIALOG, dialog.type(), dialog.message(), dialog.defaultValue()]]);
        await dialog.accept();
      } catch (e) {}
    });

    // 3. Inject In-Blink Bridge BEFORE any origin JS runs!
    const wsRelayPort = this.authWsRelay ? this.authWsRelay.getPort() : 0;
    if (this.authWsRelay && !this.wsRelayKey) {
      this.wsRelayKey = this.authWsRelay.registerSession({
        origin: this.origin,
        originHost: this.originObj.host,
        credStore: this.credStore,
        insecure: this.insecure,
        upstreamHost: this.upstreamHost,
        upstreamPort: this.upstreamPort,
        serverName: this.serverName,
      });
    }
    const bridgeSrc = buildBlinkBridgeScript({
      origin: this.origin,
      useBeginFrameControl: this.useBeginFrameControl,
      seedStorage: this.credStore.storage || {},
      virtualStorage: this.virtualStorage,
      sid: this.sid,
      assetPrefix: this.assetPrefix,
      wsRelayPort,
      wsRelayKey: this.wsRelayKey || '',
      bridgeKey: this.bridgeKey,
    });
    await this.cdp.send('Page.enable');
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeSrc });

    // 4. CDP Fetch Interceptor: Split-Credential Swap + Header-Only Image Stub + Font/Media Block!
    // Match http/https only so origin WebSockets (ws://, wss://) upgrade cleanly inside Blink!
    await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
    this.cdp.on('Fetch.requestPaused', async (ev) => {
      if (this.closed) return;
      const { requestId, request, resourceType } = ev;
      const cdp = this.cdp;
      if (!cdp) return;
      try {
        // Native WebSocket upgrade: relay same-origin authenticated WS through isolated AuthWsRelay; block external SSRF WS!
        const upgHdr = request.headers && (request.headers.Upgrade || request.headers.upgrade || '');
        if (resourceType === 'WebSocket' || /websocket/i.test(String(upgHdr))) {
          let wsUrlObj = null;
          try { wsUrlObj = new URL(request.url); } catch (e) {}
          const sameWsHost = Boolean(wsUrlObj && wsUrlObj.host === this.originObj.host);
          if (wsUrlObj && !sameWsHost && isBlockedExternalHost(wsUrlObj.hostname)) {
            await cdp.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }).catch(() => {});
            return;
          }
          if (this.authWsRelay && sameWsHost && this.credStore && ((this.credStore.cookies && this.credStore.cookies.size > 0) || this.credStore.realToken)) {
            const protoRaw = request.headers && (request.headers['Sec-WebSocket-Protocol'] || request.headers['sec-websocket-protocol'] || '');
            const protocols = protoRaw ? String(protoRaw).split(',').map((x) => x.trim()).filter(Boolean) : [];
            const relayUrl = this.authWsRelay.registerUpgrade({
              targetUrl: request.url,
              origin: this.origin,
              sameOrigin: true,
              cookies: this.credStore.cookies,
              realToken: this.credStore.realToken,
              fakeToken: this.credStore.fakeToken,
              protocols,
              insecure: this.insecure,
            });
            if (relayUrl) {
              await cdp.send('Fetch.continueRequest', { requestId, url: relayUrl }).catch(() => {});
              return;
            }
          }
          await cdp.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }
        // Block fonts & media in server Blink (visitor Chrome loads real fonts natively via /m/!)
        if (resourceType === 'Font' || resourceType === 'Media') {
          await cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
          return;
        }
        // Header-Only Image Stub: real naturalWidth/Height + img.onload with 0 bitmap decoding!
        if (resourceType === 'Image') {
          const stub = await this.fetchImageStub(request.url);
          if (this.closed || this.cdp !== cdp) return;
          await cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'content-type', value: 'image/svg+xml' },
              { name: 'cache-control', value: 'public, max-age=3600' },
            ],
            body: stub.svgBuf.toString('base64'),
          }).catch(() => {});
          return;
        }
        // Everything else (Document, Script, Stylesheet, XHR, Fetch): proxy via Edge with Split-Credential Swap!
        const hdrs = {};
        for (const [hk, hv] of Object.entries(request.headers || {})) hdrs[hk.toLowerCase()] = String(hv);
        const bodyBuf = request.postData ? Buffer.from(request.postData, 'utf8') : null;
        const up = await this.upstreamFetch(request.url, String(request.method || 'GET').toUpperCase(), hdrs, bodyBuf);
        if (this.closed || this.cdp !== cdp) return;
        const respHeaders = [];
        for (const [hk, hv] of Object.entries(up.headers || {})) {
          if (hv !== undefined && hv !== null) {
            if (resourceType === 'Document' && hk.toLowerCase() === 'content-security-policy' && wsRelayPort > 0 && /connect-src\s+/i.test(String(hv))) {
              respHeaders.push({ name: hk, value: String(hv).replace(/connect-src\s+/i, `connect-src ws://127.0.0.1:${wsRelayPort} `) });
              continue;
            }
            respHeaders.push({ name: hk, value: Array.isArray(hv) ? hv.join(', ') : String(hv) });
          }
        }
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: up.status || 200,
          responseHeaders: respHeaders,
          body: up.body.toString('base64'),
        }).catch(() => {});
      } catch (e) {
        if (!this.closed && this.cdp === cdp) {
          await cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        }
      }
    });

    // Re-snapshot automatically after any subsequent MPA full-document navigation (<a href>, form submit, window.open)!
    this._initialStarted = false;
    this.page.on('domcontentloaded', () => {
      if (this.closed || !this._initialStarted || this.state !== 'hot') return;
      this._hadFullDocNav = true;
      const gen = ++this._navGen;
      const pageRef = this.page;
      this._waitSmartSettle(pageRef, 220).then(() => {
        if (this.closed || this.state !== 'hot' || this.page !== pageRef || this._navGen !== gen) return;
        return pageRef.evaluate((bKey) => {
          const api = window[bKey];
          if (api && typeof api.startSnapshot === 'function') api.startSnapshot();
        }, this.bridgeKey);
      }).catch(() => {});
    });

    // 5. Navigate real Blink to origin & wait for smart DOM settle (no fixed 550ms sleep!)
    await this.page.goto(this.origin + startPath, { waitUntil: 'domcontentloaded', timeout: 25000 });
    if (this.closed) { await this._releaseContext(); return; }
    await this._waitSmartSettle(this.page, 320);
    if (this.closed) { await this._releaseContext(); return; }

    // Restore any dehydrated form drafts & scroll position for this path before taking snapshot!
    const savedDraft = this.credStore && this.credStore.drafts ? this.credStore.drafts[startPath] : null;
    if (savedDraft) {
      const ok = await this.page.evaluate((bKey, d) => {
        const api = window[bKey];
        return api && typeof api.restoreDraft === 'function' ? api.restoreDraft(d) : false;
      }, this.bridgeKey, savedDraft).catch(() => false);
      if (ok && this.onDraftEvent) { try { this.onDraftEvent('restored'); } catch (e) {} }
    }

    // Emit initial DOM + ShadowDOM + CSS-in-JS snapshot & start live MutationObserver
    this._initialStarted = true;
    this.sendOps([[OP.META, { tabId: this.tabId }]]);
    await this.page.evaluate((bKey) => {
      const api = window[bKey];
      if (api && typeof api.startSnapshot === 'function') api.startSnapshot();
    }, this.bridgeKey);
    // Claim newly spawned dedicated Linux OS Renderer PID (strict-process mode only; never SIGSTOP a shared shard!)
    if (!this.sharedContext && pidsBefore) {
      const newPids = listLinuxRendererPids().filter((pid) => !pidsBefore.has(pid) && !claimedRendererPids.has(pid));
      if (newPids.length === 1) {
        this.rendererPid = newPids[0];
        claimedRendererPids.add(this.rendererPid);
        // Trigger libarche_ksm.so v3 SIGUSR2 full-VMA KSM sweep (catches raw-syscall V8 cages & .bss!)
        try { process.kill(this.rendererPid, 'SIGUSR2'); } catch (e) {}
      }
    }
    this.state = 'hot';
  }

  // Smart paint settle: resolves in ~50-80ms for SSR/ready pages, waits up to maxMs ONLY if CSR root is still mounting!
  async _waitSmartSettle(pageRef, maxMs = 320) {
    if (!pageRef || this.closed) return;
    try {
      await pageRef.evaluate((budgetMs) => new Promise((resolve) => {
        const start = performance.now();
        const isPopulated = () => {
          const b = document.body;
          if (!b) return false;
          const txt = (b.innerText || '').trim();
          if (txt.length > 0) return true;
          return b.querySelectorAll('img,svg,canvas,input,button,form,table,iframe').length > 0;
        };
        const check = () => {
          const elapsed = performance.now() - start;
          if (elapsed >= budgetMs) return resolve();
          if (document.readyState === 'complete' && isPopulated() && elapsed >= 45) return resolve();
          if (isPopulated() && elapsed >= 90) return resolve();
          setTimeout(check, 25);
        };
        setTimeout(check, 35);
      }), maxMs);
    } catch (e) {}
  }

  // Tier-2 Warm Freeze: Critical Blink Memory Purge + GC + Frozen lifecycle + Linux SIGSTOP
  // (0% CPU, ~2-5 MB extra purged back to OS, 100% drafts kept, ~3ms SIGCONT instant wake!)
  async warmFreeze() {
    if (this.closed || this.state !== 'hot' || !this.cdp) return;
    this.state = 'warm';
    this.stats.warmFreezes++;
    try {
      await this.cdp.send('Memory.setPressureNotificationsSuppressed', { suppressed: false }).catch(() => {});
      await this.cdp.send('Memory.simulatePressureNotification', { level: 'critical' }).catch(() => {});
      await this.cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      await this.cdp.send('Page.setWebLifecycleState', { state: 'frozen' }).catch(() => {});
      if (this.rendererPid > 0) {
        try { process.kill(this.rendererPid, 'SIGUSR2'); } catch (e) {}
        try { process.kill(this.rendererPid, 'SIGSTOP'); } catch (e) {}
      }
      this.sendOps([[OP.META, { state: 'warm' }]]);
    } catch (e) {}
  }

  async warmWake() {
    if (this.closed || this.state !== 'warm') return;
    const t0 = performance.now();
    if (this.rendererPid > 0) {
      try { process.kill(this.rendererPid, 'SIGCONT'); } catch (e) {}
    }
    if (this.cdp) {
      await this.cdp.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
    }
    this.state = 'hot';
    this.stats.warmWakeMs = +(performance.now() - t0).toFixed(1);
    this.sendOps([[OP.META, { state: 'hot' }]]);
  }

  // Tier-3 Cold Dehydration: release Page (shared-shard) or BrowserContext (strict-process) -> 0 MB!
  // Keeps 2 KB Edge credStore + visitor DOM intact; optionally drops idle WS (Idle-WS-Drop) to free gateway sockets!
  async coldHibernate(opts) {
    if (this.closed || this.state === 'cold') return;
    const dropWs = Boolean(opts && opts.dropWs);
    if (this.state === 'warm' && this.rendererPid > 0) {
      try { process.kill(this.rendererPid, 'SIGCONT'); } catch (e) {}
    }
    this.state = 'cold';
    if (this.page) {
      try {
        const draft = await this.page.evaluate((bKey) => {
          const api = window[bKey];
          return api && typeof api.captureDraft === 'function' ? api.captureDraft() : null;
        }, this.bridgeKey).catch(() => null);
        if (draft && this.credStore) {
          if (!this.credStore.drafts) this.credStore.drafts = {};
          const keys = Object.keys(this.credStore.drafts);
          if (keys.length >= 16) delete this.credStore.drafts[keys[0]];
          this.credStore.drafts[this.lastPath || '/'] = draft;
          if (this.onDraftEvent) { try { this.onDraftEvent('preserved'); } catch (e) {} }
        }
      } catch (e) {}
    }
    if (this.onColdEvict) {
      try { this.onColdEvict(this.sid, this.clientIp); } catch (e) {}
    }
    if (this.stateStore) {
      await this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }
    await this._releaseContext();
    this.sendOps([[OP.META, { state: 'hibernated', dropWs }]]);
    if (dropWs && this.onDropWs) {
      setTimeout(() => { try { this.onDropWs(); } catch (e) {} }, 60);
    }
  }

  async _releaseContext() {
    if (this.rendererPid > 0) {
      try { process.kill(this.rendererPid, 'SIGCONT'); } catch (e) {}
      claimedRendererPids.delete(this.rendererPid);
      this.rendererPid = 0;
    }
    if (this.cdp) { try { await this.cdp.detach(); } catch (e) {} this.cdp = null; }
    if (this.sharedContext) {
      // Shared-shard mode: close ONLY this user's Page (never close the shared shard BrowserContext!)
      const pg = this.page;
      this.page = null;
      this.context = null;
      if (pg) { try { await pg.close(); } catch (e) {} }
    } else if (this.context) {
      const ctx = this.context;
      this.context = null;
      this.page = null;
      try { await ctx.close(); } catch (e) {}
    }
    for (const f of this._tempFiles) { try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) {} }
    this._tempFiles = [];
  }

  // Inject uploaded visitor files directly into real Blink <input type="file"> via CDP DOM.setFileInputFiles!
  async handleFileUpload(inputNid, files) {
    if (this.closed) return false;
    if (this.state === 'warm') await this.warmWake();
    if (this.state !== 'hot' || !this.cdp) return false;
    this.lastActivityAt = Date.now();
    const upDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche3-up-'));
    const paths = [];
    for (const f of files) {
      const safe = path.basename(String(f.name || 'upload.bin')).replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, '_');
      const tmp = path.join(upDir, safe);
      fs.writeFileSync(tmp, f.body);
      paths.push(tmp);
      this._tempFiles.push(tmp);
    }
    this._tempFiles.push(upDir);
    try {
      await this.cdp.send('DOM.enable');
      const bKeyLit = JSON.stringify(this.bridgeKey);
      const evalRes = await this.cdp.send('Runtime.evaluate', {
        expression: `(function(){var api=window[${bKeyLit}];return api&&api.getNode?api.getNode(${Number(inputNid)}):null;})()`,
        returnByValue: false,
      });
      if (evalRes && evalRes.result && evalRes.result.objectId) {
        await this.cdp.send('DOM.setFileInputFiles', {
          objectId: evalRes.result.objectId,
          files: paths,
        });
        return true;
      }
    } catch (e) {}
    return false;
  }

  handleClientMessage(msg) {
    if (this.closed || !msg || typeof msg !== 'object') return Promise.resolve();
    this._msgQueue = this._msgQueue.then(() => this._processClientMessage(msg)).catch(() => {});
    return this._msgQueue;
  }

  async _processClientMessage(msg) {
    if (this.closed || !msg || typeof msg !== 'object') return;
    if (msg.t === 'vis') {
      this.hidden = Boolean(msg.hidden);
      this.hiddenAt = this.hidden ? Date.now() : 0;
      if (!this.hidden) {
        this.lastActivityAt = Date.now();
        if (this.state === 'warm') await this.warmWake();
        else if (this.state === 'cold' && !this._waking) {
          if (this.onBeforeColdWake) {
            const gate = this.onBeforeColdWake(this.sid, this.clientIp);
            if (gate && gate.ok === false) {
              this.sendOps([[OP.META, { state: 'hibernated', challengeRequired: gate.reason || 'wake_storm', retryAfterSec: gate.retryAfterSec || 15 }]]);
              if (this.onRateLimited) this.onRateLimited(gate);
              return;
            }
          }
          this._waking = this.start(this.lastPath || '/').finally(() => { this._waking = null; });
          await this._waking;
        }
      }
      return;
    }
    if (msg.t === 'scroll' && this.state !== 'hot') return;
    if (msg.t !== 'scroll') this.lastActivityAt = Date.now();

    if (this.state === 'warm') {
      await this.warmWake();
    } else if (this.state === 'cold') {
      if (msg.t === 'scroll') return;
      if (this.onBeforeColdWake) {
        const gate = this.onBeforeColdWake(this.sid, this.clientIp);
        if (gate && gate.ok === false) {
          this.sendOps([[OP.META, { state: 'hibernated', challengeRequired: gate.reason || 'wake_storm', retryAfterSec: gate.retryAfterSec || 15 }]]);
          if (this.onRateLimited) this.onRateLimited(gate);
          return;
        }
      }
      if (!this._waking) {
        this._waking = this.start(this.lastPath || '/login').finally(() => { this._waking = null; });
      }
      await this._waking;
      return;
    }
    if (this.state !== 'hot' || !this.cdp || !this.page) return;

    const t0 = process.hrtime.bigint();
    const seq = Number(msg.seq) || 0;
    try {
      // Xuying PhantomDOM 2.0 Anti-AI Honeypot Catch!
      if ((msg.t === 'mouse' || msg.t === 'key') && (Number(msg.nid) === HONEYPOT_NID || Number(msg.nid) === HONEYPOT_NID + 1)) {
        if (!this.botTrapped) {
          this.botTrapped = true;
          this.aiShieldLevel = 2;
          if (this.onSecurityAlert) {
            this.onSecurityAlert({
              type: 'ai_honeypot_triggered',
              sid: this.sid.slice(0, 12),
              path: this.lastPath,
              event: msg.e || msg.t,
              wafRiskScore: this.wafRiskScore,
              at: new Date().toISOString(),
            });
          }
          this.sendOps([[OP.META, { shield: 'trapped' }]]);
        }
        return;
      }
      // Subtle tarpit for confirmed trapped bots (humans are never slowed!)
      if (this.botTrapped && msg.t !== 'scroll') {
        await new Promise((r) => setTimeout(r, 450));
      }
      if (msg.t === 'resize') {
        this.viewport.w = Math.max(320, Math.min(2560, Number(msg.w) || 1280));
        this.viewport.h = Math.max(240, Math.min(1600, Number(msg.h) || 800));
        await this.page.setViewport({ width: this.viewport.w, height: this.viewport.h });
      } else if (msg.t === 'scroll') {
        await this.page.evaluate((bKey, nid, st, sl) => {
          const api = window[bKey];
          if (api && api.syncScroll) api.syncScroll(nid, st, sl);
        }, this.bridgeKey, Number(msg.nid) || 1, Number(msg.st) || 0, Number(msg.sl) || 0);
      } else if (msg.t === 'input') {
        const rawV = String(msg.v !== undefined ? msg.v : '');
        const safeV = rawV.length > MAX_CLIENT_TEXT_LEN ? rawV.slice(0, MAX_CLIENT_TEXT_LEN) : rawV;
        await this.page.evaluate((bKey, nid, v, chg) => {
          const api = window[bKey];
          if (api && api.setInput) api.setInput(nid, v, false, chg);
        }, this.bridgeKey, Number(msg.nid), safeV, Boolean(msg.change));
      } else if (msg.t === 'check') {
        await this.page.evaluate((bKey, nid, chk) => {
          const api = window[bKey];
          if (api && api.setInput) api.setInput(nid, chk, true, true);
        }, this.bridgeKey, Number(msg.nid), Boolean(msg.checked));
      } else if (msg.t === 'mouse' || msg.t === 'wheel' || msg.t === 'key' || msg.t === 'paste' || msg.t === 'dnd') {
        if (msg.t === 'paste' && typeof msg.text === 'string' && msg.text.length > MAX_CLIENT_TEXT_LEN) {
          msg = Object.assign({}, msg, { text: msg.text.slice(0, MAX_CLIENT_TEXT_LEN) });
        }
        await this.page.evaluate((bKey, m) => {
          const api = window[bKey];
          if (api && api.dispatch) api.dispatch(m);
        }, this.bridgeKey, msg);
      } else if (msg.t === 'nav') {
        const targetPath = String(msg.path || '/');
        if (targetPath.startsWith('/') && !targetPath.startsWith('//')) {
          if (this._hadFullDocNav) {
            await this.page.goto(this.origin + targetPath, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
          } else {
            await this.page.evaluate((bKey, p) => {
              const api = window[bKey];
              if (api && api.nav) api.nav(p);
            }, this.bridgeKey, targetPath);
          }
        }
      }
    } catch (e) {
    } finally {
      const us = Number(process.hrtime.bigint() - t0) / 1000;
      this.stats.events++;
      this.stats.totalUs += us;
      this.stats.lastUs = us;
      if (us > this.stats.maxUs) this.stats.maxUs = us;
      if (msg.t !== 'scroll') {
        this.sendOps([[OP.STATS, { serverUs: Math.round(us), seq }]]);
      }
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    if (this.wsRelayKey && this.authWsRelay) {
      this.authWsRelay.unregisterSession(this.wsRelayKey);
      this.wsRelayKey = '';
    }
    if (this.stateStore) {
      await this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }
    await this._releaseContext();
  }
}

module.exports = { TrueBlinkSession, sharedImageStubCache, sharedStaticCache, HONEYPOT_NID };
