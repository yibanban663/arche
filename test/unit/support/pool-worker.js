'use strict';
// 单测里给线程池用的线程：做的净化和真的那一个一样（edge/lib/tidy-run.js），另外按 workerData 的吩咐：
//   sleepMs  每一页先原地忙这么久（用来看线程忙着的时候主线程是不是还被占着）
//   crashOn  标题是它的那一页来了，线程里出一个没接住的错（线程就是这么死的：不答复，退出）
const { parentPort, workerData } = require('node:worker_threads');
const { setup } = require('../../../edge/lib/tidy-run');

const run = setup(workerData);
const sleepMs = (workerData && workerData.sleepMs) || 0, crashOn = (workerData && workerData.crashOn) || '';
parentPort.on('message', (m) => {
  if (crashOn && m.page && m.page.title === crashOn) throw new Error('this thread was told to die on this page');
  if (sleepMs) { const t0 = Date.now(); while (Date.now() - t0 < sleepMs); }
  let out;
  try { out = { id: m.id, ok: true, page: run(m.page) }; }
  catch (e) { out = { id: m.id, ok: false, reason: e && e.reason, message: String((e && e.message) || e).slice(0, 120) }; }
  parentPort.postMessage(out);
});
