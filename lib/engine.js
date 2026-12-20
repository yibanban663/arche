'use strict';
// 引擎：边缘要新收一页时才调用的库。
//   const engine = createEngine({ originUrl: 'https://example.test/' });
//   const doc = await engine.capture({ path: '/somewhere', storage: { … }, data: async (call) => ({ status, headers, body }) });
//   await engine.close();
// 引入这个包不监听端口，也不自己启动浏览器：第一次收页时才启动一台，之后每次收页在它里面开一个新的上下文，收完就连页面一起关掉。
// 这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。
// 宿主开了 keepAliveMs 才有一条例外（见 keep）：收完的一页可以冻着留一小会儿，同一个人的下一次操作接着用它，不用重新打开、重新等它静止。
//   留着的页只交给宿主说的同一个 key；到时间就关、同时留着的页有上限；新来的收页不够用时先关它们——留着的页不挡谁，也不是“每人一个浏览器”
// 宿主开了 warmPages，引擎没事的时候先备几张空白页（谁也没用过的新上下文、新页），下一次收页直接拿，省掉现开的那一下：见 blanks
const fs = require('node:fs');
const puppeteer = require('puppeteer').default;

function readCgroupMemRatio() {
  try {
    const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
    const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (maxRaw !== 'max') {
      const max = Number(maxRaw);
      if (Number.isFinite(cur) && Number.isFinite(max) && max > 0) return +(cur / max).toFixed(3);
    }
  } catch (e) {}
  try {
    const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim());
    const max = Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim());
    if (Number.isFinite(cur) && Number.isFinite(max) && max > 0 && max < 1e15) return +(cur / max).toFixed(3);
  } catch (e) {}
  return null;
} // 默认导出是那个可写的对象（模块命名空间上的属性是只读的，宿主的用例换不掉它）
const { normalizeEngineOptions } = require('./engine-options');
const { CaptureSession, EngineError, readJob } = require('./capture');
const { pageHelpers } = require('./page-helpers');
const { createEgressProxy } = require('./egress-proxy');

function createEngine(options) {
  const config = normalizeEngineOptions(options);
  { // 页面里的辅助脚本按这个源站写好（脚本里留了源站前缀的占位）
    const esc = JSON.stringify(config.origin).slice(1, -1);
    config.helpers = pageHelpers(config.page).split('__XY_DEFAULT_PREFIX__').join(esc).split('__XY_ORIGIN_PREFIX__').join(esc);
  }
  const log = (...a) => { try { config.logger.log(...a); } catch (e) {} };
  const stats = { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0, reused: 0, hotReused: 0, keptClosed: 0, warmTaken: 0, warmStale: 0, warmPrepared: 0, keptWait: 0, wsBlocked: 0, pressureFreezes: 0, pressureEvicts: 0, browserRecycles: 0, memRatio: null };
  let lastRecycleDone = 0; // keptWait：接着用留着的页时，等过几回还在冻的那一页（见 takeKept） // 只有计数。warm*：预备的空白页被拿走几张、放着没用上关掉几张；warmPrepared：备的时候连开场里和任务无关的几样一起装好的几张
  let browser = null, launching = null, closed = false, closePromise = null, egressProxy = null;
  const sessions = new Set();
  const kept = new Map(); // 留着的页：key → 那一页。先留的在前面（让位、到了上限都从它关起）
  const keeping = new Map(); // 正在冻的那一页：key → 冻完才完的那一回（见 keepPage）。接着用它的那一位找不着留着的页时等的是这个（keepWait，见 takeKept）

  // 预备的空白页（warmPages，缺省 0：不备）。现开一个上下文、现开一页是一次收页开场里最大的一段（量过，占开场的九成）。
  //   宿主开了它，引擎在没事的时候先备好：一个新的浏览器上下文、里面一个新的页，停在 about:blank——什么都没装过、谁的本地存储都没写过，
  //   页面脚本跑之前要装的几样（替身凭证、视口、区域）还是每一次收页按那一次的任务装（CaptureSession 的 setup）。下一次收页直接拿它；没人在收的时候再备。
  //   宿主再开了 warmPrepare（缺省不开）：备的时候把开场里和这一次任务无关的几样也先装好（CaptureSession 的 prepare）——页面脚本跑之前要装的几段、
  //   网络事件、请求拦截、上行绑定。收页拿到它时只剩下这一次任务自己的几样（替身凭证、视口、区域、时区）。装的还是同样的东西，只是挪到了没人等的时候装
  //   它不是留着的页：留着的页是收完的、里面有一个人的数据，只交给同一个人；预备的页谁也没用过，谁来都行。
  //   放得太久（warmPageMaxAgeMs）的、页已经不在了的、浏览器换过了的：关掉，不用。不算同时在收的页，也不占 maxConcurrent
  const blanks = []; // 备好的：{ context, page, at }，先备的先用
  let blanking = null, blankSweep = null;
  function blankFresh(one) {
    try { return !!browser && browser.connected && one.context.browser() === browser && !one.page.isClosed() && Date.now() - one.at < config.warmPageMaxAgeMs; } catch (e) { return false; }
  }
  function closeBlank(one) { try { one.context.close().catch(() => {}); } catch (e) {} }
  function dropBlanks() { for (const one of blanks.splice(0)) closeBlank(one); }
  // 备一张（后台做，不挡谁）。备的时候浏览器换了、引擎关了、已经备够了：备出来的这张关掉
  // 什么时候备：没有正在收的页的时候（收完关掉的那一下、留起来的那一下）。收页正开场时不备——量过：那边正要打开源站的页，这边后台开上下文、开页，
  //   两下抢浏览器，那一次打开源站页慢了八九十毫秒，省下来的那一下又赔了进去。留起来的页是冻着的，不算在收
  const capturing = () => Math.max(0, sessions.size - kept.size);
  function blankReady() {
    if (closed || !config.warmPages || blanking || blanks.length >= config.warmPages || capturing() > 0) return;
    const b = browser;
    if (!b || !b.connected) return;
    blanking = (async () => {
      let context = null;
      try {
        context = await b.createBrowserContext();
        const page = await context.newPage();
        let pre = null; // 备的时候装好的那几样（开着 warmPrepare 才装）：装不上就什么都不带，收页时照旧自己装
        if (config.warmPrepare) pre = await CaptureSession.prepare(page, config, log).then((cdp) => (cdp ? { cdp } : null), () => null);
        if (closed || browser !== b || !b.connected || blanks.length >= config.warmPages) { closeBlank({ context }); return; }
        blanks.push(Object.assign({ context, page, at: Date.now() }, pre ? { prepared: true, cdp: pre.cdp } : {}));
        if (pre) stats.warmPrepared++;
      } catch (e) { if (context) closeBlank({ context }); }
    })().finally(() => { blanking = null; });
  }
  // 拿一张备好的。没有、或者都不能用了（关掉它们）：回 null，这一次收页照旧自己开
  function takeBlank() {
    if (!config.warmPages) return null;
    for (;;) {
      const one = blanks.shift();
      if (!one) return null;
      if (blankFresh(one)) { stats.warmTaken++; return one; }
      stats.warmStale++; closeBlank(one);
    }
  }
  // 拿一张备好的。正在备的那一张快好了：等它备完直接拿（这会儿各开各的会抢浏览器）。都没有：回 null，这一次收页照旧自己开
  async function takeBlankReady() {
    const one = takeBlank();
    if (one || !blanking) return one;
    await blanking;
    return takeBlank();
  }

  // 浏览器：第一次收页时才启动，之后的页共用。启动中又来请求的等这一次。浏览器断了（崩溃、被人关了）下一次收页再起一台
  function getBrowser() {
    if (browser && browser.connected) return Promise.resolve(browser);
    if (!launching) {
      launching = (async () => {
        const t0 = Date.now();
        let launchOpts = config.launch;
        if (config.blockWebSocket) {
          if (!egressProxy) egressProxy = createEgressProxy({ origin: config.origin, requestOrigins: config.requestOrigins, blockWebSocket: true, onWsBlocked: () => { stats.wsBlocked++; }, logger: config.logger });
          const px = await egressProxy.start();
          const baseArgs = Array.isArray(config.launch.args) ? config.launch.args.filter((a) => !/^--proxy-server=|^--proxy-bypass-list=/.test(a)) : [];
          launchOpts = Object.assign({}, config.launch, { args: [...baseArgs, '--proxy-server=' + px.url, '--proxy-bypass-list=<-loopback>'] });
        }
        const b = await puppeteer.launch(launchOpts);
        stats.launches++;
        b.on('disconnected', () => { if (browser === b) browser = null; dropBlanks(); }); // 备着的页是那台浏览器里的：跟着它一起没了
        browser = b;
        log('[engine] browser started ' + (Date.now() - t0) + 'ms');
        return b;
      })().finally(() => { launching = null; });
    }
    return launching;
  }

  // 留着的页不再留了（被接着用、让位、到时间、引擎关了）：从表里拿掉、停掉它的闹钟
  function unkeep(sess) {
    if (sess.keepTimer) { clearTimeout(sess.keepTimer); sess.keepTimer = null; }
    if (sess.freezeTimer) { clearTimeout(sess.freezeTimer); sess.freezeTimer = null; }
    if (sess.job.key && kept.get(sess.job.key) === sess) kept.delete(sess.job.key);
  }
  async function dropKept(sess) { unkeep(sess); stats.keptClosed++; await sess.close().catch(() => {}); maybeRecycleBrowser(); }

  // 接着用留着的页：宿主给了 again 和 key，这个 key 正好留着一页。它停在要的路径上、还是宿主先把它开到别的路径上，宿主自己看（CaptureSession 的 at）
  // 留着的那一页已经不在了（浏览器断过）、解冻不成：关掉，回 null，下面重新开
  // keepWait（缺省关）：这个 key 的页正在冻的路上（宿主刚放手说留，冻住那一步还没做完，见 keepPage）——等它冻完再看。
  //   缺省关着时找不着就当没有、另开一页，和以前一模一样：宿主放手以后马上又来一次收页（上一回让了路），来得比冻住那一步快，留着的页就白白重开一遍
// keptJobFirst（缺省关）：先把这一页记到这一次的任务名下、再解冻。缺省的先后和以前一模一样（先解冻、后记）：解冻那一下页面里排着的定时器就去要数据，
//   带的还是上一回的任务——宿主那边上一回已经不在了（边缘不认识这个任务，页面收到 403），不少页面按“要不到”处理，弹一个出错提示；访客手上没有这个提示，
//   点之前对骨架就对不上，这一下点击不重放。页面冻着的时候发不出请求，先记到新任务名下不多放行什么：解冻以后它要的那几下本来就是这一次任务的
  async function takeKept(job) {
    const read = () => { try { return readJob(job); } catch (e) { stats.failed++; throw e; } }; // 这一次的任务也得成形
    let old = kept.get(job.key);
    if (!old && config.keepWait && keeping.has(job.key)) {
      read(); // 不成形的任务不等人
      stats.keptWait++;
      try { await keeping.get(job.key); } catch (e) {}
      old = kept.get(job.key);
    }
    if (!old) return null;
    const want = read();
    unkeep(old);
    const hand = () => { old.job.path = want.path; old.job.data = want.data; old.job.key = want.key; old.proxyDoc = !!(want.proxyDoc === true); };
    if (config.keptJobFirst && !closed && old.alive) hand(); // keptJobFirst：先记到这一次的任务名下、再解冻（见上）。解冻以后它问的那几下本来就是这一次任务的
    const wasHot = !old.frozen;
    if (old.alive) { try { await old.thaw(); } catch (e) {} }
    if (!closed && old.alive) { hand(); old.reused = true; old.countAgain(); stats.reused++; if (wasHot) stats.hotReused++; return old; }
    await dropKept(old);
    return null;
  }

  // 开一页。用完必须 close()：页面和它的上下文才会关（宿主调 keep() 的留一小会儿，到时间也关）
  async function open(job) {
    if (closed) throw new EngineError('CLOSED', 'engine is closed');
    if (config.keepAliveMs > 0 && job && typeof job === 'object' && job.again === true && typeof job.key === 'string' && job.key) {
      const back = await takeKept(job);
      if (closed) throw new EngineError('CLOSED', 'engine is closed');
      if (back) return back;
    }
    if (stats.active >= config.maxConcurrent) {
      while (stats.active >= config.maxConcurrent && kept.size) await dropKept(kept.get(kept.keys().next().value)); // 新来的收页优先：先关留得最久的那一页
      if (stats.active >= config.maxConcurrent) { stats.refused++; throw new EngineError('LIMIT', 'too many pages are being captured'); } // 同时在收的页有上限：排不排队、等多久由宿主定
    }
    let sess = null;
    try { sess = new CaptureSession(config, null, job, log); } // 先把任务看一遍：不成形的不开浏览器
    catch (e) { stats.failed++; throw e; }
    const t0 = Date.now();
    stats.active++;
    const release = () => { stats.active--; sessions.delete(sess); blankReady(); }; // 这一页收完了：没人在收的话，趁现在备一张
    try {
      sess.browser = await getBrowser();
      const blank = await takeBlankReady(); // 备好的空白页有就拿一张（见上）；正在备的等它；没有、不能用的都照旧自己开
      sess.onClose = release;
      sessions.add(sess);
      await sess.setup(blank);
    } catch (e) {
      stats.failed++;
      release();
      await sess.close().catch(() => {});
      throw e;
    }
    stats.opened++;
    stats.peak = Math.max(stats.peak, stats.active);
    sess.startedAt = t0;
    sess.keep = () => keepPage(sess);
    return sess;
  }
  if (config.warmPages > 0) { // 隔一会儿看一眼备着的页：放久了的关掉、再备一张，不让一张页一直空占着
    blankSweep = setInterval(() => {
      for (let i = blanks.length - 1; i >= 0; i--) if (!blankFresh(blanks[i])) { stats.warmStale++; closeBlank(blanks[i]); blanks.splice(i, 1); }
      blankReady();
    }, Math.max(1000, Math.min(20000, Math.round(config.warmPageMaxAgeMs / 2))));
    if (blankSweep.unref) blankSweep.unref();
  }

  // 把这一页留一小会儿：宿主调 sess.keep()。留着的页是冻住的（lib/capture.js 的 freeze），到时间由这里的闹钟关掉。
  //   冻完才完的那一回先记在 keeping 上（见 takeKept）：同一个人的下一次收页在冻的路上就来了，找得着它
  function keepPage(sess) {
    const key = sess.job.key;
    const p = keepNow(sess);
    if (!key) return p;
    keeping.set(key, p);
    const done = () => { if (keeping.get(key) === p) keeping.delete(key); };
    p.then(done, done);
    return p;
  }
  //   留不成（页已经不在了、冻不住、引擎正在关、没开 keepAliveMs）就关掉、回 false：不留一页没人管、还在跑的页
  async function keepNow(sess) {
    if (closed || config.keepAliveMs <= 0 || config.keepAliveMax <= 0 || !sess.alive || !sess.job.key) { stats.keptClosed++; await sess.close().catch(() => {}); return false; }
    while (kept.size >= config.keepAliveMax) await dropKept(kept.get(kept.keys().next().value)); // 同时留着的页到了上限：先关留得最久的
    const memRatio = readCgroupMemRatio();
    stats.memRatio = memRatio;
    const highMem = memRatio !== null && memRatio >= config.pressureFreezeRatio;
    const critMem = memRatio !== null && memRatio >= config.pressureEvictRatio;
    if (critMem) {
      while (kept.size > 2) {
        await dropKept(kept.get(kept.keys().next().value));
        stats.pressureEvicts++;
      }
    } else if (highMem) {
      for (const k of kept.values()) {
        if (k !== sess && k.alive && k.parked && !k.frozen) {
          stats.pressureFreezes++;
          k.freeze().catch(() => { dropKept(k).catch(() => {}); });
        }
      }
    }
    const hotCap = Math.min(config.keepAliveMax, Math.max(4, Math.floor(config.maxConcurrent / 2)));
    let hotCount = 0;
    for (const k of kept.values()) { if (!k.frozen && k !== sess) hotCount++; }
    const stayHot = !highMem && config.keepHotMs > 0 && hotCount < hotCap;
    if (highMem && config.keepHotMs > 0) stats.pressureFreezes++;
    if (stayHot) {
      sess.park();
    } else {
      await sess.freeze();
    }
    if (closed || !sess.alive) { stats.keptClosed++; await sess.close().catch(() => {}); return false; }
    const prev = kept.get(sess.job.key);
    if (prev && prev !== sess) await dropKept(prev); // 同一个 key 已经留着一页（上一次放手还在冻的路上）：旧的不要了
    kept.set(sess.job.key, sess);
    if (stayHot) {
      sess.freezeTimer = setTimeout(() => {
        sess.freezeTimer = null;
        if (!closed && sess.alive && sess.parked && !sess.frozen && kept.get(sess.job.key) === sess) {
          sess.freeze().catch(() => { dropKept(sess).catch(() => {}); });
        }
      }, Math.min(config.keepHotMs, config.keepAliveMs));
      if (sess.freezeTimer.unref) sess.freezeTimer.unref();
    }
    sess.keepTimer = setTimeout(() => { sess.keepTimer = null; stats.keptClosed++; unkeep(sess); sess.close().catch(() => {}); }, config.keepAliveMs);
    if (sess.keepTimer.unref) sess.keepTimer.unref();
    blankReady(); // 这一页留起来了（冻着的）：没人在收的话，趁现在备一张
    return true;
  }

  // 收一页：开、等页面静止、拍一张（带着操作就先重放再拍），然后关。拿到的就是那一份没有源站脚本的文档
  async function capture(job) {
    const sess = await open(job);
    try {
      const doc = await sess.run();
      stats.done++;
      stats.ms += Date.now() - sess.startedAt;
      return doc;
    } catch (e) {
      stats.failed++;
      throw e;
    } finally {
      await sess.close();
    }
  }

  // 关：在收的几页（留着的也算）一起收掉，浏览器关掉。幂等
  function maybeRecycleBrowser() {
    if (closed || !browser || !config.browserMaxRenders || stats.active > 0 || kept.size > 0) return;
    if (stats.done - lastRecycleDone < config.browserMaxRenders) return;
    lastRecycleDone = stats.done;
    stats.browserRecycles++;
    const old = browser;
    browser = null;
    dropBlanks();
    old.close().catch(() => {});
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (blankSweep) { clearInterval(blankSweep); blankSweep = null; }
      dropBlanks(); // 备着的页也关掉（正在备的那一张备出来看到引擎关了，自己关）
      for (const s of kept.values()) unkeep(s); // 闹钟停了，下面一起关
      for (const s of [...sessions]) { try { await s.close(); } catch (e) {} }
      const b = browser;
      browser = null;
      if (b) { try { await b.close(); } catch (e) {} }
    })();
    return closePromise;
  }

  return { open, capture, close, stats: () => Object.assign({}, stats, { browser: !!(browser && browser.connected), kept: kept.size, warm: blanks.length }) }; // warm：这会儿备着几张空白页
}

module.exports = { createEngine };
