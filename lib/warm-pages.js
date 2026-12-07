'use strict';
// v0.32 镜像复用：热页池。预热「单访客专用」的已加载会话页——预热 context 在
// 任何访客到来之前创建并完成源站导航，被某会话取走后即归该访客独占（结束随
// 会话正常销毁），绝不跨访客共享 cookie/存储（WAF 隔离语义不变）。
// 取走命中时省去 context 创建 + 冷加载，首帧从「快照+WS」起步。
// 容量纪律：预热只在有空闲浏览器时进行；在线会话冷路径启动时先 yield——
// 预热中止、库存释放，绝不与真实访客抢池容量。
const { createSameSiteRedirectRule, sameSiteTarget } = require('./policy');

function createWarmPageManager({ browserPool, warmup = 1, ttlMs = 90000, ensureIntervalMs = 4000, requestAllowed, logger = console, timers = globalThis, now = Date.now, canWarm = null, onReady, helpers, newPageTimeoutMs = 20000, stepTimeoutMs = 10000, inflightMaxMs = 120000, warmLang = '', warmTz = '', failBackoffAfter = 3, failBackoffMs = 15000, sameSiteAllowed = false } = {}) {
  if (!browserPool || warmup <= 0) return null;
  const inventory = new Map(); // key -> [{ handle, page, url, loadedAt, reqHandler }]
  const warming = new Set(); // { aborted, handle }——在途预热（可被 yield 抢占）
  // 键归一化到 origin 形态：会话注册用完整 URL（带路径/斜杠）、宿主预热用
  // origin——不归一化则同源两键永不相通（:82 会话取不到宿主为 :180 备的热页）
  const normKey = (k) => { try { return new URL(k).origin; } catch (e) { return k; } };
  const keyUrls = new Map();
  const recentKeys = [];
  const inflight = new Map(); // key -> { at, w }：在途预热（v0.131 带起始时间，超时视为失联）
  let stopped = false;
  // v0.132 连续失败退避：源站不可达期间每 4s 试一次会连续刷丢弃日志（实测 20 秒 6 条），连续 failBackoffAfter 次失败后
  // 改为每 failBackoffMs 试一次；一次成功即恢复 4s 节奏。FAIL 只用于“真失败”——被会话抢位中止的预热不算
  const FAIL = Symbol('warm fail');
  let failStreak = 0, lastFailAt = 0;

  const log = (...a) => { try { logger.log(...a); } catch (e) {} };
  // v0.131 有界等待：宿主高压下 newPage / setRequestInterception / page.close 会永久悬挂（会话路径 v0.30 起就有
  // 20s 竞速，预热路径一直没有）。线上实测：一次源站不可达 → 坏页丢弃流程卡死 → “在途”标记永不清除 → 之后
  // 19 小时再无任何预热（每 4 秒的 ensure 都在“已有在途”处返回），且不报任何错。超时一律按失败处理
  const within = (p, ms) => Promise.race([
    Promise.resolve(p).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e })),
    new Promise((r2) => { const t = timers.setTimeout(() => r2({ ok: false, e: new Error('timeout ' + ms + 'ms') }), ms); if (t && typeof t.unref === 'function') t.unref(); }),
  ]);
  const why = (e) => String((e && e.message) || e).slice(0, 80);

  // v0.109 冻结在后台单独调度（不占 createEntry 的"在途"标记）：入库即算就绪，ensure() 可以
  // 立刻补下一页
  async function freezeLater(entry) {
    entry.frozen = false; entry.freezing = false; entry.cdp = null;
    // 先等 800ms 让 onReady 的采样落地；期间已被取走/让位（不在库存）则不动
    await new Promise((r2) => timers.setTimeout(r2, 800));
    if (stopped || !(inventory.get(entry.key) || []).includes(entry)) return;
    entry.freezing = true;
    try {
      entry.cdp = entry.envCdp || await entry.page.createCDPSession(); // v0.132 引导环境的仿真会话直接复用（仿真绑定在会话上，不能断开）
      // v0.100 只冻结再解冻的页面 visibilityState 会停在 hidden（Chrome 156 实测）：页面不再跑
      // 动画帧，Chrome 对 mouseMoved 的回执要等 5 秒超时，而命令是串行处理的——访客动一下鼠标，
      // 其后的点击/键入就排队 5~13 秒；按可见性门控的页面逻辑（如助手页 1.5 秒轮询）也全部
      // 停摆。解冻时由 thaw() 开"聚焦页面模拟"恢复可见。注意不能在冻结前开：带聚焦模拟的页面
      // 冻不住（:81 实测空闲 CPU 103~124%；入库冻结时约 4%）
      await entry.cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
      entry.frozen = true;
    } catch (e) {
      entry.frozen = false;
      try { if (entry.cdp && entry.cdp !== entry.envCdp) entry.cdp.detach().catch(() => {}); } catch (e2) {} // v0.132 环境仿真会话保留
      entry.cdp = null;
    }
    entry.freezing = false;
  }
  async function createEntry(key, url) {
    const w = { aborted: false, handle: null };
    const tok = { at: now(), w };
    warming.add(w);
    inflight.set(key, tok);
    // v0.131 预热页只归本上下文：释放上下文即关页（release 内部已有 5s 竞速），不再单独 await page.close()
    const drop = async (handle) => { try { await handle.release(); } catch (e) {} };
    try {
      const handle = await new Promise((resolve, reject) => {
        const t = timers.setTimeout(() => reject(new Error('warm acquire timeout')), 15000);
        browserPool.acquire().then((h) => { timers.clearTimeout(t); resolve(h); }, (e) => { timers.clearTimeout(t); reject(e); });
      });
      w.handle = handle;
      if (w.aborted || stopped) { await drop(handle); return null; }
      let r = await within(handle.context.newPage(), newPageTimeoutMs);
      if (!r.ok) { log('[warm  ] newPage failed:', why(r.e)); await drop(handle); return FAIL; }
      const page = r.v;
      if (w.aborted || stopped) { await drop(handle); return null; }
      // 预热期先挂源站白名单拦截（与正式会话同语义；取走时换为会话作用域处理器）
      r = await within(page.setRequestInterception(true), stepTimeoutMs);
      if (!r.ok) { log('[warm  ] interception failed:', why(r.e)); await drop(handle); return FAIL; } // 拦截挂不上就不能让页面裸加载
      const origins = new Set([new URL(url).origin]);
      // v0.135 同站跳转（默认关）：与正式会话同语义——主文档的服务端跳转链每一跳与入口同注册域才放行，落地源入白名单
      const redirect = sameSiteAllowed ? createSameSiteRedirectRule(url) : null;
      const blocked = new Map(); // v0.135 预热期被拦的源 → 次数（会话接管时并入接入向导统计）
      const reqHandler = (r) => {
        if (requestAllowed(r.url(), origins)) { r.continue().catch(() => {}); return; }
        const nav = typeof r.isNavigationRequest === 'function' && r.isNavigationRequest();
        if (redirect && nav && r.frame() === page.mainFrame()
          && redirect.allows(r, (href) => requestAllowed(href, origins))) {
          redirect.land(r.url());
          for (const o of redirect.landedOrigins) origins.add(o);
          r.continue().catch(() => {}); return;
        }
        // v0.135 同站放行（默认关）：发往同站子域的子资源/接口（子框架导航不在此列）
        if (redirect && !nav && sameSiteTarget(r.url(), url)) { r.continue().catch(() => {}); return; }
        r.abort(nav ? 'aborted' : 'blockedbyclient').catch(() => {});
        try { const o = new URL(r.url()).origin; blocked.set(o, (blocked.get(o) || 0) + 1); } catch (e) {}
      };
      page.on('request', reqHandler);
      // v0.132 热页引导环境：按配置的区域/时区引导，并记下页面实际的语言 + 时区（entry.env）。会话接管热页时
      // 只有访客环境与之一致，才允许“只拍快照、不重新导航”（server 的 takeover 判定用 warmEnvMatches）。
      // 区域/时区仿真绑定在 CDP 会话上，会话断开即失效——这个会话随热页存活，freezeLater 复用它
      let env = null, envCdp = null;
      try {
        if (warmLang || warmTz) {
          r = await within(page.createCDPSession(), stepTimeoutMs);
          if (!r.ok) throw r.e;
          envCdp = r.v;
          if (warmLang) await envCdp.send('Emulation.setLocaleOverride', { locale: warmLang });
          if (warmTz) await envCdp.send('Emulation.setTimezoneOverride', { timezoneId: warmTz });
        }
        r = await within(page.evaluate(() => ({ lang: String((Intl.DateTimeFormat().resolvedOptions() || {}).locale || ''), tz: String((Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || '') })), stepTimeoutMs);
        if (r.ok && r.v && typeof r.v === 'object') env = { lang: String(r.v.lang || ''), tz: String(r.v.tz || '') };
      } catch (e) { env = null; }
      // v0.78：helpers 同步早挂——预热页从创建起即带指令流包装（canvas 2D/WebGL
      // getContext 全程被包，资源 journal 完整）。此前预热页裸加载，接管后补注
      // 已迟：上下文已建未包装，WebGL 全量位图（beacon 地球模糊 warm 侧根因）
      if (typeof helpers === 'function') {
        await within(page.evaluateOnNewDocument(helpers(new URL(url).origin)), stepTimeoutMs); // 失败/超时沿用原语义：容忍
      }
      // 与正式会话相同的页面级前置补丁（closed shadow 注册表）
      r = await within(page.evaluateOnNewDocument(() => {
        if (window.__xyEarlyShadow) return;
        window.__xyEarlyShadow = true;
        try {
          window.__xyClosedRoots = new WeakMap();
          window.__xyClosedList = [];
          const orig = Element.prototype.attachShadow;
          Element.prototype.attachShadow = function (init) {
            const sr = orig.call(this, init);
            try {
              if (sr && init && init.mode === 'closed') {
                window.__xyClosedRoots.set(this, sr);
                if (window.__xyClosedList.length < 64) window.__xyClosedList.push({ host: this, root: sr });
              }
            } catch (e) {}
            return sr;
          };
        } catch (e) {}
      }), stepTimeoutMs);
      if (!r.ok) { log('[warm  ] early patch failed:', why(r.e)); try { page.off('request', reqHandler); } catch (eH) {} await drop(handle); return FAIL; }
      // 入库存前必须网络静止：DCL 即入库会在途请求未清，接手方摘预热拦截器/
      // 重开 interception 时把暂停的请求卡死（实测 265ms 龄热页接手后快照饿死）。
      // 等静默发生在后台预热路径，不阻塞任何访客。
      r = await within(page.goto(url, { waitUntil: 'networkidle0', timeout: 20000 })
        .catch(() => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})), 60000);
      if (w.aborted || stopped) { try { page.off('request', reqHandler); } catch (e) {} await drop(handle); return null; }
      if (!r.ok) { log('[warm  ] goto failed:', why(r.e)); try { page.off('request', reqHandler); } catch (e) {} await drop(handle); return FAIL; }
      // v0.35 坏页防线：导航瞬断（chrome-error/about:blank）的热页严禁入库——
      // 否则下一个访客直接被喂错误页（一键接入实测抓到）。丢弃并交给周期重试
      try {
        const originBase = new URL(url).origin;
        // v0.135 开了同站跳转时，落在跳转落地源上的页面不是坏页
        if (!page.url().startsWith(originBase) && !(redirect && [...redirect.landedOrigins].some((o) => page.url().startsWith(o)))) {
          log('[warm  ] discard broken warm page:', String(page.url()).slice(0, 60));
          try { page.off('request', reqHandler); } catch (e2) {}
          await drop(handle);
          return FAIL;
        }
      } catch (e3) {}
      const entry = { handle, page, url: page.url(), loadedAt: now(), reqHandler, key, env, envCdp, landedOrigins: redirect ? redirect.landedOrigins : new Set(), blocked };
      const list = inventory.get(key) || [];
      list.push(entry);
      inventory.set(key, list);
      log('[warm  ] ready', key, '->', entry.url);
      // v0.32.5 底色预热回调（宿主注入缓存回填——服务重启后第一访也有正确底色）
      if (typeof onReady === 'function') { try { onReady(entry); } catch (e) {} }
      // v0.99 热页入库即冻结：预热页是源站入口页，其 CSS 动画/轮播/定时器在无人访问时
      // 也持续占用渲染主线程与 GPU 进程（实测 :81 空闲时渲染进程 32% + GPU 进程 43%，
      // :82/:93/:94 各 20% 以上，整机约 1.3 个核在空转，真实会话的页面渲染与快照被迫
      // 排队）。Page.setWebLifecycleState=frozen 让页面完全停摆，被会话取走时由 thaw()
      // 解冻。冻结由 freezeLater 在后台调度（v0.109）
      freezeLater(entry).catch(() => {});
      return entry;
    } catch (e) {
      if (w.handle) await w.handle.release().catch(() => {});
      throw e;
    } finally {
      warming.delete(w);
      if (inflight.get(key) === tok) inflight.delete(key); // v0.131 只清自己的标记（失联后被新一轮顶替时不误删）
    }
  }

  function closeEntry(e) {
    const list = inventory.get(e.key);
    if (list) inventory.set(e.key, list.filter((x) => x !== e));
    try { e.page.off('request', e.reqHandler); } catch (err) {}
    return e.handle.release().catch(() => {});
  }

  // 在线会话优先：中止在途预热并释放全部库存——冷路径会话启动前调用，
  // 保证真实访客绝不等在预热后面
  function yieldForSession() {
    let freed = 0;
    for (const w of warming) { if (!w.aborted) { w.aborted = true; freed++; } }
    for (const list of inventory.values()) for (const e of [...list]) { closeEntry(e).catch(() => {}); freed++; }
    if (freed) log('[warm  ] yield for session (freed', freed, ')');
    return freed;
  }

  async function ensure(key, url) {
    if (stopped || !key || !url) return;
    key = normKey(key);
    // 过期清仓：TTL 之外的热页直接释放（下次 ensure 重建）
    const list = inventory.get(key) || [];
    const keep = [];
    for (const e of list) {
      if (now() - e.loadedAt > ttlMs) closeEntry(e).catch(() => {});
      else keep.push(e);
    }
    inventory.set(key, keep);
    // v0.118：内存闸门——预算吃紧时不再预热（真实会话因内存不足排队时热页先让位，见 server 的
    // admitLivePage；这里若立刻复热，下一个会话又被挡住，形成"让位→复热→再挡"的抖动）
    if (typeof canWarm === 'function' && !canWarm()) return;
    if (keep.length >= warmup) return;
    // v0.131 在途预热超过 inflightMaxMs 视为失联（某一步悬挂）：允许重新预热，不再无限期等它
    const f = inflight.get(key);
    if (f && now() - f.at < inflightMaxMs) return;
    // 只在有空闲浏览器时预热：绝不与在线会话抢容量。注意池的 live 计所有存活
    // 实例（busy+idle），"有容量"的判据是 idle>0 而非 live<size（曾误判致永不复热）
    try {
      const st = browserPool.stats();
      // 有余量才预热：live<size（还能拉新实例，含启动期 live=0）或已有空闲实例；
      // 与在线会话抢容量的情形（live>=size 且 idle=0）绝不预热
      if (!(st.live < st.size || (st.idle ?? 0) > 0)) return;
    } catch (e) { return; }
    if (failStreak >= failBackoffAfter && now() - lastFailAt < failBackoffMs) return;
    createEntry(key, url).then((e) => {
      if (e === FAIL) { failStreak++; lastFailAt = now(); } else if (e) failStreak = 0;
    }, (e) => { failStreak++; lastFailAt = now(); log('[warm  ] ensure fail:', e && e.message); });
  }

  function register(key, url) {
    key = normKey(key);
    keyUrls.set(key, url);
    if (!recentKeys.includes(key)) { recentKeys.push(key); if (recentKeys.length > 4) recentKeys.shift(); }
    return ensure(key, url);
  }

  // v0.99: 解冻被会话取走的热页，并校验页面主线程恢复可执行；失败返回 false（调用方走冷路径）
  async function thaw(e) {
    if (!e || !e.frozen) return true;
    try {
      await e.cdp.send('Page.setWebLifecycleState', { state: 'active' });
    } catch (err) { return false; }
    // v0.100 解冻后开"聚焦页面模拟"：否则页面停在 hidden（动画帧不走、mouseMoved 回执等 5 秒超时）
    try { await e.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (err) {}
    let ok = false;
    for (let i = 0; i < 2 && !ok; i++) {
      ok = await Promise.race([
        e.page.evaluate(() => 1).then(() => true, () => false),
        new Promise((r2) => { const t2 = timers.setTimeout(() => r2(false), 1500); if (t2 && typeof t2.unref === 'function') t2.unref(); }),
      ]);
      if (!ok) { try { await e.cdp.send('Page.setWebLifecycleState', { state: 'active' }); } catch (err) {} }
    }
    e.frozen = !ok;
    return ok;
  }

  function take(key) {
    key = normKey(key);
    const list = inventory.get(key) || [];
    // v0.99: 正在冻结中的热页不可取（取走即成会话页，冻结会把它冻死）——跳过它
    const idx = list.findIndex((x) => !x.freezing);
    if (idx < 0) return null;
    const e = list.splice(idx, 1)[0];
    inventory.set(key, list);
    return e;
  }

  const timer = timers.setInterval(() => {
    if (stopped) return;
    for (const key of [...new Set([...inventory.keys(), ...recentKeys])]) {
      ensure(key, keyUrls.get(key) || key);
    }
  }, ensureIntervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();

  async function stop() {
    stopped = true;
    for (const w of warming) w.aborted = true;
    try { timers.clearInterval(timer); } catch (e) {}
    const all = [];
    for (const list of inventory.values()) for (const e of [...list]) all.push(closeEntry(e));
    inventory.clear();
    await Promise.allSettled(all);
  }

  return {
    register,
    take,
    thaw,
    ensure,
    yieldForSession,
    stop,
    stats: () => ({ keys: [...inventory.keys()], entries: [...inventory.values()].reduce((n, l) => n + l.length, 0), inflight: inflight.size, oldestInflightMs: inflight.size ? now() - Math.min(...[...inflight.values()].map((f) => f.at)) : 0 }),
  };
}

// v0.132 访客环境是否与热页引导环境一致（语言不区分大小写；时区须完全相同）。热页没有记录到环境一律视为
// 不一致：调用方会按原入口重新引导，行为与此前相同
function warmEnvMatches(hello, env) {
  if (!env || typeof env !== 'object' || !env.tz || !env.lang || !hello || typeof hello !== 'object') return false;
  const lang = (s) => String(s || '').trim().toLowerCase();
  return lang(env.lang) === lang(hello.lang) && String(env.tz) === String(hello.tz || '').trim();
}

module.exports = { createWarmPageManager, warmEnvMatches };
