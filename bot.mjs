// Calm Tide Reversal v4: cross-sectional crypto perpetual momentum-reversal bot
// for make.fun predicted-crypto-week-02 (Node 22+, stdlib only).
//
// Core idea: at the UTC 00:00 daily window, rank the 10 eligible perpetuals by
// their trailing 12h return and take the two extremes as a short-horizon
// reversal pair, long the weakest and short the strongest. Each leg is
// bracketed with a fixed take-profit (+4%) and stop-loss (-1.5%), closed at
// max 48h, so the strategy never churns every minute and never holds an
// open-ended position. Orders are sliced at 25% of equity each (platform cap).

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const UNIVERSE = [
  { symbol: 'BTC-PERP.HYPERLIQUID', coin: 'BTC', decimals: 5, minQty: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', coin: 'ETH', decimals: 4, minQty: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', coin: 'SOL', decimals: 2, minQty: 0.01 },
  { symbol: 'XRP-PERP.HYPERLIQUID', coin: 'XRP', decimals: 0, minQty: 1 },
  { symbol: 'DOGE-PERP.HYPERLIQUID', coin: 'DOGE', decimals: 0, minQty: 1 },
  { symbol: 'ADA-PERP.HYPERLIQUID', coin: 'ADA', decimals: 0, minQty: 1 },
  { symbol: 'NEAR-PERP.HYPERLIQUID', coin: 'NEAR', decimals: 1, minQty: 0.1 },
  { symbol: 'UNI-PERP.HYPERLIQUID', coin: 'UNI', decimals: 1, minQty: 0.1 },
  { symbol: 'HYPE-PERP.HYPERLIQUID', coin: 'HYPE', decimals: 2, minQty: 0.01 },
  { symbol: 'ZEC-PERP.HYPERLIQUID', coin: 'ZEC', decimals: 2, minQty: 0.01 },
];

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

const DEFAULT_API_URL = 'https://api.predicted.gg';
const DEFAULT_HYPERLIQUID_URL = 'https://api.hyperliquid.xyz/info';
const DEFAULT_POLL_SEC = 300;

const GROSS_LEV = Number(process.env.GROSS_LEV) || 2.0;
const TAKE_PROFIT = Number(process.env.TAKE_PROFIT) || 0.04;
const STOP_LOSS = Number(process.env.STOP_LOSS) || 0.015;
const LOOK_HOURS = Math.max(1, Math.floor(Number(process.env.LOOK_HOURS) || 12));
const MAX_HOLD_HOURS = Number(process.env.MAX_HOLD_HOURS) || 48;
const MIN_MOM = Number(process.env.MIN_MOM) || 0.01;
const ORDER_SLICE_FRAC = Number(process.env.ORDER_SLICE_FRAC) || 0.25;

const DATA_DIR = join(homedir(), '.hana', 'moneyhunter');
const DEFAULT_STATE_PATH = join(DATA_DIR, 'predictedbot-reversal-state.json');
const DEFAULT_ORDERS_LOG_PATH = join(DATA_DIR, 'predictedbot-reversal-orders.jsonl');
const MAX_STORED_ORDERS = 500;
const CANDLE_LOOKBACK_MS = 40 * 3600 * 1000;

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function resolvePaths() {
  return {
    statePath: process.env.STATE_PATH?.trim() || DEFAULT_STATE_PATH,
    ordersLogPath: process.env.ORDERS_LOG?.trim() || DEFAULT_ORDERS_LOG_PATH,
  };
}

export function floorToDecimals(value, decimals) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const factor = 10 ** decimals;
  return Math.floor(value * factor + 1e-12) / factor;
}

function formatQty(qty, decimals) {
  return qty.toFixed(decimals);
}

function loadState(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const empty = { seq: 0, orders: [], legs: {}, lastEntryDay: null };
  if (!existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const legs = {};
    if (parsed?.legs && typeof parsed.legs === 'object') {
      for (const [symbol, leg] of Object.entries(parsed.legs)) {
        if (!leg || typeof leg !== 'object') continue;
        const dir = Number(leg.dir) === -1 ? -1 : 1;
        const entryPx = Number(leg.entryPx);
        const qty = String(leg.qty ?? '');
        const openedAt = Number(leg.openedAt);
        if (!Number.isFinite(entryPx) || entryPx <= 0 || !qty || !Number.isFinite(openedAt)) continue;
        legs[symbol] = {
          dir,
          entryPx,
          qty,
          openedAt,
          tp: Number.isFinite(Number(leg.tp)) ? Number(leg.tp) : TAKE_PROFIT,
          sl: Number.isFinite(Number(leg.sl)) ? Number(leg.sl) : STOP_LOSS,
        };
      }
    }
    return {
      seq: Number.isInteger(parsed?.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      orders: Array.isArray(parsed?.orders) ? parsed.orders.slice(-MAX_STORED_ORDERS) : [],
      legs,
      lastEntryDay: typeof parsed?.lastEntryDay === 'string' ? parsed.lastEntryDay : null,
    };
  } catch (err) {
    console.error(`[${new Date().toISOString()}] failed to parse state file, starting empty: ${err.message}`);
    return empty;
  }
}

function saveState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = {
    seq: state.seq,
    orders: state.orders.slice(-MAX_STORED_ORDERS),
    legs: state.legs,
    lastEntryDay: state.lastEntryDay,
  };
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, filePath);
}

function appendOrderLog(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  }
  return JSON.parse(body);
}

async function hyperliquidInfo(baseUrl, payload) {
  const res = await fetch(baseUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

async function fetchMidPrices(baseUrl) {
  const doc = await hyperliquidInfo(baseUrl, { type: 'metaAndAssetCtxs' });
  const universe = doc?.[0]?.universe ?? [];
  const ctxs = doc?.[1] ?? [];
  const prices = new Map();
  for (let i = 0; i < universe.length; i += 1) {
    const coin = universe[i]?.name;
    const mid = Number(ctxs[i]?.midPx);
    if (coin && Number.isFinite(mid) && mid > 0) prices.set(coin, mid);
  }
  return prices;
}

async function fetchHourlyCloses(baseUrl, coin, nowMs) {
  const startTime = nowMs - CANDLE_LOOKBACK_MS;
  const candles = await hyperliquidInfo(baseUrl, {
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime, endTime: nowMs },
  });
  if (!Array.isArray(candles)) return [];
  const currentHourStart = Math.floor(nowMs / 3600000) * 3600000;
  return candles
    .filter((c) => Number(c?.t) < currentHourStart && Number.isFinite(Number(c?.c)))
    .sort((a, b) => Number(a.t) - Number(b.t))
    .map((c) => Number(c.c));
}

/**
 * Trailing LOOK_HOURS return per coin from hourly closes. Coins with too few
 * closes are left out rather than guessed at.
 */
export function computeMomentum(closesByCoin) {
  const scored = [];
  for (const [coin, closes] of closesByCoin.entries()) {
    if (closes.length < LOOK_HOURS + 1) continue;
    const last = closes[closes.length - 1];
    const base = closes[closes.length - 1 - LOOK_HOURS];
    if (!(base > 0) || !(last > 0)) continue;
    scored.push({ coin, r: last / base - 1 });
  }
  scored.sort((a, b) => b.r - a.r);
  return scored;
}

/**
 * Pick the reversal pair: long the weakest, short the strongest, both only
 * when their momentum is large enough to matter.
 */
export function pickReversalPair(scored) {
  if (scored.length < 2) return [];
  const top = scored[0];
  const bottom = scored[scored.length - 1];
  if (top.coin === bottom.coin) return [];
  const picks = [];
  if (Math.abs(bottom.r) >= MIN_MOM) picks.push({ coin: bottom.coin, dir: 1 });
  if (Math.abs(top.r) >= MIN_MOM) picks.push({ coin: top.coin, dir: -1 });
  return picks;
}

function specForCoin(coin) {
  return UNIVERSE.find((u) => u.coin === coin) ?? null;
}

/**
 * Submit one market order slice. client_order_id carries the monotonic seq so
 * every accepted race order is tagged mf1.<commit8>.<n>.
 */
async function submitSlice(ctx, { symbol, side, qty, positionEffect, reason, price }) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    qty,
    time_in_force: TIME_IN_FORCE,
  };
  if (positionEffect) payload.position_effect = positionEffect;

  saveState(ctx.statePath, ctx.state);

  let response;
  try {
    response = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const record = {
      ts: new Date().toISOString(),
      client_order_id: clientOrderId,
      symbol,
      side,
      qty,
      position_effect: positionEffect ?? null,
      price,
      reason,
      status: 'error',
      error: err.message,
    };
    ctx.state.orders.push(record);
    saveState(ctx.statePath, ctx.state);
    appendOrderLog(ctx.ordersLogPath, record);
    console.error(`[${record.ts}] ${side} ${qty} ${symbol} FAILED (${clientOrderId}): ${err.message}`);
    return null;
  }

  const order = response?.order ?? {};
  const fillPrice = Number(order.avg_fill_price) || price;
  const record = {
    ts: new Date().toISOString(),
    client_order_id: clientOrderId,
    order_id: response?.receipt?.order_id ?? order.id ?? '',
    symbol,
    side,
    qty,
    filled_qty: order.filled_qty ?? null,
    price: fillPrice,
    position_effect: positionEffect ?? null,
    reason,
    status: order.status ?? 'accepted',
  };
  ctx.state.orders.push(record);
  saveState(ctx.statePath, ctx.state);
  appendOrderLog(ctx.ordersLogPath, record);
  console.log(
    `[${record.ts}] ${side.toUpperCase()} ${qty} ${symbol} reason=${reason} id=${clientOrderId} status=${record.status}`,
  );
  return record;
}

/**
 * Open one leg in <= ORDER_SLICE_FRAC (25%) equity slices, because predicted.gg
 * refuses a single order that opens more than a quarter of equity.
 */
async function openLeg(ctx, equity, spec, dir, price, reason) {
  const targetNotional = (equity * GROSS_LEV) / 2;
  const maxSliceNotional = equity * ORDER_SLICE_FRAC;
  const side = dir === 1 ? 'buy' : 'sell';
  let remainingNotional = targetNotional;
  let filledQty = 0;

  for (let i = 0; i < 20 && remainingNotional > 0; i += 1) {
    const sliceNotional = Math.min(remainingNotional, maxSliceNotional);
    const qtyRaw = floorToDecimals(sliceNotional / price, spec.decimals);
    if (!(qtyRaw >= spec.minQty)) break;
    const qty = formatQty(qtyRaw, spec.decimals);
    const rec = await submitSlice(ctx, { symbol: spec.symbol, side, qty, reason, price });
    if (!rec) break;
    const got = Number(rec.filled_qty) || qtyRaw;
    filledQty += got;
    remainingNotional -= got * price;
    if (!(rec.filled_qty)) break;
  }

  if (!(filledQty > 0)) return null;
  const qtyStr = formatQty(floorToDecimals(filledQty, spec.decimals), spec.decimals);
  if (!(Number(qtyStr) >= spec.minQty)) return null;
  return {
    dir,
    entryPx: price,
    qty: qtyStr,
    openedAt: Date.now(),
    tp: TAKE_PROFIT,
    sl: STOP_LOSS,
  };
}

/**
 * Close an existing position with position_effect=close and the held quantity
 * read back from /v1/positions where available.
 */
async function closeLeg(ctx, symbol, leg, heldQty, price, reason) {
  const side = leg.dir === 1 ? 'sell' : 'buy';
  const qty = heldQty && Number(heldQty) > 0 ? String(heldQty) : String(leg.qty);
  const rec = await submitSlice(ctx, {
    symbol,
    side,
    qty,
    positionEffect: 'close',
    reason,
    price,
  });
  return Boolean(rec);
}

function bracketExitReason(leg, price, nowMs) {
  const move = leg.dir === 1 ? price / leg.entryPx - 1 : leg.entryPx / price - 1;
  if (move >= leg.tp) return 'take_profit';
  if (move <= -leg.sl) return 'stop_loss';
  if (nowMs - leg.openedAt >= MAX_HOLD_HOURS * 3600000) return 'max_hold';
  return null;
}

function positionQtyMap(posList) {
  const map = new Map();
  for (const p of posList?.items ?? []) {
    const qty = Number(p?.qty ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    // Shorts come back negative; the close order needs the absolute size.
    map.set(String(p.symbol), String(Math.abs(qty)));
  }
  return map;
}

async function step(ctx) {
  const nowMs = Date.now();
  const [account, posList, midPrices] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
    fetchMidPrices(ctx.hlUrl),
  ]);

  const equity = Number(account?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account?.equity}`);
  }
  const held = positionQtyMap(posList);

  // Drop legs the venue no longer reports as open (filled bracket, manual close).
  for (const symbol of Object.keys(ctx.state.legs)) {
    if (!held.has(symbol)) {
      delete ctx.state.legs[symbol];
    }
  }
  saveState(ctx.statePath, ctx.state);

  // 1) Bracket exits first, whatever the hour.
  for (const [symbol, leg] of Object.entries(ctx.state.legs)) {
    const spec = UNIVERSE.find((u) => u.symbol === symbol);
    if (!spec) continue;
    const px = midPrices.get(spec.coin);
    if (!px) continue;
    const reason = bracketExitReason(leg, px, nowMs);
    if (!reason) continue;
    const ok = await closeLeg(ctx, symbol, leg, held.get(symbol), px, reason);
    if (ok) {
      delete ctx.state.legs[symbol];
      saveState(ctx.statePath, ctx.state);
    }
  }

  // 2) Entry only in the UTC 00:00 window, and only when flat.
  const dayKey = utcDayKey(nowMs);
  if (new Date(nowMs).getUTCHours() !== 0) return;
  if (Object.keys(ctx.state.legs).length > 0) return;
  if (ctx.state.lastEntryDay === dayKey) return;

  const closesByCoin = new Map();
  for (const spec of UNIVERSE) {
    try {
      const closes = await fetchHourlyCloses(ctx.hlUrl, spec.coin, nowMs);
      if (closes.length) closesByCoin.set(spec.coin, closes);
    } catch (err) {
      console.warn(`[${new Date().toISOString()}] ${spec.coin} candles unavailable: ${err.message}`);
    }
  }

  const picks = pickReversalPair(computeMomentum(closesByCoin));
  if (picks.length === 0) {
    console.log(`[${new Date().toISOString()}] no reversal pair met MIN_MOM=${MIN_MOM}`);
    ctx.state.lastEntryDay = dayKey;
    saveState(ctx.statePath, ctx.state);
    return;
  }

  for (const pick of picks) {
    const spec = specForCoin(pick.coin);
    if (!spec) continue;
    const px = midPrices.get(spec.coin);
    if (!px) continue;
    const leg = await openLeg(ctx, equity, spec, pick.dir, px, pick.dir === 1 ? 'reversal_weak_long' : 'reversal_strong_short');
    if (leg) ctx.state.legs[spec.symbol] = leg;
  }
  ctx.state.lastEntryDay = dayKey;
  saveState(ctx.statePath, ctx.state);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || DEFAULT_API_URL;
  const hlUrl = process.env.HYPERLIQUID_API_URL?.trim() || DEFAULT_HYPERLIQUID_URL;
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  }
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_SEC);
  const runOnce = process.env.ONCE === '1';
  const { statePath, ordersLogPath } = resolvePaths();
  const state = loadState(statePath);

  const ctx = {
    baseUrl,
    hlUrl,
    apiKey,
    commit8,
    statePath,
    ordersLogPath,
    state,
  };

  console.log(
    `Starting calm-tide-reversal v4 (perp=${UNIVERSE.length} symbols, gross=${GROSS_LEV}x, tp=${TAKE_PROFIT}, sl=${STOP_LOSS}, look=${LOOK_HOURS}h, maxHold=${MAX_HOLD_HOURS}h, commit8=${commit8}, seq=${state.seq}, once=${runOnce})`,
  );

  let stopping = false;
  const onStop = () => {
    stopping = true;
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  while (!stopping) {
    try {
      await step(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce || stopping) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}


