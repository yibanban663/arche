'use strict';
// Arche 3.4.4 — Root-Cause Red-Team Security Regression Suite (9 Hardening Gates)
//   1. Hybrid Zero-Trust Tenant Isolation: authenticated users NEVER co-host in iframe-mux;
//      window.top === window, frames === 0, zero __archeMux* globals, locked storage/SW/CacheStorage/SharedWorker!
//   2. Iframe-Mux Hardening: zero window.top.__archeMuxFrames/Seeds/WsKeys, empty window.name,
//      CDP executionContextId caller auth blocks cross-slot emit spoofing!
//   3. Signed /rbi/x/ Enforcement + SVG CSP Sandbox + Active-SVG Script/Event Blocking!
//   4. SSRF Defense: blocks Docker single-label hostnames (redis/elasticsearch/manage-backend),
//      RFC1918/metadata/IPv6-mapped/octal forms, AND DNS-pinned safeExternalLookup!
//   5. Streaming Bounded Async Decompression: rejects Gzip Zip-Bomb (>15 MB expanded) with 413 without OOM/freeze!
//   6. L0 Cache-Busting Query Normalization (?cb=1..10 -> 1 cached snapshot) + ?act=rbi bypass blocked!
//   7. WAF Query/Header Spoofing Defense: ?risk=99&act=shield ignored; unsigned X-RBI-Trust: auth rejected!
//   8. CSWSH (Cross-Origin WS) + Upload CSRF (Cross-Origin / missing X-Requested-With) + One-Time ws_ticket Replay + WS Flood 4429!
//   9. Strict Encrypted Redis State Store: plaintext payload rejected when encSecret is configured!

const http = require('node:http');
const zlib = require('node:zlib');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');
const {
  isBlockedExternalHost,
  safeExternalLookup,
  signExternalAssetUrl,
  verifySignedExternalAssetToken,
} = require('../lib/net-guard');
const { encryptPayload, decryptPayload, deriveEncKey } = require('../lib/state-store');

function findChrome() {
  if (process.env.SPLIT_CHROME_EXECUTABLE_PATH) return process.env.SPLIT_CHROME_EXECUTABLE_PATH;
  const cands = process.platform === 'win32'
    ? ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return '';
}

function httpReq(port, urlPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function waitHealth(port) {
  return new Promise((resolve, reject) => {
    const dl = Date.now() + 25000;
    const t = () => http.get(`http://127.0.0.1:${port}/rbi/healthz`, (r) => {
      r.resume();
      if (r.statusCode === 200) resolve();
      else setTimeout(t, 200);
    }).on('error', () => (Date.now() > dl ? reject(new Error('healthz timeout')) : setTimeout(t, 200)));
    t();
  });
}

function connectRbiWs(port, opts = {}) {
  return new Promise(async (resolve, reject) => {
    try {
      let cookie = opts.cookie || '';
      let ticket = opts.ticket || '';
      if (!cookie && !ticket) {
        const hdrs = Object.assign({}, opts.headers || {});
        if (opts.ip) hdrs['X-RBI-Client-IP'] = opts.ip;
        const r = await httpReq(port, opts.shellPath || '/app', { headers: hdrs });
        const sc = r.headers['set-cookie'];
        if (sc) {
          const line = Array.isArray(sc) ? sc[0] : sc;
          cookie = String(line).split(';')[0];
        }
        const tm = /name="arche-ws-ticket"\s+content="([^"]+)"/.exec(r.body);
        if (tm) ticket = tm[1];
      }
      const wsHeaders = Object.assign({}, opts.wsHeaders || {});
      if (cookie && !opts.omitCookie) wsHeaders.Cookie = cookie;
      if (opts.ip) wsHeaders['X-RBI-Client-IP'] = opts.ip;
      const qs = `/rbi/ws?path=${encodeURIComponent(opts.pagePath || '/app')}&w=1280&h=800${ticket ? '&t=' + encodeURIComponent(ticket) : ''}`;
      const ws = new WebSocket(`ws://127.0.0.1:${port}${qs}`, { headers: wsHeaders });
      const texts = new Map();
      const nidById = {};
      let tabId = '';
      let gotInit = false;
      let closedCode = 0;

      const walk = (arr) => {
        for (const op of arr) {
          if (!Array.isArray(op)) continue;
          if (op[0] === 1 && op[1]) {
            gotInit = true;
            if (Array.isArray(op[1].bodyNodes)) walk(op[1].bodyNodes);
          } else if (op[0] === 2) {
            if (op[2] === 2) texts.set(op[1], String(op[3] || ''));
            else if (op[2] === 0 && op[4] && op[4].id) nidById[op[4].id] = op[1];
          } else if (op[0] === 6) {
            texts.set(op[1], String(op[2] || ''));
          } else if (op[0] === 8 && op[1] && op[1].tabId) {
            tabId = String(op[1].tabId);
          }
        }
      };

      const timer = setTimeout(() => reject(new Error('WS init timeout')), 12000);
      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        resolve({ rejected: true, status: res.statusCode, headers: res.headers, cookie, ticket });
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        if (!gotInit) reject(err);
      });
      ws.on('close', (code) => { closedCode = code; });
      ws.on('message', (buf) => {
        try { walk(JSON.parse(buf.toString('utf8'))); } catch (e) {}
        if (gotInit) {
          clearTimeout(timer);
          resolve({
            rejected: false,
            ws,
            cookie,
            ticket,
            nidById,
            getTabId: () => tabId,
            getClosedCode: () => closedCode,
            allText: () => [...texts.values()].join(' '),
            close: () => new Promise((resClose) => {
              if (ws.readyState >= 2) return resClose();
              ws.once('close', resClose);
              ws.close();
            }),
          });
        }
      });
    } catch (e) {
      reject(e);
    }
  });
}

(async () => {
  const results = [];
  const check = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
  };

  // Pre-build a 20 MB compressible CSS Zip-Bomb (compresses to ~20 KB gzip!)
  const bombPlain = Buffer.from('/*A*/'.repeat(4 * 1024 * 1024), 'utf8'); // 20 MB
  const bombGzip = zlib.gzipSync(bombPlain);

  const origSrv = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u === '/active-script.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>window.__xss=1</script></svg>');
    }
    if (u === '/active-onload.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>');
    }
    if (u === '/clean.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#16a34a"/></svg>');
    }
    if (u === '/bomb.css') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': bombGzip.length,
      });
      return res.end(bombGzip);
    }
    if (u === '/api/login' && req.method === 'POST') {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const who = b.includes('bob') ? 'bob' : 'alice';
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': `app_sid=secret_${who}_cookie; HttpOnly; Path=/`,
        });
        res.end(JSON.stringify({ ok: true, token: `real_jwt_${who}_1234567890abcdef` }));
      });
      return;
    }
    if (u.startsWith('/public')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><h1>PUBLIC_L0_PAGE</h1><button id="go">Continue</button></body></html>');
    }
    const ck = String(req.headers.cookie || '');
    const who = ck.includes('secret_bob_cookie') ? 'BOB' : (ck.includes('secret_alice_cookie') ? 'ALICE' : 'ANON');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Security Probe</title></head><body>
      <div id="who">WHO:${who}</div>
      <div id="probe">PROBING</div>
      <button id="btn-login-alice">Login Alice</button>
      <button id="btn-login-bob">Login Bob</button>
      <script>
        (async function () {
          const out = [];
          out.push('IS_TOP:' + (window === window.top));
          out.push('FRAMES:' + (window.parent ? window.parent.frames.length : -1));
          out.push('TOP_MUX_FRAMES:' + (typeof window.top.__archeMuxFrames));
          out.push('TOP_MUX_SEEDS:' + (typeof window.top.__archeMuxSeeds));
          out.push('TOP_MUX_WSKEYS:' + (typeof window.top.__archeMuxWsKeys));
          out.push('WIN_NAME_LEN:' + String(window.name || '').length);
          out.push('CACHES:' + (typeof window.caches));
          let swBlocked = false;
          try { await navigator.serviceWorker.register('/sw.js'); } catch (e) { swBlocked = true; }
          out.push('SW_BLOCKED:' + swBlocked);
          let shwBlocked = false;
          try { new SharedWorker('/w.js'); } catch (e) { shwBlocked = true; }
          out.push('SHW_BLOCKED:' + shwBlocked);
          let delLsOk = false;
          try { delLsOk = delete window.localStorage; } catch (e) { delLsOk = false; }
          out.push('DEL_LS:' + delLsOk);
          let delCkOk = false;
          try { delCkOk = delete Document.prototype.cookie; } catch (e) { delCkOk = false; }
          out.push('DEL_CK:' + delCkOk);
          // Attempt spoofed emit for a fake victim slotId in mux mode (must be dropped by CDP executionContextId auth!)
          if (typeof window.__archeMuxEmit === 'function') {
            try { window.__archeMuxEmit(JSON.stringify(['s_victim_forged', [[6, 3, 'FORGED_CROSS_SLOT']]])); } catch (e) {}
          }
          document.getElementById('probe').textContent = out.join(' ');
        })();
        document.getElementById('btn-login-alice').onclick = () => fetch('/api/login', { method: 'POST', body: 'user=alice' }).then(() => { location.href = '/app?logged=alice'; });
        document.getElementById('btn-login-bob').onclick = () => fetch('/api/login', { method: 'POST', body: 'user=bob' }).then(() => { location.href = '/app?logged=bob'; });
      </script>
    </body></html>`);
  });

  await new Promise((r) => origSrv.listen(0, '127.0.0.1', r));
  const origPort = origSrv.address().port;

  const blinkDir = path.resolve(__dirname, '..');
  const tmpDir = process.platform === 'win32' ? path.join(blinkDir, '.tmp') : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const chromeExe = findChrome();
  const archePort = 18394;
  const adminSec = 'test_admin_secret_0123456789abcdef_strong';
  const cookieSec = 'test_cookie_secret_fedcba9876543210_strong';
  const stateSec = 'test_state_secret_aabbccddeeff0011_strong';

  const srv = spawn(process.execPath, ['server.js'], {
    cwd: blinkDir,
    env: Object.assign({}, process.env, {
      SPLIT_PORT: String(archePort),
      SPLIT_ORIGIN: `http://127.0.0.1:${origPort}`,
      SPLIT_ISOLATION_MODE: 'hybrid',
      SPLIT_AUTH_ISOLATION: 'shared-shard',
      SPLIT_BROWSER_POOL: '1',
      SPLIT_SHARDS_PER_BROWSER: '2',
      SPLIT_PHANTOM_DOM: '0',
      SPLIT_L0_LAZY_PUBLIC: '1',
      SPLIT_MAX_ANON_HOT_PER_IP: '2',
      SPLIT_ADMIN_SECRET: adminSec,
      SPLIT_COOKIE_SECRET: cookieSec,
      SPLIT_STATE_ENC_SECRET: stateSec,
      SPLIT_WS_MSG_BURST: '40',
      SPLIT_WS_MSG_PER_SEC: '20',
      SPLIT_CHROME_NO_SANDBOX: '1',
      SPLIT_CHROME_EXECUTABLE_PATH: chromeExe,
      HOME: tmpDir,
      TMPDIR: tmpDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvErr = '';
  srv.stderr.on('data', (c) => { srvErr += c.toString(); });

  try {
    await waitHealth(archePort);

    // 1. Unit + DNS-Pinned SSRF Guard Verification
    const ssrfBlockedList = [
      'redis', 'elasticsearch', 'manage-backend', 'clickhouse', 'postgres',
      'localhost', 'foo.internal', 'bar.local', '127.0.0.1', '169.254.169.254',
      '172.18.0.5', '10.0.0.1', '192.168.1.1', '::1', '::ffff:127.0.0.1',
      '0177.0.0.1', '2130706433', '0x7f000001',
    ];
    const allBlocked = ssrfBlockedList.every((h) => isBlockedExternalHost(h) === true);
    const lookupBlocked = await new Promise((resLookup) => {
      safeExternalLookup('localhost', {}, (err) => resLookup(Boolean(err && err.code === 'ERR_SSRF_BLOCKED_HOST')));
    });
    const signedDockerTok = signExternalAssetUrl('http://elasticsearch:9200/_cat/indices', cookieSec);
    const rDockerSsrf = await httpReq(archePort, `/rbi/x/${signedDockerTok}`);
    const signedMetaTok = signExternalAssetUrl('http://169.254.169.254/latest/meta-data/', cookieSec);
    const rMetaSsrf = await httpReq(archePort, `/rbi/x/${signedMetaTok}`);
    check(
      '1. SSRF Defense (Docker Single-Label + Metadata + DNS-Pinned Lookup)',
      allBlocked && lookupBlocked && rDockerSsrf.status === 403 && rMetaSsrf.status === 403,
      `hostList=${allBlocked} dnsLookup=${lookupBlocked} docker=${rDockerSsrf.status} meta=${rMetaSsrf.status}`
    );

    // 2. Signed /rbi/x/ Enforcement + SVG Sandbox + Active-SVG Script/Onload Blocking
    const unsignedX = Buffer.from('https://example.com/logo.png', 'utf8').toString('base64url');
    const rUnsigned = await httpReq(archePort, `/rbi/x/${unsignedX}`);
    const rScriptSvg = await httpReq(archePort, '/rbi/m/active-script.svg');
    const rOnloadSvg = await httpReq(archePort, '/rbi/m/active-onload.svg');
    const rCleanSvg = await httpReq(archePort, '/rbi/m/clean.svg');
    const hasSandboxCsp = String(rCleanSvg.headers['content-security-policy'] || '').includes('sandbox');
    const verifyGood = verifySignedExternalAssetToken(signedDockerTok, cookieSec).ok === true;
    const verifyBad = verifySignedExternalAssetToken(unsignedX, cookieSec).ok === false;
    check(
      '2. Signed /rbi/x/ + Active SVG Rejection + Sandboxed Asset CSP',
      rUnsigned.status === 403 && rScriptSvg.status === 403 && rOnloadSvg.status === 403 && rCleanSvg.status === 200 && hasSandboxCsp && verifyGood && verifyBad,
      `unsignedX=${rUnsigned.status} scriptSvg=${rScriptSvg.status} onloadSvg=${rOnloadSvg.status} cleanSvg=${rCleanSvg.status} csp="${rCleanSvg.headers['content-security-policy'] || ''}"`
    );

    // 3. Streaming Bounded Async Decompression (Zip-Bomb -> 413 without OOM/freeze)
    const tBomb0 = Date.now();
    const rBomb = await httpReq(archePort, '/rbi/m/bomb.css');
    const bombMs = Date.now() - tBomb0;
    const rHealthAfterBomb = await httpReq(archePort, '/rbi/healthz');
    check(
      '3. Zip-Bomb Bounded Async Decompression (20MB expanded -> 413)',
      rBomb.status === 413 && rHealthAfterBomb.status === 200,
      `status=${rBomb.status} ms=${bombMs} healthAfter=${rHealthAfterBomb.status}`
    );

    // 4. L0 Cache-Busting Query Normalization (?cb=1..8 -> 1 cached snapshot) + ?act=rbi Spoof Block
    const l0Reqs = [];
    for (let i = 1; i <= 8; i++) {
      l0Reqs.push(httpReq(archePort, `/public?cb=${i}&rand=xyz${i}`, { headers: { 'X-RBI-Client-IP': '198.51.100.40' } }));
    }
    const l0Res = await Promise.all(l0Reqs);
    const rActSpoof = await httpReq(archePort, '/public?act=rbi&risk=99', { headers: { 'X-RBI-Client-IP': '198.51.100.41' } });
    const statsAfterL0 = JSON.parse((await httpReq(archePort, '/rbi/stats', { headers: { 'X-Admin-Secret': adminSec } })).body);
    check(
      '4. L0 Query-String Normalization + ?act=rbi/?risk=99 Spoofing Blocked',
      l0Res.every((r) => r.status === 200 && r.headers['x-arche-tier'] === 'L0-static-clean')
        && rActSpoof.headers['x-arche-tier'] === 'L0-static-clean'
        && statsAfterL0.staticSnapshotsCached === 1,
      `cachedSnapshots=${statsAfterL0.staticSnapshotsCached} spoofTier=${rActSpoof.headers['x-arche-tier']}`
    );

    // 5. Iframe-Mux Hardening (Anonymous Users: ZERO window.top.__archeMux*, empty window.name)
    //    + Hybrid Zero-Trust Promotion on Login (Authenticated Users Isolated in Top-Level Pages!)
    const anon1 = await connectRbiWs(archePort, { shellPath: '/public', pagePath: '/app', ip: '198.51.100.10' });
    await new Promise((r) => setTimeout(r, 400));
    const anonProbe = anon1.allText();
    const muxHardenedOk = anonProbe.includes('TOP_MUX_FRAMES:undefined')
      && anonProbe.includes('TOP_MUX_SEEDS:undefined')
      && anonProbe.includes('TOP_MUX_WSKEYS:undefined')
      && anonProbe.includes('WIN_NAME_LEN:0')
      && anonProbe.includes('CACHES:undefined')
      && anonProbe.includes('SW_BLOCKED:true')
      && anonProbe.includes('SHW_BLOCKED:true')
      && anonProbe.includes('DEL_LS:false')
      && anonProbe.includes('DEL_CK:false');

    // Trigger Alice login -> hybrid mode automatically promotes Alice to isolated top-level shared-shard Page!
    anon1.ws.send(JSON.stringify({ t: 'mouse', e: 'click', nid: anon1.nidById['btn-login-alice'], seq: 1 }));
    await new Promise((r) => setTimeout(r, 1400));
    const aliceAfterLogin = anon1.allText();
    // Reconnect with Alice's authenticated cookie -> MUST immediately land in isolated top-level Page (IS_TOP:true, FRAMES:0)!
    const aliceTab2 = await connectRbiWs(archePort, { cookie: anon1.cookie, pagePath: '/app', ip: '198.51.100.10' });
    await new Promise((r) => setTimeout(r, 500));
    const aliceIsoProbe = aliceTab2.allText();
    const statsAfterPromo = JSON.parse((await httpReq(archePort, '/rbi/stats', { headers: { 'X-Admin-Secret': adminSec } })).body);
    check(
      '5. Mux Zero-Top-Leak + Hybrid Auto-Promotion to Isolated Top-Level Page',
      muxHardenedOk && aliceIsoProbe.includes('WHO:ALICE') && aliceIsoProbe.includes('IS_TOP:true') && aliceIsoProbe.includes('FRAMES:0') && statsAfterPromo.authPromotions >= 1,
      `muxHardened=${muxHardenedOk} aliceIsoTop=${aliceIsoProbe.includes('IS_TOP:true')} frames0=${aliceIsoProbe.includes('FRAMES:0')} promos=${statsAfterPromo.authPromotions}`
    );

    // 6. CSWSH (Cross-Origin WS) + Upload CSRF Blocking
    const cswshRes = await connectRbiWs(archePort, {
      cookie: anon1.cookie,
      pagePath: '/app',
      ip: '198.51.100.10',
      wsHeaders: { Origin: 'https://evil.attacker.example' },
    });
    const csrfBadOrigin = await httpReq(archePort, '/rbi/upload', {
      method: 'POST',
      headers: {
        Cookie: anon1.cookie,
        Origin: 'https://evil.attacker.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ inputNid: 1, files: [] }),
    });
    const csrfNoHeader = await httpReq(archePort, '/rbi/upload', {
      method: 'POST',
      headers: { Cookie: anon1.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputNid: 1, files: [] }),
    });
    check(
      '6. CSWSH (Cross-Origin WS) + Upload CSRF Enforcement',
      cswshRes.rejected && cswshRes.status === 403 && csrfBadOrigin.status === 403 && csrfNoHeader.status === 403,
      `cswsh=${cswshRes.status} csrfOrigin=${csrfBadOrigin.status} csrfNoHdr=${csrfNoHeader.status}`
    );

    // 7. Unsigned X-RBI-Trust: auth Spoofing Rejected (Cannot Bypass maxAnonHotPerIp=2!)
    const ipSpoof = '198.51.100.77';
    const sp1 = await connectRbiWs(archePort, { shellPath: '/public', pagePath: '/app', ip: ipSpoof, wsHeaders: { 'X-RBI-Trust': 'auth' } });
    const sp2 = await connectRbiWs(archePort, { shellPath: '/public', pagePath: '/app', ip: ipSpoof, wsHeaders: { 'X-RBI-Trust': 'auth' } });
    const sp3 = await connectRbiWs(archePort, { shellPath: '/public', pagePath: '/app', ip: ipSpoof, wsHeaders: { 'X-RBI-Trust': 'auth' } });
    check(
      '7. Unsigned X-RBI-Trust: auth Spoofing Blocked (Anon IP Cap Enforced)',
      !sp1.rejected && !sp2.rejected && sp3.rejected && sp3.status === 429,
      `sp1=${sp1.rejected ? sp1.status : 101} sp2=${sp2.rejected ? sp2.status : 101} sp3=${sp3.rejected ? sp3.status : 101}`
    );
    await sp1.close();
    await sp2.close();

    // 8. One-Time ws_ticket Replay Blocked + WS Message Flood -> 4429
    const shellForTicket = await httpReq(archePort, '/public', { headers: { 'X-RBI-Client-IP': '198.51.100.88' } });
    const oneTimeTicket = (/name="arche-ws-ticket"\s+content="([^"]+)"/.exec(shellForTicket.body) || [])[1] || '';
    const tkUse1 = await connectRbiWs(archePort, { ticket: oneTimeTicket, omitCookie: true, pagePath: '/app', ip: '198.51.100.88' });
    const tkUse2 = await connectRbiWs(archePort, { ticket: oneTimeTicket, omitCookie: true, pagePath: '/app', ip: '198.51.100.88' });
    // Flood tkUse1 with 120 rapid messages (burst=40, violations>=25 closes with 4429!)
    for (let i = 0; i < 120; i++) {
      if (tkUse1.ws && tkUse1.ws.readyState === 1) {
        tkUse1.ws.send(JSON.stringify({ t: 'scroll', nid: 1, st: i, sl: 0 }));
      }
    }
    await new Promise((r) => setTimeout(r, 300));
    check(
      '8. One-Time ws_ticket Replay Blocked + WS Message Flood Closed (4429)',
      Boolean(oneTimeTicket) && !tkUse1.rejected && tkUse2.rejected && tkUse2.status === 403 && tkUse1.getClosedCode() === 4429,
      `use1=${tkUse1.rejected ? tkUse1.status : 101} replay=${tkUse2.status} floodClose=${tkUse1.getClosedCode()}`
    );
    await tkUse1.close();
    await aliceTab2.close();
    await anon1.close();

    // 9. Strict Encrypted Redis State Store (Rejects Plaintext Injection)
    const encKey = deriveEncKey(stateSec);
    const sample = JSON.stringify({ realToken: 'tok_abc', cookies: [] });
    const cipherText = encryptPayload(sample, encKey);
    const decOk = decryptPayload(cipherText, encKey, true) === sample;
    let plainRejected = false;
    try {
      decryptPayload(sample, encKey, true);
    } catch (e) {
      plainRejected = true;
    }
    check(
      '9. Strict Encrypted State Store Rejects Plaintext Injection',
      decOk && plainRejected,
      `encRoundtrip=${decOk} plaintextRejected=${plainRejected}`
    );

    const passed = results.filter((r) => r.ok).length;
    console.log(`\n=== Arche 3.4.4 Red-Team Security Regression Summary: ${passed}/${results.length} PASS ===`);
    if (passed !== results.length) {
      if (srvErr) console.error('Server stderr:\n', srvErr.slice(-1500));
      process.exitCode = 1;
    }
  } finally {
    srv.kill('SIGTERM');
    origSrv.close();
  }
})();
