'use strict';
// 起来的时候核源站外壳（资源文件名里带内容哈希，见 edge.js 的 shellFingerprint）：核成了才读盘上留下的样子（lib/roles.js 的 setShell）。
//   刚起来那一回常常核不成——源站一时没答（不是 200、超时）。以前只核这一回：核不成，盘上的样子就一直不读，每一页都现收，直到下一次重启。
//   现在：头一回核成为止，隔一会儿再核（最多 tries 回）；之后照老样子隔 intervalMs 核一回（外壳换了版本，样子作废）。
//   头一回核成以前，盘上那一份一直带着——哪一回核成，哪一回读。
//   测试见 test/unit/shell-start.test.js
function startShellCheck(o) {
  let saved = null, first = true, tries = 0, stopped = false, again = null, running = false;
  try { saved = o.readSaved(); } catch (e) { saved = null; }
  const check = async () => {
    if (stopped || running) return;
    running = true;
    try {
      let fp = '';
      try { fp = await o.fingerprint(); } catch (e) { fp = ''; }
      if (stopped) return;
      if (!fp) { // 没核成
        if (first && ++tries < o.tries) { again = setTimeout(check, o.retryMs); if (again.unref) again.unref(); }
        return;
      }
      const withSaved = first ? saved : null;
      first = false;
      o.apply(fp, withSaved); // 头一回带着盘上那一份
    } finally { running = false; }
  };
  const timer = setInterval(check, o.intervalMs);
  if (timer.unref) timer.unref();
  check();
  return {
    check,
    stop() { stopped = true; clearInterval(timer); if (again) clearTimeout(again); },
  };
}

module.exports = { startShellCheck };
