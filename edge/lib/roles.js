'use strict';
// 登录后按角色留样子（docs/role-shape.md）。
// 样子的键 = 角色 + 路径形态，全场一份，不按人分。访客打开一个“样子已经有了”的页面时（没有点击、输入要重放）：
// 不找引擎要新的一页、不占同时收页的名额——边缘按样子记下的接口，用这个访客自己的凭证向源站取，把槽填进样子。
// 样子从两份收下来的页里抠出来：同一角色的两个账号各收一次（pair）；或者只有一个账号时用新的浏览器上下文再收一次（single），
// 第二次收的时候交给页面的数据是换过的（见 lib/perturb.js）。
// 抠不干净的页面不共用，退回现在的按人收页：带着口令或正文的；样子里还留着业务原文的；一边的主区域没画出来的（这一对作废，
// 很快再收一对，不进冷却）；对不上的字占了大半的。对不上的一个字、只在一边有的一块、对不上数组的表不再否决整页（见 lib/shape.js）。
// 这里不记业务原文：日志、统计里只有角色名、路径形态、结构位置、接口名、个数、毫秒。真正干活的函数都由边缘交进来。
const shapeLib = require('./shape');
const MAX_PAGES = 60; // 预收时每个角色最多走多少页
const SETTLE_AGAIN = 1500; // 一边没画完、重收一对时：两边都多等一会儿页面静止（毫秒；引擎那边最长等它自己的上限）
const MAX_GO = 2000; // 记下的“这一页上这么点 = 去那一页”最多多少条；多了丢最旧的
// 重收的那一对，真实的那一份（头一份也是它）元素还不到头一份的八成：它也还没画完。两份都没画完时两边结构一样，对照不出问题来——
// 这样的一对同样作废，不拿它发布一个没有列表的样子
const drawnEnough = (again, first) => shapeLib.weight(again.page && again.page.html) >= shapeLib.weight(first.page && first.page.html) * 0.8;

module.exports = function createRoleShapes(deps) {
  const D = deps;
  const retryMs = Number(deps.retryMs) > 0 ? Number(deps.retryMs) : 600000;
  const S = { shapes: new Map(), links: new Map(), knownUrls: new Map(), again: new Map(), go: new Map(), goBusy: new Set(), shell: '', shellNext: '', stats: { fill: 0, fillMs: 0, fillCalls: 0, fillFetch: 0, fillBind: 0, fillDoc: 0, built: 0, rejected: 0, precollected: 0, dropped: 0, goHit: 0, goLearned: 0, goDropped: 0, goTrouble: 0, reachTry: 0, reasons: Object.create(null) }, lastBuild: new Map(), templates: null, busy: false, liveAt: 0, lastEnd: 0, inflight: new Set(), bg: new Set(), reach: new Map(), reachUse: new Map() }; // reach、reachUse：直达兜底试过的（见 mayReach）
  const key = (role, sp) => String(role || '') + '\u0000' + sp;
  const name = (k) => String(k).replace('\u0000', ' ');
  // 这个人算在哪一组：登录结果里没有角色、按导航的样子分了组的（见 edge.js 的 collectPage），用那个；不然用登录结果里的角色。
  //   每一次都现读：按导航分组的人，他的组要等他这一回登录之后的第一页收完才有，也可能收着收着换了一组
  const roleOf = (actor) => String((actor && ((actor.nav && actor.nav.fp) || (actor.user && actor.user.role))) || '');
  const spOf = (full) => D.shape(String(full || '/').split('?')[0]);
  // 打开方式的键：路径形态 + 查询。编号不同、查询相同是同一种（编号取访客自己地址里的那一段）；
  // 样子里只记这个键，不记收样子那一次的完整地址（那是那个账号的东西）
  const vkey = (full) => { const parts = String(full || '/').split('?'); return D.shape(parts[0]) + (parts.length > 1 ? '?' + parts.slice(1).join('?') : ''); };
  const opt = (sp) => ({ shape: D.shape, apiName: (pn) => 'GET ' + D.shape(pn), pathShape: sp, tzMin: D.tzMin || 0, text: D.text === true }); // text：样子里认不认“页面自己写出来的字”（格式化过的数字、照一个值写出来的字），边缘的 RBI_SHAPE_TEXT
  const sameAccount = (a, b) => {
    const name = (x) => String((x && x.user && x.user.username) || '');
    return !a || !b || a === b || String(a.token || '') === String(b.token || '') || (!!name(a) && name(a) === name(b));
  };

  // ---------- 后台收样子给访客让路 ----------
  // 后台为抠样子再收的那几次（第一个来的人收完之后抠这一页；操作之后落地的一页；只是去了另一页的点击；模板账号预先收）都不挡访客，
  // 但会和访客紧接着的下一次收页抢同一个浏览器：录屏对比里撞上的一次，访客的收页从 2.5 秒变成 6 秒多。
  //   开门  访客拿到页面之后这么久（QUIET）没有新请求、也没有请求还没回，后台才开一次新的收页。
  //         已经有人挂着等这次收页的（同角色同页的第一个人触发的）：不等 QUIET，手里没有没回的请求就开
  //         每个后台任务总共最多等 GATE_MAX：访客一个接一个的时候照样收，样子不能一直抠不出来。
  //         等满了才开的那一次不再让路（不然每来一个访客就停一回，样子还是永远抠不出来）
  //   让路  一个后台任务收到一半，访客又来了：这一步收完就停（reason = yield），过 YIELD_WAIT 再试。
  //         不是抠不出来：不算拒绝，不动那条越等越长的阶梯
  //   叫停  开门之后才开的，访客紧接着要收页：那一次当场停下（见 bg、stopBackground），同样按让路算
  const QUIET = Number(deps.quietMs) > 0 ? Number(deps.quietMs) : 1500;
  const GATE_MAX = Number(deps.gateMs) > 0 ? Number(deps.gateMs) : 30000;
  const YIELD_WAIT = Number(deps.yieldMs) > 0 ? Number(deps.yieldMs) : 15000;
  //   等样子  同角色同页的第一个人触发了收样子，后来的人挂着等这一次（他等的就是它）。但不一直等：抠样子要连着收几遍（一边没画完还要
  //           再收一对），十来秒；等过 PARK 这么久还没收完，就照常为他收一页——访客真要用引擎，后台那一次当场让路（见 stopBackground）
  const PARK_MAX = Number(deps.parkMs) > 0 ? Number(deps.parkMs) : 1000;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const live = () => { for (const v of S.inflight) if (!v.parked) return true; return false; }; // 有访客的请求还没回，而且不是在等后台收页
  const waiting = () => { for (const v of S.inflight) if (v.parked) return true; return false; }; // 有访客挂着等某一次后台收页
  // 访客在用：有请求还没回，或者刚拿到页面不到 QUIET。已经有人挂着等的时候不算后一种——他等的就是这次收页，再让他多等这一段没有道理
  const visitors = () => live() || (!waiting() && Date.now() - S.liveAt < QUIET);
  // 开一次后台收页之前等访客空下来。budget = 这一次最多还能等多久（毫秒）。
  // 回 true：访客空下来了才开的（下面可以叫停）；false：等满了才开的（不再让路）
  async function gate(budget) {
    const until = Date.now() + Math.max(0, budget);
    while (visitors() && Date.now() < until) await pause(100);
    return !visitors();
  }
  // 开门之后访客又来过：让路
  function yieldTo(quietSince) { if (live() || S.liveAt > quietSince) throw Object.assign(new Error('visitors are using the engine'), { reason: 'yield' }); }
  // 一个后台任务的开门：每一步之前等访客空下来，总共最多等 GATE_MAX。
  //   步与步之间：开门之后访客又来过，下一步就不走了（让路）。这个任务等满过一回的（paid）除外：
  //   访客一个接一个的时候每一步都让，而下一回又从第一步重新开始，就永远走不到头
  //   T.quiet：上一步是访客空下来了才开的（true）还是等满了才开的（false，见 bg 的 firm）
  function task() {
    const t0 = Date.now(), self = { quiet: true, paid: false, since: 0 };
    self.gate = async () => { self.quiet = await gate(GATE_MAX - (Date.now() - t0)); self.paid = self.paid || !self.quiet; self.since = Date.now(); };
    self.giveWay = () => { if (!self.paid) yieldTo(self.since); };
    return self;
  }
  // 一次访客请求的开始（边缘那边把整个 pageFor 包在里面）。
  //   park()：这个请求在等某一次后台收页——他等的就是它，不算“访客在用”；他来的时候记的那一笔撤回（别人后来的那一笔留着）。
  //   不这样的话就成了后台等访客、访客等后台，只能靠 GATE_MAX 解围（实测“角色样子”那条用例因此慢了 70 秒）
  //   end()：请求结束了，记一笔
  function begin() {
    const me = { parked: false, before: S.liveAt };
    S.inflight.add(me);
    S.liveAt = Date.now();
    return {
      park: () => { me.parked = true; if (!live()) S.liveAt = Math.max(me.before, S.lastEnd); },
      unpark: () => { me.parked = false; S.liveAt = Date.now(); }, // 不等了、自己要用引擎：从这一刻起他是“在用”的访客，别的后台收页照常让着他
      end: () => { S.inflight.delete(me); S.lastEnd = S.liveAt = Date.now(); },
    };
  }
  // 后台的一次收页：记下怎么叫停它。访客的请求真要用引擎的那一刻（边缘那边收页之前调 stopBackground），
  // 正在收的那一个停下、页马上放开。停下的那一次按让路算（reason = yield）。
  // 只有“开门”不够：访客停了刚过 QUIET 再点，后台那一步已经开跑了，照旧和他的收页抢（录屏对比里 6.6 秒降到 4.1 秒，剩下的是这一步）
  // firm：等满了才开的（见 gate），不带叫停的句柄
  async function bg(actor, full, actions, perturb, opts, firm) {
    if (firm) return D.collect(actor, full, actions, perturb, opts);
    const h = { abort: null, aborted: false };
    S.bg.add(h);
    try { return await D.collect(actor, full, actions, perturb, Object.assign({}, opts || {}, { stop: h })); }
    catch (e) { if (h.aborted) throw Object.assign(new Error('stopped for a visitor'), { reason: 'yield' }); throw e; }
    finally { S.bg.delete(h); }
  }
  function stopBackground() { for (const h of S.bg) { h.aborted = true; if (h.abort) { try { h.abort(); } catch (e) {} } } }

  // ---------- 小工具 ----------
  function noteLinks(role, list) {
    const set = S.links.get(role) || new Set();
    let grew = false;
    for (const sp of list || []) if (!set.has(sp)) { set.add(sp); grew = true; }
    if (grew) { S.links.set(role, set); D.changed(); }
    return grew;
  }
  // 一份收下来的页面里的站内链接；再加上这一页本身（他看过的页，下次直接输地址来也给）
  function rememberUrl(rawUrl) {
    const clean = String(rawUrl || '').split(/[?#]/)[0];
    if (!clean || !clean.startsWith('/')) return;
    const sp = D.shape(clean);
    if (!sp || !sp.includes('*')) return;
    let set = S.knownUrls.get(sp);
    if (!set) { set = new Set(); S.knownUrls.set(sp, set); }
    if (set.size < 16) set.add(clean);
  }
  function findSiblingUrl(html, sp, mine) {
    const fromPage = hrefs(html).find((h) => D.shape(h.split('?')[0]) === sp && h.split('?')[0] !== mine);
    if (fromPage) return fromPage.split('?')[0];
    const known = S.knownUrls.get(sp);
    if (known) for (const u of known) if (u !== mine) return u;
    return null;
  }
  const pageLinks = (htmlText, landed) => {
    const raw = hrefs(htmlText);
    for (const h of raw) rememberUrl(h);
    if (landed) rememberUrl(landed);
    return raw.map(D.shape).concat(landed ? [spOf(landed)] : []);
  };
  function hrefs(htmlText) {
    const out = [];
    const re = /href="([^"]*)"/g;
    let m;
    while ((m = re.exec(String(htmlText || ''))) && out.length < 3000) {
      let h = m[1];
      try { h = decodeURIComponent(shapeLib.unescape(h)); } catch (e) { h = shapeLib.unescape(h); }
      if (h.startsWith('/') && !h.startsWith('//') && !/[\\\s]/.test(h)) out.push(h.split('#')[0]);
    }
    return out;
  }
  // 抠不出来：这一页退回按人收，过一阵再试（wait = 过多久）。
  //   一边没画完（unfinished）：不是这一页抠不了，是这一对没收好——不进那一段冷却，很快就再收一对；连着几回都是这样才越等越久
  //   已经有能用的样子时（多半是带着操作之后落地的那一份没抠成）：不动它
  const PAIR_TROUBLE = new Set(['unfinished', 'css', 'api-url', 'apis']); // 这一对没收集好：一边没画完；样式两边不一样、接口的个数或地址对不上（多半是连着收、收得太早，样式和请求还没齐）。不是这一页抠不了
  function fail(skey, e) {
    const reason = e && e.reason ? String(e.reason) : 'error';
    const prev = S.shapes.get(skey);
    if (reason === 'yield') { // 让路（见上面“后台收样子给访客让路”）：不是抠不出来。不算拒绝、不动那条阶梯，过一会儿再来
      if (!(prev && prev.ok)) S.shapes.set(skey, { fail: { reason, at: Date.now(), wait: YIELD_WAIT }, at: Date.now() });
      if (D.debug) D.log('shape postponed (visitors are using the engine):', name(skey));
      return;
    }
    let wait = retryMs;
    const pair = PAIR_TROUBLE.has(reason);
    const hugeUnfinished = reason === 'unfinished' && /(?:kids|el|size)=(\d+)/.test(String((e && e.info) || '')) && Number(RegExp.$1) >= 500;
    if (hugeUnfinished) { const n = Math.min(7, (S.again.get(skey) || 0) + 1); S.again.set(skey, n); wait = Math.min(retryMs, 60000 * Math.pow(5, n - 1)); } // 超大动态页（如地图 3721 节点）直接熔断冷却（60s→5m→30m），避免每 5s 后台重抠抢浏览器
    else if (pair) { const n = Math.min(7, (S.again.get(skey) || 0) + 1); S.again.set(skey, n); wait = Math.min(retryMs, 5000 * Math.pow(3, n - 1)); } // 5 秒、15 秒、45 秒……最长跟别的重试一样
    else S.again.delete(skey);
    S.stats.rejected++;
    S.stats.reasons[reason] = (S.stats.reasons[reason] || 0) + 1;
    const line = [reason === 'unfinished' ? 'shape unfinished (another pair will be collected):' : pair ? 'shape rejected (the pair was not collected well; another pair will be collected):' : 'shape rejected:', name(skey), 'reason=' + reason, 'at=' + String((e && e.at) || '-').slice(0, 80), e && e.ms !== undefined ? 'ms=' + e.ms : '', e && e.info ? String(e.info).slice(0, 700) : '-', e && e.api !== undefined ? 'api=' + String(e.api).slice(0, 120) : '', pair ? 'again-in=' + Math.round(wait / 1000) + 's' : ''].filter(Boolean).join(' ');
    if (prev && prev.ok) { D.log('shape kept (a later pair did not work):', line); return; }
    D.log(line);
    for (const more of (e && e.more) || []) D.log(more.slice(0, 700));
    S.shapes.set(skey, { fail: { reason, at: Date.now(), wait }, at: Date.now() });
    D.changed();
  }
  function ok(skey, sh) {
    sh.at = Date.now();
    S.shapes.set(skey, { ok: true, shape: sh, at: Date.now() });
    S.stats.built++;
    S.again.delete(skey);
    noteLinks(sh.role, sh.links);
    D.log('shape ready:', name(skey), 'slots=' + sh.stats.slots, 'lists=' + sh.stats.lists, 'dropped=' + sh.stats.dropped, 'clocks=' + (sh.stats.clocks || 0), 'cuts=' + (sh.stats.cuts || 0), 'dates=' + (sh.stats.dates || 0), 'blank=' + (sh.stats.blanked || 0), 'tables=' + (sh.stats.tables || 0), 'apis=' + sh.apis.length, 'ms=' + (sh.ms || 0));
    D.changed();
  }
  // 一份收下来的页 → 抠样子用的记录。登录结果当成最后一个“接口”：导航上的显示名取不到「当前用户」接口时，绑到这里
  function mkRecord(actor, got, role) {
    const user = (actor && actor.user) || {};
    return shapeLib.makeRecord({ role: role !== undefined ? role : roleOf(actor), path: got.landed, page: got.page, star: D.star,
      calls: (got.record || []).concat([{ url: shapeLib.LOGIN_API, body: JSON.stringify(got.login || { display_name: String(user.display_name || ''), username: String(user.username || ''), role: String(user.role || '') }) }]) }); // got.login：换了数据收的那一份里，登录结果的假值
  }
  // 两份的接口按先后对齐（同一个接口：路径形态、查询里参数的名字都相同）。换了数据的那一份自己多取的接口（它那边起的轮询、预取）
  // 去掉。真实的这一份取了、另一份没取的：多半是那一页没画完——照旧对不上（见 lib/shape.js 的 recipeOf），很快再收一对
  function trimCalls(A, B) {
    const ra = A.record || [], rb = B.record || [];
    if (ra.length === rb.length || !ra.length || !rb.length || ra.length * rb.length > 40000) return B;
    const idOf = (c, landed) => (c.url === shapeLib.LOGIN_API ? shapeLib.LOGIN_API : shapeLib.apiIdentity(shapeLib.urlTpl(c.url, landed, D.star)));
    const ia = ra.map((c) => idOf(c, A.landed)), ib = rb.map((c) => idOf(c, B.landed));
    const n = ia.length, m = ib.length, W = m + 1, L = new Uint32Array((n + 1) * W); // 最长的公共次序
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * W + j] = ia[i] === ib[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    if (L[0] !== n) return B; // 真实的这一份有接口另一份没取
    const keep = [];
    for (let i = 0, j = 0; i < n && j < m;) { if (ia[i] === ib[j]) { keep.push(j); i++; j++; } else j++; } // 整份都在另一份里：另一份多出来的跳过去
    if (keep.length === m) return B;
    D.log('shape: the collection with other data fetched ' + (m - keep.length) + ' more API(s) on its own, dropped:', spOf(A.landed).slice(0, 60));
    return Object.assign({}, B, { record: keep.map((j) => rb[j]) });
  }
  // 两份 → 样子。这一份的接口地址按这一次记下（recipes）
  function fromPair(actorA, A, actorB, B, mode, sp, role) {
    const a = mkRecord(actorA, A, role), b = mkRecord(actorB, trimCalls(A, B), role);
    if (mode === 'pair' && sameAccount(actorA, actorB)) throw Object.assign(new Error('two accounts needed'), { reason: 'accounts' }); // 两个账号的做法：两份得真是两个账号的
    if (mode === 'single' && !B.perturbed) throw Object.assign(new Error('second collection was not collected with other data'), { reason: 'unperturbed' });
    const opts = mode === 'single' ? Object.assign(opt(sp), { perturbed: true }) : opt(sp);
    let sh;
    const t0 = Date.now();
    try { sh = shapeLib.extract(a, b, mode, opts); sh.ms = Date.now() - t0; }
    catch (e) { // 抠不出来：把这一页还有哪几处拦着一并找出来（只记结构位置和元数据），页照样不共用
      if (e) e.ms = Date.now() - t0;
      // 行里对不上的（real）：抹掉哪一处也还是它，不重复抠；占得太久的（slow）也是
      if (e && e.reason && e.reason !== 'accounts' && e.reason !== 'unperturbed' && e.reason !== 'unfinished' && e.reason !== 'blank' && e.reason !== 'slow' && !e.real) { try { e.more = shapeLib.probe(a, b, mode, opts).slice(1, 5).map((x) => '  also: ' + x.reason + ' @' + String(x.at || '-').slice(0, 60) + ' ' + String(x.info || '')); } catch (e2) {} }
      if (D.profile) D.profile(() => shapeLib.extract(a, b, mode, opts), sp); // 排查用：放在性能剖析器里再跑一遍，只记哪些函数用了多少毫秒
      throw e;
    }
    if (D.profile) D.profile(() => shapeLib.extract(a, b, mode, opts), sp);
    sh.recipe = { key: vkey(a.path) };
    sh.recipes = {};
    sh.recipes[sh.recipe.key] = sh.apis.map((x) => x);
    return sh;
  }
  // 这一次的接口地址能不能挂在已有的样子上：接口要一样（路径、查询的名字都相同），只是查询的值不同
  function addVariant(sh, got) {
    if (sh.apis.some(shapeLib.hasAcct)) return false; // 接口地址里嵌着账号编号的样子：别的地址不接
    const seen = new Map();
    for (const c of got.record || []) if (!seen.has(c.url)) seen.set(c.url, c);
    const urls = [...seen.keys()];
    if (urls.length !== sh.apis.length) return false;
    const tpl = urls.map((u) => shapeLib.urlTpl(u, got.landed, D.star));
    if (!tpl.every((t, i) => shapeLib.apiIdentity(t) === shapeLib.apiIdentity(sh.apis[i]))) return false;
    sh.recipes[vkey(got.landed)] = tpl;
    D.changed();
    return true;
  }

  // ---------- 填 ----------
  // json[k] = 这个访客自己的凭证取回的第 k 个接口答复。接口地址里的槽要先取到别的接口，所以可能要走几遍
  async function fill(actor, full, sh, held) {
    const t0 = Date.now();
    const pathSegs = shapeLib.segsOf(full);
    const json = [];
    const recipes = sh.recipes[vkey(full)] || [];
    const missing = (tpl) => tpl.some((s) => s && typeof s === 'object' && s.k !== undefined && [s.k, ...(s.alt || []).map((x) => x[0])].some((k) => json[k] === undefined));
    let pending = sh.needed.filter((k) => recipes[k]); // 这一页的接口地址里没有的接口：不取，它的槽留空
    for (let pass = 0; pending.length && pass < 5; pass++) {
      const ready = pending.filter((k) => !missing(recipes[k])); // 这一轮能取的：接口地址里要用到的答复都已经有了
      if (!ready.length) break;
      for (const k of ready) pending.splice(pending.indexOf(k), 1);
      await Promise.all(ready.map(async (k) => {
        if (recipes[k].length === 1 && recipes[k][0] === shapeLib.LOGIN_API) { json[k] = D.loginJson(actor); return; }
        const url = shapeLib.resolveUrl(recipes[k], pathSegs, json);
        if (url === null) return; // 取不到地址：这个接口不取，它的槽留空
        S.stats.fillCalls++; // 填样子时向源站取了一次数据（核对用：过了短缓存再打开，新收是 0、这个数要涨）
        json[k] = await D.fetch(actor, url, held);
      }));
    }
    const tFetch = Date.now(), ms = {};
    const page = shapeLib.fillShape(sh, { json, pathSegs, scrub: D.scrub, ms });
    if (page.unbound) throw Object.assign(new Error('slots cannot be filled for this person'), { reason: 'unbound' }); // 这个人的数据说不清怎么填进样子：不留一张缺字的页
    S.stats.fill++;
    S.stats.fillMs += Date.now() - t0;
    S.stats.fillFetch += tFetch - t0; S.stats.fillBind += ms.bind; S.stats.fillDoc += ms.doc; // 填页的时间里取数、绑槽、拼文档各占多少（毫秒，加在一起；压缩在发的那一头，不在这里）。路 B 探路先量这个
    const _skey = key(roleOf(actor), spOf(full));
    const _st = S.shapes.get(_skey);
    return Object.assign(page, { ok: true, path: full, held: !!held, filled: true, _shapeKey: _skey + '@' + ((_st && _st.at) || 0) });
  }

  // ---------- 预取 ----------
  // 访客可能要去某一页（固定脚本：鼠标指着链接），边缘先把这一页填好、按人留在短缓存里，他真点的时候直接换上来（见 edge.js 的 warmPage）。
  //   只填样子已经有了、这次地址也记下过接口地址的页：不收页、不等正在收的样子、不碰后台（不占收页的名额，也不让谁让路）
  //   回 null = 这一页预取不了，他真点的时候照常
  function warm(actor, full, held, d) {
    const st = S.shapes.get(key(roleOf(actor), spOf(full)));
    if (!st || !st.ok || !st.shape.recipes[vkey(full)]) return null;
    return Promise.resolve().then(() => d.filled(() => fill(actor, full, st.shape, held)));
  }

  // ---------- 访客要某一页（没有点击、输入要重放）----------
  //   deps.perPerson(rec, why)   按人收页（现在的做法），rec.job 交回这一次的任务。why = 为什么没收成填的（只有叫法，边缘记个数：见 edge.js 的 stats.captured）
  //   deps.direct(why)           不进缓存直接收（样子绑不上这个人的数据时）
  //   deps.filled(make)     填好的页，按人短时间留着
  // 返回的就是这几个给的（带缓存的那一份）
  async function page(actor, full, held, d, visitor) { // visitor = 这一次访客请求的记号（见 begin），没有就是别的来路
    const role = roleOf(actor), sp = spOf(full), skey = key(role, sp);
    const unknown = !role && D.roleLater; // 他的组要等他这一页收完才有（见 roleOf）：这一页不找样子——“没角色”那一组里放的是别人的
    for (let round = 0; round < 3; round++) {
      const st = unknown ? undefined : S.shapes.get(skey);
      if (st && st.redirect) return d.perPerson(undefined, 'redirect'); // 源站把这一页带到别处（别的页、登录页）：这一页没有自己的样子
      if (st && st.ok) {
        if (st.shape.recipes[vkey(full)]) return d.filled(() => fill(actor, full, st.shape, held).catch((e) => { if (e && e.reason === 'unbound') return d.direct('unbound'); throw e; })); // 绑不上：退回按人收页
        // 样子有了，这次地址（查询不同）的接口地址还没记：为他收一次，顺手记下
        const rec = {};
        const first = d.perPerson(rec, 'novariant');
        first.then(() => { if (rec.job && rec.job.page) addVariant(st.shape, { landed: rec.job.landed || full, record: rec.job.record ? [...rec.job.record.values()] : [] }); }, () => {});
        return first;
      }
      if (st && st.pending) { // 同角色同页正在收样子：等这一次，不各自再占一个收页名额。他等的就是这一次：不算访客在用
        if (visitor) visitor.park();
        const done = await Promise.race([st.pending.then(() => true, () => true), pause(PARK_MAX).then(() => false)]); // 最多等 PARK_MAX（见上）
        if (!done && S.shapes.get(skey) === st) { if (visitor) visitor.unpark(); return d.perPerson(undefined, 'pending'); } // 还没收完：不陪它了，照常为他收一页
        continue;
      }
      if (st && st.fail && Date.now() - st.fail.at < (st.fail.wait || retryMs)) return d.perPerson(undefined, 'failed'); // 抠不干净、或者上一对没画完：退回按人收页，过一阵再试
      // 这个角色、这一页还没有样子：第一个来的人照常为他收一页；同时起一次收样子，别人等这一次
      const rec = {};
      const entry = { pending: null, at: Date.now() };
      const first = d.perPerson(rec, unknown ? 'unknown' : 'first');
      const own = () => key(roleOf(actor), sp); // 记在哪一组：按他收完那时候的组（按导航分组的人这时候才有，也可能收着收着换了一组）
      entry.pending = first.then(() => {
        const now = own();
        if (now !== skey && S.shapes.get(skey) === entry) S.shapes.delete(skey); // 等这一次的人到新的那一组里去找
        if (!rec.job || !rec.job.page) return null; // 他拿到的是短缓存里的那一份（边缘没有重新收）：没有新的记录可抠
        if (spOf(rec.job.landed || full) !== sp) { S.shapes.set(now, { redirect: spOf(rec.job.landed), at: Date.now() }); return null; } // 样子只记它真正收下来的那一页
        if (unknown) { // 组还没有的人：收完这一页他还是没有组（页上没有导航）——不抠，抠出来也没有谁用。有组了：这一对只记在他那一组下面；那一组已经有样子、或者正收着，就不重复收
          if (!roleOf(actor)) return null;
          const st2 = S.shapes.get(now);
          if (st2 && (st2.ok || st2.pending || st2.redirect)) return null;
          S.shapes.set(now, entry);
        }
        return build(actor, now, sp, { landed: rec.job.landed || full, page: rec.job.page, record: rec.job.record ? [...rec.job.record.values()] : [] });
      }).then((sh) => {
        const now = own();
        if (sh) return ok(now, sh);
        if ((S.shapes.get(now) || {}).redirect) return; // 源站把这一页带到了别处：记下的是它
        if (S.shapes.get(now) === entry) S.shapes.delete(now); // 没有新的记录可抠：不算抠失败（不进那一段冷却）。这一页当作还没有人来过，下回有人重新收了这一页再抠
      }, (e) => fail(own(), e));
      if (!unknown) S.shapes.set(skey, entry); // 组还没有的人：别的人不等这一次（他们收完各自的页才有各自的组）
      return first;
    }
    return d.perPerson(undefined, 'pending'); // 等了三轮都还在收样子：照常为他收一页
  }

  // 只有一个账号：用新的浏览器上下文再收一次（每次收页都是新上下文，收完即关），两份对照着抠
  async function build(actor, skey, sp, A) {
    const a = mkRecord(actor, A);
    noteLinks(roleOf(actor), pageLinks(A.page.html, A.landed));
    const T = task(); // 后台收页给访客让路（见上面）
    let B;
    rememberUrl(A.landed);
    if (a.stars.length) {
      // 带编号的路径：优先从本页或历史列表页记忆（S.knownUrls）中找另一个同形态具体路径；
      // 若全租户确实只有 1 条记录，则回退单 URL 数据扰动对照（仍经 fromPair 零残留严检，绝不破安全红线）
      const mine = A.landed.split('?')[0];
      const other = findSiblingUrl(A.page.html, sp, mine);
      await T.gate();
      B = await bg(actor, other || A.landed, [], true, null, !T.quiet);
      return fromPair(actor, A, actor, B, 'single', sp);
    }
    await T.gate();
    B = await bg(actor, A.landed, [], true, null, !T.quiet);
    try { return fromPair(actor, A, actor, B, 'single', sp); }
    catch (e) {
      if (!e || e.reason !== 'unfinished') throw e;
      // 一边没画完（多半是数据还没回来就拍了）：这一对作废，同样地再收一对，两边都多等一会儿页面静止。
      // 每收一次之前看一眼访客：开门之后他来过，后半段就不收了（让路）
      T.giveWay(); await T.gate();
      const A2 = await bg(actor, A.landed, [], false, { settle: SETTLE_AGAIN }, !T.quiet);
      if (spOf(A2.landed) !== sp || !drawnEnough(A2, A)) throw e; // 再收的这一份也还没画完：这一对同样作废
      T.giveWay(); await T.gate();
      const B2 = await bg(actor, A2.landed, [], true, { settle: SETTLE_AGAIN }, !T.quiet);
      D.log('shape: one side was not drawn yet, collected another pair:', name(skey));
      return fromPair(actor, A2, actor, B2, 'single', sp);
    }
  }

  // ---------- 这个人操作之后落地的一页（只给他看的整页）----------
  // 骨架和已有样子相同：不把这张整页留下当样子。骨架不同，或者这个角色还没有这一页的样子：另找时间收一次来抠，不挡他。
  // 点了还在这页、页面上多了一块的（对话框、下拉）：这一页本身没变，不拿开着那一块的页面当这一页的样子（见下）
  function noteAction(actor, job) {
    if (!job || !job.page || !job.landed) return;
    const role = roleOf(actor), sp = spOf(job.landed), skey = key(role, sp);
    if (sp === D.shape(D.SITE.loginPath)) return;
    noteGo(actor, job); // 这个操作只是去了另一页：记下来（见下）
    noteLinks(role, pageLinks(job.page.html, job.landed));
    const st = S.shapes.get(skey);
    const got = { landed: job.landed, page: job.page, record: job.record ? [...job.record.values()] : [] };
    if (st && st.ok) {
      if (!st.shape.recipes[vkey(job.landed)]) addVariant(st.shape, got);
      if (shapeLib.skelOfHtml(job.page.html) === shapeLib.skelOfShape(st.shape)) return;
    }
    // 点了还在这页，人手上是填好的页面、点之前对过骨架（对上了才重放的）：这一页本身没变，是他点开了页面上的一块。什么都不做
    const samePage = sp === spOf(job.pagePath);
    if (st && st.ok && samePage && job.precheck && !job.drop) return;
    const last = S.lastBuild.get(skey);
    if (last && Date.now() - last < 60000) return;
    S.lastBuild.set(skey, Date.now());
    const base = job.pagePath, actions = job.actions || [], A2 = got;
    // 带编号的路径：同一个编号的两份分不清，找另一个编号的页面来对照（不用再走一遍操作）
    const starred = shapeLib.segsOf(A2.landed.split('?')[0]).some(D.star);
    const mine = A2.landed.split('?')[0];
    rememberUrl(A2.landed);
    const other = starred ? findSiblingUrl(A2.page.html, sp, mine) : null;
    if (starred && !other) return;
    const T = task(); // 后台收页给访客让路（见上面）
    Promise.resolve()
      // 落在别的页：再走一遍他刚才的操作，收第二份（换了数据）。还在这页、又没对过骨架（或者对不上：这一页本身变了）：
      // 不带着他的操作收，收两份干净的页面来对照——对不上时给他的那一张真实页面就是其中的一份
      .then(async () => {
        await T.gate();
        if (!samePage) return { A: A2, B: await bg(actor, starred ? other : base, starred ? [] : actions, true, null, !T.quiet) };
        const A = job.drop ? A2 : await bg(actor, base, [], false, null, !T.quiet);
        T.giveWay(); await T.gate(); // 收完第一份访客又来了：第二份不收了
        return { A, B: await bg(actor, base, [], true, null, !T.quiet) };
      })
      .then(({ A, B }) => {
        if (spOf(B.landed) !== sp) throw Object.assign(new Error('landed elsewhere on replay'), { reason: 'replay' });
        const sh = fromPair(actor, A, actor, B, 'single', sp);
        if (samePage && st && st.ok && shapeLib.skelOfShape(sh) === shapeLib.skelOfShape(st.shape)) { D.log('shape kept (the page itself did not change; the click only opened something on it):', name(skey)); return; } // 两份干净的跟手里的样子骨架一样：页面没变
        if (st && st.ok) { sh.recipes = Object.assign({}, st.shape.recipes, sh.recipes); } // 别的地址记下的接口地址留着
        ok(skey, sh);
      })
      .catch((e) => fail(skey, e));
  }

  // ---------- 这个操作只是去了另一页（引擎仓库 docs/next.md “验收过了再改点击”）----------
  // 骨架的指纹：两段 32 位加长度。只用来比“是不是同一个骨架”，不存骨架本身
  function skelId(skel) {
    const s = String(skel || '');
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = ((h1 ^ c) * 16777619) >>> 0; h2 = (h2 * 31 + c) >>> 0; }
    return h1.toString(16) + '-' + h2.toString(16) + '-' + s.length.toString(16);
  }
  // 一串操作的名字：只有点按（按结构位置）、按键。带了输入的值的不记——那是访客打的字，可能是业务内容
  function goSig(list) {
    if (!Array.isArray(list) || !list.length || list.length > 8) return null;
    const parts = [];
    for (const a of list) {
      if (!a || a.value !== undefined) return null;
      if (a.kind === 'key') parts.push('k' + String(a.key || '').slice(0, 12));
      else if (a.kind === 'click' && typeof a.path === 'string') parts.push('c' + a.path.slice(0, 120));
      else return null;
    }
    return parts.join('|');
  }
  const goKey = (role, base, sig) => role + '\u0000' + spOf(base) + '\u0000' + sig;
  // 记：他重放之后落在另一页，那一页已有样子，落地页的骨架跟样子的一样（操作没改骨架），过程中没有写接口（调用处已经看过）。
  // 再用换了数据的那一份把同样的操作走一遍（只读）：还落在同一页、骨架还是那样，才说明去哪儿不随数据变。记下这一条
  function noteGo(actor, job) {
    const base = job.pagePath, to = job.landed, role = roleOf(actor);
    const no = (why) => { if (D.debug) D.log('click not learnable:', why, typeof base === 'string' ? name(key(role, spOf(base))).slice(0, 80) : '-'); };
    if (typeof to !== 'string' || !to || !job.precheck || job.drop || to === base || typeof base !== 'string') { no(to === base ? 'stays on the page' : !job.precheck ? 'not on a filled page' : 'no landing page'); return; } // 没换页；他手上的不是填好的页面；操作没重放
    if (to.length > 300 || to.length > 0 && shapeLib.segsOf(to.split('?')[0]).some(D.star)) { no('number in the landing path'); return; } // 带编号的落地页：编号多半来自他点的那一行，因人而异
    const sig = goSig(job.actions);
    if (!sig) { no('typed text in it, or no structural position'); return; }
    const gk = goKey(role, base, sig);
    if (S.go.has(gk) || S.goBusy.has(gk)) return;
    const lt = S.shapes.get(key(role, spOf(to)));
    if (!(lt && lt.ok && lt.shape.recipes[vkey(to)])) { no('the landing page has no usable shape yet'); return; } // 落地的那一页还没有能用的样子：照旧按人收
    const skel = shapeLib.skelOfShape(lt.shape);
    if (shapeLib.skelOfHtml(job.page.html) !== skel) { no('the click changed the skeleton'); return; }
    const hs = skelId(job.precheck);
    S.goBusy.add(gk);
    Promise.resolve()
      .then(async () => { const T = task(); await T.gate(); return bg(actor, base, job.actions, true, null, !T.quiet); }) // 后台的那一次也给访客让路
      .then((B) => {
        if (!B || B.landed !== to || shapeLib.skelOfHtml(B.page.html) !== skel) { // 换了数据就不去那儿了（或者去了别处、骨架不一样）：不记
          D.log('click not learned (with other data it did not only open that page):', name(key(role, spOf(base))).slice(0, 80), B ? 'landed=' + spOf(B.landed).slice(0, 60) + ' same-skeleton=' + (shapeLib.skelOfHtml(B.page.html) === skel) : 'no page');
          return;
        }
        if (S.go.size >= MAX_GO) S.go.delete(S.go.keys().next().value);
        S.go.set(gk, { to, hs, at: Date.now() });
        S.stats.goLearned++;
        D.log('click learned (it only opens a page that has a shape):', name(key(role, spOf(base))), '->', spOf(to).slice(0, 80), 'sig=' + sig.slice(0, 100));
        D.changed();
      })
      .catch((e) => { if (e && e.reason === 'yield') return; S.stats.goTrouble++; D.log('click not learned (the collection with other data failed):', name(key(role, spOf(base))).slice(0, 80)); }) // 给访客让路停下的那一次不算
      .then(() => S.goBusy.delete(gk));
  }
  // 用：同角色的人这么点。他手上那一页的骨架跟记下时的不一样（这一页的样子重新抠过）：这一条作废，照旧为他重放。
  // 去的那一页现在没有能用的样子：也不拦，照旧为他重放（那一条留着）
  function whereTo(actor, full, list, pre) {
    const sig = goSig(list);
    if (!sig || !pre) return null;
    const gk = goKey(roleOf(actor), full, sig), g = S.go.get(gk);
    if (!g) return null;
    if (skelId(pre) !== g.hs) { S.go.delete(gk); S.stats.goDropped++; D.changed(); return null; }
    const lt = S.shapes.get(key(roleOf(actor), spOf(g.to)));
    if (!(lt && lt.ok && lt.shape.recipes[vkey(g.to)])) return null;
    S.stats.goHit++;
    return g.to;
  }

  // ---------- 给不给这一页 ----------
  // 先看这个角色：有这一页的样子，或者从自己的页面上走得到（链接在已收过、已填好的页面上）；再看清单（调用方看）
  function reachable(role, sp) {
    if (S.shapes.has(key(role, sp))) return true;
    const set = S.links.get(String(role || ''));
    return !!(set && set.has(sp));
  }

  // ---------- 没走过的页，直接输地址来 ----------
  // 清单里有、这个角色却哪都没有链接通到它（他没走过）：照旧不给。开着直达兜底（RBI_REACH，见 edge.js 的 pageAllowed）才放他进来按人收一次——
  // 用的是他自己的凭证，源站给不给是源站的事；收成了，这一页就是他走过的页（见 notePage），以后照常。
  //   同一条路径试过一次、这一页还没因此变成他走得到的（多半没收成）：一段时间里不再试。每个角色每分钟最多试几次。
  //   不让它变成绕过清单的路：清单外的照旧不给（调用处先看清单）；预取、点按不走这里
  const REACH_WAIT = Number(deps.reachWaitMs) > 0 ? Number(deps.reachWaitMs) : 30000, REACH_WINDOW = Number(deps.reachWindowMs) > 0 ? Number(deps.reachWindowMs) : 60000, REACH_MAX = Number(deps.reachMax) > 0 ? Number(deps.reachMax) : 3;
  function mayReach(role, sp) { // 这个角色这一回可以直接试这一页吗（试了记一笔）
    const now = Date.now(), last = S.reach.get(key(role, sp));
    if (last && now - last < REACH_WAIT) return false; // 刚试过，这一页还不是他走得到的：等一阵
    const used = (S.reachUse.get(role) || []).filter((t) => now - t < REACH_WINDOW);
    if (used.length >= REACH_MAX) return false; // 这个角色这一分钟里试得够多了
    used.push(now);
    S.reach.set(key(role, sp), now);
    S.reachUse.set(role, used);
    S.stats.reachTry++;
    return true;
  }
  function reachFailed(role, sp) { // 直达兜底这一次没收成：这一页不能因此就算他走过的。样子那边的记录是这一次建的，撤掉；试过的那一笔留着（等一段再试）
    const last = S.reach.get(key(role, sp)), st = S.shapes.get(key(role, sp));
    if (last && st && st.fail && st.at >= last) S.shapes.delete(key(role, sp));
  }

  // ---------- 配了模板账号的角色：有人来之前收一遍 ----------
  // 模板账号由边缘进程的环境变量提供，一对角色一组。边缘自己向源站换凭证，收完放手；凭证、账号都不进日志、清单、样子
  async function precollect() {
    if (S.busy || !S.templates) return 0;
    S.busy = true;
    let done = 0;
    try {
      for (const [role, accounts] of Object.entries(S.templates)) {
        const todo = (sp) => { const st = S.shapes.get(key(role, sp)); return !(st && (st.ok || st.pending || (st.fail && Date.now() - st.fail.at < (st.fail.wait || retryMs)))); };
        const start = D.pagesFor(role).map(D.shape).filter((sp) => sp !== D.shape(D.SITE.loginPath));
        if (!start.some(todo)) continue; // 这个角色的页都有了：不去换凭证
        const actors = [];
        for (const acct of (Array.isArray(accounts) ? accounts.slice(0, 2) : [])) {
          const a = await D.templateLogin(role, acct);
          if (a) actors.push(a);
        }
        if (!actors.length) { D.log('template role skipped (login did not give this role):', role.slice(0, 40)); continue; }
        const both = (sp, A, B) => (actors[1] ? fromPair(actors[0], A, actors[1], B, 'pair', sp, role) : fromPair(actors[0], A, actors[0], B, 'single', sp, role));
        // 一对里有一边没画完：这一对作废，再收一对（两边同样等页面静止，都多等一会儿）。再收的一对还是没画完才交出去
        const pairAgain = async (sp, first, A, B, pB) => {
          try { return await both(sp, A, B); }
          catch (e) { if (!e || e.reason !== 'unfinished') throw e; }
          const slow = { settle: SETTLE_AGAIN };
          const A2 = await collect(actors[0], first, 'A', false, slow);
          if (spOf(A2.landed) !== sp) return { redirect: spOf(A2.landed) };
          if (!drawnEnough(A2, A)) throw e; // 再收的这一份也还没画完：这一对同样作废
          const B2 = await collect(actors[1] || actors[0], pB, 'B', !actors[1], slow);
          D.log('shape: one side was not drawn yet, collected another pair:', name(key(role, sp)));
          return both(sp, A2, B2);
        };
        const found = new Map(); // 带编号的形态 → 这次收下来的页面上指向它的链接（甲、乙各一组）
        // 接下来要收的页：只从这个角色自己的页面上走得到的地方来（清单里有的），和访客能走到的一致。
        // 清单是照着别的角色学出来的，不能拿它当这个角色的页面清单
        const queue = [], queued = new Set();
        const add = (sp) => { if (!queued.has(sp) && sp !== D.shape(D.SITE.loginPath)) { queued.add(sp); queue.push(sp); } };
        const collect = async (actor, p, who, perturb, opts) => {
          const T = task();
          await T.gate(); // 预先收也给访客让路
          const got = await bg(actor, p, [], !!perturb, opts, !T.quiet);
          for (const h of hrefs(got.page.html)) {
            const clean = h.split('?')[0], sp = D.shape(clean);
            if (sp.includes('*')) { const g = found.get(sp) || { A: [], B: [] }; if (!g[who].includes(clean) && g[who].length < 20) g[who].push(clean); found.set(sp, g); }
            else if (D.offered(sp)) add(sp);
          }
          return got;
        };
        for (const sp of start) add(sp);
        for (let budget = MAX_PAGES; queue.length && budget > 0; budget--) {
          const sp = queue.shift(), skey = key(role, sp);
          if (!todo(sp)) continue;
          const entry = { pending: null, at: Date.now() };
          S.shapes.set(skey, entry);
          entry.pending = (async () => {
            const A = await collect(actors[0], sp, 'A');
            if (spOf(A.landed) !== sp) return { redirect: spOf(A.landed) }; // 源站把这一页带到了别处（多半是登录页：凭证没被页面认）：这一页没有自己的样子
            let B;
            try { B = await collect(actors[1] || actors[0], sp, 'B', !actors[1]); } catch (e) { throw Object.assign(e instanceof Error ? e : new Error('collect failed'), { reason: (e && e.reason) || 'collect' }); }
            return pairAgain(sp, sp, A, B, sp);
          })().then((sh) => { if (sh.redirect) S.shapes.set(skey, { redirect: sh.redirect, at: Date.now() }); else ok(skey, sh); }, (e) => fail(skey, e));
          try { await entry.pending; } catch (e) { if (!e || e.reason !== 'yield') throw e; continue; } // 给访客让路停下的：这一页过一阵再来，接着收下一页
          done++;
        }
        for (const sp of D.starPages()) { // 带编号的形态：从各自收下来的链接里各找一个，两个编号要不同
          const skey = key(role, sp);
          if (!todo(sp)) continue;
          const g = found.get(sp);
          const a = g && g.A[0];
          const b = g && (g.B.find((x) => x !== a) || g.A.find((x) => x !== a));
          if (!a || !b) continue;
          const entry = { pending: null, at: Date.now() };
          S.shapes.set(skey, entry);
          entry.pending = (async () => {
            const A = await collect(actors[0], a, 'A');
            if (spOf(A.landed) !== sp) return { redirect: spOf(A.landed) }; // 带到了别的形态的页：同上
            const B = await collect(actors[1] || actors[0], b, 'B', !actors[1]);
            return pairAgain(sp, a, A, B, b);
          })().then((sh) => { if (sh.redirect) S.shapes.set(skey, { redirect: sh.redirect, at: Date.now() }); else ok(skey, sh); }, (e) => fail(skey, e));
          try { await entry.pending; } catch (e) { if (!e || e.reason !== 'yield') throw e; continue; } // 给访客让路停下的：这一页过一阵再来，接着收下一页
          done++;
        }
      }
    } finally { S.busy = false; }
    S.stats.precollected += done;
    D.log('precollect done:', done, 'page(s)');
    return done;
  }

  // 配了模板账号的角色，有人来之前收一遍。出错只记日志（不让它变成没人接的拒绝）
  const start = () => { const p = precollect(); if (p && p.catch) p.catch((e) => D.log('precollect failed:', String((e && e.message) || e).slice(0, 120))); };

  return {
    page, warm, mayReach, reachFailed, noteAction, whereTo, reachable, precollect, begin, stopBackground,
    // 一份收下来的页面（不管抠不抠样子）：记下这个角色从它上面走得到哪些页。他看过的这一页本身也记下——重启以后也记得。
    // （清单里的页、这个角色却哪都没有链接通到它：原来只在这一次运行里记得，重启之后就成了 404）
    notePage: (actor, job) => { if (job && job.page && job.page.html) noteLinks(roleOf(actor), pageLinks(job.page.html, job.landed)); },
    noteLinks: (role, list) => noteLinks(String(role || ''), list || []),
    noteLinks: (role, list) => noteLinks(String(role || ''), list || []),
    setTemplates: (map) => { S.templates = map && typeof map === 'object' ? map : null; },
    // 源站外壳的资源文件名变了：所有角色的样子都作废（每个角色、每一页重新收一次，不是每个账号收一次）
    syncSaved: (saved) => {
      if (!saved || typeof saved !== 'object') return false;
      if (S.shell && saved.shell && saved.shell !== S.shell) return false;
      if (!S.shell && saved.shell) S.shell = saved.shell;
      load(saved);
      return true;
    },
    setShell: (fp, saved) => {
      if (!fp) return;
      if (!S.shell) {
        S.shell = fp;
        if (saved && saved.shell === fp) load(saved);
        return start(); // 配了模板账号的角色，有人来之前收一遍
      }
      if (fp === S.shell) { S.shellNext = ''; return; }
      if (S.shellNext !== fp) { S.shellNext = fp; return; } // 连着两次看到同一个新的才算换版本：源站偶尔回一张不一样的页面，不至于把所有样子作废
      S.shellNext = '';
      S.shell = fp;
      S.shapes.clear(); S.links.clear(); S.go.clear(); S.lastBuild.clear(); S.stats.dropped++;
      D.log('origin shell changed: all shapes dropped');
      D.changed();
      start();
    },
    dropAll: (why) => { S.shapes.clear(); S.links.clear(); S.go.clear(); S.lastBuild.clear(); S.stats.dropped++; D.log('shapes dropped:', String(why || '').slice(0, 40)); D.changed(); start(); },
    dropPage: (sp) => {
      let n = 0;
      for (const [k] of S.shapes) {
        if (k.split('\u0000')[1] === sp) { S.shapes.delete(k); n++; }
      }
      if (n) { S.stats.dropped += n; D.changed(); }
      return n;
    },
    // 存下来的这一份：v 是文件的版本。2：样子里的样式带着样式表正文（1：那时边缘不会去源站取，样式是空的）
    dump: () => ({ v: 2, shell: S.shell, shapes: [...S.shapes].filter(([, v]) => v.ok).map(([k, v]) => [k, v.shape]), links: [...S.links].map(([k, v]) => [k, [...v]]), go: [...S.go].map(([k, v]) => [k, v.to, v.hs]) }),
    state: () => {
      const out = { ok: 0, pending: 0, failed: 0, links: {}, pages: [], reasons: Object.assign({}, S.stats.reasons), fill: S.stats.fill, fillMs: S.stats.fillMs, fillCalls: S.stats.fillCalls, fillFetch: Math.round(S.stats.fillFetch), fillBind: Math.round(S.stats.fillBind), fillDoc: Math.round(S.stats.fillDoc), built: S.stats.built, rejected: S.stats.rejected, precollected: S.stats.precollected, dropped: S.stats.dropped, go: S.go.size, goHit: S.stats.goHit, goLearned: S.stats.goLearned, goDropped: S.stats.goDropped, goTrouble: S.stats.goTrouble, reachTry: S.stats.reachTry, templates: S.templates ? Object.keys(S.templates).length : 0, shellKnown: !!S.shell, knownSiblings: [...S.knownUrls.values()].reduce((acc, s) => acc + s.size, 0), hitRate: (S.stats.fill + S.stats.built + S.stats.rejected) > 0 ? Number((S.stats.fill / Math.max(1, S.stats.fill + S.stats.built)).toFixed(3)) : 0 };
      for (const [role, v] of S.links) out.links[role.slice(0, 40)] = v.size;
      for (const [k, v] of S.shapes) {
        if (v.ok) { out.ok++; out.pages.push({ role: v.shape.role.slice(0, 40), page: v.shape.pathShape, slots: v.shape.stats.slots, lists: v.shape.stats.lists, dropped: v.shape.stats.dropped, nums: v.shape.stats.nums || 0, enums: v.shape.stats.enums || 0, blanked: v.shape.stats.blanked || 0, tables: v.shape.stats.tables || 0, recipes: Object.keys(v.shape.recipes).length, ageMs: Date.now() - v.shape.at }); }
        else if (v.pending) out.pending++;
        else if (v.redirect) { out.failed++; out.pages.push({ role: k.split('\u0000')[0].slice(0, 40), page: k.split('\u0000')[1], failed: 'redirect', ageMs: Date.now() - v.redirect.at }); }
        else if (v.fail) { out.failed++; out.pages.push({ role: k.split('\u0000')[0].slice(0, 40), page: k.split('\u0000')[1], failed: v.fail.reason, ageMs: Date.now() - v.fail.at }); }
      }
      return out;
    },
  };

  function load(saved) {
    try {
      if (!saved || typeof saved !== 'object' || !Array.isArray(saved.shapes)) return;
      const old = saved.v !== 2; // 旧版本存下的样子里没有样式表正文：不读，各角色再收一次。学到的链接、核实过的“只是去另一页”不涉及样式，照旧读
      for (const [k, sh] of (old ? [] : saved.shapes).slice(0, 5000)) {
        if (typeof k !== 'string' || !sh || sh.v !== 1 || !sh.doc || !Array.isArray(sh.doc.c) || !Array.isArray(sh.apis) || !sh.recipe || !sh.recipes || !Array.isArray(sh.needed)) continue;
        sh.at = Date.now();
        S.shapes.set(k, { ok: true, shape: sh, at: Date.now() });
      }
      for (const [role, list] of (Array.isArray(saved.links) ? saved.links : [])) if (typeof role === 'string' && Array.isArray(list)) noteLinks(role, list);
      for (const [k, to, hs] of (Array.isArray(saved.go) ? saved.go : []).slice(0, MAX_GO)) if (typeof k === 'string' && k.length <= 1300 && k.split('\u0000').length === 3 && typeof to === 'string' && to.length > 0 && to.length <= 300 && typeof hs === 'string' && /^[0-9a-f-]{1,40}$/.test(hs)) S.go.set(k, { to, hs, at: Date.now() });
      D.log(old ? 'shapes saved by an older version were not loaded (they will be collected again); links kept:' : 'shapes loaded:', S.shapes.size);
    } catch (e) { D.log('shapes not loaded'); }
  }
};
