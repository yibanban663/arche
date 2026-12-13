'use strict';
// 走查尾部的六个数（tools/ux-metrics.js；体验计划「前置 P2 指标进走查」）。不开浏览器：喂进去的是合成的每一步读数，核对算法本身。
//   核对：第一步（冷启动）不算；M2 只算点了之后去了别的页的；留在同一页的那一步整页换过一次，M3 就不是 0；
//   指标会动——给点击加 300 毫秒，M2 的中位数至少涨 250 毫秒；输出里只有数，页面的名字一个都不带出去
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ux = require('../../tools/ux-metrics');
const TOOL = path.join(__dirname, '..', '..', 'tools', 'ux-metrics.js');
const KEYS = ['steps', 'm1_firstInteractive', 'm2_tapToPage', 'm2_p50', 'm2_p95', 'm3_flash', 'm3', 'm4_blanks', 'm5_black', 'm6_concurrent_p50', 'm6_people', 'captures', 'picture', 'judge'];
const line = { n: 2, p50: 120, p95: 138 };

// 一遍走查：两边各停在哪儿（path，只拿来比“是不是同一页”）、边缘这边数的第一帧和停稳、走到这一步为止整页换 / 原地改 / 原地改不成的累加数
const side = (p, first, settled) => ({ path: p, first, settled });
function walk(over = {}) {
  const sw0 = over.flash ? 1 : 0; // 留在同一页的那一下点击要是整页换了，后面每一步的累加数都多 1
  const e = (p, first, settled, sw, mo, black = 0) => ({ path: p, first, settled, sw, mo, mf: 0, black });
  return [
    { step: 'open /sign-in', edge: e('/sign-in', 127, 575, 0, 0), origin: side('/sign-in', 6722, 7308), diff: 1.7 }, // 第一步：冷启动
    { step: 'open /list', edge: e('/list', 119, 200, 0, 0, over.black ? 1 : 0), origin: side('/list', 202, 925), diff: 0.3 },
    { step: 'open /other', edge: e('/other', 127, 280, 0, 0), origin: side('/other', 76, 737), diff: 0.2 },
    { step: 'hover a link', edge: e('/other', null, null, 0, 0), origin: side('/other', null, null), diff: 0.2 }, // 既不是 open 也不是 click
    { step: 'click the tab', edge: e('/other', 12, 40, sw0, over.flash ? 0 : 1), origin: side('/other', 30, 45), diff: 0.2 }, // 留在同一页
    { step: 'click the first row', edge: e('/list/12', 60, 100, sw0 + 1, 1), origin: side('/list/37', 106, 400), diff: 0 }, // 去了别的页
    { step: 'back', edge: e('/list', 482, 300, sw0 + 2, 1), origin: side('/list', 144, 353), diff: 0.3 },
    { step: 'click link /other', edge: e('/other', 54, 140, sw0 + 3, 1), origin: side('/other', 120, 600), diff: 0 }, // 去了别的页
    { step: 'type in the search box', edge: e('/other', 10, 30, sw0 + 3, 2), origin: side('/other', 12, 32), diff: 0 }, // 留在同一页
  ];
}
// 计划里“先证指标会动”：临时给点击加 300 毫秒
const slower = (steps) => steps.map((s) => (s.step.startsWith('click') ? Object.assign({}, s, { edge: Object.assign({}, s.edge, { first: s.edge.first + 300, settled: s.edge.settled + 300 }) }) : s));
let overBlank = 3;
const state = (list) => ({ // 清单里的 perPerson 是“路径形态 → 开着”；只给路径的数组也认
  manifest: { perPerson: list ? ['/mine'] : { '/mine': { on: true, at: '2026-12-13T00:00:00Z' }, '/off': { on: false } } },
  shapes: { ok: 4, failed: 1, pages: [
    { role: 'staff', page: '/list', slots: 13, lists: 2, blanked: 1, tables: 0, nums: 5, enums: 1 },
    { role: 'staff', page: '/other', slots: 9, lists: 1, blanked: overBlank, tables: 0, nums: 0, enums: 0 },
    { role: 'staff', page: '/mine', slots: 7, lists: 1, blanked: 5, tables: 0, nums: 0, enums: 0 },
    { role: 'staff', page: '/off', slots: 5, lists: 1, blanked: 1, tables: 0, nums: 0, enums: 0 },
    { role: 'staff', page: '/none', failed: 'yield' },
  ] },
});

test('the six numbers come out of a walk: the cold start is left out, only a click that leaves the page is M2, and a step that stays on the page is where M3 looks', () => {
  const m = ux.metrics(walk());
  assert.deepEqual(Object.keys(m), KEYS, 'the keys are the ones the plan asks the walk to print');
  assert.equal(m.steps, 9);
  assert.deepEqual(m.m1_firstInteractive, { n: 2, edge: { first: { n: 2, p50: 123, p95: 126.6 }, settled: { n: 2, p50: 240, p95: 276 } }, origin: { first: { n: 2, p50: 139, p95: 195.7 }, settled: { n: 2, p50: 831, p95: 915.6 } } });
  assert.deepEqual(m.m2_tapToPage, { n: 2, edge: { first: { n: 2, p50: 57, p95: 59.7 }, settled: line }, origin: { first: { n: 2, p50: 113, p95: 119.3 }, settled: { n: 2, p50: 500, p95: 590 } } });
  assert.equal(m.m2_p50, 120);
  assert.equal(m.m2_p95, 138);
  assert.equal(m.m3_flash, 0, 'nothing that stays on the page replaced the whole page');
  assert.deepEqual(m.m3, { wholeBody: 3, inPlace: 2, inPlaceFailed: 0, stays: 3 });
  assert.equal(m.m5_black, 0);
  assert.equal(m.captures, null, 'the walk did not count captures');
  assert.deepEqual(m.picture, { alike: 8, over1Pct: 1, maxPct: 1.7 });
  assert.equal(m.m4_blanks, null, 'no state was given');
  assert.equal(m.m6_concurrent_p50, null);
  assert.deepEqual(m.judge, { m1: true, m2: true, m3: true, m4: null, m5: true, m6: null, fails: [] });
});

test('the numbers move: 300 ms more on every click lifts the M2 median by at least 250 ms, and M2 goes from met to not met', () => {
  const base = ux.metrics(walk()), slow = ux.metrics(slower(walk()));
  assert.deepEqual([slow.m2_p50 - base.m2_p50, slow.m2_p95 - base.m2_p95], [300, 300]);
  assert.ok(slow.m2_p50 - base.m2_p50 >= 250, 'the plan: below 250 the reading does not count');
  assert.deepEqual(slow.m1_firstInteractive, base.m1_firstInteractive, 'the opens were not slowed, the clicks were');
  assert.deepEqual([slow.judge.m1, slow.judge.m2, slow.judge.fails], [true, false, ['m2']]);
});

test('M3 is not 0 when a click that stays on the page replaces the whole page once; swaps on the way to another page do not count', () => {
  const m = ux.metrics(walk({ flash: true }));
  assert.equal(m.m3_flash, 1);
  assert.deepEqual(m.m3, { wholeBody: 4, inPlace: 2, inPlaceFailed: 0, stays: 3 });
  assert.equal(m.judge.m3, false);
  const steps = walk();
  steps[4].edge = { path: '/other', first: 12, settled: 70, sw: 1, mo: 0, mf: 1, black: 0 }; // 原地改不成、退回整页换：那一次已经记在整页换里，不多算一遍
  steps.slice(5).forEach((s) => { s.edge.sw++; });
  const back = ux.metrics(steps);
  assert.deepEqual([back.m3_flash, back.m3.wholeBody, back.m3.inPlaceFailed, back.judge.m3], [1, 4, 1, false]);
});

test('what cannot be measured is null, not a pass: no counters, no step that stays on the page, no black count', () => {
  const bare = walk().map((s) => ({ step: s.step, edge: { path: s.edge.path, settled: s.edge.settled } }));
  const m = ux.metrics(bare);
  assert.deepEqual(m.m3, { wholeBody: null, inPlace: null, inPlaceFailed: null, stays: 3 });
  assert.equal(m.m3_flash, null);
  assert.deepEqual(m.judge, { m1: true, m2: true, m3: null, m4: null, m5: null, m6: null, fails: [] });
  assert.equal(m.m5_black, null);
  const passing = walk().filter((s, i) => [0, 1, 2, 5, 6, 7].includes(i));
  assert.deepEqual([ux.metrics(passing).m3.stays, ux.metrics(passing).judge.m3], [0, null], 'nothing stayed on the page: M3 was not looked at');
  // 数往回走了（页面重新加载过，计数从头再来）：这一步看不出涨没涨，不算；后面的接着新数比
  const reset = walk();
  reset[7].edge.sw = 0;
  reset[8].edge.sw = 0;
  assert.deepEqual([ux.metrics(reset).m3.wholeBody, ux.metrics(reset).m3_flash], [2, 0], 'the two swaps before the reload are kept; the one on the reloading step is not');
  const again = walk();
  again[8].edge.sw = 1;
  again[7].edge.sw = 0;
  assert.equal(ux.metrics(again).m3_flash, 1, 'after the restart the count went up on a step that stayed on the page');
});

test('a walk that says whether it stayed (no paths) is read the same way; captures are the last count the walk wrote', () => {
  const told = walk().map((s, i) => ({ step: s.step, stays: i === 3 || i === 4 || i === 8, edge: { first: s.edge.first, settled: s.edge.settled, sw: s.edge.sw, mo: s.edge.mo, mf: 0, cap: i ? 1 : 0 }, origin: { first: s.origin.first, settled: s.origin.settled }, diff: s.diff }));
  const m = ux.metrics(told);
  assert.deepEqual(m.m3, { wholeBody: 3, inPlace: 2, inPlaceFailed: 0, stays: 3 });
  assert.deepEqual([m.m2_tapToPage.n, m.m2_p50, m.captures], [2, 120, 1]);
  assert.deepEqual(m.picture, { alike: 0, over1Pct: 0, maxPct: null }, 'without paths the walk has not said the two sides ended in the same place');
});

test('M4: only pages that have a shape are counted, two blanks in nine cells is the line, a page kept per person is not served', () => {
  const m = ux.metrics(walk(), state());
  assert.deepEqual(m.m4_blanks, { ok: 4, failed: 1, slots: 34, lists: 5, blanked: 10, over: [2], pages: [
    { i: 1, slots: 13, lists: 2, blanked: 1, tables: 0, nums: 5, enums: 1, perPerson: false },
    { i: 2, slots: 9, lists: 1, blanked: 3, tables: 0, nums: 0, enums: 0, perPerson: false },
    { i: 3, slots: 7, lists: 1, blanked: 5, tables: 0, nums: 0, enums: 0, perPerson: true },
    { i: 4, slots: 5, lists: 1, blanked: 1, tables: 0, nums: 0, enums: 0, perPerson: false }, // 清单里标了关着的：走样子
  ] });
  assert.equal(m.judge.m4, false);
  assert.deepEqual(ux.metrics(walk(), state(true)).m4_blanks, m.m4_blanks, 'a list of paths is read the same way');
  overBlank = 1;
  assert.deepEqual([ux.metrics(walk(), state()).m4_blanks.over, ux.metrics(walk(), state()).judge.m4], [[], true]);
  overBlank = 3;
  const one = (blanked) => ux.metrics([], { shapes: { pages: [{ page: '/a', slots: 5, lists: 1, blanked }] } });
  assert.deepEqual([one(1).m4_blanks, one(1).judge.m4], [{ ok: 1, failed: 0, slots: 5, lists: 1, blanked: 1, over: [], pages: [{ i: 1, slots: 5, lists: 1, blanked: 1, tables: 0, nums: 0, enums: 0, perPerson: false }] }, true], 'one blank in five cells is within the line');
  assert.deepEqual([one(2).m4_blanks.over, one(2).judge.m4], [[1], false], 'two blanks in five cells is not');
  const none = ux.metrics([], { shapes: { ok: 0, failed: 2, pages: [{ page: '/a', failed: 'yield' }, { page: '/b', failed: 'yield' }] } });
  assert.deepEqual([none.m4_blanks.pages.length, none.judge.m4], [0, null]);
});

test('M5 and M6: a black block is a fail, the concurrent median is read from the load run', () => {
  const black = ux.metrics(walk({ black: true }));
  assert.deepEqual([black.m5_black, black.judge.m5], [1, false]);
  const load = ux.metrics(walk(), null, { people: 80, p50Ms: 8811, p90Ms: 9300 });
  assert.deepEqual([load.m6_concurrent_p50, load.m6_people, load.judge.m6], [8811, 80, false]);
  assert.equal(ux.metrics(walk(), null, { people: 80, p50Ms: 2800 }).judge.m6, true);
});

test('the output carries numbers only: no step name, no page, no role from the walk or the state', () => {
  const out = JSON.stringify(ux.metrics(walk(), state()));
  for (const word of ['/sign-in', '/list', '/other', '/mine', '/none', 'staff', 'open ', 'click ', 'hover a', 'the tab', 'search box']) assert.equal(out.includes(word), false, word);
});

test('a step log on disk: one JSON object a line (other lines are skipped) or one array; the command prints the numbers with the verdict', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux-metrics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  overBlank = 1;
  const log = path.join(dir, 'steps.jsonl'), st = path.join(dir, 'state.json'), array = path.join(dir, 'steps.json');
  const lines = walk().map((s) => JSON.stringify(Object.assign({ k: 'rec' }, s)));
  lines.splice(4, 0, 'RECORD-EXIT 0', '{"k":"rec-login","ok":true,"logins":2}', 'not json at all');
  fs.writeFileSync(log, lines.join('\n') + '\n');
  fs.writeFileSync(st, JSON.stringify(state()));
  fs.writeFileSync(array, JSON.stringify(walk()));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' }));
  const fromLog = run(log, st), fromArray = run(array, st), withLoad = run(log, st, '--m6', '80', '2800');
  assert.deepEqual(fromArray, fromLog);
  assert.deepEqual(fromLog, ux.metrics(walk(), state()), 'the file is read the same way as records given straight to metrics()');
  assert.deepEqual([fromLog.judge.m4, withLoad.judge.m6], [true, true]);
  assert.throws(() => run(path.join(dir, 'missing.jsonl')), (e) => e.status > 0 && /usage/.test(String(e.stderr)), 'nothing to read: it says so and exits non-zero');
});
