'use strict';
// Arche 3.3 Production Iframe-Mux Engine (per-frameId credStore isolation + 6 virtualized surfaces + auto-fallback)
//   Multiplexes up to ~100 isolated user sessions inside 1 Host WebContents + 1 SINGLE CDP Session!
//   Security & Generality Guarantees:
//     1. Per-Frame CDP Fetch Routing (ev.frameId -> slot.credStore): 100% isolated HttpOnly cookies & JWTs!
//     2. Per-Frame Virtualized Storage (localStorage, sessionStorage, document.cookie, BroadcastChannel, IndexedDB)!
//     3. Strips X-Frame-Options & CSP frame-ancestors ONLY for our private server-side mux host (visitor keeps strict CSP)!
//     4. Frame-busting detection: if any origin tries to navigate window.top, auto-blacklists origin & falls back to shared-shard!
//     5. Injects immutable Cache-Control on static JS/CSS so Chrome shares V8 bytecode + CSSOM natively across all frames!
//     6. Empty-Host Context Recycle: when a host drains to 0 slots after handling load, recycles BrowserContext -> 0 leak!

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OP, encodePacket } = require('./protocol');
const { parseImageDimensions, makeStubSvg } = require('./img-header');
const { buildBlinkBridgeScript } = require('./blink-bridge');
const { sharedImageStubCache, sharedStaticCache, HONEYPOT_NID } = require('./blink-session');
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

const muxIncompatibleOrigins = new Set(); // origins detected doing top.location frame-busting -> auto-fallback to shared-shard!

function randomHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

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

class IframeMuxHost {
  constructor(opts) {
    this.id = opts.id;
    this.browser = opts.browser;
    this.origin = String(opts.origin).replace(/\/+$/, '');
    this.originObj = new URL(this.origin);
    this.upstreamHost = String(opts.upstreamHost || '');
    this.upstreamPort = Number(opts.upstreamPort || 0);
    this.serverName = opts.serverName || '';
    this.insecure = Boolean(opts.insecure);
    this.useBeginFrameControl = opts.useBeginFrameControl !== false;
    this.assetPrefix = opts.assetPrefix || '/rbi';
    this.maxSlots = Number(opts.maxSlots || 100);
    this.authWsRelay = opts.authWsRelay || null;
    this.bridgeKey = '__ab_' + randomHex(12);

    this.ctx = null;
    this.page = null;
    this.cdp = null;
    this.mainFrameId = '';
    this.ready = false;
    this.booting = null;
    this.recycling = false;

    this.slots = new Map();          // slotId -> IframeMuxSession
    this.frameIdToSlot = new Map();  // CDP frameId -> IframeMuxSession
    this.parentFrameMap = new Map(); // childFrameId -> parentFrameId
    this.execCtxToFrameId = new Map(); // CDP executionContextId -> frameId (authenticates binding calls!)
    this.lastActiveSlot = null;      // tracks latest interacting slot for dialog attribution
    this.lastUsedAt = Date.now();
    this.peakSlots = 0;
    this._mountLock = Promise.resolve(); // serializes ~2ms iframe create + frameAttached capture to prevent cross-tenant frameId races!
    // Micro-frame event batcher: coalesces concurrent slot events on this host into ONE CDP page.evaluate() call!
    this._batchQueue = [];
    this._batchTimer = null;
    this._batchFlushing = false;
    this.batchStats = { batchesDispatched: 0, eventsBatched: 0 };
    this._unmountsSinceGc = 0;
    this._lastGcAt = 0;
    this.gcRuns = 0;
  }

  enqueueSlotAction(slot, action) {
    return new Promise((resolve) => {
      if (!this.page || !this.ready || this.recycling || !slot || slot.closed) return resolve();
      this._batchQueue.push({ slotId: slot.slotId, action, resolve });
      if (this._batchQueue.length >= 64) {
        if (this._batchTimer) { clearTimeout(this._batchTimer); this._batchTimer = null; }
        this._flushActionBatch();
      } else if (!this._batchTimer && !this._batchFlushing) {
        this._batchTimer = setTimeout(() => {
          this._batchTimer = null;
          this._flushActionBatch();
        }, 4);
      }
    });
  }

  async _flushActionBatch() {
    if (this._batchFlushing) return;
    this._batchFlushing = true;
    try {
      while (this._batchQueue.length > 0) {
        const batch = this._batchQueue.splice(0, 128);
        if (!this.page || !this.ready || this.recycling) {
          for (const item of batch) item.resolve();
          continue;
        }
        const payload = batch.map((item) => [item.slotId, item.action]);
        this.batchStats.batchesDispatched++;
        this.batchStats.eventsBatched += payload.length;
        try {
          await this.page.evaluate((items, bKey) => {
            for (let i = 0; i < items.length; i++) {
              const sid = items[i][0];
              const act = items[i][1];
              try {
                const ifr = document.getElementById('arche_slot_' + sid);
                if (!ifr) continue;
                if (act.t === 'resize') {
                  ifr.style.width = act.w + 'px';
                  ifr.style.height = act.h + 'px';
                } else if (act.t === 'nav_url') {
                  ifr.src = act.url;
                } else {
                  const w = ifr.contentWindow;
                  const api = w && w[bKey];
                  if (!api) continue;
                  if (act.t === 'input') {
                    if (api.setInput) api.setInput(act.nid, act.v, false, act.chg);
                  } else if (act.t === 'check') {
                    if (api.setInput) api.setInput(act.nid, act.chk, true, true);
                  } else if (act.t === 'scroll') {
                    if (api.syncScroll) api.syncScroll(act.nid, act.st, act.sl);
                  } else if (act.t === 'nav_spa') {
                    if (api.nav) api.nav(act.p);
                  } else if (act.t === 'dispatch') {
                    if (api.dispatch) api.dispatch(act.m);
                  }
                }
              } catch (e) {}
            }
          }, payload, this.bridgeKey);
        } catch (e) {}
        for (const item of batch) item.resolve();
      }
    } finally {
      this._batchFlushing = false;
      if (this._batchQueue.length > 0 && !this._batchTimer) {
        this._batchTimer = setTimeout(() => {
          this._batchTimer = null;
          this._flushActionBatch();
        }, 4);
      }
    }
  }

  get activeCount() {
    return this.slots.size;
  }

  resolveSlotForFrame(frameId) {
    let cur = frameId;
    for (let depth = 0; depth < 8 && cur; depth++) {
      const s = this.frameIdToSlot.get(cur);
      if (s) return s;
      cur = this.parentFrameMap.get(cur);
    }
    return null;
  }

  async ensureBooted() {
    if (this.ready && this.page && this.cdp) return;
    if (this.booting) return this.booting;
    this.booting = this._boot().finally(() => { this.booting = null; });
    return this.booting;
  }

  async _boot() {
    this.ctx = await this.browser.createBrowserContext();
    this.page = await this.ctx.newPage();
    await this.page.setViewport({ width: 1280, height: 800 });
    this.cdp = await this.page.createCDPSession();

    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Network.enable').catch(() => {});

    // Single shared CDP binding for ALL ~100 multiplexed frames!
    await this.cdp.send('Runtime.addBinding', { name: '__archeMuxEmit' });
    await this.cdp.send('Runtime.addBinding', { name: '__archeMuxDownload' });
    await this.cdp.send('Runtime.addBinding', { name: '__archeMuxStorage' });

    // Track executionContextId -> frameId so Runtime.bindingCalled NEVER trusts attacker-controlled slotId!
    this.cdp.on('Runtime.executionContextCreated', (ev) => {
      const ctx = ev && ev.context;
      const fid = ctx && ctx.auxData && ctx.auxData.frameId;
      if (ctx && ctx.id && fid) this.execCtxToFrameId.set(ctx.id, fid);
    });
    this.cdp.on('Runtime.executionContextDestroyed', (ev) => {
      if (ev && ev.executionContextId) this.execCtxToFrameId.delete(ev.executionContextId);
    });
    this.cdp.on('Runtime.executionContextsCleared', () => {
      this.execCtxToFrameId.clear();
    });

    this.cdp.on('Runtime.bindingCalled', (ev) => {
      try {
        const pair = JSON.parse(ev.payload);
        if (!Array.isArray(pair) || pair.length < 2) return;
        // Strict caller authentication via CDP executionContextId -> frameId -> slot!
        // Prevents a compromised iframe from spoofing another slot's slotId in pair[0]!
        const callerFrameId = this.execCtxToFrameId.get(ev.executionContextId);
        const callerSlot = callerFrameId ? this.resolveSlotForFrame(callerFrameId) : null;
        if (!callerSlot || callerSlot.closed || callerSlot.slotId !== String(pair[0])) return;
        const slot = callerSlot;
        if (ev.name === '__archeMuxEmit') {
          slot.sendOps(pair[1]);
        } else if (ev.name === '__archeMuxDownload') {
          const d = pair[1] || {};
          slot.triggerDownload(d.name || 'download.bin', d.contentType || 'application/octet-stream', null, Buffer.from(d.b64 || '', 'base64'));
        } else if (ev.name === '__archeMuxStorage') {
          const s = pair[1] || {};
          if (s.op === 'cookie_set' && s.k) {
            if (!slot.credStore.cookies) slot.credStore.cookies = new Map();
            slot.credStore.cookies.set(String(s.k), String(s.v || ''));
            slot.persistStateDebounced();
          } else if (s.op === 'cookie_del' && s.k) {
            if (slot.credStore.cookies) slot.credStore.cookies.delete(String(s.k));
            slot.persistStateDebounced();
          } else {
            slot.credStore.storage = slot.credStore.storage || {};
            if (s.op === 'set') slot.credStore.storage[s.k] = s.v;
            else if (s.op === 'del') delete slot.credStore.storage[s.k];
            slot.persistStateDebounced();
          }
        }
      } catch (e) {}
    });

    this.cdp.on('Page.frameAttached', (ev) => {
      if (ev.frameId && ev.parentFrameId) {
        this.parentFrameMap.set(ev.frameId, ev.parentFrameId);
      }
    });

    this.cdp.on('Page.frameDetached', (ev) => {
      if (ev.frameId) {
        this.parentFrameMap.delete(ev.frameId);
        this.frameIdToSlot.delete(ev.frameId);
      }
    });

    // Re-snapshot automatically after any MPA full-document navigation inside a mux iframe!
    this.cdp.on('Page.frameStoppedLoading', (ev) => {
      const slot = ev.frameId ? this.frameIdToSlot.get(ev.frameId) : null;
      if (!slot || slot.closed || !slot._initialStarted || slot.state !== 'hot') return;
      slot._hadFullDocNav = true;
      const gen = ++slot._navGen;
      setTimeout(() => {
        if (slot.closed || slot.state !== 'hot' || slot._navGen !== gen) return;
        slot.startSnapshot().catch(() => {});
      }, 90);
    });

    // Detect origin frame-busting (if an iframe attempts to navigate window.top!)
    this.cdp.on('Page.frameRequestedNavigation', (ev) => {
      if (ev.frameId === this.mainFrameId && ev.url && !ev.url.includes('/__arche_mux_host')) {
        muxIncompatibleOrigins.add(this.origin);
        this.cdp.send('Page.stopLoading').catch(() => {});
      }
    });

    // Forward native alert/confirm/prompt dialogs to the triggering slot without deadlocking the shared host!
    this.page.on('dialog', async (dialog) => {
      try {
        const target = (this.lastActiveSlot && !this.lastActiveSlot.closed)
          ? this.lastActiveSlot
          : (this.slots.size === 1 ? this.slots.values().next().value : null);
        if (target) {
          target.sendOps([[OP.DIALOG, dialog.type(), dialog.message(), dialog.defaultValue()]]);
        }
        await dialog.accept();
      } catch (e) {}
    });

    // Inject ONE bridge script for ALL frames (top host + all multiplexed subframes!)
    const wsRelayPort = this.authWsRelay ? this.authWsRelay.getPort() : 0;
    const bridgeSrc = buildBlinkBridgeScript({
      origin: this.origin,
      useBeginFrameControl: this.useBeginFrameControl,
      virtualStorage: true,
      muxMode: true,
      assetPrefix: this.assetPrefix,
      wsRelayPort,
      bridgeKey: this.bridgeKey,
    });
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeSrc });

    // Single CDP Fetch interceptor routing EVERY request by ev.frameId -> slot.credStore!
    await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
    const cdpRef = this.cdp;
    cdpRef.on('Fetch.requestPaused', async (ev) => {
      if (this.cdp !== cdpRef) return;
      const { requestId, request, resourceType, frameId } = ev;
      try {
        // Synthetic same-origin empty host document (matches both http: and auto-upgraded https:!)
        if (request.url === `${this.origin}/__arche_mux_host` ||
            (request.url.endsWith('/__arche_mux_host') && (() => { try { return new URL(request.url).host === this.originObj.host; } catch { return false; } })())) {
          await cdpRef.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from('<!doctype html><html><head></head><body style="margin:0;padding:0"></body></html>', 'utf8').toString('base64'),
          }).catch(() => {});
          return;
        }
        const upgHdr = request.headers && (request.headers.Upgrade || request.headers.upgrade || '');
        if (resourceType === 'WebSocket' || /websocket/i.test(String(upgHdr))) {
          let wsUrlObj = null;
          try { wsUrlObj = new URL(request.url); } catch (e) {}
          const sameWsHost = Boolean(wsUrlObj && wsUrlObj.host === this.originObj.host);
          if (wsUrlObj && !sameWsHost && isBlockedExternalHost(wsUrlObj.hostname)) {
            await cdpRef.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }).catch(() => {});
            return;
          }
          const wsSlot = this.resolveSlotForFrame(frameId);
          const wsCred = wsSlot && wsSlot.credStore;
          if (this.authWsRelay && sameWsHost && wsCred && ((wsCred.cookies && wsCred.cookies.size > 0) || wsCred.realToken)) {
            const protoRaw = request.headers && (request.headers['Sec-WebSocket-Protocol'] || request.headers['sec-websocket-protocol'] || '');
            const protocols = protoRaw ? String(protoRaw).split(',').map((x) => x.trim()).filter(Boolean) : [];
            const relayUrl = this.authWsRelay.registerUpgrade({
              targetUrl: request.url,
              origin: this.origin,
              sameOrigin: true,
              cookies: wsCred.cookies,
              realToken: wsCred.realToken,
              fakeToken: wsCred.fakeToken,
              protocols,
              insecure: this.insecure,
            });
            if (relayUrl) {
              await cdpRef.send('Fetch.continueRequest', { requestId, url: relayUrl }).catch(() => {});
              return;
            }
          }
          await cdpRef.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }
        if (resourceType === 'Font' || resourceType === 'Media') {
          await cdpRef.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
          return;
        }
        const slot = this.resolveSlotForFrame(frameId);
        if (resourceType === 'Image') {
          const stub = await this._fetchImageStub(request.url, slot);
          if (this.cdp !== cdpRef) return;
          await cdpRef.send('Fetch.fulfillRequest', {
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
        const hdrs = {};
        for (const [hk, hv] of Object.entries(request.headers || {})) hdrs[hk.toLowerCase()] = String(hv);
        const bodyBuf = request.postData ? Buffer.from(request.postData, 'utf8') : null;
        const up = await this._upstreamFetch(request.url, String(request.method || 'GET').toUpperCase(), hdrs, bodyBuf, slot, 4, resourceType === 'Document');
        if (this.cdp !== cdpRef) return;

        const respHeaders = [];
        const isDoc = resourceType === 'Document';
        const isStaticAsset = request.method === 'GET' && /\.(?:js|mjs|css)(\?|$)/i.test(request.url);
        let hasCacheCtrl = false;
        for (const [hk, hv] of Object.entries(up.headers || {})) {
          if (hv === undefined || hv === null) continue;
          const kl = hk.toLowerCase();
          // Strip framing restrictions ONLY inside our private server-side Blink host!
          if (isDoc && kl === 'x-frame-options') continue;
          if (isDoc && kl === 'content-security-policy') {
            let cleanedCsp = String(hv).replace(/frame-ancestors[^;]*(;|$)/gi, '').trim();
            if (wsRelayPort > 0 && /connect-src\s+/i.test(cleanedCsp)) {
              cleanedCsp = cleanedCsp.replace(/connect-src\s+/i, `connect-src ws://127.0.0.1:${wsRelayPort} `);
            }
            if (cleanedCsp) respHeaders.push({ name: hk, value: cleanedCsp });
            continue;
          }
          if (isStaticAsset && kl === 'cache-control') {
            respHeaders.push({ name: 'cache-control', value: 'public, max-age=31536000, immutable' });
            hasCacheCtrl = true;
            continue;
          }
          respHeaders.push({ name: hk, value: Array.isArray(hv) ? hv.join(', ') : String(hv) });
        }
        if (isStaticAsset && !hasCacheCtrl && up.status === 200) {
          respHeaders.push({ name: 'cache-control', value: 'public, max-age=31536000, immutable' });
        }

        // On subsequent MPA full-document navigation inside a mux iframe, deliver a one-time non-enumerable mailbox
        // keyed by unguessable per-host bridgeKey + slotId, immediately deleted by addScriptToEvaluateOnNewDocument!
        if (isDoc && slot && !slot.closed && frameId === slot.frameId && slot._initialStarted && this.page && this.ready) {
          const reBoot = '__arche_mux__:' + JSON.stringify({
            slotId: slot.slotId,
            sid: slot.sid,
            seedStorage: (slot.credStore && slot.credStore.storage) || {},
            wsRelayKey: slot.wsRelayKey || '',
          });
          const mailKey = `${this.bridgeKey}_${slot.slotId}`;
          await this.page.evaluate((mk, bn) => {
            Object.defineProperty(window, mk, { value: bn, configurable: true, enumerable: false, writable: true });
          }, mailKey, reBoot).catch(() => {});
        }

        await cdpRef.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: up.status || 200,
          responseHeaders: respHeaders,
          body: up.body.toString('base64'),
        }).catch(() => {});
      } catch (e) {
        if (this.cdp === cdpRef) {
          await cdpRef.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(() => {});
        }
      }
    });

    await this.page.goto(`${this.origin}/__arche_mux_host`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    const tree = await this.cdp.send('Page.getFrameTree');
    this.mainFrameId = tree && tree.frameTree && tree.frameTree.frame ? tree.frameTree.frame.id : '';
    this.ready = true;
  }

  _upstreamFetch(urlStr, method, headersObj, bodyBuf, slot, redirectsLeft = 4, isDocument = false) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(urlStr, this.origin); } catch (e) { return reject(e); }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return resolve({ status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('blocked protocol') });
      }
      const sameOrigin = u.origin === this.originObj.origin;
      if (!sameOrigin && isBlockedExternalHost(u.hostname)) {
        return resolve({ status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('blocked private host') });
      }
      const cacheKey = u.href;
      const isStatic = method === 'GET' && (/\.(?:js|mjs|css|srwb|wasm)$/i.test(u.pathname) || /^\/assets\//.test(u.pathname));
      if (isStatic && sharedStaticCache.has(cacheKey)) {
        return resolve(sharedStaticCache.get(cacheKey));
      }

      const cred = slot ? slot.credStore : null;
      const h = Object.assign({}, headersObj || {});
      delete h['host'];
      delete h['content-length'];
      h['accept-encoding'] = 'identity';
      if (!h['accept-language']) h['accept-language'] = (slot && slot.acceptLanguage) || 'zh-CN,zh;q=0.9,en;q=0.8';

      if (sameOrigin && cred) {
        if (cred.realToken) {
          for (const hk of Object.keys(h)) {
            if (typeof h[hk] === 'string' && cred.fakeToken && h[hk].includes(cred.fakeToken)) {
              h[hk] = h[hk].split(cred.fakeToken).join(cred.realToken);
            }
          }
          if (!h['authorization'] && !u.pathname.startsWith('/assets/')) {
            h['authorization'] = 'Bearer ' + cred.realToken;
          }
        }
        if (cred.cookies && cred.cookies.size > 0) {
          h['cookie'] = [...cred.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        } else {
          delete h['cookie'];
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
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, u.href).href;
          return finish(this._upstreamFetch(nextUrl, res.statusCode === 303 ? 'GET' : method, headersObj, res.statusCode === 303 ? null : bodyBuf, slot, redirectsLeft - 1, isDocument));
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
          let newlyAuthed = false;
          if (sameOrigin && cred) {
            const sc = res.headers['set-cookie'];
            if (sc) {
              const hadCookies = cred.cookies && cred.cookies.size > 0;
              for (const line of (Array.isArray(sc) ? sc : [sc])) {
                const pair = String(line).split(';')[0];
                const eq = pair.indexOf('=');
                if (eq > 0) cred.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
              }
              if (!hadCookies && cred.cookies.size > 0) newlyAuthed = true;
              if (slot) slot.persistStateDebounced();
            }
          }
          const outHeaders = Object.assign({}, res.headers);
          delete outHeaders['set-cookie'];
          delete outHeaders['content-encoding'];
          delete outHeaders['transfer-encoding'];

          let finalBody = rawBody;
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          if (sameOrigin && cred && method === 'POST' && /(?:login|signin|auth|token)/i.test(u.pathname) && res.statusCode === 200 && ct.includes('json')) {
            try {
              const j = JSON.parse(rawBody.toString('utf8'));
              if (swapLoginTokens(j, cred)) {
                newlyAuthed = true;
                finalBody = Buffer.from(JSON.stringify(j), 'utf8');
                outHeaders['content-length'] = String(finalBody.length);
                if (slot) slot.persistStateDebounced();
              }
            } catch (e) {}
          }
          if (newlyAuthed && slot && typeof slot.onAuthAcquired === 'function') {
            try { slot.onAuthAcquired(slot); } catch (e) {}
          }

          if (slot) {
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
              slot.triggerDownload(fname, res.headers['content-type'], cd, finalBody);
            }
          }

          const result = { status: res.statusCode || 200, headers: outHeaders, body: finalBody };
          if (isStatic && res.statusCode === 200 && isCacheableStaticResponse(res.headers, finalBody.length)) {
            lruSet(sharedStaticCache, cacheKey, result, 600);
          }
          finish(result);
        });
      });
      const timeoutMs = (sameOrigin || isDocument) ? 12000 : 4000;
      req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
      req.on('error', () => finish({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from('upstream error') }));
      if (bodyBuf && bodyBuf.length) req.write(bodyBuf);
      req.end();
    });
  }

  async _fetchImageStub(urlStr, slot) {
    if (sharedImageStubCache.has(urlStr)) return sharedImageStubCache.get(urlStr);
    try {
      const up = await this._upstreamFetch(urlStr, 'GET', { accept: 'image/*' }, null, slot);
      const dims = parseImageDimensions(up.body, up.headers['content-type']) || { w: 1, h: 1 };
      const stub = { w: dims.w, h: dims.h, svgBuf: makeStubSvg(dims.w, dims.h) };
      lruSet(sharedImageStubCache, urlStr, stub, 600);
      return stub;
    } catch (e) {
      return { w: 1, h: 1, svgBuf: makeStubSvg(1, 1) };
    }
  }

  async mountSlot(slot, startPath) {
    // Wait out any in-flight host context recycle before booting/mounting
    for (let w = 0; w < 20 && this.recycling; w++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await this.ensureBooted();
    if (slot.closed) return;
    this.slots.set(slot.slotId, slot);
    if (this.slots.size > this.peakSlots) this.peakSlots = this.slots.size;

    // Step 1: Serialize iframe creation + Page.frameAttached capture per host (~2ms critical section)
    // so concurrent mountSlot() calls NEVER cross-wire frameId -> wrong user's credStore!
    if (this.authWsRelay && !slot.wsRelayKey) {
      slot.wsRelayKey = this.authWsRelay.registerSession({
        origin: this.origin,
        originHost: this.originObj.host,
        credStore: slot.credStore,
        insecure: this.insecure,
        upstreamHost: this.upstreamHost,
        upstreamPort: this.upstreamPort,
        serverName: this.serverName,
      });
    }
    const bootPayload = '__arche_mux__:' + JSON.stringify({
      slotId: slot.slotId,
      sid: slot.sid,
      seedStorage: slot.credStore.storage || {},
      wsRelayKey: slot.wsRelayKey || '',
    });

    const attachOne = async () => {
      if (slot.closed) return '';
      if (!this.cdp || !this.page || !this.ready) await this.ensureBooted();
      if (slot.closed || !this.cdp || !this.page) return '';
      const attachedPromise = new Promise((resolve) => {
        const handler = (ev) => {
          if (ev.parentFrameId === this.mainFrameId && !this.frameIdToSlot.has(ev.frameId)) {
            this.cdp.off('Page.frameAttached', handler);
            clearTimeout(t);
            resolve(ev.frameId);
          }
        };
        const t = setTimeout(() => { this.cdp.off('Page.frameAttached', handler); resolve(''); }, 5000);
        this.cdp.on('Page.frameAttached', handler);
      });

      await this.page.evaluate((slotId, bootName, w, h) => {
        const ifr = document.createElement('iframe');
        ifr.id = 'arche_slot_' + slotId;
        ifr.name = bootName;
        ifr.style.cssText = `position:fixed;left:0;top:0;width:${w}px;height:${h}px;border:0;`;
        document.body.appendChild(ifr);
      }, slot.slotId, bootPayload, slot.viewport.w, slot.viewport.h);

      const fid = await attachedPromise;
      if (fid && !slot.closed) {
        slot.frameId = fid;
        this.frameIdToSlot.set(fid, slot);
      }
      return fid;
    };

    const prevLock = this._mountLock;
    let releaseLock;
    this._mountLock = new Promise((r) => { releaseLock = r; });
    await prevLock;
    try {
      await attachOne();
    } finally {
      releaseLock();
    }
    // Critical: if visitor disconnected mid-mount, actively unmount so ZERO orphan iframe or wsRelayKey leaks!
    if (slot.closed) {
      await this.unmountSlot(slot).catch(() => {});
      return;
    }

    // Step 2: Navigate the bound iframe via relative path (matches host protocol even if Chrome upgraded http -> https!)
    // Progressive First-Paint: poll readyState & DOM population immediately instead of blocking 12s on slow third-party onload trackers!
    this.lastUsedAt = Date.now();
    const targetUrl = String(startPath || '/').startsWith('/') ? String(startPath || '/') : ('/' + String(startPath || ''));
    await this.page.evaluate((slotId, url) => {
      return new Promise((resolve) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        if (!ifr) return resolve(false);
        let done = false;
        let populatedAt = 0;
        let loadedAt = 0;
        const fin = () => { if (!done) { done = true; clearInterval(poller); clearTimeout(hardTimer); resolve(true); } };
        const hardTimer = setTimeout(fin, 4800);
        const poller = setInterval(() => {
          if (done) return;
          try {
            const w = ifr.contentWindow;
            const doc = ifr.contentDocument;
            const href = w && w.location && w.location.href;
            if (!doc || !href || href === 'about:blank') return;
            const rs = doc.readyState;
            const b = doc.body;
            const populated = Boolean(b && (
              (b.innerText || '').trim().length >= 20 ||
              b.querySelectorAll('a,p,h1,h2,h3,img,svg,canvas,input,button,form,table').length >= 6
            ));
            const now = performance.now();
            if (populated && !populatedAt) populatedAt = now;
            if (loadedAt && (now - loadedAt >= 60 || (populated && now - loadedAt >= 15))) return fin();
            if ((rs === 'interactive' || rs === 'complete') && populatedAt && (now - populatedAt >= 50)) return fin();
          } catch (e) {}
        }, 20);
        ifr.onload = () => {
          if (!loadedAt) loadedAt = performance.now();
        };
        ifr.src = url;
      });
    }, slot.slotId, targetUrl);
    if (slot.closed) {
      await this.unmountSlot(slot).catch(() => {});
    }
  }

  async unmountSlot(slot) {
    this.slots.delete(slot.slotId);
    if (slot.frameId) this.frameIdToSlot.delete(slot.frameId);
    if (slot.wsRelayKey && this.authWsRelay) {
      this.authWsRelay.unregisterSession(slot.wsRelayKey);
      slot.wsRelayKey = '';
    }
    if (this.page && this.ready) {
      await this.page.evaluate((slotId) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        if (ifr) {
          try { ifr.src = 'about:blank'; } catch (e) {}
          ifr.remove();
        }
      }, slot.slotId).catch(() => {});
    }
    // Recycle empty host BrowserContext once all slots drain -> 100% OS memory reclaim!
    // Mark recycling synchronously BEFORE awaiting destroy() so pickMuxHost never hands out a dying host!
    this.lastUsedAt = Date.now();
    this._unmountsSinceGc++;
    if (this.slots.size === 0 && this.peakSlots >= 4 && !this.recycling && this.browser && this.browser.connected) {
      await this.destroy(true);
    } else if (this.slots.size > 0 && this._unmountsSinceGc >= 20 && (this.lastUsedAt - this._lastGcAt) >= 15000 && this.cdp && this.ready && !this.recycling) {
      // Periodic gentle GC + moderate pressure hint so long-lived hosts return freed iframe heap pages to Linux OS!
      this._unmountsSinceGc = 0;
      this._lastGcAt = this.lastUsedAt;
      this.gcRuns++;
      const cdpRef = this.cdp;
      cdpRef.send('Memory.simulatePressureNotification', { level: 'moderate' }).catch(() => {});
      cdpRef.send('HeapProfiler.collectGarbage').catch(() => {});
    }
  }

  async destroy(onlyIfEmpty = false) {
    if (this.recycling) return;
    if (onlyIfEmpty && this.slots.size > 0) return;
    this.recycling = true;
    if (onlyIfEmpty && this.slots.size > 0) {
      this.recycling = false;
      return;
    }
    const oldCtx = this.ctx;
    const oldCdp = this.cdp;
    this.ctx = null;
    this.page = null;
    this.cdp = null;
    this.ready = false;
    this.peakSlots = 0;
    if (this._batchTimer) { clearTimeout(this._batchTimer); this._batchTimer = null; }
    if (this._batchQueue.length) {
      const pending = this._batchQueue.splice(0, this._batchQueue.length);
      for (const item of pending) { try { item.resolve(); } catch (e) {} }
    }
    this.frameIdToSlot.clear();
    this.parentFrameMap.clear();
    this.execCtxToFrameId.clear();
    try { if (oldCdp) await oldCdp.detach().catch(() => {}); } catch (e) {}
    try { if (oldCtx) await oldCtx.close().catch(() => {}); } catch (e) {}
    this.recycling = false;
  }
}

class IframeMuxSession {
  constructor(opts) {
    this.sid = opts.sid;
    this.siteId = opts.siteId || 'default';
    this.tabId = opts.tabId || (opts.sid + ':' + randomHex(4));
    this.slotId = 's_' + randomHex(6);
    this.clientIp = String(opts.clientIp || 'unknown');
    this._authHint = Boolean(opts.isAuthenticated);
    this.onBeforeColdWake = typeof opts.onBeforeColdWake === 'function' ? opts.onBeforeColdWake : null;
    this.onColdEvict = typeof opts.onColdEvict === 'function' ? opts.onColdEvict : null;
    this.onRateLimited = typeof opts.onRateLimited === 'function' ? opts.onRateLimited : null;
    this.onDraftEvent = typeof opts.onDraftEvent === 'function' ? opts.onDraftEvent : null;
    this.onAuthAcquired = typeof opts.onAuthAcquired === 'function' ? opts.onAuthAcquired : null;
    this.assetSignSecret = String(opts.assetSignSecret || '');
    this._tempFiles = [];
    this.host = opts.host;
    this.origin = this.host.origin;
    this.credStore = opts.credStore;
    this.stateStore = opts.stateStore || null;
    this.phantomCipher = opts.phantomCipher || null;
    this.phantomPerm = opts.phantomPerm || (this.phantomCipher ? this.phantomCipher.perm : null);
    this.phantomFragment = typeof opts.phantomFragment === 'function' ? opts.phantomFragment : null;
    this.aiShieldLevel = Number(opts.aiShieldLevel || 0);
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

    this.frameId = '';
    this.rendererPid = 0;
    this.closed = false;
    this.state = 'booting';
    this.lastPath = '/';
    this.lastActivityAt = Date.now();
    this._initialStarted = false;
    this._navGen = 0;
    this._hadFullDocNav = false;
    this._saveTimer = null;
    this._lastDlSig = '';
    this._lastDlAt = 0;
    this._msgQueue = Promise.resolve();
    this.stats = { events: 0, totalUs: 0, maxUs: 0, batches: 0, bytesSent: 0, lastUs: 0, warmFreezes: 0, warmWakeMs: 0 };
  }

  // Live authentication promotion: as soon as user acquires a Cookie or JWT mid-session, immediately protect under 80% Auth-Pool SLA!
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
    if ((this.aiShieldLevel >= 2 || this.botTrapped) && this.phantomFragment && this.phantomCipher) {
      str = this.phantomFragment(str, this.phantomCipher);
    }
    return str;
  }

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
          if (skipParentTags.has(tag)) skipIds.add(op[1]);
          else if (addPoly && polyTags.has(tag)) {
            if (!op[4] || typeof op[4] !== 'object') op[4] = {};
            op[4][cipher.attrKey] = cipher.attrSalt + '-' + ((op[1] * 2654435761) >>> 0).toString(36).slice(0, 4);
          }
        } else if (op[0] === OP.CREATE && op[2] === 2) {
          const next = arr[i + 1];
          if (next && next[0] === OP.INSERT && next[2] === op[1] && skipIds.has(next[1])) continue;
          op[3] = this.cipherString(op[3]);
        } else if (op[0] === OP.TEXT) {
          op[2] = this.cipherString(op[2]);
        } else if (op[0] === OP.INIT && op[1] && Array.isArray(op[1].bodyNodes)) {
          walkList(op[1].bodyNodes);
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
    };
    walkList(ops);
    return ops;
  }

  sendOps(ops) {
    if (this.closed || !Array.isArray(ops) || !ops.length) return;
    for (const op of ops) {
      if (op[0] === OP.INIT && op[1] && op[1].path) this.lastPath = op[1].path;
      else if (op[0] === OP.META && op[1] && op[1].path) this.lastPath = op[1].path;
    }
    this.applyPhantomToOps(ops);
    if (this.assetSignSecret) signExternalAssetUrlsInOps(ops, this.host.assetPrefix, this.assetSignSecret);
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

  async captureLivePath() {
    if (this.closed || !this.host || !this.host.page || !this.host.ready) return this.lastPath || '/';
    try {
      const live = await this.host.page.evaluate((slotId) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        const loc = ifr && ifr.contentWindow && ifr.contentWindow.location;
        if (!loc || !loc.pathname) return '';
        return String(loc.pathname + (loc.search || ''));
      }, this.slotId).catch(() => '');
      if (live && live.startsWith('/') && !live.startsWith('//')) {
        this.lastPath = live;
        return live;
      }
    } catch (e) {}
    return this.lastPath || '/';
  }

  async startSnapshot() {
    if (this.closed || !this.host.page) return;
    await this.host.page.evaluate((slotId, bKey) => {
      const ifr = document.getElementById('arche_slot_' + slotId);
      const api = ifr && ifr.contentWindow && ifr.contentWindow[bKey];
      if (api && typeof api.startSnapshot === 'function') api.startSnapshot();
    }, this.slotId, this.host.bridgeKey);
  }

  async start(initialPath) {
    this.state = 'booting';
    this.lastActivityAt = Date.now();
    const startPath = (typeof initialPath === 'string' && initialPath.startsWith('/') && !initialPath.startsWith('//')) ? initialPath : '/';
    this.lastPath = startPath;
    await this.host.mountSlot(this, startPath);
    if (this.closed) return;
    const savedDraft = this.credStore && this.credStore.drafts ? this.credStore.drafts[startPath] : null;
    if (savedDraft && this.host.page && this.host.ready) {
      const ok = await this.host.page.evaluate((slotId, bKey, d) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        const api = ifr && ifr.contentWindow && ifr.contentWindow[bKey];
        return api && typeof api.restoreDraft === 'function' ? api.restoreDraft(d) : false;
      }, this.slotId, this.host.bridgeKey, savedDraft).catch(() => false);
      if (ok && this.onDraftEvent) { try { this.onDraftEvent('restored'); } catch (e) {} }
    }
    this._initialStarted = true;
    this.sendOps([[OP.META, { tabId: this.tabId }]]);
    await this.startSnapshot();
    this.state = 'hot';
  }

  async warmFreeze() {
    if (this.closed || this.state !== 'hot') return;
    this.state = 'warm';
    this.stats.warmFreezes++;
    if (this.host.page && this.host.ready) {
      await this.host.page.evaluate((slotId, bKey) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        const api = ifr && ifr.contentWindow && ifr.contentWindow[bKey];
        if (api && typeof api.setFrozen === 'function') api.setFrozen(true);
        if (ifr) ifr.style.display = 'none';
      }, this.slotId, this.host.bridgeKey).catch(() => {});
    }
    this.sendOps([[OP.META, { state: 'warm' }]]);
  }

  async warmWake() {
    if (this.closed || this.state !== 'warm') return;
    const t0 = performance.now();
    if (this.host.page && this.host.ready) {
      await this.host.page.evaluate((slotId, bKey) => {
        const ifr = document.getElementById('arche_slot_' + slotId);
        if (ifr) ifr.style.display = '';
        const api = ifr && ifr.contentWindow && ifr.contentWindow[bKey];
        if (api && typeof api.setFrozen === 'function') api.setFrozen(false);
      }, this.slotId, this.host.bridgeKey).catch(() => {});
    }
    this.state = 'hot';
    this.stats.warmWakeMs = +(performance.now() - t0).toFixed(1);
    this.sendOps([[OP.META, { state: 'hot' }]]);
  }

  async coldHibernate(opts) {
    if (this.closed || this.state === 'cold') return;
    const dropWs = Boolean(opts && opts.dropWs);
    this.state = 'cold';
    if (this.host.page && this.host.ready) {
      try {
        const draft = await this.host.page.evaluate((slotId, bKey) => {
          const ifr = document.getElementById('arche_slot_' + slotId);
          const api = ifr && ifr.contentWindow && ifr.contentWindow[bKey];
          return api && typeof api.captureDraft === 'function' ? api.captureDraft() : null;
        }, this.slotId, this.host.bridgeKey).catch(() => null);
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
    await this.host.unmountSlot(this);
    this.sendOps([[OP.META, { state: 'hibernated', dropWs }]]);
    if (dropWs && this.onDropWs) {
      setTimeout(() => { try { this.onDropWs(); } catch (e) {} }, 60);
    }
  }

  async handleFileUpload(inputNid, files) {
    if (this.closed) return false;
    if (this.state === 'warm') await this.warmWake();
    if (this.state !== 'hot' || !this.host.cdp || !this.host.ready) return false;
    this.lastActivityAt = Date.now();
    const upDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche3-mux-up-'));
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
      await this.host.cdp.send('DOM.enable');
      const slotLit = JSON.stringify('arche_slot_' + this.slotId);
      const bKeyLit = JSON.stringify(this.host.bridgeKey);
      const evalRes = await this.host.cdp.send('Runtime.evaluate', {
        expression: `(function(){var ifr=document.getElementById(${slotLit});var api=ifr&&ifr.contentWindow&&ifr.contentWindow[${bKeyLit}];return api&&api.getNode?api.getNode(${Number(inputNid)}):null;})()`,
        returnByValue: false,
      });
      if (evalRes && evalRes.result && evalRes.result.objectId) {
        await this.host.cdp.send('DOM.setFileInputFiles', {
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
    if (this.state === 'warm') await this.warmWake();
    else if (this.state === 'cold') {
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
        this._waking = this.start(this.lastPath || '/').finally(() => { this._waking = null; });
      }
      await this._waking;
      return;
    }
    if (this.state !== 'hot' || !this.host.page) return;
    this.host.lastActiveSlot = this;

    const t0 = process.hrtime.bigint();
    const seq = Number(msg.seq) || 0;
    try {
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
      if (this.botTrapped && msg.t !== 'scroll') {
        await new Promise((r) => setTimeout(r, 450));
      }
      if (msg.t === 'resize') {
        this.viewport.w = Math.max(320, Math.min(2560, Number(msg.w) || 1280));
        this.viewport.h = Math.max(240, Math.min(1600, Number(msg.h) || 800));
        await this.host.enqueueSlotAction(this, { t: 'resize', w: this.viewport.w, h: this.viewport.h });
      } else if (msg.t === 'scroll') {
        await this.host.enqueueSlotAction(this, { t: 'scroll', nid: Number(msg.nid) || 1, st: Number(msg.st) || 0, sl: Number(msg.sl) || 0 });
      } else if (msg.t === 'input') {
        const rawV = String(msg.v !== undefined ? msg.v : '');
        const safeV = rawV.length > MAX_CLIENT_TEXT_LEN ? rawV.slice(0, MAX_CLIENT_TEXT_LEN) : rawV;
        await this.host.enqueueSlotAction(this, { t: 'input', nid: Number(msg.nid), v: safeV, chg: Boolean(msg.change) });
      } else if (msg.t === 'check') {
        await this.host.enqueueSlotAction(this, { t: 'check', nid: Number(msg.nid), chk: Boolean(msg.checked) });
      } else if (msg.t === 'mouse' || msg.t === 'wheel' || msg.t === 'key' || msg.t === 'paste' || msg.t === 'dnd') {
        if (msg.t === 'paste' && typeof msg.text === 'string' && msg.text.length > MAX_CLIENT_TEXT_LEN) {
          msg = Object.assign({}, msg, { text: msg.text.slice(0, MAX_CLIENT_TEXT_LEN) });
        }
        await this.host.enqueueSlotAction(this, { t: 'dispatch', m: msg });
      } else if (msg.t === 'nav') {
        const targetPath = String(msg.path || '/');
        if (targetPath.startsWith('/') && !targetPath.startsWith('//')) {
          if (this._hadFullDocNav) {
            await this.host.enqueueSlotAction(this, { t: 'nav_url', url: this.origin + targetPath });
          } else {
            await this.host.enqueueSlotAction(this, { t: 'nav_spa', p: targetPath });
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
    if (this.stateStore) {
      await this.stateStore.save(this.siteId, this.sid, this.credStore, this.lastPath).catch(() => {});
    }
    if (this.host.lastActiveSlot === this) this.host.lastActiveSlot = null;
    await this.host.unmountSlot(this);
    for (const f of this._tempFiles) { try { fs.rmSync(f, { recursive: true, force: true }); } catch (e) {} }
    this._tempFiles = [];
  }
}

module.exports = { IframeMuxHost, IframeMuxSession, muxIncompatibleOrigins };
