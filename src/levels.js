// levels.js — the memory. Finds swing pivots, clusters them into levels that
// persist across time, and keeps track of which ones are still alive.
//
// No lookahead anywhere: a pivot at bar i is only CONFIRMED at bar i + k,
// because you need k bars on the right side to know it was a pivot at all.
// The book therefore only ever contains levels a trader could have drawn in
// real time. This is the single most important property in this file — it is
// also the easiest one to break by accident.

export function atrSeries(candles, n = 48) {
  const out = new Float64Array(candles.length).fill(NaN);
  let sum = 0;
  const tr = new Float64Array(candles.length);
  tr[0] = candles[0].h - candles[0].l;
  for (let i = 1; i < candles.length; i++) {
    const p = candles[i - 1].c;
    tr[i] = Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - p), Math.abs(candles[i].l - p));
  }
  for (let i = 0; i < candles.length; i++) {
    sum += tr[i];
    if (i >= n) sum -= tr[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/**
 * A level is a price the market has reacted to more than once.
 *
 * price     — running average of the pivots that formed it
 * touches   — how many times price has respected it; this is its strength
 * role      — 'resistance' above price, 'support' below; flips when broken
 * broken    — decisively closed through, kept around briefly for the flip
 */
export class LevelBook {
  constructor(opts = {}) {
    this.tolAtr = opts.tolAtr ?? 0.4;        // pivots within this merge into one level
    this.pivotK = opts.pivotK ?? 12;          // bars either side that define a swing
    this.minTouches = opts.minTouches ?? 2;   // a level needs confirming
    this.breakAtr = opts.breakAtr ?? 0.5;     // close beyond this = broken
    this.maxAgeBars = opts.maxAgeBars ?? 8640; // ~30 days on 5m
    this.maxLevels = opts.maxLevels ?? 60;
    this.levels = [];
  }

  /** Confirm any pivot that became visible at bar i, then age the book. */
  update(candles, i, atr) {
    const k = this.pivotK;
    const p = i - k;
    if (p >= k) {
      const hi = candles[p].h;
      const lo = candles[p].l;
      let isHigh = true, isLow = true;
      for (let j = p - k; j <= p + k; j++) {
        if (j === p) continue;
        if (candles[j].h >= hi) isHigh = false;
        if (candles[j].l <= lo) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (isHigh) this._addPivot(hi, 'resistance', i, atr);
      if (isLow) this._addPivot(lo, 'support', i, atr);
    }

    const c = candles[i].c;
    for (const lv of this.levels) {
      // a level that price closes decisively through is broken — and a broken
      // resistance becomes support, which is the whole reason to keep it
      if (!lv.broken) {
        if (lv.role === 'resistance' && c > lv.price + this.breakAtr * atr) {
          lv.role = 'support'; lv.flipped = true; lv.lastTouch = i;
        } else if (lv.role === 'support' && c < lv.price - this.breakAtr * atr) {
          lv.role = 'resistance'; lv.flipped = true; lv.lastTouch = i;
        }
      }
      // touching it again keeps it alive and makes it stronger
      if (Math.abs(c - lv.price) < this.tolAtr * atr) lv.lastTouch = i;
    }

    this.levels = this.levels.filter((lv) => i - lv.lastTouch < this.maxAgeBars);
    if (this.levels.length > this.maxLevels) {
      this.levels.sort((a, b) => b.touches - a.touches || b.lastTouch - a.lastTouch);
      this.levels.length = this.maxLevels;
    }
  }

  _addPivot(price, role, i, atr) {
    const tol = this.tolAtr * atr;
    for (const lv of this.levels) {
      if (Math.abs(lv.price - price) < tol) {
        lv.price = (lv.price * lv.touches + price) / (lv.touches + 1);
        lv.touches += 1;
        lv.lastTouch = i;
        return;
      }
    }
    this.levels.push({ price, role, touches: 1, firstSeen: i, lastTouch: i, broken: false, flipped: false });
  }

  active() {
    return this.levels.filter((lv) => lv.touches >= this.minTouches);
  }

  /** Strongest confirmed level below price. Ties broken by proximity. */
  support(price) {
    const c = this.active().filter((lv) => lv.price < price);
    if (!c.length) return null;
    const maxT = Math.max(...c.map((lv) => lv.touches));
    return c.filter((lv) => lv.touches === maxT).sort((a, b) => b.price - a.price)[0];
  }

  resistance(price) {
    const c = this.active().filter((lv) => lv.price > price);
    if (!c.length) return null;
    const maxT = Math.max(...c.map((lv) => lv.touches));
    return c.filter((lv) => lv.touches === maxT).sort((a, b) => a.price - b.price)[0];
  }
}

/**
 * Given a live book, decide whether there is a trade at bar i.
 * Returns null or { dir, entry, stop, target, support, resistance, rr }.
 *
 * Long: price dips into the zone just above support and closes back above it,
 * targeting a little UNDER resistance so the fill does not depend on price
 * reaching the exact level everyone else is watching.
 */
export function signalAt(candles, i, book, atr, cfg) {
  const bar = candles[i];
  const sup = book.support(bar.c);
  const res = book.resistance(bar.c);
  if (!sup || !res) return null;

  const range = res.price - sup.price;
  if (!(range > 0)) return null;
  if (range < cfg.minRangeAtr * atr || range > cfg.maxRangeAtr * atr) return null;

  const zone = cfg.entryZoneFrac * range;
  const stopDist = cfg.stopFrac * range;
  const buffer = cfg.targetBufferFrac * range;

  // long from support
  if (bar.l <= sup.price + zone && bar.c > sup.price) {
    const entry = bar.c;
    const stop = sup.price - stopDist;
    const risk = entry - stop;
    if (risk <= 0) return null;
    const levelTarget = res.price - buffer;
    const rTarget = entry + (cfg.rMultiple ?? 1) * risk;
    const target = chooseTarget(cfg.targetMode, rTarget, levelTarget, true);
    if (target <= entry) return null;
    return { dir: 'long', entry, stop, target, sup: sup.price, res: res.price, rr: (target - entry) / risk };
  }

  // short from resistance
  if (bar.h >= res.price - zone && bar.c < res.price) {
    const entry = bar.c;
    const stop = res.price + stopDist;
    const risk = stop - entry;
    if (risk <= 0) return null;
    const levelTarget = sup.price + buffer;
    const rTarget = entry - (cfg.rMultiple ?? 1) * risk;
    const target = chooseTarget(cfg.targetMode, rTarget, levelTarget, false);
    if (target >= entry) return null;
    return { dir: 'short', entry, stop, target, sup: sup.price, res: res.price, rr: (entry - target) / risk };
  }
  return null;
}

/**
 * A fixed R multiple and "just under resistance" are two different targets and
 * they only coincide by accident. Raising rMultiple does not create edge — it
 * moves win rate and reward in lockstep. Breakeven win rate is 1/(1+R):
 * 50% at 1R, 33% at 2R, 25% at 3R. Beating that line is the whole game;
 * choosing a point on it is not.
 *
 *   fixedR — always cfg.rMultiple, ignores where resistance is
 *   level  — always just under resistance, so RR varies trade to trade
 *   closer — whichever is nearer: never asks for more than the range offers
 */
function chooseTarget(mode, rTarget, levelTarget, isLong) {
  if (mode === 'fixedR' || mode === 'oneR') return rTarget;
  if (mode === 'level') return levelTarget;
  return isLong ? Math.min(rTarget, levelTarget) : Math.max(rTarget, levelTarget);
}