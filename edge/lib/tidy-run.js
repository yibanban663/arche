'use strict';
// 净化一页要用的东西（纯计算，lib/clean.js 的 page）。主线程和 worker 线程用的是同一个（见 tidy-worker.js、tidy-pool.js）：
// 线程里要知道的只有两样——源站地址（站内、外站的判断）、文字里源站地址换不换。
//   setup({ origin, scrubOrigin }) → (页) → 净化好的页。解析不了的抛错（reason = clean）：这一页不给
const clean = require('./clean');
const scrub = require('./scrub');

function setup(d) {
  clean.setOrigin(String((d && d.origin) || ''));
  clean.setProto(d && d.proto === true);
  const scrubText = scrub.make(d && d.scrubOrigin ? d.origin : '');
  return (page) => clean.page(page, { scrub: scrubText });
}
module.exports = { setup };
