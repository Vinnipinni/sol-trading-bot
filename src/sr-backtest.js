// sr-backtest.js — walk the whole history bar by bar, building the level book
// as it goes, and take every trade the rules produce.
// usage: node src/sr-backtest.js
//
// The book is built forward only. At bar i it contains exactly the levels that
// were confirmed at or before bar i — never a level that needed future bars.

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';
import { LevelBook, signalAt, atrSeries } from './levels.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const SR = cfg.sr;
const SYMBOL = SR.symbol;
const f = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '-');

function stats(trades) {
  const n = trades.length;
  if (!n) return { n: 0, avgR: 0, tStat: 0, winRate: 0, totalR: 0, avgRR: 0, avgBars: 0 };
  const rs = trades.map((t) => t.r);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    n, avgR: mean, totalR: mean * n,
    tStat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    winRate: (100 * trades.filter((t) => t.result === 'target').length) / n,
    avgRR: trades.reduce((a, t) => a + t.rr, 0) / n,
    avgBars: trades.reduce((a, t) => a + t.bars, 0) / n,
  };
}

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
      const hitStop = long ? bar.l <= pos.stop : bar.h >= pos.stop;
      const hitTgt = long ? bar.h >= pos.target : bar.l <= pos.target;
      let exit = null, result = null;
      if (hitStop) { exit = pos.stop; result = 'stop'; }          // conservative on both
      else if (hitTgt) { exit = pos.target; result = 'target'; }
      else if (i - pos.i >= opts.maxBars) { exit = bar.c; result = 'timeout'; }
      if (result) {
        const gross = long ? exit - pos.entry : pos.entry - exit;
        const cost = ((pos.entry + exit) * (opts.costBps / 2)) / 10_000;
        trades.push({
          ...pos, exit, result, bars: i - pos.i,
          r: (gross - cost) / pos.risk,
          t: candles[pos.i].t,
        });
        pos = null;
      }
      continue;
    }

    const sig = signalAt(candles, i, book, a, opts);
    if (!sig) continue;
    pos = {
      i, dir: sig.dir, entry: sig.entry, stop: sig.stop, target: sig.target,
      risk: Math.abs(sig.entry - sig.stop), rr: sig.rr, sup: sig.sup, res: sig.res,
    };
  }
  return { trades, book };
}

async function main() {
  const startMs = Date.now() - cfg.lookbackDays * 86_400_000;
  console.log(`fetching ${SYMBOL} ${cfg.interval}...`);
  const candles = await getCandles(SYMBOL, cfg.interval, startMs);
  const atr = atrSeries(candles, SR.atrBars);
  const splitIdx = Math.floor(candles.length * (cfg.minerTrainFrac || 0.7));
  const splitT = candles[splitIdx].t;
  console.log(`${candles.length} candles  |  costBps ${cfg.costBps}  |  holdout starts ${new Date(splitT).toISOString().slice(0, 10)}\n`);

  for (const mode of ['closer', 'fixedR', 'level']) {
    const opts = { ...SR, costBps: cfg.costBps, targetMode: mode };
    const { trades, book } = run(candles, atr, opts);
    const all = stats(trades);
    const tr = stats(trades.filter((t) => t.t < splitT));
    const ho = stats(trades.filter((t) => t.t >= splitT));
    const longs = stats(trades.filter((t) => t.dir === 'long'));
    const shorts = stats(trades.filter((t) => t.dir === 'short'));

    const tag = mode === 'fixedR' ? `fixedR (${SR.rMultiple ?? 1}R)` : mode;
    console.log(`=== target mode: ${tag} ===`);
    console.log(
      `ALL      n=${all.n}  win ${f(all.winRate, 1)}%  avgR ${f(all.avgR)}  totalR ${f(all.totalR, 1)}  ` +
      `t ${f(all.tStat, 2)}  avgRR ${f(all.avgRR, 2)}  avg hold ${f(all.avgBars, 0)} bars`,
    );
    console.log(`TRAIN    n=${tr.n}  win ${f(tr.winRate, 1)}%  avgR ${f(tr.avgR)}  t ${f(tr.tStat, 2)}`);
    console.log(`HOLDOUT  n=${ho.n}  win ${f(ho.winRate, 1)}%  avgR ${f(ho.avgR)}  t ${f(ho.tStat, 2)}`);
    console.log(
      `long n=${longs.n} avgR ${f(longs.avgR)}  |  short n=${shorts.n} avgR ${f(shorts.avgR)}  |  ` +
      `levels alive at end: ${book.active().length}`,
    );
    const timeouts = trades.filter((t) => t.result === 'timeout').length;
    console.log(`timeouts ${f((100 * timeouts) / (trades.length || 1), 1)}%\n`);

    if (mode === 'closer') {
      fs.mkdirSync('reports', { recursive: true });
      fs.writeFileSync('reports/sr-trades.json', JSON.stringify(trades.slice(-200), null, 2));
    }
  }
  console.log('wrote reports/sr-trades.json (last 200 trades, closer mode)');
}

main().catch((e) => { console.error(e); process.exit(1); });