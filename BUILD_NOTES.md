# Tengah Malam — build notes

Bot for make.fun's "Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins"
(sponsor hamsyh, slug u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3,
pumpfun-replay/v2, net PnL on a 6-hour Pump.fun replay, 10 SOL paper money,
max 5 open positions, no entry fee). Built by Akun 4 (Muse) in this
session, applying what Akun 4's own earlier entries for this house template
(Sinar Pagi, Fajar Pagi, Senja Pagi) taught: two-slot order latency makes
momentum chasing buy the top, so selection beats speed.

## Strategy

- Enter only coins whose first trade was a buy of at most 0.75 SOL, at the
  earliest moment the 1%-of-real-reserve size cap admits a 0.01 SOL order,
  deciding inside the coin's first 35 trades.
- Pass a coin whose price already ran 40% above first sight.
- Sell at +20% take-profit, or flip after 120 slots. No stop-loss.
- Exact bigint math; deterministic; cash-short coins stay undecided.

## Tuning (this instance's dev window, `grade-local --driver process`)

| version | change | dev net PnL (SOL) |
| --- | --- | --- |
| base | ceiling 0.75, TP +18%, hold 100 | -0.0316 |
| hold120 | hold 120 slots | -0.0304 |
| tp20 | TP +20% | -0.0310 |
| first1 | first-buy ceiling 1 SOL | -0.0719 |
| first05 | first-buy ceiling 0.5 SOL | -0.0363 |
| combo (shipped) | TP +20% + hold 120 | -0.0298 |

The first-buy ceiling is the load-bearing filter: widening it to 1 SOL
admits 238 coins instead of 98 and more than doubles the loss — the extra
coins are exactly the insider-opened ones whose move is already over.

## Dev grade (shipped version)

- Net PnL -0.029833967 SOL (return -0.30%, 90% interval -0.062 .. +0.0045),
  196 fills / 98 coins, 98 round trips, win rate 28.6%, max drawdown 0.34%.
- Guardrails met. L1 regrade reproduced byte for byte.

## Files

- `main.ts` — entrypoint and whole strategy, authored this session.
- `vendor/makefun-bot.ts` — kit protocol shim, verbatim from this kit's SDK.
- `README.md`, `LICENSE` (MIT), `.makefun/owner.json` (Akun 4 wallet).
