'use strict';
// 验收用的整套环境（都在本机回环上，测完即拆）：合成源站（support/origin.js）+ 引擎 + 边缘进程。
// 合成源站照站点配置的约定来：登录接口、登录结果里的 token / username / display_name / role、本地存储里的键名（support/site.js）。
// 页面是一张单页应用：外壳很短，脚本、样式文件名带版本号；数据都来自接口答复。
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const puppeteer = require('puppeteer').default;
const { createEngine } = require('../../lib/engine');
const { createCollectorService } = require('../../service/collector');
const EDGE_DIR = path.join(__dirname, '..', '..', 'edge');
const SITE_FILE = path.join(__dirname, 'site.js');
const SITE_NOROLE_FILE = path.join(__dirname, 'site-norole.js'); // 第二种站点配置：登录结果里不告诉边缘角色（o.site = 'norole'）
const SECRET = 'test-secret-0123456789abcdef-only-for-tests';
const { startPlain } = require('./plain'); // 第二个合成源站：普通拼好页面的站（o.plain），给“只给回源地址就能起”的用例当源站
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'); // 一个像素
const SPRITE = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="i" viewBox="0 0 8 8"><rect width="8" height="8" fill="rgb(18,52,86)"></rect></symbol></svg>'; // 图标文件：里面一个编号为 i 的方块

const deal = (id, name, status) => ({ id, name, status }); // /deals 的一行：状态 on / off / hold，页面上照状态写 Running / Stopped / On hold
const USERS = {
  admin1: { pw: 'u1', role: 'admin', display: 'Alice Admin', base: 100, projects: ['Alpha', 'Aurora', 'Atlas', 'Amber'], zone: 'Asia/Shanghai', balance: 1234567.5, deals: [deal(1, 'Alpha', 'on'), deal(2, 'Beta', 'off'), deal(3, 'Gamma', 'on'), deal(4, 'Delta', 'off')] },
  admin2: { pw: 'u2', role: 'admin', display: 'Bob Admin', base: 200, projects: ['Bravo', 'Banner', 'Birch', 'Beech'], zone: 'America/New_York', balance: 42, deals: [deal(11, 'Bravo', 'on'), deal(12, 'Banner', 'off'), deal(13, 'Birch', 'on'), deal(14, 'Beech', 'off')] },
  admin3: { pw: 'u3', role: 'admin', display: 'Carol Admin', base: 300, projects: ['Charlie', 'Charm', 'Chinook', 'Cedar'], zone: 'Asia/Tokyo', balance: 987654.25, deals: [deal(31, 'Charlie', 'off'), deal(32, 'Charm', 'on'), deal(33, 'Chinook', 'hold')] },
  viewer1: { pw: 'v1', role: 'viewer', display: 'Vera Viewer', base: 400, projects: ['Victor', 'Violet', 'Valley'], zone: 'Europe/Berlin', balance: 7.5, deals: [deal(41, 'Victor', 'on'), deal(42, 'Violet', 'off')] },
  viewer2: { pw: 'v2', role: 'viewer', display: 'Wendy Viewer', base: 500, projects: ['Willow', 'Winter', 'West'], zone: 'Asia/Kolkata', balance: 1234, deals: [deal(51, 'Willow', 'off'), deal(52, 'Winter', 'on')] },
};
const projectsOf = (u, offset, limit) => {
  const all = u.projects.map((name, i) => ({ id: 'proj_' + (u.base + i), name, status: 'active', owner: u.display, desc: 'Description of ' + name, next: 'proj_' + (u.base + ((i + 1) % u.projects.length)) }));
  return { items: all.slice(offset, offset + limit), total: all.length };
};
// 页面脚本：导航（管理员多一项）、各页的内容。“Load more” 再取两行；带 ?n=1 时还取通知数；
// 每次打开把本地存储里上一次留的记号显示出来（新上下文里应该是 none）；源站说有新功能时页面末尾多一条横幅；
// 外壳上标了 data-undrawn 的那一次打开，主区域没画出来就停了（数据还没回来就拍了：给“一边没画完”的用例用）；
// /dirty 页（源站开着 st.dirty 时）带着一整块不该发给访客的东西：脚本标签、事件属性、javascript: 链接、外站图片和框、外站样式地址；
// /status 页：发一个数据请求，把它在页面那边看到的状态码写出来（宿主一直不答是 504、出错是 502、不转是 403）；
// go = 导航上多一个不是链接的按钮：点了只去管理页那一页（地址变了、内容换了、骨架跟直接打开管理页一样；给“这个操作只是去了另一页”的测试用）；
// icon = 项目页上“Load more”旁边多一个按钮，按钮里是一个内嵌图标：点了也是再取两行，并把点按落在哪个元素上记在根元素的属性里
//      （给“点在内嵌图形上”的测试用：图形元素在后面那一页上没有 click()，固定脚本交回去的应当是外面那个按钮）；
// form = 项目页上多一个表单（一个输入框、一个提交按钮）：提交了按输入框里的字筛行（给“手上在忙的时候提交”的测试用）；
// fewer = 项目页上再多一个按钮：点了把最前面的两行删掉（给“原地换”的用例：行少了、后面的往前挪）；
// chain = 项目页上再多一个按钮：点了先问一个接口，答复回来才画出第二个按钮（给“一串操作连着重放，第二下得等第一下带出来的请求”的用例）；
// bodyAttrs = 页面的 body 自己带一个 class 和一句样式（给“原地换不动 body 自己的属性”的用例）；
// st.slow = { 接口地址: 毫秒 }：这些接口答复前先等这么久（让一次收页足够慢，测得了“手上在忙的时候又点了别的”）
// st.teardown = 项目页的筛选框一有输入，先把主区域整个拆了（元素掉到原来的两三成）、隔这么多毫秒才重新问数据画回来（给“先发一帧不先发拆旧的那一下”的用例；0 = 不拆）
// st.late：项目页上多一个按钮：点了先画出一个空块，量过它的尺寸、走过两帧动画以后，里面的格子才画上（给“留着的页解冻以后还要照常画”的用例；缺省没有）
// st.stages：项目页上多一个按钮：点了马上是第一段，0.18 秒后第二段，0.42 秒后第三段才画上（给“先发一帧以后接着发”的用例；缺省没有）
// st.wide：项目页上多一个按钮和 600 个小格（span.cell，里面都是 0），后面跟着一大块不动的字：点了先多出一行说明，0.3 秒后每格里的字都换成 11（600 处小改动，每处都很小；那一大块不动的字是让页面够大、只发那几处才划算得起；给“只发变了的那一块、一份里最多几处”的用例；缺省没有）
// st.wake：项目页上多一行 #wake：页面自己记 visibilitychange、focus 各来过几回（data-vis、data-focus），重新被看见时记一笔 data-ask（给“藏起来、重新被看见不让页面知道”的用例；缺省没有）
// st.poll：项目页隔这么多毫秒问一回 /api/meta（它本来就问的）；边缘不转的那一回它在正文末尾添一行 p.refused（给“接着用留着的页时先记到新任务名下、再解冻”的用例用；缺省不问）
// st.flick：留着的页重新被看见时（解冻以后）页面在正文末尾添一行 p.loading，过这么多毫秒拿掉（st.flickStay：不拿掉）——给“对骨架那一步只要骨架、不等静止”的用例用；缺省不添
// st.navMore：导航上人人都多一项 /reports（站点改了导航：给“用导航当角色”的用例看指纹跟着变）；st.landingPlain：项目页上管理员的导航里没有管理那一项，别的页上才有
//      （两个角色落地页的导航一样、别的页才不一样；配着 st.dealsLink：导航上人人都有一项通到 Deals 页，那一页才走得进去）
// st.itemIdsByUser = { 账号: { shown: [编号…] } }：/api/meta 的答复里多带这个人手里的几样东西的编号（item_ids）——
//      每页下面给每个编号一个按钮，点了问 /api/items/<编号>（编号是从答复里交给他的）。st.itemIdsStatic = [编号…]：这一份写在外壳脚本里，人人都有，每个编号一个链接和一个按钮
//      （编号是从页面上的链接交给他的）。列出东西的时候另外总带着两个固定的按钮（offer-x、offer-y：编号写在外壳脚本里，不从任何答复里来），给“没交给他的”用。
//      都给“编号不用人写”的用例用；缺省没有
// /graphics 页：一张图片、一个图标文件里的图标、一个字体文件，和一个名字像图片、源站给的却是页面的文件（给“资源只给引用过的站内文件”的用例）
// /wallet 页：问一个接口，把余额照页面自己的写法写出来（千分位、两位小数）——答复里没有页面上这个字（给“页面自己写出来的字”的用例）
const DIRTY_HTML = '<div class="dirty"><script>window.__dirtyScript = 1;</script><a href="https://elsewhere.example/x" onclick="window.__dirtyClick = 1">off-site</a><img src="https://elsewhere.example/p.png" onerror="window.__dirtyErr = 1"><iframe src="https://elsewhere.example/frame"></iframe><object data="https://elsewhere.example/o"></object><embed src="https://elsewhere.example/e"><img srcset="https://elsewhere.example/a.png 1x"><style>.dirty{background:url(https://elsewhere.example/bg.png)} .dirty em{color:blue}</style><p onclick="window.__dirtyP = 1">text <em>here</em></p><a href="/projects">in site</a><form action="https://elsewhere.example/f"></form><svg><a xlink:href="javascript:window.__dirtySvg = 1"><circle r="3"></circle></a></svg></div>';
const offersHtml = (ids) => '<div class="offers">' + ids.map((x, i) => '<a href="/items/' + x + '">open</a> <button id="offer-' + i + '" class="btn offer" type="button" data-id="' + x + '">Load</button>').join(' ') + ' ' + '<button id="offer-x" class="btn offer" type="button" data-id="n0t-m1ne-00">Load</button> <button id="offer-y" class="btn offer" type="button" data-id="q7Lm2Xy9">Load</button>' + '</div>'; // 写在外壳脚本里的那一份（st.itemIdsStatic）；另带两个固定编号的按钮
function appJs(dirty, go, icon, form, fewer, chain, navMore, landingPlain, dealsLink, later, clockMs, offers, teardown, late, stages, wide, wake, poll, flick, flickStay) {
  const wideHtml = wide ? '<button id="wide" class="btn" type="button">Wide</button><div id="grid" class="grid">' + '<span class="cell">0</span>'.repeat(600) + '</div><div id="pad" class="pad">' + ('<i>' + 'q'.repeat(120) + '</i>').repeat(600) + '</div>' : ''; // 600 个小格和一大块不动的字（st.wide）
  const wakeTag = wake ? '<p id="wake" class="note" data-vis="0" data-focus="0"></p>' : ''; // 页面自己记的那一行：被藏起来、又被看见几回（st.wake）
  return `(function () {
  'use strict';
  var root = document.getElementById('root');
  if (!root) return;
  var tok = localStorage.getItem('acme-token') || '';
  var role = localStorage.getItem('acme-role') || '';
  var seen = localStorage.getItem('seen-marker');
  localStorage.setItem('seen-marker', String(Date.now()));
  var api = function (p) { return fetch(p, { headers: { authorization: 'Bearer ' + tok } }).then(function (r) { return r.json(); }); };
  var esc = function (s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  var page = location.pathname, query = location.search, banner = '', extra = '';
  banner = ${JSON.stringify(offers || '')} + banner;
  root.innerHTML = '<nav class="nav"><a href="/projects">Projects</a>' + (role === 'admin' && !(${landingPlain ? 'true' : 'false'} && page === '/projects') ? '<a href="/admin">Admin</a>' : '') + ${navMore ? "'<a href=\"/reports\">Reports</a>'" : "''"} + ${dealsLink ? "'<a href=\"/deals\">Deals</a>'" : "''"} + ${go ? "'<button id=\"toadmin\" class=\"btn\" type=\"button\">Admin page</button>'" : "''"} + '<span class="who"></span><i class="seen" data-seen="' + (seen ? 'old' : 'none') + '"></i><small class="clock"></small><small class="sclock"></small></nav><main><div class="content"></div></main>';
  root.addEventListener('click', function (e) { var t = e.target, b = t && t.closest ? t.closest('button.offer') : null; if (!b) return; var one = function (h) { extra = h; render(); }; fetch('/api/items/' + b.getAttribute('data-id'), { headers: { authorization: 'Bearer ' + tok } }).then(function (r) { if (r.status !== 200) throw new Error('status ' + r.status); return r.json(); }).then(function (it) { one('<h1 class="item">' + esc(it.name) + '</h1>'); }, function () { one('<p class="err">failed</p>'); }); }); // “打开一样东西”的按钮：问 /api/items/<编号>（编号的写法随站点）。边缘不转这个请求时页面进了失败的状态
  var showAdmin = function () { page = '/admin'; return api('/api/admin/stats').then(function (s) { extra = '<h1>Admin</h1><ul class="stats"><li>Users: ' + s.users + '</li><li>Mode: ' + s.mode + '</li></ul>'; render(); }); };
  var goBtn = root.querySelector('#toadmin'); if (goBtn) goBtn.onclick = function () { history.pushState({}, '', '/admin'); showAdmin().catch(function () {}); }; // 不是链接的按钮：只去另一页
  var clock = root.querySelector('.clock'), pad = function (n) { return (n < 10 ? '0' : '') + n; }; // 侧栏里的实时时钟：每秒变
  var money = function (n) { return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }; // 金额照页面自己的写法：千分位、两位小数
  var drawClock = function () { var d = new Date(); clock.textContent = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
  drawClock(); setInterval(drawClock, ${clockMs || 1000}); // clockMs：侧栏时钟多久走一格（缺省 1000）；调快是给“停稳的和先发的只差时钟那一格”的用例用
  var sclock = root.querySelector('.sclock');
  var inZone = function (ms, z) { var o = {}; new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).forEach(function (p) { o[p.type] = p.value; }); return o.year + '-' + o.month + '-' + o.day + ' ' + o.hour + ':' + o.minute + ':' + o.second; }; // 某一刻在那个时区的墙上时间
  var content = root.querySelector('.content'), who = root.querySelector('.who');
  var wake = { vis: 0, focus: 0, asked: false }; // 页面自己记的（st.wake）：visibilitychange、focus 各来过几回，重新被看见时问没问过自己的地址
  var render = function () {
    content.innerHTML = extra + banner;
    var wk = content.querySelector('#wake'); if (wk) { wk.setAttribute('data-vis', String(wake.vis)); wk.setAttribute('data-focus', String(wake.focus)); if (wake.asked) wk.setAttribute('data-ask', '1'); }
  };
  if (${wake ? 'true' : 'false'} && !window.__siteWakeBound) { // 不少页面是这样的：以为自己被藏起来过、又被看见，就去问一回数据（这里只记一笔）
    window.__siteWakeBound = true;
    document.addEventListener('visibilitychange', function () { wake.vis++; if (document.visibilityState === 'visible') wake.asked = true; render(); });
    window.addEventListener('focus', function () { wake.focus++; render(); });
  }
  if (${poll ? 'true' : 'false'} && !window.__sitePollBound) { // 不少页面是这样的：隔一会儿问一回数据（这里问 /api/meta，这一页本来就问的；st.poll：隔多少毫秒问一回）。边缘不转的那一回它在正文末尾添一行
    window.__sitePollBound = true;
    setInterval(function () { api('/api/meta').then(function () { root.setAttribute('data-polls', String(Number(root.getAttribute('data-polls') || 0) + 1)); }, function () { var p = document.createElement('p'); p.className = 'refused'; content.appendChild(p); }); }, ${poll});
  }
  if (${flick ? 'true' : 'false'} && !window.__siteFlickBound) { // 不少页面是这样的：重新被看见就当是隔了很久，先在正文末尾添一行“正在取”，过一会儿再拿掉（这里只添那一行，st.flick 毫秒以后拿掉；st.flickStay 不拿掉）。
    window.__siteFlickBound = true; // 留着的页一解冻、重新被看见，样子就变一下再变回去：点之前对骨架的第一拍拍在半截上
    document.addEventListener('visibilitychange', function () { if (document.visibilityState !== 'visible') return; var p = document.createElement('p'); p.className = 'loading'; content.appendChild(p); if (${flickStay ? 'false' : 'true'}) setTimeout(function () { p.remove(); }, ${flick}); });
  }
  if (page === '/status') return fetch('/api/anything', { headers: { authorization: 'Bearer ' + tok } }).then(function (r) { extra = '<p class="code">status ' + r.status + '</p>'; render(); }, function () { extra = '<p class="code">no answer</p>'; render(); }); // 这一页只发一个数据请求，把它在页面那边看到的状态码写出来（宿主一直不答是 504、出错是 502、不转是 403）
  if (page === '/poster') return api('/api/notifications/count').then(function () { return fetch('/api/thing', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: '{}' }).then(function (r) { extra = '<p class="code">post ' + r.status + '</p>'; render(); }, function () { extra = '<p class="code">post failed</p>'; render(); }); }); // 这一页一打开先问一个平常的读接口、再往源站写一下（POST /api/thing）：侦察模式记不记写接口，见“侦察只记读接口”的用例
  var row = function (it) { return '<tr><td>' + esc(it.name) + '</td><td>' + esc(it.status) + '</td><td><a href="/projects/' + it.id + '">Open</a></td><td class="own">Owner: ' + esc(it.owner) + '</td></tr>'; };
  var list = function (offset, limit, first) {
    return api('/api/projects?offset=' + offset + '&limit=' + limit).then(function (r) {
      if (first) extra = '<h1>Projects</h1><input id="q" class="search" placeholder="Filter"><table class="tbl"><thead><tr><th>Name</th><th>Status</th><th></th><th></th></tr></thead><tbody class="rows"></tbody></table>' + ${form ? "'<form id=\"sf\" class=\"sform\"><input id=\"sq\" class=\"search\" placeholder=\"Search by form\"><button id=\"sgo\" class=\"btn\" type=\"submit\">Search</button></form>'" : "''"} + '<button id="more" class="btn" type="button">Load more</button>' + ${icon ? "'<button id=\"moreicon\" class=\"btn\" type=\"button\"><svg width=\"12\" height=\"12\" viewBox=\"0 0 10 10\"><circle cx=\"5\" cy=\"5\" r=\"4\"></circle></svg></button>'" : "''"} + ${fewer ? "'<button id=\"fewer\" class=\"btn\" type=\"button\">Fewer</button>'" : "''"} + ${late ? "'<button id=\"late\" class=\"btn\" type=\"button\">Draw late</button>'" : "''"} + ${stages ? "'<button id=\"stages\" class=\"btn\" type=\"button\">Stages</button>'" : "''"} + ${JSON.stringify(wideHtml)} + ${JSON.stringify(wakeTag)} + ${chain ? "'<button id=\"step1\" class=\"btn\" type=\"button\">Step</button>'" : "''"} + (/[?&]n=1/.test(query) ? '<span class="count"></span>' : '');
      var html = '';
      for (var i = 0; i < r.items.length; i++) html += row(r.items[i]);
      var rows = function (h) { return h.replace('<tbody class="rows"></tbody>', '<tbody class="rows">' + html + '</tbody>'); };
      if (first) {
        extra = rows(extra); render();
        content.querySelector('#more').onclick = function () { list(3, 2, false); };
        var sf = content.querySelector('#sf'); if (sf) sf.onsubmit = function (e) { e.preventDefault(); var v = String(this.querySelector('#sq').value || '').toLowerCase(), trs = content.querySelectorAll('.rows tr'); for (var i = 0; i < trs.length; i++) trs[i].hidden = trs[i].cells[0].textContent.toLowerCase().indexOf(v) < 0; }; // 表单：提交了按输入框里的字筛行
        var mi = content.querySelector('#moreicon'); if (mi) mi.onclick = function (e) { root.setAttribute('data-icon-target', String(e.target && e.target.tagName)); list(3, 2, false); }; // 记下点按落在哪个元素上
        var fw = content.querySelector('#fewer'); if (fw) fw.onclick = function () { var tb = content.querySelector('.rows'); for (var k = 0; k < 2 && tb.rows.length; k++) tb.deleteRow(0); }; // 删掉最前面的两行
        var lt = content.querySelector('#late'); if (lt) lt.onclick = function () { extra = '<div id="grown" class="grown" style="width:120px;height:24px"></div>'; render(); var g = content.querySelector('#grown'); var draw = function () { requestAnimationFrame(function () { requestAnimationFrame(function () { var h = ''; for (var i = 0; i < 12; i++) h += '<span class="cell"></span>'; g.innerHTML = h; }); }); }; requestAnimationFrame(draw); if (typeof ResizeObserver === 'function') { new ResizeObserver(function () { draw(); }).observe(g); } }; // 画得晚的东西：点了先画出一个空块，走过两帧动画、量过它的尺寸（尺寸观察器），里面的格子才画上。浏览器把这一页当成看不见的时候这两样都不跑，格子就一直画不上
        var sg = content.querySelector('#stages'); if (sg) sg.onclick = function () { var put = function (n) { extra = '<p class="stage" data-stage="' + n + '">' + Array(n * 20 + 1).join('<b>x</b>') + '</p>'; render(); }; put(1); setTimeout(function () { put(2); }, 180); setTimeout(function () { put(3); }, 420); }; // 分几段画出来的东西：点了马上是第一段，0.18 秒后第二段，0.42 秒后第三段才画上（三段之间的停顿都比静止窗口短：停稳的那一张是第三段；给“先发一帧以后接着发”的用例）
        var wb = content.querySelector('#wide'); if (wb) wb.onclick = function () { var g = content.querySelector('#grid'), note = document.createElement('p'); note.id = 'widenote'; note.className = 'note'; note.textContent = 'wide'; g.parentNode.insertBefore(note, g); setTimeout(function () { var cs = g.querySelectorAll('.cell'); for (var i = 0; i < cs.length; i++) cs[i].textContent = '11'; }, 300); }; // 点了马上多出一行说明，0.3 秒后 600 个小格里的字都换了（st.wide）：每一格是一处小改动
         var s1 = content.querySelector('#step1'); if (s1) s1.onclick = function () { var stepTwo = function () { var b = document.createElement('button'); b.id = 'step2'; b.className = 'btn'; b.type = 'button'; b.textContent = 'Step two'; b.onclick = function () { root.setAttribute('data-done', '1'); }; content.appendChild(b); }; if (${later}) { root.setAttribute('data-step', '1'); setTimeout(function () { api('/api/chain').then(stepTwo); }, ${later}); return; } api('/api/chain').then(stepTwo); }; // 点了第一步：它问的数据回来了，第二步的按钮才画出来（一串操作连着重放时，第二下得等它）。later（毫秒）：点了先在根上记一笔（页面马上变了一回），过这么久才去问数据
        content.querySelector('#q').oninput = function () { var v = String(this.value || '').toLowerCase(), pick = function () { var trs = content.querySelectorAll('.rows tr'); for (var i = 0; i < trs.length; i++) trs[i].hidden = trs[i].cells[0].textContent.toLowerCase().indexOf(v) < 0; }; if (!${teardown}) { pick(); return; } extra = '<p class="loading">loading</p>'; render(); setTimeout(function () { list(0, 3, true).then(pick); }, ${teardown}); }; // 筛选框：边输边筛。teardown（毫秒）：一有输入先把主区域整个拆了（只剩一行“正在取”），过这么久才重新问数据、画回来再筛——线上有的站点清空搜索框、点进明细页时头一张就是这样
      } else { content.querySelector('.rows').insertAdjacentHTML('beforeend', html); }
      if (!first) return null;
      if (!/[?&]n=1/.test(query)) return null;
      return api('/api/notifications/count').then(function (n) { content.querySelector('.count').textContent = n.count + ' unread'; });
    });
  };
  api('/auth/me').then(function (me) {
    who.textContent = me.display_name;
    return api('/api/meta');
  }).then(function (meta) {
    if (meta && meta.server_time) { var base = Date.parse(meta.server_time), at = Date.now(), z = meta.time_zone || 'UTC'; var drawServer = function () { sclock.textContent = inZone(base + (Date.now() - at), z); }; drawServer(); setInterval(drawServer, 1000); } // 侧栏里的“服务器时间”：从答复里的服务器时间起走，按设置里的时区写
    if (meta && meta.notice) banner = '<div class="banner">' + esc(meta.notice) + '</div>';
    if (meta && meta.item_ids) banner = (banner || '') + '<div class="offers">' + meta.item_ids.map(function (x, i) { return '<button id="offer-' + i + '" class="btn offer" type="button" data-id="' + x + '">Load</button>'; }).join(' ') + ' ' + '<button id="offer-x" class="btn offer" type="button" data-id="n0t-m1ne-00">Load</button> <button id="offer-y" class="btn offer" type="button" data-id="q7Lm2Xy9">Load</button>' + '</div>'; // 答复里交给他的几样东西：只有按钮（编号只从答复里来），点了问那一页问的接口；另带两个固定编号的按钮
    if ((page === '/projects' || page === '/jobs') && root.getAttribute('data-undrawn') === '1') { render(); return null; } // 数据还没回来：主区域没画出来
    if (page === '/nest') { // 给“在页面里直接算骨架”的用例：一样都有一点（见 test/e2e/skel-fast.test.js）。解析器会改写的那几种嵌套（a 里套 a、p 里装块级、li 里直接套 li、dd 里直接套 dd）用接口建
      extra = '<meta name="n" content="1"><!--c--><template><b>t</b></template><noscript><i>n</i></noscript><input type="hidden" name="h" value="1"><form><input type="HIDDEN" id="h2"><input id="i3"><select id="s1"><option selected>o1</option><option>o2</option></select><textarea>t</textarea></form><table id="t1"><tr id="tr1"><td id="td1">x</td></tr></table><svg width="10" height="10"><linearGradient id="lg"></linearGradient><clipPath id="cp"></clipPath></svg><video id="v1" width="10" height="10"></video><video id="v2" src="/img/q.png" width="10" height="10"></video><audio id="au1"></audio><canvas id="cv" width="20" height="10"></canvas><span id="host"></span><p id="pd"></p><div id="aa"></div><ul id="ol"><li id="l1"></li></ul><dl id="dl"><dd id="d1"></dd></dl><div id="same"><p>1</p><p>2</p><p>3</p></div>';
      render();
      var mk = function (t, id) { var e = document.createElement(t); e.id = id; return e; };
      content.querySelector('#pd').appendChild(mk('div', 'indiv'));
      var A1 = mk('a', 'a1'), A2 = mk('a', 'a2'); A1.appendChild(A2); content.querySelector('#aa').appendChild(A1);
      content.querySelector('#l1').appendChild(mk('li', 'l2'));
      content.querySelector('#d1').appendChild(mk('dd', 'd2'));
      content.querySelector('#cv').getContext('2d').fillRect(0, 0, 20, 10);
      content.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<b>in shadow</b><ul><li>x</li></ul>';
      return null;
}
    if (page === '/dirty' && ${dirty ? 'true' : 'false'}) { extra = ${JSON.stringify(DIRTY_HTML)}; render(); return null; }
    if (page === '/projects' || page === '/jobs') return list(0, 3, true);
    if (page === '/admin') return showAdmin();
    if (page === '/live') { extra = '<h1>Live</h1><p class="live">connecting</p>'; render(); var sayLive = function (t) { extra = '<h1>Live</h1><p class="live">' + t + '</p>'; render(); }; try { var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws'); ws.onopen = function () { sayLive('open'); }; ws.onclose = function () { sayLive('closed'); }; } catch (e) { sayLive('closed'); } return null; } // 实时连接：引擎替不了它答复，会断开——页面上写的是它自己看到的
    var twoPhase = function (midAt, gap, big) { extra = '<h1>Late</h1><p class="first"></p><p class="wait"></p><p class="second"></p>'; render(); return Promise.all([api('/api/late/1'), api('/api/late/2'), api('/api/late/3')]).then(function (a) { content.querySelector('.first').textContent = 'first ' + a.length; return new Promise(function (done) { setTimeout(function () { if (midAt !== null) { if (big) content.querySelector('.first').innerHTML = Array(31).join('<b>x</b>'); else content.querySelector('.wait').textContent = 'waiting'; } done(); }, midAt === null ? 0 : midAt); }); }).then(function () { return new Promise(function (done) { setTimeout(done, gap); }); }).then(function () { return Promise.all([api('/api/late/4'), api('/api/late/5')]); }).then(function (b) { content.querySelector('.second').textContent = 'second ' + b.length; }); }; // 两段式加载：先问三个，自己停着（midAt 毫秒时页面上变一次，再过 gap 毫秒），再问两个。big：中间那一下不是换一个字，是多出一块（30 个元素）
    if (page === '/late') return twoPhase(350, 200); // 头三个回来之后停 550 毫秒，中间（350 毫秒时）页面上变一次：变化之后剩下的 200 毫秒比平常的窗口（300）短、比短的（60）长——平常的窗口要在那次变化之前还没判成静止才跨得过，那一点余量靠不住，所以这一页只拿来核开着长窗口的时候
    if (page === '/late2') return twoPhase(null, 350); // 停着的 350 毫秒里页面不变：平常的窗口（300）跨不过去——没有长的窗口就拍到半截
    if (page === '/late3') return twoPhase(150, 200); // 头三个回来之后停 350 毫秒，早就变过一次（150 毫秒时）：从那次变化起等一个平常的窗口（300）稳稳跨得过剩下的 200 毫秒，短的（60）跨不过——拿来核不带长窗口时和以前一样
    if (page === '/late4') return twoPhase(200, 200); // 头三个回来之后停 400 毫秒，200 毫秒时变一次：先发一帧（变之后稳 0.12 秒）稳稳赶在第二次变化之前，平常的窗口（300）也跨不过第二次变化之前的那 200 毫秒——给“打开一页也先发一帧”的用例用
    if (page === '/late5') return twoPhase(200, 200, true); // 头三个回来之后停 400 毫秒，200 毫秒时多出一块（30 个元素）——给“打开一页也先发一帧、以后接着发”的用例用：中间那一块单独发得出去（停顿不能比静止窗口长，不然停稳的那一张拍在半截）
    if (page === '/chat') return api('/api/sessions/7/messages').then(function (m) { extra = '<div class="msg">' + esc(m.content) + '</div>'; render(); });
    var d = /^\\/projects\\/(proj_\\d+)$/.exec(page);
    if (d) return api('/api/projects/' + d[1]).then(function (it) { extra = '<h1>' + esc(it.name) + '</h1><p class="desc">' + esc(it.desc) + '</p><a href="/projects/' + it.id + '/edit">Edit</a> <a class="next" href="/projects/' + it.next + '">Next</a>'; render(); });
    var im = /^\\/items\\/([A-Za-z0-9-]{8,40})$/.exec(page);
    if (im) return api('/api/items/' + im[1]).then(function (it) { extra = '<h1 class="item">' + esc(it.name) + '</h1>'; render(); });
    if (page === '/graphics') { extra = '<img id="pic" src="/img/q.png" width="8" height="8"><img id="notpic" src="/img/page.png" width="8" height="8"><svg id="ic" width="8" height="8"><use id="ic-a" href="icons.svg#i"></use></svg><svg id="ic2" width="8" height="8"><use id="ic-b" href="/icons.svg#i"></use></svg><style>@font-face{font-family:F;src:url(/fonts/f.woff2)}</style><p id="ff" style="font-family:F">graphics</p>'; render(); return null; }
    if (page === '/draw') { extra = '<canvas id="cv" width="120" height="60"></canvas><canvas id="cv2" width="40" height="40"></canvas>'; render(); var cv = content.querySelector('#cv').getContext('2d'), cv2 = content.querySelector('#cv2').getContext('2d'); cv.fillStyle = '#125286'; cv.fillRect(0, 0, 120, 60); cv.fillStyle = '#ffffff'; cv.fillRect(10, 10, 40, 20); cv2.fillStyle = '#e8402a'; cv2.fillRect(0, 0, 40, 40); return null; } // 画布：页面自己用 2D 画上去的两块图（“收一页带着画布上画好的画”那一条的用例用）
    if (page === '/styles') { extra = '<style>@font-face{font-family:B;src:url(/fonts/f.woff2)}.bs{background-image:url(img/q.png);width:8px;height:8px}</style><p id="bb" style="font-family:B">styles</p><div id="bs" class="bs"></div>'; render(); return null; } // 正文里的样式块：页面的脚本写在 body 里的那一种（“正文里的样式块地址改写”那一条的用例用）
    if (page === '/proto') { extra = '<img id="pi" src="//' + location.host + '/img/q.png" width="8" height="8"><div id="pb" style="background-image:url(//' + location.host + '/img/q.png);width:8px;height:8px"></div>'; render(); return null; } // 没有协议的地址（//host/…）：同站的图片和样式属性（“协议相对的地址”那一条的用例用）
    if (page === '/wallet') return api('/api/wallet').then(function (w) { extra = '<h1>Wallet</h1><p class="bal">Balance: <b id="bal">' + money(w.balance) + '</b></p>'; render(); }); // 余额：页面上写出来的字答复里没有
    if (page === '/deals') return api('/api/deals').then(function (r) { extra = '<h1>Deals</h1><ul class="deals">' + r.deals.map(function (it) { return '<li><b>' + esc(it.name) + '</b><i class="st st-' + it.status + '">' + (it.status === 'on' ? 'Running' : it.status === 'off' ? 'Stopped' : 'On hold') + '</i></li>'; }).join('') + '</ul>'; render(); }); // 一行里的状态是页面照答复里的值写出来的字（答复里没有这个字），元素的 class 跟着同一个值变
    render();
  }).catch(function () { extra = '<p class="err">failed</p>'; render(); });
})();`;
}

async function startOrigin(redirect, go) {
  const st = { hits: {}, auth: [], logins: [], shellJs: 'app-1111', shellCss: 'app-1111', cssPad: 0, clockMs: 1000, rich: false, redirect: redirect || null, dirty: false, undrawn: new Set(), go: !!go, form: false, fewer: false, chain: false, bodyAttrs: false, slow: {}, navMore: false, landingPlain: false, dealsLink: false, later: 0, teardown: 0, late: false, stages: false, wide: false, wake: false, itemIdsByUser: null, itemIdsStatic: null }; // itemIdsByUser / itemIdsStatic 见上面的说明 // later = 点了第一步之后隔多久（毫秒）才去问数据（见 appJs；0 = 马上问）；redirect = 哪些地址源站跳转到别处 { 路径: 地址 }；undrawn = 哪几次打开主区域没画出来（“路径#这是它第几次被打开”）
  const tokens = new Map();
  let seq = 0;
  const hit = (k) => { st.hits[k] = (st.hits[k] || 0) + 1; return st.hits[k]; };
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      if (u.pathname === '/auth/login') {
        let j = {};
        try { j = JSON.parse(body || '{}'); } catch (e) {}
        const name = String(j.username || '');
        const user = Object.prototype.hasOwnProperty.call(USERS, name) && USERS[name].pw === String(j.password || '') ? USERS[name] : null;
        if (!user) { st.logins.push('fail'); return json(res, 401, { detail: 'wrong credentials' }); }
        const token = 'tok-' + (++seq) + '-' + name;
        tokens.set(token, name);
        st.logins.push(name);
        return json(res, 200, { token, username: name, display_name: user.display, role: user.role });
      }
      if (u.pathname === '/assets/app-' + st.shellJs + '.js') { hit('js'); res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(appJs(st.dirty, st.go, st.icon, st.form, st.fewer, st.chain, st.navMore, st.landingPlain, st.dealsLink, st.later, st.clockMs, st.itemIdsStatic ? offersHtml(st.itemIdsStatic) : '', st.teardown || 0, !!st.late, !!st.stages, !!st.wide, !!st.wake, st.poll || 0, st.flick || 0, !!st.flickStay)); return; }
      if (u.pathname === '/assets/app-' + st.shellCss + '.css') { hit('css'); res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' }); res.end('body{font-family:sans-serif;margin:16px}.nav{display:flex;gap:16px;border-bottom:1px solid #ccc}' + (st.cssPad ? Array.from({ length: st.cssPad }, (_, i) => '.pad' + i + '{margin:0}').join('') : '')); return; } // cssPad：样式后面垫这么多条没用的规矩（样式是读规矩拼回来的，垫注释不算）——让每一页的回答大到值得压缩（合成站点的页平时不到 2 KB，碰不到压缩那一步）
      if (u.pathname === '/img/q.png') { hit('png'); res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); return; }
      if (u.pathname === '/img/page.png') { hit('page-as-png'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end('<p>a page behind a picture' + String.fromCharCode(8217) + 's name</p>'); return; } // 名字像图片，给的却是页面
      if (u.pathname === '/img/other.png') { hit('other-png'); res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(PNG); return; } // 源站上有，可是没有哪一页引用它
      if (u.pathname === '/icons.svg') { hit('svg'); res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' }); res.end(SPRITE); return; }
      if (u.pathname === '/fonts/f.woff2') { hit('woff2'); res.writeHead(200, { 'content-type': 'font/woff2', 'cache-control': 'no-store' }); res.end('wOF2-only-a-marker'); return; }
      if (/\.[A-Za-z0-9]{1,8}$/.test(u.pathname.split('/').pop())) { res.writeHead(404); res.end('not found'); return; }
      if (st.redirect && st.redirect[u.pathname]) { res.writeHead(302, { location: st.redirect[u.pathname] }); res.end(); return; }
      const auth = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
      const name = auth ? tokens.get(auth[1]) : null;
      const user = name ? USERS[name] : null;
      if (u.pathname.startsWith('/api/') || u.pathname === '/auth/me') {
        hit(u.pathname + (u.search || ''));
        st.auth.push(!auth ? 'none' : user ? 'real' : 'other'); // 这一次接口请求带的是真凭证、别的令牌、还是没带（不记令牌本身）
        if (!user) return json(res, 401, { detail: 'login required' });
        const wait = st.slow[u.pathname + (u.search || '')] || 0;
        if (wait) await sleep(wait); // 这一个接口慢：收页要等它
        if (u.pathname === '/auth/me') return json(res, 200, { id: 'u_' + name, username: name, display_name: user.display, role: user.role });
        if (u.pathname === '/api/meta') { const mine = st.itemIdsByUser ? st.itemIdsByUser[name] : null; return json(res, 200, { site: 'Acme', version: '1.2.3', server_time: new Date().toISOString(), time_zone: user.zone || 'UTC', ...(st.rich ? { notice: 'New features are available' } : {}), ...(mine && mine.shown && mine.shown.length ? { item_ids: mine.shown } : {}) }); } // 服务器时间、这个人的时区设置；他手里的几样东西的编号（st.itemIdsByUser）
        if (u.pathname === '/api/projects') return json(res, 200, projectsOf(user, Number(u.searchParams.get('offset')) || 0, Number(u.searchParams.get('limit')) || 20));
        const pm = /^\/api\/projects\/(proj_\d+)$/.exec(u.pathname);
        if (pm) { const it = projectsOf(user, 0, 99).items.find((x) => x.id === pm[1]); return it ? json(res, 200, it) : json(res, 404, { detail: 'no such project' }); }
        const im = /^\/api\/items\/([A-Za-z0-9-]{8,40})$/.exec(u.pathname);
        if (im) return json(res, 200, { id: im[1], name: 'Item ' + im[1] }); // 编号是 8 位字母数字，写法随人（/items/<编号> 那一页问它）
        if (u.pathname === '/api/admin/stats') return user.role === 'admin' ? json(res, 200, { users: 42, mode: 'strict' }) : json(res, 403, { detail: 'forbidden' });
        if (u.pathname === '/api/wallet') return json(res, 200, { balance: user.balance }); // 答复里是一个数；页面上写出来的是带千分位的字
        if (u.pathname === '/api/deals') return json(res, 200, { deals: user.deals }); // 答复里是状态的值；页面上写出来的是照状态写的字
        if (u.pathname === '/api/sessions/7/messages') return json(res, 200, { id: 7, content: 'private answer for ' + user.display });
        if (u.pathname === '/api/notifications/count') return json(res, 200, { count: 3 });
        if (u.pathname === '/api/chain') return json(res, 200, { ok: true }); // 点了第一步之后才问的：答复回来，第二步的按钮才画出来（st.slow 可以让它慢）
        const lt = /^\/api\/late\/(\d)$/.exec(u.pathname);
        if (lt) return json(res, 200, { n: Number(lt[1]) }); // 两段式加载的那一页问的五个接口
        if (u.pathname === '/api/thing') { if (req.method !== 'POST') return json(res, 405, { detail: 'post only' }); st.posts = (st.posts || 0) + 1; return json(res, 200, { ok: true }); } // 写接口：只有 /poster 那一页往这里写（st.posts 记了几回）
        return json(res, 404, { detail: 'not found' });
      }
      const count = hit('page:' + u.pathname);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme</title><link rel="stylesheet" href="/assets/app-' + st.shellCss + '.css"><script src="/assets/app-' + st.shellJs + '.js" defer></script></head><body' + (st.bodyAttrs ? ' class="with-a-class" style="padding-top:1px"' : '') + '><div id="root"' + (st.undrawn.has(u.pathname + '#' + count) ? ' data-undrawn="1"' : '') + '></div></body></html>');
    });
  });
  server.on('upgrade', (req, sock) => { hit('ws-upgrade'); sock.destroy(); }); // /live 页发起的实时连接：真到了源站的话记一笔（源站不答升级，连接照样断）
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, st, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}

// 收 DOM 的服务：与线上的那一个同一份代码（service/collector.js），这里开在本进程里。引擎由这里建，测试用的浏览器不给沙箱。
// 一个人收完的页留着（与线上一样开着，见 service/collector.js 的 RBI_KEEP_PAGE_MS）。keepMs = 留多久（缺省和线上一样 20 秒；要看“留着的那一页到期了”的用例调短）
// stop() 把它停掉（引擎、监听都关），start() 在同一个端口上再起一个：“后面的服务停了又起来”的用例用（e2e/universal-fallback.test.js）
async function startCollector(origin, edgeUrl, chrome, keepMs, quietMs, quietLongMs, earlyHoldMs, tornShare, thawVisible, thawQuiet, pageWatch, keepWait, keptJobFirst, canvasBitmap, styleUrls, protoUrls, skelFast, keepHotMs, quietLocalMs) {
  const quiet = { log() {} };
  let engine = null, service = null, server = null, port = 0;
  const start = async () => {
    engine = createEngine(Object.assign({ originUrl: origin, maxConcurrent: 8, chromiumSandbox: false, launchOptions: chrome ? { executablePath: chrome } : {}, logger: quiet, keepAliveMs: keepMs || 20000, keepAliveMax: 4, quietMs: quietMs || 300 }, quietLongMs === undefined ? {} : { quietLongMs }, earlyHoldMs === undefined ? {} : { earlyHoldMs }, tornShare === undefined ? {} : { tornShare }, thawVisible === undefined ? {} : { thawVisible }, thawQuiet === undefined ? {} : { thawQuiet }, pageWatch === undefined ? {} : { pageWatch }, keepWait === undefined ? {} : { keepWait }, keptJobFirst === undefined ? {} : { keptJobFirst }, canvasBitmap === undefined ? {} : { canvasBitmap }, styleUrls === undefined ? {} : { styleUrls }, protoUrls === undefined ? {} : { protoUrls }, skelFast === undefined ? {} : { skelFast }, keepHotMs === undefined ? {} : { keepHotMs }, quietLocalMs === undefined ? {} : { quietLocalMs })); // quietMs：静止窗口；quietLongMs：往常的数据请求还没到齐时用的长窗口（另起进程时读的是 RBI_QUIET_MS、RBI_QUIET_LONG_MS，见 service/collector.js）；thawVisible：留着的页解冻以后让它重新被看见（缺省关）
    service = createCollectorService({ engine, secret: SECRET, edgeUrl, maxConcurrent: 8, skelFast: !!skelFast });
    server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    server.on('upgrade', service.handleUpgrade);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    port = server.address().port;
  };
  const stop = async () => {
    const was = [service, server];
    engine = null; service = null; server = null;
    if (was[0]) await was[0].close().catch(() => {}); // 引擎跟着它关
    if (was[1]) { was[1].closeAllConnections(); await new Promise((r) => was[1].close(r)); }
  };
  await start();
  return { get port() { return port; }, stats: () => (engine ? engine.stats() : null), stop, start, close: stop }; // stats：引擎的计数（用例看“留着的那一页有没有被接着用”）
}

function post(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request({ hostname: u.hostname, port: u.port, method: 'POST', path: u.pathname, headers: Object.assign({ 'content-type': 'application/json', 'content-length': data.length }, headers || {}) }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => { const text = Buffer.concat(ch).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch (e) {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    r.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 两套环境前后各给一份文档，比它们是不是一字不差之前先去掉会变的那几处：时钟那一格里的字是填的那一刻的时间（data-rbi-clock、data-rbi-live、data-rbi-tz、data-rbi-rel 的元素；页面上由访客的时钟自己走）
const stripClock = (h) => {
  const s = String(h);
  let out = '', last = 0, m, skip = false;
  const re = /<[^>]*>/g;
  while ((m = re.exec(s))) {
    out += skip ? '' : s.slice(last, m.index);
    skip = m[0].charAt(1) !== '/' && /\sdata-rbi-(?:clock|live|tz|rel)(?=[\s=>])/.test(m[0]);
    out += m[0];
    last = m.index + m[0].length;
  }
  return (out + (skip ? '' : s.slice(last))).replace(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, 'T'); // 合成站点的时钟写出来的时刻：按人收的页里就是收那一刻的字
};
async function until(check, ms, step) {
  for (const end = Date.now() + (ms || 30000); Date.now() < end;) {
    try { const v = await check(); if (v) return v; } catch (e) {}
    await sleep(step || 200);
  }
  return null;
}

// 起整套。opts.engine = 'local' 时引擎开在边缘进程里；opts.templates = 模板账号（一个角色一组）；opts.manifest = 预先放好的清单；opts.redirect = 源站会跳转到别处的地址 { 路径: 地址 }；
// opts.go = 合成站点的导航上多一个不是链接的按钮（见上）；origin.st.icon = true 时项目页上多一个带内嵌图标的按钮（见上）
// 访客浏览器（真实浏览器里跑固定脚本的验收也用它）
async function findChrome() {
  let chrome = process.env.XY_TEST_CHROME || '';
  if (chrome) return chrome;
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-sandbox'] }); } catch (e) { probe = null; }
  if (probe) { chrome = probe.process().spawnfile; await probe.close().catch(() => {}); }
  return chrome;
}

async function startStack(opts) {
  const o = opts || {};
  const chrome = await findChrome();
  const dir = o.stateDir || fs.mkdtempSync(path.join(os.tmpdir(), 'rbi-shapes-')); // o.stateDir：接着用上一次留下的状态目录（“边缘重新起一遍”的用例；上一套停的时候 stack.keepState = true）
  const state = path.join(dir, 'state');
  if (!fs.existsSync(state)) fs.mkdirSync(state);
  if (o.manifest) fs.writeFileSync(path.join(state, 'manifest.json'), JSON.stringify(o.manifest));
  const origin = o.plain ? await startPlain() : await startOrigin(o.redirect, o.go);
  const tmp = http.createServer();
  tmp.listen(0, '127.0.0.1');
  await once(tmp, 'listening');
  const eport = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const url = 'http://127.0.0.1:' + eport;
  // o.engine === 'local'：引擎开在边缘自己的进程里（RBI_ENGINE=local），不另起收 DOM 的服务
  const local = o.engine === 'local';
  const engine = local ? { port: 0, stats: null, close: async () => {} } : await startCollector(origin.url, url, chrome, o.keepMs, o.quietMs, o.quietLongMs, o.earlyHoldMs, o.tornShare, o.thawVisible, o.thawQuiet, o.pageWatch, o.keepWait, o.keptJobFirst, o.canvasBitmap, o.styleUrls, o.protoUrls, o.skelFast, o.keepHotMs, o.quietLocalMs);
  const env = Object.assign({}, process.env, { RBI_ORIGIN: origin.url + '/', RBI_SITE: o.site === 'norole' ? SITE_NOROLE_FILE : SITE_FILE, RBI_COLLECT_SECRET: SECRET, RBI_STATE_DIR: state,
    RBI_PORT: String(eport), RBI_BIND: '127.0.0.1', RBI_MAX_PAR: o.maxPar ? String(o.maxPar) : '4', RBI_TEST_SESSIONS: '1', RBI_SHELL_CHECK_MS: '3600000', RBI_SHAPE_QUIET_MS: '100', RBI_SHAPE_YIELD_MS: '200', HOME: dir }, // 测试里后台收样子只等访客安静 100 毫秒、让路后 200 毫秒就再试（缺省 1.5 秒、15 秒：用例里访客是一个接一个来的，让一次路就多等十几秒）
    local ? { RBI_COLLECT_URL: '', RBI_ENGINE: 'local', RBI_NO_SANDBOX: '1', RBI_CHROME: chrome || '' } : { RBI_COLLECT_URL: 'ws://127.0.0.1:' + engine.port + '/ws' }, o.templates ? { RBI_TEMPLATE_ACCOUNTS: JSON.stringify(o.templates) } : {}, o.parkMs ? { RBI_SHAPE_PARK_MS: String(o.parkMs) } : {}, o.prefetch ? { RBI_PREFETCH: '1' } : {}, o.prefetchEager ? { RBI_PREFETCH_EAGER: '1' } : {}, o.prefetchCapture ? { RBI_PREFETCH_CAPTURE: '1' } : {}, o.prefetchTtlMs ? { RBI_PREFETCH_TTL_MS: String(o.prefetchTtlMs) } : {}, o.prefetchCaptureCalls !== undefined ? { RBI_PREFETCH_CAPTURE_CALLS: String(o.prefetchCaptureCalls) } : {}, o.reach ? { RBI_REACH: '1' } : {}, o.reachWaitMs ? { RBI_REACH_WAIT_MS: String(o.reachWaitMs) } : {}, o.morph ? { RBI_MORPH: '1' } : {}, o.goLearn ? { RBI_GO: '1' } : {}, o.actWarm ? { RBI_ACT_PREFETCH: '1' } : {}, o.keepMs ? { RBI_KEEP_PAGE_MS: String(o.keepMs) } : {}, o.pageCacheMax ? { RBI_PAGE_CACHE_MAX: String(o.pageCacheMax) } : {}, o.pageTtlMs ? { RBI_PAGE_TTL_MS: String(o.pageTtlMs) } : {}, o.noShapes ? { RBI_SHAPES: '0' } : {}, o.sanitizeWorkers ? { RBI_SANITIZE_WORKERS: String(o.sanitizeWorkers) } : {}, o.shapeText ? { RBI_SHAPE_TEXT: '1' } : {}, o.zeroconf ? { RBI_ZEROCONF: '1' } : {}, o.queueMaxMs ? { RBI_QUEUE_MAX_MS: String(o.queueMaxMs) } : {}, o.jobTimeoutMs ? { RBI_JOB_TIMEOUT_MS: String(o.jobTimeoutMs) } : {}, o.retryPage ? { RBI_RETRY_PAGE: '1' } : {}, o.roleFp ? { RBI_ROLE_FP: '1' } : {}, o.idStyles ? { RBI_ID_STYLES: '1' } : {}, o.idOffered ? { RBI_ID_OFFERED: '1' } : {}, o.siteIds ? { SITE_IDS: o.siteIds } : {}, o.quietMs ? { RBI_QUIET_MS: String(o.quietMs) } : {}, o.quietLongMs !== undefined ? { RBI_QUIET_LONG_MS: String(o.quietLongMs) } : {}, o.quietShortMs !== undefined ? { RBI_QUIET_SHORT_MS: String(o.quietShortMs) } : {}, o.keepHotMs !== undefined ? { RBI_KEEP_HOT_MS: String(o.keepHotMs) } : {}, o.quietLocalMs !== undefined ? { RBI_QUIET_LOCAL_MS: String(o.quietLocalMs) } : {}, o.debug ? { RBI_DEBUG: '1' } : {}, o.callsFile ? { RBI_CALLS_FILE: '1' } : {}, o.callsSoon ? { RBI_CALLS_SOON: '1' } : {}, o.earlyFrame ? { RBI_EARLY_FRAME: '1' } : {}, o.earlyOpen ? { RBI_EARLY_OPEN: '1' } : {}, o.earlyOpenPagesOnly ? { RBI_EARLY_OPEN_PAGES_ONLY: '1' } : {}, o.spareDocsAside ? { RBI_SPARE_DOCS_ASIDE: '1' } : {}, o.typePauseMs ? { RBI_TYPE_PAUSE_MS: String(o.typePauseMs) } : {}, o.preparePage ? { RBI_PREPARE_PAGE: '1' } : {}, o.delta ? { RBI_DELTA: '1' } : {}, o.earlyHoldMs ? { RBI_EARLY_HOLD_MS: String(o.earlyHoldMs) } : {}, o.typeStream ? { RBI_TYPE_STREAM: '1' } : {}, o.thawVisible ? { RBI_THAW_VISIBLE: '1' } : {}, o.thawQuiet ? { RBI_THAW_QUIET: '1' } : {}, o.pageWatch ? { RBI_PAGE_WATCH: '1' } : {}, o.moreFrames ? { RBI_MORE_FRAMES: String(o.moreFrames) } : {}, o.stateAsync ? { RBI_STATE_ASYNC: '1' } : {}, o.foregroundFirst ? { RBI_FOREGROUND_FIRST: '1' } : {}, o.foregroundWaitMs ? { RBI_FOREGROUND_WAIT_MS: String(o.foregroundWaitMs) } : {}, o.deltaMaxOps ? { RBI_DELTA_MAX_OPS: String(o.deltaMaxOps) } : {}); // o.quietMs 静止窗口调小（RBI_QUIET_MS，缺省 300 毫秒；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）；o.quietLongMs 往常的数据请求还没到齐时的长窗口（RBI_QUIET_LONG_MS，缺省不给 = 这整件事不开；边缘和收 DOM 的服务都带）、o.quietShortMs 到齐之后只等这么久（RBI_QUIET_SHORT_MS，只在边缘上）；o.debug 边缘写排查用的行（RBI_DEBUG：每一次收页的分段那一行） // o.callsFile 往常几个数据请求的记录记到盘上（RBI_CALLS_FILE，缺省关：只在内存里）、o.callsSoon 两回就认（RBI_CALLS_SOON，缺省关：最近三回都一样才认） // o.idStyles 让边缘多认一种编号写法（RBI_ID_STYLES，缺省关）、o.siteIds 站点配置点名编号的写法（合成站点的 ids，几条用 | 隔开；缺省没有这一项）、o.idOffered 编号不用人写（RBI_ID_OFFERED，缺省关） // 预取、直达兜底、原地换缺省都关着（和线上一样），要用得说 o.prefetch / o.reach / o.morph；o.noShapes 关掉后台收样子（要数“收了几次”的用例用：有了样子，页就是照样子填的，不再收）；o.sanitizeWorkers 净化放进几个线程（缺省 0，在主线程上做）；o.shapeText 样子里认页面自己写出来的字（缺省关：这些格子留空）；o.maxPar 同时收几页（缺省 4）、o.queueMaxMs 排队最多等多久、o.jobTimeoutMs 一次收页多久算超时、o.retryPage 取不到页时给一页“稍后重试”（缺省关）、o.roleFp 登录结果里没有角色的人按导航的样子分组（缺省关）
  if (!o.zeroconf) delete env.RBI_ZEROCONF; else if (o.zeroconf !== 'module') delete env.RBI_SITE; // o.zeroconf：不带站点配置模块，只给回源地址（RBI_ZEROCONF，缺省关：没有模块就起不来）；o.zeroconf = 'module' 是开关开着、模块照带。不带模块时源站用 o.plain 那个普通拼好页面的站
  if (!o.templates) delete env.RBI_TEMPLATE_ACCOUNTS; // 环境里不该带着别的模板账号
  if (!o.prefetch) delete env.RBI_PREFETCH;
  if (!o.prefetchEager) delete env.RBI_PREFETCH_EAGER; // o.prefetchEager 预取不等鼠标（RBI_PREFETCH_EAGER，缺省关；要 o.prefetch）、o.prefetchCapture 没有能用的样子的页预取时也先替他收一页备着（RBI_PREFETCH_CAPTURE，缺省关）、o.prefetchTtlMs 先备着的那一页备多久（RBI_PREFETCH_TTL_MS）、o.prefetchCaptureCalls 一页问了超过这么多次数据请求就不替他先收（RBI_PREFETCH_CAPTURE_CALLS）
  if (!o.prefetchCapture) delete env.RBI_PREFETCH_CAPTURE;
  if (!o.prefetchTtlMs) delete env.RBI_PREFETCH_TTL_MS;
  if (o.prefetchCaptureCalls === undefined) delete env.RBI_PREFETCH_CAPTURE_CALLS;
  if (!o.reach) delete env.RBI_REACH;
  if (!o.morph) delete env.RBI_MORPH;
  if (!o.keepMs) delete env.RBI_KEEP_PAGE_MS;
  if (!o.idStyles) delete env.RBI_ID_STYLES;
  if (!o.idOffered) delete env.RBI_ID_OFFERED; // o.idOffered 编号不用人写（RBI_ID_OFFERED，缺省关）：这个站交给这个人的像编号的那几段也算编号
  if (o.keepReal) env.RBI_KEEP_REAL = '1'; // o.keepReal 接着用他留着的真页（RBI_KEEP_REAL，缺省关）：他手上是边缘发给他的真页、固定脚本又说这一串都是落到这一页以后做的时，带着骨架也接着用他留着的页；要 o.delta（他手上那一份的编号靠它认）
  if (o.cssOnce) env.RBI_CSS_ONCE = '1'; else delete env.RBI_CSS_ONCE; // o.cssOnce 样式只走一趟（RBI_CSS_ONCE，缺省关）：页内换上来的整份答复，他手上已有这一份样式时不再带样式正文
  if (o.keepWait) env.RBI_KEEP_WAIT = '1'; else delete env.RBI_KEEP_WAIT; // o.keepWait 接着用留着的页时，那一页还在冻的路上就等它冻好（RBI_KEEP_WAIT，缺省关；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）
  if (o.keptJobFirst) env.RBI_KEPT_JOB_FIRST = '1'; else delete env.RBI_KEPT_JOB_FIRST; // o.keptJobFirst 接着用留着的页时，先把这一页记到新任务名下、再解冻（RBI_KEPT_JOB_FIRST，缺省关；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）
  if (o.precheckNow) env.RBI_PRECHECK_NOW = '1'; else delete env.RBI_PRECHECK_NOW; // o.precheckNow 对骨架那一步拍现在这一张、不等页面静止（RBI_PRECHECK_NOW，缺省关）
  if (o.precheckSkel) env.RBI_PRECHECK_SKEL = '1'; else delete env.RBI_PRECHECK_SKEL; // o.precheckSkel 对骨架那一步只要骨架、不等静止（RBI_PRECHECK_SKEL，缺省关；只给边缘）
  if (o.skelFast) env.RBI_SKEL_FAST = '1'; else delete env.RBI_SKEL_FAST; // o.skelFast 对骨架那一步在页面里直接算（RBI_SKEL_FAST，缺省关；收 DOM 的服务读，引擎开在边缘自己进程里时边缘读）
  if (o.canvasBitmap) env.RBI_CANVAS_BITMAP = '1'; else delete env.RBI_CANVAS_BITMAP; // o.canvasBitmap 收下来的文档带着画布上画好的画（RBI_CANVAS_BITMAP，缺省关；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）
  if (o.styleUrls) env.RBI_STYLE_URLS = '1'; else delete env.RBI_STYLE_URLS; // o.styleUrls 正文里的样式块里的地址改写（RBI_STYLE_URLS，缺省关；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）
  if (o.protoUrls) env.RBI_PROTO_URLS = '1'; else delete env.RBI_PROTO_URLS; // o.protoUrls 没有协议的地址（//host/…）里源站自己的也改写（RBI_PROTO_URLS，缺省关；引擎开在边缘自己进程里时边缘读它，经收 DOM 的服务时这里建引擎直接给）
  if (o.precheckAgain) env.RBI_PRECHECK_AGAIN = '1'; else delete env.RBI_PRECHECK_AGAIN;
  if (o.optimisticUi) env.RBI_OPTIMISTIC_UI = '1'; else delete env.RBI_OPTIMISTIC_UI;
  if (o.uxMode) env.RBI_UX_MODE = String(o.uxMode); else delete env.RBI_UX_MODE;
  if (o.autolearn) env.RBI_AUTOLEARN = '1'; else delete env.RBI_AUTOLEARN;
  if (o.selfheal) env.RBI_SELFHEAL = '1'; else delete env.RBI_SELFHEAL;
  if (o.userWrites) env.RBI_USER_WRITES = '1'; else delete env.RBI_USER_WRITES;
  if (o.ssoOrigins) env.RBI_SSO_ORIGINS = String(o.ssoOrigins); else delete env.RBI_SSO_ORIGINS; // o.precheckAgain 对不上骨架时先让访客跟上（RBI_PRECHECK_AGAIN，缺省关；只给边缘）
  if (!o.goLearn) delete env.RBI_GO; // o.goLearn 导航学习放宽（RBI_GO，缺省关）：任何页都把骨架带回，按人收的页也能学“点了只是去另一页”
  if (!o.actWarm) delete env.RBI_ACT_PREFETCH; // o.actWarm 动作预取（RBI_ACT_PREFETCH，缺省关）：鼠标停在可点元素上先预跑这一下
  if (!o.siteIds) delete env.SITE_IDS;
  if (!o.quietMs) delete env.RBI_QUIET_MS;
  if (o.quietLongMs === undefined) delete env.RBI_QUIET_LONG_MS;
  if (o.quietShortMs === undefined) delete env.RBI_QUIET_SHORT_MS;
  if (!o.debug) delete env.RBI_DEBUG;
  if (!o.callsFile) delete env.RBI_CALLS_FILE;
  if (!o.callsSoon) delete env.RBI_CALLS_SOON;
  if (!o.earlyFrame) delete env.RBI_EARLY_FRAME;
  if (!o.earlyOpen) delete env.RBI_EARLY_OPEN; // o.earlyOpen 打开一页也先发一帧（RBI_EARLY_OPEN，缺省关）
if (!o.earlyOpenPagesOnly) delete env.RBI_EARLY_OPEN_PAGES_ONLY; // o.earlyOpenPagesOnly 带着操作的那一回不先发打开过程中的那一帧（RBI_EARLY_OPEN_PAGES_ONLY，缺省关；只在边缘上）
if (!o.spareDocsAside) delete env.RBI_SPARE_DOCS_ASIDE; // o.spareDocsAside 预取发给他的那几份文档另记一摊、不挤掉他正在看的那一份（RBI_SPARE_DOCS_ASIDE，缺省关；只在边缘上）
  if (!o.delta) delete env.RBI_DELTA; // o.delta 只发变了的那一块（RBI_DELTA，缺省关）
  if (!o.typeStream) delete env.RBI_TYPE_STREAM; // o.typeStream 输字不等（RBI_TYPE_STREAM，缺省关）
  if (!o.earlyHoldMs) delete env.RBI_EARLY_HOLD_MS; // o.tornShare 先发一帧不先发拆旧的那一下（百分数，缺省 0 = 不看；只给收 DOM 的服务和本地引擎）
  if (!o.tornShare) delete env.RBI_TORN_SHARE; // o.earlyHoldMs 先发一帧里页面变了之后稳多久才先发（RBI_EARLY_HOLD_MS，毫秒，缺省 120）
  if (!o.pageWatch) delete env.RBI_PAGE_WATCH; // o.pageWatch 在页面里看着、看够了当场拍（RBI_PAGE_WATCH，缺省关）
  if (!o.thawQuiet) delete env.RBI_THAW_QUIET; // o.thawQuiet 藏起来、重新被看见的那两下不让页面知道（RBI_THAW_QUIET，缺省关；要 o.thawVisible）
  if (!o.thawVisible) delete env.RBI_THAW_VISIBLE; // o.thawVisible 留着的页解冻以后让它重新被看见（RBI_THAW_VISIBLE，缺省关；只给收 DOM 的服务和本地引擎）
  if (!o.moreFrames) delete env.RBI_MORE_FRAMES; // o.moreFrames 先发一帧以后接着发、最多再发几帧（RBI_MORE_FRAMES，缺省 0 = 不接着发）
  if (!o.stateAsync) delete env.RBI_STATE_ASYNC; // o.stateAsync 状态文件的写在别的线程上做（RBI_STATE_ASYNC，缺省关：当场同步写）
  if (!o.foregroundFirst) delete env.RBI_FOREGROUND_FIRST; // o.foregroundFirst 有人正等着收页时不另起预取的收页（RBI_FOREGROUND_FIRST，缺省关）；o.foregroundWaitMs 那样最多等多久（RBI_FOREGROUND_WAIT_MS）
  if (!o.foregroundWaitMs) delete env.RBI_FOREGROUND_WAIT_MS;
  if (!o.deltaMaxOps) delete env.RBI_DELTA_MAX_OPS; // o.deltaMaxOps 只发变了的那一块：一份里最多几处（RBI_DELTA_MAX_OPS，缺省 400；要 o.delta）
  if (!o.typePauseMs) delete env.RBI_TYPE_PAUSE_MS;
  if (!o.preparePage) delete env.RBI_PREPARE_PAGE; // o.preparePage 落页备真页（RBI_PREPARE_PAGE，缺省关） // o.typePauseMs 输入停顿（RBI_TYPE_PAUSE_MS，缺省不给 = 停 0.7 秒、和以前一样） // o.earlyFrame 页内点按先发一帧（RBI_EARLY_FRAME，缺省关）
  if (!o.pageCacheMax) delete env.RBI_PAGE_CACHE_MAX;
  if (!o.pageTtlMs) delete env.RBI_PAGE_TTL_MS;
  if (!o.noShapes) delete env.RBI_SHAPES;
  if (!o.sanitizeWorkers) delete env.RBI_SANITIZE_WORKERS;
  if (!o.shapeText) delete env.RBI_SHAPE_TEXT;
  if (!o.queueMaxMs) delete env.RBI_QUEUE_MAX_MS;
  if (!o.jobTimeoutMs) delete env.RBI_JOB_TIMEOUT_MS;
  if (!o.retryPage) delete env.RBI_RETRY_PAGE;
  if (!o.roleFp) delete env.RBI_ROLE_FP;
  if (!local) delete env.RBI_ENGINE; // 环境里不该带着别的接法
  const child = spawn(process.execPath, ['edge.js'], { cwd: EDGE_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  const call = (method, p, ro) => new Promise((resolve, reject) => {
    const data = ro && ro.body !== undefined ? Buffer.from(JSON.stringify(ro.body)) : null;
    const r = http.request({ hostname: '127.0.0.1', port: eport, method, path: p, headers: Object.assign({}, data ? { 'content-type': 'application/json', 'content-length': data.length } : {}, ro && ro.cookie ? { cookie: ro.cookie } : {}, (ro && ro.headers) || {}) }, (res) => {
      const ch = [];
      res.on('data', (c) => ch.push(c));
      res.on('end', () => { const text = Buffer.concat(ch).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch (e) {} resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    r.on('error', reject);
    if (data) r.end(data); else r.end();
  });
  const ready = await until(async () => { try { const r = await call('GET', '/healthz'); return r.status === 200; } catch (e) { return false; } }, 30000, 200);
  if (!ready) { child.kill(); await engine.close().catch(() => {}); await origin.close().catch(() => {}); throw new Error('edge did not start:\n' + logs.join('').slice(-2000)); }
  const tail = () => '\n--- edge log (last lines) ---\n' + logs.join('').split('\n').slice(-25).map((l) => l.slice(0, 200)).join('\n');
  const login = async (name) => {
    const r = await call('POST', '/rbi/enter', { body: { username: name, password: USERS[name].pw } });
    if (!r.json || r.json.ok !== true) throw new Error('login failed for ' + name + tail());
    const m = /rbi_sid=[0-9a-f]+/.exec(String((r.headers['set-cookie'] || [])[0] || ''));
    return { cookie: m ? m[0] : '', user: USERS[name] };
  };
  const admin = (method, p, body) => call(method, p, { headers: { 'x-collect-secret': SECRET }, body });
  const shapesFile = () => { try { return fs.readFileSync(path.join(state, 'shapes.json'), 'utf8'); } catch (e) { return ''; } };
  let stopped = false; // 停过了就不再停一遍（进程是被信号结束的，exitCode 还是 null）
  const stop = async () => {
    // 每一步都限时：哪一个关不掉也不一直等。哪一步超时了打一行，方便找原因
    const limit = async (p, what) => {
      let timer = null;
      const guard = new Promise((r) => { timer = setTimeout(() => r('timeout'), 15000); });
      const got = await Promise.race([Promise.resolve().then(() => p).then(() => 'ok', () => 'error'), guard]);
      clearTimeout(timer);
      if (got !== 'ok') console.log('[harness] stop: ' + what + ' -> ' + got);
    };
    if (!stopped && child.exitCode === null) { stopped = true; child.kill(); await limit(once(child, 'exit').catch(() => {}), 'edge process exit'); }
    await limit(engine.close().catch(() => {}), 'engine close');
    await limit(origin.close().catch(() => {}), 'origin close');
    try { if (!me.keepState) fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} // keepState：停的时候状态目录留着（见返回的那一项）
  };
  const me = { url, origin, dir, state, logs, tail, req: call, login, admin, shapesFile, until, stop, keepState: false, engineStats: () => engine.stats(), engineStop: local ? null : engine.stop, engineStart: local ? null : engine.start }; // engineStats：收 DOM 的服务那边的引擎计数（引擎开在边缘自己进程里时没有）；engineStop / engineStart：把收 DOM 的服务停掉、在同一个端口上再起；keepState：停的时候状态目录留着，给下一套接着用（o.stateDir）
  return me;
}

// 从 body 往下数子元素的序号（与固定脚本、引擎同一种算法）：页面上某个元素的“结构位置”
function pathOfId(htmlText, id) {
  const html = require('../../edge/lib/html');
  const SKIP = new Set(['script', 'noscript', 'template']);
  const nodes = html.parse(htmlText);
  const kids = (el) => (el.c || []).filter((n) => n.tag && !SKIP.has(n.tag.toLowerCase()));
  let found = null;
  const walk = (n, p) => { if (found || !n.tag) return; if (html.attr(n, 'id') === id) { found = p; return; } const k = kids(n); k.forEach((c, i) => walk(c, p ? p + '/' + i : String(i))); };
  nodes.forEach((n, i) => walk(n, String(i)));
  return found;
}
module.exports = { startStack, startOrigin, USERS, pathOfId, until, sleep, findChrome, PNG, stripClock };
