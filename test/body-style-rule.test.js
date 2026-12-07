'use strict';
// v0.130 的不变量：body 的可继承计算样式（bodyStyle）以最低优先级规则安装，不再写成镜像 <body> 的内联 style
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const client = rd('client/index.html');

test('v0.130: bodyStyle is never written into the body inline style any more', () => {
  assert.equal((client.match(/style\.cssText \+= ';' \+ bodyStyle/g) || []).length, 0, 'buildMirror no longer appends bodyStyle inline');
  assert.equal((client.match(/cssText = [^\n]*\+ bodyStyle;/g) || []).length, 0, 'morphMirror no longer writes bodyStyle inline');
  assert.equal((client.match(/installBodyFallbackStyle\((doc|mirrorRoot), bodyStyle\);/g) || []).length, 2, 'both build paths install the fallback rule');
});

test('v0.130: installBodyFallbackStyle puts a body{} rule first in the head, replaces the previous one, and is a no-op without content', () => {
  const m = /function installBodyFallbackStyle\(doc, bodyStyle\) \{([\s\S]*?)\n\}\nfunction installMirrorStyles/.exec(client);
  assert.ok(m, 'installBodyFallbackStyle exists');
  const mk = () => { const removed = []; const old1 = { remove() { removed.push('old1'); }, getAttribute: () => '1' }; const head = { children: [old1], get firstChild() { return this.children[0] || null; }, querySelectorAll: (sel) => sel === 'style[data-xy-body-style]' ? [old1] : [], insertBefore(node, ref) { if (ref !== (head.children[0] || null)) throw new Error('must be first'); head.children.unshift(node); } };
    const made = []; const doc = { head, createElement: (tag) => { const el = { tag, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, textContent: '' }; made.push(el); return el; } };
    return { doc, made, removed }; };
  const fn = new Function('return function (doc, bodyStyle) {' + m[1] + '\n};')();
  const a = mk(); fn(a.doc, 'font-family: "Times New Roman"; font-size: 16px; color: rgb(0, 0, 0)');
  assert.equal(a.removed.length, 1, 'the previous fallback rule is removed first');
  assert.equal(a.doc.head.children[0].tag, 'style', 'the rule is the first element in the head → every page rule cascades after it');
  assert.equal(a.doc.head.children[0].attrs['data-xy-body-style'], '1');
  assert.equal(a.doc.head.children[0].textContent, 'body{font-family: "Times New Roman"; font-size: 16px; color: rgb(0, 0, 0)}', 'a type-selector body rule (lowest specificity): any page body{} rule wins');
  const b = mk(); fn(b.doc, '   '); assert.equal(b.made.length, 0, 'blank bodyStyle → nothing installed');
  const c = mk(); fn(null, 'x:y'); fn({ head: null }, 'x:y'); assert.equal(c.made.length, 0, 'missing head is ignored');
});
