'use strict';
// 注入到受保护页面的辅助函数（在 Chromium 页面内执行）。
// 序列化 = 剥离 script/事件属性 + canvas→位图兜底 + 静态资源 URL 重写(/m 代理) ；路径 = 基于 body 的元素 children 索引
// 0.32.0：镜像是按访客留浏览器的那一会儿，这里还有滚动上报、属性改动的补丁、镜像树的观察和修补、历史记录钩子——收一页用不着，删掉了。
// 留下的：页面不绘制（省处理器，拍之前恢复）、画布的指令记录（序列化时位图兜底要用它记下的状态）、blob → data:、按元素编号和结构位置找元素、拍一张文档（snapshotReal）。
// 0.33.0：拍一张只算引擎读的那几样。旧镜像的布局对账候选、整页截图切条带（像素直出）、样式签名、滚动容器、body 的计算样式、样式诊断，都没有人读，删了。
function pageHelpers(config) {
return `(() => {
  // v0.144 不绘制：dom 模式下服务端没人看画面——访客的浏览器按同一份 DOM/CSS 自己渲染，服务端再画一遍、光栅化、
  // 合成全是白花的 CPU（实测一个内容很多的站点首页空转 0.29 核，GPU 进程占一半；根元素透明后 0.01 核）。做法是让页面根元素
  // 透明（opacity:0）：排版、点击命中、光标定位、焦点、IntersectionObserver、canvas 取像素都不受影响，只是不画。
  // 规则放在一张构造样式表里（不进 DOM），带 __xyNoPaint 标记——快照采集样式、样式集合签名都按标记跳过，不下发给访客。
  // 服务端截图前 window.__xy.setPaint(false) 临时恢复，截完 setPaint(true)。只装在顶层文档；幂等，重注入不重复装。
  // 不用 clip-path（实测省得更多）：它会让按坐标找元素落空——原生点击命中、光标定位、拖放全坏
  if (${config.noPaint === 'opacity' ? 'true' : 'false'}) {
    if (!window.__xyNoPaint) {
      const st = { sheet: null, on: false }; // on=页面正在正常绘制
      const RULE = 'html{opacity:0 !important}';
      st.apply = () => { if (!st.sheet) return; try { st.sheet.replaceSync(st.on ? '' : RULE); } catch (e) {} };
      window.__xySetPaint = (on) => { if (!st.sheet) return false; st.on = !on; st.apply(); return true; }; // 入参 on=不绘制
      window.__xyInstallNoPaint = () => {
        try {
          if (window.top !== window || !document.documentElement) return false;
          if (!st.sheet) {
            const sheet = new CSSStyleSheet();
            sheet.__xyNoPaint = true;
            const cur = document.adoptedStyleSheets;
            let ok = false;
            try { cur.push(sheet); ok = cur.includes(sheet); } catch (e) {} // 旧版 Chromium 只能整个数组换掉
            if (!ok) document.adoptedStyleSheets = [...cur, sheet];
            st.sheet = sheet;
          } else if (!document.adoptedStyleSheets.includes(st.sheet)) {
            // 页面整体替换了 adoptedStyleSheets（SPA 常见写法）：补回去
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, st.sheet];
          }
          st.apply();
          return true;
        } catch (e) { return false; }
      };
      window.__xyNoPaint = st;
    }
    if (!window.__xyInstallNoPaint() && !document.documentElement && window.top === window) {
      // 文档刚开始解析还没有根元素：等它出现再装（首帧之前就不画）
      const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); window.__xyInstallNoPaint(); } });
      mo.observe(document, { childList: true });
    }
  }
  // 藏起来、重新被看见的那两下不让页面知道（thawQuiet，见 lib/capture.js 的 quietWake）。引擎把这一页藏起来再冻住、解冻以后再让它被看见，
  //   浏览器照常给页面发 visibilitychange、focus、blur 这些事件——页面当作“访客切走了标签页、又切回来”，不少页面这时候去问数据。
  //   留着的页对访客来说一直开着：这两下是引擎带出来的。页面脚本跑之前先装这一道：window.__xyQuietWake 为真的那一小会儿，这几样事件不往下发。
  //   只拦浏览器自己发的（isTrusted）；页面自己派发的事件照旧。只装在顶层文档；幂等
  if (${config.thawQuiet ? 'true' : 'false'}) {
    if (!window.__xyWakeGuard) {
      window.__xyWakeGuard = true;
      window.__xyQuietWake = false;
      const WAKE_EVENTS = ['visibilitychange', 'focus', 'blur', 'pageshow', 'pagehide', 'resume', 'freeze', 'online', 'offline'];
      const quietWake = (e) => { if (window.__xyQuietWake && e.isTrusted) e.stopImmediatePropagation(); };
      for (const t of WAKE_EVENTS) window.addEventListener(t, quietWake, true);
    }
  }
  // canvas 2D 指令流（v0.14）：patch getContext——注入之后创建的 2d 上下文走
  // 绘制指令记录与远端重放（带宽远低于位图轮询，任意 DPR 清晰）。注入前已创建
  // 的上下文无法拦截，连同不可序列化参数（跨域图源/Path2D/滤镜）的画布一并回退
  // 到现有位图捕获。WebGL 始终走位图。必须在 __xy 守卫之前（patch 只装一次）。
  if (!window.__xyCanvasPatched && ${config.canvasStream ? 'true' : 'false'}) {
    window.__xyCanvasPatched = true;
    const XY_DRAW_METHODS = new Set(['clearRect', 'fillRect', 'strokeRect', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'arc', 'arcTo', 'rect', 'ellipse', 'quadraticCurveTo', 'bezierCurveTo', 'fill', 'stroke', 'clip', 'save', 'restore', 'translate', 'rotate', 'scale', 'setTransform', 'transform', 'drawImage', 'fillText', 'strokeText', 'setLineDash', 'roundRect', 'putImageData', 'createLinearGradient', 'createRadialGradient', 'createPattern']);
    const XY_SET_PROPS = new Set(['fillStyle', 'strokeStyle', 'lineWidth', 'font', 'globalAlpha', 'globalCompositeOperation', 'textAlign', 'textBaseline', 'lineJoin', 'lineCap', 'miterLimit', 'shadowColor', 'shadowBlur', 'shadowOffsetX', 'shadowOffsetY', 'lineDashOffset', 'direction', 'imageSmoothingEnabled']);
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      const ctx = origGetContext.call(this, type, attrs);
      try {
        // v0.83 引擎内部离屏画布豁免：序列化侧自建的合成画布（底色合成/
        // frame 条带）打了 __xySkipStream 标记——包装它们只会产生无宿主的
        // 幻影 canvas-ops 批次（客户端 mirrorFind 落空白丢流量，曾误判为
        // 批次 id 双账本）。页面自身画布不受影响
        if (this.__xySkipStream) return ctx;
        // v0.37 上下文类型记录：WebGL 族（无 preserveDrawingBuffer）合成后
        // 缓冲被清空，toDataURL 读回的是等长空白 PNG——tile 通道必须走截图。
        // 本 patch 经 evaluateOnNewDocument 先于一切页面脚本，覆盖全部上下文
        if (ctx && /webgl|webgpu/i.test(String(type))) this.__xyCtxGL = true;
        else if (ctx && String(type) === '2d') this.__xyCtx2d = true;
        // v0.80：worker 渲染画布标记——transferControlToOffscreen 后绘制发生在
        // worker 上下文（主线程补丁不可达），位图是其唯一正确车道；显名 why
        try {
          const origTC = HTMLCanvasElement.prototype.transferControlToOffscreen;
          if (origTC && !HTMLCanvasElement.prototype.__xyTC) {
            HTMLCanvasElement.prototype.__xyTC = true;
            HTMLCanvasElement.prototype.transferControlToOffscreen = function (...a2) {
              try { this.__xyOffscreenCtrl = true; } catch (e9) {}
              return origTC.apply(this, a2);
            };
          }
        } catch (eTC) {}
        // v0.78 WebGL 指令流：包一层 eavesdrop（原生执行不受影响，仅记录调用流），
        // 客户端用真实 WebGL 上下文按序重放——地球/3D 大屏原生画质原生帧率，
        // 代码不落地。与 2D 指令流同轨道（60ms 批量 / canvas-ops 上行 / 预算
        // 超限回退位图）。资源创建类指令进 journal（镜像重建后 reset 重放全量
        // 资源 + 近端 ring 恢复状态）；回读/扩展类调用触发 opaque 回退位图。
        if (${config.glStream ? 'true' : 'false'} && ctx && /webgl/i.test(String(type)) && !ctx.__xyPatched && window.__xy) {
          const canvas = this;
          try {
          const GL_BUDGET = ${config.glOpsBudget !== undefined && config.glOpsBudget !== null ? config.glOpsBudget : 2000000};
          const glType = String(type);
          const ids = new WeakMap();
          let nextId = 1;
          const resOps = [];
          const recent = [];
          let pending = [], flushT = null;
          const glBytesWin = [];
          const opaque = (why) => { try { canvas.__xyOpaque3d = true; canvas.__xyOpaqueWhy3d = why; } catch (e2) {} };
          const tag = (v) => { let t2 = ids.get(v); if (!t2) { t2 = 'o' + (nextId++); ids.set(v, t2); } return t2; };
          const b64 = (u8) => { let s2 = ''; for (let i = 0; i < u8.length; i += 0x8000) s2 += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s2); };
          const ser = (v) => {
            if (v === null || v === undefined) return v;
            const tt = typeof v;
            if (tt === 'number' || tt === 'boolean' || tt === 'string') return v;
            if (v instanceof Float32Array) return { __t: 'f32', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Int8Array) return { __t: 'i8', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Uint8Array) return { __t: 'u8', d: b64(v) };
            if (v instanceof Uint8ClampedArray) return { __t: 'u8', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Int16Array) return { __t: 'i16', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Uint16Array) return { __t: 'u16', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Int32Array) return { __t: 'i32', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Uint32Array) return { __t: 'u32', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof Float64Array) return { __t: 'f64', d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
            if (v instanceof ArrayBuffer) return { __t: 'ab', d: b64(new Uint8Array(v)) };
            if (v instanceof HTMLImageElement) {
              const src = v.currentSrc || v.src;
              if (!src || !/^data:|^https?:|^\\//.test(src)) { opaque('gl-img-src'); return null; }
              if (/^http/.test(src) && v.crossOrigin !== 'anonymous') { opaque('gl-img-xo'); return null; }
              return { __img: src };
            }
            if (v instanceof HTMLCanvasElement) { try { return { __img: v.toDataURL('image/png') }; } catch (e3) { opaque('gl-cv'); return null; } }
            if (v instanceof HTMLVideoElement || (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) || (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas)) { opaque('gl-src-kind'); return null; }
            if (v instanceof WebGLShader || v instanceof WebGLProgram || v instanceof WebGLBuffer || v instanceof WebGLTexture || v instanceof WebGLFramebuffer || v instanceof WebGLRenderbuffer || v instanceof WebGLUniformLocation) return '@' + tag(v);
            // v0.78：Blink 不按规范把 WebGL 接口挂 WebGLObject 继承链（
            // WebGLUniformLocation 实测 instanceof 全 false 落 unknown 兜底）——
            // 构造器名 WebGL* 前缀兜底一网打尽（VAO/Sampler/ActiveInfo/…）
            try { const cn2 = v.constructor && v.constructor.name; if (cn2 && cn2.indexOf('WebGL') === 0) return '@' + tag(v); } catch (e8) {}
            if (typeof WebGLVertexArrayObject !== 'undefined' && v instanceof WebGLVertexArrayObject) return '@' + tag(v);
            if (typeof WebGLSampler !== 'undefined' && v instanceof WebGLSampler) return '@' + tag(v);
            // v0.78：纯 JS 数组（three.js uniform3fv(loc,[x,y,z]) 等常态形态）
            // 此前落 gl-unknown 即刻 opaque（beacon 地球 454B 首块即停根因）。
            // JSON 原生可序列化；深度一层（嵌套罕见），上限防滥用
            if (Array.isArray(v)) {
              if (v.length > 4096) { opaque('gl-arr-big'); return null; }
              for (const x2 of v) { const t3 = typeof x2; if (t3 !== 'number' && t3 !== 'boolean' && t3 !== 'string') { opaque('gl-arr-kind:' + t3); return null; } }
              return v;
            }
            if (typeof WebGLQuery !== 'undefined' && v instanceof WebGLQuery) return '@' + tag(v);
            if (typeof WebGLSync !== 'undefined' && v instanceof WebGLSync) return '@' + tag(v);
            opaque('gl-unknown:' + Object.prototype.toString.call(v));
            return null;
          };
          // v0.78 资源数据指令：与创建类一并进 journal（reset 重放必需）。此前
          // journal 仅 MK——shaderSource/compile/link/bufferData/texImage2D 在
          // 无监听窗口（warm 期/重连前）发出即弃，reset 重放只有空壳对象
          //（program 未链接、uniform location=NULL、useProgram=1282 实测）
          // v0.78 绑定类也入 journal：bufferData/texImage2D 打在"当前绑定"上——绑定点
          // 本身（bindBuffer/bindTexture/activeTexture）若只在被丢弃的窗口里设置过，
          // journal 重放时数据 op 全部打到 null 绑定（bufferData=INVALID_OPERATION
          // 静默、索引/顶点全空、drawElements=1282 实测）。绑定是幂等状态设置，
          // 重复重放无害
          const GL_JOURNAL = { bindBuffer: 1, bindTexture: 1, activeTexture: 1, pixelStorei: 1, bindFramebuffer: 1, bindRenderbuffer: 1, bindVertexArray: 1, shaderSource: 1, compileShader: 1, attachShader: 1, detachShader: 1, linkProgram: 1, validateProgram: 1, bindAttribLocation: 1, bufferData: 1, bufferSubData: 1, texImage2D: 1, texSubImage2D: 1, texImage3D: 1, texStorage2D: 1, texStorage3D: 1, compressedTexImage2D: 1, compressedTexSubImage2D: 1, compressedTexImage3D: 1, compressedTexSubImage3D: 1, generateMipmap: 1, texParameterf: 1, texParameteri: 1, framebufferTexture2D: 1, framebufferTextureLayer: 1, framebufferRenderbuffer: 1, renderbufferStorage: 1, renderbufferStorageMultisample: 1, bindBufferBase: 1, bindBufferRange: 1, uniformBlockBinding: 1 };
          const MK = { createShader: 1, createProgram: 1, createBuffer: 1, createTexture: 1, createFramebuffer: 1, createRenderbuffer: 1, createVertexArray: 1, createSampler: 1, createQuery: 1, createTransformFeedback: 1, getUniformLocation: 1 };
          // v0.78：getExtension 移入 SKIP——three.js 初始化即探测各向异性等扩展
          //（KILL 会让每个 three.js 应用秒回退位图，beacon 实测）。扩展对象是
          // 上下文级能力探测非绘制状态：服务端原生执行返回原生对象、不记录；
          // 客户端重放端自身上下文的同名扩展在（常量一致），能力分支自然对齐
          const SKIP = { getExtension: 1, getError: 1, getParameter: 1, getShaderParameter: 1, getProgramParameter: 1, getShaderInfoLog: 1, getProgramInfoLog: 1, getShaderPrecisionFormat: 1, getSupportedExtensions: 1, isContextLost: 1, getFramebufferAttachmentParameter: 1, getRenderbufferParameter: 1, getBufferParameter: 1, getTexParameter: 1, getVertexAttrib: 1, getVertexAttribOffset: 1, getUniform: 1, getActiveUniform: 1, getActiveAttrib: 1, checkFramebufferStatus: 1, getQuery: 1, getQueryParameter: 1, getSyncParameter: 1, getInternalformatParameter: 1, getIndexedParameter: 1, getSamplerParameter: 1, getShaderSource: 1, isShader: 1, isProgram: 1, isBuffer: 1, isTexture: 1, isFramebuffer: 1, isRenderbuffer: 1, isVertexArray: 1, isEnabled: 1, getCanvas: 1, getContextAttributes: 1, makeXRCompatible: 1, getAttribLocation: 1, getUniformIndices: 1, getUniformBlockIndex: 1, getActiveUniformBlockParameter: 1, getActiveUniformBlockName: 1, getFragDataLocation: 1, getProgramBinary: 1 };
          const KILL = { readPixels: 1, fenceSync: 1, clientWaitSync: 1, waitSync: 1, getBufferSubData: 1 };
          const schedule = () => { if (!flushT) flushT = setTimeout(flush, 60); };
          const flush = () => {
            flushT = null;
            try {
              if (!pending.length) return;
              if (canvas.__xyOpaque3d || !window.__xyCanvasOps) { pending = []; return; }
              const cid = window.__xy.idOf(canvas);
              const mkB = (reset, ops) => ({ id: cid, reset: reset ? 1 : undefined, gl: glType, ops });
              if (canvas.__xyNeedReset3d) {
                canvas.__xyNeedReset3d = false;
                const all = resOps.concat(recent, pending);
                const chunks = [];
                let cur = [], size = 0;
                for (const op of all) {
                  const s3 = JSON.stringify(op).length;
                  if (size + s3 > 384 * 1024 && cur.length) { chunks.push(cur); cur = []; size = 0; }
                  cur.push(op); size += s3;
                }
                if (cur.length) chunks.push(cur);
                for (let ci = 0; ci < chunks.length; ci++) window.__xyCanvasOps([mkB(ci === 0, chunks[ci])]);
                recent.length = 0;
              } else {
                if (GL_BUDGET > 0) {
                  const now = Date.now();
                  glBytesWin.push({ t: now, b: JSON.stringify(pending).length });
                  while (glBytesWin.length && now - glBytesWin[0].t > 10000) glBytesWin.shift();
                  let tot = 0;
                  for (const x of glBytesWin) tot += x.b;
                  if (tot > GL_BUDGET) { canvas.__xyBudgetHot = Date.now(); opaque('gl-rate-budget'); pending = []; return; }
                }
                window.__xyCanvasOps([mkB(false, pending)]);
              }
              for (const op of pending) recent.push(op);
              if (recent.length > 3000) recent.splice(0, recent.length - 3000);
            } catch (e4) {}
            pending = [];
          };
          const proto = Object.getPrototypeOf(ctx);
          // 描述符遍历 + 原型链爬升：proto[k] 属性访问会触发非 lenient-this 的
          // getter（canvas/drawingBufferWidth，receiver 必须是上下文实例）=
          // Illegal invocation（@k:canvas 实测）；d.value 仅数据属性（方法），
          // getter 永不触碰。WebGL2 的 1.0 方法在父原型，须逐级包全
          for (let pl = proto; pl && pl !== Object.prototype; pl = Object.getPrototypeOf(pl)) {
            for (const k of Object.keys(pl)) {
            const dd = Object.getOwnPropertyDescriptor(pl, k);
            if (!dd || typeof dd.value !== 'function') continue;
            const orig = dd.value;
            try {
              ctx[k] = function (...args) {
                try {
                  if (!canvas.__xyOpaque3d && !KILL[k]) {
                    // v0.78：MK 创建类豁免泛 get* 跳过——getUniformLocation 是
                    // 唯一需记录的 get*（uniform 句柄下发），此前被误杀 → location
                    // 永缺 → uniform*(null)=INVALID_OPERATION → 恒等矩阵静止球
                    if (!SKIP[k] && (MK[k] || !(k.charAt(0) === 'g' && k.indexOf('get') === 0))) {
                      const sargs = args.map(ser);
                      if (!canvas.__xyOpaque3d) {
                        if (MK[k]) {
                          const res = orig.apply(ctx, args);
                          if (res !== null && res !== undefined) {
                            const op = [k].concat(sargs, ['$$' + tag(res)]);
                            resOps.push(op);
                            pending.push(op);
                            schedule();
                          }
                          return res;
                        }
                        const opN = [k].concat(sargs);
                        if (GL_JOURNAL[k]) resOps.push(opN);
                        pending.push(opN);
                        // v0.78 布局对齐：两端 GL 实现的 attribute location 分配可
                        // 不同（服务端 GPU vs 访客端 SwiftShader）——vertexAttribPointer
                        // 的索引语义会错位（drawElements=1282 实测）。link 后枚举
                        // active attribs 下发布局表，客户端 bindAttribLocation 对齐
                        // 后重链，布局以服务端为唯一真相源
                        if (k === 'linkProgram') {
                          try {
                            const prog = args[0];
                            const nA = ctx.getProgramParameter(prog, ctx.ACTIVE_ATTRIBUTES) || 0;
                            const table = [];
                            for (let ai = 0; ai < nA; ai++) {
                              const info = ctx.getActiveAttrib(prog, ai);
                              if (info && info.name) table.push([info.name, ctx.getAttribLocation(prog, info.name)]);
                            }
                            const opA = ['__xyAttribs', ser(prog), table];
                            resOps.push(opA);
                            pending.push(opA);
                          } catch (eA) {}
                        }
                        schedule();
                      }
                    }
                  } else if (KILL[k] && !canvas.__xyOpaque3d) {
                    opaque('gl-' + k);
                  }
                } catch (e5) {}
                return orig.apply(ctx, args);
              };
            } catch (e6) {}
            }
          }
            canvas.__xyStream3d = true;
            canvas.__xyNeedReset3d = true;
            ctx.__xyPatched = true;
          } catch (eGL) {}
        }
        if (type === '2d' && ctx && !ctx.__xyPatched && window.__xy) {
          const canvas = this;
          const gradients = [];
          let pending = [];
          let flushTimer = null;
          // v0.78 2D journal：与 GL 通道同构——加载期/无客户端窗口期的绘制历史
          // 留存（早注入后 legacy 画布也走流，无 journal 则镜像端空白画布）。
          // 溢出（>1024 ops / 512KB）标记 Lost：流式照常（增量），但 reset 场景
          //（重建/首客户端）回退位图（截断态不可重放）
          const journal = [];
          let jBytes = 0;
          // v0.29：指令流字节预算——持续重绘画布（SOC 大屏实测 ~1MB/s 全量指令流）
          // 在预算内走矢量重放（静止零流量），超预算转位图捕获（region clip +
          // 帧差 + 指数退避，带宽封顶）。滚动 10s 窗口，预算 0 = 不限制。
          const OP_BUDGET = ${config.canvasOpsBudget !== 0 ? config.canvasOpsBudget : 0};
          const opWindow = []; // [{t, bytes}]
          const opaque = (why) => { try { canvas.__xyOpaque2d = true; canvas.__xyOpaqueWhy = why; } catch (e) {} };
          const ser = (v, depth) => {
            if (v === null || v === undefined) return v;
            const t2 = typeof v;
            if (t2 === 'number' || t2 === 'boolean' || t2 === 'string') return v;
            if (Array.isArray(v)) return depth > 2 ? (opaque('array-depth'), null) : v.map(x => ser(x, depth + 1));
            if (v instanceof CanvasGradient) {
              const g = v.__xyG;
              return (g === undefined) ? (opaque('grad-no-id'), null) : '@g' + g;
            }
            if (v instanceof HTMLImageElement || v instanceof HTMLCanvasElement) {
              try {
                if (v instanceof HTMLImageElement) {
                  const src = v.currentSrc || v.src;
                  if (!src || !/^data:|^https?:|^\\//.test(src)) { opaque('img-src'); return null; }
                  if (/^http/.test(src) && v.crossOrigin !== 'anonymous') { opaque('img-crossorigin'); return null; }
                  return { __img: src };
                }
                return { __img: v.toDataURL('image/png') };
              } catch (e) { opaque('img-throw'); return null; }
            }
            if (v instanceof ImageData) {
              try {
                let bin = '';
                const d8 = v.data;
                for (let i = 0; i < d8.length; i += 0x8000) bin += String.fromCharCode.apply(null, d8.subarray(i, i + 0x8000));
                return { __imgd: { w: v.width, h: v.height, b64: btoa(bin) } };
              } catch (e) { opaque('imgd-throw'); return null; }
            }
            opaque('unknown:' + Object.prototype.toString.call(v));
            return null;
          };
          // v0.82：2D flush 具名化——v0.78 起本块末尾引用了 GL 块作用域的
          // flush（ReferenceError 被 try 吞掉），__xyFlush2d 从未赋值成功，快照
          // 门禁的 600ms 补发定时器永远空转：静态画布（加载期画一次即停）在首镜像
          // 重建后恒空白；动态画布靠 push 的 60ms 自动 flush 存活才未暴露
          const flush2d = () => {
              flushTimer = null;
              try {
                if ((pending.length || canvas.__xyNeedReset) && window.__xyCanvasOps && !canvas.__xyOpaque2d) {
                  const useReset = !!canvas.__xyNeedReset;
                  if (useReset && canvas.__xyJournalLost) {
                    // 历史不可完整重放：reset 场景回退位图（镜像 canvas→img，
                    // tile 通道保鲜）；已在线客户端不受影响（增量流照常）
                    canvas.__xyBudgetHot = Date.now();
                    opaque('journal-lost');
                  } else {
                    const payloadOps = useReset ? journal.slice() : pending;
                    if (OP_BUDGET > 0) {
                      const now = Date.now();
                      opWindow.push({ t: now, bytes: JSON.stringify([{ id: window.__xy.idOf(canvas), ops: payloadOps }]).length });
                      while (opWindow.length && now - opWindow[0].t > 10000) opWindow.shift();
                      let total = 0;
                      for (const x of opWindow) total += x.bytes;
                      if (total > OP_BUDGET) { canvas.__xyBudgetHot = Date.now(); opaque('rate-budget'); }
                    }
                    // 超预算即停发指令流：位图捕获接管该画布（listCanvases 对
                    // __xyOpaque2d 放行），镜像侧 canvas→img 原位替换后走 tile 通道
                    if (!canvas.__xyOpaque2d) window.__xyCanvasOps([{ id: window.__xy.idOf(canvas), reset: useReset ? 1 : undefined, ops: payloadOps }]);
                  }
                }
                canvas.__xyNeedReset = false;
              } catch (e) {}
              pending = [];
          };
          const schedule2d = () => { if (!flushTimer) flushTimer = setTimeout(flush2d, 60); };
          const push = (op) => {
            // v0.58 自引用防漏：捕获路径的离屏合成 canvas（底色合成 drawImage）
            // 指令在挂起期不采集——实测每拍 drawImage 携带整帧位图序列化上行，
            // 50s 灌 11MB 无效 canvas-ops（客户端重放一张无宿主的合成图）
            if (window.__xyOpsSuspend) return;
            pending.push(op);
            if (!canvas.__xyJournalLost) {
              try {
                journal.push(op);
                jBytes += JSON.stringify(op).length;
                if (journal.length > 1024 || jBytes > 524288) { canvas.__xyJournalLost = true; journal.length = 0; jBytes = 0; }
              } catch (e9) {}
            }
            // 预算翻转后的持续绘制尝试持续续期 hot：定时器驱动（无 rAF）的重绘
            // 画布靠此保持位图捕获不冻结（rAF 门对 hot 画布放行）
            try { if (canvas.__xyOpaque2d && canvas.__xyOpaqueWhy === 'rate-budget') canvas.__xyBudgetHot = Date.now(); } catch (e) {}
                        schedule2d();
          };
          // 不用 Proxy 包装上下文（原生 brand check/内部路径会崩渲染进程）：
          // 直接在实例上替换绘制方法（bind 原实现，this 恒为原生对象）与
          // 拦截样式属性赋值（实例级访问器遮蔽原型访问器）。
          for (const m of XY_DRAW_METHODS) {
            const orig = ctx[m];
            if (typeof orig !== 'function') continue;
            ctx[m] = function (...args) {
              try {
                if (m === 'createLinearGradient' || m === 'createRadialGradient') {
                  const result = orig.apply(ctx, args);
                  // 渐变定义与色标都作为指令下发（客户端同序重建），返回值携带索引供样式引用
                  const idx = gradients.push({ m, a: args.map(x => ser(x, 0)) }) - 1;
                  push([m].concat(args.map(x => ser(x, 0))));
                  try {
                    result.__xyG = idx;
                    const origACS = result.addColorStop.bind(result);
                    result.addColorStop = function (off, col) {
                      try { push(['__ac', idx, ser(off, 0), ser(col, 0)]); } catch (e) {}
                      return origACS(off, col);
                    };
                  } catch (e) { opaque('grad-expando'); }
                  return result;
                }
                if (m === 'createPattern') {
                  opaque('pattern');
                  return orig.apply(ctx, args);
                }
                push([m].concat(args.map(x => ser(x, 0))));
              } catch (e) {}
              return orig.apply(ctx, args);
            };
          }
          for (const p2 of XY_SET_PROPS) {
            // 样式属性是原型访问器：用原型描述符读写原生值（own defineProperty
            // 遮蔽后不能再 ctx[p2]= 赋值——会递归触发自己的 setter）
            const proto = Object.getPrototypeOf(ctx);
            const d = Object.getOwnPropertyDescriptor(proto, p2) || Object.getOwnPropertyDescriptor(ctx, p2);
            Object.defineProperty(ctx, p2, {
              configurable: true,
              get() { return (d && d.get) ? d.get.call(ctx) : ctx['__xyV_' + p2]; },
              set(value) {
                try { push(['$' + p2, ser(value, 0)]); } catch (e) {}
                if (d && d.set) d.set.call(ctx, value);
                else { ctx['__xyV_' + p2] = value; }
              },
            });
          }
          canvas.__xyStream2d = true;
          canvas.__xyNeedReset = true;
          try { canvas.__xyFlush2d = schedule2d; } catch (e10) {}
          ctx.__xyPatched = true;
          return ctx;
        }
      } catch (e) {}
      return ctx;
    };
  }
  if (window.__xy) return;
  // 这两个占位在生成脚本时都换成源站的源（lib/engine.js）。页面自己的源站就是它：资源地址改写成短式 /m/<路径>；
  // 文档来自别的源时改写成 /m/o/<b64url(源)>，宿主按那一段认出是哪个源（仓库里的边缘：指回本站源站的按短式给，别的源的资源不代理）
  const ORIGIN_PREFIX = "__XY_ORIGIN_PREFIX__";
  const DEFAULT_PREFIX = "__XY_DEFAULT_PREFIX__";
  const M_BASE = (location.origin === DEFAULT_PREFIX) ? '/m' : '/m/o/' + btoa(location.origin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  // 节点 ID 登记（v0.12）：id 与 DOM 位置解耦——元素移动/插入/删除后 id 不变。参考 rrweb Mirror 的双向映射思路重写。
  // 现在用 id 的地方：拍一张的时候给每个元素盖章（data-xy-id），回放操作按编号找元素（find）；path（children 索引串）是另一个办法。
  // 编号按第一次盖章的次序发。别改发编号的次序：旧页面上带来的编号会指到别的元素上。
  const XY_ID2NODE = new Map();
  const XY_NODE2ID = new WeakMap();
  const XY_CLK_NODES = new WeakSet();
  try {
    const _xyOrigAddEvt = EventTarget.prototype.addEventListener;
    if (typeof _xyOrigAddEvt === 'function' && !_xyOrigAddEvt.__xyHooked) {
      const _xyWrappedAdd = function (type, listener, opts) {
        if (this && this.nodeType === 1 && (type === 'click' || type === 'mousedown' || type === 'pointerdown' || type === 'dblclick')) {
          try { XY_CLK_NODES.add(this); } catch (e) {}
        }
        return _xyOrigAddEvt.call(this, type, listener, opts);
      };
      _xyWrappedAdd.__xyHooked = true;
      EventTarget.prototype.addEventListener = _xyWrappedAdd;
    }
  } catch (e) {}
  const XY_INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'SUMMARY', 'OPTION', 'SELECT', 'INPUT', 'TEXTAREA', 'LABEL']);
  const XY_INTERACTIVE_ROLES = /^(?:button|tab|menuitem|menuitemcheckbox|menuitemradio|link|option|treeitem|checkbox|switch|radio|combobox|listbox|slider|spinbutton|row|gridcell)$/i;
  const XY_ROOT_IDS = new Set(['root', 'app', '__next', '__nuxt', 'main-app']);
  function isLiveClickable(ln) {
    if (!ln || ln.nodeType !== 1) return false;
    const tag = String(ln.tagName || '').toUpperCase();
    if (tag === 'HTML' || tag === 'BODY') return false;
    if (XY_INTERACTIVE_TAGS.has(tag)) return false;
    if (ln.hasAttribute && (ln.hasAttribute('onclick') || ln.hasAttribute('tabindex'))) return false;
    const role = ln.getAttribute && String(ln.getAttribute('role') || '');
    if (role && XY_INTERACTIVE_ROLES.test(role)) return false;
    if (typeof ln.onclick === 'function') return true;
    const idLow = String(ln.id || '').toLowerCase();
    if (!XY_ROOT_IDS.has(idLow) && XY_CLK_NODES.has(ln)) {
      // Exclude framework mount roots (direct body wrapper) & multi-control delegated layout containers
      const isBodyRoot = ln.parentElement === document.body && (tag === 'DIV' || tag === 'MAIN' || tag === 'SECTION');
      const isDelegatedLayout = (tag === 'DIV' || tag === 'MAIN' || tag === 'SECTION') && ln.querySelectorAll && ln.querySelectorAll('button,a,input').length >= 3;
      if (!isBodyRoot && !isDelegatedLayout) return true;
    }
    try {
      const keys = Object.keys(ln);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$')) {
          const pr = ln[k];
          if (pr && (typeof pr.onClick === 'function' || typeof pr.onMouseDown === 'function' || typeof pr.onPointerDown === 'function' || typeof pr.onDoubleClick === 'function')) return true;
        } else if (k === '_vei' && ln[k] && (ln[k].onClick || ln[k].onMousedown || ln[k].onPointerdown)) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }
  let XY_NEXT_ID = 1;
  function idOf(node) {
    if (!node || node.nodeType !== 1) return undefined;
    // v0.81 跨上下文单一账本：节点 expando 作为 id 唯一真源——模块级 Map
    // 在多份注入上下文间是独立账本（热页接管场景实测 canvas-ops 批次 id 与
    // 快照 stamp id 错位 20/21 vs 10/19）；expando 挂在共享的 DOM 节点上
    // 天然跨上下文一致，各上下文 Map 仅作反查缓存
    let id = node.__xyNid;
    if (id === undefined) {
      id = node.__xyNid = XY_NEXT_ID++;
      XY_NODE2ID.set(node, id);
      XY_ID2NODE.set(id, node);
    }
    return id;
  }
  // 源站同源 URL → 宿主的资源入口（/m/…）。base 缺省按当前文档解析；返回 null 表示不改写
  // （data:/blob:/第三方绝对地址——与历史行为一致；第三方资源宿主不代理，仓库里的边缘净化时去掉）
  function toProxyUrl(v, base) {
    if (!v || /^(data:|blob:|#|mailto:|tel:|javascript:|about:)/i.test(v)) return null;
    if (/^\\/\\//.test(v) && !${config.protoUrls ? 'true' : 'false'}) return null;
    try {
      const u = new URL(v, base || location.href);
      if (u.origin !== location.origin) return null;
      // #后面的留着：雪碧图里选哪一个图标（<use href="icons.svg#i">）、视频从哪一刻放，都写在#后面。取资源时浏览器不带它，
      // 宿主的清单、资源入口也只看#前面的。从根写起的地址（/icons.svg#i）一直是整串留着，别的写法却把它丢了
      return M_BASE + u.pathname + u.search + u.hash;
    } catch (e) { return null; }
  }
  // DOM 区域不再截图。文字、表格列、空盒子由镜像文档自己画。
  // 位图只留给 canvas 与 video（另一条捕获清单，不走这个谓词）。
  // v0.168 谓词跟着开关走（config.elbit，缺省关——见 lib/options.js）。此前这里写死 false：文档与选项都说缺省开，
  // 实际上宿主要开也开不了；声明式 closed shadow 宿主（<template shadowrootmode="closed">，解析器直接挂载、引用截获不到）
  // 的内容没有别的路能到访客，镜像是空盒子。显式开之后按下面的条件认“空且透明的盒子”
  const __xyElbitOn = ${config.elbit === true ? 'true' : 'false'};
  window.__xyElbitPred = __xyElbitOn ? ((el) => {
    try {
      if (!el || el.nodeType !== 1) return false;
      const T = el.tagName;
      if (T === 'CANVAS' || T === 'IMG' || T === 'INPUT' || T === 'TEXTAREA' || T === 'SELECT' || T === 'IFRAME' || T === 'VIDEO' || T === 'AUDIO' || T === 'BR' || T === 'HR') return false;
      // v0.37 SVG 一律原生序列化（矢量直投）：SVG 形状（path/circle…）是叶子
      // 会被位图化——高 DPR 发虚 + 每个图标白烧 tile 捕获。ownerSVGElement
      // 命中所有 SVG 后代；<svg> 本身因有子元素自然不满足
      if (el.ownerSVGElement || T === 'SVG') return false;
      if (el.shadowRoot) return false;
      if (window.__xyClosedRoots && window.__xyClosedRoots.has(el)) return false;
      if (el.children.length || el.textContent.trim()) return false;
      const r = el.getBoundingClientRect();
      // 尺寸窗口：≥16px 的 UI 级盒子；>400px 排除虚拟表格/列表的巨型空列容器
      // v0.91: 曾放宽到 3000px——/projects 表格 8 根 1910px 空列被整列铺 PNG 位图
      // （5-50KB/列），每 5s 轮询全列重捕 = 持续闪烁 + canvas-tile 流量大头；
      // elbit 本意是 closed-shadow 小组件兜底，巨型空盒内容走普通补丁通道即可
      if (r.width < 16 || r.height < 16 || r.height > 400) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      return cs.backgroundColor === 'rgba(0, 0, 0, 0)' && cs.backgroundImage === 'none' && (cs.borderTopStyle === 'none' || cs.borderTopWidth === '0px');
    } catch (e) { return false; }
  }) : (() => false);
  // v0.37 位图 holdback：canvas 位图槽位（页面绝对坐标+尺寸）→ 最近一帧非空白
  // 位图。源站图表库（ECharts 等）周期性 dispose+reinit：新画布创建到数据绘制
  // 之间有 0.5-2s 空白窗，快照恰落窗内会把"空白位图"烘焙进镜像且 tile 迟到
  // （实测仪表盘大图表反复闪黑）。序列化时空白槽回放上一好帧，真值仍由 tile
  // 通道按 id 后续覆盖（sig 变化即推），显示连续性由本缓存兜底。
  window.__xyCanvasSlotKey = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return Math.round(r.x + window.scrollX) + ',' + Math.round(r.y + window.scrollY) + ',' + Math.round(r.width) + ',' + Math.round(r.height);
    } catch (e) { return null; }
  };
  window.__xyCanvasLastGood = new Map();  // slotKey -> dataURL
  // 空白烘焙槽 → 真值捕获截止时刻。一次性标记会被空白窗第一拍（仍空白）消耗，
  // 图表绘制后 rAF 常已停转→捕获停摆（实测 29s 空洞）。10s 窗口内每拍保持
  // 优先捕获，sig 去重保证不发重复流量
  window.__xyCanvasUrgent = new Map();    // slotKey -> expireTs
  // v0.38 blob: → data: 内联（快照前调用）。预算按页面生命周期累计（导航后
  // 注入脚本重建自然清零）；同一 blob 属性只转换一次（改写后不再是 blob: 前缀）
  window.__xyBlobBudget = { bytes: 0, n: 0 };
  window.__xyResolveBlobs = async () => {
    if (!document.body || window.__xyBlobBudget.n >= 40) return;
    const jobs = [];
    const collect = (root) => {
      try {
        for (const el of root.querySelectorAll('[src^="blob:"], [href^="blob:"], [poster^="blob:"]')) {
          for (const attr of ['src', 'href', 'poster']) {
            const v = el.getAttribute(attr);
            if (v && v.indexOf('blob:') === 0) jobs.push([el, attr, v]);
          }
          if (jobs.length >= 40) return;
        }
      } catch (e) {}
    };
    collect(document.body);
    try { for (const sr of window.__xyShadowRoots ? window.__xyShadowRoots() : []) collect(sr); } catch (e) {}
    for (const [el, attr, v] of jobs) {
      try {
        if (!el.isConnected || el.getAttribute(attr) !== v) continue;
        window.__xyBlobBudget.n++;
        const res = await fetch(v);
        const buf = await res.arrayBuffer();
        // MIME 判定：Response.type 是 basic/cors 元数据不是 MIME（实测踩坑）——
        // blob: 响应的 content-type 头由 Chromium 按 Blob.type 填；缺失按不可
        // 承载处理（保守剥离，绝不盲内联）
        const type = ((res.headers && res.headers.get('content-type')) || '').split(';')[0].toLowerCase();
        const carriable = /^(image|font)\\//.test(type) || type.indexOf('font') >= 0;
        if (!carriable || buf.byteLength > 786432 || window.__xyBlobBudget.bytes + buf.byteLength > 6291456) {
          el.removeAttribute(attr);
          continue;
        }
        window.__xyBlobBudget.bytes += buf.byteLength;
        let bin = '';
        const bytes = new Uint8Array(buf);
        for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        el.setAttribute(attr, 'data:' + type + ';base64,' + btoa(bin));
      } catch (e) { try { el.removeAttribute(attr); } catch (e2) {} }
    }
  };
  // v0.176 节点所在文档的基址：同源内嵌框架里的节点按框架文档自己的地址解析相对地址（含它的 <base href>）——
  // 此前一律按顶层页面的地址，框架文档不在同一个目录时图、样式表、链接全部指错。about:blank / about:srcdoc 的
  // 框架文档按规范继承父文档的地址；顶层文档照旧按页面地址。
  function docBaseOf(node, fallback) {
    try {
      const d = node && node.ownerDocument;
      if (d && d !== document) {
        const u = d.baseURI || (d.location && d.location.href) || '';
        return (u && !/^about:/.test(u)) ? u : (fallback || location.href);
      }
    } catch (e) {}
    return fallback || location.href;
  }
  // 跨源资源的 /m/o 写法（编码与 M_BASE 一致）；同源的返回 null
  function crossProxyHrefOf(h, base) {
    try {
      const a = new URL(h, base || location.href);
      if (a.origin === location.origin) return null;
      return '/m/o/' + btoa(a.origin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '') + a.pathname + a.search;
    } catch (e) { return null; }
  }
  // v0.176 一个文档的样式表按文档序汇成一段文本，给内嵌框架的 srcdoc 用：<style> 原样；<link rel="stylesheet"> 取浏览器
  // 已经解析进来的规则（cssRules 的 cssText），url() 按每张表自己的地址改写，同源的 @import 递归展开（深度 ≤3），
  // 带 media 的包进 @media。跨源又读不到的（对方不带 CORS）——整张表、或表里的某条 @import——换成指向 /m/o 代理的
  // 一条 @import；@import 只能排在样式表的开头，所以统一放在最前面（此前这种样式表整个是丢的）。
  // 引擎自己的宽限期暂停样式不是源站样式，不进。
  function frameStylesText(doc, base) {
    let out = '', head = '';
    const proxyImport = (href, from) => { const p = crossProxyHrefOf(href, from || base); if (p) head += '@import url("' + p + '");\\n'; };
    // 一张表的规则文本：url() 已按这张表的地址改写；@import 展开进来的规则属于另一张表，按那一张的地址改写
    const rulesText = (rules, sheetHref, depth) => {
      let s = '';
      for (const r of rules) {
        if (r.type === 3) { // @import
          let inner = null; try { inner = r.styleSheet ? r.styleSheet.cssRules : null; } catch (e) { inner = null; }
          let abs = sheetHref; try { abs = new URL(r.href, sheetHref).href; } catch (e) {}
          if (inner && inner.length && depth < 3) s += rulesText(inner, abs, depth + 1) + '\\n';
          else proxyImport(abs, abs);
          continue;
        }
        s += r.cssText + '\\n';
      }
      return cssUrlRewrite(s, sheetHref);
    };
    for (const n of doc.querySelectorAll('style, link[rel~="stylesheet"]')) {
      try {
        if (n.id === 'xy-grace-pause') continue;
        if (n.tagName === 'STYLE') { out += (n.textContent || '') + '\\n'; continue; }
        if (n.disabled) continue;
        const href = n.href;
        if (!href) continue;
        let rules = null;
        try { rules = n.sheet ? n.sheet.cssRules : null; } catch (e) { rules = null; }
        const media = (n.media && n.media.length) ? '@media ' + [...n.media].join(', ') + ' { ' : '';
        if (rules && rules.length) out += media + rulesText(rules, href, 0) + (media ? ' }' : '') + '\\n';
        else if (!rules) proxyImport(href, base);
      } catch (e) {}
    }
    return head + out;
  }
  function fixUrl(v, base) {
    // v0.36 安全：javascript: 一律剥离（镜像内容视为不可信输入；此前放行 =
    // 客户端 XSS 载体——<a href="javascript:..."> 会在访客域执行）
    if (/^\\s*javascript:/i.test(v || '')) return null; // 模板字面量：\\s 才产出运行时 \s
    if (!v || /^(data:|blob:|#|mailto:|tel:|about:)/i.test(v)) return v;
    if (v.startsWith('//')) { if (!${config.protoUrls ? 'true' : 'false'}) return v; const pp = toProxyUrl(v, base || location.href); return pp === null ? v : pp; }
    if (v.startsWith('/')) return M_BASE + v;
    if (v.startsWith(ORIGIN_PREFIX)) return M_BASE + v.slice(ORIGIN_PREFIX.length);
    // 相对路径（pic.png、./a/b.png）：按当前文档解析后走代理——站点静态资源大量
    // 使用相对地址，不改写则客户端按镜像源解析直接 404
    const p = toProxyUrl(v, base || location.href);
    return p === null ? v : p;
  }
  // srcset/imagesrcset 多候选（"a.png 1x, b.png 2x"）：逐候选改写，描述符保留
  // v0.140 这里的空白匹配原先写的是单反斜杠：本文件是模板字符串的正文，单反斜杠在运行时被吃掉，
  // /\\s/ 实际变成 /s/——每个候选地址被从第一个字母 s 处切开（https://… 正好在 "http|s://" 处断开），
  // 前半截当相对路径接上代理前缀、后半截原样拼回，得到 /m/…/https://cdn.example/x.avif 这种畸形地址，
  // 代取 404。<picture><source srcset="https://cdn…"> 的图片因此整张裂开（苹果首页 50 张只剩 4 张、
  // Vue 中文站 33 张赞助商图全裂）。同站路径只是碰巧拼回原样才没暴露
  function fixSrcset(v, base) {
    if (!v) return v;
    return v.split(',').map((part) => {
      const t = part.trim();
      if (!t) return '';
      const sp = t.search(/\\s/);
      const u = sp < 0 ? t : t.slice(0, sp);
      const rest = sp < 0 ? '' : t.slice(sp);
      const fixed = fixUrl(u, base);
      return fixed === u ? t : fixed + rest;
    }).filter(Boolean).join(', ');
  }
  // CSS 文本内 url(...) 改写（字体/背景图）。相对 url() 按其所属样式表地址解析
  // （link 内相对路径相对 css 文件而非页面），随后统一走 /m 代理——否则客户端按
  // 自己的源解析，webfont/背景图 404 回退默认字体，观感即"颜色不一样"。
  // image-set("x.png" 1x) 用引号串而非 url()，二次扫描覆盖（含 -webkit- 前缀）。
  function cssUrlRewrite(cssText, cssBase) {
    let out = String(cssText).replace(/url\\(\\s*(['"]?)([^'")]+)\\1\\s*\\)/g, (whole, q, u) => {
      const p = toProxyUrl(u, cssBase);
      return p === null ? whole : 'url(' + q + p + q + ')';
    });
    out = out.replace(/(image-set\\(|-webkit-image-set\\()\\s*(['"])([^'"]+)\\2/g, (whole, fn, q, u) => {
      const p = toProxyUrl(u, cssBase);
      return p === null ? whole : fn + ' ' + q + p + q;
    });
    return out;
  }
  // 防抓取编码：文本码点 -> 会话 PUA 置换码点（混淆字体双映射回原字形渲染）。
  // 目标码点在补充平面（0xF0000+），源域全 BMP；域外字符原样透传。
  function encStr(s) {
    const M = window.__xyObfMap;
    if (!M || !s) return s;
    let out = '', hit = false;
    for (let i = 0; i < s.length; i++) {
      const t = M[s.charCodeAt(i)];
      if (t !== undefined) { out += String.fromCodePoint(t); hit = true; }
      else out += s[i];
    }
    return hit ? out : s;
  }
  const REDACT_ATTRIBUTES = new Set(${JSON.stringify(config.redactAttributes)});
  const MASK_INPUT_TYPES = new Set(${JSON.stringify([...config.maskInputTypes])});
  // v0.176 base：节点所在文档的地址（见 docBaseOf）。缺省是页面地址——顶层文档的调用点不用改
  function stripAttributes(el, base) {
    const b = base || location.href;
    for (const a of [...el.attributes]) {
      if (REDACT_ATTRIBUTES.has(a.name.toLowerCase())) { el.removeAttribute(a.name); continue; }
      if (/^on/i.test(a.name) || a.name === 'srcdoc' || a.name === 'formaction') { el.removeAttribute(a.name); continue; }
      // 零明文收口：aria-*/title/alt 是纯文本载体（无视觉作用），一并剥离
      if (/^(aria-(label|placeholder|description|roledescription|valuetext)|title|alt)$/i.test(a.name)) { el.removeAttribute(a.name); continue; }
      if (a.name === 'placeholder' && window.__xyObfMap && a.value) {
        try { el.setAttribute('placeholder', encStr(a.value)); } catch (e) {}
        continue;
      }
      if (a.name === 'srcset' || a.name === 'imagesrcset') {
        try { el.setAttribute(a.name, fixSrcset(a.value, b)); } catch (e) {}
        continue;
      }
      // v0.75 改写补漏：style 属性里的 url()（内联背景图）此前完全不在改写面
      // ——相对路径在客户端按镜像壳解析必 404，背景图静默丢失。cssUrlRewrite
      // 按当前文档基址解析后走 /m 代理，与样式表同规则。
      if (a.name === 'style' && a.value && a.value.indexOf('url(') >= 0) {
        try { el.setAttribute('style', cssUrlRewrite(a.value, b)); } catch (e) {}
        continue;
      }
      // xlink:href 同为 SVG javascript: 载体，一并处理；fixUrl 返回 null = 剥离
      if (a.name === 'href' || a.name === 'src' || a.name === 'action' || a.name === 'poster' || a.name === 'xlink:href') {
        // v0.96: A/AREA 的 href 是业务路由不是静态资产——此前被 fixUrl 改写成
        // /m/<path>（资产代理命名空间）。点击拦截正常时 preventDefault 走 SPA
        // 转发无碍；拦截一旦失效（合成事件 cancelable=false / 边缘时序），顶层
        // 浏览器跟随改写 href 导航到 /m/<route>，资产代理拒绝 text/html 返回
        // 403 "asset allowlist"——镜像壳整个死亡，用户卡在空白 403 页（某大屏站点
        // 侧栏实测打穿）。保持业务路由原形：同源绝对 URL 剥到 pathname 形态，
        // '/' 开头原样保留——拦截正常时行为不变；失效时顶层落到壳路由 → 壳
        // 重载 + 会话 resume 优雅恢复，不再出现 403 死局
        if ((el.tagName === 'A' || el.tagName === 'AREA') && a.name === 'href') {
          const nav2 = String(a.value || '');
          if (/^\s*javascript:/i.test(nav2)) { el.removeAttribute('href'); continue; }
          if (nav2.startsWith('#') || nav2 === '' || /^(mailto|tel):/i.test(nav2)) continue;
          try {
            const u2 = new URL(nav2, b);
            if (u2.origin === location.origin) el.setAttribute('href', u2.pathname + (u2.search || '') + (u2.hash || ''));
          } catch (eU) {}
          continue;
        }
        try {
          const fixed = fixUrl(a.value, b);
          if (fixed === null) el.removeAttribute(a.name);
          else el.setAttribute(a.name, fixed);
        } catch (e) {}
      }
    }
  }
  function sanitizeData(clone, root = clone) {
    const controls = node => /^(INPUT|TEXTAREA)$/.test(node.tagName) ? [node] : [...node.querySelectorAll('input,textarea')];
    const liveControls = controls(root);
    controls(clone).forEach((control, i) => {
      const live = liveControls[i];
      if (control.tagName === 'TEXTAREA') {
        // v0.15 掩码选项：命中的输入值以等长 * 下发（对齐 hidden/password/file 的
        // 剔除语义；默认关闭，宿主按业务配置）。页面自己的输入不受影响——掩码只作用于拍下来的那一份
        if (MASK_INPUT_TYPES.has('textarea')) { control.textContent = '*'.repeat(Math.min(32, live.value.length)); return; }
        control.textContent = live.value; return;
      }
      if (['hidden', 'password', 'file'].includes(control.type)) { control.removeAttribute('value'); return; }
      if (control.type !== 'hidden') control.setAttribute('value', MASK_INPUT_TYPES.has(control.type) ? '*'.repeat(Math.min(32, live.value.length)) : live.value);
      if (control.type === 'checkbox' || control.type === 'radio') control.toggleAttribute('checked', live.checked);
    });
    const elements = [...clone.querySelectorAll('*')];
    if (clone.nodeType === 1) elements.push(clone);
    for (const el of elements) for (const name of REDACT_ATTRIBUTES) el.removeAttribute(name);
  }
  // v0.157 克隆体建在惰性文档里（document.implementation.createHTMLDocument 的产物没有浏览上下文）。
  // 此前直接 cloneNode：克隆体仍属于当前这份文档，stripAttributes 把 <img> 的 src 改写成 /m/o/<站点地址>/…
  // 之后浏览器照常去取——取的是源站（这个地址只有访客那边经宿主代取才有意义），每次拍
  // 都把页面上同源的图片用源站不认识的地址重新要一遍（实测一个站点首拍多要两条、各拿到 52KB 的首页；单页应用
  // 的站点都回首页）。惰性文档里的节点改 src 不取；克隆时也不再构造站点自定义元素的类。
  // 序列化（outerHTML / innerHTML）不受影响。
  // 注意：惰性文档的节点一旦被并回当前文档（appendChild 会收养），改过的 src 又会被取——
  // 给克隆体配的容器也要建在惰性文档里。
  let xyInert = null;
  function inertDoc() {
    if (!xyInert) { try { xyInert = document.implementation.createHTMLDocument(''); } catch (e) { xyInert = document; } }
    return xyInert;
  }
  function cloneInto(node) {
    const d = inertDoc();
    if (d === document) return node.cloneNode(true);
    try { return d.importNode(node, true); } catch (e) { return node.cloneNode(true); }
  }
  // v0.164 HTML 字符串装不下的层级。快照是 HTML 字符串，访客端要重新解析一遍；页面脚本用 DOM 接口建出来的结构里，
  // 有些是 HTML 解析器会改写的：
  //   <a> 里再套 <a>——解析到内层 <a> 会把外层闭合，按“格式化元素收养”挪动节点，还给外层复制一个空壳（腾讯首页榜单实测：
  //     每条多出一个空壳，信息块和图片被挪成兄弟，图片失去 .rank-item 下的样式按 743 像素宽显示——列表高 4597 对源站 473，
  //     整页横向溢出 285 像素）；
  //   <p> 里装着块级元素——解析到块级起始标签会把 <p> 提前闭合；<li> 里套 <li>、<dt>/<dd> 里再套——同理。
  // 序列化之前给这些元素换一个解析器不认识的临时标签名（xy-nest-标签名），访客端解析完再用 DOM 接口换回来（xyUnnest）。
  // 换的只在“解析器会动它”的位置上，换错了也无妨——换回来还是原来的元素。
  const XY_NEST = 'xy-nest-';
  const XY_P_CLOSES = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CENTER', 'DETAILS', 'DIALOG', 'DIR', 'DIV', 'DL', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'HEADER', 'HGROUP', 'MAIN', 'MENU', 'NAV', 'OL', 'P', 'SUMMARY', 'UL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'LISTING', 'FORM', 'LI', 'DD', 'DT', 'PLAINTEXT', 'TABLE', 'HR', 'XMP']);
  const XY_SCOPE_END = new Set(['UL', 'OL', 'DL', 'TABLE', 'TD', 'TH', 'CAPTION', 'TEMPLATE', 'BUTTON', 'OBJECT', 'APPLET', 'MARQUEE']);
  function xyNestRename(clone) {
    if (!clone || (clone.nodeType !== 1 && clone.nodeType !== 11)) return clone;
    const HTML = 'http://www.w3.org/1999/xhtml';
    let top = clone.nodeType === 1 ? clone : null;
    const topTag = () => (top && top.namespaceURI === HTML ? top.tagName : '');
    // 从 el 往上走：先碰到 hit 里的标签就是套着；先碰到 stop 里的（或者走到克隆体的根）就不算
    const within = (el, hit, stop) => {
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (p === top) return hit(topTag());
        if (p.namespaceURI !== HTML) continue;
        if (hit(p.tagName)) return true;
        if (stop.has(p.tagName)) return false;
      }
      return false;
    };
    const swap = (el, tag) => {
      const n = (el.ownerDocument || document).createElement(XY_NEST + tag);
      for (const at of Array.from(el.attributes)) n.setAttribute(at.name, at.value);
      while (el.firstChild) n.appendChild(el.firstChild);
      el.replaceWith(n);
      return n;
    };
    const isA = (t) => t === 'A', isItem = (t) => t === 'LI', isDef = (t) => t === 'DD' || t === 'DT';
    // 列表项 / 定义项的“作用域”：中间隔了这些元素就不算套着（列表里再放列表、表格里放列表都是合法的）
    const none = new Set(), listEnd = new Set([...XY_SCOPE_END, 'UL', 'OL']), defEnd = XY_SCOPE_END;
    // 克隆体的根本身就是要换的元素时（某一段的 outer），换完把它当作新的根返回
    if (top && topTag() === 'P' && Array.from(top.children).some((c) => c.namespaceURI === HTML && XY_P_CLOSES.has(c.tagName))) top = swap(top, 'p');
    for (const el of Array.from((top || clone).querySelectorAll('*'))) {
      if (el.namespaceURI !== HTML) continue;
      const t = el.tagName;
      if (t === 'A') { if (within(el, isA, none)) swap(el, 'a'); }
      else if (t === 'P') { if (Array.from(el.children).some((c) => c.namespaceURI === HTML && XY_P_CLOSES.has(c.tagName))) swap(el, 'p'); }
      else if (t === 'LI') { if (within(el, isItem, listEnd)) swap(el, 'li'); }
      else if (isDef(t)) { if (within(el, isDef, defEnd)) swap(el, t === 'DD' ? 'dd' : 'dt'); }
    }
    return top || clone;
  }
  // v0.176 base：这棵子树所在文档的地址（见 docBaseOf），一路传给属性的地址改写；
  // 进到同源内嵌框架时换成框架文档自己的——框架里的相对地址、样式表才指对
  function sanitizeClone(root, base) {
    if (base === undefined) base = docBaseOf(root);
    // ShadowRoot 不能直接 cloneNode（Chromium 抛错，且 cloneNode 不复制影子子树）：
    // 逐子节点克隆成 fragment；live 查询（selects/controls/canvas）仍走原 root
    const clone = (root.nodeType === 11)
      ? (() => { const f = inertDoc().createDocumentFragment(); for (const c of root.childNodes) f.appendChild(cloneInto(c)); return f; })()
      : cloneInto(root);
    // 注释不参与元素路径，直接删除，避免下发非展示内容。
    const walker = (clone.ownerDocument || document).createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach(node => node.remove());
    // selected 是运行时属性，innerHTML 不会自动带上；显式写回选中状态。
    const liveSelects = root.tagName === 'SELECT' ? [root] : [...root.querySelectorAll('select')];
    const cloneSelects = clone.tagName === 'SELECT' ? [clone] : [...clone.querySelectorAll('select')];
    cloneSelects.forEach((select, i) => {
      [...select.options].forEach((option, j) => option.toggleAttribute('selected', liveSelects[i].options[j].selected));
    });
    sanitizeData(clone, root);
    if (clone.querySelectorAll) {
      clone.querySelectorAll('script,noscript,template').forEach(n => n.remove());
      // 正文里的样式块（页面的脚本把它写在 body 里、影子树里的那些）：样式正文那一份（css）里的地址是改写过的，克隆体里这一份以前原样带走，
      // 访客的浏览器照源站的写法去要——同站的碰巧能要到，别家地址的直接找上门。开着时照同一条规矩改写（styleUrls，缺省关：和以前一模一样）
      if (${config.styleUrls ? 'true' : 'false'}) clone.querySelectorAll('style').forEach((n) => { const t = n.textContent; if (!t) return; try { const fixed = cssUrlRewrite(t, base); if (fixed !== t) n.textContent = fixed; } catch (e) {} });
      // body 子树内的 meta 无渲染作用，却可携带 content=javascript: 载荷残留下发
      // （实测 ruanyifeng 类页面 + 恶意源站构造可稳定残留）——整元素移除
      clone.querySelectorAll('meta').forEach(n => n.remove());
      clone.querySelectorAll('*').forEach((el) => stripAttributes(el, base));
    }
    if (clone.nodeType === 1) stripAttributes(clone, base);
    // 文本节点编码。TEXTAREA 跳过：输入框值是明文（客户端原样回传源站，编码会污染
    // 输入链路），靠字体端原码点保留渲染照常；STYLE 跳过：CSS 不可编码。
    if (window.__xyObfMap) {
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.nodeType === 3) {
            if (node.tagName !== 'TEXTAREA' && node.tagName !== 'STYLE' && c.nodeValue && /[\\u3000-\\u9fff\\uff00-\\uffef]/.test(c.nodeValue)) c.nodeValue = encStr(c.nodeValue);
          } else if (c.nodeType === 1 && c.tagName !== 'TEXTAREA' && c.tagName !== 'STYLE') {
            walk(c);
          }
        }
      };
      walk(clone);
    }
    // v0.46 object data 属性也要过 fixUrl——javascript: URL 残留在 object 的
    // data 属性上虽被 CSP object-src 'none' 兜底阻止执行，但属性不应下发
    //（对抗实测抓到 javascript:window.__x14=1 残留）
    if (clone.querySelectorAll) {
      clone.querySelectorAll('object[data], embed[src]').forEach((el) => {
        try {
          const attr = el.tagName === 'OBJECT' ? 'data' : 'src';
          const v = el.getAttribute(attr);
          if (v && /^\s*javascript:/i.test(v)) el.removeAttribute(attr);
        } catch (e) {}
      });
    }
    const liveCanvases = root.nodeType === 1 && root.querySelectorAll ? (root.tagName === 'CANVAS' ? [root] : [...root.querySelectorAll('canvas')]) : (root.nodeType === 11 ? [...root.querySelectorAll('canvas')] : []);
    const cloneCanvases = clone.querySelectorAll ? [...clone.querySelectorAll('canvas')] : [];
    cloneCanvases.forEach((c, i) => {
      // v0.14 指令流画布：镜像保留 <canvas>（带尺寸与标记，客户端重放绘制指令），
      // 位图兜底只覆盖非流画布（注入前创建/不可序列化/WebGL）
      try {
        // v0.82：open 影子树放行指令流——registerSubtree 递归登记（v0.81）+
        // flush2d 具名化（v0.82 修 TDZ）后静态影子画布的 reset 补发可达；
        // closed 影子客户端不可见，维持位图 img 兜底（img 替换发生在服务端
        // 序列化字符串内，无需客户端影子访问）
        if ((root.nodeType === 1 || (root.nodeType === 11 && root.mode === 'open')) && liveCanvases[i] && ((liveCanvases[i].__xyStream2d && !liveCanvases[i].__xyOpaque2d) || (liveCanvases[i].__xyStream3d && !liveCanvases[i].__xyOpaque3d))) {
          c.setAttribute('data-xy-canvas-stream', '1');
          c.setAttribute('width', String(liveCanvases[i].width || 300));
          c.setAttribute('height', String(liveCanvases[i].height || 150));
          // v0.78：镜像将重建真实画布——标记 reset，下一拍发资源 journal + 近端 ring
          if (liveCanvases[i].__xyStream3d) { try { liveCanvases[i].__xyNeedReset3d = true; } catch (e3) {} }
          else if (liveCanvases[i].__xyStream2d) {
            try {
              const lc = liveCanvases[i];
              lc.__xyNeedReset = true;
              // 静态画布（加载期绘制后不再动）没有后续 push 触发 flush——序列化
              // 点主动补一发。延迟：同步 flush 的 journal 批次会抢在快照/补丁
              // 消息之前到达，客户端镜像元素尚未落位 → 批次被丢弃 → 静态画布
              // 永久空白（shadow 套件实测）；600ms 覆盖快照下发+客户端构建
              setTimeout(() => { try { if (lc.__xyNeedReset && lc.__xyFlush2d) lc.__xyFlush2d(); } catch (e6) {} }, 600);
            } catch (e5) {}
          }
          return;
        }
      } catch (e) {}
      try {
        // 替身建在惰性文档里：它的 src 是画布内容的 data: 地址，建在当前文档里会白白解码一遍（没有人看）
        const img = inertDoc().createElement('img');
        // v0.43 底色合成：源站图表 canvas 常为透明底（CSS 层着色深色），
        // toDataURL 后透明像素到镜像 img 会透出白底（实测 127 灰 = 透明→默认
        // 合成灰）。先在离屏 canvas 填 CSS computed backgroundColor 再 drawImage，
        // 镜像位图与源站视觉一致
        let dataUrl;
        try {
          const lc = liveCanvases[i];
          const cs = getComputedStyle(lc);
          const bg = cs.backgroundColor;
          const opaqueBg = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
          if (opaqueBg) {
            const oc = document.createElement('canvas');
            oc.__xySkipStream = true;
            oc.width = lc.width || 300; oc.height = lc.height || 150;
            const octx = oc.getContext('2d');
            octx.fillStyle = bg;
            octx.fillRect(0, 0, oc.width, oc.height);
            octx.drawImage(lc, 0, 0);
            dataUrl = oc.toDataURL('image/png');
          } else {
            dataUrl = lc.toDataURL('image/png');
          }
        } catch (e2) { dataUrl = liveCanvases[i].toDataURL('image/png'); }
        // v0.37 空白位图 holdback：仅 ≥64×64 的大画布（小画布/闪光灯类允许直出）。
        // 空白启发：PNG dataURL 长度 < 面积×0.06（实测 581×440 空白 5.2K、
        // 成图 78K，分界约 15K）。空白→回放上一好帧并标记 urgent（tile 通道
        // 下一拍强制捕获真值）；非空白→刷新缓存
        const cLive = liveCanvases[i];
        const area = (cLive.width || 300) * (cLive.height || 150);
        const slot = window.__xyCanvasSlotKey(cLive);
        if (area >= 4096 && slot) {
          if (dataUrl.length < area * 0.06) {
            const cached = window.__xyCanvasLastGood.get(slot);
            if (cached) dataUrl = cached;
            window.__xyCanvasUrgent.set(slot, Date.now() + 10000);
          } else {
            window.__xyCanvasLastGood.set(slot, dataUrl);
            if (window.__xyCanvasLastGood.size > 16) {
              const k0 = window.__xyCanvasLastGood.keys().next().value;
              window.__xyCanvasLastGood.delete(k0);
            }
          }
        }
        img.src = dataUrl;
        img.setAttribute('data-xy-canvas', '1');
        // 关键：源站样式表里的 canvas 选择器（如 canvas{display:block}）在镜像中匹配不到 img，
        // 不内联保留原盒子的 display/宽高，inline img 的基线空隙会让后续内容整体偏移（实测 +5px）
        const cs = getComputedStyle(liveCanvases[i]);
        // v0.59：替身必须完整继承源画布的盒模型——此前只带 display/宽高，
        // margin/padding/position/float 全丢（实测 margin:10px 的图表整体
        // 顶格偏移 10px，与源站构图错位）。border 同步继承：源站 canvas 的
        // 边框渲染在位图外，替身 img 同带同渲染，两侧一致
        img.style.cssText = 'display:' + cs.display + ';width:' + cs.width + ';height:' + cs.height
          + ';margin:' + cs.margin + ';padding:' + cs.padding
          + ';position:' + cs.position + ';top:' + cs.top + ';left:' + cs.left + ';right:' + cs.right + ';bottom:' + cs.bottom
          + ';float:' + cs.cssFloat + ';border:' + cs.border + ';border-radius:' + cs.borderRadius
          + ';box-sizing:' + cs.boxSizing + ';object-fit:fill';
        c.replaceWith(img);
      } catch (e) {}
    });
    // v0.72/v0.73 媒体镜像双路：可代理的直连 src（http(s)/相对路径/<source> 子元素，
    // 扩展名经资产白名单）保留原生 video/audio——src 已被通用改写为 /m 代理，镜像端
    // 媒体在访客浏览器本地播放（全帧率、可出声、原生控件；六类基准 audio 形态即此
    // 路径）。blob:/MediaSource（currentSrc=blob:）与无任何 src 才退回 img 占位
    // （data-xy-video），由服务端 tile 通道按 kind:'video' 推帧（JPEG fast lane）。
    // 盒模型内联与 canvas→img 同源（v0.59 教训）。stamp 游走在替换之后，占位 img
    // 自然继承 live 元素的 data-xy-id，tile 按 id 直达
    try {
      const liveMedia = root.nodeType === 1 && root.querySelectorAll
        ? ((root.tagName === 'VIDEO' || root.tagName === 'AUDIO') ? [root] : [...root.querySelectorAll('video, audio')])
        : (root.nodeType === 11 ? [...root.querySelectorAll('video, audio')] : []);
      const cloneMedia = clone.querySelectorAll ? [...clone.querySelectorAll('video, audio')] : [];
      const mediaSrcOf = (v) => {
        try {
          const cs = String(v.currentSrc || '');
          if (cs) return cs;
          const s0 = v.getAttribute && v.getAttribute('src');
          if (s0) return s0;
          const so = v.querySelector && v.querySelector('source');
          return so ? (so.getAttribute('src') || '') : '';
        } catch (e) { return ''; }
      };
      cloneMedia.forEach((c, i) => {
        try {
          const lv = liveMedia[i];
          if (!lv) { c.replaceWith(document.createComment('xy-media-orphan')); return; }
          // v0.73 直通优先：有可代理 src 的保留原生元素（data-xy-media 标记供观测）
          const msrc = mediaSrcOf(lv);
          if (msrc && !/^blob:/i.test(msrc)) { c.setAttribute('data-xy-media', 'native'); return; }
          const img = document.createElement('img');
          img.setAttribute('data-xy-video', '1');
          img.setAttribute('data-xy-canvas', '1'); // 复用 tile 几何回退匹配器
          img.alt = '';
          try {
            const cs = getComputedStyle(lv);
            img.style.cssText = 'display:' + cs.display + ';width:' + cs.width + ';height:' + cs.height
              + ';margin:' + cs.margin + ';padding:' + cs.padding
              + ';position:' + cs.position + ';top:' + cs.top + ';left:' + cs.left + ';right:' + cs.right + ';bottom:' + cs.bottom
              + ';float:' + cs.cssFloat + ';border:' + cs.border + ';border-radius:' + cs.borderRadius
              + ';box-sizing:' + cs.boxSizing + ';object-fit:fill;background:#000';
          } catch (e2) { img.style.cssText = 'display:block;background:#000'; }
          c.replaceWith(img);
        } catch (e) {}
      });
    } catch (e) {}
    // v0.12：镜像元素携带 data-xy-id。克隆树与源站树按同一跳过规则（SCRIPT/
    // NOSCRIPT/TEMPLATE、已删除的注释）并行游走；canvas→img 替换后的 img 占用
    // 原画布的 id（canvas-tile 按 id 找回镜像 img）。文本节点不参与。
    // v0.14：Shadow DOM 内联——源站元素的 open shadowRoot 以声明式
    // <template shadowrootmode="open"> 挂进克隆（客户端重解析时浏览器自动
    // attachShadow 重建影子树，样式/事件原生隔离）；影子子树递归走同一
    // sanitizeClone（嵌套 shadow 由此覆盖）。shadowrootmode 模板在对齐游走中跳过。
    if (root.nodeType === 1 || root.nodeType === 11) {
      try {
        const isShadowTpl = (c) => c.tagName === 'TEMPLATE' && c.hasAttribute && c.hasAttribute('shadowrootmode');
        const liveKids = (p) => [...p.children].filter(c => !XY_SKIP.has(c.tagName.toUpperCase()));
        const cloneKids = (p) => [...p.children].filter(c => !isShadowTpl(c));
        const stamp = (ln, cn) => {
          if (cn.nodeType !== 1 || ln.nodeType !== 1) return;
          try {
            cn.setAttribute('data-xy-id', String(idOf(ln)));
            if (isLiveClickable(ln)) cn.setAttribute('data-xy-clk', '1');
            // v0.28 声明式 closed 宿主：非破坏式标记 + 源站计算尺寸为 min 尺寸
            //（镜像端空 div 高 0，位图背景需要盒子；获得真实内容时客户端清除）。
            // 必须在 stamp 并行游走里做——live/clone 全量数组位序对照会因 clone
            // 剥 script 错位一格（实测 #gap 标记落到 #outer-button）
            try {
              if (window.__xyElbitPred && window.__xyElbitPred(ln)) {
                cn.setAttribute('data-xy-elbit', '1');
                const csE = getComputedStyle(ln);
                const wE = parseFloat(csE.width), hE = parseFloat(csE.height);
                if (Number.isFinite(wE) && wE > 0) cn.style.minWidth = wE + 'px';
                if (Number.isFinite(hE) && hE > 0) cn.style.minHeight = hE + 'px';
              }
            } catch (e) {}
            if (ln.shadowRoot) {
              const t = document.createElement('template');
              t.setAttribute('shadowrootmode', 'open');
              // DocumentFragment 无 innerHTML 属性：过一手临时 div 取序列化（v0.157 容器建在惰性文档里，见 inertDoc）
              const d = inertDoc().createElement('div');
              d.appendChild(sanitizeClone(ln.shadowRoot));
              t.innerHTML = d.innerHTML;
              cn.prepend(t);
            } else if (window.__xyClosedRoots && window.__xyClosedRoots.has(ln)) {
              // v0.27 closed shadow：early hook（evaluateOnNewDocument）注册表里
              // 的引用（parse 期/注入后 attachShadow({mode:'closed'}) 均覆盖）——
              // 以声明式 shadowrootmode="closed" 内联，客户端重解析重建影子树
              const cr = window.__xyClosedRoots.get(ln);
              const t = document.createElement('template');
              t.setAttribute('shadowrootmode', 'closed');
              const d = inertDoc().createElement('div');
              d.appendChild(sanitizeClone(cr));
              t.innerHTML = d.innerHTML;
              cn.prepend(t);
            }
            // 同源 iframe 内联（v0.14）：内容序列化进 srcdoc（剥 script/事件属性，与主文档同一 sanitize；
            // 资源 URL 改写为 /m 代理）。跨域/不可访问 → 等尺寸占位块。
            // v0.176 这份 srcdoc 按框架文档自己的来拼——此前按顶层页面的样子：文档类型写死成 <!doctype html>，
            // <link rel="stylesheet"> 引的外部样式表整个没带（只拼了 <style> 里的），相对地址按顶层页面的地址解析，
            // <html> 上的属性不带。本机 Chrome 156 实验：框架在 /sub/ 下、靠外部样式表——镜像里这个框架的图与背景图
            // 指向根目录（404）、相对链接指到别的目录、外部样式表一条不生效。
            // 没有带框架文档自己的文档类型：srcdoc 文档恒为标准模式（本机 Chrome 156 实验：父文档是标准 / 有限怪异 /
            // 怪异，srcdoc 里写哪种文档类型，都按标准模式排版；同样的内容用 about:blank 再写入、或用 src 指向真实文档，
            // 就跟着文档类型走）。框架文档是有限怪异 / 怪异模式时，里面只有行内图这类原子元素的行在镜像里仍会高一点——
            // 要跟上得换框架的装载方式（访客端的事），不在这里做。
            if (ln.tagName === 'IFRAME') {
              let doc = null;
              try { doc = ln.contentDocument; } catch (e) {}
              if (doc && doc.body && doc.readyState !== 'loading') {
                const innerBase = docBaseOf(doc.body, base);
                let htmlOpen = '<html>';
                try { const hc = doc.documentElement.cloneNode(false); stripAttributes(hc, innerBase); htmlOpen = hc.outerHTML.replace(/<\\/html>\\s*$/, ''); } catch (eH) {}
                const box = document.createElement('div');
                box.setAttribute('data-rbi-iframe', '1');
                box.setAttribute('data-xy-id', String(idOf(ln)));
                try {
                  const ir = ln.getBoundingClientRect();
                  const wCss = ir.width > 0 ? Math.round(ir.width) + 'px' : '100%';
                  const hCss = ir.height > 0 ? Math.round(ir.height) + 'px' : 'auto';
                  box.setAttribute('style', 'box-sizing:border-box;width:' + wCss + ';min-height:' + hCss + ';overflow:auto;border:0;');
                } catch (eR) {}
                const stText = frameStylesText(doc, innerBase);
                if (stText) {
                  const stEl = document.createElement('style');
                  stEl.textContent = stText;
                  box.appendChild(stEl);
                }
                const bodyClone = sanitizeClone(doc.body, innerBase);
                while (bodyClone.firstChild) box.appendChild(bodyClone.firstChild);
                cn.replaceWith(box);
              } else if (!doc) {
                // 跨域（访问抛错/返回 null）：v0.25 优先用服务端代理抓取并
                // sanitize 的同源化内容（window.__xyXframe）作为 srcdoc；
                // 无（抓取失败/超限）回退等尺寸占位块
                const xf = (window.__xyXframe && ln.src && window.__xyXframe.has(ln.src)) ? window.__xyXframe.get(ln.src) : null;
                if (xf) {
                  cn.setAttribute('srcdoc', xf);
                } else {
                  // 跨域（访问抛错/返回 null）：占位块保留原盒子尺寸与节点 id
                  try {
                    const r = ln.getBoundingClientRect();
                    // v0.163 用 span 不用 div：框架是短语内容，可以待在 <p>、<h1> 这类只收短语的元素里；换成 div，访客端重新解析
                    // 快照时这个 div 会把它前面的 <p> 提前闭合，占位块被挪到段落外面（实测）。显示成块还是行内由下面的样式决定
                    const ph = document.createElement('span');
                    ph.setAttribute('data-xy-id', String(idOf(ln)));
                    ph.setAttribute('data-xy-iframe-blocked', '1');
                    const csI = getComputedStyle(ln);
                    const noBox = !ln.getClientRects().length;
                    const inl = /inline/.test(csI.display);
                    let css = 'box-sizing:border-box;';
                    // v0.163 占位块待在框架待的地方：定位的框架把定位、偏移、层级带过来，外边距与行内框架的基线对齐照旧
                    if (csI.position !== 'static') {
                      css += 'position:' + csI.position + ';';
                      for (const k of ['left', 'top', 'right', 'bottom']) if (csI[k] !== 'auto') css += k + ':' + csI[k] + ';';
                      if (csI.zIndex !== 'auto') css += 'z-index:' + csI.zIndex + ';';
                    }
                    for (const k of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft']) if (csI[k] !== '0px') css += 'margin-' + k.slice(6).toLowerCase() + ':' + csI[k] + ';';
                    if (inl) css += 'vertical-align:' + csI.verticalAlign + ';';
                    if (noBox || csI.visibility === 'hidden' || r.width < 1 || r.height < 1 || csI.opacity === '0') {
                      // v0.163 源站上不显示的框架（display:none、宽高为 0、visibility:hidden、透明），占位块也不显示、不占地方。
                      // 此前一律给 min-height:40px 和虚线边框：隐藏的广告位、存储用的框架到了镜像里成了 2×40 像素的小块，
                      // 页面因此变长（外部站点实测：腾讯首页末尾 5 块、B 站首页 2 块）；按类名隐藏的框架连自己的行内样式都没有，
                      // 所以一律按计算样式来。有盒子的保持原有尺寸与行内/块级身份，行高等排版不受影响
                      css += (noBox ? 'display:none;' : 'display:' + (inl ? 'inline-block' : 'block') + ';visibility:hidden;width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px;')
                        + 'border:0;background:none;overflow:hidden;';
                      ph.style.cssText = css;
                    } else if (r.width < 40 || r.height < 40) {
                      // 很小的框架（打点用的 1×1 像素、小挂件）：同尺寸的透明块。文字和虚线框放不下，套上去（还有 min-height:40px）
                      // 反而把旁边的内容顶开
                      css += 'display:' + (inl ? 'inline-block' : 'block') + ';width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px;border:0;background:none;overflow:hidden;';
                      ph.style.cssText = css;
                    } else {
                      // 行内的占位块用 overflow:hidden 的行内块：它的基线是底边，和框架一样，不会把所在的那一行撑高（flex 居中的文字会把基线抬到半空）
                      css += 'border:1px dashed #b9c3d2;background:#f3f6fa;color:#68758c;text-align:center;font:13px sans-serif;min-height:40px;width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px;'
                        + (inl ? 'display:inline-block;overflow:hidden;line-height:' + Math.round(r.height) + 'px;' : 'display:flex;align-items:center;justify-content:center;');
                      ph.style.cssText = css;
                      ph.textContent = '跨源内容不转发（占位）';
                    }
                    cn.replaceWith(ph);
                  } catch (e) {}
                }
              }
              // 可访问但还在 loading：这一轮不内联
            }
          } catch (e) {}
          const lc = liveKids(ln), cc = cloneKids(cn);
          const n = Math.min(lc.length, cc.length);
          for (let i = 0; i < n; i++) stamp(lc[i], cc[i]);
        };
        if (root.nodeType === 1) stamp(root, clone);
        else for (let i = 0; i < Math.min(root.children.length, clone.children.length); i++) stamp(root.children[i], clone.children[i]);
      } catch (e) {}
    }
    // v0.164 最后一步：HTML 解析器会改写的层级换成临时标签（编号已经在元素上，跟着走）
    return xyNestRename(clone);
  }
  // 只按元素编号：HTML 重解析会丢弃空文本、合并相邻文本，不能使用 childNodes。
  // v0.160 加上 META：sanitizeClone 把克隆体里的 <meta> 整个删掉（content 不下发），这里的路径计算与上面的编号游走
  // 必须跳过同一套标签。此前没跳过 meta——<body> 里有 <meta> 的页面（微数据）从 meta 那一格起两棵树错位一格：
  // meta 后面的那个元素拿到 meta 的编号、它的后代一个编号都没有，再往后的兄弟各拿下一个的编号（苹果首页实测：
  // 1233 个元素 44 个带编号，之后补丁落不到节点上、整页重拍风暴）
  const XY_SKIP = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'META']);
  const pathChildren = (node) => [...node.children].filter(c => !XY_SKIP.has(c.tagName.toUpperCase()));
  const FONT_ALIGN = ${config.fontAlign === true ? 'true' : 'false'}; // v0.35 字体环境对齐开关（顶层作用域）
  // 只为对骨架（RBI_SKEL_FAST）：在现在的页面上直接算标签骨架，不拍、不传正文。算出来的必须和宿主拿拍下来的那一份数出来的一字不差——
  //   宿主那边的数法是：克隆体（sanitizeClone(document.body)）的 innerHTML 解析成树，数标签；连着的相同兄弟算一个。这里按同一条路在现在的页面上走：
  //   注释、文字不数；script / noscript / template / meta 不数（克隆体里都拿掉了；影子树在克隆体里是 template）；隐藏的输入框不数；
  //   画布不是指令流的算 img（克隆体里换成了图片）；视频、音频没有能代理的 src 的算 img（同上）；非法嵌套换了标签的（xyNestRename）按换过的名字算。
  //   顶上一层不并、也不剔隐藏输入框（宿主那边顶上一层就是直接连起来的）。
  //   碰见内嵌框架不算：克隆体里同源的留成 srcdoc、进不去的换成 span——回 null，宿主照旧拍一张。
  //   每一张真拍下来的，宿主都拿它核一遍（service/channel.js 的 noteFast）：对不上，这一页就不用快的
  function skelFast() {
    try {
      const body = document.body;
      if (!body) return null;
      if (body.querySelector('iframe')) return null;
      const HTMLNS = 'http://www.w3.org/1999/xhtml';
      const SKIPF = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'META']);
      const hiddenInput = (c) => c.tagName === 'INPUT' && /^hidden$/i.test(String(c.getAttribute('type') || ''));
      // hasA / nearItem / nearDef：上面有没有 A；上面最近的“列表项或者列表作用域的结尾”是哪个标签；上面最近的“定义项或者作用域的结尾”是哪个标签（见 xyNestRename 的 within）
      const walk = (el, hasA, nearItem, nearDef) => {
        const ns = el.namespaceURI === HTMLNS, t = el.tagName;
        let tag = t.toLowerCase();
        if (t === 'CANVAS') { if (!((el.__xyStream2d && !el.__xyOpaque2d) || (el.__xyStream3d && !el.__xyOpaque3d))) tag = 'img'; }
        else if (t === 'VIDEO' || t === 'AUDIO') {
          let src = '';
          try { src = String(el.currentSrc || ''); if (!src) src = el.getAttribute('src') || ''; if (!src) { const so = el.querySelector('source'); src = so ? (so.getAttribute('src') || '') : ''; } } catch (e) {}
          if (!(src && !/^blob:/i.test(src))) tag = 'img';
        }
        let renamed = false;
        if (t === 'A') renamed = hasA;
        else if (t === 'P') renamed = Array.from(el.children).some((c) => c.namespaceURI === HTMLNS && XY_P_CLOSES.has(c.tagName));
        else if (t === 'LI') renamed = nearItem === 'LI';
        else if (t === 'DD' || t === 'DT') renamed = nearDef === 'DD' || nearDef === 'DT';
        if (renamed) tag = XY_NEST + tag;
        // 往下带：换过标签的那个就不算 A / LI / DD / DT 了（宿主那边是先换外面的、再看里面的）
        const a2 = hasA || (ns && t === 'A' && !renamed);
        const i2 = ns && !renamed && (t === 'LI' || t === 'UL' || t === 'OL' || XY_SCOPE_END.has(t)) ? t : nearItem;
        const d2 = ns && !renamed && (t === 'DD' || t === 'DT' || XY_SCOPE_END.has(t)) ? t : nearDef;
        const kids = [];
        for (const c of el.children) {
          if (SKIPF.has(c.tagName) || hiddenInput(c)) continue;
          const k = walk(c, a2, i2, d2);
          if (kids[kids.length - 1] !== k) kids.push(k);
        }
        return tag + (kids.length ? '(' + kids.join(',') + ')' : '');
      };
      const out = [];
      for (const c of body.children) { if (SKIPF.has(c.tagName)) continue; out.push(walk(c, false, '', '')); }
      return out.join(',');
    } catch (e) { return null; }
  }
  window.__xy = {
    idOf, // 画布那一段按编号记下是哪一张画布
    // v0.144 不绘制开关（见文件头 __xyNoPaint）：setPaint(true)=不绘制（会话缺省），setPaint(false)=恢复绘制（服务端截图前）
    setPaint(on) { try { if (on && window.__xyInstallNoPaint) window.__xyInstallNoPaint(); return window.__xySetPaint ? window.__xySetPaint(on) : false; } catch (e) { return false; } }, // 页面可能整体换掉了 adoptedStyleSheets：每次拍之前确认不绘制的那一张还在
    find(ref) {
      if (typeof ref === 'number') return XY_ID2NODE.get(ref) || null;
      if (ref === '' || ref === undefined || ref === null) return document.body;
      let n = document.body;
      for (const i of String(ref).split('/')) {
        n = pathChildren(n)[+i];
        if (!n) return null;
      }
      return n;
    },
    // v4 真文本快照：镜像 DOM 携带真实文本，客户端用源站同款 CSS/字体本地渲染
    // ——布局/动画/悬停/打字/图标全部原生，与服务端渲染零耦合（构造性一致）。
    // 快照零截图：开销与页面复杂度解耦（此前 4000 元素页瓦片级联 3 秒的根源）。
    // 防抓取不靠像素化：由编码层（字体混淆，后续挂载）承担。
    async snapshotReal(cssPass) {
      // v0.38 blob: 资源内联：blob 是会话浏览器内存对象，URL 下发到访客端必然
      // 加载失败（news.qq.com 实测 "Not allowed to load local resource"）——
      // 快照前把 src/href/poster 上的 blob 转成 data:（image/font 且 ≤768KB、
      // 页面累计 ≤6MB；超限/不可承载类型剥离——客户端本来就渲染不出）。
      // 800ms 硬超时：请求拦截环境里 blob fetch 可能悬挂，内联是增益不是门槛
      try { await Promise.race([window.__xyResolveBlobs(), new Promise((r2) => setTimeout(r2, 800))]); } catch (e) {}
      const clone = sanitizeClone(document.body);
    const fast = ${config.skelFast ? 'skelFast()' : 'null'}; // 只为对骨架（RBI_SKEL_FAST，见 skelFast）：和这一张同一瞬间、在同一份页面上算的；宿主拿它核一遍快的准不准（service/channel.js 的 noteFast）。关着时这一句就是 null
      // v0.16：样式表按文档顺序收集（此前 style 全部前置 + link 后置会翻转
      // 同特异性规则的级联胜负——运行时注入的 <style> 覆盖被 <link> 反杀）；
      // adopted 样式表按规范排在其余作者样式之后。每段 url() 就地改写为 /m
      // 代理（相对地址按所属样式表解析），字体/背景图在客户端不再 404 回退。
      // v0.99: 引擎自己的宽限期暂停样式不是源站样式，绝不进快照 CSS（否则镜像动画被冻结）
    const cssNodes = [...document.querySelectorAll('style, link[rel~="stylesheet"]')].filter((n) => n.id !== 'xy-grace-pause'); // v0.127 ~= 按 token 匹配：Vite/VitePress 产出 <link rel="preload stylesheet" as="style">，此前整张样式表被漏掉、镜像无样式
      // v0.76 同源样式表直通：cssPass 时同源 link 不再 fetch 文本内联——改发一段
      // @import 指向 /m/<路径>，样式表的正文由宿主自己去源站取（仓库里的边缘：edge/lib/cssimports.js，
      // 取回来的只当文字用，里面本站源站的地址也改写成 /m/<路径>）。跨源 link 与 cssPass=false 维持内联路径。
      const cssPassthroughOf = (n) => {
        if (!cssPass || !n || n.tagName !== 'LINK') return false;
        try {
          const h = n.getAttribute('href') || '';
          const a2 = new URL(h, location.href);
          return a2.origin === location.origin && /^https?:$/.test(a2.protocol);
        } catch (e) { return false; }
      };
      // v0.112d：跨源样式表在本页 fetch 受 CORS 约束——第三方 CDN 不带 ACAO 头时
      // fetch 直接 "Failed to fetch"，整张表被静默丢弃（news.qq.com 的 channel.css 1MB，
      // 实测镜像整站无样式）。本函数给出这张表写成 /m/o/<编码的源>/<路径> 的地址，内联失败时
      // 由下面的 @import 退路使用；给不给由宿主决定（仓库里的边缘不给别的源的资源，净化时删掉这一句）。
      // 注意：本页是引擎浏览器里的源站页面，自己 fetch 这个地址只会打到源站——
      // v0.112 就是这么错的。编码与 M_BASE 一致。
      const crossProxyText = (h) => crossProxyHrefOf(h, location.href); // v0.176 编码挪进 crossProxyHrefOf：同源内嵌框架里读不到的跨源样式表也走这条退路
      const linkTexts = await Promise.all(cssNodes.map((n) => {
        if (n.tagName !== 'LINK' || cssPassthroughOf(n)) return Promise.resolve(null);
        const h = n.getAttribute('href');
        if (!h) return Promise.resolve('');
        return fetch(h).then(r => r.ok ? r.text() : '').catch((e) => { console.warn('[snapcss] fetch fail', h, String(e).slice(0, 60)); return ''; });
      }));
      // v0.17：同源 @import 服务端递归内联（深度 ≤3，防环）——镜像首帧样式完整，
      // 客户端无需二次往返拉 import（跨源 @import 原样保留，第三方直连策略一致）
      const cssInlineImports = async (text, base, depth) => {
        if (depth > 3 || text.indexOf('@import') < 0) return text;
        const re = /@import\\s+(?:url\\(\\s*)?['"]?([^'")\\s;]+)['"]?\\s*\\)?\\s*(?:[a-z/()*\\s,\\-]+)?;/g;
        let m;
        const jobs = [];
        while ((m = re.exec(text))) {
          let abs = null;
          try { abs = new URL(m[1], base).href; } catch (e) {}
          if (abs && new URL(abs).origin === location.origin) jobs.push({ whole: m[0], abs });
        }
        for (const j of jobs) {
          const t = await fetch(j.abs).then(r => r.ok ? r.text() : '').catch(() => '');
          const inlined = t ? (await cssInlineImports(t, j.abs, depth + 1)) : '';
          text = text.replace(j.whole, inlined);
        }
        return text;
      };
      // v0.111：<link media> / <style media> 的媒体条件必须保留——内联成一段 CSS 后
      // 条件丢失会让"仅移动端/仅打印"的样式表全局生效（gov.cn 的 trs_mobile_pub.css 里
      // html,body{width:750px} 就是这样把桌面版正文压成 750px）。前导 @charset/@import
      // 必须留在 @media 外，否则会被解析器整条丢弃。
      const cssMediaWrap = (text, cond) => {
        const c = String(cond || '').trim();
        if (!c || c.toLowerCase() === 'all') return text;
        let head = '', rest = text;
        for (;;) {
          const m = rest.match(/^\\s*(@charset[^;]*;|@import\\s+(?:url\\([^)]*\\)|"[^"]*"|'[^']*')[^;]*;)/i);
          if (!m) break;
          head += m[0]; rest = rest.slice(m[0].length);
        }
        if (!rest.trim()) return head;
        return head + '@media ' + c + '{\\n' + rest + '\\n}';
      };
      const cssParts = [];
      for (let i = 0; i < cssNodes.length; i++) {
        const n = cssNodes[i];
        if (n.tagName === 'LINK') {
          if (cssPassthroughOf(n)) {
            const pu = new URL(n.getAttribute('href') || '/', location.href);
            const pmed = (n.getAttribute('media') || '').trim();
            cssParts.push('@import url(' + M_BASE + pu.pathname + pu.search + ')' + (pmed && pmed.toLowerCase() !== 'all' ? ' ' + pmed : '') + ';');
            continue;
          }
          const h = n.getAttribute('href') || '';
          const abs = (() => { try { return new URL(h, location.href).href; } catch (e) { return null; } })();
          const t = linkTexts[i] || '';
          if (t && abs) cssParts.push(cssMediaWrap(cssUrlRewrite(await cssInlineImports(t, abs, 0), abs), n.getAttribute('media')));
          else if (abs) {
            // v0.112d：跨源表内联抓不到文本（CDN 不带 ACAO）不能就把整张表丢掉——
            // 退回与同源直通相同的做法：@import 指向 /m/o/<编码的源>/<路径>，正文怎么取由宿主决定
            // （宿主若给：相对地址由浏览器按样式表自己的地址解析，嵌套 @import 浏览器自己跟）。
            const px = crossProxyText(h);
            const lmed = (n.getAttribute('media') || '').trim();
            if (px) cssParts.push('@import url(' + JSON.stringify(px) + ')' + (lmed && lmed.toLowerCase() !== 'all' ? ' ' + lmed : '') + ';');
          }
        } else {
          // v0.128 CSSOM 回读：CSS-in-JS 库（styled-components/emotion/Primer 等）通过 sheet.insertRule 写入的规则不在
          // textContent 里，按文本采集会整段丢失 → 镜像缺样式（github.com 实测保真度 4/24、cloud.tencent.com 0/20）。
          // <style> 有规则时以 CSSOM 序列化为准；跨源/禁用等读不到 cssRules 时退回文本
          let t = '';
          try { const sh = n.sheet; if (sh && sh.cssRules && sh.cssRules.length) { const rl = sh.cssRules; const parts2 = []; for (let ri = 0; ri < rl.length; ri++) parts2.push(rl[ri].cssText); t = parts2.join('\\n'); } } catch (e) {}
          if (!t) t = n.textContent || '';
          if (t) cssParts.push(cssMediaWrap(cssUrlRewrite(await cssInlineImports(t, location.href, 0), location.href), n.getAttribute('media')));
        }
      }
      // v0.15：构造样式表（new CSSStyleSheet + adoptedStyleSheets）不在 style/link 里，拍的时候直接并入规则文本
      let adoptedCss = '';
      try {
          for (const sheet of (document.adoptedStyleSheets || [])) {
            if (sheet.__xyNoPaint) continue; // v0.144 引擎自己的不绘制样式表不下发——发到访客那里就是整页透明
            try { for (const r of sheet.cssRules) adoptedCss += r.cssText + '\\n'; } catch (e) {}
        }
      } catch (e) {}
      if (adoptedCss) cssParts.push(cssUrlRewrite(adoptedCss, location.href));
      // v0.76 分段：每段独占一个 <style>（@import 段必须先于其它规则，混排会被
      // 丢弃）；文档序=级联序由分段顺序保住
      let css = cssParts.join('\\n/*__xy_css_segment_v76__*/\\n');
      // v0.35 字体环境对齐（解释权收回）：页面字体栈中的本地系统字体在服务端
      // 容器与访客机器解析为不同物理字体——这是客户端重排布局漂移与字形不一
      // 致的总根。把本地字体名规范化为引擎投递的 Noto Sans SC（/f/noto-*，
      // 与服务端 fontconfig 解析同族同度量），两端同字库 → 排版收敛
      if (FONT_ALIGN) {
        const LOCAL_FONTS = 'PingFang SC|Hiragino Sans GB|Microsoft YaHei|微软雅黑|SimHei|黑体|SimSun|宋体|KaiTi|楷体|Source Han Sans SC|思源黑体|Source Han Serif SC|Noto Sans CJK SC|Noto Serif CJK SC|WenQuanYi[a-zA-Z ]*|Heiti SC|STHeiti|LiHei Pro|SF Pro (?:Text|Display)|Helvetica Neue|Segoe UI|Roboto|Ubuntu|Cantarell|system-ui|apple-system|BlinkMacSystemFont';
        const famRe = new RegExp('(["\\\'\\"]?)(' + LOCAL_FONTS + ')\\1', 'i');
        css = css.replace(/font-family\\s*:\\s*([^;}]+)/gi, function (m0, list) {
          const parts = String(list).split(',');
          const out = [];
          for (let pt of parts) {
            const t = pt.trim();
            if (!t) continue;
            const mm = t.match(/^(['\\\"]?)([^'\\\"]+)\\1$/);
            const name = mm ? mm[2].trim() : t;
            if (famRe.test(name) || name === 'system-ui' || name === '-apple-system' || name === 'BlinkMacSystemFont' || name === 'Segoe UI' || name === 'Roboto' || name === 'Ubuntu' || name === 'Cantarell' || name === 'Helvetica Neue') {
              if (out.indexOf('"Noto Sans SC"') < 0) out.push('"Noto Sans SC"');
            } else if (out.indexOf(pt.trim()) < 0) {
              out.push(pt.trim());
            }
          }
          return 'font-family:' + out.join(', ');
        });
        css += '\\n@font-face{font-family:"Noto Sans SC";font-style:normal;font-weight:400;font-display:block;src:url(/f/noto-regular) format("woff2")}'
          + '\\n@font-face{font-family:"Noto Sans SC";font-style:normal;font-weight:700;font-display:block;src:url(/f/noto-bold) format("woff2")}';
      }
      let docClass = '', docAttrs = '', docStyle = null;
      // v0.129 html 与 body 分开发：此前两个根节点的 class/属性被合并后全部写到镜像 <html> 上、镜像 <body> 一个不落——
      // 站点挂在 body 上的状态类（cloud.tencent.com 的 body.documents-details）全部失效，body 的类落到 html 上还会
      // 误触 .documents-details{font-size:14px} 之类规则改变根字号 → 两端布局状态不同、保真度 0/20 重同步
      let bodyClass = '', bodyAttrs = '', bodyStyleAttr = null;
      for (const root of [document.documentElement, document.body]) {
        if (!root) continue;
        const isHtml = root === document.documentElement;
        const safeRoot = root.cloneNode(false);
        stripAttributes(safeRoot);
        for (const a of safeRoot.attributes || []) {
          if (/^on/i.test(a.name) || a.name === 'id') continue;
          // v0.115：<html> 的内联 style 随快照/补丁下发（docStyle）。此前根节点的 style 一律
          // 被丢弃——站点脚本写在 <html> 上的 color-scheme / 主题变量（news.qq.com 的深色主题
          // 就是 style="color-scheme: dark"）永远到不了镜像，DOM 层只能是浅色、像素层却是深的。
          if (a.name === 'style') { if (isHtml) docStyle = cssUrlRewrite(a.value, location.href); else bodyStyleAttr = cssUrlRewrite(a.value, location.href); continue; } // v0.129 body 内联 style → bodyStyleAttr
          if (a.name === 'class') { if (isHtml) docClass += ' ' + a.value; else bodyClass += ' ' + a.value; continue; }
          const attrStr = ' ' + a.name + '="' + String(a.value).replace(/"/g, '&quot;') + '"';
          if (isHtml) docAttrs += attrStr; else bodyAttrs += attrStr;
        }
      }
      // v0.175 文档类型随快照下发（没有文档类型就是空串）：镜像文档按它建，文档模式（标准 / 有限怪异 / 怪异）才和源站一致。
      // 只对 HTML 文档：XML 一类的文档没有这三种模式，字段不带（undefined），镜像照旧按 <!DOCTYPE html> 建。
      // 写法同 HTML 的序列化算法：名字、带 PUBLIC 的公共标识、系统标识，都用双引号；客户端只认这一种写法。
      let docType;
      try {
        if (document.contentType === 'text/html') {
          const dt = document.doctype;
          docType = dt ? '<!DOCTYPE ' + dt.name + (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' : '') + (dt.systemId ? ' "' + dt.systemId + '"' : '') + '>' : '';
        }
      } catch (e) {}
      return { css, html: clone.innerHTML, title: document.title, docClass: docClass.trim(), docAttrs: docAttrs.trim(), docStyle, bodyClass: bodyClass.trim(), bodyAttrs: bodyAttrs.trim(), bodyStyleAttr, docType${config.skelFast ? ', skelFast: fast' : ''} };
    },
  };
  // 在页面里看着，看够了当场就拍（pageWatch，缺省关；见 lib/capture.js 的 settleWatch / changedWatch）。
  //   宿主那边来回问“静了没有”、看够了再另发一条“拍一张”，每一条都得排在页面自己的任务后面等；页面正忙（一段一段地画）的时候一等就是几百毫秒
  //   （“拍一张”从发出去到拿回来量到 0.18–0.5 秒；在页面里量的那一回，真拍只要十几到一百二十几毫秒，其余都是排队）。
  //   这里在页面里自己看（规矩、数都和宿主那边的一样），看够了当场就拍，不再排一回队。
  //   拍到的那一张连着前后两回的元素次序、拍完时文档的样子一起交给宿主，宿主照旧拿它当最近的一张。
  //   o.mode：'settle'（等它静止，规矩同宿主的 settleDown）或 'change'（变了、稳了一会儿，规矩同宿主的 changed）。
  //   同一页上每一种同时只有一个看着的，后来的先把先来的叫停；等静止的那个收了（拍到了、或者等满了），另一个也不看了。
  //   在途的数据请求（window.__xyBridge）是宿主告诉页面的数，晚一步：只往“多等一会儿”那边偏，不会少等
  if (${config.skelFast ? 'true' : 'false'}) window.__xy.skelFast = skelFast; // 只为对骨架（见上；开着才挂到 window.__xy 上：缺省时页面上不多东西，和以前一模一样）
  if (${config.pageWatch ? 'true' : 'false'}) {
    window.__xy.sigNow = () => { // 此刻的样子，每回都整份读（和宿主的 DOM_SIG 同一个数）。问结果的那一条带上它，宿主拿它对眼（lib/capture.js 的 stillQuiet）
      let v = '';
      try { for (const el of document.body.querySelectorAll('input, textarea, select')) v += String(el.value || '').length + '.'; } catch (e) { v = 'E'; }
      const html = document.documentElement.outerHTML || '';
      return { url: location.pathname + location.search, els: document.querySelectorAll('*').length, len: html.length, vals: v };
    };
    window.__xy.watch = (o) => { // 起了就回：结果放在 window.__xyWatchResults[o.mode] 上，宿主一小会儿一回来看（watchTake）。宿主手里不挂一条等结果的命令：挂着的时候它只能等，想对一眼、想叫停都得等那一条回来
      const done = (r) => { (window.__xyWatchResults = window.__xyWatchResults || {})[o.mode] = r === undefined ? null : r; };
      const SETTLE = o.mode === 'settle', has = (v) => v !== null && v !== undefined;
      const hold = o.hold, maxMs = o.maxMs, extra = o.extra, easy = o.loose === true, base = o.base || null;
      let was = base ? keyOf(base) : null, wasEls = base ? Number(base.els) || 0 : 0;
      const baseEls = SETTLE ? Number(o.baseEls) || 0 : wasEls, baseLen = base ? Number(base.len) || 0 : 0, t0 = Date.now();
      let lastKey = null, lastCh = t0, moved = false, key = null, since = 0, worthSeen = false, short = 0, timer = null, stopped = false;
      const registry = window.__xyWatches || (window.__xyWatches = {});
      const b0 = window.__xyBridge; if (b0 && has(o.calls)) b0.calls = o.calls; // “这一回收页问了几个”从宿主交待的数起算：他留着的那一页上一回留下的不算（拿上一回的当这一回的，会在页面自己停着的那一会儿判成静止）
      if (typeof registry[o.mode] === 'function') { try { registry[o.mode](); } catch (e) {} } // 先来的那个看着：叫停
      if (window.__xyWatchResults) delete window.__xyWatchResults[o.mode]; // 它留下的（多半是“被叫停了”）不算这一个的
      // 和宿主的 DOM_SIG 同一个数（地址、元素个数、文档长度、各个输入框里值的长度）。元素个数、文档长度只有文档改了才会变：
      //   自上一回看过以后文档没有改动（MutationObserver 没记到）就不重新读整份文档，用上一回的；输入框里的值不走文档，回回都读
      let dirty = true, kept = null, lastFull = 0;
      const mo = typeof MutationObserver === 'function' ? new MutationObserver(() => { dirty = true; }) : null;
      if (mo) { try { mo.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }); } catch (e) {} }
      function vals() {
        let v = '';
        try { for (const el of document.body.querySelectorAll('input, textarea, select')) v += String(el.value || '').length + '.'; } catch (e2) { v = 'E'; }
        return v;
      }
      function sig() {
        const url = location.pathname + location.search, v = vals(), now = Date.now();
        if (!dirty && kept && now - lastFull < 100) return { url, els: kept.els, len: kept.len, vals: v }; // 最多隔 0.1 秒也整份读一回：模板里那一类不走文档树的改动也看得见
        const html = document.documentElement.outerHTML || '';
        dirty = false;
        lastFull = now;
        kept = { els: document.querySelectorAll('*').length, len: html.length };
        return { url, els: kept.els, len: kept.len, vals: v };
      }
      function tag() { // 和宿主的 TAG_SIG 一个算法
        const all = document.querySelectorAll('*');
        let a = 2166136261, b = 1363184961;
        for (let i = 0; i < all.length; i++) {
          const t = all[i].localName;
          for (let j = 0; j < t.length; j++) { a = Math.imul(a ^ t.charCodeAt(j), 16777619); b = Math.imul(b ^ t.charCodeAt(j), 16777619); }
          a = Math.imul(a ^ 47, 16777619); b = Math.imul(b ^ 47, 16777619);
        }
        return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
      }
      function keyOf(s) { return s ? s.url + '|' + s.els + '|' + s.len + '|' + s.vals : null; }
      function bridge() { const b = window.__xyBridge; return b ? b : { n: 0, last: -1e12, calls: 0 }; }
      function torn(s) { return o.share > 0 && wasEls > 0 && s && Number(s.els) * 100 < wasEls * o.share; }
      function worth(s) { return !easy || Math.abs((Number(s && s.els) || 0) - baseEls) >= o.minEls || Math.abs((Number(s && s.len) || 0) - baseLen) >= o.minChars; }
      function finish(r) {
        if (timer) { clearTimeout(timer); timer = null; }
        if (mo) { try { mo.disconnect(); } catch (e) {} }
        if (registry[o.mode] === stop) delete registry[o.mode];
        if (SETTLE && !stopped && typeof registry.change === 'function') { try { registry.change(); } catch (e) {} } // 等静止的这个收了：看着“变了没有”的那个不用再看了
        done(r);
      }
      function stop() { if (stopped) return; stopped = true; finish(null); }
      registry[o.mode] = stop;
      async function shoot(out) { // 当场拍：前后各读一回元素次序（拍的过程中页面动了，这一张就不算“此刻的页面”，和宿主拍的一样）
        if (stopped) return;
        const t1 = Date.now();
        let snap, tag0, tag1, dom;
        try { if (window.__xy.setPaint) window.__xy.setPaint(true); tag0 = tag(); snap = await window.__xy.snapshotReal(true); tag1 = tag(); dom = sig(); }
        catch (e) { out.err = String(e && e.message).slice(0, 80); out.ms = Date.now() - t1; finish(out); return; }
        out.snap = snap; out.tag = tag0 ? tag1 : null; out.dom = dom; out.ms = Date.now() - t1; out.short = short;
        finish(out);
      }
      function tickSettle() { // 规矩同宿主的 settleDown
        if (stopped) return;
        const now = Date.now(), expect = has(o.expectCalls);
        let s; try { s = sig(); } catch (e) { s = null; }
        const k = s ? keyOf(s) : null, b = bridge();
        if (k !== lastKey) { lastKey = k; lastCh = now; }
        const localFast = o.quietLocal > 0 && o.baseKey && k && k !== o.baseKey && !torn(s) && b.n === 0 && has(o.actCallsBefore) && b.calls === o.actCallsBefore;
        const baseWin = expect && o.quietLong > o.quiet && b.calls < o.expectCalls ? o.quietLong : o.quiet;
        const win = localFast ? Math.min(baseWin, o.quietLocal) : baseWin;
        const want = Math.min(o.maxWait, Math.max(win, extra, torn(s) ? o.tornWait : 0));
        if (lastKey !== null && b.n === 0 && now - lastCh >= want && now - b.last >= want) { if (expect && want <= o.quiet) short = 1; shoot({ settled: 'quiet' }); return; }
        if (now - t0 >= o.maxWait) { shoot({ settled: 'timeout' }); return; }
        timer = setTimeout(tickSettle, Math.max(15, Math.min(60, b.n > 0 ? 60 : Math.max(lastCh, b.last) + want - now, o.maxWait - (now - t0))));
      }
      function tickChange() { // 规矩同宿主的 changed
        if (stopped) return;
        const t = Date.now();
        let s; try { s = sig(); } catch (e) { s = null; }
        const k = s ? keyOf(s) : null;
        if (k && k !== was) {
          if (torn(s)) { was = k; wasEls = Number(s.els) || 0; moved = false; key = null; since = 0; } // 拆旧的那一下：不算，从它往后接着看
          else {
            moved = true;
            if (worth(s)) worthSeen = true;
            if (k !== key) { key = k; since = t; }
            else {
              const b = bridge();
              if (worth(s) && ((easy || (b.n === 0 && t - b.last >= hold)) && t - since >= hold)) { shoot({ moved: true }); return; } // 变了、稳了一会儿
            }
          }
        }
        if (easy && worthSeen && t - t0 >= o.gapMs) { shoot({ moved: true }); return; } // 一直在变、没有停下来：最多隔这么久也拍一张
        if (t - t0 >= maxMs) { if (moved) shoot({ moved: true }); else finish({ moved: false }); return; } // 到时限了：变过就拍，没变过就什么都不拍
        timer = setTimeout(tickChange, hold < 120 ? 10 : 20);
      }
      timer = setTimeout(SETTLE ? tickSettle : tickChange, 0);
      return true;
    };
    window.__xy.watchTake = (mode) => { // 还没有：undefined；看着的被叫停了、什么都没拍：null；拍到了：那一张，另带一份此刻的样子（now）
      const b = window.__xyWatchResults;
      if (!b || !Object.prototype.hasOwnProperty.call(b, mode)) return undefined;
      const r = b[mode]; delete b[mode];
      if (r && r.dom) { try { r.now = window.__xy.sigNow(); } catch (e) {} }
      return r;
    };
  }
})();`;
}

module.exports = { pageHelpers };
