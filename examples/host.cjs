'use strict';

// 最小的宿主：用引擎收一页，只打印文档的大小和有没有脚本（不打印页面内容）。
//   ORIGIN_URL=https://example.test/ PAGE_PATH=/somewhere node examples/host.cjs
// 页面的数据请求这里一个都不转（data 返回空值，页面收到 403）。真正的宿主要拿真凭证去答复它们：见 docs/API.md。
const { capture } = require('..');

(async () => {
  const doc = await capture({ originUrl: process.env.ORIGIN_URL || 'https://example.test/' }, {
    path: process.env.PAGE_PATH || '/',
    data: async () => null,
  });
  console.log(JSON.stringify({
    path: doc.path,
    titleLength: doc.title.length,
    htmlLength: doc.html.length,
    cssLength: doc.css.length,
    scriptTags: (doc.html.match(/<script[\s>]/gi) || []).length,
    settled: doc.settled,
  }));
})().catch((error) => {
  console.error(error.code || error.message);
  process.exit(1);
});
