// Streaming 3MF writer for large painted models.
//
// The vendored Texture2Paint writer knows each slicer's dialect but builds an XML
// node per vertex and triangle, which costs about a minute and several gigabytes
// at a million triangles. Here it writes a tiny stand-in document with the same
// parts, objects and paint regions; the stand-in meshes are then replaced by the
// real ones, written straight to pooled pre-sized ASCII byte buffers and compressed
// with an ultra-fast RFC 1951 Fixed-Huffman 1-probe LZ77 DEFLATE + Slice-by-8 CRC32
// ZIP writer. Every slicer-specific detail still comes from the vendored writer.
import { createDocument, writeDocument, identity, getTarget } from './vendor/three-mf/index.js';
// The archive helpers are not re-exported by the vendored index.
import { unzipSync } from './vendor/three-mf/chunk-5WIV2BUJ.js';

const encoder = new TextEncoder(), decoder = new TextDecoder();

// Base-100 ASCII digit pair table ('00'..'99') for fast integer/fixed-point formatting.
const DIGITS = new Uint8Array(200);
for (let i = 0; i < 100; i++) {
  DIGITS[i * 2] = 48 + ((i / 10) | 0);
  DIGITS[i * 2 + 1] = 48 + (i % 10);
}
const intScratch = new Uint8Array(12);

// Writes non-negative 32-bit integer `n` in ASCII decimal into `buf` at `pos`.
function writeUint(buf, pos, n) {
  if (n < 10) { buf[pos] = 48 + n; return pos + 1; }
  if (n < 100) {
    const d = n << 1;
    buf[pos] = DIGITS[d]; buf[pos + 1] = DIGITS[d + 1];
    return pos + 2;
  }
  if (n < 1000) {
    const q = (n / 100) | 0, r = (n - q * 100) << 1;
    buf[pos] = 48 + q; buf[pos + 1] = DIGITS[r]; buf[pos + 2] = DIGITS[r + 1];
    return pos + 3;
  }
  if (n < 10000) {
    const q = (n / 100) | 0, r = (n - q * 100) << 1, q2 = q << 1;
    buf[pos] = DIGITS[q2]; buf[pos + 1] = DIGITS[q2 + 1];
    buf[pos + 2] = DIGITS[r]; buf[pos + 3] = DIGITS[r + 1];
    return pos + 4;
  }
  if (n < 100000) {
    const q = (n / 10000) | 0, rem = n - q * 10000;
    const h = (rem / 100) | 0, l = (rem - h * 100) << 1, h2 = h << 1;
    buf[pos] = 48 + q;
    buf[pos + 1] = DIGITS[h2]; buf[pos + 2] = DIGITS[h2 + 1];
    buf[pos + 3] = DIGITS[l]; buf[pos + 4] = DIGITS[l + 1];
    return pos + 5;
  }
  let k = 12;
  while (n >= 100) {
    const q = Math.floor(n / 100), r = (n - q * 100) << 1;
    intScratch[--k] = DIGITS[r + 1];
    intScratch[--k] = DIGITS[r];
    n = q;
  }
  if (n >= 10) {
    const r = n << 1;
    buf[pos++] = DIGITS[r]; buf[pos++] = DIGITS[r + 1];
  } else {
    buf[pos++] = 48 + n;
  }
  while (k < 12) buf[pos++] = intScratch[k++];
  return pos;
}

// Writes ASCII bytes identical to String(Math.round(value * 1e5) / 1e5 + 0).
// Fast path strictly bounded to |value| <= 21474836 so integer part ip <= 2^31 - 1 (overflow-free).
function writeShort(buf, pos, value) {
  if (value >= -21474836 && value <= 21474836) {
    const s = Math.round(value * 1e5);
    if (s === 0) { buf[pos] = 48; return pos + 1; }
    let abs = s;
    if (abs < 0) { buf[pos++] = 45; abs = -abs; }
    const ip = Math.trunc(abs / 100000);
    const fp = abs - ip * 100000;
    pos = writeUint(buf, pos, ip);
    if (fp !== 0) {
      buf[pos++] = 46; // '.'
      const d4 = (fp / 10000) | 0;
      const r4 = fp - d4 * 10000;
      const h = (r4 / 100) | 0;
      const l = (r4 - h * 100) << 1;
      const h2 = h << 1;
      buf[pos] = 48 + d4;
      buf[pos + 1] = DIGITS[h2];
      buf[pos + 2] = DIGITS[h2 + 1];
      buf[pos + 3] = DIGITS[l];
      buf[pos + 4] = DIGITS[l + 1];
      pos += 5;
      while (buf[pos - 1] === 48) pos--;
    }
    return pos;
  }
  const str = String(Math.round(value * 1e5) / 1e5 + 0);
  for (let i = 0; i < str.length; i++) buf[pos++] = str.charCodeAt(i);
  return pos;
}

// --- Ultra-Fast RFC 1951 Fixed-Huffman 1-Probe LZ77 DEFLATE + Slice-by-8 CRC32 ZIP Writer ---
let deflateReady = false;
let LIT_CODE, LIT_LEN, LEN_PACK_BITS, LEN_PACK_N, DIST_REV, DIST_PACK_BITS, DIST_PACK_N;
const DIST_LUT_MAX = 2048;
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
let crc0, crc1, crc2, crc3, crc4, crc5, crc6, crc7, lzHead;
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_SHIFT = 32 - HASH_BITS;
let _deflateScratch = null;
let _xmlScratch = null;

function initDeflate() {
  if (deflateReady) return;
  deflateReady = true;
  const revBits = (v, n) => { let r = 0; for (let i = 0; i < n; i++) { r = (r << 1) | (v & 1); v >>>= 1; } return r; };
  LIT_CODE = new Uint16Array(288); LIT_LEN = new Uint8Array(288);
  for (let i = 0; i <= 143; i++) { LIT_CODE[i] = revBits(0x30 + i, 8); LIT_LEN[i] = 8; }
  for (let i = 144; i <= 255; i++) { LIT_CODE[i] = revBits(0x190 + (i - 144), 9); LIT_LEN[i] = 9; }
  for (let i = 256; i <= 279; i++) { LIT_CODE[i] = revBits(i - 256, 7); LIT_LEN[i] = 7; }
  for (let i = 280; i <= 287; i++) { LIT_CODE[i] = revBits(0xC0 + (i - 280), 8); LIT_LEN[i] = 8; }
  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  LEN_PACK_BITS = new Uint32Array(259); LEN_PACK_N = new Uint8Array(259);
  for (let c = 0; c < 29; c++) {
    const base = LEN_BASE[c], eb = LEN_EXTRA[c], maxL = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
    const hCode = LIT_CODE[257 + c], hLen = LIT_LEN[257 + c];
    for (let l = base; l <= maxL; l++) { LEN_PACK_BITS[l] = hCode | ((l - base) << hLen); LEN_PACK_N[l] = hLen + eb; }
  }
  DIST_REV = new Uint8Array(30);
  for (let c = 0; c < 30; c++) DIST_REV[c] = revBits(c, 5);
  DIST_PACK_BITS = new Uint32Array(DIST_LUT_MAX + 1);
  DIST_PACK_N = new Uint8Array(DIST_LUT_MAX + 1);
  for (let d = 1; d <= DIST_LUT_MAX; d++) {
    if (d <= 4) {
      DIST_PACK_BITS[d] = DIST_REV[d - 1];
      DIST_PACK_N[d] = 5;
    } else {
      const dm = d - 1, msb = 31 - Math.clz32(dm), eb = msb - 1;
      const dCode = (msb << 1) + ((dm >>> eb) & 1);
      DIST_PACK_BITS[d] = DIST_REV[dCode] | ((dm & ((1 << eb) - 1)) << 5);
      DIST_PACK_N[d] = 5 + eb;
    }
  }
  crc0 = new Uint32Array(256); crc1 = new Uint32Array(256); crc2 = new Uint32Array(256); crc3 = new Uint32Array(256);
  crc4 = new Uint32Array(256); crc5 = new Uint32Array(256); crc6 = new Uint32Array(256); crc7 = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc0[i] = c;
  }
  for (let i = 0; i < 256; i++) {
    crc1[i] = (crc0[i] >>> 8) ^ crc0[crc0[i] & 255];
    crc2[i] = (crc1[i] >>> 8) ^ crc0[crc1[i] & 255];
    crc3[i] = (crc2[i] >>> 8) ^ crc0[crc2[i] & 255];
    crc4[i] = (crc3[i] >>> 8) ^ crc0[crc3[i] & 255];
    crc5[i] = (crc4[i] >>> 8) ^ crc0[crc4[i] & 255];
    crc6[i] = (crc5[i] >>> 8) ^ crc0[crc5[i] & 255];
    crc7[i] = (crc6[i] >>> 8) ^ crc0[crc6[i] & 255];
  }
  lzHead = new Int32Array(HASH_SIZE);
}

function crc32Fast(b) {
  let c = 0xffffffff, i = 0, n = b.length;
  const t0 = crc0, t1 = crc1, t2 = crc2, t3 = crc3, t4 = crc4, t5 = crc5, t6 = crc6, t7 = crc7;
  if (IS_LE && n >= 16) {
    const mis = (4 - (b.byteOffset & 3)) & 3;
    while (i < mis) c = t0[(c ^ b[i++]) & 255] ^ (c >>> 8);
    const u32 = new Uint32Array(b.buffer, b.byteOffset + i, (n - i) >>> 2);
    const wLim = u32.length - 1;
    let w = 0;
    for (; w < wLim; w += 2) {
      c ^= u32[w];
      const d = u32[w + 1];
      c = t7[c & 255] ^ t6[(c >>> 8) & 255] ^ t5[(c >>> 16) & 255] ^ t4[c >>> 24]
        ^ t3[d & 255] ^ t2[(d >>> 8) & 255] ^ t1[(d >>> 16) & 255] ^ t0[d >>> 24];
    }
    i += w << 2;
  }
  while (i < n) c = t0[(c ^ b[i++]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Fast 1-probe direct-mapped LZ77 + Fixed-Huffman DEFLATE writing into pooled scratch buffer.
function fastDeflateRaw(src) {
  const n = src.length;
  const need = n + (n >>> 2) + 64;
  if (!_deflateScratch || _deflateScratch.length < need) _deflateScratch = new Uint8Array(Math.max(need, 65536));
  const out = _deflateScratch;
  const head = lzHead;
  const litC = LIT_CODE, litL = LIT_LEN, lenB = LEN_PACK_BITS, lenN = LEN_PACK_N;
  const dRev = DIST_REV, dBits = DIST_PACK_BITS, dN = DIST_PACK_N;
  head.fill(-32769);
  let op = 0, bitBuf = 3, bitCnt = 3; // BFINAL=1, BTYPE=01 (Fixed Huffman)
  let i = 0;
  const limit = n - 4;
  while (i <= limit) {
    const b0 = src[i], b1 = src[i + 1], b2 = src[i + 2], b3 = src[i + 3];
    const h = Math.imul(b0 | (b1 << 8) | (b2 << 16) | (b3 << 24), 0x1e35a7bd) >>> HASH_SHIFT;
    const p = head[h];
    head[h] = i;
    const d = i - p;
    if (d > 0 && d <= 32768 && src[p] === b0 && src[p + 1] === b1 && src[p + 2] === b2 && src[p + 3] === b3) {
      let maxLen = n - i;
      if (maxLen > 258) maxLen = 258;
      let m = 4;
      const mLim4 = maxLen - 3;
      while (m < mLim4 && src[p + m] === src[i + m] && src[p + m + 1] === src[i + m + 1] && src[p + m + 2] === src[i + m + 2] && src[p + m + 3] === src[i + m + 3]) m += 4;
      while (m < maxLen && src[p + m] === src[i + m]) m++;

      bitBuf |= lenB[m] << bitCnt;
      bitCnt += lenN[m];
      if (bitCnt >= 16) {
        out[op] = bitBuf & 255; out[op + 1] = (bitBuf >>> 8) & 255;
        op += 2; bitBuf >>>= 16; bitCnt -= 16;
      }
      if (bitCnt >= 8) { out[op++] = bitBuf & 255; bitBuf >>>= 8; bitCnt -= 8; }
      if (d <= DIST_LUT_MAX) {
        bitBuf |= dBits[d] << bitCnt;
        bitCnt += dN[d];
      } else {
        const dm = d - 1;
        const msb = 31 - Math.clz32(dm);
        const eb = msb - 1;
        const dCode = (msb << 1) + ((dm >>> eb) & 1);
        bitBuf |= (dRev[dCode] | ((dm & ((1 << eb) - 1)) << 5)) << bitCnt;
        bitCnt += 5 + eb;
      }
      if (bitCnt >= 16) {
        out[op] = bitBuf & 255; out[op + 1] = (bitBuf >>> 8) & 255;
        op += 2; bitBuf >>>= 16; bitCnt -= 16;
      }
      if (bitCnt >= 8) { out[op++] = bitBuf & 255; bitBuf >>>= 8; bitCnt -= 8; }

      // Insert 1 tail anchor near end of match for chaining adjacent XML attributes at ~0 cost
      const j = i + m - 2;
      if (j > i && j <= limit) {
        const hj = Math.imul(src[j] | (src[j + 1] << 8) | (src[j + 2] << 16) | (src[j + 3] << 24), 0x1e35a7bd) >>> HASH_SHIFT;
        head[hj] = j;
      }
      i += m;
    } else {
      bitBuf |= litC[b0] << bitCnt;
      bitCnt += litL[b0];
      if (bitCnt >= 16) {
        out[op] = bitBuf & 255; out[op + 1] = (bitBuf >>> 8) & 255;
        op += 2; bitBuf >>>= 16; bitCnt -= 16;
      }
      i++;
    }
  }
  while (i < n) {
    const c = src[i++];
    bitBuf |= litC[c] << bitCnt;
    bitCnt += litL[c];
    while (bitCnt >= 8) { out[op++] = bitBuf & 255; bitBuf >>>= 8; bitCnt -= 8; }
  }
  bitCnt += 7; // EOB symbol 256 (7 zero bits)
  while (bitCnt > 0) { out[op++] = bitBuf & 255; bitBuf >>>= 8; bitCnt -= 8; }
  return out.slice(0, op);
}

const nativeDeflateRaw = typeof globalThis.Bun?.deflateSync === 'function' ? globalThis.Bun.deflateSync : null;
const nativeCrc32 = typeof globalThis.Bun?.hash?.crc32 === 'function' ? globalThis.Bun.hash.crc32 : null;

function fastZipDeflate(files) {
  if (!nativeDeflateRaw || !nativeCrc32) initDeflate();
  const names = Object.keys(files);
  const entries = new Array(names.length);
  let total = 22;
  for (let i = 0; i < names.length; i++) {
    const raw = files[names[i]];
    const nameB = encoder.encode(names[i]);
    const crc = nativeCrc32 ? (nativeCrc32(raw) >>> 0) : crc32Fast(raw);
    const comp = raw.length > 64
      ? (nativeDeflateRaw ? nativeDeflateRaw(raw, { level: 2 }) : fastDeflateRaw(raw))
      : raw;
    const method = (comp !== raw && comp.length < raw.length) ? 8 : 0;
    const data = method === 8 ? comp : raw;
    entries[i] = { nameB, rawLen: raw.length, data, crc, method, offset: 0 };
    total += 30 + nameB.length + data.length + 46 + nameB.length;
  }
  if (total > 0xffffffff || entries.length > 0xffff) throw new Error('The archive is too large; export fewer colors or a smaller model');
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  let at = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    e.offset = at;
    view.setUint32(at, 0x04034b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 0x0800, true);
    view.setUint16(at + 8, e.method, true);
    view.setUint16(at + 12, 0x21, true);
    view.setUint32(at + 14, e.crc, true);
    view.setUint32(at + 18, e.data.length, true);
    view.setUint32(at + 22, e.rawLen, true);
    view.setUint16(at + 26, e.nameB.length, true);
    out.set(e.nameB, at + 30);
    out.set(e.data, at + 30 + e.nameB.length);
    at += 30 + e.nameB.length + e.data.length;
  }
  const cdStart = at;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    view.setUint32(at, 0x02014b50, true);
    view.setUint16(at + 4, 20, true);
    view.setUint16(at + 6, 20, true);
    view.setUint16(at + 8, 0x0800, true);
    view.setUint16(at + 10, e.method, true);
    view.setUint16(at + 14, 0x21, true);
    view.setUint32(at + 16, e.crc, true);
    view.setUint32(at + 20, e.data.length, true);
    view.setUint32(at + 24, e.rawLen, true);
    view.setUint16(at + 28, e.nameB.length, true);
    view.setUint32(at + 42, e.offset, true);
    out.set(e.nameB, at + 46);
    at += 46 + e.nameB.length;
  }
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 8, entries.length, true);
  view.setUint16(at + 10, entries.length, true);
  view.setUint32(at + 12, at - cdStart, true);
  view.setUint32(at + 16, cdStart, true);
  return out;
}

const B_MESH_OPEN = encoder.encode('<mesh><vertices>');
const B_VERTS_CLOSE = encoder.encode('</vertices><triangles>');
const B_MESH_CLOSE = encoder.encode('</triangles></mesh>');

function regionsOf(part) {
  const r = part.regions;
  if (!r || r.length === 0) return [0];
  const seen = new Uint8Array(256);
  let overflow = false;
  for (let i = 0; i < r.length; i++) {
    const v = r[i];
    if ((v & 255) === v) seen[v] = 1;
    else { overflow = true; break; }
  }
  if (!overflow) {
    const out = [];
    for (let i = 0; i < 256; i++) if (seen[i]) out.push(i);
    return out;
  }
  return [...new Set(r)].sort((a, b) => a - b);
}

const vendorPart = (part, i, mesh, paint) => ({
  id: 'model/' + i, name: part.name, kind: 'ModelPart', mesh, paint, transform: identity(), overrides: {},
  ...(part.defaultRegion === undefined ? {} : { defaultRegion: part.defaultRegion })
});
const vendorDocument = (parts, palette, name) => createDocument([{ id: 'model', name, printable: true, transform: identity(), overrides: {}, parts }], palette);

// Collision-proof length-prefixed LRU cache for stand-in 3MF skeletons (M0108 / H104).
const SKELETON_CACHE = new Map();
const MAX_CACHE = 32;
function lp(s) { const str = String(s); return `${str.length}:${str}`; }
function cacheKey(target, name, palette, parts, used) {
  let k = `${lp(target)}|${lp(name)}|${palette.length}:`;
  for (let i = 0; i < palette.length; i++) k += lp(palette[i]);
  k += `|${parts.length}:`;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], dr = p.defaultRegion === undefined ? 'u' : String(p.defaultRegion);
    k += `${lp(p.name)},${lp(dr)},${used[i].join('.')};`;
  }
  return k;
}

function getSkeleton(target, name, palette, parts, used) {
  const key = cacheKey(target, name, palette, parts, used);
  const hit = SKELETON_CACHE.get(key);
  if (hit) {
    SKELETON_CACHE.delete(key);
    SKELETON_CACHE.set(key, hit);
    return hit;
  }
  const standIn = vendorDocument(parts.map((part, i) => vendorPart(
    part, i,
    { vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0], triangles: used[i].flatMap(() => [0, 1, 2]) },
    used[i].map(region => ({ region }))
  )), palette, name);
  const files = unzipSync(writeDocument(standIn, { mode: 'create', target }).bytes);
  const parsed = parseSkeleton(files, parts, used);
  if (parsed) {
    if (SKELETON_CACHE.size >= MAX_CACHE) SKELETON_CACHE.delete(SKELETON_CACHE.keys().next().value);
    SKELETON_CACHE.set(key, parsed);
  }
  return parsed;
}

function parseSkeleton(files, parts, used) {
  const path = Object.keys(files).find(key => /3dmodel\.model$/i.test(key));
  if (!path) return null;
  const text = decoder.decode(files[path]);
  const meshes = [...text.matchAll(/<mesh>[\s\S]*?<\/mesh>/g)];
  const merged = meshes.length === 1 && parts.length > 1;
  if (!merged && meshes.length !== parts.length) return null;
  const found = meshes.flatMap(mesh => [...mesh[0].matchAll(/<triangle v1="\d+" v2="\d+" v3="\d+"([^>]*?)\/>/g)].map(m => m[1]));
  if (found.length !== used.reduce((sum, list) => sum + list.length, 0)) return null;
  if (!merged && meshes.some((mesh, i) => (mesh[0].match(/<triangle /g) ?? []).length !== used[i].length)) return null;

  const suffixes = [];
  let next = 0, maxSuffixLen = 0;
  for (const list of used) {
    const map = new Map();
    let maxR = 0;
    for (const region of list) {
      const bytes = encoder.encode(found[next++]);
      if (bytes.length > maxSuffixLen) maxSuffixLen = bytes.length;
      map.set(region, bytes);
      if (region > maxR) maxR = region;
    }
    let arr = null;
    if (maxR < 256) {
      arr = new Array(maxR + 1);
      for (const [r, b] of map) arr[r] = b;
    }
    suffixes.push({ map, arr, plain: map.get(0) });
  }

  const segments = [];
  let at = 0;
  for (let i = 0; i < meshes.length; i++) {
    segments.push(encoder.encode(text.slice(at, meshes[i].index)));
    at = meshes[i].index + meshes[i][0].length;
  }
  segments.push(encoder.encode(text.slice(at)));

  const configPath = Object.keys(files).find(key => key !== path && /<volume firstid="\d+" lastid="\d+"/.test(decoder.decode(files[key])));
  if (merged && !configPath) return null;
  const configText = configPath ? decoder.decode(files[configPath]) : null;
  const groups = merged ? [parts.map((_, i) => i)] : parts.map((_, i) => [i]);

  return { files, path, segments, groups, suffixes, maxSuffixLen, configPath, configText };
}

function growBuf(buf, pos, need) {
  let cap = buf.length;
  while (pos + need > cap) cap = Math.max(cap * 2, pos + need + 1024);
  const grown = new Uint8Array(cap);
  grown.set(buf.subarray(0, pos));
  _xmlScratch = grown;
  return grown;
}

function writeVerticesChunk(buf, pos, v) {
  const vLen = v.length;
  for (let i = 0; i < vLen; i += 3) {
    buf[pos] = 60; buf[pos + 1] = 118; buf[pos + 2] = 101; buf[pos + 3] = 114;
    buf[pos + 4] = 116; buf[pos + 5] = 101; buf[pos + 6] = 120; buf[pos + 7] = 32;
    buf[pos + 8] = 120; buf[pos + 9] = 61; buf[pos + 10] = 34; pos += 11;
    pos = writeShort(buf, pos, v[i]);
    buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 121; buf[pos + 3] = 61; buf[pos + 4] = 34; pos += 5;
    pos = writeShort(buf, pos, v[i + 1]);
    buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 122; buf[pos + 3] = 61; buf[pos + 4] = 34; pos += 5;
    pos = writeShort(buf, pos, v[i + 2]);
    buf[pos] = 34; buf[pos + 1] = 47; buf[pos + 2] = 62; pos += 3;
  }
  return pos;
}

function writeTrianglesChunk(buf, pos, t, regions, base, arr, map, plain) {
  const tLen = t.length;
  if (regions && arr) {
    for (let k = 0, i = 0; i < tLen; k++, i += 3) {
      const suf = arr[regions[k]];
      const sLen = suf.length;
      buf[pos] = 60; buf[pos + 1] = 116; buf[pos + 2] = 114; buf[pos + 3] = 105;
      buf[pos + 4] = 97; buf[pos + 5] = 110; buf[pos + 6] = 103; buf[pos + 7] = 108;
      buf[pos + 8] = 101; buf[pos + 9] = 32; buf[pos + 10] = 118; buf[pos + 11] = 49;
      buf[pos + 12] = 61; buf[pos + 13] = 34; pos += 14;
      pos = writeUint(buf, pos, t[i] + base);
      buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 118; buf[pos + 3] = 50; buf[pos + 4] = 61; buf[pos + 5] = 34; pos += 6;
      pos = writeUint(buf, pos, t[i + 1] + base);
      buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 118; buf[pos + 3] = 51; buf[pos + 4] = 61; buf[pos + 5] = 34; pos += 6;
      pos = writeUint(buf, pos, t[i + 2] + base);
      buf[pos++] = 34;
      for (let j = 0; j < sLen; j++) buf[pos + j] = suf[j];
      pos += sLen;
      buf[pos] = 47; buf[pos + 1] = 62; pos += 2;
    }
    return pos;
  }
  for (let k = 0, i = 0; i < tLen; k++, i += 3) {
    const suf = regions ? map.get(regions[k]) : plain;
    const sLen = suf.length;
    buf[pos] = 60; buf[pos + 1] = 116; buf[pos + 2] = 114; buf[pos + 3] = 105;
    buf[pos + 4] = 97; buf[pos + 5] = 110; buf[pos + 6] = 103; buf[pos + 7] = 108;
    buf[pos + 8] = 101; buf[pos + 9] = 32; buf[pos + 10] = 118; buf[pos + 11] = 49;
    buf[pos + 12] = 61; buf[pos + 13] = 34; pos += 14;
    pos = writeUint(buf, pos, t[i] + base);
    buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 118; buf[pos + 3] = 50; buf[pos + 4] = 61; buf[pos + 5] = 34; pos += 6;
    pos = writeUint(buf, pos, t[i + 1] + base);
    buf[pos] = 34; buf[pos + 1] = 32; buf[pos + 2] = 118; buf[pos + 3] = 51; buf[pos + 4] = 61; buf[pos + 5] = 34; pos += 6;
    pos = writeUint(buf, pos, t[i + 2] + base);
    buf[pos++] = 34;
    for (let j = 0; j < sLen; j++) buf[pos + j] = suf[j];
    pos += sLen;
    buf[pos] = 47; buf[pos + 1] = 62; pos += 2;
  }
  return pos;
}

function spliceFromSkeleton(skel, parts) {
  const { files, path, segments, groups, suffixes, maxSuffixLen, configPath, configText } = skel;
  let totalVerts = 0, totalTris = 0, staticBytes = 0;
  for (let i = 0; i < segments.length; i++) staticBytes += segments[i].length;
  for (let i = 0; i < parts.length; i++) {
    totalVerts += parts[i].vertices.length / 3;
    totalTris += parts[i].triangles.length / 3;
  }
  // Max possible bytes per vertex/triangle (with safe headroom) using pooled scratch buffer
  const maxNeed = staticBytes + groups.length * 64 + totalVerts * 128 + totalTris * (68 + maxSuffixLen) + 512;
  if (!_xmlScratch || _xmlScratch.length < maxNeed) _xmlScratch = new Uint8Array(Math.max(maxNeed, 65536));
  let buf = _xmlScratch, cap = buf.length;
  let pos = 0;

  for (let g = 0; g < groups.length; g++) {
    const seg = segments[g];
    if (pos + seg.length + B_MESH_OPEN.length > cap) { buf = growBuf(buf, pos, seg.length + B_MESH_OPEN.length); cap = buf.length; }
    buf.set(seg, pos); pos += seg.length;
    buf.set(B_MESH_OPEN, pos); pos += B_MESH_OPEN.length;

    const group = groups[g];
    const offsets = new Int32Array(group.length);
    let offset = 0;
    for (let n = 0; n < group.length; n++) {
      const partIdx = group[n], v = parts[partIdx].vertices;
      offsets[n] = offset;
      offset += v.length / 3;
      const needV = (v.length / 3) * 128;
      if (pos + needV > cap) { buf = growBuf(buf, pos, needV + 256); cap = buf.length; }
      pos = writeVerticesChunk(buf, pos, v);
    }

    if (pos + B_VERTS_CLOSE.length > cap) { buf = growBuf(buf, pos, B_VERTS_CLOSE.length); cap = buf.length; }
    buf.set(B_VERTS_CLOSE, pos); pos += B_VERTS_CLOSE.length;

    for (let n = 0; n < group.length; n++) {
      const partIdx = group[n], part = parts[partIdx];
      const { map, arr, plain } = suffixes[partIdx];
      const needT = (part.triangles.length / 3) * (68 + maxSuffixLen);
      if (pos + needT > cap) { buf = growBuf(buf, pos, needT + 256); cap = buf.length; }
      pos = writeTrianglesChunk(buf, pos, part.triangles, part.regions, offsets[n], arr, map, plain);
    }

    if (pos + B_MESH_CLOSE.length > cap) { buf = growBuf(buf, pos, B_MESH_CLOSE.length); cap = buf.length; }
    buf.set(B_MESH_CLOSE, pos); pos += B_MESH_CLOSE.length;
  }

  const tail = segments[groups.length];
  if (pos + tail.length > cap) { buf = growBuf(buf, pos, tail.length); cap = buf.length; }
  buf.set(tail, pos); pos += tail.length;

  const out = { ...files, [path]: buf.subarray(0, pos) };
  if (configPath) {
    let first = 0, part = 0;
    const rewritten = configText.replace(/<volume firstid="\d+" lastid="\d+"/g, () => {
      const count = part < parts.length ? parts[part].triangles.length / 3 : 0;
      part++;
      const tag = `<volume firstid="${first}" lastid="${first + count - 1}"`;
      first += count;
      return tag;
    });
    if (part !== parts.length) return null;
    out[configPath] = encoder.encode(rewritten);
  }
  return out;
}

// parts: [{ name, vertices (mm, flat), triangles (flat indices), regions? (per-triangle
// filament number, 0 = unpainted), defaultRegion? }]
export function write3mf(parts, palette, slicer, name = 'Painted model') {
  const target = getTarget(slicer).id, used = parts.map(regionsOf);
  const skel = getSkeleton(target, name, palette, parts, used);
  if (skel) {
    const fast = spliceFromSkeleton(skel, parts);
    if (fast) return fastZipDeflate(fast);
  }
  const unpainted = { region: 0 }, shared = new Map();
  const region = value => { if (!shared.has(value)) shared.set(value, { region: value }); return shared.get(value); };
  return writeDocument(vendorDocument(parts.map((part, i) => vendorPart(part, i, { vertices: Array.from(part.vertices), triangles: Array.from(part.triangles) }, part.regions ? Array.from(part.regions, region) : new Array(part.triangles.length / 3).fill(unpainted))), palette, name), { mode: 'create', target }).bytes;
}
