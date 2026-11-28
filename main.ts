// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Pipeline per screenshot: decode the stored PNG to RGBA, analyse its colours, build every PNG form that
// holds it exactly (palette / grey / grey+alpha / RGB / RGBA, with a tRNS key when one transparent value
// allows it), filter each form's rows under several strategies (fixed filters and per-row choices by
// minimum signed sum, fewest distinct byte pairs, row entropy, and an adaptive entropy model fed by the
// rows already chosen), deflate each candidate, and write the smallest file. Only Node's built-ins.
//
// The program reads /input/<id>/image.png (MAKEFUN_INPUT_DIR overrides) and writes
// /output/<id>/image.png (MAKEFUN_OUTPUT_DIR overrides). It is deterministic: every choice is a fixed
// function of the input bytes, ties go to the candidate screened first, and no clock is read.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG reading

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a PNG of colour type 0, 2, 3, 4 or 6 at bit depth 8, non-interlaced, to RGBA bytes. */
function decodePng(buf: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let off = 8;
  while (off < buf.length) {
    const len = ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType] ?? 4;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? samples[dst + x - bpp] : 0;
      const b = y > 0 ? samples[up + x] : 0;
      const c = y > 0 && x >= bpp ? samples[up + x - bpp] : 0;
      let out: number;
      if (f === 0) out = v;
      else if (f === 1) out = v + a;
      else if (f === 2) out = v + b;
      else if (f === 3) out = v + ((a + b) >> 1);
      else out = v + paeth(a, b, c);
      samples[dst + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null) {
      const r = (trns[0] << 8) | trns[1];
      const g = (trns[2] << 8) | trns[3];
      const b = (trns[4] << 8) | trns[5];
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === r && rgba[d + 1] === g && rgba[d + 2] === b) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    const key = trns !== null ? (trns[0] << 8) | trns[1] : -1;
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = samples[i] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // colour type 3
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = plte![idx];
      rgba[d + 1] = plte![idx + 1];
      rgba[d + 2] = plte![idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- PNG writing

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  return ihdr;
}

function pngOf(parts: [string, Uint8Array][]): Uint8Array {
  const chunks = parts.map(([t, d]) => chunk(t, d));
  const total = 8 + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let at = 8;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- image analysis

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: { rgba: [number, number, number, number]; word: number; count: number }[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = words[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c)! };
      });
  return { opaque, grey, colours };
}

/** The single fully transparent value usable as a tRNS key, or null. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

function paletteForm(rgba: Uint8Array, colours: NonNullable<Analysis['colours']>, order: 'count' | 'luminance'): Form {
  const lum = (c: (typeof colours)[number]) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i])!;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba: Uint8Array): { form: Form; palette: boolean }[] {
  const { opaque, grey, colours } = analyse(rgba);
  const out: { form: Form; palette: boolean }[] = [];
  if (colours !== null) {
    out.push({ form: paletteForm(rgba, colours, 'count'), palette: true });
    out.push({ form: paletteForm(rgba, colours, 'luminance'), palette: true });
    if (!grey) return out;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  out.push({ form: { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns }, palette: false });
  return out;
}

// ---------------------------------------------------------------- filtering

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < stride; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev !== null ? prev[x] : 0;
    const c = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function entropyBits(row: Uint8Array, hist: Uint32Array): number {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let bits = 0;
  for (let b = 0; b < 256; b++) {
    const n = hist[b];
    if (n > 0) bits += n * Math.log2(row.length / n);
  }
  return bits;
}

type Strategy = number | 'minsum' | 'entropy' | 'adaptive' | 'pairs';

/** Filter `samples` (height rows of width*bpp) under `strategy` into a raw stream with filter bytes. */
function filteredSamples(samples: Uint8Array, width: number, height: number, bpp: number, strategy: Strategy): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const hist = new Uint32Array(256);
  const model = new Float64Array(256).fill(1); // adaptive model: counts of bytes in rows chosen so far
  let modelTotal = 256;
  const pairSeen = new Uint32Array(65536); // 'pairs': stamp of the last row-generation that saw each byte pair
  let pairStamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof strategy === 'number') {
      raw[at] = strategy;
      filterRowInto(strategy, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      let cost: number;
      if (strategy === 'minsum') cost = signedSum(trials[t]);
      else if (strategy === 'entropy') cost = entropyBits(trials[t], hist);
      else if (strategy === 'pairs') {
        // distinct adjacent byte pairs within this row (the reference's heuristic)
        cost = 0;
        pairStamp++;
        const row = trials[t];
        for (let i = 1; i < stride; i++) {
          const p = (row[i - 1] << 8) | row[i];
          if (pairSeen[p] !== pairStamp) {
            pairSeen[p] = pairStamp;
            cost++;
          }
        }
      } else {
        // adaptive: bits under the model built from previously chosen rows
        cost = 0;
        for (let i = 0; i < stride; i++) cost -= Math.log2(model[trials[t][i]] / modelTotal);
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
    if (strategy === 'adaptive') {
      for (let i = 0; i < stride; i++) model[trials[type][i]]++;
      modelTotal += stride;
    }
  }
  return raw;
}

/**
 * Brute-force filtering: each row's filter is the one whose trial row deflates smallest after the rows
 * already chosen (an 8 KiB context, zlib level 4 — the reference's method with a smaller window).
 */
function bruteFiltered(samples: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride + 1);
  const rowBytes = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const context = raw.subarray(Math.max(0, at - 8192), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, rowBytes);
      trial[0] = t;
      trial.set(rowBytes, 1);
      const z =
        context.length === 0
          ? deflateSync(trial, { level: 4, memLevel: 9 })
          : deflateSync(trial, { level: 4, memLevel: 9, dictionary: Buffer.from(context) });
      if (z.length < best) {
        best = z.length;
        type = t;
      }
    }
    raw[at] = type;
    filterRowInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------- optimal-parse deflate
//
// A zopfli-style deflater: hash-chain match finding, then a shortest-path (dynamic programming) parse
// under a Huffman cost model, iterated twice, emitted as one dynamic-Huffman block (or a static block
// when that is smaller). Everything is a fixed function of the input bytes: fixed chain limits, fixed
// iteration counts, no clocks.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SLOT = new Uint8Array(259);
const LEN_BOUNDS: number[] = [];
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) LEN_SLOT[l] = s;
  LEN_BOUNDS.push(LEN_BASE[s]);
}
const DIST_SLOT = new Uint8Array(32769);
const DIST_EXTRA_OF = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) {
    DIST_SLOT[d] = s;
    DIST_EXTRA_OF[d] = DIST_EXTRA[s];
  }
}

interface PMNode {
  w: number;
  sym: number;
  l: PMNode | null;
  r: PMNode | null;
}

/** Length-limited Huffman code lengths by package-merge (maxLen 15 for deflate alphabets, 7 for the code-length alphabet). */
function limitedLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) {
    lens[syms[0]] = 1;
    return lens;
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const leaves: PMNode[] = syms.map((s) => ({ w: freq[s], sym: s, l: null, r: null }));
  let list = leaves.slice();
  // the counting list Q[maxLen] is reached after maxLen-1 packaging rounds
  for (let iter = 0; iter < maxLen - 1; iter++) {
    const pkgs: PMNode[] = [];
    for (let i = 0; i + 1 < list.length; i += 2) pkgs.push({ w: list[i].w + list[i + 1].w, sym: -1, l: list[i], r: list[i + 1] });
    const merged: PMNode[] = [];
    let a = 0;
    let b = 0;
    while (a < leaves.length || b < pkgs.length) {
      if (b >= pkgs.length || (a < leaves.length && leaves[a].w <= pkgs[b].w)) merged.push(leaves[a++]);
      else merged.push(pkgs[b++]);
    }
    list = merged;
  }
  const need = Math.min(2 * syms.length - 2, list.length);
  const stack: PMNode[] = [];
  for (let i = 0; i < need; i++) {
    stack.push(list[i]);
    while (stack.length > 0) {
      const nd = stack.pop()!;
      if (nd.sym >= 0) lens[nd.sym]++;
      else {
        stack.push(nd.l!);
        stack.push(nd.r!);
      }
    }
  }
  return lens;
}

/** Canonical Huffman codes for `lens`, each bit-reversed so it can be written LSB-first. */
function canonicalCodes(lens: Uint8Array): Uint16Array {
  const maxBits = 16;
  const blCount = new Uint16Array(maxBits);
  for (let i = 0; i < lens.length; i++) if (lens[i] > 0) blCount[lens[i]]++;
  const nextCode = new Uint16Array(maxBits);
  let code = 0;
  for (let bits = 1; bits < maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (l === 0) continue;
    const c = nextCode[l]++;
    let rev = 0;
    for (let b = 0; b < l; b++) rev = (rev << 1) | ((c >>> b) & 1);
    codes[s] = rev;
  }
  return codes;
}

class BitWriter {
  bytes: number[] = [];
  acc = 0;
  nbits = 0;
  write(value: number, len: number): void {
    this.acc |= value << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

function hash3(data: Uint8Array, i: number): number {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return ((v * 0x9e3779b1) >>> 17) & 0x7fff;
}

function matchLen(data: Uint8Array, a: number, b: number, max: number): number {
  let l = 0;
  while (l + 4 <= max) {
    const d =
      (data[a + l] ^ data[b + l]) |
      (data[a + l + 1] ^ data[b + l + 1]) |
      (data[a + l + 2] ^ data[b + l + 2]) |
      (data[a + l + 3] ^ data[b + l + 3]);
    if (d !== 0) break;
    l += 4;
  }
  while (l < max && data[a + l] === data[b + l]) l++;
  return l;
}

interface Matches {
  mlen: Uint16Array;
  mdist: Int32Array;
  nlen: Uint16Array;
  ndist: Int32Array;
}

function findMatches(data: Uint8Array, chainLimit: number): Matches {
  const n = data.length;
  const mlen = new Uint16Array(n);
  const mdist = new Int32Array(n);
  const nlen = new Uint16Array(n);
  const ndist = new Int32Array(n);
  const head = new Int32Array(0x8000).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const last = n - 2;
  for (let i = 0; i < last; i++) {
    const h = hash3(data, i);
    let cand = head[h];
    let steps = chainLimit;
    let bestLen = 0;
    let bestDist = 0;
    let nearLen = 0;
    let nearDist = 0;
    const maxHere = Math.min(258, n - i);
    while (cand >= 0 && steps-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      // a candidate can only improve on bestLen if it matches at offset bestLen too
      if (bestLen === 0 || data[cand + bestLen] === data[i + bestLen]) {
        const l = matchLen(data, cand, i, maxHere);
        if (l >= 3) {
          if (nearDist === 0) {
            nearLen = l;
            nearDist = dist;
          }
          if (l > bestLen) {
            bestLen = l;
            bestDist = dist;
            if (l >= 258) break;
          }
        }
      }
      cand = prev[cand];
    }
    if (bestLen >= 3) {
      mlen[i] = bestLen;
      mdist[i] = bestDist;
      if (nearDist !== 0 && nearDist !== bestDist) {
        nlen[i] = nearLen;
        ndist[i] = nearDist;
      }
    }
    prev[i] = head[h];
    head[h] = i;
  }
  return { mlen, mdist, nlen, ndist };
}

/** A token stream: len[i] = 0 for a literal (its byte is read from the data), else a match of that length at dist[i]. */
interface TokenSet {
  count: number;
  len: Uint16Array;
  dist: Int32Array;
}

function tokenSetOf(pairs: [number, number][]): TokenSet {
  const len = new Uint16Array(pairs.length);
  const dist = new Int32Array(pairs.length);
  pairs.forEach(([l, d], i) => {
    len[i] = l;
    dist[i] = d;
  });
  return { count: pairs.length, len, dist };
}

/** One DP parse of `data` under the given code lengths; returns the tokens (without the end-of-block). */
function parseDP(
  data: Uint8Array,
  m: Matches,
  LL: Uint8Array,
  DD: Uint8Array,
): TokenSet {
  const n = data.length;
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = LL[b] === 0 ? 99 : LL[b];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SLOT[l];
    lenCost[l] = (LL[257 + s] === 0 ? 99 : LL[257 + s]) + LEN_EXTRA[s];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SLOT[d];
    distCost[d] = (DD[s] === 0 ? 99 : DD[s]) + DIST_EXTRA[s];
  }
  const cost = new Float64Array(n + 1).fill(Infinity);
  cost[0] = 0;
  const from = new Int32Array(n + 1);
  const tokLen = new Uint16Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const v1 = ci + litCost[data[i]];
    if (v1 < cost[i + 1]) {
      cost[i + 1] = v1;
      from[i + 1] = i;
      tokLen[i + 1] = 0;
    }
    for (let src = 0; src < 2; src++) {
      const ml = src === 0 ? m.mlen[i] : m.nlen[i];
      if (ml < 3) continue;
      const dist = src === 0 ? m.mdist[i] : m.ndist[i];
      const base = ci + distCost[dist];
      const maxL = Math.min(ml, n - i);
      let coveredMax = false;
      for (let bi = 0; bi < LEN_BOUNDS.length; bi++) {
        const L = LEN_BOUNDS[bi];
        if (L > maxL) break;
        if (L === maxL) coveredMax = true;
        const v = base + lenCost[L];
        if (v < cost[i + L]) {
          cost[i + L] = v;
          from[i + L] = i;
          tokLen[i + L] = L;
          tokDist[i + L] = dist;
        }
      }
      // the exact longest length may sit between two bounds; consider it too
      if (!coveredMax && maxL >= 3) {
        const v = base + lenCost[maxL];
        if (v < cost[i + maxL]) {
          cost[i + maxL] = v;
          from[i + maxL] = i;
          tokLen[i + maxL] = maxL;
          tokDist[i + maxL] = dist;
        }
      }
    }
  }
  const pairs: [number, number][] = [];
  let j = n;
  while (j > 0) {
    const i = from[j];
    if (tokLen[j] === 0) pairs.push([0, data[i]]);
    else pairs.push([tokLen[j], tokDist[j]]);
    j = i;
  }
  pairs.reverse();
  return tokenSetOf(pairs);
}

function tokenFreqs(data: Uint8Array, tokens: TokenSet, m: Matches): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let pos = 0;
  for (let k = 0; k < tokens.count; k++) {
    const l = tokens.len[k];
    if (l === 0) {
      litFreq[data[pos]]++;
      pos += 1;
    } else {
      litFreq[257 + LEN_SLOT[l]]++;
      distFreq[DIST_SLOT[tokens.dist[k]]]++;
      pos += l;
    }
  }
  litFreq[256] = 1;
  // every symbol the DP could choose must own a code: bump frequencies of literals present in the data
  // and of distance slots the match finder produced
  const seenByte = new Uint8Array(256);
  for (let i = 0; i < data.length; i++) seenByte[data[i]] = 1;
  for (let b = 0; b < 256; b++) if (seenByte[b] === 1 && litFreq[b] === 0) litFreq[b] = 1;
  for (let i = 0; i < data.length; i++) {
    if (m.mlen[i] >= 3 && distFreq[DIST_SLOT[m.mdist[i]]] === 0) distFreq[DIST_SLOT[m.mdist[i]]] = 1;
    if (m.nlen[i] >= 3 && distFreq[DIST_SLOT[m.ndist[i]]] === 0) distFreq[DIST_SLOT[m.ndist[i]]] = 1;
  }
  return { litFreq, distFreq };
}

function tokenBits(tokens: TokenSet, data: Uint8Array, LL: Uint8Array, DD: Uint8Array): number {
  let bits = 0;
  let pos = 0;
  for (let k = 0; k < tokens.count; k++) {
    const l = tokens.len[k];
    if (l === 0) {
      bits += LL[data[pos]];
      pos += 1;
    } else {
      const s = LEN_SLOT[l];
      bits += LL[257 + s] + LEN_EXTRA[s] + DD[DIST_SLOT[tokens.dist[k]]] + DIST_EXTRA[DIST_SLOT[tokens.dist[k]]];
      pos += l;
    }
  }
  bits += LL[256];
  return bits;
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

type RleOp = { sym: number; extra: number; extraBits: number; advance: number };

/** Optimal run-length encoding of a code-length sequence under the given code-length code costs. */
function rleEncode(seq: number[], clCost: Float64Array): RleOp[] {
  const m = seq.length;
  const cost = new Float64Array(m + 1).fill(Infinity);
  cost[0] = 0;
  const choice = new Int32Array(m + 1).fill(-1);
  const opsAt: (RleOp | null)[] = new Array(m + 1).fill(null);
  const consider = (i: number, op: RleOp, c: number) => {
    const v = cost[i] + c;
    if (v < cost[i + op.advance]) {
      cost[i + op.advance] = v;
      choice[i + op.advance] = i;
      opsAt[i + op.advance] = op;
    }
  };
  for (let i = 0; i < m; i++) {
    if (cost[i] === Infinity) continue;
    const v = seq[i];
    if (clCost[v] < 90) consider(i, { sym: v, extra: 0, extraBits: 0, advance: 1 }, clCost[v]);
    if (v === 0) {
      let run = 1;
      while (i + run < m && seq[i + run] === 0) run++;
      for (let r = 3; r <= Math.min(10, run); r++) if (clCost[17] < 90) consider(i, { sym: 17, extra: r - 3, extraBits: 3, advance: r }, clCost[17] + 3);
      for (let r = 11; r <= Math.min(138, run); r++) if (clCost[18] < 90) consider(i, { sym: 18, extra: r - 11, extraBits: 7, advance: r }, clCost[18] + 7);
    }
    if (i > 0 && seq[i] === seq[i - 1]) {
      let run = 1;
      while (i + run < m && seq[i + run] === v) run++;
      for (let r = 3; r <= Math.min(6, run); r++) if (clCost[16] < 90) consider(i, { sym: 16, extra: r - 3, extraBits: 2, advance: r }, clCost[16] + 2);
    }
  }
  const ops: RleOp[] = [];
  let j = m;
  while (j > 0) {
    const op = opsAt[j]!;
    ops.push(op);
    j = choice[j];
  }
  ops.reverse();
  return ops;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a += data[i];
    b += a;
    if ((i & 0xfff) === 0xfff) {
      a %= 65521;
      b %= 65521;
    }
  }
  a %= 65521;
  b %= 65521;
  return ((b << 16) | a) >>> 0;
}

/** Deflate `data` with the optimal parser; returns a zlib stream, or null if it should not be trusted. */
function deflateOptimal(data: Uint8Array): Uint8Array | null {
  const n = data.length;
  if (n < 16) return null;
  const chainLimit = n <= 1_200_000 ? 192 : n <= 3_000_000 ? 64 : 52;
  const m = findMatches(data, chainLimit);
  // pass 1: greedy tokens for the first cost model
  const greedyPairs: [number, number][] = [];
  {
    let i = 0;
    while (i < n) {
      if (m.mlen[i] >= 3) {
        greedyPairs.push([m.mlen[i], m.mdist[i]]);
        i += m.mlen[i];
      } else {
        greedyPairs.push([0, data[i]]);
        i += 1;
      }
    }
  }
  const greedy = tokenSetOf(greedyPairs);
  let { litFreq, distFreq } = tokenFreqs(data, greedy, m);
  let LL = limitedLengths(litFreq, 15);
  let DD = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    DD = new Uint8Array(30);
    DD[0] = 1;
    DD[1] = 1;
  }
  // pass 2: DP parse, refresh the model from its tokens, parse once more
  let tokens = parseDP(data, m, LL, DD);
  ({ litFreq, distFreq } = tokenFreqs(data, tokens, m));
  LL = limitedLengths(litFreq, 15);
  DD = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    DD = new Uint8Array(30);
    DD[0] = 1;
    DD[1] = 1;
  }
  tokens = parseDP(data, m, LL, DD);
  ({ litFreq, distFreq } = tokenFreqs(data, tokens, m));
  LL = limitedLengths(litFreq, 15);
  DD = limitedLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    DD = new Uint8Array(30);
    DD[0] = 1;
    DD[1] = 1;
  }
  // dynamic header
  let hlit = 286;
  while (hlit > 257 && LL[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && DD[hdist - 1] === 0) hdist--;
  const seq: number[] = [];
  for (let i = 0; i < hlit; i++) seq.push(LL[i]);
  for (let i = 0; i < hdist; i++) seq.push(DD[i]);
  // code-length code: seed from a greedy pass, then optimise the RLE under the model twice
  const seedFreq = new Uint32Array(19);
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      seedFreq[v]++;
      let rest = run - 1;
      while (rest >= 3) {
        const take = Math.min(6, rest);
        seedFreq[16]++;
        rest -= take;
      }
      while (rest > 0) {
        seedFreq[v]++;
        rest--;
      }
      i += run;
    }
  }
  let clLen = limitedLengths(seedFreq, 7);
  const clCosts = () => {
    const c = new Float64Array(19).fill(99);
    for (let s = 0; s < 19; s++) if (clLen[s] > 0) c[s] = clLen[s];
    return c;
  };
  let ops = rleEncode(seq, clCosts());
  {
    const f2 = new Uint32Array(19);
    for (const op of ops) f2[op.sym]++;
    clLen = limitedLengths(f2, 7);
    ops = rleEncode(seq, clCosts());
    const f3 = new Uint32Array(19);
    for (const op of ops) f3[op.sym]++;
    // the emitted RLE must only use symbols the final CL code covers
    if (ops.some((op) => clLen[op.sym] === 0)) {
      clLen = limitedLengths(f3, 7);
      ops = rleEncode(seq, clCosts());
    }
  }
  if (ops.some((op) => clLen[op.sym] === 0)) return null;
  const usedCl = new Set(ops.map((op) => op.sym));
  if (usedCl.size === 1) {
    // an incomplete one-symbol code-length code is not accepted everywhere; add a dummy second code
    const dummy = clLen.findIndex((l, s) => l === 0 && s !== ops[0].sym);
    if (dummy >= 0) clLen[dummy] = 1;
    clLen[ops[0].sym] = 1;
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let rleBits = 0;
  for (const op of ops) rleBits += clLen[op.sym] + op.extraBits;
  const dynBits = 3 + 5 + 5 + 4 + 3 * hclen + rleBits + tokenBits(tokens, data, LL, DD);
  // static block alternative
  const sLL = new Uint8Array(286);
  for (let i = 0; i < 286; i++) sLL[i] = i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8;
  const sDD = new Uint8Array(30).fill(5);
  const staticBits = 3 + tokenBits(tokens, data, sLL, sDD);
  const useDyn = dynBits <= staticBits;
  const bw = new BitWriter();
  if (useDyn) {
    bw.write(1, 1); // BFINAL
    bw.write(2, 2); // BTYPE dynamic
    bw.write(hlit - 257, 5);
    bw.write(hdist - 1, 5);
    bw.write(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.write(clLen[CL_ORDER[i]], 3);
    const clCodes = canonicalCodes(clLen);
    for (const op of ops) {
      bw.write(clCodes[op.sym], clLen[op.sym]);
      if (op.extraBits > 0) bw.write(op.extra, op.extraBits);
    }
  } else {
    bw.write(1, 1);
    bw.write(1, 2); // BTYPE static
  }
  const useLL = useDyn ? LL : sLL;
  const useDD = useDyn ? DD : sDD;
  const litCodes = canonicalCodes(useLL);
  const distCodes = canonicalCodes(useDD);
  let pos = 0;
  for (let k = 0; k < tokens.count; k++) {
    const l = tokens.len[k];
    if (l === 0) {
      const b = data[pos];
      bw.write(litCodes[b], useLL[b]);
      pos += 1;
    } else {
      const s = LEN_SLOT[l];
      bw.write(litCodes[257 + s], useLL[257 + s]);
      if (LEN_EXTRA[s] > 0) bw.write(l - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = DIST_SLOT[tokens.dist[k]];
      bw.write(distCodes[ds], useDD[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(tokens.dist[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
      pos += l;
    }
  }
  bw.write(litCodes[256], useLL[256]);
  const deflateBody = bw.finish();
  const out = new Uint8Array(2 + deflateBody.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflateBody, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// ---------------------------------------------------------------- the squeeze

const CHANNEL_STRATEGIES: Strategy[] = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'adaptive'];
const PALETTE_STRATEGIES: Strategy[] = [0, 'minsum', 'pairs', 'adaptive'];

function buildPng(form: Form, width: number, height: number, stream: Uint8Array): Uint8Array {
  const parts: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte) parts.push(['PLTE', form.plte]);
  if (form.trns) parts.push(['tRNS', form.trns]);
  parts.push(['IDAT', stream]);
  parts.push(['IEND', new Uint8Array(0)]);
  return pngOf(parts);
}

function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  interface Cand {
    form: Form;
    formId: number;
    strategy: Strategy | 'brute';
    stream: Uint8Array;
    total: number;
  }
  const overheadOf = (form: Form) => 57 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  const rawOf = (cand: Cand): Uint8Array =>
    cand.strategy === 'brute'
      ? bruteFiltered(cand.form.samples, width, height, cand.form.bpp)
      : filteredSamples(cand.form.samples, width, height, cand.form.bpp, cand.strategy);
  const cands: Cand[] = [];
  formsOf(rgba).forEach(({ form, palette }, formId) => {
    for (const strategy of palette ? PALETTE_STRATEGIES : CHANNEL_STRATEGIES) {
      const raw = filteredSamples(form.samples, width, height, form.bpp, strategy);
      const stream = new Uint8Array(deflateSync(raw, { level: 9 }));
      cands.push({ form, formId, strategy, stream, total: stream.length + overheadOf(form) });
    }
  });
  // one extra candidate: brute-force filtering of the best grey (type 0) form, when there is one
  const grey = cands.filter((c) => c.form.colourType === 0);
  if (grey.length > 0) {
    grey.sort((a, b) => a.total - b.total);
    const { form, formId } = grey[0];
    const raw = bruteFiltered(form.samples, width, height, form.bpp);
    const stream = new Uint8Array(deflateSync(raw, { level: 9 }));
    cands.push({ form, formId, strategy: 'brute', stream, total: stream.length + overheadOf(form) });
  }
  cands.sort((a, b) => a.total - b.total);
  let best = buildPng(cands[0].form, width, height, cands[0].stream);
  // the optimal parser gets the best distinct filtered streams (any rival within 1% of the best, at most 2)
  const seenRaw = new Set<string>();
  let tried = 0;
  for (const cand of cands) {
    if (tried >= 2) break;
    if (cand.total > cands[0].total * 1.01 && tried >= 1) break;
    const key = `${cand.formId}/${String(cand.strategy)}`;
    if (seenRaw.has(key)) continue;
    seenRaw.add(key);
    tried++;
    const raw = rawOf(cand);
    const custom = deflateOptimal(raw);
    if (custom === null || custom.length >= cand.stream.length) continue;
    // trust, but verify: the custom stream must inflate back to the exact raw bytes
    let ok = false;
    try {
      const back = inflateSync(custom);
      ok = back.length === raw.length && Buffer.from(raw).equals(back);
    } catch {
      ok = false;
    }
    if (!ok) continue;
    const png = buildPng(cand.form, width, height, custom);
    if (png.length < best.length) best = png;
  }
  return best;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}
