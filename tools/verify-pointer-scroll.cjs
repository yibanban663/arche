'use strict';

const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer');

const mirrorDoc = require('./mirror-client.cjs'); // 镜像文档在 #mirrorFrame 里，见该文件头
async function main() {
  const url = process.env.MIRROR_URL;
  if (!url) throw new Error('Set MIRROR_URL to a mirror of test/fixtures/scroll.html');
  const output = process.env.EVIDENCE_DIR;
  if (output) fs.mkdirSync(output, { recursive: true });
  const results = [];
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-proxy-server'],
    defaultViewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
  });
  try {
    for (const kind of ['visible', 'outer', 'inner']) {
      const context = await browser.createBrowserContext(); // 各用独立的浏览器上下文：同一上下文里的新标签页会接着上一个标签页的会话
      const page = await context.newPage();
      const frames = [];
      const cdp = await page.createCDPSession();
      await cdp.send('Network.enable');
      cdp.on('Network.webSocketFrameSent', ({ response }) => {
        frames.push(JSON.parse(response.payloadData));
      });
      const result = { kind, pass: false, frames };
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.bringToFront();
        await mirrorDoc.waitForFunction(page, () => document.querySelector('#outer-count')?.textContent === '0', { timeout: 20000 });
        await mirrorDoc.waitForFunction(page, () => document.querySelector('#state-select').value === '1', { timeout: 5000 });
        // One real mouse click, without waiting for the auto-scroll event or retrying.
        await mirrorDoc.click(page, '#' + kind + '-button');
        await mirrorDoc.waitForFunction(page, kind => document.querySelector('#' + kind + '-count').textContent === '1', { timeout: 5000 }, kind);
        if (kind === 'visible') await mirrorDoc.waitForFunction(page, () => document.querySelector('#state-select').value === '2', { timeout: 5000 });
        result.pass = true;
      } catch (error) {
        result.error = error.message;
      } finally {
        results.push(result);
        console.log(JSON.stringify({ kind, pass: result.pass, error: result.error }));
        await context.close();
      }
    }
  } finally {
    await browser.close();
    if (output) fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(results, null, 2));
  }
  if (results.some(result => !result.pass)) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
