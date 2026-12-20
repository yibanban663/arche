'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');
const { createCluster } = require('../../edge/cluster');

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

test('real visitor Chromium walkthrough: human mouse drag & wheel on SVG React-Flow graph, embedded same-origin iframe, native confirm(), and dynamic hot-reload multi-site API', { timeout: 120000 }, async (t) => {
  // Primary site: SVG graph + same-origin iframe report + native confirm() delete button
  const primarySrv = http.createServer((req, res) => {
    if (req.url === '/embed-report') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><head><style>.kpi{color:rgb(16, 128, 64);font-weight:bold}</style></head><body><div class="kpi">EMBEDDED_IFRAME_KPI_9981</div><script>window.__evil=1;</script></body></html>');
    }
    if (req.url === '/' || req.url === '/app') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body style="margin:0;font-family:sans-serif">
        <div id="hud">x=0,y=0,zoom=100,del=no</div>
        <button id="delBtn">Delete Item</button>
        <div id="graphWrap" style="width:760px;height:360px;border:1px solid #ccc;overflow:hidden;position:relative">
          <svg id="svgGraph" class="react-flow__edges" width="760" height="360" style="display:block;cursor:grab">
            <g id="vp" class="react-flow__viewport" transform="translate(0,0) scale(1)">
              <rect x="60" y="60" width="140" height="60" fill="#2b6cb0"/>
              <text x="80" y="95" fill="#fff">Node-A</text>
            </g>
          </svg>
        </div>
        <iframe id="repFrame" src="/embed-report" style="width:760px;height:120px;border:1px solid #ddd"></iframe>
        <script>
          let drag = false, sx = 0, sy = 0, tx = 0, ty = 0, zoom = 100, del = 'no';
          const svg = document.getElementById('svgGraph');
          const vp = document.getElementById('vp');
          const hud = document.getElementById('hud');
          function upd() {
            vp.setAttribute('transform', 'translate(' + tx + ',' + ty + ') scale(' + (zoom / 100) + ')');
            hud.textContent = 'x=' + tx + ',y=' + ty + ',zoom=' + zoom + ',del=' + del;
          }
          svg.addEventListener('mousedown', (e) => { drag = true; sx = e.clientX; sy = e.clientY; });
          window.addEventListener('mousemove', (e) => { if (!drag) return; tx += (e.clientX - sx); ty += (e.clientY - sy); sx = e.clientX; sy = e.clientY; upd(); });
          window.addEventListener('mouseup', () => { drag = false; });
          svg.addEventListener('wheel', (e) => { e.preventDefault(); zoom += (e.deltaY < 0 ? 25 : -25); upd(); }, { passive: false });
          document.getElementById('delBtn').addEventListener('click', () => { if (window.confirm('Really delete?')) { del = 'yes'; upd(); } });
        </script>
      </body></html>`);
    }
    res.writeHead(404); res.end('nf');
  });
  const p1Port = await listenServer(primarySrv);
  t.after(() => { try { primarySrv.closeAllConnections(); } catch (e) {} primarySrv.close(); });

  // Second site to be hot-added WITHOUT cluster restart!
  const hotSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>HOT_RELOADED_BIZ_SITE_OK</h1></body></html>');
  });
  const p2Port = await listenServer(hotSrv);
  t.after(() => { try { hotSrv.closeAllConnections(); } catch (e) {} hotSrv.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v091-'));
  const sec = 'v091-admin-secret-0123456789abcdef';
  const clusterPort = 19860 + Math.floor(Math.random() * 100);
  const cluster = createCluster({
    port: clusterPort,
    basePort: clusterPort + 10,
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '1',
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_ADMIN_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + p1Port,
      RBI_UX_MODE: 'universal',
      RBI_ENGINE: 'local',
      RBI_SHAPES: '0',
      RBI_EARLY_FRAME: '0',
      RBI_QUIET_MS: '180',
      RBI_DIALOG_ACCEPT: '1',
      RBI_LOCAL_VIEWPORT: '0',
    }),
  });
  await cluster.start();
  t.after(async () => {
    await cluster.stop();
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });

  // Launch an ACTUAL VISITOR Chromium browser and interact like a real human!
  const visitor = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  t.after(() => visitor.close());
  const page = await visitor.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(`http://127.0.0.1:${clusterPort}/app`, { waitUntil: 'networkidle2' });

  // 1. Verify safe same-origin iframe content rendered visibly with 0 <iframe> / 0 srcdoc / 0 origin <script>
  const initCheck = await page.evaluate(() => ({
    hud: document.getElementById('hud') && document.getElementById('hud').textContent,
    iframeText: document.body.innerText.includes('EMBEDDED_IFRAME_KPI_9981'),
    iframeTags: document.querySelectorAll('iframe').length,
    rbiIframeDivs: document.querySelectorAll('[data-rbi-iframe="1"]').length,
    evilRan: !!window.__evil,
    scriptCount: document.querySelectorAll('script').length,
  }));
  assert.equal(initCheck.iframeText, true, 'same-origin embedded iframe content must render visibly');
  assert.equal(initCheck.iframeTags, 0, '0 raw <iframe> tags in visitor DOM');
  assert.equal(initCheck.rbiIframeDivs, 1, 'flattened safe iframe container present');
  assert.equal(initCheck.evilRan, false, '0 origin scripts executed in visitor browser');
  assert.equal(initCheck.scriptCount, 1, 'only rbi.js client script in visitor browser');

  // 2. REAL HUMAN MOUSE DRAG on SVG React-Flow graph (actually drives rbi.js pointerdown -> pointermove -> pointerup!)
  const svgBox = await page.$eval('#svgGraph', (el) => { const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; });
  const startX = svgBox.x + 150, startY = svgBox.y + 120;
  const actDone1 = page.waitForResponse((r) => r.url().includes('/rbi/act') && r.status() === 200, { timeout: 15000 });
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + 180, startY + 75, { steps: 12 });
  await page.mouse.up();
  await actDone1;
  await new Promise((r) => setTimeout(r, 250));
  const afterDrag = await page.$eval('#hud', (e) => e.textContent);
  const mDrag = afterDrag.match(/x=(-?\d+),y=(-?\d+),zoom=(\d+)/);
  assert.ok(mDrag && Number(mDrag[1]) >= 140 && Number(mDrag[2]) >= 50, 'real human mouse drag must move graph: ' + afterDrag);

  // 3. REAL HUMAN WHEEL ZOOM on SVG graph (drives rbi.js wheel listener!)
  const actDone2 = page.waitForResponse((r) => r.url().includes('/rbi/act') && r.status() === 200, { timeout: 15000 });
  await page.mouse.move(svgBox.x + 200, svgBox.y + 150);
  await page.mouse.wheel({ deltaY: -120 });
  await actDone2;
  await new Promise((r) => setTimeout(r, 250));
  const afterWheel = await page.$eval('#hud', (e) => e.textContent);
  assert.ok(afterWheel.includes('zoom=125'), 'real human wheel must zoom graph: ' + afterWheel);

  // 4. REAL HUMAN CLICK on native window.confirm() Delete button (RBI_DIALOG_ACCEPT=1)
  const actDone3 = page.waitForResponse((r) => r.url().includes('/rbi/act') && r.status() === 200, { timeout: 15000 });
  await page.click('#delBtn');
  await actDone3;
  await new Promise((r) => setTimeout(r, 250));
  const afterDel = await page.$eval('#hud', (e) => e.textContent);
  assert.ok(afterDel.includes('del=yes'), 'native confirm() must accept cleanly when RBI_DIALOG_ACCEPT=1: ' + afterDel);
  assert.deepEqual(pageErrors, [], '0 JS errors in visitor browser');

  // 5. Dynamic Multi-Site Hot-Reload API: add second business site WITHOUT restart, verify both sites work, then delete it
  const addRes = await httpReq(clusterPort, 'POST', '/rbi/admin/sites', {
    headers: { 'x-admin-secret': sec },
    body: { id: 'biz2', hosts: ['biz2.corp.local'], origin: 'http://127.0.0.1:' + p2Port, uxMode: 'universal', replicas: 1 },
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.json.ok, true);
  assert.ok(addRes.json.sites.some((s) => s.id === 'biz2' && s.ready === 1), 'hot-added site is ready immediately');

  const hitBiz2 = await httpReq(clusterPort, 'GET', '/', { headers: { host: 'biz2.corp.local' } });
  assert.equal(hitBiz2.status, 200);
  assert.ok(hitBiz2.text.includes('HOT_RELOADED_BIZ_SITE_OK'), 'hot-added site serves isolated content without restart');

  const delSite = await httpReq(clusterPort, 'DELETE', '/rbi/admin/sites/biz2', { headers: { 'x-admin-secret': sec } });
  assert.equal(delSite.status, 200);
  assert.ok(!delSite.json.sites.some((s) => s.id === 'biz2'), 'hot-removed site gone cleanly');
});

test('real Chromium: SAML POST-form auto-submit SSO (App -> 302 IdP -> 200 HTML auto-POST SAMLResponse -> 302 Portal) isolates cookies and leaks 0 origin cookies', { timeout: 120000 }, async (t) => {
  const IDP_CK = 'SAML_IDP_SECRET_555';
  const APP_CK = 'SAML_APP_SESSION_666';
  let idpLeaked = false;
  let appPort = 0, idpPort = 0;

  const idp = http.createServer((req, res) => {
    if (req.url.startsWith('/saml/sso')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'idp_tok=' + IDP_CK + '; Path=/; HttpOnly',
      });
      return res.end(`<!doctype html><html><body onload="document.forms[0].submit()">
        <form method="POST" action="http://127.0.0.1:${appPort}/saml/acs">
          <input type="hidden" name="SAMLResponse" value="BASE64_ASSERTION_OK">
          <input type="hidden" name="RelayState" value="/dashboard">
        </form>
      </body></html>`);
    }
    res.writeHead(404); res.end('idp nf');
  });

  const app = http.createServer((req, res) => {
    const ck = String(req.headers.cookie || '');
    if (ck.includes(IDP_CK)) idpLeaked = true;
    if (req.method === 'POST' && req.url === '/login') {
      res.writeHead(302, { location: 'http://127.0.0.1:' + idpPort + '/saml/sso?app=demo' });
      return res.end();
    }
    if (req.method === 'POST' && req.url === '/saml/acs') {
      let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
        if (!body.includes('SAMLResponse=BASE64_ASSERTION_OK')) { res.writeHead(400); return res.end('bad saml'); }
        res.writeHead(302, { 'set-cookie': 'app_saml=' + APP_CK + '; Path=/; HttpOnly', location: '/dashboard' });
        res.end();
      });
      return;
    }
    if (req.url === '/api/me') {
      if (!ck.includes('app_saml=' + APP_CK)) { res.writeHead(401); return res.end('unauth'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ user: 'SAML_USER_BOB' }));
    }
    if (req.url === '/dashboard') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><body><div id="u">...</div><script>fetch("/api/me").then(r=>r.json()).then(j=>{u.textContent=j.user;});</script></body></html>');
    }
    res.writeHead(404); res.end('app nf');
  });

  appPort = await listenServer(app);
  idpPort = await listenServer(idp);
  t.after(() => { try { app.closeAllConnections(); idp.closeAllConnections(); } catch (e) {} app.close(); idp.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-saml-'));
  const sec = 'v091-saml-secret-0123456789abcdef';
  const clusterPort = 19960;
  const cluster = createCluster({
    port: clusterPort,
    basePort: 19970,
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '1',
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + appPort,
      RBI_SSO_ORIGINS: 'http://127.0.0.1:' + idpPort,
      RBI_UX_MODE: 'universal',
      RBI_ENGINE: 'local',
      RBI_SHAPES: '0',
      RBI_EARLY_FRAME: '0',
      RBI_QUIET_MS: '150',
    }),
  });
  await cluster.start();
  t.after(async () => {
    await cluster.stop();
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });

  const loginRes = await httpReq(clusterPort, 'POST', '/rbi/proxy-login', { body: { path: '/login', method: 'POST', body: { user: 'bob' } } });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.ok, true);
  assert.equal(loginRes.json.to, '/dashboard');
  assert.equal(loginRes.json.hops, 3, 'App -> IdP HTML SAML form -> App ACS');
  assert.equal(idpLeaked, false, 'IdP cookie must never reach App');
  const setCookies = [].concat(loginRes.headers['set-cookie'] || []);
  assert.ok(!setCookies.some((c) => c.includes(IDP_CK) || c.includes(APP_CK)), '0 IdP/App cookies leaked');
  const rbiCookie = setCookies.find((c) => c.startsWith('rbi_sid=')).split(';')[0];

  const dash = await httpReq(clusterPort, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/dashboard' } });
  assert.equal(dash.status, 200);
  assert.ok(dash.json.html.includes('SAML_USER_BOB'), 'authenticated SAML dashboard rendered');
});
