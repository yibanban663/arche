'use strict';
// 收 DOM 的服务里一次收页的对话（service/channel.js）。引擎是替身，不开浏览器。
// 放手（release）不排队：边缘叫停后台的一次收页（见 edge/lib/roles.js）要的是这一页马上关掉；排在开页、等页面静止的后面，就不是叫停了。
// 一个人留着的那一页（hello 里 again）：引擎交回他留着的页时，不再打开、不再等——第一张就是它冻起来之前拍的最近那一张；放手时带 keep 才留
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureChannel } = require('../../service/channel');

const tick = () => new Promise((r) => setImmediate(r));
const HELLO = { type: 'hello', path: '/a', collector: { sid: 's', job: 'j', storage: {} } };
const SHOT = { path: '/a', title: 't', html: '<html></html>', css: '' };

// 替身引擎：开出来的那一页每走一步记一笔（calls）、关一次记一笔（closed）、留一次记一笔（kept）。拍过的那几张记在 shots 里
// gates：哪一步握着不放；shut：握着的那一步放了之后是不是像被关页打断那样出错；reuse：这一次该接着用哪一页留着的那一页（没有就不给）；shot：拍出来的那一张（缺省 SHOT）
function fake(gates, shut, reuse, shot) {
  const engine = { pages: [] };
  engine.open = async (job) => {
    if (reuse) { const old = reuse(job); if (old) { old.reused = true; old.calls.push('reused:' + job.path + ':' + String(job.again) + ':' + job.key); return old; } }
    const s = { job, closed: 0, calls: [], shots: [], where: null, reused: false, kept: false, still: false, gates: Object.assign({ open: null, goto: null, settle: null }, gates || {}), shut: shut || (() => false) };
    for (const step of ['goto', 'settle']) s[step] = async function () { this.calls.push(step); if (this.gates[step]) { await this.gates[step]; if (this.shut()) throw new Error('Target closed'); } if (step === 'settle') return 'quiet'; };
    s.snapshot = async function () { this.calls.push('snapshot'); this.shots.push(shot || SHOT); return shot || SHOT; };
    s.firstSnapshot = async function () { this.calls.push('first'); this.shots.push(shot || SHOT); return shot || SHOT; };
    s.lastSnapshot = function () { this.calls.push('last'); return this.shots.length ? this.shots[this.shots.length - 1] : null; };
    s.unchangedSinceShot = async function () { return this.still; }; // still：拍了上一张之后页面没动过
    s.at = function (path) { return this.where === path; };
    s.keep = async function () { this.kept = true; return true; };
    s.act = async () => true;
    s.close = async function () { this.closed++; };
    if (s.gates.open) await s.gates.open;
    engine.pages.push(s);
    return s;
  };
  return engine;
}
const hear = (ch) => { const got = []; ch.onmessage = (m) => got.push(m.type + (m.id === undefined ? '' : ':' + m.id)); return got; };

test('how long each part of the capture took goes with the picture (numbers only, as it is): the edge adds it up to see where a click’s time goes', async () => {
  const TIMING = { ctx: 12, setup: 30, goto: 0, settle: 0, shot: 0, act: 0, wait: 0, calls: 0, callMs: 0, short: 1 };
  const engine = fake(undefined, undefined, undefined, Object.assign({}, SHOT, { timing: TIMING }));
  const ch = new CaptureChannel(engine, async () => null);
  const got = [];
  ch.onmessage = (m) => { if (m.type === 'dom-snapshot') got.push(m.timing); };
  ch.message(HELLO);
  await tick(); await tick();
  assert.deepEqual(got, [TIMING]);
  assert.deepEqual(Object.keys(got[0]).sort(), Object.keys(TIMING).sort(), 'the same parts, nothing else');
});

test('the quiet window the edge names for this capture (collector.quiet in the hello) reaches the job the engine opens; nothing named, nothing passed on, and the engine uses its own', async () => {
  const opened = [];
  for (const quiet of [300, undefined]) {
    const engine = fake();
    const ch = new CaptureChannel(engine, async () => null);
    hear(ch);
    ch.message(Object.assign({}, HELLO, { collector: Object.assign({}, HELLO.collector, quiet === undefined ? {} : { quiet }) }));
    await tick(); await tick();
    opened.push(engine.pages[0].job.quiet);
  }
  assert.deepEqual(opened, [300, undefined]);
});

test('how many data calls this page usually makes (collector.expectCalls in the hello) reaches the job the engine opens; nothing named, nothing passed on', async () => {
  const opened = [];
  for (const expectCalls of [7, undefined]) {
    const engine = fake();
    const ch = new CaptureChannel(engine, async () => null);
    hear(ch);
    ch.message(Object.assign({}, HELLO, { collector: Object.assign({}, HELLO.collector, expectCalls === undefined ? {} : { expectCalls }) }));
    await tick(); await tick();
    opened.push(engine.pages[0].job.expectCalls);
  }
  assert.deepEqual(opened, [7, undefined]);
});

test('release while the engine is still opening the page: nothing is answered, and the page that comes out is closed all the same', async () => {
  let out;
  const engine = fake({ open: new Promise((r) => { out = r; }) });
  const ch = new CaptureChannel(engine, async () => null);
  const got = hear(ch);
  const hello = ch.message(HELLO);
  await tick(); // 开页这一步已经在走
  await ch.message({ type: 'release' }); // 不等开页：马上回来
  assert.equal(engine.pages.length, 0, 'nothing is open yet');
  out();
  await hello;
  assert.equal(engine.pages.length, 1);
  assert.equal(engine.pages[0].closed, 1, 'the page that came out is closed');
  assert.deepEqual(engine.pages[0].calls, [], 'nothing is done with it');
  assert.deepEqual(got, [], 'the edge is told nothing');
});

test('release while the page is settling: the page is closed at once, not once the wait is over; the step it cut short is not logged as a failed capture', async () => {
  let letGo;
  const engine = fake({ settle: new Promise((r) => { letGo = r; }) }, () => true);
  const lines = [];
  const ch = new CaptureChannel(engine, async () => null, (l) => lines.push(l));
  const got = hear(ch);
  const hello = ch.message(HELLO);
  await tick(); await tick();
  assert.deepEqual(engine.pages[0].calls, ['goto', 'settle'], 'the page is open and settling');
  await ch.message({ type: 'release' });
  assert.equal(engine.pages[0].closed, 1, 'closed at once: the wait is still on');
  letGo();
  await hello;
  assert.deepEqual(got, [], 'nothing more is sent');
  assert.deepEqual(lines, [], 'not logged as a failure');
});

test('a step that fails on its own is still logged, the edge is told, and the page is closed', async () => {
  let letGo;
  const engine = fake({ settle: new Promise((r) => { letGo = r; }) }, () => true);
  const lines = [];
  const ch = new CaptureChannel(engine, async () => null, (l) => lines.push(l));
  const got = hear(ch);
  const hello = ch.message(HELLO);
  await tick(); await tick();
  letGo();
  await hello;
  assert.equal(engine.pages[0].closed, 1, 'closed');
  assert.deepEqual(got, ['error'], 'the edge is told');
  assert.equal(lines.length, 1, 'logged');
  assert.ok(lines[0].startsWith('[collect] CAPTURE_FAILED /a: '), lines[0]);
});

test('other messages still take their turn: a collect sent while the page is settling is answered after the first document', async () => {
  let letGo;
  const engine = fake({ settle: new Promise((r) => { letGo = r; }) });
  const ch = new CaptureChannel(engine, async () => null);
  const got = hear(ch);
  ch.message(HELLO);
  ch.message({ type: 'collect', id: 1, wait: 300 });
  await tick(); await tick();
  assert.deepEqual(got, [], 'nothing yet: the page is still settling');
  letGo();
  await ch.busy;
  assert.deepEqual(got, ['dom-snapshot', 'sync-ready', 'dom-snapshot', 'collect-done:1']);
});

test('release with keep: the page is kept for that person instead of being closed; a release without keep closes it', async () => {
  const engine = fake();
  const ch = new CaptureChannel(engine, async () => null);
  ch.message(HELLO);
  await tick(); await tick();
  await ch.message({ type: 'release', keep: true });
  assert.deepEqual([engine.pages[0].closed, engine.pages[0].kept], [0, true], 'kept, not closed');
  const other = new CaptureChannel(engine, async () => null);
  other.message(HELLO);
  await tick(); await tick();
  await other.message({ type: 'release' });
  assert.deepEqual([engine.pages[1].closed, engine.pages[1].kept], [1, false], 'not asked to keep: closed');
});

test('the page a person kept is used for his next capture: on the same path nothing is opened again and nothing is waited for — the first picture is the last one taken on it (none taken yet: one is taken now); on another path it is opened there', async () => {
  let page = null;
  const engine = fake(undefined, undefined, (job) => (job.again ? page : null)); // 引擎：他留着的那一页
  const ch = new CaptureChannel(engine, async () => null);
  ch.message(HELLO);
  await tick(); await tick();
  page = engine.pages[0];
  assert.deepEqual([page.job.key, page.job.again], ['s', null], 'the first capture only says whose page it is');
  assert.deepEqual(page.calls, ['goto', 'settle', 'first'], 'opened, settled, one picture taken');
  const before = page.calls.length;
  page.where = '/a'; // 留着的那一页正停在这条路径上
  ch.message(Object.assign({}, HELLO, { collector: { sid: 's', job: 'k', storage: {}, again: true } }));
  await tick(); await tick();
  assert.deepEqual(page.calls.slice(before), ['reused:/a:true:s', 'last'], 'not opened again, not waited for: the first picture is the one taken before it was frozen');
  page.shots.length = 0; // 宿主留了一页可从没拍过的
  const mid = page.calls.length;
  ch.message(Object.assign({}, HELLO, { collector: { sid: 's', job: 'l', storage: {}, again: true } }));
  await tick(); await tick();
  assert.deepEqual(page.calls.slice(mid), ['reused:/a:true:s', 'last', 'first'], 'nothing to give: one is taken now, still without opening or waiting');
  const last = page.calls.length;
  ch.message(Object.assign({}, HELLO, { path: '/b', collector: { sid: 's', job: 'm', storage: {}, again: true } }));
  await tick(); await tick();
  assert.deepEqual(page.calls.slice(last), ['reused:/b:true:s', 'goto', 'settle', 'first'], 'on another path: opened there');
  ch.message(Object.assign({}, HELLO, { collector: { sid: 's', job: 'n', storage: {} } }));
  await tick(); await tick();
  assert.equal(engine.pages.length, 2, 'no again: a new page');
  assert.deepEqual([engine.pages[1].job.key, engine.pages[1].job.again], ['s', null]);
});

test('kept: the host is told when the picture is of the page kept for him and nothing was opened again; collector.fresh has it opened on that path again first, from the top, and then it is not his kept page any more', async () => {
  let page = null;
  const engine = fake(undefined, undefined, (job) => (job.again ? page : null)); // 引擎：他留着的那一页
  const ch = new CaptureChannel(engine, async () => null);
  const got = [];
  ch.onmessage = (m) => got.push([m.type, m.kept]);
  ch.message(HELLO);
  await tick(); await tick();
  page = engine.pages[0];
  assert.deepEqual(got, [['dom-snapshot', undefined], ['sync-ready', undefined]], 'the first capture is nobody’s kept page');
  page.where = '/a'; // 留着的那一页正停在这条路径上
  got.length = 0;
  const before = page.calls.length;
  ch.message(Object.assign({}, HELLO, { collector: { sid: 's', job: 'k', storage: {}, again: true } }));
  await tick(); await tick();
  assert.deepEqual(page.calls.slice(before), ['reused:/a:true:s', 'last'], 'nothing opened again, nothing waited for');
  assert.deepEqual(got, [['dom-snapshot', true], ['sync-ready', true]], 'said on both: this is his kept page as it is, so what was done on it before still counts');
  got.length = 0;
  const mid = page.calls.length;
  ch.message(Object.assign({}, HELLO, { collector: { sid: 's', job: 'l', storage: {}, again: true, fresh: true } }));
  await tick(); await tick();
  assert.deepEqual(page.calls.slice(mid), ['reused:/a:true:s', 'goto', 'settle', 'first'], 'fresh: opened again on this path, from the top');
  assert.deepEqual(got, [['dom-snapshot', undefined], ['sync-ready', undefined]], 'and not said to be the kept page: what was done on it before does not count');
});

// 先发一帧（collect 带 early）：和等着页面静止同时看。操作之后页面头一回变了（页面还在动、还没静止）就先拍一张、标着 early 发出去，然后照旧等静止、拍停稳的那一张。
//   没说要、页面在等的这一阵里没变、或者页面先静止了（停稳的那一张马上就到）：没有这一张，和以前一样——停稳的那一张也不为这个多等
test('an early frame: collect { early } sends a picture marked early as soon as the page has changed after the action, then the settled one as before; not asked for, the page did not change, or the page settled first: nothing early and nothing held up', async () => {
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const [ask, moves, still] of [[true, true, false], [false, true, false], [true, false, false], [true, true, true]]) {
    const engine = fake();
    const ch = new CaptureChannel(engine, async () => null);
    const got = [];
    ch.onmessage = (m) => got.push(m.type + (m.early === true ? ':early' : '') + (m.id === undefined ? '' : ':' + m.id));
    ch.message(HELLO);
    await tick(); await tick();
    const page = engine.pages[0];
    let asked = 0;
    if (!still) page.settle = async function () { this.calls.push('settle'); await nap(40); return 'quiet'; }; // 页面还在动：静止要过一会儿才等到
    page.changed = async (maxMs) => { asked++; assert.equal(maxMs, 800, 'how long at most to wait for the page to change'); return moves; };
    ch.message({ type: 'dom', kind: 'click', path: '0/1' });
    await tick();
    got.length = 0;
    const before = page.calls.length;
    ch.message({ type: 'collect', id: 1, wait: 0, early: ask });
    await nap(130);
    const early = ask && moves && !still;
    assert.deepEqual(got, early ? ['dom-snapshot:early', 'dom-snapshot', 'collect-done:1'] : ['dom-snapshot', 'collect-done:1'], 'ask=' + ask + ' moved=' + moves + ' still=' + still);
    assert.deepEqual(page.calls.slice(before), early ? ['settle', 'snapshot', 'snapshot'] : ['settle', 'snapshot'], 'the early picture is one more; without it the settled one is not held up (ask=' + ask + ' moved=' + moves + ' still=' + still + ')');
    assert.equal(asked, ask ? 1 : 0, 'the page is asked whether it changed only when the early frame was asked for');
  }
});

// 接着发（collect 带 more；不带 = 0）：先发了一帧以后页面又变了、又稳了一会儿，再拍一张、再发（标着 early、more），直到停稳的那一张要来了；最多再发 more 张。
//   不带 more 时只发头一张，和以前一样
// moves：页面每一回有没有再变（第一回是先发的那一帧）
async function moreRun(more, moves) {
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  const engine = fake();
  const ch = new CaptureChannel(engine, async () => null);
  const got = [];
  ch.onmessage = (m) => got.push(m.type + (m.early === true ? ':early' : '') + (m.more === true ? ':more' : '') + (m.id === undefined ? '' : ':' + m.id));
  ch.message(HELLO);
  await tick(); await tick();
  const page = engine.pages[0];
  page.settle = async function () { this.calls.push('settle'); await nap(300); return 'quiet'; }; // 页面还在动：静止要过一会儿才等到
  let asked = 0;
  page.changed = async (maxMs) => { asked++; const moved = moves[Math.min(asked - 1, moves.length - 1)]; if (moved) await nap(20); return moved; };
  ch.message({ type: 'dom', kind: 'click', path: '0/1' });
  await tick();
  got.length = 0;
  const before = page.calls.length;
  ch.message(Object.assign({ type: 'collect', id: 1, wait: 0, early: true }, more === undefined ? {} : { more }));
  await nap(380);
  const extra = Math.max(0, Math.min(more || 0, moves.filter(Boolean).length - 1)); // 再发的几张：页面又变了几回、最多 more
  return { got, asked, calls: page.calls.slice(before), extra };
}
const MORE_WANT = (extra) => ['dom-snapshot:early'].concat(Array(extra).fill('dom-snapshot:early:more'), ['dom-snapshot', 'collect-done:1']);

test('more frames: the page goes on changing twice after the early one and more is 2 — both further pictures go out, each marked early and more, then the settled one', async () => {
  const r = await moreRun(2, [true, true, true]);
  assert.deepEqual(r.got, MORE_WANT(2));
  assert.deepEqual(r.calls, ['settle', 'snapshot', 'snapshot', 'snapshot', 'snapshot'], 'one picture per frame and then the settled one');
  assert.equal(r.asked, 3, 'looked for a change three times: the early one and both further ones');
});

test('more frames: more is 1 — only the first further picture goes out, then the settled one', async () => {
  const r = await moreRun(1, [true, true, true]);
  assert.deepEqual(r.got, MORE_WANT(1));
  assert.equal(r.asked, 2);
});

test('more frames: the page does not change again after the early one — nothing more goes out and nothing is held up', async () => {
  const r = await moreRun(2, [true, false]);
  assert.deepEqual(r.got, MORE_WANT(0));
  assert.deepEqual(r.calls, ['settle', 'snapshot', 'snapshot'], 'only the early one and the settled one');
  assert.equal(r.asked, 2, 'it looked once more and saw no change');
});

test('more frames: not named (the default) — only the early one goes out, exactly as before; the page is not asked again', async () => {
  const r = await moreRun(undefined, [true, true, true]);
  assert.deepEqual(r.got, MORE_WANT(0));
  assert.deepEqual(r.calls, ['settle', 'snapshot', 'snapshot']);
  assert.equal(r.asked, 1);
});

// ---------- 对骨架的那一步（collect id 0）：宿主说“拍现在这一张”（now，RBI_PRECHECK_NOW 开着时边缘才这么说；见 edge/edge.js 的 collect）
//   接着他留着的那一页、那一页从上一张之后动过（多半还在加载）：以前先等它静止再拍一张来对；说了 now：拍现在这一张就回，不等
async function moved() { // 开一页（已经拍过第一张），然后把“等静止”那一步握住
  const engine = fake();
  const ch = new CaptureChannel(engine, async () => null);
  const got = [], done = [];
  ch.onmessage = (m) => { got.push(m.type + (m.id === undefined ? '' : ':' + m.id)); if (m.type === 'collect-done') done.push(m); };
  ch.message(HELLO);
  await tick(); await tick();
  const page = engine.pages[0];
  let letGo;
  page.still = false; // 上一张之后页面动过
  page.gates.settle = new Promise((r) => { letGo = r; });
  const free = () => { page.gates.settle = null; letGo(); return ch.busy; };
  return { page, ch, got, done, before: page.calls.length, free };
}

test('checking the skeleton, as before: the page moved since its last picture — the page is waited for, and the picture taken after that goes with it', async () => {
  const m = await moved();
  m.ch.message({ type: 'collect', id: 0, wait: 200 });
  await tick(); await tick();
  assert.deepEqual(m.got.slice(2), [], 'not answered yet: the page is being waited for');
  await m.free();
  assert.deepEqual(m.got.slice(2), ['dom-snapshot', 'collect-done:0']);
  assert.deepEqual(m.page.calls.slice(m.before), ['settle', 'snapshot']);
});

test('with now: the page moved since its last picture — a picture is taken right away and goes with it; the page is waited for by nobody, and collect-done says the picture was taken now', async () => {
  const m = await moved();
  try {
    m.ch.message({ type: 'collect', id: 0, wait: 200, now: true });
    await tick(); await tick(); await tick();
    assert.deepEqual(m.got.slice(2), ['dom-snapshot', 'collect-done:0'], 'answered right away');
    assert.equal(m.done.length > 0 ? m.done[0].settled : undefined, 'now');
    assert.deepEqual(m.page.calls.slice(m.before), ['snapshot'], 'only the picture: waited for by nobody');
  } finally { await m.free(); }
});

test('with now: the page did not move since its last picture — as before nothing is taken, only collect-done goes back', async () => {
  const m = await moved();
  try {
    m.page.still = true;
    m.ch.message({ type: 'collect', id: 0, wait: 200, now: true });
    await tick(); await tick();
    assert.deepEqual(m.got.slice(2), ['collect-done:0']);
    assert.deepEqual(m.page.calls.slice(m.before), []);
  } finally { await m.free(); }
});

test('with now: only that picture is taken without waiting — the capture asked for afterwards still waits for the page, as before', async () => {
  const m = await moved();
  try {
    m.ch.message({ type: 'collect', id: 0, wait: 200, now: true });
    await tick(); await tick(); await tick();
    assert.deepEqual(m.got.slice(2), ['dom-snapshot', 'collect-done:0']);
    m.ch.message({ type: 'collect', id: 1, wait: 0 });
    await tick(); await tick();
    assert.deepEqual(m.got.slice(4), [], 'the capture waits for the page');
  } finally { await m.free(); }
  assert.deepEqual(m.got.slice(4), ['dom-snapshot', 'collect-done:1']);
  assert.deepEqual(m.page.calls.slice(m.before), ['snapshot', 'settle', 'snapshot']);
});
