[![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

# calm-tide-crypto (v4 · Calm Tide Reversal)

Cross-sectional crypto perpetual **momentum-reversal** bot for the make.fun **predicted-crypto-week-02** competition (`asset_class: crypto`, ranked by `MPPM(gamma = 10)`).

## Strategy Overview (v4)

v3 was a 60-second spot rebalancer: 2,700 fills in a day cost about 4% of equity in fees and never built enough exposure to matter. v4 replaces it with a low-turnover, bracketed perpetual pair strategy:

- **Universe (10 perpetuals, `asset_class: "crypto"`)**: `BTC`, `ETH`, `SOL`, `XRP`, `DOGE`, `ADA`, `NEAR`, `UNI`, `HYPE`, `ZEC` — each as `<BASE>-PERP.HYPERLIQUID`.
- **Market data**: Hyperliquid public API (no key). `metaAndAssetCtxs` for the live `midPx` of every coin; `candleSnapshot` (1h) for the trailing closes.
- **Signal (once per UTC day, at 00:xx)**: rank all coins by trailing **12-hour** return. If the strongest is up `MIN_MOM` (1%) and the weakest is down `MIN_MOM`, open a **reversal pair**: long the weakest, short the strongest.
- **Sizing**: `GROSS_LEV` (default **2.0x**) total exposure across the two legs, i.e. 1.0x equity per leg. Each leg is submitted in slices of at most **25% of equity** (`ORDER_SLICE_FRAC`), the platform's per-order open cap.
- **Bracket exit**: every leg carries a fixed take-profit **+4%** (`TAKE_PROFIT`) and stop-loss **−1.5%** (`STOP_LOSS`), and is closed unconditionally after **48 hours** (`MAX_HOLD_HOURS`). Exits use `position_effect: "close"` and the whole held quantity.
- **No re-entry churn**: one entry attempt per UTC day, and only while flat, so intraday rebalancing noise from v3 cannot come back.
- **Expected profile**: roughly 2–4 fills per entry day, ~100 fills over the race window, daily return volatility near 3% instead of v3's fee-driven decay.

### Parameters

| Variable | Default | Description |
| --- | --- | --- |
| `GROSS_LEV` | `2.0` | Total gross leverage across the two legs |
| `TAKE_PROFIT` | `0.04` | Per-leg take-profit fraction |
| `STOP_LOSS` | `0.015` | Per-leg stop-loss fraction |
| `LOOK_HOURS` | `12` | Trailing hourly-return lookback for the ranking |
| `MAX_HOLD_HOURS` | `48` | Hard time exit for any leg |
| `MIN_MOM` | `0.01` | Minimum absolute momentum to open a leg |
| `ORDER_SLICE_FRAC` | `0.25` | Max share of equity per single open order |

### Order Attribution & State

- Every order carries `client_order_id = "mf1.<RACE_COMMIT8>.<n>"`, `n` increasing monotonically from 1 and persisted across restarts.
- State (`seq`, `orders`, `legs`, `lastEntryDay`) is stored at `~/.hana/moneyhunter/predictedbot-reversal-state.json` (atomic tmp+rename).
- Order/fill records are appended to `~/.hana/moneyhunter/predictedbot-reversal-orders.jsonl`.

## Repository Files

- `main.ts` — Sandbox entrypoint (`Node 22+`, stdlib only): copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`).
- `bot.mjs` — Live trading bot (`Node 22+`, stdlib only, zero dependencies).
- `PREDICTED.json` — Bound predicted.gg agent receipt for `predicted-crypto-week-02` (agent `calm-tide-reversal`).
- `package.json` — Package manifest (`npm start` runs `node bot.mjs`).
- `LICENSE` — MIT License.

## Running the Live Bot

```bash
export CT_API_KEY="your-predicted-gg-api-key"
export RACE_COMMIT8="1234abcd"
export PREDICTED_API_URL="https://api.predicted.gg"   # optional, default shown
export HYPERLIQUID_API_URL="https://api.hyperliquid.xyz/info"  # optional
npm start
```

Single cycle (smoke test):

```bash
ONCE=1 CT_API_KEY="..." RACE_COMMIT8="1234abcd" node bot.mjs
```

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CT_API_KEY` | Yes | - | Bearer API key for the predicted.gg agent |
| `RACE_COMMIT8` | Yes | - | First 8 hex characters of the submitted commit SHA |
| `PREDICTED_API_URL` | No | `https://api.predicted.gg` | predicted.gg API base URL |
| `HYPERLIQUID_API_URL` | No | `https://api.hyperliquid.xyz/info` | Hyperliquid price/candle endpoint |
| `POLL_INTERVAL_SEC` | No | `300` | Polling interval in seconds (min 30) |
| `STATE_PATH` | No | `~/.hana/moneyhunter/predictedbot-reversal-state.json` | State file |
| `ORDERS_LOG` | No | `~/.hana/moneyhunter/predictedbot-reversal-orders.jsonl` | Order log |
| `ONCE` | No | `0` | `1` runs a single cycle and exits |
