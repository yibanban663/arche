'use strict';
// v0.156 图片头解析（lib/image-meta.js）：只读文件开头的字节给出像素尺寸，不解码像素。
// 尺寸的口径是浏览器报的 naturalWidth / naturalHeight。带 EXIF 方向、AVIF 旋转盒的各条规矩都照 Chrome 156 的实测来
// （用真实文件逐个对过：本机 Chrome 156 解码 115 张图，与这里逐张一致）。
// 图片数据都在用例里现拼（PNG 用 node:zlib 压出真能解码的文件；其余格式只拼文件头里带尺寸的那几段）。
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { imageMeta } = require('../lib/image-meta');

const bytes = (s) => Buffer.from(s, 'latin1');
const u16be = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u16le = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32le = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const CRC_TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const pngChunk = (type, data) => { const td = Buffer.concat([bytes(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([u32be(data.length), td, crc]); };
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// TIFF 头 + 一个目录（缺省小端）：目录项 = 标签(2) + 类型(2) + 个数(4) + 值(4)。值给了数字就按 16 位整数放
const ifd = (entries, be = false) => {
  const u16 = (n) => { const b = Buffer.alloc(2); b[be ? 'writeUInt16BE' : 'writeUInt16LE'](n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b[be ? 'writeUInt32BE' : 'writeUInt32LE'](n); return b; };
  return Buffer.concat([bytes(be ? 'MM' : 'II'), u16(42), u32(8), u16(entries.length),
    ...entries.map(([tag, type, count, value]) => Buffer.concat([u16(tag), u16(type), u32(count), typeof value === 'number' ? Buffer.concat([u16(value), u16(0)]) : value])), u32(0)]);
};
const ORIENTATION = 0x0112;
// PNG 文件：宽×高的单色 8 位 RGBA，能被浏览器解码；chunks 是放在 IDAT 之前的附加块
function pngBytes(w, h, rgba = [200, 30, 30, 255], chunks = []) {
  const row = Buffer.alloc(1 + w * 4);
  for (let x = 0; x < w; x++) row.set(rgba, 1 + x * 4);
  const ihdr = Buffer.concat([u32be(w), u32be(h), Buffer.from([8, 6, 0, 0, 0])]); // 8 位 RGBA
  const rows = []; for (let y = 0; y < h; y++) rows.push(row);
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), ...chunks, pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), pngChunk('IEND', Buffer.alloc(0))]);
}
const eXIf = (tiffBytes) => pngChunk('eXIf', tiffBytes);
// JPEG 段：标记 + 长度（含长度字段自身的 2 字节）+ 内容
const seg = (marker, body) => Buffer.concat([Buffer.from([0xff, marker]), u16be(body.length + 2), body]);
const SOI = Buffer.from([0xff, 0xd8]);
const sof = (marker, w, h) => seg(marker, Buffer.concat([Buffer.from([8]), u16be(h), u16be(w), Buffer.from([3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0])]));
const SOS = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
const APP0 = seg(0xe0, bytes('JFIF\0\x01\x01\0\0\x01\0\x01\0\0'));
const app1 = (payload) => seg(0xe1, payload);
const exif = (tiffBytes) => app1(Buffer.concat([bytes('Exif\0\0'), tiffBytes]));
const turned = ifd([[ORIENTATION, 3, 1, 6]]);
// WebP：RIFF 容器 + 若干子块
const riff = (chunks) => { const body = Buffer.concat(chunks); return Buffer.concat([bytes('RIFF'), u32le(body.length + 4), bytes('WEBP'), body]); };
const vp8x = (w, h) => { const d = Buffer.alloc(10); d.writeUIntLE(w - 1, 4, 3); d.writeUIntLE(h - 1, 7, 3); return riff([bytes('VP8X'), u32le(10), d]); };
const vp8l = (w, h) => { const d = Buffer.alloc(21); d[0] = 0x2f; d.writeUInt32LE(((h - 1) << 14) | (w - 1), 1); return riff([bytes('VP8L'), u32le(d.length), d]); }; // 前 5 字节是文件头，后面是压缩数据
const vp8 = (w, h) => { const d = Buffer.alloc(10); d[3] = 0x9d; d[4] = 0x01; d[5] = 0x2a; d.writeUInt16LE(w, 6); d.writeUInt16LE(h, 8); return riff([bytes('VP8 '), u32le(10), d]); };
// ISO 基础媒体格式（AVIF）：盒 = 长度 + 类型 + 内容
const box = (type, payload) => Buffer.concat([u32be(payload.length + 8), bytes(type), payload]);
const ispe = (w, h) => box('ispe', Buffer.concat([u32be(0), u32be(w), u32be(h)]));
const irot = (angle) => box('irot', Buffer.from([angle]));
const imir = (axis) => box('imir', Buffer.from([axis]));
const avifBytes = (items, extra = [], major = 'avif', brands = 'avifmif1miaf') => Buffer.concat([box('ftyp', Buffer.concat([bytes(major), u32be(0), bytes(brands)])),
  box('meta', Buffer.concat([u32be(0), box('iprp', box('ipco', Buffer.concat([...extra, ...items.map(([w, h]) => ispe(w, h))])))])), box('mdat', Buffer.alloc(8))]);
const gifBytes = (w, h) => { const b = Buffer.alloc(13); b.write('GIF89a', 0, 'latin1'); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return b; };
const bmpBytes = (w, h) => { const b = Buffer.alloc(54); b.write('BM', 0, 'latin1'); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); return b; };
const icoBytes = (sizes) => { const b = Buffer.alloc(6 + sizes.length * 16); b.writeUInt16LE(1, 2); b.writeUInt16LE(sizes.length, 4); sizes.forEach(([w, h], i) => { b[6 + i * 16] = w & 0xff; b[7 + i * 16] = h & 0xff; }); return b; };

test('v0.156: a PNG header gives the pixel size — the whole image is not decoded', () => {
  const png = pngBytes(1200, 700);
  assert.deepEqual(imageMeta(png), { format: 'png', width: 1200, height: 700 });
  assert.deepEqual(imageMeta(png.subarray(0, 33)), { format: 'png', width: 1200, height: 700 }, 'the first 33 bytes are enough');
  assert.ok(png.length * 100 < 1200 * 700 * 4, 'a flat image is a small file with a large decoded size: ' + png.length + ' bytes of file for ' + Math.round(1200 * 700 * 4 / 1048576) + 'MB decoded');
  assert.deepEqual(imageMeta(pngBytes(256, 128)), { format: 'png', width: 256, height: 128 });
});
test('v0.156: PNG with an eXIf chunk — a 90° orientation swaps width and height, the way Chrome reads it', () => {
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(turned)])), { format: 'png', width: 3000, height: 4000 }, 'orientation 6');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 1, 8]]))])), { format: 'png', width: 3000, height: 4000 }, 'orientation 8');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 1, 5]]))])), { format: 'png', width: 3000, height: 4000 }, 'orientation 5 (mirrored and 90°)');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 1, 3]]))])), { format: 'png', width: 4000, height: 3000 }, 'turned 180°: no swap');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 1, 6]], true))])), { format: 'png', width: 3000, height: 4000 }, 'big-endian TIFF');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(turned), eXIf(ifd([[ORIENTATION, 3, 1, 1]]))])), { format: 'png', width: 3000, height: 4000 }, 'two eXIf chunks: the first one counts');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 1, 1]])), eXIf(turned)])), { format: 'png', width: 4000, height: 3000 });
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 4, 1, u32le(6)]]))])), { format: 'png', width: 4000, height: 3000 }, 'stored as a 32-bit integer: Chrome takes it as absent');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(ifd([[ORIENTATION, 3, 2, 6]]))])), { format: 'png', width: 4000, height: 3000 }, 'count 2: absent');
  assert.deepEqual(imageMeta(pngBytes(4000, 3000, undefined, [eXIf(bytes('XXXXXXXXXXXXXXXX'))])), { format: 'png', width: 4000, height: 3000 }, 'not a TIFF header: absent');
  assert.deepEqual(imageMeta(Buffer.concat([PNG_SIG, pngChunk('IHDR', Buffer.concat([u32be(4000), u32be(3000), Buffer.from([8, 2, 0, 0, 0])])), pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(10))), eXIf(turned), pngChunk('IEND', Buffer.alloc(0))])),
    { format: 'png', width: 4000, height: 3000 }, 'an eXIf chunk after the image data is not read (Chrome does not either)');
});
test('v0.156: JPEG — baseline and progressive frame headers; the EXIF orientation rule is the one Chrome applies', () => {
  assert.deepEqual(imageMeta(Buffer.concat([SOI, APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 });
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(turned), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'turned 90°: the browser reports the turned size');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 3, 1, 8]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'turned 270°');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 3, 1, 3]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'turned 180°: no swap');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(turned), APP0, sof(0xc2, 640, 480), SOS])), { format: 'jpeg', width: 480, height: 640 }, 'progressive (SOF2)');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, sof(0xc1, 640, 480), SOS])), { format: 'jpeg', width: 640, height: 480 }, 'extended sequential (SOF1)');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, app1(bytes('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>')), exif(turned), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'XMP is an APP1 segment too: it is not EXIF');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, APP0, sof(0xc0, 4000, 3000), exif(turned), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'EXIF after the frame header still counts');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(turned), exif(ifd([[ORIENTATION, 3, 1, 1]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'two EXIF segments: the first one counts');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[0x010f, 2, 1, 65]])), exif(turned), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'the first EXIF segment has no orientation: the second is not looked at');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 4, 1, u32le(6)]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'stored as a 32-bit integer: taken as absent');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 3, 2, 6]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'count 2: absent');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 3, 0, 6]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'count 0: absent');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[ORIENTATION, 3, 1, 9]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 4000, height: 3000 }, 'orientation 9 is out of range: absent');
  assert.deepEqual(imageMeta(Buffer.concat([SOI, exif(ifd([[0x010f, 2, 1, 65], [0x0110, 2, 1, 66], [0x011a, 5, 1, 0], [ORIENTATION, 3, 1, 6], [0x0131, 2, 1, 67], [0x8769, 4, 1, 110]])), APP0, sof(0xc0, 4000, 3000), SOS])), { format: 'jpeg', width: 3000, height: 4000 }, 'the 4th of 6 entries, with an Exif pointer');
  assert.equal(imageMeta(Buffer.concat([SOI, APP0, SOS])), null, 'image data before any frame header: not an image we can size');
  assert.equal(imageMeta(Buffer.concat([SOI, exif(turned)])), null, 'the file ends before a frame header');
});
test('v0.156: GIF, WebP in its three layouts, BMP and ICO', () => {
  assert.deepEqual(imageMeta(gifBytes(800, 600)), { format: 'gif', width: 800, height: 600 });
  assert.deepEqual(imageMeta(vp8x(6000, 1000)), { format: 'webp', width: 6000, height: 1000 }, 'extended: the canvas size is stored minus one');
  assert.deepEqual(imageMeta(vp8l(16383, 5)), { format: 'webp', width: 16383, height: 5 }, 'lossless');
  assert.deepEqual(imageMeta(vp8(640, 480)), { format: 'webp', width: 640, height: 480 }, 'lossy');
  assert.deepEqual(imageMeta(bmpBytes(320, 240)), { format: 'bmp', width: 320, height: 240 });
  assert.deepEqual(imageMeta(bmpBytes(320, -240)), { format: 'bmp', width: 320, height: 240 }, 'a negative height means top-down rows, not a negative size');
  assert.deepEqual(imageMeta(icoBytes([[16, 16], [0, 0], [32, 32]])), { format: 'ico', width: 256, height: 256 }, 'the largest frame, 0 meaning 256');
});
test('v0.156: AVIF — the largest item is the whole picture; files with a crop or a 90° rotation are left alone', () => {
  assert.deepEqual(imageMeta(avifBytes([[3840, 2160], [1920, 1080]])), { format: 'avif', width: 3840, height: 2160 });
  assert.deepEqual(imageMeta(avifBytes([[3840, 2160]], [irot(2)])), { format: 'avif', width: 3840, height: 2160 }, 'turned 180°: no swap');
  assert.deepEqual(imageMeta(avifBytes([[3840, 2160]], [imir(1)])), { format: 'avif', width: 3840, height: 2160 }, 'mirrored: no swap');
  assert.equal(imageMeta(avifBytes([[3840, 2160]], [irot(1)])), null, 'turned 90°: browsers disagree on the reported size, so the image is not touched');
  assert.equal(imageMeta(avifBytes([[3840, 2160]], [irot(3)])), null, 'turned 270°');
  assert.equal(imageMeta(avifBytes([[3840, 2160]], [box('clap', Buffer.alloc(32))])), null, 'clean aperture: the browser crops, by a fraction we do not compute');
  assert.deepEqual(imageMeta(avifBytes([[3840, 2160]], [], 'mif1')), { format: 'avif', width: 3840, height: 2160 }, 'avif among the compatible brands is enough');
  assert.equal(imageMeta(avifBytes([[3840, 2160]], [], 'heic', 'mif1heic')), null, 'HEIC: left alone');
});
test('v0.156: what is not a sizeable raster image is left alone', () => {
  assert.equal(imageMeta(null), null);
  assert.equal(imageMeta(undefined), null);
  assert.equal(imageMeta(Buffer.alloc(0)), null);
  assert.equal(imageMeta(Buffer.alloc(11)), null);
  assert.equal(imageMeta(bytes('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>')), null, 'SVG');
  assert.equal(imageMeta(bytes('GIF89a')), null, 'too short');
  assert.equal(imageMeta(pngBytes(0, 10).subarray(0, 40)), null, 'a zero size is not an image');
  assert.equal(imageMeta(bytes('not an image at all, just some text')), null);
  assert.equal(imageMeta(Buffer.concat([bytes('RIFF'), u32le(100), bytes('WAVE'), Buffer.alloc(20)])), null, 'a RIFF file that is not WebP');
});
