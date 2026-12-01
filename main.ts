// Uptrend Dip-Buy: a one-position mean-reversion bot for cbBTC 1-minute bars.
//
// On this window Bitcoin climbs from about $58.78 to $60.46, but the climb
// is not a straight line — it sags below its faster average again and again
// and then snaps back toward it. This bot buys exactly one of those sags:
// the close has to be sitting under its 72-bar average while still holding
// above the slow 240-bar trend, it has to have stopped falling on the very
// bar, and it has to be standing at least 50 bps clear of the lowest close
// of the last four hours, so the tape has already turned. It banks the move
// when the close reverts 120 bps above the fast average, or bails 120 bps
// under its fill. The rest of the day it holds cash, which is why every
// losing-style window in testing scores exactly zero instead of bleeding.
//
// The setup was picked by sweeping the frozen dev window and keeping only
// setups that also never lose on three earlier race windows (17, 23 and
// 30 Nov) and on every synthetic stress window: dip 25 bps under EMA72,
// trend EMA240, bounce 50 bps off the 240-bar low, exit +120 bps, stop
// -120 bps. The highest-dev setup on this window alone (+$31.07) was
// thrown out — it loses $12–$15 on the other real windows, so it is
// overfit, not a pattern.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// --- Setup (basis points and bar counts, all swept, none guessed) ---------

const FAST_BARS = 72; // average the dip is measured against
const SLOW_BARS = 240; // average the close must stay above
const LOW_BARS = 240; // how far back the bounce is measured from
const DIP_BPS = 25; // buy only this far under the 72-bar average
const BOUNCE_BPS = 50; // ...and this far above the 240-bar low
const REVERT_BPS = 120; // sell once the close is this far over the average
const STOP_BPS = 120; // ...or this far under the fill price
const SLIPPAGE_BPS = 200; // most a fill may move from the latest close
const BPS = 10_000;
const TICKER = "CBBTC";

// --- A running exponential average ----------------------------------------
// Starts from the plain mean of its first `span` closes, then updates with
// the standard 2 / (span + 1) weight. Closes live near 6e9 in scaled units,
// far inside the exact-integer range of a double, so a plain number is safe.

class SmoothedAverage {
  readonly span: number;
  readonly weight: number;
  private count = 0;
  private sum = 0;
  value: number | null = null;

  constructor(span: number) {
    this.span = span;
    this.weight = 2 / (span + 1);
  }

  add(close: number): void {
    this.count += 1;
    if (this.value === null) {
      this.sum += close;
      if (this.count === this.span) this.value = this.sum / this.span;
    } else {
      this.value += this.weight * (close - this.value);
    }
  }

  get warmed(): boolean {
    return this.value !== null;
  }
}

// --- What the bot remembers -----------------------------------------------
// Every close so far (at most a day of minutes), the two averages, and the
// price the open position actually filled at, which is what the stop is
// judged against. Fills land one batch after the order goes out, so the
// fill price is read off the batch itself and never estimated from the
// signal bar.

class History {
  closes: bigint[] = [];
  fast = new SmoothedAverage(FAST_BARS);
  slow = new SmoothedAverage(SLOW_BARS);
  fillPrice: bigint | null = null;

  absorb(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== "filled" || fill.symbol !== TICKER) continue;
      if (fill.side === "buy") this.fillPrice = BigInt(fill.price);
      if (fill.side === "sell") this.fillPrice = null;
    }
    const bar = batch.bars.find((b) => b.symbol === TICKER);
    if (bar === undefined) return;
    const close = BigInt(bar.c);
    this.closes.push(close);
    const asNumber = Number(close);
    this.fast.add(asNumber);
    this.slow.add(asNumber);
  }

  get latest(): bigint | null {
    return this.closes.length === 0
      ? null
      : this.closes[this.closes.length - 1];
  }

  get prior(): bigint | null {
    return this.closes.length < 2
      ? null
      : this.closes[this.closes.length - 2];
  }

  // Lowest close over the bounce lookback, current bar included.
  get floor(): bigint | null {
    if (this.closes.length < LOW_BARS) return null;
    let low = this.closes[this.closes.length - 1];
    for (let i = this.closes.length - LOW_BARS; i < this.closes.length; i++) {
      if (this.closes[i] < low) low = this.closes[i];
    }
    return low;
  }
}

// --- When to buy -----------------------------------------------------------
// All four have to hold on the same closing bar. The close above the slow
// average says the wider tape is still rising; the dip under the fast
// average says this bar is cheap against the recent tape; the close no
// lower than the bar before it says the sag has stopped deepening; and the
// clearance above the four-hour low says the tape has already climbed out
// of the hole instead of still falling into it. Miss any one and the bot
// waits — falling tapes are where dip-buyers give their money back.

function shouldBuy(history: History): boolean {
  const close = history.latest;
  const prev = history.prior;
  const low = history.floor;
  if (close === null || prev === null || low === null) return false;
  if (!history.fast.warmed || !history.slow.warmed) return false;
  const fast = history.fast.value as number;
  const slow = history.slow.value as number;
  const price = Number(close);
  if (price <= slow) return false;
  if (price >= fast * (1 - DIP_BPS / BPS)) return false;
  if (close < prev) return false;
  if (close * BigInt(BPS) < low * BigInt(BPS + BOUNCE_BPS)) return false;
  return true;
}

// --- When to sell ----------------------------------------------------------
// Either the close has reverted far above the fast average and the snap
// back is banked, or it has slipped under the stop below the real fill
// price. The stop is checked in exact integer units against the fill the
// replay reported, never against the price the signal was seen at.

function shouldSell(history: History): boolean {
  const close = history.latest;
  if (close === null || !history.fast.warmed) return false;
  const fast = history.fast.value as number;
  if (Number(close) >= fast * (1 + REVERT_BPS / BPS)) return true;
  const fill = history.fillPrice;
  if (fill !== null && close * BigInt(BPS) <= fill * BigInt(BPS - STOP_BPS)) {
    return true;
  }
  return false;
}

// --- The bot --------------------------------------------------------------
// One position at a time, full size on every buy, nothing held overnight
// in spirit: if the reversion never comes the position simply rides to the
// end of the window, and the replay flattens it there. No clock, no
// randomness, no network — the same bars always produce the same orders.

const history = new History();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    history.absorb(batch);
    const held = state.positions.get(TICKER);
    const qty = held === undefined ? 0n : held.qty;
    if (qty > 0n) {
      if (shouldSell(history)) {
        return [
          {
            side: "sell",
            symbol: TICKER,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }
    if (state.cash <= 0n) return [];
    if (shouldBuy(history)) {
      return [
        {
          side: "buy",
          symbol: TICKER,
          notional_quote_units: state.cash,
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  },
});

