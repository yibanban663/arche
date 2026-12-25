'use strict';
// Arche 3.0 OS-Isolated True-Blink + Linux KSM Concurrency Benchmark
const WebSocket = require('ws');

const TARGET = process.env.BENCH_TARGET || 'http://10.1.1.186:18210';
const CONCURRENCY = Number(process.env.BENCH_N || 50);
const BATCH_SIZE = Number(process.env.BENCH_BATCH || 10);

async function openOne(idx) {
  const t0 = performance.now();
  const res = await fetch(TARGET + '/login', { redirect: 'manual' });
  const sc = res.headers.get('set-cookie') || '';
  const m = /split_sid=([^;]+)/.exec(sc);
  const sid = m ? m[1] : '';
  const wsUrl = TARGET.replace(/^http/, 'ws') + '/split/ws?path=%2Flogin&w=1280&h=800';
  return new Promise((resolve) => {
    let settled = false, initMs = 0, firstInputNid = 0, inputSentAt = 0;
    const ws = new WebSocket(wsUrl, { headers: sid ? { Cookie: `split_sid=${sid}` } : {}, perMessageDeflate: true });
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ ok: false, idx, err: 'timeout', ws }); } }, 25000);
    ws.on('message', (data) => {
      let ops;
      try { ops = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch (e) { return; }
      if (!Array.isArray(ops)) return;
      for (const op of ops) {
        if (op[0] === 1 && !initMs) {
          initMs = Math.round(performance.now() - t0);
          for (const bOp of ((op[1] && op[1].bodyNodes) || [])) {
            if (bOp[0] === 2 && bOp[2] === 0 && bOp[3] === 'input') { firstInputNid = bOp[1]; break; }
          }
          if (firstInputNid) {
            inputSentAt = performance.now();
            ws.send(JSON.stringify({ t: 'input', nid: firstInputNid, v: 'ksm_' + idx, seq: 1 }));
          } else if (!settled) {
            settled = true; clearTimeout(timer); resolve({ ok: true, idx, initMs, inputUs: 0, ws });
          }
        } else if (op[0] === 11 && op[1] && op[1].seq === 1 && !settled) {
          settled = true; clearTimeout(timer);
          resolve({ ok: true, idx, initMs, inputUs: op[1].serverUs || 0, ws });
        }
      }
    });
    ws.on('error', (err) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, idx, err: err.message, ws }); } });
    ws.on('close', (c) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, idx, err: 'closed:' + c, ws }); } });
  });
}

(async () => {
  const before = await fetch(TARGET + '/split/stats').then((r) => r.json());
  const tStart = performance.now();
  const results = [];
  for (let i = 0; i < CONCURRENCY; i += BATCH_SIZE) {
    const batch = [];
    for (let j = i; j < Math.min(CONCURRENCY, i + BATCH_SIZE); j++) batch.push(openOne(j));
    results.push(...(await Promise.all(batch)));
  }
  const totalWallMs = Math.round(performance.now() - tStart);
  const peakImmediate = await fetch(TARGET + '/split/stats').then((r) => r.json());
  // Wait 6s for Linux KSM daemon to deduplicate pages across all 50 independent OS processes!
  await new Promise((r) => setTimeout(r, 6000));
  const peakAfterKsm = await fetch(TARGET + '/split/stats').then((r) => r.json());
  const jsGate = await fetch(TARGET + '/m/assets/index-DtVFbqE5.js').then((r) => r.status);

  for (const r of results) { try { r.ws && r.ws.close(); } catch (e) {} }
  await new Promise((r) => setTimeout(r, 2500));
  const afterClose = await fetch(TARGET + '/split/stats').then((r) => r.json());

  const ok = results.filter((r) => r.ok);
  const sortedInit = ok.map((r) => r.initMs).sort((a, b) => a - b);
  const sortedUs = ok.map((r) => r.inputUs).filter((x) => x > 0).sort((a, b) => a - b);
  const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : 0;

  console.log(JSON.stringify({
    target: TARGET,
    concurrency: CONCURRENCY,
    passed: ok.length,
    failed: results.length - ok.length,
    totalWallMs,
    avgBootMs: Math.round(totalWallMs / CONCURRENCY),
    initMsP50: pct(sortedInit, 0.5),
    initMsP95: pct(sortedInit, 0.95),
    inputServerUsP50: pct(sortedUs, 0.5),
    jsGate,
    baseBlinkPssMB: before.blinkPssMB,
    peakImmediatePssMB: peakImmediate.blinkPssMB,
    peakAfterKsmPssMB: peakAfterKsm.blinkPssMB,
    peakRenderers: peakAfterKsm.blinkRenderers,
    ksmSavedMB: peakAfterKsm.ksmSavedMB,
    perPageBeforeKsmMB: ok.length ? +((peakImmediate.blinkPssMB - before.blinkPssMB) / ok.length).toFixed(2) : 0,
    perPageAfterKsmMB: ok.length ? +((peakAfterKsm.blinkPssMB - before.blinkPssMB) / ok.length).toFixed(2) : 0,
    afterClosePssMB: afterClose.blinkPssMB,
    afterCloseRenderers: afterClose.blinkRenderers,
  }, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
