'use strict';
// Observe actual canvas pixels; mirrored HTML alone cannot satisfy this probe.
// 镜像文档在入口页的 #mirrorFrame（同源、不带脚本的 iframe）里，焦点与键盘事件落在镜像文档那一边；
// 瓦片画布是入口页建出来再放进镜像文档的，图片也是入口页建出来的。要打点的原型（drawImage、img.src）在两个 window 里各打一次，
// 时间读数一律取入口页的，两边才可比。
module.exports = function installClientProbe() {
  let pending;
  const imageMetadata = new WeakMap(), urls = new Map();
  const NativeSocket = WebSocket;
  window.WebSocket = class extends NativeSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', event => {
        const receivedAt = performance.now();
        let message; try { message = JSON.parse(event.data); } catch { return; }
        if (!pending || message.type !== 'anim-tiles' || message._profile?.op !== pending.index) return;
        for (const tile of message.tiles || []) urls.set(tile.url, { server: message._profile, receivedAt });
      });
    }
    send(raw) {
      let message; try { message = JSON.parse(raw); } catch { return super.send(raw); }
      if (pending && message.type === 'key' && message.action === 'down' && message.key === 'Enter') {
        message._profileOp = pending.index;
        raw = JSON.stringify(message);
      }
      return super.send(raw);
    }
  };
  const onKey = event => {
    if (event.key === 'Enter' && pending && pending.keyAt === null) pending.keyAt = performance.now();
  };
  addEventListener('keydown', onKey, true);
  const patched = new WeakSet();
  function patchRealm(win, doc) {
    if (patched.has(win)) return;
    patched.add(win);
    doc.addEventListener('keydown', onKey, true); // 焦点在镜像文档里时，按键事件不经过入口页的文档
    const srcDescriptor = Object.getOwnPropertyDescriptor(win.HTMLImageElement.prototype, 'src');
    Object.defineProperty(win.HTMLImageElement.prototype, 'src', {
      ...srcDescriptor,
      set(value) {
        const metadata = urls.get(value);
        if (metadata) {
          const record = { ...metadata, assignedAt: performance.now(), loadedAt: null };
          imageMetadata.set(this, record);
          this.addEventListener('load', () => { record.loadedAt = performance.now(); }, { once: true });
        }
        srcDescriptor.set.call(this, value);
      },
    });
    const original = win.CanvasRenderingContext2D.prototype.drawImage;
    function inspect(context, image, drawCallStart, drawCallEnd) {
      const p = pending;
      if (!p || p.keyAt === null || p.drawAt !== null) return;
      const readbackStart = performance.now();
      const pixel = context.getImageData(1260, 20, 1, 1).data;
      if (pixel[0] !== p.red || pixel[1] !== 139 || pixel[2] !== 67 || pixel[3] !== 255) return;
      p.drawAt = performance.now();
      p.pixelReadbackMs = p.drawAt - readbackStart;
      p.drawCallMs = drawCallEnd - drawCallStart;
      p.drawCallEnd = drawCallEnd;
      const metadata = imageMetadata.get(image);
      if (metadata?.server.op === p.index) p.trace = metadata;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (pending === p) p.paintAt = performance.now();
      }));
    }
    win.CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      const layer = this.canvas.classList.contains('xy-tiles');
      if (layer && pending?.skipDraw) return;
      const callStart = performance.now();
      const result = original.apply(this, args);
      const callEnd = performance.now();
      if (layer) inspect(this, args[0], callStart, callEnd);
      return result;
    };
  }
  window.__profileArm = (title, index, skipDraw) => {
    pending?.observer.disconnect();
    urls.clear();
    const root = document.getElementById('mirrorFrame').contentDocument;
    // 瓦片画布是入口页建出来再放进镜像文档的：它上面的 2d 上下文属于入口页这边；图片地址的赋值也在入口页。两边都打点（各一次）
    patchRealm(window, document);
    if (root && root.defaultView) patchRealm(root.defaultView, root);
    const p = { title, index, red: 24 + (index + 1) * 7, skipDraw, keyAt: null, domAt: null, drawAt: null, paintAt: null, trace: null };
    p.observer = new MutationObserver(() => {
      if (p.keyAt === null || p.domAt !== null) return;
      if ([...root.querySelectorAll('a,span')].some(e => e.textContent.trim() === title)) p.domAt = performance.now();
    });
    p.observer.observe(root, { subtree: true, childList: true, characterData: true });
    pending = p;
  };
  window.__profileSetSkip = skip => { pending.skipDraw = skip; };
  window.__profileRead = () => {
    const p = pending;
    if (!p) return null;
    const elapsed = at => at !== null && p.keyAt !== null ? at - p.keyAt : null;
    const t = p.trace;
    return {
      keydownObserved: p.keyAt !== null, domMs: elapsed(p.domAt), drawMs: elapsed(p.drawAt), paintOpportunityMs: elapsed(p.paintAt),
      correlation: t ? {
        server: t.server, keyToReceiveMs: t.receivedAt - p.keyAt,
        receiveToImageSrcMs: t.assignedAt - t.receivedAt,
        imageSrcToLoadMs: t.loadedAt === null ? null : t.loadedAt - t.assignedAt,
        loadToDrawMs: t.loadedAt === null ? null : p.drawAt - t.loadedAt,
        receiveToDrawMs: p.drawAt - t.receivedAt,
        canvasDrawCallMs: p.drawCallMs, pixelReadbackMs: p.pixelReadbackMs,
        loadToDrawCallEndMs: t.loadedAt === null ? null : p.drawCallEnd - t.loadedAt,
        residualMs: t.receivedAt - p.keyAt - t.server.enterReceivedToSerializeMs,
      } : null,
    };
  };
};
