'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const input = require('../../lib/input');

function fakeCdp() {
  const sent = [];
  return { sent, send: async (method, args) => { sent.push([method, args]); } };
}

// page.evaluate 的回调在页面里跑：这里把它放到一个很小的假页面环境里跑（只有 find、几个原型、activeElement、MouseEvent——Node 里没有）
class FakeMouseEvent extends Event {}
function fakePage(elements, extras) {
  const saved = { window: global.window, document: global.document, MouseEvent: global.MouseEvent };
  const install = () => {
    global.window = Object.assign({ __xy: { find: (ref) => (Object.prototype.hasOwnProperty.call(elements, ref) ? elements[ref] : null) } }, extras || {});
    global.document = { activeElement: { tagName: 'BODY', blur() { global.document.blurred = (global.document.blurred || 0) + 1; } } };
    global.MouseEvent = FakeMouseEvent;
  };
  const run = async (fn, ...args) => { install(); try { return await fn(...args); } finally { global.window = saved.window; global.document = saved.document; global.MouseEvent = saved.MouseEvent; } };
  return { evaluate: (fn, ...args) => run(fn, ...args) };
}

test('named keys use virtual key codes and Enter carries a carriage return', async () => {
  const cdp = fakeCdp();
  await input.key(cdp, { key: 'Enter', action: 'down' });
  await input.key(cdp, { key: 'Enter', action: 'up' });
  await input.key(cdp, { key: 'x', text: 'x', action: 'down' });
  await input.key(cdp, { key: 'Shift' });
  assert.deepEqual(cdp.sent.map(([, a]) => a), [
    { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' },
    { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    { type: 'keyDown', text: 'x', key: 'x', unmodifiedText: 'x' },
  ]);
});

test('a click on an element that has no click() (an inline graphic) dispatches a bubbling click the outer button receives', async () => {
  let reached = 0;
  const button = { nodeType: 1, tagName: 'BUTTON', listener: (ev) => { if (ev.type === 'click' && ev.bubbles) reached++; } };
  const icon = { nodeType: 1, tagName: 'svg', parent: button, dispatchEvent: (ev) => { icon.seen = ev.type; icon.cancelable = ev.cancelable; if (ev.bubbles && icon.parent && icon.parent.listener) icon.parent.listener(ev); return true; } };
  assert.equal(await input.domAction(fakePage({ 7: icon }), { kind: 'click', id: 7 }), true);
  assert.equal(icon.seen, 'click');
  assert.equal(icon.cancelable, true);
  assert.equal(reached, 1, 'the click bubbles to the button around the graphic');
});

test('a click on an HTML element uses click() and moves the focus to it', async () => {
  const clicks = [];
  class FakeInput { constructor() { this._v = ''; this.tagName = 'INPUT'; } get value() { return this._v; } set value(v) { this._v = v; } click() { clicks.push('click'); } focus() { clicks.push('focus'); } dispatchEvent() { return true; } }
  const field = new FakeInput();
  const page = fakePage({ '0/1/2': field }, { HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeInput, HTMLSelectElement: FakeInput });
  assert.equal(await input.domAction(page, { kind: 'click', path: '0/1/2' }), true);
  assert.deepEqual(clicks, ['click', 'focus']);
});

test('typing goes through the native setter so that controlled inputs see it, and fires the input event', async () => {
  const events = [];
  class FakeInput { constructor() { this._v = ''; this.tagName = 'INPUT'; } get value() { return this._v; } set value(v) { this._v = v; } focus() { events.push('focus'); } dispatchEvent(ev) { events.push(ev.type + (ev.bubbles ? '!' : '')); } }
  const field = new FakeInput();
  const page = fakePage({ 3: field }, { HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeInput, HTMLSelectElement: FakeInput });
  assert.equal(await input.domAction(page, { kind: 'input', id: 3, value: 'hello' }), true);
  assert.equal(field.value, 'hello');
  assert.deepEqual(events, ['focus', 'input!']);
  assert.equal(await input.domAction(page, { kind: 'change', id: 3, value: 'x' }), true);
  assert.deepEqual(events.slice(-1), ['change!'], 'a change does not move the focus');
});

test('a text node maps to its parent and a missing element reports false', async () => {
  const parent = { nodeType: 1, tagName: 'BUTTON', click() { parent.clicked = true; }, dispatchEvent: () => true };
  const text = { nodeType: 3, parentElement: parent };
  assert.equal(await input.domAction(fakePage({ 1: text }), { kind: 'click', id: 1 }), true);
  assert.equal(parent.clicked, true);
  assert.equal(await input.domAction(fakePage({}), { kind: 'click', id: 9 }), false);
});
