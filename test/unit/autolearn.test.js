'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isDangerousPath, schemaFingerprint, createAutoLearner } = require('../../edge/lib/autolearn');
const { applyPresets } = require('../../edge/lib/presets');

test('isDangerousPath rejects logout/password/revoke paths and allows normal pages', () => {
  for (const p of ['/logout', '/api/v1/signout', '/settings/change-password', '/account/delete-account', '/oauth/revoke', '']) {
    assert.equal(isDangerousPath(p), true, 'should block ' + p);
  }
  for (const p of ['/dashboard', '/projects/proj_1/timeline', '/reports', '/api/v1/items']) {
    assert.equal(isDangerousPath(p), false, 'should allow ' + p);
  }
});

test('schemaFingerprint hashes keys/types only (0 business values), detects sensitive keys and schema drift', () => {
  const fp1 = schemaFingerprint(Buffer.from(JSON.stringify({ id: 1, title: 'Alpha', items: [{ name: 'x', count: 10 }] })));
  const fp2 = schemaFingerprint(Buffer.from(JSON.stringify({ id: 999, title: 'Completely Different Value', items: [{ name: 'yyy', count: 42 }] })));
  const fp3 = schemaFingerprint(Buffer.from(JSON.stringify({ id: 1, title: 'Alpha', items: [{ name: 'x', score: 'high' }] })));
  assert.ok(fp1 && fp2 && fp3);
  assert.equal(fp1.hash, fp2.hash, 'different business values with same schema must share hash');
  assert.notEqual(fp1.hash, fp3.hash, 'schema change must change hash');
  assert.equal(fp1.sensitive, false);

  const fpSec = schemaFingerprint(Buffer.from(JSON.stringify({ user: 'a', api_key: 'sk-12345' })));
  assert.equal(fpSec.sensitive, true, 'must flag sensitive key name');
});

test('createAutoLearner enforces rate limits, detects API & shell drift, and tracks self-heal recovery', () => {
  const al = createAutoLearner({ maxPagesPerMin: 2, maxPages: 10, maxRules: 5, healCooldownMs: 500 });
  const manifest = { pages: {}, rules: {} };
  assert.equal(al.canLearnPage('/logout', manifest), false);
  assert.equal(al.canLearnPage('/p1', manifest), true);
  assert.equal(al.canLearnPage('/p2', manifest), true);
  assert.equal(al.canLearnPage('/p3', manifest), false, 'rate limit exceeded');

  const o1 = al.observeApi({ page: '/reports', rule: 'GET /api/reports', status: 200, contentType: 'application/json', size: 120, bodyBuf: Buffer.from('{"a":1}') });
  assert.equal(o1.firstSeen, true);
  assert.equal(o1.drifted, false);
  const o2 = al.observeApi({ page: '/reports', rule: 'GET /api/reports', status: 200, contentType: 'application/json', size: 140, bodyBuf: Buffer.from('{"a":1,"b":"new"}') });
  assert.equal(o2.drifted, true);
  assert.deepEqual(o2.affectedPages, ['/reports']);
  let st = al.state();
  assert.equal(st.observation.drifts, 1);
  assert.equal(st.heal.state, 'healing');
  assert.deepEqual(st.heal.stalePages, ['/reports']);

  al.noteHealed('/reports');
  st = al.state();
  assert.equal(st.heal.state, 'idle');
  assert.equal(st.heal.recovered, 1);
  assert.deepEqual(st.heal.stalePages, []);

  assert.equal(al.noteShellChange('hash-v1'), false);
  assert.equal(al.noteShellChange('hash-v2'), true);
  assert.equal(al.state().heal.state, 'healing');
});

test('universal preset configures zero-config reverse-proxy flags without overriding explicit user env', () => {
  const env = { RBI_UX_MODE: 'universal', RBI_KEEP_PAGE_MAX: '32' };
  const out = applyPresets(env);
  assert.equal(out.RBI_ZEROCONF, '1');
  assert.equal(out.RBI_AUTOLEARN, '1');
  assert.equal(out.RBI_SELFHEAL, '1');
  assert.equal(out.RBI_USER_WRITES, '1');
  assert.equal(out.RBI_PROXY_LOGIN, '1');
  assert.equal(out.RBI_KEEP_PAGE_MAX, '32', 'explicit env wins');
});
