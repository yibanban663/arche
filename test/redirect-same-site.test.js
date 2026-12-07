'use strict';
// v0.135：跳出会话源站但仍在同一注册域内的请求，此前一律被白名单拦掉——入口主文档的服务端跳转（weibo.com →
// passport.weibo.com 匿名访客流程、裸域转 www、http 转 https）被拦成 about:blank、镜像整页空白（weibo 实测 27 次全拦）；
// 同站子域上的脚本/接口被拦成页面挂不出来（高德实测只剩 57 个节点）。“同站放行”默认关闭（请求白名单是 WAF 红线）；
// 开启后放行两类：① 主框架 + 服务端跳转链 + 链首在白名单内 + 每一跳与入口同注册域；② 发往同站子域的子资源/接口。
const test = require('node:test');
const assert = require('node:assert/strict');
const { registrableHost, sameSiteTarget, createSameSiteRedirectRule, createRequestPolicy, requestAllowed } = require('../lib/policy');
const { normalizeOptions } = require('../lib/options');
const { createWarmPageManager } = require('../lib/warm-pages');
const { startDemo } = require('../demo/server');

const START = 'https://weibo.com/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假请求：与 puppeteer HTTPRequest 同形。redirectChain 是服务端跳转链（不含自身）；
// nav=false 是子资源，sub=true 是子框架导航
function req(url, chain = [], page = {}, { nav = true, sub = false } = {}) {
  const acts = [];
  return {
    url: () => url,
    redirectChain: () => chain.map((u) => ({ url: () => u })),
    isNavigationRequest: () => nav,
    frame: () => (sub ? 'sub-frame' : page.mainFrame()),
    continue: async () => { acts.push('continue'); },
    abort: async () => { acts.push('abort'); },
    acts,
  };
}

test('v0.135 注册域：公共后缀 + 一个标签；算不出的主机（未知后缀/IP/单标签/泛解析）为 null', () => {
  assert.equal(registrableHost('weibo.com'), 'weibo.com');
  assert.equal(registrableHost('passport.weibo.com'), 'weibo.com');
  assert.equal(registrableHost('WWW.weibo.com.'), 'weibo.com');
  assert.equal(registrableHost('www.gov.cn'), 'www.gov.cn');
  assert.equal(registrableHost('passport.gov.cn'), 'passport.gov.cn');
  assert.equal(registrableHost('a.co.uk'), 'a.co.uk');
  assert.equal(registrableHost('b.a.co.uk'), 'a.co.uk');
  assert.equal(registrableHost('www.163.com'), '163.com');
  for (const host of ['com', 'com.cn', '192.0.2.32', '[::1]', 'localhost', 'notes', 'app.corp.local', 'example.app',
    '10-0-0-1.nip.io', 'a.10.0.0.1.nip.io', '', 'weibo.com:443']) {
    assert.equal(registrableHost(host), null, host);
  }
});

test('v0.135 同站判定：同一注册域；端口须为空或与入口相同；算不出注册域时只认同一主机', () => {
  for (const [target, start] of [
    ['https://passport.weibo.com/visitor.php?a=1', START],
    ['https://www.taobao.com/', 'https://taobao.com/'],
    ['https://example.com/', 'http://example.com/'],                      // http 转 https
    ['http://example.com:8080/x', 'http://example.com:8080/'],            // 与入口同端口
    ['https://192.0.2.32/', 'http://192.0.2.32/'],                          // IP 入口：同一主机换协议
    ['https://localhost/', 'http://localhost/'],
  ]) assert.equal(sameSiteTarget(target, start), true, target + ' <- ' + start);
  for (const [target, start] of [
    ['https://example.com:8443/', 'http://example.com/'],
    ['https://192.0.2.32/', 'http://192.0.2.32:81/'],
    ['https://passport.gov.cn/', 'https://www.gov.cn/'],                  // 同一公共后缀 gov.cn 下不同站点
    ['https://weibo.com.evil.com/', START],
    ['https://notweibo.com/', START],
    ['https://evil.com/', START],
    ['https://intranet.corp.local/', 'https://app.corp.local/'],          // 未知后缀：不同主机不算同站
    ['https://127.0.0.1/', 'http://localhost/'],
    ['http://b.nip.io/', 'http://10-0-0-1.nip.io/'],                      // 泛解析：不算同站
    ['https://u:p@passport.weibo.com/', START],
    ['ftp://passport.weibo.com/', START],
    ['file:///etc/passwd', START],
    ['not a url', START],
  ]) assert.equal(sameSiteTarget(target, start), false, target + ' <- ' + start);
});

test('v0.135 跳转判定：只放行「链首在白名单内 + 每一跳同站」的服务端跳转链', () => {
  const policy = createRequestPolicy([START]);
  const allowed = (href) => requestAllowed(href, policy);
  const rule = createSameSiteRedirectRule(START);
  assert.equal(rule.allows(req('https://passport.weibo.com/visitor.php'), allowed), false);                    // 不在跳转链里：访客直接导航，仍按白名单
  assert.equal(rule.allows(req('https://passport.weibo.com/visitor.php', [START]), allowed), true);
  assert.equal(rule.allows(req('https://passport.weibo.com/visitor.php', ['https://evil.com/']), allowed), false); // 链首不在白名单
  assert.equal(rule.allows(req('https://evil.com/', [START]), allowed), false);                               // 跳出注册域
  assert.equal(rule.allows(req('https://weibo.com/', [START, 'https://passport.weibo.com/visitor.php']), allowed), true);  // 回跳（多跳）
  assert.equal(rule.allows(req('https://weibo.com/', [START, 'https://evil.com/x']), allowed), false);        // 中间一跳出站
  assert.equal(rule.allows({ url: () => 'https://passport.weibo.com/' }, allowed), false);                     // 没有 redirectChain 的请求对象
  assert.equal(createSameSiteRedirectRule(START, { enabled: false }).allows(req('https://passport.weibo.com/', [START]), allowed), false); // 开关关着
  assert.equal(createSameSiteRedirectRule('not a url').allows(req('https://weibo.com/', [START]), allowed), false); // 入口非法：一律不放
  assert.deepEqual([...rule.landedOrigins], []);
  rule.land('https://passport.weibo.com/visitor.php');
  assert.deepEqual([...rule.landedOrigins], ['https://passport.weibo.com']);
  rule.land('not a url');
  assert.deepEqual([...rule.landedOrigins], ['https://passport.weibo.com']);
});

test('v0.135 库层选项：缺省关闭，只接受布尔', () => {
  assert.equal(normalizeOptions({ originUrl: START }).sameSiteAllowed, false);
  assert.equal(normalizeOptions({ originUrl: START, sameSiteAllowed: true }).sameSiteAllowed, true);
  assert.throws(() => normalizeOptions({ originUrl: START, sameSiteAllowed: 'yes' }), /sameSiteAllowed must be a boolean/);
});

const ENV_KEY = 'ORIGIN_ALLOW_SAME_SITE';

// 用假的 createMirror 接住入口实际传入的选项；端口取 0（回环上的临时端口）
async function captureOptions(env) {
  const saved = {};
  for (const k of ['ORIGIN_PORT', 'DEMO_PORT', ENV_KEY]) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try {
    let seen = null;
    const handle = () => {};
    const running = await startDemo((options) => { seen = options; return { handleRequest: handle, handleUpgrade: handle, async close() {} }; });
    await running.close();
    return seen;
  } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('v0.135 入口：ORIGIN_ALLOW_SAME_SITE=1 才开，其余取值（含未设）一律关', async () => {
  assert.equal((await captureOptions({ ORIGIN_PORT: '0', DEMO_PORT: '0' })).sameSiteAllowed, false);
  assert.equal((await captureOptions({ ORIGIN_PORT: '0', DEMO_PORT: '0', [ENV_KEY]: 'true' })).sameSiteAllowed, false);
  assert.equal((await captureOptions({ ORIGIN_PORT: '0', DEMO_PORT: '0', [ENV_KEY]: '1' })).sameSiteAllowed, true);
});

test('v0.135 /m/o 资产代理：显式配置的 requestOrigins 可经代理取样式表（跨源样式表的 @import 退路），未配置的源仍 403', async () => {
  const http = require('node:http');
  const { createMirror } = require('../server');
  const css = (req, res) => { res.writeHead(200, { 'content-type': 'text/css' }); res.end('body{margin:0}'); };
  const cdn = http.createServer(css), other = http.createServer(css);
  await new Promise((r) => cdn.listen(0, '127.0.0.1', r));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const cdnOrigin = 'http://127.0.0.1:' + cdn.address().port, otherOrigin = 'http://127.0.0.1:' + other.address().port;
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:1/', requestOrigins: [cdnOrigin], logger: { log() {} } });
  const srv = http.createServer(mirror.handleRequest);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b64 = (o) => Buffer.from(o).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const get = (path) => new Promise((r) => http.get({ host: '127.0.0.1', port: srv.address().port, path }, (res) => {
    let b = '';
    res.on('data', (c) => { b += c; });
    res.on('end', () => r({ status: res.statusCode, body: b }));
  }));
  try {
    const ok = await get('/m/o/' + b64(cdnOrigin) + '/a.css');
    assert.deepEqual([ok.status, ok.body], [200, 'body{margin:0}']);
    const no = await get('/m/o/' + b64(otherOrigin) + '/a.css');
    assert.deepEqual([no.status, no.body], [403, 'asset origin']);
    const page = await get('/m/o/' + b64(cdnOrigin) + '/index.html');   // 扩展名白名单不变：非表现层资源不放
    assert.equal(page.status, 403);
  } finally {
    srv.close(); cdn.close(); other.close();
    await mirror.close();
  }
});

test('v0.135 页面排队上限可配（XY_PAGE_QUEUE_MAX_MS / 容量覆盖文件）：缺省 120000，宿主选项 > 环境变量 > 默认，越界回落', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const saved = process.env.XY_PAGE_QUEUE_MAX_MS;
  try {
    delete process.env.XY_PAGE_QUEUE_MAX_MS;
    assert.equal(normalizeOptions({ originUrl: START }).pageQueueMaxMs, 120000);
    assert.equal(normalizeOptions({ originUrl: START, pageQueueMaxMs: 30000 }).pageQueueMaxMs, 30000);
    process.env.XY_PAGE_QUEUE_MAX_MS = '20000';
    assert.equal(normalizeOptions({ originUrl: START }).pageQueueMaxMs, 20000);
    assert.equal(normalizeOptions({ originUrl: START, pageQueueMaxMs: 30000 }).pageQueueMaxMs, 30000);
    process.env.XY_PAGE_QUEUE_MAX_MS = '10'; // 低于下限：回落缺省
    assert.equal(normalizeOptions({ originUrl: START }).pageQueueMaxMs, 120000);
    delete process.env.XY_PAGE_QUEUE_MAX_MS;
    const file = path.join(os.tmpdir(), 'xy-capacity-test-' + process.pid + '.env');
    fs.writeFileSync(file, 'XY_PAGE_QUEUE_MAX_MS=25000\n');
    try { assert.equal(normalizeOptions({ originUrl: START, capacityFile: file }).pageQueueMaxMs, 25000); } finally { fs.unlinkSync(file); }
  } finally {
    if (saved === undefined) delete process.env.XY_PAGE_QUEUE_MAX_MS; else process.env.XY_PAGE_QUEUE_MAX_MS = saved;
  }
});

// 热页池：mock 浏览器池 + context + page。goto 里回放导航请求，由预热拦截器裁决
function warmMocks(sameSiteAllowed, { redirect = true } = {}) {
  const state = { released: 0, continued: [], aborted: [] };
  const entryUrl = 'https://weibo.com/', landing = 'https://passport.weibo.com/visitor.php';
  function makePage() {
    const p = {
      handlers: new Map(), loadedUrl: 'about:blank', mainFrame: () => (p.frameObj ||= {}),
      async setRequestInterception() {}, async evaluateOnNewDocument() {}, async evaluate() { return { lang: 'zh-CN', tz: 'Asia/Shanghai' }; },
      async goto() {
        const h = p.handlers.get('request');
        const chain = redirect ? [req(entryUrl, [], p), req(landing, [entryUrl], p)] : [req(entryUrl, [], p)];
        for (const r of chain) {
          await h(r);
          (r.acts[0] === 'continue' ? state.continued : state.aborted).push(r.url());
        }
        p.loadedUrl = redirect ? (state.continued.includes(landing) ? landing : 'about:blank') : entryUrl;
      },
      url: () => p.loadedUrl,
      on: (ev, fn) => { p.handlers.set(ev, fn) },
      off: (ev, fn) => { if (p.handlers.get(ev) === fn) p.handlers.delete(ev); },
    };
    return p;
  }
  const pool = {
    stats: () => ({ size: 2, live: 0, idle: 2 }),
    acquire: async () => ({ browser: {}, context: { newPage: async () => makePage() }, exclusive: (fn) => fn(), release: async () => { state.released += 1; } }),
  };
  const mgr = createWarmPageManager({ browserPool: pool, warmup: 1, ttlMs: 60000, requestAllowed, logger: { log: () => {} }, sameSiteAllowed });
  return { mgr, state, entryUrl, landing };
}

test('v0.135 热页池（开关关）：跳出源站的入口跳转照旧拦截，坏页不入库', async () => {
  const { mgr, state, entryUrl, landing } = warmMocks(false);
  await mgr.register(entryUrl, entryUrl);
  await sleep(60);
  assert.deepEqual(state.continued, [entryUrl]);
  assert.deepEqual(state.aborted, [landing]);
  assert.equal(mgr.stats().entries, 0);
  assert.equal(state.released, 1, '坏页应被释放');
  await mgr.stop();
});

test('v0.135 热页池（开关关）：同站子域的脚本/接口照旧拦截，并计入热页的拦截统计（接入向导的依据）', async () => {
  const { mgr, state, entryUrl } = warmMocks(false, { redirect: false });
  await mgr.register(entryUrl, entryUrl);
  await sleep(60);
  const e = mgr.take(entryUrl);
  assert.ok(e);
  const send = async (r) => { await e.page.handlers.get('request')(r); return r.acts; };
  assert.deepEqual(await send(req('https://static.weibo.com/app.js', [], e.page, { nav: false })), ['abort']);
  assert.deepEqual(await send(req('https://weibo.com/api/x', [], e.page, { nav: false })), ['continue']);   // 源站自己的照旧放行
  assert.deepEqual([...e.blocked], [['https://static.weibo.com', 1]]);
  assert.deepEqual([...e.landedOrigins], []);
  await mgr.stop();
});

test('v0.135 热页池（开关开）：同站跳转放行、落地页入库；同站子域的脚本/接口放行；跨站与子框架导航仍拦', async () => {
  const { mgr, state, entryUrl, landing } = warmMocks(true);
  await mgr.register(entryUrl, entryUrl);
  await sleep(60);
  assert.deepEqual(state.continued, [entryUrl, landing]);
  assert.deepEqual(state.aborted, []);
  assert.equal(mgr.stats().entries, 1, '落地在同站子域的页面不是坏页');
  const e = mgr.take(entryUrl);
  assert.ok(e);
  assert.equal(e.url, landing);
  assert.deepEqual([...e.landedOrigins], ['https://passport.weibo.com']); // 会话接管时并入会话白名单
  const send = async (r) => { await e.page.handlers.get('request')(r); return r.acts; };
  assert.deepEqual(await send(req('https://passport.weibo.com/visitor/genvisitor', [], e.page, { nav: false })), ['continue']); // 落地页自己的接口
  assert.deepEqual(await send(req('https://static.weibo.com/app.js', [], e.page, { nav: false })), ['continue']);                // 同站子域的脚本
  assert.deepEqual(await send(req('https://evil.com/x.js', [], e.page, { nav: false })), ['abort']);                            // 跨站资源
  assert.deepEqual(await send(req('https://partner.weibo.com/widget', [], e.page, { sub: true })), ['abort']);                  // 子框架导航不在此列
  assert.deepEqual(await send(req('https://other.weibo.com/page', [], e.page)), ['abort']);                                      // 访客直接导航到同站子域也不在此列
  assert.deepEqual([...e.blocked], [['https://evil.com', 1], ['https://partner.weibo.com', 1], ['https://other.weibo.com', 1]]);
  await mgr.stop();
});
