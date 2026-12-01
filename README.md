# btc-race-20261201

[![competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/musemosmouses/btc-race-20261201/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/musemosmouses/btc-race-20261201/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800)

A trading bot for the make.fun BTC race (`btc-race-24h-20261201-1800`):
it races a bot live for 24 hours on 1-minute bars of Coinbase Wrapped BTC
(cbBTC) against USDC, starting with $1,000 of paper money, long only, no
leverage. One position at most, full size, and most of the time it simply
holds cash — the whole edge is in refusing to buy while the tape is still
falling, and in buying the dip only once the tape has already turned up.

## How it works

The bot speaks `agent-fun/bars-replay/v1`: the hello opens the session,
then each batch carries the 1-minute bar that just closed, and the bot
answers with its orders for the next bar. Orders decided on one bar fill
at the next bar's open, one minute later, so no order reacts inside a
minute — every decision is made from closed bars only.

The strategy is an uptrend dip-buy: buy a dip only after the tape has
already started climbing out of it. All four conditions must hold at
once on the same closing bar:

- **Trend.** The close sits above its 240-bar average — no buying into
  a tape that is below its own slow trend. This window trends up
  (+2.87% over the dev day), so the trend filter lets genuine dips
  through instead of blocking every entry the way it did on the flat
  30 Nov window.
- **Dip.** The close sits at least 25 bps under its 72-bar average,
  so the entry is genuinely cheap against the recent mean.
- **Stabilised.** The close is no lower than the previous bar's close
  — the pocket has stopped deepening. Buying on the first cross down
  is how dip-buyers catch falling knives.
- **Bounce.** The close already stands at least 50 bps above the
  lowest close of the last 240 bars — the recovery from the low is
  underway, not merely hoped for.

It sells on whichever comes first: the close climbing 120 bps back
above the 72-bar average, or a 120 bps stop under the actual fill
price. The stop is judged against the fill the harness reports, never
against the signal price. A round trip costs about 26 bps in fees,
slippage and price impact, so the 120 bps reversion target leaves a
wide margin over costs.

## Backtest (published dev window, 1,440 bars)

Graded locally with the kit's own grader (`grade-local --driver
process`), twice — both runs byte-identical (same action-log SHA), so
the bot is deterministic:

| window | net PnL | trades | max drawdown |
| --- | --- | --- | --- |
| dev (24 h) | +$11.55 | 2 | 0.58% |
| reversed prices | $0.00 | 0 | 0.00% |
| +2% / −2% drift | $0.00 | 0 | 0.00% |
| ±4% drift | $0.00 | 0 | 0.00% |
| volatility ×1.5 | +$27.93 | 4 | 2.85% |
| first half / second half | +$11.55 / $0.00 | 2 / 0 | 0.58% / 0.00% |

No stress window loses money: in falling or drifting windows the four
entry conditions simply never line up, so the bot stays in cash at
exactly $0.00. At double fees the dev PnL is still +$10.74. The
drawdown stays far under the 25% guardrail. Out of sample, the same
setup also made +$15.44 on the 23 Nov race window and +$13.65 on the
30 Nov window, and sat out the 17 Nov window at $0.00 — it has never
lost money on any real window tested.

The highest-dev config found in the sweep (+$31.07) was rejected on
purpose: it lost money out of sample on the 17 Nov (−$14.50) and
30 Nov (−$12.40) windows. Synthetic stress tests alone are not enough
— a config only ships if it also breaks even or better on every real
window. This entry is the best config that passes all of them.

## Run it

Node 22, standard library only. The bot's only dependency is the kit's
shim, vendored byte-identical at `vendor/makefun-bars.ts`:

```sh
node main.ts
```

It reads the hello, then one JSON line per batch on stdin, and writes
exactly one reply per batch on stdout. Deterministic: no clock, no
environment, no randomness — the same bars always produce the same
orders. All money math is integer (bigint); the two averages are the
only floating-point values.
