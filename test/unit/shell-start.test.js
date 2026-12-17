'use strict';
// 边缘起来的时候核源站外壳（见 edge/lib/shellcheck.js、docs/role-shape.md“源站换了版本”）。只用假的几样：读盘上那一份、核外壳、核成了做什么。
//   为什么要有这一层：核成了才读盘上留下的样子。以前只核头一回——刚起来那一回常常核不成（源站一时没答），盘上的样子就一直不读，每一页都现收，直到下一次重启
const test = require('node:test');
const assert = require('node:assert/strict');
const { startShellCheck } = require('../../edge/lib/shellcheck');

const SAVED = { v: 2, shell: 'fp1', shapes: [['a', {}]], links: [], go: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 假的几样：answers 一回一个（用完了回最后一个）；记下每一回核的结果交给了谁
function fake(answers, saved) {
  const f = { reads: 0, checks: 0, applied: [], answers: Array.from(answers) };
  f.o = {
    readSaved: () => { f.reads++; if (saved instanceof Error) throw saved; return saved; },
    fingerprint: async () => { const a = f.answers.length > 1 ? f.answers.shift() : f.answers[0]; f.checks++; if (a instanceof Error) throw a; return a; },
    apply: (fp, s) => { f.applied.push([fp, s]); },
    retryMs: 5, tries: 3, intervalMs: 10000,
  };
  return f;
}

test('the first checks do not come back (the origin has not answered): tried again, and the saved shapes go with the first check that does', async () => {
  const f = fake(['', '', 'fp1'], SAVED), h = startShellCheck(f.o);
  await sleep(60);
  assert.deepEqual(f.applied, [['fp1', SAVED]]);
  assert.deepEqual([f.reads, f.checks], [1, 3], 'the saved shapes are read once; checked three times');
  h.stop();
});

test('after the first check that came back, later checks carry nothing: a changed shell means the shapes are dropped, not re-read', async () => {
  const f = fake(['', 'fp1', 'fp2'], SAVED), h = startShellCheck(f.o);
  await sleep(40);
  f.answers = ['fp2'];
  await h.check();
  assert.deepEqual(f.applied, [['fp1', SAVED], ['fp2', null]]);
  h.stop();
});

test('nothing saved (no file, or a file that cannot be read): the first good check applies the shell alone', async () => {
  for (const saved of [null, new Error('Unexpected end of JSON input')]) {
    const f = fake(['fp1'], saved), h = startShellCheck(f.o);
    await sleep(20);
    assert.deepEqual(f.applied, [['fp1', null]], 'saved = ' + String(saved));
    h.stop();
  }
});

test('a check that throws counts as one that did not come back', async () => {
  const f = fake([new Error('connect ECONNREFUSED'), 'fp1'], SAVED), h = startShellCheck(f.o);
  await sleep(40);
  assert.deepEqual(f.applied, [['fp1', SAVED]]);
  h.stop();
});

test('out of quick tries: the later (slow) checks still carry the saved shapes until one of them comes back', async () => {
  const f = fake(['', '', '', 'fp1'], SAVED), h = startShellCheck(Object.assign({}, f.o, { tries: 2 }));
  await sleep(60);
  assert.deepEqual([f.applied, f.checks], [[], 2], 'two checks in the quick phase, none came back, no more quick tries');
  f.answers = ['', 'fp1'];
  await h.check();
  assert.deepEqual(f.applied, [], 'still nothing: nothing is applied');
  await h.check();
  assert.deepEqual(f.applied, [['fp1', SAVED]], 'the slow check that came back applies the shell with the saved shapes');
  h.stop();
});

test('stopped: nothing is applied any more, even by a check that was already on its way', async () => {
  let give = null;
  const f = fake(['fp1'], SAVED);
  f.o.fingerprint = () => { f.checks++; return new Promise((r) => { give = r; }); };
  const h = startShellCheck(f.o);
  assert.equal(typeof give, 'function', 'the first check is on its way');
  h.stop();
  give('fp1');
  await sleep(20);
  assert.deepEqual(f.applied, [], 'its answer came after stop: dropped');
  await h.check();
  assert.equal(f.checks, 1, 'no check after stop');
});

test('one check at a time: a check that is already on its way is not started again', async () => {
  const gives = [];
  const f = fake(['fp1'], SAVED);
  f.o.fingerprint = () => { f.checks++; return new Promise((r) => { gives.push(r); }); };
  const h = startShellCheck(f.o);
  const p1 = h.check(), p2 = h.check(); // 这两个都不等它回：先看有没有多起一回
  await Promise.resolve();
  assert.equal(f.checks, 1, 'one on its way');
  gives[0]('fp1');
  await Promise.all([p1, p2]);
  assert.deepEqual(f.applied, [['fp1', SAVED]]);
  const p3 = h.check();
  await Promise.resolve();
  assert.equal(f.checks, 2, 'after it came back, the next check starts');
  gives[1]('fp1');
  await p3;
  h.stop();
});

test('the timers do not keep the process alive', async () => {
  const made = [], st = global.setTimeout, si = global.setInterval;
  global.setTimeout = (fn, ms) => { const t = st(fn, ms); made.push(t); return t; };
  global.setInterval = (fn, ms) => { const t = si(fn, ms); made.push(t); return t; };
  const f = fake(['', 'fp1'], SAVED), h = startShellCheck(f.o); // 这以后只有它自己会起定时器（这里等的时候用原来那个）
  await new Promise((r) => st(r, 60));
  global.setTimeout = st; global.setInterval = si;
  assert.ok(made.length >= 2, 'an interval and a retry timer were made: ' + made.length);
  for (const t of made) if (typeof t.hasRef === 'function') assert.equal(t.hasRef(), false, 'every timer it made is unref-ed');
  assert.deepEqual(f.applied, [['fp1', SAVED]]);
  h.stop();
});
