// Live spot crypto trading bot for predicted-crypto-week-02 (Node 22+, stdlib only).
// Optimizes MPPM(gamma=10) via low-volatility trend following, strict 15% total / 5% per-symbol
// exposure caps, 1-hour crash protection, and 12-sample warm-up persistence.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;

const DEFAULT_API_URL = 'https://api.predicted.gg';
const DEFAULT_POLL_SEC = 60;

const WARMUP_SAMPLES = 12;
const STAT_WINDOW = 48;
const FAST_WINDOW = 8;
const SLOW_WINDOW = 24;
const HISTORY_LIMIT = 72;

const CRASH_LOOKBACK_MS = 60 * 60 * 1000;
const CRASH_DROP_THRESHOLD = -0.03;

const MAX_TOTAL_EXPOSURE_FRAC = 0.15;
const MAX_SYMBOL_EXPOSURE_FRAC = 0.05;
const MIN_DELTA_FRAC = 0.01;

const TREND_BUY_THRESHOLD = 0.0025;
const TREND_SELL_THRESHOLD = 0.0015;
const VOL_ENTRY_MAX = 0.0035;
const VOL_EXIT_MAX = 0.005;

const MAX_STORED_ORDERS = 500;
const DATA_DIR = join(homedir(), '.hana', 'moneyhunter');
const STATE_PATH = join(DATA_DIR, 'predictedbot-state.json');
const ORDERS_LOG_PATH = join(DATA_DIR, 'predictedbot-orders.jsonl');

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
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
    signal: AbortSignal.timeout(30_000),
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

function evaluateSymbol(samples, now) {
  if (samples.length < WARMUP_SAMPLES) {
    return { action: 'HOLD', reason: `warmup(${samples.length}/${WARMUP_SAMPLES})` };
  }

  const statSlice = samples.slice(-STAT_WINDOW);
  const prices = statSlice.map((s) => s.p);
  const currentPrice = prices[prices.length - 1];

  const fast = mean(prices.slice(-FAST_WINDOW));
  const slow = mean(prices.slice(-Math.min(SLOW_WINDOW, prices.length)));
  const prevFast = prices.length > FAST_WINDOW
    ? mean(prices.slice(-(FAST_WINDOW + 1), -1))
    : fast;
  const trend = (fast - slow) / slow;

  const returns = [];
  for (let i = 1; i < prices.length; i += 1) {
    returns.push((prices[i] - prices[i - 1]) / prices[i - 1]);
  }
  const vol = stdDev(returns);

  const recent1h = samples.filter((s) => now - s.t <= CRASH_LOOKBACK_MS);
  if (recent1h.length >= 2) {
    let peak1h = 0;
    for (const s of recent1h) {
      if (s.p > peak1h) peak1h = s.p;
    }
    if (peak1h > 0) {
      const drop1h = (currentPrice - peak1h) / peak1h;
      if (drop1h <= CRASH_DROP_THRESHOLD) {
        return { action: 'SELL', reason: 'crash_1h', trend, vol, drop1h };
      }
    }
  }

  if (vol > VOL_EXIT_MAX) {
    return { action: 'SELL', reason: 'high_volatility', trend, vol };
  }

  if (trend < -TREND_SELL_THRESHOLD) {
    return { action: 'SELL', reason: 'negative_trend', trend, vol };
  }

  if (trend > TREND_BUY_THRESHOLD && currentPrice >= fast && fast > prevFast && vol <= VOL_ENTRY_MAX) {
    return { action: 'BUY', reason: 'confirmed_uptrend', trend, vol };
  }

  return { action: 'HOLD', reason: 'neutral', trend, vol };
}

async function submitOrder(ctx, orderRequest, evalResult, price) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    ...orderRequest,
  };
  saveState(STATE_PATH, ctx.state);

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
      reason: evalResult.reason,
      status: 'error',
      error: err.message,
    };
    ctx.state.orders.push(errRecord);
    saveState(STATE_PATH, ctx.state);
    appendOrderLog(ORDERS_LOG_PATH, errRecord);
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
    reason: evalResult.reason,
    status: orderStatus,
    order: response?.order ?? null,
    receipt: response?.receipt ?? null,
  };
  ctx.state.orders.push(record);
  saveState(STATE_PATH, ctx.state);
  appendOrderLog(ORDERS_LOG_PATH, record);

  const sizeDesc = payload.notional ? `$${payload.notional}` : payload.qty;
  console.log(
    `[${record.ts}] ${payload.side.toUpperCase()} ${sizeDesc} ${payload.symbol} reason=${evalResult.reason} id=${clientOrderId} order=${orderId} status=${orderStatus}`,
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
      marketValue: Math.abs(Number(p.market_value ?? 0)),
    });
  }

  const now = Date.now();
  const evaluations = new Map();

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
    evaluations.set(symbol, { price, evalResult: evaluateSymbol(list, now) });
  }

  saveState(STATE_PATH, ctx.state);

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
  const maxSymbolExposure = equity * MAX_SYMBOL_EXPOSURE_FRAC;

  // Execute exits before entries so freed exposure is available within the 15% cap.
  for (const symbol of SYMBOLS) {
    const item = evaluations.get(symbol);
    if (!item || item.evalResult.action !== 'SELL') continue;

    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    if (!(pos.qty > 0)) continue;

    const currentValue = pos.qty * item.price;
    if (currentValue < minDelta) continue;

    const sellQty = Number(pos.qtyText) > 0 ? pos.qtyText : String(pos.qty);
    const ok = await submitOrder(
      ctx,
      {
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      },
      item.evalResult,
      item.price,
    );
    if (ok) {
      totalExposure = Math.max(0, totalExposure - currentValue);
    }
  }

  for (const symbol of SYMBOLS) {
    const item = evaluations.get(symbol);
    if (!item || item.evalResult.action !== 'BUY') continue;

    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * item.price;
    const remainingPortfolioBudget = Math.max(0, maxTotalExposure - totalExposure);
    const targetNotional = Math.min(maxSymbolExposure, currentValue + remainingPortfolioBudget);
    const deltaNotional = targetNotional - currentValue;

    if (deltaNotional < minDelta) continue;

    const ok = await submitOrder(
      ctx,
      {
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      },
      item.evalResult,
      item.price,
    );
    if (ok) {
      totalExposure += deltaNotional;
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
  const state = loadState(STATE_PATH);

  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    state,
  };

  console.log(
    `Starting calm-tide-crypto bot (api=${baseUrl}, symbols=${SYMBOLS.join(',')}, commit8=${commit8}, seq=${state.seq}, once=${runOnce})`,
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
