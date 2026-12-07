'use strict';
// v0.131 的不变量：页面因“访客不在”（后台太久 / 空闲）被释放后，管家类消息不复活页面；页面不在时不发对账请求
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HOUSEKEEPING_TYPES, AWAY_EVICT_REASONS, messageRevivesPage } = require('../lib/visitor-visibility');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('v0.131: housekeeping messages never revive a page that was released because the visitor is away', () => {
  const hidden = { reason: 'hidden' }, idle = { reason: 'idle' }, cap = { reason: 'cap' }, retain = { reason: 'retain' };
  assert.equal(messageRevivesPage('ping', hidden, false, true), false, 'ping never revives');
  for (const t of ['fp', 'repair', 'repaint', 'release', 'mode']) {
    assert.ok(HOUSEKEEPING_TYPES.has(t), t + ' is housekeeping');
    assert.equal(messageRevivesPage(t, hidden, false, true), false, t + ' does not revive a page released for a hidden visitor');
    assert.equal(messageRevivesPage(t, idle, false, false), false, t + ' does not revive a page released for an idle visitor');
    assert.equal(messageRevivesPage(t, cap, false, true), true, t + ' after a capacity eviction keeps the old behaviour');
    assert.equal(messageRevivesPage(t, retain, false, true), true, t + ' after a retain eviction keeps the old behaviour');
  }
  // 访客刚回来、心跳还没到就操作：真实输入必须照旧复活
  for (const t of ['mouse', 'key', 'scroll', 'dom', 'domclick', 'touch', 'composition', 'composition-commit', 'navigate', 'history', 'hello', 'upload-begin', 'upload-chunk', 'upload-end']) {
    assert.equal(messageRevivesPage(t, hidden, false, true), true, t + ' is a real visitor action and revives even while the visitor is marked away');
    assert.equal(HOUSEKEEPING_TYPES.has(t), false, t + ' is not housekeeping');
  }
  assert.equal(messageRevivesPage('fp', null, true, true), false, 'release in flight and the visitor is hidden: the reason is not known yet, treat as away');
  assert.equal(messageRevivesPage('mouse', null, true, true), true);
  assert.equal(messageRevivesPage('fp', null, true, false), true, 'release in flight but the visitor is around: old behaviour');
  assert.equal(messageRevivesPage('fp', null, false, true), true, 'nothing released: the caller never asks, and the answer keeps the old behaviour');
  for (const r of ['hidden', 'idle']) assert.ok(AWAY_EVICT_REASONS.has(r), r + ' is an away reason');
  assert.equal(AWAY_EVICT_REASONS.has('cap'), false); assert.equal(AWAY_EVICT_REASONS.has('retain'), false);
});

test('v0.131: the server asks the gate before reviving, logs the cause, and sends no audit request without a page', () => {
  const gate = server.indexOf('if (!messageRevivesPage(m.type, pageEvicted, evicting, visitorVis.hidden)) {');
  const cause = server.indexOf("logger.log('[idle  ] revive by msg:', m.type);");
  const revive = server.indexOf("try { await revivePage(); } catch (e) { livePages.delete(ws); logger.log('[idle  ] revive fail:', e && e.message); }");
  assert.ok(gate > 0 && cause > gate && revive > cause, 'gate → cause → revive, in this order');
  assert.ok(server.slice(gate, revive).includes('return;'), 'a housekeeping message is dropped, not processed');
  assert.ok(server.includes("const { createVisitorVisibility, messageRevivesPage } = require('./lib/visitor-visibility');"), 'the gate is required');
  assert.ok(server.includes("if (mode === 'dom' && domActive && ws && ws.readyState === 1 && page && !pageEvicted) sendJson({ type: 'fp-req', seq: fpState.seq, ids: fpState.ids });"), 'the continuous fidelity audit is silent while the page is released');
  assert.ok(server.includes("if (pageEvicted && pageEvicted.reason === 'hidden' && !dead) {"), 'a returning visitor still gets the page back through showPage');
  assert.ok(server.includes("if (HIDDEN_RELEASE_MS > 0 && visitorVis.backgrounded && page && !pageEvicted && !evicting && Date.now() - visitorVis.hiddenAt >= HIDDEN_RELEASE_MS) evictPage('hidden');"), 'the release rule itself is untouched');
  assert.ok(server.includes('let keepoutLogged = false;'), 'the drop is logged once per session');
});
