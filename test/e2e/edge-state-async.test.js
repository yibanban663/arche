'use strict';
// 状态文件的写交给线程去做（RBI_STATE_ASYNC，缺省关：当场同步写）。两种写法写出去的文件一样：这里钉开着时的那一种（关着时也会绿的用例，钉的是结果一样）
//   侦察模式下收过一页：清单、样子都在盘上、都是完整的；目录里没有留下写了一半的 .tmp。
//   边缘重新起一遍、接着用同一个状态目录：样子读得回来，这一页照旧填
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startStack, sleep } = require('../support/stack');

const whole = (state, name) => { try { return JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')); } catch (e) { return null; } };
const left = (state) => { try { return fs.readdirSync(state).filter((f) => f.endsWith('.tmp')); } catch (e) { return ['?']; } };

test('on: the manifest and the shapes still end up on disk, whole, with no half-written file left behind; the edge started again on the same state reads the shapes back and fills the page', { timeout: 300000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbi-state-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} });
  const first = await startStack({ stateAsync: true, stateDir: dir });
  t.after(() => first.stop());
  const who = await first.login('admin1');
  const r = await first.req('POST', '/rbi/page', { cookie: who.cookie, body: { path: '/projects' } });
  assert.equal(r.status, 200, first.tail());
  assert.equal(r.json.ok, true, first.tail());
  assert.ok(await first.until(async () => { const m = whole(first.state, 'manifest.json'); return !!(m && m.pages && typeof m.pages === 'object'); }, 15000, 200), 'the manifest is on disk and whole' + first.tail());
  assert.ok(await first.until(async () => { const s = whole(first.state, 'shapes.json'); return !!(s && s.v === 2 && Array.isArray(s.shapes)); }, 180000, 200), 'the shapes are on disk and whole' + first.tail());
  await sleep(400);
  assert.deepEqual(left(first.state), [], 'no half-written file is left behind');
  first.keepState = true; // 停的时候状态目录留着：下一套接着用（边缘重新起了一遍）
  await first.stop();
  const second = await startStack({ stateAsync: true, stateDir: dir });
  t.after(() => second.stop());
  const who2 = await second.login('admin1');
  const again = await second.req('POST', '/rbi/page', { cookie: who2.cookie, body: { path: '/projects' } });
  assert.equal(again.status, 200, second.tail());
  assert.equal(again.json.ok, true, second.tail());
  assert.equal(again.json.filled, true, 'the page is filled from the shapes that were on disk' + second.tail());
});
