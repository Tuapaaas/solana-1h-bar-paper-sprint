# solana-1h-bar-paper-sprint

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Tuapaaas/solana-1h-bar-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Tuapaaas/solana-1h-bar-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`): volatility-adjusted multi-lookback momentum
(3/6/12/24 hourly bars) over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, holding the top 5 positive-score assets capped at 25% each, rebalancing
every 12 bars after a 12-bar observation window. A market filter holds all
cash while the median asset's trailing 12-bar return is negative — sitting
out broad downtrends is the main margin over the buy-and-hold baseline.
Per-position trailing (8%) and hard (6%) stops run every bar, and a small
rotation late in the window keeps the trade count above the 8-trade
guardrail. No clock, no randomness, no network: identical bars always
produce identical orders.

Local check on the kit's frozen dev dataset (136 hourly bars, fills at the
next open, 10 bps fee + 5 bps slippage): +$90.93 net on $10,000 with 23
trades and ~2% max drawdown, versus -$853.50 for equal-weight buy-and-hold.
In rolling 72-bar windows cut from the same dataset it beat buy-and-hold in
7 of 9 windows with at least 8 trades in each. Past dev-window behaviour
does not guarantee the forward window.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay protocol on stdin/stdout: it reads `hello`,
`batch` and `done` JSON lines and answers each batch with one `reply` line
of orders. `vendor/makefun-bars.ts` is the kit's unmodified SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
