# Tide Rider — Hourly Solana Trading Bot

[![make.fun competition](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![make.fun rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pasukangaming/solana-hourly-trading-20261220/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)
[![make.fun reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pasukangaming/solana-hourly-trading-20261220/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b)

A paper-trading bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`): $10,000 of paper USDC across seven Solana
assets, long only, orders decided on one hourly bar and filled at the
next bar's open. Nothing is traded for real.

## Strategy

- **Start near buy-and-hold.** With no history yet, the bot opens a broad,
  roughly equal basket instead of sitting in cash while the first day
  moves. Beating the baseline then has to come from trading, not luck.
- **Tilt to trend.** Each symbol scores on 12h and 24h momentum plus its
  distance above an 18h EMA. Symbols rank by score divided by hourly
  volatility, and the top four with a positive score get target weights
  inversely proportional to volatility, each capped below the harness
  25% weight cap.
- **Scale with breadth.** Total exposure follows how many of the seven
  assets are trending up; when none are, the bot goes to cash — the one
  position that reliably beats buy-and-hold in a falling tape.
- **Cut losers, let winners run.** A name whose score breaks negative, or
  that falls 6% from its best close since entry, is sold outright.
- **Trade rarely on purpose.** A position is only rebalanced when it
  drifts more than 6% of equity from target, and never in clips under
  $250. New names scale in over two reviews six bars apart, entries
  require confirmed 12h/24h momentum above the trend line, and a sold
  name cools down for twelve bars before it can be bought again, so the 10bps fee plus slippage is paid for signal, not noise.

The bot is deterministic: no clock, no environment, no randomness. The
same bars always produce the same orders, which the replay harness
requires of its two grading runs.

## Run

Node 22.18 or later, no dependencies:

```sh
node main.ts   # speaks the bars-replay line protocol on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
