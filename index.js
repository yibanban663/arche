'use strict';
// Arche：边缘要新收一页时才调用的页面引擎。这里是本包的入口（接法见 docs/API.md）。
//   const engine = createEngine({ originUrl: 'https://example.test/' });
//   const doc = await engine.capture({ path, storage, data });   // 一份没有源站脚本的文档
//   await engine.close();
// 引入包不会监听端口，也不会自己启动浏览器。宿主创建引擎实例，用完关闭。
// 这个实例是边缘后面的引擎，不是按每个访客留着的浏览器。
// 现成的宿主在仓库里：边缘 edge/edge.js，收 DOM 的服务 service/collector.js。
const { createEngine } = require('./lib/engine');

// 只收一页就关：给用不着留实例的宿主
async function capture(options, job) {
  const engine = createEngine(options);
  try { return await engine.capture(job); } finally { await engine.close(); }
}

module.exports = { createEngine, capture };
