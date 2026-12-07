'use strict';
// v0.125 的不变量：访客在后台太久 → 关闭源站页面但保留上下文；访客回来 → 立即主动复活
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('v0.125: a visitor hidden for the release delay releases the origin page (context kept); returning revives it at once', () => {
  assert.ok(server.includes("const HIDDEN_RELEASE_MS = Math.max(0, parseInt(process.env.XY_HIDDEN_RELEASE_SECS === undefined ? '300' : process.env.XY_HIDDEN_RELEASE_SECS, 10) || 0) * 1000;"), 'XY_HIDDEN_RELEASE_SECS (default 300 s, 0 disables)');
  assert.ok(server.includes("if (HIDDEN_RELEASE_MS > 0 && visitorVis.backgrounded && page && !pageEvicted && !evicting && Date.now() - visitorVis.hiddenAt >= HIDDEN_RELEASE_MS) evictPage('hidden');"), 'the 1 Hz timer releases a long-hidden page');
  assert.ok(server.includes("if ((reason === 'idle' || reason === 'hidden') && ws.readyState !== 1) return;"), 'never release for a disconnected visitor');
  assert.ok(/sessionUploads\.hasPending\(\)\)\) \{ if \(reason === 'hidden'\) return;/.test(server), 'in-flight transfers block the release (retried next tick)');
  assert.ok(/domStarting\) \{ if \(reason === 'hidden'\) return;/.test(server), 'a snapshot in flight blocks the release (retried next tick)');
  assert.ok(server.includes('pageEvicted = { url: evUrl, sx, sy, reason };'), 'the eviction remembers why');
  assert.ok(server.includes("if (pageEvicted && pageEvicted.reason === 'hidden' && !dead) {"), 'returning revives a page that was released for absence');
  assert.ok(server.includes("revivePage = reviveSource.context ? await reviveSource.context.newPage() : await reviveSource.browser.newPage();") === false, 'sanity: revive wording untouched');
  assert.ok(server.includes('page = reviveSource.context ? await reviveSource.context.newPage() : await reviveSource.browser.newPage();'), 'revival reuses the session BrowserContext (cookies/login survive)');
});
