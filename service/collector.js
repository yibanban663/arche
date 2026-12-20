'use strict';
// 收 DOM 的服务：不对人，只对边缘开放（只挂在内部网络上，不发布端口；连接要带共享密钥）。它是引擎的宿主——
// 站点地址、同时在收的页面上限在这里配；页面的数据请求经这里转给边缘 /rbi/data，边缘拿真凭证去源站取，结果原路喂回页面。
//   边缘为某个人要某一页的 DOM 时连进来（hello 里带 collector: { sid, job, storage }），一次收页的对话在 service/channel.js。
// 另起进程跑（node service/collector.js）用环境变量：
//   RBI_ORIGIN           源站地址（必填），例如 https://example.test
//   RBI_COLLECT_SECRET   与边缘共享的密钥，至少 16 个字符（必填）
//   RBI_EDGE_URL         边缘的 /rbi/data 在哪（缺省 http://rbi-edge:18135）
//   RBI_COLLECT_PORT     监听端口（缺省 18136）    RBI_COLLECT_HOST 监听地址（缺省 0.0.0.0）
//   RBI_MAX_PAGES        同时在收的页面上限 = 正在算的页面数（缺省 16，不等于在线人数）。到了就回绝，排不排队由边缘定
//   RBI_REQUEST_ORIGINS  页面还可以去的几个源，逗号分开（缺省没有：只许源站）。源站守卫在各自主机上做
//   RBI_KEEP_PAGE_MS     一个人收完的那一页冻着最多留多久（毫秒），留给他的下一次收页（缺省 20000；0 = 不留，收完就关）。
//                        只有边缘在放手时说了留的才留：访客自己的页。抠样子的收页、没登录的人不留
//   RBI_KEEP_PAGE_MAX    同时最多留几页（缺省 8）。到了先关留得最久的；新来的收页不够用时也先关它们，所以留着的页不挡新来的
//   RBI_WARM_PAGES       没事的时候先备几张空白页（缺省 0：不备）。现开一个上下文、现开一页是一次收页开场里最大的一段；备好的页谁也没用过
//                        （停在 about:blank，替身凭证、视口还是每次收页按那一次的任务装），下一次收页直接拿。它不是留着的页，也不占同时在收的名额
//   RBI_WARM_PREPARE     1：备空白页的时候把开场里和这一次任务无关的几样也先装好（页面脚本跑之前要装的几段、网络事件、请求拦截、上行绑定），
//                        收页时只剩下这一次任务自己的几样。缺省不带：备的只是空白的上下文和页，那几样照旧每次收页时装。RBI_WARM_PAGES 没开时它不起作用
//   RBI_QUIET_MS        静止窗口（毫秒，缺省 300）：访客等着的收页，页面静止多久算静止。调小它访客少等，可窗口越短越可能拍到没画完的页——量着调。
//                        只管访客等着的收页（为抠样子收的那几次不归它管：那种任务自己带 300，要整页）
//   RBI_QUIET_LONG_MS    长的那个静止窗口（毫秒，缺省不带 = 和 RBI_QUIET_MS 一样，就没有长的这回事）。有的应用加载是两段式：先发几个数据请求，
//                        自己停一会儿（可以比窗口还长），再发几个——窗口不能比这段停顿短。边缘照自己的记录知道“这个人的这一页往常有几个数据请求”，
//                        学的时候、和还没到这个数的时候，任务上带的就是这个长窗口；到了这个数就不等它了。边缘那边也要带同一个变量才这样带
//   RBI_QUIET_SHORT_MS   只在边缘上带（见 edge/edge.js）：到了往常那个数之后只等这么久
//   RBI_TORN_SHARE  “先发一帧”不先发拆旧的那一下（百分数，缺省 0 = 不看）：页面变了之后元素的个数掉到原来的这个比例以下，是旧的一块拆了、新的还没画上，
//                        这一张不先发（见 lib/capture.js 的 changed）。线上站点上清空搜索框、点进明细页的头一张多半是这样的一张，先发出去访客白闪一屏空白
//   RBI_THAW_VISIBLE  1：留着的页解冻以后让它重新被看见（见 lib/capture.js 的 thaw）。不带：解冻和以前一样只做原来的一步，解冻以后这一页在浏览器那里还是“看不见的”，
//                        要量过尺寸、走过动画帧才画出来的东西画不出来（连线、小地图一类）。引擎开在自己的进程里时边缘读它
//   RBI_THAW_QUIET    1：藏起来、重新被看见的那两下不让页面知道（见 lib/capture.js 的 quietWake；RBI_THAW_VISIBLE 开着才有这两下）。不带：页面照常收到
//                        visibilitychange、focus 这些事件，和以前一样。引擎开在自己的进程里时边缘读它
//   RBI_PAGE_WATCH    1：等页面静止、看它变没变、拍一张都在页面里的同一回做（见 lib/capture.js 的 settleWatch / changedWatch）：页面正忙的时候不用排在它的任务后面等，
//                     一帧早到（量出来的数见 CHANGELOG）。不带 = 宿主那边来回问、另发一条拍，和以前一模一样
//   RBI_KEPT_JOB_FIRST 1：接着用留着的页时，先把这一页记到这一次的任务名下、再解冻（见 lib/engine.js 的 takeKept）。不带 = 先解冻、后记，和以前一模一样。
//   RBI_SKEL_FAST 1：对骨架那一步（collect 带 skel）在页面里直接算，不拍。每张真拍下来的都核一遍，对不上这一页就不用快的。不带 = 每一回都拍一张，和以前一模一样
//                     引擎开在自己的进程里时边缘读它
//   RBI_CANVAS_BITMAP 1：收下来的文档带着画布上画好的画（画布换成一张图片，见 lib/page-helpers.js）。不带 = 画布照旧只留一个空的 <canvas>，和以前一模一样。
//                     引擎开在自己的进程里时边缘读它
//   RBI_STYLE_URLS   1：正文里的样式块（<style>）里的地址照样式正文那一份的规矩改写（见 lib/page-helpers.js 的 sanitizeClone）。不带 = 原样带走，和以前一模一样。
//                     引擎开在自己的进程里时边缘读它
const http = require('node:http');
const { WebSocketServer } = require('ws');
const { createEngine } = require('..');
const { CaptureChannel } = require('./channel');
const { applyPresets } = require('../edge/lib/presets');

const quiet = { log() {} };

function createCollectorService(options) {
  const o = options || {};
  const secret = String(o.secret || '');
  if (secret.length < 16) throw new TypeError('secret must be at least 16 characters');
  const edgeUrl = String(o.edgeUrl || 'http://rbi-edge:18135');
  const dataTimeoutMs = o.dataTimeoutMs || 14000;
  const logger = o.logger || quiet;
  const engine = o.engine || createEngine({ originUrl: o.originUrl, maxConcurrent: o.maxConcurrent, requestOrigins: o.requestOrigins, logger: quiet, keepAliveMs: o.keepAliveMs, keepAliveMax: o.keepAliveMax, keepHotMs: o.keepHotMs, leanMedia: o.leanMedia, v8MaxOldSpaceMb: o.v8MaxOldSpaceMb, browserMaxRenders: o.browserMaxRenders, warmPages: o.warmPages, warmPrepare: o.warmPrepare, quietMs: o.quietMs, quietLongMs: o.quietLongMs, quietLocalMs: o.quietLocalMs, earlyHoldMs: o.earlyHoldMs, tornShare: o.tornShare, thawVisible: o.thawVisible, thawQuiet: o.thawQuiet, pageWatch: o.pageWatch, keepWait: o.keepWait, keptJobFirst: o.keptJobFirst, canvasBitmap: o.canvasBitmap, styleUrls: o.styleUrls, protoUrls: o.protoUrls, skelFast: o.skelFast }); // 服务自己建引擎时要给（另起进程走的就是这一条）：页面脚本才装上那一道
  const stats = { refused: 0, dataCalls: 0, denied: 0, failed: 0 }; // 只有计数。denied = 边缘不转（403、410）；failed = 边缘没答上来（连不上、超时、答的不是那回事）
  const live = new Set();

  // 页面发来的数据请求 → 边缘。边缘不转（403）或不认识这个任务（410）时返回空值：引擎给页面回 403。
  // 边缘没答上来（连不上、过了 dataTimeoutMs 还没回、回的东西看不懂）抛错：引擎给页面回 502 或 504——这与“不转”是两回事，不记在 denied 里
  function askEdge(job, page, call) {
    stats.dataCalls++;
    const headers = {};
    for (const [k, v] of Object.entries(call.headers || {})) {
      if (k === 'content-type' || k === 'accept' || (k.startsWith('x-') && !k.startsWith('x-xy-'))) headers[k] = v; // 内容类型与自定义头带上；Cookie、页面里的替身凭证不带
    }
    const body = JSON.stringify({ job, page, call: { method: call.method, url: call.url, type: call.type, headers, body: typeof call.body === 'string' ? call.body : null } });
    return new Promise((resolve, reject) => {
      let done = false, timedOut = false;
      const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
      const fail = (code) => { stats.failed++; finish(reject, Object.assign(new Error('the edge did not answer'), { code })); };
      let u;
      try { u = new URL(edgeUrl + '/rbi/data'); } catch (e) { return fail('EDGE_UNREACHABLE'); }
      const req = http.request({ hostname: u.hostname, port: u.port || 80, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-collect-secret': secret } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) { stats.denied++; return finish(resolve, null); }
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(resolve, { status: j.status, headers: j.headers || {}, body: j.b64 ? Buffer.from(j.body, 'base64') : String(j.body || '') });
          } catch (e) { fail('EDGE_UNREACHABLE'); }
        });
      });
      req.setTimeout(dataTimeoutMs, () => { timedOut = true; req.destroy(new Error('edge timeout')); });
      req.on('error', () => fail(timedOut ? 'TIMEOUT' : 'EDGE_UNREACHABLE'));
      req.end(body);
    });
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  function attachSingle(ws) {
    const ch = new CaptureChannel(engine, askEdge, (line) => logger.log(line), options);
    live.add(ch);
    ch.onmessage = (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
    ch.onclose = () => { live.delete(ch); if (ws.readyState === ws.OPEN) ws.close(1000, 'released'); };
    ws.on('message', (data) => { let m = null; try { m = JSON.parse(String(data)); } catch (e) { return; } ch.message(m); });
    const drop = () => { ch.close().catch(() => {}); };
    ws.on('close', drop);
    ws.on('error', drop);
  }
  function attachMux(ws) {
    const channels = new Map();
    const send = (cid, msg) => { if (ws.readyState === ws.OPEN) { try { ws.send(JSON.stringify({ ch: cid, m: msg })); } catch (e) {} } };
    ws.on('message', (data) => {
      let env = null; try { env = JSON.parse(String(data)); } catch (e) { return; }
      if (!env || typeof env !== 'object' || !env.m || typeof env.m !== 'object') return;
      const cid = env.ch;
      if (typeof cid !== 'number' && typeof cid !== 'string') return;
      let ch = channels.get(cid);
      if (!ch) {
        if (env.m.type !== 'hello') return;
        ch = new CaptureChannel(engine, askEdge, (line) => logger.log(line), options);
        channels.set(cid, ch);
        live.add(ch);
        ch.onmessage = (out) => send(cid, out);
        ch.onclose = () => { channels.delete(cid); live.delete(ch); send(cid, { type: 'closed' }); };
      }
      ch.message(env.m);
    });
    const dropAll = () => {
      for (const ch of [...channels.values()]) { ch.close().catch(() => {}); }
      channels.clear();
    };
    ws.on('close', dropAll);
    ws.on('error', dropAll);
  }
  function handleUpgrade(req, socket, head) {
    let allowed = false;
    try { allowed = req.url === '/ws' && req.headers.authorization === 'Bearer ' + secret; } catch (e) {}
    if (!allowed) { stats.refused++; socket.destroy(); return; }
    const mux = req.headers['x-rbi-mux'] === '1';
    wss.handleUpgrade(req, socket, head, (ws) => (mux ? attachMux(ws) : attachSingle(ws)));
  }
  let closing = null;
  function close() {
    if (closing) return closing;
    closing = (async () => {
      for (const ch of [...live]) { try { await ch.close(); } catch (e) {} }
      for (const ws of wss.clients) { try { ws.terminate(); } catch (e) {} }
      await engine.close();
      wss.close();
    })();
    return closing;
  }
  return { engine, handleUpgrade, close, stats: () => Object.assign({}, stats, { engine: engine.stats(), capturing: live.size }) };
}

// 另起进程时从环境变量读的那一份设置（见文件开头）。不成形的抛错，话里带着是哪一项
function settingsFromEnv(env) {
  const e = applyPresets(env || process.env);
  const originUrl = String(e.RBI_ORIGIN || '');
  const secret = String(e.RBI_COLLECT_SECRET || '');
  if (!/^https?:\/\/[^\s/]+/.test(originUrl)) throw new TypeError('RBI_ORIGIN must be the origin address, for example https://example.test');
  if (secret.length < 16) throw new TypeError('RBI_COLLECT_SECRET must be at least 16 characters');
  const whole = (name, fallback) => { const raw = e[name]; if (raw === undefined || raw === '') return fallback; const n = Number(raw); if (!Number.isInteger(n) || n < 0) throw new TypeError(name + ' must be a whole number of 0 or more'); return n; };
  const quietMs = whole('RBI_QUIET_MS', 300);
  if (quietMs > 60000) throw new TypeError('RBI_QUIET_MS must be a whole number between 0 and 60000 (milliseconds)');
  const quietLongMs = whole('RBI_QUIET_LONG_MS', quietMs); // 往常的数据请求还没到齐时用的长窗口（毫秒）。不带 = 和 RBI_QUIET_MS 一样，就没有长的这回事
  if (quietLongMs > 60000) throw new TypeError('RBI_QUIET_LONG_MS must be a whole number between 0 and 60000 (milliseconds)');
  const earlyHoldMs = whole('RBI_EARLY_HOLD_MS', 120); // “先发一帧”里页面变了之后稳多久才先发（毫秒）。不带 = 120，和以前一模一样
  if (earlyHoldMs < 30 || earlyHoldMs > 1200) throw new TypeError('RBI_EARLY_HOLD_MS must be a whole number between 30 and 1200 (milliseconds)');
  const tornShare = whole('RBI_TORN_SHARE', 0); // “先发一帧”不先发拆旧的那一下（百分数）。不带 = 0，不看，和以前一模一样
  if (tornShare < 0 || tornShare > 90) throw new TypeError('RBI_TORN_SHARE must be a whole number between 0 and 90 (percent)');
  const thawVisible = e.RBI_THAW_VISIBLE === '1'; // 留着的页解冻以后让它重新被看见。不带 = 不做，和以前一模一样
  const thawQuiet = e.RBI_THAW_QUIET === '1'; // 藏起来、重新被看见的那两下不让页面知道。不带 = 不做，和以前一模一样
  const pageWatch = e.RBI_PAGE_WATCH === '1'; // 在页面里看着、看够了当场拍（见 lib/capture.js 的 settleWatch）。不带 = 不做，和以前一模一样
  const keepWait = e.RBI_KEEP_WAIT === '1'; // 接着用留着的页时，那一页还在冻的路上就等它冻好（见 lib/engine.js 的 takeKept）。不带 = 不等，和以前一模一样
  const keptJobFirst = e.RBI_KEPT_JOB_FIRST === '1'; // 接着用留着的页时，先把这一页记到这一次的任务名下、再解冻（见 lib/engine.js 的 takeKept）。不带 = 先解冻、后记，和以前一模一样
  const canvasBitmap = e.RBI_CANVAS_BITMAP === '1'; // 收下来的文档带着画布上画好的画（画布换成一张图片）。不带 = 画布照旧留空的，和以前一模一样
  const styleUrls = e.RBI_STYLE_URLS === '1'; // 正文里的样式块里的地址改写。不带 = 原样带走，和以前一模一样
  const protoUrls = e.RBI_PROTO_URLS === '1'; // 协议相对的地址（//host/…）里源站自己的那一些也改写。不带 = 原样留着，和以前一模一样
  const skelFast = e.RBI_SKEL_FAST === '1';
  const blockWebSocket = e.RBI_WS_BLOCK !== '0'; // 对骨架那一步在页面里直接算（见 lib/page-helpers.js 的 skelFast）。不带 = 每一回都拍一张，和以前一模一样
  return {
    originUrl, secret,
    edgeUrl: e.RBI_EDGE_URL, maxConcurrent: Number(e.RBI_MAX_PAGES || 16),
    requestOrigins: [...new Set([String(e.RBI_REQUEST_ORIGINS || ''), String(e.RBI_API_ORIGINS || '')].join(',').split(',').map((s) => s.trim()).filter(Boolean))],
    keepAliveMs: whole('RBI_KEEP_PAGE_MS', 20000), keepAliveMax: whole('RBI_KEEP_PAGE_MAX', 8),
    keepHotMs: whole('RBI_KEEP_HOT_MS', 0), leanMedia: e.RBI_LEAN_MEDIA === '1', v8MaxOldSpaceMb: whole('RBI_V8_MAX_OLD_SPACE_MB', 0), browserMaxRenders: whole('RBI_BROWSER_MAX_RENDERS', 0), quietLocalMs: whole('RBI_QUIET_LOCAL_MS', 0),
    warmPages: whole('RBI_WARM_PAGES', 0), warmPrepare: e.RBI_WARM_PREPARE === '1', quietMs, quietLongMs, earlyHoldMs, tornShare, thawVisible, thawQuiet, pageWatch, keepWait, keptJobFirst, canvasBitmap, styleUrls, protoUrls, skelFast, blockWebSocket,
  };
}

if (require.main === module) {
  let settings;
  try { settings = settingsFromEnv(process.env); } catch (e) { console.error(String(e && e.message).slice(0, 200)); process.exit(2); }
  const port = Number(process.env.RBI_COLLECT_PORT || 18136);
  const log = (...a) => { try { console.log(new Date().toISOString(), ...a); } catch (e) {} };
  const service = createCollectorService(Object.assign({}, settings, { logger: { log: (...a) => log(...a.map((x) => String(x))) } }));
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, engine: service.stats() })); return; }
    res.writeHead(404); res.end();
  });
  server.on('upgrade', service.handleUpgrade);
  server.listen(port, process.env.RBI_COLLECT_HOST || '0.0.0.0', () => log('collector listening on', port));
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    service.close().catch(() => {}).then(() => { server.closeAllConnections(); server.close(() => process.exit(0)); });
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
}

module.exports = { createCollectorService, settingsFromEnv };
