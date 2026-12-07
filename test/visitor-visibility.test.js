'use strict';
// v0.122 的不变量：访客看不见时源站页面退到后台（纯状态机）；dom 模式下暂停源站页面的无限循环动画；各处接线
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createVisitorVisibility, PASSIVE_TYPES, HIDE_DELAY_MS } = require('../lib/visitor-visibility');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), client = rd('client/index.html'), helpers = rd('lib/page-helpers.js');

test('v0.122: the origin page is backgrounded only after the visitor tab has been hidden for the delay', () => {
  const v = createVisitorVisibility({});
  assert.equal(v.onMessage('ping', 'visible', 1000), null);
  assert.equal(v.wantHide(5000), false, 'a visible visitor never hides the page');
  assert.equal(v.onMessage('ping', 'hidden', 10000), null);
  assert.equal(v.wantHide(10000 + HIDE_DELAY_MS - 1), false, 'not before the delay');
  assert.equal(v.wantHide(10000 + HIDE_DELAY_MS), true, 'exactly at the delay');
  v.markBackgrounded();
  assert.equal(v.wantHide(20000), false, 'already backgrounded: no repeated trigger');
});

test('v0.122: any visitor input brings the page back first; passive replies while hidden do not', () => {
  const v = createVisitorVisibility({ hideDelayMs: 1000 });
  v.onMessage('ping', 'hidden', 0); v.markBackgrounded();
  for (const t of ['fp', 'repair', 'repaint', 'release', 'upload-begin', 'upload-chunk', 'upload-end']) {
    assert.ok(PASSIVE_TYPES.has(t), t + ' is passive');
    assert.equal(v.onMessage(t, undefined, 500), null, t + ' alone does not bring the page back');
    assert.equal(v.backgrounded, true);
    assert.equal(v.hidden, true, t + ' does not count as presence');
  }
  assert.equal(v.onMessage('ping', undefined, 600), null, 'a ping without visibility info changes nothing');
  for (const t of ['mouse', 'key', 'scroll', 'dom', 'domclick', 'touch', 'dnd', 'composition', 'navigate', 'history', 'mode', 'hello']) {
    v.onMessage('ping', 'hidden', 700); // hidden again
    assert.equal(v.onMessage(t, undefined, 800), 'show', t + ' is presence and requires showPage first');
    assert.equal(v.hidden, false);
  }
  // back to visible through a ping
  v.onMessage('ping', 'hidden', 900); v.markBackgrounded();
  assert.equal(v.onMessage('ping', 'visible', 1000), 'show', 'becoming visible brings the page back');
  v.markForegrounded();
  assert.equal(v.onMessage('ping', 'visible', 1100), null, 'no change: nothing to do');
  assert.equal(v.onMessage('mouse', undefined, 1200), null, 'input while already in front needs no show');
});

test('v0.122: a quick tab switch (hidden then visible inside the delay) never backgrounds the page', () => {
  const v = createVisitorVisibility({ hideDelayMs: 3000 });
  v.onMessage('ping', 'hidden', 0); v.onMessage('ping', 'visible', 1500);
  assert.equal(v.wantHide(2999), false); assert.equal(v.wantHide(5000), false); assert.equal(v.wantHide(60000), false);
  v.reset();
  assert.equal(v.backgrounded, false);
});

test('v0.122: only infinite animations are paused on the origin page, and only once per animation', () => {
  const m = /window\.__xyPauseInfinite = (\(\) => \{[\s\S]*?\n  \};)\n/.exec(helpers);
  assert.ok(m, 'the helper exists in the page hook');
  const pause = new Function('return (' + m[1].slice(0, -1) + ')')();
  const anim = (iterations, name) => ({ name, playState: 'running', effect: { getComputedTiming: () => ({ iterations }) }, pause() { this.playState = 'paused'; this.pausedTimes = (this.pausedTimes || 0) + 1; } });
  const infinite = anim(Infinity, 'spinner'), once = anim(1, 'enter'), transition = anim(1, 'hover'), broken = { effect: { getComputedTiming() { throw new Error('x'); } }, pause() { throw new Error('nope'); } };
  let list = [infinite, once, transition, broken];
  global.document = { getAnimations: () => list };
  try {
    assert.equal(pause(), 1, 'one infinite animation paused');
    assert.equal(infinite.playState, 'paused'); assert.equal(once.playState, 'running'); assert.equal(transition.playState, 'running');
    assert.equal(pause(), 0, 'already paused animations are skipped');
    assert.equal(infinite.pausedTimes, 1);
    const late = anim(Infinity, 'late-spinner'); list = [infinite, late, once];
    assert.equal(pause(), 1, 'an infinite animation that appeared later is paused on the next sweep');
    document.getAnimations = () => { throw new Error('no animations api'); };
    assert.equal(pause(), 0, 'a page without the Web Animations API is harmless');
  } finally { delete global.document; }
});

test('v0.122: the server wires visibility (heartbeat, input path, 1 Hz trigger) and cleans up its blank page', () => {
  assert.ok(server.includes("require('./lib/visitor-visibility')"), 'the state machine is required');
  assert.ok(server.includes("if (visitorVis.onMessage(m.type, m.vis, Date.now()) === 'show') { try { await showPage(); } catch (e) {} }"), 'every client message goes through the visibility state machine');
  assert.ok(server.includes('if (visitorVis.wantHide(now)) hidePage();'), 'the 1 Hz timer triggers backgrounding');
  assert.ok(server.includes("if (!ctx || ctx === page.browser().defaultBrowserContext()) return;"), 'pages in the shared default context are never backgrounded');
  assert.ok(server.includes('frontPending = true; try { frontPage = await ctx.newPage(); } finally { frontPending = false; }'), 'a blank page is created lazily in the session context, flagged while creating');
  assert.ok(server.includes('if (frontPending || (frontPage && t === frontPage.target())) return;'), 'the popup guard (closes every new page in the session context) exempts the blank page');
  assert.ok(server.includes('focusSession = warmEntry.cdp;'), 'the CDP session that enabled focus emulation (warm-page thaw) is remembered');
  assert.ok(server.includes("await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: false })"), 'focus emulation is switched off through that same session before backgrounding (it is per-session in Chrome)');
  assert.ok(server.includes("await focusSession.send('Emulation.setFocusEmulationEnabled', { enabled: true })"), 'focus emulation is restored when the visitor is back');
  assert.ok(server.includes("const vis = await page.evaluate(() => document.visibilityState).catch(() => '?');"), 'the resulting visibility is logged');
  assert.ok(server.includes('if (window.__xyPauseInfinite) window.__xyPauseInfinite();'), 'infinite animations are paused on the dom-mode 1 Hz sweep');
  const evict = server.indexOf("if (p) { try { p.close().catch(() => {}); } catch (e3) {} }");
  assert.ok(evict > 0 && server.slice(evict, evict + 200).includes('closeFrontPage();'), 'evicting the page closes the blank page');
  const revive = server.indexOf('page = reviveSource.context ? await reviveSource.context.newPage() : await reviveSource.browser.newPage();');
  assert.ok(revive > 0 && server.slice(revive, revive + 260).includes('closeFrontPage();'), 'a revived page is treated as foreground'); //（v0.151 这两行之间多了一行 trackDocLoad）
  const close = server.indexOf('logger.log(`[sess  ] close (');
  assert.ok(close > 0 && server.slice(close - 120, close).includes('closeFrontPage();'), 'session cleanup closes the blank page');
});

test('v0.122: the client reports tab visibility with every heartbeat and immediately on visibilitychange', () => {
  assert.ok(client.includes("{ type: 'ping', t: performance.now(), fp, vis: document.visibilityState } : { type: 'ping', t: performance.now(), vis: document.visibilityState }"), 'the 1 s heartbeat carries visibility');
  assert.ok(client.includes("document.addEventListener('visibilitychange', () => { try { if (connected && ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: performance.now(), vis: document.visibilityState })); } catch (e) {} });"), 'visibilitychange is reported at once');
  const hidden = client.slice(client.indexOf("if (document.visibilityState === 'visible') return;"), client.indexOf("if (document.visibilityState === 'visible') return;") + 300);
  assert.ok(hidden.includes("vis: document.visibilityState"), 'the hidden-tab keepalive ping carries visibility too');
});
