(function () {
  'use strict';
  if (window.__rbi) return;
  window.__rbi = true;
  // 固定脚本：不含任何站点业务。只做三件事——
  //   ① 点按、输入、选择变成一串操作交给边缘（/rbi/act），由边缘在后面重放；
  //   ② 站内链接向边缘要那一页（/rbi/page）；
  //   ③ 把边缘给的新 DOM 换到页面上。
  // 登录页上只多做一件事：把用户名、密码交给边缘（/rbi/enter），之后的事都在边缘做。
  var META = function (name) { var m = document.querySelector('meta[name="' + name + '"]'); return m ? (m.getAttribute('content') || '') : ''; };
  var LOGIN = META('rbi-mode') === 'login';
  var HELD = META('rbi-held') === '1'; // 空壳页面：只给看，不收操作
  var WARM = META('rbi-prefetch') === '1'; // 预取（docs/EDGE.md“预取”）：边缘开着，鼠标指着站内链接就先把那一页要来留着，点下去直接换上来
  var base = location.pathname + location.search; // 当前这份 DOM 对应的页面：之后的操作都从这一页重放
  var pending = []; // 自这一页以来访客做过、还没换成新 DOM 的操作
  var version = 0; // 访客每做一步加一（换 DOM 自己的整理不算）：发出去之后访客又动了，回来要再发一次
  var busy = false, sent = -1, typeTimer = null, lastSent = [];
  var queued = null; // 手上这一次还没完，又要去别的页：记下最后要去的那一个，完了就去（中途要去的都作废，只认最后的）
  var leaving = false; // 这一份文档要没了（会话过期，整页去登录页）：不再开始新的请求
  var bar = null, toast = null, toastT = null, busyRule = null;
  var prevAttrs = { html: [], body: [] };
  var SKIP = { SCRIPT: 1, NOSCRIPT: 1, TEMPLATE: 1, META: 1 };
  // 预取（WARM 开着才有）：
  //   warmed    路径 → { at, j }：预取来的那一页，留着给他点的那一下（只用一次；留着的最多 WARM_KEEP 页）
  //   warmAt    路径 → 上一次预取是什么时候：一条路径 WARM_WAIT 里只要一次（那一份被他用掉了就不算）
  //   mySkel    手上这一份是预取来的那一页时它的骨架（只有标签）：点的时候带回去——他是自己换上来的，边缘那边不一定记着
  //   warmOff   连着三次要不到：这一份文档里不再要（不出声，不影响他真点）
  //   refreshed 预取来的那一页换上来之后，悄悄换成重新取的那一份的次数（见 refresh）
  var warmed = {}, warmAt = {}, warmOrder = [], warmKept = 0, warmFail = 0, warming = 0, warmOff = !WARM, dwellT = null, mySkel = null, refreshed = 0, docGen = 0;
  var WARM_WAIT = 5000, WARM_MAX = 2, WARM_KEEP = 12, WARM_FRESH = 800, DWELL = 50; // WARM_FRESH：预取来的那一页多久之内算“刚取的”，不用再要一份

  // 元素的结构位置：从 body 往下数子元素的序号（与引擎的 pathOf 同一算法）。不用元素编号：编号按出现先后发，
  // 前面多一个少一个元素就整体错位；结构位置只看目标自己这条线上的兄弟次序
  function pathOf(el) {
    var parts = [], n = el, p, kids, i, k;
    for (; n && n !== document.body; n = p) {
      p = n.parentElement;
      if (!p) return null;
      kids = [];
      for (i = 0; i < p.children.length; i++) { k = p.children[i]; if (SKIP[k.tagName] || k.hasAttribute('data-rbi-bar') || k.hasAttribute('data-rbi-note')) continue; kids.push(k); }
      i = kids.indexOf(n);
      if (i < 0) return null;
      parts.unshift(i);
    }
    return n === document.body ? parts.join('/') : null;
  }
  function idOf(node) {
    var el = node && node.nodeType === 1 ? node : node && node.parentElement;
    while (el && el !== document.body && el !== document.documentElement) { if (el.hasAttribute('data-xy-id')) return el; el = el.parentElement; }
    return null;
  }
  function byId(id) { return id === null || id === undefined || id === '' ? null : document.querySelector('[data-xy-id="' + id + '"]'); }
  function byPath(path) { // 按结构位置找元素（与 pathOf 反过来）
    if (!path) return null;
    var n = document.body, parts = path.split('/'), kids, i, k;
    for (var d = 0; d < parts.length; d++) {
      kids = [];
      for (i = 0; i < n.children.length; i++) { k = n.children[i]; if (SKIP[k.tagName] || k.hasAttribute('data-rbi-bar') || k.hasAttribute('data-rbi-note')) continue; kids.push(k); }
      n = kids[+parts[d]];
      if (!n) return null;
    }
    return n;
  }
  function isText(el) { return !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(checkbox|radio|file|button|submit|reset|image|hidden|range|color)$/i.test(el.type || 'text'))); }
  function dirty() { return Array.prototype.slice.call(document.querySelectorAll('[data-rbi-dirty]')); }
  // 一次点按：元素的编号、结构位置，和它这时候的样子（标签、文字）。样子只在访客自己的页面上用来核对，不发给边缘（见 bare）
  function clickOf(el) { return { kind: 'click', id: el.getAttribute('data-xy-id'), path: pathOf(el), mark: el.tagName + '|' + String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200) }; }
  // 交给边缘的一项：只有种类、位置（或者编号）、值
  function bare(a) {
    var o = { kind: a.kind, id: a.id, path: a.path };
    if (a.value !== undefined) o.value = a.value;
    if (a.key !== undefined) { o.key = a.key; o.text = a.text; }
    return o;
  }
  // 源站的页面常把提交按钮先禁用、填好了才由脚本放开。镜像里没有那些脚本，按钮停在收下来时的样子（登录页就是这样，点了没反应）。
  // 访客在表单里填了内容、表单自己的约束（必填一类的属性）都满足，就把提交按钮放开；到底能不能提交，由后面跑着源站脚本的那一页决定
  function armForm(el) {
    var f = el && el.form;
    if (!f) return;
    var ok = true, i, c;
    try { for (i = 0; ok && i < f.elements.length; i++) { c = f.elements[i]; if (c.willValidate && !c.validity.valid) ok = false; } } catch (e) { ok = true; }
    if (!ok) return;
    var list = f.querySelectorAll('button[type="submit"], button:not([type]), input[type="submit"]');
    for (i = 0; i < list.length; i++) if (list[i].hasAttribute('disabled')) { list[i].removeAttribute('disabled'); list[i].setAttribute('data-rbi-armed', '1'); }
  }
  // 手上在忙：顶上一条细的进度条，鼠标指着哪儿都是“忙”。看得出这一下交出去了、还在等（以前只有那一条细线，接着点的都被丢掉）
  function show(on) {
    if (on) {
      if (!bar) {
        bar = document.createElement('div');
        bar.setAttribute('data-rbi-bar', '1');
        bar.style.cssText = 'position:fixed;top:0;left:0;height:2px;width:35%;background:#4a90d9;z-index:2147483647;pointer-events:none;transition:width .4s;box-shadow:0 0 4px #4a90d9';
        (document.body || document.documentElement).appendChild(bar);
      }
      bar.style.display = 'block';
      var b = bar; // 回调里用手里这一个，不用那个会被换 DOM 置空的全局：页面回来得比下一帧还快时，那一帧晚到了也不出错
      requestAnimationFrame(function () { if (b === bar) b.style.width = '85%'; });
      if (!busyRule) {
        busyRule = document.createElement('style');
        busyRule.setAttribute('data-rbi-busy', '1');
        busyRule.textContent = 'html[data-rbi-busy],html[data-rbi-busy] *{cursor:progress!important}';
        (document.head || document.documentElement).appendChild(busyRule);
      }
      document.documentElement.setAttribute('data-rbi-busy', '1');
    } else {
      if (bar) { bar.style.display = 'none'; bar.style.width = '35%'; }
      document.documentElement.removeAttribute('data-rbi-busy');
    }
  }
  function note(text) {
    if (!toast) {
      toast = document.createElement('div');
      toast.setAttribute('data-rbi-note', '1');
      toast.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:6px;background:#333;color:#fff;font:14px/1.4 sans-serif;z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .2s';
      (document.body || document.documentElement).appendChild(toast);
    }
    toast.textContent = text;
    toast.style.opacity = '1';
    clearTimeout(toastT);
    var t = toast; // 同上：提示条还没淡出去就换了页，到点的这一下也不出错
    toastT = setTimeout(function () { if (t === toast) t.style.opacity = '0'; }, 2500);
  }
  // 同一控件的同一种输入只留最新的一次；点按按次序都留着
  function put(a) {
    if (a.path === null) return;
    for (var i = 0; i < pending.length; i++) if (a.kind !== 'click' && pending[i].kind === a.kind && pending[i].path === a.path) { pending[i] = a; version++; return; }
    pending.push(a); version++;
  }
  // 登录页上输入框里的是用户名密码：只留在访客自己的页面上，不作为操作发出去
  function collectInputs() {
    if (LOGIN) return;
    dirty().forEach(function (el) { if (el.getAttribute('data-xy-id')) put({ kind: el.tagName === 'SELECT' ? 'change' : 'input', id: el.getAttribute('data-xy-id'), path: pathOf(el), value: el.value }); });
  }
  function call(url, body) {
    return fetch(url, { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, j: j }; }); });
  }
  function expired(status) { if (status === 401) { leaving = true; location.href = '/login'; return true; } return false; }
  window.__rbiDebug = function () { return { busy: busy, pending: pending.length, version: version, sent: sent, base: base, held: HELD, login: LOGIN, dirty: dirty().length, lastSent: lastSent, queued: queued ? queued.p : null, warmKept: warmKept, warmOff: warmOff, warmFail: warmFail, warming: warming, skel: mySkel ? mySkel.length : 0, refreshed: refreshed, pendingNow: pending.map(function (a) { return a.kind + ':' + (a.path || a.id) + ':' + (a.value === undefined ? '-' : a.value.length); }) }; }; // 只读的状态（给排查用：只有种类、位置、长度）
  // 边缘没给页面时的话：按情况说人话，不把内部的说法原样给访客看
  function fail(msg, status) {
    var t = '';
    if (status === 429) t = '操作太快了，稍等一下再试';
    else if (status === 503 || /busy|LIMIT/i.test(String(msg || ''))) t = '现在人多，稍等一下再试';
    else if (status === 404) t = '这一页没有开放';
    else if (status >= 500) t = '后台没有回应，请稍后重试';
    note(t || '没有成功，请重试');
  }
  function act(a) { collectInputs(); clearTimeout(typeTimer); if (a.path === null) return; pending.push(a); version++; flush(); } // 点按自己就把输入一起带走：输入的停顿计时用不着了
  function flush() {
    if (busy || leaving || HELD || !pending.length) return;
    busy = true; show(true);
    var actions = pending.map(bare);
    sent = version;
    lastSent = actions.map(function (a) { return a.kind + ':' + (a.path || a.id) + ':' + (a.value === undefined ? '-' : a.value.length); });
    call('/rbi/act', { base: base, actions: actions, skel: mySkel || undefined }).then(function (o) { // 手上是预取来的那一页：骨架带回去，点之前对骨架（见 takeWarmed）
      if (expired(o.status)) return;
      if (queued) return; // 他要去别的页了：这一份换上来马上就得换掉，不换了
      if (!o.j || o.j.ok !== true) { fail(o.j && o.j.msg, o.status); return; }
      apply(o.j, actions, 'push');
    }).catch(function () { fail(); }).then(next);
  }
  // back = 浏览器的前进、后退：告诉边缘这是回到刚离开的那一页（边缘手里有他离开时的那一份就原样给他）
  function go(p, nav, back) {
    nav = nav || 'push';
    if (busy) { queued = { p: p, nav: nav, back: back }; return; } // 手上这一次还没完：记下，完了就去（以前直接丢掉：点了没反应）
    if (leaving) return;
    var kept = back ? null : takeWarmed(p); // 预取来的那一页还在、还能用：就是它，不用再要（浏览器的前进、后退不算：那是要回到刚离开的那一页）
    if (kept) { apply(kept.j, [], nav, kept.j.skel); refresh(p, kept); return; }
    busy = true; show(true);
    call('/rbi/page?path=' + encodeURIComponent(p) + (back ? '&back=1' : '')).then(function (o) {
      if (expired(o.status)) return;
      if (queued) return; // 他又要去别处了：这一页换上来马上就得换掉，不换了
      if (!o.j || o.j.ok !== true) { fail(o.j && o.j.msg, o.status); return; }
      apply(o.j, [], nav);
    }).catch(function () { fail(); }).then(next);
  }
  // 一次请求完了：先去排队的那一页；没有的话，发出去之后访客又做了什么就接着发
  function next() {
    busy = false;
    if (leaving) return;
    var q = queued;
    if (q) { queued = null; go(q.p, q.nav, q.back); return; }
    if (version === sent || HELD || !pending.length) show(false); else flush();
  }
  // 预取来的那一页：还在的话拿走（只用一次）。放得太久了（过了边缘说它能用的时间）就不用，照常去要
  function takeWarmed(p) {
    var k = p.split('#')[0], w = warmed[k];
    if (!w) return null;
    delete warmed[k];
    delete warmAt[k]; // 这一份他用了：这一条路径可以再预取
    warmOrder = warmOrder.filter(function (x) { return x !== k; });
    if (!(typeof w.j.ttl === 'number' && w.j.ttl > 0) || Date.now() - w.at > w.j.ttl) return null;
    return w;
  }
  // 预取来的那一页放了一小会儿才点的（数据是那之前取的）：先换上来，再悄悄要一份重新取的（refresh：丢掉他自己短缓存里的那一份）。
  // 取回的和手上这一份不一样、他还没在这一页上做什么，才换上去；一样就什么都不动。不出声、不亮进度条
  // 两份填好的页面是不是一样。以下这些不算内容：边缘自己编的元素编号（每填一次重编）；时间那一格里的字（元素上带着 data-rbi-clock、
  // data-rbi-live、data-rbi-tz、data-rbi-rel 的：填进去的是填的那一刻的时间，每填一次都不一样，页面上由这里的时钟自己走）
  function samePage(a, b) {
    var strip = function (h) {
      var s = String(h).replace(/ data-xy-id="r[0-9]+"/g, ''), out = '', last = 0, m, skip = false, re = /<[^>]*>/g; // 一个标签一个标签走过去：时间那一格开头到下一个标签之间的字不要
      while ((m = re.exec(s))) {
        out += skip ? '' : s.slice(last, m.index);
        skip = m[0].charAt(1) !== '/' && /\sdata-rbi-(?:clock|live|tz|rel)(?=[\s=>])/.test(m[0]);
        out += m[0];
        last = m.index + m[0].length;
      }
      return out + (skip ? '' : s.slice(last));
    };
    return strip(a) === strip(b);
  }
  function refresh(p, kept) {
    if (Date.now() - kept.at < WARM_FRESH) return; // 刚取的：不用
    var gen = docGen;
    call('/rbi/page', { path: p, refresh: true }).then(function (o) {
      if (leaving || o.status !== 200 || !o.j || o.j.ok !== true || typeof o.j.html !== 'string' || samePage(o.j.html, kept.j.html)) return;
      if (leaving || docGen !== gen || busy || queued || pending.length || dirty().length || base.split('#')[0] !== p.split('#')[0]) return; // 这中间换过文档（他点过了、去别处又回来了）、手上有事在忙、有没发出去的输入：不换他手里的
      apply(o.j, [], 'replace');
      refreshed++;
    }, function () {});
  }
  // 预取：访客的鼠标指着哪个元素，里面那个“有真实去处的站内链接”就是他可能要去的页（和下面点按那一处同一个规矩）。去处就是手上这一页的不算
  function linkOf(el) {
    if (!WARM || !el || !el.closest) return null;
    var a = el.closest('a'), href = a ? a.getAttribute('href') || '' : '', u = null;
    try { u = href ? new URL(href, location.href) : null; } catch (x) { u = null; }
    if (!u || u.origin !== location.origin || /^(?:#|javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href)) return null; // 这些一律不当去处
    var p = u.pathname + u.search + u.hash;
    if ((!u.hash && u.pathname === location.pathname && u.search === location.search) || p.split('#')[0] === base.split('#')[0]) return null; // 去处就是手上这一页
    return p;
  }
  // 指着链接一小会儿（鼠标掠过的不算）就去要那一页。要到了留着给他点的那一下；要不到不出声——他真点的时候照常去要
  function intent(el) {
    if (!WARM || warmOff || busy || leaving || HELD || LOGIN || !el.isConnected) return;
    var p = linkOf(el), k = p ? p.split('#')[0] : null, now = Date.now();
    if (!k || (warmAt[k] && now - warmAt[k] < WARM_WAIT) || warming >= WARM_MAX) return; // 这一条路径刚要过；同时要着的不超过两个
    warmAt[k] = now;
    warming++;
    var done = false, timer = setTimeout(function () { end(null); }, 15000); // 要的那一下一直没有回音：15 秒后不再占着名额
    var end = function (o) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      warming--;
      if (o && o.status === 200 && o.j && o.j.ok === true && typeof o.j.skel === 'string' && o.j.skel && typeof o.j.ttl === 'number') {
        if (!warmed[k]) { warmOrder.push(k); if (warmOrder.length > WARM_KEEP) delete warmed[warmOrder.shift()]; }
        warmed[k] = { at: now, j: o.j };
        warmKept++;
        warmFail = 0;
      } else if (o && o.status === 204) warmFail = 0; // 这一页预取不了（还没有样子）：不算要不到
      else warmFail++; // 没回音、出错的都算；401 是会话过期了，他真点的时候会知道
      if (warmFail >= 3) warmOff = true; // 连着三次要不到：这一份文档里不再要
    };
    call('/rbi/page', { path: p, warm: true }).then(end, function () { end(null); });
  }
  // 鼠标指着、键盘聚焦到链接上、手指按到链接上，都算“可能要去”：过一小会儿还算，才真去要
  function onIntent(e) {
    var t = e.target;
    if (t && t.nodeType !== 1) t = t.parentElement;
    clearTimeout(dwellT);
    if (!t) return;
    var el = t;
    dwellT = setTimeout(function () { intent(el); }, DWELL);
  }
  function setRoot(el, which, cls, attrs, style) {
    prevAttrs[which].forEach(function (n) { el.removeAttribute(n); });
    prevAttrs[which] = [];
    el.className = cls || '';
    if (style) el.setAttribute('style', style); else el.removeAttribute('style');
    var re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)="([^"]*)"/g, m;
    while ((m = re.exec(String(attrs || '')))) {
      if (/^on/i.test(m[1]) || m[1] === 'class' || m[1] === 'style') continue;
      el.setAttribute(m[1], m[2].replace(/&quot;/g, '"'));
      prevAttrs[which].push(m[1]);
    }
  }
  // 样式：和手上这一份一样就不动它。拿掉再装一遍，整页的样式要重算两回，大页面能卡上几百毫秒
  function setStyles(css) {
    var head = document.head, segs = [], have = head.querySelectorAll('style[data-rbi]'), same = true, i;
    String(css || '').split('/*__xy_css_segment_v76__*/').forEach(function (seg) { seg = seg.trim(); if (seg) segs.push(seg); });
    if (have.length !== segs.length) same = false;
    for (i = 0; same && i < segs.length; i++) if (have[i].textContent !== segs[i]) same = false;
    if (same) return;
    Array.prototype.forEach.call(have, function (s) { s.remove(); });
    segs.forEach(function (seg) {
      var st = document.createElement('style'); st.setAttribute('data-rbi', '1'); st.textContent = seg; head.appendChild(st);
    });
  }
  // 换 DOM。actions = 换之前发出去的那串操作：页面没换地方时它们还得留着（下次从这一页重放要带上）。
  // skel = 这一份是预取来的那一页时它的骨架（见 takeWarmed）：手上换成了一份新的，上一份的骨架就不再算
  function apply(j, actions, nav, skel) {
    docGen++; // 换了一次文档（悄悄换上去的那一份要知道这中间换没换过，见 refresh）
    mySkel = typeof skel === 'string' && skel ? skel : null;
    var focusId = null, focusPath = null, caret = null, typed = [], lost = 0;
    var ae = document.activeElement;
    if (ae && ae.getAttribute && ae !== document.body) { focusId = ae.getAttribute('data-xy-id'); focusPath = pathOf(ae); try { caret = ae.selectionEnd; } catch (e) { caret = null; } }
    dirty().forEach(function (el) { if (el.getAttribute('data-xy-id')) typed.push({ id: el.getAttribute('data-xy-id'), path: pathOf(el), value: el.value }); }); // 还没发出去的输入：换完放回去，别丢
    var same = String(j.path || base).split('#')[0] === base;
    var keep = same && !j.drop; // 还在这一页、操作也确实重放了：操作留着
    var rest = keep ? pending.slice(actions.length) : []; // 发出去之后访客又做的：换完看一下，目标还在的才接着发
    var y = window.scrollY;
    setStyles(String(j.css || ''));
    setRoot(document.documentElement, 'html', j.docClass, j.docAttrs, j.docStyle);
    setRoot(document.body, 'body', j.bodyClass, j.bodyAttrs, j.bodyStyleAttr);
    document.body.innerHTML = j.html;
    clearTimeout(toastT); toastT = null; // 提示条跟着旧 DOM 一起没了：让它淡出的那一下也不用了
    bar = null; toast = null;
    HELD = j.held === true;
    var hm = document.querySelector('meta[name="rbi-held"]'); // 页面上的标记跟着变（外面看得出来这一页只给看）
    if (HELD && !hm) { hm = document.createElement('meta'); hm.name = 'rbi-held'; hm.content = '1'; document.head.appendChild(hm); } else if (!HELD && hm) hm.parentNode.removeChild(hm);
    if (same) { window.scrollTo(0, y); }
    else {
      base = String(j.path || base);
      if (base.indexOf('#') < 0 && location.hash) base += location.hash;
      if (nav === 'replace') history.replaceState({}, '', base); else history.pushState({}, '', base);
      window.scrollTo(0, 0);
    }
    document.title = j.title || document.title;
    armClocks();
    pending = keep ? actions.slice() : []; // 这里的整理不算访客的新动作：version 不动。边缘说这些操作没有重放（给的是真实页面）：丢掉
    rest.forEach(function (a) {
      var el = a.kind === 'click' ? byPath(a.path) : null; // 页面重新画过：老位置上还得是他点的那个元素（标签、文字都一样）才接着点，不然不替他点
      if (a.kind === 'click' && (!el || clickOf(el).mark !== a.mark)) { lost++; return; }
      pending.push(a.kind === 'click' ? clickOf(el) : a);
    });
    if (!keep || pending.length === actions.length) sent = version; // 没留下什么新的：不用再发一次
    if (lost) note('页面变了，请再点一下');
    if (!same) return; // 去了别的页：上一页没发出去的输入不跟过去（编号是各页自己编的，跟过去就写到别的控件里了）
    typed.forEach(function (t) {
      var el = byId(t.id) || byPath(t.path); // 元素编号可能变了（这一页重新渲染过）：按结构位置再找一次
      if (!el || el.value === undefined || el.value === t.value || el.type === 'checkbox' || el.type === 'radio') return;
      el.value = t.value;
      el.setAttribute('data-rbi-dirty', '1');
      armForm(el); // 新一份 DOM 上按钮可能又是禁用的：填过的内容还在，按钮照样放开
      if (LOGIN) return;
      var found = false;
      for (var i = 0; i < pending.length; i++) if ((pending[i].kind === 'input' || pending[i].kind === 'change') && pending[i].id === t.id) { if (pending[i].value !== t.value) { pending[i].value = t.value; version++; } found = true; break; } // 发出去之后访客又输了字：内容变了才算新动作，要再发一次
      if (!found) { pending.push({ kind: el.tagName === 'SELECT' ? 'change' : 'input', id: el.getAttribute('data-xy-id'), path: pathOf(el), value: t.value }); version++; }
    });
    if (same && focusId) {
      var fe = byId(focusId) || byPath(focusPath);
      if (fe && fe.focus) { fe.focus(); if (caret !== null && fe.setSelectionRange) { try { fe.setSelectionRange(fe.value.length, fe.value.length); } catch (e) {} } }
    }
  }

  // ④ 页面上自己走的时钟：边缘把那一格的文字留空、记下写法（data-rbi-clock）。这里照访客自己的时间填上，每秒走。
  //    页面的时间照答复里的时区设置写的（data-rbi-tz，边缘填上这个人自己的设置）：照那个时区写
  var clocks = [];
  function tick() {
    var d = new Date(), two = function (n) { return (n < 10 ? '0' : '') + n; };
    for (var i = 0; i < clocks.length; i++) {
      var c = clocks[i], y, mo, da, h, mi, se;
      if (c.zone) {
        var o = {};
        c.zone.formatToParts(d).forEach(function (p) { o[p.type] = p.value; });
        y = +o.year; mo = +o.month; da = +o.day; h = (+o.hour) % 24; mi = +o.minute; se = +o.second;
      } else { y = d.getFullYear(); mo = d.getMonth() + 1; da = d.getDate(); h = d.getHours(); mi = d.getMinutes(); se = d.getSeconds(); }
      c.el.textContent = c.fmt.replace(/YYYY|MM|M|DD|D|HH|H|mm|ss/g, function (k) {
        return k === 'YYYY' ? String(y) : k === 'MM' ? two(mo) : k === 'M' ? String(mo) : k === 'DD' ? two(da) : k === 'D' ? String(da)
          : k === 'HH' ? two(h) : k === 'H' ? String(h) : k === 'mm' ? two(mi) : two(se);
      });
    }
  }
  function zoneFormatter(el) {
    var name = el.getAttribute('data-rbi-tz'), f = null;
    if (name) { try { f = new Intl.DateTimeFormat('en-US', { timeZone: name, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { f = null; } }
    return f;
  }
  // 边缘记下的“收的时候差不多就是现在的时间”（data-rbi-live；时间是照数据填进去的）：来的人打开页面时它也差不多是现在 → 是页面上走的时钟；
  // 早就过去了 → 是数据（上一次登录一类的），照原样留着。不是 null 就是这一格的时钟
  function liveClock(el) {
    var fmt = el.getAttribute('data-rbi-live') || '', order = [], re = '', last = 0, m, rx = /YYYY|MM|M|DD|D|HH|H|mm|m|ss|s/g;
    var esc = function (t) { return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
    while ((m = rx.exec(fmt))) { re += esc(fmt.slice(last, m.index)) + '(\\d{1,4})'; order.push(m[0]); last = rx.lastIndex; }
    re += esc(fmt.slice(last));
    var g = new RegExp('^' + re + '$').exec(String(el.textContent || '').trim());
    if (!g) return null;
    var v = {};
    order.forEach(function (k, i) { v[k] = +g[i + 1]; });
    var f = zoneFormatter(el), guess = Date.UTC(v.YYYY || 1970, (v.MM || v.M || 1) - 1, v.DD || v.D || 1, v.HH || v.H || 0, v.mm || v.m || 0, v.ss || v.s || 0), ms = guess;
    if (f) { var o = {}; f.formatToParts(new Date(guess)).forEach(function (p) { o[p.type] = p.value; }); ms = guess - (Date.UTC(+o.year, +o.month - 1, +o.day, (+o.hour) % 24, +o.minute, +o.second) - guess); }
    else ms = new Date(guess).getTime();
    return Math.abs(Date.now() - ms) <= 60000 ? { el: el, fmt: fmt, zone: f } : null;
  }
  // ⑤ 相对时间（“3 小时前”这一类）：收下来那一刻的字，来的人看的时候早就不对了——边缘不留字，把这一格的时间值和各种单位的写法
  //    记在元素上（data-rbi-rel，是边缘用这个人自己的数据填的）。这里照访客自己的时间写出来，半分钟更新一回。写法是站点自己的，脚本里不写站点的字
  var rels = [], relTick = 0;
  function relText(r, now) {
    var d = r.at - now, list = [], i, k, pick = null, n, a = Math.abs(d);
    for (i = 0; i < r.keys.length; i++) { k = r.keys[i]; if ((d < 0) === (k[3] === 'f')) list.push(k); } // 过去的、往后的，写法分开
    if (!list.length) return '';
    for (i = 0; i < list.length; i++) { k = list[i]; if (a < k[2] + k[1] / 2) { pick = k; break; } } // 见过用这种写法的最大的时间差以内照它写；再往前的照最粗的那一种写
    if (!pick) pick = list[list.length - 1];
    n = Math.floor(a / pick[1]);
    if (n < 1) return r.zero; // 不到最小的一个单位：页面上怎么说就怎么写（“刚刚”）；没见过就留空
    return r.pre + String(n) + pick[0].replace('#', '') + r.suf;
  }
  function tickRels() {
    var now = Date.now();
    for (var i = 0; i < rels.length; i++) { var t = relText(rels[i], now); if (t !== rels[i].el.textContent) rels[i].el.textContent = t; }
  }
  function armRels() {
    rels = [];
    var list = document.querySelectorAll('[data-rbi-rel]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el.children.length) continue;
      var o = null;
      try { o = JSON.parse(el.getAttribute('data-rbi-rel') || ''); } catch (e) { o = null; }
      if (!o || typeof o.at !== 'number' || !o.keys || !o.keys.length) continue;
      o.keys.sort(function (x, y) { return x[1] - y[1]; });
      rels.push({ el: el, at: o.at, keys: o.keys, zero: o.zero || '', pre: o.pre || '', suf: o.suf || '' });
    }
    tickRels();
  }
  function armClocks() {
    clocks = [];
    var list = document.querySelectorAll('[data-rbi-clock]');
    for (var i = 0; i < list.length; i++) if (!list[i].children.length) clocks.push({ el: list[i], fmt: list[i].getAttribute('data-rbi-clock') || 'HH:mm:ss', zone: zoneFormatter(list[i]) });
    list = document.querySelectorAll('[data-rbi-live]');
    for (var j = 0; j < list.length; j++) if (!list[j].children.length) { var c = liveClock(list[j]); if (c) clocks.push(c); }
    tick();
    armRels();
  }
  setInterval(function () { if (clocks.length) tick(); }, 1000);
  setInterval(function () { if (rels.length && !(relTick++ % 30)) tickRels(); }, 1000);

  // 预取：鼠标指着链接（掠过的不算，见 onIntent）、键盘聚焦到链接上、手指按到链接上。只有边缘说了开着（文档里的 rbi-prefetch）才听
  if (WARM) {
    document.addEventListener('pointerover', onIntent, true);
    document.addEventListener('focusin', onIntent, true);
    document.addEventListener('touchstart', onIntent, true);
  }

  // ① 链接：有真实去处的站内链接 = 去那一页；没有去处的（#）是页面上另有用处的，重放这次点按
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target;
    var a = t && t.closest ? t.closest('a') : null;
    if (a) {
      var href = a.getAttribute('href') || '';
      var u = null;
      try { u = new URL(href, location.href); } catch (x) { u = null; }
      var here = !!u && u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && !u.hash; // 去处就是手上这一页
      var real = !!u && u.origin === location.origin && !/^(?:#|javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href) && !here;
      if (real) { e.preventDefault(); go(u.pathname + u.search + u.hash, 'push'); return; }
      if (/^(?:javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href)) { e.preventDefault(); return; } // 这些一律不当去处
      e.preventDefault();
      if (here) return; // 点的是“当前这一页”的链接：不用做什么（以前当一次点按重放，白等一回）
      if (!HELD && idOf(a)) act(clickOf(a));
      return;
    }
    if (HELD) return;
    var el = idOf(t);
    if (!el) return;
    // 点在内嵌图形上（svg 和它的子元素、数学公式里的元素）：这类元素在后面那一页上没有 click()。真实浏览器里这一下是冒泡到
    // 外面那个 HTML 元素上的，所以交给边缘的是它外面最近的那个 HTML 元素
    while (el && !(el instanceof HTMLElement) && el !== document.body) el = el.parentElement;
    if (!el || el === document.body) return;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'LABEL' || tag === 'OPTION') return; // 输入控件：点按只聚焦，内容另走输入、选择、提交
    if (tag === 'BUTTON' && (!el.getAttribute('type') || el.type === 'submit') && el.form) return; // 提交按钮：等表单的提交事件
    act(clickOf(el));
  }, true);

  // ② 输入：先留在访客自己的页面上；停顿一会儿，或者点按、提交、选择时，才连同其它操作一起交出去
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!isText(t)) return;
    t.setAttribute('data-rbi-dirty', '1');
    armForm(t);
    clearTimeout(typeTimer);
    typeTimer = setTimeout(function () { // “边输边筛”的框：停顿一会儿交给边缘，才有反应
      if (HELD || LOGIN || !t.isConnected) return;
      collectInputs(); flush();
    }, 700);
  }, true);
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    armForm(t);
    if (t.tagName === 'SELECT') { t.setAttribute('data-rbi-dirty', '1'); if (!HELD && !LOGIN && t.getAttribute('data-xy-id')) { collectInputs(); put({ kind: 'change', id: t.getAttribute('data-xy-id'), path: pathOf(t), value: t.value }); flush(); } }
    else if (t.tagName === 'INPUT' && (t.type === 'checkbox' || t.type === 'radio')) { if (!HELD && t.getAttribute('data-xy-id')) act(clickOf(t)); } // 勾选框：重放一次点按
    else if (isText(t)) t.setAttribute('data-rbi-dirty', '1');
  }, true);
  // 表单外的输入框里按回车
  document.addEventListener('keydown', function (e) {
    if (HELD || LOGIN || e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== 'Enter') return;
    var t = e.target;
    if (!isText(t) || t.tagName === 'TEXTAREA' || t.form) return; // 表单里的回车由表单自己提交
    e.preventDefault();
    if (!t.getAttribute('data-xy-id')) return;
    t.setAttribute('data-rbi-dirty', '1');
    clearTimeout(typeTimer);
    collectInputs(); pending.push({ kind: 'key', key: 'Enter', text: '\r' }); version++; flush();
  }, true);

  // ③ 表单提交：表单里的值都带上，再按提交按钮（没有提交按钮就按回车）
  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (!f || f.tagName !== 'FORM') return;
    e.preventDefault();
    if (HELD || (busy && LOGIN)) return; // 登录页上提交时手上还有事没完的不管（登录是另一条路）；别的页上提交跟点按一样排着，完了就发
    if (LOGIN) return login(f, e.submitter);
    Array.prototype.forEach.call(f.querySelectorAll('input, textarea, select'), function (el) {
      if (el.getAttribute('data-xy-id') && !/^(file|button|submit|reset)$/i.test(el.type || '')) el.setAttribute('data-rbi-dirty', '1');
    });
    collectInputs();
    var sub = e.submitter || f.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    if (sub && sub.getAttribute('data-xy-id')) pending.push(clickOf(sub));
    else {
      var mine = dirty().filter(function (el) { return f.contains(el); }), last = mine[mine.length - 1];
      if (last) pending.push({ kind: 'key', key: 'Enter', text: '\r' });
    }
    version++; flush();
  }, true);

  function login(f, submitter) {
    var pw = f.querySelector('input[type="password"]');
    var user = f.querySelector('input[autocomplete="username"]'); // 用户名框：标了 autocomplete 的那个，没有就是密码框之外第一个能输字的
    if (!user) { var list = f.querySelectorAll('input'); for (var i = 0; i < list.length && !user; i++) if (list[i] !== pw && isText(list[i])) user = list[i]; }
    if (!user || !pw) return;
    var b = submitter || f.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
    busy = true; show(true);
    if (b) b.disabled = true;
    call('/rbi/enter', { username: user.value, password: pw.value }).then(function (o) {
      if (o.j && o.j.ok === true) { leaving = true; location.href = o.j.to || '/'; return; }
      busy = false; show(false);
      if (b) b.disabled = false;
      note((o.j && o.j.msg) || (o.status === 429 ? '尝试次数太多，请稍后再试' : '登录没有成功'));
    }).catch(function () { busy = false; show(false); if (b) b.disabled = false; note('登录没有成功'); });
  }

  armClocks();

  // 浏览器的前进、后退：地址变了就向边缘要那一页（地址栏不动），带着 back=1。手上还有事没完：记下，完了再去——地址栏已经在那儿了，页面得跟过去
  window.addEventListener('popstate', function () {
    var now = location.pathname + location.search + location.hash;
    if (now.split('#')[0] === base.split('#')[0]) return;
    go(now, 'replace', true);
  });
})();
