'use strict';
// 语法与结构检查（npm run check）：
//   每个脚本 node --check 过；页面辅助脚本里的源站占位还在（引擎按源站填它）；
//   站点配置里的键名、路径不出现在边缘入口、lib/ 和固定脚本里——站点只出现在配置里；
//   对话的两边（边缘、收 DOM 的服务）认同一组消息；README 里不写死版本号（版本只在 package.json 和 CHANGELOG.md 里）；
//   两个依赖能加载。不改任何东西。
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const walk = (dir, out = []) => {
  for (const f of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) { if (f !== 'site') walk(p, out); } else if (f.endsWith('.js')) out.push(p);
  }
  return out;
};
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const fail = (what) => { console.error('CHECK FAILED: ' + what); process.exit(1); };

// ① 语法
const scripts = ['index.js', ...['lib', 'service', 'edge', 'tools', 'examples'].flatMap((d) => walk(path.join(ROOT, d))).map(rel)];
for (const f of scripts) execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'inherit', cwd: ROOT });
console.log('syntax ok: ' + scripts.length + ' files');

// ② 页面辅助脚本里的源站占位
const helpers = read('lib/page-helpers.js');
for (const mark of ['__XY_DEFAULT_PREFIX__', '__XY_ORIGIN_PREFIX__']) if (!helpers.includes(mark)) fail('lib/page-helpers.js lost ' + mark);

// ③ 站点只出现在配置里：例子配置里的键名和它自己的接口路径，通用代码里一个都搜不到
const example = require('../edge/site/example.js');
const sample = example.storage({ fake: 'x', user: { username: 'u', display_name: 'd', role: 'r' } });
const siteOnly = [...Object.keys(sample), ...[example.loginRequest('u', 'p').path], ...example.shellRules.map((r) => r.replace(/^GET /, ''))];
const generic = ['edge/edge.js', 'edge/public/rbi.js', ...walk(path.join(ROOT, 'edge', 'lib')).map(rel)];
for (const f of generic) {
  const text = read(f);
  for (const needle of siteOnly) if (needle.length >= 4 && text.includes(needle)) fail(rel(f) + ' contains "' + needle + '" of the example site configuration');
}

// ④ 对话两边认同一组消息（docs/PROTOCOL.md）：每一种，发的那一边写 type: 'x'，收的那一边判 type === 'x'，文档里也有
const channel = read('service/channel.js'), edge = read('edge/edge.js'), protocol = read('docs/PROTOCOL.md');
for (const type of ['hello', 'dom', 'key', 'collect', 'release', 'dom-snapshot', 'sync-ready', 'collect-done', 'error']) {
  const known = (text) => text.includes("type: '" + type + "'") || text.includes("type === '" + type + "'");
  if (!known(channel)) fail('service/channel.js does not know the message type ' + type);
  if (!known(edge)) fail('edge/edge.js does not know the message type ' + type);
  if (!protocol.includes('`' + type + '`')) fail('docs/PROTOCOL.md does not list the message type ' + type);
}

// ⑤ 依赖
require('puppeteer');
require('ws');
require('parse5');
console.log('deps ok');

// ⑥ README 里不写死版本号：版本只在 package.json 和 CHANGELOG.md 里。以前两份 README 里写着一个数，发了几十个版本也没有人改
const versionInHand = /源码版本[：:]\s*\d+\.\d+\.\d+|Source version:\s*\d+\.\d+\.\d+/;
for (const f of ['README.md', 'README.zh-CN.md']) if (versionInHand.test(read(f))) fail(f + ' writes a version by hand: the version lives in package.json and CHANGELOG.md');
console.log('readme ok');
console.log('CHECK-OK');
