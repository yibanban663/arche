'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startStack } = require('../support/stack');

const ROOT = path.join(__dirname, '..', '..');

function httpReq(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers);
    if (data && !h['content-type']) h['content-type'] = 'application/json';
    if (data) h['content-length'] = String(data.length);
    const req = http.request({ hostname: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function listenServer(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function waitHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpReq(port, 'GET', '/healthz');
      if (r.status === 200) return;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('timeout waiting for port ' + port);
}

async function startCustomEdge(envExtra, t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v089-'));
  const port = 19200 + Math.floor(Math.random() * 600);
  const secret = 'v089-test-secret-0123456789abcdef';
  const env = Object.assign({}, process.env, {
    RBI_PORT: String(port),
    RBI_STATE: stateDir,
    RBI_COLLECT_SECRET: secret,
    RBI_ENGINE: 'local',
    RBI_SHAPES: '0',
    RBI_QUIET_MS: '180',
  }, envExtra);
  const child = spawn(process.execPath, [path.join(ROOT, 'edge', 'edge.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  t.after(async () => {
    try { child.kill('SIGTERM'); } catch (e) {}
    await new Promise((r) => {
      let done = false;
      const fin = () => { if (!done) { done = true; r(); } };
      child.once('exit', fin);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} fin(); }, 1500);
    });
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });
  await waitHealth(port);
  return { port, secret, stateDir, logs: () => logs };
}

test('real Chromium: universal CDP drag & wheel zoom move graph canvas accurately and persist in kept page', { timeout: 120000 }, async (t) => {
  let dragEvents = 0;
  let wheelEvents = 0;
  const origin = http.createServer((req, res) => {
    if (req.url === '/graph' || req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body style="margin:0">
        <div id="status">x=0,y=0,zoom=100,moves=0</div>
        <div id="canvas" class="react-flow__viewport" style="width:900px;height:600px;border:1px solid #999;cursor:grab;user-select:none;position:relative">
          <svg width="900" height="600"><g id="vp" transform="translate(0,0) scale(1)"><rect x="100" y="100" width="120" height="60" fill="#4a90d9"/></g></svg>
        </div>
        <script>
          let dragging = false, sx = 0, sy = 0, tx = 0, ty = 0, zoom = 100, moves = 0;
          const el = document.getElementById('canvas');
          const vp = document.getElementById('vp');
          const st = document.getElementById('status');
          function render() {
            vp.setAttribute('transform', 'translate(' + tx + ',' + ty + ') scale(' + (zoom / 100) + ')');
            st.textContent = 'x=' + tx + ',y=' + ty + ',zoom=' + zoom + ',moves=' + moves;
          }
          el.addEventListener('mousedown', (e) => { dragging = true; sx = e.clientX; sy = e.clientY; });
          window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            moves++;
            tx += (e.clientX - sx);
            ty += (e.clientY - sy);
            sx = e.clientX; sy = e.clientY;
            render();
          });
          window.addEventListener('mouseup', () => { dragging = false; });
          el.addEventListener('wheel', (e) => {
            e.preventDefault();
            zoom = Math.max(20, Math.min(300, zoom + (e.deltaY < 0 ? 20 : -20)));
            render();
          }, { passive: false });
        </script>
      </body></html>`);
    }
    res.writeHead(404); res.end('nf');
  });
  const oPort = await listenServer(origin);
  t.after(() => { try { origin.closeAllConnections(); } catch (e) {} origin.close(); });

  const edge = await startCustomEdge({
    RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
    RBI_UX_MODE: 'universal',
    RBI_LEARN: '0',
  }, t);

  // 1. Open graph page
  const p1 = await httpReq(edge.port, 'POST', '/rbi/page', { body: { path: '/graph' } });
  assert.equal(p1.status, 200);
  assert.ok(p1.json.html.includes('x=0,y=0,zoom=100,moves=0'), 'initial state rendered');

  // 2. Long drag (+240px right, +110px down) via /rbi/act
  const p2 = await httpReq(edge.port, 'POST', '/rbi/act', {
    body: {
      base: '/graph',
      actions: [{ kind: 'drag', rx1: 0.25, ry1: 0.35, dx: 240, dy: 110, steps: 14 }],
    },
  });
  assert.equal(p2.status, 200);
  const mDrag = p2.json.html.match(/x=(-?\d+),y=(-?\d+),zoom=(\d+),moves=(\d+)/);
  assert.ok(mDrag, 'status present after drag: ' + p2.json.html.slice(0, 300));
  const dx = Number(mDrag[1]), dy = Number(mDrag[2]), moves = Number(mDrag[4]);
  assert.ok(dx >= 200 && dx <= 280, 'expected x~240, got ' + dx);
  assert.ok(dy >= 80 && dy <= 140, 'expected y~110, got ' + dy);
  assert.ok(moves >= 8, 'long drag must emit multi-step mousemove events, got ' + moves);

  // 3. Wheel zoom via /rbi/act
  const p3 = await httpReq(edge.port, 'POST', '/rbi/act', {
    body: {
      base: '/graph',
      actions: [{ kind: 'wheel', rx: 0.35, ry: 0.4, dx: 0, dy: -120 }],
    },
  });
  assert.equal(p3.status, 200);
  const mWheel = p3.json.html.match(/zoom=(\d+)/);
  assert.ok(mWheel && Number(mWheel[1]) === 120, 'expected zoom=120 after wheel up, got ' + (mWheel && mWheel[1]));
});

test('real Chromium: zero-config universal mode auto-learns GET APIs (no false 403), promotes login cookie, allows user writes, flags sensitive keys & self-heals', { timeout: 120000 }, async (t) => {
  const SECRET_CK = 'BIZ_SESS_ZERO_CONF_777';
  let writeHits = 0;
  let timelineVersion = 1;
  const origin = http.createServer((req, res) => {
    const ck = String(req.headers.cookie || '');
    const authed = ck.includes('biz_sid=' + SECRET_CK);
    if (req.method === 'GET' && req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body>
        <form id="lf"><input id="u" name="u" value=""><input id="p" type="password" name="p" value=""><button id="go" type="submit">Login</button></form>
        <div id="msg">anon</div>
        <script>
          document.getElementById('lf').addEventListener('submit', async (e) => {
            e.preventDefault();
            const r = await fetch('/api/auth', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ u: u.value, p: p.value }) });
            if (r.ok) { document.getElementById('msg').textContent = 'LOGGED_IN'; }
          });
        </script>
      </body></html>`);
    }
    if (req.method === 'POST' && req.url === '/api/auth') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'biz_sid=' + SECRET_CK + '; Path=/; HttpOnly' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'GET' && req.url === '/projects/p1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body>
        <div id="tl">loading</div>
        <button id="saveBtn">Save</button>
        <div id="saved">no</div>
        <script>
          fetch('/api/projects/p1/timeline').then(r => r.status === 200 ? r.json() : { err: r.status }).then(j => {
            document.getElementById('tl').textContent = j.err ? ('ERR_' + j.err) : ('TIMELINE:' + j.items.join(','));
          });
          document.getElementById('saveBtn').addEventListener('click', async () => {
            const r = await fetch('/api/projects/p1/note', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ note: 'hi' }) });
            document.getElementById('saved').textContent = r.ok ? 'SAVED_OK' : ('SAVE_ERR_' + r.status);
          });
        </script>
      </body></html>`);
    }
    if (req.method === 'GET' && req.url === '/api/projects/p1/timeline') {
      if (!authed) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"err":"unauth"}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(timelineVersion === 1 ? { items: ['step1', 'step2'] } : { items: ['step1'], extraField: true }));
    }
    if (req.method === 'POST' && req.url === '/api/projects/p1/note') {
      if (!authed) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"err":"unauth"}'); }
      writeHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ saved: true }));
    }
    if (req.method === 'GET' && req.url === '/secrets') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body><div id="k">...</div><script>
        fetch('/api/keys').then(r => r.json()).then(j => { document.getElementById('k').textContent = 'KEYS_LOADED'; });
      </script></body></html>`);
    }
    if (req.method === 'GET' && req.url === '/api/keys') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ api_key: 'sk-live-secret-never-share' }));
    }
    res.writeHead(404); res.end('nf');
  });
  const oPort = await listenServer(origin);
  t.after(() => { try { origin.closeAllConnections(); } catch (e) {} origin.close(); });

  const edge = await startCustomEdge({
    RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
    RBI_UX_MODE: 'universal',
    RBI_LEARN: '0',
  }, t);

  // 1. Open login page in BARE mode -> verify rbi-bare-login meta is emitted
  const loginDoc = await httpReq(edge.port, 'GET', '/login');
  assert.equal(loginDoc.status, 200);
  assert.ok(loginDoc.text.includes('rbi-bare-login'), 'BARE universal mode must allow form login passthrough');

  // Extract data-xy-id of submit button
  const btnMatch = loginDoc.text.match(/id="go"[^>]*data-xy-id="(\d+)"|data-xy-id="(\d+)"[^>]*id="go"/);
  assert.ok(btnMatch, 'login button data-xy-id present');
  const btnId = Number(btnMatch[1] || btnMatch[2]);

  // 2. Submit login via /rbi/act (zero site.js!) -> origin Set-Cookie captured, visitor gets ONLY rbi_sid
  const loginAct = await httpReq(edge.port, 'POST', '/rbi/act', {
    body: { base: '/login', actions: [{ kind: 'click', id: btnId }] },
  });
  assert.equal(loginAct.status, 200);
  assert.ok(loginAct.json.html.includes('LOGGED_IN'), 'login form succeeded in Chromium');
  const setCookies = [].concat(loginAct.headers['set-cookie'] || []);
  assert.ok(setCookies.some((c) => c.startsWith('rbi_sid=')), 'visitor receives rbi_sid');
  assert.ok(!setCookies.some((c) => c.includes(SECRET_CK)), 'origin cookie MUST NEVER leak to visitor');
  const rbiCookie = setCookies.find((c) => c.startsWith('rbi_sid=')).split(';')[0];

  // 3. Visit unlearned /projects/p1 -> S2.2 AUTOLEARN admits page + GET /api/projects/*/timeline (NO 403!)
  const proj = await httpReq(edge.port, 'POST', '/rbi/page', { cookie: rbiCookie, headers: { cookie: rbiCookie }, body: { path: '/projects/p1' } });
  assert.equal(proj.status, 200);
  assert.ok(proj.json.html.includes('TIMELINE:step1,step2'), 'timeline GET must auto-learn and succeed without 403: ' + proj.json.html);

  // 4. Dangerous path /logout stays blocked (404) even with AUTOLEARN=1
  const bad = await httpReq(edge.port, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/logout' } });
  assert.equal(bad.status, 404, 'dangerous path /logout must NEVER auto-learn');

  // 5. User-triggered write (Save button) succeeds via RBI_USER_WRITES=1, and POST is NEVER added to static manifest
  const saveBtnMatch = proj.json.html.match(/id="saveBtn"[^>]*data-xy-id="(\d+)"|data-xy-id="(\d+)"[^>]*id="saveBtn"/);
  assert.ok(saveBtnMatch, 'save button present');
  const saveRes = await httpReq(edge.port, 'POST', '/rbi/act', {
    headers: { cookie: rbiCookie },
    body: { base: '/projects/p1', actions: [{ kind: 'click', id: Number(saveBtnMatch[1] || saveBtnMatch[2]) }] },
  });
  assert.equal(saveRes.status, 200);
  assert.ok(saveRes.json.html.includes('SAVED_OK'), 'user-triggered write succeeded');
  assert.equal(writeHits, 1);

  // 6. Sensitive JSON key (api_key) automatically marks /secrets as per-person
  const secPage = await httpReq(edge.port, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/secrets' } });
  assert.equal(secPage.status, 200);
  const st = (await httpReq(edge.port, 'GET', '/rbi/admin/state', { headers: { 'x-admin-secret': edge.secret } })).json;
  assert.ok(st.manifest.perPerson['/secrets'], 'page returning api_key JSON must be auto-marked per-person');
  assert.equal(st.manifest.perPerson['/secrets'].reason, 'sensitive-key');
  const postRules = Object.keys(st.manifest.rules).filter((k) => k.startsWith('POST '));
  assert.equal(postRules.length, 0, 'writes must NEVER enter static auto-learned manifest rules');

  // 7. S2.3 Schema drift + /rbi/admin/observe
  const obs1 = await httpReq(edge.port, 'POST', '/rbi/admin/observe', {
    headers: { 'x-admin-secret': edge.secret },
    body: { method: 'GET', path: '/api/projects/p1/timeline', page: '/projects/p1', status: 200, schemaHash: 'v2_drifted_hash' },
  });
  assert.equal(obs1.status, 200);
  assert.equal(obs1.json.drifted, true, 'schemaHash drift must be detected');
  assert.equal(obs1.json.heal.state, 'healing');
  assert.ok(obs1.json.heal.stalePages.includes('/projects/p1'));
});

test('real Chromium: multi-hop SSO redirect chain (App -> IdP -> Callback -> Portal) isolates cookies per origin and leaks 0 origin cookies', { timeout: 120000 }, async (t) => {
  const IDP_COOKIE = 'IDP_SECRET_COOKIE_111';
  const APP_COOKIE = 'APP_SSO_SESSION_222';
  let idpCookieLeakedToApp = false;
  let appPort = 0, idpPort = 0;

  const idp = http.createServer((req, res) => {
    if (req.url.startsWith('/sso/auth')) {
      res.writeHead(302, {
        'set-cookie': 'idp_sess=' + IDP_COOKIE + '; Path=/; HttpOnly',
        location: 'http://127.0.0.1:' + appPort + '/sso/callback?ticket=TICKET_OK',
      });
      return res.end();
    }
    res.writeHead(404); res.end('idp nf');
  });

  const app = http.createServer((req, res) => {
    const ck = String(req.headers.cookie || '');
    if (ck.includes(IDP_COOKIE)) idpCookieLeakedToApp = true;
    if (req.method === 'POST' && req.url === '/login') {
      res.writeHead(302, { location: 'http://127.0.0.1:' + idpPort + '/sso/auth?client=app1' });
      return res.end();
    }
    if (req.url.startsWith('/sso/callback?ticket=TICKET_OK')) {
      res.writeHead(302, {
        'set-cookie': 'app_sess=' + APP_COOKIE + '; Path=/; HttpOnly',
        location: '/portal',
      });
      return res.end();
    }
    if (req.url === '/api/me') {
      if (!ck.includes('app_sess=' + APP_COOKIE)) { res.writeHead(401); return res.end('unauth'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ who: 'SSO_USER_ALICE' }));
    }
    if (req.url === '/portal') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body><div id="who">loading</div><script>
        fetch('/api/me').then(r => r.json()).then(j => { document.getElementById('who').textContent = j.who; });
      </script></body></html>`);
    }
    res.writeHead(404); res.end('app nf');
  });

  appPort = await listenServer(app);
  idpPort = await listenServer(idp);
  t.after(() => { try { app.closeAllConnections(); idp.closeAllConnections(); } catch (e) {} app.close(); idp.close(); });

  const edge = await startCustomEdge({
    RBI_ORIGIN: 'http://127.0.0.1:' + appPort,
    RBI_ZEROCONF: '1',
    RBI_PROXY_LOGIN: '1',
    RBI_AUTOLEARN: '1',
    RBI_SSO_ORIGINS: 'http://127.0.0.1:' + idpPort,
  }, t);

  const loginRes = await httpReq(edge.port, 'POST', '/rbi/proxy-login', {
    body: { path: '/login', method: 'POST', body: { user: 'alice' } },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.ok, true);
  assert.equal(loginRes.json.to, '/portal');
  assert.equal(loginRes.json.hops, 3, 'App -> IdP -> Callback (3 hops)');
  assert.equal(idpCookieLeakedToApp, false, 'IdP cookie MUST NEVER be sent to App origin');
  const setCookies = [].concat(loginRes.headers['set-cookie'] || []);
  assert.ok(setCookies.some((c) => c.startsWith('rbi_sid=')), 'visitor receives rbi_sid');
  assert.ok(!setCookies.some((c) => c.includes(IDP_COOKIE) || c.includes(APP_COOKIE)), '0 IdP/App cookies leaked to visitor');

  const rbiCookie = setCookies.find((c) => c.startsWith('rbi_sid=')).split(';')[0];
  const portal = await httpReq(edge.port, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/portal' } });
  assert.equal(portal.status, 200);
  assert.ok(portal.json.html.includes('SSO_USER_ALICE'), 'real Chromium renders authenticated SSO portal');
});
