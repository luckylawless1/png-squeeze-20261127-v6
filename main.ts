// png-squeeze-01 entry v6: a lossless PNG compressor for 1280x720 screenshots.
// One program, one run over the set. For every instance it decodes the stored
// RGBA PNG, picks the smallest exact form (palette by count, by luminance, or
// by a greedy nearest-neighbour walk through RGB space, with tRNS; grey /
// grey+alpha, RGB / RGBA, tRNS key when a single transparent value allows
// dropping the alpha channel), chooses each row's filter (fixed, the
// minimum-sum heuristic, fewest distinct pairs, or per-row brute force
// weighed by zlib), then writes the winner with the smaller of zlib level 9
// (default and filtered strategies, memLevel 8 and 9, plus the RLE strategy)
// and a bounded optimal-parse DEFLATE of its own: hash-chain LZ77 with lazy
// matching, distance tie-breaking, a run and same-column-one-row-up
// candidate, iterative Huffman cost refinement (up to 5 passes, stopping
// early when the cost tables converge), then one extra deep-chain parse
// under the converged cost tables whose emission competes with the refined
// parse's, and the winning parse emitted as one dynamic or fixed Huffman
// block or as several blocks split at row boundaries (each block with its
// own Huffman tables, dynamic or fixed per block, so the tables follow the
// image's changing content), whichever emits fewer bytes. Split layouts are
// ranked by an exact bit estimate and only the best one is emitted.
// Small streams (palette / grey, at most 1.5 MB of filtered data) take a
// different last step instead of the deep-chain parse: a shortest-path
// (dynamic-programming) parse under the refined parse's cost tables, which
// prices every position's literal against its best match exactly instead
// of trusting the greedy parse's local choices, emitted as whichever of a
// single dynamic block or the refined parse's best split layout estimates
// cheaper. It ships only when its body is strictly shorter.
// Deterministic: fixed search effort, no clock, no randomness, no time
// cutoffs, so two runs write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';

// ---- CRC32 (PNG polynomial) and Adler-32 (zlib trailer) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) {
      a += buf[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- PNG writing: signature, chunks, IHDR ----
const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}
function pngOf(chunks) {
  let size = PNG_SIG.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  let at = 0;
  out.set(PNG_SIG, at);
  at += PNG_SIG.length;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
function pngOfForm(width, height, form, idat) {
  const chunks = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---- PNG decoding to RGBA (bit depth 8, non-interlaced) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePng(bytes) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG: bit depth or interlace');
      colourType = data[9];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * bpp;
  const total = idat.reduce((s, d) => s + d.length, 0);
  const joined = new Uint8Array(total);
  let at = 0;
  for (const d of idat) {
    joined.set(d, at);
    at += d.length;
  }
  const raw = inflateSync(joined);
  const rgba = new Uint8Array(width * height * 4);
  const row = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v = src[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      row[i] = v;
    }
    prev.set(row);
    const dst = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * bpp;
      const d = dst + x * 4;
      if (colourType === 6) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] = row[s + 3];
      } else if (colourType === 2) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s + 1];
        rgba[d + 2] = row[s + 2];
        rgba[d + 3] = 255;
      } else if (colourType === 0) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s];
        rgba[d + 2] = row[s];
        rgba[d + 3] = 255;
      } else if (colourType === 4) {
        rgba[d] = row[s];
        rgba[d + 1] = row[s];
        rgba[d + 2] = row[s];
        rgba[d + 3] = row[s + 1];
      } else if (colourType === 3) {
        const idx = row[s];
        rgba[d] = plte[idx * 3];
        rgba[d + 1] = plte[idx * 3 + 1];
        rgba[d + 2] = plte[idx * 3 + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ---- Image analysis: opaque / grey / distinct colours / transparent key ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}
// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0, and
// no opaque pixel shares the value. Null when there is none.
function transparentKey(rgba, grey) {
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
function samplesOf(rgba, ct) {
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
// Palette orderings. 'count' puts the most frequent colours first, 'luminance'
// sorts by brightness (transparent colours first, by alpha), and 'walk' runs
// a greedy nearest-neighbour walk through RGB space starting at the most
// frequent colour, so colours that appear next to each other in the image tend
// to sit at nearby indices and filter to small deltas. All ties break on the
// colour word, so every ordering is deterministic.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'walk') {
    const rest = [...colours];
    const dist2 = (a, b) => {
      const dr = a.rgba[0] - b.rgba[0];
      const dg = a.rgba[1] - b.rgba[1];
      const db = a.rgba[2] - b.rgba[2];
      const da = (a.rgba[3] - b.rgba[3]) * 4;
      return 299 * dr * dr + 587 * dg * dg + 114 * db * db + 200 * da * da;
    };
    let start = 0;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i].count > rest[start].count || (rest[i].count === rest[start].count && rest[i].word < rest[start].word)) start = i;
    }
    const out = [rest[start]];
    rest.splice(start, 1);
    while (rest.length > 0) {
      const last = out[out.length - 1];
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const d = dist2(last, rest[i]);
        if (d < bd || (d === bd && rest[i].word < rest[bi].word)) { bd = d; bi = i; }
      }
      out.push(rest[bi]);
      rest.splice(bi, 1);
    }
    return out;
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---- PNG row filtering ----
function filterRow(type, cur, prev, bpp, out) {
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v = cur[i];
    if (type === 1) v = (v - a) & 0xff;
    else if (type === 2) v = (v - b) & 0xff;
    else if (type === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else if (type === 4) v = (v - paeth(a, b, c)) & 0xff;
    out[i] = v;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v > 127 ? 256 - v : v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 9;
// Filtered scanlines of `samples` (height rows of width*bpp) by `choice`: a
// fixed filter 0-4, or 'minsum' (PNG spec section 12.8 heuristic), 'pairs'
// (fewest distinct byte pairs) or 'brute' (each filter weighed by a zlib run
// over the row with the 32 KiB before it as dictionary).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Forms and screening: the smallest exact form wins ----
const FILTERS_PALETTE = [0];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'pairs', 'brute'];
const FILTERS_PALETTE_WALK = [0, 'minsum', 'pairs', 'brute'];
const FILTERS_CHANNELS = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
const SCREEN = { level: 6 };
function formsOf(rgba, width) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    const orders = [
      ['count', FILTERS_PALETTE],
      ['luminance', FILTERS_PALETTE_LUM],
      ['walk', FILTERS_PALETTE_WALK],
    ];
    for (const [order, filters] of orders) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}
// The three best screened candidates for an image: each {form, choice, data,
// bytes}, weighed by zlib level 6 plus the PLTE/tRNS chunk bytes. The first
// on a tie. The runners-up are written with zlib level 9 too, since the
// screen level can mis-rank a close call — and keeping three guards against
// a new candidate pushing the eventual winner out of the top two at level 6
// while losing to it at level 9.
const SCREEN_KEEP = 3;
function screen(rgba, width, height) {
  const best = [];
  for (const form of formsOf(rgba, width)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      const cand = { form, choice, data, bytes };
      if (best.length < SCREEN_KEEP) {
        best.push(cand);
        best.sort((a, b) => a.bytes - b.bytes);
      } else if (bytes < best[SCREEN_KEEP - 1].bytes) {
        best[SCREEN_KEEP - 1] = cand;
        best.sort((a, b) => a.bytes - b.bytes);
      }
    }
  }
  return best;
}

// ---- Bounded optimal-parse DEFLATE (zopfli-lite) ----
// DEFLATE length / distance tables.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenCodeOf(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distCodeOf(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  return lo;
}
// Huffman code lengths from frequencies, limited to maxLen: heap Huffman,
// cap, then Kraft repair in integer units of 2^-15 (lengthen the longest
// codes while over-subscribed, shorten them while under-subscribed).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  const heap = [];
  const push = (f, id, left, right) => {
    const node = { f, id, left, right };
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f < heap[i].f || (heap[p].f === heap[i].f && heap[p].id <= heap[i].id)) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      i = p;
    }
    return node;
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l].f < heap[m].f || (heap[l].f === heap[m].f && heap[l].id < heap[m].id))) m = l;
        if (r < heap.length && (heap[r].f < heap[m].f || (heap[r].f === heap[m].f && heap[m].id < heap[m].id))) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of syms) push(freq[s], s, null, null);
  let nid = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    push(a.f + b.f, nid++, a, b);
  }
  const setLen = (node, d) => {
    if (node.left === null) { len[node.id] = d; return; }
    setLen(node.left, d + 1);
    setLen(node.right, d + 1);
  };
  setLen(heap[0], 0);
  const UNIT = 1 << 15;
  let kraft = 0;
  for (const s of syms) {
    if (len[s] > maxLen) len[s] = maxLen;
    kraft += 1 << (15 - len[s]);
  }
  while (kraft > UNIT) {
    let worst = -1, worstLen = -1;
    for (const s of syms) if (len[s] < maxLen && len[s] > worstLen) { worstLen = len[s]; worst = s; }
    kraft -= 1 << (14 - worstLen);
    len[worst]++;
  }
  while (kraft < UNIT) {
    let worst = -1, worstLen = -1;
    for (const s of syms) if (len[s] > 1 && len[s] > worstLen) { worstLen = len[s]; worst = s; }
    if (worst < 0) break;
    kraft += 1 << (15 - worstLen);
    len[worst]--;
  }
  return len;
}
function canonicalCodes(len) {
  const n = len.length;
  const codes = new Uint16Array(n);
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) if (len[i] > 0) blCount[len[i]]++;
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const l = len[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}
// Bit writer, LSB-first as DEFLATE wants.
class BitWriter {
  constructor(cap) {
    this.buf = new Uint8Array(cap);
    this.pos = 0;
    this.bit = 0;
    this.acc = 0;
  }
  ensure(nbits) {
    const need = this.pos + ((this.bit + nbits + 7) >> 3) + 8;
    if (need > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, need));
      nb.set(this.buf);
      this.buf = nb;
    }
  }
  write(code, nbits) {
    // A single write adds at most two bytes, so skip the capacity check
    // while the buffer has room to spare; the constructor sizes it past the
    // input, and emission is always shorter than the input.
    if (this.pos + 64 > this.buf.length) this.ensure(nbits);
    let c = code;
    let n = nbits;
    while (n > 0) {
      const take = Math.min(n, 8 - this.bit);
      this.acc |= (c & ((1 << take) - 1)) << this.bit;
      c >>>= take;
      n -= take;
      this.bit += take;
      if (this.bit === 8) {
        this.buf[this.pos++] = this.acc;
        this.acc = 0;
        this.bit = 0;
      }
    }
  }
  writeHuff(code, nbits) {
    let rev = 0;
    for (let i = 0; i < nbits; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, nbits);
  }
  finish() {
    if (this.bit > 0) { this.buf[this.pos++] = this.acc; this.acc = 0; this.bit = 0; }
    return this.buf.subarray(0, this.pos);
  }
}

// LZ77 lazy parse. Parsed ops: syms[i] 0..255 literal, 256 end-of-block,
// 257+lenCode match; extra[i] = length extra-bits value, dist[i] = distance
// code, distExtra[i] = distance extra-bits value.
const OPT_CHAIN = 512;
const OPT_NICE = 258;
const OPT_ITERS = 5;
// The deep parse that follows the refinement loop on large streams walks
// a much longer hash chain, so it finds matches the bounded refinement
// parses stepped over. Small streams (at most DEEP_SMALL_LIMIT bytes of
// filtered data — palette and grey forms) take the DP parse below instead:
// their parse quality, not match depth, was the binding constraint.
const DEEP_CHAIN_LARGE = 1536;
const DEEP_SMALL_LIMIT = 1500000;
// Row counts tried for block splitting (each block gets its own Huffman
// tables); the smallest emitted stream wins, so trying more can only help the
// shipped size, at the cost of estimation time. Fine layouts (down to 8
// rows) are tried only when a row is short (palette / grey, 1 byte per
// pixel): with 3-4 bytes per pixel a 10-row block is already 40-50 KiB, so
// the dynamic-header overhead the fine layouts save is negligible there and
// the coarse set already spans the useful range.
const SPLIT_ROWS = [150, 135, 120, 110, 105, 100, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 12, 10, 8];
const SPLIT_ROWS_COARSE = [120, 110, 105, 100, 95, 90, 85, 80, 75, 70, 65, 60, 55, 50, 45, 40, 35, 30, 25, 20, 15];
function matchCost(len, dist, litCost, distCost) {
  const lc = lenCodeOf(len), dc = distCodeOf(dist);
  return litCost[257 + lc] + LEN_EXT[lc] + distCost[dc] + DIST_EXT[dc];
}
function parseBlock(data, start, end, litCost, distCost, rowLen, chainLimit) {
  const n = end - start;
  const maxChain = chainLimit ?? OPT_CHAIN;
  const nice = OPT_NICE;
  const HASH_SIZE = 65536;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (p) => ((Math.imul((data[start + p] << 16) | (data[start + p + 1] << 8) | data[start + p + 2], 2654435761) >>> 16) & (HASH_SIZE - 1));
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };
  const matchLenAt = (c, p, maxPossible) => {
    let l = 0;
    while (l < maxPossible && data[start + c + l] === data[start + p + l]) l++;
    return l;
  };
  // Longest match at p; on a tie the SHORTER distance wins (fewer dist bits).
  // Candidates: a run (distance 1), the same column one row up, then the hash
  // chain. The chain walk prunes like zlib: a candidate whose byte past the
  // current best length cannot extend it is skipped without a full compare,
  // and once a good, cheap match is in hand the walk stops early.
  const findMatch = (p, maxLen) => {
    let bestLen = 0, bestDist = 0;
    if (p + 2 >= n) return { len: 0, dist: 0 };
    const maxPossible = Math.min(maxLen, n - p);
    if (maxPossible < 3) return { len: 0, dist: 0 };
    const consider = (c, d) => {
      if (data[start + c] !== data[start + p]) return;
      const l = matchLenAt(c, p, maxPossible);
      if (l > bestLen || (l === bestLen && l >= 3 && d < bestDist)) { bestLen = l; bestDist = d; }
    };
    if (p >= 1) consider(p - 1, 1);
    if (rowLen > 0 && p >= rowLen) consider(p - rowLen, rowLen);
    if (bestLen >= nice && bestDist === 1) return { len: bestLen, dist: 1 };
    const h = hashAt(p);
    let cand = head[h];
    let chain = 0;
    const limit = p > 32768 ? p - 32768 : 0;
    while (cand >= limit && chain < maxChain) {
      chain++;
      // zlib-style good-length cut: once a good, cheap match is in hand,
      // stop the chain walk early; a far match keeps searching for a closer one.
      if (bestLen >= 32 && bestDist < 256 && chain > (maxChain >> 2)) break;
      if (data[start + cand] === data[start + p] && data[start + cand + bestLen] === data[start + p + bestLen]) {
        const l = matchLenAt(cand, p, maxPossible);
        if (l > bestLen || (l === bestLen && p - cand < bestDist)) {
          bestLen = l;
          bestDist = p - cand;
          if (l >= nice && bestDist === 1) break;
        }
      }
      cand = prev[cand];
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : { len: 0, dist: 0 };
  };
  let cap = 1 << 16;
  let syms = new Int32Array(cap);
  let extra = new Int32Array(cap);
  let dist = new Int32Array(cap);
  let distExtra = new Int32Array(cap);
  let count = 0;
  const pushOp = (s, e, d, de) => {
    if (count === cap) {
      cap *= 2;
      const ns = new Int32Array(cap); ns.set(syms); syms = ns;
      const ne = new Int32Array(cap); ne.set(extra); extra = ne;
      const nd = new Int32Array(cap); nd.set(dist); dist = nd;
      const nde = new Int32Array(cap); nde.set(distExtra); distExtra = nde;
    }
    syms[count] = s; extra[count] = e; dist[count] = d; distExtra[count] = de; count++;
  };
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(32);
  let p = 0;
  while (p < n) {
    if (p + 2 >= n) {
      while (p < n) { const b = data[start + p]; pushOp(b, 0, 0, 0); freqLit[b]++; p++; }
      break;
    }
    let m = findMatch(p, 258);
    // Reject uneconomical short matches: a short match at a far distance can
    // cost more bits than the literals it replaces.
    if (m.len >= 3 && m.len <= 8) {
      const costNow = matchCost(m.len, m.dist, litCost, distCost);
      let litSum = 0;
      for (let k = 0; k < m.len; k++) litSum += litCost[data[start + p + k]];
      if (costNow > litSum) m = { len: 0, dist: 0 };
    }
    // Length-based lazy matching: defer only when the match one byte ahead is
    // strictly longer, so the comparison covers the same ground. (Cost-based
    // deferral was measured and rejected in v3: it cascades into runs of
    // literals and inflates the stream by up to 4% on rich-colour images.)
    if (m.len >= 3 && m.len < nice) {
      const m2 = findMatch(p + 1, 258);
      if (m2.len > m.len) {
        const b = data[start + p];
        pushOp(b, 0, 0, 0);
        freqLit[b]++;
        insert(p);
        p++;
        continue;
      }
    }
    if (m.len >= 3) {
      const lc = lenCodeOf(m.len), dc = distCodeOf(m.dist);
      pushOp(257 + lc, m.len - LEN_BASE[lc], dc, m.dist - DIST_BASE[dc]);
      freqLit[257 + lc]++;
      freqDist[dc]++;
      const endP = p + m.len;
      for (let q = p; q < endP; q++) insert(q);
      p = endP;
    } else {
      const b = data[start + p];
      pushOp(b, 0, 0, 0);
      freqLit[b]++;
      insert(p);
      p++;
    }
  }
  pushOp(256, 0, 0, 0);
  freqLit[256]++;
  return { syms: syms.subarray(0, count), extra: extra.subarray(0, count), dist: dist.subarray(0, count), distExtra: distExtra.subarray(0, count), count, freqLit, freqDist };
}

// Shortest-path (dynamic-programming) parse of one stream under fixed cost
// tables, used for small streams. Pass 1 finds the longest match at every
// position (the same run / same-column-one-row-up / hash-chain candidates
// as the greedy parse, with a bounded chain and a tight probe cap once a
// long, cheap match is in hand). Pass 2 walks backwards and prices every
// position exactly: a literal, or a match at the recorded distance with a
// length sampled at the starts of the length-code bands plus the longest
// length (a match's cost is constant within a band for a fixed distance,
// so the band starts carry the useful choices). Pass 3 emits the ops in
// the same shape the greedy parse returns.
const DP_CHAIN = 512;
const DP_PROBES = 12;
function parseDP(data, start, end, litCost, distCost, rowLen) {
  const n = end - start;
  const HASH_SIZE = 65536;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (p) => ((Math.imul((data[start + p] << 16) | (data[start + p + 1] << 8) | data[start + p + 2], 2654435761) >>> 16) & (HASH_SIZE - 1));
  const bestLen = new Int32Array(n);
  const bestDist = new Int32Array(n);
  const matchLenAt = (c, p, maxPossible) => {
    let l = 0;
    while (l < maxPossible && data[start + c + l] === data[start + p + l]) l++;
    return l;
  };
  for (let p = 0; p < n; p++) {
    if (p + 2 < n) {
      let bl = 0;
      let bd = 0;
      const maxPossible = Math.min(258, n - p);
      if (maxPossible >= 3) {
        const consider = (c, d) => {
          if (data[start + c] !== data[start + p]) return;
          const l = matchLenAt(c, p, maxPossible);
          if (l > bl || (l === bl && l >= 3 && d < bd)) { bl = l; bd = d; }
        };
        if (p >= 1) consider(p - 1, 1);
        if (rowLen > 0 && p >= rowLen) consider(p - rowLen, rowLen);
        if (bl < 258) {
          const h = hashAt(p);
          let cand = head[h];
          let chain = 0;
          const limit = p > 32768 ? p - 32768 : 0;
          const probes = bl >= 64 && bd === 1 ? 4 : DP_PROBES;
          while (cand >= limit && chain < DP_CHAIN) {
            chain++;
            if (bl >= 32 && bd <= Math.max(rowLen, 1) && chain > probes) break;
            if (data[start + cand] === data[start + p] && data[start + cand + bl] === data[start + p + bl]) {
              const l = matchLenAt(cand, p, maxPossible);
              if (l > bl || (l === bl && p - cand < bd)) {
                bl = l;
                bd = p - cand;
                if (l >= 258) break;
              }
            }
            cand = prev[cand];
          }
        }
      }
      if (bl >= 3) { bestLen[p] = bl; bestDist[p] = bd; }
      const h = hashAt(p);
      prev[p] = head[h];
      head[h] = p;
    }
  }
  const cost = new Float64Array(n + 1);
  const pickLen = new Int32Array(n);
  const pickDist = new Int32Array(n);
  cost[n] = 0;
  for (let p = n - 1; p >= 0; p--) {
    let best = litCost[data[start + p]] + cost[p + 1];
    let pl = 0;
    let pd = 0;
    const L = bestLen[p];
    if (L >= 3) {
      const D = bestDist[p];
      for (let li = 0; li < 29; li++) {
        const ell = LEN_BASE[li];
        if (ell > L) break;
        if (ell < 3) continue;
        const c = matchCost(ell, D, litCost, distCost) + cost[p + ell];
        if (c < best) { best = c; pl = ell; pd = D; }
      }
      if (pl !== L) {
        const c = matchCost(L, D, litCost, distCost) + cost[p + L];
        if (c < best) { best = c; pl = L; pd = D; }
      }
    }
    cost[p] = best;
    pickLen[p] = pl;
    pickDist[p] = pd;
  }
  let cap = 1 << 16;
  let syms = new Int32Array(cap);
  let extra = new Int32Array(cap);
  let dist = new Int32Array(cap);
  let distExtra = new Int32Array(cap);
  let count = 0;
  const pushOp = (sv, e, d, de) => {
    if (count === cap) {
      cap *= 2;
      const ns = new Int32Array(cap); ns.set(syms); syms = ns;
      const ne = new Int32Array(cap); ne.set(extra); extra = ne;
      const nd = new Int32Array(cap); nd.set(dist); dist = nd;
      const nde = new Int32Array(cap); nde.set(distExtra); distExtra = nde;
    }
    syms[count] = sv; extra[count] = e; dist[count] = d; distExtra[count] = de; count++;
  };
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(32);
  let p = 0;
  while (p < n) {
    const pl = pickLen[p];
    if (pl >= 3) {
      const D = pickDist[p];
      const lc = lenCodeOf(pl);
      const dc = distCodeOf(D);
      pushOp(257 + lc, pl - LEN_BASE[lc], dc, D - DIST_BASE[dc]);
      freqLit[257 + lc]++;
      freqDist[dc]++;
      p += pl;
    } else {
      const b = data[start + p];
      pushOp(b, 0, 0, 0);
      freqLit[b]++;
      p++;
    }
  }
  pushOp(256, 0, 0, 0);
  freqLit[256]++;
  return { syms: syms.subarray(0, count), extra: extra.subarray(0, count), dist: dist.subarray(0, count), distExtra: distExtra.subarray(0, count), count, freqLit, freqDist };
}

function estimateCost(parsed, litLen, distLen) {
  let bits = 0;
  for (let i = 0; i < parsed.count; i++) {
    const s = parsed.syms[i];
    if (s < 257) bits += litLen[s];
    else {
      const lc = s - 257;
      const dc = parsed.dist[i];
      bits += litLen[s] + LEN_EXT[lc] + distLen[dc] + DIST_EXT[dc];
    }
  }
  return bits;
}

// The dynamic-Huffman header for code lengths, shared by emission and by
// the split estimator so both agree bit for bit: trimmed HLIT/HDIST, the
// run-length coded length sequence, its code lengths and their order.
function dynamicHeader(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const tokens = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) { const take = Math.min(left, 138); tokens.push([18, take - 11]); left -= take; }
      if (left >= 3) { tokens.push([17, left - 3]); left = 0; }
      while (left > 0) { tokens.push([0, 0]); left--; }
    } else {
      tokens.push([v, 0]);
      let left = run - 1;
      while (left >= 3) { const take = Math.min(left, 6); tokens.push([16, take - 3]); left -= take; }
      while (left > 0) { tokens.push([v, 0]); left--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const t of tokens) clFreq[t[0]]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  return { hlit, hdist, hclen, clLen, clCodes, tokens };
}
function dynamicHeaderBits(litLen, distLen) {
  const h = dynamicHeader(litLen, distLen);
  let bits = 5 + 5 + 4 + 3 * h.hclen;
  for (const t of h.tokens) {
    bits += h.clLen[t[0]];
    if (t[0] === 16) bits += 2;
    else if (t[0] === 17) bits += 3;
    else if (t[0] === 18) bits += 7;
  }
  return bits;
}
function emitDynamicHeader(bw, h) {
  bw.write(h.hlit - 257, 5);
  bw.write(h.hdist - 1, 5);
  bw.write(h.hclen - 4, 4);
  for (let k = 0; k < h.hclen; k++) bw.write(h.clLen[CL_ORDER[k]], 3);
  for (const t of h.tokens) {
    bw.writeHuff(h.clCodes[t[0]], h.clLen[t[0]]);
    if (t[0] === 16) bw.write(t[1], 2);
    else if (t[0] === 17) bw.write(t[1], 3);
    else if (t[0] === 18) bw.write(t[1], 7);
  }
}
const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);
// One dynamic-Huffman block: the header, then ops [from, to). The caller
// writes BFINAL/BTYPE first and, for a non-final split block, the end-of-block
// symbol after the ops.
function emitDynamicBlock(bw, parsed, litLen, distLen, from, to) {
  from = from ?? 0;
  to = to ?? parsed.count;
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  emitDynamicHeader(bw, dynamicHeader(litLen, distLen));
  for (let k = from; k < to; k++) {
    const s = parsed.syms[k];
    if (s < 257) {
      bw.writeHuff(litCodes[s], litLen[s]);
    } else {
      const lc = s - 257;
      const dc = parsed.dist[k];
      bw.writeHuff(litCodes[s], litLen[s]);
      if (LEN_EXT[lc] > 0) bw.write(parsed.extra[k], LEN_EXT[lc]);
      bw.writeHuff(distCodes[dc], distLen[dc]);
      if (DIST_EXT[dc] > 0) bw.write(parsed.distExtra[k], DIST_EXT[dc]);
    }
  }
}
function emitFixedBlock(bw, parsed, from, to) {
  from = from ?? 0;
  to = to ?? parsed.count;
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  for (let k = from; k < to; k++) {
    const s = parsed.syms[k];
    if (s < 257) {
      bw.writeHuff(litCodes[s], FIXED_LIT_LEN[s]);
    } else {
      const lc = s - 257;
      const dc = parsed.dist[k];
      bw.writeHuff(litCodes[s], FIXED_LIT_LEN[s]);
      if (LEN_EXT[lc] > 0) bw.write(parsed.extra[k], LEN_EXT[lc]);
      bw.writeHuff(distCodes[dc], 5);
      if (DIST_EXT[dc] > 0) bw.write(parsed.distExtra[k], DIST_EXT[dc]);
    }
  }
}
function opLenOf(parsed, k) {
  const s = parsed.syms[k];
  if (s < 257) return 1;
  return LEN_BASE[s - 257] + parsed.extra[k];
}
// Bit counts of one split block's ops under dynamic and under fixed Huffman
// tables (header included in the dynamic count; the caller adds BFINAL/BTYPE
// and, for a non-final block, the end-of-block symbol separately).
function blockBitCounts(parsed, from, to, isLast) {
  const freqLit = new Uint32Array(288);
  const freqDist = new Uint32Array(32);
  for (let k = from; k < to; k++) {
    const sym = parsed.syms[k];
    freqLit[sym]++;
    if (sym >= 257) freqDist[parsed.dist[k]]++;
  }
  if (!isLast) freqLit[256]++;
  const litLen = huffmanLengths(freqLit, 15);
  let distLen = huffmanLengths(freqDist, 15);
  let hasDist = false;
  for (let d = 0; d < 30; d++) if (freqDist[d] > 0) { hasDist = true; break; }
  if (!hasDist) { distLen = new Uint8Array(32); distLen[0] = 1; }
  let dyn = dynamicHeaderBits(litLen, distLen);
  for (let k = from; k < to; k++) {
    const s = parsed.syms[k];
    if (s < 257) dyn += litLen[s];
    else {
      const lc = s - 257;
      const dc = parsed.dist[k];
      dyn += litLen[s] + LEN_EXT[lc] + distLen[dc] + DIST_EXT[dc];
    }
  }
  if (!isLast) dyn += litLen[256];
  let fix = 0;
  for (let k = from; k < to; k++) {
    const s = parsed.syms[k];
    if (s < 257) fix += FIXED_LIT_LEN[s];
    else {
      const lc = s - 257;
      const dc = parsed.dist[k];
      fix += FIXED_LIT_LEN[s] + LEN_EXT[lc] + 5 + DIST_EXT[dc];
    }
  }
  if (!isLast) fix += 7; // fixed end-of-block symbol
  return { dyn, fix, litLen, distLen };
}
// Exact bit count of the parsed ops emitted as several blocks, each
// blockRows rows of input data, each block with its own tables. Every block
// is terminated by an end-of-block symbol (the final block's is the stream's
// own last op); the estimate counts it, so it ranks layouts exactly as
// emission would. Each block takes the cheaper of its dynamic and fixed
// counts.
function estimateSplit(parsed, rowLen, blockRows) {
  const blockBytes = blockRows * rowLen;
  let bits = 0;
  let opIdx = 0;
  let bytePos = 0;
  let blockStart = 0;
  while (opIdx < parsed.count) {
    const startOp = opIdx;
    while (opIdx < parsed.count && bytePos < blockStart + blockBytes) {
      bytePos += opLenOf(parsed, opIdx);
      opIdx++;
    }
    const isLast = opIdx >= parsed.count;
    const c = blockBitCounts(parsed, startOp, opIdx, isLast);
    bits += 3 + Math.min(c.dyn, c.fix);
    blockStart += blockBytes;
  }
  return bits;
}
// Emit the parsed ops as several blocks, each blockRows rows of input data,
// each block with its own Huffman tables (dynamic, or fixed when that block
// is cheaper that way) and terminated by an end-of-block symbol.
function emitSplitDynamic(parsed, rowLen, blockRows) {
  const bw = new BitWriter(parsed.count * 2 + 4096);
  const blockBytes = blockRows * rowLen;
  let opIdx = 0;
  let bytePos = 0;
  let blockStart = 0;
  while (opIdx < parsed.count) {
    const startOp = opIdx;
    while (opIdx < parsed.count && bytePos < blockStart + blockBytes) {
      bytePos += opLenOf(parsed, opIdx);
      opIdx++;
    }
    const isLast = opIdx >= parsed.count;
    const c = blockBitCounts(parsed, startOp, opIdx, isLast);
    const useFixed = c.fix < c.dyn;
    bw.write(isLast ? 1 : 0, 1);
    if (useFixed) {
      bw.write(1, 2);
      emitFixedBlock(bw, parsed, startOp, opIdx);
      if (!isLast) {
        const litCodes = canonicalCodes(FIXED_LIT_LEN);
        bw.writeHuff(litCodes[256], 7);
      }
    } else {
      bw.write(2, 2);
      emitDynamicBlock(bw, parsed, c.litLen, c.distLen, startOp, opIdx);
      if (!isLast) {
        const litCodes = canonicalCodes(c.litLen);
        bw.writeHuff(litCodes[256], c.litLen[256]);
      }
    }
    blockStart += blockBytes;
  }
  return bw.finish();
}

// Rank the given split layouts for one parse by exact bit estimate, best
// first.
function rankLayouts(parsed, rowLen, layoutSet) {
  return layoutSet.map((br) => {
    const bits = estimateSplit(parsed, rowLen, br);
    if (process.env.MAKEFUN_DEBUG) {
      console.error(`  split rows=${br} estBits=${bits} estBytes=${Math.ceil(bits / 8)}`);
    }
    return { br, bits };
  }).sort((a, b) => a.bits - b.bits);
}
// The best DEFLATE body for one parse: the dynamic single block, the fixed
// single block, or the best of the pre-ranked split layouts, whichever
// emits fewer bytes. Only the best-ranked layout is emitted.
function deflateBody(parsed, litLen, distLen, rowLen, n, ranked) {
  const dynW = new BitWriter(n + 1024);
  dynW.write(1, 1);
  dynW.write(2, 2);
  emitDynamicBlock(dynW, parsed, litLen, distLen);
  const dyn = dynW.finish();
  const fixW = new BitWriter(n + 1024);
  fixW.write(1, 1);
  fixW.write(1, 2);
  emitFixedBlock(fixW, parsed);
  const fix = fixW.finish();
  let win = dyn.length <= fix.length ? dyn : fix;
  const sp = emitSplitDynamic(parsed, rowLen, ranked[0].br);
  if (process.env.MAKEFUN_DEBUG) {
    console.error(`  body winner: dyn=${dyn.length} fix=${fix.length} split${ranked[0].br}=${sp.length}`);
  }
  if (sp.length < win.length) win = sp;
  return win;
}
// Huffman lengths for a parse's own frequencies, with the one-symbol
// distance alphabet the emit path expects when a parse has no matches.
function lengthsOf(parsed) {
  const litLen = huffmanLengths(parsed.freqLit, 15);
  let distLen = huffmanLengths(parsed.freqDist, 15);
  let hasDist = false;
  for (let d = 0; d < 30; d++) if (parsed.freqDist[d] > 0) { hasDist = true; break; }
  if (!hasDist) { distLen = new Uint8Array(32); distLen[0] = 1; }
  return { litLen, distLen };
}
// One zlib stream of `data`: iterative cost refinement (fixed Huffman costs,
// then the previous pass's dynamic lengths, up to 5 passes, stopping early
// when the cost tables converge; 3 passes for small streams, whose tables
// the DP parse then polishes), then one more parse under the final cost
// tables — a deep-chain greedy parse for large streams, a shortest-path DP
// parse for small ones; both parses are emitted through the same
// dyn/fix/split competition (the DP parse through an estimated dyn/split
// choice) and the shorter body wins. Returns null on any internal
// failure so the caller can fall back to zlib level 9.
function deflateOptimal(data, rowLen) {
  try {
    const n = data.length;
    if (n === 0) {
      const bw = new BitWriter(64);
      bw.write(0x78, 8);
      bw.write(0x9c, 8);
      bw.write(1, 1);
      bw.write(1, 2);
      bw.writeHuff(canonicalCodes(FIXED_LIT_LEN)[256], 7);
      const body = bw.finish();
      const out = new Uint8Array(body.length + 4);
      out.set(body);
      return out;
    }
    let best = null;
    let litCost = FIXED_LIT_LEN, distCost = FIXED_DIST_LEN;
    const iters = n <= DEEP_SMALL_LIMIT ? 3 : OPT_ITERS;
    for (let it = 0; it < iters; it++) {
      const parsed = parseBlock(data, 0, n, litCost, distCost, rowLen, OPT_CHAIN);
      const { litLen, distLen } = lengthsOf(parsed);
      const est = estimateCost(parsed, litLen, distLen);
      if (best === null || est < best.est) best = { parsed, litLen, distLen, est };
      // Converged: the cost tables came back identical to the ones this
      // parse used, so the next parse would be byte-identical — stop.
      let same = true;
      for (let s = 0; s < 288; s++) if (litLen[s] !== litCost[s]) { same = false; break; }
      if (same) for (let s = 0; s < 32; s++) if (distLen[s] !== distCost[s]) { same = false; break; }
      litCost = litLen;
      distCost = distLen;
      if (same) break;
    }
    const fullSet = rowLen <= 2000 ? SPLIT_ROWS : SPLIT_ROWS_COARSE;
    const refinedRanked = rankLayouts(best.parsed, rowLen, fullSet);
    let win = deflateBody(best.parsed, best.litLen, best.distLen, rowLen, n, refinedRanked);
    if (n > DEEP_SMALL_LIMIT) {
      // The deep parse: a much longer hash chain under the final cost tables
      // finds matches the bounded refinement parses stepped over. It ships
      // only when its emitted body is strictly shorter. Its split layouts are
      // the refined parse's five best: adjacent layouts estimate within a few
      // bits of each other, so the deep parse's winner is among them, and the
      // restricted sweep keeps the second emission cheap.
      const deep = parseBlock(data, 0, n, litCost, distCost, rowLen, DEEP_CHAIN_LARGE);
      const deepLens = lengthsOf(deep);
      const deepRanked = rankLayouts(deep, rowLen, refinedRanked.slice(0, 5).map((r) => r.br));
      const deepBody = deflateBody(deep, deepLens.litLen, deepLens.distLen, rowLen, n, deepRanked);
      if (process.env.MAKEFUN_DEBUG) {
        console.error(`  deep parse: refined=${win.length} deep=${deepBody.length}`);
      }
      if (deepBody.length < win.length) win = deepBody;
    } else {
      // The DP parse: a shortest-path parse under the best refinement
      // parse's cost tables. It ships only when its emitted body is
      // strictly shorter. The emission is the cheaper by exact estimate of
      // a single dynamic block and the refined parse's best split layout,
      // and only that one body is emitted.
      const dp = parseDP(data, 0, n, best.litLen, best.distLen, rowLen);
      const dpLens = lengthsOf(dp);
      const estDyn = 3 + dynamicHeaderBits(dpLens.litLen, dpLens.distLen) + estimateCost(dp, dpLens.litLen, dpLens.distLen);
      const estSplit = estimateSplit(dp, rowLen, refinedRanked[0].br);
      let dpBody;
      if (estSplit <= estDyn) {
        dpBody = emitSplitDynamic(dp, rowLen, refinedRanked[0].br);
      } else {
        const bw2 = new BitWriter(n + 1024);
        bw2.write(1, 1);
        bw2.write(2, 2);
        emitDynamicBlock(bw2, dp, dpLens.litLen, dpLens.distLen);
        dpBody = bw2.finish();
      }
      if (process.env.MAKEFUN_DEBUG) {
        console.error(`  dp parse: refined=${win.length} dp=${dpBody.length}`);
      }
      if (dpBody.length < win.length) win = dpBody;
    }
    const bw = new BitWriter(win.length + 8);
    bw.write(0x78, 8);
    bw.write(0x9c, 8);
    for (let i = 0; i < win.length; i++) bw.write(win[i], 8);
    const body = bw.finish();
    const out = new Uint8Array(body.length + 4);
    out.set(body);
    const ad = adler32(data);
    out[body.length] = (ad >>> 24) & 0xff;
    out[body.length + 1] = (ad >>> 16) & 0xff;
    out[body.length + 2] = (ad >>> 8) & 0xff;
    out[body.length + 3] = ad & 0xff;
    return out;
  } catch (e) {
    return null;
  }
}

// ---- One image: screen forms, write the smallest exact PNG ----
// The winner is the smaller of zlib level 9 (default and filtered
// strategies, memLevel 8 and 9, and the RLE strategy on the winner) and the
// optimal-parse DEFLATE, each tried on the screened candidates (zlib on all
// three, optimal-parse on the zlib winner). The optimal-parse can only win,
// never lose: on a candidate where it is larger, the zlib stream stands.
function compressImage(rgba, width, height) {
  const cands = screen(rgba, width, height);
  let bestPng = null;
  let bestBytes = Infinity;
  let top = null;
  for (const cand of cands) {
    const z9 = deflateSync(cand.data, { level: 9 });
    const z9f = deflateSync(cand.data, { level: 9, strategy: zlibConstants.Z_FILTERED });
    const z = z9.length <= z9f.length ? z9 : z9f;
    const png = pngOfForm(width, height, cand.form, z);
    if (process.env.MAKEFUN_DEBUG) {
      console.error(`  form ct=${cand.form.colourType} bpp=${cand.form.bpp} filter=${cand.choice} screen=${cand.bytes} z9=${z9.length} z9f=${z9f.length} final=${png.length}`);
    }
    if (png.length < bestBytes) {
      bestBytes = png.length;
      bestPng = png;
      top = cand;
    }
  }
  // memLevel 9 on the winner only: a bigger hash table can squeeze a few
  // more bytes out of the same filtered data, but trying it on every
  // screened candidate costs far more time than the bytes are worth. The
  // RLE strategy rides along on the winner for the same reason: it is one
  // cheap run, and on run-heavy filtered data it occasionally beats the
  // general strategies.
  const z9m = deflateSync(top.data, { level: 9, memLevel: 9 });
  const z9fm = deflateSync(top.data, { level: 9, strategy: zlibConstants.Z_FILTERED, memLevel: 9 });
  const zrle = deflateSync(top.data, { level: 9, strategy: zlibConstants.Z_RLE });
  for (const zm of [z9m, z9fm, zrle]) {
    const png = pngOfForm(width, height, top.form, zm);
    if (png.length < bestBytes) {
      bestBytes = png.length;
      bestPng = png;
    }
  }
  const rowLen = width * top.form.bpp + 1;
  const opt = deflateOptimal(top.data, rowLen);
  if (opt !== null) {
    // The optimal-parse stream must inflate back to the screened data exactly;
    // a mismatch falls back to the zlib stream (never ship an unverified one).
    let ok = false;
    try {
      const back = inflateSync(opt);
      ok = back.length === top.data.length;
      if (ok) for (let i = 0; i < back.length; i++) if (back[i] !== top.data[i]) { ok = false; break; }
    } catch (e) {
      ok = false;
    }
    if (ok) {
      const png = pngOfForm(width, height, top.form, opt);
      if (process.env.MAKEFUN_DEBUG) {
        console.error(`  optimal-parse ct=${top.form.colourType} filter=${top.choice} opt=${opt.length} final=${png.length}`);
      }
      if (png.length < bestBytes) {
        bestBytes = png.length;
        bestPng = png;
      }
    }
  }
  return bestPng;
}

// ---- Main: /input/<id>/image.png -> /output/<id>/image.png ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
