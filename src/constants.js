// constants.js
// Absolute limits. Not in config.json on purpose — changing these requires a
// code change + commit, not a fat-fingered edit at 2am.

export const HARD = {
  MAX_RISK_PCT_PER_TRADE: 2.0,   // % of equity risked per trade, absolute ceiling
  MAX_CONCURRENT_POSITIONS: 3,
  MAX_DAILY_LOSS_PCT: 4.0,       // circuit breaker: halt for the rest of the day
  MAX_TOTAL_DRAWDOWN_PCT: 15.0,  // kill switch: halt until manual restart
  MAX_STALE_DATA_MS: 90_000,     // no fresh closed candle -> no new entries
  MAX_SPREAD_BPS: 25,            // sanity check on last price vs mid of range
  MIN_SAMPLE_SIZE: 40,           // never trade a report bucket with fewer sessions
};

export const SESSIONS = {
  // minutes past 00:00 UTC. Crypto has no open, so we impose one.
  utc_midnight: 0,
  london: 8 * 60,
  ny_open: 13 * 60 + 30,   // 14:30 UTC during EU summer time; see README
};

export const MS = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

export const DAY_MS = 86_400_000;
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
