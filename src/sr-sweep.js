// sr-sweep.js — is the strategy wrong, or is the stop just too tight?
// usage: node src/sr-sweep.js [interval]      e.g. node src/sr-sweep.js 15m
//
// Two things get measured:
//
//   1. A sweep over stop width. If the edge is real but the stop sits inside
//      the noise, results should improve as the stop moves out and then fall
//      off again once risk gets too big to be paid for by the target.
//
//   2. MFE on losing trades: of the trades that got stopped, how many would
//      have reached their target within the hold limit if the stop had never
//      been there at all? That is the ceiling on what a wider stop can buy
//      you. If it is low, the stop is not the problem and no width fixes it.

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';
import { LevelBook, signalAt, atrSeries } from './levels.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const INTERVAL = process.argv[2] || cfg.interval;
const f = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '-');

function run(candles, atr, opts) {
  const book = new LevelBook(opts);
  const trades = [];
  let pos = null;

  for (let i = opts.pivotK * 2 + 2; i < candles.length; i++) {
    const a = atr[i];
    if (!(a > 0)) continue;
    book.update(candles, i, a);
    const bar = candles[i];

    if (pos) {
      const long = pos.dir === 'long';
      // track how far it went our way regardless of the stop
      const fav = long ? bar.h - pos.entry : pos.entry - bar.l;
      if (fav > pos.mfe) pos.mfe = fav;
      // and whether the target was reached at any point in the window
      if (long ? bar.h >= pos.target : bar.l <= pos.target) pos.targetEverHit = true;

      const hitStop = long ? bar.l <= pos.stop : bar.h >= pos.stop;
      const hitTgt = long ? bar.h >= pos.target : bar.l <= pos.target;
      let exit = null, result = null;
      if (hitStop) { exit = pos.stop; result = 'stop'; }
      else if (hitTgt) { exit = pos.target; result = 'target'; }
      else if (i - pos.i >= opts.maxBars) { exit = bar.c; result = 'timeout'; }

      if (result) {
        // keep walking forward (without the position) to see if the target
        // would have printed later inside the original hold window
        if (result === 'stop') {
          const end = Math.min(candles.length - 1, pos.i + opts.maxBars);
          for (let j = i + 1; j <= end; j++) {
            if (long ? candles[j].h >= pos.target : candles[j].l <= pos.target) { pos.targetEverHit = true; break; }
            if (long ? candles[j].l <= pos.stop - 10 * pos.risk : candles[j].h >= pos.stop + 10 * pos.risk) break;
          }
        }
        const gross = long ? exit - pos.entry : pos.entry - exit;
        const cost = ((pos.entry + exit) * (opts.costBps / 2)) / 10_000;
        trades.push({ ...pos, result, r: (gross - cost) / pos.risk, mfeR: pos.mfe / pos.risk });
        pos = null;
      }
      continue;
    }

    const sig = signalAt(candles, i, book, a, opts);
    if (!sig) continue;
    pos = {
      i, dir: sig.dir, entry: sig.entry, stop: sig.stop, target: sig.target,
      risk: Math.abs(sig.entry - sig.stop), rr: sig.rr, mfe: 0, targetEverHit: false,
    };
  }
  return trades;
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const rs = trades.map((t) => t.r);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const stopped = trades.filter((t) => t.result === 'stop');
  return {
    n, avgR: mean, totalR: mean * n,
    tStat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    winRate: (100 * trades.filter((t) => t.result === 'target').length) / n,
    avgRR: trades.reduce((a, t) => a + t.rr, 0) / n,
    stopped: stopped.length,
    rescued: stopped.length ? (100 * stopped.filter((t) => t.targetEverHit).length) / stopped.length : 0,
  };
}

async function main() {
  const startMs = Date.now() - cfg.lookbackDays * 86_400_000;
  console.log(`fetching SOLUSDT ${INTERVAL}...`);
  const candles = await getCandles(cfg.sr.symbol, INTERVAL, startMs);
  const atr = atrSeries(candles, cfg.sr.atrBars);
  console.log(`${candles.length} candles  |  costBps ${cfg.costBps}  |  rMultiple ${cfg.sr.rMultiple}\n`);

  for (const mode of ['fixedR', 'level']) {
    console.log(`=== target mode: ${mode} ===`);
    console.log('stopFrac    n   win%    avgR      t   avgRR   stopped-out that would');
    console.log('                                                have hit target later');
    for (const stopFrac of [0.15, 0.25, 0.4, 0.6, 1.0, 1.5]) {
      const opts = { ...cfg.sr, costBps: cfg.costBps, targetMode: mode, stopFrac };
      const s = stats(run(candles, atr, opts));
      if (!s.n) { console.log(`${String(stopFrac).padStart(8)}    no trades`); continue; }
      console.log(
        `${String(stopFrac).padStart(8)} ${String(s.n).padStart(4)}  ${f(s.winRate, 1).padStart(5)}  ` +
        `${f(s.avgR).padStart(6)}  ${f(s.tStat, 2).padStart(5)}  ${f(s.avgRR, 2).padStart(5)}   ` +
        `${f(s.rescued, 1).padStart(5)}%  (of ${s.stopped})`,
      );
    }
    console.log('');
  }
  console.log('read the last column first. it is the ceiling on what a wider stop can');
  console.log('possibly buy you — if only a small share of stopped trades would have');
  console.log('gone on to reach target anyway, the stop width is not what is wrong.');
}

main().catch((e) => { console.error(e); process.exit(1); });