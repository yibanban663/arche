'use strict';
// v0.127 的不变量：样式表 link 的识别必须按 rel token 匹配（~=）。
// Vite/VitePress 构建产出 <link rel="preload stylesheet" href=... as="style">——浏览器会把它当样式表应用，
// 但 [rel="stylesheet"]（整串相等）匹配不到 → 快照 CSS 为空、镜像整页无样式（cn.vuejs.org 实测 cssLen=0，保真度 1/24 → 重同步）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), helpers = rd('lib/page-helpers.js'), client = rd('client/index.html');

test('v0.127: every stylesheet-link selector matches rel by token, nowhere by exact string', () => {
  for (const [name, src] of [['server.js', server], ['lib/page-helpers.js', helpers], ['client/index.html', client]]) {
    assert.equal((src.match(/link\[rel="stylesheet"\]/g) || []).length, 0, name + ' has no exact-match rel selector left');
  }
  assert.ok(helpers.includes("document.querySelectorAll('style, link[rel~=\"stylesheet\"]')"), 'snapshot CSS collection sees rel="preload stylesheet"');
  assert.ok(helpers.includes("cssSig() {\n      const links = [...document.querySelectorAll('link[rel~=\"stylesheet\"]')]"), 'the style-set signature baseline uses the same token match');
  assert.ok(server.includes("const links = [...document.querySelectorAll('link[rel~=\"stylesheet\"]')].map(l => l.getAttribute('href')).filter(Boolean); // v0.127"), 'the 1Hz fallback signature uses the same token match');
});

test('v0.128: <style> text is read back through the CSSOM so insertRule-based CSS-in-JS rules are not lost', () => {
  const m = /let t = '';\n(\s*)try \{ const sh = n\.sheet; if \(sh && sh\.cssRules && sh\.cssRules\.length\) \{ const rl = sh\.cssRules; const parts2 = \[\]; for \(let ri = 0; ri < rl\.length; ri\+\+\) parts2\.push\(rl\[ri\]\.cssText\); t = parts2\.join\('\\\\n'\); \} \} catch \(e\) \{\}\n\s*if \(!t\) t = n\.textContent \|\| '';\n\s*styleLen \+= t\.length;/.exec(helpers);
  assert.ok(m, 'the style branch serializes sheet.cssRules and falls back to textContent');
  // 用一个最小的假 sheet 复现语义：insertRule 写入的规则只在 cssRules 里
  const readStyle = (n) => { let t = ''; try { const sh = n.sheet; if (sh && sh.cssRules && sh.cssRules.length) { const rl = sh.cssRules; const p = []; for (let i = 0; i < rl.length; i++) p.push(rl[i].cssText); t = p.join('\n'); } } catch (e) {} if (!t) t = n.textContent || ''; return t; };
  const injected = { textContent: '', sheet: { cssRules: [{ cssText: '.a{color:red}' }, { cssText: '.b{display:grid}' }] } };
  assert.equal(readStyle(injected), '.a{color:red}\n.b{display:grid}', 'rules inserted via insertRule are captured');
  assert.equal(readStyle({ textContent: '.c{color:blue}', sheet: null }), '.c{color:blue}', 'no sheet (detached) → text');
  assert.equal(readStyle({ textContent: '.c{color:blue}', sheet: { cssRules: [] } }), '.c{color:blue}', 'empty sheet → text');
  const throwing = { textContent: '.d{color:green}', get sheet() { throw new Error('SecurityError'); } };
  assert.equal(readStyle(throwing), '.d{color:green}', 'cssRules inaccessible → text');
});

test('v0.127: the token semantics are the ones the CSSOM defines for rel lists', () => {
  // 用一个最小的 rel 列表匹配器复现 ~= 的语义：按空白切分、整词相等
  const relMatches = (rel, token) => String(rel || '').trim().toLowerCase().split(/\s+/).includes(token);
  assert.equal(relMatches('stylesheet', 'stylesheet'), true);
  assert.equal(relMatches('preload stylesheet', 'stylesheet'), true, 'VitePress');
  assert.equal(relMatches('STYLESHEET', 'stylesheet'), true, 'rel tokens are ASCII case-insensitive');
  assert.equal(relMatches('alternate stylesheet', 'stylesheet'), true);
  assert.equal(relMatches('preload', 'stylesheet'), false, 'a plain preload is not a stylesheet');
  assert.equal(relMatches('stylesheets', 'stylesheet'), false, 'no prefix matching');
  assert.equal(relMatches('', 'stylesheet'), false);
});
