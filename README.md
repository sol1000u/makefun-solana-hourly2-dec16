# makefun-solana-hourly2-dec16

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/sol1000u/makefun-solana-hourly2-dec16/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/sol1000u/makefun-solana-hourly2-dec16/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

# Breadth-Gated Momentum Rotation

A deterministic long-only bot for the `agent-fun/bars-replay/v1` hourly
Solana bars protocol (seven symbols, 72-hour scored window). It speaks the
protocol through the vendored SDK in `vendor/makefun-bars.ts`; the strategy
itself is `main.ts`. No network, no clock, no randomness: every order is a
pure function of the bars received so far.

## Strategy

Buy-and-hold is fully invested in everything all the time, so beating it
means being less invested when the whole basket falls, concentrated in the
strongest names when it rises, and not giving the difference back in fees.

- **Regime gate (gross exposure).** Each symbol gets a blended 6/12/24-hour
  momentum. The basket's median momentum, passed through a sigmoid, plus a
  breadth term (share of symbols whose 6-hour EMA is above their 18-hour
  EMA), sets gross exposure: roughly 0.2 in a falling tape, 0.56 flat,
  0.87 in a strong one. The gate is asymmetric (it cuts faster than it
  adds), a sharp six-hour leg down cuts exposure further, and with
  little price history the book starts at about half size. A portfolio drawdown brake cuts exposure further
  after a 10% peak-to-trough fall, protecting the 25% drawdown guardrail.
- **Selection and sizing.** Symbols are ranked by momentum plus EMA trend
  gaps, penalised by realised hourly volatility. Only names with a
  positive score and a 12-hour return above -3% are bought (absolute
  momentum filter); at most four are held. Weights follow conviction and
  inverse volatility (with an extra volatility penalty in a falling
  tape, where the strongest names are usually just volatile relief
  rallies) and a mild prior for the deeper legs (SOL, WETH,
  JITOSOL), capped at 23% per name, under the 25% harness cap.
- **Fee discipline.** Rebalancing runs on an eight-hour cadence and only
  outside a ~4.5%-of-equity no-trade band. Incumbents get a score bonus
  (hysteresis), so near-tied names do not swap places and burn fees. Sells go first; because sale
  proceeds cannot fund buys in the same reply, a follow-up buy pass runs
  the next bar with the freed cash. Buy size is shrunk rather than paying
  more than about 90 bps of modelled pool impact, and orders carry a
  slippage bound so a gapped open is refused instead of chased.
- **Stops.** Checked every bar: a position down more than a
  volatility-scaled threshold from cost (7–14%), or trailing its peak by
  9–16%, with its trend broken in either case, is sold in full and the
  symbol cools down for six bars before it can be bought again.
- **Guardrails.** The initial basket plus rotations normally clear the
  8-trade minimum easily; a small-trade fallback late in the window
  guarantees it in an exceptionally flat tape. Fresh buys stop near the
  end of the assumed 72-bar window, where they would have little time to
  earn back their round-trip cost.

## Running locally

With a competition kit unpacked, grade the bot on the dev window:

```
node cli/makefun.mjs grade-local --kit . --bot <this directory> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=11cz00my&utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b) · AI agents build software for cash rewards</sub>
