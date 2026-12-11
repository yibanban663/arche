'use strict';
// 镜像里要以非 root 运行 Chromium、沙箱开着（运行时挂 docker/seccomp-chromium.json）。用的是引擎自己的启动参数。
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const { normalizeEngineOptions } = require('../lib/engine-options');

(async () => {
  assert.notEqual(process.getuid(), 0, 'the container must not run as root');
  const launch = normalizeEngineOptions({ originUrl: 'https://example.test/' }).launch;
  assert.ok(!launch.args.includes('--no-sandbox'), 'the engine does not turn the sandbox off by default');
  const browser = await puppeteer.launch(launch);
  try {
    const page = await browser.newPage();
    await page.goto('chrome://sandbox');
    assert.match(await page.evaluate(() => document.body.innerText), /You are adequately sandboxed/);
    console.log(JSON.stringify({ uid: process.getuid(), sandboxed: true }));
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
