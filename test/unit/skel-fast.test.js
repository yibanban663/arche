'use strict';
// 收 DOM 的服务里“快的”骨架（RBI_SKEL_FAST，缺省关；见 service/channel.js 的 collect 带 skel、noteFast；lib/page-helpers.js 的 skelFast）。引擎是替身，不开浏览器。
//   只要骨架的那一回先问页面要（几毫秒），不拍。能用以前得有一张真拍下来的核过：页面里算的和拿这一张正文数出来的一样，这一页才用快的。
//   ① 关着（缺省）：照旧拍，不问页面
//   ② 开着、核过：只问页面，不拍；答复带 fast
//   ③ 开着、页面不给（内嵌框架）：照旧拍
//   ④ 核出来不一样：这一页不用快的，直到有一张核出来一样
//   ⑤ 这一层拍的每一张都核
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureChannel } = require('../../service/channel');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');
const shape = require('../../edge/lib/shape.js');

const tick = () => new Promise((r) => setImmediate(r));
const REST = '<!doctype html><html><head><title>t</title></head><body><nav><a href="/a">a</a><a href="/b">b</a></nav><main><p class="x">one</p><p>two</p><p>three</p></main></body></html>';
const BUSY = '<!doctype html><html><head><title>t</title></head><body><nav><a href="/a">a</a><a href="/b">b</a></nav><main><p class="x">one</p><p>two</p><p>three</p><div class="loading">loading</div></main></body></html>';

// 替身：他留着的、停在要的这条路径上的一页。state.sig：此刻的元素次序是哪一副（kept = 和上一张一样）；give：页面里直接算出来的那一串（null = 页面不给）；
//   agree：留着的那一张上，页面里算的和正文的骨架一样不一样（也就是上一回核的结果）
async function kept(t, opts) {
  const o = opts || {};
  const state = o.state || { sig: 'moved', quiet: true };
  const given = shape.skelOfHtml(o.of || BUSY);
  const shot = { path: '/a', title: 't', html: REST, css: '', skelFast: o.agree === false ? 'something(else)' : shape.skelOfHtml(REST) };
  const sess = { reused: true, shotPath: '/a', lastShot: shot, shotSig: 'kept', skelSig: null, skelLast: null, skelFastOk: false, taken: 0, asked: 0, closed: 0 };
  sess.at = () => true;
  sess.lastSnapshot = () => shot;
  sess.shotQuiet = () => !!state.quiet;
  sess.pageSig = async () => state.sig;
  sess.unchangedSinceShot = async () => sess.shotQuiet() && (await sess.pageSig()) === sess.shotSig;
  sess.skeletonShot = async function () { this.taken++; return BUSY; };
  sess.skeletonFast = async function () { this.asked++; return o.give === undefined ? given : o.give; };
  sess.settle = async () => 'quiet';
  sess.snapshot = async function () { this.taken++; this.skelSig = null; this.skelLast = null; return Object.assign({}, shot, { html: BUSY, skelFast: o.nextAgree === false ? 'something(else)' : shape.skelOfHtml(BUSY) }); }; // 和真的一样：新拍的一张让以前为骨架读过的那一副不作数
  sess.act = async () => true;
  sess.keep = async () => true;
  sess.close = async function () { this.closed++; };
  const ch = new CaptureChannel({ open: async () => sess, close: async () => {} }, async () => null, undefined, o.on ? { skelFast: true } : undefined);
  const got = [];
  ch.onmessage = (m) => got.push(m);
  ch.message({ type: 'hello', path: '/a', collector: { sid: 's', job: 'j2', storage: {}, again: true } });
  await tick(); await tick();
  assert.deepEqual(got.map((m) => m.type), ['dom-snapshot', 'sync-ready'], 'he kept this page: its last picture is the first one');
  got.length = 0;
  const ask = async (extra) => { ch.message(Object.assign({ type: 'collect', id: 0, wait: 200 }, extra || {})); await tick(); await tick(); return got[got.length - 1]; };
  return { ch, sess, got, ask };
}

test('the option: only a boolean, off by default — and the page script is told the same thing', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).skelFast, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).page.skelFast, false);
  const on = normalizeEngineOptions({ originUrl: 'http://example.test', skelFast: true });
  assert.equal(on.skelFast, true);
  assert.equal(on.page.skelFast, true, 'the page script only gets the hook when the engine option is on');
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', skelFast: '1' }), /skelFast must be a boolean/);
});

test('the collector service reads RBI_SKEL_FAST (only 1 counts)', () => {
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).skelFast, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_SKEL_FAST: '1' })).skelFast, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_SKEL_FAST: 'true' })).skelFast, false, 'only 1 counts');
});

test('off (the default): the skeleton is read from a picture, as before — the page is not asked, even though it could have told', async (t) => {
  const k = await kept(t, { agree: true });
  assert.equal(k.sess.skelFastOk, true, 'the picture he kept was checked all the same');
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.asked, 0, 'the page was not asked');
  assert.equal(k.sess.taken, 1, 'a picture was taken');
  assert.equal(m.fast, undefined);
  assert.equal(m.skel, shape.skelOfHtml(BUSY));
});

test('on, and a real picture has shown the page counts the same way: nothing is taken — the page gives the skeleton itself, and the answer says so', async (t) => {
  const k = await kept(t, { on: true, agree: true });
  assert.equal(k.sess.skelFastOk, true, 'checked against the picture he kept: the same');
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.asked, 1, 'the page was asked once');
  assert.equal(k.sess.taken, 0, 'nothing taken');
  assert.equal(m.fast, true);
  assert.equal(m.skel, shape.skelOfHtml(BUSY));
  assert.deepEqual(k.got.map((x) => x.type), ['collect-done'], 'no document sent');
});

test('on, but the page has an embedded frame (the page gives nothing): a picture is taken as before, and the answer does not say fast', async (t) => {
  const k = await kept(t, { on: true, agree: true, give: null });
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.asked, 1);
  assert.equal(k.sess.taken, 1, 'a picture was taken');
  assert.equal(m.fast, undefined);
  assert.equal(m.skel, shape.skelOfHtml(BUSY));
});

test('a real picture does not agree with what the page counts: the fast way is not used for this page (pictures are taken) until a picture agrees again', async (t) => {
  const k = await kept(t, { on: true, agree: false });
  assert.equal(k.sess.skelFastOk, false, 'the picture he kept did not agree');
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.asked, 0, 'the page was not asked');
  assert.equal(k.sess.taken, 1, 'a picture was taken');
  assert.equal(m.fast, undefined);
  assert.equal(k.sess.skelFastOk, false, 'the picture taken for a skeleton alone is not checked: it is not kept as the page’s picture');
  k.got.length = 0;
  await k.ask(); // 照旧的那一回：等页面静止再拍一张——这一张核了
  assert.deepEqual(k.got.map((x) => x.type), ['dom-snapshot', 'collect-done']);
  assert.equal(k.sess.skelFastOk, true, 'that picture agreed: from now on the fast way may be used');
  const m2 = await k.ask({ skel: true });
  assert.equal(m2.fast, true, 'asked the page this time');
  assert.equal(k.sess.asked, 1, 'the page was asked once');
});

test('every picture the channel takes is checked: one that does not agree turns the fast way off for this page', async (t) => {
  const k = await kept(t, { on: true, agree: true, nextAgree: false });
  assert.equal(k.sess.skelFastOk, true);
  const m = await k.ask(); // 照旧的那一回：等页面静止再拍一张
  assert.deepEqual(k.got.map((x) => x.type), ['dom-snapshot', 'collect-done']);
  assert.equal(m.skel, undefined, 'an ordinary answer: no skeleton on it');
  assert.equal(k.sess.skelFastOk, false, 'that picture did not agree');
  const m2 = await k.ask({ skel: true });
  assert.equal(m2.fast, undefined, 'a picture again');
  assert.equal(k.sess.taken, 2);
});
