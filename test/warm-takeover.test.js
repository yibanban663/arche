'use strict';
// v0.132 的不变量：热页记录自己的引导环境；访客环境一致才允许直接接管（只拍快照、不重新导航）；
// 引导环境的仿真会话随热页存活并被冻结流程复用
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createWarmPageManager, warmEnvMatches } = require('../lib/warm-pages');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

// mock：浏览器池 + context + page；pageEnv 是页面“读回”的语言/时区
function makeMocks({ pageEnv = { lang: 'en-US', tz: 'UTC' }, failEnvRead = false } = {}) {
  const state = { released: 0, pages: [], sent: [], detached: 0 };
  let live = 0, idle = 2;
  function makePage() {
    const p = {
      handlers: new Map(), loadedUrl: '',
      setRequestInterception: async () => {},
      evaluateOnNewDocument: async () => {},
      evaluate: async () => { if (failEnvRead) throw new Error('no context'); return pageEnv; },
      goto: async (url) => { p.loadedUrl = url; return null; },
      url: () => p.loadedUrl,
      on: (ev, fn) => { p.handlers.set(ev, fn); },
      off: (ev, fn) => { if (p.handlers.get(ev) === fn) p.handlers.delete(ev); },
      createCDPSession: async () => ({ send: async (m, a) => { state.sent.push([m, a]); }, detach: async () => { state.detached++; } }),
    };
    state.pages.push(p);
    return p;
  }
  const pool = {
    stats: () => ({ size: live + idle, live, idle }),
    acquire: async () => {
      live += 1; idle -= 1;
      return { browser: {}, context: { newPage: async () => makePage() }, exclusive: (fn) => fn(), release: async () => { state.released += 1; live -= 1; idle += 1; } };
    },
  };
  return { pool, state };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (pool, extra) => createWarmPageManager(Object.assign({ browserPool: pool, warmup: 1, ttlMs: 60000, requestAllowed: () => true, logger: { log: () => {} }, stepTimeoutMs: 30 }, extra || {}));

test('v0.132: a visitor takes over a warm page without re-navigation only when language and timezone match the warm boot environment', () => {
  const env = { lang: 'zh-CN', tz: 'Asia/Shanghai' };
  assert.equal(warmEnvMatches({ lang: 'zh-CN', tz: 'Asia/Shanghai' }, env), true);
  assert.equal(warmEnvMatches({ lang: 'zh-cn', tz: 'Asia/Shanghai' }, env), true, 'the language compare ignores case');
  assert.equal(warmEnvMatches({ lang: 'en-US', tz: 'Asia/Shanghai' }, env), false, 'different language');
  assert.equal(warmEnvMatches({ lang: 'zh-CN', tz: 'UTC' }, env), false, 'different timezone');
  assert.equal(warmEnvMatches({ lang: 'zh-CN' }, env), false, 'a visitor that reported no timezone');
  assert.equal(warmEnvMatches({ lang: 'zh-CN', tz: 'Asia/Shanghai' }, null), false, 'a warm page without a recorded environment');
  assert.equal(warmEnvMatches({ lang: 'zh-CN', tz: 'Asia/Shanghai' }, { lang: '', tz: 'UTC' }), false, 'a warm page whose language could not be read');
  assert.equal(warmEnvMatches(null, env), false);
});

test('v0.132: the warm page records the environment it was booted in, and applies the configured locale/timezone through a session that survives freezing', async () => {
  const { pool, state } = makeMocks({ pageEnv: { lang: 'zh-CN', tz: 'Asia/Shanghai' } });
  const mgr = mk(pool, { warmLang: 'zh-CN', warmTz: 'Asia/Shanghai' });
  mgr.register('http://a/', 'http://a/');
  await sleep(1200); // 入库后 800ms 冻结
  const e = mgr.take('http://a/');
  assert.ok(e, 'stored');
  assert.deepEqual(e.env, { lang: 'zh-CN', tz: 'Asia/Shanghai' }, 'the environment read back from the booted page');
  const sends = state.sent.map((s) => s[0]);
  const tzAt = sends.indexOf('Emulation.setTimezoneOverride');
  assert.ok(tzAt >= 0 && sends.indexOf('Emulation.setLocaleOverride') >= 0, 'configured: ' + sends.join(','));
  assert.deepEqual(state.sent[tzAt][1], { timezoneId: 'Asia/Shanghai' });
  assert.deepEqual(state.sent.find((s) => s[0] === 'Emulation.setLocaleOverride')[1], { locale: 'zh-CN' });
  assert.ok(tzAt < sends.indexOf('Page.setWebLifecycleState'), 'the overrides are set before the page is frozen');
  assert.equal(e.frozen, true, 'frozen after the delay');
  assert.ok(e.envCdp && e.cdp === e.envCdp, 'freezing reuses the emulation session instead of opening another');
  assert.equal(state.detached, 0, 'the emulation session is never detached while the page lives');
  await mgr.stop();
});

test('v0.132: without configuration the container default environment is recorded; a page whose environment cannot be read records none', async () => {
  const a = makeMocks({ pageEnv: { lang: 'en-US', tz: 'UTC' } });
  const ma = mk(a.pool);
  ma.register('http://a/', 'http://a/'); await sleep(60);
  const e1 = ma.take('http://a/');
  assert.deepEqual(e1.env, { lang: 'en-US', tz: 'UTC' });
  assert.equal(a.state.sent.filter((s) => /^Emulation\./.test(s[0])).length, 0, 'no emulation is sent when nothing is configured');
  await ma.stop();
  const b = makeMocks({ failEnvRead: true });
  const mb = mk(b.pool);
  mb.register('http://b/', 'http://b/'); await sleep(60);
  const e2 = mb.take('http://b/');
  assert.ok(e2 && e2.url === 'http://b/', 'the page is still stored');
  assert.equal(e2.env, null, 'no environment → the server re-navigates as before');
  assert.equal(warmEnvMatches({ lang: 'en-US', tz: 'UTC' }, e2.env), false);
  await mb.stop();
});

test('v0.132: the server decides the warm takeover by comparing environments and passes XY_WARM_LANG / XY_WARM_TZ', () => {
  assert.ok(server.includes("const { createWarmPageManager, warmEnvMatches } = require('./lib/warm-pages');"), 'the comparison is required');
  const line = "if (warmEntry && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(String(hello.lang || '').trim())) visitorEnvChanged = !warmEnvMatches(hello, warmEntry.env);";
  const gate = 'if (warmEntry && !visitorEnvChanged && !schemeReboot && initialUrl === sessionOrigin && (Date.now() - warmEntry.loadedAt) <= config.sessionWarmupTtl) {';
  const scheme = 'try { schemeReboot = await applyVisitorScheme(hello); } catch (e) {}';
  assert.ok(server.includes(line), 'the takeover decision');
  const at = server.indexOf(line), g = server.indexOf(gate), s = server.indexOf(scheme);
  assert.ok(at > 0 && g > at && at < s && s > 0 && s < g && s - at < 3000, 'decided right after the visitor env was applied, before the scheme check and the takeover gate');
  assert.ok(server.includes("warmLang: String(process.env.XY_WARM_LANG || '').trim().slice(0, 35),"), 'XY_WARM_LANG');
  assert.ok(server.includes("warmTz: String(process.env.XY_WARM_TZ || '').trim().slice(0, 64),"), 'XY_WARM_TZ');
  assert.ok(server.includes("logger.log('[warm  ] snapshot-only takeover:', page.url());"), 'the fast path still logs');
  assert.ok(server.includes('await gotoDoc(page, initialUrl);'), 'mismatching visitors still get a fresh navigation (v0.146: only waiting for the main frame)');
});
