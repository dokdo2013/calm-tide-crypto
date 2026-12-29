import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

function expandHome(filePath) {
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/')) return resolve(homedir(), filePath.slice(2));
  return resolve(filePath);
}

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const CONFIG = {
  apiTimeoutMs: 15_000,
  ctApiKey: process.env.CT_API_KEY ?? '',
  raceCommit8: process.env.RACE_COMMIT8 ?? '',
  predictedApiUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
  hyperliquidApiUrl: process.env.HYPERLIQUID_API_URL || 'https://api.hyperliquid.xyz/info',
  pollIntervalSec: Math.max(30, envNum('POLL_INTERVAL_SEC', 300)),
  statePath: expandHome(process.env.STATE_PATH || '~/.hana/moneyhunter/predictedbot-reversal-state.json'),
  ordersLogPath: expandHome(process.env.ORDERS_LOG || '~/.hana/moneyhunter/predictedbot-reversal-orders.jsonl'),
  once: process.env.ONCE === '1',
  grossLev: envNum('GROSS_LEV', 2.0),
  takeProfit: envNum('TAKE_PROFIT', 0.04),
  stopLoss: envNum('STOP_LOSS', 0.015),
  lookHours: Math.max(1, Math.floor(envNum('LOOK_HOURS', 12))),
  maxHoldHours: envNum('MAX_HOLD_HOURS', 48),
  minMom: envNum('MIN_MOM', 0.01),
  orderSliceFrac: envNum('ORDER_SLICE_FRAC', 0.25),
};

const UNIVERSE = [
  { symbol: 'BTC-PERP.HYPERLIQUID', coin: 'BTC', qtyDecimals: 5, minQty: 0.00001 },
  { symbol: 'ETH-PERP.HYPERLIQUID', coin: 'ETH', qtyDecimals: 4, minQty: 0.0001 },
  { symbol: 'SOL-PERP.HYPERLIQUID', coin: 'SOL', qtyDecimals: 2, minQty: 0.01 },
  { symbol: 'XRP-PERP.HYPERLIQUID', coin: 'XRP', qtyDecimals: 0, minQty: 1 },
  { symbol: 'DOGE-PERP.HYPERLIQUID', coin: 'DOGE', qtyDecimals: 0, minQty: 1 },
  { symbol: 'ADA-PERP.HYPERLIQUID', coin: 'ADA', qtyDecimals: 0, minQty: 1 },
  { symbol: 'NEAR-PERP.HYPERLIQUID', coin: 'NEAR', qtyDecimals: 1, minQty: 0.1 },
  { symbol: 'UNI-PERP.HYPERLIQUID', coin: 'UNI', qtyDecimals: 1, minQty: 0.1 },
  { symbol: 'HYPE-PERP.HYPERLIQUID', coin: 'HYPE', qtyDecimals: 2, minQty: 0.01 },
  { symbol: 'ZEC-PERP.HYPERLIQUID', coin: 'ZEC', qtyDecimals: 2, minQty: 0.01 },
];

const UNIVERSE_BY_SYMBOL = new Map(UNIVERSE.map((item) => [item.symbol, item]));

function log(level, message, extra) {
  const ts = new Date().toISOString();
  const suffix = extra !== undefined ? ` ${JSON.stringify(extra)}` : '';
  const line = `[${ts}] [${level}] ${message}${suffix}`;
  if (level === 'ERROR' || level === 'WARN') {
    console.error(line);
  } else {
    console.log(line);
  }
}

function validateConfig() {
  if (!CONFIG.ctApiKey) {
    throw new Error('CT_API_KEY environment variable is required');
  }
  if (!/^[0-9a-fA-F]{8}$/.test(CONFIG.raceCommit8)) {
    throw new Error('RACE_COMMIT8 environment variable must be an 8-character hex string');
  }
}

function loadState() {
  const empty = { seq: 0, orders: [], legs: {}, lastEntryDay: null };
  if (!existsSync(CONFIG.statePath)) return empty;
  try {
    const raw = readFileSync(CONFIG.statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      seq: Number.isInteger(parsed?.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      orders: Array.isArray(parsed?.orders) ? parsed.orders : [],
      legs: parsed?.legs && typeof parsed.legs === 'object' && !Array.isArray(parsed.legs) ? parsed.legs : {},
      lastEntryDay: typeof parsed?.lastEntryDay === 'string' ? parsed.lastEntryDay : null,
    };
  } catch (err) {
    log('WARN', `Failed to read state from ${CONFIG.statePath}, starting fresh`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return empty;
  }
}

function saveState(state) {
  mkdirSync(dirname(CONFIG.statePath), { recursive: true });
  const tmpPath = `${CONFIG.statePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, CONFIG.statePath);
}

function appendOrderLog(record) {
  try {
    mkdirSync(dirname(CONFIG.ordersLogPath), { recursive: true });
    appendFileSync(CONFIG.ordersLogPath, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    log('WARN', `Failed to append order log to ${CONFIG.ordersLogPath}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function nextClientOrderId(state) {
  state.seq += 1;
  saveState(state);
  return `mf1.${CONFIG.raceCommit8}.${state.seq}`;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(CONFIG.apiTimeoutMs),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function fetchHyperliquidMids() {
  const res = await fetchJson(CONFIG.hyperliquidApiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  });
  if (!res.ok || !Array.isArray(res.data) || res.data.length < 2) {
    throw new Error(`Hyperliquid metaAndAssetCtxs failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  const [meta, assetCtxs] = res.data;
  const universe = Array.isArray(meta?.universe) ? meta.universe : [];
  if (!Array.isArray(assetCtxs) || universe.length === 0) {
    throw new Error('Hyperliquid metaAndAssetCtxs returned empty universe/ctxs');
  }
  const midsByCoin = new Map();
  for (let i = 0; i < universe.length; i += 1) {
    const coin = universe[i]?.name;
    const mid = Number(assetCtxs[i]?.midPx);
    if (coin && Number.isFinite(mid) && mid > 0) {
      midsByCoin.set(coin, mid);
    }
  }
  return midsByCoin;
}

async function fetchHyperliquidCandles(coin) {
  const nowMs = Date.now();
  const currentHourBoundary = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const startTime = nowMs - 40 * 3_600_000;

  const res = await fetchJson(CONFIG.hyperliquidApiUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime },
    }),
  });
  if (!res.ok || !Array.isArray(res.data)) {
    throw new Error(`candleSnapshot(${coin}) failed (${res.status}): ${res.text.slice(0, 200)}`);
  }

  return res.data
    .map((bar) => ({ t: Number(bar?.t), c: Number(bar?.c) }))
    .filter((bar) => Number.isFinite(bar.t) && bar.t < currentHourBoundary && Number.isFinite(bar.c) && bar.c > 0)
    .sort((a, b) => a.t - b.t)
    .map((bar) => bar.c);
}

async function predictedGet(path) {
  const res = await fetchJson(`${CONFIG.predictedApiUrl}${path}`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${CONFIG.ctApiKey}`,
    },
  });
  if (!res.ok || res.data === null) {
    throw new Error(`GET ${path} failed (${res.status}): ${res.text.slice(0, 300)}`);
  }
  return res.data;
}

async function fetchAccount() {
  const data = await predictedGet('/v1/account');
  const equity = Number(data?.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return { ...data, equity };
}

async function fetchPositions() {
  const data = await predictedGet('/v1/positions');
  const items = Array.isArray(data?.items) ? data.items : [];
  const bySymbol = new Map();
  for (const item of items) {
    if (item?.symbol) {
      bySymbol.set(item.symbol, item);
    }
  }
  return bySymbol;
}

async function postOrder(payload) {
  return fetchJson(`${CONFIG.predictedApiUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${CONFIG.ctApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
}

function floorQty(rawQty, decimals) {
  if (!Number.isFinite(rawQty) || rawQty <= 0) return 0;
  const factor = 10 ** decimals;
  const scaled = Number((rawQty * factor).toFixed(9));
  return Math.floor(scaled) / factor;
}

function formatQty(qty, decimals) {
  return qty.toFixed(decimals);
}

async function computeEntrySignals(midsByCoin) {
  const candidates = [];
  let candleSuccessCount = 0;

  for (const item of UNIVERSE) {
    const px = midsByCoin.get(item.coin);
    if (!Number.isFinite(px) || px <= 0) {
      log('WARN', `Missing midPx for ${item.coin}, excluding from signal`);
      continue;
    }

    let closes;
    try {
      closes = await fetchHyperliquidCandles(item.coin);
      candleSuccessCount += 1;
    } catch (err) {
      log('WARN', `Candle fetch failed for ${item.coin}, excluding from signal`, {
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (closes.length < CONFIG.lookHours + 1) {
      log('WARN', `Insufficient closed 1h candles for ${item.coin} (${closes.length}), excluding`);
      continue;
    }

    const lastIdx = closes.length - 1;
    const r = closes[lastIdx] / closes[lastIdx - CONFIG.lookHours] - 1;
    if (!Number.isFinite(r)) {
      log('WARN', `Non-finite return for ${item.coin}, excluding`);
      continue;
    }

    candidates.push({ ...item, px, r });
  }

  if (candleSuccessCount === 0 || candidates.length === 0) {
    log('WARN', 'All candle fetches failed or produced no valid candidates; skipping entry');
    return null;
  }

  candidates.sort((a, b) => b.r - a.r);

  const legs = [];
  const best = candidates[0];
  const worst = candidates[candidates.length - 1];

  // Momentum reversal: short the strongest 12h performer, long the weakest.
  if (best && Math.abs(best.r) >= CONFIG.minMom) {
    legs.push({ ...best, dir: -1 });
  }
  if (worst && worst.symbol !== best?.symbol && Math.abs(worst.r) >= CONFIG.minMom) {
    legs.push({ ...worst, dir: 1 });
  }

  return legs;
}

async function submitOrderAndRecord(state, payload, meta = {}) {
  const clientOrderId = nextClientOrderId(state);
  const fullPayload = { ...payload, client_order_id: clientOrderId };
  const ts = new Date().toISOString();

  let res;
  try {
    res = await postOrder(fullPayload);
  } catch (err) {
    const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    const record = {
      ts,
      client_order_id: clientOrderId,
      symbol: payload.symbol,
      side: payload.side,
      qty: payload.qty,
      position_effect: payload.position_effect ?? null,
      status: 'error',
      error: errMsg,
      ...meta,
    };
    state.orders.push(record);
    saveState(state);
    appendOrderLog(record);
    log('WARN', `Order request exception for ${payload.symbol}`, { clientOrderId, error: errMsg });
    return { ok: false, order: null, record };
  }

  const order = res.data?.order ?? res.data;
  const orderStatus = order?.status;
  const isSuccess = res.ok && (orderStatus === 'accepted' || orderStatus === 'filled');

  if (isSuccess) {
    const record = {
      ts,
      client_order_id: clientOrderId,
      symbol: payload.symbol,
      side: payload.side,
      qty: payload.qty,
      position_effect: payload.position_effect ?? null,
      status: orderStatus,
      order_id: order?.id ?? null,
      avg_fill_price: order?.avg_fill_price ?? null,
      ...meta,
    };
    state.orders.push(record);
    saveState(state);
    appendOrderLog(record);
    log('INFO', `Order ${orderStatus} for ${payload.symbol}`, {
      clientOrderId,
      side: payload.side,
      qty: payload.qty,
      orderId: record.order_id,
    });
    return { ok: true, order, record };
  }

  const errText = (res.text || `HTTP ${res.status}`).slice(0, 300);
  const record = {
    ts,
    client_order_id: clientOrderId,
    symbol: payload.symbol,
    side: payload.side,
    qty: payload.qty,
    position_effect: payload.position_effect ?? null,
    status: 'error',
    error: errText,
    ...meta,
  };
  state.orders.push(record);
  saveState(state);
  appendOrderLog(record);
  log('WARN', `Order rejected for ${payload.symbol} (${res.status})`, { clientOrderId, error: errText });
  return { ok: false, order: null, record };
}

async function executeEntryLegs(state, targets, equity) {
  if (!Array.isArray(targets) || targets.length === 0) return;

  const legNotional = (equity * CONFIG.grossLev) / targets.length;
  const maxSliceNotional = equity * CONFIG.orderSliceFrac;
  const openedAt = Date.now();

  for (const target of targets) {
    const factor = 10 ** target.qtyDecimals;
    let filledNotional = 0;
    let filledUnits = 0;
    let notionalSum = 0;

    while (filledNotional < legNotional) {
      const remaining = legNotional - filledNotional;
      const sliceNotional = Math.min(remaining, maxSliceNotional);
      const qtyNum = floorQty(sliceNotional / target.px, target.qtyDecimals);
      if (qtyNum <= 0 || qtyNum < target.minQty) break;

      const qtyStr = formatQty(qtyNum, target.qtyDecimals);
      const side = target.dir === 1 ? 'buy' : 'sell';

      const result = await submitOrderAndRecord(
        state,
        {
          symbol: target.symbol,
          asset_class: 'crypto',
          side,
          type: 'market',
          qty: qtyStr,
          time_in_force: 'gtc',
        },
        { action: 'entry', dir: target.dir, signal_r: target.r, ref_px: target.px },
      );

      if (!result.ok) {
        break;
      }

      const avgFillPx = Number(result.order?.avg_fill_price);
      const fillPx = Number.isFinite(avgFillPx) && avgFillPx > 0 ? avgFillPx : target.px;
      // A market order over the volume cap is worked for what it can fill and the
      // rest cancelled, so count the actual filled_qty when the venue reports it.
      const reportedFill = Number(result.order?.filled_qty);
      const gotQty = Number.isFinite(reportedFill) && reportedFill > 0 ? reportedFill : qtyNum;
      filledUnits += Math.round(gotQty * factor);
      notionalSum += gotQty * fillPx;
      filledNotional += gotQty * target.px;
      if (!(reportedFill > 0)) break;
    }

    if (filledUnits > 0) {
      const totalQty = filledUnits / factor;
      const entryPx = notionalSum / totalQty;
      state.legs[target.symbol] = {
        dir: target.dir,
        entryPx,
        qty: formatQty(totalQty, target.qtyDecimals),
        openedAt,
        tp: CONFIG.takeProfit,
        sl: CONFIG.stopLoss,
      };
      saveState(state);
      log('INFO', `Recorded leg ${target.symbol}`, state.legs[target.symbol]);
    }
  }
}

function absQtyString(posQty, fallbackQty) {
  if (posQty === undefined || posQty === null) return fallbackQty;
  const raw = String(posQty).trim();
  const abs = raw.startsWith('-') ? raw.slice(1) : raw;
  const num = Number(abs);
  return Number.isFinite(num) && num > 0 ? abs : fallbackQty;
}

async function processBracketExits(state, midsByCoin, positionsBySymbol) {
  const entries = Object.entries(state.legs);
  if (entries.length === 0) return;

  for (const [symbol, leg] of entries) {
    if (positionsBySymbol !== null) {
      const pos = positionsBySymbol.get(symbol);
      const posQtyNum = pos ? Math.abs(Number(pos.qty)) : 0;
      if (!pos || !Number.isFinite(posQtyNum) || posQtyNum <= 0) {
        delete state.legs[symbol];
        saveState(state);
        log('INFO', `Removed stale leg ${symbol} not present in /v1/positions`);
        continue;
      }
    }

    const item = UNIVERSE_BY_SYMBOL.get(symbol);
    const px = item ? midsByCoin.get(item.coin) : undefined;
    const nowMs = Date.now();
    const heldHours = (nowMs - leg.openedAt) / 3_600_000;
    const timeExit = heldHours >= CONFIG.maxHoldHours;

    let ret = null;
    if (Number.isFinite(px) && px > 0 && Number.isFinite(leg.entryPx) && leg.entryPx > 0) {
      ret = leg.dir === 1 ? px / leg.entryPx - 1 : leg.entryPx / px - 1;
    }

    const tpExit = ret !== null && ret >= leg.tp;
    const slExit = ret !== null && ret <= -leg.sl;

    if (!tpExit && !slExit && !timeExit) continue;

    const reason = tpExit ? 'take_profit' : slExit ? 'stop_loss' : 'max_hold';
    const closeSide = leg.dir === 1 ? 'sell' : 'buy';
    const pos = positionsBySymbol ? positionsBySymbol.get(symbol) : null;
    const closeQty = absQtyString(pos?.qty, leg.qty);

    const result = await submitOrderAndRecord(
      state,
      {
        symbol,
        asset_class: 'crypto',
        side: closeSide,
        type: 'market',
        qty: closeQty,
        time_in_force: 'gtc',
        position_effect: 'close',
      },
      {
        action: 'exit',
        reason,
        dir: leg.dir,
        px: px ?? null,
        entryPx: leg.entryPx,
        ret,
        heldHours,
      },
    );

    if (result.ok) {
      delete state.legs[symbol];
      saveState(state);
      log('INFO', `Closed leg ${symbol} (${reason})`, { closeQty, ret, heldHours });
    } else {
      log('WARN', `Close order failed for ${symbol}, keeping leg for next cycle retry`);
    }
  }
}

async function runCycle(state) {
  let midsByCoin;
  try {
    midsByCoin = await fetchHyperliquidMids();
  } catch (err) {
    log('ERROR', 'Failed to fetch Hyperliquid mids; skipping cycle', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  let positionsBySymbol = null;
  try {
    positionsBySymbol = await fetchPositions();
  } catch (err) {
    log('WARN', 'Failed to fetch /v1/positions', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  await processBracketExits(state, midsByCoin, positionsBySymbol);

  const now = new Date();
  const utcHour = now.getUTCHours();
  const today = now.toISOString().slice(0, 10);

  if (utcHour !== 0) return;
  if (Object.keys(state.legs).length > 0) return;
  if (state.lastEntryDay === today) return;

  if (positionsBySymbol === null) {
    log('WARN', 'Skipping entry because /v1/positions could not be verified');
    return;
  }

  for (const item of UNIVERSE) {
    const pos = positionsBySymbol.get(item.symbol);
    const qtyNum = pos ? Math.abs(Number(pos.qty)) : 0;
    if (Number.isFinite(qtyNum) && qtyNum > 0) {
      log('WARN', `Existing open position for ${item.symbol} found on exchange; skipping entry`);
      return;
    }
  }

  const targets = await computeEntrySignals(midsByCoin);
  if (targets === null) return;

  if (targets.length === 0) {
    log('INFO', 'No candidate met MIN_MOM threshold in UTC 00 window');
    return;
  }

  let account;
  try {
    account = await fetchAccount();
  } catch (err) {
    log('ERROR', 'Failed to fetch /v1/account; skipping entry', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  await executeEntryLegs(state, targets, account.equity);

  if (Object.keys(state.legs).length > 0) {
    state.lastEntryDay = today;
    saveState(state);
  }
}

async function main() {
  validateConfig();
  const state = loadState();

  let stopping = false;
  let sleepResolve = null;

  function requestStop(signal) {
    if (stopping) return;
    stopping = true;
    log('INFO', `Received ${signal}, finishing current cycle before exit`);
    if (sleepResolve) {
      sleepResolve();
      sleepResolve = null;
    }
  }

  process.on('SIGINT', () => requestStop('SIGINT'));
  process.on('SIGTERM', () => requestStop('SIGTERM'));

  log('INFO', 'Starting calm-tide-reversal v4 bot', {
    pollIntervalSec: CONFIG.pollIntervalSec,
    grossLev: CONFIG.grossLev,
    takeProfit: CONFIG.takeProfit,
    stopLoss: CONFIG.stopLoss,
    lookHours: CONFIG.lookHours,
    maxHoldHours: CONFIG.maxHoldHours,
    minMom: CONFIG.minMom,
    orderSliceFrac: CONFIG.orderSliceFrac,
    once: CONFIG.once,
  });

  do {
    try {
      await runCycle(state);
    } catch (err) {
      log('ERROR', 'Unhandled error in cycle', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (CONFIG.once || stopping) break;

    await new Promise((resolveSleep) => {
      const timer = setTimeout(() => {
        sleepResolve = null;
        resolveSleep();
      }, CONFIG.pollIntervalSec * 1000);
      sleepResolve = () => {
        clearTimeout(timer);
        resolveSleep();
      };
    });
  } while (!stopping);

  log('INFO', 'Bot stopped cleanly');
}

main().catch((err) => {
  log('ERROR', 'Fatal startup error', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
