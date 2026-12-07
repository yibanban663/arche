'use strict';

// v0.142 常驻进程的兜底：未处理拒绝只记日志，不退出进程。
// Node 对未处理拒绝的缺省处理是打印后退出（exit code 1）。网关一个进程里跑着所有站点的会话，
// 某个会话的异步分支漏接了一个错误，不该让全部会话随进程重启一起掉（实测新浪重页一次
// timeout:snapshot 的未处理拒绝把网关带崩）。错误照常进日志（栈的前三行），问题不会被吞掉。
// 同一个进程只装一次。uncaughtException 不在这里管——那才是进程状态真的不可信的情形
let installed = false;
function installRejectionGuard(logger) {
  if (installed) return false;
  installed = true;
  const log = logger && typeof logger.log === 'function' ? logger : console;
  process.on('unhandledRejection', (error) => {
    try {
      const text = String((error && error.stack) || error).split('\n').slice(0, 3).join(' | ').slice(0, 300);
      log.log('[warn  ] unhandled rejection (process keeps running): ' + text);
    } catch (e) {}
  });
  return true;
}

module.exports = { installRejectionGuard };
