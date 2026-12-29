// Live spot crypto trading bot v2 for predicted-crypto-week-02 (Node 22+, stdlib only).
// Optimizes MPPM(gamma=10) via low-volatility trend + momentum ranking, 30% total / 10% per-symbol
// exposure caps, -2% avg_cost stop-loss, and 12-sample warm-up persistence.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SYMBOLS = [
  'BTC-USD',
  'ETH-USD',
  'SOL-USD',
  'ZEC-USD',
  'HYPE-USD',
  'XRP-USD',
  'DOGE-USD',
  'LINK-USD',
];
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

const DEFAULT_API_URL = 'https://api.predicted.gg';
const DEFAULT_POLL_SEC = 60;

const WARMUP_SAMPLES = 12;
const STAT_WINDOW = 48;
const FAST_WINDOW = 8;
const SLOW_WINDOW = 24;
const MOM_LOOKBACK = 24;
const HISTORY_LIMIT = 72;

const TREND_ENTRY_MIN = -0.0002;
const VOL_ENTRY_MAX = 0.006;
const TOP_RANK_COUNT = 3;
const STOP_LOSS_DROP = -0.02;

const MAX_TOTAL_EXPOSURE_FRAC = 0.30;
const MAX_SYMBOL_EXPOSURE_FRAC = 0.10;
const MIN_DELTA_FRAC = 0.005;

const MAX_STORED_ORDERS = 500;
const DATA_DIR = join(homedir(), '.hana', 'moneyhunter');
const DEFAULT_STATE_PATH = join(DATA_DIR, 'predictedbot-state.json');
const DEFAULT_ORDERS_LOG_PATH = join(DATA_DIR, 'predictedbot-orders.jsonl');

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function resolvePaths() {
  const statePath = process.env.BOT_STATE_PATH?.trim() || DEFAULT_STATE_PATH;
  const ordersLogPath = process.env.BOT_ORDERS_LOG?.trim() || DEFAULT_ORDERS_LOG_PATH;
  return { statePath, ordersLogPath };
}

function mean(xs) {
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function stdDev(xs) {
  if (xs.length < 2) return 0;
  const avg = mean(xs);
  let sq = 0;
  for (const x of xs) {
    const d = x - avg;
    sq += d * d;
  }
  return Math.sqrt(sq / xs.length);
}

function formatQty(qty) {
  if (!Number.isFinite(qty) || qty <= 0) return '0';
  return qty.toFixed(8).replace(/\.?0+$/, '') || '0';
}

function loadState(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  if (!existsSync(filePath)) {
    return { seq: 0, history: {}, orders: [] };
  }
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const seq = Number.isInteger(parsed?.seq) && parsed.seq >= 0 ? parsed.seq : 0;
    const history = {};
    if (parsed?.history && typeof parsed.history === 'object') {
      for (const [sym, entries] of Object.entries(parsed.history)) {
        if (!Array.isArray(entries)) continue;
        history[sym] = entries
          .filter((e) => e && Number.isFinite(e.t) && Number.isFinite(e.p) && e.p > 0)
          .slice(-HISTORY_LIMIT);
      }
    }
    const orders = Array.isArray(parsed?.orders) ? parsed.orders.slice(-MAX_STORED_ORDERS) : [];
    return { seq, history, orders };
  } catch (err) {
    console.error(`[${new Date().toISOString()}] failed to parse state file, initializing empty state: ${err.message}`);
    return { seq: 0, history: {}, orders: [] };
  }
}

function saveState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = {
    seq: state.seq,
    history: state.history,
    orders: state.orders.slice(-MAX_STORED_ORDERS),
  };
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, filePath);
}

function appendOrderLog(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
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
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchKrakenMidPrices(symbols) {
  const pairs = symbols.map((s) => s.replace('-', '/'));
  const url = `https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${pairs.join(',')}`;
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Kraken HTTP ${res.status}`);
  }
  const doc = await res.json();
  if (!doc?.result) {
    throw new Error(`Kraken error: ${(doc?.error ?? []).join(', ') || 'missing result'}`);
  }
  const prices = new Map();
  for (const symbol of symbols) {
    const pair = symbol.replace('-', '/');
    const ticker = doc.result[pair];
    const ask = Number(ticker?.a?.[0]);
    const bid = Number(ticker?.b?.[0]);
    if (Number.isFinite(ask) && Number.isFinite(bid) && ask > 0 && bid > 0) {
      prices.set(symbol, (ask + bid) / 2);
    }
  }
  return prices;
}

function computeSignals(samples) {
  if (samples.length < WARMUP_SAMPLES) {
    return { ready: false, reason: `warmup(${samples.length}/${WARMUP_SAMPLES})` };
  }

  const statSlice = samples.slice(-STAT_WINDOW);
  const prices = statSlice.map((s) => s.p);
  const currentPrice = prices[prices.length - 1];

  const fast = mean(prices.slice(-FAST_WINDOW));
  const slow = mean(prices.slice(-Math.min(SLOW_WINDOW, prices.length)));
  const trend = (fast - slow) / slow;

  const momIndex = Math.max(0, prices.length - 1 - MOM_LOOKBACK);
  const momBase = prices[momIndex];
  const mom24 = momBase > 0 ? (currentPrice - momBase) / momBase : 0;

  const returns = [];
  for (let i = 1; i < prices.length; i += 1) {
    returns.push((prices[i] - prices[i - 1]) / prices[i - 1]);
  }
  const vol = stdDev(returns);

  const eligible = trend > TREND_ENTRY_MIN && vol < VOL_ENTRY_MAX;
  return {
    ready: true,
    price: currentPrice,
    fast,
    slow,
    trend,
    mom24,
    vol,
    eligible,
  };
}

function allocateTargets(signalsBySymbol, positions) {
  const targets = new Map();
  const candidates = [];

  for (const [symbol, sig] of signalsBySymbol.entries()) {
    if (!sig.ready) continue;

    const pos = positions.get(symbol);
    const hasPos = pos && pos.qty > 0;
    const avgCost = pos?.avgCost ?? 0;
    if (hasPos && Number.isFinite(avgCost) && avgCost > 0) {
      const pnl = (sig.price - avgCost) / avgCost;
      if (pnl <= STOP_LOSS_DROP) {
        targets.set(symbol, { weight: 0, reason: 'stop_loss', sig });
        continue;
      }
    }

    if (sig.eligible) {
      candidates.push({ symbol, sig });
    } else {
      targets.set(symbol, { weight: 0, reason: 'ineligible', sig });
    }
  }

  candidates.sort((a, b) => b.sig.mom24 - a.sig.mom24);

  let remainingCap = MAX_TOTAL_EXPOSURE_FRAC;
  let ranked = 0;
  for (const item of candidates) {
    if (ranked < TOP_RANK_COUNT && remainingCap > 1e-9) {
      const weight = Math.min(MAX_SYMBOL_EXPOSURE_FRAC, remainingCap);
      targets.set(item.symbol, { weight, reason: 'eligible_top_mom24', sig: item.sig });
      remainingCap = Math.max(0, Math.round((remainingCap - weight) * 1e9) / 1e9);
      ranked += 1;
    } else {
      targets.set(item.symbol, { weight: 0, reason: 'rank_or_cap_limit', sig: item.sig });
    }
  }

  return targets;
}

async function submitOrder(ctx, orderRequest, reason, price) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    ...orderRequest,
  };
  saveState(ctx.statePath, ctx.state);

  let response;
  try {
    response = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error(`[${new Date().toISOString()}] ${payload.symbol} order failed (${clientOrderId}): ${err.message}`);
    const errRecord = {
      ts: new Date().toISOString(),
      client_order_id: clientOrderId,
      symbol: payload.symbol,
      side: payload.side,
      type: payload.type,
      qty: payload.qty ?? null,
      notional: payload.notional ?? null,
      price,
      reason,
      status: 'error',
      error: err.message,
    };
    ctx.state.orders.push(errRecord);
    saveState(ctx.statePath, ctx.state);
    appendOrderLog(ctx.ordersLogPath, errRecord);
    return false;
  }

  const orderStatus = response?.order?.status ?? 'accepted';
  const orderId = response?.receipt?.order_id ?? response?.order?.id ?? '';
  const filledQty = response?.order?.filled_qty ?? null;
  const record = {
    ts: new Date().toISOString(),
    client_order_id: clientOrderId,
    order_id: orderId,
    symbol: payload.symbol,
    side: payload.side,
    type: payload.type,
    qty: payload.qty ?? null,
    notional: payload.notional ?? null,
    filled_qty: filledQty,
    price,
    reason,
    status: orderStatus,
    order: response?.order ?? null,
    receipt: response?.receipt ?? null,
  };
  ctx.state.orders.push(record);
  saveState(ctx.statePath, ctx.state);
  appendOrderLog(ctx.ordersLogPath, record);

  const sizeDesc = payload.notional ? `$${payload.notional}` : payload.qty;
  console.log(
    `[${record.ts}] ${payload.side.toUpperCase()} ${sizeDesc} ${payload.symbol} reason=${reason} id=${clientOrderId} order=${orderId} status=${orderStatus}`,
  );
  return true;
}

async function step(ctx) {
  const [account, posList, prices] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
    fetchKrakenMidPrices(SYMBOLS),
  ]);

  const equity = Number(account?.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account?.equity}`);
  }

  const positions = new Map();
  for (const p of posList?.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
      avgCost: Number(p.avg_cost ?? 0),
      marketValue: Math.abs(Number(p.market_value ?? 0)),
    });
  }

  const now = Date.now();
  const signalsBySymbol = new Map();

  for (const symbol of SYMBOLS) {
    const price = prices.get(symbol);
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} missing Kraken mid-price`);
      continue;
    }
    const list = ctx.state.history[symbol] ?? [];
    list.push({ t: now, p: price });
    if (list.length > HISTORY_LIMIT) {
      list.splice(0, list.length - HISTORY_LIMIT);
    }
    ctx.state.history[symbol] = list;
    signalsBySymbol.set(symbol, computeSignals(list));
  }

  saveState(ctx.statePath, ctx.state);

  const targets = allocateTargets(signalsBySymbol, positions);

  let totalExposure = 0;
  for (const [sym, pos] of positions.entries()) {
    const p = prices.get(sym);
    if (p && pos.qty > 0) {
      totalExposure += pos.qty * p;
    } else if (Number.isFinite(pos.marketValue) && pos.marketValue > 0) {
      totalExposure += pos.marketValue;
    }
  }

  const minDelta = equity * MIN_DELTA_FRAC;
  const maxTotalExposure = equity * MAX_TOTAL_EXPOSURE_FRAC;
  const sells = [];
  const buys = [];

  for (const [symbol, target] of targets.entries()) {
    const price = target.sig.price;
    const pos = positions.get(symbol);
    const hasQty = pos && pos.qty > 0;
    const currentValue = hasQty
      ? pos.qty * price
      : pos && Number.isFinite(pos.marketValue) && pos.marketValue > 0
        ? pos.marketValue
        : 0;
    const targetValue = target.weight * equity;
    const delta = targetValue - currentValue;

    if (Math.abs(delta) < minDelta) continue;

    if (delta < 0) {
      if (!hasQty) continue;
      const sellQty = target.weight === 0
        ? Number(pos.qtyText) > 0 ? pos.qtyText : String(pos.qty)
        : formatQty(Math.min(pos.qty, Math.abs(delta) / price));
      if (Number(sellQty) <= 0) continue;
      const freedValue = target.weight === 0 ? currentValue : Math.min(currentValue, Math.abs(delta));
      sells.push({ symbol, sellQty, freedValue, reason: target.reason, price });
    } else {
      buys.push({
        symbol,
        delta,
        mom24: target.sig.mom24,
        reason: target.reason,
        price,
      });
    }
  }

  buys.sort((a, b) => b.mom24 - a.mom24);

  // Execute sells before buys so freed exposure is available within the 30% cap.
  for (const item of sells) {
    const ok = await submitOrder(
      ctx,
      {
        symbol: item.symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: item.sellQty,
        time_in_force: TIME_IN_FORCE,
      },
      item.reason,
      item.price,
    );
    if (ok) {
      totalExposure = Math.max(0, totalExposure - item.freedValue);
    }
  }

  for (const item of buys) {
    const remainingBudget = Math.max(0, maxTotalExposure - totalExposure);
    const buyNotional = Math.min(item.delta, remainingBudget);
    if (buyNotional < minDelta) continue;

    const ok = await submitOrder(
      ctx,
      {
        symbol: item.symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: buyNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      },
      item.reason,
      item.price,
    );
    if (ok) {
      totalExposure += buyNotional;
    }
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || DEFAULT_API_URL;
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  }

  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_SEC);
  const runOnce = process.env.ONCE === '1';
  const { statePath, ordersLogPath } = resolvePaths();
  const state = loadState(statePath);

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    statePath,
    ordersLogPath,
    state,
  };

  console.log(
    `Starting calm-tide-crypto bot v3 (api=${baseUrl}, symbols=${SYMBOLS.join(',')}, commit8=${commit8}, seq=${state.seq}, once=${runOnce})`,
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
