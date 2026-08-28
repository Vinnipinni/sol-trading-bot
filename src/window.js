// window.js — what did the bot do between two timestamps, and at every point
// where price met an edge, why did it or did it not trade?
//
// usage: node src/window.js "2026-08-13 18:30" "2026-08-18 06:30"
//        (times are Stockholm; add a third argument for the interval)
//
// Made for putting side by side with a marked-up chart: the circles you drew
// versus the bot's list, on the same bars.

import fs from 'node:fs';
import path from 'node:path';
import { getCandles } from './data.js';
import { runBacktest } from './engine.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const INTERVAL = process.argv[4] || '15m';
const px = (x) => (Number.isFinite(x) ? x.toFixed(4) : '-');
const clock = (t) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit',
}).format(new Date(t));

// "2026-08-13 18:30" as Stockholm time
function parseLocal(s) {
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) throw new Error(`could not read the time "${s}" — use "YYYY-MM-DD HH:MM"`);
  const [, Y, Mo, D, H, Mi] = m.map(Number);
  const guess = Date.UTC(Y, Mo - 1, D, H, Mi);
  // find the offset Stockholm had at that moment and undo it
  const tz = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Stockholm', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(guess));
  const g = Object.fromEntries(tz.map((p) => [p.type, p.value]));
  const asShown = Date.UTC(+g.year, +g.month - 1, +g.day, +g.hour, +g.minute);
  return guess - (asShown - guess);
}

async function main() {
  const fromT = parseLocal(process.argv[2]);
  const toT = parseLocal(process.argv[3]);
  console.log(`fetching ${cfg.sr.symbol} ${INTERVAL}...`);
  const candles = await getCandles(cfg.sr.symbol, INTERVAL, Date.now() - cfg.lookbackDays * 86_400_000);
  const opts = { ...cfg.zone, costBps: cfg.costBps };
  const { trades, ranges, barReasons } = runBacktest(candles, opts);

  const inWin = (t) => t >= fromT && t <= toT;
  const idxFrom = candles.findIndex((c) => c.t >= fromT);
  const idxTo = candles.findIndex((c) => c.t > toT);
  const hi = idxTo < 0 ? candles.length - 1 : idxTo - 1;

  console.log(`\nwindow ${clock(fromT)} .. ${clock(toT)}  (${hi - idxFrom + 1} bars)\n`);

  // what does the book actually hold, and why did no pair lock?
  const { ZoneBook } = await import('./zones.js');
  const book = new ZoneBook(opts);
  const snaps = [];
  for (let i = 0; i <= hi; i++) {
    book.update(candles, i);
    if (i >= idxFrom && (i - idxFrom) % 48 === 0) {
      snaps.push({ t: candles[i].t, chans: book.channels.map((ch) => ({ ...ch })) });
    }
  }
  console.log('LEVELS THE BOOK HELD (sampled every 12 hours)');
  for (const sn of snaps) {
    const list = sn.chans
      .sort((a, b) => b.hi - a.hi)
      .map((ch) => `${ch.side === 'support' ? 'S' : 'R'} ${px(ch.lo)}..${px(ch.hi)}(${ch.swings.length + 1})`)
      .join('  ');
    console.log(`  ${clock(sn.t)}  ${list || '(none)'}`);
  }
  console.log('');

  console.log('RANGES LOCKED IN THIS WINDOW');
  const rs = ranges.filter((r) => r.iEnd >= idxFrom && r.iStart <= hi);
  if (!rs.length) console.log('  none — the bot never committed to a pair here');
  for (const r of rs) {
    console.log(
      `  ${clock(candles[r.iStart].t)} -> ${clock(candles[r.iEnd].t)}  ` +
      `lower ${px(r.loLo)}..${px(r.loHi)}  upper ${px(r.hiLo)}..${px(r.hiHi)}  ` +
      `seq ${r.seq}  (${r.why})`,
    );
  }

  const ts = trades.filter((t) => inWin(t.tEntry));
  console.log(`\nTRADES THE BOT TOOK (${ts.length})`);
  for (const t of ts) {
    console.log(
      `  ${clock(t.tEntry)}  ${t.dir.toUpperCase().padEnd(5)} entry ${px(t.entry)}  ` +
      `stop ${px(t.stop)}  target ${px(t.target)}  -> ${t.result.padEnd(9)} ` +
      `${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`,
    );
  }

  // every bar that met an edge of a live range, and what came of it
  console.log('\nEVERY TIME PRICE MET AN EDGE');
  console.log('  compare this against the circles you drew\n');
  let shown = 0;
  for (let i = idxFrom; i <= hi; i++) {
    const r = rs.find((x) => i >= x.iStart && i <= x.iEnd);
    if (!r) continue;
    const b = candles[i];
    const atLo = b.l <= r.loHi && b.h >= r.loLo;
    const atHi = b.h >= r.hiLo && b.l <= r.hiHi;
    if (!atLo && !atHi) continue;
    const taken = ts.find((t) => t.tEntry === b.t);
    const why = taken ? `TRADED ${taken.dir}` : (barReasons[i] || 'no rejection close');
    console.log(
      `  ${clock(b.t)}  at ${atLo ? 'LOWER' : 'UPPER'} edge  ` +
      `low ${px(b.l)} close ${px(b.c)} high ${px(b.h)}   ${why}`,
    );
    shown++;
  }
  if (!shown) console.log('  price never reached an edge of a locked range in this window');
  console.log('\nlines that are not "TRADED" are the ones to argue with.');
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });