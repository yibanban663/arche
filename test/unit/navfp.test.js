'use strict';
// 导航的样子 → 指纹（edge/lib/navfp.js，“用导航当角色”）：只看导航容器里站内链接的路径形态，链接最多的那个容器算这一页的导航；
// 一个人的分组：有导航就分，看到链接更多的导航才换
const test = require('node:test');
const assert = require('node:assert/strict');
const { navFingerprint, nextGroup } = require('../../edge/lib/navfp');

const shape = (p) => '/' + String(p).split('/').filter(Boolean).map((s) => /^(?:[0-9a-f-]{12,}|\d+|[a-z]+_\d+)$/i.test(s) ? '*' : s).join('/'); // 与 edge.js 里同一条规则（编号一类的段落记成 *）
const nav = (links, words) => '<nav class="nav">' + links.map((h, i) => '<a href="' + h + '">' + (words ? words[i] : 'x') + '</a>').join('') + '</nav>';

test('the fingerprint is taken from the navigation: the same links in another order, with other ids, queries or words give the same; one link more or less gives another', () => {
  const admin = nav(['/projects', '/admin']), viewer = nav(['/projects']);
  assert.match(navFingerprint(admin, shape).fp, /^[0-9a-f]{16}$/, 'a short digest, nothing else');
  assert.equal(navFingerprint(admin, shape).fp, navFingerprint(nav(['/admin', '/projects']), shape).fp, 'the order of the links does not count');
  assert.notEqual(navFingerprint(admin, shape).fp, navFingerprint(viewer, shape).fp, 'one link more is another role’s navigation');
  assert.equal(navFingerprint(nav(['/projects/proj_12']), shape).fp, navFingerprint(nav(['/projects/proj_987']), shape).fp, 'ids do not count');
  assert.notEqual(navFingerprint(nav(['/projects/proj_12']), shape).fp, navFingerprint(nav(['/projects']), shape).fp, 'but the kind of page they lead to does');
  assert.equal(navFingerprint(nav(['/projects?offset=3#top']), shape).fp, navFingerprint(viewer, shape).fp, 'nor do queries and fragments');
  assert.equal(navFingerprint(admin + '<h1>Alpha</h1><p>Alice Admin</p>', shape).fp, navFingerprint(admin + '<h1>Beta</h1><p>Bob Admin</p>', shape).fp, 'nor any other words of the page');
  assert.equal(navFingerprint(nav(['/projects', '/admin'], ['Projects', 'Admin']), shape).fp, navFingerprint(nav(['/projects', '/admin'], ['Something else', 'Entirely']), shape).fp, 'nor the words on the links');
});

test('which container counts: the one with the most in-site links; a container is known by its tag, by role, or by a class', () => {
  const header = '<header><a href="/">Home</a></header>';
  const side = '<div class="main-sidebar menu-open"><a href="/projects">Projects</a><a href="/admin">Admin</a><a href="/deals">Deals</a></div>';
  const content = '<main>' + ['/projects/x', '/projects/y', '/projects/z', '/projects/w'].map((h) => '<a href="' + h + '">row</a>').join('') + '</main>';
  const got = navFingerprint(header + side + content, shape);
  assert.equal(got.links, 3, 'links in the content do not count');
  assert.equal(got.fp, navFingerprint(nav(['/deals', '/admin', '/projects']), shape).fp, 'the links of the biggest container, as a set');
  assert.ok(navFingerprint('<div role="navigation"><a href="/projects">Projects</a></div>', shape), 'role="navigation" is one');
  assert.ok(navFingerprint('<ul class="nav nav-pills"><li><a href="/projects">Projects</a></li></ul>', shape), 'a class with nav in it is one');
  assert.equal(navFingerprint('<nav class="nav"><a href="/projects">Projects</a></nav><nav class="menu"><a href="/a">1</a><a href="/b">2</a></nav>', shape).links, 2, 'the bigger one is this page’s navigation');
});

test('no navigation, or none with a link inside the site: null — such a page says nothing about a group', () => {
  assert.equal(navFingerprint('<main><h1>Projects</h1></main>', shape), null);
  assert.equal(navFingerprint('<nav class="nav"><a href="https://elsewhere.example/x">off site</a><a href="//cdn.example/x">protocol-relative</a><a href="#top">top</a><span>text</span></nav>', shape), null);
  assert.equal(navFingerprint('', shape), null);
  assert.equal(navFingerprint(null, shape), null);
  assert.equal(navFingerprint('<div class="a', shape), null, 'a page cut off in the middle of a tag still gives an answer');
});

test('the group of a person: set by the first page with a navigation, changed only by a navigation with more links', () => {
  const one = navFingerprint(nav(['/projects']), shape), two = navFingerprint(nav(['/projects', '/admin']), shape), otherTwo = navFingerprint(nav(['/deals', '/help']), shape);
  assert.equal(nextGroup(null, null), null, 'a page without a navigation sets nothing');
  const g1 = nextGroup(one, null);
  assert.match(g1.fp, /^fp:[0-9a-f]{16}$/);
  assert.equal(nextGroup(one, g1), null, 'the same again: he stays');
  const g2 = nextGroup(two, g1);
  assert.equal(g2.links, 2, 'more links: he moves');
  assert.equal(nextGroup(one, g2), null, 'a page with fewer links afterwards does not move him back');
  assert.equal(nextGroup(otherTwo, g2), null, 'as many links as he already saw: he stays (only a bigger navigation is clearly another role’s)');
  assert.equal(nextGroup(two, g2), null);
});
