'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 宿主转来的操作 → 引擎里的源站页面：按结构位置或编号找元素，点按、输入、选择；按键（page.evaluate 回调在 Chromium 页面内执行）。
// 没有会话状态：每一次都只看这一次传进来的那一条
const KEYMAP = {
  Backspace: 8, Enter: 13, Tab: 9, Escape: 27, Delete: 46,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, // 翻页键
};

const refOf = (m) => (m.id !== undefined ? m.id : m.path);

// 返回有没有找到元素
async function domAction(page, m) {
  return page.evaluate((kind, ref, value) => {
    let el = window.__xy.find(ref);
    // 文本节点不能 click，映射到父元素——真实浏览器里文本上的点击本来就落在父元素
    if (el && el.nodeType === 3) el = el.parentElement;
    if (!el) return false;
    window.__xyTrustedAt = Date.now(); // 这是一次明确落在元素上的操作（输入、选择、点按）：手势判定放行 5 秒（见 lib/capture.js 的 WIN_OPEN_OVERRIDE）
    if (kind === 'click') {
      // 内嵌图形（<svg> 和它的子元素、数学公式里的元素）不是 HTML 元素，没有 click()，走到这里整次操作会抛错。
      // 派发一个冒泡的 click 事件：跟真实的点击落在图标上一样，外面的按钮收得到
      if (typeof el.click === 'function') el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      // 真实用户点击会移动焦点；合成 el.click() 不会。不聚焦的话，
      // 后续 CDP 键事件（Enter 发送/提交、Esc、方向键）会落到 body 上，
      // 页面自身的 keydown 监听（如聊天框回车发送）永远收不到。
      // 点击非可聚焦元素时，真实浏览器会把焦点移回 body（原焦点元素失焦）。
      const t = el.tagName;
      const focusable = el.focus && !el.disabled && (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || t === 'BUTTON' || t === 'A' || el.isContentEditable);
      if (focusable) {
        try { el.focus(); } catch (e) {}
      } else {
        try { const ae = document.activeElement; if (ae && ae !== document.body && ae.blur) ae.blur(); } catch (e) {}
      }
      return true;
    }
    // React/Vue 受控输入：必须用原型原生 setter 改值，否则框架值追踪器忽略
    // 合成 input 事件，state 不更新 → 表单提交的是空值。
    // 键入即焦点（仅 input 事件）：真实浏览器里用户在某字段打字，该字段必为焦点；
    // 同步焦点后，后续 CDP 键事件（Enter 发送/提交、Esc、方向键）才落在正确元素上。
    // change 事件在失焦时触发——此刻聚焦等于"用户刚离开又被拉回"，禁止
    if (kind === 'input') { try { if (el.focus && !el.disabled) el.focus(); } catch (e) {} }
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? window.HTMLSelectElement.prototype
      : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event(kind, { bubbles: true }));
    return true;
  }, m.kind, refOf(m), m.value);
}

// 一个按键：有名字的键（回车、方向键一类）按虚拟键码派发，回车带着换行；其余的按一个字符派发。action 为 up 时是抬起
async function key(cdp, m) {
  const k = m.key;
  if (KEYMAP[k]) {
    const args = { type: m.action === 'up' ? 'keyUp' : 'keyDown', key: k, code: k, windowsVirtualKeyCode: KEYMAP[k], nativeVirtualKeyCode: KEYMAP[k] };
    if (m.action !== 'up' && k === 'Enter') args.text = '\r';
    await cdp.send('Input.dispatchKeyEvent', args);
  } else if (m.text) {
    if (m.action !== 'up') await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: m.text, key: m.text, unmodifiedText: m.text });
    else await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: m.text });
  }
}


// 通用指针拖拽（画布/图视图/滑块/分隔条/节点拖拽）：通过 CDP Input.dispatchMouseEvent 真实派发按下 → 多步插值移动 → 抬起，
// 任何框架（React Flow / D3 / Cytoscape / Canvas / SVG / 原生拖放）均可收到 isTrusted=true 的 pointer/mouse 序列。
async function drag(page, cdp, m) {
  const ref = refOf(m);
  const pos = await page.evaluate((r, ox, oy, dx, dy, rx1, ry1, rx2, ry2) => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let x1 = null, y1 = null;
    if (r !== undefined && window.__xy && typeof window.__xy.find === 'function') {
      let el = window.__xy.find(r);
      if (el && el.nodeType === 3) el = el.parentElement;
      if (el && typeof el.getBoundingClientRect === 'function') {
        const b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) {
          const cx = Number.isFinite(ox) ? b.left + Math.max(0, Math.min(1, ox)) * b.width : b.left + b.width / 2;
          const cy = Number.isFinite(oy) ? b.top + Math.max(0, Math.min(1, oy)) * b.height : b.top + b.height / 2;
          x1 = cx; y1 = cy;
        }
      }
    }
    if (x1 === null || y1 === null) {
      x1 = Math.max(2, Math.min(vw - 2, (Number.isFinite(rx1) ? rx1 : 0.5) * vw));
      y1 = Math.max(2, Math.min(vh - 2, (Number.isFinite(ry1) ? ry1 : 0.5) * vh));
    }
    let x2, y2;
    if (Number.isFinite(dx) && Number.isFinite(dy)) {
      x2 = x1 + dx;
      y2 = y1 + dy;
    } else {
      x2 = (Number.isFinite(rx2) ? rx2 : 0.5) * vw;
      y2 = (Number.isFinite(ry2) ? ry2 : 0.5) * vh;
    }
    x1 = Math.max(1, Math.min(vw - 1, Math.round(x1)));
    y1 = Math.max(1, Math.min(vh - 1, Math.round(y1)));
    x2 = Math.max(1, Math.min(vw - 1, Math.round(x2)));
    y2 = Math.max(1, Math.min(vh - 1, Math.round(y2)));
    window.__xyTrustedAt = Date.now();
    return { x1, y1, x2, y2 };
  }, ref, m.ox, m.oy, m.dx, m.dy, m.rx1, m.ry1, m.rx2, m.ry2).catch(() => null);
  if (!pos) return false;
  const dist = Math.hypot(pos.x2 - pos.x1, pos.y2 - pos.y1);
  const steps = Math.max(6, Math.min(28, Number.isInteger(m.steps) ? m.steps : Math.ceil(dist / 24)));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x1, y: pos.y1, button: 'none', buttons: 0 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x1, y: pos.y1, button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round(pos.x1 + (pos.x2 - pos.x1) * t);
    const y = Math.round(pos.y1 + (pos.y2 - pos.y1) * t);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    if (i < steps) await pause(10);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x2, y: pos.y2, button: 'left', buttons: 0, clickCount: 1 });
  return true;
}

// 通用滚轮缩放/画布滚动（CDP mouseWheel）
async function wheel(page, cdp, m) {
  const ref = refOf(m);
  const pos = await page.evaluate((r, ox, oy, rx, ry) => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let x = null, y = null;
    if (r !== undefined && window.__xy && typeof window.__xy.find === 'function') {
      let el = window.__xy.find(r);
      if (el && el.nodeType === 3) el = el.parentElement;
      if (el && typeof el.getBoundingClientRect === 'function') {
        const b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) {
          x = Number.isFinite(ox) ? b.left + Math.max(0, Math.min(1, ox)) * b.width : b.left + b.width / 2;
          y = Number.isFinite(oy) ? b.top + Math.max(0, Math.min(1, oy)) * b.height : b.top + b.height / 2;
        }
      }
    }
    if (x === null || y === null) {
      x = Math.max(2, Math.min(vw - 2, (Number.isFinite(rx) ? rx : 0.5) * vw));
      y = Math.max(2, Math.min(vh - 2, (Number.isFinite(ry) ? ry : 0.5) * vh));
    }
    window.__xyTrustedAt = Date.now();
    return { x: Math.round(x), y: Math.round(y) };
  }, ref, m.ox, m.oy, m.rx, m.ry).catch(() => null);
  if (!pos) return false;
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: pos.x,
    y: pos.y,
    deltaX: Math.max(-2400, Math.min(2400, Number(m.dx) || 0)),
    deltaY: Math.max(-2400, Math.min(2400, Number(m.dy) || 0)),
  });
  return true;
}


// 受控文件上传：把边缘单次令牌换来的文件内容写进隔离临时目录，通过 Puppeteer uploadFile 交给真实 <input type="file">，finally 必删临时目录
async function upload(page, m) {
  if (!m || typeof m.b64 !== 'string' || !m.b64.length) return false;
  const buf = Buffer.from(m.b64, 'base64');
  if (!buf.length || buf.length > 10 * 1024 * 1024) return false;
  const ref = refOf(m);
  if (ref === undefined) return false;
  const safeName = String(m.name || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'upload.bin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xy-up-'));
  const filePath = path.join(dir, safeName);
  try {
    fs.writeFileSync(filePath, buf, { mode: 0o600 });
    const handle = await page.evaluateHandle((r) => {
      let el = window.__xy && typeof window.__xy.find === 'function' ? window.__xy.find(r) : null;
      if (el && el.nodeType === 3) el = el.parentElement;
      if (el && el.tagName !== 'INPUT' && el.querySelector) el = el.querySelector('input[type="file"]') || el;
      return el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file' ? el : null;
    }, ref);
    const el = handle.asElement();
    if (!el) { await handle.dispose(); return false; }
    try {
      await el.uploadFile(filePath);
      await page.evaluate((node) => {
        window.__xyTrustedAt = Date.now();
        node.dispatchEvent(new Event('input', { bubbles: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
      }, el);
      return true;
    } finally {
      await handle.dispose();
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
}

module.exports = { domAction, key, drag, wheel, upload };
