'use strict';
// v0.113：client/index.html 是一个大内联脚本，语法错了整页外壳都起不来（页面白屏），
// 而它不经过任何打包/语法检查。部署脚本同样有这道检查，这里是仓库侧的常驻防线。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'client', 'index.html'), 'utf8');

test('client/index.html: every inline script block parses as JavaScript', () => {
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let m, n = 0;
  while ((m = re.exec(html))) {
    if (!m[1].trim()) continue;
    assert.doesNotThrow(() => new Function(m[1]));
    n++;
  }
  assert.ok(n >= 1);
});
