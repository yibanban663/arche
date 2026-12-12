'use strict';
// 收 DOM 的服务里一次收页的对话（service/channel.js）。引擎是替身，不开浏览器。
// 放手（release）不排队：边缘叫停后台的一次收页（见 edge/lib/roles.js）要的是这一页马上关掉；排在开页、等页面静止的后面，就不是叫停了
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureChannel } = require('../../service/channel');

const tick = () => new Promise((r) => setImmediate(r));
const HELLO = { type: 'hello', path: '/a', collector: { sid: 's', job: 'j', storage: {} } };

// 替身引擎：开出来的那一页每走一步记一笔（calls）、关一次记一笔（closed）。
// gates：哪一步握着不放；shut：握着的那一步放了之后是不是像被关页打断那样出错
function fake(gates, shut) {
  const engine = { pages: [] };
  engine.open = async (job) => {
    const s = { job, closed: 0, calls: [], gates: Object.assign({ open: null, goto: null, settle: null }, gates || {}), shut: shut || (() => false) };
    for (const step of ['goto', 'settle']) s[step] = async function () { this.calls.push(step); if (this.gates[step]) { await this.gates[step]; if (this.shut()) throw new Error('Target closed'); } if (step === 'settle') return 'quiet'; };
    s.firstSnapshot = s.snapshot = async () => ({ path: '/a', title: 't', html: '<html></html>', css: '' });
    s.unchangedSinceShot = async () => false;
    s.act = async () => true;
    s.close = async function () { this.closed++; };
    if (s.gates.open) await s.gates.open;
    engine.pages.push(s);
    return s;
  };
  return engine;
}
const hear = (ch) => { const got = []; ch.onmessage = (m) => got.push(m.type + (m.id === undefined ? '' : ':' + m.id)); return got; };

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
