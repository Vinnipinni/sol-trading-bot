// server.js — localhost:3000
// usage: node src/server.js
//
// Runs the same backtest as the CLI and serves it to the chart. No frameworks,
// no npm install — plain node http.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCandles } from './data.js';
import { runBacktest, summarise } from './engine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const PORT = 3000;
const cache = new Map();

async function candlesFor(interval) {
  if (cache.has(interval)) return cache.get(interval);
  const c = await getCandles(cfg.sr.symbol, interval, Date.now() - cfg.lookbackDays * 86_400_000, { verbose: false });
  cache.set(interval, c);
  return c;
}

async function apiRun(q) {
  const interval = q.get('interval') || '15m';
  const limit = Math.min(+(q.get('limit') || 4000), 30000);
  const opts = {
    ...cfg.zone,
    costBps: q.get('costBps') !== null ? +q.get('costBps') : cfg.costBps,
    stopPads: +(q.get('stopPads') || cfg.zone.stopPads),
    unitMode: q.get('unitMode') || cfg.zone.unitMode,
    minRR: +(q.get('minRR') || cfg.zone.minRR),
    maxBars: +(q.get('maxBars') || cfg.zone.maxBars),
  };
  if (q.get('regimeMethod')) opts.regimeMethod = q.get('regimeMethod');
  for (const k of ['pivotPeriod', 'channelWidthPct', 'minStrength', 'maxLevels', 'loopback',
                   'stopPct', 'minRR', 'maxRR', 'maxBars', 'cooldownBars', 'breakevenAtFrac', 'regimeBars', 'maxCentreShift', 'regimeLen', 'adxSmooth', 'adxThreshold', 'approachBars', 'lockLookback', 'edgePenetration', 'minSpanUsed', 'minAlternations', 'minRangeAgeBars', 'breakoutPct', 'breakoutBars', 'maxRangeBars', 'maxRangeAtrMult']) {
    if (q.get(k) !== null && q.get(k) !== '') opts[k] = +q.get(k);
  }

  const all = await candlesFor(interval);
  const { trades, zones, liveZones, rejects, ranges, barReasons } = runBacktest(all, opts);

  // send only the tail, remapping indices
  const from = Math.max(0, all.length - limit);
  const candles = all.slice(from).map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c }));
  const shift = (i) => i - from;

  return {
    symbol: cfg.sr.symbol,
    interval,
    opts,
    candles,
    zones: zones
      .filter((z) => z.iEnd >= from)
      .map((z) => ({ ...z, iStart: Math.max(0, shift(z.iStart)), iEnd: shift(z.iEnd) })),
    zoneCounts: {
      tradeable: zones.filter((z) => z.active).length,
      candidates: zones.filter((z) => !z.active).length,
    },
    trades: trades
      .filter((t) => t.iExit >= from)
      .map((t) => ({
        i: Math.max(0, shift(t.i)), iExit: shift(t.iExit),
        tEntry: t.tEntry, tExit: t.tExit,
        dir: t.dir, entry: t.entry, stop: t.stop, target: t.target,
        exit: t.exit, result: t.result, r: t.r, grossR: t.grossR, rr: t.rr, bars: t.bars,
        zoneLo: t.zoneLo, zoneHi: t.zoneHi, tzLo: t.tzLo, tzHi: t.tzHi,
      })),
    statsAll: summarise(trades),
    statsShown: summarise(trades.filter((t) => t.iExit >= from)),
    liveZones,
    rejects,
    ranges: ranges
      .filter((r) => r.iEnd >= from)
      .map((r) => ({ ...r, iStart: Math.max(0, r.iStart - from), iEnd: r.iEnd - from })),
    barReasons: barReasons.slice(from),
    totalCandles: all.length,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === '/api/run') {
      const data = await apiRun(url.searchParams);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }
    const file = url.pathname === '/' ? 'ui.html' : url.pathname.slice(1);
    const full = path.join(HERE, file);
    if (!full.startsWith(HERE) || !fs.existsSync(full)) { res.writeHead(404); res.end('not found'); return; }
    const type = file.endsWith('.html') ? 'text/html' : 'text/plain';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(fs.readFileSync(full));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e && e.stack || e) }));
  }
});

server.listen(PORT, () => {
  console.log(`\n  ${cfg.sr.symbol} zone backtest viewer`);
  console.log(`  http://localhost:${PORT}\n`);
  console.log('  first load fetches candles, later requests reuse them.');
});