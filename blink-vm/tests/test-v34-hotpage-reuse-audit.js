'use strict';
// Arche 3.4.1 — Deep Hot-Page & Reuse Edge-Case Verification Suite (7 Scenarios)
//   1. Multi-tab same-user canonical credStore convergence under Redis (no cookie/draft overwrite across tabs)
//   2. Multi-tab exact file upload routing via tabId + sibling survival + cross-tenant tabId spoof rejection
//   3. Mid-mount abrupt disconnect torture (12 rapid mid-load aborts -> 0 orphan iframes / 0 active sessions)
//   4. Full thermal lifecycle: hot -> warmFreeze -> warmWake (JS & draft intact) -> coldHibernate -> coldWake
//   5. Live post-login isAuthenticated promotion (anonPoolActive -> authPoolActive for 80% Auth-Pool SLA)
//   6. Authenticated private asset cache isolation (Alice private /rbi/m/avatar.svg NEVER served to Bob!)
//   7. Empty-host recycle & re-boot stability under concurrent mount/unmount waves

const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const { OP } = require('../lib/protocol');

const ADMIN_SECRET = 'audit-reuse-secret-32-chars-minimum-01';
const COOKIE_SECRET = 'audit-cookie-secret-32-chars-minimum-02';
const STATE_ENC_SECRET = 'audit-state-enc-key-32-chars-minimum-03';

function findChrome() {
  if (process.env.SPLIT_CHROME_EXECUTABLE_PATH) return process.env.SPLIT_CHROME_EXECUTABLE_PATH;
  const cands = process.platform === 'win32'
    ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return '';
}

function createMockResp2Redis() {
  const store = new Map();
  const srv = net.createServer((sock) => {
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    const parseArgs = () => {
      if (!buf.length || buf[0] !== 42) return null;
      const nl = buf.indexOf('\r\n');
      if (nl < 0) return null;
      const n = Number(buf.toString('utf8', 1, nl));
      let pos = nl + 2;
      const args = [];
      for (let i = 0; i < n; i++) {
        if (pos >= buf.length || buf[pos] !== 36) return null;
        const lnl = buf.indexOf('\r\n', pos + 1);
        if (lnl < 0) return null;
        const len = Number(buf.toString('utf8', pos + 1, lnl));
        const start = lnl + 2;
        if (buf.length < start + len + 2) return null;
        args.push(buf.toString('utf8', start, start + len));
        pos = start + len + 2;
      }
      buf = buf.subarray(pos);
      return args;
    };
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let args;
      while ((args = parseArgs())) {
        const cmd = String(args[0] || '').toUpperCase();
        if (cmd === 'PING') sock.write('+PONG\r\n');
        else if (cmd === 'AUTH' || cmd === 'SELECT') sock.write('+OK\r\n');
        else if (cmd === 'SETEX') { store.set(args[1], args[3]); sock.write('+OK\r\n'); }
        else if (cmd === 'GET') {
          if (store.has(args[1])) {
            const v = Buffer.from(store.get(args[1]), 'utf8');
            sock.write(`$${v.length}\r\n`);
            sock.write(v);
            sock.write('\r\n');
          } else sock.write('$-1\r\n');
        } else sock.write('+OK\r\n');
      }
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, store })));
}

function httpReq(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function connectTab(port, opts = {}) {
  return new Promise(async (resolve, reject) => {
    const hdrs = Object.assign({ 'X-RBI-Client-IP': opts.ip || '198.51.100.10' }, opts.headers || {});
    let cookie = opts.cookie || '';
    if (!cookie) {
      const sh = await httpReq(port, opts.pagePath || '/', { headers: hdrs });
      const sc = sh.headers['set-cookie'];
      const line = Array.isArray(sc) ? sc[0] : (sc || '');
      cookie = line.split(';')[0];
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rbi/ws?path=${encodeURIComponent(opts.pagePath || '/')}&w=1280&h=800`, {
      headers: Object.assign({}, hdrs, { Cookie: cookie }),
    });
    const nidById = {};
    const texts = new Map();
    const valsByNid = new Map();
    const metas = [];
    let tabId = '';
    let ready = false;
    let closedCode = 0;

    const collect = (ops) => {
      for (const op of ops) {
        if (!Array.isArray(op)) continue;
        if (op[0] === OP.INIT && op[1]) {
          if (Array.isArray(op[1].headNodes)) collect(op[1].headNodes);
          if (Array.isArray(op[1].bodyNodes)) collect(op[1].bodyNodes);
          if (!ready) {
            ready = true;
            clearTimeout(timer);
            resolve({
              ws, cookie, nidById, valsByNid, metas,
              getTabId: () => tabId,
              getClosedCode: () => closedCode,
              allText: () => [...texts.values()].join(' '),
              close: () => new Promise((r) => {
                if (ws.readyState >= 2) return r();
                ws.once('close', r);
                ws.close();
                setTimeout(r, 400);
              }),
            });
          }
        } else if (op[0] === OP.CREATE) {
          if (op[2] === 2) texts.set(op[1], String(op[3] || ''));
          if (op[4] && op[4].id) nidById[op[4].id] = op[1];
        } else if (op[0] === OP.TEXT) {
          texts.set(op[1], String(op[2] || ''));
        } else if (op[0] === OP.PROP && op[2] === 'value') {
          valsByNid.set(op[1], String(op[3] || ''));
        } else if (op[0] === OP.META && op[1]) {
          metas.push(op[1]);
          if (op[1].tabId) tabId = String(op[1].tabId);
        }
      }
    };

    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('WS init timeout')); }, 15000);
    ws.on('unexpected-response', (_r, res) => { clearTimeout(timer); reject(new Error('WS HTTP ' + res.statusCode)); });
    ws.on('error', (err) => { if (!ready) { clearTimeout(timer); reject(err); } });
    ws.on('close', (code) => { closedCode = code; });
    ws.on('message', (data) => {
      try { collect(JSON.parse(data.toString('utf8'))); } catch (e) {}
    });
  });
}

(async () => {
  const redis = await createMockResp2Redis();

  // Mock enterprise origin covering multi-tab auth, private SVG avatar, upload, timers, and drafts
  const origSrv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/login' && req.method === 'POST') {
      const who = u.searchParams.get('u') || 'alice';
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': `corp_sid=USER_${who}; HttpOnly; Path=/`,
      });
      return res.end(JSON.stringify({ ok: true, token: `REAL_JWT_${who}_TOKEN_123456` }));
    }
    if (u.pathname === '/api/set-pref' && req.method === 'POST') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'pref_theme=dark_mode; HttpOnly; Path=/',
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/api/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        cookie: String(req.headers.cookie || ''),
        hasBearer: String(req.headers.authorization || '').includes('REAL_JWT_'),
      }));
    }
    if (u.pathname === '/api/my-avatar.svg') {
      const ck = String(req.headers.cookie || '');
      const who = ck.includes('USER_bob') ? 'BOB_PRIVATE_AVATAR' : (ck.includes('USER_alice') ? 'ALICE_PRIVATE_AVATAR' : 'GUEST_AVATAR');
      res.writeHead(200, { 'content-type': 'image/svg+xml' }); // intentionally omits Cache-Control: private to test auth-cred isolation!
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><text>${who}</text></svg>`);
    }
    const page = u.pathname;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Reuse Audit ${page}</title></head><body>
      <div id="page-tag">${page}</div>
      <div id="who">ANON</div>
      <div id="ticks">0</div>
      <div id="up-res">NO_UPLOAD</div>
      <input id="draft" name="draft" type="text" />
      <input id="file-in" type="file" />
      <button id="btn-login-alice" onclick="login('alice')">Login Alice</button>
      <button id="btn-login-bob" onclick="login('bob')">Login Bob</button>
      <button id="btn-pref" onclick="fetch('/api/set-pref',{method:'POST'})">Set Pref</button>
      <button id="btn-who" onclick="whoami()">Whoami</button>
      <script>
        let t = 0;
        setInterval(() => { t++; document.getElementById('ticks').textContent = 'T_' + t; }, 120);
        async function login(who) {
          const r = await (await fetch('/api/login?u=' + who, { method: 'POST' })).json();
          window.__tok = r.token;
          await whoami();
        }
        async function whoami() {
          const w = await (await fetch('/api/whoami')).json();
          document.getElementById('who').textContent = 'CK=' + w.cookie + '|JWT=' + w.hasBearer;
        }
        document.getElementById('file-in').addEventListener('change', async (e) => {
          const f = e.target.files && e.target.files[0];
          if (!f) return;
          const txt = await f.text();
          document.getElementById('up-res').textContent = 'UP_OK:' + f.name + ':' + txt.trim();
        });
      </script>
    </body></html>`);
  });
  await new Promise((r) => origSrv.listen(0, '127.0.0.1', r));
  const origPort = origSrv.address().port;

  const blinkDir = path.resolve(__dirname, '..');
  const tmpDir = process.platform === 'win32' ? path.join(blinkDir, '.tmp') : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const archePort = 18392;
  const chromeExe = findChrome();

  const child = spawn(process.execPath, ['server.js'], {
    cwd: blinkDir,
    env: Object.assign({}, process.env, {
      TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir,
      SPLIT_PORT: String(archePort),
      SPLIT_BIND: '127.0.0.1',
      SPLIT_ORIGIN: `http://127.0.0.1:${origPort}`,
      SPLIT_ISOLATION_MODE: 'iframe-mux',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_MUX_HOSTS_PER_BROWSER: '2',
      SPLIT_MAX_HOT_PER_USER: '2',
      SPLIT_PHANTOM_DOM: '0',
      SPLIT_REDIS_URL: `redis://127.0.0.1:${redis.port}/2`,
      SPLIT_ADMIN_SECRET: ADMIN_SECRET,
      SPLIT_COOKIE_SECRET: COOKIE_SECRET,
      SPLIT_STATE_ENC_SECRET: STATE_ENC_SECRET,
      SPLIT_BG_WARM_MS: '600',
      SPLIT_BG_COLD_MS: '4200',
      SPLIT_IDLE_MUX_HOST_MS: '3000',
      SPLIT_WAKE_BURST_SID: '30',
      SPLIT_WAKE_PER_MIN_SID: '60',
      SPLIT_CHROME_EXECUTABLE_PATH: chromeExe,
      SPLIT_CHROME_HEADLESS: 'new',
      SPLIT_CHROME_NO_SANDBOX: '1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('arche boot timeout')), 25000);
    child.stdout.on('data', (d) => {
      if (d.toString().includes('listening on')) { clearTimeout(t); resolve(); }
    });
    child.on('exit', (c) => { clearTimeout(t); reject(new Error('arche exited ' + c)); });
  });

  let passed = 0;
  const total = 8;
  const check = (name, ok, detail) => {
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} -> ${detail}`);
    if (ok) passed++;
  };
  const getStats = async () => JSON.parse((await httpReq(archePort, '/rbi/stats', { headers: { 'X-Admin-Secret': ADMIN_SECRET } })).body);

  try {
    // 1. Live Post-Login isAuthenticated Promotion (anon -> auth SLA protection)
    const tab1 = await connectTab(archePort, { pagePath: '/page-a', ip: '198.51.100.1' });
    const stAnon = await getStats();
    tab1.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: tab1.nidById['btn-login-alice'], seq: 1 }));
    await new Promise((r) => setTimeout(r, 500));
    const stAuth = await getStats();
    check(
      '1. Post-Login Live isAuthenticated Promotion',
      stAnon.anonPoolActive === 1 && stAnon.authPoolActive === 0 && stAuth.authPoolActive === 1 && stAuth.anonPoolActive === 0,
      `before=(anon=${stAnon.anonPoolActive},auth=${stAnon.authPoolActive}) after=(anon=${stAuth.anonPoolActive},auth=${stAuth.authPoolActive})`
    );

    // 2. Multi-Tab Exact File Upload Routing (tabId) + Sibling Close Survival + Cross-Tenant Spoof Reject
    const tab2 = await connectTab(archePort, { pagePath: '/page-b', cookie: tab1.cookie, ip: '198.51.100.1' });
    const bobTab = await connectTab(archePort, { pagePath: '/page-bob', ip: '198.51.100.2' });
    bobTab.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: bobTab.nidById['btn-login-bob'], seq: 1 }));
    await new Promise((r) => setTimeout(r, 500));

    // Bob tries to upload into Alice's tab1 using Alice's tabId -> MUST be rejected (404/403)!
    const spoofUp = await httpReq(archePort, '/rbi/upload', {
      method: 'POST',
      headers: { Cookie: bobTab.cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'Arche-RBI' },
      body: JSON.stringify({ tabId: tab1.getTabId(), inputNid: tab1.nidById['file-in'], files: [{ name: 'evil.txt', b64: Buffer.from('EVIL').toString('base64') }] }),
    });
    // Alice closes tab2 (which was the latest sessionByKey), then uploads to tab1 using tab1's tabId!
    await tab2.close();
    await new Promise((r) => setTimeout(r, 200));
    const realUp = await httpReq(archePort, '/rbi/upload', {
      method: 'POST',
      headers: { Cookie: tab1.cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'Arche-RBI' },
      body: JSON.stringify({ tabId: tab1.getTabId(), inputNid: tab1.nidById['file-in'], files: [{ name: 'tab1-doc.txt', b64: Buffer.from('HELLO_TAB1').toString('base64') }] }),
    });
    await new Promise((r) => setTimeout(r, 500));
    check(
      '2. Multi-Tab Exact File Upload Routing (tabId) + Cross-Tenant Spoof Block',
      realUp.status === 200 && tab1.allText().includes('UP_OK:tab1-doc.txt:HELLO_TAB1') && !tab1.allText().includes('EVIL') && spoofUp.status !== 200,
      `realStatus=${realUp.status} spoofStatus=${spoofUp.status} got="${tab1.allText().match(/UP_OK:[^ ]+/)?.[0] || 'none'}"`
    );

    // 3. Authenticated Private Asset Cache Isolation (Alice private SVG NEVER served to Bob!)
    const avAlice = await httpReq(archePort, '/rbi/m/api/my-avatar.svg', { headers: { Cookie: tab1.cookie } });
    const avBob = await httpReq(archePort, '/rbi/m/api/my-avatar.svg', { headers: { Cookie: bobTab.cookie } });
    check(
      '3. Private Authenticated Asset Cache Isolation (Alice vs Bob)',
      avAlice.status === 200 && avBob.status === 200 && avAlice.body.includes('ALICE_PRIVATE_AVATAR') && avBob.body.includes('BOB_PRIVATE_AVATAR') && !avBob.body.includes('ALICE'),
      `aliceHasAlice=${avAlice.body.includes('ALICE_PRIVATE_AVATAR')} bobHasBob=${avBob.body.includes('BOB_PRIVATE_AVATAR')} ccBob=${avBob.headers['cache-control']}`
    );
    await bobTab.close();

    // 4. Multi-Tab Canonical credStore Convergence under Redis (no cookie/draft overwrite across tabs!)
    const tab2b = await connectTab(archePort, { pagePath: '/page-b', cookie: tab1.cookie, ip: '198.51.100.1' });
    // Tab 1 types draft A, Tab 2 sets second HttpOnly cookie (pref_theme=dark_mode) AND types draft B
    tab1.ws.send(JSON.stringify({ t: 'input', nid: tab1.nidById['draft'], v: 'DRAFT_PAGE_A_KEEP', change: true, seq: 2 }));
    tab2b.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: tab2b.nidById['btn-pref'], seq: 1 }));
    tab2b.ws.send(JSON.stringify({ t: 'input', nid: tab2b.nidById['draft'], v: 'DRAFT_PAGE_B_KEEP', change: true, seq: 2 }));
    await new Promise((r) => setTimeout(r, 450));
    // Open Tab 3 -> MAX_HOT_PER_USER=2 cold-dehydrates Tab 1 (saving draft A)
    const tab3 = await connectTab(archePort, { pagePath: '/page-c', cookie: tab1.cookie, ip: '198.51.100.1' });
    await new Promise((r) => setTimeout(r, 450));
    // Open Tab 4 -> cold-dehydrates Tab 2b (saving draft B + pref_theme cookie!)
    const tab4 = await connectTab(archePort, { pagePath: '/page-d', cookie: tab1.cookie, ip: '198.51.100.1' });
    await new Promise((r) => setTimeout(r, 450));
    await tab3.close();
    await tab4.close();
    await new Promise((r) => setTimeout(r, 300));

    // Now reopen /page-a and verify BOTH draft A AND BOTH HttpOnly cookies (USER_alice + pref_theme=dark_mode) survived!
    const wakeA = await connectTab(archePort, { pagePath: '/page-a', cookie: tab1.cookie, ip: '198.51.100.1' });
    wakeA.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: wakeA.nidById['btn-who'], seq: 1 }));
    await new Promise((r) => setTimeout(r, 450));
    const draftAVal = wakeA.valsByNid.get(wakeA.nidById['draft']) || '';
    const wakeATxt = wakeA.allText();
    // Reopen /page-b and verify draft B ALSO survived!
    const wakeB = await connectTab(archePort, { pagePath: '/page-b', cookie: tab1.cookie, ip: '198.51.100.1' });
    const draftBVal = wakeB.valsByNid.get(wakeB.nidById['draft']) || '';
    check(
      '4. Multi-Tab Canonical credStore Convergence (Redis + 2 Cookies + 2 Drafts)',
      draftAVal === 'DRAFT_PAGE_A_KEEP' && draftBVal === 'DRAFT_PAGE_B_KEEP' && wakeATxt.includes('USER_alice') && wakeATxt.includes('pref_theme=dark_mode') && wakeATxt.includes('JWT=true'),
      `draftA="${draftAVal}" draftB="${draftBVal}" bothCookies=${wakeATxt.includes('USER_alice') && wakeATxt.includes('pref_theme=dark_mode')}`
    );
    await wakeA.close();
    await wakeB.close();
    await new Promise((r) => setTimeout(r, 300));

    // 5. Full Thermal Lifecycle: hot -> warmFreeze (0% timer CPU) -> warmWake -> coldHibernate (0MB + dropWs) -> coldWake
    const thTab = await connectTab(archePort, { pagePath: '/thermal', cookie: tab1.cookie, ip: '198.51.100.1' });
    thTab.ws.send(JSON.stringify({ t: 'input', nid: thTab.nidById['draft'], v: 'THERMAL_DRAFT_OK', change: true, seq: 1 }));
    await new Promise((r) => setTimeout(r, 250));
    // Hide tab -> BG_WARM_MS=600ms triggers warmFreeze (sweeper runs every 2s -> wait ~2.8s? Wait: BG_COLD_MS=2200ms!)
    thTab.ws.send(JSON.stringify({ t: 'vis', hidden: true }));
    let sawWarm = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (thTab.metas.some((m) => m.state === 'warm')) { sawWarm = true; break; }
    }
    // Wake immediately from warm!
    thTab.ws.send(JSON.stringify({ t: 'vis', hidden: false }));
    await new Promise((r) => setTimeout(r, 300));
    const sawHotAfterWarm = thTab.metas.some((m) => m.state === 'hot');
    // Now hide again and wait for coldHibernate (dropWs)!
    thTab.ws.send(JSON.stringify({ t: 'vis', hidden: true }));
    let sawHibernated = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (thTab.metas.some((m) => m.state === 'hibernated' && m.dropWs === true)) { sawHibernated = true; break; }
    }
    await new Promise((r) => setTimeout(r, 300));
    const stCold = await getStats();
    // Reconnect and verify THERMAL_DRAFT_OK restored!
    const thWake = await connectTab(archePort, { pagePath: '/thermal', cookie: tab1.cookie, ip: '198.51.100.1' });
    const thDraft = thWake.valsByNid.get(thWake.nidById['draft']) || '';
    check(
      '5. Full Thermal Lifecycle (hot -> warmFreeze -> warmWake -> coldHibernate -> coldWake)',
      sawWarm && sawHotAfterWarm && sawHibernated && stCold.hotSessions === 0 && thDraft === 'THERMAL_DRAFT_OK',
      `warm=${sawWarm} hotAfterWarm=${sawHotAfterWarm} cold=${sawHibernated} hotWhenCold=${stCold.hotSessions} draft="${thDraft}"`
    );
    await thWake.close();
    await new Promise((r) => setTimeout(r, 300));

    // 6. Mid-Mount Abrupt Disconnect Torture (12 rapid mid-load WS aborts -> 0 zombie sessions/slots!)
    const shRes = await httpReq(archePort, '/', { headers: { 'X-RBI-Client-IP': '198.51.100.55' } });
    const abortCookie = (Array.isArray(shRes.headers['set-cookie']) ? shRes.headers['set-cookie'][0] : (shRes.headers['set-cookie'] || '')).split(';')[0];
    await Promise.all(Array.from({ length: 12 }, (_, idx) => new Promise((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${archePort}/rbi/ws?path=/abort-${idx}&w=1280&h=800`, {
        headers: { Cookie: abortCookie, 'X-RBI-Client-IP': `198.51.100.${60 + idx}` },
      });
      ws.on('open', () => {
        setTimeout(() => { try { ws.terminate(); } catch {} res(); }, 15 + idx * 12);
      });
      ws.on('error', () => res());
      ws.on('unexpected-response', () => res());
    })));
    await new Promise((r) => setTimeout(r, 1500));
    const stAfterAbort = await getStats();
    check(
      '6. Mid-Mount Abrupt Disconnect Torture (12 rapid aborts -> 0 leaked sessions)',
      stAfterAbort.activeSessions === 0 && stAfterAbort.hotSessions === 0,
      `activeSessions=${stAfterAbort.activeSessions} hotSessions=${stAfterAbort.hotSessions} blinkPssMB=${stAfterAbort.blinkPssMB}`
    );

    // 7. Empty-Host Context Recycle + Immediate Re-Mount Wave Stability (trigger peakSlots>=4 recycle, then mount 6 fresh tabs!)
    const wave1 = await Promise.all(Array.from({ length: 6 }, (_, i) => connectTab(archePort, { pagePath: `/w1-${i}`, ip: `198.51.101.${10 + i}` })));
    await Promise.all(wave1.map((t) => t.close()));
    // Immediately race wave 2 right as host recycles BrowserContext!
    await new Promise((r) => setTimeout(r, 40));
    const wave2 = await Promise.all(Array.from({ length: 6 }, (_, i) => connectTab(archePort, { pagePath: `/w2-${i}`, ip: `198.51.102.${10 + i}` })));
    const w2Ok = wave2.every((t, i) => t.allText().includes(`/w2-${i}`));
    await Promise.all(wave2.map((t) => t.close()));
    await new Promise((r) => setTimeout(r, 800));
    const stFinal = await getStats();
    check(
      '7. Host Context Recycle Race + Immediate Re-Mount Wave (6 -> recycle -> 6 -> drain)',
      w2Ok && stFinal.activeSessions === 0,
      `wave2Rendered=${w2Ok} finalActive=${stFinal.activeSessions} finalPssMB=${stFinal.blinkPssMB}`
    );

    // 8. Idle Single-Visitor IframeMuxHost Auto-TTL Reclaim (peakSlots=1 < 4 -> reclaimed after SPLIT_IDLE_MUX_HOST_MS=3000 -> clean reboot!)
    const singleTab = await connectTab(archePort, { pagePath: '/idle-ttl-1', ip: '198.51.103.1' });
    await singleTab.close();
    let stReclaimed = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 350));
      stReclaimed = await getStats();
      if (stReclaimed.muxHostsTotal === 0 && stReclaimed.muxHostsIdleReclaimed >= 1) break;
    }
    const freshTab = await connectTab(archePort, { pagePath: '/idle-ttl-2', ip: '198.51.103.2' });
    const rebootOk = freshTab.allText().includes('/idle-ttl-2');
    await freshTab.close();
    check(
      '8. Idle Single-Visitor IframeMuxHost TTL Reclaim + Clean Fresh Reboot',
      Boolean(stReclaimed && stReclaimed.muxHostsTotal === 0 && stReclaimed.muxHostsIdleReclaimed >= 1 && rebootOk),
      `hostsAfterTtl=${stReclaimed && stReclaimed.muxHostsTotal} idleReclaimed=${stReclaimed && stReclaimed.muxHostsIdleReclaimed} rebootOk=${rebootOk}`
    );

    console.log(`\n=== ARCHE 3.4.1 HOT-PAGE & REUSE AUDIT SUITE: ${passed}/${total} PASSED ===`);
    if (passed !== total) process.exitCode = 1;
  } finally {
    try { child.kill('SIGTERM'); } catch {}
    origSrv.close();
    redis.srv.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
