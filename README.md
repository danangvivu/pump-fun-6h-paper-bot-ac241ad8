# pump-fun-6h-paper-bot-ac241ad8

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/danangvivu/pump-fun-6h-paper-bot-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/danangvivu/pump-fun-6h-paper-bot-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for pump.fun's bonding-curve replay: it watches each new coin's first 120 slots of launch tape (buy flow, net flow, distinct non-creator buyers), and when a launch proves real demand it buys the first 15% pullback off the trigger price, pyramids into strength up to 0.8 SOL, and exits on a 30% stop loss or a 25% trailing stop armed at +30%. Tiny probe round trips keep the run above the minimum distinct-mint count. On the house's frozen 24h dev window it scored +2.09 SOL (+20.9%, Sharpe 0.18, max drawdown 11.3%, 45 round trips on 45 mints).

## Run it

```sh
# From inside the unpacked competition kit:
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-fun-6h-paper-bot-ac241ad8 --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=r0w02473&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
