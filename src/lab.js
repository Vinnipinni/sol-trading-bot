// lab.js — throw millions of random trades at SOL and ask what the winners
// had in common.
//
// usage: node src/lab.js [nTrades] [interval]
//        node src/lab.js 1000000 15m
//
// Every trade gets a random direction, stop distance, target distance and hold
// limit, opened at a random bar. At the moment of entry we record what the
// market looked like — time of day, volatility, where price sat in its recent
// range, how far from its moving averages, and so on — and afterwards we ask
// which of those conditions the profitable trades shared.
//
// Two controls are built in, because they have to be:
//
//   HOLDOUT   every finding is measured again on the last 30% of history,
//             which takes no part in the search.
//   SHUFFLE   the same search is run with the outcomes randomly reassigned to
//             trades. Any structure it finds is by definition fake, and its
//             strongest "signal" is the bar a real one has to clear.
//
// With a million trades and thirty features, some bucket will always look
// extraordinary. The controls are how you tell which ones mean anything.

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const N_TRADES = +(process.argv[2] || 300000);
const INTERVAL = process.argv[3] || '15m';
const TRAIN_FRAC = 0.7;
const SEED = 20260824;

const mulberry32 = (a) => () => {
  a |= 0; a = (a + 0x6D2B79F5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// --- indicators, all causal -------------------------------------------
function sma(src, n) {
  const out = new Float64Array(src.length); let s = 0;
  for (let i = 0; i < src.length; i++) {
    s += src[i]; if (i >= n) s -= src[i - n];
    out[i] = s / Math.min(i + 1, n);
  }
  return out;
}
function ema(src, n) {
  const out = new Float64Array(src.length); const k = 2 / (n + 1); let e = src[0];
  for (let i = 0; i < src.length; i++) { e = src[i] * k + e * (1 - k); out[i] = e; }
  return out;
}
function rollMax(src, n) {
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) {
    let m = -Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) if (src[j] > m) m = src[j];
    out[i] = m;
  }
  return out;
}
function rollMin(src, n) {
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) {
    let m = Infinity;
    for (let j = Math.max(0, i - n + 1); j <= i; j++) if (src[j] < m) m = src[j];
    out[i] = m;
  }
  return out;
}

export function buildFeatures(candles) {
  const n = candles.length;
  const o = Float64Array.from(candles, (c) => c.o);
  const h = Float64Array.from(candles, (c) => c.h);
  const l = Float64Array.from(candles, (c) => c.l);
  const c = Float64Array.from(candles, (x) => x.c);
  const v = Float64Array.from(candles, (x) => x.v);

  const tr = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }
  const atr14 = sma(tr, 14), atr96 = sma(tr, 96);
  const ema24 = ema(c, 24), ema96 = ema(c, 96), ema288 = ema(c, 288);
  const hi96 = rollMax(h, 96), lo96 = rollMin(l, 96);
  const hi288 = rollMax(h, 288), lo288 = rollMin(l, 288);
  const volMa = sma(v, 96);

  // RSI(14)
  const rsi = new Float64Array(n);
  let ag = 0, al = 0;
  for (let i = 1; i < n; i++) {
    const d = c[i] - c[i - 1];
    const g = d > 0 ? d : 0, ls = d < 0 ? -d : 0;
    if (i <= 14) { ag += g / 14; al += ls / 14; }
    else { ag = (ag * 13 + g) / 14; al = (al * 13 + ls) / 14; }
    rsi[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }

  // consecutive same-direction closes, signed
  const streak = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const up = c[i] > c[i - 1];
    streak[i] = up ? Math.max(1, streak[i - 1] + 1) * (streak[i - 1] >= 0 ? 1 : 0) || 1
      : Math.min(-1, streak[i - 1] - 1) * (streak[i - 1] <= 0 ? 1 : 0) || -1;
  }

  const f = {};
  const mk = (name) => (f[name] = new Float64Array(n));
  const hourF = mk('hour'), dowF = mk('weekday'), atrPctF = mk('atr % of price');
  const atrRatioF = mk('atr14 / atr96'), ret12F = mk('return, last 12 bars');
  const ret96F = mk('return, last 96 bars'), dEma96F = mk('distance from ema96');
  const dEma288F = mk('distance from ema288'), pos96F = mk('position in 96-bar range');
  const pos288F = mk('position in 288-bar range'), volF = mk('volume vs its average');
  const bodyF = mk('candle body as share of range'), streakF = mk('close streak');
  const rsiF = mk('rsi 14'), slopeF = mk('ema24 slope, 48 bars');
  const wickF = mk('upper wick minus lower wick');

  for (let i = 0; i < n; i++) {
    const d = new Date(candles[i].t);
    hourF[i] = d.getUTCHours();
    dowF[i] = d.getUTCDay();
    atrPctF[i] = c[i] > 0 ? (atr14[i] / c[i]) * 100 : 0;
    atrRatioF[i] = atr96[i] > 0 ? atr14[i] / atr96[i] : 1;
    ret12F[i] = i >= 12 ? (c[i] / c[i - 12] - 1) * 100 : 0;
    ret96F[i] = i >= 96 ? (c[i] / c[i - 96] - 1) * 100 : 0;
    dEma96F[i] = ema96[i] > 0 ? (c[i] / ema96[i] - 1) * 100 : 0;
    dEma288F[i] = ema288[i] > 0 ? (c[i] / ema288[i] - 1) * 100 : 0;
    pos96F[i] = hi96[i] > lo96[i] ? (c[i] - lo96[i]) / (hi96[i] - lo96[i]) : 0.5;
    pos288F[i] = hi288[i] > lo288[i] ? (c[i] - lo288[i]) / (hi288[i] - lo288[i]) : 0.5;
    volF[i] = volMa[i] > 0 ? v[i] / volMa[i] : 1;
    const rng = h[i] - l[i];
    bodyF[i] = rng > 0 ? Math.abs(c[i] - o[i]) / rng : 0;
    wickF[i] = rng > 0 ? ((h[i] - Math.max(o[i], c[i])) - (Math.min(o[i], c[i]) - l[i])) / rng : 0;
    streakF[i] = Math.max(-8, Math.min(8, streak[i]));
    rsiF[i] = rsi[i];
    slopeF[i] = i >= 48 && ema24[i - 48] > 0 ? (ema24[i] / ema24[i - 48] - 1) * 100 : 0;
  }
  return { f, atr14, h, l, c };
}

// --- the random trades --------------------------------------------------
export function simulate(candles, F, nTrades, seed) {
  const rng = mulberry32(seed);
  const n = candles.length;
  const warm = 300;
  const stopChoices = [0.5, 1, 1.5, 2, 3, 4];
  const rrChoices = [0.5, 0.75, 1, 1.5, 2, 3];
  const holdChoices = [8, 16, 32, 64, 128, 256];

  const out = {
    i: new Int32Array(nTrades), r: new Float32Array(nTrades),
    dir: new Int8Array(nTrades), stopAtr: new Float32Array(nTrades),
    rr: new Float32Array(nTrades), hold: new Int32Array(nTrades),
    bars: new Int32Array(nTrades), hit: new Int8Array(nTrades),
  };
  const cost = cfg.costBps / 10_000;

  let k = 0;
  while (k < nTrades) {
    const i = warm + Math.floor(rng() * (n - warm - 2));
    const atr = F.atr14[i];
    if (!(atr > 0)) continue;
    const long = rng() < 0.5;
    const sAtr = stopChoices[Math.floor(rng() * stopChoices.length)];
    const rr = rrChoices[Math.floor(rng() * rrChoices.length)];
    const hold = holdChoices[Math.floor(rng() * holdChoices.length)];

    const entry = F.c[i];
    const risk = sAtr * atr;
    if (!(risk > 0)) continue;
    const stop = long ? entry - risk : entry + risk;
    const target = long ? entry + rr * risk : entry - rr * risk;

    let exit = null, hitCode = 0, j = i + 1;
    const end = Math.min(n - 1, i + hold);
    for (; j <= end; j++) {
      const hitStop = long ? F.l[j] <= stop : F.h[j] >= stop;
      const hitTgt = long ? F.h[j] >= target : F.l[j] <= target;
      if (hitStop) { exit = stop; hitCode = -1; break; }   // conservative on both
      if (hitTgt) { exit = target; hitCode = 1; break; }
    }
    if (exit === null) { exit = F.c[end]; j = end; hitCode = 0; }

    const gross = long ? exit - entry : entry - exit;
    out.i[k] = i;
    out.r[k] = (gross - entry * cost) / risk;
    out.dir[k] = long ? 1 : -1;
    out.stopAtr[k] = sAtr;
    out.rr[k] = rr;
    out.hold[k] = hold;
    out.bars[k] = j - i;
    out.hit[k] = hitCode;
    k++;
  }
  return out;
}

// --- attribution --------------------------------------------------------
function stats(values) {
  const n = values.length;
  if (!n) return { n: 0, mean: 0, t: 0 };
  let s = 0; for (const v of values) s += v;
  const mean = s / n;
  let q = 0; for (const v of values) q += (v - mean) ** 2;
  const sd = n > 1 ? Math.sqrt(q / (n - 1)) : 0;
  return { n, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0 };
}

/** Split one feature into buckets and measure the outcome inside each. */
export function bucketise(name, valueAt, trades, splitIdx, nBuckets = 10) {
  const vals = [];
  for (let k = 0; k < trades.i.length; k++) vals.push(valueAt(k));
  const sorted = [...vals].sort((a, b) => a - b);
  const uniq = [...new Set(sorted)];

  // few distinct values (hour, weekday, direction) get one bucket each
  const edges = [];
  if (uniq.length <= 24) {
    for (const u of uniq) edges.push([u, u]);
  } else {
    for (let b = 0; b < nBuckets; b++) {
      const lo = sorted[Math.floor((b / nBuckets) * (sorted.length - 1))];
      const hi = sorted[Math.floor((((b + 1) / nBuckets)) * (sorted.length - 1))];
      edges.push([lo, hi]);
    }
  }

  const buckets = edges.map(([lo, hi]) => ({ lo, hi, train: [], hold: [] }));
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k];
    let b = buckets.findIndex((x) => v >= x.lo && v <= x.hi);
    if (b < 0) b = v < buckets[0].lo ? 0 : buckets.length - 1;
    (trades.i[k] < splitIdx ? buckets[b].train : buckets[b].hold).push(trades.r[k]);
  }
  return {
    name,
    buckets: buckets.map((b) => ({
      lo: b.lo, hi: b.hi,
      train: stats(b.train),
      hold: stats(b.hold),
    })),
  };
}

async function main() {
  const t0 = Date.now();
  console.log(`fetching ${cfg.sr.symbol} ${INTERVAL}...`);
  const candles = await getCandles(cfg.sr.symbol, INTERVAL, Date.now() - cfg.lookbackDays * 86_400_000);
  console.log(`${candles.length} candles`);

  console.log('building features...');
  const F = buildFeatures(candles);

  console.log(`simulating ${N_TRADES.toLocaleString('sv-SE')} random trades...`);
  const trades = simulate(candles, F, N_TRADES, SEED);
  const splitIdx = Math.floor(candles.length * TRAIN_FRAC);

  const overall = stats(Array.from(trades.r));
  console.log(`  mean ${overall.mean.toFixed(4)}R over ${overall.n.toLocaleString('sv-SE')} trades`);

  // every recorded condition, plus the parameters of the trade itself
  const specs = [
    ...Object.keys(F.f).map((name) => [name, (k) => F.f[name][trades.i[k]]]),
    ['direction (1 long, -1 short)', (k) => trades.dir[k]],
    ['stop size in ATR', (k) => trades.stopAtr[k]],
    ['target as multiple of stop', (k) => trades.rr[k]],
    ['hold limit in bars', (k) => trades.hold[k]],
  ];

  console.log(`attributing across ${specs.length} features...`);
  const results = specs.map(([name, fn]) => bucketise(name, fn, trades, splitIdx));

  // the control: same trades, outcomes randomly reassigned
  console.log('running the shuffle control...');
  const rng = mulberry32(SEED + 999);
  const shuffled = { ...trades, r: Float32Array.from(trades.r) };
  for (let k = shuffled.r.length - 1; k > 0; k--) {
    const j = Math.floor(rng() * (k + 1));
    const tmp = shuffled.r[k]; shuffled.r[k] = shuffled.r[j]; shuffled.r[j] = tmp;
  }
  const control = specs.map(([name, fn]) => bucketise(name, fn, shuffled, splitIdx));
  const maxControlT = Math.max(...control.flatMap((r) => r.buckets.map((b) => Math.abs(b.train.t))));

  const payload = {
    symbol: cfg.sr.symbol, interval: INTERVAL,
    candles: candles.length, trades: N_TRADES,
    costBps: cfg.costBps,
    splitTime: candles[splitIdx].t,
    overall,
    maxControlT,
    results,
    generated: Date.now(),
    seconds: (Date.now() - t0) / 1000,
  };

  fs.mkdirSync('reports', { recursive: true });
  fs.writeFileSync('reports/lab.json', JSON.stringify(payload));
  const html = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'lab-ui.html'), 'utf8');
  fs.writeFileSync('reports/lab.html', html.replace('/*__DATA__*/null', JSON.stringify(payload)));
  console.log(`\ndone in ${payload.seconds.toFixed(1)}s`);
  console.log('  reports/lab.html   open this in a browser');
  console.log('  reports/lab.json   the same numbers, for sending on');
  console.log(`\nstrongest t-stat the shuffle control produced: ${maxControlT.toFixed(2)}`);
  console.log('anything below that is noise, however good it looks.');
}

if (process.argv[1] && process.argv[1].endsWith('lab.js')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}