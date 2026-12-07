'use strict';
// v0.140 的不变量：页内助手（lib/page-helpers.js）是模板字符串的正文，正则里的反斜杠必须双写，
// 否则运行时丢转义、含义全变。此前 fixSrcset 的 /\s/ 运行时成了 /s/（候选地址从第一个字母 s 处被切开，
// https://… 的图片全部拼成 /m/https://… 的畸形地址），repairNodes 的 /\d+/ 成了 /d+/（子元素 id 没被剥掉）。
// 这里按 server.js 的做法生成运行时源码核对这两处正则，并扫描模板正文里其余“单反斜杠 + 字母”的正则写法
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeOptions } = require('../lib/options');
const { pageHelpers } = require('../lib/page-helpers');

const origin = 'http://127.0.0.1:1234';
const config = normalizeOptions({ originUrl: origin + '/', logger: { log() {} }, chromiumSandbox: false });
const src = pageHelpers(config)
  .split('__XY_DEFAULT_PREFIX__').join(JSON.stringify(origin).slice(1, -1))
  .split('__XY_ORIGIN_PREFIX__').join(JSON.stringify(origin).slice(1, -1));

test('v0.140: the srcset splitter looks for whitespace at runtime, not for the letter s', () => {
  assert.ok(src.includes('const sp = t.search(/\\s/);'), 'runtime source has t.search(/\\s/)');
  assert.ok(!src.includes('t.search(/s/)'), 'the letter-s regex is gone');
});

test('v0.140: the repair baseline strips numeric data-xy-id attributes at runtime', () => {
  assert.ok(src.includes('.replace(/ data-xy-id="\\d+"/g, \'\')'), 'runtime source has / data-xy-id="\\d+"/g');
});

test('v0.140: no regex in the page-helper template relies on a single-backslash letter escape', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'lib', 'page-helpers.js'), 'utf8');
  const lost = [];
  raw.split('\n').forEach((line, no) => {
    // 去掉行注释（前面是行首或空白、后面不是又一个斜杠的 //，避开协议相对地址 //cdn…）
    const cm = /(^|\s)\/\/(?!\/)/.exec(line);
    const code = cm ? line.slice(0, cm.index) : line;
    for (const m of code.matchAll(/\/(?:[^/\n*\\]|\\.)+\/[gimsuy]*/g)) {
      const body = m[0].slice(1, m[0].lastIndexOf('/'));
      // 单反斜杠 + 字母：模板字面量只对 n / t / r 保留“换行 / 制表 / 回车”的含义，其余字母的反斜杠都会被吃掉
      for (const e of body.matchAll(/(^|[^\\])\\([A-Za-z])/g)) if (!/[ntr]/.test(e[2])) lost.push(no + 1 + ': ' + m[0].slice(0, 70));
    }
  });
  assert.deepEqual(lost, []);
});
