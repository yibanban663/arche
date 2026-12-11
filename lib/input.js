'use strict';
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

module.exports = { domAction, key };
