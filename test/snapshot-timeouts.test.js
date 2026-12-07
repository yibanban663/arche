'use strict';
// v0.139 的不变量：首个快照这条链路（doStartDomMirror 及其调用的 prepareXframes）上，每一个等页面主线程的步骤都带超时。
// 此前观察器挂载、DPR 写入、快照前的两条诊断日志、快照后的清补丁基线/签名/元素数是不带超时的 await——
// 源站脚本把页面主线程占住时，会话要么迟迟不出首帧、要么画面出来了却收不到 sync-ready（输入不分发），且不报错
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const start = server.indexOf('async function doStartDomMirror() {');
const end = server.indexOf('// 结构+瓦片补丁（v3）', start);
const body = server.slice(start, end);

test('v0.139: nothing on the first-snapshot path waits on the page without a timeout', () => {
  assert.ok(start > 0 && end > start, 'doStartDomMirror is located');
  const bare = [...body.matchAll(/await (page\.evaluate\(|quickDomSig\()/g)].map((m) => body.slice(m.index, m.index + 60).split('\n')[0]);
  assert.deepEqual(bare, [], 'every awaited page.evaluate / quickDomSig is wrapped in withTimeout');
});

test('v0.139: the first-snapshot timeouts are the intended ones', () => {
  for (const t of ['helpers', 'obfmap', 'observer', 'xfcand', 'xfstore', 'dpr', 'snapshot', 'snapdiag', 'snapfocus', 'kids', 'snapSig', 'snapEls', 'replaySig', 'frameshot', 'frameshotClr']) {
    assert.ok(body.includes("'" + t + "'"), 'timeout tag ' + t + ' present');
  }
  assert.ok(body.includes("}), 8000, 'observer').catch(() => {});"), 'observer installation times out at 8s and continues');
  assert.ok(body.includes("withTimeout(page.evaluate((d) => { window.__xyDpr = d; }, DPR), 8000, 'dpr').catch(() => {});"), 'DPR write is timed');
  // 快照前的两条诊断排在快照下发前面：必须有界，而且限在 1.5 秒（body 里更早的 ws.send 是 canvas-ops 的，要跳过）
  const diag = body.indexOf("1500, 'snapdiag')");
  const focus = body.indexOf("1500, 'snapfocus')");
  const payloadAt = body.indexOf("{ type: 'dom-snapshot', ep: snapEpoch + 1");
  const send = body.indexOf('ws.send(payload);', payloadAt);
  assert.ok(payloadAt > 0 && send > payloadAt, 'the snapshot payload is sent');
  assert.ok(diag > 0 && focus > diag && payloadAt > focus, 'diagnostics sit before the send and are bounded to 1.5s');
});

test('v0.139: the post-snapshot bookkeeping is bounded, because sync-ready waits for it', () => {
  const kids = body.indexOf("3000, 'kids')");
  const sig = body.indexOf("1500, 'snapSig')");
  const els = body.indexOf("1500, 'snapEls')");
  assert.ok(kids > 0 && sig > kids && els > sig, 'kids → signature → element count, all timed');
  // sync-ready 在 startDomMirror 返回之后才发
  const ready = server.indexOf("sendJson({ type: 'sync-ready' });", start);
  assert.ok(ready > end, 'sync-ready is sent after doStartDomMirror returns');
});
