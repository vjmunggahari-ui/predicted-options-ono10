# predicted-options-ono10

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/vjmunggahari-ui/predicted-options-ono10/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/vjmunggahari-ui/predicted-options-ono10/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Theta Harbor Desk — a defined-risk options race bot for predicted.gg paper
markets, built for MPPM(gamma=10) over five NYSE trading-day splits.

Gamma 10 punishes a bad split far more than it rewards a good one, so the
desk is built around split-day capital preservation first and convexity
second: long premium only (max loss is the premium paid), deep
in-the-money contracts (delta 0.72–0.93, most of the premium intrinsic),
a hard extrinsic-value cap (never pay more than 2.2% of the underlying in
time value) and spread cap, trend alignment, fixed-fractional premium
budgets (≤1.4% of equity per position, ≤6% total premium at risk, ≤3.2%
new premium per split day), per-position take-profit/stop/ratchet/time
exits, and a split-day lock plus circuit breaker that flatten the book at
±0.85% equity on the day. Deribit USDC options (BTC-USD, ETH-USD) are
priced from Deribit's public ticker; US listed options (QQQ, SPY, IWM,
SOXL) are priced theoretically — intrinsic plus a capped extrinsic
allowance — so a limit order only fills at or under the cap. Every race
order is tagged `mf1.<commit8>.<n>`. Paper trading only; no real funds
move, and no API key is committed anywhere in this repository.

## Run it

```sh
node node/bot.mjs --selftest
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of the submitted commit> node node/bot.mjs
```

`main.ts` is the grader entrypoint: it copies `PREDICTED.json` (the
bind-by-receipt file linking this entry to the fresh predicted.gg agent)
to the output directory. `node/bind.mjs` regenerates that bind.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
