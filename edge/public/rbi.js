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
  var BARE_LOGIN = META('rbi-bare-login') === '1';
  var LOGIN = !BARE_LOGIN && META('rbi-mode') === 'login';
  var HELD = META('rbi-held') === '1'; // 空壳页面：只给看，不收操作
  var WARM = META('rbi-prefetch') === '1'; // 预取（docs/EDGE.md“预取”）：边缘开着，鼠标指着站内链接就先把那一页要来留着，点下去直接换上来
  var EAGER = META('rbi-prefetch-eager') === '1'; // 不等鼠标（docs/EDGE.md“预取”）：边缘开着，一页换上来就把这一页上的去处挨个要来备着（见 warmLinks）
  var MORPH = META('rbi-morph') === '1'; // 原地换（docs/EDGE.md“原地换”）：边缘开着，还在这一页的操作回来时不整页换，对着手上的改（见 swap）
  var GO = META('rbi-go') === '1'; // 导航学习放宽（RBI_GO）：交操作时把手上这一页的骨架带回去（任何页都带，不只填好的页），边缘拿它来对骨架、学“点了只是去另一页”
  var ACT_WARM = META('rbi-act-prefetch') === '1'; // 动作预取（RBI_ACT_PREFETCH）：鼠标停在不是链接的可点元素上一小会儿，先让边缘把这一下做掉（warm），真点的时候已经做过、接着用
  var PREAGAIN = META('rbi-precheck-again') === '1'; // 对不上骨架时先跟上（RBI_PRECHECK_AGAIN）：边缘回说 again 的那一份是“留着的真页现在的样子”——换上以后把这一串操作再交一回（请求里带 again，见 apply、next）
  var REALDOC = /^1;([A-Za-z0-9]{1,32})$/.exec(META('rbi-real')); // 这一份文档是边缘先替他收着备用的那一页（后面是它的正文指纹）：隔一小会儿自己再要一份（见 refresh）
  var EARLYDOC = /^([A-Za-z0-9]{1,32})$/.exec(META('rbi-early')); // 这一份文档是打开一页先发的那一帧（RBI_EARLY_OPEN，后面是票）：拿着票去要停稳的那一张（见 follow）
  if (EARLYDOC) { var em = document.querySelector('meta[name="rbi-early"]'); if (em && em.parentNode) em.parentNode.removeChild(em); } // 读过了就不留在页面上（换完和没开这一样多一个元素都不差）
  var PAUSE = /^(\d{2,5})$/.exec(META('rbi-type-pause')); // 输入停顿（docs/EDGE.md“输入停顿”）：边缘说输字停了多久交给它。没有这一行：停 0.7 秒，和以前一样
  var TYPE_PAUSE = PAUSE ? Number(PAUSE[1]) : 700, TYPE_SAFE = !!PAUSE; // TYPE_SAFE：新的做法——输入法还在组字的时候不计时，组完再计时（见输入那一段）
  var PREPARE_ON = META('rbi-prepare') === '1'; // 落页备真页（docs/EDGE.md“落页备真页”）：边缘开着，落在照样子填的一页上之后隔一小会儿，叫边缘替他先收一页留着（见 prepare）
  var DELTA_ON = META('rbi-delta') === '1'; // 只发变了的那一块（docs/EDGE.md“只发变了的那一块”）：边缘开着，页内操作回来时只发变了的那几处，这里照着放到手上的页面上（见 patched）
  var STREAM = META('rbi-type-stream') === '1'; // 输字不等（docs/EDGE.md“输字不等”）：边缘开着，一串字的头一下就交、不等停顿；先发的那一帧换上了就放开忙（见 armType、followLater）
  var KEEP_REAL = META('rbi-keep-real') === '1';
  var TRACK_DOCS = DELTA_ON || KEEP_REAL;
  var OPTIMISTIC = META('rbi-optimistic') === '1';
  var LOCAL_VP = META('rbi-local-viewport') === '1';
  var CLICK_FILTER = META('rbi-click-filter') === '1';
  var SWR_CACHE = META('rbi-swr-cache') === '1';
  var LOCAL_UI = META('rbi-local-ui') === '1';
  var SWR_FRESH_MS = Math.max(0, Number(META('rbi-swr-fresh') || 0) || 0);
  var localUiHits = 0, swrFreshSkips = 0;
  var SKEL_B64 = META('rbi-skel-b64') === '1';
  var STREAM_SSE = META('rbi-stream') === '1';
  function b64url(s) { try { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); } catch (e) { return ''; } } // 接着用他留着的真页（docs/EDGE.md“接着用他留着的真页”）：边缘开着，手上留着的、交回去的一串只有落到这一页以后做的——带他去别的页的那几步不留回手上（见 apply 的 onPage）
  var CSS_ONCE = META('rbi-css-once') === '1'; // 样式只走一趟（docs/EDGE.md“样式只走一趟”）：边缘开着，每次请求带上手上样式的记号（cssh）；记号一样的答复不带样式正文（见 call、apply）
  var myCssHash = CSS_ONCE ? (META('rbi-css') || null) : null; // 手上装的样式的记号：整页打开进来的文档里带着；页内换上来的答复带着样式正文时换成它的
  var DOCDOC = /^([A-Za-z0-9]{8,64})$/.exec(META('rbi-doc')); // 这一份文档的编号（整页打开进来的才有）：交操作时带着，边缘拿这一份当底（见 patched）
  if (DOCDOC) { var dm = document.querySelector('meta[name="rbi-doc"]'); if (dm && dm.parentNode) dm.parentNode.removeChild(dm); } // 读过了就不留在页面上（换完和没开这一样多一个元素都不差）
  var docPath = META('rbi-path');
  var base = typeof docPath === 'string' && /^\/[^\/\\]/.test(docPath) ? docPath.split('#')[0] : location.pathname + location.search;
  if (base !== location.pathname + location.search) { try { history.replaceState({}, '', base); } catch (e) {} }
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
  //   warmNo    路径 → 不等鼠标要过一回、边缘说预取不了（204）是什么时候：这一阵不再自己要它（鼠标指上了照旧要）
  //   warmReal  预取来、留着的是真收下来的一页（边缘没拿样子填、先替他收了一页备着，real）有几回
  //   lastInput 访客上一次在这份文档上动（动鼠标、点、按键、滚）是什么时候：不等鼠标的那一套只在他动着的这一阵要（见 warmLinks）
  var warmed = {}, warmAt = {}, warmOrder = [], warmKept = 0, warmFail = 0, warming = 0, warmOff = !WARM, dwellT = null, mySkel = null, refreshed = 0, docGen = 0, warmNo = {}, warmReal = 0, lastInput = Date.now(), early = 0, prepared = 0; // prepared：落页备真页叫了几回
  var actWarmAt = {}, actWarmBusy = false; // 动作预取：这个位置刚预跑过是什么时候、当前有没有一回在跑
  var againSend = false, rehand = false; // 对不上骨架时先跟上：换上边缘给的那一份以后要把这一串再交一回；再交的那一回请求里带 again
  var WARM_WAIT = 5000, WARM_MAX = 2, WARM_KEEP = 12, WARM_FRESH = 800, DWELL = 50; // WARM_FRESH：预取来的那一页多久之内算“刚取的”，不用再要一份
  var EAGER_MAX = 12, EAGER_GAP = 60, EAGER_AGAIN = 4000, EAGER_IDLE = 15000, EAGER_MISS = 30000, REAL_REFRESH = 400; // 不等鼠标：一回最多要几条去处、换上来之后隔多久要第一回、隔多久再巡一遍、他多久没动就不巡了、说预取不了的多久不再问；真收下来的那一页换上来隔多久再要一份（见 refresh）
  var swaps = 0, morphs = 0, morphFail = 0; // 这一份文档里：body 整个换了几次、原地改了几次、原地改不成退回整页换几次
  var lastTypeSend = 0, settling = null, lateSettled = null; // 输字不等：上一次“马上交”是什么时候（两次之间至少隔 TYPE_GAP）；停稳的那一张还在要的那一回（不占着忙，见 followLater）；
  //   回来了可手上还有一次没完：先留着，忙完了再放（见 next）
  var TYPE_GAP = 300;
  var myDoc = TRACK_DOCS && DOCDOC ? DOCDOC[1] : null, patches = 0, patchFail = 0, patchBytes = 0, optimisticMarks = 0, optEls = []; // 只发变了的那一块：手上这一份的编号（边缘给的，整页打开的文档里带着；交操作时带回去让边缘拿它当底）、照着放了几回、放不上去要整份几回、放上去的一共多少字节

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
  // 手上这一页的骨架（只有标签，和后端的 skelOfHtml 同一算法）：隐藏 input 不算、连着一样的兄弟只算一个。
  // 给 RBI_GO 用：按人收的页边缘那边没记骨架，交操作时自己带回去，点击学习才能在那种页上发生
  function skelEl(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'input' && /^hidden$/i.test(el.getAttribute('type') || '')) return '';
    var kids = [], last = '', i, c, s;
    for (i = 0; i < el.children.length; i++) {
      c = el.children[i];
      if (SKIP[c.tagName]) continue;
      s = skelEl(c);
      if (s && s !== last) { kids.push(s); last = s; }
    }
    return tag + (kids.length ? '(' + kids.join(',') + ')' : '');
  }
  function curSkel() {
    var out = [], i, c, s;
    for (i = 0; i < document.body.children.length; i++) {
      c = document.body.children[i];
      if (SKIP[c.tagName] || c.hasAttribute('data-rbi-bar') || c.hasAttribute('data-rbi-note')) continue;
      s = skelEl(c);
      if (s) out.push(s);
    }
    return out.join(',');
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
    if (a.kind === 'drag') { o.dx = a.dx; o.dy = a.dy; o.rx1 = a.rx1; o.ry1 = a.ry1; o.rx2 = a.rx2; o.ry2 = a.ry2; o.steps = a.steps; if (a.ox !== undefined) o.ox = a.ox; if (a.oy !== undefined) o.oy = a.oy; }
    if (a.kind === 'wheel') { o.dx = a.dx; o.dy = a.dy; o.rx = a.rx; o.ry = a.ry; if (a.ox !== undefined) o.ox = a.ox; if (a.oy !== undefined) o.oy = a.oy; }
    if (a.kind === 'upload') { o.uploadId = a.uploadId; }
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

  var optRule = null, barTimer = null, earlyClicks = 0, earlyDown = null;
  var localPans = 0, localZooms = 0, ignoredClicks = 0, swrHits = 0, selBeforeDown = '';
  var silentReq = false, swrPendingKey = null, swrActiveKey = null;
  var swrMap = Object.create(null), swrOrder = [], SWR_MAX = 12, SWR_TTL = 30000;
  var vpStates = Object.create(null);
  function swrClear() { swrMap = Object.create(null); swrOrder.length = 0; swrPendingKey = null; }
  function swrPut(key, snap) {
    if (!SWR_CACHE || !key || !snap || typeof snap.html !== 'string') return;
    if (!swrMap[key]) {
      swrOrder.push(key);
      if (swrOrder.length > SWR_MAX) delete swrMap[swrOrder.shift()];
    }
    swrMap[key] = { at: Date.now(), j: snap };
  }
  function swrGet(key) {
    if (!SWR_CACHE || !key) return null;
    var ent = swrMap[key];
    if (!ent) return null;
    if (Date.now() - ent.at > SWR_TTL) { delete swrMap[key]; return null; }
    return ent;
  }
  function snapshotCurrentForSwr(key) {
    if (!SWR_CACHE || !key || !document.body) return;
    try {
      var clone = document.body.cloneNode(true);
      var rm = clone.querySelectorAll('[data-rbi-bar],[data-rbi-note]');
      for (var i = 0; i < rm.length; i++) if (rm[i].parentNode) rm[i].parentNode.removeChild(rm[i]);
      var pend = clone.querySelectorAll('[data-rbi-pending],[data-rbi-opt-active]');
      for (var j = 0; j < pend.length; j++) { pend[j].removeAttribute('data-rbi-pending'); pend[j].removeAttribute('aria-busy'); pend[j].removeAttribute('data-rbi-opt-active'); }
      swrPut(key, { ok: true, path: base, title: document.title, html: clone.innerHTML, cssh: myCssHash || undefined, held: HELD });
    } catch (e) {}
  }
  function parseTransformStr(str) {
    var x = 0, y = 0, s = 1;
    if (!str || str === 'none') return { x: 0, y: 0, s: 1 };
    var mm = /^matrix\(([^)]+)\)/i.exec(str.trim());
    if (mm) {
      var p = mm[1].split(/[\s,]+/).map(Number);
      if (p.length >= 6 && Number.isFinite(p[0]) && Number.isFinite(p[4]) && Number.isFinite(p[5])) {
        return { x: p[4], y: p[5], s: Math.hypot(p[0], p[1]) || 1 };
      }
    }
    var mt = /translate(?:3d)?\(\s*([-0-9.]+)(?:px)?(?:[\s,]+([-0-9.]+)(?:px)?)?/i.exec(str);
    if (mt) { x = parseFloat(mt[1]) || 0; y = parseFloat(mt[2]) || 0; }
    var ms = /scale\(\s*([-0-9.]+)/i.exec(str);
    if (ms) { var sv = parseFloat(ms[1]); if (Number.isFinite(sv) && sv > 0.05) s = sv; }
    return { x: x, y: y, s: s };
  }
  function readVpTransform(el, isSvgG) {
    if (isSvgG) return parseTransformStr(el.getAttribute('transform') || '');
    var inline = el.style && el.style.transform;
    if (inline && inline !== 'none') return parseTransformStr(inline);
    try { return parseTransformStr(window.getComputedStyle(el).transform); } catch (e) { return { x: 0, y: 0, s: 1 }; }
  }
  function writeVpTransform(el, isSvgG, st) {
    if (isSvgG) {
      el.setAttribute('transform', 'translate(' + st.x.toFixed(1) + ',' + st.y.toFixed(1) + ') scale(' + st.s.toFixed(4) + ')');
    } else {
      el.style.transformOrigin = '0 0';
      el.style.transform = 'translate(' + st.x.toFixed(1) + 'px, ' + st.y.toFixed(1) + 'px) scale(' + st.s.toFixed(4) + ')';
    }
  }
  function normTfStr(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function rawTransformOf(el, isSvgG) {
    if (!el) return '';
    if (isSvgG) return normTfStr(el.getAttribute('transform') || '');
    return normTfStr((el.style && el.style.transform) || '');
  }
  function hasActive2DTransform(el) {
    if (!el || el.nodeType !== 1) return false;
    var tg = String(el.tagName || '').toUpperCase();
    if (tg === 'CANVAS' || tg === 'IMG' || tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT' || tg === 'BUTTON' || tg === 'A') return false;
    if (tg === 'G' && el.namespaceURI === 'http://www.w3.org/2000/svg') return !!el.getAttribute('transform');
    var inline = el.style && el.style.transform;
    if (inline && inline !== 'none' && /(?:translate|scale|matrix)/i.test(inline)) return true;
    try {
      var ct = window.getComputedStyle(el).transform;
      if (ct && ct !== 'none' && /^matrix\(/i.test(ct)) return true;
    } catch (e) {}
    return false;
  }
  function findStructuralViewportIn(container) {
    if (!container || !container.getBoundingClientRect || !container.querySelectorAll) return null;
    var b = container.getBoundingClientRect();
    if (b.width < 180 || b.height < 100) return null;
    var nodes = container.querySelectorAll(':scope > *, :scope > * > *');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (hasActive2DTransform(n) && (n.children.length > 0 || (n.tagName && n.tagName.toUpperCase() === 'G'))) return n;
    }
    var sg = container.querySelector('svg > g[transform]');
    if (sg) return sg;
    return null;
  }
  function vpKeyOf(el) {
    return base + '|' + (el.id || pathOf(el) || String((el.className && typeof el.className === 'string') ? el.className : 'vp').slice(0, 48));
  }
  function findLocalViewport(surface, startTarget) {
    if (!LOCAL_VP || !surface) return null;
    if (startTarget && startTarget.closest && startTarget.closest('[draggable="true"],[role="slider"],[role="separator"],input,textarea,select')) return null;
    var scope = (surface.closest && (surface.closest('.react-flow, .react-flow__renderer') || surface.closest('[class*="graph"],[class*="panzoom"]'))) || surface;
    var el = null;
    if (surface.matches && surface.matches('.react-flow__viewport')) el = surface;
    if (!el && scope.querySelector) {
      el = scope.querySelector('.react-flow__viewport') || scope.querySelector('[class*="viewport"]:not(canvas):not(img),[class*="panzoom"]:not(canvas):not(img)');
      if (!el && scope.parentElement && scope.parentElement !== document.body) {
        el = scope.parentElement.querySelector('.react-flow__viewport, [class*="viewport"]:not(canvas):not(img)');
      }
      if (!el) {
        var g = scope.querySelector('svg > g[transform]');
        if (g) el = g;
      }
    }
    if (!el && surface.tagName && surface.tagName.toUpperCase() === 'SVG' && surface.querySelector) {
      el = surface.querySelector('g[transform]');
    }
    // Class-agnostic structural fallback for obfuscated CSS modules / custom graph libs
    if (!el) {
      el = findStructuralViewportIn(scope);
      if (!el && scope.parentElement && scope.parentElement !== document.body) el = findStructuralViewportIn(scope.parentElement);
    }
    if (!el) return null;
    var tg = String(el.tagName || '').toUpperCase();
    if (tg === 'CANVAS' || tg === 'IMG') return null;
    var isSvgG = tg === 'G' && el.namespaceURI === 'http://www.w3.org/2000/svg';
    return { el: el, isSvgG: isSvgG, key: vpKeyOf(el), path: pathOf(el) || '', id: el.id || '', host: el.parentElement || scope };
  }
  function reapplyLocalViewports() {
    if (!LOCAL_VP) return;
    var keys = Object.keys(vpStates);
    if (!keys.length) return;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i], st = vpStates[k];
      if (!st || k.indexOf(base + '|') !== 0) continue;
      var el = (st.id ? document.getElementById(st.id) : null) || (st.path ? byPath(st.path) : null);
      if (!el) continue;
      var incomingRaw = rawTransformOf(el, st.isSvgG);
      // If the server itself changed the viewport transform (e.g. fitView / relayout / zoom button, even icon-only!), adopt server layout!
      if (typeof st.serverRaw === 'string' && incomingRaw !== st.serverRaw) {
        delete vpStates[k];
        continue;
      }
      writeVpTransform(el, st.isSvgG, st);
    }
  }
  function clearLocalViewportsForPage(pageBase) {
    var pref = (pageBase || base) + '|';
    var keys = Object.keys(vpStates);
    for (var i = 0; i < keys.length; i++) if (keys[i].indexOf(pref) === 0) delete vpStates[keys[i]];
  }
  function isNavOrTab(el) {
    if (!el || !el.getAttribute) return false;
    var role = String(el.getAttribute('role') || '').toLowerCase();
    if (role === 'tab' || role === 'menuitem' || role === 'treeitem' || role === 'option') return true;
    return !!(el.closest && el.closest('nav, aside, [role="tablist"], [role="navigation"], [role="menu"]'));
  }
  function markPending(el) {
    if (!OPTIMISTIC || !el || el.nodeType !== 1) return;
    if (!optRule) {
      optRule = document.createElement('style');
      optRule.setAttribute('data-rbi-opt-style', '1');
      optRule.textContent = '[data-rbi-pending="1"]{opacity:.76!important;transform:scale(.99);transition:opacity .06s,transform .06s}[data-rbi-opt-active="1"]{background-color:rgba(74,144,217,.14)!important;box-shadow:inset 2px 0 0 #4a90d9!important}';
      (document.head || document.documentElement).appendChild(optRule);
    }
    try {
      el.setAttribute('data-rbi-pending', '1');
      el.setAttribute('aria-busy', 'true');
      if (isNavOrTab(el)) el.setAttribute('data-rbi-opt-active', '1');
      optEls.push(el);
      optimisticMarks++;
      show(true);
    } catch (e) {}
  }
  function clearPending() {
    if (!optEls.length) return;
    for (var i = 0; i < optEls.length; i++) {
      try {
        optEls[i].removeAttribute('data-rbi-pending');
        optEls[i].removeAttribute('aria-busy');
        optEls[i].removeAttribute('data-rbi-opt-active');
      } catch (e) {}
    }
    optEls.length = 0;
  }
  function show(on) {
    if (on) {
      if (!busyRule) {
        busyRule = document.createElement('style');
        busyRule.setAttribute('data-rbi-busy', '1');
        busyRule.textContent = 'html[data-rbi-busy],html[data-rbi-busy] *{cursor:progress!important}';
        (document.head || document.documentElement).appendChild(busyRule);
      }
      document.documentElement.setAttribute('data-rbi-busy', '1');
      if (barTimer) return;
      barTimer = setTimeout(function () {
        barTimer = null;
        if (!busy && !optEls.length) return;
        if (!bar) {
          bar = document.createElement('div');
          bar.setAttribute('data-rbi-bar', '1');
          bar.style.cssText = 'position:fixed;top:0;left:0;height:2px;width:35%;background:#4a90d9;z-index:2147483647;pointer-events:none;transition:width .35s;box-shadow:0 0 4px #4a90d9';
          (document.body || document.documentElement).appendChild(bar);
        }
        bar.style.display = 'block';
        var b = bar;
        requestAnimationFrame(function () { if (b === bar) b.style.width = '85%'; });
      }, 120);
    } else {
      if (barTimer) { clearTimeout(barTimer); barTimer = null; }
      if (bar) { bar.style.display = 'none'; bar.style.width = '35%'; }
      document.documentElement.removeAttribute('data-rbi-busy');
      clearPending();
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
    if (CSS_ONCE && myCssHash) { if (body) body.cssh = myCssHash; else url += (url.indexOf('?') < 0 ? '?' : '&') + 'cssh=' + myCssHash; } // 样式只走一趟：说一句手上样式的记号（只有字母数字），边缘照它决定带不带样式正文
    return fetch(url, { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, j: j }; }); });
  }
  function expired(status) { if (status === 401) { leaving = true; location.href = '/login'; return true; } return false; }
  window.__rbiDebug = function () { return { localUiHits: localUiHits, swrFreshSkips: swrFreshSkips, busy: busy, pending: pending.length, version: version, sent: sent, base: base, held: HELD, login: LOGIN, dirty: dirty().length, lastSent: lastSent, queued: queued ? queued.p : null, warmKept: warmKept, warmOff: warmOff, warmFail: warmFail, warming: warming, warmReal: warmReal, eager: EAGER, early: early, prepared: prepared, skel: mySkel ? mySkel.length : 0, refreshed: refreshed, swaps: swaps, morphs: morphs, morphFail: morphFail, patches: patches, patchFail: patchFail, patchBytes: patchBytes, doc: !!myDoc, optimistic: OPTIMISTIC, optimisticMarks: optimisticMarks, earlyClicks: earlyClicks, localPans: localPans, localZooms: localZooms, ignoredClicks: ignoredClicks, swrHits: swrHits, css: myCssHash ? 1 : 0, stream: STREAM, settling: !!settling, pendingNow: pending.map(function (a) { return a.kind + ':' + (a.path || a.id) + ':' + (a.value === undefined ? '-' : a.value.length); }) }; }; // 只读的状态（给排查用：只有种类、位置、长度）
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
    busy = true;
    if (!silentReq) show(true);
    var from = base; // 这串操作是在哪一页上做的（输字不等、接着用他留着的真页时后面换上来的帧要知道，见 settleFrame）
    var actions = pending.map(bare);
    sent = version;
    lastSent = actions.map(function (a) { return a.kind + ':' + (a.path || a.id) + ':' + (a.value === undefined ? '-' : a.value.length); });
    var againNow = rehand; rehand = false; // 跟上以后再交的那一回（见 apply 的 again）：请求里带 again，只带这一回
    var _sk = mySkel || (GO ? curSkel() : undefined);
    var _skB64 = SKEL_B64 && _sk ? b64url(_sk) : '';
    call('/rbi/act', { base: base, actions: actions, skel: _skB64 ? undefined : _sk, skelB64: _skB64 || undefined, doc: TRACK_DOCS && myDoc ? myDoc : undefined, here: KEEP_REAL ? true : undefined, again: againNow ? true : undefined }).then(function (o) { // 手上是预取来的那一页：骨架带回去，点之前对骨架（见 takeWarmed）。手上这一份的编号也带回去：边缘拿它当底，只发变了的那几处（见 patched）。
      //   here：这一串都是落到这一页以后做的（接着用他留着的真页开着时才说，见 apply）——边缘就着他留着的真页只做还没做的
      if (expired(o.status)) return;
      if (queued) return; // 他要去别的页了：这一份换上来马上就得换掉，不换了
      if (!o.j || o.j.ok !== true) { fail(o.j && o.j.msg, o.status); return; }
      var need = apply(o.j, actions, 'push', undefined, from);
      if (need === 'full') return fullCopy(o.j, actions, from); // 只发了那几处、放不上去：要整份
      if (o.j.early === true && typeof o.j.follow === 'string' && STREAM) { show(false); followLater({ token: o.j.follow, actions: actions, gen: docGen, version: version, doc: myDoc, from: from }); return; } // 输字不等：先发的那一帧换上了就放开忙（这一条链到此为止，下面 next 就放开），停稳的那一张在后面要（见 followLater）。不把它接在链上：接上链就等于还在忙
      if (o.j.early === true && typeof o.j.follow === 'string') return follow(o.j.follow, actions, from); // 边缘先发了一帧（RBI_EARLY_FRAME）：手上先换上这一张，停稳的那一张拿着票去要，要到了才放手（见 follow）
    }).catch(function () { fail(); }).then(next);
  }
  // 输字不等：停稳的那一张在后面要，不占着忙（先发的那一帧已经换上了）。要到的时候他已经不在这一帧上了（又交过操作、去过别的页、换过文档）：什么都不换——
  //   新的那一次自己会带画面来；上一回那一页边缘已经放给了新的一回，这张票多半是要不到的（503）。都不提示
  function followLater(s) {
    early++;
    settling = s;
    if (STREAM_SSE && typeof window.EventSource === 'function') {
      var es = new window.EventSource('/rbi/stream?follow=' + encodeURIComponent(s.token));
      var gotAny = false;
      var stop = function () { try { es.close(); } catch (e) {} if (settling === s) settling = null; };
      es.addEventListener('frame', function (ev) {
        gotAny = true;
        if (queued || leaving) { stop(); return; }
        var j = null; try { j = JSON.parse(ev.data); } catch (e) {}
        if (!j || j.ok !== true || typeof j.html !== 'string') return;
        if (busy) { s.j = j; lateSettled = s; return; }
        if (docGen !== s.gen || version !== s.version) { stop(); return; }
        try { apply(j, s.actions, 'push', undefined, s.from); } catch (e) {}
        s.gen = docGen;
      });
      es.addEventListener('done', function (ev) {
        stop();
        if (queued || leaving) return;
        var j = null; try { j = JSON.parse(ev.data); } catch (e) {}
        if (!j || j.ok !== true || j.same === true || typeof j.html !== 'string') return;
        if (busy) { s.j = j; lateSettled = s; return; }
        settleFrame(s, j);
      });
      es.addEventListener('fail', function () { stop(); });
      es.onerror = function () {
        stop();
        if (!gotAny && !queued && !leaving) {
          call('/rbi/page', { follow: s.token, doc: DELTA_ON && s.doc ? s.doc : undefined }).then(function (o) {
            if (expired(o.status) || queued || leaving || !o.j || o.j.ok !== true || o.j.same === true) return;
            if (busy) { s.j = o.j; lateSettled = s; return; }
            settleFrame(s, o.j);
          }).catch(function () {});
        }
      };
      return;
    }
    call('/rbi/page', { follow: s.token, doc: DELTA_ON && s.doc ? s.doc : undefined }).then(function (o) {
      if (settling === s) settling = null;
      if (expired(o.status) || queued || leaving || !o.j || o.j.ok !== true || o.j.same === true || (typeof o.j.html !== 'string' && !(o.j.delta && typeof o.j.delta === 'object'))) return;
      if (busy) { s.j = o.j; lateSettled = s; return; }
      settleFrame(s, o.j);
    }).catch(function () { if (settling === s) settling = null; });
  }
  var moreOf = function (j) { return !!(j && j.early === true && typeof j.follow === 'string'); }; // 边缘接着发的一帧：标着 early、带着票——它后面还有（停稳的那一张，或者再往后的一帧），不能当成结果
  // 停稳的那一张（或者接着发的中间一帧）换上去：他还停在这一帧上（没再交过操作、没换过文档）才换。换上的是中间的一帧：后面还有，
  //   不占着忙，接着在后面要（见 followLater）。要整份的那一回自己会把停稳的那一张要来，这条链到此为止
  function settleFrame(s, j) {
    if (docGen !== s.gen || version !== s.version) return; // 这中间他动过了：不换他手上的（新的那一次自己会带画面来）
    var more = moreOf(j), how = null;
    try { how = apply(j, s.actions, 'push', undefined, s.from); } catch (e) {} // s.from：这几步是在哪一页上做的（接着用他留着的真页开着时，带他去别的页的那几步不留回手上，见 apply）。放不上去：要整份
    if (how === 'full') { fullCopy(j, s.actions, s.from); return; }
    if (!more) return;
    followLater({ token: j.follow, actions: s.actions, gen: docGen, version: version, doc: myDoc, from: s.from }); // gen 是换过以后的（见 apply 开头）：下一张拿它比
  }
  // 停稳的那一张（边缘先发了一帧：见 flush）：拿着票去要。和先发的一模一样（边缘只说一声 same）、没要到（票过期了、边缘那边收页出了错）：什么都不换，
  //   手上留着先发的那一张，也不提示——他看到的已经是操作之后的样子了。操作那一串照先发的那一回带：页面没换地方时它们还得留着（见 apply）
  function follow(token, actions, from) {
    show(false);
    early++;
    if (STREAM_SSE && typeof window.EventSource === 'function') {
      return new Promise(function (resolve) {
        var es = new window.EventSource('/rbi/stream?follow=' + encodeURIComponent(token));
        var gotAny = false, finished = false;
        var done = function () { if (finished) return; finished = true; try { es.close(); } catch (e) {} resolve(); };
        es.addEventListener('frame', function (ev) {
          gotAny = true;
          if (queued || leaving) return done();
          var j = null; try { j = JSON.parse(ev.data); } catch (e) {}
          if (!j || j.ok !== true || typeof j.html !== 'string') return;
          try { apply(j, actions, 'push', undefined, from); } catch (e) {}
        });
        es.addEventListener('done', function (ev) {
          var j = null; try { j = JSON.parse(ev.data); } catch (e) {}
          if (j && j.ok === true && j.same !== true && typeof j.html === 'string' && !queued && !leaving) {
            try { apply(j, actions, 'push', undefined, from); } catch (e) {}
          }
          done();
        });
        es.addEventListener('fail', done);
        es.onerror = function () {
          if (finished) return;
          try { es.close(); } catch (e) {}
          if (gotAny || queued || leaving) return done();
          call('/rbi/page', { follow: token, doc: TRACK_DOCS && myDoc ? myDoc : undefined }).then(function (o) {
            if (!expired(o.status) && !queued && o.j && o.j.ok === true && o.j.same !== true) {
              try { apply(o.j, actions, 'push', undefined, from); } catch (e) {}
            }
          }).catch(function () {}).finally(done);
        };
      });
    }
    return call('/rbi/page', { follow: token, doc: TRACK_DOCS && myDoc ? myDoc : undefined }).then(function (o) { // 手上这一份的编号也带回去：停稳的那一张拿它当底比
      if (expired(o.status) || queued || !o.j || o.j.ok !== true || o.j.same === true) return;
      var again = moreOf(o.j); // 接着发（RBI_MORE_FRAMES）：这是中间的一帧，后面还有——换了以后拿着新票接着要
      try { if (apply(o.j, actions, 'push', undefined, from) === 'full') return fullCopy(o.j, actions, from); } catch (e) {} // 放不上去：要整份
      if (again) return follow(o.j.follow, actions, from);
    }).catch(function () {});
  }
  // 只发了那几处、放不上去（手上这份的结构和边缘想的不一样，见 patched）：要整份。先发的那一帧没放上去：拿票去要停稳的那一张整份；
  //   别的：同一串操作再交一回，说清楚要整份（这一回留着的页上什么都不用重做，只多拍一张）
  function fullCopy(j, actions, from) {
    var again = function () { // 同一串操作再交一回，说清楚要整份（留着的页上什么都不用重做，只多拍一张）。这几步不是在这一页上做的（见 apply 的 onPage）：不交了，只说要整份
      var list = KEEP_REAL && from && from !== base ? [] : actions;
      return call('/rbi/act', { base: base, actions: list, skel: mySkel || (GO ? curSkel() : undefined), full: true }).then(function (o) {
        if (expired(o.status)) return;
        if (queued) return;
        if (!o.j || o.j.ok !== true) { fail(o.j && o.j.msg, o.status); return; }
        apply(o.j, list, 'push', undefined, from);
        if (o.j.early === true && typeof o.j.follow === 'string') return follow(o.j.follow, list, from);
      }).catch(function () { fail(); });
    };
    if (typeof j.follow !== 'string') return again();
    return call('/rbi/page', { follow: j.follow, full: true }).then(function (o) { // 先发的那一帧没放上去：拿票去要停稳的那一张整份
      if (expired(o.status) || queued) return;
      if (!o.j || o.j.ok !== true || typeof o.j.html !== 'string') return again(o); // 票要不到了、给的不是整份：同一串操作再交一回
      try { apply(o.j, actions, 'push', undefined, from); } catch (e) {}
    }).catch(function () { return again(); });
  }
  // back = 浏览器的前进、后退：告诉边缘这是回到刚离开的那一页（边缘手里有他离开时的那一份就原样给他）
  function go(p, nav, back) {
    nav = nav || 'push';
    if (busy) { queued = { p: p, nav: nav, back: back }; return; } // 手上这一次还没完：记下，完了就去（以前直接丢掉：点了没反应）
    if (leaving) return;
    var kept = back ? null : takeWarmed(p); // 预取来的那一页还在、还能用：就是它，不用再要（浏览器的前进、后退不算：那是要回到刚离开的那一页）
    if (kept && CSS_ONCE && typeof kept.j.css !== 'string' && kept.j.cssh !== myCssHash) kept = null; // 样式只走一趟开着时：预取来的那一页没带样式正文，取它以后他去过样式不一样的别的页——放不上去，照常去要
    if (kept) { apply(kept.j, [], nav, kept.j.skel); refresh(p, kept); if (PREPARE_ON && kept.j.real !== true) prepare(p); return; }
    var navKey = 'nav:' + p.split('#')[0];
    snapshotCurrentForSwr('nav:' + base.split('#')[0]);
    var swrHit = !back ? swrGet(navKey) : null;
    swrPendingKey = navKey;
    if (swrHit) {
      swrHits++;
      silentReq = true;
      try { swap(swrHit.j.html, false); document.title = swrHit.j.title || document.title; reapplyLocalViewports(); } catch (e) {}
      busy = true;
    } else {
      silentReq = false;
      busy = true; show(true);
    }
    call('/rbi/page?path=' + encodeURIComponent(p) + (back ? '&back=1' : '')).then(function (o) {
      if (expired(o.status)) return;
      if (queued) return; // 他又要去别处了：这一页换上来马上就得换掉，不换了
      if (!o.j || o.j.ok !== true) { fail(o.j && o.j.msg, o.status); return; }
      if (apply(o.j, [], nav) === 'full') return go(p, nav, back); // 放不上去（样式只走一趟开着时记号对不上，手上的记号已经作废）：排着再去要一回，要来的是带着样式正文的整份
      if (o.j.early === true && typeof o.j.follow === 'string') return follow(o.j.follow, []); // 打开一页也先发一帧（RBI_EARLY_OPEN）：手上先换上这一张，停稳的那一张拿着票去要（见 follow）
      if (o.j.real === true) refresh(p, { at: Date.now(), j: o.j }); // 这一份是边缘先替他收着备用的（真收下来的，没拿样子填）：换上去之后悄悄再要一份（见 refresh）
      else if (PREPARE_ON) prepare(p); // 照样子填的：隔一小会儿叫边缘替他先备一页真页留着（见 prepare）
    }).catch(function () { fail(); }).then(next);
  }
  // 一次请求完了：先去排队的那一页；没有的话，发出去之后访客又做了什么就接着发
  function next() {
    busy = false;
    silentReq = false;
    if (leaving) return;
    var q = queued;
    if (q) { queued = null; go(q.p, q.nav, q.back); return; }
    var late = lateSettled; // 输字不等：方才停稳的那一张回来时手上在忙、先留着的：现在放（见 followLater）。中间换过文档、他又动过了的里面自己就不放
    if (late) { lateSettled = null; settleFrame(late, late.j); } // 放的是停稳的那一张或者中间的一帧：换上的是中间的一帧，后面接着在后面要（见 settleFrame）
    if (againSend) { againSend = false; if (!leaving && !HELD && pending.length) { rehand = true; return flush(); } } // 对不上骨架时先跟上（RBI_PRECHECK_AGAIN）：换上了，这一串再交一回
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
  // 手上这一份是真收下来的（边缘先替他收了一页备着，real；没有拿样子填）：换上来一小会儿之后他还在这一页、什么都没做，也要一份——
  // 不为数据新：边缘那边只有这一份才留着他的页（先收着备用的那一次不留），他接下来的点按接着用、不用重新打开。他已经开始点按了就不要：那一下点按收页时自己会留。
  //   真收下来的两份比的是正文指纹（边缘给的 h，只有字母数字）：一样就什么都不动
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
  // kept = { at, j }：手上这一页是什么时候换上来的、它的正文（填好的才有；整页打开进来的没有）。j.real：真收下来的
  function refresh(p, kept) {
    var real = kept.j.real === true, gen = docGen;
    if (!real && Date.now() - kept.at < WARM_FRESH) return; // 刚取的：不用
    var idle = function () { return !leaving && gen === docGen && !busy && !queued && !pending.length && !dirty().length && base.split('#')[0] === p.split('#')[0]; }; // 这中间没换过文档、手上有事在忙、有没发出去的输入：都不动他手里的
    var ask = function () {
      call('/rbi/page', { path: p, refresh: true, real: real ? true : undefined }).then(function (o) {
        if (leaving || o.status !== 200 || !o.j || o.j.ok !== true || typeof o.j.html !== 'string') return;
        if (real ? !!(o.j.h && kept.j.h && o.j.h === kept.j.h) : samePage(o.j.html, kept.j.html)) return; // 和手上这一份一样：什么都不动
        if (!idle()) return; // 这中间换过文档（他点过了、去别处又回来了）、手上有事在忙、有没发出去的输入：不换他手里的
        if (apply(o.j, [], 'replace') === 'full') return; // 放不上去（样式只走一趟开着时记号对不上）：手上的记号已经作废，下一回要来的是整份
        refreshed++;
      }, function () {});
    };
    if (!real) { ask(); return; }
    setTimeout(function () { if (idle() && !HELD) ask(); }, REAL_REFRESH);
  }
  // 落页备真页（rbi-prepare）：这一页是照样子填的，边缘手里没有他留着的真页，页内头一下操作要重新打开一页（一秒多）。
  //   换上来之后隔一小会儿，他还停在这一页、什么都没做，就让边缘替他先收一页留着（POST /rbi/page { prepare }）：他接下来的点按、输入接着用那一页。
  //   手上这一份已经是真收下来的（real）不用：那一路（见 refresh）自己会留。不出声、不亮进度条；要不到就算了，头一下操作照常
  function prepare(p) {
    setTimeout(function () {
      if (leaving || HELD || LOGIN || busy || queued || pending.length || dirty().length || document.visibilityState === 'hidden' || base.split('#')[0] !== p.split('#')[0]) return;
      prepared++;
      call('/rbi/page', { path: p, prepare: true }).catch(function () {}); // 回的是空的（204）：没什么要换上去的
    }, REAL_REFRESH);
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
  // 去处路径的大致形态（路径里的数字、长串十六进制都算一样的）：一列条目各去各的明细页，不等鼠标的时候只要第一条（见 warmLinks）
  function formOf(k) { return k.replace(/[0-9a-f]{12,}/gi, 'H').replace(/[0-9]+/g, 'N'); }
  // 不等鼠标（EAGER）：一页换上来之后、和隔一会儿（要完一回就接着巡；他还在这一页上动着的这一阵里每 EAGER_AGAIN 也巡一回），把这一页上的去处挨个要来备着。
  //   只在边缘说了开着、他这一阵动着（EAGER_IDLE 里有动过）、页面看得见时要；同一种去处的只要第一个；一回最多 EAGER_MAX 条；
  //   备着的那一份快到边缘说能用的时候再补一份；要过说预取不了的一阵不再问（warmNo）。要不到不出声——他真点的时候照常去要
  function warmLinks() {
    if (!WARM || !EAGER || warmOff || busy || leaving || HELD || LOGIN || document.hidden) return;
    var now = Date.now();
    if (now - lastInput > EAGER_IDLE) return; // 他没在动：不自己要
    var seen = {}, list = document.querySelectorAll('a[href]'), n = 0;
    for (var i = 0; i < list.length && n < EAGER_MAX; i++) {
      var p = linkOf(list[i]);
      if (!p) continue;
      var k = p.split('#')[0], form = formOf(k), w = warmed[k];
      if (seen[form]) continue; // 同一种去处的：第一条就够了
      seen[form] = 1;
      if ((warmAt[k] && now - warmAt[k] < WARM_WAIT) || (warmNo[k] && now - warmNo[k] < EAGER_MISS)) continue; // 这一条路径刚要过；上一回边缘说预取不了
      if (w && typeof w.j.ttl === 'number' && now - w.at < w.j.ttl - 2 * EAGER_AGAIN) continue; // 备着的那一份还够用一阵（留出两回巡查的工夫：等它快到期了再要，新的那份来得及到）
      n++;
      warmPath(p, true, !!w); // 手里有一份、快到期了：要一份新的（renew），不拿旧的凑数
    }
  }
  // 指着链接一小会儿（鼠标掠过的不算）就去要那一页。要到了留着给他点的那一下；要不到不出声——他真点的时候照常去要
  // 动作预取（RBI_ACT_PREFETCH）：指着的不是链接、是可点的按钮/tab/行：先让边缘在他留着的那一页上把这一下做掉
  function intent(el) {
    if (busy || leaving || HELD || LOGIN || !el.isConnected) return;
    if (WARM && !warmOff) { var p = linkOf(el); if (p) { warmPath(p, false, false); return; } }
    if (ACT_WARM) warmAct(el);
  }
  // 先在边缘把这一下做掉：交的是“这一页已经做过的（pending）加这一下”，和他真点的时候交的一样；边缘做过的不再做。
  //   不预跑输入框/表单提交/带值的操作（值可能是他打的内容，也可能触发写）；同时只跑一回；同一个位置 4 秒内不重复跑。
  function warmAct(el) {
    if (!ACT_WARM || actWarmBusy || busy || queued || leaving || HELD || LOGIN || version !== sent || !el || !el.isConnected) return;
    var t = el.closest ? el.closest('button,[role="tab"],[role="button"],[role="menuitem"],[data-xy-id]') : null;
    if (!t || t === document.body || t.closest('a[href]') || t.closest('form')) return;
    if (document.activeElement && /^(input|textarea|select)$/i.test(document.activeElement.tagName)) return;
    var a = clickOf(t);
    if (a.path === null) return;
    var list = pending.map(bare).concat([bare(a)]);
    if (list.length > 12) return; // 一长串不预跑
    var k = base + '|' + a.path + '|' + a.mark + '|' + pending.length, now = Date.now();
    if (actWarmAt[k] && now - actWarmAt[k] < 4000) return;
    actWarmAt[k] = now; actWarmBusy = true;
    var end = function () { actWarmBusy = false; };
    call('/rbi/act', { base: base, actions: list, warm: true, skel: mySkel || (GO ? curSkel() : undefined) }).then(end, end);
  }
  // 替他要一页备着（鼠标指上了的，或者不等鼠标自己要的 eager；renew = 手里那一份快到期了、要一份新的）。要到了留着给他点的那一下
  function warmPath(p, eager, renew) {
    var k = p.split('#')[0], now = Date.now();
    if (!k || (warmAt[k] && now - warmAt[k] < WARM_WAIT) || warming >= WARM_MAX) return; // 这一条路径刚要过；同时要着的不超过两个
    warmAt[k] = now;
    warming++;
    var done = false, timer = setTimeout(function () { end(null); }, 15000); // 要的那一下一直没有回音：15 秒后不再占着名额
    var end = function (o) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      warming--;
      if (o && o.status === 200 && o.j && o.j.ok === true && typeof o.j.ttl === 'number' && ((typeof o.j.skel === 'string' && o.j.skel) || o.j.real === true)) { // 填好的带骨架；真收下来的（边缘先替他收了一页备着）带 real
        if (!warmed[k]) { warmOrder.push(k); if (warmOrder.length > WARM_KEEP) delete warmed[warmOrder.shift()]; }
        warmed[k] = { at: now, j: o.j };
        warmKept++;
        if (o.j.real === true) warmReal++;
        warmFail = 0;
      } else if (o && (o.status === 204 || (eager && o.status === 404))) { warmFail = 0; if (eager) warmNo[k] = now; } // 这一页预取不了（还没有样子；不等鼠标时清单里没有的也算）：不算要不到；不等鼠标的那一回说了，这一阵不再自己要它（鼠标指上了照旧要）
      else warmFail++; // 没回音、出错的都算；401 是会话过期了，他真点的时候会知道
      if (warmFail >= 3) warmOff = true; // 连着三次要不到：这一份文档里不再要
      if (eager && !warmOff) setTimeout(warmLinks, EAGER_GAP * 3); // 这一回要完了就接着巡：同时只要两个，剩下的去处等这一回完了接着要，不用等下一回巡查
    };
    call('/rbi/page', { path: p, warm: true, eager: eager ? true : undefined, renew: renew ? true : undefined }).then(end, function () { end(null); });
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
  // 换手上的 DOM。去别的页、或者边缘没开原地换：body 下面整个换掉，回 true（提示条、进度条挂在 body 上，跟着旧 DOM 一起没了）。
  // 还在这一页、开着原地换：新的这一份先解析在一边（不挂在文档上），和手上的对着改（见 step），回 false。
  //   页内点一下也整页换的话闪一下：鼠标指着的元素、正在跑的动画都从头来。对着改：还是那些元素，只改了变了的。
  //   新的一份仍然是边缘净化好的整份文档，这里只管怎么把它放上去，不拼、不改它的内容。
  //   对着改到一半出错：整页换上去，和以前一样（不出错，这一份文档里下一下照旧接着试）
  function swap(html, same) {
    var own = [], i, fresh;
    if (same && MORPH) {
      own = Array.prototype.slice.call(document.body.querySelectorAll('[data-rbi-bar],[data-rbi-note]')); // 固定脚本自己的那两样不是页面的东西：先摘下来，不跟着比，改完放回去
      for (i = 0; i < own.length; i++) own[i].parentNode.removeChild(own[i]);
      try { fresh = document.createElement('body'); fresh.innerHTML = html; kids(document.body, fresh); } // 只比 body 下面的：body 自己的属性上面 setRoot 改过了，解析在一边的那个 body 上也没有
      catch (e) { morphFail++; document.body.innerHTML = html; swaps++; return true; }
      for (i = 0; i < own.length; i++) document.body.appendChild(own[i]);
      morphs++;
      return false;
    }
    document.body.innerHTML = html;
    swaps++;
    return true;
  }
  // 节点的种类：元素按标签，文字都算一种；注释一类的（页面上看不见的）不对着改
  function keyOf(n) { return n.nodeType === 1 ? 'E' + n.namespaceURI + '|' + n.tagName : n.nodeType === 3 ? 'T' : ''; }
  // 节点里面的字压成一个数（只用来比“一样不一样”）
  function words(n) {
    var s = n.nodeType === 3 ? n.data : n.textContent || '', h = 9, i;
    for (i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 387420489);
    return h;
  }
  // 两边的子节点怎么对着：按种类找最长的一串“先后次序一样的”；一样长的几串里挑字对得上的多的那串。回一个表：手上的第几个对着新的第几个，对不上的是 -1。
  //   行多了一行、少了一行，前后的行还对着原来那一行，不是错一位一路改到底。删掉的是前两行还是后两行，标签上都一样，看字才认得出
  function align(a, b, ta, tb) {
    var n = a.length, m = b.length, of = new Int32Array(n).fill(-1), i, j, W, T, best;
    if (n * m > 1000000) return of; // 两边都几百上千个：不找了，这一层的都换
    W = m + 1;
    T = new Uint16Array((n + 1) * W); // T[i][j]：手上的第 i 个往后、新的第 j 个往后，最好能对上多少（对着且字也一样算 2，只对着算 1）
    for (i = n - 1; i >= 0; i--) for (j = m - 1; j >= 0; j--) {
      best = Math.max(T[(i + 1) * W + j], T[i * W + j + 1]);
      if (a[i] === b[j]) best = Math.max(best, T[(i + 1) * W + j + 1] + (ta[i] === tb[j] ? 2 : 1));
      T[i * W + j] = best;
    }
    for (i = 0, j = 0; i < n && j < m;) {
      if (a[i] === b[j] && T[i * W + j] === T[(i + 1) * W + j + 1] + (ta[i] === tb[j] ? 2 : 1)) { of[i] = j; i++; j++; }
      else if (T[(i + 1) * W + j] >= T[i * W + j + 1]) i++; else j++;
    }
    return of;
  }
  // 手上的一个节点改成新的那一个的样子（b 在解析在一边的那棵树上）
  function step(a, b) {
    if (a.nodeType === 3) { if (a.data !== b.data) a.data = b.data; return; } // 文字：字不一样就改
    if (a.nodeType !== 1 || a.tagName === 'TEMPLATE') { a.parentNode.replaceChild(b, a); return; } // 注释一类的、模板（里面的不在这里）：整个换
    attrs(a, b);
    kids(a, b);
    state(a, b);
  }
  function attrs(a, b) { // 属性：多出来的拿掉，字变了的改，少的补上
    var bb = b.attributes, aa = a.attributes, want = Object.create(null), i, at, k;
    for (i = 0; i < bb.length; i++) { at = bb[i]; want[at.namespaceURI + '|' + at.name] = at.value; }
    for (i = aa.length - 1; i >= 0; i--) {
      at = aa[i];
      k = at.namespaceURI + '|' + at.name;
      if (!(k in want)) a.removeAttributeNS(at.namespaceURI, at.localName);
      else if (at.value !== want[k]) a.setAttributeNS(at.namespaceURI, at.name, want[k]);
    }
    for (i = 0; i < bb.length; i++) { at = bb[i]; if (!a.hasAttributeNS(at.namespaceURI, at.localName)) a.setAttributeNS(at.namespaceURI, at.name, at.value); }
  }
  function state(a, b) { // 输入控件现在的值、勾没勾、选了哪一项是访客的手留下来的（他输过字的，改属性改不动）：照新的那一份。
    // 他还没发出去的输入，换完由 apply 放回去（见 typed）
    var i;
    if ((a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.type !== 'file') {
      if (a.value !== b.value) a.value = b.value;
      if (a.type === 'checkbox' || a.type === 'radio') a.checked = b.checked;
    } else if (a.tagName === 'SELECT') for (i = 0; i < a.options.length && i < b.options.length; i++) if (a.options[i].selected !== b.options[i].selected) a.options[i].selected = b.options[i].selected;
  }
  function kids(a, b) { // 子节点：对得上的往下改，对不上的拿掉，新的插进来
    var fa = Array.prototype.slice.call(a.childNodes), fb = Array.prototype.slice.call(b.childNodes), ka = [], kb = [], ta = [], tb = [], i, j, prev = -1, of;
    for (i = 0; i < fa.length; i++) { ka.push(keyOf(fa[i])); ta.push(words(fa[i])); }
    for (i = 0; i < fb.length; i++) { kb.push(keyOf(fb[i])); tb.push(words(fb[i])); }
    of = align(ka, kb, ta, tb);
    for (i = 0; i < fa.length; i++) {
      if (of[i] < 0) { a.removeChild(fa[i]); continue; }
      for (j = prev + 1; j < of[i]; j++) place(a, fb[j], fa[i]);
      step(fa[i], fb[of[i]]);
      prev = of[i];
    }
    for (j = prev + 1; j < fb.length; j++) place(a, fb[j], null);
  }
  function place(p, n, before) { // 新的一边的一个节点插到手上的这一边来（它原来挂在解析在一边的那棵树上，插过来就归这边了）。文字挨着文字的并成一个，和解析出来的一样
    var q = before ? before.previousSibling : p.lastChild;
    if (n.nodeType !== 3) { p.insertBefore(n, before || null); return; }
    if (q && q.nodeType === 3) { q.data += n.data; return; }
    if (before && before.nodeType === 3) return; // 挨着的是一个对上了的文字：下一步它就改成新的那一份的字，并到它前头正好，不用插
    p.insertBefore(n, before || null);
  }
  // 只发变了的那一块（RBI_DELTA，见 docs/EDGE.md）：边缘把“手上这一份”和“新的那一份”比出来的几处，照着放到手上的页面上。
  //   位置是结构位置（见 byPath）；一个元素里“从第 f 个子节点起的 n 个”换成边缘给的那一段（n 是 0 就是插进去）；属性变了的是整份换（先摘光再按次序放上，写回去和整份换上去的一模一样）。
  //   固定脚本自己的那两样（进度条、提示条）挂在 body 上：先摘下来，放完放回去（和原地换一样）。同一个元素里的几段从后往前放，前面的序号才不错。
  //   放完数一遍结构（元素个数、标签次序，见 finger）：和边缘说的不一样（手上的结构和边缘想的不同）就不算数，回 false——要整份（见 fullCopy）
  function patched(d) {
    var own = Array.prototype.slice.call(document.body.querySelectorAll('[data-rbi-bar],[data-rbi-note]')), els = [], i, o, el;
    for (i = 0; i < own.length; i++) own[i].parentNode.removeChild(own[i]);
    var back = function () { for (i = 0; i < own.length; i++) document.body.appendChild(own[i]); };
    for (i = 0; i < d.ops.length; i++) { el = d.ops[i].p ? byPath(d.ops[i].p) : document.body; if (!el) { back(); patchFail++; return false; } els.push(el); }
    for (i = d.ops.length - 1; i >= 0; i--) {
      o = d.ops[i];
      if (o.a instanceof Array) setAttrs(els[i], o.a);
      else if (!putPart(els[i], o)) { back(); patchFail++; return false; }
    }
    back();
    if (d.fp !== undefined && finger() !== String(d.fp)) { patchFail++; return false; }
    patches++;
    for (i = 0; i < d.ops.length; i++) patchBytes += (d.ops[i].h || '').length;
    return true;
  }
  function putPart(el, o) { // 这个元素里从第 f 个子节点起的 n 个，换成这一段（照这个元素的规矩解析，和整份换上去的一样）
    var r;
    if (!(o.f >= 0) || !(o.n >= 0) || o.f > el.childNodes.length) return false;
    while (o.n-- > 0) { if (!el.childNodes[o.f]) return false; el.removeChild(el.childNodes[o.f]); }
    r = document.createRange();
    r.selectNodeContents(el);
    r.setStart(el, o.f);
    r.collapse(true);
    el.insertBefore(r.createContextualFragment(String(o.h)), el.childNodes[o.f] || null);
    return true;
  }
  function setAttrs(el, list) { // 属性整份换成新的：先摘光，再按新的次序放上；输入控件现在的值、勾没勾照新的那一份（和整份换上去的一样）
    var i, p, ns, value = null, checked = false;
    while (el.attributes.length) el.removeAttributeNode(el.attributes[0]);
    for (i = 0; i < list.length; i++) {
      p = list[i];
      if (p[0] === 'value') value = p[1];
      else if (p[0] === 'checked') checked = true;
      ns = /^xlink:/i.test(p[0]) ? 'http://www.w3.org/1999/xlink' : /^xml:/i.test(p[0]) ? 'http://www.w3.org/XML/1998/namespace' : null;
      try { if (ns) el.setAttributeNS(ns, p[0], p[1]); else el.setAttribute(p[0], p[1]); } catch (e) {}
    }
    if (el.tagName === 'INPUT' && el.type !== 'file') { if (el.type === 'checkbox' || el.type === 'radio') el.checked = checked; else el.value = value === null ? '' : value; }
  }
  // 手上这份的结构压成一行：元素个数、标签的次序（文字、属性不算）。和边缘算新的一份用的是同一个算法（lib/delta.js 的 finger）：数结构位置时跳过的这里也跳过
  function finger() {
    var n = 0, h = 9;
    var walk = function (el) {
      var k = el.children, i, c, t, x;
      for (i = 0; i < k.length; i++) {
        c = k[i];
        if (SKIP[c.tagName] || c.hasAttribute('data-rbi-bar') || c.hasAttribute('data-rbi-note')) continue;
        n++;
        t = c.tagName.toUpperCase();
        for (x = 0; x < t.length; x++) h = Math.imul(h ^ t.charCodeAt(x), 387420489);
        h = Math.imul(h ^ 124, 387420489);
        walk(c);
      }
    };
    walk(document.body);
    return n + ':' + h;
  }
  // 换 DOM。actions = 换之前发出去的那串操作：页面没换地方时它们还得留着（下次从这一页重放要带上）。
  // skel = 这一份是预取来的那一页时它的骨架（见 takeWarmed）：手上换成了一份新的，上一份的骨架就不再算
  // from = 做 actions 那几步时他所在的页（见 flush）：后面换上来的帧换上来时人可能已经在别的页上了（见 onPage）
  // 回 'full'：这一份是只发了变了的那几处、放不上去，要整份（见 fullCopy）
  function apply(j, actions, nav, skel, from) {
    docGen++; // 换了一次文档（悄悄换上去的那一份要知道这中间换没换过，见 refresh）
    mySkel = typeof skel === 'string' && skel ? skel : null;
    var delta = DELTA_ON && j.delta && typeof j.delta === 'object' && typeof j.delta.base === 'string' && j.delta.ops instanceof Array ? j.delta : null;
    if (DELTA_ON && j.delta && !delta) return 'full'; // 不是拿他手上这一份算出来的（编号对不上）：不能照着改
    if (delta && delta.base !== myDoc) return 'full';
    // 这一份的样式（样式只走一趟，docs/EDGE.md）：带着正文（text），换完装上、记下它的记号；只带着记号、和手上的一样（same），不动；没有样式（none）。
    //   开着时别的样子——没有正文、记号也对不上——放不上去，要整份。关着时照旧：没带正文就是没有样式
    var styles = delta ? null : typeof j.css === 'string' ? 'text' : CSS_ONCE ? (typeof j.cssh === 'string' && j.cssh === myCssHash ? 'same' : null) : 'none';
    if (!delta && styles === null) { myCssHash = null; return 'full'; } // 记号对不上：手上的记号作废，下一回不说它，要来的是带着样式正文的整份
    if (j.wrote === true) { warmed = {}; warmOrder = []; warmNo = {}; } // 这一下是带着写操作的，源站收下了：备着的几页都是写之前要来的，不要了（下一回巡的时候重新要）
    var focusId = null, focusPath = null, caret = null, typed = [], lost = 0;
    var ae = document.activeElement;
    if (ae && ae.getAttribute && ae !== document.body) { focusId = ae.getAttribute('data-xy-id'); focusPath = pathOf(ae); try { caret = ae.selectionEnd; } catch (e) { caret = null; } }
    dirty().forEach(function (el) { if (el.getAttribute('data-xy-id')) typed.push({ id: el.getAttribute('data-xy-id'), path: pathOf(el), value: el.value }); }); // 还没发出去的输入：换完放回去，别丢
    var same = String(j.path || base).split('#')[0] === base;
    var keep = same && !j.drop; // 还在这一页、操作也确实重放了：操作留着
    // 这几步是在这一页上做的才留（from；下面叫 onPage）。接着用他留着的真页（RBI_KEEP_REAL，docs/EDGE.md）开着时才有这一条：带他去别的页的那几步是上一页上的元素，留在手上
    //   下一回交回去在这一页上也对不上——不留。头一张换上去时那一回就已经放下了（去了别的页，keep 本来就是“不留”）；后面换上来的帧（见 settleFrame、follow）
    //   换上来时人已经在新的页上，靠 from 分清。他自己后来做的（手上新添的）照旧留着。关着时照旧：后面换上来的帧把那几步又留回手上
    var onPage = keep && !(KEEP_REAL && from && from !== base), front = onPage ? actions.length : 0; // front：手上这一串的开头几步是发出去过的
    var rest = keep ? pending.slice(front) : []; // 发出去之后访客又做的：换完看一下，目标还在的才接着发
    var y = window.scrollY;
    if (styles === 'text') { setStyles(j.css); myCssHash = typeof j.cssh === 'string' ? j.cssh : null; } // 带着正文：装上，记下它的记号（只发那几处的那一份不带样式：样式没变，不动）
    else if (styles === 'none') setStyles('');
    setRoot(document.documentElement, 'html', j.docClass, j.docAttrs, j.docStyle);
    setRoot(document.body, 'body', j.bodyClass, j.bodyAttrs, j.bodyStyleAttr);
    var whole;
    if (delta) { whole = false; if (!patched(delta)) return 'full'; } // 照着放（见 patched）；放不上去：要整份。进度条、提示条还在原地
    else whole = swap(j.html, same);
    myDoc = TRACK_DOCS && typeof j.id === 'string' && /^[A-Za-z0-9]{1,32}$/.test(j.id) ? j.id : null; // 手上换成这一份了：记下它的编号，下一次交操作时带回去（整份的、只发了那几处的都带）
    if (whole) { clearTimeout(toastT); toastT = null; bar = null; toast = null; } // 整页换：提示条跟着旧 DOM 一起没了（让它淡出的那一下也不用了）。原地换：它还在原地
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
    if (same) reapplyLocalViewports(); else clearLocalViewportsForPage(from);
    if (j.wrote === true) { swrClear(); }
    else if (SWR_CACHE && !j.drop && !j.again && typeof j.html === 'string') {
      var cacheKey = swrPendingKey || ('nav:' + String(j.path || base).split('#')[0]);
      swrActiveKey = cacheKey;
      if (!j.early) {
        swrPut(cacheKey, { ok: true, path: j.path || base, title: j.title, html: j.html, cssh: j.cssh || myCssHash || undefined, held: j.held });
        swrPendingKey = null;
      }
    } else if (!j.early) {
      swrPendingKey = null;
    }
    armClocks();
    if (EAGER) setTimeout(warmLinks, EAGER_GAP); // 不等鼠标：这一页换上来了，过一小会儿把这一页上的去处挨个要来备着（见 warmLinks）
    var catchUp = null; // 对不上骨架时先跟上（RBI_PRECHECK_AGAIN）：边缘说 again 的这一份换上了，这一串再交一回（见 next）。要的是发出去时那几个带着样子的操作——actions 是发给边缘的，不带样子（见 bare）；还排在手上最前面的就是它们
    function byMarkUnique(mark) {
      if (!mark) return null;
      var hits = [];
      var all = document.querySelectorAll('[data-xy-id]');
      for (var i = 0; i < all.length; i++) {
        if (clickOf(all[i]).mark === mark) { hits.push(all[i]); if (hits.length > 1) return null; }
      }
      return hits.length === 1 ? hits[0] : null;
    }
    function rematchClick(a) {
      var el = byPath(a.path);
      if (el && clickOf(el).mark === a.mark) return el;
      return byMarkUnique(a.mark);
    }
    if (PREAGAIN && j.again === true && same && onPage) {
      catchUp = [];
      pending.slice(0, actions.length).forEach(function (a) {
        if (a.kind === 'drag' || a.kind === 'wheel') { catchUp.push(a); return; }
        var el = a.kind === 'click' ? rematchClick(a) : null;
        if (a.kind === 'click' && !el) { lost++; return; }
        catchUp.push(a.kind === 'click' ? clickOf(el) : a);
      });
    }
    pending = onPage ? actions.slice() : [];
    if (catchUp) { pending = catchUp; front = 0; againSend = catchUp.length > 0; }
    rest.forEach(function (a) {
      if (a.kind === 'drag' || a.kind === 'wheel') { pending.push(a); return; }
      var el = a.kind === 'click' ? rematchClick(a) : null;
      if (a.kind === 'click' && !el) { lost++; return; }
      pending.push(a.kind === 'click' ? clickOf(el) : a);
    });
    if (!keep || pending.length === front) sent = version; // 没留下什么新的：不用再发一次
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
  if (WARM || ACT_WARM) {
    document.addEventListener('pointerover', onIntent, true);
    document.addEventListener('focusin', onIntent, true);
    document.addEventListener('touchstart', onIntent, true);
  }
  // 不等鼠标（rbi-prefetch-eager）：这份文档一出来就要一回；之后他还在这一页上动着的这一阵，隔一会儿巡一遍（备着的到时候补一份，见 warmLinks）
  if (WARM && EAGER) {
    ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach(function (n) { document.addEventListener(n, function () { lastInput = Date.now(); }, { capture: true, passive: true }); }); // 只记他什么时候动过，不记动了什么
    var startEager = function () { setTimeout(warmLinks, EAGER_GAP); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startEager); else startEager();
    setInterval(function () { if (Date.now() - lastInput <= EAGER_IDLE) warmLinks(); }, EAGER_AGAIN);
  }

  // ① 链接：有真实去处的站内链接 = 去那一页；没有去处的（#）是页面上另有用处的，重放这次点按

  // ①-b 通用指针拖拽与画布平移（图视图 / SVG / Canvas / 滑块 / 节点拖拽）+ 滚轮缩放：
  // 拖动过程中做本地纯 CSS 平移预览（0 源站 JS，收到真实快照后自然清除），松手后一次性交给边缘在留存 Chromium 中用 CDP 多步轨迹精准重放
  var dragState = null;
  var suppressClickUntil = 0;
  function findDragSurface(node) {
    var cur = node;
    for (var depth = 0; cur && cur !== document.body && depth < 12; depth++, cur = cur.parentElement) {
      if (cur.tagName && cur.tagName.toLowerCase() === 'svg') return cur;
      if (cur.tagName === 'CANVAS') return cur;
      if (cur.getAttribute && cur.getAttribute('draggable') === 'true') return cur;
      var cls = (cur.getAttribute && cur.getAttribute('class')) || (typeof cur.className === 'string' ? cur.className : (cur.className && typeof cur.className.baseVal === 'string' ? cur.className.baseVal : ''));
      if (/(?:react-flow|graph|canvas|viewport|cytoscape|panzoom|zoom|slider|splitter|resizer|board|draggable)/i.test(cls)) return cur;
      try {
        var cs = window.getComputedStyle(cur);
        if (cs && (cs.cursor === 'grab' || cs.cursor === 'grabbing' || cs.cursor === 'move' || cs.cursor === 'ew-resize' || cs.cursor === 'ns-resize')) return cur;
        if (LOCAL_VP && cs && (cs.overflow === 'hidden' || cs.overflow === 'clip' || cs.touchAction === 'none')) {
          if (findStructuralViewportIn(cur)) return cur;
        }
      } catch (e) {}
    }
    return null;
  }
  function findPreviewTarget(surface) {
    if (!surface) return null;
    if (surface.querySelector) {
      var vp = surface.querySelector('.react-flow__viewport, [class*="viewport"], svg > g');
      if (vp && vp.style) return vp;
    }
    return surface.style ? surface : null;
  }
  var WRITE_RE = /删除|移除|清空|停止|终止|重启|重开|提交|发送|保存|创建|新建|确认|退出|注销|登出|覆盖|重置|导入|导出|delete|remove|destroy|drop|stop|restart|submit|send|save|create|confirm|logout|sign\s*out|reset|overwrite/i;
  function isSafeEarlyControl(el) {
    if (!el || !(el instanceof HTMLElement) || el === document.body) return false;
    if (el.draggable === true || el.getAttribute('draggable') === 'true' || el.hasAttribute('data-rbi-write')) return false;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'LABEL' || tag === 'OPTION') return false;
    if (tag === 'BUTTON' && ((!el.getAttribute('type') || el.type === 'submit') && el.form)) return false;
    var role = String(el.getAttribute('role') || '').toLowerCase();
    if (role !== 'tab') return false;
    var label = String((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.textContent || '')).trim().slice(0, 80);
    if (!label) return false;
    if (WRITE_RE.test(label)) return false;
    return true;
  }
  document.addEventListener('pointerdown', function (e) {
    try { var _s = window.getSelection && window.getSelection(); selBeforeDown = _s && !_s.isCollapsed ? String(_s.toString() || '') : ''; } catch (x) { selBeforeDown = ''; }
    if (HELD || LOGIN || e.button !== 0 || e.isPrimary === false || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target;
    if (!t || !t.tagName) return;
    var tag = t.tagName.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'OPTION' || t.isContentEditable) return;
    var surface = findDragSurface(t);
  function isLocalUiTarget(el) {
    if (!LOCAL_UI || !el || !(el instanceof HTMLElement)) return false;
    var sumEl = el.tagName === 'SUMMARY' ? el : (el.closest ? el.closest('summary') : null);
    if (sumEl && sumEl.parentElement && sumEl.parentElement.tagName === 'DETAILS' && !el.closest('a[href]')) return true;
    var tabEl = (el.getAttribute && el.getAttribute('role') === 'tab') ? el : (el.closest ? el.closest('[role="tab"]') : null);
    if (tabEl && tabEl.getAttribute('aria-controls') && !tabEl.hasAttribute('data-rbi-write')) {
      var panelId = tabEl.getAttribute('aria-controls');
      var targetPanel = panelId ? document.getElementById(panelId) : null;
      var tabList = tabEl.closest && tabEl.closest('[role="tablist"]');
      if (targetPanel && targetPanel.getAttribute('role') === 'tabpanel' && tabList) {
        var tabs = tabList.querySelectorAll('[role="tab"][aria-controls]');
        if (tabs.length >= 2) {
          var ok = true;
          for (var i = 0; i < tabs.length; i++) {
            var pid = tabs[i].getAttribute('aria-controls');
            if (!pid || !document.getElementById(pid)) { ok = false; break; }
          }
          if (ok) return true;
        }
      }
    }
    var expEl = (el.hasAttribute && el.hasAttribute('aria-expanded') && el.hasAttribute('aria-controls')) ? el : (el.closest ? el.closest('[aria-expanded][aria-controls]') : null);
    if (expEl && !expEl.closest('a[href]') && !(expEl.tagName === 'BUTTON' && expEl.form) && !expEl.hasAttribute('data-rbi-write')) {
      var ctrlId = expEl.getAttribute('aria-controls');
      var ctrlTarget = ctrlId ? document.getElementById(ctrlId) : null;
      if (ctrlTarget && (ctrlTarget.hasAttribute('hidden') || ctrlTarget.hasAttribute('data-rbi-local-ctrl') || ctrlTarget.getAttribute('aria-hidden') === 'true' || ctrlTarget.getAttribute('aria-hidden') === 'false')) return true;
    }
    return false;
  }

    // Universal safe pointerdown early-fire: only on non-drag read-only nav links and nav/tab items
    if (OPTIMISTIC && !surface && !busy && !leaving) {
      var aLink = t.closest ? t.closest('a') : null;
      if (aLink) {
        var href = aLink.getAttribute('href') || '';
        var u = null;
        try { u = new URL(href, location.href); } catch (x) { u = null; }
        var here = !!u && u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && !u.hash;
        var real = !!u && u.origin === location.origin && !/^(?:#|javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href) && !here;
        var isDl = !!u && (aLink.hasAttribute('download') || /\.(?:xlsx|xls|csv|pdf|zip|docx|doc|pptx|tar|gz|tgz|7z)$/i.test(u.pathname) || /\/(?:export|download)(?:\/|$)/i.test(u.pathname));
        if (real && !isDl) {
          earlyDown = { el: aLink, at: Date.now() };
          earlyClicks++;
          markPending(aLink);
          go(u.pathname + u.search + u.hash, 'push');
          return;
        }
      } else {
        var earlyEl = idOf(t);
        while (earlyEl && !(earlyEl instanceof HTMLElement) && earlyEl !== document.body) earlyEl = earlyEl.parentElement;
        if (isSafeEarlyControl(earlyEl) && !isLocalUiTarget(earlyEl)) {
          earlyDown = { el: earlyEl, at: Date.now() };
          earlyClicks++;
          var ea = clickOf(earlyEl);
          var tabKey = 'tab:' + base + '|' + ea.path + '|' + ea.mark;
          if (swrActiveKey && swrActiveKey !== tabKey) snapshotCurrentForSwr(swrActiveKey);
          else if (!swrActiveKey) snapshotCurrentForSwr('nav:' + base.split('#')[0]);
          var tabHit = swrGet(tabKey);
          swrPendingKey = tabKey;
          if (tabHit) {
            swrHits++;
            silentReq = true;
            try { swap(tabHit.j.html, true); reapplyLocalViewports(); } catch (x) {}
            if (SWR_FRESH_MS > 0 && (Date.now() - tabHit.at) <= SWR_FRESH_MS) {
              swrFreshSkips++;
              swrActiveKey = tabKey;
              silentReq = false;
              return;
            }
            act(ea);
            return;
          }
          markPending(earlyEl);
          act(ea);
          return;
        }
      }
    }
    var localVp = findLocalViewport(surface, t);
    var anchor = idOf(t) || (surface ? idOf(surface) : null);
    if (!surface && !anchor) return;
    var vpExisting = localVp ? vpStates[localVp.key] : null;
    var vpServerRaw = localVp ? (vpExisting && typeof vpExisting.serverRaw === 'string' ? vpExisting.serverRaw : rawTransformOf(localVp.el, localVp.isSvgG)) : '';
    var vpInit = localVp ? (vpExisting ? Object.assign({}, vpExisting) : readVpTransform(localVp.el, localVp.isSvgG)) : null;
    dragState = {
      pid: e.pointerId,
      x1: e.clientX,
      y1: e.clientY,
      x2: e.clientX,
      y2: e.clientY,
      moved: false,
      surface: surface,
      localVp: localVp,
      vpServerRaw: vpServerRaw,
      vpInit: vpInit,
      vpCur: vpInit ? Object.assign({}, vpInit) : null,
      previewEl: localVp ? localVp.el : findPreviewTarget(surface),
      origTransform: null,
      anchor: anchor,
      startedAt: Date.now(),
    };
  }, true);
  document.addEventListener('pointermove', function (e) {
    if (!dragState || e.pointerId !== dragState.pid) return;
    dragState.x2 = e.clientX;
    dragState.y2 = e.clientY;
    var dx = dragState.x2 - dragState.x1;
    var dy = dragState.y2 - dragState.y1;
    var dist = Math.hypot(dx, dy);
    if (!dragState.moved) {
      if (dist < (dragState.surface ? 6 : 16)) return;
      // 非画布区域如果用户在划词复制，不劫持为拖拽
      var sel = window.getSelection ? window.getSelection() : null;
      if (!dragState.surface && sel && !sel.isCollapsed) { dragState = null; return; }
      dragState.moved = true;
      if (dragState.localVp) {
        try { if (dragState.surface && dragState.surface.setPointerCapture) dragState.surface.setPointerCapture(e.pointerId); } catch (x) {}
        if (!dragState.localVp.isSvgG) dragState.localVp.el.style.willChange = 'transform';
      } else if (dragState.previewEl) {
        dragState.origTransform = dragState.previewEl.style.transform || '';
        dragState.previewEl.style.willChange = 'transform';
      }
      if (dragState.surface && dragState.surface.style) dragState.surface.style.userSelect = 'none';
    }
    if (dragState.moved) {
      if (dragState.surface) { try { e.preventDefault(); } catch (x) {} }
      if (dragState.localVp && dragState.vpInit) {
        dragState.vpCur = { x: dragState.vpInit.x + dx, y: dragState.vpInit.y + dy, s: dragState.vpInit.s };
        writeVpTransform(dragState.localVp.el, dragState.localVp.isSvgG, dragState.vpCur);
      } else if (dragState.previewEl) {
        dragState.previewEl.style.transform = (dragState.origTransform ? dragState.origTransform + ' ' : '') + 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px)';
      }
    }
  }, { capture: true, passive: false });
  function finishDrag(e, cancelled) {
    if (!dragState || (e && e.pointerId !== dragState.pid)) return;
    var st = dragState;
    dragState = null;
    if (st.localVp) {
      try { if (st.surface && st.surface.releasePointerCapture && e) st.surface.releasePointerCapture(e.pointerId); } catch (x) {}
      if (!st.localVp.isSvgG && st.localVp.el && st.localVp.el.style) st.localVp.el.style.willChange = '';
      if (cancelled || !st.moved) {
        if (cancelled && st.vpInit) writeVpTransform(st.localVp.el, st.localVp.isSvgG, st.vpInit);
        return;
      }
      if (st.vpCur) vpStates[st.localVp.key] = { x: st.vpCur.x, y: st.vpCur.y, s: st.vpCur.s, serverRaw: st.vpServerRaw, id: st.localVp.id, path: st.localVp.path, isSvgG: st.localVp.isSvgG };
      localPans++;
      suppressClickUntil = Date.now() + 100;
      return;
    }
    if (cancelled || !st.moved) {
      if (st.previewEl && st.origTransform !== null) { st.previewEl.style.transform = st.origTransform; st.previewEl.style.willChange = ''; }
      return;
    }
    suppressClickUntil = Date.now() + 350;
    var dx = Math.round(st.x2 - st.x1);
    var dy = Math.round(st.y2 - st.y1);
    var vw = window.innerWidth || 1280;
    var vh = window.innerHeight || 800;
    var a = {
      kind: 'drag',
      dx: dx,
      dy: dy,
      rx1: Math.max(0, Math.min(1, st.x1 / vw)),
      ry1: Math.max(0, Math.min(1, st.y1 / vh)),
      rx2: Math.max(0, Math.min(1, st.x2 / vw)),
      ry2: Math.max(0, Math.min(1, st.y2 / vh)),
      steps: Math.max(8, Math.min(28, Math.ceil(Math.hypot(dx, dy) / 22))),
    };
    if (st.anchor && st.anchor.getBoundingClientRect) {
      var b = st.anchor.getBoundingClientRect();
      if (b.width > 0 && b.height > 0) {
        a.ox = Math.max(0, Math.min(1, (st.x1 - b.left) / b.width));
        a.oy = Math.max(0, Math.min(1, (st.y1 - b.top) / b.height));
      }
      var pth = pathOf(st.anchor);
      if (pth) a.path = pth;
      var xyId = st.anchor.getAttribute && st.anchor.getAttribute('data-xy-id');
      if (xyId && /^\d+$/.test(xyId)) a.id = Number(xyId);
    }
    act(a);
  }
  document.addEventListener('pointerup', function (e) { finishDrag(e, false); }, true);
  document.addEventListener('pointercancel', function (e) { finishDrag(e, true); }, true);

  // 画布滚轮缩放（仅在图视图/画布容器内或按住 Ctrl/Meta 缩放时拦截，不影响普通页面上下滚动）
  var wheelTimer = null, wheelAcc = null;
  document.addEventListener('wheel', function (e) {
    if (HELD || LOGIN) return;
    var surface = findDragSurface(e.target);
    if (!surface && !e.ctrlKey && !e.metaKey) return;
    try { e.preventDefault(); } catch (x) {}
    var localVp = findLocalViewport(surface, e.target);
    if (localVp) {
      var ex = vpStates[localVp.key];
      var cur = ex ? Object.assign({}, ex) : readVpTransform(localVp.el, localVp.isSvgG);
      var srvRaw = ex && typeof ex.serverRaw === 'string' ? ex.serverRaw : rawTransformOf(localVp.el, localVp.isSvgG);
      var factor = Math.exp(-(e.deltaY || 0) * 0.0018);
      var ns = Math.max(0.15, Math.min(4.0, cur.s * factor));
      var hb = localVp.host && localVp.host.getBoundingClientRect ? localVp.host.getBoundingClientRect() : { left: 0, top: 0 };
      var mx = e.clientX - hb.left, my = e.clientY - hb.top;
      var ratio = ns / cur.s;
      var nextSt = { x: mx - (mx - cur.x) * ratio, y: my - (my - cur.y) * ratio, s: ns, serverRaw: srvRaw, id: localVp.id, path: localVp.path, isSvgG: localVp.isSvgG };
      vpStates[localVp.key] = nextSt;
      writeVpTransform(localVp.el, localVp.isSvgG, nextSt);
      localZooms++;
      return;
    }
    var anchor = idOf(e.target) || (surface ? idOf(surface) : null);
    var vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    if (!wheelAcc) {
      wheelAcc = { kind: 'wheel', dx: 0, dy: 0, rx: Math.max(0, Math.min(1, e.clientX / vw)), ry: Math.max(0, Math.min(1, e.clientY / vh)) };
      if (anchor && anchor.getBoundingClientRect) {
        var b = anchor.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) {
          wheelAcc.ox = Math.max(0, Math.min(1, (e.clientX - b.left) / b.width));
          wheelAcc.oy = Math.max(0, Math.min(1, (e.clientY - b.top) / b.height));
        }
        var pth = pathOf(anchor);
        if (pth) wheelAcc.path = pth;
        var xyId = anchor.getAttribute && anchor.getAttribute('data-xy-id');
        if (xyId && /^\d+$/.test(xyId)) wheelAcc.id = Number(xyId);
      }
    }
    wheelAcc.dx += e.deltaX || 0;
    wheelAcc.dy += e.deltaY || 0;
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(function () {
      var w = wheelAcc; wheelAcc = null;
      if (w && (Math.abs(w.dx) >= 1 || Math.abs(w.dy) >= 1)) act(w);
    }, 120);
  }, { capture: true, passive: false });

  document.addEventListener('click', function (e) {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
    if (earlyDown && Date.now() - earlyDown.at < 800 && e.target && (e.target === earlyDown.el || (earlyDown.el.contains && earlyDown.el.contains(e.target)))) {
      earlyDown = null; e.preventDefault(); e.stopPropagation(); return;
    }
    earlyDown = null;
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target;
    var a = t && t.closest ? t.closest('a') : null;
    if (a) {
      var href = a.getAttribute('href') || '';
      var u = null;
      try { u = new URL(href, location.href); } catch (x) { u = null; }
      var here = !!u && u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && !u.hash; // 去处就是手上这一页
      var real = !!u && u.origin === location.origin && !/^(?:#|javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href) && !here;
      if (real) {
        e.preventDefault();
        var isDl = a.hasAttribute('download') || /\.(?:xlsx|xls|csv|pdf|zip|docx|doc|pptx|tar|gz|tgz|7z)$/i.test(u.pathname) || /\/(?:export|download)(?:\/|$)/i.test(u.pathname);
        if (isDl) { location.href = '/rbi/download?path=' + encodeURIComponent(u.pathname + u.search); return; }
        markPending(a); go(u.pathname + u.search + u.hash, 'push'); return;
      }
      if (/^(?:javascript:|mailto:|tel:|about:|data:|blob:)/i.test(href)) { e.preventDefault(); return; } // 这些一律不当去处
      e.preventDefault();
      if (here) return; // 点的是“当前这一页”的链接：不用做什么（以前当一次点按重放，白等一回）
      if (!HELD && idOf(a)) { markPending(a); act(clickOf(a)); }
      return;
    }
    if (HELD) return;
    // 本次手势刚划词选中文本时不触发误点击加载（不影响早先残留选区后正常点按钮）
    var sel = window.getSelection ? window.getSelection() : null;
    var selNow = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : '';
    if (selNow && selNow !== selBeforeDown.trim() && !(t && t.closest && t.closest('button,a,[role="button"],[role="tab"],[role="menuitem"]'))) { ignoredClicks++; return; }
    var el = null;
    if (CLICK_FILTER) {
      // 通用可交互元素解析：优先匹配服务端探针 data-xy-clk / 原生语义 / role / tabindex / cursor:pointer / 图谱节点
      var cur = t;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.nodeType === 1) {
          var tg0 = String(cur.tagName || '').toUpperCase();
          var role0 = String((cur.getAttribute && cur.getAttribute('role')) || '').toLowerCase();
          var cls0 = typeof cur.className === 'string' ? cur.className : '';
          var isClk = (cur.getAttribute && cur.getAttribute('data-xy-clk') === '1')
            || tg0 === 'BUTTON' || tg0 === 'A' || tg0 === 'SUMMARY' || tg0 === 'OPTION' || tg0 === 'SELECT' || tg0 === 'INPUT' || tg0 === 'TEXTAREA' || tg0 === 'LABEL'
            || /^(?:button|tab|menuitem|menuitemcheckbox|menuitemradio|link|option|treeitem|checkbox|switch|radio|combobox|listbox|slider|spinbutton|row|gridcell)$/.test(role0)
            || (cur.hasAttribute && cur.hasAttribute('tabindex'))
            || /react-flow__node/.test(cls0);
          if (!isClk && cur instanceof HTMLElement) {
            try { var cs0 = window.getComputedStyle(cur); if (cs0 && cs0.cursor === 'pointer') isClk = true; } catch (x) {}
          }
          if (isClk) {
            // 跳过空画布底板（react-flow__pane）及整屏布局委托容器，避免点空白处触发加载
            if (/react-flow__pane/.test(cls0) && cur.getAttribute('data-xy-clk') !== '1') { cur = cur.parentElement; continue; }
            if ((tg0 === 'DIV' || tg0 === 'SECTION' || tg0 === 'MAIN') && !role0 && cur.getBoundingClientRect && cur.querySelectorAll) {
              var rb0 = cur.getBoundingClientRect();
              if (rb0.width > (window.innerWidth || 1280) * 0.75 && rb0.height > (window.innerHeight || 800) * 0.65 && cur.querySelectorAll('button,a,input').length >= 2) {
                cur = cur.parentElement; continue;
              }
            }
            el = idOf(cur);
            break;
          }
        }
        cur = cur.parentElement;
      }
      if (!el) { ignoredClicks++; return; }
    } else {
      el = idOf(t);
    }
    if (!el) return;
    while (el && !(el instanceof HTMLElement) && el !== document.body) el = el.parentElement;
    if (!el || el === document.body) return;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'LABEL' || tag === 'OPTION') return; // 输入控件：点按只聚焦，内容另走输入、选择、提交
    if (tag === 'BUTTON' && (!el.getAttribute('type') || el.type === 'submit') && el.form) return; // 提交按钮：等表单的提交事件
    // W3C Standard Zero-Chromium Local Pure-UI Offload (v0.98.0): 0ms, 0 requests, 0 Collector slots!
    if (LOCAL_UI) {
      var sumEl = el.tagName === 'SUMMARY' ? el : (el.closest ? el.closest('summary') : null);
      if (sumEl && sumEl.parentElement && sumEl.parentElement.tagName === 'DETAILS' && !el.closest('a[href]')) {
        e.preventDefault();
        sumEl.parentElement.open = !sumEl.parentElement.open;
        localUiHits++;
        return;
      }
      var tabEl = (el.getAttribute && el.getAttribute('role') === 'tab') ? el : (el.closest ? el.closest('[role="tab"]') : null);
      if (tabEl && tabEl.getAttribute('aria-controls') && !tabEl.hasAttribute('data-rbi-write')) {
        var panelId = tabEl.getAttribute('aria-controls');
        var targetPanel = panelId ? document.getElementById(panelId) : null;
        if (targetPanel && targetPanel.getAttribute('role') === 'tabpanel') {
          var tabList = tabEl.closest('[role="tablist"]');
          if (tabList) {
            var tabs = tabList.querySelectorAll('[role="tab"][aria-controls]');
            var allPreRendered = tabs.length >= 2;
            for (var ti = 0; ti < tabs.length; ti++) {
              var pid = tabs[ti].getAttribute('aria-controls');
              if (!pid || !document.getElementById(pid)) { allPreRendered = false; break; }
            }
            if (allPreRendered) {
              for (var tj = 0; tj < tabs.length; tj++) {
                var isCur = tabs[tj] === tabEl;
                tabs[tj].setAttribute('aria-selected', isCur ? 'true' : 'false');
                var pNode = document.getElementById(tabs[tj].getAttribute('aria-controls'));
                if (pNode) {
                  if (isCur) { pNode.removeAttribute('hidden'); if (pNode.style.display === 'none') pNode.style.display = ''; }
                  else { pNode.setAttribute('hidden', ''); }
                }
              }
              localUiHits++;
              return;
            }
          }
        }
      }
      var expEl = (el.hasAttribute && el.hasAttribute('aria-expanded') && el.hasAttribute('aria-controls')) ? el : (el.closest ? el.closest('[aria-expanded][aria-controls]') : null);
      if (expEl && !expEl.closest('a[href]') && !(expEl.tagName === 'BUTTON' && expEl.form) && !expEl.hasAttribute('data-rbi-write')) {
        var ctrlId = expEl.getAttribute('aria-controls');
        var ctrlTarget = ctrlId ? document.getElementById(ctrlId) : null;
        if (ctrlTarget && (ctrlTarget.hasAttribute('hidden') || ctrlTarget.hasAttribute('data-rbi-local-ctrl') || ctrlTarget.getAttribute('aria-hidden') === 'true' || ctrlTarget.getAttribute('aria-hidden') === 'false')) {
          var nowOpen = expEl.getAttribute('aria-expanded') === 'true';
          var nextOpen = !nowOpen;
          expEl.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
          ctrlTarget.setAttribute('data-rbi-local-ctrl', '1');
          if (ctrlTarget.hasAttribute('hidden') || !nextOpen) {
            if (nextOpen) ctrlTarget.removeAttribute('hidden');
            else ctrlTarget.setAttribute('hidden', '');
          }
          if (ctrlTarget.getAttribute('aria-hidden')) ctrlTarget.setAttribute('aria-hidden', nextOpen ? 'false' : 'true');
          localUiHits++;
          return;
        }
      }
    }
    var clkAct = clickOf(el);
    if (SWR_CACHE && isSafeEarlyControl(el)) {
      var cKey = 'tab:' + base + '|' + clkAct.path + '|' + clkAct.mark;
      if (swrActiveKey && swrActiveKey !== cKey) snapshotCurrentForSwr(swrActiveKey);
      else if (!swrActiveKey) snapshotCurrentForSwr('nav:' + base.split('#')[0]);
      var cHit = swrGet(cKey);
      swrPendingKey = cKey;
      if (cHit) {
        swrHits++;
        silentReq = true;
        try { swap(cHit.j.html, true); reapplyLocalViewports(); } catch (x) {}
        if (SWR_FRESH_MS > 0 && (Date.now() - cHit.at) <= SWR_FRESH_MS) {
          swrFreshSkips++;
          swrActiveKey = cKey;
          swrPendingKey = null;
          silentReq = false;
          return;
        }
        act(clkAct);
        return;
      }
    }
    markPending(el); act(clkAct);
  }, true);

  // ② 输入：先留在访客自己的页面上；停顿一会儿，或者点按、提交、选择时，才连同其它操作一起交出去
  //   停多久：边缘在文档里写了 rbi-type-pause 就是它；没写是 0.7 秒，和以前一样。写了的时候（TYPE_SAFE）输入法还在组字的那一会儿不计时——组到一半时框里的字不是他要交的，
  //   交出去源站照着它筛、回来再把框里的字换掉，他正在组的字就乱了。组完（compositionend）再开始计时。Chrome 里组字时每一下 input 都带 isComposing、最后那一下排在 compositionend 前面，
  //   别的浏览器排在后面：两头都接，以晚的那一下为准
  var typeGo = function (t) { if (HELD || LOGIN || !t.isConnected) return; collectInputs(); flush(); };
  var armType = function (t) { // 输入停下来，过一会儿交给边缘
    clearTimeout(typeTimer);
    if (STREAM && !busy && !leaving && Date.now() - lastTypeSend >= TYPE_GAP) { // 输字不等：这一串的头一下就交，不等停顿。离上一次“马上交”不够久的照旧等停顿
      lastTypeSend = Date.now();
      typeTimer = setTimeout(function () { typeGo(t); }, 20); // 隔一小会儿：同一瞬间连着来的几下（粘贴、输入法整串上屏）算一下
      return;
    }
    typeTimer = setTimeout(function () { // “边输边筛”的框：停顿一会儿交给边缘，才有反应
      typeGo(t);
    }, TYPE_PAUSE);
  };
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!isText(t)) return;
    t.setAttribute('data-rbi-dirty', '1');
    armForm(t);
    clearTimeout(typeTimer);
    if (TYPE_SAFE && e.isComposing === true) return; // 输入法还在组字：先不计时
    armType(t);
  }, true);
  if (TYPE_SAFE) document.addEventListener('compositionend', function (e) {
    var t = e.target;
    if (!isText(t)) return;
    t.setAttribute('data-rbi-dirty', '1');
    armForm(t);
    armType(t); // 组完了：框里的字定了，从这一刻起计时
  }, true);
  document.addEventListener('change', function (e) {
    var ft = e.target;
    if (!HELD && !LOGIN && ft && ft.tagName === 'INPUT' && String(ft.type || '').toLowerCase() === 'file' && ft.files && ft.files.length > 0) {
      var file = ft.files[0];
      if (file.size > 10 * 1024 * 1024) { note('文件超过 10MB 限制'); return; }
      var reader = new FileReader();
      reader.onload = function () {
        var res = String(reader.result || '');
        var idx = res.indexOf(',');
        var b64 = idx >= 0 ? res.slice(idx + 1) : '';
        if (!b64) return;
        call('/rbi/upload', { name: file.name || 'upload.bin', mime: file.type || 'application/octet-stream', b64: b64 }).then(function (o) {
          if (o && o.j && o.j.ok && o.j.uploadId) {
            var actObj = { kind: 'upload', uploadId: o.j.uploadId, path: pathOf(ft) };
            var xyId = ft.getAttribute('data-xy-id');
            if (xyId && /^\d+$/.test(xyId)) actObj.id = Number(xyId);
            act(actObj);
          } else note('文件上传失败');
        }).catch(function () { note('文件上传失败'); });
      };
      reader.readAsDataURL(file);
      return;
    }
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
  if (EARLYDOC) follow(EARLYDOC[1], []); // 整页打开拿到的就是打开一页先发的那一帧：拿着票去要停稳的那一张（见 follow）
  else if (REALDOC) refresh(base.split('#')[0], { at: Date.now(), j: { real: true, h: REALDOC[1] } }); // 整页打开拿到的就是边缘先替他收着备用的那一页：和点链接换上来的一样，隔一小会儿、还停在这一页、什么都没做，悄悄再要一份
  else if (PREPARE_ON) prepare(base.split('#')[0]); // 整页打开拿到的是照样子填的：隔一小会儿叫边缘替他先备一页真页留着（见 prepare）
})();
