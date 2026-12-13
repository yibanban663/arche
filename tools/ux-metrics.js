'use strict';
// 走查尾部的六个数（docs/ux-two-days.md「六个可测的数」、前置 P2）。输入是走查每一步记下的读数，输出只有数：
//   node tools/ux-metrics.js steps.jsonl [state.json] [--m6 人数 中位毫秒]     打印一份 JSON：键同计划里 P2 要走查脚本打印的那一段，多几项读数，带判定
//   const { readSteps, metrics, judge, TARGETS } = require('./ux-metrics');
// 每一步一行（JSON Lines；也可以整个是一个数组）：
//   { "step": "open …" | "click …" | 别的操作, "stays": 这一步之后还在不在同一页（不给就拿 edge.path 跟上一步的比）,
//     "edge": { "first": 第一帧的毫秒, "settled": 画面停稳的毫秒, "path": 停在哪一页,
//               "sw" | "mo" | "mf": 走到这一步为止整页换、原地改、原地改不成退回整页换的累加数, "black": 这一页上的黑块, "cap": 收页数 },
//     "origin": { "first": …, "settled": …, "path": … }, "diff": 两边画面差了的百分比 }
// 步名的第一个词是类别：open 是整页打开，click 是点一下，别的（悬停、滚动、输入、后退）M1、M2 都不算。第一步是冷启动，也不算。
// 页面的名字只拿来比“是不是同一页”，不进输出。state.json 是边缘 /rbi/admin/state 的答复（或只要有 shapes、manifest 两段），只读每页的格数。
const fs = require('node:fs');

const TARGETS = { m1P95: 300, m2P50: 150, m2P95: 400, m4Blanks: 2, m4Cells: 9, m6P50: 3000 };
const COUNTS = ['sw', 'mo', 'mf'];
const CELLS = ['slots', 'lists', 'blanked', 'tables', 'nums', 'enums'];
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const r1 = (x) => (num(x) ? Math.round(x * 10) / 10 : x);
// 百分位：两头之间按位置插值（两个数的中位数就是平均）
const pct = (v, p) => { if (!v.length) return null; const at = (v.length - 1) * p, lo = Math.floor(at); return lo + 1 >= v.length ? v[lo] : v[lo] + (v[lo + 1] - v[lo]) * (at - lo); };
const stat = (v) => { const s = v.filter(num).sort((a, b) => a - b); return { n: s.length, p50: r1(pct(s, 0.5)), p95: r1(pct(s, 0.95)) }; };
const side = (rows, who, key) => stat(rows.map((r) => r[who] && r[who][key]));
const sides = (rows) => ({ n: rows.length, edge: { first: side(rows, 'edge', 'first'), settled: side(rows, 'edge', 'settled') }, origin: { first: side(rows, 'origin', 'first'), settled: side(rows, 'origin', 'settled') } });

// 每一步：类别、还在不在同一页（stays：给了就用；没给拿这一步和上一步的 path 比；比不出是 null）
function readSteps(source) {
  const text = typeof source === 'string' ? source : '';
  if (typeof source !== 'string' && !Array.isArray(source)) return [];
  const records = Array.isArray(source) ? source : text.trim().startsWith('[') ? JSON.parse(text) : text.split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } });
  const steps = [];
  for (const r of records) {
    if (!r || typeof r.step !== 'string' || !r.edge || typeof r.edge !== 'object') continue;
    const path = (s) => (s && typeof s.path === 'string' ? s.path : null), here = path(r.edge), before = steps.length ? steps[steps.length - 1].path : null;
    const stays = typeof r.stays === 'boolean' ? r.stays : here !== null && before !== null ? here === before : null;
    steps.push({ step: r.step, kind: r.step.split(/\s+/)[0], stays, path: here, edge: r.edge, origin: r.origin || {}, diff: num(r.diff) ? r.diff : r.diff && num(r.diff.pct) ? r.diff.pct : null });
  }
  return steps;
}

// M4 的线：留空的格乘 9 大于 2 乘格数——九格里最多两格，五格里最多一格。按人收的页不走样子，不算
const over = (m, t) => (m.m4_blanks.pages.filter((p) => !p.perPerson && p.blanked * t.m4Cells > t.m4Blanks * p.slots).map((p) => p.i));

function metrics(source, state, load) {
  const steps = Array.isArray(source) && source.every((s) => s && typeof s.kind === 'string') ? source : readSteps(source); // 已经整理过的（有类别）不再整理一遍
  const later = steps.slice(1);
  const opens = later.filter((s) => s.kind === 'open');
  const clicks = later.filter((s) => s.kind === 'click' && s.stays === false);
  const m = {
    steps: steps.length,
    m1_firstInteractive: sides(opens),
    m2_tapToPage: sides(clicks.length ? clicks : later.filter((s) => s.kind === 'click')), // 没一步说得出去了别的页，点击就都算
  };
  m.m2_p50 = m.m2_tapToPage.edge.settled.p50;
  m.m2_p95 = m.m2_tapToPage.edge.settled.p95;

  // M3：整页换里，留在同一页的那几步占了几次。数是累加的，涨了多少算多少；往回走了是页面重新加载过，那一步看不出涨没涨
  const counted = steps.some((s) => COUNTS.some((k) => num(s.edge[k])));
  const last = {}, total = {};
  let flash = counted && steps.some((s) => s.stays === true) ? 0 : null;
  for (const k of COUNTS) { last[k] = 0; total[k] = 0; }
  for (const s of steps) {
    for (const k of COUNTS) {
      if (!num(s.edge[k])) continue;
      const grew = s.edge[k] < last[k] ? 0 : s.edge[k] - last[k];
      last[k] = s.edge[k];
      total[k] += grew;
      if (k === 'sw' && grew && s.stays === true) flash += grew;
    }
  }
  m.m3_flash = flash;
  m.m3 = { wholeBody: counted ? total.sw : null, inPlace: counted ? total.mo : null, inPlaceFailed: counted ? total.mf : null, stays: steps.filter((s) => s.stays === true).length };

  // M4：有样子的页，每页几格、留空几格。按人收的页不走样子，不算（清单里 perPerson 是“路径形态 → 开着”，也认只有路径的数组）
  const shapes = state && state.shapes && Array.isArray(state.shapes.pages) ? state.shapes.pages : null;
  const bag = state && state.manifest && state.manifest.perPerson;
  const mine = new Set(Array.isArray(bag) ? bag.filter((p) => typeof p === 'string') : Object.keys(bag || {}).filter((sp) => bag[sp] === true || !!(bag[sp] && bag[sp].on === true)));
  if (!shapes) m.m4_blanks = null;
  else {
    const pages = shapes.filter((p) => p && num(p.slots)).map((p, i) => Object.assign({ i: i + 1, perPerson: mine.has(p.page) }, ...CELLS.map((k) => ({ [k]: num(p[k]) ? p[k] : 0 }))));
    m.m4_blanks = { ok: num(state.shapes.ok) ? state.shapes.ok : pages.length, failed: num(state.shapes.failed) ? state.shapes.failed : 0 };
    for (const k of CELLS.slice(0, 3)) m.m4_blanks[k] = pages.reduce((n, p) => n + p[k], 0);
    m.m4_blanks.pages = pages;
    m.m4_blanks.over = over(m, TARGETS);
  }

  const black = steps.map((s) => s.edge.black).filter(num), cap = steps.map((s) => s.edge.cap).filter(num);
  m.m5_black = black.length ? Math.max(...black) : null;
  m.m6_concurrent_p50 = load && num(load.p50Ms) ? load.p50Ms : null;
  m.m6_people = load && num(load.people) ? load.people : null;
  m.captures = cap.length ? Math.max(...cap) : null;

  // 两边停在同一个地方的步：画面差了多少（不是黑块的数，是一项读数）
  const alike = steps.filter((s) => s.path !== null && s.origin && s.origin.path === s.path && s.diff !== null);
  m.picture = { alike: alike.length, over1Pct: alike.filter((s) => s.diff >= 1).length, maxPct: alike.length ? Math.max(...alike.map((s) => s.diff)) : null };
  m.judge = judge(m);
  return m;
}

// 量不出来的（null）不算过，也不算不过
function judge(m, t = TARGETS) {
  const under = (x, max) => (num(x) ? x <= max : null);
  const both = (a, b) => (a === null || b === null ? null : a && b);
  const out = {
    m1: under(m.m1_firstInteractive.edge.settled.p95, t.m1P95),
    m2: both(under(m.m2_p50, t.m2P50), under(m.m2_p95, t.m2P95)),
    m3: m.m3_flash === null ? null : m.m3_flash === 0,
    m4: m.m4_blanks === null ? null : over(m, t).length ? false : m.m4_blanks.pages.length ? true : null,
    m5: m.m5_black === null ? null : m.m5_black === 0,
    m6: under(m.m6_concurrent_p50, t.m6P50),
  };
  out.fails = Object.keys(out).filter((k) => out[k] === false);
  return out;
}

if (require.main === module) {
  const args = process.argv.slice(2), at = args.indexOf('--m6');
  const load = at < 0 ? null : { people: Number(args[at + 1]), p50Ms: Number(args[at + 2]) };
  const files = (at < 0 ? args : args.slice(0, at)).slice(0, 2);
  const text = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } };
  if (!files[0] || text(files[0]) === null) { console.error('usage: node tools/ux-metrics.js steps.jsonl [state.json] [--m6 people p50ms]'); process.exit(2); }
  let state = null;
  try { state = files[1] ? JSON.parse(text(files[1])) : null; } catch (e) { state = null; }
  console.log(JSON.stringify(metrics(text(files[0]), state, load)));
}

module.exports = { TARGETS, readSteps, metrics, judge };
