'use strict';
// Arche 3.0 True-Blink Split-Browser Binary Wire Protocol
//   Extends Arche 2.0 with CSS-in-JS dynamic stylesheet rules (OP.CSSRULE),
//   Shadow DOM roots (OP.SHADOW), file upload trigger (OP.UPLOAD), and native dialogs (OP.DIALOG).

const OP = Object.freeze({
  INIT: 1,       // [1, { title, path, htmlAttrs, bodyAttrs, headNodes, bodyNodes, cssRules }]
  CREATE: 2,     // [2, nid, kind(0=el,1=svg,2=text), tagOrText, attrsObj?]
  INSERT: 3,     // [3, parentNid, childNid, beforeNid(0=append)]
  REMOVE: 4,     // [4, parentNid, childNid]
  ATTR: 5,       // [5, nid, name, valOrNull]
  TEXT: 6,       // [6, nid, text]
  PROP: 7,       // [7, nid, prop, val]
  META: 8,       // [8, { title?, path?, state? }]
  CANVAS: 9,     // [9, nid, w, h, cmdsArray]
  DOWNLOAD: 10,  // [10, token, name]
  STATS: 11,     // [11, { serverUs, seq }]
  CSSRULE: 12,   // [12, sheetNid, action('ins'|'del'|'rep'), indexOrText, cssText?]
  SHADOW: 13,    // [13, hostNid, shadowNid, mode('open'|'closed')]
  UPLOAD: 14,    // [14, inputNid, accept, multiple]
  DIALOG: 15,    // [15, type('alert'|'confirm'|'prompt'), message, defaultValue?]
  CHECKPOINT: 16, // [16, tabKey, gen, b64Envelope, meta] — Arche 4.0 encrypted CoW state offload
});

const SAFE_ASSET_EXT = new Set([
  '.css', '.svg', '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.ico', '.cur', '.avif', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp4', '.webm', '.ogg', '.m4v', '.mp3', '.wav', '.m4a',
]);

function isForbiddenScriptAttr(name, val) {
  const k = String(name || '').toLowerCase();
  if (k.startsWith('on')) return true;
  if ((k === 'href' || k === 'src' || k === 'action' || k === 'formaction') && /^\s*(?:javascript|vbscript):/i.test(String(val || ''))) {
    return true;
  }
  return false;
}

function rewriteAssetUrl(attrName, rawVal, originUrl) {
  const k = String(attrName || '').toLowerCase();
  const v = String(rawVal || '');
  if (!v) return v;
  if (k === 'src' || k === 'href' || k === 'poster') {
    if (/^(?:data:|blob:|#|mailto:|tel:)/i.test(v)) return v;
    if (k === 'href' && !/\.(?:css|svg|png|jpg|jpeg|webp|gif|ico|avif|woff2?|ttf|otf)(\?|#|$)/i.test(v)) {
      return v;
    }
    try {
      const u = new URL(v, originUrl);
      const o = new URL(originUrl);
      if (u.origin === o.origin) return '/m' + u.pathname + u.search;
    } catch (e) {}
  }
  return v;
}

function encodePacket(ops) {
  return Buffer.from(JSON.stringify(ops), 'utf8');
}

module.exports = { OP, SAFE_ASSET_EXT, isForbiddenScriptAttr, rewriteAssetUrl, encodePacket };
