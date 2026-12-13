'use strict';
// 引擎：边缘要新收一页时才调用的库。
//   const engine = createEngine({ originUrl: 'https://example.test/' });
//   const doc = await engine.capture({ path: '/somewhere', storage: { … }, data: async (call) => ({ status, headers, body }) });
//   await engine.close();
// 引入这个包不监听端口，也不自己启动浏览器：第一次收页时才启动一台，之后每次收页在它里面开一个新的上下文，收完就连页面一起关掉。
// 这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。
// 宿主开了 keepAliveMs 才有一条例外（见 keep）：收完的一页可以冻着留一小会儿，同一个人的下一次操作接着用它，不用重新打开、重新等它静止。
//   留着的页只交给宿主说的同一个 key；到时间就关、同时留着的页有上限；新来的收页不够用时先关它们——留着的页不挡谁，也不是“每人一个浏览器”
const puppeteer = require('puppeteer').default; // 默认导出是那个可写的对象（模块命名空间上的属性是只读的，宿主的用例换不掉它）
const { normalizeEngineOptions } = require('./engine-options');
const { CaptureSession, EngineError, readJob } = require('./capture');
const { pageHelpers } = require('./page-helpers');

function createEngine(options) {
  const config = normalizeEngineOptions(options);
  { // 页面里的辅助脚本按这个源站写好（脚本里留了源站前缀的占位）
    const esc = JSON.stringify(config.origin).slice(1, -1);
    config.helpers = pageHelpers(config.page).split('__XY_DEFAULT_PREFIX__').join(esc).split('__XY_ORIGIN_PREFIX__').join(esc);
  }
  const log = (...a) => { try { config.logger.log(...a); } catch (e) {} };
  const stats = { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0, reused: 0, keptClosed: 0 }; // 只有计数
  let browser = null, launching = null, closed = false, closePromise = null;
  const sessions = new Set();
  const kept = new Map(); // 留着的页：key → 那一页。先留的在前面（让位、到了上限都从它关起）

  // 浏览器：第一次收页时才启动，之后的页共用。启动中又来请求的等这一次。浏览器断了（崩溃、被人关了）下一次收页再起一台
  function getBrowser() {
    if (browser && browser.connected) return Promise.resolve(browser);
    if (!launching) {
      launching = (async () => {
        const t0 = Date.now();
        const b = await puppeteer.launch(config.launch);
        stats.launches++;
        b.on('disconnected', () => { if (browser === b) browser = null; });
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
    if (sess.job.key && kept.get(sess.job.key) === sess) kept.delete(sess.job.key);
  }
  async function dropKept(sess) { unkeep(sess); stats.keptClosed++; await sess.close().catch(() => {}); }

  // 接着用留着的页：宿主给了 again 和 key，这个 key 正好留着一页。它停在要的路径上、还是宿主先把它开到别的路径上，宿主自己看（CaptureSession 的 at）
  // 留着的那一页已经不在了（浏览器断过）、解冻不成：关掉，回 null，下面重新开
  async function takeKept(job) {
    const old = kept.get(job.key);
    if (!old) return null;
    let want;
    try { want = readJob(job); } catch (e) { stats.failed++; throw e; } // 这一次的任务也得成形
    unkeep(old);
    if (old.alive) { try { await old.thaw(); } catch (e) {} }
    if (!closed && old.alive) { old.job.path = want.path; old.job.data = want.data; old.job.key = want.key; old.reused = true; old.countAgain(); stats.reused++; return old; }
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
    const release = () => { stats.active--; sessions.delete(sess); };
    try {
      sess.browser = await getBrowser();
      sess.onClose = release;
      sessions.add(sess);
      await sess.setup();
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

  // 把这一页留一小会儿：宿主调 sess.keep()。留着的页是冻住的（lib/capture.js 的 freeze），到时间由这里的闹钟关掉。
  //   留不成（页已经不在了、冻不住、引擎正在关、没开 keepAliveMs）就关掉、回 false：不留一页没人管、还在跑的页
  async function keepPage(sess) {
    if (closed || config.keepAliveMs <= 0 || config.keepAliveMax <= 0 || !sess.alive || !sess.job.key) { stats.keptClosed++; await sess.close().catch(() => {}); return false; }
    while (kept.size >= config.keepAliveMax) await dropKept(kept.get(kept.keys().next().value)); // 同时留着的页到了上限：先关留得最久的
    await sess.freeze();
    if (closed || !sess.alive) { stats.keptClosed++; await sess.close().catch(() => {}); return false; }
    const prev = kept.get(sess.job.key);
    if (prev && prev !== sess) await dropKept(prev); // 同一个 key 已经留着一页（上一次放手还在冻的路上）：旧的不要了
    kept.set(sess.job.key, sess);
    sess.keepTimer = setTimeout(() => { sess.keepTimer = null; stats.keptClosed++; unkeep(sess); sess.close().catch(() => {}); }, config.keepAliveMs);
    if (sess.keepTimer.unref) sess.keepTimer.unref();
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
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      for (const s of kept.values()) unkeep(s); // 闹钟停了，下面一起关
      for (const s of [...sessions]) { try { await s.close(); } catch (e) {} }
      const b = browser;
      browser = null;
      if (b) { try { await b.close(); } catch (e) {} }
    })();
    return closePromise;
  }

  return { open, capture, close, stats: () => Object.assign({}, stats, { browser: !!(browser && browser.connected), kept: kept.size }) };
}

module.exports = { createEngine };
