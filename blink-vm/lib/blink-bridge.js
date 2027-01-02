'use strict';
// Arche 3.0 In-Blink Native Bridge Source (injected via CDP Page.addScriptToEvaluateOnNewDocument).
// Runs INSIDE server-side real Google Chrome Blink ONLY — NEVER sent to the visitor!
// Captures:
//   - Full DOM + Shadow DOM (attachShadow) mutations
//   - CSS-in-JS dynamic stylesheets (CSSStyleSheet.insertRule / deleteRule / replaceSync)
//   - Canvas2D drawing commands -> OP.CANVAS
//   - Wheel-listener widgets (__splitWheel)
//   - Universal Blob / <a download> bridge -> __archeDownload
//   - Universal <input type="file"> trigger -> OP.UPLOAD
//   - Non-secret localStorage mirror -> __archeStorage (zero hardcoded token keys!)

function buildBlinkBridgeScript(opts) {
  const origin = JSON.stringify(String(opts.origin || ''));
  const useRafPolyfill = Boolean(opts.useBeginFrameControl);
  const seedStorage = JSON.stringify(opts.seedStorage || {});
  const virtualStorage = Boolean(opts.virtualStorage);
  const sidPrefix = JSON.stringify('__xy_' + String(opts.sid || 'anon').slice(0, 12) + '_');
  const muxMode = Boolean(opts.muxMode);
  const assetPrefix = JSON.stringify(String(opts.assetPrefix || '/rbi')); // '/rbi' -> /rbi/m, /rbi/x (100% Xuying rbiArchePath compatible!)
  const wsRelayPort = Number(opts.wsRelayPort) || 0;
  const wsRelayKey = JSON.stringify(String(opts.wsRelayKey || ''));
  const bridgeKey = JSON.stringify(String(opts.bridgeKey || '__archeBridgeApi'));

  return `(function () {
  'use strict';
  var MUX_MODE = ${muxMode ? 'true' : 'false'};
  var ASSET_M_PFX = ${assetPrefix} + '/m';
  var ASSET_X_PFX = ${assetPrefix} + '/x/';
  var WS_RELAY_PORT = ${wsRelayPort};
  var WS_RELAY_KEY = ${wsRelayKey};
  var BRIDGE_KEY = ${bridgeKey};

  // In Arche 3.4.4 hardened Iframe-Mux mode:
  //   - ZERO cross-tenant state or keys are ever stored on window.top (__archeMuxFrames/Seeds/WsKeys removed!)
  //   - Each subframe reads its one-time bootstrap payload from window.name (__arche_mux__:{slotId,sid,seedStorage,wsRelayKey})
  //     BEFORE any origin HTML/JS parses, then immediately clears window.name = ''!
  //   - Subsequent MPA navigations inside a mux iframe receive fresh one-time window.name right before Fetch.fulfillRequest!
  var MUX_SLOT_ID = '';
  var ORIGIN = ${origin};
  var USE_RAF_POLY = ${useRafPolyfill ? 'true' : 'false'};
  var SEED_STORAGE = ${seedStorage};
  var VIRTUAL_STORAGE = ${virtualStorage ? 'true' : 'false'};
  var SID_PREFIX = ${sidPrefix};

  if (MUX_MODE) {
    if (window === window.top) {
      return;
    }
    if (location.href === 'about:blank') return;
    try {
      var rawName = String(window.name || '');
      if (rawName.indexOf('__arche_mux__:') === 0) {
        var boot = JSON.parse(rawName.slice(14));
        MUX_SLOT_ID = String(boot.slotId || '');
        if (boot.sid) SID_PREFIX = '__xy_' + String(boot.sid).slice(0, 12) + '_';
        if (boot.seedStorage && typeof boot.seedStorage === 'object') SEED_STORAGE = boot.seedStorage;
        if (boot.wsRelayKey) WS_RELAY_KEY = String(boot.wsRelayKey);
        VIRTUAL_STORAGE = true;
        window.name = '';
      } else {
        // Subsequent MPA navigation inside the same mux iframe: consume one-time non-enumerable mailbox
        // keyed by unguessable per-host BRIDGE_KEY + slotId and immediately delete it BEFORE origin JS parses!
        var fe = window.frameElement;
        var slotFromId = (fe && fe.id && fe.id.indexOf('arche_slot_') === 0) ? fe.id.slice(11) : '';
        var mailKey = slotFromId ? (BRIDGE_KEY + '_' + slotFromId) : '';
        var rawMail = (mailKey && window.top && typeof window.top[mailKey] === 'string') ? window.top[mailKey] : '';
        if (mailKey && window.top) { try { delete window.top[mailKey]; } catch (e) {} }
        if (rawMail.indexOf('__arche_mux__:') === 0) {
          var mboot = JSON.parse(rawMail.slice(14));
          MUX_SLOT_ID = String(mboot.slotId || slotFromId);
          if (mboot.sid) SID_PREFIX = '__xy_' + String(mboot.sid).slice(0, 12) + '_';
          if (mboot.seedStorage && typeof mboot.seedStorage === 'object') SEED_STORAGE = mboot.seedStorage;
          if (mboot.wsRelayKey) WS_RELAY_KEY = String(mboot.wsRelayKey);
          VIRTUAL_STORAGE = true;
        } else {
          return; // Untracked nested subframe
        }
      }
    } catch (e) { window.name = ''; return; }
  }

  if (Object.prototype.hasOwnProperty.call(window, BRIDGE_KEY)) return;

  // Capture CDP binding callables into private closure immediately (never rely on mutable globals!)
  var _cdpEmit = MUX_MODE ? (window.__archeMuxEmit || null) : (window.__archeEmit || null);
  var _cdpStorage = MUX_MODE ? (window.__archeMuxStorage || null) : (window.__archeStorage || null);
  var _cdpDownload = MUX_MODE ? (window.__archeMuxDownload || null) : (window.__archeDownload || null);

  // 0. Authenticated WebSocket Relay (per-session isolated HttpOnly Cookie & Bearer injection + SSRF block)
  if (WS_RELAY_PORT > 0 && WS_RELAY_KEY && typeof window.WebSocket === 'function') {
    (function (OrigWS, rPort, rKey) {
      function ArcheWebSocket(url, protocols) {
        var absHref = String(url || '');
        try {
          var parsed = new URL(absHref, location.href);
          if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
          else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
          absHref = parsed.href;
        } catch (e) {}
        var relayUrl = 'ws://127.0.0.1:' + rPort + '/?k=' + encodeURIComponent(rKey) + '&u=' + encodeURIComponent(absHref);
        var ws = (protocols !== undefined) ? new OrigWS(relayUrl, protocols) : new OrigWS(relayUrl);
        try {
          Object.defineProperty(ws, 'url', { get: function () { return absHref; }, configurable: true });
        } catch (e) {}
        return ws;
      }
      ArcheWebSocket.prototype = OrigWS.prototype;
      ArcheWebSocket.CONNECTING = OrigWS.CONNECTING;
      ArcheWebSocket.OPEN = OrigWS.OPEN;
      ArcheWebSocket.CLOSING = OrigWS.CLOSING;
      ArcheWebSocket.CLOSED = OrigWS.CLOSED;
      try { window.WebSocket = ArcheWebSocket; } catch (e) {}
    })(window.WebSocket, WS_RELAY_PORT, WS_RELAY_KEY);
    WS_RELAY_KEY = '';
  }
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var OP = { INIT: 1, CREATE: 2, INSERT: 3, REMOVE: 4, ATTR: 5, TEXT: 6, PROP: 7, META: 8, CANVAS: 9, DOWNLOAD: 10, STATS: 11, CSSRULE: 12, SHADOW: 13, UPLOAD: 14, DIALOG: 15 };
  var SKIP_TAGS = { SCRIPT: 1, NOSCRIPT: 1 };

  // 1. Keep animations, React/d3-zoom & ResizeObserver instantaneous under --enable-begin-frame-control (0 Skia raster!)
  //    Plus real CPU pause (__archeSetFrozen) for Iframe-Mux warmFreeze() without losing JS state or form drafts!
  var __archeFrozen = false;
  var __archeDeferredRafs = [];
  function archeSetFrozen(v) {
    var next = Boolean(v);
    if (__archeFrozen === next) return;
    __archeFrozen = next;
    if (!__archeFrozen && __archeDeferredRafs.length) {
      var pending = __archeDeferredRafs.slice();
      __archeDeferredRafs.length = 0;
      for (var i = 0; i < pending.length; i++) {
        try { pending[i](performance.now()); } catch (e) {}
      }
    }
  }
  if (MUX_MODE && typeof window.setInterval === 'function') {
    var _origSetInterval = window.setInterval.bind(window);
    window.setInterval = function (fn, delay) {
      var args = Array.prototype.slice.call(arguments, 2);
      if (typeof fn !== 'function') return _origSetInterval.apply(window, arguments);
      return _origSetInterval(function () {
        if (__archeFrozen) return;
        return fn.apply(this, args);
      }, delay);
    };
  }
  if (USE_RAF_POLY) {
    var rafId = 1;
    var rafMap = new Map();
    window.requestAnimationFrame = function (cb) {
      var id = rafId++;
      var tid = setTimeout(function () {
        rafMap.delete(id);
        if (__archeFrozen) {
          if (__archeDeferredRafs.length < 32) __archeDeferredRafs.push(cb);
          return;
        }
        try { cb(performance.now()); } catch (e) {}
      }, 16);
      rafMap.set(id, tid);
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      var tid = rafMap.get(id);
      if (tid !== undefined) { clearTimeout(tid); rafMap.delete(id); }
    };
    // Under --enable-begin-frame-control, Blink's native ResizeObserver waits for a BeginFrame tick.
    // Feed it Blink's own REAL synchronous getBoundingClientRect() immediately so React Flow / charts / virtual lists
    // compute exact layout & edges with ZERO BeginFrame wait!
    if (typeof window.ResizeObserver === 'function') {
      var NativeRO = window.ResizeObserver;
      window.ResizeObserver = function (cb) {
        this._cb = cb;
        this._els = new Set();
        this._native = new NativeRO(cb);
      };
      window.ResizeObserver.prototype.observe = function (el, opts) {
        if (!el) return;
        this._els.add(el);
        try { this._native.observe(el, opts); } catch (e) {}
        var self = this;
        var fire = function () {
          if (!self._els.has(el) || !el.isConnected) return;
          var r = el.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) {
            try {
              self._cb([{
                target: el,
                contentRect: { x: 0, y: 0, top: 0, left: 0, width: r.width, height: r.height, right: r.width, bottom: r.height },
                borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
                contentBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
              }], self);
            } catch (e) {}
          }
        };
        setTimeout(fire, 16);
        setTimeout(fire, 120);
      };
      window.ResizeObserver.prototype.unobserve = function (el) {
        this._els.delete(el);
        try { this._native.unobserve(el); } catch (e) {}
      };
      window.ResizeObserver.prototype.disconnect = function () {
        this._els.clear();
        try { this._native.disconnect(); } catch (e) {}
      };
    }
    // Under --enable-begin-frame-control, native IntersectionObserver also waits for BeginFrame ticks.
    // Feed real synchronous Blink viewport intersection on observe() AND on every scroll sync!
    if (typeof window.IntersectionObserver === 'function') {
      var NativeIO = window.IntersectionObserver;
      var activeIOs = new Set();
      window.__archeTickIO = function () {
        var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
        activeIOs.forEach(function (io) {
          var entries = [];
          io._els.forEach(function (el) {
            if (!el.isConnected) return;
            var r = el.getBoundingClientRect();
            var inter = r.bottom >= -100 && r.top <= vh + 100 && r.right >= -100 && r.left <= vw + 100;
            if (io._last.get(el) !== inter) {
              io._last.set(el, inter);
              entries.push({
                target: el,
                isIntersecting: inter,
                intersectionRatio: inter ? 1 : 0,
                boundingClientRect: r,
                intersectionRect: inter ? r : { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 },
                rootBounds: { x: 0, y: 0, top: 0, left: 0, right: vw, bottom: vh, width: vw, height: vh },
                time: performance.now(),
              });
            }
          });
          if (entries.length) { try { io._cb(entries, io); } catch (e) {} }
        });
      };
      window.IntersectionObserver = function (cb, opts) {
        this._cb = cb;
        this._els = new Set();
        this._last = new WeakMap();
        this._native = new NativeIO(cb, opts);
        activeIOs.add(this);
      };
      window.IntersectionObserver.prototype.observe = function (el) {
        if (!el) return;
        this._els.add(el);
        try { this._native.observe(el); } catch (e) {}
        setTimeout(function () { if (window.__archeTickIO) window.__archeTickIO(); }, 30);
      };
      window.IntersectionObserver.prototype.unobserve = function (el) {
        this._els.delete(el);
        try { this._native.unobserve(el); } catch (e) {}
      };
      window.IntersectionObserver.prototype.disconnect = function () {
        this._els.clear();
        activeIOs.delete(this);
        try { this._native.disconnect(); } catch (e) {}
      };
    }
  }

  function emitStorage(payloadObj) {
    if (MUX_MODE && MUX_SLOT_ID) {
      var fn = _cdpStorage || window.__archeMuxStorage;
      if (typeof fn === 'function') {
        try { fn(JSON.stringify([MUX_SLOT_ID, payloadObj])); } catch (e) {}
      }
    } else {
      var sfn = _cdpStorage || window.__archeStorage;
      if (typeof sfn === 'function') {
        try { sfn(JSON.stringify(payloadObj)); } catch (e) {}
      }
    }
  }
  function emitDownload(payloadObj) {
    if (MUX_MODE && MUX_SLOT_ID) {
      var fn = _cdpDownload || window.__archeMuxDownload;
      if (typeof fn === 'function') {
        try { fn(JSON.stringify([MUX_SLOT_ID, payloadObj])); } catch (e) {}
      }
    } else {
      var dfn = _cdpDownload || window.__archeDownload;
      if (typeof dfn === 'function') {
        try { dfn(JSON.stringify(payloadObj)); } catch (e) {}
      }
    }
  }

  // 2. Per-Session Virtualized Storage / Cookie / Channel Isolation (100% zero cross-user leakage in shared-shard & iframe-mux!)
  try {
    if (VIRTUAL_STORAGE) {
      var makeVirtualStorage = function (initialObj, syncEdge) {
        var store = Object.create(null);
        if (initialObj && typeof initialObj === 'object') {
          for (var k0 in initialObj) {
            if (Object.prototype.hasOwnProperty.call(initialObj, k0)) store[k0] = String(initialObj[k0]);
          }
        }
        var api = {
          getItem: function (k) { var ks = String(k); return Object.prototype.hasOwnProperty.call(store, ks) ? store[ks] : null; },
          setItem: function (k, v) {
            var ks = String(k), vs = String(v);
            store[ks] = vs;
            if (syncEdge) emitStorage({ op: 'set', k: ks, v: vs });
          },
          removeItem: function (k) {
            var ks = String(k);
            delete store[ks];
            if (syncEdge) emitStorage({ op: 'del', k: ks });
          },
          clear: function () {
            for (var kk in store) {
              delete store[kk];
              if (syncEdge) emitStorage({ op: 'del', k: kk });
            }
          },
          key: function (i) { var keys = Object.keys(store); return (i >= 0 && i < keys.length) ? keys[i] : null; },
        };
        return new Proxy(api, {
          get: function (t, p) {
            if (p === 'length') return Object.keys(store).length;
            if (p in t) return t[p];
            if (typeof p === 'string' && Object.prototype.hasOwnProperty.call(store, p)) return store[p];
            return undefined;
          },
          set: function (t, p, v) {
            if (typeof p === 'string' && !(p in t)) { api.setItem(p, v); return true; }
            return false;
          },
          deleteProperty: function (t, p) {
            if (typeof p === 'string' && !(p in t)) { api.removeItem(p); return true; }
            return true;
          },
          ownKeys: function () { return Object.keys(store); },
          getOwnPropertyDescriptor: function (t, p) {
            if (typeof p === 'string' && Object.prototype.hasOwnProperty.call(store, p)) {
              return { enumerable: true, configurable: true, value: store[p] };
            }
            return Object.getOwnPropertyDescriptor(t, p);
          },
        });
      };
      var vLocal = makeVirtualStorage(SEED_STORAGE, true);
      var vSession = makeVirtualStorage({}, false);
      Object.defineProperty(window, 'localStorage', { get: function () { return vLocal; }, configurable: false });
      Object.defineProperty(window, 'sessionStorage', { get: function () { return vSession; }, configurable: false });

      // Isolate document.cookie strictly per page (non-configurable so XSS cannot delete descriptor to reach shared cookie jar!)
      var vCookies = Object.create(null);
      Object.defineProperty(Document.prototype, 'cookie', {
        get: function () {
          var parts = [];
          for (var ck in vCookies) parts.push(ck + '=' + vCookies[ck]);
          return parts.join('; ');
        },
        set: function (val) {
          var pair = String(val || '').split(';')[0];
          var eq = pair.indexOf('=');
          if (eq <= 0) return;
          var ck = pair.slice(0, eq).trim();
          var cv = pair.slice(eq + 1).trim();
          if (/max-age\s*=\s*0|expires\s*=\s*thu,\s*01\s*jan\s*1970/i.test(String(val || ''))) {
            delete vCookies[ck];
            emitStorage({ op: 'cookie_del', k: ck });
          } else {
            vCookies[ck] = cv;
            emitStorage({ op: 'cookie_set', k: ck, v: cv });
          }
        },
        configurable: false,
      });

      // Namespace BroadcastChannel & IndexedDB by SID_PREFIX (locked non-configurable!) so User A NEVER talks to User B!
      if (typeof window.BroadcastChannel === 'function') {
        var OrigBC = window.BroadcastChannel;
        var IsolatedBC = function (name) { return new OrigBC(SID_PREFIX + String(name || '')); };
        IsolatedBC.prototype = OrigBC.prototype;
        try { Object.defineProperty(window, 'BroadcastChannel', { value: IsolatedBC, writable: false, configurable: false }); } catch (e) { window.BroadcastChannel = IsolatedBC; }
      }
      if (window.indexedDB && typeof window.indexedDB.open === 'function') {
        var origIdbOpen = window.indexedDB.open.bind(window.indexedDB);
        var origIdbDel = window.indexedDB.deleteDatabase.bind(window.indexedDB);
        try {
          Object.defineProperty(window.indexedDB, 'open', { value: function (name, ver) { return ver !== undefined ? origIdbOpen(SID_PREFIX + String(name), ver) : origIdbOpen(SID_PREFIX + String(name)); }, writable: false, configurable: false });
          Object.defineProperty(window.indexedDB, 'deleteDatabase', { value: function (name) { return origIdbDel(SID_PREFIX + String(name)); }, writable: false, configurable: false });
          if (typeof window.indexedDB.databases === 'function') {
            Object.defineProperty(window.indexedDB, 'databases', { value: function () { return Promise.resolve([]); }, writable: false, configurable: false });
          }
        } catch (e) {
          window.indexedDB.open = function (name, ver) { return ver !== undefined ? origIdbOpen(SID_PREFIX + String(name), ver) : origIdbOpen(SID_PREFIX + String(name)); };
          window.indexedDB.deleteDatabase = function (name) { return origIdbDel(SID_PREFIX + String(name)); };
        }
      }
      // Lock down CacheStorage, ServiceWorker, SharedWorker & named window.open to eliminate BrowserContext side-channels!
      try { Object.defineProperty(window, 'caches', { get: function () { return undefined; }, configurable: false }); } catch (e) {}
      if (typeof window.SharedWorker !== 'undefined') {
        var BlockedSW = function () { throw new DOMException('SharedWorker disabled in Arche RBI', 'SecurityError'); };
        try { Object.defineProperty(window, 'SharedWorker', { value: BlockedSW, writable: false, configurable: false }); } catch (e) {}
      }
      if (navigator.serviceWorker) {
        try {
          Object.defineProperty(navigator.serviceWorker, 'register', { value: function () { return Promise.reject(new DOMException('ServiceWorker disabled in Arche RBI', 'SecurityError')); }, writable: false, configurable: false });
          Object.defineProperty(navigator.serviceWorker, 'getRegistration', { value: function () { return Promise.resolve(undefined); }, writable: false, configurable: false });
          Object.defineProperty(navigator.serviceWorker, 'getRegistrations', { value: function () { return Promise.resolve([]); }, writable: false, configurable: false });
        } catch (e) {}
      }
      if (typeof window.open === 'function') {
        var _origOpen = window.open.bind(window);
        var SafeOpen = function (url) {
          if (url && typeof url === 'string' && !/^\s*(?:javascript|vbscript):/i.test(url)) {
            try {
              var ou = new URL(url, location.href);
              if (ou.origin === new URL(ORIGIN).origin) { location.assign(ou.href); return window; }
            } catch (e) {}
          }
          return null;
        };
        try { Object.defineProperty(window, 'open', { value: SafeOpen, writable: false, configurable: false }); } catch (e) { void _origOpen; }
      }
    } else {
      for (var sk in SEED_STORAGE) {
        if (Object.prototype.hasOwnProperty.call(SEED_STORAGE, sk)) {
          window.localStorage.setItem(sk, String(SEED_STORAGE[sk]));
        }
      }
      var origSetItem = Storage.prototype.setItem;
      var origRemoveItem = Storage.prototype.removeItem;
      Storage.prototype.setItem = function (k, v) {
        var r = origSetItem.call(this, k, v);
        if (this === window.localStorage && typeof window.__archeStorage === 'function') {
          try { window.__archeStorage(JSON.stringify({ op: 'set', k: String(k), v: String(v) })); } catch (e) {}
        }
        return r;
      };
      Storage.prototype.removeItem = function (k) {
        var r = origRemoveItem.call(this, k);
        if (this === window.localStorage && typeof window.__archeStorage === 'function') {
          try { window.__archeStorage(JSON.stringify({ op: 'del', k: String(k) })); } catch (e) {}
        }
        return r;
      };
    }
  } catch (e) {}

  // 3. Node ID maps + recursive pruning
  var nextNid = 4; // 1=html, 2=head, 3=body
  var nodeToId = new WeakMap();
  var idToNode = new Map();
  var wheelListeners = new WeakSet();
  var shadowRoots = new WeakMap(); // hostEl -> ShadowRoot
  var observedRoots = new WeakSet();
  var started = false;
  var pendingOps = [];
  var flushScheduled = false;

  function emitNow(ops) {
    if (!ops || !ops.length) return;
    if (MUX_MODE && MUX_SLOT_ID) {
      var mfn = _cdpEmit || window.__archeMuxEmit;
      if (typeof mfn === 'function') {
        try { mfn(JSON.stringify([MUX_SLOT_ID, ops])); } catch (e) {}
      }
      return;
    }
    var fn = _cdpEmit || window.__archeEmit;
    if (typeof fn === 'function') {
      try { fn(JSON.stringify(ops)); } catch (e) {}
    }
  }
  function queueOp(op) {
    if (!started) return;
    pendingOps.push(op);
    if (!flushScheduled) {
      flushScheduled = true;
      Promise.resolve().then(function () {
        flushScheduled = false;
        if (!pendingOps.length) return;
        var batch = pendingOps;
        pendingOps = [];
        emitNow(batch);
      });
    }
  }

  function assignId(node) {
    if (!node) return 0;
    var id = nodeToId.get(node);
    if (id) return id;
    if (node === document.documentElement) id = 1;
    else if (node === document.head) id = 2;
    else if (node === document.body) id = 3;
    else id = nextNid++;
    nodeToId.set(node, id);
    idToNode.set(id, node);
    return id;
  }

  function pruneSubtree(node) {
    if (!node || node.isConnected) return;
    var stack = [node];
    while (stack.length) {
      var cur = stack.pop();
      var nid = nodeToId.get(cur);
      if (nid && nid >= 4) {
        nodeToId.delete(cur);
        idToNode.delete(nid);
      }
      var sr = shadowRoots.get(cur);
      if (sr) stack.push(sr);
      if (cur.childNodes && cur.childNodes.length) {
        for (var i = 0; i < cur.childNodes.length; i++) stack.push(cur.childNodes[i]);
      }
    }
  }

  function shouldSkipElement(el) {
    var tag = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS[tag]) return true;
    if (tag === 'LINK') {
      var rel = String(el.getAttribute('rel') || '').toLowerCase();
      var href = String(el.getAttribute('href') || '').toLowerCase();
      if (rel.indexOf('modulepreload') >= 0 || /\\.m?js(\\?|#|$)/i.test(href)) return true;
      if (rel === 'preload' && String(el.getAttribute('as') || '').toLowerCase() === 'script') return true;
      if (rel === 'manifest') return true;
    }
    return false;
  }

  function isForbiddenAttr(name, val, el) {
    var k = String(name || '').toLowerCase();
    if (k.indexOf('on') === 0) return true;
    if ((k === 'href' || k === 'src' || k === 'action' || k === 'formaction') && /^\\s*(?:javascript|vbscript):/i.test(String(val || ''))) return true;
    var tag = el && el.tagName ? String(el.tagName).toUpperCase() : '';
    if ((tag === 'IFRAME' || tag === 'FRAME' || tag === 'OBJECT' || tag === 'EMBED') && (k === 'src' || k === 'srcdoc' || k === 'data')) return true;
    if ((tag === 'A' || tag === 'AREA' || tag === 'FORM') && k === 'target') return true;
    return false;
  }

  function toB64Url(str) {
    try { return btoa(unescape(encodeURIComponent(str))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); } catch (e) { return ''; }
  }
  function rewriteSingleAssetUrl(rawUrl) {
    var p = String(rawUrl || '').trim();
    if (!p || p.indexOf('/m/') === 0 || p.indexOf('/x/') === 0 || p.indexOf('/rbi/m/') === 0 || p.indexOf('/rbi/x/') === 0 || /^(?:data:|blob:|#|about:|mailto:|tel:)/i.test(p)) return p;
    try {
      var u = new URL(p, location.href || ORIGIN);
      var o = new URL(ORIGIN);
      if (u.origin === o.origin) return ASSET_M_PFX + u.pathname + u.search;
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        var enc = toB64Url(u.href);
        if (enc) return ASSET_X_PFX + enc;
      }
    } catch (e) {}
    return p;
  }
  function rewriteSrcset(val) {
    return String(val || '').split(',').map(function (part) {
      var trimmed = part.trim();
      if (!trimmed) return part;
      var sp = trimmed.search(/\\s/);
      if (sp < 0) return rewriteSingleAssetUrl(trimmed);
      return rewriteSingleAssetUrl(trimmed.slice(0, sp)) + trimmed.slice(sp);
    }).join(', ');
  }
  function rewriteUrl(attrName, rawVal, el) {
    var k = String(attrName || '').toLowerCase();
    var v = String(rawVal || '');
    if (!v) return v;
    if (k === 'style' && v.indexOf('url(') >= 0) {
      return rewriteCssUrls(v);
    }
    if (k === 'srcset') {
      return rewriteSrcset(v);
    }
    if (k === 'src' || k === 'href' || k === 'poster') {
      if (/^(?:data:|blob:|#|mailto:|tel:)/i.test(v)) return v;
      var tag = el && el.tagName ? String(el.tagName).toUpperCase() : '';
      if (k === 'href') {
        var rel = el && el.getAttribute ? String(el.getAttribute('rel') || '').toLowerCase() : '';
        var isLinkAsset = tag === 'LINK' && (rel.indexOf('stylesheet') >= 0 || rel.indexOf('icon') >= 0 || rel === 'preload');
        var hasAssetExt = /\\.(?:css|svg|png|jpg|jpeg|jfif|webp|gif|ico|cur|avif|bmp|woff2?|ttf|otf|eot)(\\?|#|$)/i.test(v);
        if (!isLinkAsset && !hasAssetExt) {
          // For navigational links (<a>/<area>), normalize same-origin absolute URLs to relative paths
          // so visitor browser never escapes the RBI shell directly to origin!
          if (tag === 'A' || tag === 'AREA') {
            try {
              var au = new URL(v, location.href || ORIGIN);
              var ao = new URL(ORIGIN);
              if (au.origin === ao.origin) return au.pathname + au.search + au.hash;
            } catch (e) {}
          }
          return v;
        }
      }
      return rewriteSingleAssetUrl(v);
    }
    return v;
  }

  function safeAttrsOf(el) {
    var out = {};
    if (!el || !el.attributes) return out;
    var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (!a || isForbiddenAttr(a.name, a.value, el)) continue;
      if (tag === 'A' && String(a.name).toLowerCase() === 'target' && String(a.value).toLowerCase() === '_blank') {
        continue;
      }
      out[a.name] = rewriteUrl(a.name, a.value, el);
    }
    return out;
  }

  // 4. Wheel listener detection (ONLY explicit non-passive zoomable widgets — never hijack native page scroll!)
  var origAddEv = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (type === 'wheel' && this && this.nodeType === 1) {
      var isNonPassive = Boolean(opts && typeof opts === 'object' && opts.passive === false);
      var isRoot = (this === document.documentElement || this === document.body || this.id === 'root' || this.id === 'app' || this.id === '__next');
      if (isNonPassive && !isRoot) {
        wheelListeners.add(this);
        var nid = nodeToId.get(this);
        if (nid) queueOp([OP.PROP, nid, '__splitWheel', 1]);
      }
    }
    return origAddEv.call(this, type, fn, opts);
  };

  function rewriteCssUrls(cssText) {
    var s = String(cssText || '');
    if (s.indexOf('url(') < 0 && s.indexOf('@import') < 0) return s;
    s = s.replace(/url\\(\\s*(['"]?)([^)'"]+)\\1\\s*\\)/gi, function (m, q, p) {
      var trimmed = String(p || '').trim();
      if (!trimmed || trimmed.indexOf('/m/') === 0 || trimmed.indexOf('/x/') === 0 || trimmed.indexOf('data:') === 0 || trimmed.indexOf('#') === 0) return m;
      return 'url(' + q + rewriteSingleAssetUrl(trimmed) + q + ')';
    });
    s = s.replace(/@import\\s+(['"])([^'"]+)\\1/gi, function (m, q, p) {
      var trimmed = String(p || '').trim();
      if (!trimmed || trimmed.indexOf('/m/') === 0 || trimmed.indexOf('/x/') === 0) return m;
      return '@import ' + q + rewriteSingleAssetUrl(trimmed) + q;
    });
    return s;
  }

  // Keep window.open() inside the current RBI tab (same-origin & same-site subdomains) instead of untracked popups
  try {
    var origOpen = window.open;
    window.open = function (url) {
      if (url && typeof url === 'string') {
        try {
          var u = new URL(url, location.href || ORIGIN);
          var o = new URL(ORIGIN);
          if (u.origin === o.origin) {
            location.assign(u.href);
            return window;
          }
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            var uHost = u.hostname.toLowerCase();
            var oHost = o.hostname.toLowerCase();
            var uParts = uHost.split('.');
            var oParts = oHost.split('.');
            var sameRoot = uParts.length >= 2 && oParts.length >= 2 &&
              uParts.slice(-2).join('.') === oParts.slice(-2).join('.');
            if (sameRoot) {
              location.assign(u.href);
              return window;
            }
            queueOp([OP.DIALOG, 'alert', '已拦截跨站新窗口跳转：' + u.origin + '（如需放通第三方 SSO，请在站点策略中注册该域名）']);
          }
        } catch (e) {}
      }
      return null;
    };
  } catch (e) {}

  // 5. CSS-in-JS dynamic stylesheet hook (Ant Design v5/v6, MUI, Emotion, Styled-Components!)
  var dynamicStyleRules = new WeakMap(); // styleEl -> Array<cssText>
  var origInsertRule = CSSStyleSheet.prototype.insertRule;
  var origDeleteRule = CSSStyleSheet.prototype.deleteRule;
  CSSStyleSheet.prototype.insertRule = function (rule, idx) {
    var res = origInsertRule.apply(this, arguments);
    var owner = this.ownerNode;
    if (owner && owner.tagName === 'STYLE') {
      var safeRule = rewriteCssUrls(String(rule));
      var arr = dynamicStyleRules.get(owner);
      if (!arr) { arr = []; dynamicStyleRules.set(owner, arr); }
      arr.splice(res, 0, safeRule);
      var nid = nodeToId.get(owner);
      if (nid) queueOp([OP.CSSRULE, nid, 'ins', res, safeRule]);
    }
    return res;
  };
  CSSStyleSheet.prototype.deleteRule = function (idx) {
    var res = origDeleteRule.apply(this, arguments);
    var owner = this.ownerNode;
    if (owner && owner.tagName === 'STYLE') {
      var arr = dynamicStyleRules.get(owner);
      if (arr && idx >= 0 && idx < arr.length) arr.splice(idx, 1);
      var nid = nodeToId.get(owner);
      if (nid) queueOp([OP.CSSRULE, nid, 'del', idx]);
    }
    return res;
  };

  // 6. Shadow DOM hook (Element.prototype.attachShadow)
  var origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    var sr = origAttachShadow.call(this, init);
    shadowRoots.set(this, sr);
    var hostNid = nodeToId.get(this);
    if (hostNid && started) {
      var srNid = assignId(sr);
      queueOp([OP.SHADOW, hostNid, srNid, (init && init.mode) || 'open']);
      observeRoot(sr);
    }
    return sr;
  };

  // 7. Canvas2D Recorder + Dirty-Bitmap Fallback (ECharts/Chart.js gradients, drawImage, CAPTCHAs, WebGL)
  var BITMAP_TRIGGERS = {
    drawImage: 1, putImageData: 1,
    createLinearGradient: 1, createRadialGradient: 1, createConicGradient: 1, createPattern: 1
  };
  function scheduleCanvasBitmap(canvasEl) {
    if (!canvasEl || canvasEl.__archeBitmapTimer) return;
    var w = canvasEl.width || 0, h = canvasEl.height || 0;
    if (w < 8 || h < 8 || w > 2400 || h > 2400) return;
    canvasEl.__archeBitmapTimer = setTimeout(function () {
      canvasEl.__archeBitmapTimer = 0;
      try {
        var cw = canvasEl.width || 300, ch = canvasEl.height || 150;
        if (cw < 8 || ch < 8) return;
        var dataUrl = '';
        try { dataUrl = canvasEl.toDataURL('image/webp', 0.82); } catch (e) {}
        if (!dataUrl || dataUrl.indexOf('data:image/') !== 0) {
          try { dataUrl = canvasEl.toDataURL('image/png'); } catch (e) {}
        }
        if (!dataUrl || dataUrl.length > 524288) return;
        var sig = cw + 'x' + ch + ':' + dataUrl.length + ':' + dataUrl.slice(40, 88) + ':' + dataUrl.slice(-48);
        if (canvasEl.__archeLastBitmapSig === sig) return;
        canvasEl.__archeLastBitmapSig = sig;
        canvasEl.__archeLastBitmap = dataUrl;
        var nid = nodeToId.get(canvasEl);
        if (nid) queueOp([OP.CANVAS, nid, cw, ch, [['__bitmap', dataUrl]]]);
      } catch (e) {}
    }, 240);
  }
  function wrapCanvas2D(canvasEl, realCtx) {
    if (!realCtx || realCtx.__archeWrapped) return realCtx;
    realCtx.__archeWrapped = true;
    var pending = [];
    var fullLog = [];
    canvasEl.__archeCmdLog = fullLog;
    var sched = false;
    var flush = function () {
      sched = false;
      if (canvasEl.__archeBitmapMode) {
        pending = [];
        scheduleCanvasBitmap(canvasEl);
        return;
      }
      if (!pending.length) return;
      var nid = nodeToId.get(canvasEl);
      if (!nid) return; // keep pending until OP.INIT serializes canvasEl!
      var cmds = pending;
      pending = [];
      queueOp([OP.CANVAS, nid, canvasEl.width || 300, canvasEl.height || 150, cmds]);
    };
    var push = function (cmd) {
      if (canvasEl.__archeBitmapMode) {
        scheduleCanvasBitmap(canvasEl);
        return;
      }
      if (cmd[0] === 'clearRect' && cmd[1] === 0 && cmd[2] === 0) {
        pending = [cmd];
        fullLog.length = 0;
        fullLog.push(cmd);
      } else {
        if (pending.length >= 2500 || fullLog.length >= 2500) {
          canvasEl.__archeBitmapMode = true;
          pending = [];
          fullLog.length = 0;
          scheduleCanvasBitmap(canvasEl);
          return;
        }
        pending.push(cmd);
        fullLog.push(cmd);
      }
      if (!sched) { sched = true; Promise.resolve().then(flush); }
    };
    var PROPS = ['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'textAlign', 'textBaseline', 'globalAlpha', 'globalCompositeOperation', 'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'lineCap', 'lineJoin', 'miterLimit'];
    var METHODS = ['clearRect', 'fillRect', 'strokeRect', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'rect', 'ellipse', 'fill', 'stroke', 'clip', 'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform', 'fillText', 'strokeText', 'setLineDash'];
    var proxy = new Proxy(realCtx, {
      set: function (target, prop, val) {
        target[prop] = val;
        if (PROPS.indexOf(prop) >= 0) {
          if (typeof val === 'string' || typeof val === 'number') {
            push(['=', prop, val]);
          } else if (val && typeof val === 'object') {
            // CanvasGradient / CanvasPattern -> upgrade to dirty-bitmap sync
            canvasEl.__archeBitmapMode = true;
            scheduleCanvasBitmap(canvasEl);
          }
        }
        return true;
      },
      get: function (target, prop) {
        var v = target[prop];
        if (typeof v === 'function') {
          if (BITMAP_TRIGGERS[prop]) {
            return function () {
              canvasEl.__archeBitmapMode = true;
              var res = v.apply(target, arguments);
              scheduleCanvasBitmap(canvasEl);
              return res;
            };
          }
          if (METHODS.indexOf(prop) >= 0) {
            return function () {
              var args = [];
              for (var i = 0; i < arguments.length; i++) {
                var a = arguments[i];
                args.push(typeof a === 'number' ? Math.round(a * 100) / 100 : a);
              }
              push([prop].concat(args));
              return v.apply(target, arguments);
            };
          }
          return v.bind(target);
        }
        return v;
      },
    });
    return proxy;
  }
  var origGetCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type) {
    var tl = String(type || '').toLowerCase();
    var ctx = origGetCtx.apply(this, arguments);
    if (tl === '2d' && ctx) {
      if (!this.__archeCtx2d) this.__archeCtx2d = wrapCanvas2D(this, ctx);
      return this.__archeCtx2d;
    }
    if ((tl === 'webgl' || tl === 'webgl2' || tl === 'experimental-webgl') && ctx) {
      this.__archeBitmapMode = true;
      scheduleCanvasBitmap(this);
    }
    return ctx;
  };

  // 8. Universal Blob / <a download> bridge -> __archeDownload
  var blobMap = new Map();
  var origCreateObjUrl = URL.createObjectURL.bind(URL);
  var origRevokeObjUrl = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = function (blob) {
    var u = origCreateObjUrl(blob);
    if (blob && typeof blob.arrayBuffer === 'function') {
      if (blobMap.size >= 12) blobMap.delete(blobMap.keys().next().value);
      blobMap.set(u, blob);
    }
    return u;
  };
  URL.revokeObjectURL = function (u) {
    setTimeout(function () { blobMap.delete(u); }, 2000);
    return origRevokeObjUrl(u);
  };
  var origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    var href = String(this.getAttribute('href') || '');
    var hasDl = this.hasAttribute('download');
    if ((hasDl || href.indexOf('blob:') === 0)) {
      var fname = String(this.getAttribute('download') || '').trim() || 'download.bin';
      if (href.indexOf('blob:') === 0 && blobMap.has(href)) {
        var b = blobMap.get(href);
        var reader = new FileReader();
        reader.onload = function () {
          var s = String(reader.result || '');
          var comma = s.indexOf(',');
          if (comma >= 0) {
            emitDownload({ name: fname, contentType: b.type || 'application/octet-stream', b64: s.slice(comma + 1) });
          }
        };
        reader.readAsDataURL(b);
        return;
      }
      if (href.indexOf('data:') === 0) {
        var m = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(href);
        if (m) {
          var b64 = m[2] ? m[3] : btoa(unescape(encodeURIComponent(decodeURIComponent(m[3]))));
          emitDownload({ name: fname, contentType: m[1] || 'application/octet-stream', b64: b64 });
          return;
        }
      }
    }
    return origAnchorClick.apply(this, arguments);
  };

  // 9. Universal <input type="file"> picker bridge -> OP.UPLOAD
  var origInputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') {
      var nid = assignId(this);
      queueOp([OP.UPLOAD, nid, String(this.getAttribute('accept') || ''), Boolean(this.multiple)]);
      return;
    }
    return origInputClick.apply(this, arguments);
  };

  // 10. Serialize & MutationObserver (with Constructable Stylesheets + Same-Origin Nested <iframe> ShadowDOM Streaming!)
  function emitAdoptedSheets(docOrSr, parentNid, out) {
    try {
      var sheets = docOrSr && docOrSr.adoptedStyleSheets;
      if (!sheets || !sheets.length) return;
      var cssParts = [];
      for (var si = 0; si < sheets.length; si++) {
        var rules = sheets[si] && sheets[si].cssRules;
        if (!rules) continue;
        for (var ri = 0; ri < rules.length; ri++) cssParts.push(rules[ri].cssText);
      }
      if (!cssParts.length) return;
      var stNid = nextNid++;
      var txNid = nextNid++;
      out.push([OP.CREATE, stNid, 0, 'style', { 'data-arche-adopted': '1' }]);
      out.push([OP.INSERT, parentNid, stNid, 0]);
      out.push([OP.CREATE, txNid, 2, rewriteCssUrls(cssParts.join('\\n'))]);
      out.push([OP.INSERT, stNid, txNid, 0]);
    } catch (e) {}
  }

  function serializeNestedFrameContent(frameEl, hostNid, srNid, out) {
    var subDoc = null;
    try { subDoc = frameEl.contentDocument; } catch (e) {}
    if (!subDoc || !subDoc.documentElement) return false;
    var rootWrapNid = nextNid++;
    frameEl.__archeSubRootNid = rootWrapNid;
    out.push([OP.CREATE, rootWrapNid, 0, 'div', { 'data-arche-frame-body': '1', style: 'width:100%;height:100%;box-sizing:border-box;overflow:auto;' }]);
    out.push([OP.INSERT, srNid, rootWrapNid, 0]);
    emitAdoptedSheets(subDoc, rootWrapNid, out);
    if (subDoc.head) {
      for (var hi = 0; hi < subDoc.head.childNodes.length; hi++) {
        var hn = subDoc.head.childNodes[hi];
        if (hn && hn.nodeType === 1) {
          var hTag = String(hn.tagName || '').toUpperCase();
          if (hTag === 'STYLE' || hTag === 'LINK') serializeNode(hn, rootWrapNid, 0, out);
        }
      }
    }
    if (subDoc.body) {
      nodeToId.set(subDoc.body, rootWrapNid);
      idToNode.set(rootWrapNid, subDoc.body);
      for (var bi = 0; bi < subDoc.body.childNodes.length; bi++) {
        serializeNode(subDoc.body.childNodes[bi], rootWrapNid, 0, out);
      }
      observeRoot(subDoc.body);
    }
    return true;
  }

  function serializeNode(node, parentNid, nextSiblingNid, out) {
    if (!node) return;
    if (node.nodeType === 1) {
      if (shouldSkipElement(node)) return;
      var tag = String(node.tagName || '').toUpperCase();
      var nid = assignId(node);
      // Same-origin nested <iframe> / <frame>: render as CSS-encapsulated ShadowDOM container (keeps SHELL_CSP frame-src 'none' & 0 origin JS!)
      if (tag === 'IFRAME' || tag === 'FRAME') {
        var subDoc = null;
        try { subDoc = node.contentDocument; } catch (e) {}
        var fAttrs = safeAttrsOf(node);
        fAttrs['data-arche-frame'] = '1';
        var baseStyle = String(fAttrs.style || '');
        var fw = node.getAttribute('width');
        var fh = node.getAttribute('height');
        var extra = 'display:inline-block;overflow:auto;box-sizing:border-box;';
        if (fw && baseStyle.indexOf('width') < 0) extra += 'width:' + (/^\\d+$/.test(fw) ? (fw + 'px') : fw) + ';';
        if (fh && baseStyle.indexOf('height') < 0) extra += 'height:' + (/^\\d+$/.test(fh) ? (fh + 'px') : fh) + ';';
        fAttrs.style = extra + baseStyle;
        out.push([OP.CREATE, nid, 0, 'div', fAttrs]);
        out.push([OP.INSERT, parentNid, nid, nextSiblingNid || 0]);
        var fSrNid = node.__archeFrameSrNid || (nextNid++);
        node.__archeFrameSrNid = fSrNid;
        out.push([OP.SHADOW, nid, fSrNid, 'open']);
        if (subDoc && subDoc.documentElement) {
          serializeNestedFrameContent(node, nid, fSrNid, out);
        }
        if (!node.__archeFrameHooked) {
          node.__archeFrameHooked = true;
          node.addEventListener('load', function () {
            if (!started) return;
            var curNid = nodeToId.get(node);
            var curSr = node.__archeFrameSrNid;
            if (!curNid || !curSr) return;
            if (node.__archeSubRootNid) {
              queueOp([OP.REMOVE, curSr, node.__archeSubRootNid]);
              node.__archeSubRootNid = 0;
            }
            var subOps = [];
            if (serializeNestedFrameContent(node, curNid, curSr, subOps)) {
              for (var oi = 0; oi < subOps.length; oi++) queueOp(subOps[oi]);
            }
          });
        }
        return;
      }
      var isSvg = node.namespaceURI === SVG_NS || tag === 'SVG';
      out.push([OP.CREATE, nid, isSvg ? 1 : 0, isSvg ? (node.localName || tag.toLowerCase()) : tag.toLowerCase(), safeAttrsOf(node)]);
      out.push([OP.INSERT, parentNid, nid, nextSiblingNid || 0]);
      if (wheelListeners.has(node)) out.push([OP.PROP, nid, '__splitWheel', 1]);
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (node.value) out.push([OP.PROP, nid, 'value', String(node.value)]);
        if (node.checked) out.push([OP.PROP, nid, 'checked', true]);
      }
      if (tag === 'STYLE') {
        var rules = dynamicStyleRules.get(node);
        if (rules && rules.length) {
          for (var ri = 0; ri < rules.length; ri++) out.push([OP.CSSRULE, nid, 'ins', ri, rules[ri]]);
        }
      }
      if (tag === 'CANVAS') {
        if (node.__archeBitmapMode && node.__archeLastBitmap) {
          out.push([OP.CANVAS, nid, node.width || 300, node.height || 150, [['__bitmap', node.__archeLastBitmap]]]);
        } else if (node.__archeBitmapMode) {
          scheduleCanvasBitmap(node);
        } else if (node.__archeCmdLog && node.__archeCmdLog.length) {
          out.push([OP.CANVAS, nid, node.width || 300, node.height || 150, node.__archeCmdLog.slice()]);
        }
      }
      var sr = shadowRoots.get(node) || node.shadowRoot;
      if (sr) {
        var srNid = assignId(sr);
        out.push([OP.SHADOW, nid, srNid, sr.mode || 'open']);
        emitAdoptedSheets(sr, srNid, out);
        observeRoot(sr);
        for (var si = 0; si < sr.childNodes.length; si++) serializeNode(sr.childNodes[si], srNid, 0, out);
      }
      for (var i = 0; i < node.childNodes.length; i++) serializeNode(node.childNodes[i], nid, 0, out);
    } else if (node.nodeType === 3) {
      var tNid = assignId(node);
      var pTag = node.parentNode && node.parentNode.tagName ? String(node.parentNode.tagName).toUpperCase() : '';
      var tVal = pTag === 'STYLE' ? rewriteCssUrls(node.nodeValue) : String(node.nodeValue || '');
      out.push([OP.CREATE, tNid, 2, tVal]);
      out.push([OP.INSERT, parentNid, tNid, nextSiblingNid || 0]);
    }
  }

  function observeRoot(rootNode) {
    if (!rootNode || observedRoots.has(rootNode)) return;
    observedRoots.add(rootNode);
    var mo = new MutationObserver(function (records) {
      if (!started) return;
      var toPrune = [];
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        var targetNid = nodeToId.get(r.target);
        if (!targetNid) continue;
        if (r.type === 'attributes') {
          var name = r.attributeName;
          var val = r.target.getAttribute(name);
          if (isForbiddenAttr(name, val, r.target)) continue;
          queueOp([OP.ATTR, targetNid, name, val === null ? null : rewriteUrl(name, val, r.target)]);
        } else if (r.type === 'characterData') {
          var cpTag = r.target.parentNode && r.target.parentNode.tagName ? String(r.target.parentNode.tagName).toUpperCase() : '';
          queueOp([OP.TEXT, targetNid, cpTag === 'STYLE' ? rewriteCssUrls(r.target.nodeValue) : String(r.target.nodeValue || '')]);
        } else if (r.type === 'childList') {
          for (var j = 0; j < r.removedNodes.length; j++) {
            var rn = r.removedNodes[j];
            var rid = nodeToId.get(rn);
            if (rid) { queueOp([OP.REMOVE, targetNid, rid]); toPrune.push(rn); }
          }
          var beforeId = r.nextSibling ? (nodeToId.get(r.nextSibling) || 0) : 0;
          for (var k = 0; k < r.addedNodes.length; k++) {
            var an = r.addedNodes[k];
            if (nodeToId.has(an)) {
              queueOp([OP.INSERT, targetNid, nodeToId.get(an), beforeId]);
            } else {
              var tmp = [];
              serializeNode(an, targetNid, beforeId, tmp);
              for (var ti = 0; ti < tmp.length; ti++) queueOp(tmp[ti]);
            }
          }
        }
      }
      if (toPrune.length) {
        Promise.resolve().then(function () {
          for (var pi = 0; pi < toPrune.length; pi++) pruneSubtree(toPrune[pi]);
        });
      }
    });
    mo.observe(rootNode, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  // 11. Internal bridge helpers exposed ONLY under unguessable non-enumerable BRIDGE_KEY (never predictable globals!)
  var lastTitle = '';
  var lastPath = '';
  function archeStartSnapshot() {
    nextNid = 4;
    nodeToId = new WeakMap();
    idToNode.clear();
    assignId(document.documentElement);
    assignId(document.head);
    assignId(document.body);
    var headNodes = [];
    var bodyNodes = [];
    emitAdoptedSheets(document, 2, headNodes);
    for (var i = 0; i < document.head.childNodes.length; i++) serializeNode(document.head.childNodes[i], 2, 0, headNodes);
    for (var j = 0; j < document.body.childNodes.length; j++) serializeNode(document.body.childNodes[j], 3, 0, bodyNodes);
    lastTitle = String(document.title || '');
    lastPath = String(location.pathname + location.search);
    started = true;
    observeRoot(document.documentElement);
    emitNow([[OP.INIT, {
      title: lastTitle,
      path: lastPath,
      htmlAttrs: safeAttrsOf(document.documentElement),
      bodyAttrs: safeAttrsOf(document.body),
      headNodes: headNodes,
      bodyNodes: bodyNodes,
    }]]);
    setInterval(function () {
      var t = String(document.title || '');
      var p = String(location.pathname + location.search);
      if (t !== lastTitle || p !== lastPath) {
        lastTitle = t;
        lastPath = p;
        queueOp([OP.META, { title: t, path: p }]);
      }
    }, 150);
  };

  function archeGetNode(nid) {
    return idToNode.get(nid) || null;
  }

  function archeResolvePoint(nid, rx, ry, fx, fy) {
    var el = idToNode.get(nid);
    if (el && el.nodeType === 1 && el.getBoundingClientRect) {
      var r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return {
          x: Math.round(r.left + (typeof rx === 'number' ? rx : 0.5) * r.width),
          y: Math.round(r.top + (typeof ry === 'number' ? ry : 0.5) * r.height),
        };
      }
    }
    return { x: fx || 0, y: fy || 0 };
  }

  function archeSetInput(nid, val, isCheck, triggerChange) {
    var el = idToNode.get(nid);
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) {
      el.textContent = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    if (isCheck) {
      el.checked = Boolean(val);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    var prev = el.value;
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(el, String(val));
    else el.value = String(val);
    if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
      try { el._valueTracker.setValue(prev); } catch (e) {}
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    if (triggerChange) el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };

  function archeSyncScroll(nid, st, sl) {
    if (nid === 1 || nid === 3) {
      window.scrollTo(sl || 0, st || 0);
      if (window.__archeTickIO) window.__archeTickIO();
      return;
    }
    var el = idToNode.get(nid);
    if (el && el.nodeType === 1) {
      el.scrollTop = st || 0;
      el.scrollLeft = sl || 0;
      if (window.__archeTickIO) window.__archeTickIO();
    }
  }

  function archeNav(p) {
    if (typeof p === 'string' && p[0] === '/' && p[1] !== '/') {
      try {
        history.pushState({}, '', p);
        window.dispatchEvent(new PopStateEvent('popstate'));
      } catch (e) {}
    }
  }

  // Lightweight Form-Draft & Scroll-Position Capture/Restore for 0-MB Cold Dehydration Reuse!
  // Never captures password fields. Allows 1 user to open dozens of tabs with 0 lost drafts!
  function archeCaptureDraft() {
    var fields = [];
    try {
      var list = document.querySelectorAll('input, textarea, select');
      for (var i = 0; i < list.length && fields.length < 48; i++) {
        var el = list[i];
        var tag = el.tagName;
        var type = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : tag.toLowerCase();
        if (type === 'password' || type === 'hidden' || type === 'file' || type === 'submit' || type === 'button' || type === 'reset') continue;
        var id = el.id ? ('#' + el.id) : '';
        var name = !id && el.name ? (tag.toLowerCase() + '[name="' + String(el.name).replace(/"/g, '\\"') + '"]') : '';
        var sel = id || name || (tag.toLowerCase() + ':idx:' + i);
        if (type === 'checkbox' || type === 'radio') {
          if (el.checked !== el.defaultChecked) fields.push({ s: sel, k: 'chk', v: !!el.checked });
        } else {
          var val = String(el.value || '');
          if (val && val !== String(el.defaultValue || '') && val.length <= 4096) {
            fields.push({ s: sel, k: 'val', v: val });
          }
        }
      }
    } catch (e) {}
    var sx = Math.round(window.scrollX || 0);
    var sy = Math.round(window.scrollY || 0);
    if (!fields.length && sx === 0 && sy === 0) return null;
    return { sx: sx, sy: sy, fields: fields, at: Date.now() };
  };

  function archeRestoreDraft(draft) {
    if (!draft || typeof draft !== 'object') return false;
    var restored = false;
    try {
      var list = document.querySelectorAll('input, textarea, select');
      var fields = Array.isArray(draft.fields) ? draft.fields : [];
      for (var i = 0; i < fields.length; i++) {
        var f = fields[i];
        if (!f || !f.s) continue;
        var el = null;
        if (f.s.indexOf(':idx:') > 0) {
          var idx = Number(f.s.split(':idx:')[1]);
          if (idx >= 0 && idx < list.length) el = list[idx];
        } else {
          try { el = document.querySelector(f.s); } catch (e) {}
        }
        if (!el) continue;
        if (f.k === 'chk') {
          el.checked = !!f.v;
          el.dispatchEvent(new Event('change', { bubbles: true }));
          restored = true;
        } else if (f.k === 'val') {
          var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
          var desc = Object.getOwnPropertyDescriptor(proto, 'value');
          var prev = el.value;
          if (desc && typeof desc.set === 'function') desc.set.call(el, String(f.v));
          else el.value = String(f.v);
          if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
            try { el._valueTracker.setValue(prev); } catch (e) {}
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          restored = true;
        }
      }
      if ((draft.sx || draft.sy) && typeof window.scrollTo === 'function') {
        window.scrollTo(Number(draft.sx) || 0, Number(draft.sy) || 0);
        restored = true;
      }
    } catch (e) {}
    return restored;
  };

  // Ultra-fast (<500us) direct Blink DOM event dispatch (zero InputRouter BeginFrame-ACK 5s stall!)
  var dragAnchor = null;
  function archeDispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'mouse') {
      var e = String(msg.e || '');
      var el = idToNode.get(msg.nid) || document.body;
      var rawX = Number(msg.x) || 0, rawY = Number(msg.y) || 0;
      var cx = rawX, cy = rawY;
      if (e === 'mousedown' || e === 'click' || e === 'dblclick') {
        if (el && el.nodeType === 1 && el.getBoundingClientRect) {
          var r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            cx = r.left + (typeof msg.rx === 'number' ? msg.rx : 0.5) * r.width;
            cy = r.top + (typeof msg.ry === 'number' ? msg.ry : 0.5) * r.height;
          }
        }
        if (e === 'mousedown') dragAnchor = { rawX: rawX, rawY: rawY, cx: cx, cy: cy };
      } else if (e === 'mousemove' || e === 'mouseup') {
        if (dragAnchor) {
          cx = dragAnchor.cx + (rawX - dragAnchor.rawX);
          cy = dragAnchor.cy + (rawY - dragAnchor.rawY);
          if (e === 'mouseup') dragAnchor = null;
        }
      }
      var init = {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: cx, clientY: cy, screenX: cx, screenY: cy,
        button: Number(msg.b) || 0, buttons: Number(msg.bs) || 0,
        ctrlKey: Boolean(msg.ctrl), shiftKey: Boolean(msg.shift), altKey: Boolean(msg.alt), metaKey: Boolean(msg.meta),
      };
      if (e === 'mousedown') {
        if (typeof el.focus === 'function') { try { el.focus({ preventScroll: true }); } catch (ex) {} }
        el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init)));
        el.dispatchEvent(new MouseEvent('mousedown', init));
      } else if (e === 'mousemove') {
        el.dispatchEvent(new PointerEvent('pointermove', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init)));
        el.dispatchEvent(new MouseEvent('mousemove', init));
      } else if (e === 'mouseup') {
        el.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init)));
        el.dispatchEvent(new MouseEvent('mouseup', init));
      } else if (e === 'click') {
        var clickEv = new MouseEvent('click', init);
        var notCancelled = el.dispatchEvent(clickEv);
        if (notCancelled && el && el.nodeType === 1) {
          try {
            // 1. <label> activation -> focus associated text/select control (checkbox/radio synced cleanly via client change->check)
            var lbl = el.closest ? el.closest('label') : null;
            var directCtrl = el.closest ? el.closest('a,button,input,select,textarea,summary') : null;
            if (lbl && (!directCtrl || !lbl.contains(directCtrl)) && lbl.control && !lbl.control.disabled) {
              var lc = lbl.control;
              if (lc.tagName !== 'INPUT' || (lc.type !== 'checkbox' && lc.type !== 'radio')) {
                if (typeof lc.focus === 'function') lc.focus({ preventScroll: true });
              }
            }
            // 2. Native <button type="submit"> / <input type="submit">
            // (Note: Blink's HTMLSummaryElement::DefaultEventHandler already handles synthetic click on <summary>!)
            var subBtn = el.closest ? el.closest('button, input[type="submit"], input[type="image"]') : null;
            if (subBtn && subBtn.form && !subBtn.disabled) {
              var btype = String(subBtn.getAttribute('type') || (subBtn.tagName === 'BUTTON' ? 'submit' : '')).toLowerCase();
              if (btype === 'submit' || btype === 'image') {
                if (typeof subBtn.form.requestSubmit === 'function') subBtn.form.requestSubmit(subBtn);
                else subBtn.form.submit();
              }
            }
            // 5. Native <a href> / <area href> MPA navigation (real Blink document load!)
            var anchor = el.closest ? el.closest('a[href], area[href]') : null;
            if (anchor) {
              var rawHref = String(anchor.getAttribute('href') || '').trim();
              if (rawHref && !/^javascript:/i.test(rawHref) && !/^mailto:|^tel:/i.test(rawHref)) {
                if (anchor.hasAttribute('download') || rawHref.indexOf('blob:') === 0 || rawHref.indexOf('data:') === 0) {
                  anchor.click();
                } else {
                  var targetWin = (anchor.ownerDocument && anchor.ownerDocument.defaultView) || window;
                  var targetUrl = new URL(rawHref, targetWin.location.href || ORIGIN);
                  var originUrl = new URL(ORIGIN);
                  if (targetUrl.origin === originUrl.origin) {
                    if (targetUrl.pathname === targetWin.location.pathname && targetUrl.search === targetWin.location.search && targetUrl.hash) {
                      targetWin.location.hash = targetUrl.hash;
                      var hashEl = anchor.ownerDocument.getElementById(targetUrl.hash.slice(1));
                      if (hashEl && hashEl.scrollIntoView) hashEl.scrollIntoView();
                    } else {
                      targetWin.location.assign(targetUrl.href);
                    }
                  }
                }
              }
            }
          } catch (actErr) {}
        }
      } else if (e === 'dblclick') {
        el.dispatchEvent(new MouseEvent('dblclick', init));
      } else if (e === 'mouseover') {
        el.dispatchEvent(new PointerEvent('pointerover', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, init)));
        el.dispatchEvent(new MouseEvent('mouseover', init));
        el.dispatchEvent(new MouseEvent('mouseenter', Object.assign({}, init, { bubbles: false })));
      }
    } else if (msg.t === 'wheel') {
      var wel = idToNode.get(msg.nid) || document.body;
      var wr = wel.getBoundingClientRect ? wel.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      var wx = wr.width > 0 ? (wr.left + wr.width / 2) : (Number(msg.x) || 0);
      var wy = wr.height > 0 ? (wr.top + wr.height / 2) : (Number(msg.y) || 0);
      wel.dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: wx, clientY: wy, deltaX: Number(msg.dx) || 0, deltaY: Number(msg.dy) || 0, deltaMode: 0,
      }));
    } else if (msg.t === 'key') {
      var kel = idToNode.get(msg.nid) || document.activeElement || document.body;
      var k = String(msg.k || '');
      var kInit = {
        bubbles: true, cancelable: true, composed: true, view: window,
        key: k, code: String(msg.c || k),
        ctrlKey: Boolean(msg.ctrl), shiftKey: Boolean(msg.shift), altKey: Boolean(msg.alt), metaKey: Boolean(msg.meta),
      };
      var notCanceled = kel.dispatchEvent(new KeyboardEvent('keydown', kInit));
      if (notCanceled && kel.isContentEditable && !kInit.ctrlKey && !kInit.metaKey && !kInit.altKey) {
        try {
          var kdoc = kel.ownerDocument || document;
          if (k.length === 1) kdoc.execCommand('insertText', false, k);
          else if (k === 'Backspace') kdoc.execCommand('delete', false);
          else if (k === 'Enter') kdoc.execCommand('insertLineBreak', false);
        } catch (ex) {}
      }
      kel.dispatchEvent(new KeyboardEvent('keyup', kInit));
      if (k === 'Enter' && kel.form) {
        kel.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    } else if (msg.t === 'paste') {
      var pel = idToNode.get(msg.nid) || document.activeElement || document.body;
      var pText = String(msg.text || '');
      if (pel && typeof pel.focus === 'function') { try { pel.focus({ preventScroll: true }); } catch (ex) {} }
      try {
        var dt = new DataTransfer();
        dt.setData('text/plain', pText);
        var pev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
        var allowPaste = pel.dispatchEvent(pev);
        if (allowPaste) {
          var pdoc = pel.ownerDocument || document;
          if (pel.isContentEditable) {
            pdoc.execCommand('insertText', false, pText);
          } else if (pel.tagName === 'INPUT' || pel.tagName === 'TEXTAREA') {
            var s0 = typeof pel.selectionStart === 'number' ? pel.selectionStart : pel.value.length;
            var s1 = typeof pel.selectionEnd === 'number' ? pel.selectionEnd : pel.value.length;
            var nextVal = pel.value.slice(0, s0) + pText + pel.value.slice(s1);
            archeSetInput(msg.nid, nextVal, false, false);
          }
        }
      } catch (ex) {}
    } else if (msg.t === 'dnd') {
      var srcEl = idToNode.get(Number(msg.srcNid));
      var dstEl = idToNode.get(Number(msg.dstNid));
      if (srcEl && dstEl) {
        try {
          var ddt = new DataTransfer();
          if (msg.text) ddt.setData('text/plain', String(msg.text));
          srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, composed: true, dataTransfer: ddt }));
          dstEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, composed: true, dataTransfer: ddt }));
          dstEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, composed: true, dataTransfer: ddt }));
          dstEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: ddt }));
          srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, composed: true, dataTransfer: ddt }));
        } catch (ex) {}
      }
    }
  }

  try {
    Object.defineProperty(window, BRIDGE_KEY, {
      value: Object.freeze({
        startSnapshot: archeStartSnapshot,
        setFrozen: archeSetFrozen,
        getNode: archeGetNode,
        resolvePoint: archeResolvePoint,
        setInput: archeSetInput,
        syncScroll: archeSyncScroll,
        nav: archeNav,
        captureDraft: archeCaptureDraft,
        restoreDraft: archeRestoreDraft,
        dispatch: archeDispatch,
      }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  } catch (e) {}
})();`;
}

module.exports = { buildBlinkBridgeScript };
