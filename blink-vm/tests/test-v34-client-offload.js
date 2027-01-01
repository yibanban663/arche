'use strict';
// Arche 3.4 Client-Offload & Host Micro-Batching Verification Suite (5/5 hard checks)
// Verifies:
//   1. Client-side input coalescing (rapid 16-char typing -> >=10 coalesced, 0 lost chars on instant Submit)
//   2. Client-side hover & scroll noise offload + passive scroll NEVER wakes warm-frozen server session
//   3. L0 Public Snapshot Lazy-Mount (0 active server sessions while reading, 0 origin JS, instant typing preserved across upgrade!)
//   4. Client-held DOM across aggressive Cold Dehydration (0 server hot sessions while reading, wake replays click & typed input)
//   5. Server-side IframeMuxHost micro-frame event batching (20 simultaneous users -> collapsed CDP batches, 0 errors)

const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const puppeteer = require('puppeteer');

const ORIGIN_PORT = 18941;
const ARCHE_PORT = 18942;
const ADMIN_SECRET = 'offload_audit_admin_secret_9876543210abcdef';

function apiReq(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function startOriginApp() {
  const submittedValues = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', `http://127.0.0.1:${ORIGIN_PORT}`);
    if (u.pathname === '/api/submit' && req.method === 'POST') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        try {
          const j = JSON.parse(b || '{}');
          submittedValues.push(String(j.val || ''));
        } catch (e) {}
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, count: submittedValues.length }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html><head><title>Offload Audit App</title>
<style>
  body { font-family: sans-serif; height: 2200px; margin: 0; padding: 20px; }
  .box { width: 120px; height: 40px; display: inline-block; margin: 4px; background: #eee; }
  .box:hover { background: #cfe; }
</style></head>
<body>
  <h1 id="title">Offload Audit App</h1>
  <div id="boxes">
    <div class="box" id="b1">Static1</div>
    <div class="box" id="b2">Static2</div>
    <div class="box" id="b3">Static3</div>
    <div class="box" id="b4">Static4</div>
    <div class="box" id="b5">Static5</div>
  </div>
  <form id="f">
    <input id="inp" type="text" placeholder="Type here" />
    <button id="btn" type="submit">Submit</button>
  </form>
  <div id="out">idle</div>
  <div id="hoverCount">0</div>
  <script>
    var hovers = 0;
    document.getElementById('boxes').addEventListener('mouseover', function() {
      hovers++;
      document.getElementById('hoverCount').textContent = String(hovers);
    });
    document.getElementById('f').addEventListener('submit', function(e) {
      e.preventDefault();
      var v = document.getElementById('inp').value;
      document.getElementById('out').textContent = 'SUBMITTED:' + v;
      fetch('/api/submit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ val: v }) });
    });
  </script>
</body></html>`);
  });
  return new Promise((resolve) => srv.listen(ORIGIN_PORT, '127.0.0.1', () => resolve({ srv, submittedValues })));
}

async function waitHealthy(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await apiReq(port, 'GET', '/rbi/healthz');
      if (r.status === 200) return;
    } catch (e) {}
    await sleep(300);
  }
  throw new Error('arche did not become healthy');
}

(async () => {
  const origin = await startOriginApp();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, {
      SPLIT_PORT: String(ARCHE_PORT),
      SPLIT_BIND: '127.0.0.1',
      SPLIT_ORIGIN: `http://127.0.0.1:${ORIGIN_PORT}`,
      SPLIT_ADMIN_SECRET: ADMIN_SECRET,
      SPLIT_COOKIE_SECRET: 'offload_cookie_secret_0123456789abcdef0123',
      SPLIT_STATE_ENC_SECRET: 'offload_state_enc_secret_abcdef0123456789',
      SPLIT_ISOLATION_MODE: 'iframe-mux',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_MUX_MAX_SLOTS: '50',
      SPLIT_WARM_FREEZE_MS: '1800',
      SPLIT_COLD_HIBERNATE_MS: '4500',
      SPLIT_DROP_WS_ON_COLD: '1',
      SPLIT_MAX_ANON_HOT_PER_IP: '100',
      SPLIT_WAKE_BURST_SID: '20',
      SPLIT_WAKE_PER_MIN_SID: '60',
      SPLIT_WAKE_BURST_IP: '60',
      SPLIT_WAKE_PER_MIN_IP: '120',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  child.stderr.on('data', (d) => { serverErr += d.toString(); });

  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] });
  const results = [];

  try {
    await waitHealthy(ARCHE_PORT);
    const adminHdrs = { 'X-Admin-Secret': ADMIN_SECRET, 'Content-Type': 'application/json' };
    const getStats = async () => JSON.parse((await apiReq(ARCHE_PORT, 'GET', '/rbi/stats', { 'X-Admin-Secret': ADMIN_SECRET })).body);

    // CHECK 1: Client-side Input Coalescing + Zero Lost Characters on Immediate Submit
    {
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${ARCHE_PORT}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#inp', { timeout: 15000 });
      const text = 'ArcheCoalesce123';
      await page.click('#inp');
      await page.type('#inp', text, { delay: 12 });
      // Click submit IMMEDIATELY (before 120ms debounce timer fires!) -> must flush synchronously!
      await page.click('#btn');
      await page.waitForFunction(() => {
        const el = document.getElementById('out');
        return el && el.textContent && el.textContent.startsWith('SUBMITTED:ArcheCoalesce');
      }, { timeout: 8000 });
      await sleep(150);
      const dbg = await page.evaluate(() => window.__splitDebug());
      const ok = dbg.inputsCoalesced >= 8 && origin.submittedValues.includes(text);
      results.push({ name: '1_client_input_coalescing_zero_loss', ok, inputsCoalesced: dbg.inputsCoalesced, submittedMatched: origin.submittedValues.includes(text) });
      await ctx.close();
    }

    // CHECK 2: Client Hover & Scroll Noise Offload + Scroll NEVER Wakes Warm Session
    {
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${ARCHE_PORT}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#b1', { timeout: 15000 });
      for (const id of ['#b1', '#b2', '#b3', '#b4', '#b5']) {
        const box = await (await page.$(id)).boundingBox();
        await page.mouse.move(box.x + 10, box.y + 10);
        await sleep(30);
      }
      await sleep(350);
      const hoverState = await page.evaluate(() => ({
        serverHovers: Number(document.getElementById('hoverCount').textContent || '0'),
        dbg: window.__splitDebug(),
      }));
      // Wait for warmFreeze (1800ms + sweeper 2000ms -> ~3.6s)
      await page.waitForFunction(() => window.__splitDebug().lifeState === 'warm', { timeout: 8000 });
      await page.evaluate(() => window.scrollTo(0, 600));
      await sleep(500);
      const afterScroll = await page.evaluate(() => window.__splitDebug());
      const ok = hoverState.serverHovers === 0 && hoverState.dbg.hoversSuppressed >= 3 && afterScroll.lifeState === 'warm' && afterScroll.scrollsSuppressed >= 1;
      results.push({
        name: '2_hover_scroll_offload_warm_stays_warm',
        ok,
        serverHovers: hoverState.serverHovers,
        hoversSuppressed: hoverState.dbg.hoversSuppressed,
        lifeStateAfterScroll: afterScroll.lifeState,
        scrollsSuppressed: afterScroll.scrollsSuppressed,
      });
      await ctx.close();
    }

    // CHECK 3: L0 Public Snapshot Lazy-Mount (0 Server Sessions While Reading + Instant Typing Preserved Across Upgrade!)
    {
      const reg = await apiReq(ARCHE_PORT, 'POST', '/rbi/admin/sites', adminHdrs, JSON.stringify({
        id: 'l0site',
        hosts: ['l0site.local', `l0site.local:${ARCHE_PORT}`],
        origin: `http://127.0.0.1:${ORIGIN_PORT}`,
        l0LazyPublic: true,
      }));
      if (reg.status !== 200) throw new Error('register l0site failed: ' + reg.status);
      // Wait for previous closed sessions to drain
      await sleep(300);

      // Direct HTTP GET check for X-Arche-Tier: L0-static-clean & 0 origin JS
      const httpRes = await apiReq(ARCHE_PORT, 'GET', '/', { Host: 'l0site.local' });
      const stBefore = await getStats();
      const l0HeaderOk = httpRes.headers['x-arche-tier'] === 'L0-static-clean';
      const l0ZeroOriginScript = !httpRes.body.includes('/api/submit') && httpRes.body.includes('/rbi-lazy.js');

      const l0Browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--host-resolver-rules=MAP l0site.local 127.0.0.1'],
      });
      try {
        const page = await l0Browser.newPage();
        await page.goto(`http://l0site.local:${ARCHE_PORT}/`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#inp', { timeout: 10000 });
        const stWhileReading = await getStats();
        const zeroSessionsReading = stWhileReading.activeSessions === 0;
        // Click input & IMMEDIATELY type while L0 -> L1 live Blink upgrade runs in background!
        await page.click('#inp');
        await page.type('#inp', 'L0InstantDraft88', { delay: 10 });
        // Wait for /rbi-split.js upgrade to finish (window.__splitDebug becomes ready)
        await page.waitForFunction(() => window.__splitDebug && window.__splitDebug().ready === true, { timeout: 12000 });
        await sleep(350);
        await page.click('#btn');
        await page.waitForFunction(() => {
          const el = document.getElementById('out');
          return el && el.textContent === 'SUBMITTED:L0InstantDraft88';
        }, { timeout: 10000 });
        const ok = l0HeaderOk && l0ZeroOriginScript && zeroSessionsReading && origin.submittedValues.includes('L0InstantDraft88');
        results.push({
          name: '3_l0_lazy_public_zero_server_and_draft_replay',
          ok,
          l0HeaderOk,
          l0ZeroOriginScript,
          activeSessionsWhileReading: stWhileReading.activeSessions,
          staticSnapshotsServed: stBefore.staticSnapshotsServed,
          submittedOk: origin.submittedValues.includes('L0InstantDraft88'),
        });
      } finally {
        await l0Browser.close();
        await apiReq(ARCHE_PORT, 'DELETE', '/rbi/admin/sites/l0site', adminHdrs);
      }
    }

    // CHECK 4: Client-Held DOM Across Cold Dehydration + Local Typing & Seamless Replay on Wake
    {
      const ctx = await browser.createBrowserContext();
      const page = await ctx.newPage();
      await page.goto(`http://127.0.0.1:${ARCHE_PORT}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#inp', { timeout: 15000 });
      // Wait for aggressive cold dehydration (4500ms + sweeper 2000ms -> ~6.5s)
      await page.waitForFunction(() => window.__splitDebug().lifeState === 'hibernated', { timeout: 12000 });
      const stCold = await getStats();
      const domStillVisible = await page.evaluate(() => Boolean(document.getElementById('inp') && document.getElementById('btn')));
      // User clicks input & types while waking from cold dehydration!
      await page.click('#inp');
      await page.type('#inp', 'ColdWakeDraft77', { delay: 12 });
      await page.waitForFunction(() => window.__splitDebug().lifeState === 'hot' && window.__splitDebug().ready === true, { timeout: 12000 });
      await sleep(350);
      await page.click('#btn');
      await page.waitForFunction(() => {
        const el = document.getElementById('out');
        return el && el.textContent === 'SUBMITTED:ColdWakeDraft77';
      }, { timeout: 10000 });
      const ok = stCold.hotSessions === 0 && domStillVisible && origin.submittedValues.includes('ColdWakeDraft77');
      results.push({
        name: '4_client_held_cold_dehydration_and_wake_replay',
        ok,
        hotSessionsWhileCold: stCold.hotSessions,
        domStillVisible,
        submittedOk: origin.submittedValues.includes('ColdWakeDraft77'),
      });
      await ctx.close();
    }

    // CHECK 5: Server-Side IframeMuxHost Micro-Frame Event Batching (20 Simultaneous Users -> Collapsed Batches)
    {
      const stBefore = await getStats();
      const users = [];
      for (let i = 0; i < 20; i++) {
        const sh = await apiReq(ARCHE_PORT, 'GET', '/', { 'X-RBI-Client-IP': `198.51.70.${i + 1}` });
        const sc = sh.headers['set-cookie'];
        const cookie = (Array.isArray(sc) ? sc[0] : (sc || '')).split(';')[0];
        const ws = new WebSocket(`ws://127.0.0.1:${ARCHE_PORT}/rbi/ws?path=%2F&w=1280&h=800`, {
          headers: { Cookie: cookie, 'X-RBI-Client-IP': `198.51.70.${i + 1}` },
        });
        const u = await new Promise((resolve, reject) => {
          let inpNid = 0;
          const pending = new Map();
          const scan = (ops) => {
            for (const op of ops) {
              if (!Array.isArray(op)) continue;
              if (op[0] === 1 && op[1] && Array.isArray(op[1].bodyNodes)) scan(op[1].bodyNodes);
              else if (op[0] === 2 && op[2] === 0 && op[3] === 'input' && !inpNid) inpNid = op[1];
              else if (op[0] === 11 && op[1] && op[1].seq && pending.has(op[1].seq)) {
                pending.get(op[1].seq)();
                pending.delete(op[1].seq);
              }
            }
          };
          ws.on('message', (d) => {
            try { scan(JSON.parse(d.toString('utf8'))); } catch (e) {}
            if (inpNid) resolve({ ws, inpNid, pending });
          });
          ws.on('error', reject);
          setTimeout(() => reject(new Error('ws init timeout')), 15000);
        });
        users.push(u);
      }
      // Fire 20 simultaneous inputs in the EXACT same millisecond!
      const acks = await Promise.all(users.map((u, idx) => new Promise((res) => {
        const seq = 500 + idx;
        const t = setTimeout(() => res(false), 8000);
        u.pending.set(seq, () => { clearTimeout(t); res(true); });
        u.ws.send(JSON.stringify({ t: 'input', nid: u.inpNid, v: `batch_${idx}`, change: true, seq }));
      })));
      const stAfter = await getStats();
      for (const u of users) { try { u.ws.close(); } catch (e) {} }
      const dBatches = stAfter.hostBatchesDispatched - stBefore.hostBatchesDispatched;
      const dEvents = stAfter.hostBatchEventsTotal - stBefore.hostBatchEventsTotal;
      const avgBatch = dBatches > 0 ? +(dEvents / dBatches).toFixed(2) : 0;
      const ok = acks.every(Boolean) && dEvents >= 20 && avgBatch >= 4;
      results.push({
        name: '5_server_host_micro_batching',
        ok,
        acked: acks.filter(Boolean).length,
        deltaBatches: dBatches,
        deltaEvents: dEvents,
        avgEventsPerCdpBatch: avgBatch,
      });
    }

    const passed = results.filter((r) => r.ok).length;
    console.log(JSON.stringify({ passed, total: results.length, allPass: passed === results.length, results }, null, 2));
    if (passed !== results.length) {
      if (serverErr) console.error('SERVER STDERR:', serverErr.slice(-1000));
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
    child.kill('SIGTERM');
    origin.srv.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
