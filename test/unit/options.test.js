'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');

test('engine options have one required field and safe defaults', () => {
  const c = normalizeEngineOptions({ originUrl: 'https://example.test' });
  assert.equal(c.originUrl, 'https://example.test/');
  assert.equal(c.origin, 'https://example.test');
  assert.deepEqual(c.requestOrigins, []);
  assert.equal(c.maxConcurrent, 8); // pages captured at once
  assert.equal(c.quietMs, 300);
  assert.equal(c.quietLongMs, 300, 'no long window unless the host asks for one: then it is the same as the window, which is no long window');
  assert.equal(c.maxWaitMs, 8000);
  assert.equal(c.bridgeTimeoutMs, 15000);
  assert.equal(c.stepTimeoutMs, 20000);
  assert.equal(c.snapshotTimeoutMs, 10000);
  assert.equal(c.bodyMaxChars, 1024 * 1024);
  assert.equal(c.keepAliveMs, 0); // nothing is kept unless the host asks for it
  assert.equal(c.keepAliveMax, 8);
  assert.equal(c.warmPages, 0); // no blank page is got ready unless the host asks for it
  assert.equal(c.warmPageMaxAgeMs, 60000);
  assert.equal(c.warmPrepare, false); // a page that is got ready is left empty unless the host asks for the set-up to be installed on it
  assert.equal(c.chromiumSandbox, true);
  assert.deepEqual(c.viewport, { width: 1400, height: 900 });
  assert.equal(c.page.noPaint, 'opacity');
  assert.equal(c.page.canvasStream, true);
  assert.equal(c.page.glStream, false);
  assert.equal(c.logger, console);
  assert.equal(c.launch.headless, true);
  assert.ok(!c.launch.args.includes('--no-sandbox'), 'the Chromium sandbox stays on');
  assert.ok(c.launch.args.some((a) => a.includes('HttpsUpgrades')), 'a fresh browser must not upgrade http to https on its own');
  assert.deepEqual(c.launch.defaultViewport, { width: 1400, height: 900, deviceScaleFactor: 1 });
});

test('the long window is never below the window: one named below it is brought up to the window (which leaves no long window)', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'https://example.test', quietMs: 300, quietLongMs: 600 }).quietLongMs, 600);
  assert.equal(normalizeEngineOptions({ originUrl: 'https://example.test', quietMs: 300, quietLongMs: 100 }).quietLongMs, 300);
  assert.equal(normalizeEngineOptions({ originUrl: 'https://example.test', quietMs: 300, quietLongMs: 60000 }).quietLongMs, 60000);
});

test('invalid options fail before anything is created', () => {
  const o = { originUrl: 'https://example.test/' };
  for (const bad of [undefined, null, [], 'https://example.test/', {},
    { originUrl: '' }, { originUrl: 'file:///tmp/a' }, { originUrl: 'http://user:password@localhost/' }, { originUrl: 'not a url' },
    { ...o, maxConcurrent: 0 }, { ...o, maxConcurrent: 1.5 }, { ...o, maxConcurrent: 257 }, { ...o, quietMs: -1 }, { ...o, quietLongMs: -1 }, { ...o, quietLongMs: 1.5 }, { ...o, quietLongMs: 60001 }, { ...o, maxWaitMs: 50 },
    { ...o, bridgeTimeoutMs: 100 }, { ...o, stepTimeoutMs: 500 }, { ...o, snapshotTimeoutMs: 10 }, { ...o, bodyMaxChars: 10 },
    { ...o, keepAliveMs: -1 }, { ...o, keepAliveMs: 1.5 }, { ...o, keepAliveMs: 3600001 }, { ...o, keepAliveMax: -1 }, { ...o, keepAliveMax: 257 }, { ...o, keepAliveMax: 2.5 },
    { ...o, warmPages: -1 }, { ...o, warmPages: 9 }, { ...o, warmPages: 1.5 }, { ...o, warmPages: '2' }, { ...o, warmPageMaxAgeMs: 99 }, { ...o, warmPageMaxAgeMs: 3600001 }, { ...o, warmPrepare: 'yes' }, { ...o, warmPrepare: 1 },
    { ...o, chromiumSandbox: 'no' }, { ...o, requestOrigins: 'https://a.example' }, { ...o, requestOrigins: [42] }, { ...o, requestOrigins: ['ftp://a.example'] }, { ...o, requestOrigins: ['https://u:p@a.example'] },
    { ...o, viewport: 1400 }, { ...o, viewport: [] }, { ...o, viewport: { width: 100 } }, { ...o, viewport: { width: 3000, height: 900 } },
    { ...o, launchOptions: [] }, { ...o, logger: 5 }]) {
    assert.throws(() => normalizeEngineOptions(bad), TypeError, JSON.stringify(bad));
  }
});

test('extra request origins are reduced to origins; launch options override the defaults (args replaces the whole list, as before)', () => {
  const c = normalizeEngineOptions({ originUrl: 'https://example.test/a/b?x=1', requestOrigins: ['https://cdn.example:8443/x', 'http://static.example'],
    chromiumSandbox: false, launchOptions: { headless: false, args: ['--one-flag'] }, viewport: { width: 1000, height: 700 }, logger: { log() {} } });
  assert.equal(c.originUrl, 'https://example.test/a/b?x=1', 'the address is kept as given; pages open on its origin');
  assert.equal(c.origin, 'https://example.test');
  assert.deepEqual(c.requestOrigins, ['https://cdn.example:8443', 'http://static.example']);
  assert.equal(c.chromiumSandbox, false);
  assert.deepEqual(c.launch.args, ['--one-flag'], 'launchOptions.args replaces the built-in list; the host then decides about the sandbox itself');
  assert.equal(c.launch.headless, false);
  assert.deepEqual(c.launch.defaultViewport, { width: 1000, height: 700, deviceScaleFactor: 1 });
  assert.equal(c.logger.log(''), undefined);
  const s = normalizeEngineOptions({ originUrl: 'https://example.test/', chromiumSandbox: false });
  assert.deepEqual(s.launch.args.slice(0, 2), ['--no-sandbox', '--disable-setuid-sandbox']);
});

test('the page helper settings are passed through unchanged', () => {
  const c = normalizeEngineOptions({ originUrl: 'http://localhost/' });
  assert.deepEqual(Object.keys(c.page).sort(), ['canvasOpsBudget', 'canvasStream', 'elbit', 'fontAlign', 'glOpsBudget', 'glStream', 'maskInputTypes', 'noPaint', 'pageWatch', 'protoUrls', 'redactAttributes', 'skelFast', 'styleUrls', 'thawQuiet']);
});
