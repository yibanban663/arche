'use strict';
// v0.145 window.open 改写只认访客的操作。
// v0.72 起镜像里的 window.open 一律改成当前页跳转（弹窗没有独立标签可用），但站点脚本自己也会在定时器、
// 握手脚本、埋点里调用 window.open——主页面被带走。实测工行首页：反爬脚本调用 window.open 后等它的弹窗，
// 镜像停在加载页（68 个节点，源站 2842 个）。现在只有用户手势有效期内才跳转：访客的点按/按键经 CDP 派发是可信事件，
// 引擎在页面里记下最近一次可信输入的时间，之后 5 秒内算数；访客端转来的合成操作（domclick、按元素的输入/选择）同样记一笔。
// 其余返回 null、不动当前页——与真实浏览器拦截弹窗时的表现一致。target=_blank 链接的合成点击同理。
// 真实浏览器的用例没有可用 Chromium 时跳过。XY_TEST_CHROME 指定 Chrome 路径；XY_TEST_NO_SANDBOX=1 用在没有 user namespace 的容器里
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const puppeteer = require('puppeteer').default;
const { createMirror } = require('..');

const EXE = process.env.XY_TEST_CHROME || undefined;
const NO_SANDBOX = process.env.XY_TEST_NO_SANDBOX === '1';
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const inputSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'input.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const css = 'html,body{margin:0;background:#fff}a{display:block;background:#c33}button{background:#36c}';
const LINK = (id, href, top) => `<a id="${id}" href="${href}" target="_blank" style="position:absolute;left:40px;top:${top}px;width:240px;height:60px">new window</a>`;
const PAGES = {
  '/': `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>
${LINK('pop', '/blank.html', 20)}
<button id="btn" style="position:absolute;left:300px;top:200px;width:160px;height:60px">open</button>
<script>
  // 页面脚本自己开窗、自己点新窗口链接（定时器里，没有用户手势）：握手、埋点、反爬脚本的常见写法
  setTimeout(() => { try { window.__openRet = String(window.open('/elsewhere.html')); } catch (e) { window.__openRet = 'throw'; } }, 500);
  setTimeout(() => { document.getElementById('pop').click(); }, 800);
  document.getElementById('btn').addEventListener('click', () => { window.open('/next.html'); });
</script></body></html>`,
  '/next.html': `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><h1 id="next">next</h1>
<button id="btn2" autofocus style="position:absolute;left:300px;top:200px;width:160px;height:60px">enter</button>
<script>document.getElementById('btn2').addEventListener('click', () => { window.open('/kbd.html'); });</script></body></html>`,
  '/kbd.html': `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><h1 id="kbd">kbd</h1>${LINK('pop2', '/third.html', 80)}</body></html>`,
  '/third.html': `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><h1 id="third">third</h1>${LINK('pop3', '/fourth.html', 80)}</body></html>`,
  '/elsewhere.html': '<!doctype html><html><body><h1 id="elsewhere">elsewhere</h1></body></html>',
  '/blank.html': '<!doctype html><html><body><h1 id="blank">blank</h1></body></html>',
  '/fourth.html': '<!doctype html><html><body><h1 id="fourth">fourth</h1></body></html>',
};

test('v0.145: window.open and new-window links are rewritten only for visitor-initiated actions', () => {
  const i = serverSource.indexOf('const winOpenOverride = () => {');
  assert.ok(i > 0, 'the override exists');
  const body = serverSource.slice(i, serverSource.indexOf('await page.evaluateOnNewDocument(winOpenOverride);', i));
  assert.ok(body.includes("const mark = (e) => { if (e.isTrusted) window.__xyTrustedAt = Date.now(); };"), 'a trusted input event (a press or a key from the visitor) marks the time');
  assert.ok(body.includes("for (const evn of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'keydown', 'click']) window.addEventListener(evn, mark, true);"), 'presses and keys count, mouse moves and wheel do not');
  assert.ok(body.includes('return t > Date.now() - 5000;'), 'for five seconds afterwards — the length of a browser gesture');
  assert.ok(!body.includes('navigator.userActivation.isActive'), "the page's own activation flag is not used: the engine evaluates in the page with userGesture, so it is always on");
  assert.ok(body.includes('window.open = (u) => { if (activated()) navSelf(u); return null; };'), "a page script's own window.open returns null and leaves the page alone");
  assert.ok(body.includes("if (el && newWindow(el.getAttribute('target')) && activated(e)) { e.preventDefault(); navSelf(el.getAttribute('href')); }"), 'so does a synthetic click on a target=_blank link');
  assert.ok(!serverSource.includes('window.open = (u) => { navSelf(u); return null; };'), 'the unconditional rewrite is gone');
  assert.ok(serverSource.includes("if (el && el.click) { window.__xyTrustedAt = Date.now(); el.click(); return 'OK:' + el.tagName; }"), 'a synthetic click forwarded by the visitor (domclick) counts as an explicit press');
  assert.ok(inputSource.includes('window.__xyTrustedAt = Date.now(); // v0.145'), 'so does an input or change forwarded by element');
});

async function host(t) {
  const origin = http.createServer((req, res) => {
    const html = PAGES[req.url.split('?')[0]];
    if (!html) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html);
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  let probe = null;
  try { probe = await puppeteer.launch({ headless: true, executablePath: EXE, args: ['--disable-gpu', '--disable-dev-shm-usage', ...(NO_SANDBOX ? ['--no-sandbox'] : [])] }); }
  catch (e) { origin.closeAllConnections(); await new Promise((resolve) => origin.close(resolve)); t.skip('没有可用的 Chromium：' + String(e && e.message).slice(0, 80)); return null; }
  await probe.close().catch(() => {});
  const lines = [];
  const mirror = createMirror({ originUrl: 'http://127.0.0.1:' + origin.address().port + '/', browserPoolSize: 0, maxSessions: 4, readMemory: () => null,
    chromiumSandbox: !NO_SANDBOX, launchOptions: EXE ? { executablePath: EXE } : {}, width: 800, height: 600, logger: { log() { lines.push(Array.prototype.map.call(arguments, (a) => String(a)).join(' ')); } } });
  const server = http.createServer(mirror.handleRequest);
  server.on('upgrade', mirror.handleUpgrade);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await mirror.close().catch(() => {});
    origin.closeAllConnections(); server.closeAllConnections();
    await new Promise((resolve) => origin.close(resolve)); await new Promise((resolve) => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  const open = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = []; const waiters = []; const snapshots = []; const locations = [];
    const next = (pred, ms = 4000) => new Promise((res, rej) => {
      const i = inbox.findIndex(pred);
      if (i >= 0) return res(inbox.splice(i, 1)[0]);
      const w = { pred, res }; waiters.push(w);
      setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error('message timeout')); } }, ms);
    });
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch (e) { return; }
      if (m.type === 'dom-snapshot') snapshots.push(m);
      if (m.type === 'location') locations.push(String(m.url));
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].res(m); else inbox.push(m);
    });
    ws.on('error', () => {});
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', dpr: 1, w: 800, h: 600, path: '/' })));
    const ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }, 1000); // 照访客端每秒一次活性 ping
    next((m) => m.type === 'session' || m.type === 'error', 6000)
      .then((m) => resolve({ ws, type: m.type, next, inbox, snapshots, locations, stop: () => { clearInterval(ping); ws.terminate(); } }), reject);
  });
  const tail = () => '\n--- engine log ---\n' + lines.filter((l) => !l.startsWith('[net')).slice(-25).map((l) => l.slice(0, 150)).join('\n');
  return { open, tail };
}

// 快照里某个元素（按 id）的镜像编号
const idOf = (snap, id) => {
  const tag = new RegExp('<[a-z]+ [^>]*id="' + id + '"[^>]*>').exec(String(snap.html || ''));
  const m = tag && /data-xy-id="(\d+)"/.exec(tag[0]);
  return m ? Number(m[1]) : null;
};
const idShown = (a, id, ms) => new Promise((resolve) => {
  const t0 = Date.now();
  (function poll() {
    for (const s of a.snapshots) { const v = idOf(s, id); if (v !== null) return resolve(v); }
    if (Date.now() - t0 > ms) return resolve(null);
    setTimeout(poll, 100);
  })();
});
const click = (a, id, x, y) => {
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'move', x, y }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'down', x, y, button: 'left', aid: id }));
  a.ws.send(JSON.stringify({ type: 'mouse', action: 'up', x, y, button: 'left' }));
};
const wentTo = async (a, re, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (a.locations.some((u) => re.test(u))) return true; await sleep(100); } return false; };

test('v0.145: page scripts calling window.open no longer carry the mirror away, while visitor clicks still navigate', { timeout: 120000 }, async (t) => {
  const h = await host(t);
  if (!h) return;
  const a = await h.open();
  assert.equal(a.type, 'session', 'the visitor gets a session' + h.tail());
  await a.next((m) => m.type === 'dom-snapshot', 20000);
  await a.next((m) => m.type === 'sync-ready', 20000);
  await sleep(2500); // 页面脚本在 0.5 秒 / 0.8 秒时自己开窗、自己点新窗口链接
  assert.equal(await wentTo(a, /elsewhere|blank\.html/, 1), false, "neither the script's own window.open nor its click on a target=_blank link navigated" + h.tail() + '\n--- locations ---\n' + JSON.stringify(a.locations));
  // 访客点按钮 → 处理函数里 window.open('/next.html')：手势有效期内 → 当前页跳转
  const btn = await idShown(a, 'btn', 5000);
  assert.ok(btn !== null, 'the button is in the snapshot' + h.tail());
  click(a, btn, 380, 230);
  assert.ok(await wentTo(a, /next\.html/, 8000), 'a click-initiated window.open navigates in the same tab' + h.tail() + '\n--- locations ---\n' + JSON.stringify(a.locations));
  // 访客按键（焦点在按钮上按回车）→ 处理函数里 window.open('/kbd.html')：同样算手势
  const btn2 = await idShown(a, 'btn2', 15000);
  assert.ok(btn2 !== null, 'the second page is in a snapshot' + h.tail());
  a.ws.send(JSON.stringify({ type: 'key', action: 'down', key: 'Enter' }));
  a.ws.send(JSON.stringify({ type: 'key', action: 'up', key: 'Enter' }));
  assert.ok(await wentTo(a, /kbd\.html/, 8000), 'a key-initiated window.open navigates too' + h.tail() + '\n--- locations ---\n' + JSON.stringify(a.locations));
  // 访客点 target=_blank 链接（可信点击）→ 当前页跳转
  const pop2 = await idShown(a, 'pop2', 15000);
  assert.ok(pop2 !== null, 'the link on the third page is in a snapshot' + h.tail());
  click(a, pop2, 160, 110);
  assert.ok(await wentTo(a, /third\.html/, 8000), 'a trusted click on a target=_blank link navigates in the same tab' + h.tail() + '\n--- locations ---\n' + JSON.stringify(a.locations));
  // 访客端转来的合成点击（domclick）：明确点按 → 照旧跳转
  const pop3 = await idShown(a, 'pop3', 15000);
  assert.ok(pop3 !== null, 'the link on the fourth page is in a snapshot' + h.tail());
  a.ws.send(JSON.stringify({ type: 'domclick', id: pop3 }));
  assert.ok(await wentTo(a, /fourth\.html/, 8000), 'a synthetic click forwarded by the visitor (domclick) navigates too' + h.tail() + '\n--- locations ---\n' + JSON.stringify(a.locations));
  a.stop();
});
