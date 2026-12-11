'use strict';
// 收一页时的“等页面静止”（lib/capture.js 的 settle）。不开浏览器：读页面此刻样子的那一读用替身。
//   读不到（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上，从读到那一刻起计时。
//   读不到的结果不能当成“没变”——页面刚打开最忙的那一会儿读不到，一串数据请求还没发完就判成静止，拍下的是没画完的页。
//   还有数据请求没完（答复还没交到页面手里）不算静止。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { CaptureSession } = require('../../lib/capture');
const { normalizeEngineOptions } = require('../../lib/engine-options');

const quiet = { log() {} };
const SIG = { url: '/projects', els: 10, len: 100, vals: '' };
const session = (quietMs, maxWaitMs) => new CaptureSession(normalizeEngineOptions({ originUrl: 'http://127.0.0.1:1/', quietMs, maxWaitMs, logger: quiet }), null, { path: '/projects', data() {} }, quiet.log);
// 引擎里“等一件事超时”的定时器不撑着事件循环（真用的时候浏览器那条连接一直开着，用不着它撑）。这里没有浏览器，
// 替身那一读又故意不回：得拿一个普通的定时器把循环撑住，不然事件循环空了，这一条测试还等着就被取消
const alive = () => { const iv = setInterval(() => {}, 1000); return () => clearInterval(iv); };

test('settle: a reading that times out counts as “still changing” — quiet is declared on a reading that came back, the window starting there', async () => {
  const hold = alive();
  try {
    const sess = session(60, 3000);
    let asked = 0, answered = 0;
    sess.page = { evaluate: () => { const i = asked++; return i === 0 ? new Promise(() => {}) : (answered++, Promise.resolve(SIG)); } }; // 第一读取不到（页面正忙），之后每次都读到同一张
    const t0 = Date.now();
    assert.equal(await sess.settle(), 'quiet');
    assert.ok(answered >= 2, 'quiet was declared on a reading that came back, not on the one that timed out (came back: ' + answered + ')');
    assert.ok(Date.now() - t0 >= 400 + 60, 'the window starts at the first reading that came back (took ' + (Date.now() - t0) + 'ms)');
  } finally { hold(); }
});

test('settle: a page that cannot be read at all is never “quiet” — it waits to the limit and says so', async () => {
  const hold = alive();
  try {
    const sess = session(60, 1500);
    sess.page = { evaluate: () => new Promise(() => {}) };
    const t0 = Date.now();
    assert.equal(await sess.settle(), 'timeout');
    assert.ok(Date.now() - t0 >= 1500, 'it waited for the limit (took ' + (Date.now() - t0) + 'ms)');
  } finally { hold(); }
});

test('settle: a data request that is not finished keeps the page from being quiet; the window starts when it is over', async () => {
  const sess = session(60, 3000);
  sess.page = { evaluate: async () => SIG };
  sess.bridgeIn = 1;
  sess.bridgeLastAt = Date.now();
  const over = Date.now() + 300; // 这个请求 300 毫秒后答复交到了页面手里
  const tick = setInterval(() => { if (Date.now() >= over) { sess.bridgeIn = 0; sess.bridgeLastAt = Date.now(); clearInterval(tick); } }, 10);
  const t0 = Date.now();
  let how = null;
  try { how = await sess.settle(); } finally { clearInterval(tick); }
  assert.equal(how, 'quiet');
  assert.ok(Date.now() - t0 >= 300 + 60 - 15, 'not before the request was over and the window had passed (took ' + (Date.now() - t0) + 'ms)');
});
