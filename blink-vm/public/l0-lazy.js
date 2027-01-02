(function () {
  'use strict';
  // Arche 3.3 L0 Lazy-Upgrade Probe (~1.5 KB, 0 WS / 0 Blink Renderer while visitor is only reading!)
  // The instant a visitor clicks an interactive button/input/form/link, seamlessly upgrades this page
  // into a live Arche 3.3 True-Blink session (loading /rbi-split.js over /rbi/ws)!
  var upgraded = false;
  function upgradeToLiveBlink(targetEl, actionHint) {
    if (upgraded) return;
    upgraded = true;
    window.__archeL0UpgradeHint = actionHint || null;
    var showHud = false;
    try {
      showHud = (location.search.indexOf('__arche_hud=1') >= 0)
        || (window.__ARCHE_SHOW_HUD__ === true)
        || (typeof localStorage !== 'undefined' && localStorage.getItem('__arche_hud') === '1');
    } catch (e) {}
    if (showHud) {
      var hud = document.createElement('div');
      hud.setAttribute('data-split-hud', '1');
      hud.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:6px 12px;border-radius:999px;background:rgba(15,23,42,.88);color:#f8fafc;font:12px/1.2 system-ui,sans-serif;pointer-events:none;';
      hud.textContent = '⚡ L0 静态页 ──► 正在毫秒级升级至 Arche 3.3 活体隔离...';
      document.documentElement.appendChild(hud);
    }
    var s = document.createElement('script');
    s.src = '/rbi-split.js';
    s.defer = true;
    s.setAttribute('data-split-shell', '1');
    document.head.appendChild(s);
  }

  function buildHint(el, action) {
    if (!el) return null;
    var tag = el.tagName || '';
    var h = { action: action || 'click', tag: tag };
    if (el.id) h.id = String(el.id);
    else if (el.name) h.name = String(el.name);
    if (el.type) h.type = String(el.type);
    var txt = String(el.textContent || '').trim();
    if (txt && txt.length <= 64) h.text = txt;
    try {
      var list = document.querySelectorAll(tag);
      for (var i = 0; i < list.length; i++) {
        if (list[i] === el) { h.idx = i; break; }
      }
    } catch (e) {}
    return h;
  }

  document.addEventListener('click', function (e) {
    if (upgraded) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var interactive = t.closest('button, input, select, textarea, [role="button"], [role="tab"], form, a[href]');
    if (!interactive) return;
    // Allow immediate 0ms local focus & typing in text inputs/textareas/selects while upgrading in background!
    var tag = interactive.tagName;
    var itype = tag === 'INPUT' ? String(interactive.type || 'text').toLowerCase() : '';
    if (tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && itype !== 'submit' && itype !== 'button' && itype !== 'reset' && itype !== 'image')) {
      upgradeToLiveBlink(interactive, buildHint(interactive, 'focus'));
      return;
    }
    var a = t.closest('a[href]');
    if (a) {
      var href = String(a.getAttribute('href') || '').trim();
      if (!href || href[0] === '#') return;
      e.preventDefault();
      if (href[0] === '/' && href.indexOf('/rbi/') !== 0 && href.indexOf('/split/') !== 0) {
        try { history.pushState({}, '', href); } catch (ex) {}
      }
      upgradeToLiveBlink(interactive, { action: 'nav', tag: 'A' });
      return;
    } else {
      e.preventDefault();
    }
    upgradeToLiveBlink(interactive, buildHint(interactive, 'click'));
  }, true);

  document.addEventListener('focusin', function (e) {
    if (upgraded) return;
    var t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
      upgradeToLiveBlink(t, buildHint(t, 'focus'));
    }
  }, true);

  document.addEventListener('submit', function (e) {
    if (upgraded) return;
    e.preventDefault();
    upgradeToLiveBlink(e.target, buildHint(e.target, 'submit'));
  }, true);

  if (!document.querySelector('meta[name="x-tk"]')) {
    window.__archeL0State = function () { return { tier: 'L0-static-lazy', upgraded: upgraded }; };
  }
})();
