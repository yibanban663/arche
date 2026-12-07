'use strict';
// v0.134：入口脚本不得再写死限流缺省。此前 demo/server.js 在环境变量未设时显式传 60/240，把 v0.110 调高的
// 库层缺省（600/3000）整个盖掉——线上引擎一直是每 IP 每分钟 60 个新会话，共用出口 IP 的内网一开门就被拒。
const test = require('node:test');
const assert = require('node:assert/strict');
const { startDemo, rateFromEnv } = require('../demo/server');
const { normalizeOptions } = require('../lib/options');

const KEYS = ['ORIGIN_PORT', 'DEMO_PORT', 'SESSION_RATE_PER_MIN', 'SESSION_GLOBAL_RATE_PER_MIN'];

// 用假的 createMirror 接住入口实际传入的选项；端口取 0（回环上的临时端口），不与任何服务冲突
async function captureOptions(env) {
  const saved = {};
  for (const k of KEYS) { saved[k] = process.env[k]; if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  try {
    let seen = null;
    const handle = () => {};
    const running = await startDemo((options) => { seen = options; return { handleRequest: handle, handleUpgrade: handle, async close() {} }; });
    await running.close();
    return seen;
  } finally {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('v0.134 入口：限流环境变量未设时不传缺省，落到库层的 600/3000', async () => {
  const seen = await captureOptions({ ORIGIN_PORT: '0', DEMO_PORT: '0' });
  assert.equal(seen.sessionRatePerMin, undefined);
  assert.equal(seen.sessionGlobalRatePerMin, undefined);
  assert.match(normalizeOptions(seen).capacitySummary, /newSessions\/min=600\(per IP\)\/3000\(global\)$/);
});

test('v0.134 入口：显式设置的限流值按设置生效', async () => {
  const seen = await captureOptions({ ORIGIN_PORT: '0', DEMO_PORT: '0', SESSION_RATE_PER_MIN: '120', SESSION_GLOBAL_RATE_PER_MIN: '480' });
  assert.equal(seen.sessionRatePerMin, 120);
  assert.equal(seen.sessionGlobalRatePerMin, 480);
  assert.match(normalizeOptions(seen).capacitySummary, /newSessions\/min=120\(per IP\)\/480\(global\)$/);
});

test('v0.134 rateFromEnv：空串视为未设，0（不限）原样保留', () => {
  assert.equal(rateFromEnv(undefined), undefined);
  assert.equal(rateFromEnv(''), undefined);
  assert.equal(rateFromEnv('0'), 0);
  assert.equal(rateFromEnv('600'), 600);
});
