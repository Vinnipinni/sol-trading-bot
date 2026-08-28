// data.js — candle fetching + disk cache.
// Default source is Binance public REST (no API key needed for klines).
// Set EXCHANGE_BASE=https://api.bybit.com etc. if Binance is blocked for you.

import fs from 'node:fs';
import path from 'node:path';
import { MS } from './constants.js';

const BASE = process.env.EXCHANGE_BASE || 'https://api.binance.com';
const CACHE_DIR = path.resolve(process.cwd(), 'cache');
const LIMIT = 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
      if (res.status === 429 || res.status === 418) {
        await sleep(3000 * (i + 1));
        continue;
      }
      if (res.status >= 500) {
        await sleep(1000 * (i + 1));
        continue;
      }
      throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      lastErr = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw new Error(`request failed after ${tries} tries: ${url} :: ${lastErr}`);
}

function cachePath(symbol, interval) {
  return path.join(CACHE_DIR, `${symbol}-${interval}.json`);
}

function readCache(symbol, interval) {
  const p = cachePath(symbol, interval);
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return [];
  }
}

function writeCache(symbol, interval, candles) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cachePath(symbol, interval), JSON.stringify(candles));
}

function parse(raw) {
  // [openTime, open, high, low, close, volume, closeTime, ...]
  return raw.map((k) => ({
    t: k[0],
    o: +k[1],
    h: +k[2],
    l: +k[3],
    c: +k[4],
    v: +k[5],
  }));
}

/** Raw fetch, one page. Exported for the live bot. */
export async function fetchPage(symbol, interval, startMs, endMs) {
  const url =
    `${BASE}/api/v3/klines?symbol=${symbol}&interval=${interval}` +
    `&limit=${LIMIT}&startTime=${startMs}` +
    (endMs ? `&endTime=${endMs}` : '');
  return parse(await getJson(url));
}

/**
 * Get closed candles from startMs to now, using and extending the disk cache.
 * Only fully closed candles are returned — a half-formed candle lies to you.
 */
export async function getCandles(symbol, interval, startMs, { verbose = true } = {}) {
  const step = MS[interval];
  if (!step) throw new Error(`unsupported interval ${interval}`);
  const now = Date.now();
  const lastClosedOpen = Math.floor(now / step) * step - step;

  let candles = readCache(symbol, interval).filter((c) => c.t >= startMs);
  let cursor = candles.length ? candles[candles.length - 1].t + step : startMs;

  let pages = 0;
  while (cursor <= lastClosedOpen) {
    const page = await fetchPage(symbol, interval, cursor);
    if (!page.length) break;
    const closed = page.filter((c) => c.t <= lastClosedOpen);
    candles.push(...closed);
    if (page.length < LIMIT) break;
    cursor = page[page.length - 1].t + step;
    pages++;
    if (verbose && pages % 20 === 0) {
      process.stdout.write(
        `\r  ${symbol} ${interval}: ${candles.length} candles (${new Date(cursor)
          .toISOString()
          .slice(0, 10)})   `,
      );
    }
    await sleep(120); // stay far under the weight limit
  }

  // de-dupe + sort, then persist
  const seen = new Map();
  for (const c of candles) seen.set(c.t, c);
  candles = [...seen.values()].sort((a, b) => a.t - b.t);
  writeCache(symbol, interval, candles);
  if (verbose && pages) process.stdout.write(`\r  ${symbol} ${interval}: ${candles.length} candles       \n`);
  return candles;
}
