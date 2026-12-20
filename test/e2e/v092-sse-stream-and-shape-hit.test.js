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

test('real visitor Chromium: AI streaming response delivers progressive incremental updates via /rbi/stream SSE with 0 origin JS', { timeout: 120000 }, async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/chat' || req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body>
        <button id="askBtn">Ask AI</button>
        <div id="answer">idle</div>
        <script>
          document.getElementById('askBtn').addEventListener('click', () => {
            const ans = document.getElementById('answer');
            const chunks = ['CHUNK_1 ', 'CHUNK_2 ', 'CHUNK_3 ', 'CHUNK_4 ', 'CHUNK_FINAL'];
            ans.textContent = 'START: ';
            let i = 0;
            const iv = setInterval(() => {
              ans.textContent += chunks[i++];
              if (i >= chunks.length) clearInterval(iv);
            }, 350);
          });
        </script>
      </body></html>`);
    }
    res.writeHead(404); res.end('nf');
  });
  const oPort = await listenServer(srv);
  t.after(() => { try { srv.closeAllConnections(); } catch (e) {} srv.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v092-sse-'));
  const sec = 'v092-sse-secret-0123456789abcdef';
  const clusterPort = 19780;
  const cluster = createCluster({
    port: clusterPort,
    basePort: 19790,
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '1',
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
      RBI_UX_MODE: 'universal',
      RBI_ENGINE: 'local',
      RBI_SHAPES: '0',
      RBI_EARLY_FRAME: '1',
      RBI_MORE_FRAMES: '16',
      RBI_STREAM_SSE: '1',
      RBI_EARLY_HOLD_MS: '40',
      RBI_QUIET_MS: '500',
    }),
  });
  await cluster.start();
  t.after(async () => {
    await cluster.stop();
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });

  const visitor = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  t.after(() => visitor.close());
  const page = await visitor.newPage();
  let sseHits = 0;
  page.on('response', (r) => { if (r.url().includes('/rbi/stream')) sseHits++; });

  await page.goto(`http://127.0.0.1:${clusterPort}/chat`, { waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 400));

  // Observe progressive text snapshots in visitor DOM while streaming
  const seenStates = new Set();
  await page.click('#askBtn');
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const txt = await page.$eval('#answer', (e) => e.textContent).catch(() => '');
    if (txt && txt !== 'idle') seenStates.add(txt);
    if (txt.includes('CHUNK_FINAL')) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  const finalTxt = await page.$eval('#answer', (e) => e.textContent);
  assert.ok(finalTxt.includes('CHUNK_FINAL'), 'final streamed AI answer reached visitor: ' + finalTxt);
  assert.ok(sseHits >= 1, 'visitor browser must use /rbi/stream SSE endpoint, got sseHits=' + sseHits);
  assert.ok(seenStates.size >= 2, 'visitor must receive >=2 progressive streaming states (not blocked until end), got: ' + JSON.stringify([...seenStates]));
});

test('real Chromium: detail page /items/* builds shared template using sibling URLs learned from list page /items (no more no-second rejection)', { timeout: 120000 }, async (t) => {
  const ITEMS = {
    item_101: { id: 'item_101', name: 'Alpha Report', owner: 'Alice', score: 91 },
    item_102: { id: 'item_102', name: 'Beta Audit', owner: 'Bob', score: 74 },
    item_103: { id: 'item_103', name: 'Gamma Scan', owner: 'Carol', score: 88 },
  };
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/login') {
      res.writeHead(302, { 'set-cookie': 'sid=AUTH_OK; Path=/; HttpOnly', location: '/items' });
      return res.end();
    }
    if (req.url === '/items') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body><h1>Items</h1>
        <ul>
          <li><a href="/items/item_101">Alpha</a></li>
          <li><a href="/items/item_102">Beta</a></li>
          <li><a href="/items/item_103">Gamma</a></li>
        </ul>
      </body></html>`);
    }
    if (req.url.startsWith('/items/item_')) {
      const id = req.url.split('/').pop();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      // Note: detail page has NO links to other items! Previously this ALWAYS failed with reason=no-second!
      return res.end(`<!doctype html><html><body>
        <h1>Detail</h1>
        <h2 id="nm">...</h2><p id="ow">...</p><span id="sc">...</span>
        <script>
          fetch('/api/items/${id}').then(r => r.json()).then(j => {
            nm.textContent = j.name; ow.textContent = j.owner; sc.textContent = String(j.score);
          });
        </script>
      </body></html>`);
    }
    if (req.url.startsWith('/api/items/item_')) {
      const id = req.url.split('/').pop();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(ITEMS[id] || ITEMS.item_101));
    }
    res.writeHead(404); res.end('nf');
  });
  const oPort = await listenServer(srv);
  t.after(() => { try { srv.closeAllConnections(); } catch (e) {} srv.close(); });

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-v092-shape-'));
  const sec = 'v092-shape-secret-0123456789abcdef';
  const clusterPort = 19760;
  const cluster = createCluster({
    port: clusterPort,
    basePort: 19770,
    quiet: true,
    env: Object.assign({}, process.env, {
      RBI_REPLICAS: '1',
      RBI_STATE: stateDir,
      RBI_COLLECT_SECRET: sec,
      RBI_ORIGIN: 'http://127.0.0.1:' + oPort,
      RBI_UX_MODE: 'universal',
      RBI_ENGINE: 'local',
      RBI_SHAPES: '1',
      RBI_EARLY_FRAME: '0',
      RBI_QUIET_MS: '150',
    }),
  });
  await cluster.start();
  t.after(async () => {
    await cluster.stop();
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch (e) {}
  });

  const loginRes = await httpReq(clusterPort, 'POST', '/rbi/proxy-login', { body: { path: '/login', method: 'POST', body: {} } });
  const rbiCookie = [].concat(loginRes.headers['set-cookie'] || []).find((c) => c.startsWith('rbi_sid=')).split(';')[0];

  // 1. Visit list page /items so S.knownUrls learns /items/item_101, item_102, item_103
  const listRes = await httpReq(clusterPort, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/items' } });
  assert.equal(listRes.status, 200);

  // 2. Visit detail page /items/item_101 -> triggers background shape build using sibling /items/item_102!
  const d1 = await httpReq(clusterPort, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/items/item_101' } });
  assert.equal(d1.status, 200);
  assert.ok(d1.json.html.includes('Alpha Report'), 'first detail visit renders via Chromium');

  // 3. Wait up to 12s for background shape to build for /items/*
  let built = false;
  let lastSt = null;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    lastSt = (await httpReq(clusterPort, 'GET', '/rbi/admin/state', { headers: { 'x-admin-secret': sec } })).json;
    const pages = (lastSt.shapes && lastSt.shapes.pages) || [];
    if (pages.some((p) => p.page === '/items/*' && !p.failed)) { built = true; break; }
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(built, true, 'detail page /items/* MUST build a shared shape (no no-second!): ' + JSON.stringify(lastSt && lastSt.shapes));
  assert.equal((lastSt.shapes.reasons && lastSt.shapes.reasons['no-second']) || 0, 0, '0 no-second rejections');
  assert.ok(lastSt.shapes.knownSiblings >= 2, 'knownSiblings tracked');

  // 4. Visit a brand-new detail page /items/item_103 -> served by 0-Chromium template fill!
  const d3 = await httpReq(clusterPort, 'POST', '/rbi/page', { headers: { cookie: rbiCookie }, body: { path: '/items/item_103' } });
  assert.equal(d3.status, 200);
  assert.ok(d3.json.html.includes('Gamma Scan') && d3.json.html.includes('Carol'), 'template filled /items/item_103 accurately');
  const stAfter = (await httpReq(clusterPort, 'GET', '/rbi/admin/state', { headers: { 'x-admin-secret': sec } })).json;
  assert.ok(stAfter.shapes.fill >= 1, 'template fill hit >= 1 (0 Chromium!)');
});
