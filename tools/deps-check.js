'use strict';
// 镜像构建时的自检（见 Dockerfile）：依赖装好了，puppeteer 认的那个浏览器在。以运行时的那个用户跑——浏览器在它的缓存目录下。
(async () => {
  const p = require('puppeteer');
  require('fs').accessSync(await p.executablePath());
  require('ws');
  require('parse5');
  console.log('deps ok');
})().catch((e) => { console.error(e.message); process.exit(1); });
