'use strict';
// 样式里指向本站源站的 @import 换成样式表正文（lib/cssimports.js）：纯计算，取正文的事由测试交进去。
// 引擎（收 DOM 的模式）给同源样式表的形式有两种：/m/<路径>，或带源站编码的 /m/o/<编码>/<路径>。两种都认；别站的不碰，留给净化去删
const test = require('node:test');
const assert = require('node:assert/strict');
const ci = require('../../edge/lib/cssimports');
const clean = require('../../edge/lib/clean');

const ORIGIN = 'http://site.example:8080';
const code = (o) => Buffer.from(o).toString('base64url');
const OWN = code(ORIGIN), OTHER = code('https://cdn.example');
const files = {
  '/assets/a.css': 'body{margin:0;background:url(img/bg.png)}\n@import url("./b.css") screen;\n@import "https://cdn.example/x.css";\n.x{background:url(http://site.example:8080/p/q.png?v=1)}\n.y{background:url(https://site.example:8080/p/r.png)}',
  '/assets/b.css': '.b{color:red}',
  '/assets/c1.css': '.c1{color:red}\n@import url(c2.css);',
  '/assets/c2.css': '.c2{color:blue}\n@import url(c1.css);',
  '/assets/d.css': '/* @import url(./never.css); */\n.d::after{content:"url(/m/never.png)"}',
  '/assets/e.css': '@charset "UTF-8";\n.e{font-family:"Noto Sans SC"}',
};
const fetch = async (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null);
const never = async () => { assert.fail('nothing may be asked for'); };

test('ownPath: both forms the engine writes for the site’s own origin give the path on the origin; anything else is not touched', () => {
  assert.equal(ci.ownPath('/m/assets/a.css?v=2', ORIGIN), '/assets/a.css?v=2');
  assert.equal(ci.ownPath('/m/o/' + OWN + '/assets/a.css', ORIGIN), '/assets/a.css');
  assert.equal(ci.ownPath('/m/o/' + code('http://site.example') + '/assets/a.css', ORIGIN), null, 'the same host on another port is another origin');
  assert.equal(ci.ownPath('/m/o/' + OTHER + '/assets/a.css', ORIGIN), null, 'another site');
  assert.equal(ci.ownPath('/m/o/!!!!/assets/a.css', ORIGIN), null, 'a broken code is not a path of this site either');
  assert.equal(ci.ownPath('/m/x/anything/a.css', ORIGIN), null, 'the form the engine uses for other sites’ resources');
  assert.equal(ci.ownPath('/m/o/' + code('not a url') + '/assets/a.css', ORIGIN), null);
  assert.equal(ci.ownPath('https://site.example:8080/assets/a.css', ORIGIN), null, 'an absolute address is not the engine’s form');
  assert.equal(ci.ownPath('/assets/a.css', ORIGIN), null);
  assert.equal(ci.ownPath('', ORIGIN), null);
  assert.equal(ci.ownPath(null, ORIGIN), null);
  // 编码末尾带不带填充都认
  const padded = Buffer.from(ORIGIN).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  assert.equal(ci.ownPath('/m/o/' + padded + '/x.css', ORIGIN), '/x.css');
});

test('safe: only an ordinary path on the origin', () => {
  assert.equal(ci.safe('/assets/a.css'), true);
  assert.equal(ci.safe('/assets/a b/x.css'), true);
  assert.equal(ci.safe('/a%20b/x.css'), true);
  assert.equal(ci.safe('/assets/../etc/x.css'), false);
  assert.equal(ci.safe('/a/../../b.css'), false);
  assert.equal(ci.safe('/assets/..%2F..%2Fx.css'), false, 'a written-out ../ is a ../');
  assert.equal(ci.safe('/assets/%2e%2e/x.css'), false);
  assert.equal(ci.safe('/a%zz.css'), false, 'broken encoding');
  assert.equal(ci.safe('//elsewhere.example/x.css'), false);
  assert.equal(ci.safe('/a\\b.css'), false);
  assert.equal(ci.safe('assets/a.css'), false);
  assert.equal(ci.safe('/x.css/../../y'), false);
});

test('rewrite: addresses in the fetched text are taken as addresses of that stylesheet; the origin’s own become /m/<path>, others are left for the cleaner', () => {
  const out = ci.rewrite(files['/assets/a.css'], ORIGIN + '/assets/a.css', ORIGIN);
  assert.ok(out.includes('background:url("/m/assets/img/bg.png")'), out);
  assert.ok(out.includes('.x{background:url("/m/p/q.png?v=1")}'), out);
  assert.ok(out.includes('@import "https://cdn.example/x.css";'), 'another site: not touched here');
  assert.equal(ci.rewrite('.a{background:url(data:image/png;base64,AA)} .b{background:url(#grad)}', ORIGIN + '/x.css', ORIGIN), '.a{background:url(data:image/png;base64,AA)} .b{background:url(#grad)}');
  assert.ok(ci.rewrite('.a{background:url(\\68 ttp://site.example:8080/a.png)}', ORIGIN + '/x.css', ORIGIN).includes('url("/m/a.png")'), 'an escaped address counts as what it says');
  assert.ok(ci.rewrite('.a{background:url(https://cdn.example/a.png)}', ORIGIN + '/x.css', ORIGIN).includes('url(https://cdn.example/a.png)'));
  assert.equal(ci.rewrite('.a{background:url("/x\\"y.png")}', ORIGIN + '/x.css', ORIGIN), '.a{background:url("/m/x%22y.png")}');
});

test('inline: a style without @import is given back as is (not even a copy)', async () => {
  const s = 'body{margin:0}';
  assert.equal(await ci.inline(s, never, ORIGIN), s);
  assert.equal(await ci.inline('', never, ORIGIN), '');
  assert.equal(await ci.inline(null, never, ORIGIN), '');
});

test('inline: the form the engine gives — the text replaces the @import, nested imports too, a media condition wraps the text', async () => {
  const css = '@import url(/m/assets/a.css);\n/*__xy_css_segment_v76__*/\n.z{color:green}';
  const asked = [];
  const out = await ci.inline(css, async (p) => { asked.push(p); return fetch(p); }, ORIGIN);
  assert.deepEqual(asked, ['/assets/a.css', '/assets/b.css'], 'each stylesheet asked for once, in order');
  assert.equal(out, 'body{margin:0;background:url("/m/assets/img/bg.png")}\n@media screen {\n.b{color:red}\n}\n@import "https://cdn.example/x.css";\n.x{background:url("/m/p/q.png?v=1")}\n.y{background:url(https://site.example:8080/p/r.png)}\n/*__xy_css_segment_v76__*/\n.z{color:green}'); // 另一种协议是另一个源站：不碰
});

test('inline: the form with the origin’s code, the string form, a media list that is only "all"', async () => {
  const out = await ci.inline('@import url(/m/o/' + OWN + '/assets/b.css) print and (min-width: 800px);\n@import "/m/assets/e.css" all;', fetch, ORIGIN);
  assert.equal(out, '@media print and (min-width: 800px) {\n.b{color:red}\n}\n@charset "UTF-8";\n.e{font-family:"Noto Sans SC"}');
});

test('inline: what is not fetched, is a cycle, is in a comment or points to another site is left exactly as it was', async () => {
  assert.equal(await ci.inline('@import url(/m/assets/missing.css);', fetch, ORIGIN), '@import url(/m/assets/missing.css);');
  assert.equal(await ci.inline('@import url(/m/assets/a.css);', async () => { throw new Error('down'); }, ORIGIN), '@import url(/m/assets/a.css);');
  assert.equal(await ci.inline('@import url(/m/assets/a.css);', async () => '', ORIGIN), '@import url(/m/assets/a.css);');
  assert.equal(await ci.inline('@import url(/m/assets/a.css);', async () => null, ORIGIN), '@import url(/m/assets/a.css);');
  assert.equal(await ci.inline('@import url(/m/o/' + OTHER + '/assets/a.css);', never, ORIGIN), '@import url(/m/o/' + OTHER + '/assets/a.css);', 'another site: nothing is asked');
  assert.equal(await ci.inline('/* @import url(/m/assets/a.css); */', never, ORIGIN), '/* @import url(/m/assets/a.css); */');
  assert.equal(await ci.inline(files['/assets/d.css'], never, ORIGIN), files['/assets/d.css']);
  assert.equal(await ci.inline('@import url(/m/assets/..%2F..%2Fx.css);', never, ORIGIN), '@import url(/m/assets/..%2F..%2Fx.css);');
  assert.equal(await ci.inline('@import url(/m//elsewhere.example/x.css);', never, ORIGIN), '@import url(/m//elsewhere.example/x.css);');
  assert.equal(await ci.inline('@import url(/m/assets/a.css', never, ORIGIN), '@import url(/m/assets/a.css', 'not closed: not recognised');
  const cyc = await ci.inline('@import url(/m/assets/c1.css);', fetch, ORIGIN);
  assert.equal(cyc, '.c1{color:red}\n.c2{color:blue}\n@import url("/m/assets/c1.css");', 'each stylesheet once, then the sentence that closes the circle is left');
  const twice = await ci.inline('@import url(/m/assets/b.css);\n@import url(/m/assets/b.css);', fetch, ORIGIN);
  assert.equal(twice, '.b{color:red}\n@import url(/m/assets/b.css);', 'the second reference to the same stylesheet is left (the cleaner drops it)');
});

test('with the cleaner after it: the stylesheet text stays in the page, imports and other sites’ addresses do not', async () => {
  clean.setOrigin(ORIGIN);
  const css = '@import url(/m/o/' + OWN + '/assets/a.css);\n/*__xy_css_segment_v76__*/\n.k{background:url("http://site.example:8080/img/k.png")}';
  const count = clean.blank();
  const out = clean.cssText(await ci.inline(css, fetch, ORIGIN), count);
  assert.ok(out.includes('body{margin:0;background:url("/m/assets/img/bg.png")}'), out);
  assert.ok(out.includes('@media screen {\n.b{color:red}\n}'), out);
  assert.ok(out.includes('.x{background:url("/m/p/q.png?v=1")}'), out);
  assert.ok(!/@import/i.test(out), out);
  assert.ok(!/cdn\.example/.test(out), out);
  assert.ok(out.includes('.k{background:url("/img/k.png")}'), 'an absolute address of the origin in a style block of the page goes through the cleaner as before: the path only. ' + out);
  assert.ok(count.css >= 1, 'the cleaner counted what it took out');
  const page = clean.page({ title: 'T', html: '<p>x</p>', css: await ci.inline(css, fetch, ORIGIN) }, {});
  assert.ok(page.css.includes('.b{color:red}') && !/@import/.test(page.css), page.css);
});
