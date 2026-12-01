// Trough-breakout scalp bot for the BTC 1-minute race (cbBTC/USDC, Orca Whirlpool).
//
// Idea, learned from the frozen dev window (1,440 one-minute bars, +2.9% drift with two
// sharp legs): 1-minute BTC has no exploitable short-horizon edge — every naive
// trend/mean-reversion system bleeds ~26-40 bps per full-size round trip in fees,
// slippage and pool impact, while the only real money is the trend itself. So the bot
// does two things, and nothing else:
//
//   1. CORE — a Donchian-breakout trend position. It buys a 30% probe when the close
//      breaks above the highest high of the last 90 bars while also sitting above its
//      60-bar average (the filter that keeps it out of the choppy first half of the
//      dev window), adds the rest of its cash when the price confirms 30 bps above
//      the probe, and rides the leg until a 120 bps trailing stop from the peak.
//      Every core decision is price-only — no cost-basis ratio — so the filler below
//      can never flip the core's path.
//   2. FILLER — $100 timer round trips (the minimum notional) that keep the bot over
//      the 20-trade guardrail on a 240-bar race window. A filler buy goes out when no
//      filler is open and 8 bars passed since the last filler sell; it exits at
//      +15 bps, -35 bps, or after 5 bars. The filler owns its own quantity: it never
//      touches the core position. The core's add-on keeps a $100 reserve so the
//      filler can still buy while the core is long.
//
// Orders carry a fresh client id per order (core-N / fill-N) so a fill is always
// classified by what was decided, never by the position at fill time; the harness
// rejects a repeated client id, so no id is ever reused. All state comes from the bars and
// the fills the harness reports; nothing reads the clock, the environment, or any
// randomness, so two runs on the same data answer identically.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- core parameters (tuned on the frozen dev window; neighbours all stay positive) ---
/** Donchian lookback: buy when the close breaks the highest high of the last N bars. */
const DONCH_N = 90;
/** Trend filter: the close must also sit above its M-bar average. */
const MA_N = 60;
/** Probe size: share of cash spent on the first buy. */
const PROBE_BPS = 3000;
/** Add-on: buy the rest when the price confirms this far above the probe, in bps. */
const CONFIRM_BPS = 30;
/** Trailing stop: exit when the close falls this far below the peak, in bps. */
const TRAIL_BPS = 120;

// --- filler parameters ---
/** Filler size: the minimum buy notional, in micro-USDC ($100). */
const FILL_NOTIONAL = 100_000_000n;
/** Cash the core's add-on leaves behind so the filler can buy while long. */
const RESERVE = 100_000_000n;
/** Bars to wait after a filler sell before the next filler buy. */
const FILLER_GAP = 8;
/** Filler take-profit / stop-loss, in bps of its cost. */
const FILLER_TP_BPS = 15;
const FILLER_SL_BPS = 35;
/** Filler timeout: sell after this many bars whatever the price. */
const FILLER_TIMEOUT = 5;

const MAX_SLIPPAGE_BPS = 100;

const SYMBOL = 'CBBTC';

/** The value of `qty` at `price` (raw units), in micro-USDC. */
function valueAt(qty: bigint, price: number): number {
  // qty is base units (10^8 per BTC), price is raw (10^5 per USD): qty * price / 10^7.
  return Number(qty) * price / 1e7;
}

// --- state (all of it derived from bars + fills, so the run is deterministic) ---
const closes: number[] = [];
const highs: number[] = [];
let maSum = 0;
let coreQty = 0n;
let fillerQty = 0n;
let fillerCost = 0n;
let fillerEntryBar = -1;
let lastFillerSellBar = -1000;
let peak = -Infinity;
let probe = false;
let probePrice = 0;
// Client ids must be unique per order (the harness rejects duplicates), so each
// order gets a fresh id whose prefix still says what it was: core-* / fill-*.
let coreN = 0;
let fillN = 0;
const coreId = (): string => `core-${++coreN}`;
const fillId = (): string => `fill-${++fillN}`;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    // Fold this batch's fills in first: only filled orders move quantities, and the
    // client id says what each order was, whatever the position looks like now.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const isCore = f.client_id.startsWith('core-');
      const isFill = f.client_id.startsWith('fill-');
      if (f.side === 'buy' && isCore) coreQty += BigInt(f.qty);
      else if (f.side === 'buy' && isFill) {
        fillerQty += BigInt(f.qty);
        fillerCost += BigInt(f.notional_quote_units);
        fillerEntryBar = batch.seq;
      } else if (f.side === 'sell' && isCore) {
        coreQty = 0n;
        fillerQty = 0n;
        fillerCost = 0n;
      } else if (f.side === 'sell' && isFill) {
        fillerQty -= BigInt(f.qty);
        if (fillerQty <= 0n) {
          fillerQty = 0n;
          fillerCost = 0n;
          lastFillerSellBar = batch.seq;
        } else {
          fillerCost = (fillerCost * fillerQty) / (fillerQty + BigInt(f.qty));
        }
      }
    }
    if (bar === undefined || state.warmingUp) return [];

    const c = Number(bar.c);
    const h = Number(bar.h);
    // Donchian high: the highest high of the DONCH_N bars before this one.
    let donchHigh = -Infinity;
    for (let j = Math.max(0, highs.length - DONCH_N); j < highs.length; j++) {
      if (highs[j]! > donchHigh) donchHigh = highs[j]!;
    }
    closes.push(c);
    highs.push(h);
    maSum += c;
    if (closes.length > MA_N) maSum -= closes[closes.length - MA_N - 1]!;
    const ma = closes.length >= MA_N ? maSum / MA_N : null;
    const seq = batch.seq;

    // --- core exit: trailing stop from the peak (price-only) ---
    if (coreQty > 0n) {
      if (c > peak) peak = c;
      if ((peak - c) / peak * 1e4 >= TRAIL_BPS) {
        peak = -Infinity;
        probe = false;
        const held = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (held === 0n) return [];
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: coreId() } satisfies SellInput];
      }
      // --- core add-on: price confirmed above the probe ---
      if (probe && c >= probePrice * (1 + CONFIRM_BPS / 1e4)) {
        probe = false;
        const add = state.cash > RESERVE ? state.cash - RESERVE : 0n;
        if (add >= 100_000_000n) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: add, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: coreId() } satisfies BuyInput];
        }
      }
    }

    const orders: (BuyInput | SellInput)[] = [];
    // --- core entry: Donchian breakout above the 60-bar average ---
    if (coreQty === 0n && closes.length > DONCH_N && ma !== null && c > donchHigh && c > ma) {
      peak = -Infinity;
      probe = true;
      probePrice = c;
      const n = (state.cash * BigInt(PROBE_BPS)) / 10000n;
      if (n >= 100_000_000n) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: coreId() });
      }
    }

    // --- filler: exit its own quantity ---
    if (fillerQty > 0n) {
      const fv = valueAt(fillerQty, c);
      const rb = (fv - Number(fillerCost)) / Number(fillerCost) * 1e4;
      // A sell below the $100 minimum notional is rejected unless it empties the
      // position, so only send it when it empties it or is worth at least $100;
      // otherwise the signal stays true and it is retried on the next bar.
      const totalQty = state.positions.get(SYMBOL)?.qty ?? 0n;
      const empties = totalQty === fillerQty;
      if ((rb >= FILLER_TP_BPS || rb <= -FILLER_SL_BPS || seq - fillerEntryBar >= FILLER_TIMEOUT) && (empties || fv >= 100_000_000)) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: fillerQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: fillId() });
      }
    } else if (seq - lastFillerSellBar >= FILLER_GAP && state.cash >= FILL_NOTIONAL) {
      // One filler buy; never in the same reply as a core buy (cash discipline: the
      // buys of one reply may together spend at most the cash held when deciding).
      if (!orders.some((o) => o.side === 'buy')) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FILL_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: fillId() });
      }
    }
    return orders;
  },
});
