'use strict';
// 收一页时的“等页面静止”（lib/capture.js 的 settle）。不开浏览器：读页面此刻样子的那一读用替身。
//   读不到（页面正忙，这一读超时了）算“还在变”：静止只能建立在实际读到的一张上，从读到那一刻起计时。
//   读不到的结果不能当成“没变”——页面刚打开最忙的那一会儿读不到，一串数据请求还没发完就判成静止，拍下的是没画完的页。
//   还有数据请求没完（答复还没交到页面手里）不算静止。
//   最近拍成的那一张留着（lastSnapshot）：留着的页冻着不会变，接着用它的时候不必再拍。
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

test('lastSnapshot: nothing before a snapshot; after one it is that document, and a copy of it (a kept page is frozen right after its last snapshot: that picture is what it looks like)', async () => {
  const sess = session(60, 3000);
  assert.equal(sess.lastSnapshot(), null, 'nothing yet');
  sess.page = { url: () => 'https://example.test/one', evaluate: async (what) => { const src = String(what); if (src.includes('snapshotReal')) return { title: 'T', html: '<p>x</p>', css: '' }; if (src.includes('setPaint')) return true; return src.includes('function') ? 'k1.k2' : null; } }; // 读样子的回一串记号，拍的那一下回一份文档
  const doc = await sess.snapshot();
  const again = sess.lastSnapshot();
  assert.equal(again.html, doc.html, 'the same document');
  assert.notEqual(again, doc, 'another object');
  again.html = 'changed';
  assert.equal(sess.lastSnapshot().html, '<p>x</p>', 'a copy: changing what you were given does not change what is kept');
});

// “最近一张拍了之后页面动过没有”（lib/capture.js 的 unchangedSinceShot）。不开浏览器：读页面此刻样子的那一读用替身
test('unchangedSinceShot: only a page that did not move since the last snapshot — no data call in flight or just over — counts as unchanged', async () => {
  const sess = session(60, 3000);
  let sig = 'k1.k2';
  sess.page = { evaluate: async () => sig };
  assert.equal(await sess.unchangedSinceShot(), false, 'no snapshot was taken yet');
  sess.shotSig = 'k1.k2';
  assert.equal(await sess.unchangedSinceShot(), true, 'the same order of elements as when the snapshot was taken');
  sig = 'k1.other';
  assert.equal(await sess.unchangedSinceShot(), false, 'the page moved');
  sig = null;
  assert.equal(await sess.unchangedSinceShot(), false, 'the page cannot be read right now');
  sig = 'k1.k2';
  sess.bridgeIn = 1;
  assert.equal(await sess.unchangedSinceShot(), false, 'a data call is in flight');
  sess.bridgeIn = 0;
  sess.bridgeLastAt = Date.now();
  assert.equal(await sess.unchangedSinceShot(), false, 'a data call has just come back: the page may be about to change');
  sess.bridgeLastAt = Date.now() - 1000;
  assert.equal(await sess.unchangedSinceShot(), true);
  sess.shotSig = null;
  assert.equal(await sess.unchangedSinceShot(), false, 'the snapshot was taken while the page was moving: it does not stand for the page as it is');
  sess.shotSig = 'k1.k2';
  sess.page = { evaluate: async () => false }; // 操作的那一读（找元素、点）用替身
  await sess.act({ type: 'dom', kind: 'click', path: '0' });
  assert.equal(await sess.unchangedSinceShot(), false, 'an action was done since the snapshot: the page may be about to change, even if nothing has moved yet');
});

// ---------- 静止窗口：哪一回用多长 ----------
// 静止窗口缺省是引擎的 quietMs（300 毫秒）。宿主可以把它调小（收 DOM 的服务读 RBI_QUIET_MS）：访客等着的收页少等一会儿。
//   为抠样子收的页要整页，宿主（边缘）在任务上自己带 quiet: 300，不跟着缩。操作之后等静止用的也是同一个窗口，不再另外钉死 300
const jobWith = (extra) => new CaptureSession(normalizeEngineOptions({ originUrl: 'http://127.0.0.1:1/', quietMs: 400, maxWaitMs: 3000, logger: quiet }), null, Object.assign({ path: '/projects', data() {} }, extra), quiet.log);

test('a job may name its own quiet window: that one is used instead of the engine’s; a value that is not a number of milliseconds is left alone and the engine’s is used', async () => {
  const took = async (win) => { const sess = jobWith({ quiet: win }); sess.page = { evaluate: async () => SIG }; const t0 = Date.now(); assert.equal(await sess.settle(), 'quiet'); return Date.now() - t0; };
  const own = await took(40);
  assert.ok(own >= 40 && own < 380, 'the window was the job’s (40ms), not the engine’s (400): took ' + own + 'ms');
  const junk = await took('forty');
  assert.ok(junk >= 400, 'not a number of milliseconds: the engine’s window is used (took ' + junk + 'ms)');
  const tooBig = await took(60001);
  assert.ok(tooBig >= 400, 'out of range: the engine’s window is used (took ' + tooBig + 'ms)');
});

test('after an action the page is given the quiet window to settle — the engine’s or the job’s — not a fixed 300ms', async () => {
  const run = async (extra) => {
    const sess = jobWith(Object.assign({ actions: [{ kind: 'click', path: '0/1/0' }] }, extra));
    sess.page = { evaluate: async () => SIG };
    sess.goto = async () => '/projects';
    sess.firstSnapshot = async () => ({ html: 'first' });
    sess.snapshot = async () => ({ html: 'second' });
    sess.replay = async () => {};
    const t0 = Date.now();
    const doc = await sess.run();
    return { took: Date.now() - t0, doc };
  };
  const short = await run({ quiet: 40 });
  assert.equal(short.doc.html, 'second', 'the snapshot after the action');
  assert.ok(short.took < 40 + 40 + 200, 'two windows of 40ms and the two snapshots, not a fixed 300ms after the action: took ' + short.took + 'ms');
  const long = await run({ quiet: 40, settle: 500, actions: [] }); // 为抠样子重收的那种（没有操作）：另外要求多等一会儿，照旧多等
  assert.equal(long.doc.html, 'second', 'and it is the later snapshot that is given');
  assert.ok(long.took >= 40 + 500, 'what the job asked for on top is still waited: took ' + long.took + 'ms');
});
