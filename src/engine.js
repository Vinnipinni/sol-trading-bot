// engine.js — one backtest, used by both the CLI and the web UI so what you
// see on the chart is literally what was measured.
//
// Also records every zone's lifetime (when it appeared, its final edges, when
// it was broken or expired) so the chart can draw the boxes exactly as the
// book saw them at the time.

import { ZoneBook, zoneSignal, rangingSeries } from './zones.js';

export function runBacktest(candles, opts) {
  const book = new ZoneBook(opts);
  const trades = [];
  const zoneRecs = new Map();   // zone object -> record
  const zoneOut = [];
  let pos = null;
  let pending = null;          // a resting limit waiting to be reached
  let lastTradeBar = -1e9;
  let lastTradeDir = null;
  const rejects = {};
  const ranging = rangingSeries(candles, opts);
  const barWhy = new Array(candles.length).fill(null);

  const closeTrade = (p, exit, result, iExit) => {
    const long = p.dir === 'long';
    const gross = long ? exit - p.entry : p.entry - exit;
    const cost = ((p.entry + exit) * (opts.costBps / 2)) / 10_000;
    trades.push({
      ...p, exit, result, iExit,
      tEntry: candles[p.i].t, tExit: candles[iExit].t,
      bars: iExit - p.i,
      r: (gross - cost) / p.risk,
      grossR: gross / p.risk,
    });
    lastTradeBar = iExit;
    lastTradeDir = p.dir;
  };

  for (let i = 2; i < candles.length; i++) {
    book.update(candles, i);

    // --- track zone lifetimes for the chart ---
    // Channels are rebuilt as new objects on every recompute, so keying the
    // records by object identity produced a fresh box per recompute — tens of
    // thousands of near-identical rectangles in the payload. Key by price
    // instead so a channel that persists stays one box.
    const keyOf = (z) => `${z.lo.toFixed(4)}|${z.hi.toFixed(4)}`;
    const seen = new Set(book.channels.map(keyOf));
    for (const { z, side, active, reason } of book.survey(candles[i].c)) {
      const key = keyOf(z);
      let rec = zoneRecs.get(key);
      if (!rec) {
        rec = { iStart: i, iEnd: null, side, lo: z.lo, hi: z.hi,
                wicks: z.pivots, strength: z.strength, active, reason };
        zoneRecs.set(key, rec);
        zoneOut.push(rec);
      }
      rec.lo = z.lo; rec.hi = z.hi; rec.wicks = z.pivots; rec.strength = z.strength;
      // a band counts as tradeable if it ever cleared the bar
      rec.active = rec.active || active;
      rec.reason = active ? '' : rec.reason;
    }
    for (const [k, rec] of zoneRecs) {
      if (!seen.has(k) && rec.iEnd === null) rec.iEnd = i;
    }

    const bar = candles[i];

    if (pos) {
      const long = pos.dir === 'long';
      if (long ? bar.h >= pos.target : bar.l <= pos.target) pos.targetEver = true;
      // The stop in force during this bar is the one set at the end of the
      // previous bar — moving it to breakeven and then testing it against the
      // same bar's low would be reading the future.
      const hitStop = long ? bar.l <= pos.stop : bar.h >= pos.stop;
      const hitTgt = long ? bar.h >= pos.target : bar.l <= pos.target;
      if (hitStop) { closeTrade(pos, pos.stop, pos.beMoved ? 'breakeven' : 'stop', i); pos = null; }
      else if (hitTgt) { closeTrade(pos, pos.target, 'target', i); pos = null; }
      else if (i - pos.i >= opts.maxBars) { closeTrade(pos, bar.c, 'timeout', i); pos = null; }
      else if (opts.breakevenAtFrac > 0 && !pos.beMoved) {
        const half = pos.entry + (pos.target - pos.entry) * opts.breakevenAtFrac;
        const reached = long ? bar.h >= half : bar.l <= half;
        if (reached) { pos.stop = pos.entry; pos.beMoved = true; }
      }
      continue;
    }

    // --- a resting limit from an earlier bar ---
    if (pending) {
      const long = pending.dir === 'long';
      const reached = long ? bar.l <= pending.entry : bar.h >= pending.entry;
      const invalid = long ? bar.c < pending.stop : bar.c > pending.stop;
      if (reached) {
        const p = { ...pending, i, targetEver: false };
        pending = null;
        // the fill bar counts too: a bar that fills the limit and keeps going
        // takes the stop out on that same bar
        if (long ? bar.l <= p.stop : bar.h >= p.stop) { closeTrade(p, p.stop, 'stop', i); continue; }
        if (long ? bar.h >= p.target : bar.l <= p.target) {
          p.targetEver = true;
          closeTrade(p, p.target, 'target', i);
          continue;
        }
        pos = p;
        continue;
      }
      if (invalid || i >= pending.expires) pending = null;
      else continue;                                   // keep waiting
    }

    if (!ranging[i]) {
      rejects['not a consolidation (regime filter)'] = (rejects['not a consolidation (regime filter)'] || 0) + 1;
      if (book.range) barWhy[i] = 'regime filter says trending';
      continue;
    }
    const before = Object.entries(rejects).map(([k, v]) => k + v).join('|');
    const sig = zoneSignal(candles, i, book, opts, lastTradeBar, lastTradeDir, rejects);
    if (!sig) {
      if (book.range) {
        const after = Object.entries(rejects).find(([k, v]) => !before.includes(k + v) && !k.startsWith('·'));
        barWhy[i] = after ? after[0] : 'price not at either edge';
      }
      continue;
    }
    pending = { ...sig, expires: i + (opts.pendingBars || 12) };
  }

  for (const rec of zoneOut) if (rec.iEnd === null) rec.iEnd = candles.length - 1;
  const ranges = book.rangeLog.map((r) => ({
    iStart: r.lockedAt,
    iEnd: r.releasedAt === null ? candles.length - 1 : r.releasedAt,
    loLo: r.loLo, loHi: r.loHi, hiLo: r.hiLo, hiHi: r.hiHi,
    seq: r.seq, why: r.why || 'still open',
  }));
  const barReasons = barWhy;
  return { trades, zones: zoneOut, liveZones: book.live(), rejects, ranges, barReasons };
}

export function summarise(trades) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const rs = trades.map((t) => t.r);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const wins = trades.filter((t) => t.r > 0);
  const losses = trades.filter((t) => t.r <= 0);
  const avgWin = wins.length ? wins.reduce((a, t) => a + t.r, 0) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(losses.reduce((a, t) => a + t.r, 0) / losses.length) : 0;
  const payoff = avgLoss > 0 ? avgWin / avgLoss : 0;
  const gross = trades.reduce((a, t) => a + t.grossR, 0) / n;
  let eq = 0, peak = 0, maxDD = 0;
  for (const t of trades) { eq += t.r; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, peak - eq); }
  return {
    n,
    winRate: (100 * trades.filter((t) => t.result === 'target').length) / n,
    avgR: mean, totalR: mean * n, grossR: gross,
    tStat: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0,
    payoff, breakeven: payoff > 0 ? 100 / (1 + payoff) : 0,
    maxDD,
    avgBars: trades.reduce((a, t) => a + t.bars, 0) / n,
  };
}