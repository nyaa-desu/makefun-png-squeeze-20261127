// PNG squeeze: losslessly recompress 1280x720 RGBA screenshots into the smallest PNG.
//
// Strategy, per image:
//   1. Reduce the colour form where it is exact: a palette (<=256 colours, several
//      orderings), grey or grey+alpha when every pixel is grey, RGB/RGBA otherwise,
//      with a tRNS key when every non-opaque pixel is one fully transparent value.
//   2. Choose filters per row: fixed filters, the fewest-distinct-pairs heuristic,
//      or brute force (each row's five filters weighed by a small deflate run against
//      the 32 KiB written before it). Every candidate is screened by a full zlib
//      level-6 pass; the best few are re-encoded with the real final encoder.
//   3. Final encode at zlib level 9 with Z_SYNC_FLUSH block splits (every 32/64/128/
//      256 rows, default and filtered strategies); keep the smallest stream.
// Deterministic: fixed work per image, no clock, no environment input, no network.
// Only Node built-ins; plain JavaScript (Node 22 strips types, so this .ts is JS).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, createDeflate, inflateSync } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const BPP = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- PNG low level ---------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

// Assemble a PNG from [type, data] chunks: signature, then each chunk with length + CRC.
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- PNG filters -----------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Filter row `cur` (bpp samples a pixel, `prev` the row above or null) by `type` into out.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}

// Sum of a filtered row's bytes read as signed values: the minimum-sum heuristic's cost.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---- Reading the input -----------------------------------------------------

// Decode a PNG into RGBA (4 bytes a pixel, rows top to bottom). Reads bit depth 8,
// colour types 0, 2, 3, 4, 6, non-interlaced; the input is a stored RGBA PNG but the
// decoder is general so a differently written input still works.
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = BPP[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length} bytes, not ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`row ${y} has filter type ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---- Image analysis and colour-form reduction ------------------------------

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// What the image holds: whether every pixel is opaque, whether every pixel is grey,
// and its colours when there are at most 256 (with counts and first occurrence).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const first = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(c, 1); first.set(c, i); }
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: first.get(c) };
  });
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS instead of
// an alpha channel: every pixel opaque or that exact value at alpha 0, and no opaque
// pixel of the same value. Null when there is none.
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

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
const dist2 = (a, b) => {
  const dr = a.rgba[0] - b.rgba[0];
  const dg = a.rgba[1] - b.rgba[1];
  const db = a.rgba[2] - b.rgba[2];
  const da = (a.rgba[3] - b.rgba[3]) * 2;
  return dr * dr + dg * dg + db * db + da * da;
};

// Transparent entries first (by alpha), then the order's rule. Keeping transparent
// entries first keeps tRNS short.
function transparentFirst(a, b) {
  const ta = a.rgba[3] === 255 ? 1 : 0;
  const tb = b.rgba[3] === 255 ? 1 : 0;
  if (ta !== tb) return ta - tb;
  if (ta === 0 && a.rgba[3] !== b.rgba[3]) return a.rgba[3] - b.rgba[3];
  return 0;
}

// Greedy nearest-neighbour palette order by colour distance, seeded from the most
// common colour: neighbours in the image tend to get near indices, which the Sub
// filter then turns into small residuals.
function orderNN(colours) {
  const rest = [...colours].sort((x, y) => y.count - x.count || x.word - y.word);
  const out = [rest.shift()];
  while (rest.length) {
    const last = out[out.length - 1];
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const d = dist2(last, rest[i]);
      if (d < bd) { bd = d; bi = i; }
    }
    out.push(rest.splice(bi, 1)[0]);
  }
  return out;
}

// Greedy palette order by horizontal adjacency: order colours so colours that sit
// next to each other in the image get close indices. Scores a candidate colour by
// its adjacency to already placed colours, nearer placements weighing more.
function orderAdjacency(colours, rgba, width) {
  const idx = new Map(colours.map((c, i) => [c.word, i]));
  const n = colours.length;
  const adj = new Float64Array(n * n);
  const u32 = wordsOf(rgba);
  const h = rgba.length / 4 / width;
  for (let y = 0; y < h; y++) {
    const row = y * width;
    for (let x = 1; x < width; x++) {
      const a = idx.get(u32[row + x - 1]);
      const b = idx.get(u32[row + x]);
      if (a !== b) { adj[a * n + b]++; adj[b * n + a]++; }
    }
  }
  const order = [];
  const placed = new Uint8Array(n);
  let cur = colours.reduce((bi, c, i) => (c.count > colours[bi].count ? i : bi), 0);
  order.push(cur);
  placed[cur] = 1;
  while (order.length < n) {
    let bi = -1;
    let bs = -1;
    for (let i = 0; i < n; i++) {
      if (placed[i]) continue;
      let s = 0;
      for (let p = 0; p < order.length; p++) s += adj[i * n + order[p]] / (1 + (order.length - p));
      if (s > bs) { bs = s; bi = i; }
    }
    if (bi < 0) bi = colours.findIndex((_, i) => !placed[i]);
    order.push(bi);
    placed[bi] = 1;
  }
  return order.map((i) => colours[i]);
}

// A palette's entries in the order a trial writes them.
function paletteOrder(colours, order, rgba, width) {
  if (order === 'count') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || y.count - x.count || x.word - y.word);
  }
  if (order === 'luminance') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || lumOf(x) - lumOf(y) || x.word - y.word);
  }
  if (order === 'first') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || x.first - y.first);
  }
  if (order === 'nn') {
    const trans = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3]);
    return [...trans, ...orderNN(colours.filter((c) => c.rgba[3] === 255))];
  }
  if (order === 'adjacency') {
    const trans = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3]);
    return [...trans, ...orderAdjacency(colours.filter((c) => c.rgba[3] === 255), rgba, width)];
  }
  throw new Error('bad palette order ' + order);
}

// The palette form: {plte, trns, indices}.
function paletteForm(rgba, colours, order, width) {
  const entries = paletteOrder(colours, order, rgba, width);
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
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms an image can be written in: palettes first when it has at most 256
// colours (a grey image is written as grey, not as a palette: the palette buys
// nothing there and costs its PLTE chunk), then the channel form.
function formsOf(rgba, width) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null && !grey) {
    for (const order of ['count', 'luminance', 'first', 'nn', 'adjacency']) {
      const p = paletteForm(rgba, colours, order, width);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, name: 'pal-' + order });
    }
    return forms;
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, name: 'ct' + ct + (key !== null ? '-key' : '') });
  return forms;
}

// ---- Filtering -------------------------------------------------------------

// The fewest-distinct-pairs heuristic's cost: how many distinct pairs of neighbouring
// bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// The raw data of an image of `samples` (height rows of width x bpp samples), each row
// behind its filter byte, by `choice`: a filter type (0 to 4) for every row, 'minsum',
// 'pairs', or 'brute' (each row the filter whose small deflate run, against the 32 KiB
// written before it, is smallest; the lower type on a tie).
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (!raw) raw = new Uint8Array(height * (stride + 1));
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
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// The zlib setting every choice is screened by.
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// The filter choices each form is screened with.
const PALETTE_CHOICES = [0, 'brute'];
const CHANNEL_CHOICES = [0, 1, 2, 4, 'pairs', 'brute'];

// The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of length, type
// and CRC around each chunk's data).
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every (form, filter choice) at zlib level 6; returns the ranked candidates
// [{form, choice, bytes}] smallest first, each weighed with its PLTE/tRNS chunks.
function screen(rgba, width, height) {
  const forms = formsOf(rgba, width);
  const ranked = [];
  let spare = null;
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    const choices = form.colourType === 3 ? PALETTE_CHOICES : CHANNEL_CHOICES;
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = data;
      const zlib = deflateSync(data, SCREEN);
      ranked.push({ form, choice, bytes: zlib.length + chunks });
    }
    spare = null;
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  return ranked;
}

// ---- Final encoding --------------------------------------------------------

// Deflate `data` (rows of stride+1 bytes) with a Z_SYNC_FLUSH every `everyRows` rows
// (0 = no flush): a flush starts a fresh deflate block with fresh Huffman tables,
// which pays on screenshots whose regions differ. Returns the zlib stream.
function deflateFlush(data, stride, everyRows, zopts) {
  return new Promise((resolve, reject) => {
    const d = createDeflate(zopts);
    const chunks = [];
    d.on('data', (c) => chunks.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(chunks)));
    const rowBytes = stride + 1;
    const rows = data.length / rowBytes;
    if (everyRows <= 0) { d.end(data); return; }
    let i = 0;
    const step = () => {
      while (i < rows) {
        const from = i * rowBytes;
        const to = Math.min(rows, i + everyRows) * rowBytes;
        d.write(data.subarray(from, to));
        i = to / rowBytes;
        if (i < rows) { d.flush(constants.Z_SYNC_FLUSH, step); return; }
      }
      d.end();
    };
    step();
  });
}

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Compress one image: screen, re-encode the best three candidates with the final
// encoder (level 9, flush every 128 rows), then try the remaining flush intervals and
// strategies on the winner and keep the smallest stream.
async function compressImage(rgba, width, height) {
  const ranked = screen(rgba, width, height);
  let winner = null;
  const top = ranked.slice(0, 3);
  for (const cand of top) {
    const form = cand.form;
    const data = filtered(form.samples, width, height, form.bpp, cand.choice);
    const z = await deflateFlush(data, width * form.bpp, 128, { level: 9, memLevel: 9 });
    const bytes = z.length + chunkBytes(form);
    if (winner === null || bytes < winner.bytes) winner = { form, data, zlib: z, bytes };
  }
  const stride = width * winner.form.bpp;
  const extras = [];
  for (const every of [32, 64, 256]) extras.push(deflateFlush(winner.data, stride, every, { level: 9, memLevel: 9 }));
  for (const every of [64, 128]) extras.push(deflateFlush(winner.data, stride, every, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }));
  extras.push(Promise.resolve(deflateSync(winner.data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED })));
  for (const p of extras) {
    const z = await p;
    if (z.length < winner.zlib.length) winner = { ...winner, zlib: z, bytes: z.length + chunkBytes(winner.form) };
  }
  return pngOfForm(width, height, winner.form, winner.zlib);
}

// ---- Driver ----------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id} is ${width}x${height}, not ${WIDTH}x${HEIGHT}`);
  const png = await compressImage(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
