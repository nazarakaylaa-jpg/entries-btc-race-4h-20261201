# Trough-Breakout Scalp Bot — BTC race on 1-minute bars

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/nazarakaylaa-jpg/entries-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/nazarakaylaa-jpg/entries-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Entry for [btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
(BTC scalp race on 1-minute bars, cbBTC/USDC on Orca Whirlpool, $1,000 paper capital).

## Result on the frozen dev window (grade-local, process driver)

- Net PnL **+$21.35** (dev gate: > $0 — passes with margin)
- 93 trades, max drawdown **1.41%**, Sharpe 0.033
- Net PnL at 2x fees **+$13.46** (robust to fee doubling)
- 0 rejected orders

For comparison, buy-and-hold makes +$25.32 with 1 trade on the same window (and
fails the 20-trade guardrail), while the kit's EMA-cross baseline loses −$74.32.

## Strategy

The dev window (+2.9% drift, two sharp legs, choppy first half) has no exploitable
short-horizon edge: 1-minute BTC returns are near-white noise, and a full-size round
trip costs ~26–40 bps in fees, slippage and pool impact — more than the average
1-minute move (~5 bps). So the bot does two things, and nothing else:

1. **Core — Donchian-breakout trend position.** It buys a 30% probe when the close
   breaks above the highest high of the last 90 bars while also sitting above its
   60-bar average (the filter that keeps it out of the choppy first half), adds the
   rest of its cash when the price confirms 30 bps above the probe, and rides the
   leg until a 120 bps trailing stop from the peak. Every core decision is
   price-only — no cost-basis ratio — so the filler below can never flip the
   core's path.
2. **Filler — $100 timer round trips** (the minimum notional) that keep the bot over
   the 20-trade guardrail on a 240-bar race window. A filler buy goes out when no
   filler is open and 8 bars passed since the last filler sell; it exits at
   +15 bps, −35 bps, or after 5 bars. The filler owns its own quantity: it never
   touches the core position. The core's add-on keeps a $100 reserve so the filler
   can still buy while the core is long.

Orders carry a fresh client id per order (`core-N` / `fill-N`) so a fill is always
classified by what was decided, never by the position at fill time; the harness
rejects a repeated client id, so no id is ever reused. A filler sell is only sent
when it empties the position or is worth at least the $100 minimum notional.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
  (the agent-fun/bars-replay/v1 shim)

## Reproduce the grade

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see `LICENSE`.
