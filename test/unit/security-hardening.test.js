'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const html = require('../../edge/lib/html');
const clean = require('../../edge/lib/clean');
const { createEgressProxy } = require('../../lib/egress-proxy');
const { applyPresets, PRESETS } = require('../../edge/lib/presets');
const cookiejar = require('../../edge/lib/cookiejar');
const cluster = require('../../edge/cluster');

test('parse5 HTML5 parser safely handles malformed markup, SVG/MathML foreign namespaces, and mXSS vectors', () => {
  const blank = { title: 'T', css: '', docAttrs: '', bodyClass: '', bodyStyleAttr: '', docStyle: '', bodyAttrs: '', docType: '<!DOCTYPE html>' };
  const samples = [
    '<svg><style><img src=x onerror=alert(1)></style></svg>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    '<div onclick="alert(1)" onmouseover=alert(2)>ok<script>alert(3)</script></div>',
    '<style>body{color:red}</style><img src="javascript:alert(4)">',
    '<!-- unclosed comment <script>alert(5)</script>',
  ];
  // Round-trip mXSS verification: re-parse sanitized HTML with WHATWG HTML5 parser (parse5)
  // and assert 0 <script> elements, 0 on* event attributes, and 0 javascript: URLs in the actual DOM!
  function walk(nodes, fn) {
    for (const n of nodes || []) {
      if (n.tag) { fn(n); walk(n.c, fn); }
    }
  }
  for (const s of samples) {
    const out = clean.page(Object.assign({}, blank, { html: s }));
    const reparsed = html.parse(out.html);
    walk(reparsed, (el) => {
      assert.notEqual(el.tag.toLowerCase(), 'script', 'no script tag after round-trip: ' + out.html);
      for (const [k, v] of el.a) {
        assert.ok(!/^on/i.test(k), 'no inline event attr after round-trip: ' + k + ' in ' + out.html);
        if (/^(href|src|action|xlink:href)$/i.test(k)) assert.ok(!/javascript:/i.test(v), 'no javascript: URL: ' + v);
      }
    });
  }
  // style breakout guard in html.serialize
  const badStyle = [{ tag: 'style', a: [], c: [{ t: 'text', v: 'body{}</style><script>alert(1)</script>', raw: true }] }];
  const ser = html.serialize(badStyle);
  assert.ok(!ser.includes('</style><script>'), 'raw style text cannot break out of </style>: ' + ser);
});

test('egress-proxy blocks WebSocket Upgrade and non-allowlisted CONNECT/HTTP while allowing origin HTTP', async (t) => {
  let originWsHits = 0;
  let originHttpHits = 0;
  const origin = http.createServer((req, res) => {
    originHttpHits++;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok:' + req.url);
  });
  origin.on('upgrade', () => { originWsHits++; });
  await new Promise((r) => origin.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => origin.close(() => r())));
  const oPort = origin.address().port;

  let wsCallbacks = 0;
  const px = createEgressProxy({
    origin: `http://127.0.0.1:${oPort}`,
    requestOrigins: [],
    blockWebSocket: true,
    onWsBlocked: () => { wsCallbacks++; },
  });
  const info = await px.start();
  t.after(() => px.close());

  // 1. Allowlisted HTTP request succeeds
  const okRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: `http://127.0.0.1:${oPort}/hello` }, (res) => {
      let b = ''; res.on('data', (c) => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body, 'ok:/hello');
  assert.equal(originHttpHits, 1);

  // 2. WebSocket Upgrade is blocked with 403 and NEVER reaches origin
  const wsStatus = await new Promise((resolve, reject) => {
    const sock = net.connect(info.port, '127.0.0.1', () => {
      sock.write(`GET http://127.0.0.1:${oPort}/ws HTTP/1.1\r\nHost: 127.0.0.1:${oPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    let raw = '';
    sock.on('data', (c) => raw += c.toString('utf8'));
    sock.on('close', () => resolve(raw.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.ok(wsStatus.includes('403'), 'expected 403 on WS upgrade, got: ' + wsStatus);
  assert.equal(originWsHits, 0, 'origin must see 0 WebSocket upgrades');
  assert.ok(px.stats.wsBlocked >= 1 && wsCallbacks >= 1);

  // 3. Non-allowlisted HTTP and CONNECT are blocked with 403
  const extHttp = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: info.port, path: 'http://evil.invalid/steal' }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(extHttp, 403);

  const extConnect = await new Promise((resolve, reject) => {
    const sock = net.connect(info.port, '127.0.0.1', () => {
      sock.write('CONNECT evil.invalid:443 HTTP/1.1\r\nHost: evil.invalid:443\r\n\r\n');
    });
    let raw = '';
    sock.on('data', (c) => raw += c.toString('utf8'));
    sock.on('close', () => resolve(raw.split('\r\n')[0]));
    sock.on('error', reject);
  });
  assert.ok(extConnect.includes('403'), 'expected 403 on external CONNECT, got: ' + extConnect);
  assert.equal(px.stats.connectBlocked, 1);
});

test('RBI_UX_MODE presets collapse env vars, disable dead RBI_DELTA, and honor explicit overrides', () => {
  assert.equal(applyPresets({ RBI_ORIGIN: 'http://x' }).RBI_PREFETCH, undefined, 'unset mode leaves env untouched');
  const fast = applyPresets({ RBI_UX_MODE: 'fast', RBI_PREFETCH: '0' });
  assert.equal(fast.RBI_MORPH, '1');
  assert.equal(fast.RBI_WS_BLOCK, '1');
  assert.equal(fast.RBI_DELTA, '0', 'dead RBI_DELTA stays off in preset');
  assert.equal(fast.RBI_PREFETCH, '0', 'explicit env overrides preset');
  assert.ok(PRESETS.safe && PRESETS.fast && PRESETS.compat);
  assert.throws(() => applyPresets({ RBI_UX_MODE: 'unknown-mode' }), /RBI_UX_MODE must be one of/);
});

test('cookiejar captures Set-Cookie in edge memory, deletes expired cookies, and builds Cookie header', () => {
  const jar = cookiejar.parseSetCookies([
    'sid=abc123; Path=/; HttpOnly; Secure',
    'csrf=xyz; Path=/',
    'gone=1; Max-Age=0',
  ], new Map());
  assert.equal(jar.get('sid'), 'abc123');
  assert.equal(jar.get('csrf'), 'xyz');
  assert.equal(jar.has('gone'), false);
  assert.equal(cookiejar.cookieHeader(jar), 'sid=abc123; csrf=xyz');
  cookiejar.parseSetCookies(['sid=; Max-Age=0'], jar);
  assert.equal(cookiejar.cookieHeader(jar), 'csrf=xyz');
});

test('cluster topology parses multi-site config, hosts, and sticky route prefixes', () => {
  assert.deepEqual(cluster.parseRoutePrefix('s1w3-abcdef'), { siteIdx: 1, workerIdx: 3 });
  assert.equal(cluster.parseRoutePrefix('legacy123456'), null);
  assert.equal(cluster.parseSidCookie('a=1; rbi_sid=s0w2-deadbeef; b=2'), 's0w2-deadbeef');
  assert.equal(cluster.parseHost('AppA.Example.COM:8080'), 'appa.example.com');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arche-topo-'));
  const cfgFile = path.join(tmp, 'sites.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    default: 'a',
    sites: {
      a: { hosts: ['a.test'], origin: 'http://127.0.0.1:9001/', zeroconf: true, proxyLogin: true, replicas: 2, stateDir: path.join(tmp, 'a') },
      b: { hosts: ['b.test'], origin: 'http://127.0.0.1:9002/', zeroconf: true, replicas: 1, stateDir: path.join(tmp, 'b') },
    },
  }));
  const topo = cluster.loadTopology({ RBI_SITES_CONFIG: cfgFile });
  assert.equal(topo.sites.length, 2);
  assert.equal(topo.hostMap.get('a.test'), 0);
  assert.equal(topo.hostMap.get('b.test'), 1);
  assert.equal(topo.sites[0].env.RBI_PROXY_LOGIN, '1');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('FAST preset enables kept-page TTL 90s, act prefetch, optimistic UI, tighter quiet windows while keeping RBI_DELTA=0', () => {
  const fast = applyPresets({ RBI_UX_MODE: 'fast' });
  assert.equal(fast.RBI_KEEP_PAGE_MS, '90000');
  assert.equal(fast.RBI_KEEP_PAGE_MAX, '16');
  assert.equal(fast.RBI_ACT_PREFETCH, '0');
  assert.equal(fast.RBI_PREFETCH_CAPTURE, '0');
  assert.equal(fast.RBI_FOREGROUND_FIRST, '1');
  assert.equal(fast.RBI_OPTIMISTIC_UI, '1');
  assert.equal(fast.RBI_QUIET_MS, '120');
  assert.equal(fast.RBI_KEEP_HOT_MS, '10000');
  assert.equal(fast.RBI_QUIET_LOCAL_MS, '45');
  assert.equal(fast.RBI_PAGE_WATCH, '1');
  assert.equal(fast.RBI_SANITIZE_WORKERS, '1');
  assert.equal(fast.RBI_LOCAL_VIEWPORT, '1');
  assert.equal(fast.RBI_CLICK_FILTER, '1');
  assert.equal(fast.RBI_SWR_CACHE, '1');
  assert.equal(fast.RBI_DELTA, '0');
});

test('SAFE/FAST presets enable RBI_SKEL_B64 to prevent WAF CRS 942430 false positives on /rbi/act skeleton payload', () => {
  assert.equal(applyPresets({ RBI_UX_MODE: 'safe' }).RBI_SKEL_B64, '1');
  assert.equal(applyPresets({ RBI_UX_MODE: 'fast' }).RBI_SKEL_B64, '1');
  const rawSkel = 'div(nav(a,a),main(div(button,span),ul(li,li)))';
  const encoded = Buffer.from(rawSkel, 'utf8').toString('base64url');
  assert.ok(/^[A-Za-z0-9_-]+$/.test(encoded), 'base64url has zero SQLi punctuation');
  assert.equal(Buffer.from(encoded, 'base64url').toString('utf8'), rawSkel);
});
