'use strict';
// v0.129 的不变量：快照/轻量补丁把 <html> 与 <body> 的 class/属性/内联 style 分开发送，客户端分别写回镜像的 <html> 和 <body>。
// 此前两个根节点被合并后全部写到镜像 <html> 上、镜像 <body> 一个不落（cloud.tencent.com：body.documents-details 失效、
// body 的类落到 html 上误触 .documents-details{font-size:14px} → 根字号 14 vs 16 → 保真度 0/20 重同步）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rd = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const server = rd('server.js'), client = rd('client/index.html'), helpers = rd('lib/page-helpers.js');

test('v0.129: snapshot and light patch split html from body instead of merging both roots', () => {
  // 快照：body 的 class/属性/style 各有自己的去向
  const snap = /let bodyClass = '', bodyAttrs = '', bodyStyleAttr = null;\n[\s\S]*?for \(const root of \[document\.documentElement, document\.body\]\) \{[\s\S]*?if \(a\.name === 'style'\) \{ if \(isHtml\) docStyle = cssUrlRewrite\(a\.value, location\.href\); else bodyStyleAttr = cssUrlRewrite\(a\.value, location\.href\); continue; \}[\s\S]*?if \(a\.name === 'class'\) \{ if \(isHtml\) docClass \+= ' ' \+ a\.value; else bodyClass \+= ' ' \+ a\.value; continue; \}[\s\S]*?if \(isHtml\) docAttrs \+= attrStr; else bodyAttrs \+= attrStr;/.exec(helpers);
  assert.ok(snap, 'snapshot routes class/attrs/style by root');
  assert.ok(helpers.includes('docClass: docClass.trim(), docAttrs: docAttrs.trim(), docStyle, bodyStyle, bodyClass: bodyClass.trim(), bodyAttrs: bodyAttrs.trim(), bodyStyleAttr, bodyId:'), 'the snapshot carries the three body fields');
  // 轻量补丁
  const light = /return \{ docClass: REDACT_ATTRIBUTES\.has\('class'\) \? '' : dClass\.trim\(\), docAttrs: dAttrs\.trim\(\), docStyle: dStyle, bodyClass: REDACT_ATTRIBUTES\.has\('class'\) \? '' : bClass\.trim\(\), bodyAttrs: bAttrs\.trim\(\), bodyStyleAttr: bStyle \};/.exec(helpers);
  assert.ok(light, 'the light html patch carries the body fields too');
  const guards = (helpers.match(/if \((isHtml|isHtmlEl)\) (docClass|dClass) \+= ' ' \+ a\.value; else (bodyClass|bClass) \+= ' ' \+ a\.value; continue; \}/g) || []);
  assert.equal(guards.length, 2, 'both the snapshot and the light patch route classes by root (html → docClass/dClass, body → bodyClass/bClass)');
  assert.equal((helpers.match(/(docClass|dClass) \+=/g) || []).length, 2, 'no unguarded class concatenation left');
  // 服务端透传
  assert.ok(server.includes("bodyClass: snap.bodyClass || '', bodyAttrs: snap.bodyAttrs || '', bodyStyleAttr: snap.bodyStyleAttr === undefined ? null : snap.bodyStyleAttr,"), 'snapshot payload carries the body fields');
  assert.ok(server.includes("bcls: dcPatch.bodyClass, battrs: dcPatch.bodyAttrs, bstyle: dcPatch.bodyStyleAttr }"), 'doc-class message carries the body fields');
  // 客户端：所有 buildMirror/morphMirror 调用点与 doc-class 处理都传 body 字段
  assert.equal((client.match(/j\.bodyClass, j\.bodyAttrs, j\.bodyStyleAttr/g) || []).length, 2, 'morph and build pass the body fields');
  assert.equal((client.match(/bodyClass: j\.bodyClass, bodyAttrs: j\.bodyAttrs, bodyStyleAttr: j\.bodyStyleAttr,/g) || []).length, 1, 'lastSnapData keeps them for the reconnect rebuild');
  assert.equal((client.match(/j\.bcls, j\.battrs, j\.bstyle/g) || []).length, 1, 'the doc-class handler passes them');
  assert.equal((client.match(/cachedSnap\.bodyClass, cachedSnap\.bodyAttrs, cachedSnap\.bodyStyleAttr/g) || []).length, 1, 'cached-snapshot rebuild passes them too');
});

test('v0.129: applyMirrorRoot writes body class/attrs/style to the body, leaves html alone, and honours the legacy shape', () => {
  const m = /function applyMirrorRoot\(doc, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr\) \{([\s\S]*?)\n\}\nfunction installMirrorStyles/.exec(client);
  assert.ok(m, 'applyMirrorRoot exists with the body parameters');
  const mkEl = () => { const attrs = new Map(); return { _cls: '', className: '', get attributes() { return [...attrs.entries()].map(([name, value]) => ({ name, value })); }, getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null, setAttribute: (k, v) => attrs.set(k, String(v)), removeAttribute: (k) => attrs.delete(k), hasAttribute: (k) => attrs.has(k) }; };
  const run = (args, withBody = true) => {
    const html = mkEl(), body = withBody ? mkEl() : null;
    const mkDiv = () => { const el = mkEl(); let inner = ''; Object.defineProperty(el, 'innerHTML', { set(v) { inner = v; const mm = /^<div ([^>]*)><\/div>$/.exec(v); const src = mkEl(); if (mm && mm[1]) for (const a of mm[1].matchAll(/([\w-]+)="([^"]*)"/g)) src.setAttribute(a[1], a[2]); el._src = mm && mm[1] ? src : null; }, get() { return inner; } }); Object.defineProperty(el, 'firstElementChild', { get() { return el._src || null; } }); return el; };
    const fn = new Function('document', 'wireNewTabLinks', 'return function (doc, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr) {' + m[1] + '\n};')({ createElement: () => mkDiv() }, () => {});
    fn({ documentElement: html, body }, ...args);
    return { html, body };
  };
  const r1 = run(['hc', 'data-a="1"', 'color-scheme:dark', 'bc1 bc2', 'data-b="2" bgcolor="#fff"', 'margin:0']);
  assert.equal(r1.body.className, 'bc1 bc2', 'body classes land on the body');
  assert.equal(r1.body.getAttribute('data-b'), '2'); assert.equal(r1.body.getAttribute('bgcolor'), '#fff', 'body attributes land on the body');
  assert.equal(r1.body.getAttribute('style'), 'margin:0', 'body inline style lands on the body');
  const r2 = run(['hc', '', undefined, '', '', null]);
  assert.equal(r2.body.className, '', 'empty body class → cleared (origin body has no class)');
  assert.equal(r2.body.getAttribute('style'), null, 'null bodyStyleAttr → no inline style written');
  const r3 = run(['hc', 'data-a="1"', null]);
  assert.equal(r3.body.className, '', 'legacy shape (no body fields) → body untouched');
  assert.equal(r1.html.className, 'hc', 'html keeps its own class only');
});
