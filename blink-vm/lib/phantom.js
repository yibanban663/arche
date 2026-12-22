'use strict';
// PhantomDOM: Per-Session Dynamic Binary TrueType (.ttf) Glyph-Remapping Cipher (v1.0.0)
//   Generates a valid, OTS-compliant binary TrueType font in pure Node.js (<2 ms, ~2.1 KB)
//   whose Private Use Area codepoints (U+E100-U+E13F) are mapped via a per-session HMAC-SHA256
//   permutation to real Liberation Sans (SIL OFL 1.1, Arial/Helvetica metric-compatible)
//   tabular digit vector Bezier outlines (0-9, hint-stripped, zero external font dependency).
//   Combined with CSS `unicode-range: U+E100-E13F`, non-digit Latin/CJK text stays 100% in the
//   site's native font while sensitive multi-digit text runs (phones, IDs, orders, amounts, IPs)
//   render visually indistinguishable from native sans-serif text yet read as PUA cipher codepoints
//   in DOM `innerText`, Accessibility Tree, and copy/paste — with ZERO DOM node insertion!

const crypto = require('node:crypto');

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v & 0xFFFF, 0); return b; };
const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16BE(v, 0); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0, 0); return b; };
const pad4 = (b) => { const r = b.length & 3; return r ? Buffer.concat([b, Buffer.alloc(4 - r)]) : b; };

// Hint-stripped TrueType simple glyph records extracted from LiberationSans-Regular.ttf (SIL OFL 1.1)
// UnitsPerEm=2048, Ascender=1854, Descender=-434, tabular advanceWidth=1139, maxPoints=82, maxContours=3
const SANS_UPM = 2048;
const SANS_ASC = 1854;
const SANS_DESC = -434;
const SANS_ADV = 1139;
const SANS_DIGITS = [
  { lsb: 80,  glyf: Buffer.from('AAIAUP/sBCMFlgATACcAAAEUAg4BIyIuAQI1NBI+ATMyHgESBzQuAiMiDgIVFB4CMzI+AgQjTYW0Zmeyg0tLhLRqZbGETLcoTnFITHRPKClPcklHck8rAsHL/uurSkqqARXM1QEXpkNDpv7p1ajfhTc4hd+not6HOzuH3g==', 'base64') },
  { lsb: 156, glyf: Buffer.from('AAEAnAAABA8FgQAKAAAzNSERBTUlMxEhFZwBZ/7CAU2mAVeZBDzjquX7GJkAAA==', 'base64') },
  { lsb: 103, glyf: Buffer.from('AAEAZwAABAwFlgAoAAAzNT4FNTQuAiMiDgIHJz4DMzIeAhUUDgYHIRVnM5Oin4BPJERfOjZfSi8HuAlCdKNraaRxPDNVcHp8bVYYAt9/dbORfHyIVjxbPh8ePFk7EUyGZToyYpBeR4B0bGdlZmk5mQAAAA==', 'base64') },
  { lsb: 78,  glyf: Buffer.from('AAEATv/sBBkFlgA7AAABFA4CIyIuAic3HgMzMjY1NC4CKwE1MzI+AjU0JiMiBgcnPgMzMh4CFRQOAgcVHgMEGT95s3ODs3Q6CboIK0psSoibRWd5M2ZiM25bO4WDd5MMtQtQe55ZdqpsMyJIb05VflIpAYVhmGk3QWuJSRE4XEIkhoROXzUSnBU3Xklxg3pvDl2KWy07ZYhNPmxWPhAECTtYcAA=', 'base64') },
  { lsb: 47,  glyf: Buffer.from('AAIALwAABDcFgQAKABcAAAERIxEhNQEzETMVAQ4DBwEOAwchA3Gq/WgChb3G/pACEBQVCP6XBRMUFAYB8gE//sEBP4wDtvxMjgN3BR0kJQz97AgaGxoH', 'base64') },
  { lsb: 82,  glyf: Buffer.from('AAEAUv/sBB0FgQAsAAABFA4CIyIuAic3HgMzMj4CNTQuAiMiDgIHIxMhFSEDPgEzMh4CBB1Afrt7b6VyQw62CyhFZUhGclEsKk5xSC1MQTUXsC8DIf2DGzCQY2modkABy2qwf0Y0W3pGFShLOyMrVHpPQW1PLBAcJRQC9pn+QSU1QHWiAAAA', 'base64') },
  { lsb: 104, glyf: Buffer.from('AAIAaP/sBBkFlgAkADgAAAEUDgIjIi4BAjU0Ej4BMzIeAhcHLgEjIg4CFT4BMzIeAgc0LgIjIg4CFRQeAjMyPgIEGTtzqm97uHo9RYK7dkh+Z04XrBx7UUp4VC0xsnNgnG89tyRIakYxZFEzKEtqQkFnSCYBzWqxf0desQEBpLwBHL5gHkNuUB9bUUaL0oxbXz51p3BJdlMtHUFqTE6HZDotVXoA', 'base64') },
  { lsb: 105, glyf: Buffer.from('AAEAaQAABAwFgQAOAAABBgoCFSM0GgI3ITUhBAxqsoBHvFCItGX9CwOjBO+i/tX+0f7BtKkBRQE5AS6TmQAAAA==', 'base64') },
  { lsb: 89,  glyf: Buffer.from('AAMAWf/sBBoFlgApAD0AUQAAARQOAiMiLgI1ND4CNzUuAzU0PgIzMh4CFRQOAgcVHgMDNC4CIyIOAhUUHgIzMj4CEzQuAiMiDgIVFB4CMzI+AgQaOXW2fHy1dzkvT2U2O10/ITlwpm1zqW82IT9dPT1oTCzeGz5kSUdiPxwWOmZQVWc3ESMcRHNWT29FICBGclFScEQdAYlal24+Pm2XWU14VzUJBA4+V2o7SoNjOTpjhEo6alc9DAQKNVd4Akw1WD8jIz9YNSpYSC4uSFj9ozNfSS0tSmE0QWtNKipNbQAA', 'base64') },
  { lsb: 96,  glyf: Buffer.from('AAIAYP/sBBIFlgAkADgAAAEUAg4BIyIuAic3HgEzMj4CNw4DIyIuAjU0PgIzMhIHNC4CIyIOAhUUHgIzMj4CBBJHhL12UYJmSBasHHdbSXlVMAIVSV1sN2CbbDs/eK9v6/LEJUlrRkFoSCcjRmhFMmdTNQLdvP7lvF4hRnBPG1tVRYrQjC9KMxtFfK9rbbB7Qv6kr06KZjsuVXpLR3pZMyJGawAAAA==', 'base64') },
];

function ttfChecksum(buf) {
  const b = pad4(buf);
  let sum = 0;
  for (let i = 0; i < b.length; i += 4) sum = (sum + b.readUInt32BE(i)) >>> 0;
  return sum;
}

// Build a valid OTS-compliant binary TrueType (.ttf) where each cipher codepoint renders its real sans-serif digit!
function buildDigitCipherTtf(codepointToDigit, familyName) {
  const entries = Object.entries(codepointToDigit)
    .map(([cp, d]) => [Number(cp), Number(d)])
    .sort((a, b) => a[0] - b[0]);

  const glyphs = [Buffer.alloc(0)]; // GID 0: empty .notdef
  const hmtxEntries = [[SANS_ADV, 0]];
  for (const [, digit] of entries) {
    const rec = SANS_DIGITS[digit] || SANS_DIGITS[0];
    glyphs.push(pad4(rec.glyf));
    hmtxEntries.push([SANS_ADV, rec.lsb]);
  }
  const numGlyphs = glyphs.length;

  const locaOffsets = [];
  let off = 0;
  for (const g of glyphs) {
    locaOffsets.push(off);
    off += g.length;
  }
  locaOffsets.push(off);
  const glyf = Buffer.concat(glyphs);
  const loca = Buffer.concat(locaOffsets.map((o) => u32(o)));
  const hmtx = Buffer.concat(hmtxEntries.map(([aw, lsb]) => Buffer.concat([u16(aw), i16(lsb)])));

  const head = Buffer.concat([
    u32(0x00010000), u32(0x00010000), u32(0), u32(0x5F0F3CF5),
    u16(0x000B), u16(SANS_UPM),
    Buffer.alloc(16),
    i16(47), i16(-20), i16(1079), i16(1430),
    u16(0), u16(8), i16(2), i16(1), i16(0),
  ]);

  const hhea = Buffer.concat([
    u32(0x00010000), i16(SANS_ASC), i16(SANS_DESC), i16(67), u16(SANS_ADV),
    i16(47), i16(60), i16(1079), i16(1), i16(0), i16(0),
    Buffer.alloc(8), i16(0), u16(numGlyphs),
  ]);

  const maxp = Buffer.concat([
    u32(0x00010000), u16(numGlyphs),
    u16(82), u16(3), u16(0), u16(0), u16(2),
    u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0), u16(0),
  ]);

  const firstChar = entries.length ? entries[0][0] : 0xE100;
  const lastChar = entries.length ? entries[entries.length - 1][0] : 0xE13F;
  const os2 = Buffer.alloc(96);
  os2.writeUInt16BE(4, 0);           // version 4
  os2.writeInt16BE(SANS_ADV, 2);     // xAvgCharWidth
  os2.writeUInt16BE(400, 4);         // usWeightClass (Regular)
  os2.writeUInt16BE(5, 6);           // usWidthClass (Normal)
  os2.writeInt16BE(1331, 10);        // ySubscriptXSize
  os2.writeInt16BE(1433, 12);        // ySubscriptYSize
  os2.writeInt16BE(286, 16);         // ySubscriptYOffset
  os2.writeInt16BE(1331, 18);        // ySuperscriptXSize
  os2.writeInt16BE(1433, 20);        // ySuperscriptYSize
  os2.writeInt16BE(983, 24);         // ySuperscriptYOffset
  os2.writeInt16BE(102, 26);         // yStrikeoutSize
  os2.writeInt16BE(530, 28);         // yStrikeoutPosition
  os2.write('ARCH', 58, 'ascii');
  os2.writeUInt16BE(0x0040, 62);     // fsSelection = REGULAR
  os2.writeUInt16BE(firstChar, 64);
  os2.writeUInt16BE(lastChar, 66);
  os2.writeInt16BE(SANS_ASC, 68);    // sTypoAscender
  os2.writeInt16BE(SANS_DESC, 70);   // sTypoDescender
  os2.writeInt16BE(67, 72);          // sTypoLineGap
  os2.writeUInt16BE(SANS_ASC, 74);   // usWinAscent
  os2.writeUInt16BE(-SANS_DESC, 76); // usWinDescent
  os2.writeUInt32BE(1, 78);          // ulCodePageRange1
  os2.writeInt16BE(1082, 86);        // sxHeight
  os2.writeInt16BE(1466, 88);        // sCapHeight
  os2.writeUInt16BE(1, 94);          // usMaxContext

  const segs = entries.map(([cp], idx) => ({ start: cp, end: cp, delta: ((idx + 1) - cp) & 0xFFFF }));
  segs.push({ start: 0xFFFF, end: 0xFFFF, delta: 1 });
  const segCount = segs.length;
  const searchRange = (1 << Math.floor(Math.log2(segCount))) * 2;
  const entrySelector = Math.floor(Math.log2(segCount));
  const rangeShift = segCount * 2 - searchRange;
  const subLen = 16 + segCount * 8;
  const fmt4 = Buffer.concat([
    u16(4), u16(subLen), u16(0), u16(segCount * 2), u16(searchRange), u16(entrySelector), u16(rangeShift),
    ...segs.map((s) => u16(s.end)),
    u16(0),
    ...segs.map((s) => u16(s.start)),
    ...segs.map((s) => u16(s.delta)),
    ...segs.map(() => u16(0)),
  ]);
  const cmap = Buffer.concat([
    u16(0), u16(2),
    u16(0), u16(3), u32(20),
    u16(3), u16(1), u32(20),
    fmt4,
  ]);

  const post = Buffer.concat([
    u32(0x00030000), u32(0), i16(-217), i16(150), u32(0), u32(0), u32(0), u32(0), u32(0),
  ]);

  const nameStr = Buffer.from(String(familyName || 'XyPhantom'), 'utf16le').swap16();
  const name = Buffer.concat([
    u16(0), u16(1), u16(18),
    u16(3), u16(1), u16(0x0409), u16(1), u16(nameStr.length), u16(0),
    nameStr,
  ]);

  const tables = [
    ['OS/2', os2], ['cmap', cmap], ['glyf', glyf], ['head', head],
    ['hhea', hhea], ['hmtx', hmtx], ['loca', loca], ['maxp', maxp],
    ['name', name], ['post', post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const nT = tables.length;
  const eSel = Math.floor(Math.log2(nT));
  const sRange = (1 << eSel) * 16;
  const rShift = nT * 16 - sRange;
  const header = Buffer.concat([u32(0x00010000), u16(nT), u16(sRange), u16(eSel), u16(rShift)]);

  let offset = 12 + nT * 16;
  const dirParts = [], bodyParts = [];
  let headOffset = 0;
  for (const [tag, raw] of tables) {
    if (tag === 'head') headOffset = offset;
    const padded = pad4(raw);
    dirParts.push(Buffer.from(tag, 'ascii'), u32(ttfChecksum(padded)), u32(offset), u32(raw.length));
    bodyParts.push(padded);
    offset += padded.length;
  }
  const full = Buffer.concat([header, ...dirParts, ...bodyParts]);
  const adj = (0xB1B0AFBA - ttfChecksum(full)) >>> 0;
  full.writeUInt32BE(adj, headOffset + 8);
  return full;
}

function createPhantomEngine(secret, opts) {
  const o = opts || {};
  const maxCache = Math.max(32, Number(o.maxCache) || 1024);
  const cache = new Map();
  const keyMat = String(secret || 'arche-phantom-default');

  function getSessionCipher(sessionKey) {
    const sk = String(sessionKey || 'anon');
    let rec = cache.get(sk);
    if (rec) return rec;
    const hmac = (lbl) => crypto.createHmac('sha256', keyMat).update(sk + ':' + lbl).digest('hex');
    const family = 'XyPh_' + hmac('fam').slice(0, 8);
    const attrKey = 'data-xy-' + hmac('attr').slice(0, 6);
    const attrSalt = hmac('salt').slice(0, 8);
    const trapId = 'xy-exp-' + hmac('trap').slice(0, 6);
    const zwcPool = ['\u200B', '\u200C', '\u2060'];
    const zwcSeed = parseInt(hmac('zwc').slice(0, 8), 16) >>> 0;
    const pool = Array.from({ length: 64 }, (_, i) => 0xE100 + i);
    const perm = [];
    for (let d = 0; d < 10; d++) {
      const idx = parseInt(hmac('d' + d).slice(0, 4), 16) % pool.length;
      perm.push(pool.splice(idx, 1)[0]);
    }
    const cpToDigit = {};
    for (let d = 0; d < 10; d++) cpToDigit[perm[d]] = d;
    const ttf = buildDigitCipherTtf(cpToDigit, family);
    const b64 = ttf.toString('base64');
    // unicode-range ensures ONLY PUA cipher codepoints use this font; all Latin/CJK keeps original site font!
    const fontCss = `@font-face{font-family:'${family}';src:url('data:font/ttf;base64,${b64}') format('truetype');unicode-range:U+E100-E13F;font-display:swap;}`
      + `body{font-family:'${family}',sans-serif;}`;
    rec = { family, perm, ttfBytes: ttf.length, b64, fontCss, attrKey, attrSalt, trapId, zwcPool, zwcSeed };
    if (cache.size >= maxCache) cache.delete(cache.keys().next().value);
    cache.set(sk, rec);
    return rec;
  }

  // PhantomDOM 2.0 AI-Shield text fragmentation:
  // Interleaves per-session invisible zero-width chars between CJK/ASCII words so human vision is 100% unchanged
  // while exact-string DOM scrapers, regex extractors, and AI Browser Agents fail keyword/token matching!
  function fragmentTextForAiShield(str, cipher) {
    const s = String(str || '');
    if (!cipher || s.length < 4 || !/[\u4e00-\u9fffA-Za-z]/.test(s)) return s;
    const pool = cipher.zwcPool || ['\u200B', '\u200C', '\u2060'];
    let h = cipher.zwcSeed || 0x9e3779b9;
    let out = '';
    let run = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      out += ch;
      const code = s.charCodeAt(i);
      const isWordChar = (code >= 0x4E00 && code <= 0x9FFF) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      if (isWordChar) {
        run++;
        if (run >= 2 && i + 1 < s.length) {
          const next = s.charCodeAt(i + 1);
          const nextIsWord = (next >= 0x4E00 && next <= 0x9FFF) || (next >= 65 && next <= 90) || (next >= 97 && next <= 122);
          if (nextIsWord) {
            h = ((h * 1664525 + 1013904223) >>> 0);
            out += pool[h % pool.length];
            run = 0;
          }
        }
      } else {
        run = 0;
      }
    }
    return out;
  }

  // Cipher multi-digit sensitive runs (3+ consecutive digits, e.g. phones, orders, IDs, amounts, dates)
  // STRICTLY inside non-tag, non-script/style/textarea/option text nodes — ZERO DOM structure changes!
  function encodeTextNodes(htmlStr, perm) {
    if (typeof htmlStr !== 'string' || !htmlStr) return htmlStr;
    const SKIP_TAGS = new Set(['script', 'style', 'textarea', 'option', 'title']);
    let out = '';
    let i = 0;
    const len = htmlStr.length;
    let skipTag = null;
    while (i < len) {
      const lt = htmlStr.indexOf('<', i);
      const chunkEnd = lt < 0 ? len : lt;
      if (chunkEnd > i) {
        const text = htmlStr.slice(i, chunkEnd);
        if (skipTag) {
          out += text;
        } else {
          out += text.replace(/&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|(\d{3,})/g, (m, run) => {
            if (!run) return m;
            let s = '';
            for (let k = 0; k < run.length; k++) s += String.fromCharCode(perm[run.charCodeAt(k) - 48]);
            return s;
          });
        }
      }
      if (lt < 0) break;
      const gt = htmlStr.indexOf('>', lt);
      if (gt < 0) { out += htmlStr.slice(lt); break; }
      const tagToken = htmlStr.slice(lt, gt + 1);
      out += tagToken;
      const mClose = /^<\/([a-zA-Z0-9-]+)/.exec(tagToken);
      const mOpen = !mClose ? /^<([a-zA-Z0-9-]+)/.exec(tagToken) : null;
      if (mClose && skipTag && mClose[1].toLowerCase() === skipTag) skipTag = null;
      else if (mOpen && !skipTag && SKIP_TAGS.has(mOpen[1].toLowerCase()) && !tagToken.endsWith('/>')) skipTag = mOpen[1].toLowerCase();
      i = gt + 1;
    }
    return out;
  }

  function injectFontIntoCss(cssStr, cipher) {
    const raw = String(cssStr || '');
    const patched = raw.replace(/(font-family\s*:\s*)([^;{}]+)/gi, (m, pfx, val) => {
      if (val.includes(cipher.family)) return m;
      return `${pfx}'${cipher.family}',${val}`;
    });
    return cipher.fontCss + '\n' + patched;
  }

  function applyToPage(page, sessionKey) {
    if (!page || typeof page.html !== 'string') return page;
    const cipher = getSessionCipher(sessionKey);
    const encHtml = encodeTextNodes(page.html, cipher.perm);
    const encCss = injectFontIntoCss(page.css, cipher);
    return Object.assign({}, page, { html: encHtml, css: encCss, _phantom: cipher.family });
  }

  return { getSessionCipher, applyToPage, encodeTextNodes, fragmentTextForAiShield, stats: () => ({ cachedSessions: cache.size }) };
}

module.exports = { createPhantomEngine, buildDigitCipherTtf };
