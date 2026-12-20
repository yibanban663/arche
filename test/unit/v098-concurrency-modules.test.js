'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createUiStateCache, computeSafeUiDelta, applySafeUiDelta } = require('../../edge/lib/uistate');
const { sanitizeCheckpoint } = require('../../edge/lib/dehydrate');
const { verifyShapeClean, tryFastCleanFilled } = require('../../edge/lib/fastfill');
const clean = require('../../edge/lib/clean');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { applyPresets } = require('../../edge/lib/presets');

test('uistate learns reversible attribute-only UI toggles and executes in Edge memory with zero text mutations', () => {
  const closed = '<div data-xy-id="0"><button data-xy-id="1" aria-expanded="false">Filter</button><div data-xy-id="2" class="panel" hidden="">Details</div></div>';
  const opened = '<div data-xy-id="0"><button data-xy-id="1" aria-expanded="true">Filter</button><div data-xy-id="2" class="panel open">Details</div></div>';
  const act = [{ kind: 'click', path: '0/0', mark: 'Filter' }];

  const ops = computeSafeUiDelta(closed, opened);
  assert.ok(ops && ops.length === 2);
  assert.equal(applySafeUiDelta(closed, ops, false), opened);
  assert.equal(applySafeUiDelta(opened, ops, true), closed);

  const cache = createUiStateCache({ confirmCount: 2 });
  // Observation 1: closed -> opened (calls=0, wrote=false)
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: act, calls: 0, wrote: false, landed: '/app', beforePath: '/app', beforeHtml: closed, afterHtml: opened }), false);
  // Not promoted yet after 1 observation
  assert.equal(cache.tryApply({ role: 'ops', pageShape: '/app', actions: act, currentHtml: closed }), null);
  // Observation 2: reverse toggle opened -> closed promotes immediately as reversible!
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: act, calls: 0, wrote: false, landed: '/app', beforePath: '/app', beforeHtml: opened, afterHtml: closed }), true);

  // Subsequent forward & reverse clicks hit in Edge memory
  const hit1 = cache.tryApply({ role: 'ops', pageShape: '/app', actions: act, currentHtml: closed });
  assert.ok(hit1 && hit1.reversible === true);
  assert.equal(hit1.html, opened);

  const hit2 = cache.tryApply({ role: 'ops', pageShape: '/app', actions: act, currentHtml: opened });
  assert.ok(hit2);
  assert.equal(hit2.html, closed);

  // Cross-role isolation: viewer cannot use ops rule
  assert.equal(cache.tryApply({ role: 'viewer', pageShape: '/app', actions: act, currentHtml: closed }), null);
  assert.equal(cache.stats().hits, 2);
  assert.equal(cache.stats().rules, 1);

  cache.invalidateRole('ops');
  assert.equal(cache.stats().rules, 0);
});

test('uistate strictly rejects text mutations, API calls, writes, navigations, and unsafe attributes/styles', () => {
  const before = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="a">User A</span></div>';
  const textChanged = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="b">User B</span></div>';
  const elemAdded = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="a">User A</span><p data-xy-id="3">New</p></div>';
  const unsafeStyle = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="a" style="background:url(https://evil.test/x)">User A</span></div>';
  const unsafeAttr = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="a" onclick="alert(1)">User A</span></div>';
  const safeAfter = '<div data-xy-id="0"><button data-xy-id="1">Go</button><span data-xy-id="2" class="b">User A</span></div>';

  assert.equal(computeSafeUiDelta(before, textChanged), null);
  assert.equal(computeSafeUiDelta(before, elemAdded), null);
  assert.equal(computeSafeUiDelta(before, unsafeStyle), null);
  assert.equal(computeSafeUiDelta(before, unsafeAttr), null);

  const cache = createUiStateCache({ confirmCount: 1 });
  const apiAct = [{ kind: 'click', path: '0/0', mark: 'Go' }];
  // Any API call permanently rejects the action
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: apiAct, calls: 1, wrote: false, landed: '/app', beforePath: '/app', beforeHtml: before, afterHtml: safeAfter }), false);
  // Even a later 0-call observation cannot revive a rejected action
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: apiAct, calls: 0, wrote: false, landed: '/app', beforePath: '/app', beforeHtml: before, afterHtml: safeAfter }), false);
  assert.equal(cache.stats().rules, 0);
  assert.equal(cache.stats().rejected, 1);

  // Navigation or write also rejected
  const navAct = [{ kind: 'click', path: '0/1', mark: 'Nav' }];
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: navAct, calls: 0, wrote: false, landed: '/other', beforePath: '/app', beforeHtml: before, afterHtml: safeAfter }), false);
  const writeAct = [{ kind: 'click', path: '0/2', mark: 'Save' }];
  assert.equal(cache.observe({ role: 'ops', pageShape: '/app', actions: writeAct, calls: 0, wrote: true, landed: '/app', beforePath: '/app', beforeHtml: before, afterHtml: safeAfter }), false);
  assert.equal(cache.stats().rules, 0);
});

test('dehydrate preserves scroll and non-sensitive form inputs while strictly stripping passwords and secret fields', () => {
  const cp = sanitizeCheckpoint({
    path: '/tickets/42?tab=edit',
    scroll: { x: 12.7, y: 640.2 },
    inputs: [
      { tag: 'INPUT', type: 'text', id: 'draft-title', name: 'title', value: 'Router flapping' },
      { tag: 'TEXTAREA', type: 'textarea', id: 'draft-note', value: 'Check port 3' },
      { tag: 'INPUT', type: 'checkbox', id: 'urgent-box', checked: true },
      { tag: 'SELECT', type: 'select-one', id: 'priority', value: 'high' },
      { tag: 'INPUT', type: 'password', id: 'login-pass', value: 'SuperSecret123!' },
      { tag: 'INPUT', type: 'text', id: 'api_token', value: 'ghp_leak_me_not' },
      { tag: 'INPUT', type: 'text', name: 'user_pwd_confirm', value: 'nope' },
      { tag: 'INPUT', type: 'text', name: 'otp_code', value: '123456' },
      { tag: 'INPUT', type: 'hidden', name: 'csrf', value: 'xyz' },
      { tag: 'INPUT', type: 'file', id: 'attachment', value: 'C:\\secret.pem' },
    ],
  });
  assert.ok(cp);
  assert.equal(cp.path, '/tickets/42?tab=edit');
  assert.deepEqual(cp.scroll, { x: 13, y: 640 });
  assert.equal(cp.inputs.length, 4);
  assert.deepEqual(cp.inputs.map((x) => x.id), ['draft-title', 'draft-note', 'urgent-box', 'priority']);
  assert.equal(cp.inputs[2].checked, true);

  // Rejects bad/external paths
  assert.equal(sanitizeCheckpoint({ path: 'https://evil.test/x', scroll: { x: 0, y: 0 }, inputs: [] }), null);
  assert.equal(sanitizeCheckpoint({ path: '//evil.test/x', scroll: { x: 0, y: 0 }, inputs: [] }), null);
});

test('fastfill verifies clean shapes once and falls back to full parse5 on dangerous HTML or origin host presence', () => {
  clean.setOrigin('http://origin.internal:8080');
  const sample = { title: 'Dashboard', html: '<div data-xy-id="0"><h1>Hello Alice</h1><p>Order 1001</p></div>', css: 'body{color:#111}' };
  const meta = verifyShapeClean(sample, clean, null);
  assert.ok(meta);
  meta.rawCss = sample.css;

  // Safe filled HTML skips parse5 cleanly
  const fast = tryFastCleanFilled({ title: 'Dashboard', html: '<div data-xy-id="0"><h1>Hello Bob</h1><p>Order 1002</p></div>', css: 'body{color:#111}' }, meta, clean, 'origin.internal');
  assert.ok(fast);
  assert.equal(fast.html, '<div data-xy-id="0"><h1>Hello Bob</h1><p>Order 1002</p></div>');
  assert.equal(fast.cleaned.pages, 1);

  // Any dangerous HTML or origin hostname forces fallback (returns null)
  assert.equal(tryFastCleanFilled({ title: 'X', html: '<div><script>alert(1)</script></div>', css: sample.css }, meta, clean, 'origin.internal'), null);
  assert.equal(tryFastCleanFilled({ title: 'X', html: '<img src="/a.png" onerror="alert(1)">', css: sample.css }, meta, clean, 'origin.internal'), null);
  assert.equal(tryFastCleanFilled({ title: 'X', html: '<a href="javascript:alert(1)">x</a>', css: sample.css }, meta, clean, 'origin.internal'), null);
  assert.equal(tryFastCleanFilled({ title: 'X', html: '<div>Contact origin.internal</div>', css: sample.css }, meta, clean, 'origin.internal'), null);

  // Dirty sample shape is never verified for fastfill
  const dirtyMeta = verifyShapeClean({ title: 'Dirty', html: '<div onclick="x()">hi</div>', css: '' }, clean, null);
  assert.equal(dirtyMeta, null);
});

test('engine-options and presets validate and enable v0.98.0 concurrency defaults cleanly', () => {
  const def = normalizeEngineOptions({ originUrl: 'http://127.0.0.1:9000/' });
  assert.equal(def.leanMedia, false);
  assert.equal(def.v8MaxOldSpaceMb, 0);
  assert.equal(def.browserMaxRenders, 0);
  assert.equal(def.pressureFreezeRatio, 0.72);
  assert.equal(def.pressureEvictRatio, 0.84);

  const tuned = normalizeEngineOptions({ originUrl: 'http://127.0.0.1:9000/', leanMedia: true, v8MaxOldSpaceMb: 192, browserMaxRenders: 1500 });
  assert.equal(tuned.leanMedia, true);
  assert.equal(tuned.v8MaxOldSpaceMb, 192);
  assert.equal(tuned.browserMaxRenders, 1500);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://127.0.0.1:9000/', v8MaxOldSpaceMb: -1 }), TypeError);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://127.0.0.1:9000/', v8MaxOldSpaceMb: 99999 }), TypeError);

  const envFast = applyPresets({ RBI_UX_MODE: 'fast' });
  assert.equal(envFast.RBI_LEAN_MEDIA, '1');
  assert.equal(envFast.RBI_FAST_FILL, '1');
  assert.equal(envFast.RBI_UISTATE, '1');
  assert.equal(envFast.RBI_LOCAL_UI, '1');
  assert.equal(envFast.RBI_DEHYDRATE, '1');
  assert.equal(envFast.RBI_V8_MAX_OLD_SPACE_MB, '192');

  // Explicit user override respected
  const envOverride = applyPresets({ RBI_UX_MODE: 'universal', RBI_UISTATE: '0', RBI_LEAN_MEDIA: '0' });
  assert.equal(envOverride.RBI_UISTATE, '0');
  assert.equal(envOverride.RBI_LEAN_MEDIA, '0');
  assert.equal(envOverride.RBI_LOCAL_UI, '1');
});
