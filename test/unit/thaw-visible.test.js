'use strict';
// 留着的页解冻以后要重新被看见（thawVisible，缺省关；见 docs/EDGE.md“一个人的页留着”）。这一层只用一张假的页：看交给浏览器的命令。
//   冻住是浏览器的“页面生命周期”命令。解冻以后浏览器仍把这一页当成看不见的：动画帧不跑、尺寸观察器不通知。开着 thawVisible 时解冻再让它重新被看见，
//   下一次冻回去之前先撤掉（那一条命令开着的时候页面冻不住：定时器照跑）
const test = require('node:test');
const assert = require('node:assert/strict');
const { CaptureSession } = require('../../lib/capture');
const { normalizeEngineOptions } = require('../../lib/engine-options');
const { settingsFromEnv } = require('../../service/collector');

// 一张假的页：只记下交给浏览器的命令。without：浏览器不认的那一条命令（老版本）
function page(options, without) {
  const config = normalizeEngineOptions(Object.assign({ originUrl: 'http://example.test' }, options));
  const sent = [];
  const sess = Object.create(CaptureSession.prototype);
  Object.assign(sess, { config, cdp: { send: async (method, params) => { if (method === without) throw new Error('method not found'); sent.push(method + ' ' + JSON.stringify(params)); } }, page: { isClosed: () => false }, dead: false, closed: false });
  return { sess, sent, config };
}
const FROZEN = 'Page.setWebLifecycleState {"state":"frozen"}', ACTIVE = 'Page.setWebLifecycleState {"state":"active"}';
const SHOWN = 'Emulation.setFocusEmulationEnabled {"enabled":true}', HIDDEN = 'Emulation.setFocusEmulationEnabled {"enabled":false}';

test('不给（缺省）：冻、解冻还是原来的两条命令，没有别的——和以前一模一样', async () => {
  const p = page({});
  assert.equal(p.config.thawVisible, false);
  await p.sess.freeze();
  assert.equal(p.sess.frozen, true);
  await p.sess.thaw();
  assert.equal(p.sess.frozen, false);
  assert.deepEqual(p.sent, [FROZEN, ACTIVE]);
});

test('开着：解冻以后让这一页重新被看见；下一次冻回去之前先撤掉，冻得住', async () => {
  const p = page({ thawVisible: true });
  await p.sess.freeze();
  await p.sess.thaw();
  assert.deepEqual(p.sent, [FROZEN, ACTIVE, SHOWN]);
  await p.sess.freeze();
  assert.equal(p.sess.frozen, true);
  assert.deepEqual(p.sent.slice(3), [HIDDEN, FROZEN], '先撤掉、再冻');
  await p.sess.thaw();
  assert.deepEqual(p.sent.slice(5), [ACTIVE, SHOWN], '解冻几回、重新被看见几回');
});

test('开着、浏览器不认这一条命令：解冻、冻回去都照旧做得完，和以前一样', async () => {
  const p = page({ thawVisible: true }, 'Emulation.setFocusEmulationEnabled');
  await p.sess.freeze();
  await p.sess.thaw();
  assert.equal(p.sess.frozen, false);
  await p.sess.freeze();
  assert.equal(p.sess.frozen, true);
  assert.deepEqual(p.sent, [FROZEN, ACTIVE, FROZEN]);
});

test('没冻着的页叫它解冻：什么都不做', async () => {
  const p = page({ thawVisible: true });
  await p.sess.thaw();
  assert.deepEqual(p.sent, []);
});

test('选项：只认布尔，缺省关；收 DOM 的服务读 RBI_THAW_VISIBLE（只有 1 算开）', () => {
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test' }).thawVisible, false);
  assert.equal(normalizeEngineOptions({ originUrl: 'http://example.test', thawVisible: true }).thawVisible, true);
  assert.throws(() => normalizeEngineOptions({ originUrl: 'http://example.test', thawVisible: '1' }), /thawVisible must be a boolean/);
  const base = { RBI_ORIGIN: 'http://example.test', RBI_COLLECT_SECRET: '0123456789abcdef0123' };
  assert.equal(settingsFromEnv(base).thawVisible, false);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_THAW_VISIBLE: '1' })).thawVisible, true);
  assert.equal(settingsFromEnv(Object.assign({}, base, { RBI_THAW_VISIBLE: 'true' })).thawVisible, false, '只有 1 算开');
});
