import database from './database.js';
import logger from './logger.js';
import { BinanceClient } from './binance.js';
import { decrypt, notify, roundStep, bold, code, escapeHtml } from './utils.js';
import { CONFIG, MODES, ADMIN_CHAT_ID } from './config.js';
import { queueSignal, markSignalOpened, markSignalIgnoredAfterCreation } from './signals.js';

const symbolFiltersCache = new Map(); // `${mode}:${symbol}` -> { stepSize, tickSize, minQty, maxQty, minNotional }

async function getSymbolFilters(client, symbol, mode) {
  const cacheKey = `${mode}:${symbol}`;
  if (symbolFiltersCache.has(cacheKey)) return symbolFiltersCache.get(cacheKey);

  const info = await client.exchangeInfo();
  const symInfo = info.symbols.find((s) => s.symbol === symbol);
  if (!symInfo) {
    return { stepSize: 0.001, tickSize: 0.01, minQty: 0.001, maxQty: Infinity, minNotional: 0, tradingStatus: 'UNKNOWN' };
  }

  // LOT_SIZE (spot) / MARKET_LOT_SIZE (futures market orders) define the
  // valid quantity range and step. MIN_NOTIONAL (spot) / NOTIONAL (futures)
  // define the minimum order value in quote currency (USDT).
  const lotFilter = symInfo.filters.find((f) => f.filterType === 'LOT_SIZE' || f.filterType === 'MARKET_LOT_SIZE');
  const priceFilter = symInfo.filters.find((f) => f.filterType === 'PRICE_FILTER');
  const notionalFilter = symInfo.filters.find((f) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL');

  const result = {
    stepSize: lotFilter ? Number(lotFilter.stepSize) : 0.001,
    tickSize: priceFilter ? Number(priceFilter.tickSize) : 0.01,
    minQty: lotFilter ? Number(lotFilter.minQty) : 0.001,
    maxQty: lotFilter && lotFilter.maxQty ? Number(lotFilter.maxQty) : Infinity,
    minNotional: notionalFilter ? Number(notionalFilter.minNotional ?? notionalFilter.notional ?? 0) : 0,
    tradingStatus: symInfo.status || 'UNKNOWN',
  };
  // Don't cache a symbol that isn't currently tradable — its status could
  // recover, and we want the very next attempt to see that.
  if (result.tradingStatus === 'TRADING') symbolFiltersCache.set(cacheKey, result);
  return result;
}

/**
 * Dynamic leverage selection. For small accounts, the balance-based safety
 * tiers ALWAYS take priority over the user's configured leverage preference
 * — this is a deliberate safety guardrail, since a small account is exactly
 * where an inconsistent leverage/position-size combination is most likely
 * to produce "margin insufficient" or an unnecessarily large liquidation
 * risk. Above 100 USDT, the user's configured preference (or the existing
 * confidence/RR-based automatic leverage) applies as before.
 */
export function computeDynamicLeverage(availableBalance, userLeveragePref, confidence, rr) {
  if (availableBalance < 20) return 10;
  if (availableBalance < 50) return 15;
  if (availableBalance < 100) return 20;

  if (userLeveragePref && userLeveragePref > 0) {
    return Math.max(CONFIG.MIN_LEVERAGE, Math.min(CONFIG.MAX_LEVERAGE, userLeveragePref));
  }
  const base = CONFIG.DEFAULT_LEVERAGE;
  const bonus = Math.floor((confidence - CONFIG.MIN_CONFIDENCE) / 3) + Math.floor(rr);
  return Math.max(CONFIG.MIN_LEVERAGE, Math.min(CONFIG.MAX_LEVERAGE, base + bonus));
}

/**
 * The core position-sizing fix. Quantity is derived ONLY from the intended
 * dollar risk ÷ stop-loss distance — leverage is NEVER used to scale
 * quantity up. Leverage only changes how much MARGIN a given quantity
 * requires (margin = notional / leverage); conflating the two (as the
 * previous implementation did via `riskAmount * leverage / riskPerUnit`)
 * silently inflated position size on every leveraged trade, which is what
 * caused "Margin is insufficient" and "Quantity greater than max quantity"
 * on small accounts.
 *
 * On top of risk-based sizing, this enforces:
 *  - Small Account Mode (balance < 20 USDT): position notional is capped so
 *    required margin never exceeds 10% of available balance.
 *  - General accounts: required margin never exceeds 90% of available
 *    balance (spec requirement: never use 100% of available balance).
 *  - Every Binance exchange filter (stepSize/minQty/maxQty/minNotional).
 *  - A final authoritative margin check with a 2% safety buffer for
 *    fees/slippage, iteratively reducing quantity if needed, before ever
 *    returning a size that would be sent to Binance.
 *
 * Returns { ok: true, qty, requiredMargin, notional, isSmallAccount } or
 * { ok: false, reason, qty: 0, requiredMargin: 0 } — never throws, so
 * callers can always produce a clean TRADE FAILED message instead of
 * crashing or submitting a doomed order.
 */
export function computeSafePositionSize({ availableBalance, entry, sl, leverage, riskPct, filters, isFutures }) {
  const riskPerUnit = Math.abs(entry - sl);
  if (!(riskPerUnit > 0) || !(availableBalance > 0) || !(entry > 0)) {
    return { ok: false, reason: 'Invalid entry/stop-loss/balance values.', qty: 0, requiredMargin: 0, notional: 0 };
  }

  const isSmallAccount = availableBalance < 20;
  const marginUsageCap = isSmallAccount ? 0.1 : 0.9; // never use 100% of balance; Small Account Mode is far tighter
  const maxMarginAllowed = availableBalance * marginUsageCap;
  const safetyBuffer = 0.98; // leave ~2% headroom for fees/slippage vs. the hard available-balance ceiling

  const effectiveLeverage = isFutures ? Math.max(1, leverage || 1) : 1;

  // 1) Risk-based sizing (leverage-independent — the actual fix)
  const riskAmount = availableBalance * (riskPct / 100);
  let qty = riskAmount / riskPerUnit;

  // 2) Margin-usage cap: even a "correctly" risk-sized quantity might still
  //    demand more margin than this account should ever commit to one trade.
  const maxQtyByMargin = isFutures ? (maxMarginAllowed * effectiveLeverage) / entry : maxMarginAllowed / entry;
  qty = Math.min(qty, maxQtyByMargin);

  // 3) Exchange filter caps
  qty = Math.min(qty, filters.maxQty);
  qty = roundStep(qty, filters.stepSize);
  if (qty < filters.minQty) qty = filters.minQty;

  // 3b) The exchange's own minimum tradable quantity can itself require
  // more margin than this account should ever commit (typical for
  // high-priced symbols like BTC on a very small account) — e.g. 0.001 BTC
  // at $65,000 is $65 notional, which even at 10x leverage is $6.50 margin,
  // far above a 10% Small Account Mode cap on a $15 balance. In that case
  // there is no quantity that is both exchange-legal AND within this
  // account's safety cap, so this specific symbol genuinely isn't safely
  // tradable at this balance — reject cleanly rather than silently
  // exceeding the cap (the scanner will keep finding lower-priced symbols
  // this account CAN safely trade).
  let marginForMinQty = isFutures ? (qty * entry) / effectiveLeverage : qty * entry;
  if (marginForMinQty > maxMarginAllowed) {
    return {
      ok: false,
      reason: `This symbol's minimum tradable size (${qty}) needs ~${marginForMinQty.toFixed(2)} USDT margin, more than this account is allowed to risk (${maxMarginAllowed.toFixed(2)} USDT). Try a lower-priced symbol or a larger account balance.`,
      qty: 0,
      requiredMargin: marginForMinQty,
      notional: qty * entry,
    };
  }

  // 4) Minimum notional — bump up to the minimum tradable size if needed,
  //    but only if that still fits inside the allowed margin and maxQty;
  //    otherwise this account genuinely can't safely trade this symbol.
  let notional = qty * entry;
  if (filters.minNotional > 0 && notional < filters.minNotional) {
    const candidateQty = Math.max(roundStep(filters.minNotional / entry, filters.stepSize), filters.minQty);
    const candidateMargin = isFutures ? (candidateQty * entry) / effectiveLeverage : candidateQty * entry;
    if (candidateQty <= filters.maxQty && candidateMargin <= maxMarginAllowed) {
      qty = candidateQty;
      notional = qty * entry;
    } else {
      return {
        ok: false,
        reason: `Minimum tradable size needs ~${candidateMargin.toFixed(2)} USDT margin, more than this account is allowed to risk (${maxMarginAllowed.toFixed(2)} USDT).`,
        qty: 0,
        requiredMargin: candidateMargin,
        notional: candidateQty * entry,
      };
    }
  }

  // 5) Final authoritative margin validation against the account's real
  //    available balance (not just the margin-usage cap) — the check that
  //    guarantees Binance will never reject this for insufficient margin.
  let requiredMargin = isFutures ? (qty * entry) / effectiveLeverage : qty * entry;
  if (requiredMargin > availableBalance * safetyBuffer) {
    qty = isFutures
      ? (availableBalance * safetyBuffer * effectiveLeverage) / entry
      : (availableBalance * safetyBuffer) / entry;
    qty = roundStep(qty, filters.stepSize);
    requiredMargin = isFutures ? (qty * entry) / effectiveLeverage : qty * entry;
  }

  if (!(qty > 0) || qty < filters.minQty) {
    return {
      ok: false,
      reason: 'Available balance is too small to open even the minimum position size for this symbol.',
      qty: 0,
      requiredMargin: 0,
      notional: 0,
    };
  }

  notional = qty * entry;
  if (filters.minNotional > 0 && notional < filters.minNotional) {
    return {
      ok: false,
      reason: `Order value (~${notional.toFixed(2)} USDT) would fall below Binance's minimum (${filters.minNotional} USDT) for this account size.`,
      qty: 0,
      requiredMargin,
      notional,
    };
  }

  if (requiredMargin > availableBalance * safetyBuffer) {
    return {
      ok: false,
      reason: `Required margin (${requiredMargin.toFixed(2)} USDT) exceeds what this account can safely allocate (${(availableBalance * safetyBuffer).toFixed(2)} USDT).`,
      qty: 0,
      requiredMargin,
      notional,
    };
  }

  return { ok: true, qty, requiredMargin, notional, isSmallAccount, marginUsageCap, effectiveLeverage };
}

function classifyOrderError(message) {
  const msg = (message || '').toLowerCase();
  if (msg.includes('margin is insufficient') || msg.includes('margin insufficient')) return 'MARGIN';
  if (msg.includes('max quantity') || msg.includes('lot_size') || msg.includes('market_lot_size')) return 'MAX_QTY';
  if (msg.includes('precision')) return 'PRECISION';
  if (msg.includes('notional')) return 'NOTIONAL';
  return null;
}

/**
 * Places the entry order, and if Binance rejects it for one of the known
 * correctable reasons (margin insufficient, max quantity, precision,
 * min notional), automatically fixes the quantity and retries exactly once
 * before giving up — per the requested retry-logic requirement. Returns
 * the final { order, qty } actually used, so the caller's SL/TP sizing,
 * DB record, and Telegram message all reflect what was really submitted.
 */
async function placeEntryWithRetry({ client, isFutures, symbol, side, qty, entry, filters, leverage, positionSide }) {
  const place = (q) =>
    isFutures ? client.futuresMarketOrder(symbol, side, q, positionSide) : client.spotMarketBuy(symbol, q);

  try {
    const order = await place(qty);
    return { order, qty };
  } catch (err) {
    const errorType = classifyOrderError(err.message);
    if (!errorType) throw err; // not something we know how to correct — bubble up as a final failure

    let correctedQty = qty;
    if (errorType === 'MARGIN') {
      correctedQty = roundStep(qty * 0.8, filters.stepSize); // pull back 20% and try again
    } else if (errorType === 'MAX_QTY') {
      correctedQty = Math.min(qty, roundStep(filters.maxQty, filters.stepSize));
    } else if (errorType === 'PRECISION') {
      correctedQty = roundStep(qty, filters.stepSize); // re-round defensively
    } else if (errorType === 'NOTIONAL') {
      correctedQty = Math.max(qty, roundStep(filters.minNotional / entry, filters.stepSize));
    }

    if (!(correctedQty > 0) || correctedQty === qty) throw err; // correction wouldn't change anything

    logger.warn(
      'TRADE',
      `${symbol}: order rejected (${errorType}: ${err.message}) — retrying once with corrected quantity ${correctedQty} (was ${qty})`
    );
    const order = await place(correctedQty); // if this also throws, it propagates as the final failure (only one retry)
    return { order, qty: correctedQty };
  }
}

/**
 * Attempts to open a trade for the given signal, respecting the admin's
 * Max Active Trades limit (per mode). If the limit is reached the signal
 * is placed in the waiting queue instead and will be retried automatically
 * once capacity frees up (see scheduler.js processQueue).
 */
export async function tryExecuteSignal(signal) {
  const { mode, symbol } = signal;
  const maxActive = database.getMaxActiveTrades(mode) ?? CONFIG.DEFAULT_MAX_ACTIVE_TRADES;
  const openCount = database.countOpenTrades(mode);

  if (openCount >= maxActive) {
    queueSignal(signal.id);
    notify(
      ADMIN_CHAT_ID,
      `⏳ ${bold('Signal Queued')}\n${escapeHtml(symbol)} ${escapeHtml(signal.direction)} (${signal.confidence}%)\nMax active trades (${maxActive}) reached for ${escapeHtml(mode)}. Waiting for a slot.`
    );
    return { opened: 0, queued: true };
  }

  const users = database.getUsersWithVerifiedApi(mode);
  if (users.length === 0) {
    markSignalIgnoredAfterCreation(signal.id);
    notify(
      ADMIN_CHAT_ID,
      `⚠️ ${bold('Signal Found but not executed')}\n${escapeHtml(symbol)} ${escapeHtml(signal.direction)} (${signal.confidence}%)\nNo users with a verified API connected in ${escapeHtml(mode)} mode.\nEntry: ${signal.entry}\nSL: ${signal.sl}\nTP: ${signal.tp}`
    );
    return { opened: 0, queued: false };
  }

  // The scanner must never stop because one user's trade failed: every
  // user is attempted independently, and any error here is caught and
  // reported without aborting the loop or the caller (the scanner keeps
  // scanning other pairs regardless of what happens inside this function).
  let openedCount = 0;
  for (const user of users) {
    if (database.countOpenTrades(mode) >= maxActive) {
      queueSignal(signal.id);
      break;
    }
    try {
      const opened = await openTradeForUser(user, signal);
      if (opened) openedCount++;
    } catch (err) {
      logger.error('TRADE', `Failed to open trade for ${user.chat_id} on ${symbol}: ${err.message}`);
      notify(
        user.chat_id,
        `❌ ${bold('TRADE FAILED')}\n\nReason: Unexpected error\nBinance Error: ${escapeHtml(err.message)}`
      );
    }
  }

  if (openedCount > 0) {
    markSignalOpened(signal.id);
  } else {
    markSignalIgnoredAfterCreation(signal.id);
  }

  return { opened: openedCount, queued: false };
}

function tradeFailedMessage({ symbol, reason, availableMargin, requiredMargin, qty, leverage, binanceError }) {
  return (
    `❌ ${bold('TRADE FAILED')}\n\n` +
    `Pair: ${bold(symbol)}\n` +
    `Reason: ${escapeHtml(reason)}\n` +
    `Available Margin: ${code((availableMargin ?? 0).toFixed(2) + ' USDT')}\n` +
    `Required Margin: ${code((requiredMargin ?? 0).toFixed(2) + ' USDT')}\n` +
    `Quantity: ${code(qty ?? 0)}\n` +
    `Leverage: ${code((leverage ?? 1) + 'x')}` +
    (binanceError ? `\nBinance Error: ${escapeHtml(binanceError)}` : '')
  );
}

async function openTradeForUser(user, signal) {
  const { mode, symbol, direction, entry, sl, tp, confidence, rr } = signal;

  // Per-user duplicate protection: never open a second trade on a symbol
  // this user already has open, even if the global signal-level dedup
  // (one active signal per symbol) somehow allowed a re-entry attempt
  // through (e.g. after a manual close-and-new-signal race).
  const alreadyOpen = database.getOpenTradesForUser(user.chat_id).some((t) => t.symbol === symbol);
  if (alreadyOpen) {
    logger.info('TRADE', `Skipped ${symbol} for ${user.chat_id}: trade already open on this symbol`);
    return false;
  }

  const apiKey = decrypt(user.api_key_enc);
  const apiSecret = decrypt(user.api_secret_enc);
  const client = new BinanceClient({ apiKey, apiSecret, mode });
  const isFutures = mode === MODES.FUTURES_TESTNET || mode === MODES.FUTURES_REAL;

  // ---- Safety check: symbol trading status (it could have changed since
  // the scanner last refreshed its symbol list) ----
  let filters;
  try {
    filters = await getSymbolFilters(client, symbol, mode);
  } catch (err) {
    notify(user.chat_id, tradeFailedMessage({ symbol, reason: `Could not load exchange filters: ${err.message}`, qty: 0, leverage: 1 }));
    return false;
  }
  if (filters.tradingStatus !== 'TRADING' && filters.tradingStatus !== 'UNKNOWN') {
    notify(user.chat_id, tradeFailedMessage({ symbol, reason: `Symbol is not currently tradable (status: ${filters.tradingStatus}).`, qty: 0, leverage: 1 }));
    return false;
  }

  // ---- Safety check: futures account exists / balance is retrievable ----
  let balance;
  try {
    balance = await client.availableBalance('USDT');
  } catch (err) {
    notify(
      user.chat_id,
      tradeFailedMessage({ symbol, reason: `Could not retrieve account balance (check API permissions / futures account status): ${err.message}`, qty: 0, leverage: 1 })
    );
    return false;
  }
  if (balance <= 0) {
    notify(user.chat_id, tradeFailedMessage({ symbol, reason: 'No available USDT balance.', availableMargin: 0, requiredMargin: 0, qty: 0, leverage: 1 }));
    return false;
  }

  const riskPct = user.risk_percent && user.risk_percent > 0 ? user.risk_percent : CONFIG.RISK_PER_TRADE_PCT;
  const leverage = computeDynamicLeverage(balance, user.leverage_pref, confidence, rr);

  let hedgeMode = false;
  if (isFutures) {
    try {
      await client.setMarginType(symbol, 'ISOLATED');
      await client.setLeverage(symbol, leverage);
    } catch (err) {
      logger.warn('TRADE', `Leverage/margin setup warning for ${symbol}: ${err.message}`);
    }
    try {
      hedgeMode = await client.getPositionMode();
    } catch (err) {
      logger.warn('TRADE', `Could not determine position mode for ${symbol}, assuming One-way: ${err.message}`);
    }
  }
  const positionSide = hedgeMode ? (direction === 'LONG' ? 'LONG' : 'SHORT') : undefined;

  // ---- Smart position sizing + margin validation (the core fix) ----
  const sizing = computeSafePositionSize({
    availableBalance: balance,
    entry,
    sl,
    leverage,
    riskPct,
    filters,
    isFutures,
  });

  if (!sizing.ok) {
    notify(
      user.chat_id,
      tradeFailedMessage({
        symbol,
        reason: sizing.reason,
        availableMargin: balance,
        requiredMargin: sizing.requiredMargin,
        qty: sizing.qty,
        leverage,
      })
    );
    return false;
  }

  const { qty: sizedQty, requiredMargin, isSmallAccount } = sizing;

  if (direction === 'SHORT' && !isFutures) {
    notify(user.chat_id, tradeFailedMessage({ symbol, reason: 'SHORT signals are not tradable on Spot.', availableMargin: balance, requiredMargin: 0, qty: 0, leverage: 1 }));
    return false;
  }

  // Personalized pre-execution signal — sent with THIS user's real
  // risk/margin/leverage numbers, immediately before any Binance filter
  // validation or order placement happens (step 3 of the required flow).
  notify(
    user.chat_id,
    `🚨 ${bold('NEW SIGNAL')}\n\n` +
      `Pair: ${bold(symbol)}\n` +
      `Direction: ${bold(direction)}\n` +
      `Entry: ${code(entry)}\n` +
      `SL: ${code(sl)}\n` +
      `TP: ${code(tp)}\n` +
      `Confidence: ${bold(confidence + '%')}\n` +
      `Risk: ${code(riskPct + '%')}${isSmallAccount ? ' (Small Account Mode)' : ''}\n` +
      `Required Margin: ${code(requiredMargin.toFixed(2) + ' USDT')}\n` +
      `Available Margin: ${code(balance.toFixed(2) + ' USDT')}\n` +
      `Leverage: ${code(leverage + 'x')}\n\n` +
      `Status: Executing...`
  );

  const side = direction === 'LONG' ? 'BUY' : 'SELL';
  let entryOrder;
  let qty = sizedQty;
  let slOrderId = null;
  let tpOrderId = null;

  try {
    if (isFutures) {
      const result = await placeEntryWithRetry({ client, isFutures, symbol, side, qty, entry, filters, leverage, positionSide });
      entryOrder = result.order;
      qty = result.qty;

      const closeSide = direction === 'LONG' ? 'SELL' : 'BUY';
      const slOrder = await client.futuresStopMarket(symbol, closeSide, roundStep(sl, filters.tickSize), true, undefined, positionSide);
      const tpOrder = await client.futuresTakeProfitMarket(symbol, closeSide, roundStep(tp, filters.tickSize), true, undefined, positionSide);
      slOrderId = slOrder.orderId;
      tpOrderId = tpOrder.orderId;
    } else {
      const result = await placeEntryWithRetry({ client, isFutures, symbol, side, qty, entry, filters, leverage, positionSide: undefined });
      entryOrder = result.order;
      qty = result.qty;
      try {
        const oco = await client.spotOco(
          symbol,
          qty,
          roundStep(tp, filters.tickSize),
          roundStep(sl, filters.tickSize),
          roundStep(sl * 0.999, filters.tickSize)
        );
        const stopLeg = oco.orderReports?.find((o) => o.type === 'STOP_LOSS_LIMIT');
        const limitLeg = oco.orderReports?.find((o) => o.type === 'LIMIT_MAKER' || o.type === 'LIMIT');
        slOrderId = stopLeg?.orderId || null;
        tpOrderId = limitLeg?.orderId || null;
      } catch (err) {
        logger.warn('TRADE', `Spot OCO placement failed for ${symbol}, will manage TP/SL manually: ${err.message}`);
      }
    }
  } catch (err) {
    logger.error('TRADE', `Order placement failed for ${symbol} (${user.chat_id}): ${err.message}`);
    notify(
      user.chat_id,
      tradeFailedMessage({
        symbol,
        reason: 'Binance rejected the order even after one corrective retry.',
        availableMargin: balance,
        requiredMargin,
        qty,
        leverage,
        binanceError: err.message,
      })
    );
    return false;
  }

  let liquidationPrice = null;
  const marginUsed = isFutures ? (entry * qty) / leverage : entry * qty;

  if (isFutures) {
    try {
      const pos = await client.positionRisk(symbol);
      if (pos && pos.liquidationPrice) liquidationPrice = Number(pos.liquidationPrice);
    } catch (err) {
      logger.warn('TRADE', `Could not fetch liquidation price for ${symbol}: ${err.message}`);
    }
  }

  const tradeId = database.createTrade({
    signal_id: signal.id,
    chat_id: user.chat_id,
    symbol,
    mode,
    side,
    entry_price: entry,
    qty,
    leverage,
    sl,
    tp,
    entry_order_id: String(entryOrder.orderId || ''),
    sl_order_id: slOrderId ? String(slOrderId) : null,
    tp_order_id: tpOrderId ? String(tpOrderId) : null,
    liquidation_price: liquidationPrice,
    margin_used: marginUsed,
    hedge_mode: hedgeMode,
  });

  logger.success('TRADE', `Trade #${tradeId} opened: ${symbol} ${direction} qty=${qty} lev=${leverage}x margin=${marginUsed.toFixed(2)}`, {
    entry,
    sl,
    tp,
    liquidationPrice,
  });

  if (user.notifications_enabled === undefined || user.notifications_enabled) {
    notify(
      user.chat_id,
      `✅ ${bold('TRADE OPENED')}\n\n` +
        `Pair: ${bold(symbol)}\n` +
        `Entry: ${code(entry)}\n` +
        `Quantity: ${code(qty)}\n` +
        `Leverage: ${code(leverage + 'x')}\n` +
        `Margin Used: ${code(marginUsed.toFixed(2) + ' USDT')}\n` +
        `Order ID: ${code(entryOrder.orderId || 'N/A')}\n` +
        `SL: ${code(sl)}\n` +
        `TP: ${code(tp)}` +
        (liquidationPrice ? `\nLiquidation: ${code(liquidationPrice)}` : '') +
        `\nMode: ${escapeHtml(mode)}`
    );
  }

  return true;
}

export async function closeTradeManually(tradeId, reason = 'MANUAL_CLOSE') {
  const trade = database.getTrade(tradeId);
  if (!trade || trade.status !== 'OPEN') throw new Error('Trade not open or not found');

  const apiRow = database.getApiKeys(trade.chat_id);
  const apiKey = decrypt(apiRow.api_key_enc);
  const apiSecret = decrypt(apiRow.api_secret_enc);
  const client = new BinanceClient({ apiKey, apiSecret, mode: trade.mode });
  const isFutures = trade.mode === MODES.FUTURES_TESTNET || trade.mode === MODES.FUTURES_REAL;
  const positionSide = trade.hedge_mode ? (trade.side === 'BUY' ? 'LONG' : 'SHORT') : undefined;

  const currentPrice = await client.price(trade.symbol);

  if (isFutures) {
    const closeSide = trade.side === 'BUY' ? 'SELL' : 'BUY';
    await client.futuresClosePosition(trade.symbol, closeSide, trade.qty, positionSide);
    try {
      if (trade.sl_order_id) await client.cancelOrder(trade.symbol, trade.sl_order_id);
      if (trade.tp_order_id) await client.cancelOrder(trade.symbol, trade.tp_order_id);
    } catch {
      /* orders may already be filled/cancelled */
    }
  } else {
    await client.spotMarketSell(trade.symbol, trade.qty);
  }

  finalizeClosedTrade(trade, currentPrice, reason);
  return currentPrice;
}

export function finalizeClosedTrade(trade, closePrice, reason) {
  const direction = trade.side === 'BUY' ? 'LONG' : 'SHORT';
  const priceDiff = direction === 'LONG' ? closePrice - trade.entry_price : trade.entry_price - closePrice;
  const pnl = priceDiff * trade.qty * (trade.leverage || 1);
  const marginUsed = (trade.entry_price * trade.qty) / (trade.leverage || 1);
  const roi = marginUsed > 0 ? (pnl / marginUsed) * 100 : 0;

  database.closeTrade(trade.id, { close_price: closePrice, pnl, roi, close_reason: reason });
  database.recordTradeResult(trade.mode, pnl > 0, pnl > 0 ? pnl : 0, pnl < 0 ? pnl : 0);

  logger.info('TRADE', `Trade #${trade.id} closed (${reason}): PnL ${pnl.toFixed(2)} USDT, ROI ${roi.toFixed(2)}%`);

  notify(
    trade.chat_id,
    `🔒 ${bold('Trade Closed')}\n\n${bold(trade.symbol)} — ${direction}\nClose Price: ${code(closePrice)}\nPnL: ${code(
      pnl.toFixed(2) + ' USDT'
    )}\nROI: ${code(roi.toFixed(2) + '%')}\nReason: ${escapeHtml(reason)}`
  );
}

export async function closeAllTradesForUser(chatId) {
  const trades = database.getOpenTradesForUser(chatId);
  let closed = 0;
  for (const trade of trades) {
    try {
      await closeTradeManually(trade.id, 'MANUAL_CLOSE_ALL');
      closed++;
    } catch (err) {
      logger.error('TRADE', `Failed closing trade #${trade.id}: ${err.message}`);
    }
  }
  return closed;
}

export async function moveTakeProfit(tradeId, newTp) {
  const trade = database.getTrade(tradeId);
  if (!trade || trade.status !== 'OPEN') throw new Error('Trade not open');
  const apiRow = database.getApiKeys(trade.chat_id);
  const apiKey = decrypt(apiRow.api_key_enc);
  const apiSecret = decrypt(apiRow.api_secret_enc);
  const client = new BinanceClient({ apiKey, apiSecret, mode: trade.mode });
  const isFutures = trade.mode === MODES.FUTURES_TESTNET || trade.mode === MODES.FUTURES_REAL;
  const closeSide = trade.side === 'BUY' ? 'SELL' : 'BUY';
  const positionSide = trade.hedge_mode ? (trade.side === 'BUY' ? 'LONG' : 'SHORT') : undefined;

  if (isFutures) {
    if (trade.tp_order_id) {
      try {
        await client.cancelOrder(trade.symbol, trade.tp_order_id);
      } catch {
        /* ignore */
      }
    }
    const order = await client.futuresTakeProfitMarket(trade.symbol, closeSide, newTp, true, undefined, positionSide);
    database.rawConnection().prepare('UPDATE trades SET tp = ?, tp_order_id = ? WHERE id = ?').run(
      newTp,
      String(order.orderId),
      tradeId
    );
  } else {
    database.rawConnection().prepare('UPDATE trades SET tp = ? WHERE id = ?').run(newTp, tradeId);
  }
  logger.info('TRADE', `Trade #${tradeId} TP moved to ${newTp}`);
}

export async function moveStopLoss(tradeId, newSl) {
  const trade = database.getTrade(tradeId);
  if (!trade || trade.status !== 'OPEN') throw new Error('Trade not open');
  const apiRow = database.getApiKeys(trade.chat_id);
  const apiKey = decrypt(apiRow.api_key_enc);
  const apiSecret = decrypt(apiRow.api_secret_enc);
  const client = new BinanceClient({ apiKey, apiSecret, mode: trade.mode });
  const isFutures = trade.mode === MODES.FUTURES_TESTNET || trade.mode === MODES.FUTURES_REAL;
  const closeSide = trade.side === 'BUY' ? 'SELL' : 'BUY';
  const positionSide = trade.hedge_mode ? (trade.side === 'BUY' ? 'LONG' : 'SHORT') : undefined;

  if (isFutures) {
    if (trade.sl_order_id) {
      try {
        await client.cancelOrder(trade.symbol, trade.sl_order_id);
      } catch {
        /* ignore */
      }
    }
    const order = await client.futuresStopMarket(trade.symbol, closeSide, newSl, true, undefined, positionSide);
    database.rawConnection().prepare('UPDATE trades SET sl = ?, sl_order_id = ? WHERE id = ?').run(
      newSl,
      String(order.orderId),
      tradeId
    );
  } else {
    database.rawConnection().prepare('UPDATE trades SET sl = ? WHERE id = ?').run(newSl, tradeId);
  }
  logger.info('TRADE', `Trade #${tradeId} SL moved to ${newSl}`);
}

/**
 * Called periodically by scheduler.js for every OPEN trade.
 * Handles: break-even shift, trailing stop, and detection of TP/SL fills
 * that happened directly on the exchange (so local DB stays in sync).
 */
export async function monitorTrade(trade) {
  const apiRow = database.getApiKeys(trade.chat_id);
  if (!apiRow) return;
  const apiKey = decrypt(apiRow.api_key_enc);
  const apiSecret = decrypt(apiRow.api_secret_enc);
  const client = new BinanceClient({ apiKey, apiSecret, mode: trade.mode });
  const isFutures = trade.mode === MODES.FUTURES_TESTNET || trade.mode === MODES.FUTURES_REAL;
  const direction = trade.side === 'BUY' ? 'LONG' : 'SHORT';
  const positionSide = trade.hedge_mode ? (trade.side === 'BUY' ? 'LONG' : 'SHORT') : undefined;

  let currentPrice;
  try {
    currentPrice = await client.price(trade.symbol);
  } catch (err) {
    logger.warn('TRADE', `Price fetch failed for ${trade.symbol}: ${err.message}`);
    return;
  }

  if (isFutures) {
    try {
      const pos = await client.positionRisk(trade.symbol);
      const amt = pos ? Number(pos.positionAmt) : 0;
      if (Math.abs(amt) < 1e-9) {
        const hitTp =
          direction === 'LONG' ? currentPrice >= trade.tp * 0.999 : currentPrice <= trade.tp * 1.001;
        finalizeClosedTrade(trade, currentPrice, hitTp ? 'TP_HIT' : 'SL_HIT');
        return;
      }
    } catch (err) {
      logger.warn('TRADE', `Position check failed for ${trade.symbol}: ${err.message}`);
    }
  } else {
    const hitTp = direction === 'LONG' && currentPrice >= trade.tp;
    const hitSl = direction === 'LONG' && currentPrice <= trade.sl;
    if (hitTp || hitSl) {
      finalizeClosedTrade(trade, currentPrice, hitTp ? 'TP_HIT' : 'SL_HIT');
      return;
    }
  }

  const risk = Math.abs(trade.entry_price - trade.sl);
  if (risk <= 0) return;
  const profitDistance = direction === 'LONG' ? currentPrice - trade.entry_price : trade.entry_price - currentPrice;
  const rMultiple = profitDistance / risk;

  if (!trade.break_even_applied && rMultiple >= CONFIG.BREAK_EVEN_TRIGGER_RR) {
    try {
      const newSl = trade.entry_price;
      if (isFutures) {
        const closeSide = trade.side === 'BUY' ? 'SELL' : 'BUY';
        if (trade.sl_order_id) {
          try {
            await client.cancelOrder(trade.symbol, trade.sl_order_id);
          } catch {
            /* ignore */
          }
        }
        const order = await client.futuresStopMarket(trade.symbol, closeSide, newSl, true, undefined, positionSide);
        database.rawConnection().prepare('UPDATE trades SET sl_order_id = ? WHERE id = ?').run(String(order.orderId), trade.id);
      }
      database.updateTradeManagement(trade.id, { sl: newSl, trailing_active: trade.trailing_active, break_even_applied: true });
      logger.info('TRADE', `Trade #${trade.id} moved to break-even (${newSl})`);
      notify(trade.chat_id, `⚖️ ${bold('Break-even applied')} on ${escapeHtml(trade.symbol)}. SL moved to entry (${newSl}).`);
      trade.sl = newSl;
      trade.break_even_applied = 1;
    } catch (err) {
      logger.warn('TRADE', `Break-even update failed for #${trade.id}: ${err.message}`);
    }
  }

  if (rMultiple >= CONFIG.TRAILING_ACTIVATION_RR) {
    const atrEstimate = risk / 1.5;
    const trailDistance = atrEstimate * CONFIG.TRAILING_STEP_ATR_MULT;
    const candidateSl = direction === 'LONG' ? currentPrice - trailDistance : currentPrice + trailDistance;
    const improved = direction === 'LONG' ? candidateSl > trade.sl : candidateSl < trade.sl;

    if (improved) {
      try {
        if (isFutures) {
          const closeSide = trade.side === 'BUY' ? 'SELL' : 'BUY';
          if (trade.sl_order_id) {
            try {
              await client.cancelOrder(trade.symbol, trade.sl_order_id);
            } catch {
              /* ignore */
            }
          }
          const order = await client.futuresStopMarket(trade.symbol, closeSide, candidateSl, true, undefined, positionSide);
          database.rawConnection().prepare('UPDATE trades SET sl_order_id = ? WHERE id = ?').run(String(order.orderId), trade.id);
        }
        database.updateTradeManagement(trade.id, { sl: candidateSl, trailing_active: true, break_even_applied: trade.break_even_applied });
        logger.info('TRADE', `Trade #${trade.id} trailing stop updated to ${candidateSl}`);
      } catch (err) {
        logger.warn('TRADE', `Trailing stop update failed for #${trade.id}: ${err.message}`);
      }
    }
  }
}
