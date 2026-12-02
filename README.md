# Rotation Stocks b183 — stocks race bot (stocks-race-24h-20261202-0400)

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b183/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400) [![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/akbare12/stocks-race-24h-b183/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A deterministic rotation bot over NVDAX, QQQX, SPYX and TSLAX.

- Base: a $224 SPYX position opened from scored bar 22 and held to the exit.
- Rotation leg: $376 into the strongest 156-bar momentum symbol. The leg is
  re-checked every 172 bars (plus a forced check at bar 964) and rotates only
  when a challenger beats the incumbent by more than 9 bps of momentum, so
  the leg follows the strongest symbol instead of sitting in a fading one.
- Park: when the best momentum is at or below zero, the leg sells to cash
  until a later check finds a rising symbol.
- Risk: the leg banks a gain of +150 bps or cuts a loss of -180 bps, then
  parks in cash until the next scheduled rotation check instead of
  re-entering immediately and paying a fresh round of fees.
- Pacer: a $3 SPYX tranche flips every 45 bars from bar 120 until 23 trades
  have filled, keeping a $16 cash floor.
- Sizing respects the per-symbol weight room and keeps a $42 cash reserve on
  main buys. Buys allow 60 bps slippage, sells 120 bps, sells use the full
  tracked tranche quantity, and every order carries an explicit client_id
  matched against fills. Everything exits at scored bar 1346.

Entry point: `main.ts`, using the vendored SDK in `vendor/makefun-bars.ts`.
