(function () {
  'use strict';
  // Arche 3.0 True-Blink Split-Browser Client Executor (~8 KB, ZERO origin JS, ZERO origin APIs!)
  // Replays binary DOM / ShadowDOM / CSS-in-JS / Canvas2D opcodes natively on visitor's Chrome Blink + GPU.
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var OP = { INIT: 1, CREATE: 2, INSERT: 3, REMOVE: 4, ATTR: 5, TEXT: 6, PROP: 7, META: 8, CANVAS: 9, DOWNLOAD: 10, STATS: 11, CSSRULE: 12, SHADOW: 13, UPLOAD: 14, DIALOG: 15 };

  var nodeMap = new Map();
  var elemToNid = new WeakMap();
  function resetRootMaps() {
    nodeMap.clear();
    nodeMap.set(1, document.documentElement);
    nodeMap.set(2, document.head);
    nodeMap.set(3, document.body);
    elemToNid.set(document.documentElement, 1);
    elemToNid.set(document.head, 2);
    elemToNid.set(document.body, 3);
  }
  resetRootMaps();

  var ws = null;
  var seq = 0;
  var sentAt = Object.create(null);
  var lastServerUs = 0;
  var lastRttMs = 0;
  var totalOpsBytes = 0;
  var totalBatches = 0;
  var lifeState = 'hot'; // 'hot' | 'warm' | 'hibernated'
  var currentTabId = '';
  var shieldState = '';
  var hibernatedDropped = false;
  var reconnectTimer = null;
  var hasInited = false;
  var rateLimitedUntil = 0;
  var consecutiveWsFailures = 0;
  var wakingFromCold = false;
  var pendingWakeAction = null;
  var pendingLocalDraftSnap = null;
  var offloadStats = { inputsCoalesced: 0, hoversSuppressed: 0, scrollsSuppressed: 0, coldDraftsReplayed: 0 };
  var hudEl = null;
  var noticeEl = null;
  var showHud = false;
  try {
    showHud = (location.search.indexOf('__arche_hud=1') >= 0)
      || (window.__ARCHE_SHOW_HUD__ === true)
      || (typeof localStorage !== 'undefined' && localStorage.getItem('__arche_hud') === '1');
  } catch (e) {}

  function ensureHud() {
    if (!showHud) return null;
    if (hudEl && hudEl.isConnected) return hudEl;
    var existing = document.querySelector('[data-split-hud="1"]');
    if (existing) {
      hudEl = existing;
      return hudEl;
    }
    hudEl = document.createElement('div');
    hudEl.setAttribute('data-split-hud', '1');
    hudEl.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:6px 12px;border-radius:999px;background:rgba(15,23,42,.88);color:#f8fafc;font:12px/1.2 system-ui,sans-serif;pointer-events:none;box-shadow:0 4px 16px rgba(0,0,0,.22)';
    hudEl.textContent = '⚡ Arche 3.3 真Blink裂脑 (0源站JS·0GPU) · 连接中...';
    document.documentElement.appendChild(hudEl);
    return hudEl;
  }
  ensureHud();

  function showNotice(text, autoHideMs) {
    if (!noticeEl || !noticeEl.isConnected) {
      noticeEl = document.createElement('div');
      noticeEl.setAttribute('data-split-hud', '1');
      noticeEl.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:2147483647;padding:10px 18px;border-radius:10px;background:rgba(15,23,42,.92);color:#f8fafc;font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.24);max-width:85vw;text-align:center;';
      document.documentElement.appendChild(noticeEl);
    }
    noticeEl.textContent = String(text || '');
    noticeEl.style.display = 'block';
    if (autoHideMs > 0) {
      setTimeout(function () { if (noticeEl) noticeEl.style.display = 'none'; }, autoHideMs);
    }
  }

  function updateHud() {
    try { document.documentElement.dataset.archeState = lifeState; } catch (e) {}
    var h = ensureHud();
    if (!h) return;
    if (shieldState === 'trapped') {
      h.textContent = '🛡️ 虚影 AI 蜜罐已触发 · 已切换高强度防御态';
      return;
    }
    if (lifeState === 'warm') {
      h.textContent = '❄️ Arche 3.3 温冻结 (0%CPU·保留草稿) · 点击3ms唤醒';
      return;
    }
    if (lifeState === 'hibernated') {
      h.textContent = '💤 Arche 3.3 冷休眠 (0MB) · 点击瞬时重水合';
      return;
    }
    h.textContent = '⚡ Arche 3.3 真Blink裂脑 (0源站JS·0GPU) · 服务端 ' + lastServerUs + 'µs · RTT ' + lastRttMs + 'ms · ' + totalBatches + '帧/' + Math.round(totalOpsBytes / 1024) + 'KB';
  }

  var hasPhantomFont = Boolean(document.querySelector('style[data-split-shell="1"]') && String(document.querySelector('style[data-split-shell="1"]').textContent || '').indexOf('XyPh') >= 0);
  function injectPhantomCss(cssText) {
    var s = String(cssText || '');
    if (!hasPhantomFont || !s) return s;
    if (s.indexOf('font') < 0 && s.indexOf('FONT') < 0) return s;
    // Never rewrite font-family inside @font-face { ... } declarations (must remain a single family name!)
    var ffBlocks = [];
    s = s.replace(/@font-face\s*\{[^}]*\}/gi, function (m) {
      ffBlocks.push(m);
      return '__ARCHE_FF_' + (ffBlocks.length - 1) + '__';
    });
    s = s.replace(/(font-family\s*:\s*)([^;{}]+)/gi, function (m, pfx, val) {
      return val.indexOf('XyPh') >= 0 ? m : (pfx + "'XyPh'," + val);
    });
    s = s.replace(/(\bfont\s*:\s*[^;{}]*?\b\d+(?:\.\d+)?(?:px|pt|em|rem|%|vw|vh|ex|ch)(?:\s*\/\s*[\d.a-z%]+)?\s+)([^;{}]+)/gi, function (m, pfx, val) {
      return val.indexOf('XyPh') >= 0 ? m : (pfx + "'XyPh'," + val);
    });
    if (ffBlocks.length) {
      s = s.replace(/__ARCHE_FF_(\d+)__/g, function (_, idx) { return ffBlocks[Number(idx)] || ''; });
    }
    return s;
  }

  function safeSetAttr(el, k, v) {
    if (!el || el.nodeType !== 1) return;
    var kl = String(k || '').toLowerCase();
    if (kl.indexOf('on') === 0) return;
    if (v === null || v === undefined) { try { el.removeAttribute(k); } catch (e) {} return; }
    var sv = String(v);
    if ((kl === 'href' || kl === 'src' || kl === 'action') && /^\s*(?:javascript|vbscript):/i.test(sv)) return;
    if (kl === 'style') sv = injectPhantomCss(sv);
    try { el.setAttribute(k, sv); } catch (e) {}
  }

  function createNode(nid, kind, tagOrText, attrs) {
    var n;
    if (kind === 2) {
      n = document.createTextNode(String(tagOrText || ''));
    } else {
      var tag = String(tagOrText || 'div');
      if (tag.toLowerCase() === 'script') tag = 'template';
      n = kind === 1 ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
      if (attrs && typeof attrs === 'object') {
        for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) safeSetAttr(n, k, attrs[k]);
      }
    }
    nodeMap.set(nid, n);
    elemToNid.set(n, nid);
    return n;
  }

  var pendingPrune = [];
  var pruneScheduled = false;
  function schedulePrune(node) {
    pendingPrune.push(node);
    if (pruneScheduled) return;
    pruneScheduled = true;
    Promise.resolve().then(function () {
      pruneScheduled = false;
      var list = pendingPrune;
      pendingPrune = [];
      for (var i = 0; i < list.length; i++) {
        var root = list[i];
        if (!root || root.isConnected) continue;
        var stack = [root];
        while (stack.length) {
          var cur = stack.pop();
          var id = elemToNid.get(cur);
          if (id && id >= 4) nodeMap.delete(id);
          if (cur.shadowRoot) stack.push(cur.shadowRoot);
          if (cur.childNodes && cur.childNodes.length) {
            for (var c = 0; c < cur.childNodes.length; c++) stack.push(cur.childNodes[c]);
          }
        }
      }
    });
  }

  function replayCanvas(nid, w, h, cmds) {
    var c = nodeMap.get(nid);
    if (!c || c.tagName !== 'CANVAS') return;
    if (w && c.width !== w) c.width = w;
    if (h && c.height !== h) c.height = h;
    var ctx = c.getContext && c.getContext('2d');
    if (!ctx || !Array.isArray(cmds)) return;
    for (var i = 0; i < cmds.length; i++) {
      var cmd = cmds[i];
      if (!Array.isArray(cmd) || !cmd.length) continue;
      if (cmd[0] === '__bitmap' && typeof cmd[1] === 'string' && cmd[1].indexOf('data:image/') === 0) {
        (function (dataUrl, cw, ch) {
          var img = new Image();
          img.onload = function () {
            try {
              ctx.clearRect(0, 0, cw || c.width, ch || c.height);
              ctx.drawImage(img, 0, 0, cw || c.width, ch || c.height);
            } catch (e) {}
          };
          img.src = dataUrl;
        })(cmd[1], w || c.width, h || c.height);
        continue;
      }
      if (cmd[0] === '=') { try { ctx[cmd[1]] = cmd[2]; } catch (e) {} }
      else if (typeof ctx[cmd[0]] === 'function') { try { ctx[cmd[0]].apply(ctx, cmd.slice(1)); } catch (e) {} }
    }
  }

  function applyCssRule(styleNid, action, idx, cssText) {
    var el = nodeMap.get(styleNid);
    if (!el || el.tagName !== 'STYLE' || !el.sheet) return;
    try {
      if (action === 'ins') {
        var at = Math.max(0, Math.min(Number(idx) || 0, el.sheet.cssRules.length));
        el.sheet.insertRule(injectPhantomCss(String(cssText || '')), at);
      } else if (action === 'del') {
        var di = Number(idx);
        if (di >= 0 && di < el.sheet.cssRules.length) el.sheet.deleteRule(di);
      }
    } catch (e) {}
  }

  function triggerClientUpload(inputNid, accept, multiple) {
    var picker = document.createElement('input');
    picker.type = 'file';
    if (accept) picker.accept = accept;
    if (multiple) picker.multiple = true;
    picker.style.display = 'none';
    picker.onchange = function () {
      if (!picker.files || !picker.files.length) return;
      var tasks = [];
      for (var i = 0; i < picker.files.length; i++) {
        (function (f) {
          tasks.push(new Promise(function (resolve) {
            var r = new FileReader();
            r.onload = function () {
              var s = String(r.result || '');
              var idx = s.indexOf(',');
              resolve({ name: f.name, type: f.type || 'application/octet-stream', b64: idx >= 0 ? s.slice(idx + 1) : '' });
            };
            r.readAsDataURL(f);
          }));
        })(picker.files[i]);
      }
      Promise.all(tasks).then(function (files) {
        fetch('/rbi/upload', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tabId: currentTabId, inputNid: inputNid, files: files }),
        }).catch(function () {});
      });
      if (picker.parentNode) picker.parentNode.removeChild(picker);
    };
    document.body.appendChild(picker);
    picker.click();
  }

  // Volatile in-memory client draft capture (NEVER persisted to disk/localStorage) for seamless L0 -> L1 upgrade
  // AND Cold-Dehydration client-held reading wake without losing any keystroke typed while reconnecting!
  function captureVolatileClientDrafts() {
    var fields = [];
    var activeSpec = null;
    try {
      var list = document.querySelectorAll('input, textarea, select');
      var ae = document.activeElement;
      for (var i = 0; i < list.length && fields.length < 48; i++) {
        var el = list[i];
        var tag = el.tagName;
        var type = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : tag.toLowerCase();
        if (type === 'hidden' || type === 'file' || type === 'submit' || type === 'button' || type === 'reset') continue;
        var spec = {
          id: el.id ? String(el.id) : '',
          name: el.name ? String(el.name) : '',
          tag: tag,
          type: type,
          idx: i,
        };
        if (el === ae) {
          activeSpec = Object.assign({ selStart: typeof el.selectionStart === 'number' ? el.selectionStart : -1 }, spec);
        }
        if (type === 'checkbox' || type === 'radio') {
          if (el.checked !== el.defaultChecked) fields.push(Object.assign({ kind: 'chk', checked: !!el.checked }, spec));
        } else {
          var v = String(el.value || '');
          if (v && v !== String(el.defaultValue || '') && v.length <= 4096) {
            fields.push(Object.assign({ kind: 'val', value: v }, spec));
          }
        }
      }
    } catch (e) {}
    return {
      fields: fields,
      active: activeSpec,
      sx: Math.round(window.scrollX || 0),
      sy: Math.round(window.scrollY || 0),
    };
  }

  function matchControlInDoc(spec, list) {
    if (!spec) return null;
    if (spec.id) {
      var byId = document.getElementById(spec.id);
      if (byId) return byId;
    }
    if (spec.name) {
      try {
        var byName = document.querySelector(String(spec.tag || 'input').toLowerCase() + '[name="' + String(spec.name).replace(/"/g, '\\"') + '"]');
        if (byName) return byName;
      } catch (e) {}
    }
    if (typeof spec.idx === 'number' && spec.idx >= 0 && spec.idx < list.length) {
      var cand = list[spec.idx];
      if (cand && cand.tagName === spec.tag) return cand;
    }
    return null;
  }

  function replayVolatileClientDrafts(snap) {
    if (!snap) return false;
    var replayed = false;
    var remaining = [];
    try {
      var list = document.querySelectorAll('input, textarea, select');
      var fields = Array.isArray(snap.fields) ? snap.fields : [];
      for (var i = 0; i < fields.length; i++) {
        var f = fields[i];
        var el = matchControlInDoc(f, list);
        if (!el) { remaining.push(f); continue; }
        var id = nidOf(el);
        if (f.kind === 'chk') {
          el.checked = !!f.checked;
          if (id) send({ t: 'check', nid: id, checked: !!f.checked });
          replayed = true;
        } else if (f.kind === 'val') {
          if (el.value !== f.value) {
            el.value = f.value;
            if (id) send({ t: 'input', nid: id, v: f.value, change: true });
            replayed = true;
          }
        }
      }
      snap.fields = remaining;
      if (snap.active && !snap.activeRestored) {
        var ael = matchControlInDoc(snap.active, list);
        if (ael && typeof ael.focus === 'function') {
          snap.activeRestored = true;
          ael.focus({ preventScroll: true });
          if (typeof snap.active.selStart === 'number' && snap.active.selStart >= 0 && typeof ael.setSelectionRange === 'function') {
            try { ael.setSelectionRange(snap.active.selStart, snap.active.selStart); } catch (e) {}
          }
        }
      }
      if ((snap.sx || snap.sy) && !snap.scrollRestored) {
        snap.scrollRestored = true;
        try { window.scrollTo(snap.sx, snap.sy); } catch (e) {}
      }
    } catch (e) {}
    if (replayed) offloadStats.coldDraftsReplayed++;
    return replayed;
  }

  function schedulePendingDraftReplay() {
    if (!pendingLocalDraftSnap) return;
    if (Date.now() > pendingLocalDraftSnap.expiresAt) { pendingLocalDraftSnap = null; return; }
    replayVolatileClientDrafts(pendingLocalDraftSnap);
    if (!pendingLocalDraftSnap.fields.length && (!pendingLocalDraftSnap.active || pendingLocalDraftSnap.activeRestored)) {
      pendingLocalDraftSnap = null;
    }
  }

  function applyOp(op) {
    if (!Array.isArray(op) || !op.length) return;
    var code = op[0];
    if (code === OP.INIT) {
      var shouldCaptureLocalDrafts = Boolean(window.__archeL0UpgradeHint || wakingFromCold);
      var localDraftSnap = shouldCaptureLocalDrafts ? captureVolatileClientDrafts() : null;
      var savedWakeAction = wakingFromCold ? pendingWakeAction : null;
      wakingFromCold = false;
      pendingWakeAction = null;
      lifeState = 'hot';
      var info = op[1] || {};
      if (info.title) document.title = info.title;
      resetRootMaps();
      var headKids = Array.prototype.slice.call(document.head.childNodes);
      for (var hi = 0; hi < headKids.length; hi++) {
        var hk = headKids[hi];
        if (hk.nodeType === 1 && hk.hasAttribute && hk.hasAttribute('data-split-shell')) continue;
        document.head.removeChild(hk);
      }
      document.body.textContent = '';
      if (info.htmlAttrs) for (var a in info.htmlAttrs) safeSetAttr(document.documentElement, a, info.htmlAttrs[a]);
      if (info.bodyAttrs) for (var b in info.bodyAttrs) safeSetAttr(document.body, b, info.bodyAttrs[b]);
      if (Array.isArray(info.headNodes)) for (var i = 0; i < info.headNodes.length; i++) applyOp(info.headNodes[i]);
      if (Array.isArray(info.bodyNodes)) for (var j = 0; j < info.bodyNodes.length; j++) applyOp(info.bodyNodes[j]);
      if (info.path && info.path !== location.pathname + location.search) {
        try {
          if (hasInited) history.pushState({}, '', info.path);
          else history.replaceState({}, '', info.path);
        } catch (e) {}
      }
      if (hasInited && !shouldCaptureLocalDrafts) {
        try { window.scrollTo(0, 0); } catch (e) {}
      }
      hasInited = true;
      updateHud();
      if (localDraftSnap && (localDraftSnap.fields.length || localDraftSnap.active)) {
        localDraftSnap.expiresAt = Date.now() + 3000;
        pendingLocalDraftSnap = localDraftSnap;
        schedulePendingDraftReplay();
      }
      var replayHint = window.__archeL0UpgradeHint || savedWakeAction;
      window.__archeL0UpgradeHint = null;
      if (replayHint) {
        setTimeout(function () {
          try {
            var target = null;
            if (replayHint.id) target = document.getElementById(replayHint.id);
            else if (replayHint.name) target = document.querySelector('[name="' + String(replayHint.name).replace(/"/g, '\\"') + '"]');
            else if (replayHint.tag && replayHint.text) {
              var cands = document.querySelectorAll(replayHint.tag);
              for (var ci = 0; ci < cands.length; ci++) {
                if (String(cands[ci].textContent || '').trim() === replayHint.text) { target = cands[ci]; break; }
              }
            }
            if (!target && replayHint.tag && typeof replayHint.idx === 'number') {
              var byTag = document.querySelectorAll(replayHint.tag);
              if (replayHint.idx >= 0 && replayHint.idx < byTag.length) target = byTag[replayHint.idx];
            }
            if (!target) return;
            if (replayHint.action === 'focus') {
              if (!localDraftSnap || !localDraftSnap.active) {
                if (typeof target.focus === 'function') target.focus();
              }
            } else if (replayHint.action === 'click' || replayHint.action === 'submit') {
              var r = target.getBoundingClientRect ? target.getBoundingClientRect() : { left: 0, top: 0, width: 10, height: 10 };
              send({ t: 'mouse', e: 'click', nid: nidOf(target), x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), rx: 0.5, ry: 0.5, b: 0, bs: 0 });
            }
          } catch (ex) {}
        }, 30);
      }
      return;
    }
    if (code === OP.CREATE) { createNode(op[1], op[2], op[3], op[4]); return; }
    if (code === OP.INSERT) {
      var p = nodeMap.get(op[1]), c = nodeMap.get(op[2]), ref = op[3] ? nodeMap.get(op[3]) : null;
      if (p && c) {
        if (hasPhantomFont && p.tagName === 'STYLE' && c.nodeType === 3) {
          c.nodeValue = injectPhantomCss(c.nodeValue);
        }
        try { if (ref && ref.parentNode === p) p.insertBefore(c, ref); else p.appendChild(c); } catch (e) {}
      }
      return;
    }
    if (code === OP.REMOVE) {
      var rc = nodeMap.get(op[2]);
      if (rc) {
        if (rc.parentNode) { try { rc.parentNode.removeChild(rc); } catch (e) {} }
        schedulePrune(rc);
      }
      return;
    }
    if (code === OP.ATTR) {
      var ae = nodeMap.get(op[1]);
      if (ae) safeSetAttr(ae, op[2], op[3]);
      return;
    }
    if (code === OP.TEXT) {
      var te = nodeMap.get(op[1]);
      if (te) {
        var tv = String(op[2] || '');
        if (hasPhantomFont && te.parentNode && te.parentNode.tagName === 'STYLE') tv = injectPhantomCss(tv);
        te.nodeValue = tv;
      }
      return;
    }
    if (code === OP.PROP) {
      var pe = nodeMap.get(op[1]);
      if (pe) {
        var prop = op[2], val = op[3];
        if (prop === 'value' && document.activeElement === pe) {
          if (isComposing || (Date.now() - lastLocalInputAt) < 420 || pe.value === String(val)) return;
        }
        try { pe[prop] = val; } catch (e) {}
      }
      return;
    }
    if (code === OP.META) {
      var m = op[1] || {};
      if (m.tabId) currentTabId = String(m.tabId);
      if (m.state) { lifeState = m.state; updateHud(); }
      if (m.challengeRequired) {
        var waitSec = Math.max(5, Number(m.retryAfterSec) || 15);
        rateLimitedUntil = Date.now() + waitSec * 1000;
        hibernatedDropped = true;
        showNotice('检测到短时间高频切换标签页，请等待 ' + waitSec + ' 秒或刷新页面完成安全验证。', waitSec * 1000);
        return;
      }
      if (m.dropWs) {
        hibernatedDropped = true;
        if (ws && ws.readyState === 1) { try { ws.close(1000, 'idle-dehydrated'); } catch (e) {} }
      }
      if (m.shield) { shieldState = m.shield; updateHud(); }
      if (m.title) document.title = m.title;
      if (typeof m.path === 'string' && m.path[0] === '/' && m.path !== location.pathname + location.search) {
        try {
          if (hasInited) history.pushState({}, '', m.path);
          else history.replaceState({}, '', m.path);
        } catch (e) {}
      }
      return;
    }
    if (code === OP.DIALOG) {
      var msgText = String(op[2] || '').trim();
      if (msgText) showNotice(msgText, 4500);
      return;
    }
    if (code === OP.CANVAS) { replayCanvas(op[1], op[2], op[3], op[4]); return; }
    if (code === OP.CSSRULE) { applyCssRule(op[1], op[2], op[3], op[4]); return; }
    if (code === OP.SHADOW) {
      var host = nodeMap.get(op[1]);
      if (host && host.attachShadow) {
        try {
          var sr = host.shadowRoot || host.attachShadow({ mode: 'open' });
          nodeMap.set(op[2], sr);
          elemToNid.set(sr, op[2]);
        } catch (e) {}
      }
      return;
    }
    if (code === OP.UPLOAD) { triggerClientUpload(op[1], op[2], op[3]); return; }
    if (code === OP.DOWNLOAD) {
      var a = document.createElement('a');
      a.href = '/rbi/download?token=' + encodeURIComponent(op[1]);
      if (op[2]) a.setAttribute('download', String(op[2]));
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      if (a.parentNode) a.parentNode.removeChild(a);
      return;
    }
    if (code === OP.STATS) {
      var st = op[1] || {};
      lastServerUs = st.serverUs || 0;
      if (st.seq && sentAt[st.seq]) {
        lastRttMs = Math.round((performance.now() - sentAt[st.seq]) * 10) / 10;
        delete sentAt[st.seq];
      }
      updateHud();
    }
  }

  function buildWakeActionHint(el, action) {
    if (!el || el.nodeType !== 1) return null;
    var tag = el.tagName || '';
    var h = { action: action || 'click', tag: tag };
    if (el.id) h.id = String(el.id);
    else if (el.name) h.name = String(el.name);
    var txt = String(el.textContent || '').trim();
    if (txt && txt.length <= 64) h.text = txt;
    try {
      var all = document.querySelectorAll(tag);
      for (var i = 0; i < all.length; i++) {
        if (all[i] === el) { h.idx = i; break; }
      }
    } catch (e) {}
    return h;
  }

  function send(obj, sourceEl) {
    if (hibernatedDropped && obj) {
      // Only deliberate user interaction wakes a cold-hibernated tab (NEVER passive scroll/mouseover/mousemove/resize!)
      var isPassive = obj.t === 'scroll' || obj.t === 'resize' || (obj.t === 'mouse' && (obj.e === 'mouseover' || obj.e === 'mousemove'));
      if (isPassive) return;
      if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
      hibernatedDropped = false;
      wakingFromCold = true;
      if (obj.t === 'mouse' && obj.e === 'click' && sourceEl) {
        pendingWakeAction = buildWakeActionHint(sourceEl, 'click');
      }
      connect();
      return;
    }
    if (!ws || ws.readyState !== 1) return;
    seq = (seq + 1) >>> 0;
    obj.seq = seq;
    if (obj.t !== 'scroll' && obj.t !== 'vis' && obj.t !== 'resize') {
      var nowPerf = performance.now();
      sentAt[seq] = nowPerf;
      if ((seq & 63) === 0) {
        for (var sk in sentAt) {
          if (nowPerf - sentAt[sk] > 30000) delete sentAt[sk];
        }
      }
    }
    ws.send(JSON.stringify(obj));
  }

  function nidOf(el) {
    var cur = el;
    while (cur && cur !== document) {
      var id = elemToNid.get(cur);
      if (id) return id;
      cur = cur.parentNode || cur.host;
    }
    return 3;
  }

  function eventTargetOf(e) {
    return (e && typeof e.composedPath === 'function' && e.composedPath()[0]) || (e && e.target);
  }
  function mousePayload(name, e) {
    var tgt = eventTargetOf(e);
    var id = nidOf(tgt);
    var el = nodeMap.get(id);
    var rx = 0.5, ry = 0.5;
    if (el && el.nodeType === 1 && el.getBoundingClientRect) {
      var r = el.getBoundingClientRect();
      if (r.width > 0) rx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      if (r.height > 0) ry = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
    }
    return { t: 'mouse', e: name, nid: id, x: Math.round(e.clientX), y: Math.round(e.clientY), rx: Math.round(rx * 1000) / 1000, ry: Math.round(ry * 1000) / 1000, b: e.button, bs: e.buttons, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey };
  }

  // Client-side scroll offload: 180ms debounce + duplicate suppression + never wake warm/cold tabs on passive scroll!
  var scrollTimers = new WeakMap();
  var lastScrollSent = new WeakMap();
  document.addEventListener('scroll', function (e) {
    if (lifeState !== 'hot' || hibernatedDropped) {
      offloadStats.scrollsSuppressed++;
      return;
    }
    var t = e.target === document ? document.documentElement : e.target;
    if (!t || scrollTimers.has(t)) return;
    var tid = setTimeout(function () {
      scrollTimers.delete(t);
      if (lifeState !== 'hot' || hibernatedDropped) return;
      var id = t === document.documentElement ? 1 : elemToNid.get(t);
      if (!id) return;
      var st = Math.round((t === document.documentElement ? window.scrollY : t.scrollTop) || 0);
      var sl = Math.round((t === document.documentElement ? window.scrollX : t.scrollLeft) || 0);
      var prev = lastScrollSent.get(t);
      if (prev && prev.st === st && prev.sl === sl) {
        offloadStats.scrollsSuppressed++;
        return;
      }
      lastScrollSent.set(t, { st: st, sl: sl });
      send({ t: 'scroll', nid: id, st: st, sl: sl });
    }, 180);
    scrollTimers.set(t, tid);
  }, true);

  document.addEventListener('mousedown', function (e) {
    if (e.target && e.target.closest && e.target.closest('[data-split-hud]')) return;
    var tgt = eventTargetOf(e);
    flushPendingInputs(nidOf(tgt));
    // If clicking a file input directly on visitor side, intercept and upload cleanly
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'file') {
      e.preventDefault();
      triggerClientUpload(nidOf(e.target), e.target.getAttribute('accept') || '', Boolean(e.target.multiple));
      return;
    }
    send(mousePayload('mousedown', e), tgt);
  }, true);
  var movePending = null;
  var lastHoverNid = 0;
  var hoverTimer = null;
  function isHoverRelevant(el) {
    var cur = el;
    for (var depth = 0; depth < 3 && cur && cur.nodeType === 1; depth++) {
      var tag = cur.tagName;
      if (tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY' || tag === 'LABEL' || tag === 'LI' || tag === 'TR' || tag === 'TD' || tag === 'TH' || tag === 'SVG' || tag === 'CANVAS') return true;
      if (cur.hasAttribute && (cur.hasAttribute('role') || cur.hasAttribute('aria-haspopup') || cur.hasAttribute('tabindex') || cur.hasAttribute('title') || cur.hasAttribute('data-tooltip'))) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  document.addEventListener('mousemove', function (e) {
    if (e.buttons) {
      movePending = mousePayload('mousemove', e);
      return;
    }
    if (lifeState !== 'hot' || hibernatedDropped) return;
    var tgt = eventTargetOf(e);
    var nid = nidOf(tgt);
    if (nid === lastHoverNid) return;
    lastHoverNid = nid;
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    // Pure CSS :hover on static layout containers runs 100% locally in client browser — zero server round-trip!
    if (!nid || !isHoverRelevant(tgt)) {
      offloadStats.hoversSuppressed++;
      return;
    }
    var payload = mousePayload('mouseover', e);
    hoverTimer = setTimeout(function () {
      hoverTimer = null;
      if (lastHoverNid === nid && lifeState === 'hot' && !hibernatedDropped) send(payload);
    }, 240);
  }, true);
  (function pumpMove() {
    if (movePending) { var m = movePending; movePending = null; send(m); }
    requestAnimationFrame(pumpMove);
  })();
  document.addEventListener('mouseup', function (e) {
    if (e.target && e.target.closest && e.target.closest('[data-split-hud]')) return;
    send(mousePayload('mouseup', e), eventTargetOf(e));
  }, true);
  document.addEventListener('dblclick', function (e) {
    if (e.target && e.target.closest && e.target.closest('[data-split-hud]')) return;
    flushPendingInputs();
    send(mousePayload('dblclick', e), eventTargetOf(e));
  }, true);
  document.addEventListener('click', function (e) {
    var tgt = eventTargetOf(e);
    if (tgt && tgt.closest && tgt.closest('[data-split-hud]')) return;
    flushPendingInputs();
    var a = tgt && tgt.closest ? tgt.closest('a[href], area[href]') : null;
    if (a) {
      var href = String(a.getAttribute('href') || '').trim();
      if (href && href.indexOf('/split/') !== 0 && href.indexOf('/rbi/download') !== 0 && href[0] !== '#') {
        // Always prevent direct browser navigation/escape (both same-origin MPA and external sites);
        // server-side Blink executes real navigation and streams OP.INIT cleanly over WS!
        e.preventDefault();
      }
    } else if (tgt && tgt.closest && tgt.closest('summary')) {
      // Let server-side Blink be the single source of truth for <details><summary> toggle (prevents double-toggle race)
      e.preventDefault();
    }
    send(mousePayload('click', e), tgt);
  }, true);
  document.addEventListener('submit', function (e) { flushPendingInputs(); e.preventDefault(); }, true);

  document.addEventListener('wheel', function (e) {
    var cur = eventTargetOf(e);
    var hit = null;
    while (cur && cur !== document && cur !== document.body && cur !== document.documentElement) {
      if (cur.__splitWheel === 1) { hit = cur; break; }
      cur = cur.parentNode || cur.host;
    }
    if (!hit) return;
    e.preventDefault();
    send({ t: 'wheel', nid: nidOf(hit), x: Math.round(e.clientX), y: Math.round(e.clientY), dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) });
  }, { capture: true, passive: false });

  // Client-side input coalescing: local typing stays 0ms in visitor's native <input>,
  // batched to server every 120ms (or flushed immediately on Enter/Tab/blur/click/change)!
  var isComposing = false;
  var lastLocalInputAt = 0;
  var pendingInputs = new Map(); // nid -> { nid, v, change, timer }
  var INPUT_COALESCE_MS = 120;

  function flushPendingInputs(skipNid) {
    if (!pendingInputs.size) return;
    var entries = [];
    pendingInputs.forEach(function (rec, k) {
      if (skipNid && k === skipNid) return;
      entries.push(rec);
    });
    for (var i = 0; i < entries.length; i++) {
      var rec = entries[i];
      if (rec.timer) clearTimeout(rec.timer);
      pendingInputs.delete(rec.nid);
      send({ t: 'input', nid: rec.nid, v: rec.v, change: !!rec.change });
    }
  }

  function emitInputValue(t, isChange) {
    if (!t || !elemToNid.has(t)) return;
    lastLocalInputAt = Date.now();
    var id = nidOf(t);
    var val = '';
    if (t.isContentEditable) {
      // Rich formatted contentEditable (TinyMCE/Quill/Feishu/ProseMirror): preserve rich HTML children via key/paste/composition!
      if (t.querySelector && t.querySelector('*')) return;
      val = String(t.textContent || '');
    } else if (t.type === 'checkbox' || t.type === 'radio') {
      return;
    } else {
      val = String(t.value || '');
    }
    if (isChange) {
      var existing = pendingInputs.get(id);
      if (existing && existing.timer) clearTimeout(existing.timer);
      pendingInputs.delete(id);
      send({ t: 'input', nid: id, v: val, change: true });
      return;
    }
    var prev = pendingInputs.get(id);
    if (prev) {
      if (prev.timer) clearTimeout(prev.timer);
      offloadStats.inputsCoalesced++;
    }
    var rec = { nid: id, v: val, change: false, timer: null };
    rec.timer = setTimeout(function () {
      if (pendingInputs.get(id) === rec) pendingInputs.delete(id);
      send({ t: 'input', nid: id, v: rec.v, change: false });
    }, INPUT_COALESCE_MS);
    pendingInputs.set(id, rec);
  }
  document.addEventListener('blur', function (e) {
    var t = e.target;
    if (!t || !elemToNid.has(t)) return;
    var id = nidOf(t);
    var rec = pendingInputs.get(id);
    if (rec) {
      if (rec.timer) clearTimeout(rec.timer);
      pendingInputs.delete(id);
      send({ t: 'input', nid: id, v: rec.v, change: true });
    }
  }, true);
  document.addEventListener('compositionstart', function () {
    isComposing = true;
  }, true);
  document.addEventListener('compositionend', function (e) {
    isComposing = false;
    var t = e.target;
    if (t && t.isContentEditable && t.querySelector && t.querySelector('*')) {
      if (e.data) send({ t: 'paste', nid: nidOf(t), text: String(e.data) });
      return;
    }
    emitInputValue(t, false);
  }, true);
  document.addEventListener('paste', function (e) {
    var tgt = eventTargetOf(e);
    if (!tgt) return;
    var txt = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
    if (!txt) return;
    var isPlainField = (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA');
    if (!isPlainField) {
      e.preventDefault();
      send({ t: 'paste', nid: nidOf(tgt), text: txt });
    }
  }, true);
  var dragSrcNid = 0;
  var dragSrcText = '';
  document.addEventListener('dragstart', function (e) {
    var tgt = eventTargetOf(e);
    if (!tgt) return;
    dragSrcNid = nidOf(tgt);
    dragSrcText = (tgt.dataset && tgt.dataset.id) || tgt.id || String(tgt.textContent || '').trim().slice(0, 128);
  }, true);
  document.addEventListener('dragover', function (e) {
    if (dragSrcNid) e.preventDefault();
  }, true);
  document.addEventListener('drop', function (e) {
    if (!dragSrcNid) return;
    e.preventDefault();
    var dst = eventTargetOf(e);
    var dstNid = nidOf(dst);
    if (dstNid) send({ t: 'dnd', srcNid: dragSrcNid, dstNid: dstNid, text: dragSrcText });
    dragSrcNid = 0;
    dragSrcText = '';
  }, true);
  document.addEventListener('input', function (e) {
    if (isComposing || e.isComposing) return;
    emitInputValue(e.target, false);
  }, true);
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !elemToNid.has(t)) return;
    if (t.type === 'checkbox' || t.type === 'radio') send({ t: 'check', nid: nidOf(t), checked: !!t.checked });
    else emitInputValue(t, true);
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    var k = e.key;
    var isNavOrEdit = (k === 'Enter' || k === 'Escape' || k === 'Tab' || k === 'Backspace' || k === 'Delete'
      || k === 'Home' || k === 'End' || k === 'PageUp' || k === 'PageDown'
      || k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight');
    var hasMod = (e.ctrlKey || e.metaKey || e.altKey);
    var tgt = eventTargetOf(e);
    var inEditable = tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable);
    // Keep browser-native Ctrl/Cmd+C/V/X/A inside text fields intact while forwarding app shortcuts (Ctrl+S/K/Z/Enter etc.)
    var isNativeClipboard = inEditable && (e.ctrlKey || e.metaKey) && !e.altKey && /^[cvxa]$/i.test(k);
    var isRichEditableChar = Boolean(tgt && tgt.isContentEditable && tgt.querySelector && tgt.querySelector('*') && k.length === 1 && !hasMod);
    if (isNavOrEdit || isRichEditableChar || (hasMod && !isNativeClipboard && k !== 'Control' && k !== 'Meta' && k !== 'Alt' && k !== 'Shift')) {
      if (k === 'Enter' || k === 'Tab' || k === 'Escape' || hasMod) flushPendingInputs();
      send({ t: 'key', nid: nidOf(tgt), k: k, c: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey });
    }
  }, true);
  window.addEventListener('popstate', function () {
    send({ t: 'nav', path: location.pathname + location.search });
  });
  window.addEventListener('resize', function () {
    send({ t: 'resize', w: window.innerWidth, h: window.innerHeight });
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      send({ t: 'vis', hidden: true });
    } else if (hibernatedDropped) {
      if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
      hibernatedDropped = false;
      connect();
    } else {
      send({ t: 'vis', hidden: false });
    }
  });

  function connect() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (rateLimitedUntil && Date.now() < rateLimitedUntil) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var wafMeta = document.querySelector('meta[name="arche-waf"]');
    var wafQs = '';
    if (wafMeta) {
      var c = String(wafMeta.getAttribute('content') || '');
      var mr = /risk=(\d+)/.exec(c);
      var ma = /act=([a-z0-9_-]+)/i.exec(c);
      if (mr) wafQs += '&risk=' + encodeURIComponent(mr[1]);
      if (ma) wafQs += '&act=' + encodeURIComponent(ma[1]);
    }
    var ticketMeta = document.querySelector('meta[name="arche-ws-ticket"]');
    if (ticketMeta) {
      var tk = String(ticketMeta.getAttribute('content') || '').trim();
      if (tk) wafQs += '&t=' + encodeURIComponent(tk);
    }
    var url = proto + '//' + location.host + '/rbi/ws?path=' + encodeURIComponent(location.pathname + location.search) + '&w=' + window.innerWidth + '&h=' + window.innerHeight + wafQs;
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    var decoder = new TextDecoder('utf-8');
    ws.onopen = function () {
      hibernatedDropped = false;
      consecutiveWsFailures = 0;
      if (document.hidden) send({ t: 'vis', hidden: true });
    };
    ws.onmessage = function (ev) {
      var txt = (ev.data instanceof ArrayBuffer) ? decoder.decode(ev.data) : String(ev.data);
      totalBatches++;
      totalOpsBytes += (ev.data instanceof ArrayBuffer) ? ev.data.byteLength : txt.length;
      var ops = null;
      try { ops = JSON.parse(txt); } catch (e) { return; }
      if (Array.isArray(ops)) {
        for (var i = 0; i < ops.length; i++) applyOp(ops[i]);
        if (pendingLocalDraftSnap) schedulePendingDraftReplay();
      }
    };
    ws.onclose = function (ev) {
      if (ev && ev.code === 4429) {
        hibernatedDropped = true;
        lifeState = 'hibernated';
        if (!rateLimitedUntil || Date.now() >= rateLimitedUntil) {
          rateLimitedUntil = Date.now() + 15000;
          showNotice('检测到短时间高频切换标签页，请稍后刷新页面完成安全验证。', 15000);
        }
        updateHud();
        return;
      }
      if (hibernatedDropped) {
        lifeState = 'hibernated';
        updateHud();
        return; // Zero idle WS connections until user clicks or returns to this tab!
      }
      consecutiveWsFailures++;
      // If initial WS handshake fails repeatedly (e.g. Xuying 471 clearance_missing or expired ws_ticket),
      // trigger a guarded full-page reload (max once per 10s) so the browser cleanly receives the HTML challenge or fresh ticket!
      if (!hasInited && consecutiveWsFailures >= 2) {
        var nowMs = Date.now();
        var lastReload = 0;
        try { lastReload = Number(sessionStorage.getItem('__arche_ws_reload_at') || 0); } catch (e) {}
        if (nowMs - lastReload > 10000) {
          try { sessionStorage.setItem('__arche_ws_reload_at', String(nowMs)); } catch (e) {}
          location.reload();
          return;
        }
        showNotice('安全会话连接中断，请刷新页面重新完成验证。', 0);
        return;
      }
      var h = ensureHud();
      if (h) h.textContent = '⚡ Arche 3.3 真Blink裂脑 · 重连中...';
      reconnectTimer = setTimeout(connect, Math.min(8000, 1500 * consecutiveWsFailures));
    };
  }

  window.__splitDebug = function () {
    return {
      engine: 'arche-3.4-true-blink',
      nodes: nodeMap.size,
      lifeState: lifeState,
      lastServerUs: lastServerUs,
      lastRttMs: lastRttMs,
      totalBatches: totalBatches,
      totalOpsBytes: totalOpsBytes,
      ready: !!(ws && ws.readyState === 1),
      inputsCoalesced: offloadStats.inputsCoalesced,
      hoversSuppressed: offloadStats.hoversSuppressed,
      scrollsSuppressed: offloadStats.scrollsSuppressed,
      coldDraftsReplayed: offloadStats.coldDraftsReplayed,
    };
  };
  connect();
})();
