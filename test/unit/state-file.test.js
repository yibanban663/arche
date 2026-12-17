'use strict';
// 状态文件怎么写（edge/lib/statefile.js；edge/edge.js 按 RBI_STATE_ASYNC 选，缺省是同步那种）。假的文件系统：按先后记下每一步，写的那一步等用例放行才完成
//   ① 同步（缺省，和以前一样）：建目录、写临时文件、换名字，三步当场做完才回；盘上就是给的内容
//   ② 不同步：马上回；顺序还是建目录、写临时文件、换名字，临时文件写完之前不换名字
//   ③ 不同步、同一份文件写着的时候又要写：不另起一回，等这一回写完再写一回——内容函数再调一次，写出的是那时最新的；一共只多写一回
//   ④ 不同步、内容函数出错：什么都不写、不换名字，只说一声；之后照样能写
//   ⑤ 不同步、写临时文件出错：不换名字（盘上还是原来那一份），说一声；之后照样能写
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { writeStateFile } = require('../../edge/lib/statefile');
const at = (dir, name) => path.join(dir, name);

const tick = () => new Promise((r) => setImmediate(r));
async function until(pred, what) {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < 2000) await tick();
  assert.ok(pred(), what);
}
// 假的文件系统。fail：哪一步出错；hold：哪一步的完成攥在用例手里（数组里放的是“放行”的函数）
function fakeIo(fail, hold) {
  const io = { calls: [], files: {}, fail: fail || {}, hold: hold || {} };
  const later = (step, done) => { if (io.hold[step]) io.hold[step].push(done); else setImmediate(done); };
  io.mkdirSync = () => { io.calls.push('mkdir'); };
  io.writeFileSync = (f, body) => { if (io.fail.write) throw new Error('disk full'); io.calls.push('write'); io.files[f] = body; };
  io.renameSync = (a, b) => { io.calls.push('rename'); io.files[b] = io.files[a]; };
  io.mkdir = (d, o, cb) => { io.calls.push('mkdir'); later('mkdir', () => cb(null)); };
  io.writeFile = (f, body, cb) => { io.calls.push('write'); if (io.fail.write) return later('write', () => cb(new Error('disk full'))); io.files[f] = body; later('write', () => cb(null)); };
  io.rename = (a, b, cb) => { io.calls.push('rename'); io.files[b] = io.files[a]; later('rename', () => cb(null)); };
  return io;
}
const count = (io, step) => io.calls.filter((c) => c === step).length;

test('sync (the default, as before): make the directory, write the temporary file, rename — all done before it returns; the file holds what was given', () => {
  const io = fakeIo();
  assert.equal(writeStateFile('/s1', 'manifest.json', () => 'one', null, false, io), true);
  assert.deepEqual(io.calls, ['mkdir', 'write', 'rename']);
  assert.equal(io.files[at('/s1', 'manifest.json')], 'one');
  assert.equal(io.files[at('/s1', 'manifest.json.tmp')], 'one', 'the temporary file was written first');
});

test('not sync: it returns at once; the order is still directory, temporary file, rename — and nothing is renamed before the temporary file is written', async () => {
  const io = fakeIo({}, { write: [] });
  assert.equal(writeStateFile('/s2', 'shapes.json', () => 'big', null, true, io), undefined);
  await tick();
  await tick();
  assert.equal(count(io, 'write'), 1, 'the write began');
  assert.equal(count(io, 'rename'), 0, 'not renamed yet');
  assert.equal(io.files[at('/s2', 'shapes.json')], undefined, 'the old file is still the one on disk');
  io.hold.write[0]();
  await until(() => count(io, 'rename') === 1, 'renamed after the write completed');
  assert.equal(io.files[at('/s2', 'shapes.json')], 'big');
});

test('not sync, asked again while the same file is being written: one more write after this one, with the newest content — and only one more', async () => {
  const io = fakeIo({}, { write: [] });
  let asked = 0;
  const text = () => 'version ' + (++asked);
  writeStateFile('/s3', 'shapes.json', text, null, true, io);
  await tick(); await tick();
  assert.equal(count(io, 'write'), 1, 'the first write began');
  writeStateFile('/s3', 'shapes.json', text, null, true, io);
  writeStateFile('/s3', 'shapes.json', text, null, true, io);
  await tick(); await tick();
  assert.equal(count(io, 'write'), 1, 'no second write while the first is not done');
  io.hold.write[0]();
  await until(() => count(io, 'write') === 2, 'the second write began after the first was done');
  io.hold.write[1]();
  await until(() => count(io, 'rename') === 2, 'both writes renamed in the end');
  assert.deepEqual(io.calls, ['mkdir', 'write', 'rename', 'mkdir', 'write', 'rename']);
  assert.equal(asked, 2, 'the content was asked for once per real write');
  assert.equal(io.files[at('/s3', 'shapes.json')], 'version 2', 'the newest content is the one on disk');
});

test('not sync, the content function throws: nothing is written or renamed, it only says so; a later write works', async () => {
  const io = fakeIo(), said = [];
  writeStateFile('/s4', 'manifest.json', () => { throw new Error('cannot serialize'); }, (m) => said.push(m), true, io);
  await tick(); await tick();
  assert.deepEqual(io.calls, []);
  assert.deepEqual(said, ['cannot serialize']);
  writeStateFile('/s4', 'manifest.json', () => 'fine', (m) => said.push(m), true, io);
  await until(() => count(io, 'rename') === 1, 'the later write went through');
  assert.equal(io.files[at('/s4', 'manifest.json')], 'fine');
});

test('not sync, writing the temporary file fails: nothing is renamed (the old file stays), it says so; a later write works', async () => {
  const io = fakeIo({ write: true }), said = [];
  io.files[at('/s5', 'shapes.json')] = 'old';
  writeStateFile('/s5', 'shapes.json', () => 'new', (m) => said.push(m), true, io);
  await until(() => said.length === 1, 'the failure was reported');
  await tick();
  assert.equal(count(io, 'rename'), 0, 'never renamed');
  assert.equal(io.files[at('/s5', 'shapes.json')], 'old');
  assert.deepEqual(said, ['disk full']);
  delete io.fail.write;
  writeStateFile('/s5', 'shapes.json', () => 'new', (m) => said.push(m), true, io);
  await until(() => count(io, 'rename') === 1, 'the later write went through');
  assert.equal(io.files[at('/s5', 'shapes.json')], 'new');
});
