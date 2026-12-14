'use strict';
// “这一页往常有几个数据请求”的记录记到盘上（RBI_CALLS_FILE）、两回就认（RBI_CALLS_SOON）。两样都缺省关：不带时和以前一模一样（见 edge-quiet-long.test.js）。
//   为什么要记到盘上：记录原来只在内存里，边缘每重新起一遍就从头学；学的时候每一回都多等一个长窗口，短的那一回要同一页连开四回才等得到。
//   合成站点的 /late2（先问三个、停 350 毫秒、再问两个，连外壳的两个一共七个）：
//     两样都开：第三回就带“七个”、只等短的；边缘停了再起（接着用同一个状态目录）：头一回就带。
//     只开“两回就认”：第三回带；重新起一遍以后又从头学；状态目录里没有 calls.json。
//     全部不要了（/rbi/admin/forget）：记录跟着清，盘上也清。
//   看的是开着 RBI_DEBUG 时每一次收页那一行里的 expect、short（见 edge-quiet-long.test.js）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startStack } = require('../support/stack');

const LONG = 600, SHORT = 60;
const OPTS = { debug: true, noShapes: true, quietLongMs: LONG, quietShortMs: SHORT };
const lines = (stack) => stack.logs.join('').split('\n').filter((l) => l.includes(' timing fg ') && l.includes(' /late2 '));
const num = (l, key) => Number((new RegExp('(?:^| )' + key + '=(\\d+)').exec(l) || [])[1]);
async function open(stack, who, q) {
  const r = await stack.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/late2?x=' + q } });
  assert.ok(r.status === 200 && r.json.ok === true, 'collected for him' + stack.tail());
  assert.ok(/first 3/.test(r.json.html) && /second 2/.test(r.json.html), 'the whole page, both rounds of data in it: ' + stack.tail());
}
const seen = (stack) => lines(stack).map((l) => [num(l, 'expect'), num(l, 'short')]);
const callsFile = (stack) => path.join(stack.state, 'calls.json');
const disk = (stack) => { try { return JSON.parse(fs.readFileSync(callsFile(stack), 'utf8')); } catch (e) { return null; } };
const state = async (stack) => (await stack.admin('GET', '/rbi/admin/state')).json.calls;
const dirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rbi-calls-'));

test('RBI_CALLS_FILE + RBI_CALLS_SOON: said on the third capture, and still said by an edge started again on the same state directory', { timeout: 600000 }, async (t) => {
  const dir = dirOf();
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
  const first = await startStack(Object.assign({}, OPTS, { callsFile: true, callsSoon: true, stateDir: dir }));
  t.after(() => first.stop());
  const who = await first.login('admin1');
  for (const q of ['a', 'b', 'c']) await open(first, who, q);
  assert.deepEqual(seen(first), [[0, 0], [0, 0], [7, 1]], 'two rounds learning, the third with the number and the short window' + first.tail());
  const rounds = async () => (((disk(first) || {}).log || {})['admin|/late2'] || []).length; // 记完一回隔一会儿才写：等到第三回也写进去了
  assert.ok(await first.until(async () => (await rounds()) === 3, 20000, 200), 'the file is written a moment after a round' + first.tail());
  const d = disk(first);
  assert.deepEqual(Object.keys(d).sort(), ['at', 'log', 'shell']);
  assert.equal(typeof d.shell, 'string');
  assert.deepEqual(d.log, { 'admin|/late2': [7, 7, 7] }, 'only counts, by role and page shape');
  assert.deepEqual(await state(first), { keys: 1, known: 1, loaded: 0, file: true }, 'in the state: pages remembered, said for, read from disk' + first.tail());
  first.keepState = true; // 停的时候状态目录留着：下一套接着用（边缘重新起了一遍）
  await first.stop();
  const second = await startStack(Object.assign({}, OPTS, { callsFile: true, callsSoon: true, stateDir: dir }));
  t.after(() => second.stop());
  assert.ok(await second.until(async () => (await state(second)).loaded === 1, 15000, 200), 'started again: what was on disk is read in once the shell was checked' + second.tail());
  const who2 = await second.login('admin1');
  await open(second, who2, 'd');
  assert.deepEqual(seen(second), [[7, 1]], 'the very first capture goes by it' + second.tail());
  assert.deepEqual(await state(second), { keys: 1, known: 1, loaded: 1, file: true });
});

test('RBI_CALLS_SOON on its own (no file): said on the third capture; an edge started again learns all over, and nothing was written', { timeout: 600000 }, async (t) => {
  const dir = dirOf();
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
  const first = await startStack(Object.assign({}, OPTS, { callsSoon: true, stateDir: dir }));
  t.after(() => first.stop());
  const who = await first.login('admin1');
  for (const q of ['a', 'b', 'c']) await open(first, who, q);
  assert.deepEqual(seen(first), [[0, 0], [0, 0], [7, 1]], 'two rounds learning, the third quick' + first.tail());
  assert.deepEqual(await state(first), { keys: 1, known: 1, loaded: 0, file: false });
  assert.equal(fs.existsSync(callsFile(first)), false, 'no file named: nothing on disk');
  first.keepState = true;
  await first.stop();
  const second = await startStack(Object.assign({}, OPTS, { callsSoon: true, stateDir: dir }));
  t.after(() => second.stop());
  const who2 = await second.login('admin1');
  await open(second, who2, 'd');
  assert.deepEqual(seen(second), [[0, 0]], 'as before: a new start knows nothing' + second.tail());
});

test('RBI_CALLS_FILE: /rbi/admin/forget clears the record too, on disk as well; the next capture learns again', { timeout: 600000 }, async (t) => {
  const dir = dirOf();
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
  const stack = await startStack(Object.assign({}, OPTS, { callsFile: true, callsSoon: true, stateDir: dir }));
  t.after(() => stack.stop());
  const who = await stack.login('admin1');
  for (const q of ['a', 'b']) await open(stack, who, q);
  assert.deepEqual(seen(stack), [[0, 0], [0, 0]]);
  assert.equal((await state(stack)).known, 1, 'two rounds: said for');
  const r = await stack.admin('POST', '/rbi/admin/forget', {});
  assert.ok(r.status === 200 && r.json.ok === true, 'forgotten' + stack.tail());
  assert.deepEqual(JSON.parse(fs.readFileSync(callsFile(stack), 'utf8')).log, {}, 'cleared on the spot');
  assert.deepEqual(await state(stack), { keys: 0, known: 0, loaded: 0, file: true });
  await open(stack, who, 'c');
  assert.deepEqual(seen(stack), [[0, 0], [0, 0], [0, 0]], 'learning again' + stack.tail());
});
