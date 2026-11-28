// PNG Squeeze — a lossless PNG re-encoder.
//
// Pipeline per screenshot: decode the stored RGBA PNG, reduce the colour
// type losslessly (palette + tRNS / grey / grey+alpha / RGB / RGBA, exact
// down to the RGB of fully transparent pixels), build nine filtered
// streams (fixed filters 0-4 plus per-row MSD, entropy, distinct-symbol
// and residual-smoothness picks), trial every 45-row band of every stream
// by real deflate size, assemble per-band best mixture streams (plus a
// dictionary-aware refined mixture for large streams and a finer
// 30-row-band mixture for the best small stream), and deflate the
// finalists with a runtime-compiled C optimal deflater (vendored
// libdeflate, level 12).
// If compilation or the C deflater is unavailable, a pure-JS path using
// node:zlib level 9 runs the same pipeline, so the entry still answers.
//
// Deterministic: every choice is made from byte counts produced by the
// deflaters themselves; nothing reads the clock or the environment as a
// source of variation (only the kit-sanctioned input/output dirs).
//
// Local run:  mkdir -p out && MAKEFUN_INPUT_DIR=practice/input \
//             MAKEFUN_OUTPUT_DIR=out node main.ts

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { inflateSync, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BAND_ROWS = 45;
const TRIAL_LEVEL = 9;
const FINAL_LEVEL = 12;

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  const td = out.subarray(4, 8 + data.length);
  out.writeUInt32BE(crc32(td as Buffer), 8 + data.length);
  return out;
}

// ------------------------------------------------------------- PNG decode
// Input is a stored colour-type-6 PNG; decoding is fully general over the
// five row filters so any conforming stored screenshot works.
function decodePng(buf: Buffer): { w: number; h: number; px: Buffer } {
  let w = 0;
  let h = 0;
  const idats: Buffer[] = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      w = buf.readUInt32BE(off + 8);
      h = buf.readUInt32BE(off + 12);
    } else if (type === 'IDAT') {
      idats.push(buf.subarray(off + 8, off + 8 + len));
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  const stride = w * 4;
  const px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? dst[i - 4] : 0;
      const b = up ? up[i] : 0;
      const c = i >= 4 && up ? up[i - 4] : 0;
      let v = row[i];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      dst[i] = v;
    }
  }
  return { w, h, px };
}
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// ------------------------------------------------------- representations
interface Rep {
  ct: number; // PNG colour type
  bpp: number; // bytes per pixel in the filtered stream
  data: Buffer; // unfiltered scanlines, h * w * bpp bytes
  plte: Buffer | null;
  trns: Buffer | null;
  overhead: number; // PNG bytes outside the IDAT payload
}

function buildReps(w: number, h: number, px: Buffer): Rep[] {
  const npix = w * h;
  const counts = new Map<number, number>();
  let grey = true;
  let alphaAll = true;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    const a = px[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) alphaAll = false;
    if (counts.size <= 256) {
      const k = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  const reps: Rep[] = [];
  const base = 8 + 25 + 12 + 12; // signature + IHDR + IDAT frame + IEND
  if (counts.size <= 256) {
    const firstSeen = [...counts.keys()];
    const orders: number[][] = [
      firstSeen,
      [...firstSeen].sort(
        (x, y) =>
          (counts.get(y) as number) - (counts.get(x) as number) ||
          firstSeen.indexOf(x) - firstSeen.indexOf(y),
      ),
    ];
    const seenOrders = new Set<string>();
    for (const keys of orders) {
      const sig = keys.join(',');
      if (seenOrders.has(sig)) continue;
      seenOrders.add(sig);
      const idx = new Map<number, number>(keys.map((k, i) => [k, i]));
      const data = Buffer.alloc(npix);
      for (let i = 0, j = 0; i < px.length; i += 4, j++) {
        const k =
          ((px[i] << 24) | (px[i + 1] << 16) | (px[i + 2] << 8) | px[i + 3]) >>>
          0;
        data[j] = idx.get(k) as number;
      }
      const plte = Buffer.alloc(keys.length * 3);
      let lastAlpha = -1;
      keys.forEach((k, i) => {
        plte[i * 3] = (k >>> 24) & 255;
        plte[i * 3 + 1] = (k >>> 16) & 255;
        plte[i * 3 + 2] = (k >>> 8) & 255;
        if ((k & 255) !== 255) lastAlpha = i;
      });
      let trns: Buffer | null = null;
      if (lastAlpha >= 0) {
        trns = Buffer.alloc(lastAlpha + 1);
        keys.forEach((k, i) => {
          if (i <= lastAlpha) trns[i] = k & 255;
        });
      }
      reps.push({
        ct: 3,
        bpp: 1,
        data,
        plte,
        trns,
        overhead: base + 12 + plte.length + (trns ? 12 + trns.length : 0),
      });
    }
  }
  if (grey && alphaAll) {
    const data = Buffer.alloc(npix);
    for (let i = 0, j = 0; i < px.length; i += 4, j++) data[j] = px[i];
    reps.push({ ct: 0, bpp: 1, data, plte: null, trns: null, overhead: base });
  }
  if (grey && !alphaAll) {
    const data = Buffer.alloc(npix * 2);
    for (let i = 0, j = 0; i < px.length; i += 4, j += 2) {
      data[j] = px[i];
      data[j + 1] = px[i + 3];
    }
    reps.push({ ct: 4, bpp: 2, data, plte: null, trns: null, overhead: base });
  }
  if (!grey && alphaAll) {
    const data = Buffer.alloc(npix * 3);
    for (let i = 0, j = 0; i < px.length; i += 4, j += 3) {
      data[j] = px[i];
      data[j + 1] = px[i + 1];
      data[j + 2] = px[i + 2];
    }
    reps.push({ ct: 2, bpp: 3, data, plte: null, trns: null, overhead: base });
  }
  if (!grey && !alphaAll) {
    reps.push({ ct: 6, bpp: 4, data: px, plte: null, trns: null, overhead: base });
  }
  return reps;
}

// --------------------------------------------------------- filter streams
// Nine streams built in one pass: the five fixed filters, a per-row MSD
// (minimum sum of absolute signed residuals) pick, a per-row entropy pick,
// a per-row distinct-symbol-count pick and a per-row residual-smoothness
// pick. Stream order is fixed: [f0, f1, f2, f3, f4, msd, ent, dst, smt].
function buildStreams(w: number, h: number, data: Buffer, bpp: number): Buffer[] {
  const stride = w * bpp;
  const streams: Buffer[] = [];
  for (let s = 0; s < 9; s++) streams.push(Buffer.alloc(h * (stride + 1)));
  const variants: Buffer[] = [];
  for (let f = 0; f < 5; f++) variants.push(Buffer.alloc(stride));
  const cnt = new Int32Array(256);
  for (let y = 0; y < h; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const up = y ? data.subarray((y - 1) * stride, y * stride) : null;
    for (let f = 0; f < 5; f++) {
      const v = variants[f];
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = up ? up[i] : 0;
        const c = i >= bpp && up ? up[i - bpp] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) pred = paeth(a, b, c);
        v[i] = (row[i] - pred) & 255;
      }
    }
    let bestMsd = 0;
    let bestMsdScore = Infinity;
    let bestEnt = 0;
    let bestEntScore = Infinity;
    let bestDst = 0;
    let bestDstScore = Infinity;
    let bestSmt = 0;
    let bestSmtScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const v = variants[f];
      let msd = 0;
      let smt = 0;
      let prev = 0;
      cnt.fill(0);
      for (let i = 0; i < stride; i++) {
        const byte = v[i];
        const signed = byte < 128 ? byte : byte - 256;
        msd += signed < 0 ? -signed : signed;
        if (i) {
          const d = signed - prev;
          smt += d < 0 ? -d : d;
        }
        prev = signed;
        cnt[byte]++;
      }
      let ent = 0;
      let dst = 0;
      for (let b = 0; b < 256; b++)
        if (cnt[b]) {
          ent += cnt[b] * Math.log2(cnt[b]);
          dst++;
        }
      if (msd < bestMsdScore) {
        bestMsdScore = msd;
        bestMsd = f;
      }
      if (ent < bestEntScore) {
        bestEntScore = ent;
        bestEnt = f;
      }
      if (dst < bestDstScore) {
        bestDstScore = dst;
        bestDst = f;
      }
      if (smt < bestSmtScore) {
        bestSmtScore = smt;
        bestSmt = f;
      }
    }
    const picks = [0, 1, 2, 3, 4, bestMsd, bestEnt, bestDst, bestSmt];
    for (let s = 0; s < 9; s++) {
      const st = streams[s];
      st[y * (stride + 1)] = picks[s];
      variants[picks[s]].copy(st, y * (stride + 1) + 1);
    }
  }
  return streams;
}

// ------------------------------------------------------------ deflaters
type BatchFn = (jobs: Buffer[], level: number) => Buffer[] | null;

function frameJobs(jobs: Buffer[]): Buffer {
  let total = 0;
  for (const j of jobs) total += 4 + j.length;
  const out = Buffer.alloc(total);
  let pos = 0;
  for (const j of jobs) {
    out.writeUInt32LE(j.length, pos);
    pos += 4;
    j.copy(out, pos);
    pos += j.length;
  }
  return out;
}
function unframe(buf: Buffer, expect: number): Buffer[] | null {
  const out: Buffer[] = [];
  let pos = 0;
  while (pos < buf.length) {
    if (buf.length - pos < 4) return null;
    const len = buf.readUInt32LE(pos);
    pos += 4;
    if (len > buf.length - pos) return null;
    out.push(buf.subarray(pos, pos + len));
    pos += len;
  }
  return out.length === expect ? out : null;
}

// Compile the vendored libdeflate deflater once; null when no compiler or
// the build fails, in which case the caller uses the zlib path.
const CHILD_ENV = {
  ...process.env,
  // A graded run may start with no PATH at all; the compiler driver then
  // cannot find its own sub-tools (cc1/as/ld). Supply the standard one.
  PATH:
    process.env.PATH ??
    '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};
function compileDeflater(): string | null {
  const vlib = join(HERE, 'vendor', 'libdeflate');
  const sources = [
    join(HERE, 'sqz.c'),
    join(vlib, 'lib', 'deflate_compress.c'),
    join(vlib, 'lib', 'zlib_compress.c'),
    join(vlib, 'lib', 'adler32.c'),
    join(vlib, 'lib', 'utils.c'),
    join(vlib, 'lib', 'x86', 'cpu_features.c'),
    join(vlib, 'lib', 'arm', 'cpu_features.c'),
  ];
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), 'sqz-'));
  } catch {
    return null;
  }
  const bin = join(dir, 'sqz');
  for (const cc of ['cc', 'gcc', 'clang']) {
    const r = spawnSync(
      cc,
      ['-O3', '-I', vlib, '-I', join(vlib, 'lib'), '-o', bin, ...sources],
      { maxBuffer: 1 << 24, env: CHILD_ENV },
    );
    if (r.status === 0) return bin;
  }
  return null;
}

function makeCBatch(bin: string): BatchFn {
  return (jobs: Buffer[], level: number): Buffer[] | null => {
    // Chunk the spawn so no single pipe write is huge.
    const results: Buffer[] = [];
    let start = 0;
    while (start < jobs.length) {
      let bytes = 0;
      let end = start;
      while (end < jobs.length && (end === start || bytes + jobs[end].length <= 12 * 1024 * 1024)) {
        bytes += jobs[end].length;
        end++;
      }
      const slice = jobs.slice(start, end);
      const r = spawnSync(bin, [String(level), 'batch'], {
        input: frameJobs(slice),
        maxBuffer: 1 << 27,
        env: CHILD_ENV,
      });
      if (r.status !== 0 || !r.stdout) return null;
      const parts = unframe(r.stdout as Buffer, slice.length);
      if (!parts) return null;
      for (const p of parts) results.push(Buffer.from(p));
      start = end;
    }
    return results;
  };
}

const zlibBatch: BatchFn = (jobs: Buffer[]): Buffer[] =>
  jobs.map((j) => deflateSync(j, { level: 9 }));

// ------------------------------------------------------------- pipeline
function squeezeInstance(
  w: number,
  h: number,
  px: Buffer,
  batch: BatchFn,
  finalLevel: number,
): Buffer {
  const reps = buildReps(w, h, px);
  const nb = Math.ceil(h / BAND_ROWS);
  interface Finalist {
    rep: Rep;
    stream: Buffer;
    est: number;
  }
  const finalists: Finalist[] = [];
  interface SmallCtx {
    rep: Rep;
    streams: Buffer[];
    stride: number;
    mixEst: number;
  }
  const smallCtxs: SmallCtx[] = [];
  for (const rep of reps) {
    const streams = buildStreams(w, h, rep.data, rep.bpp);
    const stride = w * rep.bpp;
    const bandBytes = BAND_ROWS * (stride + 1);
    const streamBytes = streams[0].length;
    const bandSlice = (st: Buffer, b: number): Buffer =>
      st.subarray(b * bandBytes, Math.min(st.length, (b + 1) * bandBytes));
    // Trial jobs: every band of every stream, deflated standalone.
    const jobs: Buffer[] = [];
    for (const st of streams) for (let b = 0; b < nb; b++) jobs.push(bandSlice(st, b));
    const trial = batch(jobs, TRIAL_LEVEL);
    if (!trial) throw new Error('trial deflate failed');
    // sizes[s][b]
    const sizes: number[][] = streams.map(() => new Array(nb).fill(0));
    let ji = 0;
    for (let s = 0; s < streams.length; s++)
      for (let b = 0; b < nb; b++) sizes[s][b] = trial[ji++].length;
    // Mixture picks: per band, the stream whose slice deflated smallest.
    // The smoothness stream (index 8) is the least proven heuristic, so
    // it must win a band by a clear 2% margin to be picked.
    const picks: number[] = new Array(nb).fill(0);
    for (let b = 0; b < nb; b++) {
      let bs = 0;
      for (let s = 1; s < streams.length; s++)
        if (s !== 8 && sizes[s][b] < sizes[bs][b]) bs = s;
      if (streams.length > 8 && sizes[8][b] * 50 < sizes[bs][b] * 49) bs = 8;
      picks[b] = bs;
    }
    const assemble = (pk: number[]): Buffer => {
      const mix = Buffer.alloc(streamBytes);
      for (let b = 0; b < nb; b++)
        bandSlice(streams[pk[b]], b).copy(mix, b * bandBytes);
      return mix;
    };
    // Mixture estimate from the standalone band minima (a heuristic used
    // only to decide which extra candidates join the finals).
    let mixEst = rep.overhead;
    for (let b = 0; b < nb; b++) {
      let m = Infinity;
      for (let s = 0; s < streams.length; s++) m = Math.min(m, sizes[s][b]);
      mixEst += m;
    }
    const mix = assemble(picks);
    finalists.push({ rep, stream: mix, est: mixEst });
    if (streamBytes >= 1500000 && nb > 1) {
      // Refinement (large streams only): standalone band trials start
      // from an empty dictionary, which misprices match-heavy bands.
      // Re-trial each contested band (top two within 15%) appended to
      // the mixture's previous band and re-pick by marginal cost. The
      // refined mixture joins the finals alongside the cold one; the
      // final deflater decides.
      const contest = new Array(nb).fill(false);
      for (let b = 1; b < nb; b++) {
        let m1 = Infinity;
        let m2 = Infinity;
        for (let s = 0; s < streams.length; s++) {
          if (sizes[s][b] < m1) {
            m2 = m1;
            m1 = sizes[s][b];
          } else if (sizes[s][b] < m2) m2 = sizes[s][b];
        }
        contest[b] = m2 - m1 <= m1 * 0.15;
      }
      const jobs2: Buffer[] = [];
      for (let s = 0; s < streams.length; s++)
        for (let b = 1; b < nb; b++)
          if (contest[b])
            jobs2.push(
              Buffer.concat([bandSlice(mix, b - 1), bandSlice(streams[s], b)]),
            );
      const trial2 = jobs2.length ? batch(jobs2, TRIAL_LEVEL) : [];
      if (trial2) {
        // Marginal cost of stream s's band b given the mixture's band
        // b-1 in the dictionary: paired-deflate size minus the context
        // band's standalone size.
        const marginal: number[][] = streams.map(() => new Array(nb).fill(0));
        let ji2 = 0;
        for (let s = 0; s < streams.length; s++)
          for (let b = 1; b < nb; b++)
            if (contest[b])
              marginal[s][b] = trial2[ji2++].length - sizes[picks[b - 1]][b - 1];
        const picks2 = picks.slice();
        for (let b = 1; b < nb; b++) {
          if (!contest[b]) continue;
          let bs = picks2[b];
          for (let s = 0; s < streams.length; s++)
            if (marginal[s][b] < marginal[bs][b]) bs = s;
          picks2[b] = bs;
        }
        if (picks2.some((p, b) => p !== picks[b]))
          finalists.push({ rep, stream: assemble(picks2), est: mixEst });
      }
    }
    if (streamBytes < 1500000)
      smallCtxs.push({ rep, streams, stride, mixEst });
    // The best single stream of this rep, by summed band trials. It joins
    // the finals when its estimate is close to the mixture's, or when the
    // stream is small enough that a final deflate is cheap anyway.
    let bestS = 0;
    let bestTotal = Infinity;
    for (let s = 0; s < streams.length; s++) {
      let t = rep.overhead;
      for (let b = 0; b < nb; b++) t += sizes[s][b];
      if (t < bestTotal) {
        bestTotal = t;
        bestS = s;
      }
    }
    const singleIsDuplicate = picks.every((p) => p === bestS);
    if (
      !singleIsDuplicate &&
      (streamBytes < 1500000 || bestTotal <= mixEst * 1.01 + 64)
    )
      finalists.push({ rep, stream: streams[bestS], est: bestTotal });
  }
  // Small streams are cheap to finalise: the best-estimated small rep
  // also gets a second mixture built on finer 30-row bands.
  if (smallCtxs.length) {
    let ctx = smallCtxs[0];
    for (const c of smallCtxs) if (c.mixEst < ctx.mixEst) ctx = c;
    const streams = ctx.streams;
    const stride = ctx.stride;
    const streamBytes = streams[0].length;
    const nb2 = Math.ceil(h / 30);
    const bandBytes2 = 30 * (stride + 1);
    const slice2 = (st: Buffer, b: number): Buffer =>
      st.subarray(b * bandBytes2, Math.min(st.length, (b + 1) * bandBytes2));
    const jobs3: Buffer[] = [];
    for (const st of streams) for (let b = 0; b < nb2; b++) jobs3.push(slice2(st, b));
    const trial3 = batch(jobs3, TRIAL_LEVEL);
    if (trial3) {
      const mix2 = Buffer.alloc(streamBytes);
      let ji3 = 0;
      const sizes3: number[][] = streams.map(() => new Array(nb2).fill(0));
      for (let s = 0; s < streams.length; s++)
        for (let b = 0; b < nb2; b++) sizes3[s][b] = trial3[ji3++].length;
      for (let b = 0; b < nb2; b++) {
        let bs = 0;
        for (let s = 1; s < streams.length; s++)
          if (s !== 8 && sizes3[s][b] < sizes3[bs][b]) bs = s;
        if (streams.length > 8 && sizes3[8][b] * 50 < sizes3[bs][b] * 49) bs = 8;
        slice2(streams[bs], b).copy(mix2, b * bandBytes2);
      }
      finalists.push({ rep: ctx.rep, stream: mix2, est: ctx.mixEst });
    }
  }
  // Final deflate of all finalists; ship the smallest complete file.
  const finals = batch(
    finalists.map((f) => f.stream),
    finalLevel,
  );
  if (!finals) throw new Error('final deflate failed');
  let win = 0;
  let winTotal = Infinity;
  for (let i = 0; i < finalists.length; i++) {
    const total = finals[i].length + finalists[i].rep.overhead;
    if (total < winTotal) {
      winTotal = total;
      win = i;
    }
  }
  const rep = finalists[win].rep;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rep.ct;
  const parts: Buffer[] = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (rep.plte) parts.push(chunk('PLTE', rep.plte));
  if (rep.trns) parts.push(chunk('tRNS', rep.trns));
  parts.push(chunk('IDAT', finals[win]));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const bin = compileDeflater();
  const batch: BatchFn = bin ? makeCBatch(bin) : zlibBatch;
  const finalLevel = bin ? FINAL_LEVEL : 9;
  const ids = readdirSync(inputDir).sort();
  for (const id of ids) {
    const src = join(inputDir, id, 'image.png');
    const dstDir = join(outputDir, id);
    mkdirSync(dstDir, { recursive: true });
    const raw = readFileSync(src);
    try {
      const { w, h, px } = decodePng(raw);
      const out = squeezeInstance(w, h, px, batch, finalLevel);
      writeFileSync(join(dstDir, 'image.png'), out);
    } catch {
      // Never leave an instance unanswered: the stored input is itself a
      // valid, exact PNG.
      writeFileSync(join(dstDir, 'image.png'), raw);
    }
  }
}

main();
