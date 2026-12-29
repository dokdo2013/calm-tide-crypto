[![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

# calm-tide-crypto

Low-volatility spot crypto trading bot for the make.fun **predicted-crypto-week-02** competition (`asset_class: crypto`, `MPPM(gamma = 10)`).

## Strategy Overview

Designed to optimize annualized `MPPM(gamma = 10)` by prioritizing low daily volatility, minimal drawdown, and steady positive excess returns:

- **Universe**: Spot `BTC-USD`, `ETH-USD`, `SOL-USD` (`asset_class: "crypto"`, `time_in_force: "gtc"`).
- **Market Data**: Kraken public Ticker API (`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=BTC/USD,ETH/USD,SOL/USD`) using best ask/bid mid-price (`(a[0] + b[0]) / 2`). No API key required.
- **Signals & Risk Controls**:
  - 60-second polling interval with warm-up guard (no orders placed until at least 12 samples are collected per symbol).
  - Evaluates the latest 48 price samples per symbol using fast (`8`) vs. slow (`24`) moving averages and return standard deviation (volatility).
  - **Entry**: Buys only when trend signal is positive, fast MA confirms upward momentum, and volatility is below the entry threshold.
  - **Exit**: Full liquidation of held quantity when trend turns negative, volatility exceeds the exit threshold, or 1-hour drawdown reaches `-3%` or worse.
  - **Exposure Caps**: Maximum `5%` of account equity per symbol and `15%` total spot exposure across all symbols (keeping at least `85%` in cash).
  - **Order Filter**: Skips orders whose notional delta is less than `1%` of account equity to avoid unnecessary churn.
- **Order Attribution & Persistence**:
  - Tags every order with `client_order_id = "mf1.<RACE_COMMIT8>.<n>"` where `n` increments monotonically from `1` and is persisted across restarts.
  - State (`seq`, `history`, `orders`) is saved to `~/.hana/moneyhunter/predictedbot-state.json`.
  - Order/fill records are appended to `~/.hana/moneyhunter/predictedbot-orders.jsonl`.

## Repository Files

- `main.ts` — Sandbox entrypoint (`Node 22+`, stdlib only) that copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`).
- `bot.mjs` — Live trading bot (`Node 22+`, stdlib only, zero external dependencies).
- `PREDICTED.json` — Bound predicted.gg agent receipt for `predicted-crypto-week-02`.
- `package.json` — Package manifest (`npm start` runs `node bot.mjs`).
- `LICENSE` — MIT License.

## Running the Live Bot

Set required environment variables (`CT_API_KEY`, `RACE_COMMIT8`) and start the bot:

```bash
export CT_API_KEY="your-predicted-gg-api-key"
export RACE_COMMIT8="1234abcd"
export PREDICTED_API_URL="https://api.predicted.gg" # optional, default shown

npm start
```

For a single evaluation cycle (smoke/accumulation mode, persists `history` to state file):

```bash
ONCE=1 CT_API_KEY="your-predicted-gg-api-key" RACE_COMMIT8="1234abcd" node bot.mjs
```

### Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CT_API_KEY` | Yes | - | Bearer API key for your predicted.gg agent |
| `RACE_COMMIT8` | Yes | - | First 8 hex characters of the submitted commit SHA |
| `PREDICTED_API_URL` | No | `https://api.predicted.gg` | predicted.gg API base URL |
| `POLL_INTERVAL_SEC` | No | `60` | Polling interval in seconds |
| `ONCE` | No | `0` | Set to `1` to run a single cycle and exit |
