'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const { startStack } = require('../support/stack');

test('real Chromium: RBI_KEEP_REAL reuses kept page even when RBI_DELTA=0 (againIn >= 1, againFresh === 0) and S1.3 optimistic UI gives <50ms visual feedback', { timeout: 120000 }, async (t) => {
  const stack = await startStack({
    keepMs: 60000,
    keepReal: true,
    goLearn: true,
    optimisticUi: true,
    delta: false,
  });
  t.after(() => stack.stop());

  const a1 = await stack.login('admin1');
  // Open /projects directly in a real visitor Chromium browser
  const browser = await puppeteer.launch({ headless: true, args: ['--disable-dev-shm-usage', '--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const sidVal = a1.cookie.split('=')[1];
  await page.setCookie({ name: 'rbi_sid', value: sidVal, url: stack.url });

  const resp = await page.goto(stack.url + '/projects', { waitUntil: 'networkidle2', timeout: 30000 });
  assert.equal(resp.status(), 200);
  const metaCheck = await page.evaluate(() => ({
    optMeta: !!document.querySelector('meta[name="rbi-optimistic"]'),
    keepRealMeta: !!document.querySelector('meta[name="rbi-keep-real"]'),
    deltaMeta: !!document.querySelector('meta[name="rbi-delta"]'),
    dbg: typeof window.__rbiDebug === 'function' ? window.__rbiDebug() : null,
  }));
  assert.equal(metaCheck.optMeta, true, 'rbi-optimistic meta present');
  assert.equal(metaCheck.keepRealMeta, true, 'rbi-keep-real meta present');
  assert.equal(metaCheck.deltaMeta, false, 'rbi-delta stays OFF');
  assert.equal(metaCheck.dbg && metaCheck.dbg.doc, true, 'myDoc is tracked even with RBI_DELTA=0');
  assert.equal(metaCheck.dbg && metaCheck.dbg.optimistic, true, 'optimistic UI enabled in rbi.js');

  // Click #more button and measure optimistic UI feedback latency (<50ms) and completion
  const btn = await page.$('#more');
  assert.ok(btn, '#more button exists on /projects');

  const feedback = await page.evaluate(() => new Promise((resolve) => {
    const el = document.querySelector('#more');
    const t0 = performance.now();
    const obs = new MutationObserver(() => {
      if (el.getAttribute('data-rbi-pending') === '1') {
        const dt = performance.now() - t0;
        obs.disconnect();
        resolve({ marked: true, ms: dt, ariaBusy: el.getAttribute('aria-busy') });
      }
    });
    obs.observe(el, { attributes: true, attributeFilter: ['data-rbi-pending', 'aria-busy'] });
    el.click();
    setTimeout(() => { obs.disconnect(); resolve({ marked: false, ms: -1 }); }, 500);
  }));
  assert.equal(feedback.marked, true, 'optimistic pending attribute applied on click');
  assert.equal(feedback.ariaBusy, 'true', 'aria-busy set on click');
  assert.ok(feedback.ms < 50, 'optimistic visual feedback must appear in <50ms, got ' + feedback.ms + 'ms');

  // Wait for /rbi/act response to apply and clear busy/pending
  await page.waitForFunction(() => {
    const d = window.__rbiDebug && window.__rbiDebug();
    return d && !d.busy && document.querySelectorAll('[data-rbi-pending="1"]').length === 0;
  }, { timeout: 15000 });

  // Second click to verify kept page reuse on consecutive actions!
  const tClick2 = Date.now();
  await page.click('#more');
  await page.waitForFunction(() => {
    const d = window.__rbiDebug && window.__rbiDebug();
    return d && !d.busy;
  }, { timeout: 15000 });
  const click2Ms = Date.now() - tClick2;

  const st = (await stack.admin('GET', '/rbi/admin/state')).json;
  assert.ok(st.stats.againIn >= 1, 'kept page MUST be reused with RBI_DELTA=0! stats=' + JSON.stringify({ againIn: st.stats.againIn, againFresh: st.stats.againFresh, click2Ms }));
  assert.equal(st.stats.againFresh, 0, 'zero full page reopens on in-page clicks! stats=' + JSON.stringify({ againIn: st.stats.againIn, againFresh: st.stats.againFresh }));
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-rbi-pending="1"]').length), 0, 'zero optimistic residue after response');
});
