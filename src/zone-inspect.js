// zone-inspect.js — does the code draw what you draw?
// usage: node src/zone-inspect.js [interval] [nSignals]
//
// Prints the zones that are live right now, and the most recent signals with
// timestamps, so you can put this next to TradingView and check bar by bar.
// This answers "is the spec implemented correctly", which is a separate
// question from "does the spec make money".

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';
import { ZoneBook, zoneSignal, unitsAt } from './zones.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const INTERVAL = process.argv[2] || '15m';
const N_SIG = +(process.argv[3] || 15);
const Z = { ...cfg.zone };

const px = (x) => (Number.isFinite(x) ? x.toFixed(4) : '-');
const clock = (t) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm', dateStyle: 'short', timeStyle: 'short',
}).format(new Date(t));

async function main() {
  const startMs = Date.now() - cfg.lookbackDays * 86_400_000;
  console.log(`fetching ${cfg.sr.symbol} ${INTERVAL}...`);
  const candles = await getCandles(cfg.sr.symbol, INTERVAL, startMs);
  const last = candles[candles.length - 1];

  const book = new ZoneBook(Z);
  const signals = [];
  let pos = null;
  let lastTradeBar = -1e9;

  for (let i = 2; i < candles.length; i++) {
    book.update(candles, i);
    const bar = candles[i];

    if (pos) {
      const long = pos.dir === 'long';
      const hitStop = long ? bar.l <= pos.stop : bar.h >= pos.stop;
      const hitTgt = long ? bar.h >= pos.target : bar.l <= pos.target;
      let exit = null, result = null;
      if (hitStop) { exit = pos.stop; result = 'STOP'; }
      else if (hitTgt) { exit = pos.target; result = 'TARGET'; }
      else if (i - pos.i >= Z.maxBars) { exit = bar.c; result = 'timeout'; }
      if (result) {
        const gross = long ? exit - pos.entry : pos.entry - exit;
        const cost = ((pos.entry + exit) * (cfg.costBps / 2)) / 10_000;
        signals.push({ ...pos, result, exitTime: bar.t, bars: i - pos.i, r: (gross - cost) / pos.risk });
        lastTradeBar = i;
        pos = null;
      }
      continue;
    }
    const sig = zoneSignal(candles, i, book, Z, lastTradeBar);
    if (!sig) continue;
    const longSig = sig.dir === 'long';
    if (longSig ? bar.l <= sig.stop : bar.h >= sig.stop) {
      const gross = longSig ? sig.stop - sig.entry : sig.entry - sig.stop;
      const cost = ((sig.entry + sig.stop) * (cfg.costBps / 2)) / 10_000;
      signals.push({ i, t: bar.t, ...sig, result: 'STOP', exitTime: bar.t, bars: 0, r: (gross - cost) / sig.risk });
      lastTradeBar = i;
      continue;
    }
    pos = { i, t: bar.t, ...sig };
  }

  const { tol, pad } = unitsAt(last.c, Z);
  console.log(`\nlast candle ${clock(last.t)}  close ${px(last.c)}`);
  console.log(
    `units at this price (${Z.unitMode}): cluster tolerance ${px(tol)}, band padding ${px(pad)}\n`,
  );

  console.log('ZONES LIVE RIGHT NOW — compare these to the boxes on your chart:');
  const zones = [...book.zones].sort((a, b) => b.hi - a.hi);
  if (!zones.length) console.log('  none');
  for (const z of zones) {
    const where = z.hi < last.c ? 'below price' : z.lo > last.c ? 'above price' : 'PRICE IS INSIDE';
    console.log(
      `  ${z.side.padEnd(10)} ${px(z.lo)} .. ${px(z.hi)}   ` +
      `${String(z.wicks.length).padStart(2)} wicks  ` +
      `formed ${clock(candles[z.created].t)}  ${where}`,
    );
  }

  const sup = book.below(last.c);
  const res = book.above(last.c);
  console.log('\nwhat the bot would use for the next trade:');
  console.log(`  support   ${sup ? `${px(sup.lo)} .. ${px(sup.hi)}` : 'none'}`);
  console.log(`  resistance ${res ? `${px(res.lo)} .. ${px(res.hi)}` : 'none'}`);
  if (sup && res) {
    const longRisk = sup.hi - (sup.lo - Z.stopPads * pad);
    const longRR = (res.lo - sup.hi) / longRisk;
    const shortRisk = (res.hi + Z.stopPads * pad) - res.lo;
    const shortRR = (res.lo - sup.hi) / shortRisk;
    console.log(`  long  entry ${px(sup.hi)} stop ${px(sup.lo - Z.stopPads * pad)} target ${px(res.lo)}  rr ${longRR.toFixed(2)}` +
      (longRR < Z.minRR ? `  REJECTED (below minRR ${Z.minRR})` : ''));
    console.log(`  short entry ${px(res.lo)} stop ${px(res.hi + Z.stopPads * pad)} target ${px(sup.hi)}  rr ${shortRR.toFixed(2)}` +
      (shortRR < Z.minRR ? `  REJECTED (below minRR ${Z.minRR})` : ''));
  }
  if (pos) {
    console.log(`\n  OPEN right now: ${pos.dir} from ${px(pos.entry)} since ${clock(pos.t)}, ` +
      `stop ${px(pos.stop)} target ${px(pos.target)}`);
  }

  console.log(`\nLAST ${N_SIG} SIGNALS (times are Stockholm):`);
  for (const s of signals.slice(-N_SIG)) {
    console.log(
      `  ${clock(s.t)}  ${s.dir.toUpperCase().padEnd(5)} entry ${px(s.entry)}  stop ${px(s.stop)}  ` +
      `target ${px(s.target)}  rr ${s.rr.toFixed(2).padStart(5)}  zone ${px(s.zoneLo)}..${px(s.zoneHi)}  ` +
      `-> ${s.result.padEnd(7)} ${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R after ${s.bars} bars`,
    );
  }

  const wins = signals.filter((s) => s.result === 'TARGET').length;
  console.log(`\n${signals.length} signals total, ${wins} hit target (${((100 * wins) / signals.length).toFixed(1)}%)`);
  fs.mkdirSync('reports', { recursive: true });
  fs.writeFileSync('reports/zone-signals.json', JSON.stringify(signals.slice(-300), null, 2));
  console.log('wrote reports/zone-signals.json (last 300)');
}

main().catch((e) => { console.error(e); process.exit(1); });