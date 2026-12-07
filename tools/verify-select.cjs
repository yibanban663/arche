'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const puppeteer = require('puppeteer');
const { selectValue } = require('./verify-vikunja.cjs');
const mirrorDoc = require('./mirror-client.cjs');
// 下拉框放在两个地方各验一遍：页面正文里；入口页里同源、不带脚本的 iframe 内（入口页的镜像文档就是这种文档，verify-vikunja.cjs 的
// selectValue 在镜像模式下经 mirror-client.cjs 进到那里）。这里没有会话：内容、监听都是本脚本建好的
(async () => {
  // 入口页要有真实地址：iframe 里的空白文档经 document.open() 换成带 doctype 的文档后，地址取自入口页
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><meta charset="utf-8"><title>select</title></head><body style="margin:0">'
      + '<iframe id="mirrorFrame" sandbox="allow-same-origin" style="display:block;width:400px;height:120px;border:0"></iframe></body></html>');
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    for (const mirror of [false, true]) {
      const page = await browser.newPage();
      await page.goto('http://127.0.0.1:' + site.address().port + '/', { waitUntil: 'load' });
      const view = mirror ? mirrorDoc.view(page) : page; // 镜像模式进 iframe 里的文档，否则就是页面本身
      await page.evaluate((mirror) => {
        let doc = document;
        if (mirror) {
          const frame = document.getElementById('mirrorFrame');
          frame.contentDocument.open(); frame.contentDocument.write('<!doctype html><html><head></head><body></body></html>'); frame.contentDocument.close();
          doc = frame.contentDocument;
        }
        doc.body.innerHTML = '<select><option value="0">Unset</option><option value="2">Medium</option></select>';
        window.events = [];
        for (const type of ['input', 'change']) doc.addEventListener(type, event => window.events.push({ type, value: event.target.value }));
      }, mirror);
      const stale = mirror ? await view.evaluateHandle(() => document.querySelector('select')) : await page.$('select');
      await view.evaluate(() => {
        const select = document.querySelector('select');
        select.replaceWith(select.cloneNode(true));
      });
      assert.deepEqual(await stale.select('2'), ['2']);
      assert.deepEqual(await page.evaluate(() => window.events), [], 'Detached selection reports a value without reaching the root listener');
      assert.equal(await view.$eval('select', element => element.value), '0');
      assert.equal(await selectValue(page, mirror, '2'), '2');
      assert.deepEqual(await page.evaluate(() => window.events), [{ type: 'input', value: '2' }, { type: 'change', value: '2' }]);
      await page.close();
    }
    console.log('Detached select negative control and atomic live selection passed in the document and in the mirror frame');
  } finally { await browser.close(); site.closeAllConnections(); await new Promise((resolve) => site.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
