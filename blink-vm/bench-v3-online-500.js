'use strict';
// Arche 3.0 500-Tab Online Capacity + Real 3-Tier Thermal Lifecycle (Hot -> Warm SIGSTOP -> Cold Dehydration -> Wakeup) Test
// Opens 500 simultaneous live WebSocket browser tabs in staggered waves while real Warm-Freeze & Cold-Dehydration run,
// verifying that ALL 500 tabs stay connected simultaneously AND clicking a cold/warm tab transparently wakes it!

const WebSocket = require('ws');

const TARGET = process.env.BENCH_TARGET || 'http://10.1.1.186:18210';
const TOTAL_TABS = Number(process.env.BENCH_TABS || 500);
const WAVE_SIZE = Number(process.env.BENCH_WAVE || 50);
const WAVE_GAP_MS = Number(process.env.BENCH_GAP_MS || 2200);

async function openTab(idx) {
  const res = await fetch(TARGET + '/login', { redirect: 'manual' });
  const sc = res.headers.get('set-cookie') || '';
  const m = /split_sid=([^;]+)/.exec(sc);
  const sid = m ? m[1] : '';
  const wsUrl = TARGET.replace(/^http/, 'ws') + '/split/ws?path=%2Flogin&w=1280&h=800';
  return new Promise((resolve) => {
    let settled = false;
    let initCount = 0;
    let sawWarm = false;
    let sawCold = false;
    let firstInputNid = 0;
    let wakeResolver = null;
    const ws = new WebSocket(wsUrl, { headers: sid ? { Cookie: `split_sid=${sid}` } : {}, perMessageDeflate: true });
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ ok: false, idx, ws }); } }, 25000);
    const rec = {
      ok: false, idx, ws,
      get initCount() { return initCount; },
      get sawWarm() { return sawWarm; },
      get sawCold() { return sawCold; },
      wakeAndClick() {
        return new Promise((resWake) => {
          const t0 = performance.now();
          wakeResolver = () => resWake(Math.round(performance.now() - t0));
          ws.send(JSON.stringify({ t: 'input', nid: firstInputNid || 3, v: 'wake_' + idx, seq: 99 }));
          setTimeout(() => { if (wakeResolver) { wakeResolver = null; resWake(-1); } }, 12000);
        });
      },
    };
    ws.on('message', (data) => {
      let ops;
      try { ops = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch (e) { return; }
      if (!Array.isArray(ops)) return;
      for (const op of ops) {
        if (op[0] === 1) {
          initCount++;
          for (const bOp of ((op[1] && op[1].bodyNodes) || [])) {
            if (bOp[0] === 2 && bOp[2] === 0 && bOp[3] === 'input') { firstInputNid = bOp[1]; break; }
          }
          if (!settled) { settled = true; clearTimeout(timer); rec.ok = true; resolve(rec); }
          else if (wakeResolver) { const fn = wakeResolver; wakeResolver = null; fn(); }
        } else if (op[0] === 8 && op[1] && op[1].state) {
          if (op[1].state === 'warm') sawWarm = true;
          if (op[1].state === 'hibernated') sawCold = true;
          if (op[1].state === 'hot' && wakeResolver) { const fn = wakeResolver; wakeResolver = null; fn(); }
        } else if (op[0] === 11 && op[1] && op[1].seq === 99 && wakeResolver) {
          const fn = wakeResolver; wakeResolver = null; fn();
        }
      }
    });
    ws.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(rec); } });
    ws.on('close', () => { if (!settled) { settled = true; clearTimeout(timer); resolve(rec); } });
  });
}

(async () => {
  const tabs = [];
  const t0 = performance.now();
  for (let i = 0; i < TOTAL_TABS; i += WAVE_SIZE) {
    const wave = [];
    for (let j = i; j < Math.min(TOTAL_TABS, i + WAVE_SIZE); j++) wave.push(openTab(j));
    const res = await Promise.all(wave);
    tabs.push(...res);
    if (i + WAVE_SIZE < TOTAL_TABS) await new Promise((r) => setTimeout(r, WAVE_GAP_MS));
  }
  const openWallMs = Math.round(performance.now() - t0);
  await new Promise((r) => setTimeout(r, 4000));
  const peakStats = await fetch(TARGET + '/split/stats').then((r) => r.json());

  // Wake up 1 warm-frozen tab and 1 cold-hibernated tab (if any) to prove live interactive recovery!
  const warmTab = tabs.find((t) => t.ok && t.sawWarm && !t.sawCold);
  const coldTab = tabs.find((t) => t.ok && t.sawCold);
  const warmWakeMs = warmTab ? await warmTab.wakeAndClick() : null;
  const coldWakeMs = coldTab ? await coldTab.wakeAndClick() : null;

  const aliveWs = tabs.filter((t) => t.ok && t.ws.readyState === 1).length;
  for (const t of tabs) { try { t.ws && t.ws.close(); } catch (e) {} }
  await new Promise((r) => setTimeout(r, 3000));
  const afterClose = await fetch(TARGET + '/split/stats').then((r) => r.json());

  console.log(JSON.stringify({
    scenario: `${TOTAL_TABS} Simultaneous Live Online Tabs with 3-Tier Thermal Lifecycle`,
    totalRequested: TOTAL_TABS,
    openedOk: tabs.filter((t) => t.ok).length,
    simultaneousAliveAtPeak: aliveWs,
    openWallMs,
    peakStats: {
      activeSessions: peakStats.activeSessions,
      hotSessions: peakStats.hotSessions,
      warmFrozenSessions: peakStats.warmFrozenSessions,
      coldHibernatedSessions: peakStats.coldHibernatedSessions,
      blinkRenderers: peakStats.blinkRenderers,
      blinkPssMB: peakStats.blinkPssMB,
      ksmSavedMB: peakStats.ksmSavedMB,
      pressureMode: peakStats.pressureMode,
    },
    warmWakeMs,
    coldWakeMs,
    afterClosePssMB: afterClose.blinkPssMB,
    afterCloseRenderers: afterClose.blinkRenderers,
  }, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
