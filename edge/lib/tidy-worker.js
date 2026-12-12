'use strict';
// 净化放进 worker 线程时线程里跑的那一段（见 tidy-pool.js）：收到一页，净化好发回去。净化本身在 tidy-run.js。
//   线程里要知道的只有两样：源站地址、文字里源站地址换不换。都在 workerData 里，起线程的时候给
const { parentPort, workerData } = require('node:worker_threads');
const { setup } = require('./tidy-run');

const run = setup(workerData);
parentPort.on('message', (m) => { // { id, 页 } 进来，{ id, ok, 页 } 或者 { id, ok: false, reason } 出去
  let out;
  try { out = { id: m.id, ok: true, page: run(m.page) }; }
  catch (e) { out = { id: m.id, ok: false, reason: (e && e.reason) || 'clean', message: String((e && e.message) || e).slice(0, 120) }; }
  parentPort.postMessage(out);
});
