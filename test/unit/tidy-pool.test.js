'use strict';
// 净化放进 worker 线程池（edge/lib/tidy-pool.js、tidy-worker.js；边缘开着 RBI_SANITIZE_WORKERS 才用，缺省关着）。不开浏览器，数据都是合成的。
//   核对：线程里做的和主线程上做的一模一样；线程忙着的时候主线程不被占着；线程死了，手上那一页回到主线程上做、再起一个线程接着用
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const clean = require('../../edge/lib/clean');
const scrub = require('../../edge/lib/scrub');
const { createTidyPool } = require('../../edge/lib/tidy-pool');

const ORIGIN = 'https://origin.example';
const TEST_WORKER = path.join(__dirname, 'support', 'pool-worker.js'); // 会按吩咐慢一点、按吩咐死掉的那个（做的是同一个净化）
const base = { css: '.a{color:red} .b{background:url(https://elsewhere.example/x.png)}', docAttrs: 'lang=&quot;en&quot;', bodyClass: 'page', bodyStyleAttr: 'margin:0', docStyle: '', bodyAttrs: '', docType: '<!DOCTYPE html>' };
const PAGES = [
  Object.assign({ title: 'Projects', html: '<h1>Projects</h1><a href="/projects/12" onclick="x()">one</a><form action="https://elsewhere.example/"><input id="q" placeholder="Filter"><button type="submit">Search</button></form><svg><rect fill="url(#g)"></rect><use href="#i"></use></svg>' }, base),
  Object.assign({ title: 'Dirty', html: '<script>alert(1)</script><p>Before</p><iframe src="/local"></iframe><img src="https://elsewhere.example/p.png"><img srcset="https://elsewhere.example/a.png 1x, /m/b.png 2x"><div style="background:url(https://elsewhere.example/bg.png);color:blue">t</div><style>.x{behavior:url(/x.htc)} .y{color:green}</style><p>After &lt;b&gt; 5 &amp; 6</p>' }, base),
  Object.assign({ title: 'See https://origin.example/x for more', html: '<p>Link: <a href="https://origin.example/y">https://origin.example/y</a> and <span title="https://origin.example/z">https://origin.example/z</span></p><p>' + 'text '.repeat(400) + '</p>' }, base),
  Object.assign({ title: 'Big', html: Array.from({ length: 3000 }, (_, i) => '<tr><td>row ' + i + '</td><td class="c">x</td></tr>').join('') }, base),
];
PAGES[0].note = () => 'a function must not have to travel to a thread'; // 页面对象上别的字段（函数一类的）不进线程
const plain = (p) => JSON.stringify(p);
const sameAsMain = (page, on) => plain(clean.page(page, { scrub: on ? scrub.make(ORIGIN) : null }));
// work 跑的这一段里主线程最长被挡了多久（每 5 毫秒看一次表；收尾时把最后那一段也算上——主线程被挡住的时候表是走不了的）
const beat = async (work) => {
  let max = 0, last = Date.now();
  const timer = setInterval(() => { const now = Date.now(); max = Math.max(max, now - last); last = now; }, 5);
  try { const value = await work(); return { max: Math.max(max, Date.now() - last), value }; }
  finally { clearInterval(timer); }
};
const spin = (ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms); /* 原地忙 */ };

test('what a thread gives back is exactly what the main thread gives: every kind of page, with the text scrub on and off', { timeout: 60000 }, async () => {
  for (const on of [true, false]) {
    const pool = createTidyPool({ size: 2, origin: ORIGIN, scrubOrigin: on });
    for (const page of PAGES) assert.equal(plain(await pool.tidy(page)), sameAsMain(page, on), 'title ' + page.title + ', scrub ' + on);
    assert.equal(pool.stats.done, PAGES.length);
    await pool.close();
  }
});

test('a page that cannot be cleaned is refused the same way from a thread (reason clean)', { timeout: 60000 }, async () => {
  const pool = createTidyPool({ size: 1, origin: ORIGIN });
  const huge = Array.from({ length: 400001 }, () => '<i></i>').join('');
  await assert.rejects(pool.tidy({ html: huge }), (e) => e && e.reason === 'clean');
  assert.equal(pool.stats.refused, 1);
  await pool.close();
});

test('while the threads are busy the main thread is not held: its heartbeat stays far below one page’s time, where doing the same on the main thread blocks it for the whole run', { timeout: 60000 }, async () => {
  const pool = createTidyPool({ size: 2, origin: ORIGIN, workerFile: TEST_WORKER, workerData: { sleepMs: 150 } });
  const t0 = Date.now();
  const got = await beat(() => Promise.all(PAGES.map((p) => pool.tidy(p))));
  const took = Date.now() - t0;
  for (let i = 0; i < PAGES.length; i++) assert.equal(plain(got.value[i]), sameAsMain(PAGES[i], false));
  assert.ok(took >= 280, 'four slow pages on two threads take at least two rounds: ' + took + ' ms'); // 线程确实在慢慢做
  const control = await beat(async () => { for (let i = 0; i < PAGES.length; i++) spin(150); return PAGES.length; }); // 同样四下放在主线程上做
  assert.ok(control.max >= 500, 'on the main thread the loop is held for the whole run: ' + control.max + ' ms');
  assert.ok(got.max < 100, 'main thread held at most ' + got.max + ' ms while the threads worked for ' + took + ' ms');
  await pool.close();
});

test('a thread that dies: the page in its hands is done on the main thread, a new thread takes its place and the next pages go through the threads again', { timeout: 60000 }, async () => {
  const pool = createTidyPool({ size: 2, origin: ORIGIN, workerFile: TEST_WORKER, workerData: { crashOn: 'die' } });
  const deadly = Object.assign({ title: 'die', html: '<p>x</p>' }, base);
  assert.equal(plain(await pool.tidy(deadly)), sameAsMain(deadly, false));
  assert.equal(pool.stats.fallback, 1);
  assert.equal(pool.stats.rebuilt, 1);
  const more = await Promise.all(PAGES.map((p) => pool.tidy(p)));
  for (let i = 0; i < PAGES.length; i++) assert.equal(plain(more[i]), sameAsMain(PAGES[i], false));
  assert.equal(pool.stats.done, PAGES.length, 'all of them through threads');
  assert.equal(pool.stats.fallback, 1);
  await pool.close();
});
