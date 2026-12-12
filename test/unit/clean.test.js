'use strict';
// 发出去之前的净化（引擎仓库 docs/twelve-hours.md 第 6 条）：按人收的整页、样子填好的页，都先解析成树再写回。纯计算，数据都是合成的。
// 访客的浏览器本来就有一份 CSP 挡着这些；这里把它们从文档里拿掉，不靠 CSP 兜底。
const test = require('node:test');
const assert = require('node:assert/strict');
const clean = require('../../edge/lib/clean');

const blank = () => ({ title: 'T', css: '', docAttrs: '', bodyClass: '', bodyStyleAttr: '', docStyle: '', bodyAttrs: '', docType: '<!DOCTYPE html>' });
const run = (html, extra, opt) => clean.page(Object.assign(blank(), { html }, extra || {}), opt || {});

test('elements that must never go out are dropped with what is inside them; the text around them stays, HTML-escaped on the way out', () => {
  const out = run('<p>Before</p><script>alert(1)</script><iframe src="/local"><b>in frame</b></iframe><object data="/x"></object><embed src="/x"><applet></applet><noscript><img src="/a.png"></noscript><template><i>t</i></template><base href="/x/"><link rel="stylesheet" href="/m/a.css"><meta http-equiv="refresh" content="0;/x"><p>After &lt;b&gt; 5 &amp; 6</p>');
  assert.equal(out.html, '<p>Before</p><p>After &lt;b&gt; 5 &amp; 6</p>', out.html);
  assert.deepEqual(Object.keys(out.cleaned.el).sort(), ['applet', 'base', 'embed', 'iframe', 'link', 'meta', 'noscript', 'object', 'script', 'template']);
});

test('attributes: event attributes, javascript: values, off-site addresses and the engine’s rewritten form of them (/m/o/…) are not kept; in-site paths stay', () => {
  const out = run('<a href="javascript:alert(1)" onclick="x()" title="ok">bad</a><a href="java&#9;script:alert(2)">bad too</a><a href=" JAVASCRIPT:x()">bad three</a><a href="/projects/12" onmouseover="y()">in site</a><a href="https://elsewhere.example/x">off site</a><a href="//elsewhere.example/x">off site</a><a href="/m/o/aHR0cDovL2Vsc2V3aGVyZS9waWcueA/a.png">rewritten</a><a href="/m/x/abc/aHR0cDovL2Vsc2V3aGVyZS9/a.png">rewritten too</a><img src="/m/assets/logo.png" onerror="z()"><img src="https://elsewhere.example/p.png"><img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml,<svg onload=alert(3)>"><form action="https://elsewhere.example/"></form><div srcdoc="<script>x</script>">t</div><svg><a href="mailto:x@y.z">mail</a><animate attributeName="href" values="javascript:alert(4)"></animate></svg>');
  assert.equal(out.html, '<a title="ok">bad</a><a>bad too</a><a>bad three</a><a href="/projects/12">in site</a><a>off site</a><a>off site</a><a>rewritten</a><a>rewritten too</a><img src="/m/assets/logo.png"><img><img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml,&lt;svg onload=alert(3)&gt;"><form></form><div>t</div><svg><a>mail</a><animate attributeName="href"></animate></svg>', out.html);
  assert.equal(out.cleaned.event, 3);
  assert.equal(out.cleaned.scheme, 4, 'javascript: in href (three ways of writing it) and in an SVG animation');
  assert.equal(out.cleaned.url, 7, 'two off-site links, the two rewritten forms, an off-site image, an off-site form action, a mail link');
  assert.equal(out.cleaned.el.iframe, 1, 'srcdoc (a document that would run inside a frame) is counted with the frames');
});

test('srcset keeps only the in-site candidates; a style attribute, a style block and the page’s style sheets lose off-site addresses, @import and expression(); data: images inside url( ) are kept as they are', () => {
  const css = 'body{margin:0;background:url(https://elsewhere.example/body.png)}/*__xy_css_segment_v76__*/@import url("/m/other.css");\n.x{background:url(/m/a.png)}';
  const svgData = 'data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\'/>'; // 带着命名空间的地址，那不是取资源
  const out = run('<img srcset="/m/a.png 1x, https://elsewhere.example/b.png 2x, /m/c.png"><img srcset="https://elsewhere.example/only.png 1x"><div style="color:red;background:url(https://elsewhere.example/bg.png);width:expression(alert(1))" title="x">t</div><style>.a{background:url("/m/img/x.png")} .b{background:url(https://elsewhere.example/y.png)} @import "https://elsewhere.example/z.css"; .c{color:blue} .d{background:url("' + svgData + '")} .e{behavior:url(/x.htc)} .f{background:url(data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%3E)} .g{background:url(\\68 ttps://elsewhere.example/esc.png)}</style>',
    { css, docStyle: 'background:url(https://elsewhere.example/root.png);color:black', bodyStyleAttr: 'color:red', bodyAttrs: 'data-x="1" onload="x()"', docAttrs: 'lang="en" xmlns="http://www.w3.org/1999/xhtml" data-nav="https://elsewhere.example/"' });
  assert.equal(out.html, '<img srcset="/m/a.png 1x, /m/c.png"><img><div style="color:red; background:none; width:x-alert(1))" title="x">t</div><style>.a{background:url("/m/img/x.png")} .b{background:none}  .c{color:blue} .d{background:url("' + svgData + '")} .e{x-url(/x.htc)} .f{background:url(data:image/svg+xml,%3Csvg%20xmlns=%27http://www.w3.org/2000/svg%27%3E)} .g{background:none}</style>', out.html);
  assert.equal(out.css, 'body{margin:0;background:none}/*__xy_css_segment_v76__*/\n.x{background:url(/m/a.png)}', out.css);
  assert.equal(out.docStyle, 'background:none; color:black');
  assert.equal(out.bodyStyleAttr, 'color:red');
  assert.equal(out.bodyAttrs, 'data-x="1"');
  assert.equal(out.docAttrs, 'lang="en" xmlns="http://www.w3.org/1999/xhtml"', 'the namespace is not an address that is fetched; the off-site data attribute is dropped');
  assert.ok(out.cleaned.css >= 7 && out.cleaned.url >= 3, 'counted: ' + JSON.stringify(out.cleaned));
});

test('the origin’s address in the text between tags is replaced by the scrub the edge gives (attribute values are not touched)', () => {
  const out = run('<p>see <a href="/x">http://192.0.2.10/x</a> here</p><b title="http://192.0.2.10">t</b>', {}, { scrub: (t) => t.replace(/192\.0\.2\.10/g, '••••') });
  assert.equal(out.html, '<p>see <a href="/x">http://••••/x</a> here</p><b title="http://192.0.2.10">t</b>', out.html);
  assert.equal(clean.page(Object.assign(blank(), { html: '<b>see http://192.0.2.10/ here</b>', title: 'Panel at 192.0.2.10' }), { scrub: (t) => t.replace(/192\.0\.2\.10/g, '••••') }).title, 'Panel at ••••');
});

test('a page that cannot be parsed is not given out at all (reason clean)', () => {
  assert.doesNotThrow(() => clean.page(Object.assign(blank(), { html: '<b>ordinary &amp; text</b>' }), {}), 'an ordinary page is fine');
  const huge = Array.from({ length: 400001 }, () => '<i></i>').join('');
  assert.throws(() => clean.page({ html: huge }, {}), (e) => e.reason === 'clean');
});

test('what counts as an in-site address; the edge’s own data attributes (the clock format, the zone, the element ids) are not addresses', () => {
  for (const ok of ['/projects/12', '/m/assets/a.css', '#top', '?page=2', '../up', 'img/a.png', 'projects/12']) assert.ok(clean.inSite(ok), ok);
  for (const no of ['https://x.example/', '//x.example/', 'javascript:x()', 'data:text/html,x', '/m/o/abc/x.png', '/m/x/s/abc/x.png', '\\\\\\\\x', '']) assert.ok(!clean.inSite(no), no);
  const out = run('<small data-rbi-clock="HH:mm:ss" data-rbi-live="YYYY-MM-DD HH:mm:ss" data-rbi-tz="America/New_York" data-xy-id="r12" data-nav="https://elsewhere.example/"></small><b data-rbi-clock="YYYY/MM/DD HH:mm:ss">x</b>');
  assert.equal(out.html, '<small data-rbi-clock="HH:mm:ss" data-rbi-live="YYYY-MM-DD HH:mm:ss" data-rbi-tz="America/New_York" data-xy-id="r12"></small><b data-rbi-clock="YYYY/MM/DD HH:mm:ss">x</b>', out.html);
  assert.equal(out.cleaned.url, 1);
});

test('a style property that merely ends in -behavior (scroll-behavior, overscroll-behavior) is not touched; behavior and -moz-binding themselves are', () => {
  assert.equal(clean.cssText('html{scroll-behavior:smooth;overscroll-behavior:contain}.a{behavior:url(/x.htc)}.b{-moz-binding:url(/y.xml#z)}.c{-ms-behavior:url(/w.htc)}', clean.blank()), 'html{scroll-behavior:smooth;overscroll-behavior:contain}.a{x-url(/x.htc)}.b{x-url(/y.xml#z)}.c{x-url(/w.htc)}');
});

test('addresses written with the origin’s own host name become plain paths; addresses with any other host name are still dropped', () => {
  clean.setOrigin('HTTP://Origin.test:8080/');
  try {
    const out = run('<a href="http://origin.test:8080/projects/1">one</a><a href="http://ORIGIN.test:8080">two</a><img src="http://origin.test:8080/m/a.png"><a href="http://origin.test.evil.example/x">look-alike</a><a href="http://origin.test:80800/x">other port</a><div data-bg="http://origin.test:8080/bg.png"></div><img srcset="http://origin.test:8080/a.png 1x, https://elsewhere.example/b.png 2x">', { css: '.a{background:url("http://origin.test:8080/c.png")} .b{background:url(https://elsewhere.example/d.png)}' });
    assert.equal(out.html, '<a href="/projects/1">one</a><a href="/">two</a><img src="/m/a.png"><a>look-alike</a><a>other port</a><div data-bg="/bg.png"></div><img srcset="/a.png 1x">', out.html);
    assert.equal(out.css, '.a{background:url("/c.png")} .b{background:none}', out.css);
    assert.equal(out.cleaned.url, 3, JSON.stringify(out.cleaned));
  } finally { clean.setOrigin(''); }
  assert.equal(clean.rebase('http://origin.test:8080/x'), null, 'with no origin set, an address with a host name is never in-site');
});

test('SVG paint and filter attributes that point to another document are treated like addresses in style (url(#…) inside the page stays)', () => {
  const out = run('<svg><rect fill="url(https://elsewhere.example/p.svg#g)" stroke="red"></rect><circle filter="url(\'/m/assets/f.svg#b\')"></circle><path fill="url(#grad)" clip-path="url(#cut)" cursor="pointer"></path><portal src="https://elsewhere.example/"></portal></svg>');
  assert.equal(out.html, '<svg><rect fill="none" stroke="red"></rect><circle filter="url(\'/m/assets/f.svg#b\')"></circle><path fill="url(#grad)" clip-path="url(#cut)" cursor="pointer"></path></svg>', out.html);
  assert.equal(out.cleaned.css, 1);
  assert.equal(out.cleaned.el.portal, 1);
});

test('inline graphics stay whole: an icon of the page (#id) and of an icon file of the site (/m/…#id), paint that points at something of the page, an animation of it (the attribute it changes named the new way or the old xlink: way)', () => {
  const keep = '<svg viewBox="0 0 8 8"><defs><linearGradient id="g"><stop offset="0" stop-color="red"></stop></linearGradient><symbol id="s"><path d="M0 0h8v8z"></path></symbol></defs><use href="#s"></use><use xlink:href="#s"></use><use href="/m/assets/icons.svg#i"></use><use xlink:href="/m/assets/icons.svg#j"></use><rect fill="url(#g)" clip-path="url(#cut)" mask="url(#m)" filter="url(#f)" stroke="red"></rect><image href="/m/img/q.png" width="4" height="4"></image><use id="u" href="#a"><animate attributeName="xlink:href" values="#a;#b" dur="1s" repeatCount="indefinite"></animate></use></svg>';
  const out = run(keep);
  assert.equal(out.html, keep, out.html);
  assert.equal(JSON.stringify(out.cleaned), '{"pages":1,"el":{},"event":0,"scheme":0,"url":0,"css":0}');
});

test('inline graphics: what points off site, at a script or at an event still does not go out — a script in the svg, an icon file of another host, an address in the engine’s rewritten form of other hosts, an animation that would change an attribute into a script, an animation that writes an event attribute', () => {
  const out = run('<svg><script>alert(4)</script><use href="javascript:alert(1)"></use><use onclick="x()" href="#s"></use><a xlink:href="javascript:alert(2)"><rect width="1" height="1"></rect></a><use href="https://elsewhere.example/icons.svg#k"></use><use xlink:href="//elsewhere.example/icons.svg#l"></use><image href="https://elsewhere.example/p.png"></image><feImage href="https://elsewhere.example/i.png"></feImage><mpath xlink:href="javascript:alert(9)"></mpath><use href="/m/o/aHR0cDovL2Vsc2V3aGVyZS9pY29ucy5zdmci#z"></use><rect fill="url(https://elsewhere.example/p.svg#g)"></rect><animate attributeName="href" values="javascript:alert(3)"></animate><rect id="r" width="2" height="2"></rect><animate attributeName="onclick" to="alert(8)"></animate><set attributeName="ONLOAD" to="alert(10)"></set><animateTransform attributeName=" onmouseover" values="alert(12)"></animateTransform><animateMotion attributeName="onfocusin" to="alert(13)"></animateMotion><rect width="2" height="2" fill="black" onload="z()"></rect></svg>');
  assert.equal(out.html, '<svg><use></use><use href="#s"></use><a><rect width="1" height="1"></rect></a><use></use><use></use><image></image><feImage></feImage><mpath></mpath><use></use><rect fill="none"></rect><animate attributeName="href"></animate><rect id="r" width="2" height="2"></rect><rect width="2" height="2" fill="black"></rect></svg>', out.html);
  assert.equal(out.cleaned.el.script, 1);
  assert.equal(out.cleaned.scheme, 4, 'javascript: in the href of an icon, of a link in the svg, of a path to follow, in what an animation would change the href into');
  assert.equal(out.cleaned.url, 5, 'an icon file of another host (two ways of writing it), a picture and a filter picture of another host, the engine’s rewritten form of another host');
  assert.equal(out.cleaned.css, 1);
  assert.equal(out.cleaned.event, 6, 'two event attributes, four animations that write one');
});
