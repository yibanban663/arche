'use strict';
// Header-Only Image Dimension Extractor (Arche 3.0 Rasterless Blink Optimization)
//   Reads ONLY header bytes of PNG / JPEG / GIF / WebP / SVG to extract naturalWidth & naturalHeight,
//   returning a tiny transparent SVG stub to server-side Blink so img.onload & layout metrics work 100%
//   with ZERO bitmap decoding and ZERO pixel buffer memory on the server!
//   (Visitor's own Chrome fetches the real image natively via /m/...!)

function parseImageDimensions(buf, contentType) {
  if (!buf || buf.length < 10) return null;
  const ct = String(contentType || '').toLowerCase();

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20 (BE uint32)
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF: GIF87a / GIF89a, width@6, height@8 (LE uint16)
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // JPEG: FF D8 ... scan SOF0..SOF3 (FF C0..C3)
  if (buf[0] === 0xFF && buf[1] === 0xD8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xFF) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2 || marker === 0xC3) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xD9 || marker === 0xDA) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  // WebP: RIFF....WEBP (VP8 / VP8L / VP8X)
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { w, h };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { w: buf.readUInt16LE(26) & 0x3FFF, h: buf.readUInt16LE(28) & 0x3FFF };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { w: (bits & 0x3FFF) + 1, h: ((bits >> 14) & 0x3FFF) + 1 };
    }
  }
  // SVG: extract width/height or viewBox from text header
  if (ct.includes('svg') || buf.toString('utf8', 0, Math.min(256, buf.length)).includes('<svg')) {
    const head = buf.toString('utf8', 0, Math.min(1024, buf.length));
    const wm = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(head);
    const hm = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)/i.exec(head);
    if (wm && hm) return { w: Math.round(parseFloat(wm[1])), h: Math.round(parseFloat(hm[1])) };
    const vb = /\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(head);
    if (vb) return { w: Math.round(parseFloat(vb[1])), h: Math.round(parseFloat(vb[2])) };
  }
  return null;
}

function makeStubSvg(w, h) {
  const sw = Math.max(1, Math.min(4096, Math.round(w || 1)));
  const sh = Math.max(1, Math.min(4096, Math.round(h || 1)));
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}"/>`, 'utf8');
}

module.exports = { parseImageDimensions, makeStubSvg };
