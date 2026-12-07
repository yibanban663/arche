'use strict';
// v0.133 的不变量：新会话不再为一个已在队列里的 hello 多等一个 100ms 轮询刻度；UA/客户端提示每台浏览器只读一次；
// 每个会话建立记一行连接分步计时
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('v0.133: the hello lookup runs once immediately before the 100ms polling starts', () => {
  const setup = server.indexOf('const takeHello = () => {');
  const poll = server.indexOf('helloIv = setInterval(takeHello, 100);');
  const immediate = server.indexOf('helloIv = setInterval(takeHello, 100);\n      takeHello();');
  assert.ok(setup > 0 && poll > setup && immediate === poll, 'setInterval(takeHello) is immediately followed by takeHello()');
  assert.equal((server.match(/helloIv = setInterval\(/g) || []).length, 1, 'a single polling site');
  const body = server.slice(setup, poll);
  assert.ok(body.includes("queue.findIndex((r) => { try { return JSON.parse(r.toString()).type === 'hello'; } catch { return false; } })"), 'the lookup still pulls the hello out of the queue');
  assert.ok(body.includes('clearInterval(helloIv); clearTimeout(t);'), 'and clears the poll + the 3s fallback once found');
});

test('v0.133: UA / client hints are read from the browser once and reused by later sessions', () => {
  assert.ok(server.includes('const uaInfoCache = new WeakMap();'), 'the cache exists (weak: browser instances come and go)');
  const read = server.indexOf('let uaInfo = uaInfoCache.get(page.browser());');
  assert.ok(read > 0, 'the lookup happens before any page round trip');
  const evalAt = server.indexOf('uaInfo = await page.evaluate(async () => {', read);
  const setAt = server.indexOf('try { uaInfoCache.set(page.browser(), uaInfo); } catch (e) {}', evalAt);
  const usedAt = server.indexOf("await cdp.send('Emulation.setUserAgentOverride', Object.assign({ userAgent: uaInfo.ua, acceptLanguage: acc }", read);
  assert.ok(evalAt > read && setAt > evalAt && usedAt > setAt, 'miss → evaluate → store → use');
  const fnAt = server.indexOf('const applyVisitorEnv = async (m) => {');
  assert.ok(fnAt > 0 && fnAt < read, 'the cache is used inside applyVisitorEnv');
  assert.equal((server.slice(fnAt, usedAt + 200).match(/uaInfo = await page\.evaluate\(async \(\) => \{/g) || []).length, 1, 'exactly one page evaluate for the UA read inside applyVisitorEnv');
  assert.ok(server.includes("const acc = /^[A-Za-z0-9,;=\\.\\-]{1,200}$/.test(langs) ? langs : lang;"), 'Accept-Language still follows the visitor on every call');
});

test('v0.133: every session start logs one connection timing line with all five stages', () => {
  const line = server.indexOf("logger.log('[conn  ] first snapshot ' + (warmEntry ? 'warm ' : 'cold ') + 'attach=' + (tConnAttach - tConn0) + ' hello=' + (tConnHello - tConnAttach) + ' env=' + (tConnEnv - tConnHello) + ' nav=' + (tConnNav - tConnEnv) + ' snap=' + (tConnEnd - tConnNav) + ' total=' + (tConnEnd - tConn0) + 'ms');");
  assert.ok(line > 0, 'the timing line exists');
  const marks = ['const tConn0 = Date.now();', 'const tConnAttach = Date.now();', 'const tConnHello = Date.now();', 'const tConnEnv = Date.now();', 'const tConnNav = Date.now();'];
  let prev = -1;
  for (const m of marks) { const at = server.indexOf(m); assert.ok(at > prev && at < line, m + ' is set in order before the log'); prev = at; }
  // revivePage 里也有一次 attachPageRuntime 竞速：取 tConn0 之后的那一次
  const i0 = server.indexOf('const tConn0 = Date.now();'), iA = server.indexOf('await Promise.race([\n      attachPageRuntime(),', i0);
  assert.ok(i0 > 0 && iA > i0 && iA - i0 < 200, 'tConn0 is taken immediately before attachPageRuntime is raced');
});
