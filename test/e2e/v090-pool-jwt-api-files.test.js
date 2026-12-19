'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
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

function killChild(child) {
  return new Promise((r) => {
    let done = false;
    const fin = () => { if (!done) { done = true; r(); } };
    try { child.kill('SIGTERM'); } catch (e) { return fin(); }
    child.once('exit', fin);
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} fin(); }, 1500);
  });
}

test('real Chromium: pure localStorage JWT SPA (0 cookies, 0 site.js) + cross-subdomain RBI_API_ORIGINS + controlled file download & upload', { timeout: 120000 }, async (t) => {
  const REAL_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYWxpY2UiLCJyb2xlIjoiYWRtaW4ifQ.real_sig_secret_999';
  let apiAuthSeen = '';
  let apiCookieSeen = '';
  let uploadedContent = '';

  const apiSrv = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.url === '/v1/profile') {
      apiAuthSeen = String(req.headers.authorization || '');
      apiCookieSeen = String(req.headers.cookie || '');
      if (apiAuthSeen !== 'Bearer ' + REAL_JWT) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ err: 'bad jwt' }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ name: 'CROSS_DOMAIN_JWT_OK' }));
    }
    res.writeHead(404); res.end('api nf');
  });
  const apiPort = await listenServer(apiSrv);
  t.after(() => { try { apiSrv.closeAllConnections(); } catch (e) {} apiSrv.close(); });

  const appSrv = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body>
        <form id="f"><input id="u"><input id="p" type="password"><button id="btn" type="submit">Go</button></form>
        <div id="st">anon</div>
        <script>
          f.addEventListener('submit', async (e) => {
            e.preventDefault();
            const r = await fetch('/auth/jwt', { method: 'POST', headers: {'content-type':'application/json'}, body: '{}' });
            const j = await r.json();
            localStorage.setItem('custom_spa_jwt_slot', j.jwt);
            st.textContent = 'JWT_STORED';
          });
        </script>
      </body></html>`);
    }
    if (req.method === 'POST' && req.url === '/auth/jwt') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jwt: REAL_JWT }));
    }
    if (req.method === 'GET' && req.url === '/home') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body>
        <div id="prof">loading</div>
        <div id="upstat">none</div>
        <input id="fileIn" type="file">
        <script>
          const tok = localStorage.getItem('custom_spa_jwt_slot') || '';
          fetch('http://127.0.0.1:${apiPort}/v1/profile', { headers: { authorization: 'Bearer ' + tok } })
            .then(r => r.json()).then(j => { prof.textContent = j.name || 'FAIL'; });
          fileIn.addEventListener('change', async () => {
            const f = fileIn.files[0];
            if (!f) return;
            const txt = await f.text();
            const r = await fetch('/api/upload-echo', { method: 'POST', headers: {'content-type':'text/plain'}, body: f.name + '|' + txt });
            upstat.textContent = await r.text();
          });
        </script>
      </body></html>`);
    }
    if (req.method === 'POST' && req.url === '/api/upload-echo') {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        uploadedContent = b;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('UPLOADED:' + b);
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/export/report.csv') {
      if (String(req.headers.authorization || '') !== 'Bearer ' + REAL_JWT) {
        res.writeHead(401); return res.end('unauth');
      }
      res.writeHead(200, { 'content-type': 'text/csv', 'set-cookie': 'leak_me=NO; Path=/' });
      return res.end('id,score\n1,99\n');
    }
    res.writeHead(404); res.end('app nf');
  });
  const appPort = await listenServer(appSrv);
  t.after(() => { try { appSrv.closeAllConnections(); } catch (e) {} appSrv.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v090-'));
  const edgePort = 19410 + Math.floor(Math.random() * 200);
  const sec = 'v090-test-secret-0123456789abcdef';
  const child = spawn(process.execPath, [path.join(ROOT, 'edge', 'edge.js')], {
    env: Object.assign({}, process.env, {
      RBI_PORT: String(edgePort),
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + appPort,
      RBI_API_ORIGINS: 'http://127.0.0.1:' + apiPort,
      RBI_UX_MODE: 'universal',
      RBI_ENGINE: 'local',
      RBI_SHAPES: '0',
      RBI_EARLY_FRAME: '0',
      RBI_QUIET_MS: '180',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await killChild(child);
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });
  await waitHealth(edgePort);

  // 1. Login via form on pure localStorage JWT SPA (0 cookies, 0 site.js!)
  const loginDoc = await httpReq(edgePort, 'GET', '/login');
  const btnM = loginDoc.text.match(/id="btn"[^>]*data-xy-id="(\d+)"|data-xy-id="(\d+)"[^>]*id="btn"/);
  assert.ok(btnM, 'login button present');
  const loginAct = await httpReq(edgePort, 'POST', '/rbi/act', {
    body: { base: '/login', actions: [{ kind: 'click', id: Number(btnM[1] || btnM[2]) }] },
  });
  assert.equal(loginAct.status, 200);
  assert.ok(loginAct.json.html.includes('JWT_STORED'), 'SPA stored JWT into localStorage');
  assert.ok(!loginAct.text.includes(REAL_JWT), 'real JWT MUST NEVER appear in visitor response');
  const setCookies = [].concat(loginAct.headers['set-cookie'] || []);
  const rbiCookie = (setCookies.find((c) => c.startsWith('rbi_sid=')) || '').split(';')[0];
  assert.ok(rbiCookie.startsWith('rbi_sid='), 'edge promoted pure localStorage JWT login to rbi_sid');

  // 2. Open /home -> SPA reads fake stand-in JWT from localStorage, calls cross-subdomain apiPort -> edge swaps back real JWT!
  const home = await httpReq(edgePort, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/home' } });
  assert.equal(home.status, 200);
  assert.ok(home.json.html.includes('CROSS_DOMAIN_JWT_OK'), 'cross-subdomain API with real JWT succeeded: ' + home.json.html);
  assert.equal(apiAuthSeen, 'Bearer ' + REAL_JWT, 'API origin received real JWT');
  assert.equal(apiCookieSeen, '', 'origin cookies NEVER sent to cross-subdomain API');
  assert.ok(!home.text.includes(REAL_JWT), 'real JWT never leaked in /home response');

  // 3. Controlled File Download (/rbi/download) -> attachment + sandbox + 0 Set-Cookie leak
  const dl = await httpReq(edgePort, 'GET', '/rbi/download?path=' + encodeURIComponent('/export/report.csv'), { headers: { cookie: rbiCookie } });
  assert.equal(dl.status, 200);
  assert.ok(dl.text.includes('id,score\n1,99'), 'CSV downloaded');
  assert.ok(String(dl.headers['content-disposition'] || '').includes('attachment'), 'forced attachment');
  assert.equal(dl.headers['content-security-policy'], 'sandbox');
  assert.equal(dl.headers['set-cookie'], undefined, 'download never leaks upstream Set-Cookie');

  // 4. Controlled File Upload (/rbi/upload + kind: upload)
  const upReg = await httpReq(edgePort, 'POST', '/rbi/upload', {
    headers: { cookie: rbiCookie },
    body: { name: 'hello.txt', mime: 'text/plain', b64: Buffer.from('ARCHE_UPLOAD_CONTENT_OK').toString('base64') },
  });
  assert.equal(upReg.status, 200);
  assert.ok(upReg.json.uploadId, 'received single-use uploadId');
  const finM = home.json.html.match(/id="fileIn"[^>]*data-xy-id="(\d+)"|data-xy-id="(\d+)"[^>]*id="fileIn"/);
  assert.ok(finM, 'file input id present');
  const upAct = await httpReq(edgePort, 'POST', '/rbi/act', {
    headers: { cookie: rbiCookie },
    body: { base: '/home', actions: [{ kind: 'upload', id: Number(finM[1] || finM[2]), uploadId: upReg.json.uploadId }] },
  });
  assert.equal(upAct.status, 200);
  assert.ok(upAct.json.html.includes('UPLOADED:hello.txt|ARCHE_UPLOAD_CONTENT_OK'), 'file uploaded cleanly: ' + upAct.json.html);
  assert.equal(uploadedContent, 'hello.txt|ARCHE_UPLOAD_CONTENT_OK');
});

test('real Chromium: multi-collector pool (RBI_COLLECT_URLS) + LIMIT backoff retry achieves 20/20 HTTP 200 (0x 503) even with tight 4-page collectors', { timeout: 120000 }, async (t) => {
  const origin = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/login') {
      res.writeHead(302, { 'set-cookie': 's=1; Path=/; HttpOnly', location: '/p' });
      return res.end();
    }
    if (req.url === '/p') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><div id="v">0</div><button id="b" onclick="v.textContent=Number(v.textContent)+1">Go</button></body></html>');
    }
    res.writeHead(404); res.end('nf');
  });
  const oPort = await listenServer(origin);
  t.after(() => { try { origin.closeAllConnections(); } catch (e) {} origin.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-pool-'));
  const sec = 'v090-pool-secret-0123456789abcdef';
  const edgePort = 19710, col1Port = 19711, col2Port = 19712;

  const startCol = (p) => spawn(process.execPath, [path.join(ROOT, 'service', 'collector.js')], {
    env: Object.assign({}, process.env, {
      RBI_COLLECT_PORT: String(p),
      RBI_COLLECT_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
      RBI_EDGE_URL: 'http://127.0.0.1:' + edgePort,
      RBI_MAX_PAGES: '4', // deliberately tight (4 + 4 = 8 total < 20 burst!) to prove LIMIT backoff + pooling!
      RBI_UX_MODE: 'fast',
    }),
    stdio: 'ignore',
  });
  const c1 = startCol(col1Port);
  const c2 = startCol(col2Port);
  const edge = spawn(process.execPath, [path.join(ROOT, 'edge', 'edge.js')], {
    env: Object.assign({}, process.env, {
      RBI_PORT: String(edgePort),
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_COLLECT_URLS: `ws://127.0.0.1:${col1Port}/ws,ws://127.0.0.1:${col2Port}/ws`,
      RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
      RBI_UX_MODE: 'universal',
      RBI_MAX_PAR: '12', // higher than collector capacity (8) to force LIMIT retry!
      RBI_SHAPES: '0',
      RBI_EARLY_FRAME: '0',
      RBI_QUIET_MS: '100',
    }),
    stdio: 'ignore',
  });
  t.after(async () => {
    await Promise.all([killChild(edge), killChild(c1), killChild(c2)]);
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });
  await Promise.all([waitHealth(col1Port), waitHealth(col2Port), waitHealth(edgePort)]);

  const cookies = [];
  for (let i = 0; i < 20; i++) {
    const lr = await httpReq(edgePort, 'POST', '/rbi/proxy-login', { body: { path: '/login', method: 'POST', body: { u: 'u' + i } } });
    const ck = [].concat(lr.headers['set-cookie'] || []).find((c) => c.startsWith('rbi_sid='));
    assert.ok(ck, 'session created');
    cookies.push(ck.split(';')[0]);
  }

  // 20 simultaneous distinct visitors hitting /rbi/page against two 4-page collectors -> MUST be 20/20 HTTP 200 (0x 503!)
  const results = await Promise.all(cookies.map((ck) =>
    httpReq(edgePort, 'POST', '/rbi/page', { headers: { cookie: ck }, body: { path: '/p' } })
  ));
  const okCount = results.filter((r) => r.status === 200 && r.text.includes('Go')).length;
  const err503 = results.filter((r) => r.status === 503).length;
  assert.equal(err503, 0, 'LIMIT backoff + multi-collector pool MUST eliminate 503 errors');
  assert.equal(okCount, 20, 'all 20 concurrent interactive pages must succeed');
});
