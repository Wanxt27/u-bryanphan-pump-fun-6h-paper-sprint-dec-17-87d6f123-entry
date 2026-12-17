# Arus Senja — broad-crowd momentum, mechanical exits

Entry for [Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) on make.fun.

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Wanxt27/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Wanxt27/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123-entry/reward.svg)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness. It buys
coins whose bonding curve already holds a deep real SOL reserve while a broad
crowd of distinct recent buyers is still pushing the price up, plus a small
capped filler tier so the 20-coin round-trip guardrail stays fed. Exits are
mechanical: take-profit, stop-loss, a trailing give-back once a position has
run, a time stop, and a stale-coin exit. No clock, no randomness — decisions
come from batch data alone, so two runs produce identical action logs.

`main.ts` is the entrypoint; `vendor/makefun-bot.ts` is the kit SDK.
