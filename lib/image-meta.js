'use strict';
// v0.156 图片头解析：只读文件开头的字节，给出解码后的像素尺寸——不解码像素，不依赖第三方库。
// 大图占位（lib/image-placeholder.js）据此判断一张图在隔离浏览器里解码后有多大。
// 返回 { format, width, height }，认不出返回 null。尺寸是浏览器报的 naturalWidth / naturalHeight 的口径：
// JPEG 带 EXIF 方向 5–8（转了 90° / 270°）、PNG 的 eXIf 块里带同样的方向时宽高对调。EXIF 只认第一个带它的段，
// 只认“16 位整数、个数 1”的写法——都是照 Chrome 的做法定的（实测 156：存成 32 位、个数不是 1、放在第二个段里的一律当作没有）。
// 支持 PNG、JPEG（含渐进式）、GIF、WebP（有损 / 无损 / 扩展格式）、BMP、AVIF、ICO（取最大的一档）；SVG、TIFF 等返回 null（调用方照原样放行）。
// AVIF 带 clap（裁边）或 irot 转 90° / 270° 的也返回 null：前者裁多少是分数运算，后者各浏览器版本对 naturalWidth / naturalHeight 的口径不一。

function ok(format, width, height) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= 1000000 && height <= 1000000 ? { format, width, height } : null;
}

// JPEG：从头扫到图像数据开始（SOS），帧头（SOF）里取高宽；方向只认第一个带 Exif\0\0 的 APP1 段（浏览器也只认这一个）
function jpeg(b) {
  const limit = Math.min(b.length, 262144);
  let o = 2, orientation = 1, exifSeen = false, size = null;
  while (o + 4 <= limit) {
    if (b[o] !== 0xff) { o++; continue; }
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; } // 填充字节
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; } // 没有长度字段的标记
    if (m === 0xd9 || m === 0xda) break; // 图像数据开始了（或文件结束）
    const len = b.readUInt16BE(o + 2);
    if (len < 2 || o + 2 + len > b.length) break;
    if (!size && m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) size = ok('jpeg', b.readUInt16BE(o + 7), b.readUInt16BE(o + 5));
    if (m === 0xe1 && !exifSeen && b.toString('latin1', o + 4, o + 10) === 'Exif\0\0') { exifSeen = true; orientation = exifOrientation(b, o + 4, len - 2) || 1; } // 只看第一个带 EXIF 的段（XMP 也走 APP1）
    o += 2 + len;
  }
  if (!size) return null;
  return orientation >= 5 ? { format: 'jpeg', width: size.height, height: size.width } : size; // 方向 5–8 是转了 90° / 270° 的
}
// APP1 段：Exif\0\0 之后是 TIFF 头
function exifOrientation(b, start, segLen) {
  if (segLen < 14 || b.toString('latin1', start, start + 6) !== 'Exif\0\0') return 0;
  return tiffOrientation(b, start + 6, start + segLen);
}
// TIFF 头（II 小端 / MM 大端），第一个目录里标签 0x0112 是方向。JPEG 的 APP1 与 PNG 的 eXIf 块里都是这一段。
// 照浏览器的规矩只认“16 位整数、个数 1”的写法（实测 Chrome 156：存成 32 位、个数不是 1 的一律当作没有）
function tiffOrientation(b, t, end) {
  const le = b[t] === 0x49 && b[t + 1] === 0x49, be = b[t] === 0x4d && b[t + 1] === 0x4d;
  if (!le && !be) return 0;
  const u16 = (i) => (le ? b.readUInt16LE(i) : b.readUInt16BE(i));
  const u32 = (i) => (le ? b.readUInt32LE(i) : b.readUInt32BE(i));
  if (t + 8 > end) return 0;
  let ifd = t + u32(t + 4);
  if (ifd + 2 > end) return 0;
  const n = u16(ifd); ifd += 2;
  for (let i = 0; i < n; i++, ifd += 12) {
    if (ifd + 12 > end) return 0;
    if (u16(ifd) === 0x0112) {
      if (u16(ifd + 2) !== 3 || u32(ifd + 4) !== 1) return 0;
      const v = u16(ifd + 8);
      return v >= 1 && v <= 8 ? v : 0;
    }
  }
  return 0;
}

// PNG：IHDR 里的宽高；eXIf 块里带方向 5–8 的（转了 90° / 270°），浏览器报的 naturalWidth / naturalHeight 是对调后的
function png(b) {
  const size = ok('png', b.readUInt32BE(16), b.readUInt32BE(20));
  if (!size) return null;
  const limit = Math.min(b.length, 262144);
  for (let o = 8; o + 8 <= limit;) {
    const type = b.toString('latin1', o + 4, o + 8), len = b.readUInt32BE(o);
    if (type === 'IDAT') break; // 像素数据开始了
    if (type === 'eXIf') {
      const orientation = tiffOrientation(b, o + 8, Math.min(o + 8 + len, b.length));
      return orientation >= 5 ? { format: 'png', width: size.height, height: size.width } : size;
    }
    o += 12 + len;
  }
  return size;
}

function webp(b) {
  let o = 12;
  while (o + 8 <= b.length) {
    const tag = b.toString('latin1', o, o + 4), len = b.readUInt32LE(o + 4), d = o + 8;
    if (tag === 'VP8X') return d + 10 <= b.length ? ok('webp', 1 + b.readUIntLE(d + 4, 3), 1 + b.readUIntLE(d + 7, 3)) : null; // 画布尺寸，各减了一
    if (tag === 'VP8L') {
      if (d + 5 > b.length || b[d] !== 0x2f) return null;
      const bits = b.readUInt32LE(d + 1);
      return ok('webp', 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
    if (tag === 'VP8 ') {
      if (d + 10 > b.length || b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) return null;
      return ok('webp', b.readUInt16LE(d + 6) & 0x3fff, b.readUInt16LE(d + 8) & 0x3fff);
    }
    o = d + len + (len & 1);
  }
  return null;
}

// AVIF（ISO 基础媒体格式）：ftyp 的品牌里有 avif 才认；取 mdat 之前最大的 ispe（拼图式的大图，整图那一档比分块大）。
// 带 clap（干净光圈，浏览器会裁掉一圈）或 irot 转 90° / 270° 的不碰，照原样放行：前者裁多少是分数运算，
// 后者 naturalWidth / naturalHeight 要不要对调，浏览器各家各版本的做法不一（实测 Chrome 156 不转），不值得赌
function avif(b) {
  const ftypSize = b.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > b.length) return null;
  let isAvif = false;
  for (let i = 8; i + 4 <= Math.min(ftypSize, 136); i += 4) { const brand = b.toString('latin1', i, i + 4); if (brand === 'avif' || brand === 'avis') { isAvif = true; break; } } // 主品牌与兼容品牌，每 4 字节一个
  if (!isAvif) return null;
  const limit = Math.min(b.length, 262144);
  let best = null;
  for (let i = 8; i + 4 <= limit; i++) {
    const size = b.readUInt32BE(i - 4), tag = b.toString('latin1', i, i + 4);
    if (tag === 'mdat' && size >= 8) break; // 像素数据之前只有这些属性盒
    if (tag === 'clap' && size >= 8) return null;
    if (tag === 'irot' && size === 9 && i + 5 <= limit && (b[i + 4] & 1)) return null; // 盒里只有一个字节，低两位是逆时针转 90° 的次数
    if (tag === 'ispe' && size === 20 && i + 16 <= limit) {
      const item = ok('avif', b.readUInt32BE(i + 8), b.readUInt32BE(i + 12)); // 版本与标志 4 字节之后是宽、高
      if (item && (!best || item.width * item.height > best.width * best.height)) best = item;
    }
  }
  return best;
}

function ico(b) {
  const n = Math.min(b.readUInt16LE(4), 256);
  let best = null;
  for (let i = 0; i < n; i++) {
    const o = 6 + i * 16;
    if (o + 16 > b.length) break;
    const item = ok('ico', b[o] || 256, b[o + 1] || 256); // 0 表示 256
    if (item && (!best || item.width * item.height > best.width * best.height)) best = item;
  }
  return best;
}

function imageMeta(input) {
  let b;
  try { b = Buffer.isBuffer(input) ? input : Buffer.from(input); } catch (e) { return null; }
  if (!b || b.length < 12) return null;
  try {
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return b.length >= 24 ? png(b) : null;
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return ok('gif', b.readUInt16LE(6), b.readUInt16LE(8));
    if (b[0] === 0x42 && b[1] === 0x4d) return b.length >= 26 ? ok('bmp', b.readInt32LE(18), Math.abs(b.readInt32LE(22))) : null; // 高可以是负的（自上而下存）
    if (b[0] === 0xff && b[1] === 0xd8) return jpeg(b);
    if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webp(b);
    if (b.readUInt32BE(4) === 0x66747970) return avif(b); // "ftyp"
    if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return ico(b);
  } catch (e) { return null; }
  return null;
}

module.exports = { imageMeta };
