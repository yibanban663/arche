'use strict';
// v0.120 滚动回传治理的不变量（读源码断言，与仓库里其它修复类测试同一做法）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), client = rd('client/index.html'), input = rd('lib/input.js'), helpers = rd('lib/page-helpers.js');

test('v0.120: the server follows a client scroll instantly (a smooth-scrolling origin no longer lags behind)', () => {
  // 源站开了 scroll-behavior:smooth 时 scrollTo / scrollTop 赋值会走动画：实测客户端停在 3840 后
  // 服务端还要追 1 秒，期间的 ping 全是滞后回声。即时跟随把这些回声从源头去掉。
  assert.ok(input.includes("window.scrollTo({ left: x, top: y, behavior: 'instant' })"), 'the page scroll bypasses scroll-behavior: smooth');
  assert.ok(input.includes("el.scrollTo({ top, left, behavior: 'instant' })"), 'the container scroll bypasses scroll-behavior: smooth');
  assert.ok(!input.includes('try { window.scrollTo(x, y); } catch (e) {}'), 'the old plain scrollTo is gone');
});

test('v0.120: a rebuilt mirror re-displays its box so the wheel reaches the iframe (not the outer page)', () => {
  // 合成器对“内容在 0x0 时写入、还没按真实尺寸排过帧”的 iframe 的滚动命中判定会停在旧状态：滚轮被
  // 交给外层页面。实测只有 display 同步切换或独立合成层能刷新；visibility/opacity 无效。
  const build = client.slice(client.indexOf('function buildMirror('), client.indexOf('function buildMirror(') + 6000);
  const written = build.indexOf('else doc.body.innerHTML = safeHtml;');
  const toggle = build.indexOf('requestAnimationFrame(() => requestAnimationFrame(() => {');
  assert.ok(build.includes("boxEl.style.display = 'none'; void boxEl.offsetWidth; boxEl.style.display = '';"), 'the box is re-displayed synchronously inside the deferred callback');
  const bodyAssigned = build.indexOf('mirrorBody = doc.body;');
  assert.ok(written > 0 && toggle > written, 'the display toggle follows the content write inside buildMirror');
  assert.ok(bodyAssigned > toggle, 'the toggle runs before the focus restore that follows the rebuild');
  assert.ok(build.includes("if (boxEl && boxEl.style.display !== 'none')"), 'a box that is still hidden is left alone');
});

test('v0.120: pings that echo recent client reports are dropped, and no forced ping right after a client scroll', () => {
  // 每秒一次的兜底 ping 带 force：此前只受"与最新键相同"的去重保护，客户端刚滚过时它带着
  // 落后位置回到镜像，镜像无条件写回 = 突然被拽回一点。
  assert.ok(helpers.includes('force: !!force })'), 'the page hook passes the forced flag');
  assert.ok(server.includes("let lastClientScrollAt = 0; let scrollEchoKeys = [];"), 'echo state is declared next to the scroll key');
  assert.ok(server.includes('scrollEchoKeys.push({ key: lastScrollKey, t: lastClientScrollAt });'), 'client scroll reports are remembered');
  assert.ok(server.includes('if (scrollEchoKeys.some((k) => k.key === key)) return;'), 'a position the client reported in the last 2 s is an echo');
  assert.ok(server.includes('if (st && st.force && nowPing - lastClientScrollAt < 1500) return;'), 'no forced ping within 1.5 s after a client scroll');
});

test('v0.120: iframe-mode scroll reports mark local activity, report the final position and carry the page position', () => {
  const start = client.indexOf('const noteLocalScroll = () =>');
  assert.ok(start > 0, 'the local-activity helper exists');
  const block = client.slice(start, start + 6000);
  const pageListener = block.slice(block.indexOf("mirrorRoot.addEventListener('scroll', (e) => {\n          if (frameMode || e.target !== mirrorRoot"));
  const innerListener = block.slice(block.indexOf("if (frameMode) return; // frame：内部滚动由服务端差分回传"));
  assert.ok(pageListener.includes('noteLocalScroll();'), 'the page scroll listener marks local activity');
  assert.ok(pageListener.includes('reportScrollLater(se, '), 'the page scroll listener has a trailing report');
  assert.ok(innerListener.includes('noteLocalScroll(); t.__xyLocalAt = Date.now();'), 'the container listener marks the container as locally scrolled');
  assert.ok(innerListener.includes('reportScrollLater(t, sendInner);'), 'the container listener has a trailing report');
  assert.ok(innerListener.includes('const se = mirrorRoot.scrollingElement;'), 'the container report carries the mirror document page position');
  assert.ok(!innerListener.includes("const msx = document.getElementById('mirrorScroll');"), 'the outer #mirrorScroll (always 0 in iframe mode) is no longer used');
});

test('v0.120: a scroll-sync never writes back into a container that was just scrolled locally', () => {
  const handler = client.slice(client.indexOf("if (j.type === 'scroll-sync') {"), client.indexOf("if (j.type === 'scroll-sync') {") + 3000);
  assert.ok(handler.includes('if (el.__xyLocalAt && Date.now() - el.__xyLocalAt < 450) continue;'), 'per-container local-activity guard');
  assert.ok(handler.includes("el.scrollTo({ top, left, behavior: 'instant' })"), 'the write-back is instant');
  assert.ok(handler.includes('el.__xySync = true;'), 'the write-back is flagged so it is not reported back as a user scroll');
});

test('v0.120c: restoring container positions from a snapshot never pulls back a container that was just scrolled', () => {
  const at = client.indexOf('if (Array.isArray(j.scrollers)) {');
  const restore = client.slice(at, at + 900);
  assert.ok(restore.includes('if (el.__xyLocalAt && Date.now() - el.__xyLocalAt < 450) continue;'), 'a container scrolled locally in the last 450 ms is left alone');
  assert.ok(restore.includes('window.__xyLocalScroll.get('), 'after a rebuild the client\'s last local position wins over a possibly stale server position');
  assert.ok(client.includes('w.__xyLocalScroll.set(sid, { top: Math.round(t.scrollTop), left: Math.round(t.scrollLeft), at: Date.now() });'), 'local positions are recorded by the container scroll listener');
});

test('v0.179: a wheel that scrolls locally marks local activity at once — before the scroll event is dispatched', () => {
  // 此前只在滚动事件里打标记：从位置真的变了、到滚动事件派发到监听之间，服务端每秒一次的兜底位置上报带着旧位置到了，
  // 镜像就被拽回去（见 scroll-stale-sync.test.js）。转给源站的滚轮不打：源站页面随后自己的滚动要同步过来。
  const from = client.indexOf('const armLocalScroll = () => {');
  assert.ok(from > 0, 'the helper exists');
  const fn = client.slice(from, from + 700);
  assert.ok(fn.includes("const m = document.getElementById('mirrorScroll');"), 'the mark lives on the same element the scroll-sync handler reads');
  assert.ok(fn.includes('const t0 = Date.now(), was = m.__xyLocalAt;'), 'the previous mark is kept');
  assert.ok(fn.includes('armTimer = setTimeout(() => { armTimer = 0; if (m.__xyLocalAt === t0) m.__xyLocalAt = was; }, 300);'), 'the provisional mark is withdrawn when no scroll event follows within 300 ms');
  const fw = client.slice(client.indexOf('const forwardWheel = (doc) => {'), client.indexOf('forwardWheel(mirrorRoot); // v0.121'));
  const arm = fw.indexOf('if (hit) armLocalScroll();'), ret = fw.indexOf('if (hit) return;'), fwd = fw.indexOf("send({ type: 'mouse', action: 'wheel'");
  assert.ok(arm > 0 && arm < ret && ret < fwd, 'only the locally scrollable case arms the mark; the forwarded wheel does not');
  assert.equal((fw.match(/armLocalScroll\(\)/g) || []).length, 1, 'the mark is armed in exactly one place in the wheel forwarder');
});

test('v0.179: the engine compares the scroll positions reported by the client and by the page in the same written form', () => {
  // 访客端上报的 inner 条目是 {id, top, left}，页面上报的 scrollers 条目还带 path：此前直接比 JSON，内部有滚动容器的页面上
  // 永远对不上，兜底上报每秒都发。现在只比页面位置和各容器的编号与位置（与顺序无关）。
  const m = /const scrollKeyOf = \(x, y, list\) => \{[\s\S]*?\n  \};/.exec(server);
  assert.ok(m, 'the key helper exists');
  const key = new Function('return (' + m[0].replace('const scrollKeyOf = ', '').replace(/;\s*$/, '') + ');')();
  assert.equal(key(0, 300, [{ id: 7, top: 120, left: 0 }]), key(0, 300, [{ id: 7, path: '0/1/2', top: 120, left: 0 }]), 'the client report and the page report of the same position have the same key');
  assert.equal(key(0, 0, [{ id: 2, top: 5, left: 0 }, { id: 1, top: 0, left: 3 }]), key(0, 0, [{ id: 1, top: 0, left: 3 }, { id: 2, top: 5, left: 0 }]), 'the order of the containers does not matter');
  assert.equal(key(0, 0, [[3, 40, 0]]), key(0, 0, [{ id: 3, top: 40, left: 0 }]), 'the old tuple form of the client report reads the same');
  assert.notEqual(key(0, 0, [{ id: 1, top: 5, left: 0 }]), key(0, 0, [{ id: 1, top: 6, left: 0 }]), 'a container at another position is another key');
  assert.notEqual(key(0, 1, []), key(0, 2, []), 'the page position is part of the key');
  assert.equal(key('x', null, 'nope'), '0,0|[]', 'junk from a client is tolerated');
  assert.equal(key(0, 0, [null, 5, { top: 1 }]), '0,0|[]', 'entries without an id are left out');
  assert.ok(server.includes('lastScrollKey = scrollKeyOf(m.x, m.y, m.inner);'), 'the client report is keyed with it');
  assert.ok(server.includes('const key = scrollKeyOf(st.sx, st.sy, st.scrollers);'), 'the page report is keyed with it');
  assert.ok(!server.includes('JSON.stringify(st.scrollers || [])') && !server.includes('JSON.stringify(m.inner || [])'), 'the two sides are no longer compared as raw JSON');
});
