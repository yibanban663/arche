'use strict';
// 样式只走一趟的算法（edge/lib/cssonce.js，纯计算）：一份页面发给固定脚本以前怎么带样式。
//   有样式的页：多带一个记号（样式正文的指纹）；他问的那一句记号和这一份的一样，正文就不带。没有样式的页、他没说、说的不一样：原样带着正文
const test = require('node:test');
const assert = require('node:assert/strict');
const { cssHash, asked, wirePage } = require('../../edge/lib/cssonce');
const crypto = require('crypto');

const page = (o) => Object.assign({ path: '/projects', html: '<p>x</p>', css: 'body{color:red}' }, o || {});
const h = crypto.createHash('sha1').update('body{color:red}').digest('hex').slice(0, 16);

test('the tag of a page: 16 hex characters taken from its style text; same text → same tag; other text → other tag; no style → empty', () => {
  assert.equal(cssHash(page()), h);
  assert.equal(cssHash(page()), cssHash(page({ path: '/admin', html: '<p>y</p>' })));
  assert.notEqual(cssHash(page({ css: 'body{color:blue}' })), h);
  assert.equal(cssHash(page({ css: '' })), '');
  assert.equal(cssHash(page({ css: undefined })), '');
  assert.equal(cssHash(null), '');
});

test('what he asked: the cssh in the request body, or the one in the query; nothing, or something not shaped like a tag, counts as not asked', () => {
  assert.equal(asked({ cssh: h }, null), h);
  assert.equal(asked({}, new URL('http://x/rbi/page?path=%2Fadmin&cssh=' + h)), h);
  assert.equal(asked(null, new URL('http://x/rbi/page?path=%2Fadmin&cssh=' + h)), h);
  assert.equal(asked({ cssh: h }, new URL('http://x/rbi/page?cssh=0000000000000000')), h, 'the body comes first');
  assert.equal(asked({}, new URL('http://x/rbi/page?path=%2Fadmin')), '');
  assert.equal(asked({ cssh: 'not a tag' }, null), '');
  assert.equal(asked({ cssh: h.toUpperCase() }, null), '', 'only lower-case hex is a tag');
  assert.equal(asked({ cssh: 12 }, new URL('http://x/rbi/page')), '');
  assert.equal(asked(null, null), '');
});

test('a page with a style: always carries the tag; carries the text unless he asked with the same tag; the extra fields ride along; the page object itself is not touched', () => {
  const withText = wirePage(page(), '');
  assert.equal(withText.css, 'body{color:red}', 'not asked: the text is there');
  assert.equal(withText.cssh, h, 'the tag is there too');
  const askedSame = wirePage(page(), h);
  assert.equal('css' in askedSame, false, 'asked with the same tag: no style text');
  assert.equal(askedSame.cssh, h);
  assert.equal(askedSame.html, '<p>x</p>');
  const askedOther = wirePage(page(), '0000000000000000');
  assert.equal(askedOther.css, 'body{color:red}', 'asked with another tag: the text is there');
  assert.equal(askedOther.cssh, h);
  const extra = wirePage(page(), h, { early: true, follow: 'abc' });
  assert.deepEqual([extra.early, extra.follow, extra.cssh, 'css' in extra], [true, 'abc', h, false]);
  const p = page();
  wirePage(p, h, { ttl: 5 });
  assert.deepEqual([p.css, 'cssh' in p, 'ttl' in p], ['body{color:red}', false, false], 'the page that was handed in is left as it was');
});

test('a page without a style (empty text): as it was, no tag — whether he asked or not', () => {
  assert.deepEqual(wirePage(page({ css: '' }), h), page({ css: '' }));
  assert.deepEqual(wirePage(page({ css: '' }), ''), page({ css: '' }));
  assert.deepEqual(wirePage(page({ css: undefined }), h, { early: true }), Object.assign(page({ css: undefined }), { early: true }));
});
