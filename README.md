# sol-trading-bot

A support/resistance range strategy for SOL, built from scratch in Node — the
level engine, the backtester, a research lab and a paper-trading bot that runs
the same code live.

Everything here is **paper trading**. No exchange keys, no orders, no real money.

## The idea

Price spends most of its time between levels it has already reacted to. The bot
finds those levels, waits for price to reach one edge of the range, and takes a
trade back towards the other edge.

A level is a price the market has bounced off more than once. Swing pivots are
clustered into levels, levels are kept alive as long as price keeps respecting
them, and a level that price closes decisively through flips role — broken
resistance becomes support.

## Not reading the future

A pivot at bar `i` cannot be confirmed until bar `i + k`, because you need the
bars on the right-hand side to know it was a pivot at all. The level book is
therefore built strictly forward: at bar `i` it holds exactly the levels a
trader could have drawn at bar `i`, and never one that needed a later bar.

This is the property the whole project rests on, and the easiest one to break by
accident. The live bot rebuilds its book with the same `LevelBook` and
`signalAt` as the backtest, so the two cannot drift apart.

Every backtest also splits history 70/30 and reports the holdout separately. A
result that only exists in the training half found nothing.

## Layout

```
src/levels.js       the level book — pivots, clustering, role flips, signals
src/zones.js        the newer zone/channel version of the same idea
src/engine.js       one backtest, shared by the CLI and the web viewer
src/data.js         candle fetching from Binance's public REST + a disk cache
src/constants.js    hard risk limits, deliberately not in config.json
src/sr-bot.js       live paper trading
src/sr-backtest.js  full-history backtest, three target modes
src/sr-sweep.js     is the edge wrong, or is the stop just too tight?
src/lab.js          the research lab (below)
src/server.js       localhost:3000 chart viewer, no dependencies
```

## The lab

`npm run lab` throws hundreds of thousands of random trades at the history —
random direction, stop, target and hold limit — records what the market looked
like at each entry, and asks what the profitable ones had in common.

With thirty features and a million trades, some bucket always looks
extraordinary. Two controls are built in for that reason:

- **Holdout** — every finding is re-measured on the last 30% of history, which
  took no part in the search.
- **Shuffle** — the same search is run with outcomes randomly reassigned. Any
  structure it finds is fake by construction, and its strongest result is the
  bar a real one has to clear.

Results render to `reports/lab.html`.

## Risk limits

`src/constants.js` holds absolute ceilings — max risk per trade, a daily loss
circuit breaker, a drawdown kill switch, and a staleness check that blocks new
entries when the data feed goes quiet. They live in code rather than config on
purpose: changing them takes an edit and a commit, not a mistyped number at 2am.

## Running it

Requires Node 20+. No dependencies to install.

```bash
npm run backtest     # full history, train/holdout split
npm run sweep        # stop-width sweep
npm run viewer       # chart at localhost:3000
npm run lab          # random-trade attribution study
npm run bot          # live paper trading
```

The first run downloads candles from Binance's public endpoint and caches them
under `cache/`, so later runs start instantly. Set `EXCHANGE_BASE` if that
endpoint is blocked where you are.

## Status

A research project, not a product. The point of `sr-sweep.js` and the lab's
shuffle control is to be able to tell a real edge from a stop set inside the
noise — including when the answer is that there isn't one.
