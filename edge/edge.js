'use strict';
// 边缘：对人。不开浏览器——访客的连接止在这里，像源站那种服务一样接；
// 要新的页面 DOM 时找引擎（../lib/engine.js）：缺省经收 DOM 的服务（../service/collector.js，另一个进程，只挂在内部网络上），
// RBI_ENGINE=local 时引擎就开在本进程里。数据请求由这里拿真凭证去源站取。凭证只在这儿的内存里，不发给任何浏览器。
//
// 访客能拿到的只有：去掉脚本的页面 DOM、样式与静态资源（不含源站脚本文件）、一份固定的通用脚本（public/rbi.js，不含任何站点业务）。
//
// 清单（manifest）：哪些页面可以给、哪些接口可以转、哪些资源可以给。还没有清单时是侦察模式——照着页面真正发出的请求学出来；
// 学完关掉（/rbi/admin/learn）之后，清单以外的页面不给、接口不转、资源不给。
//
// 登录后按角色留样子（lib/roles.js，见 docs/role-shape.md）：登录之后的页面同一角色大体是同一个样子，不一样的是里面的数据。
// 同一角色、同一路径形态全场留一份去掉了业务数据的样子；样子已经有了的打开不去收页、不占同时收页的名额——
// 边缘用这个访客自己的凭证按样子记下的接口取数据，把槽填进样子。抠不干净的页面不共用，退回按人收页。
//
// 环境变量（站点专名不在这里，在站点配置里，见 site/example.js 和 docs/EDGE.md）。
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { applyPresetsToProcessEnv } = require('./lib/presets');
const UX_MODE = applyPresetsToProcessEnv();
const path = require('node:path');
const zlib = require('node:zlib');
const { WebSocket } = require('ws');
const { createEngine } = require('../lib/engine');
const { CaptureChannel } = require('../service/channel');
const shapeLib = require('./lib/shape');
const standin = require('./lib/standin');
const cookiejar = require('./lib/cookiejar');
const { createAutoLearner } = require('./lib/autolearn');
const { createStateStore } = require('./lib/statestore');
const { createCollectorPool } = require('./lib/pool');
const { renderPrometheusMetrics } = require('./lib/metrics');
const { createUiStateCache } = require('./lib/uistate');
const { sanitizeCheckpoint } = require('./lib/dehydrate');
const fastfill = require('./lib/fastfill');
const pagecalls = require('./lib/pagecalls');
const perturbLib = require('./lib/perturb');
const clean = require('./lib/clean');
const scrubLib = require('./lib/scrub');
const { createTidyPool } = require('./lib/tidy-pool');
const cssImports = require('./lib/cssimports');
const createRoleShapes = require('./lib/roles');
const navfp = require('./lib/navfp');
const { makeIsId, shapeWith, shapeWithGiven, toPatterns } = require('./lib/ids');
const offeredLib = require('./lib/offered');
const callLogLib = require('./lib/calls');
const { startShellCheck } = require('./lib/shellcheck');

// —— 这个站点的几样东西：地址、登录、登录结果里怎么取出角色、空壳路径。在一个配置模块里（RBI_SITE 给它的路径）——
// 这个文件和 lib/ 里没有站点专名，换站点只换那一个模块
// bare = 没有模块、只给了回源地址（RBI_ZEROCONF，见下）：地址只从 RBI_ORIGIN 来；“怎么向源站换令牌”可以没有
function siteConfig(s, bare) {
  const bad = (what) => { throw new Error('site configuration: ' + what); };
  if (!s || typeof s !== 'object' || Array.isArray(s)) bad('the module must export an object');
  let origin = null;
  try { origin = new URL(process.env.RBI_ORIGIN || (bare ? '' : s.origin)); } catch (e) { bad('origin must be an address'); }
  if ((origin.protocol !== 'http:' && origin.protocol !== 'https:') || origin.username || origin.password) bad('origin must be an http(s) address without credentials');
  const isPath = (v) => typeof v === 'string' && (v === '/' || /^\/[^/\\?#]/.test(v)) && !v.includes('://');
  if (!isPath(s.loginPath)) bad('loginPath must be a path');
  if (!isPath(s.homePath) && !(bare && s.homePath === null)) bad('homePath must be a path'); // 只给了回源地址时没有“登录之后落在哪一页”（登不了）
  for (const k of ['loginRequest', 'loginResult', 'storage']) if (typeof s[k] !== 'function' && !(bare && k !== 'storage' && s[k] === null)) bad(k + ' must be a function');
  if (!Array.isArray(s.held) || !s.held.every(isPath)) bad('held must be a list of paths');
  if (!Array.isArray(s.shellRules) || !s.shellRules.every((r) => typeof r === 'string' && /^GET \//.test(r))) bad('shellRules must be a list like "GET /path"');
  // ids：这个站点的编号长什么样（正则，或正则的写法）。可给可不给；给了就得条条是正则（见 lib/ids.js）
  const ids = s.ids === undefined || s.ids === null ? [] : toPatterns(s.ids);
  if (!ids) bad('ids must be a list of regular expressions');
  const v = s.viewport || {};
  const w = Number(v.w), h = Number(v.h);
  if (!(Number.isInteger(w) && w >= 320 && w <= 2560) || !(Number.isInteger(h) && h >= 240 && h <= 1600)) bad('viewport must be { w, h } inside 320–2560 x 240–1600');
  const locale = s.locale || {};
  const lang = typeof locale.lang === 'string' && locale.lang ? locale.lang : 'en-US';
  const tz = typeof locale.tz === 'string' && /^[A-Za-z]+(_[A-Za-z0-9+]+)*(\/[A-Za-z0-9_+\-]+){1,2}$/.test(locale.tz) ? locale.tz : 'UTC';
  let tzMin;
  if (Number.isInteger(locale.tzOffsetMin)) tzMin = locale.tzOffsetMin;
  else { // 没给就按这个时区算（边缘启动那一刻的偏移；有夏令时的时区换的时候要重启，或者直接给 tzOffsetMin）
    try {
      const at = new Date();
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at);
      const g = (t) => Number((parts.find((x) => x.type === t) || {}).value);
      tzMin = Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - at.getTime()) / 60000);
    } catch (e) { bad('locale.tz is not a time zone'); }
  }
  return { origin: origin.href, loginPath: s.loginPath, homePath: s.homePath, loginRequest: s.loginRequest, loginResult: s.loginResult, storage: s.storage,
    held: s.held.slice(), shellRules: s.shellRules.slice(), viewport: { w, h }, lang, tz, tzMin, ids };
}
// 只给回源地址就能起（RBI_ZEROCONF，缺省关）：没有站点配置模块时按缺省——登录页 /login、首页 /、没有空壳页、没有放行的接口、
// 不知道怎么向源站换令牌（登不了）、视口和语言时区都是缺省。没登录的人也不只有登录页了：哪一页都照源站给不带凭证的人的样子给（见 anonRedirect）。
// 带着模块时和原来一样，这个开关不起别的作用
const ZEROCONF = process.env.RBI_ZEROCONF === '1';
const PROXY_LOGIN = process.env.RBI_PROXY_LOGIN === '1';
const AUTOLEARN = process.env.RBI_AUTOLEARN === '1'; // S2.2 首访自动入表（仅限同源只读 GET，排除登出/改密，带限速）
const SELFHEAL = process.env.RBI_SELFHEAL === '1'; // S2.3 漂移检测与自愈（外壳/JSON 形态变化时自动失效旧模板并冷却重收）
const USER_WRITES = process.env.RBI_USER_WRITES === '1'; // 通用反向代理模式：真实访客手势（/rbi/act）触发的同源写请求允许透传（永不入静态自动清单、不共享、写后清缓存）
const SSO_ORIGINS = new Set(String(process.env.RBI_SSO_ORIGINS || '').split(',').map((s) => { try { return new URL(s.trim()).origin; } catch (e) { return ''; } }).filter(Boolean));
const autoLearn = createAutoLearner({ healCooldownMs: Number(process.env.RBI_HEAL_COOLDOWN_MS || 30000) || 30000 });
let SITE, BARE = false; // BARE：这一次就是没有模块、只给了回源地址
try {
  if (!process.env.RBI_SITE) {
    if (!ZEROCONF) throw new Error('RBI_SITE must give the path of the site configuration module (see edge/site/example.js), or set RBI_ZEROCONF=1 to start with the origin alone');
    SITE = siteConfig({ origin: '', loginPath: process.env.RBI_LOGIN_PATH || '/login', homePath: PROXY_LOGIN ? (process.env.RBI_HOME_PATH || '/') : null, loginRequest: null, loginResult: null, storage: () => ({}), held: [], shellRules: [], viewport: { w: 1400, h: 900 }, locale: {} }, true);
    BARE = true;
  } else SITE = siteConfig(require(path.resolve(process.env.RBI_SITE)));
} catch (e) { console.error(e && /^site configuration|^RBI_SITE/.test(String(e && e.message)) ? String(e.message) : 'site configuration could not be loaded: ' + String(e && e.code || 'error')); process.exit(2); }

const ORIGIN = new URL(SITE.origin);
const ENGINE_MODE = process.env.RBI_ENGINE === 'local' ? 'local' : 'remote'; // local：引擎开在本进程里；缺省经收 DOM 的服务
const COLLECT_URL = process.env.RBI_COLLECT_URL || 'ws://rbi-collector:18136/ws';
const COLLECT_URLS = String(process.env.RBI_COLLECT_URLS || COLLECT_URL).split(',').map((s) => s.trim()).filter(Boolean);
const PROXY_DOC = process.env.RBI_PROXY_DOC;
const METRICS_PUBLIC = process.env.RBI_METRICS_PUBLIC === '1';
const BREAKER_FAILS = Math.max(1, Number(process.env.RBI_BREAKER_FAILS || 2) || 2);
const BREAKER_COOLDOWN_MS = Math.max(200, Number(process.env.RBI_BREAKER_COOLDOWN_MS || 5000) || 5000);
const FAST_FILL = process.env.RBI_FAST_FILL === '1';
const UISTATE_ON = process.env.RBI_UISTATE === '1';
const LOCAL_UI = process.env.RBI_LOCAL_UI === '1';
const DEHYDRATE = process.env.RBI_DEHYDRATE === '1';
const SWR_FRESH_MS = Math.max(0, Number(process.env.RBI_SWR_FRESH_MS || 0) || 0);
const LEAN_MEDIA = process.env.RBI_LEAN_MEDIA === '1';
const V8_MAX_OLD_SPACE_MB = Math.max(0, Number(process.env.RBI_V8_MAX_OLD_SPACE_MB || 0) || 0);
const BROWSER_MAX_RENDERS = Math.max(0, Number(process.env.RBI_BROWSER_MAX_RENDERS || 0) || 0);
const uiState = createUiStateCache();
const fastCleanCache = new Map();
const API_ORIGINS = new Set(String(process.env.RBI_API_ORIGINS || '').split(',').map((s) => { try { return new URL(s.trim()).origin; } catch (e) { return ''; } }).filter(Boolean));
const MAX_DOWNLOAD_BYTES = Math.max(1024, Number(process.env.RBI_MAX_DOWNLOAD_BYTES || 50 * 1024 * 1024) || 50 * 1024 * 1024);
const MAX_UPLOAD_BYTES = Math.max(1024, Number(process.env.RBI_MAX_UPLOAD_BYTES || 10 * 1024 * 1024) || 10 * 1024 * 1024);
const pendingUploads = new Map(); // uploadId -> { sid, name, mime, b64, at }
const SECRET = process.env.RBI_COLLECT_SECRET || '';
const ADMIN_SECRET_RAW = String(process.env.RBI_ADMIN_SECRET || '').trim();
const ADMIN_SECRET = ADMIN_SECRET_RAW || SECRET;
const REDIS_URL = String(process.env.RBI_REDIS_URL || '').trim();
const REDIS_PREFIX = String(process.env.RBI_REDIS_PREFIX || ('arche:' + ORIGIN.host.replace(/[^A-Za-z0-9._-]/g, '_') + ':')).trim();
const SESSION_SECRET = String(process.env.RBI_SESSION_SECRET || SECRET); // 独立管理密钥：配了 RBI_ADMIN_SECRET 后，collector 持有的 RBI_COLLECT_SECRET 无法访问 /rbi/admin/*
const STATE = process.env.RBI_STATE_DIR || '/state';
const MANIFEST_FILE = path.join(STATE, 'manifest.json');
const SCRIPT_FILE = path.join(__dirname, 'public', 'rbi.js');
const int = (name, fallback) => { const v = Number(process.env[name]); return Number.isInteger(v) && v > 0 ? v : fallback; };
const WORKER_PREFIX = /^s\d+w\d+-$/.test(String(process.env.RBI_WORKER_PREFIX || '')) ? String(process.env.RBI_WORKER_PREFIX) : '';
const MAX_PAR = int('RBI_MAX_PAR', 6); // 同时在算的页面上限
const MAX_QUEUE = int('RBI_MAX_QUEUE', 200);
const QUEUE_MAX_MS = int('RBI_QUEUE_MAX_MS', 20000); // 排队最多等多久，过了就回“忙”
const JOB_TIMEOUT_MS = int('RBI_JOB_TIMEOUT_MS', 30000);
const SESSION_TTL_MS = int('RBI_SESSION_TTL_MS', 7200000);
const MAX_SESSIONS = int('RBI_MAX_SESSIONS', 2000);
const UPSTREAM_TIMEOUT_MS = int('RBI_UPSTREAM_TIMEOUT_MS', 15000);
const PAGE_TTL_MS = int('RBI_PAGE_TTL_MS', 5000); // 收下的页面给多长时间
const PAGE_CACHE_MAX = int('RBI_PAGE_CACHE_MAX', 200);
// 引擎开在本进程里时（RBI_ENGINE=local）：一个人收完的那一页冻着最多留多久、同时最多留几页（与收 DOM 的服务那边的 RBI_KEEP_PAGE_MS / RBI_KEEP_PAGE_MAX 同义）
const whole = (name, fallback) => { const v = Number(process.env[name]); return Number.isInteger(v) && v >= 0 ? v : fallback; };
const KEEP_MS = whole('RBI_KEEP_PAGE_MS', 20000), KEEP_MAX = whole('RBI_KEEP_PAGE_MAX', 8);
const WARM_PAGES = whole('RBI_WARM_PAGES', 0); // 引擎开在本进程里时：没事先备几张空白页（与收 DOM 的服务那边的 RBI_WARM_PAGES 同义）。缺省 0：不备
const WARM_PREPARE = process.env.RBI_WARM_PREPARE === '1'; // 引擎开在本进程里时：备空白页的时候连开场里和任务无关的几样一起装好（与收 DOM 的服务那边的 RBI_WARM_PREPARE 同义）。缺省关
const QUIET_MS = whole('RBI_QUIET_MS', 300); // 引擎开在本进程里时：静止窗口（与收 DOM 的服务那边的 RBI_QUIET_MS 同义）。缺省 300 毫秒：和以前一样
const SHAPE_QUIET_MS = 300; // 为抠样子收的那几次的静止窗口（任务上带给引擎，见 collectRecorded）：要整页，不跟着 RBI_QUIET_MS 缩
if (ENGINE_MODE === 'local' && process.env.RBI_QUIET_MS && QUIET_MS !== Number(process.env.RBI_QUIET_MS)) { console.error('RBI_QUIET_MS must be a whole number between 0 and 60000 (milliseconds)'); process.exit(2); }
// 长的、短的两个静止窗口（毫秒），管的是“这个人的这一页往常有几个数据请求”这件事（lib/calls.js 记着个数）：
//   为什么不能干脆把窗口调小：有的应用加载是两段式——先发几个请求，自己停一会儿（可以比窗口还长），再发几个，窗口短了就在半截拍下来。
//   长的（RBI_QUIET_LONG_MS，收 DOM 的服务那边也读它）：还说不准往常几个的时候（学的时候）、和还没到往常个数的时候，等这么久。不带 = 和平常的一样，那这整件事都不开
//   短的（RBI_QUIET_SHORT_MS，只在边缘上带）：到了往常个数之后只等这么久。不带就是平常的窗口
const QUIET_LONG_MS = Math.max(QUIET_MS, whole('RBI_QUIET_LONG_MS', QUIET_MS));
if (ENGINE_MODE === 'local' && process.env.RBI_QUIET_LONG_MS && QUIET_LONG_MS !== Math.max(QUIET_MS, Number(process.env.RBI_QUIET_LONG_MS))) { console.error('RBI_QUIET_LONG_MS must be a whole number between 0 and 60000 (milliseconds)'); process.exit(2); }
const QUIET_SHORT_MS = whole('RBI_QUIET_SHORT_MS', QUIET_MS);
if (ENGINE_MODE === 'local' && process.env.RBI_QUIET_SHORT_MS && QUIET_SHORT_MS !== Number(process.env.RBI_QUIET_SHORT_MS)) { console.error('RBI_QUIET_SHORT_MS must be a whole number between 0 and 60000 (milliseconds)'); process.exit(2); }
const CALLS_ON = QUIET_LONG_MS > QUIET_MS; // 长窗口开着才记个数、才给任务带（见 lib/calls.js 的 plan）
// 往常几个数据请求怎么记、怎么认（两样都缺省关：只放在内存里、最近三回都一样才认，和以前一样。见 lib/calls.js）：
//   RBI_CALLS_SOON=1   两回就认，说的是最近几回里最大的那个（只会比看见过的大，不会小）
//   RBI_CALLS_FILE=1   记到盘上（状态目录里的 calls.json）：边缘重新起一遍不用从头学。文件里连着源站外壳的指纹，源站换了版本就不要了
const CALLS_SOON = process.env.RBI_CALLS_SOON === '1';
const CALLS_FILE = process.env.RBI_CALLS_FILE === '1';
const CALLS_FILE_PATH = path.join(STATE, 'calls.json');
const callLog = callLogLib.createCallLog(Object.assign({ soon: CALLS_SOON }, CALLS_FILE ? { file: CALLS_FILE_PATH, log: (m) => log(m) } : {})); // 这一页往常有几个数据请求
const PREFETCH = process.env.RBI_PREFETCH === '1'; // 预取：访客的鼠标指着站内链接，先把那一页填好留着（见下面“预取”）。缺省关
const PREFETCH_EAGER = PREFETCH && process.env.RBI_PREFETCH_EAGER === '1'; // 预取不等鼠标：一页换上来之后，固定脚本就把这一页上的去处挨个要来备着（见 public/rbi.js 的 warmLinks）。缺省关：只在鼠标指着链接时才要
const PREFETCH_CAPTURE = PREFETCH && process.env.RBI_PREFETCH_CAPTURE === '1'; // 没有能用的样子的页（按人收的、样子还没抠出来的）预取时也替他先收一页备着，他真点的时候直接换上、再悄悄要一份新的（见 warmPage）。缺省关：这种页预取不了，真点的时候照常收
const WARM_TTL_MS = int('RBI_PREFETCH_TTL_MS', PREFETCH_EAGER || PREFETCH_CAPTURE ? 60000 : PAGE_TTL_MS); // 先备着的那一页备多久（毫秒）：过了这么久他还没点，就不拿它换，照常收。缺省：没开下面两样时和短缓存一样长；开了 60 秒——备着的这一页他换上去之后边缘这边再悄悄给他要一份新的（见 public/rbi.js 的 refresh），所以备得久一点只是头一下看到的旧一点儿，代价是备着的这几页隔这么久要重新备一遍
const WARM_CAPTURE_MAX = int('RBI_PREFETCH_CAPTURE_MAX', 2); // 同时替访客先收着备用的页最多几页（谁的都算）：到了就先不收，回空的
const WARM_CAPTURE_CALLS = int('RBI_PREFETCH_CAPTURE_CALLS', 40); // 一页一回收页要问几十上百次接口的（地图瓦片一类）：不等鼠标、一出来就要的时候不替他先收着备用；鼠标指上了才收
const WARM_RENEW_MS = 1500; // 先备着的那一页只剩不到这么点儿时间了：预取时不拿它凑数，重新填、重新收（访客从看到页到点常常要一秒上下，剩得太少的给他也用不上；固定脚本手里那一份快到期时要的新的一份也才来得及）
const EARLY_FRAME = process.env.RBI_EARLY_FRAME === '1'; // 页内点按先发一帧：带着操作的那一次，操作之后页面头一回变了、稳了一小会儿，就先把那一张发给访客（答应里带 early 和 follow），
                                                         // 停稳的那一张随后给（固定脚本拿着 follow 来要，见 follows）。缺省关：等到页面静止、只给那一张
const EARLY_OPEN = process.env.RBI_EARLY_OPEN === '1'; // 打开一页也先发一帧：他自己要一页、这一页要现收（没有样子可填）的那一回，页面一打开、变了、稳了一小会儿，就先把那一张给他
const EARLY_OPEN_PAGES_ONLY = process.env.RBI_EARLY_OPEN_PAGES_ONLY === '1'; // 带着操作的那一回，打开过程中的那一帧不先发（docs/EDGE.md“带着操作的那一回不先发打开过程中的那一帧”）：他点之前手上已经是这一页了，现打开的那一页打开时的样子（多半是空壳）不当他这一下“先发的那一帧”发给他。缺省关：照旧发，和以前一模一样
                                                       // （/rbi/page 的答应里带 early 和 follow；整页打开时文档里多一行 rbi-early 带着票），停稳的那一张随后给。缺省关
const TYPE_STREAM = process.env.RBI_TYPE_STREAM === '1'; // 输字不等：访客一串字的头一下就交、先发的那一帧换上了就放开忙（见 public/rbi.js 的 armType、followLater）。边缘这边：他又交了新的操作、上一回那一页还在等它静止，
                                                //   不等了，那一页放开留给他，新的一回接着用（见 collectPage、collect 的 handOver）。缺省关
const DELTA = process.env.RBI_DELTA === '1'; // 只发变了的那一块：页内操作回来时（先发的那一帧、停稳的那一张都算），边缘拿访客手上那一份和新的一份比，只发变了的那几处（lib/delta.js、见 deltaOf）。
                                              // 他手上那份不是这个会话最近发出去的、变得太多太大：照旧发整份。缺省关
const deltaLib = DELTA ? require('./lib/delta') : null;
const DELTA_MAX_OPS = Math.min(20000, Math.max(100, int('RBI_DELTA_MAX_OPS', 400))); // 只发变了的那一块：一份里最多几处（100–20000）。不给就是 400，和以前一模一样。页面一段一段画出来的，后面那一帧比他手上那一帧多出几百上千个小改动（每处都不大），
                                                                   // 400 处就改成发整份了：访客的浏览器要整份解析、再和手上的比着换页面。只在 RBI_DELTA 开着时有用
const STATE_ASYNC = process.env.RBI_STATE_ASYNC === '1'; // 状态文件（清单、样子）的写在别的线程上做（lib/statefile.js）：同步写的时候边缘手里的事都停着——样子文件上兆，磁盘慢的时候一回就是两三百毫秒，正好赶在发帧、转接口的那一会儿上。缺省关：当场同步写，和以前一模一样
const stateFile = STATE_ASYNC ? require('./lib/statefile') : null;
const FOREGROUND_FIRST = process.env.RBI_FOREGROUND_FIRST === '1'; // 有人正等着收页（交了操作、要一页）的时候，不替他另起预取的收页：两页在同一个浏览器里抢处理器，等着的那一页自己就慢了（见 foregroundQuiet）。缺省关：照旧
const FOREGROUND_WAIT_MS = int('RBI_FOREGROUND_WAIT_MS', 4000); // 上面那样等他收完，最多等多久（毫秒）；过了照旧
const QUIET_LOCAL_MS = whole('RBI_QUIET_LOCAL_MS', 0), KEEP_HOT_MS = whole('RBI_KEEP_HOT_MS', 0);
const EARLY_HOLD_MS = Math.min(1200, Math.max(30, int('RBI_EARLY_HOLD_MS', 120))); // 先发一帧里页面变了之后稳多久才先发（毫秒，30–1200）。不给就是 120，和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const EARLY_MIN_SHARE = Math.min(90, Math.max(0, int('RBI_TORN_SHARE', 0))); // 先发一帧不先发拆旧的那一下（百分数，0–90）：页面变了之后元素的个数掉到原来的这个比例以下是旧的一块拆了、新的还没画上，这一张不先发（见 lib/capture.js 的 changed）。不给就是 0，不看，和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const KEEP_REAL = process.env.RBI_KEEP_REAL === '1';
const TRACK_DOCS = DELTA || KEEP_REAL; // 文档编号跟踪与 delta 补丁解耦：关闭 RBI_DELTA 时 KEEP_REAL 依然能复用冻页（避免 againIn=0）
const OPTIMISTIC_UI = process.env.RBI_OPTIMISTIC_UI === '1';
const LOCAL_VIEWPORT = process.env.RBI_LOCAL_VIEWPORT === '1';
const CLICK_FILTER = process.env.RBI_CLICK_FILTER === '1';
const SWR_CACHE = process.env.RBI_SWR_CACHE === '1';
const SKEL_B64 = process.env.RBI_SKEL_B64 === '1'; // 对 /rbi/act 的 skel 用 base64url 编码，避免括号逗号触发前置 WAF CRS 942430 SQL 字符误报 // S1.3 乐观反馈：点击/导航 <50ms 先给视觉按下/加载态，不改业务数据 // 接着用他留着的真页（docs/EDGE.md“接着用他留着的真页”）：他手上那一份是边缘发给他的真页（不是照样子填的）、固定脚本又说这一串都是落到这一页以后做的（请求里带 here）时，带着骨架也接着用，不把那一页重新打开。
//   缺省关：预取、导航学习放宽开着时带着骨架的只有“刚替他备下的”那一页才接着用，别的每一下都重新打开、整串从头做一遍。要 RBI_DELTA 开着（他手上那一份的编号靠它认）。开着时固定脚本也不把带他去别的页的那几步留回手上（见 public/rbi.js 的 apply）
const KEEP_WAIT = process.env.RBI_KEEP_WAIT === '1'; // 接着用他留着的页时，那一页还在冻的路上就等它冻好（docs/EDGE.md“让路以后接着用他留着的页”）：上一回让路以后马上又来的这一回，来得比“冻住”那一步快时，留着的页白白重开一遍。缺省关：找不着就另开一页，和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const KEPT_JOB_FIRST = process.env.RBI_KEPT_JOB_FIRST === '1'; // 接着用留着的页时，先把这一页记到这一次的任务名下、再解冻（docs/EDGE.md“一个人的页留着”）：以前先解冻、后记，就差这几毫秒——页面里排着的定时器一解冻就去要数据，带的还是上一回的任务号，那一回已经完了，页面收到 403、弹一个出错提示，访客点之前对骨架对不上，这一下点击不重放。缺省关：先后和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const PRECHECK_NOW = process.env.RBI_PRECHECK_NOW === '1'; // 对骨架那一步拍现在这一张（同一节）：接着用他留着的页、那一页从上一张之后动过时，先拍现在这一张来对，对不上照旧等它静止再对一回。缺省关：先等它静止，和以前一模一样
const PRECHECK_SKEL = process.env.RBI_PRECHECK_SKEL === '1';
const PRECHECK_SKIP = process.env.RBI_PRECHECK_SKIP === '1'; // 对骨架那一步只要骨架、不等静止（docs/EDGE.md“让路以后接着用他留着的页”）：collect { id: 0 } 多带一句 skel——那一页没动过，引擎回上一张的骨架（不拍）；动过就拍现在这一张、在引擎那边算好只把骨架带回去（正文不传）。对不上隔一小会儿再读一回（SKEL_AGAIN_MS），都对不上照旧再要一次等静止的。
                                                 //   缺省关：和以前一模一样。开着它时 RBI_PRECHECK_NOW 不起作用（头一拍就是现在这一张，只是不带正文）
const SKEL_FAST = process.env.RBI_SKEL_FAST === '1'; // 对骨架那一步在页面里直接算（docs/EDGE.md）：引擎开在边缘自己的进程里时给它选项 skelFast（页面脚本于是装上那一道）；经收 DOM 的服务时那个服务读同一个环境变量。缺省关：页面脚本和以前一模一样
const SKEL_FAST_AGAIN_MS = 30; // 上一回是页面里直接算的（RBI_SKEL_FAST，几毫秒）：隔这么久再读一回——读得便宜，就读得勤
const SKEL_AGAIN_MS = [40, 80, 60, 60, 60, 60, 60, 60, 60, 60]; // 对不上以后隔多久再读一回骨架（毫秒；对上就停）：头两回隔 40、80，以后每 60 一回，一共到第一回之后 0.6 秒。再读多半不拍（见 service/channel.js 的 collect 带 skel），勤一点不贵
const PRECHECK_AGAIN = process.env.RBI_PRECHECK_AGAIN === '1'; // 对不上骨架时先让访客跟上：他手上那一页是边缘发给他的真页时，不直接丢掉他这一下——先把留着的真页现在的样子给他（答复里带 again），固定脚本换上以后把同一串操作再交一回（请求里带 again）；再交来的那一回照旧对骨架，对不上照旧给真实页面（drop）。缺省关：对不上就丢，和以前一模一样
const CANVAS_BITMAP = process.env.RBI_CANVAS_BITMAP === '1'; // 收下来的文档带着画布上画好的画（画布换成一张图片，见 lib/page-helpers.js）：缺省关，画布照旧只留一个空的 <canvas>，和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const STYLE_URLS = process.env.RBI_STYLE_URLS === '1'; // 正文里的样式块（<style>）里的地址照样式正文那一份的规矩改写（见 lib/page-helpers.js 的 sanitizeClone）：缺省关，原样带走，和以前一模一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const PROTO_URLS = process.env.RBI_PROTO_URLS === '1'; // 没有协议的地址（//host/…）里源站自己的那一些也改写（见 lib/page-helpers.js 的 fixUrl / toProxyUrl，edge/lib/clean.js 的 setProto）：缺省关，原样留着，和以前一模一样。净化放进线程时线程里也带这一个
const FOLLOW_MS = 35000; // follow 这张票多久内有效（毫秒）：一次收页最多 RBI_JOB_TIMEOUT_MS，多留几秒给固定脚本来要
const THAW_VISIBLE = process.env.RBI_THAW_VISIBLE === '1'; // 留着的页解冻以后让它重新被看见（见 lib/capture.js 的 thaw）：解冻以后这一页在浏览器那里还是“看不见的”，要量过尺寸、走过动画帧才画出来的东西画不出来。缺省关，解冻和以前一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const THAW_QUIET = process.env.RBI_THAW_QUIET === '1'; // 藏起来、重新被看见的那两下不让页面知道（见 lib/capture.js 的 quietWake）：要 THAW_VISIBLE 开着才有这两下。缺省关，页面照常收到 visibilitychange、focus 这些事件。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const PAGE_WATCH = process.env.RBI_PAGE_WATCH === '1'; // 在页面里看着、看够了当场拍（见 lib/capture.js 的 settleWatch）：缺省关，来回问、另发一条拍，和以前一样。引擎开在自己的进程里时从这里给；经收 DOM 的服务时那个服务读同一个环境变量
const MORE_FRAMES = Math.min(40, int('RBI_MORE_FRAMES', 0));
const STREAM_SSE = process.env.RBI_STREAM_SSE === '1'; // AI 对话等长流式回复：用 SSE /rbi/stream 实时增量推送变化帧 // 接着发：先发一帧以后最多再发几帧（0–6）。页面分几段画出来的，先发的那一帧之后每变一段、稳一会儿，再拍一张发出去，访客手上跟着一段一段出来；不给就是 0，只发头一张，和以前一模一样
const TYPE_PAUSE_ASKED = whole('RBI_TYPE_PAUSE_MS', 0), TYPE_PAUSE_MS = TYPE_PAUSE_ASKED >= 100 ? Math.min(5000, TYPE_PAUSE_ASKED) : 0; // 输入停顿：访客在框里输字，停了这么久就交给边缘（毫秒，100–5000；小于 100 的当没给）。不给：固定脚本停 0.7 秒才交，和以前一模一样；
                                                                                                                                               // 给了才在文档里写一行 rbi-type-pause，固定脚本照它计时，而且输入法还在组字的时候不计时、组完再计时（见 public/rbi.js 的输入）。缺省关
const PREPARE_PAGE = process.env.RBI_PREPARE_PAGE === '1'; // 落页备真页：访客落在照样子填的一页上，固定脚本隔一小会儿叫边缘替他先收一页留着（POST /rbi/page { prepare }），
                                                           // 他接下来的点按、输入接着用那一页、不用重新打开（见 preparePage）。缺省关
const REACH = process.env.RBI_REACH === '1'; // 直达兜底：清单里有、这个角色还没走过的页，直接输地址来时按人收一次（见 pageAllowed）。缺省关
const MORPH = process.env.RBI_MORPH === '1'; // 原地换：还在这一页的操作回来时，固定脚本不整页换，对着手上的改（见 public/rbi.js 的 swap）。缺省关
const GO = process.env.RBI_GO === '1'; // 导航学习放宽：固定脚本把手上页面的骨架带回来（任何页都带），点击学习因此也能从按人收的页上发生。缺省关
const ACT_PREFETCH = process.env.RBI_ACT_PREFETCH === '1'; // 动作预取：固定脚本在鼠标停/聚焦时先交一遍这一下（warm），边缘在留着的那一页上先做；真点的时候已经做过，只返回答复、不再回放。缺省关
const SHAPE_TEXT = process.env.RBI_SHAPE_TEXT === '1'; // 样子里认“页面自己写出来的字”：格式化过的数字、列表行里照一个值写出来的字（见 docs/EDGE.md“页面自己写出来的字”）。缺省关：这些格子照旧留空
const TEST_SESSIONS = process.env.RBI_TEST_SESSIONS === '1'; // 只在试运行（只绑回环）时有：压测用的会话接口
const RETRY_PAGE = process.env.RBI_RETRY_PAGE === '1'; // 整页打开取不到这一页（后面的服务没起来、超时、忙）时给访客一页“暂时打不开、稍后重试”，不给一段 JSON（见 retryPage）。缺省关
const ROLE_FP = process.env.RBI_ROLE_FP === '1'; // 登录结果里没有角色的站：按这个人页面导航的样子给他分组，样子按组留（见 lib/navfp.js、docs/EDGE.md“登录结果里没有角色的人”）。缺省关：这样的人都算“没角色”一组
const SHAPES = process.env.RBI_SHAPES !== '0'; // 登录后按角色留样子（缺省开）
const SHAPE_RETRY_MS = int('RBI_SHAPE_RETRY_MS', 600000); // 抠不干净的页面过多久再试
const SHELL_PATH = process.env.RBI_SHELL_PATH || SITE.loginPath; // 源站外壳：盯它里面带内容哈希的脚本、样式文件名
const SHELL_CHECK_MS = int('RBI_SHELL_CHECK_MS', 60000);
const SHAPE_FILE = path.join(STATE, 'shapes.json');
const SCRUB_ORIGIN = process.env.RBI_SCRUB_ORIGIN !== '0'; // 页面文字里出现的源站地址换成圆点（源站自己的业务数据里也会带着这个地址）。缺省开着；只换标签之间的文字，不碰属性值
const SANITIZE_WORKERS = int('RBI_SANITIZE_WORKERS', 0); // 发出去之前的净化放进几个 worker 线程（见 tidy、lib/tidy-pool.js）。缺省 0：不开，在主线程上做
const VIEW = SITE.viewport;
const PAGE_TZ_MIN = SITE.tzMin; // 引擎页面用的时区偏移（分钟，站点配置里给的）。认页面上的时钟要用
if (SECRET.length < 16) { console.error('RBI_COLLECT_SECRET must be at least 16 characters'); process.exit(2); }
if (ADMIN_SECRET_RAW && ADMIN_SECRET_RAW.length < 16) { console.error('RBI_ADMIN_SECRET must be at least 16 characters'); process.exit(2); }
if (ENGINE_MODE === 'remote' && (!COLLECT_URLS.length || COLLECT_URLS.some((u) => !/^wss?:\/\/\S+$/.test(u)))) { console.error('RBI_COLLECT_URL / RBI_COLLECT_URLS must be ws://host:port/ws addresses, or set RBI_ENGINE=local'); process.exit(2); }

const log = (...a) => { try { console.log(new Date().toISOString(), ...a); } catch (e) {} };
const stateStore = REDIS_URL ? createStateStore({ redisUrl: REDIS_URL, secret: SESSION_SECRET, prefix: REDIS_PREFIX, log }) : null;
const stats = { enter: 0, enterFail: 0, renders: 0, renderOk: 0, renderFail: 0, renderMs: 0, bgRenders: 0, bgStopped: 0, busy: 0, calls: 0, denied: 0, deniedBy: {}, writes: 0, anon: 0, anonRedirect: 0, retry: 0, roleFp: 0, live: 0, cacheHit: 0, cacheWait: 0, leftHit: 0, warm: 0, warmOk: 0, warmHit: 0, warmSkip: 0, warmReal: 0, warmYield: 0, againIn: 0, againFresh: 0, early: 0, earlySame: 0, delta: 0, deltaFull: 0, handOver: 0, prepared: 0, preparedSkip: 0, preparedNo: 0, preparedFail: 0, assets: 0, assetDenied: 0, assetBytes: 0, precheck: 0, precheckNow: 0, precheckAgain: 0, precheckSkel: 0, precheckSkelAgain: 0, precheckSkelFast: 0, precheckSkip: 0, fastFills: 0, uiStateHits: 0, dehydratedSaved: 0, dehydratedRestores: 0, sheets: { hit: 0, miss: 0, fail: 0, bytes: 0 }, clean: clean.blank(), timing: { n: 0, ctx: 0, setup: 0, goto: 0, settle: 0, shot: 0, act: 0, wait: 0, calls: 0, callMs: 0, queue: 0, sheets: 0, tidy: 0, pack: 0, packBytes: 0, short: 0 }, captured: {} }; // timing：访客等着的每一次收页各段用了多少毫秒，加在一起（只有数，见 noteTiming）；captured：访客的一页为什么是收的、不是填的，按原因各几次（见 pageForBody）；deniedBy：边缘不转的请求按原因各几次（见 answerData） // sheets：样式表正文取了几次（缓存里有的、去源站取的、没取到的）；clean：发出去之前从文档里拿掉了哪些（只有个数）；warm*：预取要了几次、填好的、短缓存里现成的、没什么可预取的；again*：带着操作的请求接着用他留着的那一页几次（againIn：只做还没做的；againFresh：对不上，那一页重新打开从头做）；early*：先发一帧发了几回、停稳的那一张和先发的一模一样的几回（见 collectPage 的 early）；prepared*：落页备真页几回、已经有了不用收的几回、清单里没有的几回、没收成的几回（见 preparePage）；anon*：只给回源地址时空手问了几次源站、照问出来的带过去几次；retry：给过几页“稍后重试”
const counters = Object.create(null); // 运行期按接口形态的计数（不落盘）
// 一段用了多久：毫秒加到 stats.timing[key] 上（这一段出错了也算）。访客等着的和填好的页都走这里的几段（取样式、净化）
const msOf = async (key, run) => { const t = Date.now(); try { return await run(); } finally { stats.timing[key] += Date.now() - t; } };
// 引擎那边拍的各段（lib/capture.js 的 timing）。收 DOM 的服务给来的数：只要这几样里的整数
const ENGINE_PARTS = ['ctx', 'setup', 'goto', 'settle', 'shot', 'act', 'wait', 'calls', 'callMs', 'short'];
const timingOf = (m) => { const out = {}; if (!m || typeof m !== 'object') return out; for (const k of ENGINE_PARTS) { const v = Number(m[k]); out[k] = Number.isFinite(v) && v > 0 ? Math.round(v) : 0; } return out; };
class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// 路径里哪一段算编号：缺省的三种写法（纯数字、长的十六进制或 UUID、字母_数字）；RBI_ID_STYLES=1 再认字母数字混排的一种；
//   站点配置里点名的写法（ids）给了就认。见 lib/ids.js
const isStar = makeIsId(process.env.RBI_ID_STYLES === '1', SITE.ids);
// 路径的形态：编号的段落记成 *（/projects/proj_12 → /projects/*）。清单按形态记
const shape = shapeWith(isStar);
// 编号不用人写（RBI_ID_OFFERED，见 lib/offered.js）：认法认不出的一段，是这个站自己交给这个人的，就当它是编号。缺省关：认不出的照旧不算
const OFFERED = process.env.RBI_ID_OFFERED === '1';
const offered = OFFERED ? offeredLib.createOffered() : null;
// 这一个人的路径形态：这个站交给他的、像编号的那几段也算编号。没开、没登录：就是认法说的算
const shapeOf = (owner, p) => { const set = OFFERED && owner ? offered.set(owner) : null; return set ? shapeWithGiven(isStar, set)(p) : shape(p); };
// 这一份发给访客了：页面链接里像编号的那几段记成这个站交给他的（只记开着的、登录了的）
function noteGiven(session, r) { if (OFFERED && session && r && typeof r === 'object' && typeof r.html === 'string') offered.page(session.owner, r.html); }
// 访客要的页面：只收单个 / 开头、没有反斜杠与协议的路径，连 ?查询 与 #锚点 一起带回
function safePath(wanted) {
  const s = String(wanted || '/');
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || s.includes('://') || s.length > 600) return null;
  return s;
}

// ---------- 清单 ----------
//   pages  给过的页面（按形态）与它用到的接口；rules  转过的接口（按“方法 + 形态”）；assets  页面、样式里引用到的资源
//   share  操作员标成“人人相同”的页面：跨账号也给同一份（缺省一个都没有，见 /rbi/admin/share）
//   perPerson  操作员标成“按人收”的页面形态：有样子也不用，照常为每个人收（两个账号核对不过的页这样退回去，见 /rbi/admin/per-person）
let manifest = { learn: !AUTOLEARN, learnedAt: null, pages: {}, rules: {}, assets: {}, share: {}, perPerson: {} };
let haveManifest = false;
try {
  const j = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
  if (j && typeof j === 'object') {
    const bag = (k) => (j[k] && typeof j[k] === 'object' && !Array.isArray(j[k]) ? j[k] : {});
    manifest = { learn: j.learn !== false, learnedAt: j.learnedAt || null, pages: bag('pages'), rules: bag('rules'), assets: bag('assets'), share: bag('share'), perPerson: bag('perPerson') };
    haveManifest = true;
  }
} catch (e) {}
let saveT = null;
function mergeManifestObj(disk) {
  if (!disk || typeof disk !== 'object') return;
  if (disk.rules && typeof disk.rules === 'object') Object.assign(manifest.rules, disk.rules);
  if (disk.pages && typeof disk.pages === 'object') Object.assign(manifest.pages, disk.pages);
  if (disk.assets && typeof disk.assets === 'object') Object.assign(manifest.assets, disk.assets);
  if (disk.share && typeof disk.share === 'object') Object.assign(manifest.share, disk.share);
  if (disk.perPerson && typeof disk.perPerson === 'object') manifest.perPerson = Object.assign({}, manifest.perPerson, disk.perPerson);
  if (typeof disk.learn === 'boolean') manifest.learn = disk.learn;
  haveManifest = true;
}
const saveManifest = () => {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = null;
    if (stateStore) stateStore.saveJson('manifest', manifest).catch(() => {});
    if (STATE_ASYNC) return stateFile.writeStateFile(STATE, 'manifest.json', () => JSON.stringify(manifest, null, 1), (m) => log('manifest not saved:', m), true); // 写在别的线程上做（RBI_STATE_ASYNC）
    try { fs.mkdirSync(STATE, { recursive: true }); const tmpM = MANIFEST_FILE + '.tmp' + (WORKER_PREFIX ? ('.' + WORKER_PREFIX + process.pid) : ''); fs.writeFileSync(tmpM, JSON.stringify(manifest, null, 1)); fs.renameSync(tmpM, MANIFEST_FILE); } catch (e) { log('manifest not saved:', e.message); }
  }, 500);
};
const bump = (bag, key, extra) => { const e = bag[key] || (bag[key] = { n: 0 }); e.n++; if (extra) Object.assign(e, extra); };
// 动作预取只在没有写接口时工作（见 /rbi/act 的 warm）：清单里放行了不是读的接口，或者开着侦察（什么都转）
function writesAllowed() { return manifest.learn || Object.keys(manifest.rules).some((k) => !/^(GET|HEAD|OPTIONS) /.test(k)); }
// 给不给这一页。登录之后先看这个角色：有这一页的样子，或者从自己的页面上走得到；再看清单。
// 清单是用某个角色学出来的，不能因此让别的角色走那一页；没有这个角色的样子就不给，不拿别的角色的样子去填。
// reach = 这一次是“打开一页”（不带操作、不是预取）。开着直达兜底（RBI_REACH）时，清单里有、这个角色却没走过的页，这种请求放他按人收一次
//（用的是他自己的凭证；收成了这一页就是他走过的页）。同一条路径一段时间里只试一次、每个角色每分钟有上限，见 lib/roles.js 的 mayReach。
// 这个人算在哪一组（样子、走得到哪些页都按它）：登录结果里没有角色、按导航的样子分了组的（见 collectPage），用那个；不然用登录结果里的角色
const roleOf = (session) => String((session && ((session.nav && session.nav.fp) || (session.user && session.user.role))) || '');
// 回 'reach' 的就是走了兜底的：这一次没收成的话，调用方要告诉 roles（reachFailed）
function pageAllowed(session, p, reach) {
  const sp = shape(p);
  if (SITE.held.includes(sp) || sp === SITE.loginPath || manifest.learn) return true; // 侦察模式：每页都给，照着学
  if (!manifest.pages[sp]) {
    if (AUTOLEARN && (session || BARE) && reach && autoLearn.canLearnPage(sp, manifest)) {
      log('autolearn: first visit admitted:', sp.slice(0, 80));
      return 'autolearn';
    }
    return false;
  }
  if (!session || !roles) return true;
  if (sp === SITE.homePath) return true; // 登录后落地的那一页每个角色都给：照常为他收一页，顺手抠这个角色的样子
  const role = roleOf(session);
  if (roles.reachable(role, sp)) return true;
  if (!reach || !REACH || !roles.mayReach(role, sp)) return false;
  log('direct open of a page this role has not walked to (one page collected for him):', role.slice(0, 40), sp.slice(0, 80));
  return 'reach';
}

// 只给了回源地址（BARE）：没登录的人整页打开哪一页，先替他空手问一次源站——不带任何凭证去要这一页，看源站怎么对待这样的人：
//   把他带到站内哪一页的（302），就把他带到哪一页；答“没有”的（404 的页面），也答 404。都只回状态和站内地址，源站答的正文不转给访客
//   带到别的站的、答别的（200、401、403、5xx、超时）：不管，照常为他收一页，收成什么样是什么样
// 问过一次记在清单里（这一页的 anon）：以后不问，学完关掉侦察也照带。清单里已经有、给过别人的页不问；学完以后来的、清单里没有的页问一次（不记）
async function anonRedirect(full) {
  const sp = shape(full.split('?')[0]);
  if (SITE.held.includes(sp) || sp === SITE.loginPath) return null;
  const page = manifest.pages[sp];
  if (page && page.anon !== undefined) { if (!page.anon) return null; stats.anonRedirect++; return page.anon; }
  if (page) return null;
  stats.anon++;
  const up = await upstream('GET', full, { headers: { accept: 'text/html,*/*;q=0.1' }, timeoutMs: 10000, maxBytes: 1024 * 1024 });
  if (!up) return null;
  if (up.status === 404 && /text\/html/i.test(String(up.headers['content-type'] || ''))) throw new Fail(404, 'no such page');
  if (up.status < 300 || up.status >= 400) return null;
  const loc = String(up.headers.location || '').split('#')[0];
  if (!/^\/[^/\\]/.test(loc) || loc.includes('://') || loc.includes('\\')) return null; // 站内的地址才带
  let safe;
  try { safe = loc.replace(/[^\x21-\x7e]|%(?![0-9a-fA-F]{2})/g, encodeURIComponent); } catch (e) { return null; } // 应答头里只能有可打印的拉丁字符：已百分号编码参数原样保留
  if (/[^\x20-\x7e]/.test(safe) || shape(safe.split('?')[0]) === sp) return null;
  if (manifest.learn) { (manifest.pages[sp] || (manifest.pages[sp] = { n: 0, rules: {} })).anon = safe; saveManifest(); }
  stats.anonRedirect++;
  return safe;
}

// ---------- 会话（凭证只在这里）----------
const sessions = new Map();
const newId = (n) => crypto.randomBytes(n).toString('hex');
// 替身令牌现在由 lib/standin.js 按真令牌的结构生成（随机串只作兜底，见 randomFake）
function sidFromReq(req) {
  const m = /(?:^|;\s*)rbi_sid=((?:s\d+w\d+-)?[0-9a-f]{48})(?:;|$)/.exec(String(req.headers.cookie || ''));
  return m ? m[1] : null;
}
function sessionOf(req) {
  const sid = sidFromReq(req);
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.at > SESSION_TTL_MS) { sessions.delete(sid); return null; }
  s.at = Date.now();
  return s;
}
async function loadSession(req) {
  const local = sessionOf(req);
  if (local || !stateStore) return local;
  const sid = sidFromReq(req);
  if (!sid) return null;
  const remote = await stateStore.loadSession(sid);
  if (!remote) return null;
  if (Date.now() - remote.at > SESSION_TTL_MS) { stateStore.deleteSession(sid).catch(() => {}); return null; }
  remote.at = Date.now();
  if (sessions.size >= MAX_SESSIONS) { let oldest = null; for (const x of sessions.values()) if (!oldest || x.at < oldest.at) oldest = x; if (oldest) sessions.delete(oldest.sid); }
  sessions.set(sid, remote);
  return remote;
}
function persistSession(sess) {
  if (!stateStore || !sess) return Promise.resolve(false);
  return stateStore.saveSession(sess, SESSION_TTL_MS);
}
setInterval(() => { const now = Date.now(); for (const [k, s] of sessions) if (now - s.at > SESSION_TTL_MS) sessions.delete(k); }, 60000).unref();

// ---------- 去源站取 ----------
function upstream(method, pathAndQuery, { headers = {}, body, timeoutMs = UPSTREAM_TIMEOUT_MS, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const data = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const h = Object.assign({}, headers);
    if (data) h['content-length'] = data.length;
    const mod = ORIGIN.protocol === 'https:' ? https : http;
    const req = mod.request({ hostname: ORIGIN.hostname, port: ORIGIN.port || (ORIGIN.protocol === 'https:' ? 443 : 80), method, path: pathAndQuery, headers: h }, (res) => {
      const ct = String(res.headers['content-type'] || '');
      if (/event-stream/i.test(ct)) { res.destroy(); finish({ status: 501, headers: {}, body: Buffer.alloc(0) }); return; } // 流式回答（打字机一类的）这里给不了完整的一份
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > maxBytes) { res.destroy(); finish(null); } else chunks.push(c); });
        res.on('end', () => finish({ status: res.statusCode, headers: { 'content-type': ct || 'application/octet-stream', ...(res.headers['cache-control'] ? { 'cache-control': String(res.headers['cache-control']) } : {}), ...(res.headers.location ? { location: String(res.headers.location) } : {}) }, rawSetCookies: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].slice() : (res.headers['set-cookie'] ? [String(res.headers['set-cookie'])] : []), body: Buffer.concat(chunks) }));
      res.on('error', () => finish(null));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
    req.on('error', () => finish(null));
    if (data) req.write(data);
    req.end();
  });
}

// ---------- 找引擎要一页 ----------
const jobs = new Map(); // 任务号 → 任务（引擎回传数据请求时按任务号找回会话）
// 引擎开在本进程里时用的那一个（RBI_ENGINE=local）：第一次收页时才启动浏览器。同时在收的页面上限与经服务时一样。
// RBI_CHROME 给浏览器程序的位置；RBI_NO_SANDBOX=1 关掉浏览器的沙箱（只在拿不到用户命名空间的环境里用）
let ownEngine = null;
function engineHere() {
  if (!ownEngine) ownEngine = createEngine({ originUrl: ORIGIN.href, maxConcurrent: MAX_PAR, chromiumSandbox: process.env.RBI_NO_SANDBOX !== '1', launchOptions: process.env.RBI_CHROME ? { executablePath: process.env.RBI_CHROME } : {}, logger: { log: (line) => log(String(line).slice(0, 200)) }, keepAliveMs: KEEP_MS, keepAliveMax: KEEP_MAX, keepHotMs: KEEP_HOT_MS, leanMedia: LEAN_MEDIA, v8MaxOldSpaceMb: V8_MAX_OLD_SPACE_MB, browserMaxRenders: BROWSER_MAX_RENDERS, warmPages: WARM_PAGES, warmPrepare: WARM_PREPARE, quietMs: QUIET_MS, quietLongMs: QUIET_LONG_MS, quietLocalMs: QUIET_LOCAL_MS, earlyHoldMs: EARLY_HOLD_MS, tornShare: EARLY_MIN_SHARE, thawVisible: THAW_VISIBLE, thawQuiet: THAW_QUIET, pageWatch: PAGE_WATCH, keepWait: KEEP_WAIT, keptJobFirst: KEPT_JOB_FIRST, canvasBitmap: CANVAS_BITMAP, styleUrls: STYLE_URLS, protoUrls: PROTO_URLS, skelFast: SKEL_FAST, requestOrigins: [...API_ORIGINS], blockWebSocket: process.env.RBI_WS_BLOCK !== '0' });
  return ownEngine;
}
// 两种接法。对话的两半是同一套（另一半在 ../service/channel.js），边缘这边只认消息：
//   remote（缺省）  引擎在收 DOM 的服务那一头，消息经 WebSocket 走；数据请求由那边经 /rbi/data 转回来
//   local           引擎在本进程里，消息直接递过去；数据请求直接调 answerData
// 两种都给回 { send(消息), kill() }
const collectorPool = createCollectorPool(COLLECT_URLS, { failThreshold: BREAKER_FAILS, baseCooldownMs: BREAKER_COOLDOWN_MS });
function pickCollector(sid, attempt) {
  return collectorPool.pick(sid, attempt);
}
const wsPool = new Map();
let nextMuxCid = 0;
function getMuxConn(targetUrl) {
  let conn = wsPool.get(targetUrl);
  if (conn && !conn.dead && (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING)) return conn;
  const ws = new WebSocket(targetUrl, { headers: { authorization: 'Bearer ' + SECRET, 'x-rbi-mux': '1' } });
  conn = { ws, channels: new Map(), waiting: [], dead: false, ping: null };
  wsPool.set(targetUrl, conn);
  const failAll = (code) => {
    if (conn.dead) return;
    conn.dead = true;
    if (conn.ping) { clearInterval(conn.ping); conn.ping = null; }
    if (wsPool.get(targetUrl) === conn) wsPool.delete(targetUrl);
    const list = [...conn.channels.values()];
    conn.channels.clear();
    conn.waiting.length = 0;
    for (const cb of list) { try { cb({ type: 'error', code }); } catch (e) {} }
  };
  ws.on('open', () => {
    if (conn.dead) return;
    for (const raw of conn.waiting.splice(0)) { try { ws.send(raw); } catch (e) {} }
    conn.ping = setInterval(() => { try { if (ws.readyState === WebSocket.OPEN) ws.ping(); } catch (e) {} }, 25000);
    if (conn.ping.unref) conn.ping.unref();
  });
  ws.on('message', (d) => {
    let env; try { env = JSON.parse(String(d)); } catch (e) { return; }
    if (!env || typeof env !== 'object' || !env.m) return;
    const cb = conn.channels.get(env.ch);
    if (!cb) return;
    if (env.m.type === 'closed') conn.channels.delete(env.ch);
    cb(env.m);
  });
  ws.on('error', () => failAll('COLLECTOR_UNREACHABLE'));
  ws.on('close', () => failAll('COLLECTOR_CLOSED'));
  return conn;
}
function channelRemote(onMessage, sid, attempt) {
  const targetUrl = pickCollector(sid, attempt);
  const conn = getMuxConn(targetUrl);
  const cid = ++nextMuxCid;
  let released = false;
  let finished = false;
  collectorPool.onStart(targetUrl);
  const markDone = (ok, countFailure) => {
    if (finished) return;
    finished = true;
    if (ok) collectorPool.onSuccess(targetUrl);
    else collectorPool.onError(targetUrl, countFailure);
  };
  conn.channels.set(cid, (msg) => {
    if (msg && msg.type === 'error') {
      const connErr = msg.code === 'COLLECTOR_UNREACHABLE' || msg.code === 'COLLECTOR_CLOSED' || msg.code === 'TIMEOUT';
      markDone(false, connErr);
    } else if (msg && (msg.type === 'dom-snapshot' || msg.type === 'sync-ready' || msg.type === 'collect-done')) {
      markDone(true);
    }
    onMessage(msg);
  });
  return {
    send: (m) => {
      if (m && m.type === 'release') { released = true; markDone(true); }
      if (conn.dead) return;
      const raw = JSON.stringify({ ch: cid, m });
      if (conn.ws.readyState === WebSocket.OPEN) { try { conn.ws.send(raw); } catch (e) {} }
      else conn.waiting.push(raw);
    },
    kill: () => {
      markDone(true);
      if (!released && !conn.dead && conn.ws.readyState === WebSocket.OPEN) {
        released = true;
        try { conn.ws.send(JSON.stringify({ ch: cid, m: { type: 'release', keep: false } })); } catch (e) {}
      }
      conn.channels.delete(cid);
    },
  };
}
function channelLocal(onMessage) {
  const ch = new CaptureChannel(engineHere(), async (jobId, page, call) => { const r = await answerData(jobId, call); return r && !r.deny ? r : null; }, null, { skelFast: SKEL_FAST, blockWebSocket: process.env.RBI_WS_BLOCK !== '0' }); // 不转的（deny）在这里就是空值：页面收到 403
  ch.onmessage = onMessage;
  return { send: (m) => { ch.message(m).catch(() => {}); }, kill: () => { ch.close().catch(() => {}); } };
}
// 引擎发来的一张（service/channel.js 的 dom-snapshot）→ 边缘手里的一页。css 传最近一份（样式没变时引擎不重发）
const shotOf = (m, css) => ({ path: m.path, title: m.title, html: m.html, css, docClass: m.docClass, docAttrs: m.docAttrs, docStyle: m.docStyle, bodyClass: m.bodyClass, bodyAttrs: m.bodyAttrs, bodyStyleAttr: m.bodyStyleAttr, docType: m.docType, sameAsEarly: m.sameAsEarly === true ? true : undefined, live: Number(m.live) > 0 ? Math.round(Number(m.live)) : 0, timing: timingOf(m.timing), storageCaptured: (m.storageCaptured && typeof m.storageCaptured === 'object' && !Array.isArray(m.storageCaptured)) ? m.storageCaptured : null, checkpoint: (m.checkpoint && typeof m.checkpoint === 'object') ? m.checkpoint : null, checkpointRestored: m.checkpointRestored === true ? true : undefined }); // live：这一页开过几条实时连接（只有个数，见 noteLive）；timing：各段用了多少毫秒（只有数，见 noteTiming）
function collect(job) {
  return new Promise((resolve, reject) => {
    const id = WORKER_PREFIX + newId(12);
    if (job.stopped) { reject(new Fail(503, 'stopped')); return; } // 排着队的时候就被叫停了：不开
    jobs.set(id, job);
    let chan = null, timer = null, last = null, css = '', finished = false, checked = !job.precheck;
    const finish = (err, extra, hand) => {
      if (finished) return;
      finished = true;
      job.done = true;
      if (timer) clearTimeout(timer);
      if (job.skelTimer) clearTimeout(job.skelTimer);
      jobs.delete(id);
      const keep = !!job.keep && (hand === true || !err); // 他的页收成了就留一小会儿（见 collectPage）；放手留给他的下一回（hand）也留
      try { chan.send({ type: 'release', keep }); } catch (e) {} // 放手：这一页关掉，或者留给他
      if (keep) job.keptAsked = true;
      setTimeout(() => { try { chan.kill(); } catch (e) {} }, 150);
      if (err) reject(err); else resolve(Object.assign({}, last, extra || {}));
    };
    job.abort = () => finish(new Fail(503, 'stopped')); // 调用方要它停：按出错收尾，页马上放开
    job.handOver = () => { // 输字不等（RBI_TYPE_STREAM）：他又交了新的操作，这一页不等它静止了——放开、留给他，新的一回接着用。先发出去的那一帧就是他现在看到的；
      if (finished) return; //   停稳的那一张不给了（这一回按出错收尾，拿着票来要是 503，固定脚本什么都不换）
      job.handed = true;
      finish(new Fail(503, 'superseded'), null, true);
    };
    const sendActions = () => {
      const todo = job.stayed && job.todo ? job.todo : job.actions; // 接着他留着的那一页做：只做还没做的。那一页已经不在了（那边重新打开过）就是整串
      const msgs = [];
      todo.forEach((a, i) => { // 后面还有一步的，这一步的最后一条消息上带 more：这一步带出来的数据请求都回来了再做下一步（见 service/channel.js）
        const one = a.kind === 'key' ? [{ type: 'key', key: a.key, text: a.text }, { type: 'key', key: a.key, action: 'up' }]
          : a.kind === 'drag' ? [{ type: 'dom', kind: 'drag', path: a.path, id: a.path ? undefined : a.id, ox: a.ox, oy: a.oy, dx: a.dx, dy: a.dy, rx1: a.rx1, ry1: a.ry1, rx2: a.rx2, ry2: a.ry2, steps: a.steps }]
          : a.kind === 'wheel' ? [{ type: 'dom', kind: 'wheel', path: a.path, id: a.path ? undefined : a.id, ox: a.ox, oy: a.oy, rx: a.rx, ry: a.ry, dx: a.dx, dy: a.dy }]
          : a.kind === 'upload' ? [{ type: 'dom', kind: 'upload', path: a.path, id: a.path ? undefined : a.id, name: a.name, mime: a.mime, b64: a.b64 }]
          : [{ type: 'dom', kind: a.kind, path: a.path, id: a.path ? undefined : a.id, value: a.value, html: a.html }]; // 有结构位置就用位置，引擎照它找元素
        if (i < todo.length - 1) one[one.length - 1].more = true;
        msgs.push(...one);
      });
      for (const m of msgs) chan.send(m);
      chan.send({ type: 'collect', id: 1, wait: 0, early: job.onEarly ? true : undefined, more: job.onEarly && MORE_FRAMES > 0 ? MORE_FRAMES : undefined }); // 操作之后等页面静止再拍：等的还是这一次收页的静止窗口（引擎的 quietMs，或者任务自己带的 quiet）。这一位要先发一帧的（见 collectPage 的 early）：操作之后页面变了就多拍一张、标着 early 先来。接着发开着时头一张之后最多再发那么多张（见 onMessage 的 early）
    };
    const onMessage = (m) => {
      if (!m || typeof m !== 'object' || finished) return;
      if (m.type === 'session' || m.type === 'closed') return;
      if (m.type === 'error') {
        if (m.code === 'SESSION_RELEASED') return;
        finish(new Fail(/LIMIT|BUSY/.test(String(m.code)) ? 503 : 502, String(m.code || 'engine error')));
        return;
      }
      if (m.type === 'dom-snapshot') {
        if (m.css) css = m.css; // 样式没变时引擎不重发，留最近一份
        if (m.early === true) { // “先发一帧”的那一张（操作之后页面刚变了的样子）：只交给要它的那一位（见 collectPage 的 early），不当结果；停稳的那一张照旧等
          if (job.onEarly) {
            job.earlyGiven = true; job.landed = String(m.path || job.page).split('#')[0];
            const shot = shotOf(m, css);
            job.earlyN = (job.earlyN || 0) + 1;
            if (job.earlyN === 1) { try { job.onEarly(shot); } catch (e) {} } // 头一张：交给等它的那一位
            else if (m.more === true && job.earlyN - 1 <= MORE_FRAMES) { const one = toPage(shot, job.page); one.catch(() => {}); (job.frames = job.frames || []).push(one); wakeFollows(job); } // 接着发（RBI_MORE_FRAMES）：之后的几张排着（净化好了才给；净化不了的跳过），固定脚本拿着票来一张一张要（见 followNext）。没人来要的那一张：它的错不落成没人接的
          }
          return;
        }
        if (m.kept === true) job.stayed = true; // 这一张就是他留着的那一页，没有重新打开过
        last = shotOf(m, css);
        if (!job.actions.length && !job.settle) finish(null); // 没有操作要转：等页面静止后的第一张就是结果（要求多等一会儿的见下面 collect）
        return;
      }
      if (m.type === 'sync-ready') {
        if (m.kept === true) job.stayed = true;
        if (!checked && PRECHECK_SKIP && m.kept === true && m.unchanged === true && job.isReal === true && (!job.precheck || (job.keptSkel && job.precheck === job.keptSkel))) {
          checked = true;
          stats.precheckSkip = (stats.precheckSkip || 0) + 1;
        }
        if (!checked) { chan.send({ type: 'collect', id: 0, wait: 200, now: PRECHECK_NOW ? true : undefined, skel: PRECHECK_SKEL ? true : undefined }); return; } // 访客手上是填好的页面：先拿他真实的页面对一对骨架再重放（页面没动过，那边不再拍，就是第一张）。RBI_PRECHECK_NOW 开着：页面动过就拍现在这一张，不等它静止
        if (job.actions.length) sendActions();
        else if (job.settle) chan.send({ type: 'collect', id: 1, wait: job.settle }); // 为抠样子重收的那一对：要求引擎多等一会儿页面静止
        return;
      }
      if (m.type === 'collect-done') {
        if (!checked) {
          const lite = m.settled === 'skel'; // 只要骨架的那一回（RBI_PRECHECK_SKEL）：骨架是引擎那边拿这一张算好的（和这里是同一个函数），正文没传
          const same = lite ? typeof m.skel === 'string' && m.skel === job.precheck : !!last && shapeLib.skelOfHtml(last.html) === job.precheck;
          if (lite && process.env.RBI_DEBUG === '1') log('precheck skel read ' + ((job.skelN || 0) + 1) + ': real ' + (typeof m.skel === 'string' ? m.skel.length : -1) + ' visitor ' + String(job.precheck || '').length + ' same ' + (same ? 1 : 0) + ' ms ' + (Number(m.ms) || 0) + ' fast ' + (m.fast === true ? 1 : 0)); // 排查用：只有数
          if (lite && m.fast === true) stats.precheckSkelFast++;
          if (same) { checked = true; if (lite) stats.precheckSkel++; else if (PRECHECK_NOW && m.settled === 'now') stats.precheckNow++; if (job.actions.length) sendActions(); return; } // 骨架一样：他点的地方在真实页面上是同一个元素（precheckNow：拿现在这一张对上的——没等它静止）
          if (lite && (job.skelN || 0) < SKEL_AGAIN_MS.length) { // 对不上（RBI_PRECHECK_SKEL）：多半是解冻以后页面自己变了一下、还没变回去。隔一小会儿再读一回骨架，不为这一下等它整轮静止；都隔过了还对不上，下面照旧
            job.skelN = (job.skelN || 0) + 1; stats.precheckSkelAgain++;
            job.skelTimer = setTimeout(() => { if (!finished) chan.send({ type: 'collect', id: 0, skel: true }); }, m.fast === true ? SKEL_FAST_AGAIN_MS : SKEL_AGAIN_MS[job.skelN - 1]);
            return;
          }
          if ((PRECHECK_SKEL && lite || PRECHECK_NOW && m.settled === 'now') && !job.rechecked) { job.rechecked = true; stats.precheckAgain++; chan.send({ type: 'collect', id: 0, wait: 200 }); return; } // 拍现在这一张对不上（RBI_PRECHECK_NOW）：照旧等它静止再对一回——规矩不放宽，只是快的那些不用等
          checked = true;
          stats.precheck++; // 对不上：他的操作不重放，把真实页面给他（固定脚本收到 drop 就丢掉这些操作）
          if (process.env.RBI_DEBUG === '1' && last) { const a = shapeLib.skelOfHtml(last.html), b = String(job.precheck || ''); let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; log('precheck mismatch: real ' + a.length + ' visitor ' + b.length + ' first-diff ' + i + ' | real: ' + a.slice(Math.max(0, i - 40), i + 90) + ' | visitor: ' + b.slice(Math.max(0, i - 40), i + 90)); } // 排查用：只有标签
          if (PRECHECK_AGAIN && job.againOk === true) { job.drop = true; stats.catchUp = (stats.catchUp || 0) + 1; return finish(null, { path: last ? last.path : job.page, again: true }); } // 他手上那一页就是这一页留着的时候发给他的（见 collectPage 的 againOk）：先把现在的样子给他，叫他把这一下再交一回（RBI_PRECHECK_AGAIN）。这一回他的操作没有重放（记在 job.drop 上：抠样子、记下他做过什么都不算）
          return finish(null, { path: last ? last.path : job.page, drop: true });
        }
        if (!last) finish(new Fail(502, 'no snapshot')); else finish(null, { path: m.path || last.path, settled: m.settled });
      }
    };
    chan = ENGINE_MODE === 'local' ? channelLocal(onMessage) : channelRemote(onMessage, job.sid, job.collectorAttempt || 0);
    timer = setTimeout(() => finish(new Fail(504, 'render timeout')), JOB_TIMEOUT_MS);
    chan.send({ type: 'hello', dpr: 1, w: VIEW.w, h: VIEW.h, path: job.path, lang: SITE.lang, tz: SITE.tz, collector: { sid: job.sid, job: id, storage: job.storage, captureStorage: job.captureStorage === true ? true : undefined, proxyDoc: job.proxyDoc === true ? true : undefined, dehydrate: job.dehydrate === true ? true : undefined, checkpoint: job.checkpoint || undefined, again: job.again || null, fresh: job.fresh ? true : null, quiet: job.quiet, expectCalls: job.expectCalls, early: job.onEarly && !(EARLY_OPEN_PAGES_ONLY && (job.actions || []).length) ? true : undefined, more: job.onEarly && MORE_FRAMES > 0 ? MORE_FRAMES : undefined } }); // quiet：为抠样子的任务自己带的静止窗口；expectCalls：这一页往常有几个数据请求（到了这个数只等短的窗口）；early：打开一页也先发一帧（页面打开之后变了、稳了一会儿就先拍一张标着 early 来，见 service/channel.js 的 hello）；more：接着发最多再发几帧
  });
}

let running = 0;
let fgRunning = 0; // 上面里面有访客正等着的那几个（不是后台的、也不是替访客先收着备用的）。见 foregroundQuiet
const fgWaiters = [];
const queue = [];
const speculating = new Set(); // 正在替访客先收着备用的那几个任务（见 warmPage）
function wakeForeground() { for (const w of fgWaiters.splice(0)) { clearTimeout(w.timer); w.resolve(); } }
// 有人正等着收页（交了操作、要一页）的那几个还在收：预取的请求等他们收完再走（RBI_FOREGROUND_FIRST）。两页在同一个浏览器里抢处理器，
//   等着的那一页自己就慢了——实验室站点上量到：点进一页的同时另起一页预取，点进去的那一页晚画齐将近半秒。
//   没人等着：马上走。最多等 RBI_FOREGROUND_WAIT_MS，过了照旧（不叫预取一直等不到）。只管后起的：已经在收的那一页照旧收完，不白扔
function foregroundQuiet() {
  if (!fgRunning) return Promise.resolve();
  return new Promise((resolve) => { const w = { resolve }; w.timer = setTimeout(() => { const i = fgWaiters.indexOf(w); if (i >= 0) fgWaiters.splice(i, 1); resolve(); }, FOREGROUND_WAIT_MS); fgWaiters.push(w); });
}
function yieldSpeculative() { // 访客真要收页、名额不够：它们停下让路，页马上放开。已经有访客在等它那一份的（同一个人正点了那一页）不停——等的就是它
  for (const j of speculating) { if (j.entry && j.entry.waiters) continue; j.stopped = true; if (j.abort) { try { j.abort(); } catch (e) {} } }
}
async function withSlot(fn, job) {
  if (running >= MAX_PAR && job && !job.background && !job.speculative) { // 名额满了、来的是访客真要的：先叫停替访客先收着备用的，再看一眼有没有空出来的
    yieldSpeculative();
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (running >= MAX_PAR) { // 正在算的页面到上限了：排一小会儿队，队满或等太久就回“忙”，不无限等
    if (queue.length >= MAX_QUEUE) { stats.busy++; throw new Fail(503, 'busy'); }
    const got = await new Promise((resolve) => { const w = { resolve }; w.timer = setTimeout(() => { const i = queue.indexOf(w); if (i >= 0) queue.splice(i, 1); resolve(false); }, QUEUE_MAX_MS); queue.push(w); });
    if (!got) { stats.busy++; throw new Fail(503, 'busy'); }
  } else running++;
  try { return await fn(); } finally { const next = queue.shift(); if (next) { clearTimeout(next.timer); next.resolve(true); } else running--; }
}
async function render(job) {
  if (!job.settled) job.settled = new Promise((r) => { job.settleDone = r; });
  if (!job.background && !job.speculative && roles) roles.stopBackground(); // 访客要收页了：后台为抠样子正在收的那一个停下、页马上放开（见 lib/roles.js）。替访客先收着备用的那一次不算访客要：不打断
  stats.renders++;
  const t0 = Date.now();
  job.rules = new Set();
  if (process.env.RBI_DEBUG === '1') log('job', job.page, 'held=' + job.held, 'storage=' + Object.keys(job.storage).map((k) => k + ':' + String(job.storage[k]).length).join(','));
  if (job.speculative) speculating.add(job);
  const fg = !job.background && !job.speculative;
  if (fg) fgRunning++;
  try {
    let waited = 0; // 排队等了多久（见 withSlot）
    const RETRYABLE_COLLECT_ERR = /^(?:LIMIT|BUSY|COLLECTOR_UNREACHABLE|COLLECTOR_CLOSED)$/;
    let r = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      job.collectorAttempt = attempt;
      try {
        r = await withSlot(() => { waited = Date.now() - t0; return collect(job); }, job);
        break;
      } catch (err) {
        const msg = String(err && err.message || '');
        const isConnFail = err && err.status === 502 && /^(?:COLLECTOR_UNREACHABLE|COLLECTOR_CLOSED)$/.test(msg) && COLLECT_URLS.length > 1 && attempt < Math.min(COLLECT_URLS.length, 4);
        const isBusy = err && err.status === 503 && /^(?:LIMIT|BUSY)$/.test(msg);
        const retryable = (isBusy || isConnFail) && !job.stopped && !job.handed && (Date.now() - t0) < Math.max(QUEUE_MAX_MS, 25000);
        if (!retryable || attempt === 11) throw err;
        const delayMs = isConnFail ? 15 : Math.min(600, 120 + attempt * 60 + Math.floor(Math.random() * 90));
        await new Promise((res) => setTimeout(res, delayMs));
      }
    }
    stats.renderOk++;
    job.landed = String(r.path || job.page).split('#')[0]; // 落地的页面（操作之后可能不是要的那一页）
    stats.renderMs += Date.now() - t0;
    if (!job.held) recordPageCalls(job, r);
    noteLive(job, r);
    noteTiming(job, r, Date.now() - t0, waited);
    if (job.callsKey && !job.again) callLog.note(job.callsKey, job.answered || 0); // 这个人的这一页、这一回收页问了几个数据请求，记下来（接着用留着的那一页不算：那一回没从头打开）
    learnAssets(r);
    if (process.env.RBI_DEBUG === '1') log('job done', job.page, '->', r.path, (Date.now() - t0) + 'ms');
    return r;
  } catch (e) { if (job.stopped) { if (job.speculative) stats.warmYield++; else stats.bgStopped++; } else if (job.handed === true) stats.handOver++; else stats.renderFail++; throw e; } // 给访客让路停下的那一次不算收页失败（替访客先收着备用的让路另记一个数）
  finally { if (job.speculative) speculating.delete(job); if (job.settleDone) job.settleDone(); if (fg) { fgRunning--; wakeForeground(); } } // 这一回收完了（成了、没成成都算）：输字不等时等它（见下面 /rbi/act）；等他收完的预取放行（见 foregroundQuiet）
}
// 这一页这一次收页转发过哪些接口：记在页名下。侦察模式（manifest.learn）同时记进全局清单。
// 记在页名下是为了通用：页面自己发起的权限/角色/当前用户接口，第一次收页就自动进这一页的清单，
// 换源站、换页面都不用改配置；填页时只放行这一页记录过的（见 answerData）。
function recordPageCalls(job, r) {
  const landed = shape(String(r.path || job.page).split(/[?#]/)[0]);
  if (!manifest.learn && !manifest.pages[landed]) return; // 不在清单里的页：这一次不为它建条目（“哪些页能开”不变）
  const p = pagecalls.pageEntry(manifest, landed);
  p.n++;
  pagecalls.record(manifest, landed, job.rules, { global: manifest.learn });
  saveManifest();
}
// 这一页开过实时连接（WebSocket）。引擎拦不住它：握手不经过请求拦截，是从引擎的浏览器直接连出去的；边缘也没法替它答复，
//   所以访客看到的是没有实时数据的一页。记一笔，不悄悄：计数里 live 是一共开过几条；侦察模式里记在清单的这一页上（live，取最大的那一次），
//   学完看得见哪几页要实时数据。日志那一行、清单里只有路径形态和个数，不带页面上的字
function noteLive(job, r) {
  const n = Math.round(Number(r && r.live) || 0);
  if (!(n > 0)) return;
  stats.live += n;
  const landed = shape(String(r.path || job.page).split(/[?#]/)[0]);
  log('live connections of this page go straight from the engine to the network (the edge cannot answer them):', landed.slice(0, 80), 'n=' + n);
  if (manifest.learn) {
    const page = manifest.pages[landed] || (manifest.pages[landed] = { n: 0, rules: {} });
    if (!((Number(page.live) || 0) >= n)) { page.live = n; saveManifest(); }
  }
}
// 这一次收页各段用了多少毫秒（引擎那边的在 dom-snapshot 里，见 collect；边缘这边的在 tidy、onceOn 里）。访客等着的才记进 stats.timing：
//   后台为抠样子收的没人等，不算。开着 RBI_DEBUG 另往日志里写一行（每一次都写，后台的标 bg）：只有路径形态和数
function noteTiming(job, r, whole, queue) {
  const tm = timingOf(r && r.timing);
  if (r && typeof r === 'object') delete r.timing; // 记过就不要了：这一份随后要发给访客
  if (process.env.RBI_DEBUG === '1') log('timing', job.background ? 'bg' : job.speculative ? 'wm' : 'fg', shape(String(job.page).split('?')[0]).slice(0, 80), 'whole=' + whole, 'queue=' + queue, 'actions=' + (job.actions || []).length, 'expect=' + (job.expectCalls || 0), job.again ? 'again=1' : 'again=0', 'why=' + (job.why || '-'), ENGINE_PARTS.map((k) => k + '=' + tm[k]).join(' '));
  if (job.background || job.speculative) return; // 替访客先收着备用的也没人等着：不算
  const t = stats.timing;
  t.n++; t.queue += queue;
  for (const k of ENGINE_PARTS) t[k] += tm[k];
}
// 页面、样式里引用到的资源（引擎把资源地址改写成 /m/…）记下来：只认属性值、srcset、样式里的 url( )，页面文字里长得像的不算
function learnAssets(r) {
  const html = String(r.html || ''), css = String(r.css || '');
  const refs = new Set();
  let m;
  const start = /["'(]\s*(\/m\/[^"'()\s<>\\]+)/g; // 属性值的开头、样式里的 url(
  while ((m = start.exec(html))) refs.add(m[1]);
  while ((m = start.exec(css))) refs.add(m[1]);
  const sets = /srcset="([^"]*)"/g; // 一格几个候选，逗号分开，每个是“地址 空格 倍数”
  while ((m = sets.exec(html))) for (const cand of m[1].split(',')) { const one = cand.trim().split(/\s+/)[0]; if (/^\/m\//.test(one)) refs.add(one); }
  let added = 0;
  for (const ref of refs) {
    const own = cssImports.ownPath(ref.replace(/&amp;/g, '&').split('#')[0], ORIGIN.origin); // 带源站编码的写法（/m/o/<编码>/<路径>）指回本站源站的，按 /m/<路径> 记
    const a = own !== null ? '/m' + own.split('?')[0] : ref.replace(/&amp;/g, '&').split('?')[0];
    if (/^\/m\/[^/\\]/.test(a) && !manifest.assets[a]) { manifest.assets[a] = { n: 0, at: Date.now() }; added++; }
  }
  if (added) saveManifest();
}

// ---------- 最近收过的页面 ----------
// 同一个人（同一个账号）短时间内再要同一页（带同样的操作）：给已经收下的那一份，不再占浏览器；
// 正在收的那一份同时有人来要，等同一份。清单里标了“人人相同”的页面（share）跨账号也给同一份。
// 转过去的写请求成功一次，相关的全部作废。时限 RBI_PAGE_TTL_MS（缺省 5 秒：刷新页面拿到的仍是新数据）
const pageCache = new Map(); // 键 → { at, promise, got, size }
let pageCacheBytes = 0;
const isShared = (sp) => { const sh = manifest.share[sp]; return sh === true || !!(sh && sh.on === true); };
const perPersonOnly = (sp) => { const o = manifest.perPerson[sp]; return o === true || !!(o && o.on === true); }; // 操作员标了“按人收”的：有样子也不用
function pageKey(session, full, list) {
  const shared = !session || isShared(shape(full.split('?')[0])); // 没登录的人只有登录页，人人都一样
  return (shared ? 's|' : 'u:' + String(session.owner) + '|') + full + (list.length ? '\u0000' + JSON.stringify(list) : '');
}
function cacheDrop(key) {
  const e = pageCache.get(key);
  if (!e) return;
  pageCacheBytes -= e.size || 0;
  pageCache.delete(key);
}
function cacheTrim() {
  while (pageCache.size > PAGE_CACHE_MAX || pageCacheBytes > 64 * 1024 * 1024) {
    const first = pageCache.keys().next().value;
    if (first === undefined) break;
    cacheDrop(first);
  }
}
function cacheInvalidate(owner) {
  for (const key of [...pageCache.keys()]) if (key.startsWith('s|') || key.startsWith('u:' + owner + '|')) cacheDrop(key);
}
// ttl：这一回最多肯用多旧的（毫秒）；不给就是 RBI_PAGE_TTL_MS（访客真要的照平常）。spec：这一份是替访客先收着备用的（见 warmPage）
//   keep：这一份留不留（回 false 的只给这一次、不进缓存；不给了就是都留）。对不上骨架、叫访客跟上再交的那一份不留（RBI_PRECHECK_AGAIN）
function cachedPage(key, make, ttl, spec, keep) {
  const hit = pageCache.get(key);
  if (hit) {
    if (!hit.got) { stats.cacheWait++; hit.waiters = (hit.waiters || 0) + 1; return hit.promise.finally(() => { hit.waiters--; }); } // 正在收：等同一份
    if (Date.now() - hit.at < (ttl || PAGE_TTL_MS)) { stats.cacheHit++; pageCache.delete(key); pageCache.set(key, hit); return Promise.resolve(hit.got); } // 还新鲜
    cacheDrop(key);
  }
  const entry = { at: 0, promise: null, got: null, size: 0, spec: !!spec, waiters: 0 };
  entry.promise = make(entry).then((r) => {
    if (TRACK_DOCS && r && typeof r === 'object' && !r.id) r.id = newId(10); // 只发变了的那一块（RBI_DELTA）：发给访客的每一份带着自己的编号（见 noteSent）；写进这一份答复里，和它一起留着
    const text = pageBuf(null, null, r);
    if (pageCache.get(key) === entry && (!keep || keep(r))) { // 收的过程中有过写操作、这一份被作废了：不留下，只给这一次；keep 说不留的也不留下
      entry.at = Date.now();
      entry.got = { r, text, gz: null, at: entry.at, spec: entry.spec };
      entry.size = text.length;
      pageCacheBytes += entry.size;
      cacheTrim();
    } else if (keep && pageCache.get(key) === entry) cacheDrop(key); // keep 说不留的：从表里拿掉。不拿掉的话，下一回同一条 key 的请求见它还没有结果，当成“正在收”等它——等来的是这一份旧答复
    return entry.got || { r, text, gz: null, at: Date.now(), spec: entry.spec };
  }, (e) => { cacheDrop(key); throw e; });
  pageCache.set(key, entry);
  return entry.promise;
}
// 压着发。访客的浏览器收得下 br 就给 br（更小），不然收得下 gzip 就给 gzip，都不收的原样给（见 sendBuffer 的 encOf）。
//   压一次、留着用：同一份东西先后用几种问法要，各压各的（见 onceOn）。br 的质量取 5：和 gzip 的 6 差不多的工夫，小一到两成
const pack = {
  gzip: (buf) => new Promise((resolve) => zlib.gzip(buf, { level: 6 }, (e, out) => resolve(e ? null : out))),
  br: (buf) => new Promise((resolve) => zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, (e, out) => resolve(e ? null : out))),
};
const encOf = (accept) => (/\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : '');
const packOf = (body, enc) => pack[enc](body);

// ---------- 访客能拿到的文档 ----------
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// 根元素上的属性（引擎已经去掉事件属性；这里再只认“名字=值”的对，事件、class、style 另走）
function attrText(s) {
  let out = '';
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(s || '')))) if (!/^on/i.test(m[1]) && m[1] !== 'style' && m[1] !== 'class') out += ' ' + m[1] + '="' + m[2] + '"';
  return out;
}
function stylesOf(css) {
  return String(css || '').split('/*__xy_css_segment_v76__*/').map((s) => s.trim()).filter(Boolean).map((s) => '<style data-rbi="1">' + s.replace(/<\/style/gi, '<\\/style') + '</style>').join('\n');
}
// 样式只走一趟（RBI_CSS_ONCE，缺省关）：页内换上来的整份答复里，样式正文只在他手上还没有的时候带（见 lib/cssonce.js）。
//   固定脚本每次请求说一句 cssh（手上装的样式的记号）。关着时每一份都带着样式正文，和以前一模一样
const CSS_ONCE = process.env.RBI_CSS_ONCE === '1';
if (CSS_ONCE) stats.cssOnce = 0; // 计数：有多少份整页答复没带样式正文（关着时没有这一项，和以前一模一样）
const { cssHash, asked, wirePage } = require('./lib/cssonce');
const forScript = (b, u, page, extra) => { // 发给固定脚本的一份整页（写成 JSON 用）。计数 cssOnce：有多少份没带样式正文
  if (!CSS_ONCE) return extra ? Object.assign({}, page, extra) : page;
  const h = asked(b, u);
  if (h && cssHash(page) === h) stats.cssOnce++;
  return wirePage(page, h, extra);
};
const pageBuf = (b, u, page, extra) => Buffer.from(JSON.stringify(forScript(b, u, page, extra)));
function documentFor(r, mode, held, real, earlyToken, docNumber, asked) { // docNumber = 这一份的编号（RBI_DELTA 开着才有）：文档里多一行 rbi-doc，固定脚本交操作时带着它，边缘拿这一份当底（见 deltaOf） // real = 这一页是先替他收着备用的那一份时正文指纹（只有字母数字）：文档里多一行 rbi-real，固定脚本隔一小会儿自己再要一份（见 public/rbi.js 的 refresh）；earlyToken = 这一份是打开一页先发的那一帧（RBI_EARLY_OPEN）：多一行 rbi-early 带着票，固定脚本拿着它去要停稳的那一张
  if (typeof r.html !== 'string' || !r.html || /<script[\s>]/i.test(r.html)) throw new Fail(502, 'page not clean'); // 引擎本就不下发脚本；万一出现，这一页不给
  return (typeof r.docType === 'string' && /^<!DOCTYPE [^<>]{1,200}>$/i.test(r.docType) ? r.docType : '<!DOCTYPE html>')
    + '\n<html' + attrText(r.docAttrs) + (r.docClass ? ' class="' + esc(r.docClass) + '"' : '') + (r.docStyle ? ' style="' + esc(r.docStyle) + '"' : '') + '>'
    + '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="rbi-mode" content="' + mode + '">' + (typeof r.path === 'string' && /^\/[^\/\\]/.test(r.path) && String(r.path).split('#')[0] !== String(asked).split('#')[0] ? '<meta name="rbi-path" content="' + esc(String(r.path).split('#')[0]) + '">' : '') + (BARE && !SITE.loginRequest && USER_WRITES ? '<meta name="rbi-bare-login" content="1">' : '') + (held ? '<meta name="rbi-held" content="1">' : '') + (PREFETCH ? '<meta name="rbi-prefetch" content="1">' : '') + (PREFETCH_EAGER ? '<meta name="rbi-prefetch-eager" content="1">' : '') + (MORPH ? '<meta name="rbi-morph" content="1">' : '') + (GO ? '<meta name="rbi-go" content="1">' : '') + (PRECHECK_AGAIN ? '<meta name="rbi-precheck-again" content="1">' : '') + (ACT_PREFETCH ? '<meta name="rbi-act-prefetch" content="1">' : '') + (DELTA ? '<meta name="rbi-delta" content="1">' : '') + (docNumber && /^[A-Za-z0-9]{8,64}$/.test(docNumber) ? '<meta name="rbi-doc" content="' + docNumber + '">' : '') + (TYPE_PAUSE_MS ? '<meta name="rbi-type-pause" content="' + TYPE_PAUSE_MS + '">' : '') + (TYPE_STREAM ? '<meta name="rbi-type-stream" content="1">' : '') + (PREPARE_PAGE ? '<meta name="rbi-prepare" content="1">' : '') + (KEEP_REAL ? '<meta name="rbi-keep-real" content="1">' : '') + (OPTIMISTIC_UI ? '<meta name="rbi-optimistic" content="1">' : '') + (LOCAL_VIEWPORT ? '<meta name="rbi-local-viewport" content="1">' : '') + (CLICK_FILTER ? '<meta name="rbi-click-filter" content="1">' : '') + (SWR_CACHE ? '<meta name="rbi-swr-cache" content="1">' : '') + (LOCAL_UI ? '<meta name="rbi-local-ui" content="1">' : '') + (SWR_FRESH_MS > 0 ? '<meta name="rbi-swr-fresh" content="' + SWR_FRESH_MS + '">' : '') + (SKEL_B64 ? '<meta name="rbi-skel-b64" content="1">' : '') + (STREAM_SSE ? '<meta name="rbi-stream" content="1">' : '') + (CSS_ONCE ? '<meta name="rbi-css-once" content="1">' : '') + (CSS_ONCE && cssHash(r) ? '<meta name="rbi-css" content="' + cssHash(r) + '">' : '') + (real && /^[A-Za-z0-9]{1,32}$/.test(real) ? '<meta name="rbi-real" content="1;' + real + '">' : '') + (earlyToken && /^[A-Za-z0-9]{1,32}$/.test(earlyToken) ? '<meta name="rbi-early" content="' + earlyToken + '">' : '')
    + '<title>' + esc(r.title || '') + '</title>' + stylesOf(r.css) + '<script src="' + scriptSrc() + '" defer></script></head>'
    + '<body' + attrText(r.bodyAttrs) + (r.bodyClass ? ' class="' + esc(r.bodyClass) + '"' : '') + (r.bodyStyleAttr ? ' style="' + esc(r.bodyStyleAttr) + '"' : '') + '>'
    + r.html + '</body></html>';
}

// 页面文字里出现的源站地址换成圆点（源站自己的业务数据里也会带着这个地址）。只换标签之间的文字，不碰属性值。
// 写法在 lib/scrub.js：净化放进线程时，线程里用的是同一个
const scrubText = scrubLib.make(SCRUB_ORIGIN ? ORIGIN.origin : '') || ((text) => text);
// ---------- 样式表正文 ----------
// 引擎（收 DOM 的模式）对同源的样式表不下发正文，样式里只留一句 @import url(/m/<路径>)，正文由这里去源站取。取回的只当文字用：
// 不是样式表的回答不要（没登录打开不存在的地址，源站会回一张页面），大小有上限，留 5 分钟。不带谁的凭证：样式表是站上公开的静态文件
const SHEET_TTL_MS = 300000, SHEET_MAX = 2 * 1024 * 1024, SHEET_CACHE_MAX = 32 * 1024 * 1024;
const sheetCache = new Map();
let sheetBytes = 0;
const sheetLoading = new Map(); // 同一张正在取：后来的一起等这一份
async function sheetText(p) {
  const hit = sheetCache.get(p);
  if (hit && Date.now() - hit.at < SHEET_TTL_MS) { stats.sheets.hit++; return hit.text; }
  if (sheetLoading.has(p)) return sheetLoading.get(p);
  const job = (async () => {
    stats.sheets.miss++;
    const up = await upstream('GET', p, { timeoutMs: 10000, maxBytes: SHEET_MAX + 1, headers: { accept: 'text/css,*/*;q=0.1' } });
    const ok = !!up && up.status === 200 && !p.includes('..') && up.body.length <= SHEET_MAX && !/^\s*</.test(up.body.toString('latin1')) && (/text\/css/i.test(up.headers['content-type']) || /\.css$/.test(p.split('?')[0]));
    if (!ok) { stats.sheets.fail++; return null; }
    const text = up.body.toString('utf8');
    for (const [k, v] of sheetCache) { if (Date.now() - v.at >= SHEET_TTL_MS || sheetBytes + text.length > SHEET_CACHE_MAX) { sheetBytes -= v.text.length; sheetCache.delete(k); } }
    sheetCache.set(p, { at: Date.now(), text });
    sheetBytes += text.length;
    stats.sheets.bytes += text.length;
    return text;
  })();
  const done = job.finally(() => sheetLoading.delete(p));
  sheetLoading.set(p, done);
  return done;
}
// 收下来的一页：样式里指回本站源站的 @import 换成样式表正文（lib/cssimports.js）。取不到的那一句留着，净化会删掉——
// 这一页就少这一张样式，别的不受影响。样式表正文里引用到的图片、字体记进清单，资源入口才给
async function withSheets(r) {
  const css = String(r.css || '');
  if (css.indexOf('@import') < 0) return r;
  const out = await cssImports.inline(css, sheetText, ORIGIN.origin);
  if (out === css) return r;
  learnAssets({ html: '', css: out });
  return Object.assign({}, r, { css: out });
}
// 发给访客之前先净化（lib/clean.js，引擎仓库 docs/twelve-hours.md 第 6 条）：事件属性、javascript: 一类、外站资源、iframe 这些不留，
// 文字转义写回；标签之间文字里的源站地址换成圆点（属性值不换）。按人收的整页、样子填好的页、抠样子用的记录都走这一个。
// 解析不了的抛错：这一页不给。
// 开着 RBI_SANITIZE_WORKERS 时净化在线程里做（lib/tidy-pool.js）：回一个 Promise，等它。没开：当场做，当场回（和以前一样）
const tidyPool = SANITIZE_WORKERS ? createTidyPool({ size: SANITIZE_WORKERS, origin: ORIGIN.origin, scrubOrigin: SCRUB_ORIGIN, proto: PROTO_URLS }) : null;
if (tidyPool) stats.pool = tidyPool.stats; // 计数：线程里做完了几页、回到主线程上几页、重新起了几个线程、没给的有几页
function tidy(r, extra) {
  const t = Date.now();
  const done = (c) => {
    stats.timing.tidy += Date.now() - t; // 净化用了多久（填好的页、收下来的页都算在这里）
    clean.add(stats.clean, c.cleaned);
    delete c.cleaned;
    return Object.assign(c, { ok: true, path: r.path, held: !!r.held }, extra || {});
  };
  if (tidyPool) return tidyPool.tidy(r).then(done, (e) => { stats.timing.tidy += Date.now() - t; throw e; });
  try { return done(clean.page(r, { scrub: SCRUB_ORIGIN ? (t) => scrubText(t) : null })); } catch (e) { stats.timing.tidy += Date.now() - t; throw e; }
}
const notClean = (e) => (e && e.reason === 'clean' ? new Fail(502, 'page not clean') : e instanceof Fail ? e : new Fail(502, 'page not clean'));
const sheeted = (r) => msOf('sheets', () => withSheets(r)); // 取样式表正文用了多久
const polish = async (r) => {
  try {
    const sh = await sheeted(r);
    if (FAST_FILL && sh && sh._shapeKey) {
      const scrubFn = SCRUB_ORIGIN ? (t) => scrubText(t) : null;
      const originHostNeedle = SCRUB_ORIGIN ? String(ORIGIN.hostname || '').toLowerCase() : '';
      let meta = fastCleanCache.get(sh._shapeKey);
      if (!meta) {
        meta = fastfill.verifyShapeClean(sh, clean, scrubFn);
        if (meta) {
          meta.rawCss = sh.css;
          if (fastCleanCache.size > 512) fastCleanCache.delete(fastCleanCache.keys().next().value);
          fastCleanCache.set(sh._shapeKey, meta);
        }
      }
      if (meta) {
        const fast = fastfill.tryFastCleanFilled(sh, meta, clean, originHostNeedle);
        if (fast) {
          clean.add(stats.clean, fast.cleaned);
          delete fast.cleaned;
          stats.fastFills++;
          return Object.assign(fast, { ok: true, path: sh.path, held: !!sh.held, filled: true });
        }
      }
    }
    return await tidy(sh, { filled: true });
  } catch (e) { throw notClean(e); }
}; // 填好的页发出去之前同样净化一遍（样子是从盘上读回来的，不假设它干净）。访客要的一页、预取的一页都走它
clean.setOrigin(ORIGIN.origin); // 源站页里写成带源站主机名的绝对地址（源站自己的），发出去时改成只有路径的写法；别的主机名不留
clean.setProto(PROTO_URLS); // 协议相对的写法（//host/…）里源站自己的那一些也一样（RBI_PROTO_URLS 开着时）
// 收下来的一页 → 给访客拼文档用的那一份数据（已经净化过）
async function toPage(r, full) {
  const landed = shape(String(r.path || full).split(/[?#]/)[0]);
  try { return await tidy(await sheeted(r), { path: r.path || full, held: SITE.held.includes(landed) }); }
  catch (e) { throw notClean(e); }
}
// 他留着的那一页，边缘这边记一笔（见下 collectPage）。那一页真正还在不在，以收 DOM 的服务回话里的 kept 为准
//   path     它停在哪儿
//   applied  在这条路径新打开之后已经替他做过的操作。固定脚本交来的操作是从这一页新打开算起的一串（见 public/rbi.js 的 pending），这一串的开头就是它们
//   page     上一次发给他的那一份：应用内回到刚离开的那一页时原样再给他（见 leftPage）
//   接着用他留着的真页（RBI_KEEP_REAL）开着时，applied 就是落到这一页以后做过的整串：固定脚本不再把带他去别的页的那几步留回手上（见 public/rbi.js 的 apply）
const keptPage = (session) => (session.kept && Date.now() - session.kept.at <= KEEP_MS ? session.kept : null);
// 接着用他留着的那一页（见 collectPage）：接得上接不上、带着骨架时算不算“他手上就是这一页”，见 lib/keep.js
const { carries, carryPlan } = require('./lib/keep');
// 留着的几份文档有上限（和同时留着的页同一个数）：多了先丢放得最久的那一份
const keptDocs = [];
function noteKeptDoc(rec) {
  for (let i = keptDocs.length - 1; i >= 0; i--) if (keptDocs[i].rec === rec) keptDocs.splice(i, 1);
  keptDocs.push({ rec, at: Date.now() });
  while (keptDocs.length > KEEP_MAX) { const old = keptDocs.shift().rec; old.page = null; old.holder = null; }
}
// 浏览器的前进、后退回到刚离开的那一页（固定脚本发 GET /rbi/page?…&back=1），正好是他留着的那一页停着的那条路径：上一次发给他的那一份还在，
//   原样再给他，不找引擎。和浏览器自己的后退一样：回到刚离开的那一页，看到的就是离开时的样子。
//   点链接再去不算：那是重新打开，照旧拿新页。只在他没在这一页上做过操作时这样给：做过的，固定脚本手里那一串操作是照“这一页新打开的样子”算的，
//   对不上，照旧走平常的路
function leftPage(session, wanted) {
  const p = safePath(wanted);
  const left = session && p ? keptPage(session) : null;
  if (!left || !left.page || left.applied.length || left.path !== p.split('#')[0] || !pageAllowed(session, left.path.split('?')[0])) return null;
  stats.leftHit++;
  if (!left.holder) left.holder = { gz: null };
  return { text: pageBuf(null, null, left.page), holder: left.holder };
}
// 接着用他留着的真页（RBI_KEEP_REAL）：他手上那一份是不是边缘发给他的真页——请求里带着编号（doc），这个编号是他名下边缘最近发出去的几份里的（见 docOf），
//   不是照样子填的，就是这条路径上的。没开 RBI_DELTA 时没有编号，一律不算。
//   还要固定脚本说一句 here：这一串都是落到这一页以后做的（见 public/rbi.js 的 flush）。开关打开以前就加载在他页面里的老脚本不说这句，交回来的一串开头还带着带他去别的页的那几步，
//   在留着的那一页上对不上——那一串不当“就是在这一页上做的”，照旧重新打开
function heldReal(session, b, want) {
  if (!TRACK_DOCS || !session || !b || b.here !== true || typeof b.doc !== 'string' || !/^[A-Za-z0-9]{1,32}$/.test(b.doc)) return false;
  const r = docOf(session, b.doc);
  return !!(r && typeof r.html === 'string' && r.filled !== true && String(r.path || '').split('#')[0] === String(want).split('#')[0]);
}
// 留着的那一页上记的：applied——在这一条路径上已经替他做过的。handed：输字不等时让给下一回的那一回（见 collect 的 handOver）
//   接着用他留着的真页（RBI_KEEP_REAL）开着时交来的一串都是落到这一页以后做的（见 lib/keep.js）：做过之后记的就是整串
const cloneList = (l) => l.map((a) => JSON.parse(JSON.stringify(a)));
function keptDone(job, full, list, landed, dropped, handed) {
  const went = String(landed || '').split('#')[0] !== full;
  if (!KEEP_REAL) return handed ? cloneList(list) : went || dropped ? [] : cloneList(list); // 以前的样子
  return went || dropped ? [] : cloneList(list);
}
// 按人收页（现在的做法）。rec.job 交回这一次的任务；pre = 访客手上那份的骨架（有点击要重放时先对一对；real = 那一份是边缘发给他的真页）
// 他自己的页（登录了的访客，不是为抠样子收的）收成了就留一小会儿：冻着，他的下一次操作接着用，不用重新打开、不用等它静止。
//   只留给他自己（按会话号），到时间就关，人多了先关；见 ../lib/engine.js 的 keep
// 带着操作的请求，只有“他手上就是这一页（不是填好的页）、要的还是这一页停着的路径、这一页做过的和交来的这一串对得上（见 carries）”才接着用、只做还没做的：
//   别的情况都先把那一页重新打开到这条路径，这一串从头做一遍。他手上是填好的页时更要重新打开——骨架要拿新打开的真实页面对
// warm（见 warmPage）：这一次不是访客要的，是替他先收着备用的。收的是同一个人、同一个会话的页，但他这会儿还看着别的页：
//   不留页（留着他现在看着的那一个）、不动“他现在看的是哪一页”、不动骨架；接口个数、给抠样子用的照常记

// 零配置纯 localStorage JWT SPA：把匿名登录捕获到的令牌替换为边缘随机替身，真令牌仅存边缘内存用于回源替换
function buildZeroConfStorage(raw) {
  const fakeStorage = {};
  const tokenSwaps = [];
  const TOKEN_KEY_RE = /token|jwt|auth|session|bearer|secret|key|credential/i;
  for (const [k, v] of Object.entries(raw || {})) {
    if (typeof v !== 'string' || !v.length) continue;
    const isJwt = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(v.trim());
    const looksLikeToken = isJwt || (TOKEN_KEY_RE.test(k) && v.length >= 8);
    if (looksLikeToken) {
      const fake = 'xy_tok_' + newId(16);
      fakeStorage[k] = fake;
      tokenSwaps.push([fake, v]);
    } else {
      fakeStorage[k] = v;
    }
  }
  return { fakeStorage, tokenSwaps };
}
function applyTokenSwaps(val, swaps) {
  let s = String(val || '');
  for (const [fake, real] of swaps) {
    if (s.includes(fake)) s = s.split(fake).join(real);
  }
  return s;
}

async function collectPage(session, full, anonymous, held, list, rec, pre, why, warm, early, real, rehand) { // real：他手上那一份是边缘发给他的真页（见 heldReal；RBI_KEEP_REAL 开着才算数）
  const anonJar = (anonymous && BARE && USER_WRITES && list.length > 0) ? new Map() : null;
  const seededStorage = session ? Object.assign({}, SITE.storage(session), session.fakeStorage || {}) : {};
  const his = !!session && !warm; // 他自己要的这一页
  const proxyDoc = PROXY_DOC === '0' ? false : (PROXY_DOC === '1' || !!((session && session.cookies && session.cookies.size > 0) || (anonymous && BARE && USER_WRITES && list.length > 0)));
  const restoreCp = (DEHYDRATE && his && session && session.checkpoint && session.checkpoint.path === full) ? session.checkpoint : null;
  const job = { sid: anonymous ? 'anonymous' : session.sid, session, token: session ? session.token : null, cookies: (session && session.cookies) ? session.cookies : anonJar, anonJar, proxyDoc, dehydrate: !!(DEHYDRATE && his), checkpoint: restoreCp, captureStorage: !!(anonymous && BARE && USER_WRITES && list.length > 0), hasActions: list.length > 0, owner: session ? session.owner : '', role: session ? String(session.user.role || '') : '', held: held || (anonymous && !BARE), page: full, path: full, pagePath: full, actions: list, storage: seededStorage };
  if (his && list.length) { session.live = job; job.booked = new Promise((r) => { job.bookDone = r; }); } // 输字不等：他带着操作的这一回收完之前，又交了新的操作的话这一回要让路（见下面 /rbi/act、collect 的 handOver）。booked：这一回把他留着的那一页记好了（让路的那一位等的是这个，见 /rbi/act）
  if (warm) { job.speculative = true; job.entry = warm; }
  job.why = why || 'other'; // 这一次为什么是收的、不是填的（只有叫法，见 pageForBody）
  stats.captured[job.why] = (stats.captured[job.why] || 0) + 1;
  if (session && !list.length && (CALLS_ON || warm)) { // 记下“谁的哪一页”，收完了记这一回问了几个；照记着的给这一回带：说不准往常几个就带长窗口，说得准就带那个数（见 lib/calls.js）。带操作的不算：操作之后问几个另说
    job.callsKey = roleOf(session) + '|' + shape(full.split('?')[0]);
    Object.assign(job, callLogLib.plan(callLog, job.callsKey, { long: QUIET_LONG_MS, short: QUIET_SHORT_MS, base: QUIET_MS }));
  }
  if (early && (his || (BARE && !warm))) job.onEarly = (shot) => { early.job = job; const p = toPage(shot, full).then((ep) => { if (ep && job.anonJar && job.anonJar.size > 0) Object.defineProperty(ep, '_anonJar', { value: job.anonJar, enumerable: false }); if (ep && shot && shot.storageCaptured && Object.keys(shot.storageCaptured).length > 0) Object.defineProperty(ep, '_capturedStorage', { value: shot.storageCaptured, enumerable: false }); return ep; }); p.catch(() => {}); job.earlyPagePromise = p; job.earlyRawHtml = shot.html; try { early.take(p); } catch (e) {} }; // 先发一帧（RBI_EARLY_FRAME / RBI_EARLY_OPEN）：操作之后、或者打开之后头一张变了的样子交给要它的那一位（见 /rbi/act、/rbi/page）。净化不了的那一张就算了，照旧等停稳的。这一次收页记在 early 上：之后接着发的几张都在它名下（见 followNext）
  const mine = his ? keptPage(session) : null; // 他留着的那一页
  if (his) {
    job.keep = true;
    if (list.length && mine) { // 带着操作的要在他真实的那一页上重放：有留着的那一页就接着用它的上下文
      // 他手上是填好的页（pre）时本来不接着用：骨架要拿新打开的真实页面对（留着的那一页是早先打开的，源站这会儿的样子只有新打开的才看得到）。
      //   例外只有刚替他备下的那一页（见 preparePage）：它是他落到这一页之后才打开的、上面什么都没做过，就拿它当新打开的真实页面——接着用，骨架也在它上面对（对不上照旧把真实页面给他）
      //   再一个例外要 RBI_KEEP_REAL 开着：他手上那一份是边缘发给他的真页（不是填的）、固定脚本又说这一串都是落到这一页以后做的——那留着的那一页就是他看着的这一页，接着用，骨架照旧对着它（见 lib/keep.js）
      const bare = mine.prepared === true && mine.path === full && !mine.applied.length;
      const carry = carryPlan(mine, list, { pre, bare, full, keepReal: KEEP_REAL, real: real === true }); // 带着骨架时只有“刚备下的”那一种接着用；RBI_KEEP_REAL 开着、他手上是边缘发给他的真页时也接着用（见 lib/keep.js）
      if (process.env.RBI_DEBUG === '1' && KEEP_REAL) log('keep', shape(full.split('?')[0]).slice(0, 80), 'real=' + (real ? 1 : 0), 'pre=' + (pre ? 1 : 0), 'bare=' + (bare ? 1 : 0), 'kept=' + (mine ? shape(String(mine.path).split('?')[0]).slice(0, 80) : '-'), 'applied=' + (mine.applied || []).length, 'todo=' + (carry ? carry.todo.length : 'all'), 'first=' + (list[0] ? JSON.stringify(list[0]).slice(0, 60) : '-'), 'done0=' + (mine.applied && mine.applied[0] ? JSON.stringify(mine.applied[0]).slice(0, 60) : '-')); // 排查用（接着用他留着的真页）：只有路径形态、结构位置和数
      job.again = true;
      job.inPlace = !!carry;
      job.fresh = !job.inPlace;
      job.todo = carry ? carry.todo : list; // 接着用：只做还没做的（改了值的输入、新做的几步）。从头做：整串（那一页已经不在了的话那边也会重新打开，也是整串）
      if (carry) stats.againIn++; else stats.againFresh++;
    }
  }
  if (session && roles) job.record = new Map(); // 转发过的答复留给抠样子用（第一个来的人的那一页就是其中一份；只留在内存里）
  if (pre && list.length) job.precheck = pre;
  job.isReal = real === true;
  if (mine && mine.page && typeof mine.page.html === 'string') job.keptSkel = mine.page._skel || (mine.page._skel = shapeLib.skelOfHtml(mine.page.html));
  job.againOk = PRECHECK_AGAIN && real === true && rehand !== true; // 对不上骨架时可以先让访客跟上（RBI_PRECHECK_AGAIN）：他手上那一页是边缘发给他的真页（见 heldReal），这一回也不是跟上以后再交来的那一回（那种再对不上就照旧给真实页面，不来回）
  if (rec) rec.job = job;
  let r, kept = null;
  try { r = await render(job); }
  catch (e) {
    // 留下了却没能发给他：那一页做到哪儿说不准，记成不知道，下一次从头做。放手留给他的下一回（输字不等）例外：操作都做过了、先发的那一帧也给出去了，就是停在这一页上、做过这一串
    if (his) session.kept = job.keptAsked ? (job.handed === true ? { path: job.landed || full, applied: keptDone(job, full, list, job.landed, false, true), at: Date.now() } : { path: null, applied: [], at: Date.now() }) : null;
    if (his && session.live === job) session.live = null; // 没登录的人（session 是空的）不走输字不等那一段
    throw e;
  } finally { if (job.bookDone) job.bookDone(); } // 让给下一回的那一位等的是这一笔记好了（见下面 /rbi/act）：那一回收完和记好不是同一刻
  if (his) { // 这一下之后他就是留着这一页的人：记下它停在哪儿、替他做过什么
    const landed = String(r.path || full).split('#')[0];
    kept = session.kept = { path: landed, applied: keptDone(job, full, list, landed, r.drop === true || r.again === true, false), at: Date.now() };
    if (why === 'prepare') kept.prepared = true; // 这一页是落页备真页替他备下的（见 preparePage）：他手上是填好的页时也接着用它
  }
  if (his && session.skel) session.skel.delete(full); // 他现在看的是真实页面
  if (session && session.live === job) session.live = null;
  let builtPage = null;
  if (r && r.sameAsEarly === true && job.earlyPagePromise && typeof r.html === 'string' && r.html === job.earlyRawHtml) {
    try { builtPage = Object.assign({}, await job.earlyPagePromise); } catch (e) { builtPage = null; }
  }
  if (!builtPage) builtPage = await toPage(r, full);
  const page = Object.assign(builtPage, r.drop ? { drop: true } : {}, r.again ? { again: true } : {});
  if (job.wrote) page.wrote = true;
  const _callsN = Math.max((r && r.timing && Number(r.timing.calls)) || 0, job.record ? job.record.size : 0);
  Object.defineProperty(page, '_calls', { value: _callsN, enumerable: false });
  if (job.anonJar && job.anonJar.size > 0) Object.defineProperty(page, '_anonJar', { value: job.anonJar, enumerable: false });
  if (r && r.storageCaptured && Object.keys(r.storageCaptured).length > 0) Object.defineProperty(page, '_capturedStorage', { value: r.storageCaptured, enumerable: false }); // 这一下带着写操作、源站收下了：告诉他——固定脚本手里备着的几页都是写之前收的，不要了（见 public/rbi.js 的 apply）
  job.page = page;
  if (ROLE_FP && session && !String(session.user.role || '')) { // 登录结果里没有说角色的：拿这一页导航的样子当他所在的组（见 lib/navfp.js）。还没有组的，页上有导航就分；有了的，看到链接更多的导航才换
    const nav = navfp.nextGroup(navfp.navFingerprint(page.html, shape), session.nav);
    if (nav) { session.nav = nav; stats.roleFp++; persistSession(session).catch(() => {}); }
  }
  if (DEHYDRATE && session && r) {
    if (r.checkpointRestored === true) stats.dehydratedRestores++;
    if (r.checkpoint) {
      const cleanCp = sanitizeCheckpoint(r.checkpoint);
      if (cleanCp) { session.checkpoint = cleanCp; stats.dehydratedSaved++; persistSession(session).catch(() => {}); }
    }
  }
  if (kept) { kept.page = page; noteKeptDoc(kept); } // 留着他回到刚离开的这一页时用（见 leftPage）
  if (job.record && roles) { try { roles.notePage(session, job); if (list.length && !job.wrote && !perPersonOnly(shape(String(job.landed || '').split(/[?#]/)[0]))) roles.noteAction(session, job); } catch (e) { log('note for shapes failed:', String(e && e.message || e).slice(0, 120)); } } // 给样子用的收尾出错，不挡访客。操作之后落地的那一页：没带写操作才另找时间重走一遍来抠
  return page;
}
// 记下他现在看的是哪一种页面：是填好的，就记下它的骨架，等他点的时候先对一对
function noteDoc(session, full, r) {
  if (!session || !session.skel || !r) return;
  if (!r.filled) { session.skel.delete(full); return; }
  if (session.skel.size > 8) session.skel.delete(session.skel.keys().next().value);
  if (!r.skel) r.skel = shapeLib.skelOfHtml(r.html);
  session.skel.set(full, r.skel);
}
// 落页备真页（RBI_PREPARE_PAGE）：访客落在照样子填的一页上，边缘手里没有他留着的真页——页内头一下操作得重新打开一页（导航、等它静止，一秒多）。
//   固定脚本叫他一声（POST /rbi/page { path, prepare: true }），这里就替他先收一页留着：还是“页短留”的那一条（只留给他自己、到时间就关、人多了先关），
//   他接下来的点按、输入接着用那一页。这一页上没替他做过什么，所以接着用时只做他新交来的那几步。
//   这条路径上已经有了（他留着的那一页正停在这儿）：不用再收。正在替他收的：后来的请求等它收完，不另开一回。
//   代价是每落一页多收一回，所以缺省关。回 204（没什么要给他的）；清单里没有的 404；收不成的错照 /rbi/act 一样回
async function preparePage(session, wanted) {
  const p = safePath(wanted), full = p ? p.split('#')[0] : '';
  if (!p || !pageAllowed(session, full.split('?')[0])) { stats.preparedNo++; return 404; }
  const mine = keptPage(session);
  if (mine && mine.path === full) { stats.preparedSkip++; return 204; } // 已经有了
  if (session.preparing && session.preparing.full === full) return session.preparing.promise.then(() => 204); // 正在替他收：等它
  const rec = { full, at: Date.now(), promise: null };
  rec.promise = collectPage(session, full, false, SITE.held.includes(shape(full.split('?')[0])), [], null, null, 'prepare')
    .then(() => { stats.prepared++; }, (e) => { stats.preparedFail++; throw e; })
    .finally(() => { if (session.preparing === rec) session.preparing = null; });
  session.preparing = rec; // 他这时候就点了、输了：/rbi/act 那边等它收完，接着用留着的那一页（见下）
  if (process.env.RBI_DEBUG === '1') log('prep', shape(full.split('?')[0]).slice(0, 80), 'running=' + running, 'queued=' + queue.length); // 排查用：只有路径形态和数
  return rec.promise.then(() => 204);
}
// 先发一帧的后半截（RBI_EARLY_FRAME，见 collectPage 的 early）：/rbi/act 先发了操作之后头一张变了的样子，停稳的那一张收在 asking 里；
//   固定脚本拿着票来要（POST /rbi/page { follow }）。一张票只给同一个人、只用一回、FOLLOW_MS 内有效；同一个人手里的票最多 FOLLOW_MAX 张，多了最早的那张作废
const follows = new Map(); // 票 → { sid, at, asking, page, job?, handed? }（page：上一次发出去的那一页——停稳的那一张和它一样，就只说一声 same；job、handed：接着发的那几张是哪一次收页的、给到第几张了，见 followNext）
const FOLLOW_MAX = 2;
function followNote(session, token, asking, page, job, handed) {
  const now = Date.now();
  const sid = session ? session.sid : 'anonymous';
  for (const [k, f] of follows) if (now - f.at > FOLLOW_MS) follows.delete(k);
  const mine = [...follows].filter(([, f]) => f.sid === sid).sort((a, b) => a[1].at - b[1].at);
  while (mine.length >= FOLLOW_MAX) follows.delete(mine.shift()[0]);
  follows.set(token, { sid, at: now, asking, page, job, handed: handed || 0 });
}
// 拿着票来要（接着发开着时才有中间的那几张，RBI_MORE_FRAMES）：这一回收页里他还没拿过的头一帧先给；没有就等——停稳的那一张和下一帧谁先到算谁。
//   新的帧来了（wakeFollows）等着的各自再看一眼。回 { frame }（中间的一帧，净化好了的）、{ got }（停稳的那一张）或 { err }
const followWaiters = new Set(); // 正拿着票等下一张的那几个票
function followNext(f) {
  return new Promise((resolve) => {
    let done = false;
    const give = (v) => { if (done) return; done = true; followWaiters.delete(f); resolve(v); };
    const look = () => { // 有他还没拿过的：等它净化好给出去（净化不了的跳过，看下一张）
      if (done) return false;
      const frames = f.job && f.job.frames;
      if (!frames || f.handed >= frames.length) return false;
      frames[f.handed++].then((frame) => give({ frame }), () => look());
      return true;
    };
    f.look = look;
    followWaiters.add(f);
    if (look()) { f.asking.catch(() => {}); return; } // 停稳的那一张先到了也不要了：这一张给出去，下一张他拿着新票来要
    f.asking.then((g) => give({ got: g }), (e) => give({ err: e }));
  });
}
function wakeFollows(job) { for (const f of [...followWaiters]) if (f.job === job && f.look) f.look(); }
// 先发一帧：停稳的那一张（asking）和操作之后头一张变了的样子（first.take 交来的）谁先到算谁。头一张先到：回 { first: 那一页（净化好了才给）}，停稳的那一张还在 asking 里；
//   停稳的先到（页面没变、变得晚）：回 { got }
function raceFirst(asking, first) {
  return new Promise((resolve, reject) => {
    asking.then((g) => resolve({ got: g }), reject);
    first.take = (page) => resolve({ first: page });
  });
}
// 只发变了的那一块（RBI_DELTA）。发给访客的每一份净化好的页面带着自己的编号（上面的 id）；每个会话最近发出去的几份留在 session.docs 里（编号 → 那一份）。
//   固定脚本交操作、拿票来要停稳的那一张时带着他手上这一份的编号（请求里的 doc）：边缘就拿它当底，和新的一份比（lib/delta.js）。只对还在同一页、样式没变、不是“给他真实页面”的那一回；
//   他手上的不是这个会话最近发出去的那几份（整页打开进来的、放得太久、别的会话的）：比不了，照旧发整份。变得太多太大（deltaFull）：也发整份
const DOC_KEEP = 6;
const docLib = require('./lib/docs'); // 发给访客的文档记在他名下（两摊，见那个文件）
const SPARE_DOCS_ASIDE = process.env.RBI_SPARE_DOCS_ASIDE === '1'; // 预取发给他的那几份另记一摊，不挤掉他正在看的那一份（docs/EDGE.md“预取来的文档另记一摊”）。缺省关：记在同一摊里，和以前一模一样
// 整页打开给出去的那一份也是能当底的：文档里一行 rbi-doc 带着它的编号（正文原样的指纹）。同一份内容文档只拼一次、谁都一样，所以这个编号不能带着会话：
//   边缘按“账号 + 编号”记着最近给出去的几份，只认他自己名下的那一份
const DOC_NUMBER_MAX = 64;
const docNumbers = new Map();
function docNumberOf(session, r) {
  if (!TRACK_DOCS || !session || !r || typeof r.html !== 'string') return null;
  const h = crypto.createHash('sha1').update(r.html).digest('hex').slice(0, 16);
  const k = String(session.owner) + '|' + h;
  if (!docNumbers.has(k)) { docNumbers.set(k, { r, at: Date.now() }); while (docNumbers.size > DOC_NUMBER_MAX) docNumbers.delete(docNumbers.keys().next().value); }
  return h;
}
function docOf(session, id) { // 他手上这一份的编号 → 边缘手里那一份；不是他的、放得太久的：null
  return docLib.of(session, id, docNumbers);
}
function noteSent(session, r, spare) { // 这一份发给访客了：记在他的会话里，他下一次可以拿它当底。spare: true = 预取替他先备着、提前发给他的那一份（记在哪一摊，见 lib/docs.js）
  if (!session || !r || typeof r !== 'object' || typeof r.html !== 'string') return;
  noteGiven(session, r);
  if (!TRACK_DOCS) return;
  docLib.note(session, r, { spare: spare === true, separate: SPARE_DOCS_ASIDE, keep: DOC_KEEP });
}
// 回 { id, base, ops, bytes, fp }，或者 null（照旧发整份）。b 是这一次的请求体
function deltaOf(session, page, b) {
  if (!DELTA || !session || !page || typeof page.html !== 'string' || b.full === true || page.drop === true) return null;
  // 比不了的原因（排查用，只有代码和数）：no-doc 他没带手上这一份的编号；no-base 边缘手里没有那一份（不是这个会话最近发出去的）；path / held / css / html 不是同一页、样式变了、留着的那一页对不上；big 变得太多太大
  const mine = typeof b.doc === 'string' && /^[A-Za-z0-9]{1,32}$/.test(b.doc) ? docOf(session, b.doc) : null;
  const why = typeof b.doc !== 'string' || !/^[A-Za-z0-9]{1,32}$/.test(b.doc) ? 'no-doc' : !mine ? 'no-base' : mine.path !== page.path ? 'path' : mine.held !== page.held ? 'held' : String(mine.css || '') !== String(page.css || '') ? 'css' : typeof mine.html !== 'string' ? 'html' : null;
  const info = {};
  const d = why ? null : deltaLib.diff(mine.html, page.html, info, DELTA_MAX_OPS);
  if (!d) {
    if (!why) stats.deltaFull++;
    if (process.env.RBI_DEBUG === '1') log('delta-none', String(why || 'big-' + (info.over || '?')), 'was=' + (mine && typeof mine.html === 'string' ? mine.html.length : 0), 'now=' + page.html.length, 'bytes=' + (info.bytes || 0), 'filled=' + (mine && mine.filled ? 1 : 0) + '/' + (page.filled ? 1 : 0), 'held=' + (mine && mine.held ? 1 : 0) + '/' + (page.held ? 1 : 0), 'css=' + String(mine && mine.css || '').length + '/' + String(page.css || '').length);
    return null;
  }
  stats.delta++;
  if (process.env.RBI_DEBUG === '1') log('delta', 'ops=' + d.ops.length, 'bytes=' + d.bytes, 'was=' + page.html.length); // 排查用：只有数
  if (!page.id) page.id = newId(10);
  return { id: page.id, base: b.doc, ops: d.ops, bytes: d.bytes, fp: d.fp };
}
// 只发了变了的那几处时的答复：整份的那些照旧（路径、标题、根上的属性、票这些），只是正文换成了这几处。extra：这一回答复里另外要带的
function deltaJson(page, d, extra) {
  const out = Object.assign({}, page, extra || {}, { id: d.id, delta: { base: d.base, ops: d.ops, fp: d.fp } });
  delete out.html;
  delete out.skel;
  delete out.css; // 样式也不带：只发那几处时样式没变（变了就发整份），固定脚本不动它。带上就是整份样式白走一趟（真站点上样式比正文还大）
  return JSON.stringify(out);
}
// 访客要某一页（可带一串操作）。session 为空 = 还没登录的人（只有登录页）
//   没有点击、输入要重放的，走角色样子：样子已经有了就填，不去收页（见 lib/roles.js）
//   带着点击、输入要重放的：这个操作已经核实过“只是去另一页”（见 lib/roles.js 的 whereTo）、他手上那一页的骨架也对得上，
//   就直接去那一页——同样走样子、用他自己的凭证填，不再为他开浏览器。其余的照旧按人重放
//   early（RBI_EARLY_FRAME 开着、带着操作）：这一位要先发一帧的那一位 { take }，操作之后头一张变了的样子交给它（见 collectPage）；停稳的那一张还是这里给的
const pageFor = (session, wanted, actions, pre, early, real, rehand) => { // 访客的一次请求：从头到尾记着，后台抠样式的给访客让路（见 lib/roles.js）
  const visitor = roles ? roles.begin() : null;
  const got = pageFor_(session, wanted, actions, pre, visitor, early, real, rehand);
  return visitor ? got.finally(() => visitor.end()) : got;
};
async function pageFor_(session, wanted, actions, pre, visitor, early, real, rehand) {
  const p = safePath(wanted);
  if (!p) throw new Fail(404, 'no such page');
  const full = p.split('#')[0];
  const sp = shape(full.split('?')[0]);
  const held = SITE.held.includes(sp); // 空壳页面：不收操作，页面自己的数据接口一个都不转
  const list = held ? [] : actions || [];
  const way = pageAllowed(session, full.split('?')[0], !list.length); // 不带操作的才是“打开一页”：只有这种可能走直达兜底
  if (!way) throw new Fail(404, 'not offered');
  try {
    const out = await pageForBody(session, full, sp, held, list, pre, visitor, early, real, rehand);
    if (way === 'autolearn') {
      if (!manifest.pages[sp]) { manifest.pages[sp] = { n: 1, rules: {}, auto: true }; saveManifest(); }
      if (roles && session && typeof roles.noteLinks === 'function') roles.noteLinks(roleOf(session), [sp]);
    }
    if (SELFHEAL) autoLearn.noteHealed(sp);
    return out;
  }
  catch (e) { if (way === 'reach') roles.reachFailed(roleOf(session), sp); throw e; } // 走了直达兜底的这一次没收成：这一页不算他走过的，过一段再试
}
async function pageForBody(session, full, sp, held, list, pre, visitor, early, real, rehand) {
  const anonymous = !session;
  if (anonymous && !BARE && sp !== SITE.loginPath) throw new Fail(401, 'login required'); // 只给了回源地址时没登录的人不只有登录页（整页打开先看过 anonRedirect；页内换页收成什么是什么）
  const go = list.length && session && roles && pre ? roles.whereTo(session, full, list, pre) : null; // 只是去另一页的操作（核实过的）：不为他重放
  if (go) return pageFor(session, go, [], null);
  const key = pageKey(session, full, list);
  let why = 'other'; // 这一次为什么是收页（只有叫法）：记在 stats.captured 里，看访客的时间有多少是花在“没有样子、只好现收”上
  const perPerson = (rec, code) => { if (code) why = code; return cachedPage(key, () => collectPage(session, full, anonymous, held, list, rec, pre, why, undefined, early && !rec ? early : null, real, rehand), undefined, undefined, (r) => !(r && r.again === true)); }; // 再交来的那一回带着 rehand（见 collectPage 的 againOk）；带 again 的那一份答复不进短缓存（同一串操作再交来时要现收） // 先发一帧只给他自己要的这一回（等着同一个人同一串请求的那一份不另发）
  if (anonymous) return perPerson(undefined, 'anon'); // 还没登录的人不走样子
  if (list.length) return perPerson(undefined, 'actions'); // 带着点击、输入要重放的：照旧按人重放（只是去另一页的那种在前面就走了样子）
  if (!roles) return perPerson(undefined, 'noShapes');
  if (isShared(sp)) return perPerson(undefined, 'shared'); // 操作员标了“人人相同”的照旧
  if (perPersonOnly(sp)) return perPerson(undefined, 'person'); // 标了“按人收”的不用样子
  const direct = async (code) => { why = code || 'unbound'; const r = await collectPage(session, full, anonymous, held, [], null, pre, why); return { r, text: pageBuf(null, null, r), gz: null }; }; // 不进缓存直接收：正在填的那一份占着缓存里的位置
  return roles.page(session, full, held, { perPerson, direct, filled: (make) => cachedPage(key, async () => polish(await make())) }, visitor);
}

// ---------- 预取 ----------
// 固定脚本：访客的鼠标指着站内链接，就先替他要那一页（POST /rbi/page，warm；RBI_PREFETCH 开着才有）。
// 这一页的样子已经有了，就先填好、按人留在短缓存里，他真点的时候直接换上来（见 public/rbi.js），不找边缘。
// 只填样子已经有了的页（见 lib/roles.js 的 warm）：不收页、不等正在收的样子、不占收页的名额。预取不了的回空的，他真点的时候照常
//   给的那一份多两样：ttl（这一份还能用多久，毫秒）、skel（这一页的骨架，只有标签）。他是从预取来的那一页换上来的，边缘这边不知道：
//   点的时候他把骨架带回来（/rbi/act 的 skel），点之前照旧对骨架
// 两样可开的（都缺省关）：
//   RBI_PREFETCH_EAGER    不等鼠标：固定脚本一页换上来就把这一页上的去处挨个要来（见 public/rbi.js 的 warmLinks；请求上带 eager）。
//                         备着的时间放长到 RBI_PREFETCH_TTL_MS（缺省 60 秒），免得他刚换上来几秒钟就把每一条去处都重填一遍；固定脚本手里的一份快到期时要一份新的（renew）
//   RBI_PREFETCH_CAPTURE  没有能用的样子的页（标了“按人收”的、这个人的数据绑不上的）也替他先收一页备着：他真点的时候直接换上来，多一样 real；
//                         他换上去之后固定脚本悄悄再要一份（见 public/rbi.js 的 refresh），那一份才留页
//     先收着备用的这一次不留页、不动他现在看的那一页（见 collectPage 的 warm）。同时最多 RBI_PREFETCH_CAPTURE_MAX 页（缺省 2）；
//     访客真要收页、名额不够时它们让路（见 yieldSpeculative）
//     eager 的那一次（鼠标还没指上去）多三条：引擎正忙、排着队的不添乱；路径里带编号的（各条明细页）不去猜他要哪一条；
//     上一回问了上百次接口的页（RBI_PREFETCH_CAPTURE_CALLS，缺省 40）不替他先收
async function warmPage(session, wanted, eager, renew) {
  const p = safePath(wanted);
  if (!p) throw new Fail(404, 'no such page');
  const full = p.split('#')[0], sp = shape(full.split('?')[0]);
  if (!pageAllowed(session, full.split('?')[0])) throw new Fail(404, 'not offered');
  const key = pageKey(session, full, []);
  if (renew) cacheDrop(key); // 固定脚本手里那一份快到期了、要一份新的（renew）：不拿旧的凑数
  const hit = pageCache.get(key);
  const now = Date.now();
  const left = hit && hit.got && hit.got.r ? (hit.got.r.filled || hit.spec ? WARM_TTL_MS : PAGE_TTL_MS) - (now - hit.at) : 0; // 短缓存里那一份还能用多久：填好的、先替他收着备用的按备着的期限；别的（他自己真打开留下的）按平常的
  if (left > WARM_RENEW_MS && (hit.got.r.filled || PREFETCH_CAPTURE)) { // 还能用一阵：就是它，不重取，也不给它续时间。真收下来的那一页只在开着“先替他收”时才当预取给
    stats.warm++; stats.warmHit++;
    if (!hit.got.r.filled) stats.warmReal++;
    pageCache.delete(key); pageCache.set(key, hit);
    return { got: hit.got, ttl: left, fresh: false, real: !hit.got.r.filled };
  }
  if (!roles || SITE.held.includes(sp) || isShared(sp)) return null; // 空壳页、“人人相同”的页都要收页：不预取
  let got = null;
  const person = perPersonOnly(sp); // 标了“按人收”的：有样子也不用，只有先替他收这一条路
  if (!person) { // 样子有的：先填
    stats.warm++;
    try { got = await roles.warm(session, full, false, { filled: (make) => cachedPage(key, async () => polish(await make())) }); }
    catch (e) { log('warm not filled:', String((e && e.reason) || (e && e.message) || e).slice(0, 80)); } // 这个人的数据绑不上、接口没答上来：往下看能不能先替他收一页
    if (got && got.r && got.r.filled) { stats.warmOk++; return { got, ttl: WARM_TTL_MS, fresh: true }; }
  }
  if (!PREFETCH_CAPTURE || !session) return null; // 没有能用的样子：预取不了
  if ((callLog.last(roleOf(session) + '|' + sp) || 0) > WARM_CAPTURE_CALLS || speculating.size >= WARM_CAPTURE_MAX || (eager && (sp.includes('*') || queue.length || running >= MAX_PAR))) { stats.warmYield++; return null; }
  if (hit && hit.got && !hit.got.r.filled && left <= WARM_RENEW_MS) cacheDrop(key); // 短缓存里那一页是他自己真打开留下的、已经过了平常的期限（或者先替他收的那一份快到期了）：不拿来当先替他收的，重新收
  if (person) stats.warm++;
  try { got = await cachedPage(key, (entry) => collectPage(session, full, false, SITE.held.includes(sp), [], null, null, 'warm', entry), WARM_TTL_MS, true); }
  catch (e) {
    if (!(e && e.stopped)) log('warm not captured:', String((e && e.message) || e).slice(0, 80));
    return null; // 没收成、给访客让路停了的：他真点的时候照常收
  }
  if (!got || !got.r || !got.r.ok) return null;
  stats.warmReal++;
  return { got, ttl: Math.max(0, (got.spec ? WARM_TTL_MS : PAGE_TTL_MS) - (Date.now() - (got.at || Date.now()))), fresh: !!got.spec, real: true };
}
// 他真要某一页（整页打开、或者固定脚本照常要一页），这一页正好是先替他收着备用的那一份、过了平常的期限（RBI_PAGE_TTL_MS，没过的话短缓存本来就给）、
// 还在备着的期限里：就是它，不重新收。给他的时候多带一样 real，他换上去之后固定脚本悄悄再要一份（见 public/rbi.js 的 refresh）。
// 页面正文的指纹（h，只有数）跟着给：再要回来的那一份和它一样，固定脚本就什么都不换
function warmedReal(session, full) {
  if (!PREFETCH_CAPTURE || !session) return null;
  const key = pageKey(session, full, []);
  const hit = pageCache.get(key);
  if (!hit || !hit.got || !hit.spec || !hit.got.r || !hit.got.r.ok) return null;
  const left = WARM_TTL_MS - (Date.now() - hit.at);
  if (left <= WARM_RENEW_MS || !pageAllowed(session, full.split('?')[0])) return null;
  stats.cacheHit++;
  return { got: hit.got, ttl: left };
}
// 一份页面正文“算不算同一份”的写法（和固定脚本的 samePage 同一个规矩，见 public/rbi.js）：边缘自己编的元素编号不算（每份各编各的）、
// 时间那一格里的字不算（填进去的是填的那一刻的时间）。真收下来的页面上时钟是收下来的那一刻的字（没有那一类标记）：整格就是一个时刻的也不算。
// 指纹按这个算
const STAMP = /^\s*(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{1,2}:?\d{2})?)?|\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?)\s*$/i; // 一格文字整个是一个日期、一个时刻
function pagePrint(html) {
  const s = String(html).replace(/ data-xy-id="r[0-9]+"/g, '');
  let out = '', last = 0, skip = false, m;
  const re = /<[^>]*>/g;
  while ((m = re.exec(s))) {
    const text = skip ? '' : s.slice(last, m.index);
    out += STAMP.test(text) ? '' : text;
    skip = m[0].charAt(1) !== '/' && /\sdata-rbi-(?:clock|live|tz|rel)(?=[\s=>])/.test(m[0]);
    out += m[0];
    last = m.index + m[0].length;
  }
  const tail = skip ? '' : s.slice(last);
  return out + (STAMP.test(tail) ? '' : tail);
}
const hashOf = (html) => crypto.createHash('sha1').update(pagePrint(html)).digest('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 12); // 一份页面正文的指纹（给固定脚本比“再要回来的是不是同一份”用）

// ---------- 登录后按角色留样子 ----------
// 为抠样子再收一页：用这个人（或模板账号）自己的凭证，不进按人的缓存。每次收页都是引擎里新的浏览器上下文，收完即关
// perturb = 这一遍换了数据收（只有一个账号、要第二份来对照时用，见 lib/perturb.js）：交给页面的答复、预置的本地存储里“这是谁”都换成假的
// opts.settle = 要求引擎多等一会儿页面静止（毫秒）：一边没画完、重收一对时用，两次都一样等
const IDENT_NAME = /display|nick|name/i, IDENT_USER = /user|login|account|email/i;
async function collectRecorded(actor, full, actions, perturb, opts) {
  const record = new Map();
  const user = actor.user || {}, claims = standin.claimsOf(actor.token), fake = standin.standIn(actor.token, user, { salt: actor.owner || user.username || '' }), role = String(user.role || standin.roleOf(actor.token) || ''), seeded = SITE.storage({ fake, user, claims });
  const job = { sid: 'shape', background: true, session: null, token: actor.token, cookies: actor.cookies || null, owner: actor.owner || '', role, held: SITE.held.includes(shape(String(full).split('?')[0])), replay: true, page: full, path: full, pagePath: full, actions: actions || [], storage: seeded, record, denied: 0,
    settle: opts && Number(opts.settle) > 0 ? Math.min(8000, Math.round(Number(opts.settle))) : 0,
    quiet: SHAPE_QUIET_MS }; // 抠样子的页要整页：静止窗口自己带 300 毫秒，不跟着宿主给访客调小的那个（RBI_QUIET_MS）缩
  let login;
  if (perturb) {
    const p = perturbLib.create();
    p.keep = role; // 角色不换：换了就是另一个角色的页面
    p.avoid = PAGE_TZ_MIN;
    job.perturb = p;
    let name = '', username = '';
    job.storage = {};
    for (const [k, v] of Object.entries(seeded)) {
      const text = typeof v === 'string' && v !== fake && v !== role;
      job.storage[k] = !text ? v : IDENT_NAME.test(k) ? (name = name || p.mark()) : IDENT_USER.test(k) ? (username = username || p.mark()) : v;
    }
    login = { display_name: name, username, role }; // 这一份里登录结果的假值，对照时用
  }
  if (opts && opts.stop) opts.stop.abort = () => { job.stopped = true; if (job.abort) job.abort(); }; // 给访客让路：叫停就是放开这一页
  stats.bgRenders++; // 后台为抠样子收的那几次单独记一个数：它们什么时候发生不看访客（给访客让路），数“访客触发了几次收页”时把它减掉
  const r = await render(job);
  const page = await toPage(r, full);
  return { landed: String(r.path || full).split('#')[0], page, record: [...record.values()], login, perturbed: !!perturb, denied: job.denied || 0 };
}
// 填样子时取数据：用这个访客自己的凭证，只读取；只取清单里允许的（空壳页面只取外壳要用的）。头的限制与转发数据时相同，不带访客的 Cookie
async function fetchJson(session, url, held) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return null;
  const u = new URL(url, 'http://x');
  const rule = 'GET ' + shapeOf(session.owner, u.pathname);
  if (held && !SITE.shellRules.includes(rule)) return null;
  if (!manifest.learn && !manifest.rules[rule] && !pagecalls.anyAllows(manifest, rule)) return null; // 全局清单，或任何一页在收页时自己请求过
  if (manifest.learn) { bump(manifest.rules, rule); saveManifest(); }
  const fh = { accept: 'application/json, */*' };
  if (session.token) fh.authorization = 'Bearer ' + session.token;
  else if (Array.isArray(session.tokenSwaps) && session.tokenSwaps.length) fh.authorization = 'Bearer ' + session.tokenSwaps[0][1];
  if (session.cookies && session.cookies.size) fh.cookie = cookiejar.cookieHeader(session.cookies);
  const up = await upstream('GET', u.pathname + u.search, { headers: fh });
  if (up && up.rawSetCookies && up.rawSetCookies.length && session.cookies) { cookiejar.parseSetCookies(up.rawSetCookies, session.cookies); persistSession(session).catch(() => {}); }
  if (!up || up.status !== 200) return null;
  try { const j = JSON.parse(up.body.toString('utf8')); if (OFFERED) offered.answer(session.owner, j); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } // 编号不用人写：照样子填页时转给他的答复，也是这个站交给他的
}
// 模板账号：由边缘进程的环境变量提供，一对角色一组 {"<角色>": [{"username": "…", "password": "…"}, {…}]}。
// 不写进仓库、清单、日志、样子文件或文档；也不拿访客刚提交的密码来当模板
function templateAccounts() {
  const raw = String(process.env.RBI_TEMPLATE_ACCOUNTS || '').trim();
  if (!raw) return null;
  const j = JSON.parse(raw);
  const out = {};
  for (const [role, list] of Object.entries(j && typeof j === 'object' ? j : {})) {
    if (typeof role !== 'string' || !Array.isArray(list)) continue;
    const ok = list.slice(0, 2).filter((a) => a && typeof a.username === 'string' && a.username && typeof a.password === 'string' && a.password);
    if (ok.length) out[role] = ok.map((a) => ({ username: a.username, password: a.password }));
  }
  return Object.keys(out).length ? out : null;
}
// 边缘自己替模板账号向源站换一次该角色的凭证。换到的角色要和配置的这一组一致，不然这一组不用
async function templateLogin(role, acct) {
  if (!SITE.loginRequest) return null; // 只给了回源地址：不知道怎么向源站换令牌
  const r = SITE.loginRequest(String(acct.username || ''), String(acct.password || ''));
  const up = await upstream(r.method, r.path, { headers: r.headers, body: r.body });
  if (!up) return null;
  let json = null;
  try { json = JSON.parse(up.body.toString('utf8')); } catch (e) { json = null; }
  const got = SITE.loginResult(up.status, json);
  if (!got.token || String(got.user.role || '') !== String(role)) return null;
  return { token: got.token, user: got.user, owner: 'template' };
}
// 源站外壳很短，里面的脚本、样式文件名带内容哈希。文件名变了 = 源站换了版本
async function shellFingerprint() {
  const up = await upstream('GET', SHELL_PATH, { headers: { accept: 'text/html' }, timeoutMs: 10000, maxBytes: 1024 * 1024 });
  if (!up || up.status !== 200) return '';
  const text = up.body.toString('utf8');
  const names = [];
  const re = /<(script|link)\b[^>]*>\s*/gi;
  let m;
  while ((m = re.exec(text)) && names.length < 200) {
    const tag = m[0];
    const v = /\bsrc\s*=\s*["']([^"'?#]+)/i.exec(tag) || /\bhref\s*=\s*["']([^"'?#]+)/i.exec(tag);
    if (v && (m[1].toLowerCase() === 'script' || /stylesheet/i.test(tag))) names.push(m[1].toLowerCase() + ':' + v[1]);
  }
  return crypto.createHash('sha256').update(names.length ? names.sort().join('\n') : text).digest('hex');
}
let shapeSaveT = null;
const saveShapes = () => {
  if (!roles || shapeSaveT) return;
  shapeSaveT = setTimeout(() => {
    shapeSaveT = null;
    if (stateStore) stateStore.saveJson('shapes', roles.dump()).catch(() => {});
    if (STATE_ASYNC) return stateFile.writeStateFile(STATE, 'shapes.json', () => JSON.stringify(roles.dump()), (m) => log('shapes not saved:', m), true); // 写在别的线程上做（RBI_STATE_ASYNC）。内容函数写真要写的时候才调：排着的这一会儿样子又长了，写出的是最新的
    try { fs.mkdirSync(STATE, { recursive: true }); const tmpS = SHAPE_FILE + '.tmp' + (WORKER_PREFIX ? ('.' + WORKER_PREFIX + process.pid) : ''); fs.writeFileSync(tmpS, JSON.stringify(roles.dump())); fs.renameSync(tmpS, SHAPE_FILE); } catch (e) { log('shapes not saved:', e.message); }
  }, 2000);
};
// 排查用（state 目录里放一个名叫 profile 的文件才开）：把抠样子的那一遍放在性能剖析器里再跑一遍，
// 只记哪些函数用了多少毫秒（函数名、文件名、行号）。不开的时候什么都不做
const PROFILE_FLAG = path.join(STATE, 'profile');
function profileWhat(what, sp) {
  if (!fs.existsSync(PROFILE_FLAG)) return;
  const inspector = require('node:inspector'), session = new inspector.Session();
  const post = (m) => new Promise((res, rej) => session.post(m, null, (e, r) => (e ? rej(e) : res(r))));
  session.connect();
  post('Profiler.enable').then(() => post('Profiler.start')).then(() => { try { what(); } catch (e) { /* 只是量时间 */ } return post('Profiler.stop'); })
    .then(({ profile }) => {
      const byId = new Map(profile.nodes.map((n) => [n.id, n])), self = new Map();
      let total = 0;
      profile.samples.forEach((id, i) => { const ms = profile.timeDeltas[i] || 0; total += ms; const f = byId.get(id).callFrame, k = (f.functionName || '(anonymous)') + ' ' + String(f.url || '').split('/').pop() + ':' + (f.lineNumber + 1); self.set(k, (self.get(k) || 0) + ms); });
      log('profile ' + String(sp).slice(0, 40) + ': total ' + Math.round(total) + 'ms');
      for (const [k, ms] of [...self.entries()].sort((x, y) => y[1] - x[1]).slice(0, 14)) log('profile ' + String(sp).slice(0, 40) + ': ' + k + ' ' + ms + 'ms');
    }, (e) => log('profile failed:', String((e && e.message) || e).slice(0, 80)));
}
let roles = null;
if (SHAPES) {
  roles = createRoleShapes({
    SITE, shape, retryMs: SHAPE_RETRY_MS, log, tzMin: PAGE_TZ_MIN,
    roleLater: ROLE_FP, // 登录结果里没有角色的人按导航分组（见 collectPage）：他的组要等他这一回登录之后的第一页收完才有
    quietMs: int('RBI_SHAPE_QUIET_MS', 1500), gateMs: int('RBI_SHAPE_GATE_MS', 30000), yieldMs: int('RBI_SHAPE_YIELD_MS', 15000), // 后台收样子给访客让路的三个时长
      parkMs: int('RBI_SHAPE_PARK_MS', 1000), // 等样子的访客最多等多久：过了就照常为他收页
      reachWaitMs: int('RBI_REACH_WAIT_MS', 30000), reachMax: int('RBI_REACH_MAX', 3), // 直达兜底：同一条路径试过一次多久里不再试、每个角色每分钟最多试几次
    star: isStar,
    scrub: (t) => scrubText(t),
    text: SHAPE_TEXT,
    collect: (actor, full, actions, perturb, opts) => collectRecorded(actor, full, actions, perturb, opts),
    debug: process.env.RBI_DEBUG === '1',
    fetch: (actor, url, held) => fetchJson(actor, url, held),
    loginJson: (actor) => ({ display_name: String((actor.user && actor.user.display_name) || ''), username: String((actor.user && actor.user.username) || ''), role: String((actor.user && actor.user.role) || '') }),
    pagesFor: () => [...new Set([SITE.homePath, ...SITE.held])].filter(Boolean), // 预收的起点：登录后落地的那一页、空壳页面。别的页从这些页上的链接走过去（只给了回源地址时没有前一种）
    offered: (sp) => manifest.learn || !!manifest.pages[sp], // 清单里有的页才走得过去（同访客）
    starPages: () => Object.keys(manifest.pages).filter((x) => x.includes('*')),
    templateLogin,
    changed: saveShapes,
    profile: (run, sp) => profileWhat(run, sp),
  });
  try { roles.setTemplates(templateAccounts()); } catch (e) { console.error('RBI_TEMPLATE_ACCOUNTS is not valid JSON'); process.exit(2); }
}

// 登录页谁都一样：收一次，之后的人都给这一份
let loginCache = { at: 0, buf: null, gz: null, loading: null };
function loginDocument() {
  if (loginCache.buf && Date.now() - loginCache.at < 5 * 60000) return Promise.resolve(loginCache);
  if (!loginCache.loading) { // 过期了重新收一次；同时来的人都等这一次。收不成（后面的服务没起来）就还给旧的那份
    loginCache.loading = pageFor(null, SITE.loginPath, []).then((got) => {
      loginCache = { at: Date.now(), buf: Buffer.from(documentFor(got.r, 'login', false, undefined, undefined, undefined, SITE.loginPath), 'utf8'), gz: null, loading: null };
      return loginCache;
    }, (e) => { loginCache.loading = null; if (loginCache.buf) return loginCache; throw e; });
  }
  return loginCache.loading;
}

// 操作的形态：只认点按、输入、选择、回车一类的按键这几种，值限长。元素用“结构位置”指（从 body 往下数子元素的序号，固定脚本算的）；没有位置时退回元素编号。
// 可编辑富文本那一类（往页面里塞一段 HTML）不认：访客不该能往后面那一页里放任意内容
const KINDS = new Set(['click', 'input', 'change']);
const KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete']);
function cleanActions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list.slice(0, 40)) {
    if (!a || typeof a !== 'object') continue;
    if (a.kind === 'key') { if (KEYS.has(a.key)) out.push({ kind: 'key', key: a.key, text: a.key === 'Enter' ? '\r' : undefined }); continue; }
    if (a.kind === 'drag') {
      const clamp = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : undefined;
      const one = { kind: 'drag' };
      if (typeof a.path === 'string' && /^\d{1,6}(\/\d{1,6}){0,60}$/.test(a.path)) one.path = a.path;
      else if (Number.isInteger(a.id) && a.id >= 0 && a.id <= 1e9) one.id = a.id;
      const ox = clamp(a.ox, 0, 1), oy = clamp(a.oy, 0, 1);
      const dx = clamp(a.dx, -4000, 4000), dy = clamp(a.dy, -4000, 4000);
      const rx1 = clamp(a.rx1, 0, 1), ry1 = clamp(a.ry1, 0, 1), rx2 = clamp(a.rx2, 0, 1), ry2 = clamp(a.ry2, 0, 1);
      if (ox !== undefined) one.ox = ox; if (oy !== undefined) one.oy = oy;
      if (dx !== undefined && dy !== undefined) { one.dx = Math.round(dx); one.dy = Math.round(dy); }
      if (rx1 !== undefined && ry1 !== undefined) { one.rx1 = rx1; one.ry1 = ry1; }
      if (rx2 !== undefined && ry2 !== undefined) { one.rx2 = rx2; one.ry2 = ry2; }
      if (Number.isInteger(a.steps)) one.steps = Math.max(2, Math.min(28, a.steps));
      if ((one.dx !== undefined && one.dy !== undefined) || (one.rx1 !== undefined && one.rx2 !== undefined)) out.push(one);
      continue;
    }
    if (a.kind === 'wheel') {
      const clamp = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : undefined;
      const one = { kind: 'wheel', dx: Math.round(clamp(a.dx, -2400, 2400) || 0), dy: Math.round(clamp(a.dy, -2400, 2400) || 0) };
      if (typeof a.path === 'string' && /^\d{1,6}(\/\d{1,6}){0,60}$/.test(a.path)) one.path = a.path;
      else if (Number.isInteger(a.id) && a.id >= 0 && a.id <= 1e9) one.id = a.id;
      const ox = clamp(a.ox, 0, 1), oy = clamp(a.oy, 0, 1), rx = clamp(a.rx, 0, 1), ry = clamp(a.ry, 0, 1);
      if (ox !== undefined) one.ox = ox; if (oy !== undefined) one.oy = oy;
      if (rx !== undefined) one.rx = rx; if (ry !== undefined) one.ry = ry;
      if (one.dx !== 0 || one.dy !== 0) out.push(one);
      continue;
    }
    if (a.kind === 'upload' && typeof a.uploadId === 'string' && /^[a-f0-9]{24,64}$/.test(a.uploadId)) {
      const one = { kind: 'upload', uploadId: a.uploadId };
      if (typeof a.path === 'string' && /^\d{1,6}(\/\d{1,6}){0,60}$/.test(a.path)) one.path = a.path;
      else if (Number.isInteger(a.id) && a.id >= 0 && a.id <= 1e9) one.id = a.id;
      else continue;
      out.push(one);
      continue;
    }
    if (!KINDS.has(a.kind)) continue;
    const one = { kind: a.kind };
    if (typeof a.path === 'string' && /^\d{1,6}(\/\d{1,6}){0,60}$/.test(a.path)) one.path = a.path;
    else if (Number.isInteger(a.id) && a.id >= 0 && a.id <= 1e9) one.id = a.id;
    else continue;
    if (a.kind !== 'click') one.value = typeof a.value === 'string' ? a.value.slice(0, 65536) : '';
    out.push(one);
  }
  return out;
}

// ---------- 页面里的一个数据请求：收 DOM 的服务经 /rbi/data 转来的，或者引擎开在本进程里时直接调的 ----------
// 拿这个人的真凭证去源站取。回 { status, headers, body }；不转的回 { deny: true, why }，任务不在了回空值
async function answerData(jobId, call) {
  const job = jobs.get(String(jobId || ''));
  if (!job) return null;
  job.answered = (job.answered || 0) + 1; // 这一次收页页面问了几个数据请求（转了的、没转的都算）
  let u;
  try { u = new URL(String(call && call.url)); } catch (e) { return { deny: true, status: 403 }; }
  const method = String(call.method || 'GET').toUpperCase();
  const key = method + ' ' + shapeOf(job.owner, u.pathname); // 编号不用人写：这个站交给他的像编号的那几段，在这里记成 *（清单、计数里都不带编号本身）
  stats.calls++;
  counters[key] = (counters[key] || 0) + 1;
  let why = null;
  const getish = /^(GET|HEAD|OPTIONS)$/.test(method);
  const isDoc = call && call.type === 'document';
  const pageKey = shape(String(job.pagePath || job.page || '').split(/[?#]/)[0]);
  const isApiOrigin = !isDoc && u.origin !== ORIGIN.origin && API_ORIGINS.has(u.origin);
  if (u.origin !== ORIGIN.origin && !isApiOrigin) why = 'other origin';
  else if (isDoc) {
    if (job.replay && !getish) why = 'replay';
    else if (getish) {
      if (!(manifest.learn || BARE || AUTOLEARN || pageAllowed(job.session, u.pathname))) why = 'not in the manifest';
    } else if (!(manifest.learn || (USER_WRITES && !job.held && !job.replay && job.hasActions && !autoLearn.isDangerousPath(u.pathname)))) {
      why = 'not in the manifest';
    }
  }
  else if (job.held && !SITE.shellRules.includes(key)) why = 'held page';
  else if (job.replay && !getish) why = 'replay'; // 给样子重走一遍操作时只读：不替访客再做一次写操作
  else if (manifest.learn) { /* 侦察：都放行 */ }
  else if (manifest.rules[key]) { /* 全局清单 */ }
  else if (getish && pagecalls.allows(manifest, pageKey, key)) { /* 这一页在侦察时自己请求过 */ }
  else if (AUTOLEARN && getish && !job.held && !job.replay && autoLearn.canLearnRule(manifest)) { job.autoLearnedRules = job.autoLearnedRules || new Set(); job.autoLearnedRules.add(key); }
  else if (USER_WRITES && !getish && !job.held && !job.replay && job.hasActions && !autoLearn.isDangerousPath(u.pathname)) { /* 通用模式：访客显式手势触发的同源非危险写操作放行，绝不入静态清单 */ }
  else why = 'not in the manifest';
  if (why) { stats.denied++; stats.deniedBy[why] = (stats.deniedBy[why] || 0) + 1; if (job.denied !== undefined) job.denied++; return { deny: true, status: 403, why }; } // 被拒的按原因计数（原因是固定的一种叫法）
  const ch = (call && call.headers) || {};
  const headers = { accept: typeof ch.accept === 'string' ? ch.accept.slice(0, 200) : '*/*' };
  if (typeof ch['content-type'] === 'string') headers['content-type'] = ch['content-type'].slice(0, 120);
  for (const [k, v] of Object.entries(ch)) if (/^x-/i.test(k) && !/^x-xy-/i.test(k) && typeof v === 'string') headers[k.slice(0, 60)] = v.slice(0, 500);
  const swaps = job.session && Array.isArray(job.session.tokenSwaps) ? job.session.tokenSwaps : null;
  if (swaps && swaps.length) {
    if (typeof ch.authorization === 'string') headers.authorization = applyTokenSwaps(ch.authorization, swaps);
    for (const hk of Object.keys(headers)) if (/^x-/i.test(hk)) headers[hk] = applyTokenSwaps(headers[hk], swaps);
  }
  if (job.token) headers.authorization = 'Bearer ' + job.token; // 真凭证只在这里加上；页面带来的凭证、Cookie 一概不带
  if (!isApiOrigin && job.cookies && job.cookies.size) headers.cookie = cookiejar.cookieHeader(job.cookies);
  const up = isApiOrigin
    ? await upstreamUrl(method, u.href, { headers, body: call.body == null ? undefined : String(call.body).slice(0, 1024 * 1024) })
    : await upstream(method, u.pathname + u.search, { headers, body: call.body == null ? undefined : String(call.body).slice(0, 1024 * 1024) });
  if (!isApiOrigin && up && up.rawSetCookies && up.rawSetCookies.length && job.cookies) { cookiejar.parseSetCookies(up.rawSetCookies, job.cookies); if (job.session) persistSession(job.session).catch(() => {}); }
  if (!up) return { deny: true, status: 502, why: 'origin did not answer' };
  let out = up.body;
  if (!isDoc && job.perturb && /^(GET|HEAD)$/.test(method) && up.status === 200 && !/^(?:image|font|audio|video|model)\//i.test(String(up.headers['content-type'] || ''))) out = job.perturb.body(out); // 换了数据收的那一遍：交给页面的答复换成假数据，源站那边不变
  if (process.env.RBI_DEBUG === '1') { let shapeKeys = ''; try { shapeKeys = up.headers['content-type'].includes('json') ? Object.keys(JSON.parse(up.body.toString('utf8'))).join(',').slice(0, 80) : ''; } catch (e) { shapeKeys = 'non-json'; } log('call', key, up.status, up.body.length, shapeKeys); }
  if (!isDoc && !job.held && job.rules && getish) job.rules.add(key); // 这一页这一次转过的读接口：收页结束时记到页名下（见 recordPageCalls）。写的不记：按页放行本来就只认读的，记下来也只是噪声
  if (!isDoc && OFFERED && job.owner && /^(GET|HEAD)$/.test(method) && up.status === 200 && /json/i.test(String(up.headers['content-type'] || ''))) offered.json(job.owner, out); // 编号不用人写：转给他的答复里像编号的值，是这个站交给他的
  if (!isDoc && (AUTOLEARN || SELFHEAL) && !job.held && getish && up.status < 500) {
    const obs = autoLearn.observeApi({ page: pageKey, rule: key, status: up.status, contentType: up.headers['content-type'], size: out.length, bodyBuf: up.status === 200 ? out : null });
    if (obs.sensitive && !manifest.perPerson[pageKey]) {
      manifest.perPerson[pageKey] = { on: true, at: new Date().toISOString(), reason: 'sensitive-key' };
      saveManifest();
      log('autolearn: page marked per-person due to sensitive JSON key:', pageKey.slice(0, 80));
    }
    if (obs.drifted && SELFHEAL) {
      log('selfheal: JSON schema drift detected:', key.slice(0, 80), 'affected=' + (obs.affectedPages || []).length);
      if (roles && typeof roles.dropPage === 'function') for (const ap of obs.affectedPages || []) roles.dropPage(ap);
    }
    if (AUTOLEARN && job.autoLearnedRules && job.autoLearnedRules.has(key) && up.status < 400 && autoLearn.canLearnRule(manifest)) {
      bump(manifest.rules, key, { lastStatus: up.status, auto: true });
      if (pageKey) { if (!manifest.pages[pageKey]) manifest.pages[pageKey] = { n: 1, rules: {} }; if (!manifest.pages[pageKey].rules) manifest.pages[pageKey].rules = {}; manifest.pages[pageKey].rules[key] = { n: 1, auto: true }; }
      saveManifest();
    }
  }
  if (!isDoc && manifest.learn && !job.held && getish) { // 侦察：读的同时记进全局清单。写的不记——写操作始终不进自动放行表：侦察时照旧转（见上面“侦察：都放行”），学完以后它不在清单里，照旧不转
    bump(manifest.rules, key, { lastStatus: up.status });
    saveManifest();
  }
  if (!isDoc && job.record && /^(GET|HEAD)$/.test(method) && up.status === 200) { // 这一次转发过的接口和答复正文，留给抠样子用。只留在内存里，用完即丢，不写进清单
    const k = u.pathname + u.search;
    if (job.record.has(k)) { const r = job.record.get(k); if (r.more.length < 2 && r.body.length <= 262144 && !r.more.some((b) => b.equals(out))) r.more.push(r.body); r.body = out; } // 同一个地址又取了一次：按最后一次算，前面几次的也留着对照（页面上的字可能是照早的那一次画的）
    else if (job.record.size < 300) job.record.set(k, { url: k, body: out, more: [] });
  }
  if (!/^(GET|HEAD|OPTIONS)$/.test(method) && up.status < 400) { stats.writes++; job.wrote = true; cacheInvalidate(job.owner || ''); } // 写成功了：收下的页面不再作数；带写操作的那一次不重走
  const resHeaders = Object.assign({}, up.headers);
  delete resHeaders['set-cookie'];
  if (isDoc && up.status >= 300 && up.status < 400 && resHeaders.location) {
    try {
      const lu = new URL(String(resHeaders.location), u.href);
      if (lu.origin === ORIGIN.origin) resHeaders.location = lu.pathname + lu.search;
      else delete resHeaders.location;
    } catch (e) { delete resHeaders.location; }
  }
  return { status: up.status, headers: resHeaders, body: out };
}
// 收 DOM 的服务转来的那一份：正文按 base64 传
async function onData(req, res, body) {
  if (req.headers['x-collect-secret'] !== SECRET) return sendJson(res, 403, { deny: true });
  const r = await answerData(body && body.job, body && body.call);
  if (!r) return sendJson(res, 410, { deny: true });
  if (r.deny) return sendJson(res, r.status || 403, { deny: true, why: r.why });
  sendJson(res, 200, { status: r.status, headers: r.headers, body: r.body.toString('base64'), b64: true });
}

// ---------- 登录：替访客向源站换令牌 ----------
const rate = new Map();
function tooFast(name, key, limit, windowMs) {
  const now = Date.now();
  let r = rate.get(name + key);
  if (!r) { r = []; rate.set(name + key, r); }
  while (r.length && now - r[0] > windowMs) r.shift();
  if (r.length >= limit) return true;
  r.push(now);
  if (rate.size > 10000) rate.clear();
  return false;
}
async function onEnter(req, res, body) {
  if (tooFast('enter', String(req.socket.remoteAddress), 600, 60000)) return sendJson(res, 429, { ok: false, msg: '' }); // 只是防误洪；错几次被限流是源站的事，照源站的结果回
  const username = typeof body.username === 'string' ? body.username.slice(0, 256) : '';
  const password = typeof body.password === 'string' ? body.password.slice(0, 1024) : '';
  if (!username || !password) return sendJson(res, 200, { ok: false, status: 400, msg: '' });
  if (!SITE.loginRequest) { if (PROXY_LOGIN || SITE.proxyLogin) return onProxyLogin(req, res, body); stats.enterFail++; return sendJson(res, 200, { ok: false, status: 400, msg: '' }); } // 只给了回源地址：未开代理登录时登不了
  const r = SITE.loginRequest(username, password);
  stats.enter++;
  const up = await upstream(r.method, r.path, { headers: r.headers, body: r.body });
  if (!up) return sendJson(res, 502, { ok: false, msg: '' });
  let json = null;
  try { json = JSON.parse(up.body.toString('utf8')); } catch (e) { json = null; }
  const got = SITE.loginResult(up.status, json);
  if (got.token) {
    if (sessions.size >= MAX_SESSIONS) { let oldest = null; for (const s of sessions.values()) if (!oldest || s.at < oldest.at) oldest = s; if (oldest) sessions.delete(oldest.sid); }
    const sid = WORKER_PREFIX + newId(24);
    const created = { sid, token: got.token, fake: standin.standIn(got.token, got.user, { salt: String(got.user.username || '') }), claims: standin.claimsOf(got.token), user: got.user, owner: String(got.user.username || ''), at: Date.now(), skel: new Map() };
    sessions.set(sid, created);
    await persistSession(created);
    res.setHeader('set-cookie', 'rbi_sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
    return sendJson(res, 200, { ok: true, to: SITE.homePath, user: { display_name: got.user.display_name, role: got.user.role } }); // 令牌不出边缘
  }
  stats.enterFail++;
  sendJson(res, up.status === 429 ? 429 : 200, { ok: false, status: up.status, msg: String(got.msg || '').slice(0, 200) });
}



// 允许源站与显式白名单 SSO IdP（RBI_SSO_ORIGINS）之间的受控回源请求（专供多跳 SSO 代理登录使用，严防 SSRF）
function upstreamUrl(method, targetUrl, { headers = {}, body, timeoutMs = UPSTREAM_TIMEOUT_MS, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(targetUrl); } catch (e) { return resolve(null); }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || (u.origin !== ORIGIN.origin && !SSO_ORIGINS.has(u.origin) && !API_ORIGINS.has(u.origin))) return resolve(null);
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const data = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const h = Object.assign({}, headers);
    if (data) h['content-length'] = data.length;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), method, path: u.pathname + u.search, headers: h }, (res) => {
      const ct = String(res.headers['content-type'] || '');
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size > maxBytes) { res.destroy(); finish(null); } else chunks.push(c); });
      res.on('end', () => finish({
        status: res.statusCode,
        url: u.href,
        origin: u.origin,
        headers: { 'content-type': ct || 'application/octet-stream', ...(res.headers.location ? { location: String(res.headers.location) } : {}) },
        rawSetCookies: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'].slice() : (res.headers['set-cookie'] ? [String(res.headers['set-cookie'])] : []),
        body: Buffer.concat(chunks),
      }));
      res.on('error', () => finish(null));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('upstream timeout')));
    req.on('error', () => finish(null));
    if (data) req.write(data);
    req.end();
  });
}


// 解析 IdP 返回的 SAML / OIDC 自动提交 POST 表单（<form method="POST" action="..."><input type="hidden" name="..." value="..."></form>）
function decodeHtmlAttr(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'");
}
function parseAutoPostForm(html, baseUrl) {
  const txt = String(html || '');
  const fm = /<form\b([^>]*)>([\s\S]*?)<\/form>/i.exec(txt);
  if (!fm) return null;
  const attrs = fm[1] || '';
  const methodM = /\bmethod\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const method = String((methodM && (methodM[1] || methodM[2] || methodM[3])) || 'GET').toUpperCase();
  if (method !== 'POST') return null;
  const actionM = /\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const rawAction = decodeHtmlAttr((actionM && (actionM[1] || actionM[2] || actionM[3])) || '');
  if (!rawAction) return null;
  let actionUrl;
  try { actionUrl = new URL(rawAction, baseUrl).href; } catch (e) { return null; }
  const params = new URLSearchParams();
  let hasSsoField = false;
  const inputRe = /<input\b([^>]*)>/gi;
  let im;
  while ((im = inputRe.exec(fm[2])) !== null) {
    const ia = im[1] || '';
    const nm = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(ia);
    const name = decodeHtmlAttr((nm && (nm[1] || nm[2] || nm[3])) || '');
    if (!name) continue;
    const vm = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/i.exec(ia);
    const val = decodeHtmlAttr((vm && (vm[1] !== undefined ? vm[1] : vm[2] !== undefined ? vm[2] : vm[3])) || '');
    params.append(name, val);
    if (/saml|relaystate|id_token|code|wresult|assertion|ticket/i.test(name)) hasSsoField = true;
  }
  if (!hasSsoField) return null;
  return { actionUrl, body: params.toString() };
}

// ---------- 协议级代理登录（Cookie / 表单 / SSO 回调，不需要为每个站手写 site.js）----------
// 边缘代访客向源站提交登录请求，把源站返回的 Set-Cookie（和可选的 Bearer token）截留在边缘内存，
// 绝不把源站 Cookie 下发给访客浏览器，只发边缘自己的 HttpOnly rbi_sid。
async function onProxyLogin(req, res, body) {
  if (!PROXY_LOGIN && !SITE.proxyLogin) return sendJson(res, 404, { ok: false, msg: 'proxy login disabled' });
  if (tooFast('enter', String(req.socket.remoteAddress), 600, 60000)) return sendJson(res, 429, { ok: false, msg: '' });
  const b = body && typeof body === 'object' ? body : {};
  const loginPath = typeof b.path === 'string' && /^\/[^\\?#]*/.test(b.path) && !b.path.includes('://') ? b.path : SITE.loginPath;
  const method = /^(POST|GET)$/i.test(String(b.method || 'POST')) ? String(b.method || 'POST').toUpperCase() : 'POST';
  const ct = typeof b.contentType === 'string' && b.contentType ? b.contentType : (b.form ? 'application/x-www-form-urlencoded' : 'application/json');
  let payload;
  if (method === 'POST') {
    if (typeof b.body === 'string') payload = b.body;
    else if (b.form || /x-www-form-urlencoded/i.test(ct)) {
      const uf = String(b.userField || 'username'), pf = String(b.passField || 'password');
      const params = new URLSearchParams();
      if (b.fields && typeof b.fields === 'object') {
        for (const [k, v] of Object.entries(b.fields)) params.set(k, String(v));
      } else {
        params.set(uf, String(b.username || ''));
        params.set(pf, String(b.password || ''));
      }
      payload = params.toString();
    } else {
      const uf = String(b.userField || 'username'), pf = String(b.passField || 'password');
      payload = JSON.stringify(b.fields && typeof b.fields === 'object' ? b.fields : { [uf]: String(b.username || ''), [pf]: String(b.password || '') });
    }
  }
  stats.enter++;
  // 支持多跳 SSO 重定向链（App → 302 IdP → 302 App callback → 302 landing）：每跳按 origin 隔离 Cookie 罐，绝不跨源泄露 IdP Cookie，也不下发给访客
  const maxRedirects = b.followRedirects === false ? 0 : Math.min(6, Math.max(0, Number(b.maxRedirects !== undefined ? b.maxRedirects : 5) || 0));
  const jarsByOrigin = new Map();
  const jarOf = (org) => { let j = jarsByOrigin.get(org); if (!j) { j = new Map(); jarsByOrigin.set(org, j); } return j; };
  let curUrl = new URL(loginPath, ORIGIN.origin).href;
  let curMethod = method;
  let curBody = payload;
  let curCt = ct;
  let up = null;
  let hops = 0;
  let finalRedirectOnOrigin = null;
  for (let step = 0; step <= maxRedirects; step++) {
    const curOrigin = new URL(curUrl).origin;
    const reqHdrs = { accept: 'application/json, text/html, */*' };
    if (curBody !== undefined) reqHdrs['content-type'] = curCt;
    const ck = cookiejar.cookieHeader(jarOf(curOrigin));
    if (ck) reqHdrs.cookie = ck;
    up = await upstreamUrl(curMethod, curUrl, { headers: reqHdrs, body: curBody });
    if (!up) break;
    hops++;
    if (up.rawSetCookies && up.rawSetCookies.length) cookiejar.parseSetCookies(up.rawSetCookies, jarOf(curOrigin));
    const isRedir = up.status >= 300 && up.status < 400 && up.headers && up.headers.location;
    if (!isRedir) {
      // SAML / OIDC POST 表单自动提交跳（仅限 ORIGIN 与白名单 RBI_SSO_ORIGINS，严防 SSRF）
      if (up.status === 200 && step < maxRedirects && /html/i.test(String((up.headers && up.headers['content-type']) || ''))) {
        const pf = parseAutoPostForm(up.body.toString('utf8'), curUrl);
        if (pf) {
          let pUrl;
          try { pUrl = new URL(pf.actionUrl); } catch (e) { pUrl = null; }
          if (pUrl && (pUrl.origin === ORIGIN.origin || SSO_ORIGINS.has(pUrl.origin))) {
            curUrl = pUrl.href;
            curMethod = 'POST';
            curCt = 'application/x-www-form-urlencoded';
            curBody = pf.body;
            continue;
          }
        }
      }
      break;
    }
    let nextUrl;
    try { nextUrl = new URL(up.headers.location, curUrl); } catch (e) { break; }
    if (nextUrl.origin === ORIGIN.origin) finalRedirectOnOrigin = nextUrl.pathname + nextUrl.search;
    if (step === maxRedirects) break;
    if (nextUrl.origin !== ORIGIN.origin && !SSO_ORIGINS.has(nextUrl.origin)) break;
    if (curOrigin === ORIGIN.origin && nextUrl.origin === ORIGIN.origin && jarOf(ORIGIN.origin).size > 0 && !/callback|sso|auth|login/i.test(nextUrl.pathname)) break;
    if (up.status === 301 || up.status === 302 || up.status === 303) { curMethod = 'GET'; curBody = undefined; }
    curUrl = nextUrl.href;
  }
  if (!up) { stats.enterFail++; return sendJson(res, 502, { ok: false, msg: '' }); }
  const jar = jarOf(ORIGIN.origin);
  let json = null;
  try { json = JSON.parse(up.body.toString('utf8')); } catch (e) { json = null; }
  const token = (json && typeof (json.token || json.access_token) === 'string' && (json.token || json.access_token)) || '';
  if (up.status >= 200 && up.status < 400 && (jar.size > 0 || token)) {
    if (sessions.size >= MAX_SESSIONS) { let oldest = null; for (const s of sessions.values()) if (!oldest || s.at < oldest.at) oldest = s; if (oldest) sessions.delete(oldest.sid); }
    const sid = WORKER_PREFIX + newId(24);
    const uname = String((json && (json.username || (json.user && json.user.username))) || b.username || 'user');
    const role = String((json && (json.role || (json.user && json.user.role))) || b.role || 'user');
    const user = { username: uname, display_name: String((json && (json.display_name || (json.user && json.user.display_name))) || uname), role };
    const fake = token ? standin.standIn(token, user, { salt: uname }) : '';
    const claims = token ? standin.claimsOf(token) : null;
    const created = { sid, token: token || null, cookies: jar, fake, claims, user, owner: uname, at: Date.now(), skel: new Map() };
    sessions.set(sid, created);
    await persistSession(created);
    res.setHeader('set-cookie', 'rbi_sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000));
    let nextPath = SITE.homePath || '/';
    if (finalRedirectOnOrigin && /^\//.test(finalRedirectOnOrigin)) nextPath = finalRedirectOnOrigin;
    else if (up.headers && up.headers.location && /^\/[^/\\]/.test(up.headers.location)) nextPath = up.headers.location;
    return sendJson(res, 200, { ok: true, to: nextPath, authMode: jar.size > 0 ? 'cookie' : 'bearer', hops, cookiesCaptured: jar.size, user: { display_name: user.display_name, role: user.role } });
  }
  stats.enterFail++;
  return sendJson(res, up.status === 429 ? 429 : 200, { ok: false, status: up.status, msg: '' });
}

// ---------- 静态资源：样式、图片、字体、媒体。源站脚本文件永远不给（扩展名不在名单上；名单上还得是收过的页面、样式里引用到的）----------
const ASSET_EXT = new Set(['.css', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.avif', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.webm', '.ogg', '.wav']);
const assetCache = new Map();
let assetBytes = 0;
function sendBytes(res, status, headers, body, head) {
  res.writeHead(status, headers);
  res.end(head ? undefined : body);
}
async function asset(req, res, pathname) {
  stats.assets++;
  let p = pathname;
  if (p.startsWith('/m/o/')) { // 带源站编码的写法：指回本站源站的按 /m/<路径> 给；别的源站的资源不代理
    const own = cssImports.ownPath(p, ORIGIN.origin);
    if (own === null) return sendBytes(res, 404, {}, Buffer.alloc(0), req.method === 'HEAD');
    p = '/m' + own;
  }
  if (p.startsWith('/m/')) p = p.slice(2); // /m/<源站路径>：引擎把资源地址改写成的样子
  const ext = path.posix.extname(p).toLowerCase();
  if (!p.startsWith('/') || p.includes('..') || !ASSET_EXT.has(ext)) return sendBytes(res, 404, { 'content-type': 'text/plain' }, Buffer.from('not found'), req.method === 'HEAD');
  if (!manifest.assets['/m' + p]) { stats.assetDenied++; return sendBytes(res, 404, { 'content-type': 'text/plain' }, Buffer.from('not found'), req.method === 'HEAD'); } // 只给收过的页面、样式里引用到的（页面发下去之前就记下了，所以第一次要也在清单里）；源站脚本文件永远到不了这里
  const hit = assetCache.get(p);
  if (hit && Date.now() - hit.at < 300000) return sendBuffer(res, req, 200, hit.body, hit.headers, hit.text ? once(hit) : null); // 文字类的资源压着发，压好的跟着缓存走
  const up = await upstream('GET', p, { timeoutMs: 10000, maxBytes: 8 * 1024 * 1024 });
  const ct = up ? up.headers['content-type'] : '';
  if (!up || up.status !== 200 || !( /^(image\/|font\/|audio\/|video\/|text\/css|application\/(font-woff2?|x-font|vnd\.ms-fontobject)|model\/)/.test(ct))) return sendBytes(res, 404, { 'content-type': 'text/plain' }, Buffer.from('not found'), req.method === 'HEAD');
  // 资源直接当文档打开时也不许跑脚本（SVG 一类里面可以带脚本）
  const headers = { 'content-type': ct, 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'access-control-allow-origin': '*', vary: 'Accept-Encoding' }; // 长度由发的时候写
  if (up.body.length <= 1024 * 1024 && assetBytes + up.body.length <= 64 * 1024 * 1024) {
    for (const [k, v] of assetCache) { if (Date.now() - v.at >= 300000 || assetBytes + up.body.length > 64 * 1024 * 1024) { assetBytes -= v.body.length; assetCache.delete(k); } }
    assetCache.set(p, { at: Date.now(), headers, body: up.body, text: /^(?:text\/|image\/svg\+xml)/.test(ct), gz: null });
    assetBytes += up.body.length;
  }
  stats.assetBytes += up.body.length;
  return sendBuffer(res, req, 200, up.body, headers, /^(?:text\/|image\/svg\+xml)/.test(ct) ? packOf : null);
}

// ---------- 应答 ----------
// 大的回答（页面、脚本、样式这些文字类的）访客的浏览器收得下哪种压缩就压着发（见 encOf）。gz 是“压一次”的函数 gz(body, enc)：收下的页面跟着缓存走，之后的人直接给压好的那份
//   不是函数就当没有、原样发：传错了也不能让访客的请求回 500（v0.61.0 里先替他收着备用的那几份回答传了个对象，页面大到值得压缩时全回 500）
function sendBuffer(res, req, status, body, headers, gz) {
  const head = req.method === 'HEAD';
  const z = typeof gz === 'function' ? gz : null;
  const enc = z && body.length >= 2048 ? encOf(String(req.headers['accept-encoding'] || '')) : '';
  if (z && enc) {
    z(body, enc).then((out) => {
      if (res.headersSent) return;
      if (out && out.length < body.length) { res.writeHead(status, { ...headers, 'content-encoding': enc, vary: 'Accept-Encoding', 'content-length': out.length }); res.end(head ? undefined : out); return; }
      res.writeHead(status, { ...headers, 'content-length': body.length }); res.end(head ? undefined : body);
    }, () => { if (!res.headersSent) { res.writeHead(status, { ...headers, 'content-length': body.length }); res.end(head ? undefined : body); } });
    return;
  }
  res.writeHead(status, { ...headers, 'content-length': body.length });
  res.end(head ? undefined : body);
}
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
// 缓存着的那一份（见 cachedPage）：带着样式正文的那一份只拼了一回；他要的是不带样式的那一份，头一回要时现拼、跟着缓存留着（样式只走一趟，见 lib/cssonce.js）
function textFor(b, u, got) {
  const h = CSS_ONCE ? asked(b, u) : '';
  if (!h || !got || !got.r || cssHash(got.r) !== h) return { body: got.text, gz: once(got) };
  if (!got.plain) got.plain = { text: Buffer.from(JSON.stringify(wirePage(got.r, h))), gz: null };
  stats.cssOnce++;
  return { body: got.plain.text, gz: once(got.plain) };
}
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': body.length });
  res.end(body);
}
const sendEmpty = (res) => { res.writeHead(204); res.end(); }; // 没什么可给的（预取不了的那一页）
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:", "connect-src 'self'", "media-src 'self'", "object-src 'none'", "frame-src 'none'", "frame-ancestors 'self'", "base-uri 'self'", "form-action 'self'"].join('; ');
const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN' };
function sendHtml(res, req, doc, landed, gz) {
  return sendBuffer(res, req, 200, doc, { ...HTML_HEADERS, ...(landed ? { 'x-rbi-page': landed } : {}) }, gz || null);
}
// 整页打开取不到这一页时给访客的（RBI_RETRY_PAGE）：只有一句话和一个“重试”的链接，没有源站的任何东西，不带脚本。
// 状态码照原来的（502、503、504），加 retry-after。固定脚本要页的那条路（/rbi/page）不走这里，照旧回 JSON
function retryPage(res, req, status, back) {
  stats.retry++;
  const doc = Buffer.from('<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="rbi-mode" content="retry"><title>暂时打不开</title><style>body{font-family:system-ui,sans-serif;margin:48px auto;max-width:32em;padding:0 16px;color:#222}a{color:#036}</style></head><body><main><h1>暂时打不开这一页</h1><p>后台没有回应，请稍后重试。</p><p><a href="' + esc(back) + '">重试</a></p></main></body></html>\n', 'utf8');
  return sendBuffer(res, req, status, doc, { ...HTML_HEADERS, 'retry-after': '5' }, null);
}
// 压一次、留着用的函数（按压缩办法各压各的）。缺省压进 holder.gz；要分开放（同一份页面既是接口回答又是文档）就指明字段。压用了多久记在 stats.timing 的 pack 上
const onceOn = (holder, field) => { const f = (body, enc) => { const h = holder[field] || (holder[field] = {}); return h[enc] || (h[enc] = msOf('pack', () => pack[enc](body)).then((out) => { stats.timing.packBytes += out ? body.length : 0; return out; }, () => { h[enc] = null; return null; })); }; return f; }; // 没压出来就下次再试
const once = (holder) => onceOn(holder, 'gz');
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Fail(413, 'too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Fail(400, 'bad json')); } });
    req.on('error', reject);
  });
}
// 固定脚本：启动时读一次；文件改了（换版本）下一次请求就读新的，不用重启（重启会丢掉所有人的登录）。
// 文档里写的是按内容编号的地址（/rbi-<编号>.js，编号是内容的摘要）：这一份内容不会再变，浏览器第一次拿了就一直留着，
// 整页打开不用每次回来核对一遍（原来每次一个来回）。脚本一变编号就变，文档每次都是新出的（no-store），不会配着旧脚本。
// 不带编号的老地址 /rbi.js 照旧：带校验标记，浏览器带着标记来，没变就回 304
let script = { mtime: -1, text: fs.readFileSync(SCRIPT_FILE, 'utf8'), etag: '', ver: '', gz: null };
let scriptServed = ''; // 发出去过的编号。脚本文件在磁盘上换了（不重启）：编号一变，拼好的旧文档都作废
// （它们写的是旧编号，浏览器手里可能还留着旧脚本）
const scriptNow = () => {
  try {
    const mtime = fs.statSync(SCRIPT_FILE).mtimeMs;
    if (mtime !== script.mtime) script = { mtime, text: fs.readFileSync(SCRIPT_FILE, 'utf8'), etag: '', ver: '', gz: null };
  } catch (e) {}
  if (!script.etag) script.etag = '"' + crypto.createHash('sha256').update(script.text).digest('hex').slice(0, 32) + '"';
  if (!script.ver) script.ver = script.etag.slice(1, 13);
  if (scriptServed && scriptServed !== script.ver) { pageCache.clear(); pageCacheBytes = 0; loginCache = { at: 0, buf: null, gz: null, loading: null }; }
  scriptServed = script.ver;
  return script;
};
const scriptSrc = () => '/rbi-' + scriptNow().ver + '.js';

let testSeq = 0;
const server = http.createServer(async (req, res) => {
  let pageAsk = false, back = ''; // 这一次是不是访客整页打开一页（取不到时给不给“稍后重试”那一页看它）；back 是他打开的地址
  try {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (req.method === 'POST' && p === '/rbi/data') return await onData(req, res, await readJson(req, 4 * 1024 * 1024));
    if (p.startsWith('/rbi/admin/')) {
      const givenAdmin = String(req.headers['x-admin-secret'] || req.headers['x-collect-secret'] || '');
      if (!givenAdmin || givenAdmin !== ADMIN_SECRET) return sendJson(res, 403, { ok: false });
      if (p === '/rbi/admin/state' && req.method === 'GET') { const al = autoLearn.state(); return sendJson(res, 200, { learn: manifest.learn, haveManifest, manifest, stats, counters, sessions: sessions.size, testSessions: TEST_SESSIONS ? [...sessions.values()].filter((s) => s.test).length : 0, jobs: jobs.size, running, queued: queue.length, maxPar: MAX_PAR, cache: pageCache.size, cacheBytes: pageCacheBytes, pageTtlMs: PAGE_TTL_MS, calls: callLog.state(), shapes: roles ? roles.state() : null, observation: al.observation, heal: al.heal, redis: stateStore ? stateStore.stats() : { enabled: false }, collectors: collectorPool.stats(), uistate: uiState.stats() }); }
      if (p === '/rbi/admin/observe' && req.method === 'POST') {
        const b = await readJson(req, 16384);
        const method = String(b.method || 'GET').toUpperCase();
        const rawPath = String(b.path || '');
        const sp = /^\//.test(rawPath) ? shape(rawPath.split(/[?#]/)[0]) : '';
        const pageSp = typeof b.page === 'string' && /^\//.test(b.page) ? shape(b.page.split(/[?#]/)[0]) : sp;
        let shellChanged = false, obs = null;
        if (b.shellHash) shellChanged = autoLearn.noteShellChange(b.shellHash);
        if (sp && /^(GET|HEAD|OPTIONS)$/.test(method)) {
          obs = autoLearn.observeApi({ page: pageSp, rule: method + ' ' + sp, status: Number(b.status) || 200, contentType: b.contentType, size: Number(b.size) || 0, schemaHash: b.schemaHash });
          if (AUTOLEARN && !autoLearn.isDangerousPath(pageSp) && autoLearn.canLearnRule(manifest) && Number(b.status) >= 200 && Number(b.status) < 400) {
            bump(manifest.rules, method + ' ' + sp, { lastStatus: Number(b.status) || 200, auto: true });
            if (pageSp && !manifest.pages[pageSp] && autoLearn.canLearnPage(pageSp, manifest)) manifest.pages[pageSp] = { n: 1, rules: {} };
            saveManifest();
          }
        }
        if ((shellChanged || (obs && obs.drifted)) && SELFHEAL && roles && typeof roles.dropPage === 'function') {
          if (shellChanged) { roles.setShell(String(b.shellHash)); }
          else if (obs && obs.affectedPages) { for (const ap of obs.affectedPages) roles.dropPage(ap); }
        }
        return sendJson(res, 200, { ok: true, shellChanged, drifted: !!(obs && obs.drifted), ...autoLearn.state() });
      }
      if (p === '/rbi/admin/learn' && req.method === 'POST') {
        const b = await readJson(req, 4096);
        manifest.learn = b.on === true;
        if (!manifest.learn) manifest.learnedAt = new Date().toISOString();
        saveManifest();
        log(manifest.learn ? 'LEARNING MODE on' : 'learning mode off: only the manifest is offered');
        return sendJson(res, 200, { ok: true, learn: manifest.learn });
      }
      if (p === '/rbi/admin/shell-check' && req.method === 'POST') {
        if (!roles) return sendJson(res, 404, { ok: false });
        roles.setShell(await shellFingerprint()); // 源站外壳的资源文件名变了：所有角色的样子作废，配了模板账号的按角色重收
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/rbi/admin/share' && req.method === 'POST') {
        const b = await readJson(req, 4096);
        const sp = shape(String(b.page || ''));
        if (!/^\/[^/]/.test(sp) || sp.length > 200) return sendJson(res, 400, { ok: false });
        if (b.on === true) manifest.share[sp] = { on: true, at: new Date().toISOString() };
        else delete manifest.share[sp];
        pageCache.clear(); pageCacheBytes = 0;
        saveManifest();
        log('share ' + (b.on === true ? 'on ' : 'off ') + sp);
        return sendJson(res, 200, { ok: true, share: manifest.share });
      }
      if (p === '/rbi/admin/per-person' && req.method === 'POST') { // 这一页按人收：有样子也不用，也不再去收样子。取消以后照旧用样子
        const b = await readJson(req, 4096);
        const sp = shape(String(b.page || ''));
        if (!/^\/[^/]/.test(sp) || sp.length > 200) return sendJson(res, 400, { ok: false });
        if (b.on === true) manifest.perPerson[sp] = { on: true, at: new Date().toISOString() };
        else delete manifest.perPerson[sp];
        pageCache.clear(); pageCacheBytes = 0;
        saveManifest();
        log('per-person ' + (b.on === true ? 'on ' : 'off ') + sp);
        return sendJson(res, 200, { ok: true, perPerson: manifest.perPerson });
      }
      if (p === '/rbi/admin/forget' && req.method === 'POST') {
        const share = manifest.share, perPerson = manifest.perPerson;
        manifest = { learn: true, learnedAt: null, pages: {}, rules: {}, assets: {}, share, perPerson };
        loginCache = { at: 0, buf: null, gz: null, loading: null }; // 登录页引用的样式也在清单里：清单清了，缓存的登录页一起作废，下一回重新收
        if (roles) roles.dropAll('forget'); // 样子是照着清单收的，一起清
        if (CALLS_FILE) callLog.clear(); // 往常几个数据请求的记录也是照着清单收的：记到盘上时一起清（只在内存里的那一份留着不要紧：重新起一遍就没了）
        saveManifest();
        return sendJson(res, 200, { ok: true });
      }
      if (p === '/rbi/admin/test-sessions' && req.method === 'POST') {
        if (!TEST_SESSIONS) return sendJson(res, 404, { ok: false }); // 正式对外时没有这个入口
        const b = await readJson(req, 8192);
        if (b.drop === true) { let n = 0; for (const [k, s] of sessions) if (s.test) { sessions.delete(k); n++; } return sendJson(res, 200, { ok: true, dropped: n }); }
        const base = (typeof b.sid === 'string' ? sessions.get(b.sid) : null) || [...sessions.values()].find((s) => !s.test);
        const count = Math.min(500, Math.max(1, Number(b.count) || 1));
        if (!base || !base.token) return sendJson(res, 409, { ok: false, msg: 'no session to copy' });
        const out = [];
        for (let i = 0; i < count; i++) { const sid = WORKER_PREFIX + newId(24); sessions.set(sid, { sid, token: base.token, fake: standin.standIn(base.token, base.user, { salt: 'test-' + (testSeq + 1) }), claims: base.claims || standin.claimsOf(base.token), user: base.user, owner: 'test-' + (++testSeq), test: true, at: Date.now(), skel: new Map() }); out.push(sid); } // 各算各的账号（页面缓存互不相通），凭证是同一个的
        return sendJson(res, 200, { ok: true, sids: out });
      }
      if (p === '/rbi/admin/test-click' && req.method === 'POST') {
        // 排查用：拿一串操作去只读地重放一遍（换了数据的那种收法，见 collectRecorded；写请求一律不转）。只回结构：
        // 落在哪一页（形态）、落地页的骨架、取了哪些接口、几个写请求被拒、毫秒。骨架只有标签，没有文字
        if (!TEST_SESSIONS) return sendJson(res, 404, { ok: false }); // 正式对外时没有这个入口
        const b = await readJson(req, 256 * 1024);
        const s = typeof b.sid === 'string' ? sessions.get(b.sid) : null, base = safePath(String(b.base || '')), list = cleanActions(b.actions);
        if (!s || !s.token || !s.test || !base || !list.length) return sendJson(res, 400, { ok: false });
        if (!pageAllowed(s, base.split('?')[0])) return sendJson(res, 404, { ok: false, msg: 'not offered' });
        const t0 = Date.now();
        const got = await collectRecorded(s, base, list, b.real !== true, {}); // real：用真实数据重放（仍然只读）——真点一个按钮之前，先用它确认这个按钮不发写请求
        const apis = [];
        for (const c of got.record) { const k = 'GET ' + shape(new URL(c.url, 'http://x').pathname).slice(0, 80); if (!apis.includes(k) && apis.length < 40) apis.push(k); }
        return sendJson(res, 200, { ok: true, real: b.real === true, landed: shape(got.landed.split('?')[0]), hasQuery: got.landed.includes('?'), stays: shape(got.landed.split('?')[0]) === shape(base.split('?')[0]) && !got.landed.includes('?'), skel: shapeLib.skelOfHtml(got.page.html), weight: shapeLib.weight(got.page.html), apis, denied: got.denied || 0, ms: Date.now() - t0 });
      }
      return sendJson(res, 404, { ok: false });
    }
    // 以下都是访客的请求。改状态的请求只认本站发起的
    if (req.method === 'POST' && req.headers.origin && String(req.headers.origin) !== 'http://' + req.headers.host && String(req.headers.origin) !== 'https://' + req.headers.host) return sendJson(res, 403, { ok: false });
    if (req.method === 'POST' && p === '/rbi/enter') return await onEnter(req, res, await readJson(req, 8192));
    if (req.method === 'POST' && p === '/rbi/proxy-login') return await onProxyLogin(req, res, await readJson(req, 16384));
    if (req.method === 'POST' && p === '/rbi/upload') {
      const session = await loadSession(req);
      if (!session && !BARE) return sendJson(res, 401, { ok: false, msg: 'login required' });
      const b = await readJson(req, Math.ceil(MAX_UPLOAD_BYTES * 1.45) + 4096);
      const b64 = typeof b.b64 === 'string' ? b.b64 : '';
      const rawBytes = b64 ? Buffer.byteLength(b64, 'base64') : 0;
      if (!rawBytes || rawBytes > MAX_UPLOAD_BYTES) return sendJson(res, 413, { ok: false, msg: 'file too large or empty' });
      const now = Date.now();
      for (const [k, v] of pendingUploads) if (now - v.at > 60000) pendingUploads.delete(k);
      if (pendingUploads.size > 100) return sendJson(res, 503, { ok: false, msg: 'upload queue busy' });
      const uploadId = newId(16);
      const name = String(b.name || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'upload.bin';
      const mime = String(b.mime || 'application/octet-stream').slice(0, 120);
      pendingUploads.set(uploadId, { sid: session ? session.sid : 'anonymous', name, mime, b64, at: now });
      return sendJson(res, 200, { ok: true, uploadId, size: rawBytes });
    }
        if (req.method === 'GET' && p === '/rbi/stream') {
      const session = await loadSession(req);
      const tok = String(u.searchParams.get('follow') || '');
      const expectedSid = session ? session.sid : 'anonymous';
      const f = (session || BARE) && tok.length <= 64 ? follows.get(tok) : null;
      if (!f || f.sid !== expectedSid || f.used === true) return sendJson(res, 404, { ok: false, msg: 'no such follow' });
      f.used = true;
      follows.delete(tok);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      let closed = false;
      req.on('close', () => { closed = true; });
      const writeEv = (ev, obj) => {
        if (closed || res.writableEnded) return;
        try { res.write('event: ' + ev + '\ndata: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { closed = true; }
      };
      let lastPage = f.page;
      try {
        while (!closed) {
          const next = await followNext(f);
          if (closed) break;
          if (next.err) { writeEv('fail', { ok: false }); break; }
          if (next.frame) {
            lastPage = next.frame;
            if (session) noteSent(session, next.frame);
            writeEv('frame', forScript({}, u, next.frame, { early: true }));
            continue;
          }
          const got = next.got;
          const same = !!(got && got.r && lastPage && pagePrint(got.r.html) === pagePrint(lastPage.html) && String(got.r.css || '') === String(lastPage.css || ''));
          if (same) { stats.earlySame++; writeEv('done', { ok: true, same: true }); }
          else if (got && got.r) {
            if (session) noteSent(session, got.r);
            writeEv('done', forScript({}, u, got.r));
          } else {
            writeEv('done', { ok: true, same: true });
          }
          break;
        }
      } catch (e) { writeEv('fail', { ok: false }); }
      if (!res.writableEnded) res.end();
      return;
    }
    if (req.method === 'GET' && p === '/rbi/download') {
      const session = await loadSession(req);
      if (!session && !BARE) return sendJson(res, 401, { ok: false, msg: 'login required' });
      const rawTarget = String(u.searchParams.get('path') || '').trim();
      if (!rawTarget) return sendJson(res, 400, { ok: false, msg: 'missing path' });
      let tu;
      try { tu = rawTarget.startsWith('/') && !rawTarget.startsWith('//') ? new URL(rawTarget, ORIGIN.origin) : new URL(rawTarget); } catch (e) { return sendJson(res, 400, { ok: false, msg: 'bad path' }); }
      const isApi = tu.origin !== ORIGIN.origin && API_ORIGINS.has(tu.origin);
      if (tu.origin !== ORIGIN.origin && !isApi) return sendJson(res, 403, { ok: false, msg: 'other origin' });
      if (autoLearn.isDangerousPath(tu.pathname)) return sendJson(res, 403, { ok: false, msg: 'forbidden path' });
      const ruleKey = 'GET ' + shapeOf(session ? session.owner : '', tu.pathname);
      if (!manifest.learn && !AUTOLEARN && !manifest.rules[ruleKey]) return sendJson(res, 403, { ok: false, msg: 'not in the manifest' });
      const hdrs = { accept: '*/*' };
      if (session && session.token) hdrs.authorization = 'Bearer ' + session.token;
      else if (session && Array.isArray(session.tokenSwaps) && session.tokenSwaps.length) hdrs.authorization = 'Bearer ' + session.tokenSwaps[0][1];
      if (!isApi && session && session.cookies && session.cookies.size) hdrs.cookie = cookiejar.cookieHeader(session.cookies);
      const up = await upstreamUrl('GET', tu.href, { headers: hdrs, maxBytes: MAX_DOWNLOAD_BYTES });
      if (!up) return sendJson(res, 502, { ok: false, msg: 'origin did not answer' });
      if (up.status >= 400) return sendJson(res, up.status, { ok: false, msg: 'download failed' });
      const baseName = path.posix.basename(tu.pathname || 'download.bin').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'download.bin';
      const dlHeaders = {
        'content-type': String((up.headers && up.headers['content-type']) || 'application/octet-stream'),
        'content-disposition': 'attachment; filename="' + baseName + '"',
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'cache-control': 'no-store',
      };
      return sendBytes(res, 200, dlHeaders, up.body, false);
    }
        if (req.method === 'POST' && p === '/rbi/leave') { const s = await loadSession(req); const sid = s ? s.sid : sidFromReq(req); if (sid) { sessions.delete(sid); if (stateStore) await stateStore.deleteSession(sid); } res.setHeader('set-cookie', 'rbi_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); return sendJson(res, 200, { ok: true }); }
    const numbered = /^\/rbi-([0-9a-f]{12})\.js$/.exec(p); // 带编号的地址：编号对得上，这一份内容就不会再变，让浏览器一直留着
    if (p === '/rbi.js' || numbered) {
      const sc = scriptNow();
      const keep = !!numbered && numbered[1] === sc.ver;
      const jsHeaders = { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': keep ? 'public, max-age=31536000, immutable' : 'no-cache', 'etag': sc.etag, vary: 'Accept-Encoding', 'x-content-type-options': 'nosniff' };
      if (String(req.headers['if-none-match'] || '') === sc.etag) { res.writeHead(304, jsHeaders); return res.end(); }
      return sendBuffer(res, req, 200, Buffer.from(sc.text), jsHeaders, once(sc));
    }
    if ((req.method === 'POST' && (p === '/rbi/act' || p === '/rbi/page')) || (req.method === 'GET' && p === '/rbi/page')) {
      const b = req.method === 'POST' ? await readJson(req, 1024 * 1024) : { path: u.searchParams.get('path') || '/', back: u.searchParams.get('back') === '1' }; // GET 是固定脚本要一页（应用内换页）；back=1 是浏览器的前进、后退
      const session = await loadSession(req);
      if (tooFast('act', String((session || {}).sid || req.socket.remoteAddress), 240, 60000)) return sendJson(res, 429, { ok: false, msg: 'too many requests' });
      const want = p === '/rbi/page' ? String(b.path || '/') : String(b.base || SITE.loginPath); // 没登录的人只有登录页
      if (!session && !BARE && shape(want.split(/[?#]/)[0]) !== SITE.loginPath) return sendJson(res, 401, { ok: false, msg: 'login required' }); // 只给了回源地址时没登录的人也能要页、交操作（页内换页）：源站怎么对待不带凭证的人，他就得到什么
      const actions = p === '/rbi/act' ? cleanActions(b.actions) : [];
      if (p === '/rbi/act') {
        const curSid = session ? session.sid : 'anonymous';
        for (let i = actions.length - 1; i >= 0; i--) {
          if (actions[i].kind === 'upload') {
            const rec = pendingUploads.get(actions[i].uploadId);
            pendingUploads.delete(actions[i].uploadId);
            if (!rec || rec.sid !== curSid || Date.now() - rec.at > 60000) { actions.splice(i, 1); continue; }
            actions[i].name = rec.name; actions[i].mime = rec.mime; actions[i].b64 = rec.b64; delete actions[i].uploadId;
          }
        }
      }
      if (p === '/rbi/act' && session && !pageAllowed(session, want.split(/[?#]/)[0])) return sendJson(res, 404, { ok: false, msg: 'not offered' });
      if (p === '/rbi/page' && typeof b.follow === 'string') { // 停稳的那一张（先发一帧的后半截，见 /rbi/act）：拿着票来要
        const f = session ? follows.get(b.follow.length <= 64 ? b.follow : '') : null;
        if (!f || f.sid !== session.sid || (f.used === true && !(DELTA && b.full === true && f.fullGiven !== true))) return sendJson(res, 404, { ok: false, msg: 'no such follow' }); // 不是他的票、用过一回的、过期了的。例外只有一个：只发变了的那几处那一回之后固定脚本放不上去、要整份（见 deltaOf）
        if (f.used === true) { f.fullGiven = true; follows.delete(b.follow); } else { f.used = true; if (!DELTA) follows.delete(b.follow); } // 一张票只用一回：给了变了的那几处的那一回，留着再给一回整份（到时间照旧作废）
        if (b.full !== true) { // 整份的那一回（见下面 fullCopy）要的是停稳的那一张：中间的帧不插
          const next = await followNext(f); // 接着发（RBI_MORE_FRAMES）开着时中间的帧先给（见 followNext）；没开时就是等到停稳的那一张。收不成的错照 /rbi/act 一样回
          if (next.err) throw next.err;
          if (next.frame) { // 中间的一帧：照头一张的样子给——标着 early、带着新票，后面还有（停稳的那一张，或者再往后的一帧）
            const frame = next.frame, token = newId(12);
            followNote(session, token, f.asking, frame, f.job, f.handed);
            stats.earlyMore = (stats.earlyMore || 0) + 1;
            noteSent(session, frame);
            const d = deltaOf(session, frame, b); // 只发变了的那一块（RBI_DELTA）：拿他手上这一帧当底比
            return sendBuffer(res, req, 200, d ? Buffer.from(deltaJson(frame, d, { early: true, follow: token })) : pageBuf(b, u, frame, { early: true, follow: token }), JSON_HEADERS, once({}));
          }
        }
        const got = await f.asking; // 这一会儿多半还在收：等到它收完（收不成的错照 /rbi/act 一样回）
        // 停稳的和先发的一模一样：不用再换，说一声就是。按正文指纹的规矩比（见 pagePrint）：边缘编的元素编号、时间那一格里的字不算——时钟走了一秒不算变
        const same = !!(got && got.r && pagePrint(got.r.html) === pagePrint(f.page.html) && String(got.r.css || '') === String(f.page.css || ''));
        if (b.full === true) { // 固定脚本放不上去只发了的那几处、拿票来要整份（见 public/rbi.js 的 fullCopy）：给整份。停稳的和先发的一模一样：就是把先发的那一张整份再给一回，不能只说一声 same
          if (same) { noteSent(session, f.page); return sendBuffer(res, req, 200, pageBuf(b, u, f.page), JSON_HEADERS, packOf); }
          if (got && got.r) { noteSent(session, got.r); const t = textFor(b, u, got); return sendBuffer(res, req, 200, t.body, JSON_HEADERS, t.gz); }
        } else if (same) { stats.earlySame++; return sendJson(res, 200, { ok: true, same: true }); }
        if (got && got.r) { const d = deltaOf(session, got.r, b); noteSent(session, got.r); if (d) return sendBuffer(res, req, 200, Buffer.from(deltaJson(got.r, d)), JSON_HEADERS, packOf); } // 只发变了的那一块（RBI_DELTA）：停稳的那一张拿先发的那一张当底比，只发变了的那几处
        const full = textFor(b, u, got); return sendBuffer(res, req, 200, full.body, JSON_HEADERS, full.gz);
      }
      if (p === '/rbi/page' && b.prepare === true) { // 落页备真页（RBI_PREPARE_PAGE，见 preparePage）。缺省关着：404，什么也不做
        if (!PREPARE_PAGE) return sendJson(res, 404, { ok: false });
        if (!session) return BARE ? sendEmpty(res) : sendJson(res, 401, { ok: false });
        const code = await preparePage(session, want);
        return code === 204 ? sendEmpty(res) : sendJson(res, code, { ok: false });
      }
      if (p === '/rbi/page' && b.warm === true) { // 预取（见 warmPage）。缺省关着：回空的，什么也不做
        if (!PREFETCH) return sendEmpty(res);
        if (FOREGROUND_FIRST) await foregroundQuiet(); // 有人正等着他那一页收完：等他收完再替他先收别的页（见 foregroundQuiet）。等完了短缓存重新看（这一会儿里也许已经填好了）
        const tWarm = Date.now();
        const w = session ? await warmPage(session, want, PREFETCH_EAGER && b.eager === true, b.renew === true) : null;
        if (process.env.RBI_DEBUG === '1') log('warm', shape(want.split('?')[0]).slice(0, 80), 'ms=' + (Date.now() - tWarm), 'eager=' + (b.eager === true ? 1 : 0), 'got=' + (!w ? 'none' : w.got.r.filled ? 'filled' : 'real'), 'fresh=' + (w ? (w.fresh ? 1 : 0) : '-'), 'running=' + running, 'queued=' + queue.length, 'warming=' + speculating.size); // 预取一次用了多久、给了什么（排查用：只有路径形态和数）
        if (!w) { stats.warmSkip++; return sendEmpty(res); }
        noteDoc(session, want, w.got.r);
        noteSent(session, w.got.r, true); // 只发变了的那一块（RBI_DELTA）：预取来的这一份他换上去之后，页内操作拿它当底。预取来的：RBI_SPARE_DOCS_ASIDE 开着时另记一摊
        return sendBuffer(res, req, 200, pageBuf(b, u, w.got.r, { ttl: w.ttl, skel: w.got.r.skel, real: w.real ? true : undefined, h: w.real ? hashOf(w.got.r.html) : undefined }), JSON_HEADERS, packOf); // 压着发（访客收得下压缩的话）：这一份带着整份正文，是所有答复里最大的一份（样式正文只走一趟开着时，他手上已有这一份样式就不带）
      }
      if (PREFETCH && p === '/rbi/page' && b.refresh === true && session) { const own = 'u:' + session.owner + '|' + want.split('#')[0]; for (const k of [...pageCache.keys()]) if (k === own || k.startsWith(own + '\u0000')) cacheDrop(k); } // 要一份重新取的：他自己短缓存里这一页的那几份丢掉，这一回重新向源站取（“人人相同”的那几份、他别的页备着的不动）
      const early = PREFETCH_CAPTURE && p === '/rbi/page' && session && !actions.length && b.refresh !== true && b.back !== true ? warmedReal(session, want) : null; // 他要的这一页正好是先替他收着备用的那一份（见 warmedReal）
      // 他手上是边缘填好的页面时，点之前先对骨架：记下的骨架随请求交给收页任务。
      // 这一页他是从预取来的那一页换上来的，边缘这边没记：他带回来的骨架（skel，只有标签）算
      let rawSkel = typeof b.skel === 'string' ? b.skel : '';
      if (!rawSkel && typeof b.skelB64 === 'string' && /^[A-Za-z0-9_-]{1,360000}$/.test(b.skelB64)) {
        try { rawSkel = Buffer.from(b.skelB64, 'base64url').toString('utf8'); } catch (e) { rawSkel = ''; }
      }
      const his = (PREFETCH || GO) && p === '/rbi/act' && rawSkel.length > 0 && rawSkel.length <= 256 * 1024 ? rawSkel : null; // GO：客户端把任何页的骨架都带回来，按人收的页也能对骨架
      const pre = p === '/rbi/act' && session ? (his || (session.skel ? session.skel.get(want) || null : null)) : null;
      scriptNow(); // 给他的是拼好的文档：脚本文件换了的话，先作废拼好的旧文档
      if (b.back === true) { const left = leftPage(session, want); if (left) return sendBuffer(res, req, 200, left.text, JSON_HEADERS, once(left.holder)); } // 浏览器的前进、后退回到他留着的那一页：上一次那一份原样再给他，不找引擎
      const tReq = Date.now();
      if (session && p === '/rbi/act' && session.preparing && session.preparing.full === want.split('#')[0]) await session.preparing.promise.catch(() => {}); // 正替他备着一页：等它收完，这一下接着用留着的那一页（见 preparePage）
      // 动作预取（RBI_ACT_PREFETCH）：固定脚本在鼠标停/聚焦时先把这一下交来（warm）。就在他留着的那一页上做——做过的记着，
      //   真点下来时同一串操作的前缀已经做过，不再回放；这一回只回“做完了”的小答复（不带正文），也不记 noteSent。
      //   写操作照旧；预取带值的操作（输入）不做；同一会话同时只预跑一回，真点下来时先等它跑完。
      if (p === '/rbi/act' && b.warm === true) {
        if (!ACT_PREFETCH || !session || !actions.length || actions.some((a) => a && a.value !== undefined) || session.warmAct) return sendEmpty(res);
        if (writesAllowed()) { stats.actWarmSkip = (stats.actWarmSkip || 0) + 1; return sendEmpty(res); } // 清单里有写接口（或者开着侦察、什么都转）：不预跑。预跑的是点击，点下去页面做不做写操作边缘事先不知道——鼠标停上去就可能真的写下去。真点了照旧回放
        const tWarm = Date.now();
        session.warmAct = (async () => {
          try {
            const g = await pageFor(session, want, actions, pre);
            stats.actWarm = (stats.actWarm || 0) + 1;
            if (process.env.RBI_DEBUG === '1') log('act-warm', shape(want.split('?')[0]).slice(0, 80), 'ms=' + (Date.now() - tWarm), 'actions=' + actions.length);
            return g;
          } catch (e) { stats.actWarmSkip = (stats.actWarmSkip || 0) + 1; return null; }
          finally { session.warmAct = null; }
        })();
        const g = await session.warmAct;
        if (!g || !g.r) return sendEmpty(res);
        if (g.r.filled && g.r.path && g.r.path !== want) noteDoc(session, g.r.path, g.r); else noteDoc(session, want, g.r); // 预跑完的那一页骨架记上：真点下来时对得上（他还没点、去了别处就对不上，照旧给真实页面）
        return sendJson(res, 200, { ok: true, warm: true, path: shape(String(g.r.path || want).split('?')[0]), filled: g.r.filled === true });
      }
      if (session && p === '/rbi/act' && session.warmAct) await session.warmAct.catch(() => {}); // 真点下来时先等预跑那一回完：接着用同一页，做过的不再做
      const openEarly = EARLY_OPEN && p === '/rbi/page' && session && !actions.length && !early && b.warm !== true && b.refresh !== true && b.prepare !== true && b.back !== true && typeof b.follow !== 'string'; // 打开一页也先发一帧（RBI_EARLY_OPEN）：他自己要一页、这一页要现收的那一回（预取来的、刷新、预取都不算）
      const first = (EARLY_FRAME && p === '/rbi/act' && (session || BARE) && actions.length) || openEarly ? { take: null } : null; // 先发一帧的那一位（RBI_EARLY_FRAME / RBI_EARLY_OPEN，见 collectPage）：页内带着操作的、打开一页的
      if (TYPE_STREAM && session && session.live && session.live.done !== true && session.live.earlyGiven === true) { const live = session.live; live.handOver(); await live.settled; if (KEEP_REAL && live.booked) await live.booked; } // 输字不等（RBI_TYPE_STREAM）：上一回先发的那一帧已经换上了、那一页还在等它静止——不等了，放开留给他，这一回接着用。接着用他留着的真页（RBI_KEEP_REAL）开着时再等上一回把他留着的那一页记好：那一回收完和记好差一刻，不等的话这一回读到的还是上一回之前的
      // Zero-Chromium Pure-UI State-Transition Fast Path (v0.98.0): <1ms in Edge, 0 Collector slots!
      const beforeUiDoc = (UISTATE_ON && p === '/rbi/act' && session && actions.length > 0) ? ((typeof b.doc === 'string' && docOf(session, b.doc)) || (keptPage(session) && keptPage(session).page)) : null;
      const beforeUiHtml = (beforeUiDoc && typeof beforeUiDoc.html === 'string' && String(beforeUiDoc.path || want).split('#')[0] === want.split('#')[0]) ? beforeUiDoc.html : null;
      const uiPrevActs = Array.isArray(beforeUiDoc && beforeUiDoc._actList) ? beforeUiDoc._actList : [];
      const uiCarry = beforeUiHtml ? carries(uiPrevActs, actions) : null;
      const uiSingleAct = (uiCarry && uiCarry.todo.length === 1 && uiCarry.todo[0].kind === 'click') ? uiCarry.todo : null;
      if (UISTATE_ON && p === '/rbi/act' && session && beforeUiHtml && uiSingleAct && !b.again) {
        const uiHit = uiState.tryApply({ role: String((session.user && session.user.role) || ''), pageShape: shape(want.split(/[?#]/)[0]), actions: uiSingleAct, currentHtml: beforeUiHtml });
        if (uiHit) {
          stats.uiStateHits++;
          const nextPage = Object.assign({}, beforeUiDoc, { id: TRACK_DOCS ? newId(10) : undefined, html: uiHit.html, path: beforeUiDoc.path || want, uistate: true });
          Object.defineProperty(nextPage, '_actList', { value: cloneList(actions), enumerable: false });
          const kp = keptPage(session);
          if (kp && kp.path === want.split('#')[0]) kp.page = nextPage;
          const dUi = deltaOf(session, nextPage, b);
          noteDoc(session, want, nextPage);
          noteSent(session, nextPage);
          return sendBuffer(res, req, 200, dUi ? Buffer.from(deltaJson(nextPage, dUi)) : pageBuf(b, u, nextPage), JSON_HEADERS, once({}));
        }
      }
      const real = KEEP_REAL && b.warm !== true && heldReal(session, b, want); // 他手上那一份是边缘发给他的真页、这一串都是在这一页上做的（接着用他留着的真页，RBI_KEEP_REAL；见 heldReal）
      const asking = pageFor(session, want, actions, pre, first, real, b.again === true);
      if (UISTATE_ON && p === '/rbi/act' && session) {
        asking.then((resGot) => {
          const rObj = resGot && resGot.r;
          if (!rObj || typeof rObj.html !== 'string' || rObj.drop || rObj.again) return;
          if (String(rObj.path || want).split('#')[0] === want.split('#')[0]) {
            Object.defineProperty(rObj, '_actList', { value: cloneList(actions), enumerable: false, configurable: true });
          }
          if (beforeUiHtml && uiSingleAct) {
            uiState.observe({ role: String((session.user && session.user.role) || ''), pageShape: shape(want.split(/[?#]/)[0]), actions: uiSingleAct, calls: Number(rObj._calls) || 0, wrote: rObj.wrote === true, landed: rObj.path || want, beforePath: want, beforeHtml: beforeUiHtml, afterHtml: rObj.html });
          }
        }).catch(() => {});
      }
      asking.catch(() => {}); // 先发一帧给出去了、停稳的那一张没人来要：它收完、收不成，都不落成没人接的错
      let got = early ? { got: early.got } : first ? await raceFirst(asking, first) : { got: await asking };
      if (got.first) { // 操作之后头一张变了的样子先到：就是它先给他；停稳的那一张记下，他拿着票来要（见 followNote）
        const page = await got.first.catch(() => null); // 净化好了的那一张（净化不了的不要：照旧等停稳的）
        if (page) {
          let earlyHeaders = JSON_HEADERS;
          let effSession = session;
          if (!effSession && BARE && USER_WRITES && ((page._anonJar && page._anonJar.size > 0) || (page._capturedStorage && Object.keys(page._capturedStorage).length > 0))) {
            const sid = WORKER_PREFIX + newId(24);
            const user = { username: 'user', display_name: 'user', role: 'user' };
            const stInfo = page._capturedStorage ? buildZeroConfStorage(page._capturedStorage) : { fakeStorage: null, tokenSwaps: [] };
            effSession = { sid, token: '', cookies: page._anonJar || new Map(), fakeStorage: stInfo.fakeStorage, tokenSwaps: stInfo.tokenSwaps, fake: newId(18), user, owner: 'u:' + sid.slice(0, 12), at: Date.now(), skel: new Map() };
            sessions.set(sid, effSession);
            await persistSession(effSession);
            earlyHeaders = Object.assign({}, JSON_HEADERS, { 'set-cookie': 'rbi_sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) });
            log('zeroconf: promoted anonymous login on early frame to edge session, cookies=' + (page._anonJar ? page._anonJar.size : 0) + ' storageSwaps=' + stInfo.tokenSwaps.length);
          }
          const token = newId(12);
          followNote(effSession, token, asking, page, first.job, 0);
          stats.early++;
          if (process.env.RBI_DEBUG === '1') log('early', shape(want.split('?')[0]).slice(0, 80), 'ms=' + (Date.now() - tReq), 'actions=' + actions.length, 'running=' + running); // 先发的那一帧给了多快（排查用：只有路径形态和数）
          if (p === '/rbi/act' && String(page.path || want).split('#')[0] === want.split('#')[0]) {
            Object.defineProperty(page, '_actList', { value: cloneList(actions), enumerable: false, configurable: true });
          }
          if (effSession) noteSent(effSession, page);
          const d = effSession ? deltaOf(effSession, page, b) : null; // 只发变了的那一块（RBI_DELTA）：先发的那一帧拿访客点之前手上那一份当底比
          return sendBuffer(res, req, 200, d ? Buffer.from(deltaJson(page, d, { early: true, follow: token })) : pageBuf(b, u, page, { early: true, follow: token }), earlyHeaders, once({}));
        }
        got = { got: await asking };
      }
      got = got.got;
      if (process.env.RBI_DEBUG === '1') log('req', p === '/rbi/act' ? 'act' : 'page', shape(want.split('?')[0]).slice(0, 80), 'ms=' + (Date.now() - tReq), 'filled=' + (got && got.r && got.r.filled ? 1 : 0), 'actions=' + actions.length, 'running=' + running, 'queued=' + queue.length, 'warming=' + speculating.size); // 固定脚本要一页、交操作用了多久（排查用：只有路径形态和数）
      if (p === '/rbi/page' && !actions.length && PREFETCH_CAPTURE && (got.spec || (b.refresh === true && b.real === true))) return sendBuffer(res, req, 200, pageBuf(b, u, got.r, Object.assign(got.spec && !got.r.filled ? { real: true, h: hashOf(got.r.html) } : {}, b.refresh === true && b.real === true ? { h: hashOf(got.r.html) } : {})), JSON_HEADERS, once({})); // 他要的这一页是先替他收着备用的那一次收的：多带一样 real 和正文指纹——他换上去之后悄悄再要一份，那一份才留页。那一份（带着 real 来要的）多带正文指纹
      if (session && got && got.r) {
        if (p === '/rbi/act' && got.r.filled && got.r.path && got.r.path !== want) { if (session.skel) session.skel.delete(want); noteDoc(session, got.r.path, got.r); } // 只是去另一页的操作：他现在看的是落地那一页（填好的），骨架记在它名下；出发那一页的记号作废（他已经不在那一页上了）
        else noteDoc(session, want, got.r);
      }
      if (p === '/rbi/act' && session && got && got.r) { // 只发变了的那一块（RBI_DELTA）：操作回来时拿访客手上那一份当底比，只发变了的那几处
        const d = deltaOf(session, got.r, b);
        noteSent(session, got.r);
        if (d) return sendBuffer(res, req, 200, Buffer.from(deltaJson(got.r, d)), JSON_HEADERS, packOf);
      } else if (session && got && got.r) noteSent(session, got.r);
      let actHeaders = JSON_HEADERS;
      if (!session && BARE && USER_WRITES && got && got.r && ((got.r._anonJar && got.r._anonJar.size > 0) || (got.r._capturedStorage && Object.keys(got.r._capturedStorage).length > 0))) {
        const sid = WORKER_PREFIX + newId(24);
        const user = { username: 'user', display_name: 'user', role: 'user' };
        const stInfo = got.r._capturedStorage ? buildZeroConfStorage(got.r._capturedStorage) : { fakeStorage: null, tokenSwaps: [] };
        const promoted = { sid, token: '', cookies: got.r._anonJar || new Map(), fakeStorage: stInfo.fakeStorage, tokenSwaps: stInfo.tokenSwaps, fake: newId(18), user, owner: 'u:' + sid.slice(0, 12), at: Date.now(), skel: new Map() };
        sessions.set(sid, promoted);
        await persistSession(promoted);
        actHeaders = Object.assign({}, JSON_HEADERS, { 'set-cookie': 'rbi_sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) });
        log('zeroconf: promoted anonymous login to edge session, cookies=' + (got.r._anonJar ? got.r._anonJar.size : 0) + ' storageSwaps=' + stInfo.tokenSwaps.length);
      }
      const full = textFor(b, u, got); return sendBuffer(res, req, 200, full.body, actHeaders, full.gz);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false });
    if (p === '/favicon.ico') { res.writeHead(204, { 'cache-control': 'public, max-age=604800' }); return res.end(); } // 没有图标：让浏览器记着一个星期，别每次整页打开都来问
    if (p.startsWith('/m/') || ASSET_EXT.has(path.posix.extname(p).toLowerCase())) return await asset(req, res, p);
    if (/\.[A-Za-z0-9]{1,8}$/.test(p.split('/').pop())) return sendBytes(res, 404, { 'content-type': 'text/plain' }, Buffer.from('not found'), req.method === 'HEAD'); // 像静态文件的地址：不给（源站的脚本文件在这里）
    if (req.method === 'GET' && p === '/metrics') {
      const auth = String(req.headers.authorization || '');
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const given = String(req.headers['x-admin-secret'] || bearer || (ADMIN_SECRET_IS_SHARED ? (req.headers['x-collect-secret'] || '') : ''));
      if (!METRICS_PUBLIC && (!given || given !== ADMIN_SECRET)) return sendJson(res, 403, { ok: false });
      const snap = { site: 'default', sessions: sessions.size, running, queued: queue.length, maxPar: MAX_PAR, stats, shapes: roles ? roles.state() : null, redis: stateStore ? stateStore.stats() : { enabled: false }, collectors: collectorPool.stats(), uistate: uiState.stats() };
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(renderPrometheusMetrics([snap]));
    }
    if (p === '/healthz') return sendJson(res, 200, { ok: true, pages: stats.renders, sessions: sessions.size });
    if (p.startsWith('/rbi/')) return sendJson(res, 404, { ok: false }); // /rbi/ 下只有上面这些入口，其余的从不当成页面
    // 打开一个页面
    pageAsk = true; back = p + u.search;
    const session = await loadSession(req);
    if (!session && BARE) { // 只给了回源地址：没登录的人要哪一页都给（源站怎么对待不带凭证的人，他就得到什么）。先问一次源站（见 anonRedirect）；登录页谁都一样
      const to = await anonRedirect(p + u.search);
      if (to) { res.writeHead(302, { location: to, 'cache-control': 'no-store' }); return res.end(); }
      if (shape(p) === SITE.loginPath) { const lc = await loginDocument(); return sendBuffer(res, req, 200, lc.buf, { ...HTML_HEADERS, 'x-rbi-page': SITE.loginPath }, once(lc)); }
      const got = await pageFor(null, p + u.search, []);
      if (got && got.r && !got.doc) got.doc = Buffer.from(documentFor(got.r, 'page', got.r.held, undefined, undefined, undefined, p + u.search), 'utf8');
      return sendHtml(res, req, got.doc, shape(String(got.r.path || p).split('?')[0]), onceOn(got, 'docGz'));
    }
    if (p === '/') { res.writeHead(302, { location: session ? SITE.homePath : SITE.loginPath, 'cache-control': 'no-store' }); return res.end(); }
    if (!session && shape(p) !== SITE.loginPath) { res.writeHead(302, { location: SITE.loginPath, 'cache-control': 'no-store' }); return res.end(); }
    if (!session) { const lc = await loginDocument(); return sendBuffer(res, req, 200, lc.buf, { ...HTML_HEADERS, 'x-rbi-page': SITE.loginPath }, once(lc)); } // 登录页谁都一样：收一次，之后的人都给这一份
    // 刷新（浏览器自己带着 max-age=0 / no-cache 来要）：不给他先收着备用的那一份，照常重新收——他要的就是现在的
    const early = /no-cache|max-age=0/i.test(String(req.headers['cache-control'] || '')) ? null : warmedReal(session, p + u.search); // 这一页正好是先替他收着备用的那一份（见 warmedReal）：就是它，不重新收
    const tDoc = Date.now();
    const first = EARLY_OPEN && !early ? { take: null } : null; // 打开一页也先发一帧（RBI_EARLY_OPEN）：整页打开、这一页要现收的那一回
    const asking = first ? pageFor(session, p + u.search, [], null, first) : null;
    if (asking) asking.catch(() => {}); // 先发的那一张给出去了、停稳的那一张没人来要：它收完、收不成，都不落成没人接的错
    let got = early ? { got: early.got } : first ? await raceFirst(asking, first) : { got: await pageFor(session, p + u.search, []) };
    if (got.first) { // 打开之后头一张变了的样子先到：文档就是它（多一行 rbi-early 带着票），停稳的那一张收在 asking 里，固定脚本拿着票来要（见 followNote）
      const page = await got.first.catch(() => null);
      if (page) {
        const token = newId(12);
        followNote(session, token, asking, page, first.job, 0);
        stats.early++;
        noteDoc(session, p + u.search, page);
        if (process.env.RBI_DEBUG === '1') log('early', shape(p).slice(0, 80), 'ms=' + (Date.now() - tDoc), 'actions=0', 'doc=1', 'running=' + running); // 先发的那一帧给了多快（排查用：只有路径形态和数）
        if (session) noteSent(session, page);
        const doc = Buffer.from(documentFor(page, 'page', page.held, null, token, session && page.id, p + u.search), 'utf8');
        return sendHtml(res, req, doc, shape(String(page.path || p).split('?')[0]), onceOn({}, 'docGz'));
      }
      got = { got: await asking };
    }
    got = got.got;
    if (process.env.RBI_DEBUG === '1') log('doc', shape(p), 'ms=' + (Date.now() - tDoc), 'filled=' + (got && got.r && got.r.filled ? 1 : 0), 'early=' + (early ? 1 : 0), 'running=' + running, 'queued=' + queue.length, 'warming=' + speculating.size); // 整页打开取这一页用了多久（排查用：只有路径形态和数）
    if (got && got.r) { noteDoc(session, p + u.search, got.r); noteGiven(session, got.r); }
    if (early) { // 文档里多一行 rbi-real：固定脚本隔一小会儿自己再要一份，那一份才留页
      if (!got.docReal) got.docReal = Buffer.from(documentFor(got.r, 'page', got.r.held, hashOf(got.r.html), null, docNumberOf(session, got.r), p + u.search), 'utf8');
      return sendHtml(res, req, got.docReal, shape(String(got.r.path || p).split('?')[0]), onceOn(got, 'docRealGz'));
    }
    if (!got.doc) got.doc = Buffer.from(documentFor(got.r, 'page', got.r.held, null, null, docNumberOf(session, got.r), p + u.search), 'utf8'); // 文档跟着缓存的那一份走：只拼一次、只压一次。编号是正文原样的指纹（同一份内容谁都一样，见 docNumberOf）
    return sendHtml(res, req, got.doc, shape(String(got.r.path || p).split('?')[0]), onceOn(got, 'docGz'));
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    if (status >= 500) log('request failed:', String(e && e.message || e).slice(0, 160));
    if (!res.headersSent && pageAsk && RETRY_PAGE && status >= 500) return retryPage(res, req, status, back); // 整页打开取不到：一页“稍后重试”（缺省关着，关着时照旧是下面那段 JSON）
    if (!res.headersSent) sendJson(res, status, { ok: false, msg: status >= 500 ? 'service unavailable' : String(e && e.message || 'failed').slice(0, 80) });
    else try { res.destroy(); } catch (e2) {}
  }
});
server.keepAliveTimeout = 120000;
server.headersTimeout = 130000;
server.requestTimeout = 120000;
server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (e) {} });
server.listen({ port: Number(process.env.RBI_PORT || 18135), host: process.env.RBI_BIND || '0.0.0.0', backlog: 4096 }, () => {
  log('edge listening on', server.address().port, '| engine', ENGINE_MODE === 'local' ? 'in this process' : 'via the collector service ' + COLLECT_URL, '|', manifest.learn ? 'LEARNING MODE: every page is offered and same-origin data calls are forwarded until /rbi/admin/learn turns it off' : 'offering the manifest only', '| max pages at once', MAX_PAR);
});
process.on('unhandledRejection', (e) => { log('unhandled rejection:', String(e && e.message || e).slice(0, 160)); });
// 核源站外壳（文件名里带内容哈希，见 shellFingerprint）：样子对得上才用留下的；往常几个数据请求记到盘上时，那份也连着它
//   起来那一回核不成（源站一时没答）不算事：隔一会儿再核，头一回核成以前盘上那一份一直带着（lib/shellcheck.js）。
//   以前只核头一回：核不成，样子就一直不读、记到盘上的往常几个也当着换了版本清掉，直到下一次重启
const SHELL_START_RETRY_MS = int('RBI_SHELL_START_RETRY_MS', 2000), SHELL_START_TRIES = int('RBI_SHELL_START_TRIES', 10);
// S4 多副本共享状态同步：其他副本写入 manifest.json 时自动热加载（不重启、不丢内存会话）
const STATE_SYNC_MS = whole('RBI_STATE_SYNC_MS', WORKER_PREFIX ? 3000 : 0);
if (STATE_SYNC_MS > 0) {
  let lastManifestMtime = 0;
  try { lastManifestMtime = fs.statSync(MANIFEST_FILE).mtimeMs; } catch (e) {}
  setInterval(() => {
    try {
      const st = fs.statSync(MANIFEST_FILE);
      if (st.mtimeMs > lastManifestMtime + 50) {
        lastManifestMtime = st.mtimeMs;
        const disk = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
        if (disk && typeof disk === 'object') {
          if (disk.rules && typeof disk.rules === 'object') Object.assign(manifest.rules, disk.rules);
          if (disk.pages && typeof disk.pages === 'object') Object.assign(manifest.pages, disk.pages);
          if (disk.assets && typeof disk.assets === 'object') Object.assign(manifest.assets, disk.assets);
          if (disk.perPerson && typeof disk.perPerson === 'object') manifest.perPerson = disk.perPerson;
          if (typeof disk.learn === 'boolean') manifest.learn = disk.learn;
        }
      }
    } catch (e) {}
  }, STATE_SYNC_MS).unref();
}
let redisShapesCache = null;
if (stateStore) {
  log('stateless redis store enabled prefix=' + REDIS_PREFIX);
  stateStore.loadJson('manifest').then((m) => {
    if (m && typeof m === 'object') { mergeManifestObj(m); log('redis: hydrated manifest rules=' + Object.keys(manifest.rules).length + ' pages=' + Object.keys(manifest.pages).length); }
    else if (haveManifest) stateStore.saveJson('manifest', manifest).catch(() => {});
  }).catch(() => {});
  stateStore.loadJson('shapes').then((sh) => {
    if (sh && typeof sh === 'object') { redisShapesCache = sh; if (roles && typeof roles.syncSaved === 'function') roles.syncSaved(sh); }
  }).catch(() => {});
  stateStore.onSync((ev) => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.kind === 'logout' && typeof ev.sid === 'string') { sessions.delete(ev.sid); return; }
    if (ev.kind === 'manifest') { stateStore.loadJson('manifest').then((m) => { if (m) mergeManifestObj(m); }).catch(() => {}); return; }
    if (ev.kind === 'shapes' && roles && typeof roles.syncSaved === 'function') {
      stateStore.loadJson('shapes').then((sh) => { if (sh) { redisShapesCache = sh; roles.syncSaved(sh); } }).catch(() => {});
    }
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { try { stateStore.close(); } catch (e) {} });
}
if (roles || CALLS_FILE) {
  startShellCheck({
    readSaved: () => { if (redisShapesCache) return redisShapesCache; return JSON.parse(fs.readFileSync(SHAPE_FILE, 'utf8')); },
    fingerprint: shellFingerprint,
    apply: (fp, saved) => { if (roles) roles.setShell(fp, saved); if (CALLS_FILE) callLog.setShell(fp); }, // 外壳对得上才用留下来的样子
    retryMs: SHELL_START_RETRY_MS, tries: SHELL_START_TRIES, intervalMs: SHELL_CHECK_MS,
  }); // 之后照老样子隔一会儿核一回：文件名变了，所有角色的样子作废，按角色重收；记到盘上的往常几个也重来
}
