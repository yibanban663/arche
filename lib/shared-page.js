'use strict';
// v0.150 共看：同一个地址（视口、语言环境也相同）的页面在服务端只开一份，只看不点的访客都订阅这一份的输出。
// 后来的人不再为这个页面付第二次导航、排版和渲染进程；谁要操作，谁再分出去自己开一份（分叉由 server.js 做）。
// 这里只管登记与分发，不碰浏览器：
//   acquire   取一份共用页；没有就由调用方建一份宿主会话（spawn）
//   join      订阅者加入：先回放这一页的外观（视口与模式的 meta、地址、标题，取最新的一份），再回放缓存（最近一张全量快照 + 之后的补丁），之后实时转发
//   publish   宿主会话的每条输出经这里转发给订阅者，并留作回放
//   leave     订阅者离开；一个都不剩时按空闲时长回收宿主
// 订阅者是个普通对象：relay(data) 转发一条（已是 JSON 文本）；end(reason) 共用页没了或被回收；scrolled 自己滚过
const { EventEmitter } = require('node:events');

// 转给订阅者的：页面内容与页面自己产生的变化。会话级的不转（令牌、应答、统计、对账请求、上传下载、错误）。
// 忙碌提示（排队、恢复页面）与“离开镜像去直连”（退出路径）说的是这份页面的事，只实时转、不进回放缓存（迟到的提示没有意义）
const RELAY_TYPES = new Set(['meta', 'location', 'title', 'bg', 'doc-class', 'dom-snapshot', 'dom-patches', 'dom-props', 'dom-sel', 'focus-sync',
  'canvas-tile', 'canvas-ops', 'anim-tiles', 'pixel-skin', 'sync-ready', 'mode', 'nav-blocked', 'scroll-sync', 'busy', 'exit']);
const LIVE_ONLY = new Set(['busy', 'exit']);
// v0.158 一页的“外观”：只看不点的访客要靠它把页面显示出来（访客端是收到 meta 里的模式才显示镜像框、按 meta 里的视口排版，地址与标题跟 location / title 走）。
// 每种只留最新的一份，新来的订阅者先回放这些、再回放整页快照。此前只回放快照及其后的补丁：首拍之后进来的访客拿到了整页的节点却一直不显示
//（协议级的访客看不出来；12-07 在公司 www 上用真实访客页量到：492 个节点、镜像框始终是隐藏的）。
// 底色（bg）、文档类名（doc-class）不在这里：那是跟着快照走的页面内容，抢在快照前面发会被快照里的旧状态盖掉
const HEAD_TYPES = new Set(['meta', 'location', 'title', 'mode']);

// 消息文本里开头的 type（JSON.stringify 的对象多以 type 开头；不在开头的在前 300 个字符里找）
function peekType(data) {
  const m = /"type":"([a-z][a-z0-9-]*)"/.exec(String(data).slice(0, 300));
  return m ? m[1] : '';
}

// 缺省的“哪些地址可以共看”：没有查询串的 http(s) 地址。查询串多半带着只属于某个人的东西（令牌、搜索词、订单号），
// 一份页面给所有人看就不合适；要放开由宿主的 sharedPage 钩子自己判
function shareableUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { return false; }
  return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && !u.search;
}

// 一份共用页认哪些人：同一源站、同一组启动参数、同一批放行的外部来源、同一地址，视口 / 语言 / 时区 / 深色偏好也一样
//（页面是按这些排的版）
// 视口与深色偏好看引擎归一之后的值（引擎按同样的范围夹取；深色的几种写法与引擎 applyVisitorScheme 认的一致），
// 两个访客的窗口差几像素但落在同一个夹取结果上时照旧共用
const clampInt = (v, lo, hi, fallback) => Math.max(lo, Math.min(hi, parseInt(v, 10) || fallback));
const clampFloat = (v, lo, hi, fallback) => Math.max(lo, Math.min(hi, parseFloat(v) || fallback));
const isDark = (v) => v === 1 || v === true || v === '1' || v === 'dark';
function sharedKeyOf(sessionOrigin, group, extraOrigins, hello, url) {
  return JSON.stringify([sessionOrigin, group, extraOrigins, url,
    clampFloat(hello.dpr, 1, 3, 1), clampInt(hello.w, 320, 2560, 0), clampInt(hello.h, 240, 1600, 0), clampInt(hello.mw, 320, 2560, 0), clampInt(hello.mh, 240, 1600, 0),
    String(hello.lang || ''), String(hello.langs || ''), String(hello.tz || ''), isDark(hello.dark) ? 1 : 0]);
}

// 订阅者的哪些消息不算操作（不触发分叉）：活性 ping、纯滚动、管家消息（对账应答、定点修复、重绘、模式、放手）
const NO_FORK = new Set(['ping', 'scroll', 'scrolltop', 'fp', 'repair', 'repaint', 'release', 'mode']);
// 共看时访客的一条消息怎么处理：'record' 记下滚动位置；'repair' 请宿主定点修复；'drop' 不理会；'fork' 是操作，要分叉；
// 'rehello' 访客端调整了窗口又发了一次 hello（视口变了）：换一份按新视口排版的共用页
// frame：宿主的页面在 frame 模式（画面是按宿主的视口截的，订阅者自己滚不动）——滚动也算操作
function sharedMessageAction(m, frame) {
  if (!m || typeof m.type !== 'string') return 'drop';
  if (m.type === 'hello') return m.__xyJoin === 1 ? 'drop' : 'rehello';
  if (m.type === 'scroll') return frame ? 'fork' : 'record';
  if (m.type === 'mouse' && m.action === 'move') return 'drop';
  if (m.type === 'repair') return Array.isArray(m.ids) && m.ids.length ? 'repair' : 'drop';
  if (NO_FORK.has(m.type)) return 'drop';
  return 'fork';
}
// 带元素编号的消息：编号是共用页面那边的，自己的页面上对不上
const SHARED_ID_TYPES = new Set(['dom', 'domclick', 'composition', 'composition-commit', 'dnd']);
// 分叉时队列里的消息是对着共用页面发的。带编号的（按元素赋值、合成点击、拖放、输入法合成）丢掉——落在别的元素上比不执行更糟；
// 鼠标消息去掉锚点只留坐标（页面回到访客的位置后坐标照旧对得上）。返回 null = 丢掉
function sanitizeQueuedForOwnPage(raw) {
  let m;
  try { m = JSON.parse(String(raw)); } catch (e) { return raw; }
  if (!m || typeof m.type !== 'string') return raw;
  if (SHARED_ID_TYPES.has(m.type)) return null;
  if (m.type === 'mouse' && (m.aid !== undefined || m.apath !== undefined)) {
    delete m.aid; delete m.apath; delete m.ax; delete m.ay;
    return Buffer.from(JSON.stringify(m));
  }
  return raw;
}

// “主机”或“主机/路径前缀”是不是这个地址的开头：路径按段比（/news 含 /news/x，不含 /newsroom）；主机不带协议时两种协议都认
function prefixMatches(url, prefix) {
  let u;
  try { u = new URL(url); } catch (e) { return false; }
  let s = String(prefix).trim(), scheme = '';
  const colon = s.indexOf('://');
  if (colon >= 0) { scheme = s.slice(0, colon); s = s.slice(colon + 3); } // 先摘协议，再按 / 分主机与路径
  const slash = s.indexOf('/');
  const host = slash >= 0 ? s.slice(0, slash) : s, path = slash >= 0 ? s.slice(slash) : '';
  if (!host || (host !== u.hostname && host !== u.host)) return false;
  if (scheme && scheme + ':' !== u.protocol) return false;
  const p = path.replace(/\/+$/, '');
  return !p || u.pathname === p || u.pathname.startsWith(p + '/');
}

// 请求路径是否落在一份路径清单里：/login 覆盖 /login、/login/、/login/x，不覆盖 /loginx
function pathListed(pathname, list) {
  for (const p of list) { if (pathname === p || pathname.startsWith(p + '/')) return true; }
  return false;
}
// 路径清单归一：只要以单个 / 开头的路径段，去掉结尾的 / 和通配符，去重
function normalizePathList(value) {
  const out = [];
  for (const item of Array.isArray(value) ? value : String(value || '').split(',')) {
    let p = String(item).trim();
    if (!p.startsWith('/') || p.startsWith('//') || p.includes('\\') || p.includes('://')) continue;
    p = '/' + p.slice(1).replace(/[/*]+$/, '').replace(/^\/+/, '');
    if (p === '/') continue;
    if (!out.includes(p)) out.push(p);
    if (out.length >= 64) break;
  }
  return out;
}

// 宿主会话用的“连接”：没有真访客，send 进来的就是宿主的输出；服务端的心跳自己应答
class HostSocket extends EventEmitter {
  constructor(onSend) { super(); this.readyState = 1; this._onSend = onSend; }
  send(data) { if (this.readyState !== 1) return; try { this._onSend(data); } catch (e) {} }
  ping() { setImmediate(() => { try { this.emit('pong'); } catch (e) {} }); } // SessionStore 的活性检查靠 pong
  terminate() { this.close(); }
  close() { if (this.readyState === 3) return; this.readyState = 3; try { this.emit('close'); } catch (e) {} }
}

function createSharedPages(opts = {}) {
  const logger = opts.logger || console;
  const maxViewers = Number.isInteger(opts.maxViewers) && opts.maxViewers > 0 ? opts.maxViewers : Infinity;
  const idleMs = Number.isInteger(opts.idleMs) && opts.idleMs >= 0 ? opts.idleMs : 30000;
  const maxTailBytes = Number.isInteger(opts.maxTailBytes) && opts.maxTailBytes > 0 ? opts.maxTailBytes : 4 * 1048576;
  const setT = opts.setTimeout || setTimeout, clearT = opts.clearTimeout || clearTimeout;
  const entries = new Map(); // key -> entry
  const safe = (fn, ...a) => { try { fn(...a); } catch (e) {} };

  const teardown = (e, why) => {
    if (e.closed) return;
    e.closed = true;
    if (e.idleT) { clearT(e.idleT); e.idleT = null; }
    entries.delete(e.key);
      const subs = [...e.subs];
      e.subs.clear(); e.tail = []; e.pre = []; e.css = null; e.meta = null; e.tailBytes = 0;
      // full：宿主在名额闸门前排到超时被回绝——订阅者等的是同一个名额，同样回绝，不必各自再排一遍
      for (const s of subs) safe(() => s.end(e.full ? 'full' : 'closed'));
    if (opts.closeHost) safe(opts.closeHost, e.host, why);
    logger.log('[shared] page closed (' + why + ', viewers ' + subs.length + '): ' + e.label);
  };
  const armIdle = (e) => {
    if (e.idleT) clearT(e.idleT);
    e.idleT = setT(() => { e.idleT = null; if (!e.closed && e.subs.size === 0) teardown(e, 'idle'); }, idleMs);
    if (e.idleT && e.idleT.unref) e.idleT.unref();
  };

  // 最近一张全量快照之后的重拍不带样式（cssSame：样式没变就不重发）。新来的访客还没有样式：把第一张快照的样式补进去
  const withCss = (snapshot, css) => {
    let o; try { o = JSON.parse(snapshot); } catch (e) { return snapshot; }
    o.css = css; delete o.cssSame;
    return JSON.stringify(o);
  };

  const self = {
    // 取一份共用页。没有就建：spawn(entry) 返回宿主句柄（抛错 = 建不成，这一份不登记）。url = 这份页面打开的地址（没带路径的 hello 重新订阅时用）
    acquire(key, label, spawn, url) {
      let e = entries.get(key);
      if (e && e.closed) { entries.delete(key); e = null; }
      if (!e) {
        e = { key, label, url: url || '', host: null, subs: new Set(), pre: [], tail: [], tailBytes: 0, css: null, meta: null, idleT: null, closed: false, snapWanted: false, muted: false, frame: false };
        entries.set(key, e);
        try { e.host = spawn(e); } catch (err) { entries.delete(key); throw err; }
        logger.log('[shared] page opened: ' + label);
      }
      if (e.idleT) { clearT(e.idleT); e.idleT = null; }
      return e;
    },
    // 订阅者加入：回放缓存，之后经 publish 实时转发。人数已满返回 false
    join(e, sub) {
      if (!e || e.closed || e.subs.size >= maxViewers) return false;
      e.subs.add(sub);
      const lead = e.tail[0];
      const body = lead ? (e.css !== null && /"cssSame":true/.test(lead.slice(0, 600)) ? [withCss(lead, e.css), ...e.tail.slice(1)] : e.tail.slice()) : [];
      // v0.158 外观类的旧份不重放：最新的那份已经在前面给过，再放一遍会把人带回旧地址。
      // 滚动位置只留最后一个、排在最后：回放一串位置时页面还没排完，位置被夹住，访客端把它当成自己滚的、之后 450ms 的同步就不跟了
      //（12-07 在公司 www 上实测：回放里 72 条滚动位置，三位后来的人分别停在 0、1、652px）
      const rest = []; let lastScroll = null;
      body.forEach((d, i) => {
        const ty = i === 0 ? 'dom-snapshot' : peekType(d);
        if (i > 0 && HEAD_TYPES.has(ty)) return;
        if (ty === 'scroll-sync') { lastScroll = d; return; }
        rest.push(d);
      });
      if (lastScroll !== null) rest.push(lastScroll);
      const out = [...e.pre, ...rest]; // v0.158 外观在前（首拍之后进来的访客此前拿不到 meta，镜像框一直不显示），然后才是最近一张全量快照及其后的补丁
      for (const data of out) safe(() => sub.relay(data));
      return true;
    },
    // 订阅者离开（分叉 / 断线）。一个都不剩时开始计空闲
    leave(e, sub) {
      if (!e || e.closed || !e.subs.delete(sub)) return;
      if (e.subs.size === 0) armIdle(e);
    },
    // 宿主会话的一条输出。muted（宿主在做懒加载预滚）期间页面自己的滚动不转发
    publish(e, data) {
      if (!e || e.closed) return;
      const type = peekType(data);
      if (!RELAY_TYPES.has(type)) return;
      if (type === 'mode') { try { e.frame = JSON.parse(data).mode === 'frame'; } catch (err) {} } // frame 模式下订阅者滚不动：滚动按操作算
      if (LIVE_ONLY.has(type)) { for (const sub of e.subs) safe(() => sub.relay(data)); return; }
      if (type === 'scroll-sync' && e.muted) return; // v0.158 宿主预滚期间的滚动：既不转给正在看的人，也不留给之后来的人（回放一遍会把新来的访客带着从头走一遍）
      // v0.158 外观类每种留最新的一份。meta 按字段合并：访客端调整窗口后只带 w / h 的那一份不带模式与标题，整份替换会让后来的人又显示不出来
      if (HEAD_TYPES.has(type)) {
        let keep = data;
        if (type === 'meta') { let o = null; try { o = JSON.parse(data); } catch (err) {} if (o && typeof o === 'object') { e.meta = Object.assign({}, e.meta, o); keep = JSON.stringify(e.meta); } }
        const i = e.pre.findIndex((d) => peekType(d) === type);
        if (i >= 0) e.pre[i] = keep; else e.pre.push(keep);
      }
      if (type === 'dom-snapshot') {
        e.tail = []; e.tailBytes = 0; e.snapWanted = false; // 新的全量快照到了：之前的都可以丢
        if (!/"cssSame":true/.test(data.slice(0, 600))) { try { const o = JSON.parse(data); if (o && typeof o.css === 'string') e.css = o.css; } catch (err) {} }
        e.pre = e.pre.filter((d) => HEAD_TYPES.has(peekType(d))); // v0.158 这张快照之前零散记下的消息都已经在快照里了：只留外观
      }
      if (!e.tail.length && type !== 'dom-snapshot') { if (!HEAD_TYPES.has(type) && e.pre.length < 24) e.pre.push(data); } // 第一张快照之前的：留给之后来的访客（外观类已在上面记过）
      else { e.tail.push(data); e.tailBytes += data.length; }
      for (const sub of e.subs) {
        if (type === 'scroll-sync' && (sub.scrolled || e.muted)) continue;
        safe(() => sub.relay(data));
      }
      if (e.tailBytes > maxTailBytes && !e.snapWanted) { // 回放缓存太长：请宿主重拍一张，快照一到就缩短
        e.snapWanted = true;
        if (opts.resnapshot) safe(opts.resnapshot, e.host);
      }
    },
    // 宿主要预滚（触发懒加载）之前调：期间与之后的滚动都不再转发，直到 unmute
    mute(e) { if (e && !e.closed) e.muted = true; },
    unmute(e) { if (e && !e.closed) e.muted = false; },
    // 宿主在名额闸门前排到了头：记下来，收掉时订阅者按同样的原因回绝
    markFull(e) { if (e && !e.closed) e.full = true; },
    // 此刻有多少订阅者在看（引擎判断“没人看的宿主可以让位”用）；这份已经收了返回 0。
    // v0.151 正在分叉的（sub.forking：自己页面在建、这期间还留着看）不算——真有页面在等名额或内存时，宿主可以让，他们等到自己页面出来
    viewerCount(e) {
      if (!e || e.closed) return 0;
      let n = 0;
      for (const s of e.subs) if (!s.forking) n++;
      return n;
    },
    // 宿主会话结束了（出错、被回收之外的原因关掉）：订阅者各自收到 closed
    hostEnded(e) { if (e) teardown(e, 'host-ended'); },
    // 引擎关闭：所有共用页连同宿主一起收掉
    close() { for (const e of [...entries.values()]) teardown(e, 'shutdown'); },
    stats() { let viewers = 0; for (const e of entries.values()) viewers += e.subs.size; return { pages: entries.size, viewers }; },
  };
  return self;
}

module.exports = { createSharedPages, HostSocket, RELAY_TYPES, NO_FORK, HEAD_TYPES, peekType, shareableUrl, sharedKeyOf, sharedMessageAction, sanitizeQueuedForOwnPage, pathListed, normalizePathList, prefixMatches };
