'use strict';
/**
 * Nearest neighbour by dot product over unit vectors, for the vocabulary build: every new skill
 * name against every known skill (100k+ x 512 dims). As one loop over arrays of arrays on the main
 * thread, a 20k-text lane run spent over an hour here and blocked the worker's event loop the whole
 * time, so every other worker task stalled (2026-12-14). Here the vectors sit in one flat
 * Float32Array (about 2.5x faster) and the queries are split across worker threads, so the worker
 * keeps running its other tasks. With threads = 0 it runs in this thread, yielding between slices.
 */
const os = require('os');
const { Worker } = require('worker_threads');

/** Vectors (each of length dims) packed into one Float32Array that worker threads share without copying. */
function pack(vecs, dims) {
  const m = new Float32Array(new SharedArrayBuffer(Math.max(1, vecs.length * dims) * 4));
  vecs.forEach((v, i) => m.set(v, i * dims));
  return m;
}

// Must stay self-contained: worker threads run it from its source text.
function scan(q, from, to, m, k, dims, outAt, outSim) {
  const tail = dims - (dims % 4);
  for (let a = from; a < to; a++) {
    const qo = a * dims;
    let best = -1, at = -1;
    for (let j = 0, o = 0; j < k; j++, o += dims) {
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      for (let i = 0; i < tail; i += 4) {
        s0 += q[qo + i] * m[o + i]; s1 += q[qo + i + 1] * m[o + i + 1];
        s2 += q[qo + i + 2] * m[o + i + 2]; s3 += q[qo + i + 3] * m[o + i + 3];
      }
      for (let i = tail; i < dims; i++) s0 += q[qo + i] * m[o + i];
      const d = s0 + s1 + s2 + s3;
      if (d > best) { best = d; at = j; }
    }
    outAt[a] = at; outSim[a] = best;
  }
}

const WORKER_SRC = `const { parentPort, workerData: w } = require('worker_threads');
(${scan.toString()})(w.q, w.from, w.to, w.m, w.k, w.dims, w.at, w.sim);
parentPort.postMessage(1);`;

const defaultThreads = () => {
  const env = parseInt(process.env.VOCAB_THREADS || '', 10);
  return Number.isFinite(env) ? env : Math.max(0, Math.min(4, os.cpus().length - 1));
};

/**
 * For each of the n query vectors in `queries` (packed, n * dims), the closest of the k vectors in
 * `matrix` (packed, k * dims): { at: Int32Array (-1 when k = 0), sim: Float64Array }. Ties keep
 * the earlier vector, as a plain loop would.
 */
async function nearestMany(queries, matrix, { dims, count, rows, threads = defaultThreads() } = {}) {
  const n = count ?? queries.length / dims;
  const k = rows ?? matrix.length / dims;
  const at = new Int32Array(new SharedArrayBuffer(Math.max(1, n) * 4));
  const sim = new Float64Array(new SharedArrayBuffer(Math.max(1, n) * 8));
  if (!n) return { at, sim };
  const t = Math.min(threads, Math.ceil(n / 64));
  if (t < 1 || !k) {
    for (let a = 0; a < n; a += 4) {
      scan(queries, a, Math.min(n, a + 4), matrix, k, dims, at, sim);
      await new Promise(setImmediate);
    }
    return { at, sim };
  }
  const per = Math.ceil(n / t);
  await Promise.all(Array.from({ length: t }, (_, i) => new Promise((resolve, reject) => {
    const w = new Worker(WORKER_SRC, { eval: true,
      workerData: { q: queries, m: matrix, k, dims, from: i * per, to: Math.min(n, (i + 1) * per), at, sim } });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (code) => (code ? reject(new Error(`nearest worker exited with ${code}`)) : resolve()));
  })));
  return { at, sim };
}

module.exports = { pack, nearestMany };
