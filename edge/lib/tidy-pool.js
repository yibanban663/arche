'use strict';
// 净化（lib/clean.js 的 page）放进 worker 线程池：边缘的主线程不再被“解析、净化、写回”整份文档占着。80 个人同时打开一页的时候，
// 每一份都要过这一道，以前是在主线程上一份接一份排着做，谁都要等。
//   createTidyPool({ size, origin, scrubOrigin }) → { tidy(页), close(), stats }
//   tidy(页) 回一个 Promise：结果和主线程上 clean.page(页) 的一模一样（用例里逐页比过）。页对象上只带走净化要读的那几项。
//   线程里没接住的错、线程退出：它手上那一页回到主线程上做（fallback），再起一个线程（rebuilt），后面的一页照旧走线程。
//   线程起不来（这个 Node 不让开线程一类的）：全部回到主线程上做。
//   只在边缘开着 RBI_SANITIZE_WORKERS 时用；缺省关着，照旧在主线程上做（edge.js 的 tidy）。
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const clean = require('./clean');
const scrub = require('./scrub');

const DEFAULT_WORKER = path.join(__dirname, 'tidy-worker.js');
const MAX_WORKERS = 8;
const FIELDS = ['title', 'html', 'css', 'docAttrs', 'bodyAttrs', 'docStyle', 'bodyStyleAttr', 'docClass', 'bodyClass', 'docType']; // clean.page 读的几项；页对象上别的（函数一类的）不进线程

function createTidyPool(opt) {
  const o = opt || {};
  const size = Math.max(1, Math.min(MAX_WORKERS, Math.round(o.size) || 1));
  const file = o.workerFile || DEFAULT_WORKER;
  const data = Object.assign({ origin: String(o.origin || ''), scrubOrigin: !!o.scrubOrigin, proto: !!o.proto }, o.workerData || {});
  clean.setOrigin(data.origin); // 回到主线程上做的时候用的也是同一个规矩
  clean.setProto(data.proto === true);
  const scrubText = scrub.make(o.scrubOrigin ? data.origin : '');
  const st = { size, done: 0, fallback: 0, rebuilt: 0, refused: 0 }; // done：线程里做完的；fallback：线程死了、回到主线程上做的；rebuilt：重新起了几个线程；refused：净化不了、没给的
  const threads = []; // 每个位置一个线程 { w, job }；job = 它手上那一页（空着就是 null）
  const queue = [];
  let seq = 0, closed = false, broken = false;
  const onMain = (page) => clean.page(page, { scrub: scrubText });
  const settle = (job, m) => {
    if (m && m.ok) { st.done++; job.resolve(m.page); return; }
    st.refused++;
    const err = new Error((m && m.message) || 'page cannot be cleaned');
    err.reason = (m && m.reason) || 'clean';
    job.reject(err);
  };
  const fallback = (job) => { st.fallback++; try { job.resolve(onMain(job.page)); } catch (e) { job.reject(e); } };
  const pump = () => { for (const th of threads) { if (!th || th.job || !queue.length) continue; const job = queue.shift(); th.job = job; th.w.postMessage({ id: job.id, page: job.page }); } };
  const start = (slot) => {
    let w;
    try { w = new Worker(file, { workerData: data }); }
    catch (e) { broken = true; return null; } // 起不了线程：都回到主线程上做
    const th = { w, job: null };
    threads[slot] = th;
    w.on('message', (m) => { const job = th.job; if (!job || !m || m.id !== job.id) return; th.job = null; settle(job, m); pump(); });
    w.on('error', () => {}); // 线程里没接住的错：接着会有 exit，在那里处理
    w.on('exit', () => {
      if (closed || threads[slot] !== th) return; // 关池的时候、或者这个位置已经换了新的线程
      threads[slot] = null;
      if (th.job) { const job = th.job; th.job = null; fallback(job); }
      st.rebuilt++;
      start(slot);
      pump();
    });
    return th;
  };
  for (let i = 0; i < size; i++) start(i);
  return {
    stats: st,
    tidy(page) {
      const picked = Object.create(null);
      for (const k of FIELDS) picked[k] = page ? page[k] : undefined;
      if (broken || closed) return new Promise((resolve, reject) => { try { resolve(onMain(picked)); } catch (e) { reject(e); } });
      return new Promise((resolve, reject) => { queue.push({ id: ++seq, page: picked, resolve, reject }); pump(); });
    },
    close() { closed = true; for (const job of queue.splice(0)) fallback(job); return Promise.all(threads.filter(Boolean).map((th) => th.w.terminate())); }, // 池里还排着的回到主线程上做完；线程手里的一页不等了
  };
}
module.exports = { createTidyPool, FIELDS };
