'use strict';
// 在页面里看着、看够了当场就拍（pageWatch，缺省关；见 docs/EDGE.md“看和拍都在页面里做”）。这一层只用假的页：看交给页面的那几条（名字、带的规矩和数）和拿回来的那一张怎么记。
//   宿主那边来回问“静了没有”、看够了再另发一条“拍一张”，每一条都得排在页面自己的任务后面等；开着时规矩、数交给页面，看和拍在页面里的同一回做，
//   拍到的那一张宿主紧接着要的那一张（snapshot）就是它。页面上没有这一段、那一条没回来：照以前那样。
//   交给页面的三条：watchNow（起了就回，不挂一条等结果的命令）、watchTake（一小会儿一回问“有结果没有”）、watchStop（叫停）
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureSession } = require('../../lib/capture');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const { pageHelpers } = require('../../lib/page-helpers');

const ORIGIN = 'http://example.test';
const SIG = { url: '/projects', els: 12, len: 340, vals: '' };
const SNAP = { html: '<p id="a">taken inside the page</p>', title: 'T', css: '', docClass: 'c', docAttrs: '', docStyle: null, bodyClass: '', bodyAttrs: '', bodyStyleAttr: null, docType: '<!DOCTYPE html>' };
const times = () => ({ ctx: 0, setup: 0, goto: 0, settle: 0, shot: 0, act: 0, wait: 0, calls: 0, callMs: 0, short: 0, watch: 0 });
const tick = () => new Promise((r) => setImmediate(r));

// 一张假的页：每一条交给它的都记下 [函数的名字, 带的数]，怎么答回答由 answer 决定；没说的那一条就是这条用例不该有的
function fake(options, answer) {
  const config = normalizeEngineOptions(Object.assign({ originUrl: ORIGIN }, options));
  const calls = [];
  const page = {
    isClosed: () => false, url: () => ORIGIN + '/projects', goto: async () => {}, once() {}, off() {},
    evaluate: (fn, arg) => {
      const name = typeof fn === 'function' ? fn.name : 'script', text = String(fn);
      calls.push([name, arg]);
      const how = answer(name, text);
      return how instanceof Error ? Promise.reject(how) : Promise.resolve(typeof how === 'function' ? how() : how);
    },
  };
  const sess = Object.create(CaptureSession.prototype);
  Object.assign(sess, { config, page, job: { path: '/projects' }, times: times(), snapshots: 0, shotDom: null, shotSig: null, lastShot: null, readyShot: null, liveCut: 0, width: 1400, height: 900, dead: false, closed: false, bridgeIn: 0, bridgeLastAt: 0 });
  return { sess, calls, config, page };
}
// 页面里看着的那一个：起得来（watchNow 回 true），结果放在 watchTake 上（只放一回，之后回 undefined = 还没有；给了函数的就照函数回的，undefined = 还没有）
const watched = (result, rest) => (name, text) => {
  if (name === 'watchNow') return true;
  if (name === 'watchTake') { if (typeof result === 'function') return result(); const r = result; result = undefined; return r; }
  if (name === 'watchStop') return undefined;
  return rest ? rest(name, text) : new Error('unexpected page call ' + name);
};
// 以前那一套拍法要问页面的那几条（见 takeSnapshot）
const OLD_WAY = (name, text) => {
  if (name === 'TAG_SIG') return 'q1.q2';
  if (name === 'DOM_SIG') return SIG;
  if (name === 'script' || text.includes('setPaint')) return undefined;
  if (text.includes('snapshotReal')) return { html: '<p id="a">taken the old way</p>', title: 'T', css: '', docClass: '', docAttrs: '', docStyle: null, bodyClass: '', bodyAttrs: '', bodyStyleAttr: null, docType: '' };
  return new Error('unexpected page call ' + name);
};
const names = (calls) => calls.map((c) => c[0]);

test('settle, on: one look inside the page carries the rules of settleDown; the picture it took there is the one the host gets next — nothing else is asked of the page', async () => {
  const f = fake({ pageWatch: true }, watched({ settled: 'quiet', snap: SNAP, tag: 'k1.k2', dom: SIG, ms: 12, short: 1, now: SIG }));
  f.sess.shotDom = { url: '/projects', els: 40, len: 900, vals: '' };
  f.sess.snapshots = 1;
  assert.equal(await f.sess.settle(), 'quiet');
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake']);
  assert.deepEqual(f.calls[0][1], { mode: 'settle', quiet: 300, quietLong: 300, expectCalls: undefined, calls: 0, extra: 0, share: 0, baseEls: 40, tornWait: 1200, maxWait: 8000 });
  assert.equal(f.calls[1][1], 'settle');
  assert.deepEqual([f.sess.times.watch, f.sess.times.shot, f.sess.times.short], [1, 12, 1], 'the picture and its milliseconds are counted');
  const shot = await f.sess.snapshot();
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake'], 'the host does not ask for a second picture');
  assert.equal(shot.html, SNAP.html);
  assert.equal(shot.timing.watch, 1);
  assert.deepEqual([f.sess.shotSig, f.sess.shotDom, f.sess.snapshots, f.sess.lastShot.html], ['k1.k2', SIG, 2, SNAP.html], 'it is the latest picture in every respect');
  assert.equal(f.sess.readyShot, null, 'and it is handed out only once');
});

test('settle, on: what the job and the engine name goes in — the job’s own window and expected number of data calls, the long window, the torn share', async () => {
  const f = fake({ pageWatch: true, quietMs: 200, quietLongMs: 600, tornShare: 10 }, watched({ settled: 'timeout', snap: SNAP, tag: null, dom: SIG, ms: 3 }));
  f.sess.job = { path: '/projects', quiet: 150, expectCalls: 7 };
  assert.equal(await f.sess.settle(250), 'timeout');
  assert.deepEqual(f.calls[0][1], { mode: 'settle', quiet: 150, quietLong: 600, expectCalls: 7, calls: 0, extra: 250, share: 10, baseEls: 0, tornWait: 1200, maxWait: 8000 });
});

test('settle, on: how many data calls this capture has made so far goes in — the page counts from it, not from what the kept page had left over', async () => {
  const f = fake({ pageWatch: true }, watched({ settled: 'quiet', snap: SNAP, dom: SIG, ms: 2 }));
  f.sess.times.calls = 4;
  f.sess.bridgeLastAt = 0;
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(f.calls[0][1].calls, 4);
});

test('settle, on: asked again and again until the page has a result (a small command that returns at once each time)', async () => {
  let n = 0;
  const f = fake({ pageWatch: true }, watched(() => (n++ < 3 ? undefined : { settled: 'quiet', snap: SNAP, tag: 'k', dom: SIG, ms: 2 })));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake', 'watchTake', 'watchTake', 'watchTake']);
});

test('settle, on: the page has no such look (the old page script) — it is waited for the old way, and nothing counts as taken inside the page', async () => {
  const f = fake({ pageWatch: true, quietMs: 40 }, (name, text) => (name === 'watchNow' ? new TypeError('Cannot read properties of undefined') : name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name)));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.ok(names(f.calls).filter((x) => x === 'DOM_SIG').length >= 2, 'asked the old way, more than once');
  assert.equal(names(f.calls).includes('watchTake'), false);
  assert.equal(f.sess.times.watch, 0);
  assert.equal(f.sess.readyShot, null);
});

test('settle, on: the page is gone while it is looked at — it says so at once, it does not wait the window out the old way', async () => {
  const f = fake({ pageWatch: true, quietMs: 40 }, watched(null));
  f.page.isClosed = () => true;
  await assert.rejects(f.sess.settle(), /Target closed|not open/);
  assert.deepEqual(names(f.calls), ['watchNow']);
});

test('settle, on: the page could not take the picture — the page still counts as settled, and the host takes it the old way', async () => {
  const f = fake({ pageWatch: true }, watched({ settled: 'quiet', err: 'snapshot failed' }, OLD_WAY));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(f.sess.times.watch, 0);
  const shot = await f.sess.snapshot();
  assert.equal(shot.html, '<p id="a">taken the old way</p>');
  assert.ok(names(f.calls).includes('TAG_SIG'), 'the old steps were taken');
  assert.equal(f.sess.times.watch, 0);
});

test('settle, on: the look was stopped and nothing came back (null) — waited for the old way', async () => {
  const f = fake({ pageWatch: true, quietMs: 40 }, watched(null, (name) => (name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name))));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.ok(names(f.calls).filter((x) => x === 'DOM_SIG').length >= 2);
  assert.equal(f.sess.times.watch, 0);
});

test('settle, off (the default): the page is asked the old way — nothing named watchNow', async () => {
  const f = fake({ quietMs: 40 }, (name) => (name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name)));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(names(f.calls).includes('watchNow'), false);
  assert.equal(f.sess.times.watch, 0);
});

test('changed, on: the look and the picture are taken inside the page; the base picture, the hold and the limits go in with it', async () => {
  const base = { url: '/projects', els: 40, len: 900, vals: '3.' };
  const f = fake({ pageWatch: true, earlyHoldMs: 50, tornShare: 10 }, watched({ moved: true, snap: SNAP, tag: 'k1.k2', dom: SIG, ms: 9 }));
  f.sess.shotDom = base;
  assert.equal(await f.sess.changed(800), true);
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake']);
  assert.deepEqual(f.calls[0][1], { mode: 'change', base, hold: 50, share: 10, loose: false, maxMs: 800, gapMs: 400, minEls: 16, minChars: 400 });
  assert.equal(f.calls[1][1], 'change');
  assert.equal(f.sess.times.watch, 1);
  const shot = await f.sess.snapshot();
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake']);
  assert.equal(shot.html, SNAP.html);
});

test('changed, on, the looks after the first frame (loose): the flag goes in', async () => {
  const f = fake({ pageWatch: true }, watched({ moved: false }));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(8000, undefined, true), false);
  assert.equal(f.calls[0][1].loose, true);
});

test('changed, on: the page says it did not change — false, and nothing is taken', async () => {
  const f = fake({ pageWatch: true }, watched({ moved: false }));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(800), false);
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake']);
  assert.deepEqual([f.sess.times.watch, f.sess.readyShot], [0, null]);
});

test('changed, on: the settled side was first (until.done) — false; the look inside the page is told to stop; the picture it had is not taken', async () => {
  const gate = { done: false };
  const f = fake({ pageWatch: true }, watched(() => { gate.done = true; return { moved: true, snap: SNAP, tag: 'k1.k2', dom: SIG, ms: 5 }; }));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(800, gate), false);
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake', 'watchStop']);
  assert.equal(f.calls[2][1], 'change');
  assert.deepEqual([f.sess.times.watch, f.sess.readyShot], [0, null]);
});

test('changed, on: the settled side was already first when the look begins — nothing is asked of the page at all', async () => {
  const f = fake({ pageWatch: true }, watched({ moved: true, snap: SNAP }));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(800, { done: true }), false);
  assert.deepEqual(names(f.calls), ['watchNow', 'watchStop']);
  assert.equal(f.sess.times.watch, 0);
});

test('changed, on: the look inside the page was stopped (null comes back) — false at once, nothing is taken, the page is not asked the old way', async () => {
  const f = fake({ pageWatch: true }, watched(null));
  f.sess.shotDom = SIG;
  const t = Date.now();
  assert.equal(await f.sess.changed(800), false);
  assert.ok(Date.now() - t < 2000, 'it does not sit out the limit (the limit carries several seconds of room for the picture)');
  assert.deepEqual(names(f.calls), ['watchNow', 'watchTake']);
});

test('settle, on: the look inside the page was stopped (null comes back) — waited for the old way at once, not out to the limit', async () => {
  const f = fake({ pageWatch: true, quietMs: 40 }, watched(null, (name) => (name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name))));
  const t = Date.now();
  assert.equal(await f.sess.settle(), 'quiet');
  assert.ok(Date.now() - t < 8000, 'not out to the limit');
  assert.ok(names(f.calls).filter((x) => x === 'DOM_SIG').length >= 2, 'asked the old way');
  assert.equal(f.sess.times.watch, 0);
});

test('changed, on: the page has no such look — it is looked at the old way', async () => {
  const f = fake({ pageWatch: true, earlyHoldMs: 50 }, (name) => (name === 'watchNow' ? new TypeError('Cannot read properties of undefined') : name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name)));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(60), false, 'it did not change');
  assert.equal(names(f.calls)[0], 'watchNow');
  assert.ok(names(f.calls).filter((x) => x === 'DOM_SIG').length >= 1);
  assert.equal(f.sess.times.watch, 0);
});

test('changed, off (the default): the page is asked the old way — nothing named watchNow', async () => {
  const f = fake({}, (name) => (name === 'DOM_SIG' ? SIG : new Error('unexpected page call ' + name)));
  f.sess.shotDom = SIG;
  assert.equal(await f.sess.changed(60), false);
  assert.equal(names(f.calls).includes('watchNow'), false);
});

// 那一张交回来了，宿主对一眼（stillQuiet）。为什么：页面里那一个判“静止”，在途的请求数是宿主告诉它的；宿主的命令、页面新发的请求有一会儿没送到，
//   宿主还不知道有请求在途，页面里的那一个就按“静止了”拍了。对不上就不用这一张，照以前那样
test('settle, on: a data call is in flight when the picture comes back — the picture is not used; the page is told to stop and waited for the old way', async () => {
  let f, result = { settled: 'quiet', snap: SNAP, tag: 'k', dom: SIG, ms: 12, now: SIG };
  f = fake({ pageWatch: true, quietMs: 40 }, (name) => {
    if (name === 'watchNow') return true;
    if (name === 'watchTake') { if (!result) return undefined; const r = result; result = null; f.sess.bridgeIn = 1; return r; }
    if (name === 'watchStop') return undefined;
    if (name === 'DOM_SIG') { f.sess.bridgeIn = 0; return SIG; }
    return new Error('unexpected page call ' + name);
  });
  assert.equal(await f.sess.settle(), 'quiet');
  assert.deepEqual(names(f.calls).slice(0, 3), ['watchNow', 'watchTake', 'watchStop']);
  assert.ok(names(f.calls).includes('DOM_SIG'), 'then waited for the old way');
  assert.deepEqual([f.sess.times.watch, f.sess.readyShot, f.sess.snapshots], [0, null, 0], 'the picture from the page is neither counted nor handed out');
});

test('settle, on: the last data call came back less than one window ago — not used', async () => {
  let f;
  f = fake({ pageWatch: true, quietMs: 300 }, watched(() => { f.sess.bridgeLastAt = Date.now() - 100; return { settled: 'quiet', snap: SNAP, dom: SIG, ms: 2, now: SIG }; }, (name) => (name === 'DOM_SIG' ? (f.sess.bridgeLastAt = 0, SIG) : new Error('unexpected page call ' + name))));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(f.sess.times.watch, 0);
});

test('settle, on: exactly one window since the last data call, none in flight — used', async () => {
  let f;
  f = fake({ pageWatch: true, quietMs: 300 }, watched(() => { f.sess.bridgeLastAt = Date.now() - 300; return { settled: 'quiet', snap: SNAP, dom: SIG, ms: 2, now: SIG }; }));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(f.sess.times.watch, 1);
});

test('settle, on: the page has changed since the picture (the signature taken with the result differs) — not used', async () => {
  const f = fake({ pageWatch: true, quietMs: 40 }, watched({ settled: 'quiet', snap: SNAP, dom: SIG, ms: 2, now: { url: '/projects', els: 13, len: 340, vals: '' } }, OLD_WAY));
  assert.equal(await f.sess.settle(), 'quiet');
  assert.equal(f.sess.times.watch, 0);
  assert.equal((await f.sess.snapshot()).html, '<p id="a">taken the old way</p>');
});

test('settle, on: the window the job asked for is the one that counts', async () => {
  let f;
  f = fake({ pageWatch: true, quietMs: 40 }, watched(() => { f.sess.bridgeLastAt = Date.now() - 150; return { settled: 'quiet', snap: SNAP, dom: SIG, ms: 2, now: SIG }; }, (name) => (name === 'DOM_SIG' ? (f.sess.bridgeLastAt = 0, SIG) : new Error('unexpected page call ' + name))));
  assert.equal(await f.sess.settle(300), 'quiet'); // 宿主另外要求多等 300：离最后一个回来只有 150
  assert.equal(f.sess.times.watch, 0);
});

test('settle, on: the question that brings the picture back is answered slowly (the road was blocked) — the host waits a moment before its second look, and a call that was still on the road is seen', async () => {
  let f, result = { settled: 'quiet', snap: SNAP, tag: 'k', dom: SIG, ms: 12, now: SIG };
  f = fake({ pageWatch: true, quietMs: 40 }, (name) => {
    if (name === 'watchNow') return true;
    if (name === 'watchTake') {
      if (!result) return undefined;
      const r = result; result = null;
      return new Promise((res) => { setTimeout(() => res(r), 60); setTimeout(() => { f.sess.bridgeIn = 1; }, 80); }); // 这一条 60 毫秒才回；页面新发的请求 80 毫秒时才到宿主
    }
    if (name === 'watchStop') return undefined;
    if (name === 'DOM_SIG') { f.sess.bridgeIn = 0; return SIG; }
    return new Error('unexpected page call ' + name);
  });
  const t = Date.now();
  assert.equal(await f.sess.settle(), 'quiet');
  assert.ok(Date.now() - t >= 90, 'it waited for the road, not just for the answer');
  assert.deepEqual([f.sess.times.watch, f.sess.readyShot], [0, null], 'the picture is not used');
  assert.deepEqual(names(f.calls).slice(0, 3), ['watchNow', 'watchTake', 'watchStop']);
  assert.ok(names(f.calls).includes('DOM_SIG'));
});

test('changed, on: an early picture is never looked at a second time — with a data call in flight too, with the page already moving on (interim frames; the settled picture follows, and that one is looked at)', async () => {
  for (const loose of [false, true]) {
    let f;
    f = fake({ pageWatch: true, earlyHoldMs: 50 }, watched(() => { f.sess.bridgeIn = 1; return { moved: true, snap: SNAP, tag: 'k', dom: SIG, ms: 5, now: { url: '/projects', els: 99, len: 1, vals: '' } }; }));
    f.sess.shotDom = SIG;
    assert.equal(await f.sess.changed(800, undefined, loose), true, 'loose = ' + loose);
    assert.deepEqual(names(f.calls), ['watchNow', 'watchTake'], 'nothing else is asked of the page');
    assert.equal(f.sess.times.watch, 1);
  }
});

test('data calls are told to the page: when one is in flight only the count goes over; when it is done the count, the moment and the number of calls so far', async () => {
  const f = fake({ pageWatch: true }, () => undefined);
  f.sess.bridgeIn = 1;
  f.sess.noteBridge(false);
  f.sess.bridgeIn = 0;
  f.sess.times.calls = 4;
  f.sess.noteBridge(true);
  await tick();
  assert.deepEqual(names(f.calls), ['bridgeNote', 'bridgeNote']);
  assert.deepEqual([f.calls[0][1].n, f.calls[0][1].last, f.calls[0][1].calls], [1, undefined, undefined]);
  assert.deepEqual([f.calls[1][1].n, typeof f.calls[1][1].last, f.calls[1][1].calls], [0, 'number', 4]);
});

test('a new action or another page: a picture taken inside the page before that no longer counts', async () => {
  const f = fake({ pageWatch: true }, () => undefined);
  f.sess.cdp = { send: async () => {} };
  f.sess.readyShot = { html: 'stale' };
  await f.sess.actNow({ type: 'key', key: 'Enter' });
  assert.equal(f.sess.readyShot, null, 'after an action');
  f.sess.readyShot = { html: 'stale' };
  await f.sess.goto();
  assert.equal(f.sess.readyShot, null, 'after opening a page');
});

test('the page script: only with pageWatch on does it carry the look that takes the picture inside the page; the look returns at once and leaves its result for the host to take', () => {
  const page = normalizeEngineOptions({ originUrl: ORIGIN }).page;
  const on = pageHelpers(Object.assign({}, page, { pageWatch: true })), off = pageHelpers(page);
  const gate = (s) => /\n  if \((true|false)\) \{\n    window\.__xy\.sigNow = \(\) => \{/.exec(s); // 那一道前面的大门：开着才是 true
  assert.ok(gate(on), 'the look is in the script');
  assert.equal(gate(on)[1], 'true', 'and its gate is open');
  assert.equal(gate(off)[1], 'false', 'off by default: the gate is shut, the look is never installed');
  assert.doesNotMatch(on, /new Promise\(\(done\) => \{\n      const SETTLE/, 'no command of the host waits on a promise the page holds open');
  for (const part of ['tickSettle', 'tickChange', 'snapshotReal(true)', 'registry.change()', 'window.__xy.watchTake = (mode) =>', 'delete window.__xyWatchResults[o.mode]', 'window.__xy.sigNow = () =>', 'r.now = window.__xy.sigNow()', 'b0.calls = o.calls', 'return true;']) assert.ok(on.includes(part), 'the script knows ' + part);
});

test('the option: only a boolean, off by default; the collector service reads RBI_PAGE_WATCH (only 1 counts)', () => {
  assert.equal(normalizeEngineOptions({ originUrl: ORIGIN }).pageWatch, false);
  assert.equal(normalizeEngineOptions({ originUrl: ORIGIN, pageWatch: true }).pageWatch, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: ORIGIN, pageWatch: '1' }), /pageWatch must be a boolean/);
  const base = { RBI_ORIGIN: ORIGIN, RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).pageWatch, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_PAGE_WATCH: '1' })).pageWatch, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_PAGE_WATCH: 'true' })).pageWatch, false, 'only 1 counts');
});
