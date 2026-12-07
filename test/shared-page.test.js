'use strict';
// v0.150 共看：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客都订阅这一份的输出，
// 谁要操作谁再分出去自己开一份。这里是不用浏览器的部分：判定与分发的纯函数、登记与分发（lib/shared-page.js）、
// 选项、网关适配层的开关，以及 server.js 里几处接线的核对。真实浏览器的用例在 shared-view.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const shared = require('../lib/shared-page');
const { normalizeOptions } = require('../lib/options');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const adapterSource = fs.readFileSync(path.join(__dirname, '..', 'gateway', 'mirror.js'), 'utf8');
const { createSharedPages, RELAY_TYPES, shareableUrl, sharedKeyOf, sharedMessageAction, sanitizeQueuedForOwnPage, pathListed, normalizePathList, prefixMatches } = shared;

test('v0.150: by default only http(s) addresses without a query string and without credentials are shareable', () => {
  assert.equal(shareableUrl('http://www.example.com/'), true);
  assert.equal(shareableUrl('https://www.example.com/news/2026.html#sec-2'), true, 'a hash is not visitor state: the same page is laid out, the client scrolls');
  assert.equal(shareableUrl('http://www.example.com/?token=abc'), false, 'a query string usually carries something that belongs to one person');
  assert.equal(shareableUrl('http://www.example.com/search?q=x'), false);
  assert.equal(shareableUrl('http://user:pw@www.example.com/'), false);
  assert.equal(shareableUrl('file:///etc/passwd'), false);
  assert.equal(shareableUrl('javascript:alert(1)'), false);
  assert.equal(shareableUrl('not a url'), false);
});

test('v0.150: one shared page admits the same origin, launch group, external origins, address and rendering environment', () => {
  const base = { dpr: 1, w: 1280, h: 800, lang: 'zh-CN', langs: 'zh-CN,zh', tz: 'Asia/Shanghai', dark: 0 };
  const key = (o = {}, url = 'http://a.test/', extra = ['https://cdn.test']) => sharedKeyOf('http://a.test/', '[]', JSON.stringify(extra), { ...base, ...o }, url);
  assert.equal(key(), key(), 'the same environment is the same page');
  assert.notEqual(key(), key({}, 'http://a.test/about.html'), 'another address is another page');
  assert.notEqual(key(), key({ w: 1000 }), 'another viewport is laid out differently');
  assert.notEqual(key(), key({ dpr: 2 }), 'another pixel ratio too');
  assert.notEqual(key(), key({ lang: 'en-US' }), 'another language');
  assert.notEqual(key(), key({ tz: 'Europe/Paris' }), 'another time zone');
  assert.notEqual(key(), key({ dark: 1 }), 'dark mode renders a different theme');
  assert.notEqual(key(), key({}, 'http://a.test/', []), 'other approved external origins mean other content can load');
  assert.notEqual(sharedKeyOf('http://a.test/', '[]', '[]', base, 'http://a.test/'), sharedKeyOf('http://b.test/', '[]', '[]', base, 'http://a.test/'), 'another session origin');
  assert.notEqual(sharedKeyOf('http://a.test/', '["--x=1"]', '[]', base, 'http://a.test/'), sharedKeyOf('http://a.test/', '[]', '[]', base, 'http://a.test/'), 'another launch group is another browser');
  // 引擎按同样的范围夹取：夹取后一样的照旧共用；深色的几种写法与引擎认的一致
  assert.equal(key({ w: 300 }), key({ w: 320 }), 'a viewport below the engine minimum is clamped to it');
  assert.equal(key({ h: 99999 }), key({ h: 1600 }), 'so is one above the maximum');
  assert.notEqual(key({ w: 800 }), key({ w: 801 }), 'inside the range every pixel counts: the layout is not the same');
  assert.equal(key({ dark: '0' }), key({ dark: 0 }), "the client reports dark as 0 or 1");
  assert.equal(key({ dark: '1' }), key({ dark: true }));
  assert.notEqual(key({ dark: '1' }), key({ dark: undefined }));
});

test('v0.150: while viewing a shared page only looking is free — scrolling is remembered, anything else forks the viewer', () => {
  assert.equal(sharedMessageAction({ type: 'scroll', x: 0, y: 800 }), 'record');
  assert.equal(sharedMessageAction({ type: 'scroll', x: 0, y: 800 }, true), 'fork', 'a frame-mode page is captured at the host viewport: the viewer cannot scroll it alone');
  assert.equal(sharedMessageAction({ type: 'mouse', action: 'move', x: 10, y: 10 }), 'drop', 'hovering is not acting');
  assert.equal(sharedMessageAction({ type: 'mouse', action: 'move', x: 10, y: 10, buttons: 1 }), 'drop');
  assert.equal(sharedMessageAction({ type: 'mouse', action: 'down', x: 10, y: 10 }), 'fork');
  assert.equal(sharedMessageAction({ type: 'mouse', action: 'up', x: 10, y: 10 }), 'fork');
  assert.equal(sharedMessageAction({ type: 'mouse', action: 'wheel', x: 10, y: 10 }), 'fork');
  assert.equal(sharedMessageAction({ type: 'key', action: 'down', key: 'a' }), 'fork');
  assert.equal(sharedMessageAction({ type: 'text', text: 'a' }), 'fork');
  for (const type of ['navigate', 'history', 'domclick', 'dom', 'dnd', 'composition', 'composition-commit', 'upload-begin', 'unknown-new-type']) {
    assert.equal(sharedMessageAction({ type }), 'fork', type + ' is not known to be harmless, so it counts as acting');
  }
  for (const type of ['ping', 'fp', 'repaint', 'release', 'mode', 'scrolltop']) assert.equal(sharedMessageAction({ type, x: 1 }), 'drop', type + ' is housekeeping');
  assert.equal(sharedMessageAction({ type: 'ping', rum: { a: 1 } }), 'drop');
  assert.equal(sharedMessageAction({ type: 'repair', ids: [] }), 'drop', 'an empty repair request is housekeeping');
  assert.equal(sharedMessageAction({ type: 'repair', ids: [7, 9] }), 'repair', 'a repair request for specific nodes is passed to the host: one page tree, repaired for everybody');
  assert.equal(sharedMessageAction({ type: 'hello', w: 1000, h: 700 }), 'rehello', 'the client sends hello again when the window is resized');
  assert.equal(sharedMessageAction({ type: 'hello', __xyJoin: 1 }), 'drop', 'another tab joining the session is not a resize');
  assert.equal(sharedMessageAction(null), 'drop');
  assert.equal(sharedMessageAction('ping'), 'drop');
  assert.equal(sharedMessageAction({}), 'drop');
});

test('v0.150: what a forking viewer had queued is made safe for a page of its own', () => {
  assert.equal(sanitizeQueuedForOwnPage(Buffer.from(JSON.stringify({ type: 'domclick', id: 12 }))), null, 'a click by element id would land on some other element: dropped');
  for (const type of ['dom', 'composition', 'composition-commit', 'dnd']) assert.equal(sanitizeQueuedForOwnPage(Buffer.from(JSON.stringify({ type, id: 1 }))), null, type);
  const click = JSON.parse(String(sanitizeQueuedForOwnPage(Buffer.from(JSON.stringify({ type: 'mouse', action: 'down', x: 120, y: 300, button: 'left', aid: 41, apath: 'html/body/div[2]/a', ax: 10, ay: 12 })))));
  assert.deepEqual(click, { type: 'mouse', action: 'down', x: 120, y: 300, button: 'left' }, 'a mouse message keeps its coordinates and loses the element anchor (ids belong to the shared page)');
  const plain = Buffer.from(JSON.stringify({ type: 'mouse', action: 'up', x: 120, y: 300 }));
  assert.equal(sanitizeQueuedForOwnPage(plain), plain, 'a mouse message without an anchor is left as it is');
  const key = Buffer.from(JSON.stringify({ type: 'key', action: 'down', key: 'Enter' }));
  assert.equal(sanitizeQueuedForOwnPage(key), key, 'keys are kept');
  const scroll = Buffer.from(JSON.stringify({ type: 'scroll', x: 0, y: 900 }));
  assert.equal(sanitizeQueuedForOwnPage(scroll), scroll);
  assert.ok(sanitizeQueuedForOwnPage(Buffer.from('not json')).equals(Buffer.from('not json')), 'non-JSON is left alone');
  assert.equal(String(sanitizeQueuedForOwnPage(Buffer.from('[1,2]'))), '[1,2]');
});

test('v0.150: address prefixes for “shared viewing only on these addresses” compare hosts and whole path segments', () => {
  assert.equal(prefixMatches('http://www.example.com/', 'www.example.com'), true);
  assert.equal(prefixMatches('https://www.example.com/a/b', 'www.example.com'), true, 'no scheme: both schemes match');
  assert.equal(prefixMatches('http://www.example.com:8080/', 'www.example.com:8080'), true, 'a port is part of the host');
  assert.equal(prefixMatches('http://www.example.com/', 'www.example.com:8080'), false);
  assert.equal(prefixMatches('http://www.example.com/', 'https://www.example.com'), false, 'a scheme narrows it');
  assert.equal(prefixMatches('https://www.example.com/', 'https://www.example.com'), true);
  assert.equal(prefixMatches('http://www.example.com/news/2026/x.html', 'www.example.com/news'), true, '/news covers /news/x');
  assert.equal(prefixMatches('http://www.example.com/newsroom/', 'www.example.com/news'), false, 'but not /newsroom');
  assert.equal(prefixMatches('http://www.example.com/news', 'www.example.com/news/'), true, 'a trailing slash does not matter');
  assert.equal(prefixMatches('http://www.example.com/', 'news.example.com'), false, 'subdomains are other hosts');
  assert.equal(prefixMatches('http://www.example.com/', ''), false);
  assert.equal(prefixMatches('nope', 'www.example.com'), false);
  assert.equal(prefixMatches('http://www.example.com/', '/news'), false, 'a bare path is not a host');
});

test('v0.150: exit path lists cover a path, its subpaths and nothing else', () => {
  assert.deepEqual(normalizePathList('/login, /admin/* ,//evil, http://x/y, bad, /a\\b, /login/, /**'), ['/login', '/admin'], 'only single-slash paths; trailing slashes and wildcards are dropped; duplicates collapse');
  assert.deepEqual(normalizePathList(['/login/', '/app', '/login']), ['/login', '/app']);
  assert.deepEqual(normalizePathList(['/', '///', '*']), []);
  assert.deepEqual(normalizePathList(undefined), []);
  assert.deepEqual(normalizePathList(12), []);
  assert.deepEqual(normalizePathList('/' + 'a'.repeat(5) + '?x=1'), ['/' + 'a'.repeat(5) + '?x=1'], 'the list is only normalized; what matches a request is decided by pathListed');
  assert.equal(pathListed('/login', ['/login']), true);
  assert.equal(pathListed('/login/', ['/login']), true);
  assert.equal(pathListed('/login/oauth', ['/login']), true);
  assert.equal(pathListed('/loginx', ['/login']), false);
  assert.equal(pathListed('/admin/users', ['/login', '/admin']), true);
  assert.equal(pathListed('/', ['/login']), false);
  assert.equal(pathListed('/x', []), false);
});

// 可注入计时的登记处：用一个受控的计时器代替 setTimeout
function fakeTimers() {
  const timers = new Map(); let next = 1;
  return {
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    fire: () => { const pending = [...timers.values()]; timers.clear(); for (const t of pending) t.fn(); },
    pending: () => timers.size,
  };
}
const collector = () => { const got = []; return { got, relay: (d) => got.push(d), end: (why) => got.push('END:' + why) }; };
const snap = (html, css) => JSON.stringify({ type: 'dom-snapshot', html, ...(css ? { css } : {}) });
const patch = (n) => JSON.stringify({ type: 'dom-patches', ops: [{ n }] });

test('v0.150: the registry keeps one shared page per key, replays what was missed and relays live', () => {
  const T = fakeTimers(); const lines = []; const closed = []; const resnapped = [];
  const hostOf = (name) => ({ close: () => closed.push(name), resnapshot: () => resnapped.push(name) });
  const pages = createSharedPages({ logger: { log: (l) => lines.push(l) }, setTimeout: T.setTimeout, clearTimeout: T.clearTimeout, closeHost: (h, why) => h.close(why), resnapshot: (h) => h.resnapshot() });
  let spawned = 0;
  const spawn = () => { spawned++; return hostOf('h' + spawned); };
  const e1 = pages.acquire('k1', 'http://a.test/', spawn, 'http://a.test/');
  assert.equal(spawned, 1);
  assert.equal(pages.acquire('k1', 'http://a.test/', spawn), e1, 'the second viewer gets the page that already exists');
  assert.equal(spawned, 1);
  assert.deepEqual(pages.stats(), { pages: 1, viewers: 0 });
  // 第一张快照之前的输出留给之后来的人
  pages.publish(e1, JSON.stringify({ type: 'session', token: 'secret' }));
  pages.publish(e1, JSON.stringify({ type: 'meta', w: 800, h: 600 }));
  pages.publish(e1, JSON.stringify({ type: 'busy', text: 'x' }));
  pages.publish(e1, JSON.stringify({ type: 'error', msg: 'x' }));
  const a = collector();
  assert.equal(pages.join(e1, a), true);
  assert.deepEqual(a.got, [JSON.stringify({ type: 'meta', w: 800, h: 600 })], 'the viewer gets what came before the first snapshot; session-level messages (tokens, errors, busy notes) are never relayed');
  assert.equal(pages.viewerCount(e1), 1);
  // 首帧与之后的补丁
  pages.publish(e1, snap('<html>A</html>', 'body{}'));
  pages.publish(e1, patch(1));
  pages.publish(e1, patch(2));
  assert.equal(a.got.length, 4);
  // 后来的人：这一页的外观（v0.158）+ 整页快照（带样式）+ 之后的补丁
  const b = collector();
  pages.join(e1, b);
  assert.deepEqual(b.got, [JSON.stringify({ type: 'meta', w: 800, h: 600 }), snap('<html>A</html>', 'body{}'), patch(1), patch(2)], 'a late viewer first receives the look of the page, then the latest full snapshot and what changed after it');
  // 实时转发
  pages.publish(e1, patch(3));
  assert.equal(a.got.length, 5); assert.equal(b.got.length, 5);
  // 重拍不带样式（样式没变）：后来的人还没有样式，把样式补进去
  pages.publish(e1, JSON.stringify({ type: 'dom-snapshot', cssSame: true, html: '<html>B</html>' }));
  const c = collector();
  pages.join(e1, c);
  assert.deepEqual(c.got, [JSON.stringify({ type: 'meta', w: 800, h: 600 }), snap('<html>B</html>', 'body{}')], 'the replay starts again from the new snapshot (after the look of the page), with the stylesheet filled in');
  assert.equal(a.got.length, 6); assert.equal(b.got.length, 6);
  // 离开：还有别人在看，不计时
  pages.leave(e1, b);
  assert.equal(pages.viewerCount(e1), 2, 'a and c are still there');
  assert.equal(T.pending(), 0, 'nobody starts the idle clock while somebody is watching');
  pages.leave(e1, b);
  assert.equal(pages.viewerCount(e1), 2, 'leaving twice changes nothing');
  pages.leave(e1, a);
  assert.equal(pages.viewerCount(e1), 1);
  pages.leave(e1, c);
  assert.equal(pages.viewerCount(e1), 0);
  assert.equal(T.pending(), 1, 'the last viewer left: the idle clock starts');
  const d = collector();
  pages.acquire('k1', 'http://a.test/', spawn);
  assert.equal(T.pending(), 0, 'a new arrival cancels it');
  pages.join(e1, d);
  T.fire();
  assert.equal(closed.length, 0, 'the page is still watched, so it survives the clock');
  pages.leave(e1, d);
  T.fire();
  assert.deepEqual(closed, ['h1'], 'nobody is watching any more: the host page is closed');
  assert.equal(pages.stats().pages, 0);
  assert.equal(pages.join(e1, collector()), false, 'a closed page admits nobody');
  assert.ok(lines.some((l) => l.includes('page closed (idle')), lines.join('\n'));
  const e2 = pages.acquire('k1', 'http://a.test/', spawn, 'http://a.test/');
  assert.notEqual(e2, e1); assert.equal(spawned, 2, 'afterwards the address gets a fresh page');
  assert.equal(e2.url, 'http://a.test/');
});

// v0.158：后来的人先拿到这一页的外观——每种最新的一份（meta 按字段合并），补丁流里外观类的旧份不再放一遍；
// 宿主为自己走的那一遍（预滚）期间的滚动位置既不转给在看的人，也不留给后来的人
test('v0.158: the registry keeps the latest look of the page for late viewers, fills a partial meta in, and does not keep the host’s own walk', () => {
  const T = fakeTimers();
  const pages = createSharedPages({ logger: { log() {} }, setTimeout: T.setTimeout, clearTimeout: T.clearTimeout });
  const e = pages.acquire('k1', 'http://a.test/', () => ({ close() {}, resnapshot() {} }), 'http://a.test/');
  pages.publish(e, JSON.stringify({ type: 'meta', w: 800, h: 600, title: 'A', mode: 'dom', prod: true }));
  pages.publish(e, JSON.stringify({ type: 'location', url: '/one' }));
  pages.publish(e, snap('<html>A</html>', 'body{}'));
  const live = collector(); pages.join(e, live);
  // 首拍之后这一页自己变了：地址换了两回、标题换了一回；访客端调整窗口时引擎只带 w / h 重发 meta
  pages.publish(e, JSON.stringify({ type: 'location', url: '/two' }));
  pages.publish(e, JSON.stringify({ type: 'title', title: 'B' }));
  pages.publish(e, JSON.stringify({ type: 'meta', w: 1000, h: 700 }));
  pages.publish(e, JSON.stringify({ type: 'location', url: '/three' }));
  pages.publish(e, patch(1));
  assert.equal(live.got.length, 8, 'those watching get each of them live, in order');
  // 宿主为自己走的那一遍
  pages.mute(e);
  pages.publish(e, JSON.stringify({ type: 'scroll-sync', sx: 0, sy: 640, scrolls: [] }));
  pages.unmute(e);
  // 走完之后页面自己又动了两回：后来的人只要最后的位置，只要一次
  pages.publish(e, JSON.stringify({ type: 'scroll-sync', sx: 0, sy: 7, scrolls: [] }));
  pages.publish(e, JSON.stringify({ type: 'bg', bg: '#123456' }));
  pages.publish(e, JSON.stringify({ type: 'scroll-sync', sx: 0, sy: 0, scrolls: [] }));
  assert.equal(live.got.length, 11, 'those watching get each of them live, in order');
  const late = collector(); pages.join(e, late);
  const got = late.got.map((d) => JSON.parse(d));
  assert.deepEqual(got.map((m) => m.type), ['meta', 'location', 'title', 'dom-snapshot', 'dom-patches', 'bg', 'scroll-sync'], 'the look first (the latest of each kind, once), then the snapshot and what followed it, then one scroll position');
  assert.deepEqual(got[0], { type: 'meta', w: 1000, h: 700, title: 'A', mode: 'dom', prod: true }, 'a partial meta adds to what is known: the mode and the title are still there');
  assert.equal(got[1].url, '/three', 'the latest address, straight away');
  assert.equal(got[2].title, 'B', 'the latest title');
  assert.deepEqual(got[5], { type: 'bg', bg: '#123456' }, 'a page change that is not look (the background colour) is still replayed where it happened');
  assert.deepEqual(got[6], { type: 'scroll-sync', sx: 0, sy: 0, scrolls: [] }, 'one scroll position, the last one, after everything else');
  assert.ok(!live.got.some((d) => /"sy":640/.test(d)), 'those watching were not taken through the walk');
});

test('v0.150: the registry caps the viewers, asks for a new snapshot when too much was missed, and closes everything it owns', () => {
  const T = fakeTimers(); const closed = []; const resnapped = [];
  const pages = createSharedPages({ logger: { log() {} }, setTimeout: T.setTimeout, clearTimeout: T.clearTimeout, maxViewers: 2, maxTailBytes: 1000,
    closeHost: (h) => closed.push(h.name), resnapshot: (h) => resnapped.push(h.name) });
  const spawn = (e) => ({ name: e.key, close() {}, resnapshot() {} });
  const e = pages.acquire('k', 'l', spawn, 'http://a.test/');
  const a = collector(), b = collector(), c = collector();
  assert.equal(pages.join(e, a), true);
  assert.equal(pages.join(e, b), true);
  assert.equal(pages.join(e, c), false, 'the third viewer has to open a page of its own');
  assert.deepEqual(c.got, []);
  pages.publish(e, snap('<html>' + 'x'.repeat(600) + '</html>'));
  pages.publish(e, patch(1));
  assert.equal(resnapped.length, 0, 'the replay buffer is still short');
  pages.publish(e, JSON.stringify({ type: 'dom-patches', ops: 'y'.repeat(500) }));
  assert.deepEqual(resnapped, ['k'], 'once the replay buffer is too long the host is asked for a new snapshot');
  pages.publish(e, JSON.stringify({ type: 'dom-patches', ops: 'z'.repeat(500) }));
  assert.equal(resnapped.length, 1, '…and only once per snapshot');
  pages.publish(e, snap('<html>new</html>'));
  pages.publish(e, JSON.stringify({ type: 'dom-patches', ops: 'w'.repeat(900) }));
  assert.equal(resnapped.length, 1, 'the new snapshot emptied the buffer, so nothing more is requested yet');
  // 自己滚过的访客不跟着共用页面滚；预滚期间页面自己的滚动不转发
  pages.leave(e, b);
  const scrolled = Object.assign(collector(), { scrolled: true });
  assert.equal(pages.join(e, scrolled), true, 'a viewer who left frees the seat');
  const sync = JSON.stringify({ type: 'scroll-sync', sx: 0, sy: 300 });
  const count = (s) => s.got.filter((x) => x === sync).length;
  pages.publish(e, sync);
  assert.equal(count(a), 1, 'a viewer who has not scrolled follows the page');
  assert.equal(count(scrolled), 0, 'a viewer who scrolled on their own keeps their position');
  pages.mute(e);
  pages.publish(e, sync);
  assert.equal(count(a), 1, 'while the host pre-scrolls for lazy loading its scrolling is not relayed');
  pages.unmute(e);
  pages.publish(e, sync);
  assert.equal(count(a), 2);
  // frame 模式：订阅者的滚动要按操作算
  pages.publish(e, JSON.stringify({ type: 'mode', mode: 'frame' }));
  assert.equal(e.frame, true);
  pages.publish(e, JSON.stringify({ type: 'mode', mode: 'dom' }));
  assert.equal(e.frame, false);
  // 另一份共用页与它的订阅者
  const e2 = pages.acquire('k2', 'l2', spawn, 'http://a.test/k2');
  const z = collector();
  pages.join(e2, z);
  // 宿主结束：订阅者各自收到 closed；重复结束无副作用
  pages.hostEnded(e);
  assert.equal(a.got.filter((x) => x === 'END:closed').length, 1, 'a was told the page is gone');
  assert.equal(scrolled.got.filter((x) => x === 'END:closed').length, 1);
  assert.equal(c.got.filter((x) => x === 'END:closed').length, 0, 'the one who was refused never subscribed');
  assert.equal(z.got.filter((x) => x === 'END:closed').length, 0, 'the other page is not affected');
  pages.hostEnded(e);
  assert.deepEqual(closed, ['k']);
  assert.equal(pages.viewerCount(e), 0);
  pages.close();
  assert.equal(z.got.filter((x) => x === 'END:closed').length, 1, 'engine shutdown closes every shared page');
  assert.deepEqual(closed, ['k', 'k2']);
  assert.equal(pages.stats().pages, 0);
  assert.equal(T.pending(), 0);
  // 建不成宿主：这一份不登记，错误照原样抛出
  const boom = () => { throw new Error('no browser'); };
  assert.throws(() => pages.acquire('k3', 'l3', boom, 'http://a.test/'), /no browser/);
  assert.equal(pages.stats().pages, 0);
});

test('v0.150: shared viewing is off by default; the switch is a boolean or a host hook; the limits come from the host, then the environment', () => {
  const NAMES = ['XY_SHARED_PAGE', 'XY_SHARED_MAX_VIEWERS', 'XY_SHARED_IDLE_MS', 'XY_SHARED_PRESCROLL', 'XY_EXIT_PATHS'];
  const saved = NAMES.map((k) => process.env[k]);
  for (const k of NAMES) delete process.env[k];
  try {
    const off = normalizeOptions({ originUrl: 'http://localhost/' });
    assert.equal(off.sharedPage, false);
    assert.equal(off.sharedPageMaxViewers, 0, '0 = unlimited');
    assert.equal(off.sharedPageIdleMs, 30000);
    assert.equal(off.sharedPrescroll, true);
    assert.deepEqual(off.exitPaths, []);
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/', sharedPage: true }).sharedPage, true);
    const hook = () => true;
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/', sharedPage: hook }).sharedPage, hook, 'the host decides per address');
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/', sharedPage: false }).sharedPage, false);
    for (const value of ['yes', 1, {}, null, 0]) assert.throws(() => normalizeOptions({ originUrl: 'http://localhost/', sharedPage: value }), TypeError, String(value));
    process.env.XY_SHARED_PAGE = '1';
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/' }).sharedPage, true);
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/', sharedPage: false }).sharedPage, false, 'an explicit host option wins over the environment');
    process.env.XY_SHARED_PAGE = 'true';
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/' }).sharedPage, false, 'only the exact value 1 switches it on');
    delete process.env.XY_SHARED_PAGE;
    process.env.XY_SHARED_MAX_VIEWERS = '50'; process.env.XY_SHARED_IDLE_MS = '5000'; process.env.XY_SHARED_PRESCROLL = '0'; process.env.XY_EXIT_PATHS = '/login,/admin/*';
    const fromEnv = normalizeOptions({ originUrl: 'http://localhost/' });
    assert.equal(fromEnv.sharedPageMaxViewers, 50); assert.equal(fromEnv.sharedPageIdleMs, 5000); assert.equal(fromEnv.sharedPrescroll, false);
    assert.deepEqual(fromEnv.exitPaths, ['/login', '/admin']);
    const fromHost = normalizeOptions({ originUrl: 'http://localhost/', sharedPageMaxViewers: 20, sharedPageIdleMs: 1000, sharedPrescroll: 1, exitPaths: ['/signin'] });
    assert.equal(fromHost.sharedPageMaxViewers, 20, 'a host option wins over the environment'); assert.equal(fromHost.sharedPageIdleMs, 1000); assert.equal(fromHost.sharedPrescroll, true); assert.deepEqual(fromHost.exitPaths, ['/signin']);
    for (const k of NAMES) delete process.env[k];
    process.env.XY_SHARED_MAX_VIEWERS = '999999999'; process.env.XY_SHARED_IDLE_MS = 'abc'; process.env.XY_SHARED_PRESCROLL = '5';
    const outOfRange = normalizeOptions({ originUrl: 'http://localhost/' });
    assert.equal(outOfRange.sharedPageMaxViewers, 0); assert.equal(outOfRange.sharedPageIdleMs, 30000); assert.equal(outOfRange.sharedPrescroll, true, 'out of range or not a number falls back to the default');
    assert.equal(normalizeOptions({ originUrl: 'http://localhost/', sharedPageMaxViewers: -1, sharedPageIdleMs: 'x', sharedPrescroll: 2 }).sharedPageMaxViewers, 0, 'the same for host options');
  } finally { NAMES.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); }
});

test('v0.150: the gateway adapter keeps shared viewing off unless RBI_ENGINE_SHARED_PAGE=1, and can limit it to some addresses', () => {
  const start = adapterSource.indexOf("const sharedOn = envInt('RBI_ENGINE_SHARED_PAGE'");
  assert.ok(start > 0, 'the switch is read');
  const end = adapterSource.indexOf('\n', adapterSource.indexOf('const sharedPage = ', start));
  const build = new Function('process', 'envInt', 'shareableUrl', 'prefixMatches', adapterSource.slice(start, end) + '\nreturn sharedPage;');
  const helperHead = adapterSource.indexOf('function envInt(');
  const envInt = new Function('process', adapterSource.slice(helperHead, adapterSource.indexOf('\n}\n', helperHead) + 3) + '\nreturn envInt;');
  const hook = (env) => build({ env }, envInt({ env }), shareableUrl, prefixMatches);
  assert.equal(hook({}), false, 'off by default');
  assert.equal(hook({ RBI_ENGINE_SHARED_PAGE: '0' }), false);
  assert.equal(hook({ RBI_ENGINE_SHARED_PAGE: 'true' }), false);
  assert.equal(typeof hook({ RBI_OURS_SHARED_PAGE: '1' }), 'function', 'the helper that reads switches accepts the old RBI_OURS_ prefix for every name; harmless here, shared viewing never had an old name');
  const on = hook({ RBI_ENGINE_SHARED_PAGE: '1' });
  assert.equal(typeof on, 'function');
  assert.equal(on({ url: 'http://www.example.com/' }), true);
  assert.equal(on({ url: 'http://www.example.com/?a=1' }), false, 'a query string is not shared');
  assert.equal(on({ url: 'http://u:p@www.example.com/' }), false);
  const some = hook({ RBI_ENGINE_SHARED_PAGE: '1', RBI_ENGINE_SHARED_PAGE_ONLY: ' www.example.com , https://news.example.com/top ,,' });
  assert.equal(some({ url: 'http://www.example.com/x' }), true);
  assert.equal(some({ url: 'https://news.example.com/top/story' }), true);
  assert.equal(some({ url: 'http://news.example.com/top/story' }), false, 'the second entry is limited to https');
  assert.equal(some({ url: 'https://other.example.com/' }), false, 'addresses outside the list are not shared');
  assert.equal(some({ url: 'https://news.example.com/top/?q=1' }), false, 'and a query string is still excluded');
  assert.ok(adapterSource.includes('    sharedPage,\n    sharedPageMaxViewers: envInt(\'RBI_ENGINE_SHARED_MAX_VIEWERS\', 0, 0, 100000),'), 'the switch and the viewer limit reach the engine');
  assert.ok(adapterSource.includes("    sharedPageIdleMs: envInt('RBI_ENGINE_SHARED_IDLE_SECS', 30, 0, 3600) * 1000,"), '30 seconds after the last viewer leaves');
  assert.ok(adapterSource.includes("    sharedPrescroll: envInt('RBI_ENGINE_SHARED_PRESCROLL', 1, 0, 1) === 1,"), 'lazy-load pre-scroll on by default');
  assert.ok(adapterSource.includes("    exitPaths: String(process.env.RBI_ENGINE_EXIT_PATHS || '').split(',').map((s) => s.trim()).filter(Boolean),"), 'exit paths are passed through; the engine normalizes them');
});

test('v0.150: what the engine relays to viewers is page content plus notes about that page — never anything session-level', () => {
  for (const type of ['meta', 'location', 'title', 'dom-snapshot', 'dom-patches', 'sync-ready', 'busy']) assert.ok(RELAY_TYPES.has(type), type + ' is relayed');
  for (const type of ['session', 'error', 'sstats', 'fp-req', 'pong', 'dl', 'dlscroll', 'upload-begin', 'upload-end', 'download-begin', 'download-chunk', 'download-end', 'hello']) {
    assert.ok(!RELAY_TYPES.has(type), type + ' is session-level and stays with the host');
  }
  // 忙碌提示（共用页在排队、在恢复）说的是这份页面的事：实时转给此刻在看的人，但不进回放缓存
  const T = fakeTimers(); const notes = [];
  const pages = createSharedPages({ logger: { log() {} }, setTimeout: T.setTimeout, clearTimeout: T.clearTimeout });
  const e = pages.acquire('k', 'l', () => ({ close() {}, resnapshot() {} }), 'http://a.test/');
  const a = collector(); pages.join(e, a);
  pages.publish(e, JSON.stringify({ type: 'busy', text: '当前在线人数较多…' }));
  assert.equal(a.got.length, 1, 'somebody watching right now is told');
  pages.publish(e, snap('<html>x</html>'));
  const b = collector(); pages.join(e, b);
  assert.deepEqual(b.got, [snap('<html>x</html>')], 'somebody arriving later is not told about a queue that is already over');
});

test('v0.150: the engine wiring — viewers subscribe before the page gate, a host is never displaced while watched, an unwatched one goes first', () => {
  const subscribe = serverSource.indexOf('entry = sharedPages.acquire(share.key, share.label, (e) => spawnSharedHost(e, req, hello), share.url);');
  assert.ok(subscribe > 0, 'a viewer takes (or opens) the shared page');
  const gate = serverSource.indexOf('if (!(await admitLivePage(ws, liveRec))) {', subscribe); // 订阅之后的第一次：主流程里的名额闸门（复活链里还有一处，在前面）
  assert.ok(gate > subscribe, '…before the page gate, so a viewer who keeps looking never takes a page slot');
  assert.ok(serverSource.includes("const SHARED_ON = config.sharedPage === true || typeof config.sharedPage === 'function';"), 'nothing is registered unless the host switched it on');
  assert.ok(serverSource.includes("canEvict: () => sharedHost ? liveRec.isEmptyShared() : pageReady"), 'a host is displaced only when nobody is watching');
  assert.ok(serverSource.includes("isEmptyShared: () => sharedHost === true && !dead && pageReady && !!page && !pageEvicted && !evicting && !domStarting && sharedPages.viewerCount(ws.__xySharedEntry) === 0,"), '“nobody is watching” is read from the registry at that moment');
  assert.ok(serverSource.includes("canYield: (minIdleMs) => !sharedHost && ws.readyState === 1"), 'a host is never yielded for memory, however long nobody typed');
  assert.ok(serverSource.includes("yield: () => (sharedHost ? closeSharedHost() : evictPage('idle')),"), 'displacing a host closes it whole; a viewer page keeps its session');
  assert.ok(serverSource.includes("if ((livePages.size >= MAX_LIVE_PAGES || memoryNoRoom(rec)) && closeEmptySharedHost()) continue;"), 'a waiting session first closes an unwatched shared page');
  assert.ok(serverSource.includes("if (sharedHost || !(config.sessionIdleEvictMs > 0) || dead) return;"), 'a host page is not released for “no input for a long time”: it never receives input by design');
  const eligible = serverSource.slice(serverSource.indexOf('const sharedEligible = (hello, spec) => {'), serverSource.indexOf('  try {\n    // v0.137 宿主钉给本会话浏览器的启动参数与分组键'));
  assert.ok(eligible.includes('try { extra = sessionExtraOrigins(req); } catch (e) { extra = []; }'), "the host's external origins are registered on the viewer's own cookie before it subscribes (otherwise CDN images in the shared snapshot are 403)");
  assert.ok(eligible.includes('if (!hello || typeof hello !== \'object\' || hello.__xyJoin === 1) return null;'), 'another tab joining a session does not subscribe');
  assert.ok(eligible.includes('if (!requestAllowed(u.href, new Set([u.origin]))) return null;'), 'only addresses the session may open are shared');
  const hostBranch = serverSource.slice(serverSource.indexOf('if (sharedPages && DEFAULT_MODE === \'dom\' && sharedHost) {'), serverSource.indexOf('} else if (sharedPages && DEFAULT_MODE === \'dom\') {'));
  assert.ok(hostBranch.includes("ws.emit('message', Buffer.from(JSON.stringify(ws.__xySharedHello || {})), ws.socket);"), 'the host is handed the first viewer hello when it reaches the point of taking one');
  assert.ok(!hostBranch.includes('join('), 'and then builds its page: it never subscribes to the page it is showing (the first version did, and waited there forever)');
  assert.ok(serverSource.includes('const hostReq = Object.create(req);\n  hostReq.xyAssetGrant = { key: null, origins: new Set() };'), "the host does not register asset origins on the first viewer's cookie");
  assert.ok(serverSource.includes("ws.once('close', () => sharedPages.hostEnded(entry));"), 'however the host session ends, the shared page is closed and viewers are told');
  assert.ok(serverSource.includes("if (sharedWatch && sharedPeekMessage(sharedWatch, raw)) return;"), "a viewer's looking-only messages are handled before the command queue");
  assert.ok(serverSource.includes('await restoreSharedView(page, sharedFrom);'), 'a viewer who acted gets a page of its own at the position they were looking at');
  const restore = serverSource.indexOf('async function restoreSharedView(page, pos) {');
  assert.ok(restore > 0 && serverSource.slice(restore, serverSource.indexOf('\n}\n', restore)).includes('for (let y = 0, n = 0; y < p.sy && n < 80; y += step, n++)'), 'it walks down to that position so lazy content above has loaded, instead of jumping');
  assert.ok(serverSource.includes("sendJson({ type: 'busy', text: '正在为你打开页面…', keep: 1 });"), 'the “opening a page for you” note carries keep: the client must not cut input off (a click’s release usually arrives after it)');
  assert.ok(serverSource.includes("if (sharedFrom) { sharedFrom = null; sharedForking = false; sendJson({ type: 'busy', text: '' }); }"), 'the note is lifted when the page is ready');
  const client = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');
  const busyHandler = client.slice(client.indexOf("if (j.type === 'busy') {"), client.indexOf("if (j.type === 'mode') { setMode(j.mode);"));
  assert.ok(busyHandler.includes("if (j.keep) { softNote = String(j.text || ''); m('connectionNotice').hidden = !softNote; m('connectionText').textContent = softNote; m('newSession').hidden = true; }"), 'a keep note is shown without going through availability(false)');
  assert.ok(busyHandler.includes("else { softNote = ''; if (j.text) availability(false,"), 'an ordinary busy note still cuts input off, as before');
  assert.ok(client.includes("m('connectionNotice').hidden = online && !softNote; m('connectionText').textContent = online ? softNote : (text || '');"), 'while online the keep note stays on top of the notice bar; a disconnect takes it over');
  assert.ok(serverSource.includes('if (sharedPages) sharedPages.close();'), 'engine shutdown closes every shared page with its host');
});

test('v0.151: a viewer who is forking (their own page is being built, they still watch) does not keep the shared page alive', () => {
  const T = fakeTimers();
  const pages = createSharedPages({ logger: { log() {} }, setTimeout: T.setTimeout, clearTimeout: T.clearTimeout, closeHost: (h) => h.close() });
  const e = pages.acquire('k', 'l', () => ({ close() {} }), 'http://a.test/');
  const a = collector(); const b = collector(); const c = collector();
  assert.ok(pages.join(e, a) && pages.join(e, b) && pages.join(e, c));
  assert.equal(pages.viewerCount(e), 3);
  b.forking = true; c.forking = true;
  assert.equal(pages.viewerCount(e), 1, 'the one who is still only looking keeps the page');
  a.forking = true;
  assert.equal(pages.viewerCount(e), 0, 'everybody is forking: the page may give way to a session that is waiting');
  pages.publish(e, patch(1));
  assert.equal(b.got.length, 1, '…but forking viewers still get what the page sends, until their own page is up');
  pages.leave(e, b); pages.leave(e, c);
  assert.equal(pages.viewerCount(e), 0);
  pages.leave(e, a);
  assert.equal(T.pending(), 1, 'the last one gone: the idle clock starts');
});

test('v0.151: the engine wiring — a forking viewer keeps watching until their own first frame, the page gate’s note does not cut input, an unwatched host gives up its pool slot', () => {
  assert.ok(serverSource.includes("if (outcome !== 'fork' || dead || ws.readyState !== 1) sharedPages.leave(entry, sub);"), 'on a fork the viewer is not unsubscribed');
  assert.ok(serverSource.includes("sub.forking = true; sharedHold = { entry, sub }; sharedForking = true;"), '…marked as forking and held');
  const frame = serverSource.slice(serverSource.indexOf('await restoreSharedView(page, sharedFrom);'), serverSource.indexOf("sendJson({ type: 'meta', w: viewW, h: viewH, title: ttl"));
  assert.ok(frame.includes('releaseSharedHold();'), 'the hold is released right before the viewer’s own page sends its first message — nothing of the shared page can follow it');
  assert.equal(serverSource.split('releaseSharedHold();').length - 1, 2, 'released in exactly two places: the viewer’s own first frame, and the visitor leaving');
  const endWait = serverSource.slice(serverSource.indexOf('const releaseSharedHold = () => {'), serverSource.indexOf("let setupStage = 'browser';"));
  assert.ok(endWait.includes("try { sharedPages.leave(h.entry, h.sub); } catch (e) {}") && endWait.includes("releaseSharedHold(); };"), 'a visitor who leaves while forking is unsubscribed as well');
  assert.ok(serverSource.includes("notifyBusy: () => sendJson(sharedForking ? { type: 'busy', text: '正在为你打开页面…', keep: 1 } : { type: 'busy', text: '当前在线人数较多，正在排队恢复页面…' })"), 'the page gate’s note for a forking viewer keeps input flowing and does not talk about restoring a page');
  // 实例池：满租时要等，没人看的共用页不占着上下文
  assert.equal(serverSource.split('browserPool.acquire(').length - 1, 1, 'the pool is only ever taken through acquirePooled');
  const pooled = serverSource.slice(serverSource.indexOf('const acquirePooled = (group) =>'), serverSource.indexOf('const takePooled = () =>'));
  assert.ok(pooled.includes("if (typeof browserPool.hasFree === 'function' && !browserPool.hasFree(group)) closeEmptySharedHost();"), 'after waiting a second with no free slot, an unwatched shared page gives up its context');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'lib', 'browser-pool.js'), 'utf8').includes("hasFree: (key = '') => !!pickTenantable(key),"), 'the pool can say whether there is a free slot right now');
  // 稳定期预占：装载完就不必留半个
  const reserve = serverSource.slice(serverSource.indexOf('reserveNow: () => {'), serverSource.indexOf('isProvisional: () => {'));
  assert.ok(reserve.includes("if (now - pageReadyAt > (mode === 'dom' ? DOM_PAGE_SETTLE_MS : PAGE_SETTLE_MS)) return 0;"), 'the settle time is still the upper bound');
  assert.ok(reserve.includes("if (!sharedHost && DOM_PAGE_RESERVE_LOADED < DOM_PAGE_RESERVE_SETTLING && docLoadedAt && now - Math.max(docLoadedAt, pageReadyAt) >= DOM_LOAD_GRACE_MS) return DOM_PAGE_RESERVE_LOADED;"), 'a dom page that is not painted keeps only a quarter of the reserve once its document has loaded — never a shared host');
  assert.equal(serverSource.split('trackDocLoad(page);').length - 1, 2, 'load is tracked where every session page passes — taken from the pool, newly opened or a warm page — and on the page a revival builds');
  const track = serverSource.slice(serverSource.indexOf('const trackDocLoad = (p) => {'), serverSource.indexOf('\n  };', serverSource.indexOf('const trackDocLoad = (p) => {')));
  assert.ok(track.includes("p.on('domcontentloaded', () => { docLoadedAt = 0; })") && track.includes("p.on('load', () => { docLoadedAt = Date.now(); })"), 'a new document starts at DOMContentLoaded and is loaded at its load event');
  assert.ok(!track.includes('framenavigated'), 'not on “navigated”: a page script rewriting the address (pushState / replaceState) fires that too without changing the document');
  assert.ok(serverSource.includes("if (!page) page = poolHandle ? await openPage(poolHandle.context) : await openPage(b);\n    trackDocLoad(page);"), 'attached right after the point where every session page exists (the first version did it only in the branch for pages opened there — never reached with the pool)');
  // 建页面不排在“找渲染进程”的队列后面
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'lib', 'renderer-tracker.js'), 'utf8').includes('openTracked(target) { return target.newPage(); },'), 'opening a page does not queue behind the renderer identification');
});
