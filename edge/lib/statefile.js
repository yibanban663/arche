'use strict';
// 状态目录里的一份文件（清单、样子）：先写临时文件、再换名字——读的人要么看到旧的一份、要么看到新的一份，不会读到半截。
// 两种写法（edge/edge.js 按 RBI_STATE_ASYNC 选）：
//   同步（缺省，和以前一样）：当场写、写完才回。写着的时候边缘手里的事都停着：样子文件上兆，磁盘慢的时候一回就是两三百毫秒，
//     正好赶在发帧、转接口的那一会儿上。
//   不同步：写交给线程去做，马上回。同一份文件一回没写完又要写：记下来，写完了再写一回——内容是那时再要的，写出的是最新的一份。
//   内容由一个函数给（真要写的时候才调）。出错只说一声（log），别的照常
const fs = require('node:fs');
const path = require('node:path');
const inflight = new Map(); // 文件 → 正在写的那一回（again：写着的时候又要写了一回）

function writeStateFile(dir, name, text, log, async, io) {
  const f = io || fs, file = path.join(dir, name), suf = process.env.RBI_WORKER_PREFIX ? ('.' + process.env.RBI_WORKER_PREFIX + process.pid) : '', tmp = file + '.tmp' + suf;
  const say = (e) => { try { if (log) log(String((e && e.message) || e).slice(0, 120)); } catch (e2) {} };
  if (!async) {
    try { f.mkdirSync(dir, { recursive: true }); f.writeFileSync(tmp, text()); f.renameSync(tmp, file); return true; } catch (e) { say(e); return false; }
  }
  const running = inflight.get(file);
  if (running) { running.again = true; return; } // 正写着：写完了再写一回
  const state = { again: false };
  inflight.set(file, state);
  const done = () => { if (state.again) { state.again = false; run(); } else inflight.delete(file); };
  const fail = (e) => { say(e); done(); };
  const run = () => {
    let body;
    try { body = text(); } catch (e) { return fail(e); }
    f.mkdir(dir, { recursive: true }, (e) => {
      if (e) return fail(e);
      f.writeFile(tmp, body, (e2) => {
        if (e2) return fail(e2);
        f.rename(tmp, file, (e3) => (e3 ? fail(e3) : done()));
      });
    });
  };
  run();
}

module.exports = { writeStateFile };
