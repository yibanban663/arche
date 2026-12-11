'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assetUrl, assetTypeAllowed, assetPathTrick, selectOrigin, createRequestPolicy, requestAllowed, registrableHost, sameSiteTarget, createSameSiteRedirectRule } = require('../../lib/policy');
const base = new URL('https://origin.example/app/');

test('asset proxy accepts same-origin presentation resources with query strings', () => {
  assert.equal(assetUrl('/fonts/site.woff2?v=2', base).href, 'https://origin.example/fonts/site.woff2?v=2');
  assert.equal(assetUrl('logo.png', base).pathname, '/app/logo.png');
});

test('asset proxy rejects other hosts, credentials, schemes and non-assets', () => {
  for (const value of ['//other.example/x.png', '/\\other.example/x.png', 'http://origin.example/x.png',
    'https://u:p@origin.example/x.css', '/', '/api/data', '/app.js', 'data:image/png,x', 'http://[']) {
    assert.equal(assetUrl(value, base), null, value);
  }
});

test('an asset answer must have a content type that matches its extension; matrix parameters cannot pass as one', () => {
  assert.equal(assetTypeAllowed('/a.css', 'text/css; charset=utf-8'), true);
  assert.equal(assetTypeAllowed('/a.css', 'text/html'), false);
  assert.equal(assetTypeAllowed('/a.css', ''), false);
  assert.equal(assetTypeAllowed('/a.svg', 'image/svg+xml'), true);
  assert.equal(assetTypeAllowed('/a.svg', 'image/png'), false);
  assert.equal(assetTypeAllowed('/a.woff2', 'application/octet-stream'), true); // fonts often come without a type
  assert.equal(assetTypeAllowed('/a.woff2', 'text/html'), false);
  assert.equal(assetTypeAllowed('/a.js', 'text/javascript'), false);
  assert.equal(assetPathTrick('/x.php;.css'), true);
  assert.equal(assetPathTrick('/x.php%3B.css'), true);
  assert.equal(assetPathTrick('/a.css'), false);
});

test('source header requires an explicit origin allowlist', () => {
  assert.equal(selectOrigin(undefined, base.href, []), base.href);
  assert.throws(() => selectOrigin(base.origin, base.href, []));
  assert.equal(selectOrigin(base.origin + '/path?q=1', base.href, [base.origin]), base.origin + '/');
  for (const value of ['https://origin.example.attacker.test', 'https://u:p@origin.example', 'file:///etc/passwd', 'invalid']) {
    assert.throws(() => selectOrigin(value, base.href, [base.origin]), value);
  }
});

test('server browser requests are limited to listed origins and in-page schemes', () => {
  const origins = new Set(['https://origin.example', 'https://cdn.example']);
  for (const value of ['https://origin.example/app', 'https://cdn.example/a.js?x=1', 'data:image/png,x', 'blob:https://origin.example/id', 'about:blank']) {
    assert.equal(requestAllowed(value, origins), true, value);
  }
  for (const value of ['http://origin.example/', 'https://origin.example:8443/', 'https://u:p@origin.example/',
    'http://169.254.169.254/latest', 'file:///etc/passwd', 'chrome://version', 'ftp://origin.example/', 'not a url']) {
    assert.equal(requestAllowed(value, origins), false, value);
  }
});

test('wildcard suffix policy matches subdomains and apex of pinned protocol only', () => {
  const policy = createRequestPolicy(['https://origin.example', 'https://*.cdn.example', 'https://*.static.example/']);
  for (const value of ['https://cdn.example/a.js', 'https://a.cdn.example/x.png', 'https://a.b.cdn.example/y.css',
    'https://static.example/z.png', 'https://pss.static.example/static/i.png']) {
    assert.equal(requestAllowed(value, policy), true, value);
  }
  for (const value of ['http://a.cdn.example/', 'https://a.cdn.example:8443/', 'https://xcdn.example/',
    'https://cdn.example.attacker.test/', 'https://a.cdn.example.evil.test/', 'ftp://cdn.example/x']) {
    assert.equal(requestAllowed(value, policy), false, value);
  }
  assert.equal(requestAllowed('https://origin.example/app', policy), true);
});

test('wildcard hardening: public-suffix and single-label bases are rejected, never widened', () => {
  const p1 = createRequestPolicy(['https://*.com', 'https://*.cn', 'https://*.co.uk', 'https://*.uk', 'https://*.static.example']);
  assert.equal(p1.rejected.length, 4, JSON.stringify(p1.rejected));
  assert.equal(requestAllowed('https://any-site.com/x', p1), false);
  assert.equal(requestAllowed('https://any-site.cn/x', p1), false);
  assert.equal(requestAllowed('https://a.co.uk/x', p1), false);
  assert.equal(requestAllowed('https://pss.static.example/x', p1), true);
  const p2 = createRequestPolicy(['https://*.evilcom', 'https://*evil']); // 无点基座 / 无点伪通配（两者都拒绝）
  assert.equal(p2.rejected.length, 2);
  assert.equal(requestAllowed('https://a.evilcom/x', p2), false);
  // 无点伪通配落精确集（惰性条目）：既不通配也绝不放宽
  assert.equal(p2.suffix.size, 0);
  assert.equal(requestAllowed('https://evil/x', p2), false);
  assert.equal(requestAllowed('https://*evil/x', p2), false);
});

test('registrable host: public suffix plus one label; addresses, single-label names and wildcard DNS services are not registrable', () => {
  assert.equal(registrableHost('a.b.example.com'), 'example.com');
  assert.equal(registrableHost('passport.example.co.uk'), 'example.co.uk');
  assert.equal(registrableHost('EXAMPLE.COM.'), 'example.com');
  assert.equal(registrableHost('192.0.2.10'), null);
  assert.equal(registrableHost('host'), null);
  assert.equal(registrableHost('a.192-0-2-10.nip.io'), null);
  assert.equal(registrableHost('a.10-0-0-1.sslip.io'), null);
  assert.equal(registrableHost('x.unknown-tld'), null);
});

test('same-site target: same registrable domain and same port (or none); bare addresses only match themselves', () => {
  assert.equal(sameSiteTarget('https://passport.example.com/x', 'https://www.example.com/'), true);
  assert.equal(sameSiteTarget('http://www.example.com/', 'https://www.example.com/'), true);
  assert.equal(sameSiteTarget('https://www.example.com:8443/', 'https://www.example.com/'), false);
  assert.equal(sameSiteTarget('https://example.org/', 'https://www.example.com/'), false);
  assert.equal(sameSiteTarget('https://u:p@www.example.com/', 'https://www.example.com/'), false);
  assert.equal(sameSiteTarget('https://example.com.evil.test/', 'https://www.example.com/'), false);
  assert.equal(sameSiteTarget('http://192.0.2.10:8080/', 'http://192.0.2.10:8080/'), true);
  assert.equal(sameSiteTarget('http://192.0.2.10/', 'http://192.0.2.10:8080/'), false);
});

test('same-site redirect rule: a server redirect chain that starts allowed and stays on the site; off unless enabled', () => {
  const rule = createSameSiteRedirectRule('https://www.example.com/');
  const req = (chain, url) => ({ redirectChain: () => chain.map((u) => ({ url: () => u })), url: () => url });
  const startAllowed = (u) => u.startsWith('https://www.example.com/');
  assert.equal(rule.allows(req(['https://www.example.com/login'], 'https://passport.example.com/'), startAllowed), true);
  assert.equal(rule.allows(req([], 'https://passport.example.com/'), startAllowed), false, 'a visitor navigation is not in a server chain');
  assert.equal(rule.allows(req(['https://www.example.com/'], 'https://www.example.com/'), startAllowed), true);
  assert.equal(rule.allows(req(['https://www.example.com/'], 'https://other.example.org/'), startAllowed), false);
  assert.equal(rule.allows(req(['https://www.example.com/'], 'https://www.example.com:8443/'), startAllowed), false);
  assert.equal(createSameSiteRedirectRule('https://a.example/', { enabled: false }).allows(req([], 'https://a.example/'), () => true), false);
  assert.equal(createSameSiteRedirectRule('not a url').allows(req([], 'https://a.example/'), () => true), false);
});
