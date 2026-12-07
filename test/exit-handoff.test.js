'use strict';
// v0.152 登录态交接的登记处与应答拼装（lib/exit-handoff.js）：票据一次性、限时；Cookie 按访客进来的主机名重定作用域；
// 带本地存储时的应答页面。不开浏览器
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../lib/exit-handoff');

test('v0.152: a ticket carries the login state and can be redeemed exactly once', () => {
  let now = 1000, n = 0;
  const h = H.createHandoff({ now: () => now, randomBytes: () => { n++; return Buffer.alloc(24, n); } });
  const cookies = [{ name: 'sid', value: 'v', domain: '10.0.0.5', path: '/', httpOnly: true, secure: false, sameSite: 'Lax', expires: -1 }];
  const t1 = h.issue('/app?x=1', cookies, { token: 't' }, '10.0.0.5');
  assert.equal(t1, '01'.repeat(24), '48 hex characters from 24 random bytes');
  assert.equal(h.size(), 1);
  assert.deepEqual(h.redeem(t1), { dest: '/app?x=1', cookies, storage: { token: 't' }, originHost: '10.0.0.5', bound: { origin: '', visitor: '' }, expiresAt: 61000 }, 'what was registered, nothing more');
  assert.equal(h.redeem(t1), null, 'a second time it is gone');
  assert.equal(h.size(), 0);
  for (const bad of [null, undefined, 12, '', 'abc', '0'.repeat(47) + 'A', '0'.repeat(49), 'G'.repeat(48), '0'.repeat(48)]) assert.equal(h.redeem(bad), null, 'not a ticket: ' + String(bad).slice(0, 20));
  const t2 = h.issue('/app', 'not an array', 'not an object', 7);
  assert.deepEqual(h.redeem(t2), { dest: '/app', cookies: [], storage: {}, originHost: '7', bound: { origin: '', visitor: '' }, expiresAt: 61000 }, 'shapeless input is normalised, never thrown');
});

test('a ticket is redeemed only by the site and visitor it was issued to; a mismatch leaves it for them', () => {
  let n = 0;
  const h = H.createHandoff({ randomBytes: () => { n++; return Buffer.alloc(24, n); } });
  const mine = { origin: 'http://10.0.0.5/', visitor: 'device:abc' };
  const t = h.issue('/app', [], {}, '10.0.0.5', mine);
  assert.equal(h.redeem(t), null, 'no binding: someone who only saw the ticket in a log');
  assert.equal(h.redeem(t, { ...mine, visitor: 'ip:other' }), null, 'another visitor of the same site');
  assert.equal(h.redeem(t, { ...mine, origin: 'http://10.0.0.6/' }), null, 'the same visitor on another site');
  assert.equal((h.redeem(t, mine) || {}).dest, '/app', 'the visitor it was issued to still can');
  assert.equal(h.redeem(t, mine), null, 'and only once');
  const req = { headers: { 'x-rbi-origin': mine.origin, 'x-rbi-visitor': mine.visitor } };
  assert.deepEqual(H.boundOfRequest(req), mine);
  assert.deepEqual(H.boundOfRequest({ headers: {} }), { origin: '', visitor: '' });
});

test('v0.152: tickets expire, and the store never grows without bound', () => {
  let now = 0, k = 0;
  const h = H.createHandoff({ now: () => now, randomBytes: () => { k++; return Buffer.alloc(24, k); }, max: 3, ttlMs: 1000 });
  const a = h.issue('/a', [], {});
  now = 500;
  const b = h.issue('/b', [], {});
  const c = h.issue('/c', [], {});
  assert.equal(h.size(), 3);
  h.issue('/d', [], {});
  assert.equal(h.size(), 3, 'the oldest one is dropped');
  assert.equal(h.redeem(a), null, 'the one that was dropped');
  assert.equal((h.redeem(b) || {}).dest, '/b'); assert.equal((h.redeem(c) || {}).dest, '/c');
  const e = h.issue('/e', [], {});
  now += 1001;
  assert.equal(h.redeem(e), null, 'expired');
  h.issue('/f', [], {});
  assert.equal(h.size(), 1, 'what expired meanwhile is swept on the way: only the new one is left');
});

test('v0.152: the visitor is asked to open the page they are on, with the ticket as a query parameter', () => {
  assert.equal(H.handoffQuery('/signin.html', 'T1'), '/signin.html?__rbi_handoff=T1');
  assert.equal(H.handoffQuery('/signin.html?bad=1', 'T1'), '/signin.html?bad=1&__rbi_handoff=T1', 'an existing query is kept');
  assert.equal(H.handoffQuery('/signin.html#top', 'T1'), '/signin.html?__rbi_handoff=T1', 'the fragment is left behind');
  assert.equal(H.handoffQuery('', 'T1'), '/?__rbi_handoff=T1'); assert.equal(H.handoffQuery(undefined, 'T1'), '/?__rbi_handoff=T1');
  assert.equal(H.handoffTicketOf('/signin.html?__rbi_handoff=T1'), 'T1');
  assert.equal(H.handoffTicketOf('/signin.html?bad=1&__rbi_handoff=T1#x'), 'T1');
  assert.equal(H.handoffTicketOf('/signin.html?bad=1'), null, 'no parameter: not a handoff');
  assert.equal(H.handoffTicketOf('/signin.html?__rbi_handoff='), '', 'the parameter is there but empty — it is for the store to refuse');
  assert.equal(H.handoffTicketOf('http://['), null);
});

test('v0.152: cookies are re-scoped to the host the visitor came from, with their flags intact', () => {
  const base = { name: 'sid', value: 'abc', path: '/', httpOnly: true, sameSite: 'Lax', expires: -1, secure: false };
  assert.equal(H.setCookieHeader({ ...base, domain: '127.0.0.1' }, { host: '127.0.0.1:8080' }), 'sid=abc; Path=/; HttpOnly; SameSite=Lax', 'a cookie of the visitor’s own host: no Domain');
  assert.equal(H.setCookieHeader({ ...base, domain: '10.0.0.5' }, { host: 'www.example.com', originHost: '10.0.0.5' }), 'sid=abc; Path=/; HttpOnly; SameSite=Lax',
    'the isolated browser reached the site by another name: its host-only cookie becomes one of the visitor’s host');
  assert.equal(H.setCookieHeader({ ...base, domain: '.example.com' }, { host: 'www.example.com', originHost: '10.0.0.5' }), 'sid=abc; Path=/; Domain=example.com; HttpOnly; SameSite=Lax', 'a domain cookie valid for the visitor’s host keeps its domain');
  assert.equal(H.setCookieHeader({ ...base, domain: 'example.com' }, { host: 'example.com', originHost: '10.0.0.5' }), 'sid=abc; Path=/; HttpOnly; SameSite=Lax');
  assert.equal(H.setCookieHeader({ ...base, domain: '.example.com' }, { host: 'other.net', originHost: '10.0.0.5' }), null, 'a cookie of some other site is never handed out');
  assert.equal(H.setCookieHeader({ ...base, domain: '.notexample.com' }, { host: 'www.example.com', originHost: '10.0.0.5' }), null, 'not a suffix match');
  assert.equal(H.setCookieHeader({ ...base, domain: 'cdn.other.net' }, { host: 'www.example.com', originHost: '10.0.0.5' }), null, 'a host-only cookie of another host');
  assert.equal(H.setCookieHeader({ ...base, domain: '.example.com' }, { host: '', originHost: '10.0.0.5' }), 'sid=abc; Path=/; Domain=example.com; HttpOnly; SameSite=Lax', 'the visitor’s host is unknown: a domain cookie goes out as it was, the browser decides');
  assert.equal(H.setCookieHeader({ ...base, domain: 'cdn.other.net' }, { host: '', originHost: '10.0.0.5' }), null, 'and a host-only cookie of another host is still not widened into a domain cookie');
  assert.equal(H.setCookieHeader({ ...base, domain: '[::1]' }, { host: '[::1]:8080' }), 'sid=abc; Path=/; HttpOnly; SameSite=Lax', 'IPv6 literals and ports are handled');
  for (const bad of [null, undefined, 'x', 12]) assert.equal(H.setCookieHeader(bad, { host: 'www.example.com' }), null, 'not a cookie object: ' + JSON.stringify(bad));
  const scoped = { domain: '.example.com', value: 'v' }; // 作用域是对的（域 Cookie，对访客的主机名有效）：下面这些只能是因为名字或取值不规范才被拒
  for (const bad of [{ name: 'a b' }, { name: 'a;b' }, { name: '' }, { name: 'a', value: 'v\r\nx: y' }, { name: 'a', value: 'v; Path=/' }, { name: 'a', value: 'v,w' }, { name: 'a', value: 'v\\x' }, { name: 'a', value: undefined }]) {
    assert.equal(H.setCookieHeader({ ...scoped, ...bad }, { host: 'www.example.com' }), null, 'a malformed cookie is refused: ' + JSON.stringify(bad));
  }
  const at = 1700000000000;
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com', expires: 1700000000 + 3600 }, { host: 'www.example.com', now: at }), 'sid=abc; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax', 'an expiry becomes Max-Age');
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com', expires: 1700000000 - 1 }, { host: 'www.example.com', now: at }), null, 'an expired one is not handed out');
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com' }, { host: 'www.example.com', secure: true }), 'sid=abc; Path=/; HttpOnly; Secure; SameSite=Lax', 'the visitor came over https: Secure is added');
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com', secure: true }, { host: 'www.example.com' }), 'sid=abc; Path=/; HttpOnly; Secure; SameSite=Lax');
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com', httpOnly: false, sameSite: 'none' }, { host: 'www.example.com' }), 'sid=abc; Path=/; Secure; SameSite=None', 'SameSite=None only exists with Secure');
  assert.equal(H.setCookieHeader({ ...base, domain: 'www.example.com', sameSite: 'bogus', path: 'app' }, { host: 'www.example.com' }), 'sid=abc; Path=/; HttpOnly', 'an unknown SameSite is left out; a path that is not a path becomes /');
});

test('v0.152: the page that carries local storage cannot be closed early by anything the site stored, leaves without the script too, and only goes to a path on this site', () => {
  const html = H.handoffPage({ dest: '/app?next=</script><script>alert(1)</script>', storage: { k: '</script><img src=x onerror=alert(2)>', t: '' } });
  assert.equal((html.match(/<script>/g) || []).length, 1, 'one opening tag'); assert.equal((html.match(/<\/script>/g) || []).length, 1, 'one closing tag');
  assert.ok(html.includes('"s":{"k":"\\u003c/script>\\u003cimg src=x onerror=alert(2)>","t":""}'), 'the data is JSON with < escaped' + html.slice(200, 520));
  assert.ok(html.includes('<meta name="referrer" content="no-referrer">') && html.includes('noindex'));
  // 跳转不靠脚本：脚本只写本地存储，排在它后面的 meta refresh 负责走。目标地址在属性里按 HTML 转义
  const go = html.indexOf('<script>'), meta = html.indexOf('<meta http-equiv="refresh"');
  assert.ok(go > 0 && meta > go, 'the refresh comes after the script, so the storage is written first' + html.slice(0, 400));
  assert.ok(!/location\./.test(html), 'the script does not navigate: one navigation only — the refresh’s — so the target is never requested twice');
  assert.ok(html.includes('<meta http-equiv="refresh" content="0;url=/app?next=&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;"></head>'), 'the destination is HTML-escaped inside the attribute' + html.slice(meta));
  const quoted = H.handoffPage({ dest: '/app?a=1&b="x"&c=\'y\'', storage: {} });
  assert.ok(quoted.includes('<meta http-equiv="refresh" content="0;url=/app?a=1&amp;b=&quot;x&quot;&amp;c=\'y\'"></head>'), 'every ampersand and the quotes' + quoted.slice(quoted.indexOf('refresh')));
  assert.ok(quoted.includes('"s":{}'), 'nothing stored is still a well-formed script');
  for (const bad of ['//evil.example/x', '/\\evil', 'http://evil.example', 'app', '/a b', '/a\nb', '', null, undefined]) assert.equal(H.safeDest(bad), null, 'not a path on this site: ' + JSON.stringify(bad));
  assert.equal(H.safeDest('/app?x=1#y'), '/app?x=1#y');
  assert.throws(() => H.handoffPage({ dest: '//evil.example', storage: {} }), TypeError);
  assert.equal(H.PARAM, '__rbi_handoff'); assert.equal(H.TICKET.test('0'.repeat(48)), true);
});
