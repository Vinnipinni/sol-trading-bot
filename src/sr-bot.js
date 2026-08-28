// sr-bot.js — live PAPER trading of the support/resistance range on SOL only.
// No keys, no orders. Simulated fills on closed candles.
// usage: node src/sr-bot.js
//
// The level book is rebuilt from recent history on every poll using the SAME
// LevelBook and signalAt as the backtest, so the two cannot drift apart.

import fs from 'node:fs';
import path from 'node:path';
import { fetchPage } from './data.js';
import { LevelBook, signalAt, atrSeries } from './levels.js';
import { HARD, MS } from './constants.js';

const cfg = JSON.parse(fs.readFileSync(path.resolve('config.json'), 'utf8'));
const SR = { ...cfg.sr, costBps: cfg.costBps, targetMode: cfg.sr.targetMode || 'closer' };
const SYMBOL = SR.symbol;
const INTERVAL = cfg.interval;
const STEP = MS[INTERVAL];
const POLL_MS = 30_000;
const HISTORY_BARS = SR.maxAgeBars + SR.pivotK * 4;
const STATE_FILE = path.resolve('sr-state.json');

const fresh = () => ({
  equity: cfg.startEquity,
  peakEquity: cfg.startEquity,
  dayKey: null,
  dayStartEquity: cfg.startEquity,
  consecutiveLosses: 0,
  halted: false,
  haltReason: null,
  position: null,
  lastSignalBar: 0,
});
let state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : fresh();
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

function log(type, data) {
  fs.mkdirSync('logs', { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), type, ...data });
  fs.appendFileSync('logs/sr-events.jsonl', line + '\n');
  console.log(line);
}

function riskChecks(lastBarTime) {
  const blocked = [];
  const now = Date.now();
  if (state.halted) blocked.push(`halted: ${state.haltReason}`);
  if (now - lastBarTime > STEP + HARD.MAX_STALE_DATA_MS) blocked.push('stale data');
  const dayLoss = ((state.dayStartEquity - state.equity) / state.dayStartEquity) * 100;
  if (dayLoss >= HARD.MAX_DAILY_LOSS_PCT) blocked.push(`daily loss limit (${dayLoss.toFixed(2)}%)`);
  const dd = ((state.peakEquity - state.equity) / state.peakEquity) * 100;
  if (dd >= HARD.MAX_TOTAL_DRAWDOWN_PCT) {
    state.halted = true;
    state.haltReason = `max drawdown ${dd.toFixed(2)}%`;
    blocked.push(state.haltReason);
  }
  if (state.consecutiveLosses >= cfg.cooldownAfterLosses) blocked.push('loss cooldown');
  return blocked;
}

function rollDay() {
  const key = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== key) {
    state.dayKey = key;
    state.dayStartEquity = state.equity;
    log('day_roll', { day: key, equity: +state.equity.toFixed(2) });
  }
}

function closePosition(bar, exit, reason) {
  const p = state.position;
  const long = p.dir === 'long';
  const gross = long ? exit - p.entry : p.entry - exit;
  const cost = ((p.entry + exit) * (SR.costBps / 2)) / 10_000;
  const pnl = (gross - cost) * p.qty;
  const r = pnl / p.riskAmount;

  state.equity += pnl;
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  state.consecutiveLosses = pnl < 0 ? state.consecutiveLosses + 1 : 0;
  state.position = null;

  fs.mkdirSync('logs', { recursive: true });
  fs.appendFileSync('logs/sr-trades.jsonl', JSON.stringify({
    ts: new Date().toISOString(), ...p, exit, reason, pnl, r, equity: state.equity,
  }) + '\n');
  log('exit', { exit, reason, pnl: +pnl.toFixed(2), r: +r.toFixed(2), equity: +state.equity.toFixed(2) });
  save();
}

async function tick() {
  rollDay();
  const now = Date.now();
  let candles;
  try {
    candles = await fetchPage(SYMBOL, INTERVAL, now - HISTORY_BARS * STEP, now);
  } catch (e) {
    log('data_error', { error: String(e) });
    return;
  }
  const closed = candles.filter((c) => c.t + STEP <= now);
  if (closed.length < SR.pivotK * 4) return;

  const atr = atrSeries(closed, SR.atrBars);
  const i = closed.length - 1;
  const bar = closed[i];
  const a = atr[i];
  if (!(a > 0)) return;

  // rebuild the book forward over the whole window, exactly like the backtest
  const book = new LevelBook(SR);
  for (let j = SR.pivotK * 2 + 2; j <= i; j++) {
    if (atr[j] > 0) book.update(closed, j, atr[j]);
  }

  if (state.position) {
    const p = state.position;
    const long = p.dir === 'long';
    if (long ? bar.l <= p.stop : bar.h >= p.stop) return closePosition(bar, p.stop, 'stop');
    if (long ? bar.h >= p.target : bar.l <= p.target) return closePosition(bar, p.target, 'target');
    if (bar.t - p.barTime >= SR.maxBars * STEP) return closePosition(bar, bar.c, 'timeout');
    return;
  }

  if (state.lastSignalBar === bar.t) return;
  const sig = signalAt(closed, i, book, a, SR);
  if (!sig) return;
  state.lastSignalBar = bar.t;

  const blocked = riskChecks(bar.t);
  if (blocked.length) { log('skip', { reason: blocked.join('; '), dir: sig.dir }); save(); return; }

  const riskPct = Math.min(cfg.riskPctPerTrade, HARD.MAX_RISK_PCT_PER_TRADE);
  const riskAmount = (state.equity * riskPct) / 100;
  const risk = Math.abs(sig.entry - sig.stop);
  state.position = {
    dir: sig.dir, entry: sig.entry, stop: sig.stop, target: sig.target,
    sup: sig.sup, res: sig.res, rr: sig.rr,
    qty: riskAmount / risk, riskAmount, barTime: bar.t, openedAt: Date.now(),
  };
  log('entry', {
    dir: sig.dir, entry: +sig.entry.toFixed(4), stop: +sig.stop.toFixed(4),
    target: +sig.target.toFixed(4), rr: +sig.rr.toFixed(2),
    support: +sig.sup.toFixed(4), resistance: +sig.res.toFixed(4),
    levels: book.active().length,
  });
  save();
}

log('start', { symbol: SYMBOL, mode: 'PAPER', targetMode: SR.targetMode, equity: state.equity });
setInterval(() => tick().catch((e) => log('loop_error', { error: String(e) })), POLL_MS);
tick().catch((e) => log('loop_error', { error: String(e) }));
