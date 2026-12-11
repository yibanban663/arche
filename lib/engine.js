'use strict';
// 引擎：边缘要新收一页时才调用的库。
//   const engine = createEngine({ originUrl: 'https://example.test/' });
//   const doc = await engine.capture({ path: '/somewhere', storage: { … }, data: async (call) => ({ status, headers, body }) });
//   await engine.close();
// 引入这个包不监听端口，也不自己启动浏览器：第一次收页时才启动一台，之后每次收页在它里面开一个新的上下文，收完就连页面一起关掉。
// 这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。
const puppeteer = require('puppeteer').default; // 默认导出是那个可写的对象（模块命名空间上的属性是只读的，宿主的用例换不掉它）
const { normalizeEngineOptions } = require('./engine-options');
const { CaptureSession, EngineError } = require('./capture');
const { pageHelpers } = require('./page-helpers');

function createEngine(options) {
  const config = normalizeEngineOptions(options);
  { // 页面里的辅助脚本按这个源站写好（脚本里留了源站前缀的占位）
    const esc = JSON.stringify(config.origin).slice(1, -1);
    config.helpers = pageHelpers(config.page).split('__XY_DEFAULT_PREFIX__').join(esc).split('__XY_ORIGIN_PREFIX__').join(esc);
  }
  const log = (...a) => { try { config.logger.log(...a); } catch (e) {} };
  const stats = { opened: 0, done: 0, failed: 0, refused: 0, active: 0, peak: 0, ms: 0, launches: 0 }; // 只有计数
  let browser = null, launching = null, closed = false, closePromise = null;
  const sessions = new Set();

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

  // 开一页。用完必须 close()：页面和它的上下文才会关
  async function open(job) {
    if (closed) throw new EngineError('CLOSED', 'engine is closed');
    if (stats.active >= config.maxConcurrent) { stats.refused++; throw new EngineError('LIMIT', 'too many pages are being captured'); } // 同时在收的页有上限：排不排队、等多久由宿主定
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
    return sess;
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

  // 关：在收的几页一起收掉，浏览器关掉。幂等
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      for (const s of [...sessions]) { try { await s.close(); } catch (e) {} }
      const b = browser;
      browser = null;
      if (b) { try { await b.close(); } catch (e) {} }
    })();
    return closePromise;
  }

  return { open, capture, close, stats: () => Object.assign({}, stats, { browser: !!(browser && browser.connected) }) };
}

module.exports = { createEngine };
