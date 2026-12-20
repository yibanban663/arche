'use strict';
// S6 简化：把几十个零散的 RBI_* 开关收敛成 3 套经过验证的预设（RBI_UX_MODE=safe|fast|compat）。
// 规则：
//   - 不设 RBI_UX_MODE 时什么都不改，保持与旧版 100% 一致；
//   - 显式传入的单个 RBI_* 环境变量永远优先覆盖预设值；
//   - 实测无收益的 RBI_DELTA 在全部预设里均显式保持关闭（0）。

const SAFE = Object.freeze({
  RBI_WS_BLOCK: '1',
  RBI_SKEL_B64: '1',
  RBI_REACH: '1',
  RBI_RETRY_PAGE: '1',
  RBI_ROLE_FP: '1',
  RBI_ID_OFFERED: '1',
  RBI_STATE_ASYNC: '1',
  RBI_CANVAS_BITMAP: '1',
  RBI_STYLE_URLS: '1',
  RBI_PROTO_URLS: '1',
  RBI_THAW_VISIBLE: '1',
  RBI_THAW_QUIET: '1',
  RBI_KEEP_WAIT: '1',
  RBI_KEPT_JOB_FIRST: '1',
  RBI_KEEP_REAL: '1',
  RBI_SPARE_DOCS_ASIDE: '1',
  RBI_DELTA: '0',
});

const COMPAT = Object.freeze(Object.assign({}, SAFE, {
  RBI_SHAPE_TEXT: '1',
  RBI_CSS_ONCE: '1',
  RBI_MORPH: '0',
  RBI_EARLY_FRAME: '0',
  RBI_EARLY_OPEN: '0',
  RBI_PREFETCH: '0',
}));

const FAST = Object.freeze(Object.assign({}, SAFE, {
  RBI_SHAPE_TEXT: '1',
  RBI_CSS_ONCE: '1',
  RBI_MORPH: '1',
  RBI_GO: '1',
  RBI_ACT_PREFETCH: '0',
  RBI_OPTIMISTIC_UI: '1',
  RBI_LOCAL_VIEWPORT: '1',
  RBI_CLICK_FILTER: '1',
  RBI_SWR_CACHE: '1',
  RBI_KEEP_PAGE_MS: '90000',
  RBI_KEEP_PAGE_MAX: '16',
  RBI_KEEP_HOT_MS: '10000',
  RBI_PAGE_WATCH: '1',
  RBI_SANITIZE_WORKERS: '1',
  RBI_CALLS_FILE: '1',
  RBI_CALLS_SOON: '1',
  RBI_QUIET_MS: '120',
  RBI_QUIET_LONG_MS: '350',
  RBI_QUIET_SHORT_MS: '60',
  RBI_QUIET_LOCAL_MS: '45',
  RBI_WARM_PAGES: '2',
  RBI_WARM_PREPARE: '1',
  RBI_PREPARE_PAGE: '1',
  RBI_PREFETCH: '1',
  RBI_PREFETCH_EAGER: '0',
  RBI_PREFETCH_CAPTURE: '0',
  RBI_FOREGROUND_FIRST: '1',
  RBI_PREFETCH_CAPTURE_CALLS: '300',
  RBI_EARLY_FRAME: '1',
  RBI_EARLY_OPEN: '1',
  RBI_EARLY_OPEN_PAGES_ONLY: '1',
  RBI_EARLY_HOLD_MS: '30',
  RBI_MORE_FRAMES: '24',
  RBI_STREAM_SSE: '1',
  RBI_TORN_SHARE: '10',
  RBI_TYPE_STREAM: '1',
  RBI_TYPE_PAUSE_MS: '220',
  RBI_PRECHECK_AGAIN: '1',
  RBI_PRECHECK_NOW: '1',
  RBI_PRECHECK_SKEL: '1',
  RBI_SKEL_FAST: '1',
  RBI_PRECHECK_SKIP: '1',
  RBI_LEAN_MEDIA: '1',
  RBI_V8_MAX_OLD_SPACE_MB: '192',
  RBI_BROWSER_MAX_RENDERS: '1500',
  RBI_FAST_FILL: '1',
  RBI_UISTATE: '1',
  RBI_LOCAL_UI: '1',
  RBI_DEHYDRATE: '1',
  RBI_DELTA: '0',
}));

const UNIVERSAL = Object.freeze(Object.assign({}, FAST, {
  RBI_ZEROCONF: '1',
  RBI_AUTOLEARN: '1',
  RBI_SELFHEAL: '1',
  RBI_USER_WRITES: '1',
  RBI_PROXY_LOGIN: '1',
}));

const PRESETS = Object.freeze({ safe: SAFE, compat: COMPAT, fast: FAST, universal: UNIVERSAL });

function applyPresets(env) {
  const src = env || process.env;
  const mode = String(src.RBI_UX_MODE || '').trim().toLowerCase();
  if (!mode) return src;
  const preset = PRESETS[mode];
  if (!preset) throw new Error('RBI_UX_MODE must be one of: ' + Object.keys(PRESETS).join(', '));
  const out = Object.assign({}, src);
  const explicitQuiet = src.RBI_QUIET_MS !== undefined && src.RBI_QUIET_MS !== '';
  for (const [k, v] of Object.entries(preset)) {
    if (k === 'RBI_QUIET_LOCAL_MS' && explicitQuiet && (out[k] === undefined || out[k] === '')) continue;
    if (out[k] === undefined || out[k] === '') out[k] = v;
  }
  return out;
}

function applyPresetsToProcessEnv() {
  const mode = String(process.env.RBI_UX_MODE || '').trim().toLowerCase();
  if (!mode) return null;
  const merged = applyPresets(process.env);
  for (const [k, v] of Object.entries(merged)) {
    if (process.env[k] === undefined || process.env[k] === '') process.env[k] = v;
  }
  return mode;
}

module.exports = { PRESETS, applyPresets, applyPresetsToProcessEnv };
