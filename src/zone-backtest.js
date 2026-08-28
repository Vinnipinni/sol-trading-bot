// zone-backtest.js — CLI version of exactly what the web UI shows.
// usage: node src/zone-backtest.js [interval]

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';
import { runBacktest, summarise } from './engine.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const INTERVAL = process.argv[2] || '15m';
const f = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '-');

async function main() {
  console.log(`fetching ${cfg.sr.symbol} ${INTERVAL}...`);
  const candles = await getCandles(cfg.sr.symbol, INTERVAL, Date.now() - cfg.lookbackDays * 86_400_000);
  const splitT = candles[Math.floor(candles.length * 0.7)].t;
  console.log(`${candles.length} candles | costBps ${cfg.costBps} | holdout from ${new Date(splitT).toISOString().slice(0, 10)}\n`);

  for (const unitMode of ['abs', 'pct']) {
    console.log(`=== ${unitMode} ===`);
    console.log('stopPads    n   win%  breakeven  payoff    avgR  grossR      t   liveZones   holdout');
    for (const stopPads of [0.5, 1, 2, 3, 5]) {
      const opts = { ...cfg.zone, costBps: cfg.costBps, unitMode, stopPads };
      const { trades, liveZones } = runBacktest(candles, opts);
      const s = summarise(trades);
      if (!s.n) { console.log(`${String(stopPads).padStart(8)}   no trades`); continue; }
      const ho = summarise(trades.filter((t) => t.tEntry >= splitT));
      console.log(
        `${String(stopPads).padStart(8)} ${String(s.n).padStart(4)}  ${f(s.winRate, 1).padStart(5)}  ` +
        `${f(s.breakeven, 1).padStart(9)}  ${f(s.payoff, 2).padStart(6)}  ${f(s.avgR).padStart(6)}  ` +
        `${f(s.grossR).padStart(6)}  ${f(s.tStat, 2).padStart(5)}  ${String(liveZones).padStart(9)}   ` +
        `${f(ho.avgR)} (n=${ho.n || 0})`,
      );
    }
    console.log('');
  }
}
main().catch((e) => { console.error(e); process.exit(1); });