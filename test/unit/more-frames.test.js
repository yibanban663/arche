'use strict';
// 接着发的那几回看（lib/capture.js 的 changed，第三个参数 loose）：头一帧之后页面又变了就再发一张，不看数据请求在不在途——
//   源站上也是一边还在取、一边一段一段画出来的。头一帧的那一回照旧要等：没有请求在途、刚回来才算稳（半截的那一张不先发）。
//   接着发的回看里：① 和上一张比元素的个数差得太少的不算（一行提示换了两个字，不值得访客白换一次）；
//                  ② 页面一直在变、没有停下来的时候，最多隔 0.4 秒也拍一张（内容一段一段流进来的那种，源站上看到的就是一直在变）。
// 假的页面：按测试给的时间表变，这阵子里一直有一个数据请求在途。看 changed 隔了多久回的 true、回 true 的那一刻页面是哪一份。都是合成的东西，不碰浏览器、不碰网络
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { CaptureSession } = require('../../lib/capture');

const sig = (els, dlen) => ({ url: '/p', els, len: 100 + els + (dlen || 0), vals: '' });
// 页面的时间表 plan：[[从多少毫秒起, 元素个数, 文档长度另外多多少], …]。args：交给 changed 的参数
async function changed(plan, args) {
  const t0 = Date.now();
  const state = () => { let s = sig(plan[0][1], plan[0][2]); for (const [at, n, d] of plan) if (Date.now() - t0 >= at) s = sig(n, d); return s; };
  const fake = { config: normalizeEngineOptions({ originUrl: 'http://origin.test', earlyHoldMs: 60 }), shotDom: sig(plan[0][1], plan[0][2]), dead: false, page: { evaluate: () => Promise.resolve(state()) }, bridgeIn: 1, bridgeLastAt: Date.now() };
  const moved = await CaptureSession.prototype.changed.apply(fake, args);
  const s = state();
  return { moved, ms: Date.now() - t0, els: s.els };
}
const plan = [[0, 540], [300, 2100], [700, 2700]]; // 头一帧是 540 个元素；0.3 秒时内容画上（2100 个），再过 0.4 秒又多一块（2700 个）
const stream = [[0, 540]].concat(Array.from({ length: 100 }, (_, i) => [300 + i * 20, 560 + i * 10])); // 0.3 秒起每 20 毫秒多 10 个元素，一直在变

test('the first look (not loose): while a data request is in flight a change does not count as steady — it says so only when the time is up', async () => {
  const r = await changed(plan, [1500]);
  assert.equal(r.moved, true);
  assert.ok(r.ms >= 1450, 'it waited for the whole time (' + r.ms + ' ms)');
  assert.equal(r.els, 2700, 'by then the page had drawn everything');
});

test('the looks after the first frame (loose): a change that stays for a moment goes out at once, even with a request in flight', async () => {
  const r = await changed(plan, [3000, { done: false }, true]);
  assert.equal(r.moved, true);
  assert.ok(r.ms >= 340 && r.ms < 650, 'right after the first change had stayed for a moment (' + r.ms + ' ms)');
  assert.equal(r.els, 2100, 'the picture is the stage that had just been drawn');
});

test('the looks after the first frame (loose): a page that goes on changing without a pause still gets a picture — at most 0.4 s after the look began', async () => {
  const r = await changed(stream, [3000, { done: false }, true]);
  assert.equal(r.moved, true);
  assert.ok(r.ms >= 395 && r.ms < 600, 'not made to wait for a pause that does not come (' + r.ms + ' ms)');
  assert.ok(r.els >= 600, 'the picture has the elements that came in by then (' + r.els + ')');
});

test('the looks after the first frame (loose): a change too small to be worth another picture — the same number of elements, a few characters — does not go out on its own', async () => {
  const r = await changed([[0, 540], [300, 540, 14]], [500, { done: false }, true]);
  assert.equal(r.moved, true);
  assert.ok(r.ms >= 490, 'nothing until the time is up (' + r.ms + ' ms)');
});

test('the looks after the first frame (loose): the page that does not change again says so when the time is up, without having moved', async () => {
  const r = await changed([[0, 540]], [400, { done: false }, true]);
  assert.equal(r.moved, false);
  assert.equal(r.ms >= 390, true, 'it looked for the whole time (' + r.ms + ' ms)');
});
