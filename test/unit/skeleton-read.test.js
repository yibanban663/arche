'use strict';
// 收 DOM 的服务里“只要骨架”的那一回（collect { id: 0, skel: true }；RBI_PRECHECK_SKEL 开着时边缘才说，缺省关；见 service/channel.js 的 collect）。引擎是替身，不开浏览器。
//   接着他留着的那一页：它是冻着的，不会变。边缘先问一回骨架——页面回到他手上那一副（元素次序和上一张一样、也没有数据在途），就是上一张的骨架，不拍；
//   别的样子拍现在这一张，只把骨架带回去，正文不传。对不上边缘隔一小会儿再问：从上一回读起页面没再动过，就不再拍、还是上一回的答案。
//   为骨架拍的那一张不记成“最近的一张”、也不发给边缘：之后等静止再拍的那一回照旧拿到新的一张（不然那一回会被说成“没动过”，边缘拿旧的一张去对）
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureChannel } = require('../../service/channel');
const shape = require('../../edge/lib/shape.js');

const tick = () => new Promise((r) => setImmediate(r));
const REST = '<!doctype html><html><head><title>t</title></head><body><nav><a href="/a">a</a><a href="/b">b</a></nav><main><p class="x">one</p><p>two</p><p>three</p></main></body></html>';
const BUSY = '<!doctype html><html><head><title>t</title></head><body><nav><a href="/a">a</a><a href="/b">b</a></nav><main><p class="x">one</p><p>two</p><p>three</p><div class="loading">loading</div></main></body></html>';
const OTHER = '<!doctype html><html><head><title>t</title></head><body><nav><a href="/a">a</a></nav><main><p class="x">one</p></main></body></html>';

// 替身：他留着的、停在要的这条路径上的一页。state.sig：此刻的元素次序是哪一副（kept = 和上一张一样）；state.quiet：上一张之后没做过操作、没有数据请求在途或者刚回来；
//   now：拍出来是哪一份（一回一份，用完了用最后一份）；moveDuring：拍的中途页面变成另一副；fail：拍不成
async function kept(opts) {
  const o = opts || {};
  const state = o.state || { sig: 'kept', quiet: true };
  const now = [].concat(o.now || [BUSY]);
  const shot = { path: '/a', title: 't', html: REST, css: '' };
  const sess = { reused: true, shotPath: '/a', lastShot: shot, shotSig: 'kept', skelSig: null, skelLast: null, taken: 0, settled: 0, closed: 0 };
  sess.at = () => true;
  sess.lastSnapshot = () => shot;
  sess.shotQuiet = () => !!state.quiet;
  sess.pageSig = async () => state.sig;
  sess.unchangedSinceShot = async () => sess.shotQuiet() && (await sess.pageSig()) === sess.shotSig;
  sess.skeletonShot = async function () { this.taken++; if (o.fail) throw new Error('snapshot returned no document'); const html = now.length > 1 ? now.shift() : now[0]; if (o.moveDuring) state.sig = o.moveDuring; return html; }; // moveDuring：拍的中途页面变成了另一副
  sess.settle = async function () { this.settled++; return 'quiet'; };
  sess.snapshot = async function () { this.lastShot = Object.assign({}, shot, { html: BUSY }); return this.lastShot; };
  sess.act = async () => true;
  sess.keep = async () => true;
  sess.close = async function () { this.closed++; };
  const ch = new CaptureChannel({ open: async () => sess, close: async () => {} }, async () => null);
  const got = [];
  ch.onmessage = (m) => got.push(m);
  ch.message({ type: 'hello', path: '/a', collector: { sid: 's', job: 'j2', storage: {}, again: true } });
  await tick(); await tick();
  assert.deepEqual(got.map((m) => m.type), ['dom-snapshot', 'sync-ready'], 'he kept this page: its last picture is the first one, nothing opened again');
  got.length = 0;
  const ask = async (extra) => { ch.message(Object.assign({ type: 'collect', id: 0, wait: 200 }, extra || {})); await tick(); await tick(); return got[got.length - 1]; };
  return { ch, sess, got, ask };
}

test('what a skeleton is (the edge’s own function, the same one the collector uses): tags only, same neighbours count once, no attributes, no text', () => {
  assert.equal(shape.skelOfHtml(REST), 'html(head(title),body(nav(a),main(p)))');
  assert.equal(shape.skelOfHtml(BUSY), 'html(head(title),body(nav(a),main(p,div)))');
  assert.equal(shape.skelOfHtml(OTHER), 'html(head(title),body(nav(a),main(p)))', 'a row fewer does not change it');
});

test('the page he kept is what he has — the order of its elements is that of its last picture and nothing came back in between: the skeleton of that picture goes back, nothing is taken, no document is sent', async () => {
  const k = await kept();
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 0, 'nothing taken: the page is frozen, that picture is what it looks like');
  assert.deepEqual(k.got.map((x) => x.type), ['collect-done'], 'one answer, no document');
  assert.equal(m.settled, 'skel');
  assert.equal(m.skel, shape.skelOfHtml(REST), 'the skeleton of the picture he kept');
  assert.equal(m.html, undefined, 'the document stays here');
  assert.equal(typeof m.ms, 'number', 'how long that took goes along (a number)');
});

test('it is another picture now: one is taken as the page is and only its skeleton goes back — nobody waited for the page to be still', async () => {
  const k = await kept({ state: { sig: 'moved', quiet: true } });
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 1, 'one picture, as it is now');
  assert.equal(k.sess.settled, 0, 'nobody waited for the page to be still');
  assert.deepEqual(k.got.map((x) => x.type), ['collect-done'], 'no document sent');
  assert.equal(m.skel, shape.skelOfHtml(BUSY), 'the skeleton of the page as it is now');
});

test('asked again and it has not moved since that was read: nothing is taken, the same skeleton goes back', async () => {
  const k = await kept({ state: { sig: 'moved', quiet: true } });
  await k.ask({ skel: true });
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 1, 'still one picture: the page is as it was when it was read');
  assert.equal(m.skel, shape.skelOfHtml(BUSY));
});

test('asked again and it has moved again since: a new picture is taken and its skeleton goes back', async () => {
  const st = { sig: 'moved', quiet: true };
  const k = await kept({ state: st, now: [BUSY, OTHER] });
  await k.ask({ skel: true });
  st.sig = 'moved2';
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 2, 'a new picture: the page is not what it was when it was read');
  assert.equal(m.skel, shape.skelOfHtml(OTHER));
});

test('it moved while that picture was being taken: what was read is not remembered as “the page as it is” — asked again, a new picture is taken', async () => {
  const st = { sig: 'moved', quiet: true };
  const k = await kept({ state: st, now: [BUSY, REST], moveDuring: 'moved2' });
  await k.ask({ skel: true });
  assert.equal(st.sig, 'moved2');
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 2, 'taken again');
  assert.equal(m.skel, shape.skelOfHtml(REST));
});

test('asked again and it is back to what he has, nothing having come back in between: the skeleton of the picture he kept goes back, nothing is taken', async () => {
  const st = { sig: 'moved', quiet: true };
  const k = await kept({ state: st });
  await k.ask({ skel: true });
  st.sig = 'kept';
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 1, 'nothing more taken');
  assert.equal(m.skel, shape.skelOfHtml(REST));
});

test('the order of the elements is that of his picture, but a request of the page has just come back: that picture is not “the page right now” — one is taken', async () => {
  const st = { sig: 'moved', quiet: true };
  const k = await kept({ state: st, now: [BUSY, REST] });
  await k.ask({ skel: true });
  st.sig = 'kept'; st.quiet = false;
  const m = await k.ask({ skel: true });
  assert.equal(k.sess.taken, 2, 'a picture is taken, the kept one is not used');
  assert.equal(m.skel, shape.skelOfHtml(REST), 'it happens to be the same picture now');
});

test('the picture cannot be taken: answered without a skeleton and nothing happens to the page (the edge asks for a settled one, as before)', async () => {
  const k = await kept({ state: { sig: 'moved', quiet: true }, fail: true });
  const m = await k.ask({ skel: true });
  assert.deepEqual(k.got.map((x) => x.type), ['collect-done'], 'no error: the capture goes on');
  assert.equal(m.settled, 'skel');
  assert.equal(m.skel, undefined, 'no skeleton came with it');
  assert.equal(k.sess.closed, 0, 'the page is not closed');
});

test('the picture taken for the skeleton is not the last one and is not sent: the ask that follows (a settled one, as before) still gets a new picture', async () => {
  const k = await kept({ state: { sig: 'moved', quiet: true } });
  await k.ask({ skel: true });
  assert.equal(k.sess.lastShot.html, REST, 'the picture he kept is still the last one');
  k.got.length = 0;
  const m = await k.ask(); // 照旧的那一回：等页面静止再拍一张
  assert.deepEqual(k.got.map((x) => x.type), ['dom-snapshot', 'collect-done'], 'a new picture, with its document, goes to the edge');
  assert.equal(k.got[0].html, BUSY);
  assert.equal(m.settled, 'quiet');
  assert.equal(m.skel, undefined, 'an ordinary answer: no skeleton on it');
  assert.equal(k.sess.settled, 1);
});
