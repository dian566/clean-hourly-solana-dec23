# Tidegate — Clean Hourly Solana Paper Bot

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/dian566/clean-hourly-solana-dec23/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/dian566/clean-hourly-solana-dec23/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-06360413?utm_source=github&utm_medium=readme&utm_campaign=makefun)

A deterministic hourly paper-trading bot for the make.fun
`solana-bars-1h` benchmark: seven Solana names, 72 forward hourly bars,
ranked by net PnL against a buy-and-hold baseline.

## Strategy

Cash is the default position. Capital is only rented to the market when
the tide is measurable:

- **Snapback** — a name washed out over 18 bars (z-score ≤ −1.55,
  RSI ≤ 42) whose last bar stopped falling; a second tranche only if it
  washes out a further leg.
- **Trend pullback** — an uptrend name (EMA6 > EMA18) pulling back to its
  fast average while at least 43% of the universe is up over 12 bars.
- **Sizing** — volatility-scaled tranches, ≤18.5% per name, ≤68% total
  exposure, orders shrunk when modelled pool impact exceeds ~35 bps.
- **Exits** — bank half at +3.2%, bank all at +6.8%, 1.8-point trailing
  giveback, −6.5% stop, 34-bar stale exit, 9% drawdown brake on new
  risk, hard flatten at 16% drawdown or near the window's end.
- **Guardrail** — a late-window minimum-trade guard rents the strongest
  names in small size if clean setups never appeared.

No clock, no randomness, no network: two runs produce identical orders.

## Run

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol via the vendored
shim in `vendor/makefun-bars.ts` (Node 22+).
