'use strict';
// 这一页往常有几个数据请求（边缘 edge/lib/calls.js）：只记个数，按“角色|页面形态”分开；最近几次都一样才认，说大了不要紧、说小了会拍到半截。
//   plan：这一回怎么等。纯计算
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCallLog, plan } = require('../../edge/lib/calls');

test('nothing is said until the last few rounds all say the same; one round with another number in them and nothing is said again', () => {
  const log = createCallLog({ need: 3 });
  assert.equal(log.expect('admin|/reports'), null, 'nothing noted yet');
  log.note('admin|/reports', 7);
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), null, 'two rounds are not enough to call it usual');
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), 7);
  log.note('admin|/reports', 5);
  assert.equal(log.expect('admin|/reports'), null, 'one round with fewer calls: not the same any more, nothing is said (it must not go on saying 7 and stop waiting early)');
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), null, 'still not three the same in a row');
  log.note('admin|/reports', 7);
  log.note('admin|/reports', 7);
  assert.equal(log.expect('admin|/reports'), 7, 'three in a row again');
  log.note('admin|/reports', 9);
  log.note('admin|/reports', 9);
  log.note('admin|/reports', 9);
  assert.equal(log.expect('admin|/reports'), 9, 'the page changed its ways: the new number, once it is the one seen three times running');
  assert.equal(log.expect('admin|/users'), null, 'another page: nothing noted');
  assert.equal(log.expect('viewer|/reports'), null, 'another role: nothing noted for it either');
});

test('a page whose number goes up and down never gets one said for it: it is always waited for the careful way, never quickly and never half done', () => {
  const log = createCallLog({ need: 3 });
  for (let i = 0; i < 20; i++) log.note('a|/map', i % 2 ? 143 : 150);
  assert.equal(log.expect('a|/map'), null);
});

test('only the last few rounds are kept: what is said follows them', () => {
  const log = createCallLog({ keep: 3, need: 3 });
  for (const n of [9, 9, 9, 7]) log.note('a|/p', n);
  assert.equal(log.expect('a|/p'), null, 'a 7 came in: not three the same');
  log.note('a|/p', 7);
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), 7, 'three 7s in a row (the 9s have fallen out)');
});

test('a number that is not a count is not noted, and there is a limit to how many pages are remembered', () => {
  const log = createCallLog({ need: 3, maxKeys: 2 });
  log.note('a|/p', 4);
  log.note('a|/p', NaN);
  log.note('a|/p', -1);
  log.note('a|/p', 'x');
  log.note('a|/p', undefined);
  log.note('a|/p', 4);
  log.note('a|/p', 4);
  assert.equal(log.expect('a|/p'), 4, 'only the real counts were noted (three of them)');
  log.note('b|/p', 3);
  log.note('c|/p', 2);
  assert.equal(log.size(), 2, 'no more than the limit');
  assert.equal(log.expect('a|/p'), null, 'the first one remembered is the first one forgotten');
  assert.equal(log.expect('c|/p'), null, 'noted once: nothing said yet');
});

// 上一回收页问了几个（last）：不问“往常认不认得出”，刚记一回也看得见（预取时拿它看这一页是不是要问上百次接口的，见 edge.js 的 warmPage）
test('last: the count of the most recent round, usual or not; nothing for a page no count was noted for; read back from disk at the next start', (t) => {
  const log = createCallLog({ need: 3 });
  assert.equal(log.last('a|/map'), null, 'nothing noted');
  log.note('a|/map', 143);
  assert.equal(log.expect('a|/map'), null, 'one round does not make a usual number');
  assert.equal(log.last('a|/map'), 143, 'but the last round is there to be seen');
  log.note('a|/map', 150);
  assert.equal(log.last('a|/map'), 150, 'the most recent one');
  log.note('b|/p', NaN);
  assert.equal(log.last('b|/p'), null, 'a number that is not a count is not a round');
  log.clear();
  assert.equal(log.last('a|/map'), null, 'cleared');
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const kept = createCallLog({ need: 3, file });
  kept.setShell('shell-1');
  kept.note('a|/map', 143);
  kept.flush();
  const again = createCallLog({ need: 3, file });
  again.setShell('shell-1');
  assert.equal(again.last('a|/map'), 143, 'read back from disk at the next start');
});

// 这一回怎么等
const O = { long: 600, short: 150, base: 300 };

test('plan: with no long window nothing is put on the job at all — a short one on its own does nothing either, the count would be learnt off half-done pages', () => {
  const log = createCallLog({ need: 2 });
  for (let i = 0; i < 3; i++) log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', { long: 300, short: 150, base: 300 }), {}, 'long window not above the window: nothing, however sure the number is');
  assert.deepEqual(plan(log, 'a|/p', { long: 200, short: 150, base: 300 }), {}, 'a long window below the window is no long window');
  assert.deepEqual(plan(log, 'a|/p', {}), {}, 'nothing named: nothing');
});

test('plan: with a long window — while the usual number is not known yet the job carries the long window; once it is known, the number, and the short window for after it', () => {
  const log = createCallLog({ need: 2 });
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'nothing noted: wait the careful way (learning)');
  log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'one round: still learning');
  log.note('a|/p', 7);
  assert.deepEqual(plan(log, 'a|/p', O), { expectCalls: 7, quiet: 150 }, 'known: the number, and the short window for once it is reached');
  assert.deepEqual(plan(log, 'a|/p', { long: 600, base: 300 }), { expectCalls: 7 }, 'no short window named: after the number only the ordinary one, so nothing is put on the job for it');
  assert.deepEqual(plan(log, 'a|/p', { long: 600, short: 300, base: 300 }), { expectCalls: 7 }, 'a “short” window that is not below the window is no short window');
  assert.deepEqual(plan(log, 'b|/p', O), { quiet: 600 }, 'another page: learning, whatever is known about this one');
  log.note('a|/p', 5);
  assert.deepEqual(plan(log, 'a|/p', O), { quiet: 600 }, 'the number stopped being the same: back to the careful way until it settles again');
});


// 两回就认（soon，边缘上的 RBI_CALLS_SOON）：说的数取最近几回里最大的那个。只会比看见过的回数大、不会小——
//   个数时多时少的页，少的那一回到不了它，照旧仔细等，拍不到半截；老规矩（最近三回都一样）认不出“往常”的页，到了大的那一回也能快
test('soon: said after two rounds, and it is the largest of the last few rounds — never below a round that was seen', () => {
  const slow = createCallLog({ need: 3 });
  slow.note('a|/p', 7);
  slow.note('a|/p', 7);
  assert.equal(slow.expect('a|/p'), null, 'without soon two rounds are still not enough (as before)');
  const log = createCallLog({ need: 3, soon: true });
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), null, 'one round: nothing said yet');
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), 7, 'two rounds: said');
  log.note('a|/p', 8);
  assert.equal(log.expect('a|/p'), 8, 'a round with more calls: the larger one is said (a round that does not reach it keeps waiting the careful way)');
  log.note('a|/p', 7);
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), 8, 'still among the last few: still the larger one');
  log.note('a|/p', 7);
  assert.equal(log.expect('a|/p'), 7, 'the 8 has fallen out of the last few: 7 now');
  log.note('a|/p', 4);
  assert.equal(log.expect('a|/p'), 7, 'one round with fewer calls does not pull it down');
  assert.deepEqual(plan(log, 'a|/p', O), { expectCalls: 7, quiet: 150 }, 'plan goes by it');
  assert.equal(log.known(), 1, 'one page said for');
  const updown = createCallLog({ need: 3, soon: true });
  updown.note('a|/map', 143);
  updown.note('a|/map', 150);
  updown.note('a|/map', 143);
  assert.equal(updown.expect('a|/map'), 150, 'goes up and down: the larger one, so that a round with fewer calls is never cut short');
});

// 记到盘上（file，边缘上的 RBI_CALLS_FILE）：边缘重新起一遍，记过的还在——只要源站外壳还是那一个（setShell 给的指纹对得上）
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'calls-'));
const gone = (d) => fs.rmSync(d, { recursive: true, force: true });
const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('file: what was noted is there at the next start, as long as the shell is the same; on disk only counts, by role and page shape, and the shell', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const a = createCallLog({ need: 3, soon: true, file });
  a.note('admin|/reports', 7);
  a.note('admin|/reports', 7);
  a.setShell('shell-1'); // 起来之后头一回核外壳：盘上还没有文件，什么都不读进来
  a.note('admin|/users', 5);
  a.flush();
  assert.deepEqual(onDisk(file), { shell: 'shell-1', at: onDisk(file).at, log: { 'admin|/reports': [7, 7], 'admin|/users': [5] } });
  assert.equal(fs.existsSync(file + '.tmp'), false, 'written by way of a temporary name, renamed into place');
  assert.equal(a.state().file, true);
  const b = createCallLog({ need: 3, soon: true, file });
  assert.equal(b.expect('admin|/reports'), null, 'before the shell was checked nothing is read');
  b.setShell('shell-1');
  assert.equal(b.expect('admin|/reports'), 7, 'same shell: what was noted is there');
  assert.equal(b.size(), 2);
  assert.deepEqual([b.known(), b.state().loaded], [1, 2], 'one page said for; two pages read from disk');
});

test('file: another shell — nothing is read; and when the shell changes later on, all is cleared', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const a = createCallLog({ need: 3, soon: true, file });
  a.setShell('shell-1');
  a.note('a|/p', 7);
  a.note('a|/p', 7);
  a.flush();
  const b = createCallLog({ need: 3, soon: true, file });
  b.setShell('shell-2');
  assert.equal(b.expect('a|/p'), null, 'noted under another shell (the site put out a new version): not used');
  b.setShell('shell-2');
  assert.equal(b.state().loaded, 0, 'the same shell again: nothing happens');
  b.note('a|/p', 9);
  b.note('a|/p', 9);
  assert.equal(b.expect('a|/p'), 9);
  b.setShell('shell-3');
  assert.equal(b.expect('a|/p'), null, 'the shell changed: start over');
  assert.equal(b.size(), 0);
  b.flush();
  assert.deepEqual(onDisk(file).log, {}, 'the file too');
  assert.equal(onDisk(file).shell, 'shell-3');
});

test('file: a file that cannot be understood, or a place that cannot be written — nothing is thrown, it just starts empty', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const lines = [];
  fs.writeFileSync(file, '{not json');
  const a = createCallLog({ need: 3, soon: true, file, log: (m) => lines.push(m) });
  a.setShell('shell-1');
  assert.equal(a.size(), 0);
  a.note('a|/p', 3);
  a.note('a|/p', 3);
  a.flush();
  assert.equal(a.expect('a|/p'), 3);
  fs.writeFileSync(file, JSON.stringify({ shell: 'shell-1', log: { 'a|/p': 'x', 'b|/p': [1], 'c|/p': [], 'd|/p': [2, 2, 2, 2, 2, 2, 2, 2, 5] } }));
  const b = createCallLog({ need: 3, soon: true, file });
  b.setShell('shell-1');
  assert.deepEqual([b.state().loaded, b.size()], [2, 2], 'only entries that are lists of counts are taken (empty ones are not entries)');
  assert.equal(b.expect('b|/p'), null, 'one count noted on disk: not enough to say');
  assert.equal(b.expect('d|/p'), 5, 'the largest of the last few, as always');
  b.note('b|/p', 1);
  b.flush();
  assert.deepEqual(onDisk(file).log, { 'b|/p': [1, 1], 'd|/p': [2, 2, 2, 2, 2, 2, 2, 5] }, 'written back with no more rounds than the log keeps');
  const d2 = dir(), blocked = path.join(d2, 'x'); // 那个位置上是一个目录：文件写不进去
  fs.mkdirSync(blocked);
  t.after(() => gone(d2));
  const c = createCallLog({ need: 3, file: blocked, log: (m) => lines.push(m) });
  c.setShell('shell-1');
  assert.doesNotThrow(() => { c.note('a|/p', 7); c.flush(); });
  assert.equal(c.expect('a|/p'), null);
  assert.ok(lines.some((l) => l.includes('calls not saved')), 'one line about it');
});

test('file: rounds noted before the shell was checked are kept, after the ones on disk', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const a = createCallLog({ need: 3, soon: true, file });
  a.setShell('shell-1');
  for (let i = 0; i < 3; i++) a.note('a|/p', 7);
  a.flush();
  const b = createCallLog({ need: 3, soon: true, file });
  b.note('a|/p', 9); // 刚起来、核外壳之前就有人来了一回
  b.setShell('shell-1');
  assert.equal(b.expect('a|/p'), 9, 'three 7s from the file and the 9 from before: the largest of the last few');
});

test('clear: memory, and the disk at once; not later', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const a = createCallLog({ need: 3, soon: true, file, saveMs: 60000 });
  a.setShell('shell-1');
  a.note('a|/p', 7);
  a.note('a|/p', 7);
  assert.equal(a.expect('a|/p'), 7);
  assert.equal(fs.existsSync(file), false, 'nothing written yet (it waits a while after a round)');
  a.clear();
  assert.equal(a.expect('a|/p'), null);
  assert.deepEqual(onDisk(file).log, {});
});

test('without a file nothing is written and the shell is not kept; clear still empties the memory', (t) => {
  const d = dir(), file = path.join(d, 'calls.json');
  t.after(() => gone(d));
  const log = createCallLog({ need: 3, soon: true });
  assert.equal(log.state().file, false);
  log.setShell('shell-1');
  log.note('a|/p', 7);
  log.note('a|/p', 7);
  log.flush();
  assert.equal(fs.existsSync(file), false);
  log.clear();
  assert.equal(log.expect('a|/p'), null);
  assert.deepEqual(log.state(), { keys: 0, known: 0, loaded: 0, file: false });
});
