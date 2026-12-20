'use strict';
// 一次收页的对话（收 DOM 的服务这一边；另一边在边缘 edge/edge.js 的 collect 里）。
// 边缘要一页 → 这里开一页、等页面静止、拍第一张 →（边缘先核对骨架：collect { id: 0 }，页面没动过就不再拍）→ 边缘转来访客的操作，这里重放、再拍一张 → 边缘放手，这一页关掉。
//   一个人留着的那一页（hello 里 collector.again，这一页是他上一次收完留下的）：正停在要的这条路径上就不打开、不等、不拍——它是拍完就冻住的，
//   最近那一张就是它现在的样子，第一张直接给这一张。停在别处，或者宿主要求从头做起（collector.fresh），先把它开到这条路径上。
//   留不留由边缘在放手时说（release { keep }）
//   边缘 → 这里   hello { dpr, w, h, path, lang, langs, tz, collector: { sid, job, storage, again?, fresh?, quiet?, expectCalls?, early?, more? } }   开一页。storage 是宿主给的本地存储（里面是替身凭证）；quiet 是这一次的静止窗口（毫秒），不给就是引擎自己的；
//                                                                                          expectCalls 是这一页往常有几个数据请求，到了这个数静止窗口换成短的（引擎的 quietShortMs）；early / more：打开一页也先发一帧、先发以后最多再发几帧
//                 dom { kind, path | id, value, more? } / key { key, text, action, more? }                      一次操作。more: true = 后面还有一步：这一步带出来的数据请求都回来了，那一步才做
//                 collect { id, wait, early?, more?, now? }                                   等页面静止（不少于 wait 毫秒，也不少于这一次的静止窗口）再拍一张。id 0 是核对骨架的那一次：上一张之后页面没动过就不再拍，只回 collect-done；now: true（id 0）= 页面动过也不等，拍现在这一张就回
//                                                                                          skel: true（id 0）= 只要骨架（RBI_PRECHECK_SKEL）：页面回到上一张那一副就是上一张的骨架、不拍；别的样子拍现在这一张，在这边算好骨架只把骨架带回去，正文不传；从上一回读起没再动过就不再拍。对不上宿主会隔一小会儿再要一回
//                                                                                          early: true（id 不是 0）= 先发一帧：操作之后页面头一回变了就先拍一张、标着 early 发出去，然后再照常等静止、拍停稳的那一张
//                                                                                          more: 先发了一帧以后最多再发几帧（见 moreFrames）：这一张之后页面又变了、又稳了一会儿，再拍一张、再发。不给就是 0，只发头一张
//                 release { keep? }                                                           放手；keep: true 这一页留给同一个人的下一次收页
//   这里 → 边缘   dom-snapshot { path, title, html, css, docClass, docAttrs, docStyle, bodyClass, bodyAttrs, bodyStyleAttr, docType, live, timing, kept?, early?, more? }
//                 sync-ready { kept? }   collect-done { id, ok, settled, path, skel?, ms? }   error { code }
//   kept: true 只在接着用他留着的那一页、而且没有重新打开时带：这一页上之前做过什么，宿主那边记得的是对的
//   early: true 只在“先发一帧”的那一张上带：它后面还有停稳的那一张，宿主别把它当成结果
//   more: true 只在“接着发”的那几张上带（先发的那一帧之后、停稳的那一张之前）：它后面还有停稳的那一张，宿主也别把它当成结果
//   live: 这一页开过几条实时连接（WebSocket；引擎拦不住，只数着，见 lib/capture.js 文件开头）：只有个数
//   timing: 到这一张为止各段用了多少毫秒（见 lib/capture.js 的 timing）：只有整数，原样带过去
//   skel: 只在“只要骨架”的那一回上带（settled 是 skel）：这一张正文的骨架（只有标签）；这一张的正文不传。拍不成就不带。ms：那一回用了多少毫秒
//                 fast: true = 这一份是页面里直接算的（RBI_SKEL_FAST，见 lib/page-helpers.js 的 skelFast），没有拍
// 页面里的数据请求不发给源站，交给 answer(job, page, call)：宿主拿真凭证去取，把答复喂回来；返回空值页面就收到 403。
// 这一层不碰网络：消息都是对象，边缘把引擎开在自己进程里的时候直接调 message()。
const SHOT_FIELDS = ['title', 'html', 'css', 'docClass', 'docAttrs', 'docStyle', 'bodyClass', 'bodyAttrs', 'bodyStyleAttr', 'docType', 'live', 'timing'];
const shape = require('../edge/lib/shape.js'); // 骨架：拿一张的正文算标签的骨架。和边缘算访客手上那一份用的是同一个函数——宿主只要骨架时在这里算好带回去，正文就不传
const EARLY_WAIT_MS = 800; // “先发一帧”：操作之后最多等这么久页面变第一回（变了还要稳一小会儿，见 lib/capture.js 的 changed）；不变就不先发
const EARLY_OPEN_WAIT_MS = 2500; // “打开一页也先发一帧”：打开之后最多等这么久页面变第一回——打开一页比点一下慢，头一段数据要绕几圈（地图页这类一回上百个接口的，画出来要一秒多）；和等静止同时看，先静止了就不等它（见 hello）
const MORE_WAIT_MS = 8000; // “接着发”：先发了一帧以后最多等这么久页面再变（变了还要稳一小会儿，不看数据请求在不在途）；不变、或者先静止了就不接着发

class CaptureChannel {
  constructor(engine, answer, log, settings) {
    this.fast = !!(settings && settings.skelFast); // 快的骨架（RBI_SKEL_FAST）：只要骨架的那一回先在页面里直接算（见 collect 带 skel）
    this.engine = engine;
    this.answer = answer;
    this.log = log || (() => {});
    this.onmessage = null; // (message)
    this.onclose = null; // 这一边收掉了（边缘放了手、连接断了、收页失败）
    this.sess = null;
    this.closed = false;
    this.busy = Promise.resolve();
  }

  // 一条消息。同一连接上的按来的先后处理（操作要先于后面那一次拍）。
  // 放手不排队，来了就收：排在开页、等页面静止的后面，这一页还得接着开完——边缘叫停后台的一次收页（edge/lib/roles.js）要的是它马上关掉
  message(m) {
    if (m && typeof m === 'object' && m.type === 'release') return this.close(m.keep === true);
    const run = () => this.handle(m);
    this.busy = this.busy.then(run, run);
    return this.busy;
  }

  async handle(m) {
    if (this.closed || !m || typeof m !== 'object') return;
    try {
      if (m.type === 'hello') return await this.hello(m);
      if (!this.sess) return;
      if (m.type === 'dom' || m.type === 'key') { await this.sess.act(m); if (m.more === true) await this.sess.drain(); return; } // more：后面还有一步——这一步带出来的数据请求都回来了再做下一步（见 lib/capture.js 的 drain）
      if (m.type === 'collect') return await this.collect(m);
    } catch (e) {
      if (this.closed) return; // 放手的时候这一步正走到一半，被关页打断：不是收页出错，不记
      const code = e && e.code ? String(e.code) : 'CAPTURE_FAILED';
      this.log('[collect] ' + code + ' ' + this.page + ': ' + String((e && e.message) || e).slice(0, 120));
      this.emit({ type: 'error', code });
      await this.close();
    }
  }

  // 真拍下来的一张：拿它核一遍“快的”（RBI_SKEL_FAST，见 lib/page-helpers.js 的 skelFast）——页面里顺手算的那一份和拿这一张正文数出来的不一样，这一页就不用快的
  noteFast(shot) {
    const real = shot && typeof shot.html === 'string' ? shape.skelOfHtml(shot.html) : null;
    const ok = typeof real === 'string' && typeof shot.skelFast === 'string' && shot.skelFast === real;
    if (this.sess && this.sess.skelFastOk && !ok) this.log('[collect] the skeleton counted in the page is not the same ' + this.page + ': not used for this page');
    if (this.sess) this.sess.skelFastOk = ok;
  }
  async shot() { const s = await this.sess.snapshot(); this.noteFast(s); return s; } // 这一层里拍的每一张都核（见上）

  async hello(m) {
    const c = m.collector || {};
    // 边缘没给够东西（任务号、会话号、存储）的不开页：这个引擎里没有“普通访客”
    if (typeof c.job !== 'string' || !c.job || typeof c.sid !== 'string' || !c.sid || !c.storage || typeof c.storage !== 'object' || Array.isArray(c.storage)) {
      this.emit({ type: 'error', code: 'COLLECTOR_DENIED', terminal: true });
      return this.close();
    }
    this.page = String(m.path || '/');
    this.captureStorage = c.captureStorage === true;
    this.dehydrate = c.dehydrate === true;
    const page = this.page;
    this.sess = await this.engine.open({
      path: page, storage: c.storage, proxyDoc: c.proxyDoc === true, dpr: m.dpr, width: m.w, height: m.h, lang: m.lang, langs: m.langs, tz: m.tz,
      data: (call) => this.answer(c.job, page, call),
      key: c.sid, again: c.again === true ? true : null, // 接着用这个人留着的那一页（见 lib/engine.js 的 keep）
      quiet: c.quiet, // 这一次收页的静止窗口（毫秒）：宿主为抠样子的任务自己带上，不跟着引擎的 quietMs 缩
      expectCalls: c.expectCalls, // 这一页往常有几个数据请求：到了这个数，这一次的静止窗口换成引擎的短窗口（quietShortMs；没给短的就没有这回事）
    });
    if (this.closed) { try { await this.sess.close(); } catch (e) {} return; } // 等着开页的时候边缘已经放手了：开出来的这一页也关掉，不留
    // 接着他留着的那一页、它就停在要的这条路径上、宿主也没说要重新打开：什么都不做，第一张就是它冻起来之前拍的最近那一张。
    //   （解冻之后排着的定时器会跑，不去陪它等：等它静止，一直在动的页面比重新打开还慢）
    const inPlace = !!(this.sess.reused && c.fresh !== true && this.sess.at(page));
    let shot = inPlace ? this.sess.lastSnapshot() : null;
    if (!inPlace) {
      await this.sess.goto(); // 单页应用先是骨架，数据经宿主喂回来才上屏
      if (c.checkpoint && typeof this.sess.restoreCheckpoint === 'function') {
        await this.sess.settle();
        if (await this.sess.restoreCheckpoint(c.checkpoint)) this._cpRestored = true;
      }
      if (c.early === true && typeof this.sess.changed === 'function' && typeof this.sess.noteDom === 'function') {
        // 打开一页也先发一帧（RBI_EARLY_OPEN，宿主要了才做）：页面打开之后先记下此刻的样子当基准，和等静止同时看——页面变了、稳了一会儿（见 lib/capture.js 的 changed），
        //   就先拍一张、标着 early 发出去，然后照常等静止、拍停稳的那一张。页面在 EARLY_OPEN_WAIT_MS 里没变、或者先静止了：不拍，和没要一样
        await this.sess.noteDom();
        const gate = { done: false };
        const settling = this.sess.settle();
        const looking = Promise.resolve().then(() => this.sess.changed(EARLY_OPEN_WAIT_MS, gate)).then((moved) => ({ moved }), () => ({ moved: false })); // 看的时候出了错：就当没变
        const first = await Promise.race([settling.then(() => null, () => null), looking]); // 先静止了：不等先发的那一张了
        if (first && first.moved) {
          const es = await this.shot();
          if (this.closed) return;
          this.emit(Object.assign({ type: 'dom-snapshot', early: true, path: es.path }, pick(es)));
          if (Number.isInteger(c.more) && c.more > 0) await this.moreFrames(settling, gate, c.more); // 接着发（宿主要了才做）
        }
        gate.done = true; // 不论哪一边先到：先发一帧这边不看了
        await settling;
        if (this.closed) return;
      } else await this.sess.settle();
    }
    if (this.closed) return;
    shot = shot || await this.sess.firstSnapshot();
    this.noteFast(shot);
    if (this.closed) return;
    // kept: true = 这一张就是他留着的那一页，没有重新打开过。宿主靠它知道这一页上哪些操作已经做过（见 edge/edge.js 的 collect）
    let unchanged = false;
    if (inPlace) { try { const sig = await this.sess.pageSig(); unchanged = !!(sig && sig === this.sess.shotSig); } catch (e) { unchanged = false; } }
    if (this.closed) return;
    this.emit(Object.assign({ type: 'dom-snapshot', path: shot.path }, pick(shot), inPlace ? { kept: true } : {}));
    this.emit({ type: 'sync-ready', kept: inPlace ? true : undefined, unchanged: unchanged ? true : undefined });
  }

  // 任务号 0 = 宿主核对骨架的那一次（见上）。上一张拍了之后页面没再动过，就不用再等、再拍一张：直接说做完了，宿主拿上一张核对
  async collect(m) {
    if (m.id === 0 && m.skel === true) { // 宿主只要骨架（RBI_PRECHECK_SKEL 开着时才说，见 edge/edge.js 的 collect）：页面回到他手上那一副（元素次序和上一张一样、也没有数据在途），就是上一张的骨架，不拍；
      //   别的样子拍现在这一张、不等它静止——只把骨架带回去。为骨架拍的那一张不记成最近的一张（见 lib/capture.js 的 skeletonShot）：之后照旧等静止的那一回拿到的才是新的一张。
      //   拍不成：不带骨架，宿主照旧等静止再对。ms：这一回用了多少毫秒
      const t0 = Date.now();
      const skelOf = (shot) => (shot && typeof shot.html === 'string' ? shape.skelOfHtml(shot.html) : null);
      let skel = null, fast = false;
      try {
        const sig = await this.sess.pageSig();
        if (sig && sig === this.sess.shotSig && this.sess.shotQuiet()) skel = skelOf(this.sess.lastShot);
        else if (sig && sig === this.sess.skelSig && this.sess.skelLast) skel = this.sess.skelLast; // 从上一回读起页面没再动过：还是那一副，不拍
        else if (this.fast && this.sess.skelFastOk) { // 快的（RBI_SKEL_FAST）：页面里直接算，不拍。页面上不给（内嵌框架一类的）：照旧拍一张
          const quick = await this.sess.skeletonFast();
          if (this.closed) return;
          if (typeof quick === 'string' && quick) { skel = quick; fast = true; }
          else { const html = await this.sess.skeletonShot(); if (this.closed) return; const after = await this.sess.pageSig(); this.sess.skelSig = after === sig ? after : null; skel = this.sess.skelLast = skelOf({ html }); }
        }
        else { const html = await this.sess.skeletonShot(); if (this.closed) return; const after = await this.sess.pageSig(); this.sess.skelSig = after === sig ? after : null; skel = this.sess.skelLast = skelOf({ html }); } // 拍的前后页面是同一副才记下：拍的中途变过的，下一回照旧再拍
      } catch (e) {
        if (this.closed) return;
        this.log('[collect] skeleton shot failed ' + this.page + ': ' + String((e && e.message) || e).slice(0, 80));
      }
      if (this.closed) return;
      this.emit(Object.assign({ type: 'collect-done', id: m.id, ok: true, settled: 'skel', path: this.sess.shotPath, ms: Date.now() - t0 }, skel ? { skel } : {}, fast ? { fast: true } : {}));
      return;
    }
    if (m.id === 0 && await this.sess.unchangedSinceShot()) {
      if (this.closed) return;
      this.emit({ type: 'collect-done', id: m.id, ok: true, settled: 'quiet', path: this.sess.shotPath });
      return;
    }
    if (m.id === 0 && m.now === true) { // 宿主说拍现在这一张（RBI_PRECHECK_NOW 开着时才说，见 edge/edge.js 的 collect）：页面动过也不等它静止，拍了就回。宿主拿它对骨架；对不上会照旧再要一次等静止的
      const shot = await this.shot();
      if (this.closed) return;
      this.emit(Object.assign({ type: 'dom-snapshot', path: shot.path }, pick(shot)));
      this.emit({ type: 'collect-done', id: m.id, ok: true, settled: 'now', path: shot.path });
      return;
    }
    // 先发一帧（宿主要了才做：collect 带 early，见文件开头）：和等着页面静止同时看——操作之后页面头一回变了、又稳了一会儿（见 lib/capture.js 的 changed），
    //   就先拍一张、标着 early 发出去，访客手上先动起来；然后照常等静止、拍停稳的那一张。
    //   页面在 EARLY_WAIT_MS 里没变、或者先静止了（停稳的那一张马上就到）：不拍，和没要一样，停稳的那一张也不为这个多等。
    //   先发的那一张不让停稳的那一张晚到多少：只是多拍一张的工夫
    const gate = { done: false };
    const settling = this.sess.settle(m.wait);
    let lastEarlyShot = null, moreSent = 0;
    if (m.early === true && typeof this.sess.changed === 'function') {
      const looking = Promise.resolve().then(() => this.sess.changed(EARLY_WAIT_MS, gate)).then((moved) => ({ moved }), () => ({ moved: false })); // 看的时候出了错：就当没变
      const first = await Promise.race([settling.then(() => null, () => null), looking]); // 先静止了：不等先发的那一张了
      if (first && first.moved) {
        const es = await this.shot();
        if (this.closed) return;
        lastEarlyShot = es;
        this.emit(Object.assign({ type: 'dom-snapshot', early: true, path: es.path }, pick(es)));
        if (Number.isInteger(m.more) && m.more > 0) {
          const extra = await this.moreFrames(settling, gate, m.more);
          if (extra && extra.shot) { lastEarlyShot = extra.shot; moreSent = extra.count; }
        }
      }
    }
    gate.done = true; // 不论哪一边先到：先发一帧这边不看了
    const settled = await settling;
    if (this.closed) return;
    const canReuseEarly = !!(lastEarlyShot && !this.sess.readyShot && typeof this.sess.unchangedSinceShot === 'function' && await this.sess.unchangedSinceShot());
    const shot = canReuseEarly ? lastEarlyShot : await this.shot();
    if (this.closed) return;
    const storageCaptured = this.captureStorage && typeof this.sess.readStorage === 'function' ? await this.sess.readStorage() : null;
    const checkpoint = this.dehydrate && typeof this.sess.captureCheckpoint === 'function' ? await this.sess.captureCheckpoint() : null;
    const extraSnap = Object.assign({}, storageCaptured ? { storageCaptured } : {}, checkpoint ? { checkpoint } : {}, this._cpRestored ? { checkpointRestored: true } : {});
    this._cpRestored = false;
    if (canReuseEarly && moreSent === 0) {
      this.emit(Object.assign({ type: 'dom-snapshot', path: shot.path, sameAsEarly: true }, pick(shot), extraSnap));
    } else {
      this.emit(Object.assign({ type: 'dom-snapshot', path: shot.path }, pick(shot), extraSnap));
    }
    this.emit({ type: 'collect-done', id: m.id, ok: true, settled, path: shot.path });
  }

  // 接着发（宿主要了才做：collect 带 more，见文件开头）：先发了一帧以后接着看——这一张之后页面又变了、又稳了一会儿（见 lib/capture.js 的 changed，
  //   拿刚拍的这一张当基准、不带“没有请求在途”的那一条：这一阵本来就是一段一段地发），再拍一张、标着 early、more 发出去；直到停稳的那一张要来了
  //   （settle 完了、这一边不再看），最多再发 extra 张。停稳的那一张不为这个多等：它先到就不看了，照旧
  async moreFrames(settling, gate, extra) {
    let last = null, count = 0;
    for (let n = 0; n < extra; n++) {
      const look = await Promise.race([settling.then(() => null, () => null), Promise.resolve().then(() => this.sess.changed(MORE_WAIT_MS, gate, true)).then((moved) => ({ moved }), () => ({ moved: false }))]); // 看的时候出了错：就当没变
      if (!look || !look.moved || this.closed) return { shot: last, count };
      const shot = await this.shot();
      if (this.closed) return { shot: last, count };
      last = shot; count++;
      this.emit(Object.assign({ type: 'dom-snapshot', early: true, more: true, path: shot.path }, pick(shot)));
    }
    return { shot: last, count };
  }

  emit(message) { if (this.onmessage) this.onmessage(message); }

  // 收掉：这一页连同它的上下文关掉，什么都不留。幂等。
  // keep：宿主说这一页留着（release 带 keep）——冻着留一小会儿，只交给同一个人的下一次收页（见 lib/engine.js 的 keep）。留不成照样关
  async close(keep) {
    if (this.closed) return;
    this.closed = true;
    const sess = this.sess;
    this.sess = null;
    if (sess) {
      const staying = keep && typeof sess.keep === 'function' ? await sess.keep().catch(() => false) : false;
      if (!staying) { try { await sess.close(); } catch (e) {} }
    }
    if (this.onclose) { const f = this.onclose; this.onclose = null; try { f(); } catch (e) {} }
  }
}

function pick(shot) { const m = {}; for (const k of SHOT_FIELDS) m[k] = shot[k]; return m; }

module.exports = { CaptureChannel };
