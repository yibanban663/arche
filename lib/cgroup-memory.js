'use strict';
// 容器内存读数（页面名额的最终依据，见 server.js 的 memoryHeadroom）。
//   用量：cgroup v2 取 memory.current，v1 取 memory.usage_in_bytes；两种口径都扣掉可回收的文件缓存
//   （v2 inactive_file / v1 total_inactive_file）——文件缓存（下发过的静态资源、上传下载读过的文件、Chromium
//   自身的映射）内核随时可以回收，算成"已用"会让引擎在大流量后误判内存吃紧，把所有新会话挡在排队里
//   （v1 此前不扣：测试机实测 Chrome 装载高峰时文件缓存上百 MB；v2 一直扣）。
//   上限：v2 memory.max，v1 memory.limit_in_bytes；无上限（v1 给的是接近 2^63 的数）或读不到返回 0（= 不设内存保护）。
// fs 参数仅供测试注入（缺省 node:fs）。
function createCgroupReader(fs = require('node:fs')) {
  const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; } };
  const num = (file, re) => {
    const txt = read(file);
    if (txt === null) return NaN;
    const m = re ? re.exec(txt) : null;
    return Number(re ? (m ? m[1] : NaN) : txt);
  };
  const minusCache = (used, file, re) => {
    const cache = num(file, re);
    return Math.max(0, used - (Number.isFinite(cache) ? cache : 0));
  };
  return {
    used() {
      const cur = num('/sys/fs/cgroup/memory.current');
      if (Number.isFinite(cur)) return minusCache(cur, '/sys/fs/cgroup/memory.stat', /\binactive_file (\d+)/);
      const v1 = num('/sys/fs/cgroup/memory/memory.usage_in_bytes');
      if (Number.isFinite(v1)) return minusCache(v1, '/sys/fs/cgroup/memory/memory.stat', /^total_inactive_file (\d+)/m);
      return null; // 读不到（无 cgroup 或非容器）：调用方按"不设内存保护"处理
    },
    limit() {
      const cur = num('/sys/fs/cgroup/memory.max');
      if (Number.isFinite(cur) && cur > 0) return cur; // v2 无上限时文件内容是 "max" → NaN
      const v1 = num('/sys/fs/cgroup/memory/memory.limit_in_bytes');
      if (Number.isFinite(v1) && v1 > 0 && v1 < 1e15) return v1;
      return 0;
    },
  };
}

module.exports = { createCgroupReader };
