// zones.js — support/resistance channels, ported from LonesomeTheBlue's
// "Support Resistance Channels" Pine script (MPL-2.0). The level-finding is
// his algorithm; the trading rules on top are ours.
//
// What this does differently from every earlier attempt here:
//
//   * channel width is a share of the recent 300-bar RANGE, not a fixed
//     percentage of price, so it tracks how much the market is actually moving
//   * strength counts TOUCHES, not pivots: every pivot inside a channel is
//     worth 20, and then every bar in the loopback whose high or low falls
//     inside it adds 1. A shelf price has tested fifty times beats a tidy
//     three-pivot cluster
//   * channels are chosen greedily — take the strongest, discard every channel
//     overlapping it, repeat
//   * there is NO break or flip tracking. Everything is recomputed from the
//     pivots inside the loopback window, so a level disappears simply because
//     its pivots aged out. Half the bugs in the previous version came from
//     hand-maintaining that state.

/**
 * The sequence of edges price has visited, e.g. "LHLH".
 *
 * Counting visits to each edge separately is not enough: a market climbing
 * through two levels brushes each of them twice on the way up and looks like
 * it has "worked both edges", when it never once travelled from one to the
 * other. Alternation is what makes it a range.
 */
function visitSequence(candles, from, to, loLo, loHi, hiLo, hiHi) {
  let seq = '';
  for (let j = from; j <= to; j++) {
    const b = candles[j];
    const atLo = b.l <= loHi && b.h >= loLo;
    const atHi = b.h >= hiLo && b.l <= hiHi;
    const mark = atLo ? 'L' : atHi ? 'H' : '';
    if (mark && seq[seq.length - 1] !== mark) seq += mark;
  }
  return seq;
}

export function unitsAt(price, cfg) {
  return { stop: (cfg.stopPct / 100) * price };
}

export class ZoneBook {
  constructor(cfg) {
    this.cfg = cfg;
    this.channels = [];
    this.range = null;
    this.rangeLog = [];
    this.anchorHigh = null;   // a first high, still waiting for its second
    this.anchorLow = null;
  }

  /**
   * Levels are drawn from TWO swings, in the order they happened:
   *
   *   resistance — the FIRST high is the top of the band, the SECOND high is
   *                its middle, and that same distance carried on down gives the
   *                bottom. The band is twice the gap between the two highs.
   *   support    — mirrored: first low is the bottom, second low the middle.
   *
   * Once drawn, the band never moves. A third touch is an entry, not a redraw.
   *
   * The imported indicator did something else entirely: it pooled every pivot
   * inside a fixed width and took the extremes, so the order of the swings did
   * not matter and the width came from the 300-bar range rather than from the
   * swings themselves. That put bands in roughly the right areas but
   * consistently offset — which is why they never lined up with hand-drawn ones.
   */
  update(candles, i) {
    const cfg = this.cfg;
    const k = cfg.pivotPeriod;
    const p = i - k;

    if (p >= k) {
      let isHigh = true, isLow = true;
      for (let j = p - k; j <= p + k; j++) {
        if (j === p) continue;
        if (candles[j].h >= candles[p].h) isHigh = false;
        if (candles[j].l <= candles[p].l) isLow = false;
      }
      if (isHigh) this._onHigh(candles[p].h, i);
      if (isLow) this._onLow(candles[p].l, i);
    }

    const c = candles[i].c;
    const brk = (cfg.breakPct / 100) * c;
    for (const ch of this.channels) {
      if (c >= ch.lo && c <= ch.hi) ch.lastTouch = i;
      const mid = (ch.lo + ch.hi) / 2;
      const above = c > mid;
      if (ch.above === undefined) ch.above = above;
      const crossed = above !== ch.above;
      const decisive = above ? c > ch.hi + brk : c < ch.lo - brk;
      if (crossed && decisive) ch.pierced = (ch.pierced || 0) + 1;
      else if (!crossed) ch.pierced = 0;
      if ((ch.pierced || 0) >= cfg.breakBars) ch.dead = true;
    }
    this.channels = this.channels
      .filter((ch) => !ch.dead && i - ch.created < cfg.levelMaxAgeBars)
      .slice(-cfg.maxLevels);

    this._manageRange(candles, i);
  }

  _onHigh(price, i) {
    const cfg = this.cfg;
    const margin = (cfg.adjustMarginPct / 100) * price;

    // an existing band takes the swing in and re-centres on it
    for (const ch of this.channels) {
      if (ch.side !== 'resistance') continue;
      if (price > ch.hi + margin || price < ch.lo - margin) continue;  // a break: not ours
      // The band keeps the width it was drawn with and SLIDES to the new
      // centre. Pinning one edge to the first swing while the centre moves
      // makes the band grow every single time it is touched — after a few days
      // one band spanned seven dollars and swallowed the whole chart, so no
      // pair could straddle price and nothing ever locked.
      ch.swings.push(price);
      ch.mid = ch.swings.reduce((a, b) => a + b, 0) / ch.swings.length;
      ch.hi = ch.mid + ch.half;
      ch.lo = ch.mid - ch.half;
      ch.lastTouch = i;
      return;
    }

    const a = this.anchorHigh;
    if (!a || price >= a.price || i - a.i > cfg.maxPairBars) {
      this.anchorHigh = { price, i };
      return;
    }
    if (!(a.price - price > 0)) return;
    this.channels.push({
      side: 'resistance',
      anchor: a.price,             // the first high fixed the top when drawn
      half: a.price - price,       // and the width, which never changes again
      swings: [price],             // every later high that lands inside
      hi: a.price,
      mid: price,
      lo: price - (a.price - price),
      created: i, lastTouch: i, pierced: 0,
    });
    this.anchorHigh = null;
  }

  _onLow(price, i) {
    const cfg = this.cfg;
    const margin = (cfg.adjustMarginPct / 100) * price;

    for (const ch of this.channels) {
      if (ch.side !== 'support') continue;
      if (price < ch.lo - margin || price > ch.hi + margin) continue;
      ch.swings.push(price);
      ch.mid = ch.swings.reduce((a, b) => a + b, 0) / ch.swings.length;
      ch.lo = ch.mid - ch.half;
      ch.hi = ch.mid + ch.half;
      ch.lastTouch = i;
      return;
    }

    const a = this.anchorLow;
    if (!a || price <= a.price || i - a.i > cfg.maxPairBars) {
      this.anchorLow = { price, i };
      return;
    }
    if (!(price - a.price > 0)) return;
    this.channels.push({
      side: 'support',
      anchor: a.price,
      half: price - a.price,
      swings: [price],
      lo: a.price,
      mid: price,
      hi: price + (price - a.price),
      created: i, lastTouch: i, pierced: 0,
    });
    this.anchorLow = null;
  }

  active() { return this.channels; }

  survey() {
    return this.channels.map((ch) => ({
      z: { ...ch, pivots: 2, strength: 2 },
      side: ch.side,
      active: true,
      reason: '',
    }));
  }

  get levels() { return this.channels; }
  live() { return this.channels.length; }


  /**
   * A range is a PAIR of levels, held until it breaks.
   *
   * Trading one level at a time lets the bot pick a different level for every
   * signal and aim at whatever channel happens to be nearest — which is how it
   * ended up entering at one shelf and targeting something else entirely. A
   * trader who has spotted a range works the same two edges over and over
   * until price leaves, and that is what this locks in.
   *
   * The bounds are frozen at lock time. Channels get rebuilt on every pivot and
   * drift a little; the range someone drew on the chart does not.
   */
  _manageRange(candles, i) {
    const c = candles[i].c;
    const cfg = this.cfg;

    if (this.range) {
      const r = this.range;
      const pad = (cfg.breakoutPct / 100) * c;
      const out = c > r.hiHi + pad || c < r.loLo - pad;
      r.outBars = out ? (r.outBars || 0) + 1 : 0;
      if (r.outBars >= cfg.breakoutBars) { r.releasedAt = i; r.why = 'broke out'; this.range = null; return; }
      if (i - r.lockedAt > cfg.maxRangeBars) { r.releasedAt = i; r.why = 'timed out'; this.range = null; return; }
      return;
    }

    // look for two channels straddling price
    const below = this.channels.filter((ch) => ch.hi < c).sort((a, b) => b.hi - a.hi)[0];
    const above = this.channels.filter((ch) => ch.lo > c).sort((a, b) => a.lo - b.lo)[0];
    if (!below || !above) return;

    // both edges must have been WORKED — price has arrived at each of them on
    // separate occasions, not just brushed past once on its way through
    const from = Math.max(0, i - cfg.lockLookback);

    // The pair also has to be TIGHT. Nothing above stops the nearest channel
    // below price sitting at the bottom of an old crash: the alternation test
    // still passes, because price was down there once and is up here now, and
    // the "range" ends up spanning half the screen. Price then oscillates
    // inside it without ever reaching the lower edge, so only shorts at the
    // top can ever fire — which is exactly what showed up on the chart.
    let tr = 0;
    for (let j = from + 1; j <= i; j++) {
      const b = candles[j], pc = candles[j - 1].c;
      tr += Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
    }
    const atr = tr / Math.max(1, i - from);
    const height = above.hi - below.lo;
    if (!(atr > 0)) return;
    if (height > cfg.maxRangeAtrMult * atr) return;

    const seq = visitSequence(candles, from, i, below.lo, below.hi, above.lo, above.hi);
    // "LHL" or "HLH" is one full round trip plus a return — price has crossed
    // the range and come back, which a trend never does
    if (seq.length < cfg.minAlternations) return;

    this.range = {
      loLo: below.lo, loHi: below.hi, hiLo: above.lo, hiHi: above.hi,
      lockedAt: i, outBars: 0, seq, releasedAt: null, why: null,
    };
    this.rangeLog.push(this.range);
  }

  active() { return this.channels; }

  survey(price) {
    return this.channels.map((ch) => ({
      z: ch,
      side: ch.hi < price ? 'support' : ch.lo > price ? 'resistance' : 'price inside',
      active: true,
      reason: '',
    }));
  }

  get levels() { return this.channels; }
  live() { return this.channels.length; }
}

/**
 * Entry is a REJECTION, not a touch: price has to trade into the channel and
 * close back outside it. A level that fails simply never triggers, which is
 * what keeps the bot out of breakdowns without needing a trend filter.
 */
/**
 * Is the market ranging or trending here?
 *
 * Measures how far the midpoint of the last W bars has moved from the midpoint
 * of the W before it, as a share of the whole 2W range. In a range the middle
 * sits still and this is near zero; in a trend it walks and this approaches
 * one half.
 *
 * An earlier version asked instead whether price had recently visited the
 * level being targeted. That fails on exactly the case that matters: in a
 * downtrend a long aims at the level above, which price just came down from,
 * so it always looks "recently visited" and every knife-catch passed.
 */
export function centreShift(candles, i, W) {
  if (i - 2 * W < 0) return null;
  const extremes = (a, b) => {
    let h = -Infinity, l = Infinity;
    for (let j = a; j <= b; j++) { if (candles[j].h > h) h = candles[j].h; if (candles[j].l < l) l = candles[j].l; }
    return [(h + l) / 2, h - l];
  };
  const [m1] = extremes(i - 2 * W, i - W - 1);
  const [m2] = extremes(i - W, i);
  const [, full] = extremes(i - 2 * W, i);
  return full > 0 ? Math.abs(m2 - m1) / full : 0;
}


// --- regime detection ---------------------------------------------------
// Ported from Zeiierman's "Consolidation Range with Signals" (CC BY-NC-SA 4.0).
// Only the range DETECTION is taken; entries, stops and targets stay on the
// support/resistance channels.

const rma = (src, n) => {
  const out = new Float64Array(src.length);
  let acc = 0;
  for (let i = 0; i < src.length; i++) {
    if (i < n) { acc += src[i]; out[i] = acc / (i + 1); }
    else out[i] = (out[i - 1] * (n - 1) + src[i]) / n;
  }
  return out;
};
const sma = (src, n) => {
  const out = new Float64Array(src.length);
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    sum += src[i];
    if (i >= n) sum -= src[i - n];
    out[i] = sum / Math.min(i + 1, n);
  }
  return out;
};

/** Wilder's ADX, matching Pine's ta.dmi(len, smooth). */
export function adxSeries(candles, len, smooth) {
  const n = candles.length;
  const tr = new Float64Array(n), pdm = new Float64Array(n), ndm = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr[i] = Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
    const up = c.h - p.h, dn = p.l - c.l;
    pdm[i] = up > dn && up > 0 ? up : 0;
    ndm[i] = dn > up && dn > 0 ? dn : 0;
  }
  const atr = rma(tr, len), sp = rma(pdm, len), sn = rma(ndm, len);
  const dx = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const pdi = atr[i] > 0 ? (100 * sp[i]) / atr[i] : 0;
    const ndi = atr[i] > 0 ? (100 * sn[i]) / atr[i] : 0;
    dx[i] = pdi + ndi > 0 ? (100 * Math.abs(pdi - ndi)) / (pdi + ndi) : 0;
  }
  return rma(dx, smooth);
}

/** true on bars where the market looks like a range rather than a trend. */
export function rangingSeries(candles, cfg) {
  const n = candles.length;
  const out = new Uint8Array(n);
  const method = cfg.regimeMethod || 'adx';
  if (method === 'off') { out.fill(1); return out; }

  if (method === 'adx') {
    const adx = adxSeries(candles, cfg.regimeLen, cfg.adxSmooth);
    for (let i = 0; i < n; i++) out[i] = adx[i] < cfg.adxThreshold ? 1 : 0;
    return out;
  }

  if (method === 'centreShift') {
    for (let i = 0; i < n; i++) {
      const sh = centreShift(candles, i, cfg.regimeBars);
      out[i] = sh === null || sh <= cfg.maxCentreShift ? 1 : 0;
    }
    return out;
  }

  // volatility compression: dispersion, variance and range all below their
  // own recent averages at the same time
  const L = cfg.regimeLen;
  const lr = new Float64Array(n);
  for (let i = 1; i < n; i++) lr[i] = Math.log(candles[i].c / candles[i - 1].c);
  const mean = sma(lr, L);
  const varr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0, cnt = 0;
    for (let j = Math.max(0, i - L + 1); j <= i; j++) { acc += (lr[j] - mean[i]) ** 2; cnt++; }
    varr[i] = acc / cnt;
  }
  const std = new Float64Array(n);
  for (let i = 0; i < n; i++) std[i] = Math.sqrt(varr[i]);
  const tr = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr[i] = Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c));
  }
  const atr = rma(tr, L);
  const stdAvg = sma(std, L), varAvg = sma(varr, L), atrAvg = sma(atr, L);
  for (let i = 0; i < n; i++) {
    out[i] = std[i] < stdAvg[i] * cfg.volMultStd
      && varr[i] < varAvg[i] * cfg.volMultVar
      && atr[i] < atrAvg[i] * cfg.volMultAtr ? 1 : 0;
  }
  return out;
}

/**
 * Which side did price come from?
 *
 * A close below a channel is only a rejection from RESISTANCE if price was
 * underneath it beforehand. If price was sitting above and fell through, the
 * identical close-below is a support BREAK, and shorting it is shorting into
 * the hole. Requiring that none of the recent closes sat on the far side
 * separates the two.
 */
function approachedFrom(candles, i, ch, bars, fromBelow) {
  for (let j = Math.max(1, i - bars); j < i; j++) {
    const c = candles[j].c;
    if (fromBelow ? c > ch.hi : c < ch.lo) return false;
  }
  return true;
}

export function zoneSignal(candles, i, book, cfg, lastTradeBar = -1e9, lastTradeDir = null, rej = null) {
  const drop = (why) => { if (rej) rej[why] = (rej[why] || 0) + 1; return null; };
  const bar = candles[i];
  const prev = candles[i - 1];
  if (!prev) return null;

  const r = book.range;
  if (!r) return drop('no locked range (no pair of alternating edges)');
  // A range locked on this bar is a range nobody has seen hold yet. Give it
  // time before trading it, otherwise the pair gets locked at the moment price
  // is already leaving it.
  if (i - r.lockedAt < cfg.minRangeAgeBars) return drop('range too fresh to trade');
  if (rej) rej['· bars inside a locked range'] = (rej['· bars inside a locked range'] || 0) + 1;

  const { stop: stopDist } = unitsAt(bar.c, cfg);
  const cooling = (dir) => dir === lastTradeDir && i - lastTradeBar < (cfg.cooldownBars || 0);

  // Entry is a resting limit ON the near edge, filled the moment price
  // reaches it. No wait for a close back outside: a touch is the trade.
  //
  // Worth knowing what this gives up. The rejection close doubled as a filter —
  // when price sliced straight through a level it simply never triggered. Enter
  // on the touch and you are also in every break, on the wrong side. That is
  // the trade-off, not a bug.

  // long: price reaches down to the top of the lower band
  if (bar.l <= r.loHi && prev.c > r.loHi) {
    if (cooling('long')) return drop('cooldown');
    const entry = Math.min(r.loHi, bar.o);   // the limit rests at the edge
    const stop = r.loLo - stopDist;
    const target = r.hiLo;
    const risk = entry - stop, reward = target - entry;
    if (risk <= 0 || reward <= 0) return drop('bad geometry');
    const rr = reward / risk;
    if (rr < cfg.minRR) return drop('reward/risk below minRR');
    if (rr > cfg.maxRR) return drop('target too far (rr above maxRR)');
    return { dir: 'long', entry, stop, target, risk, rr,
      zoneLo: r.loLo, zoneHi: r.loHi, tzLo: r.hiLo, tzHi: r.hiHi };
  }

  // short: price reaches up to the bottom of the upper band
  if (bar.h >= r.hiLo && prev.c < r.hiLo) {
    if (cooling('short')) return drop('cooldown');
    const entry = Math.max(r.hiLo, bar.o);
    const stop = r.hiHi + stopDist;
    const target = r.loHi;
    const risk = stop - entry, reward = entry - target;
    if (risk <= 0 || reward <= 0) return drop('bad geometry');
    const rr = reward / risk;
    if (rr < cfg.minRR) return drop('reward/risk below minRR');
    if (rr > cfg.maxRR) return drop('target too far (rr above maxRR)');
    return { dir: 'short', entry, stop, target, risk, rr,
      zoneLo: r.hiLo, zoneHi: r.hiHi, tzLo: r.loLo, tzHi: r.loHi };
  }
  return null;
}