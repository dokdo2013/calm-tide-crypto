[![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard)
[![reward](https://make.fun/badge/predicted-crypto-week-02/dokdo2013/calm-tide-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

# calm-tide-crypto (v4)

Cross-sectional crypto perpetual momentum-reversal trading bot (`calm-tide-reversal`) for the make.fun **predicted-crypto-week-02** competition (`asset_class: crypto`).

## v4 Strategy Architecture

Unlike the high-turnover v3 spot rebalancer, v4 trades a low-frequency, bracketed **perpetual futures** strategy on `predicted.gg` with zero external dependencies (Node.js 22+ standard library only).

### Universe (10 Perpetuals, `asset_class: "crypto"`)

| Symbol | Coin | Qty Decimals | Min Qty |
| --- | --- | --- | --- |
| `BTC-PERP.HYPERLIQUID` | `BTC` | 5 | `0.00001` |
| `ETH-PERP.HYPERLIQUID` | `ETH` | 4 | `0.0001` |
| `SOL-PERP.HYPERLIQUID` | `SOL` | 2 | `0.01` |
| `XRP-PERP.HYPERLIQUID` | `XRP` | 0 | `1` |
| `DOGE-PERP.HYPERLIQUID` | `DOGE` | 0 | `1` |
| `ADA-PERP.HYPERLIQUID` | `ADA` | 0 | `1` |
| `NEAR-PERP.HYPERLIQUID` | `NEAR` | 1 | `0.1` |
| `UNI-PERP.HYPERLIQUID` | `UNI` | 1 | `0.1` |
| `HYPE-PERP.HYPERLIQUID` | `HYPE` | 2 | `0.01` |
| `ZEC-PERP.HYPERLIQUID` | `ZEC` | 2 | `0.01` |

### Core Mechanics

1. **Market Data (Hyperliquid Public API)**:
   - Every cycle calls `POST /info` (`{"type":"metaAndAssetCtxs"}`) for live `midPx` prices.
   - Entry signal evaluation fetches closed 1-hour candles (`candleSnapshot`, trailing 40h window, filtered strictly before the current UTC hour boundary) per coin. Coins failing data checks are excluded from that cycle's ranking.
2. **Daily UTC `00:xx` Entry Window**:
   - Entries are evaluated only when `UTC hour === 0`, all open `legs` are flat, and no entry has already been opened on the current UTC date (`lastEntryDay`).
   - Each candidate is ranked descending by trailing return `r = close[last] / close[last - LOOK_HOURS] - 1` (`LOOK_HOURS = 12`).
   - Momentum reversal: the top-ranked coin (strongest 12h move) with `|r| >= MIN_MOM` is targeted **short** (`dir = -1`), and the bottom-ranked distinct coin with `|r| >= MIN_MOM` is targeted **long** (`dir = 1`).
3. **2.0x Gross Sizing & 25% Equity Slicing**:
   - Total target exposure is `equity * GROSS_LEV` (default `2.0x`) split evenly across active target legs.
   - Orders are submitted sequentially in slices capped at `equity * ORDER_SLICE_FRAC` (default `25%` of equity per order), floored to each symbol's `qtyDecimals` and skipping amounts below `minQty`.
   - Orders carry monotonic `client_order_id = "mf1.<RACE_COMMIT8>.<seq>"`.
4. **Bracket & Time Exits (Every Cycle, Before Entry)**:
   - Each active leg is checked against live `midPx`:
     - **Take Profit**: `+4.0%` (`TAKE_PROFIT = 0.04`)
     - **Stop Loss**: `-1.5%` (`STOP_LOSS = 0.015`)
     - **Max Hold**: `48` hours (`MAX_HOLD_HOURS = 48`)
   - Exit orders use `position_effect: "close"` with the opposite side and full position size verified via `GET /v1/positions`. Missing symbols on `/v1/positions` are pruned as stale.

## State & Persistence

- **State file (`STATE_PATH`)**: `~/.hana/moneyhunter/predictedbot-reversal-state.json` (`seq`, `orders`, `legs`, `lastEntryDay`), written atomically via temp file + rename.
- **Order log (`ORDERS_LOG`)**: `~/.hana/moneyhunter/predictedbot-reversal-orders.jsonl` (append-only JSONL).

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `CT_API_KEY` | Yes | - | Bearer token for predicted.gg API |
| `RACE_COMMIT8` | Yes | - | 8-character hex commit prefix for `client_order_id` |
| `PREDICTED_API_URL` | No | `https://api.predicted.gg` | predicted.gg API base URL |
| `HYPERLIQUID_API_URL` | No | `https://api.hyperliquid.xyz/info` | Hyperliquid info endpoint |
| `POLL_INTERVAL_SEC` | No | `300` | Poll interval in seconds (minimum `30`) |
| `STATE_PATH` | No | `~/.hana/moneyhunter/predictedbot-reversal-state.json` | Atomic JSON state path |
| `ORDERS_LOG` | No | `~/.hana/moneyhunter/predictedbot-reversal-orders.jsonl` | Order JSONL log path |
| `ONCE` | No | `0` | Set to `1` to run a single cycle and exit |
| `GROSS_LEV` | No | `2.0` | Total gross leverage across target legs |
| `TAKE_PROFIT` | No | `0.04` | Per-leg take-profit fraction |
| `STOP_LOSS` | No | `0.015` | Per-leg stop-loss fraction |
| `LOOK_HOURS` | No | `12` | Trailing 1h candle lookback for return ranking |
| `MAX_HOLD_HOURS` | No | `48` | Maximum hold duration in hours |
| `MIN_MOM` | No | `0.01` | Minimum absolute return threshold for entry |
| `ORDER_SLICE_FRAC` | No | `0.25` | Maximum equity fraction per single entry order |

## Running

```bash
export CT_API_KEY="your-api-key"
export RACE_COMMIT8="abcd1234"
npm start
```

Single-cycle smoke test:

```bash
ONCE=1 CT_API_KEY="your-api-key" RACE_COMMIT8="abcd1234" node bot.mjs
```

## Repository Files

- `main.ts` — Sandbox entrypoint copying `PREDICTED.json` to `MAKEFUN_OUTPUT_DIR`.
- `bot.mjs` — Live v4 perpetual trading bot (Node 22+ stdlib only).
- `PREDICTED.json` — Bound predicted.gg agent receipt (`calm-tide-reversal`).
- `package.json` — Package manifest (`npm start` runs `node bot.mjs`).
- `LICENSE` — MIT License.
