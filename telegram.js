import { InlineKeyboard } from 'grammy';
import database from './database.js';
import logger from './logger.js';
import {
  encrypt,
  decrypt,
  maskKey,
  isValidBinanceKey,
  fmtPrice,
  fmtUsd,
  fmtPct,
  bold,
  italic,
  code,
  escapeHtml,
  stripHtml,
} from './utils.js';
import { verifyApiKeys, BinanceClient } from './binance.js';
import { MODES, ADMIN_CHAT_ID, CONFIG, RISK_PERCENT_OPTIONS, LEVERAGE_OPTIONS, LANGUAGE_OPTIONS } from './config.js';
import { closeTradeManually, closeAllTradesForUser, moveTakeProfit, moveStopLoss } from './trade.js';

const MODE_LABELS = {
  [MODES.SPOT]: '💰 Spot',
  [MODES.SPOT_TESTNET]: '🧫 Spot Testnet',
  [MODES.FUTURES_TESTNET]: '🧪 Futures Testnet',
  [MODES.FUTURES_REAL]: '🔥 Futures Real',
};

function isFuturesMode(mode) {
  return mode === MODES.FUTURES_TESTNET || mode === MODES.FUTURES_REAL;
}

export function isAdmin(chatId) {
  return String(chatId) === String(ADMIN_CHAT_ID);
}

// ------------------------------------------------------------------
// Safe sending / editing — every message in this file goes through HTML
// parse mode (only &, <, > need escaping, and we control that fully via the
// bold()/italic()/code() helpers), with a last-resort plain-text fallback
// in case Telegram ever rejects a message for any formatting reason. This
// guarantees a "400: Bad Request: can't parse entities" error can never
// surface to a user or crash a handler.
// ------------------------------------------------------------------

function isParseError(err) {
  const desc = err?.description || err?.message || '';
  return /can't parse entities|can't find end|unsupported start tag/i.test(desc);
}

async function safeReply(ctx, text, extra = {}) {
  try {
    return await ctx.reply(text, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    if (isParseError(err)) {
      logger.warn('SYSTEM', `Telegram parse error on reply, falling back to plain text: ${err.description || err.message}`);
      return ctx.reply(stripHtml(text), { ...extra, parse_mode: undefined });
    }
    throw err;
  }
}

async function safeEditOrReply(ctx, text, keyboard) {
  try {
    await ctx.editMessageText(text, { reply_markup: keyboard, parse_mode: 'HTML' });
    return;
  } catch (err) {
    if (isParseError(err)) {
      logger.warn('SYSTEM', `Telegram parse error on edit, falling back to plain text: ${err.description || err.message}`);
      try {
        await ctx.editMessageText(stripHtml(text), { reply_markup: keyboard });
        return;
      } catch {
        /* fall through to reply below */
      }
    }
  }
  try {
    await ctx.reply(text, { reply_markup: keyboard, parse_mode: 'HTML' });
  } catch (err) {
    if (isParseError(err)) {
      await ctx.reply(stripHtml(text), { reply_markup: keyboard });
    } else {
      throw err;
    }
  }
}

// ------------------------------------------------------------------
// Auto-refreshing dashboard: when a user opens the Home screen, the
// message is live-edited every 10 seconds for a bounded window so the
// account snapshot, PNL, and scanner status stay fresh without the user
// tapping Refresh. Navigating anywhere else stops the timer for that chat.
// ------------------------------------------------------------------
const activeDashboards = new Map(); // chatId -> intervalId

function stopDashboardRefresh(chatId) {
  const timer = activeDashboards.get(chatId);
  if (timer) {
    clearInterval(timer);
    activeDashboards.delete(chatId);
  }
}

function startDashboardRefresh(ctx) {
  const chatId = ctx.chat.id;
  stopDashboardRefresh(chatId);
  const messageId = ctx.callbackQuery?.message?.message_id ?? ctx.msg?.message_id;
  if (!messageId) return;

  let ticks = 0;
  const timer = setInterval(async () => {
    ticks++;
    if (ticks > CONFIG.DASHBOARD_AUTO_REFRESH_MAX_TICKS) {
      stopDashboardRefresh(chatId);
      return;
    }
    try {
      const user = database.getUser(chatId);
      if (!user) {
        stopDashboardRefresh(chatId);
        return;
      }
      const { text, keyboard } = await buildHomeDashboard(chatId, user);
      try {
        await ctx.api.editMessageText(chatId, messageId, text, { reply_markup: keyboard, parse_mode: 'HTML' });
      } catch (err) {
        if (isParseError(err)) {
          await ctx.api.editMessageText(chatId, messageId, stripHtml(text), { reply_markup: keyboard });
        } else {
          throw err;
        }
      }
    } catch (err) {
      // "message is not modified" just means nothing changed since the last
      // tick — harmless, keep the timer running. Anything else (message
      // deleted, chat blocked the bot, etc.) means we should stop trying.
      if (!String(err.description || err.message || '').includes('message is not modified')) {
        stopDashboardRefresh(chatId);
      }
    }
  }, CONFIG.DASHBOARD_AUTO_REFRESH_MS);

  activeDashboards.set(chatId, timer);
}

function mainMenuKeyboard(chatId) {
  const kb = new InlineKeyboard()
    .text('🔄 Refresh', 'menu:home')
    .text('📊 Trade', 'menu:trade')
    .row()
    .text('🛰 Scanner', 'menu:scanner')
    .text('🧾 Orders', 'menu:orders')
    .row()
    .text('📡 Signals', 'menu:signals')
    .text('📜 History', 'menu:history')
    .row()
    .text('📈 Statistics', 'menu:stats')
    .text('🔐 API', 'menu:api')
    .row()
    .text('⚙️ Settings', 'menu:settings')
    .text('👤 Profile', 'menu:profile')
    .row()
    .text('🚪 Disconnect', 'api:disconnect:confirm')
    .row();
  if (isAdmin(chatId)) {
    kb.text('🛠 Admin Panel', 'admin:home').row();
  }
  return kb;
}

/** Builds the full "beautiful" home dashboard: account snapshot + PNL + bot/scanner status. */
async function buildHomeDashboard(chatId, user) {
  const apiRow = database.getApiKeys(chatId);
  const mode = user.mode;
  const isFutures = isFuturesMode(mode);

  const maxActiveRaw = database.getMaxActiveTrades(mode) ?? CONFIG.DEFAULT_MAX_ACTIVE_TRADES;
  const maxActiveDisplay = maxActiveRaw === Infinity ? '∞' : maxActiveRaw;
  const currentTrades = database.countOpenTrades(mode);
  const queueSize = database.getQueuedSignals(mode).length;
  const scannerState = database.getScannerStateRaw(mode);
  const scannerStatusLabel =
    scannerState?.status === 'GEO_BLOCKED' ? '🚫 Geo-Restricted' : scannerState?.status || 'STOPPED';

  const allTime = database.getAllTimeStats();
  const totalTrades = allTime.total_trades || 0;
  const winRate = totalTrades > 0 ? ((allTime.wins || 0) / totalTrades) * 100 : 0;
  const lossRate = totalTrades > 0 ? ((allTime.losses || 0) / totalTrades) * 100 : 0;

  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const sumPnl = (rows) => rows.reduce((s, r) => s + r.profit - r.loss, 0);
  const todayPnl = sumPnl(database.getStatsSince(today));
  const weekPnl = sumPnl(database.getStatsSince(weekAgo));
  const monthPnl = sumPnl(database.getStatsSince(monthAgo));

  let accountBlock;
  if (!apiRow) {
    accountBlock = italic('🔐 No API connected yet — tap API below to get started.');
  } else if (!apiRow.verified) {
    accountBlock = italic('⚠️ API saved but not verified — tap ✅ Check API in the API menu.');
  } else {
    try {
      const client = new BinanceClient({ apiKey: decrypt(apiRow.api_key_enc), apiSecret: decrypt(apiRow.api_secret_enc), mode });
      const snap = await client.accountSnapshot();
      accountBlock =
        `💼 Account: ${bold(isFutures ? 'Futures' : 'Spot')}\n` +
        `💰 Wallet Balance: ${bold(fmtUsd(snap.walletBalance))}\n` +
        `✅ Available Balance: ${bold(fmtUsd(snap.availableBalance))}\n` +
        (isFutures ? `📐 Margin Balance: ${bold(fmtUsd(snap.marginBalance))}\n` : '') +
        (isFutures ? `📊 Unrealized PNL: ${bold(fmtUsd(snap.unrealizedPnl))}\n` : '') +
        (isFutures ? `📌 Exchange Positions: ${bold(snap.openPositions)}\n` : '');
    } catch (err) {
      accountBlock = `⚠️ ${italic('Could not load account data: ' + err.message)}`;
    }
  }

  const text =
    `🤖 ${bold('Binance AI Auto Trading Bot')}\n\n` +
    `${accountBlock}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `📅 Today: ${bold(fmtUsd(todayPnl))}   📆 Week: ${bold(fmtUsd(weekPnl))}\n` +
    `🗓 Month: ${bold(fmtUsd(monthPnl))}\n` +
    `✅ Win Rate: ${bold(winRate.toFixed(1) + '%')}   ❌ Loss Rate: ${bold(lossRate.toFixed(1) + '%')}\n` +
    `━━━━━━━━━━━━━━━━━━\n` +
    `🛰 Scanner: ${bold(scannerStatusLabel)}   🤖 Auto-Trade: ${bold(user.auto_trade ? 'ON ✅' : 'OFF ⛔')}\n` +
    `📊 Trades: ${bold(currentTrades + '/' + maxActiveDisplay)}   ⏳ Queue: ${bold(queueSize)}\n` +
    `⚙️ Mode: ${bold(MODE_LABELS[mode])}\n\n` +
    `${italic('Live — refreshes automatically every 10s. Tap 🔄 Refresh to reset.')}`;

  return { text, keyboard: mainMenuKeyboard(chatId) };
}

// ============================================================
// API management
// ============================================================

function apiMenuKeyboard() {
  return new InlineKeyboard()
    .text('🔐 Connect API', 'api:connect')
    .text('🔄 Update API', 'api:connect')
    .row()
    .text('❌ Remove API', 'api:remove')
    .text('✅ Check API', 'api:check')
    .row()
    .text('⬅️ Back', 'menu:home');
}

async function showApiMenu(ctx) {
  const chatId = ctx.chat.id;
  const row = database.getApiKeys(chatId);
  const status = row ? (row.verified ? '✅ Connected & Verified' : '⚠️ Saved but not verified') : '❌ Not connected';
  const text =
    `🔐 ${bold('API Management')}\n\n` +
    `Status: ${escapeHtml(status)}\n\n` +
    `Your API keys are encrypted with AES-256-GCM before being stored. Your Secret Key is never shown again after saving.\n\n` +
    `Choose an action:`;
  await safeEditOrReply(ctx, text, apiMenuKeyboard());
}

async function beginConnectApi(ctx) {
  ctx.session.step = 'AWAITING_API_KEY';
  await safeReply(ctx, `🔐 Please send your Binance ${bold('API Key')} now.\n\n(You can generate one at binance.com → API Management)`);
}

async function handleApiKeyInput(ctx) {
  const key = ctx.message.text.trim();
  if (!isValidBinanceKey(key)) {
    await ctx.reply('⚠️ That does not look like a valid API key. Please send a valid Binance API Key.');
    return;
  }
  ctx.session.tempApiKey = key;
  ctx.session.step = 'AWAITING_API_SECRET';
  await safeReply(ctx, `🔑 Now please send your Binance ${bold('Secret Key')}.`);
}

async function handleApiSecretInput(ctx) {
  const secret = ctx.message.text.trim();
  if (!isValidBinanceKey(secret)) {
    await ctx.reply('⚠️ That does not look like a valid Secret Key. Please send a valid Binance Secret Key.');
    return;
  }
  const chatId = ctx.chat.id;
  const apiKey = ctx.session.tempApiKey;
  ctx.session.tempApiKey = null;
  ctx.session.step = null;

  database.saveApiKeys(chatId, encrypt(apiKey), encrypt(secret));
  logger.info('API', `API keys saved for chat ${chatId} (pending verification)`);

  await ctx.reply('🔎 Verifying your API keys with Binance, please wait...');

  const user = database.getUser(chatId);
  const mode = user?.mode || MODES.FUTURES_TESTNET;
  const result = await verifyApiKeys(apiKey, secret, mode);

  if (result.ok) {
    database.setApiVerified(chatId, true);
    logger.success('API', `API verified for chat ${chatId} in mode ${mode}`);
    await safeReply(
      ctx,
      `✅ ${bold('API Connected & Verified!')}\n\nMode: ${escapeHtml(MODE_LABELS[mode])}\nKey: ${code(maskKey(apiKey))}\n\nAuto trading is now active for your account.`,
      { reply_markup: mainMenuKeyboard(chatId) }
    );
  } else {
    database.setApiVerified(chatId, false);
    logger.warn('API', `API verification failed for chat ${chatId}: ${result.error}`);
    await safeReply(
      ctx,
      `❌ ${bold('API Verification Failed')}\n\nReason: ${escapeHtml(result.error)}\n\nPlease double-check your keys and permissions (Enable Reading + Enable Spot/Futures Trading), then try again via 🔄 Update API.`,
      { reply_markup: apiMenuKeyboard() }
    );
  }
}

async function removeApi(ctx) {
  const chatId = ctx.chat.id;
  database.removeApiKeys(chatId);
  logger.info('API', `API keys removed for chat ${chatId}`);
  await safeEditOrReply(ctx, '🗑 Your API keys have been removed.', apiMenuKeyboard());
}

async function checkApi(ctx) {
  const chatId = ctx.chat.id;
  const row = database.getApiKeys(chatId);
  if (!row) {
    await safeEditOrReply(ctx, '❌ No API keys connected yet. Tap 🔐 Connect API to get started.', apiMenuKeyboard());
    return;
  }
  const user = database.getUser(chatId);
  const apiKey = decrypt(row.api_key_enc);
  const apiSecret = decrypt(row.api_secret_enc);
  const result = await verifyApiKeys(apiKey, apiSecret, user.mode);
  database.setApiVerified(chatId, result.ok);
  const text = result.ok
    ? `✅ ${bold('API is valid and working')} for mode ${escapeHtml(MODE_LABELS[user.mode])}.`
    : `❌ ${bold('API check failed')}: ${escapeHtml(result.error)}`;
  await safeEditOrReply(ctx, text, apiMenuKeyboard());
}

// ============================================================
// Settings (mode / risk% / leverage / auto-trade / notifications / language)
// ============================================================

function settingsKeyboard(user) {
  const kb = new InlineKeyboard()
    .text(`${user.mode === MODES.SPOT ? '✅ ' : ''}💰 Spot`, 'settings:mode:SPOT')
    .row()
    .text(`${user.mode === MODES.SPOT_TESTNET ? '✅ ' : ''}🧫 Spot Testnet`, 'settings:mode:SPOT_TESTNET')
    .row()
    .text(`${user.mode === MODES.FUTURES_TESTNET ? '✅ ' : ''}🧪 Futures Testnet`, 'settings:mode:FUTURES_TESTNET')
    .row()
    .text(`${user.mode === MODES.FUTURES_REAL ? '✅ ' : ''}🔥 Futures Real`, 'settings:mode:FUTURES_REAL')
    .row();

  RISK_PERCENT_OPTIONS.forEach((v, i) => {
    kb.text(v === user.risk_percent ? `• Risk ${v}%` : `Risk ${v}%`, `settings:risk:${v}`);
    if (i % 3 === 2) kb.row();
  });
  kb.row();

  LEVERAGE_OPTIONS.forEach((v, i) => {
    const label = v === 0 ? 'Auto' : `${v}x`;
    kb.text(v === user.leverage_pref ? `• Lev ${label}` : `Lev ${label}`, `settings:leverage:${v}`);
    if (i % 4 === 3) kb.row();
  });
  kb.row();

  kb.text(user.auto_trade ? '⛔ Turn Auto-Trade OFF' : '✅ Turn Auto-Trade ON', 'settings:autotrade:toggle').row();
  kb.text(user.notifications_enabled ? '🔕 Mute Notifications' : '🔔 Unmute Notifications', 'settings:notifications:toggle').row();

  LANGUAGE_OPTIONS.forEach((l) => {
    kb.text(l.code === user.language ? `• ${l.label}` : l.label, `settings:lang:${l.code}`);
  });
  kb.row();

  kb.text('⬅️ Back', 'menu:home');
  return kb;
}

async function showSettings(ctx) {
  const chatId = ctx.chat.id;
  const user = database.getUser(chatId);
  const text =
    `⚙️ ${bold('Settings')}\n\n` +
    `Trading mode requires its own verified API connection per mode.\n\n` +
    `Mode: ${bold(MODE_LABELS[user.mode])}\n` +
    `Risk per trade: ${bold(user.risk_percent + '%')}\n` +
    `Leverage: ${bold(user.leverage_pref === 0 ? 'Auto (confidence/RR based)' : user.leverage_pref + 'x')}\n` +
    `Auto-Trade: ${bold(user.auto_trade ? 'ON' : 'OFF')}\n` +
    `Notifications: ${bold(user.notifications_enabled ? 'ON' : 'OFF')}\n` +
    `Language: ${bold((LANGUAGE_OPTIONS.find((l) => l.code === user.language) || {}).label || user.language)}`;
  await safeEditOrReply(ctx, text, settingsKeyboard(user));
}

// ============================================================
// Balance
// ============================================================

async function showBalance(ctx) {
  const chatId = ctx.chat.id;
  const user = database.getUser(chatId);
  const row = database.getApiKeys(chatId);
  if (!row || !row.verified) {
    await safeEditOrReply(
      ctx,
      '⚠️ Connect and verify your API key first (🔐 API menu) to view your balance.',
      mainMenuKeyboard(chatId)
    );
    return;
  }
  try {
    const client = new BinanceClient({ apiKey: decrypt(row.api_key_enc), apiSecret: decrypt(row.api_secret_enc), mode: user.mode });
    const snap = await client.accountSnapshot();
    const openTrades = database.getOpenTradesForUser(chatId);
    const isFutures = isFuturesMode(user.mode);
    const text =
      `💵 ${bold('Balance')} (${escapeHtml(MODE_LABELS[user.mode])})\n\n` +
      `Wallet Balance: ${bold(fmtUsd(snap.walletBalance))}\n` +
      `Available Balance: ${bold(fmtUsd(snap.availableBalance))}\n` +
      (isFutures ? `Margin Balance: ${bold(fmtUsd(snap.marginBalance))}\n` : '') +
      (isFutures ? `Cross Wallet: ${bold(fmtUsd(snap.crossMargin))}\n` : '') +
      (isFutures ? `Unrealized PNL: ${bold(fmtUsd(snap.unrealizedPnl))}\n` : '') +
      `Open Trades (bot): ${bold(openTrades.length)}`;
    await safeEditOrReply(ctx, text, mainMenuKeyboard(chatId));
  } catch (err) {
    await safeEditOrReply(ctx, `❌ Failed to fetch balance: ${escapeHtml(err.message)}`, mainMenuKeyboard(chatId));
  }
}

// ============================================================
// Trade management
// ============================================================

function tradeCardText(trade, currentPrice) {
  const direction = trade.side === 'BUY' ? 'LONG' : 'SHORT';
  const priceDiff = direction === 'LONG' ? currentPrice - trade.entry_price : trade.entry_price - currentPrice;
  const pnl = priceDiff * trade.qty * (trade.leverage || 1);
  const marginUsed = trade.margin_used || (trade.entry_price * trade.qty) / (trade.leverage || 1);
  const roi = marginUsed > 0 ? (pnl / marginUsed) * 100 : 0;

  return (
    `${bold(trade.symbol)} — ${direction} (#${trade.id})\n` +
    `Entry: ${code(fmtPrice(trade.entry_price))}  Current: ${code(fmtPrice(currentPrice))}\n` +
    `SL: ${code(fmtPrice(trade.sl))}  TP: ${code(fmtPrice(trade.tp))}\n` +
    `Qty: ${code(trade.qty)}  Leverage: ${code(trade.leverage + 'x')}\n` +
    `Margin: ${code(fmtUsd(marginUsed))}` +
    (trade.liquidation_price ? `  Liq: ${code(fmtPrice(trade.liquidation_price))}\n` : '\n') +
    `PNL: ${bold(fmtUsd(pnl))}  ROI: ${bold(fmtPct(roi))}\n`
  );
}

async function showOpenTrades(ctx) {
  const chatId = ctx.chat.id;
  const user = database.getUser(chatId);
  const trades = database.getOpenTradesForUser(chatId);

  if (trades.length === 0) {
    await safeEditOrReply(ctx, `📊 ${bold('Open Trades')}\n\nYou have no open trades right now.`, mainMenuKeyboard(chatId));
    return;
  }

  const row = database.getApiKeys(chatId);
  let client = null;
  if (row) {
    client = new BinanceClient({ apiKey: decrypt(row.api_key_enc), apiSecret: decrypt(row.api_secret_enc), mode: user.mode });
  }

  let text = `📊 ${bold('Open Trades')} (${trades.length})\n\n`;
  const kb = new InlineKeyboard();

  for (const trade of trades) {
    let currentPrice = trade.entry_price;
    try {
      if (client) currentPrice = await client.price(trade.symbol);
    } catch {
      /* keep entry price as fallback */
    }
    text += tradeCardText(trade, currentPrice) + '\n';
    kb.text(`Close #${trade.id}`, `trade:close:${trade.id}`).row();
    kb.text(`Move TP #${trade.id}`, `trade:movetp:${trade.id}`).text(`Move SL #${trade.id}`, `trade:movesl:${trade.id}`).row();
  }

  kb.text('❌ Close All', 'trade:closeall').text('🔄 Refresh', 'menu:trade').row();
  kb.text('⬅️ Back', 'menu:home');

  await safeEditOrReply(ctx, text, kb);
}

async function handleCloseTrade(ctx, tradeId) {
  await ctx.answerCallbackQuery({ text: 'Closing trade...' });
  try {
    await closeTradeManually(tradeId);
    await safeReply(ctx, `✅ Trade #${tradeId} closed.`);
  } catch (err) {
    await safeReply(ctx, `❌ Failed to close trade #${tradeId}: ${escapeHtml(err.message)}`);
  }
  await showOpenTrades(ctx);
}

async function handleCloseAll(ctx) {
  await ctx.answerCallbackQuery({ text: 'Closing all trades...' });
  const chatId = ctx.chat.id;
  const closed = await closeAllTradesForUser(chatId);
  await safeReply(ctx, `✅ Closed ${closed} trade(s).`);
  await showOpenTrades(ctx);
}

// ============================================================
// Orders (raw exchange open orders — TP/SL working orders)
// ============================================================

async function showOrders(ctx) {
  const chatId = ctx.chat.id;
  const user = database.getUser(chatId);
  const row = database.getApiKeys(chatId);
  if (!row || !row.verified) {
    await safeEditOrReply(ctx, '⚠️ Connect and verify your API key first to view orders.', mainMenuKeyboard(chatId));
    return;
  }
  try {
    const client = new BinanceClient({ apiKey: decrypt(row.api_key_enc), apiSecret: decrypt(row.api_secret_enc), mode: user.mode });
    const openTrades = database.getOpenTradesForUser(chatId);
    const symbols = [...new Set(openTrades.map((t) => t.symbol))];

    if (symbols.length === 0) {
      await safeEditOrReply(ctx, `🧾 ${bold('Open Orders')}\n\nNo open trades, so no working orders.`, mainMenuKeyboard(chatId));
      return;
    }

    let text = `🧾 ${bold('Open Orders')}\n\n`;
    let found = false;
    for (const symbol of symbols) {
      const orders = await client.openOrders(symbol);
      if (!orders.length) continue;
      found = true;
      text += `${bold(symbol)}\n`;
      for (const o of orders) {
        text += `  ${escapeHtml(o.type)} ${escapeHtml(o.side)} @ ${code(o.stopPrice || o.price)} (${escapeHtml(o.status)})\n`;
      }
    }
    if (!found) text += italic('No working orders found.');
    await safeEditOrReply(ctx, text, mainMenuKeyboard(chatId));
  } catch (err) {
    await safeEditOrReply(ctx, `❌ Failed to fetch orders: ${escapeHtml(err.message)}`, mainMenuKeyboard(chatId));
  }
}

// ============================================================
// History & Statistics
// ============================================================

async function showHistory(ctx) {
  const chatId = ctx.chat.id;
  const trades = database.getClosedTradesForUser(chatId, 15);
  if (trades.length === 0) {
    await safeEditOrReply(ctx, `📜 ${bold('Trade History')}\n\nNo closed trades yet.`, mainMenuKeyboard(chatId));
    return;
  }
  let text = `📜 ${bold('Trade History')} (last ${trades.length})\n\n`;
  for (const t of trades) {
    const direction = t.side === 'BUY' ? 'LONG' : 'SHORT';
    text += `${bold(t.symbol)} ${direction} — PNL: ${fmtUsd(t.pnl)} (${fmtPct(t.roi)}) — ${escapeHtml(t.close_reason)}\n`;
  }
  await safeEditOrReply(ctx, text, mainMenuKeyboard(chatId));
}

async function showStats(ctx) {
  const all = database.getAllTimeStats();
  const totalTrades = all.total_trades || 0;
  const wins = all.wins || 0;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const openTrades = database.getOpenTrades().length;

  const text =
    `📈 ${bold('Statistics')}\n\n` +
    `Total Trades: ${bold(totalTrades)}\n` +
    `Running: ${bold(openTrades)}\n` +
    `Closed: ${bold(totalTrades)}\n` +
    `Win Rate: ${bold(winRate.toFixed(1) + '%')}\n` +
    `Total Profit: ${bold(fmtUsd(all.total_profit || 0))}\n` +
    `Total Loss: ${bold(fmtUsd(all.total_loss || 0))}\n` +
    `Net PNL: ${bold(fmtUsd((all.total_profit || 0) + (all.total_loss || 0)))}`;

  await safeEditOrReply(ctx, text, mainMenuKeyboard(ctx.chat.id));
}

async function showSignals(ctx) {
  const signals = database.getRecentSignals(10);
  if (signals.length === 0) {
    await safeEditOrReply(
      ctx,
      `📡 ${bold('Recent Signals')}\n\nNo signals yet. The scanner is still searching for high-probability setups.`,
      mainMenuKeyboard(ctx.chat.id)
    );
    return;
  }
  let text = `📡 ${bold('Recent Signals')}\n\n`;
  for (const s of signals) {
    text += `${bold(s.symbol)} ${s.direction} — ${s.confidence}% conf, RR ${s.rr} — ${italic(s.status)}\n`;
  }
  await safeEditOrReply(ctx, text, mainMenuKeyboard(ctx.chat.id));
}

async function showScannerStatus(ctx) {
  const states = database.getAllScannerStates();
  let text = `🛰 ${bold('Scanner Status')}\n\n`;
  for (const s of states) {
    const statusLabel = s.status === 'GEO_BLOCKED' ? '🚫 Geo-Restricted' : s.status;
    text +=
      `${bold(MODE_LABELS[s.mode] || s.mode)}: ${escapeHtml(statusLabel)}\n` +
      `Pairs scanned: ${s.pairs_scanned} / ${s.total_pairs}\n` +
      `Last scan: ${escapeHtml(s.last_scan_at || 'N/A')}\n` +
      `Queued signals: ${database.getQueuedSignals(s.mode).length}\n` +
      `Best opportunity: ${escapeHtml(s.best_symbol || 'N/A')} (${(s.best_score || 0).toFixed(0)}%)\n\n`;
  }
  await safeEditOrReply(ctx, text, mainMenuKeyboard(ctx.chat.id));
}

async function showProfile(ctx) {
  const chatId = ctx.chat.id;
  const user = database.getUser(chatId);
  const apiRow = database.getApiKeys(chatId);
  const text =
    `👤 ${bold('Profile')}\n\n` +
    `Chat ID: ${code(chatId)}\n` +
    `Mode: ${bold(MODE_LABELS[user.mode])}\n` +
    `Risk per trade: ${bold(user.risk_percent + '%')}\n` +
    `Leverage: ${bold(user.leverage_pref === 0 ? 'Auto' : user.leverage_pref + 'x')}\n` +
    `Auto-Trade: ${bold(user.auto_trade ? 'ON' : 'OFF')}\n` +
    `Notifications: ${bold(user.notifications_enabled ? 'ON' : 'OFF')}\n` +
    `API Status: ${bold(apiRow ? (apiRow.verified ? 'Verified ✅' : 'Unverified ⚠️') : 'Not connected ❌')}\n` +
    `Member since: ${escapeHtml(user.created_at)}`;
  await safeEditOrReply(ctx, text, mainMenuKeyboard(chatId));
}

// ============================================================
// Registration
// ============================================================

export function registerTelegramHandlers(bot) {
  // Stop any live-refreshing dashboard timer whenever the user navigates
  // away from Home, so we never keep editing a message nobody is looking at.
  bot.use((ctx, next) => {
    const data = ctx.callbackQuery?.data;
    const chatId = ctx.chat?.id;
    if (chatId && data && data !== 'menu:home') {
      stopDashboardRefresh(chatId);
    }
    return next();
  });

  bot.command('start', async (ctx) => {
    const user = database.upsertUser(ctx.chat.id, ctx.from?.username || ctx.from?.first_name);
    logger.info('USER', `User started bot: ${ctx.chat.id} (${user.username || 'unknown'})`);
    const { text, keyboard } = await buildHomeDashboard(ctx.chat.id, user);
    await safeReply(ctx, text, { reply_markup: keyboard });
  });

  bot.callbackQuery('menu:home', async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = database.getUser(ctx.chat.id) || database.upsertUser(ctx.chat.id, ctx.from?.username);
    const { text, keyboard } = await buildHomeDashboard(ctx.chat.id, user);
    await safeEditOrReply(ctx, text, keyboard);
    startDashboardRefresh(ctx);
  });

  bot.callbackQuery('menu:balance', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showBalance(ctx);
  });

  bot.callbackQuery('menu:trade', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showOpenTrades(ctx);
  });

  bot.callbackQuery('menu:orders', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showOrders(ctx);
  });

  bot.callbackQuery('menu:scanner', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showScannerStatus(ctx);
  });

  bot.callbackQuery('menu:signals', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showSignals(ctx);
  });

  bot.callbackQuery('menu:history', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showHistory(ctx);
  });

  bot.callbackQuery('menu:stats', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showStats(ctx);
  });

  bot.callbackQuery('menu:api', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showApiMenu(ctx);
  });

  bot.callbackQuery('menu:settings', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showSettings(ctx);
  });

  bot.callbackQuery('menu:profile', async (ctx) => {
    await ctx.answerCallbackQuery();
    await showProfile(ctx);
  });

  bot.callbackQuery('api:connect', async (ctx) => {
    await ctx.answerCallbackQuery();
    await beginConnectApi(ctx);
  });

  bot.callbackQuery('api:remove', async (ctx) => {
    await ctx.answerCallbackQuery();
    await removeApi(ctx);
  });

  bot.callbackQuery('api:check', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Checking...' });
    await checkApi(ctx);
  });

  bot.callbackQuery('api:disconnect:confirm', async (ctx) => {
    await ctx.answerCallbackQuery();
    await safeEditOrReply(
      ctx,
      `🚪 ${bold('Disconnect?')}\n\nThis removes your API keys and turns off auto-trading. Your trade history stays intact. Continue?`,
      new InlineKeyboard().text('✅ Yes, disconnect', 'api:disconnect:do').text('❌ Cancel', 'menu:home').row()
    );
  });

  bot.callbackQuery('api:disconnect:do', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Disconnected' });
    const chatId = ctx.chat.id;
    database.removeApiKeys(chatId);
    database.setAutoTrade(chatId, false);
    logger.info('USER', `User ${chatId} disconnected their API`);
    const user = database.getUser(chatId);
    const { text, keyboard } = await buildHomeDashboard(chatId, user);
    await safeEditOrReply(ctx, text, keyboard);
  });

  bot.callbackQuery(/^settings:mode:(.+)$/, async (ctx) => {
    const mode = ctx.match[1];
    await ctx.answerCallbackQuery({ text: `Mode set to ${mode}` });
    database.setUserMode(ctx.chat.id, mode);
    database.setApiVerified(ctx.chat.id, false);
    logger.info('USER', `User ${ctx.chat.id} switched mode to ${mode}`);
    await showSettings(ctx);
  });

  bot.callbackQuery(/^settings:risk:([\d.]+)$/, async (ctx) => {
    const value = Number(ctx.match[1]);
    database.setRiskPercent(ctx.chat.id, value);
    logger.info('USER', `User ${ctx.chat.id} set risk per trade to ${value}%`);
    await ctx.answerCallbackQuery({ text: `Risk per trade set to ${value}%` });
    await showSettings(ctx);
  });

  bot.callbackQuery(/^settings:leverage:(\d+)$/, async (ctx) => {
    const value = Number(ctx.match[1]);
    database.setLeveragePref(ctx.chat.id, value);
    logger.info('USER', `User ${ctx.chat.id} set leverage preference to ${value === 0 ? 'auto' : value + 'x'}`);
    await ctx.answerCallbackQuery({ text: value === 0 ? 'Leverage set to Auto' : `Leverage set to ${value}x` });
    await showSettings(ctx);
  });

  bot.callbackQuery('settings:autotrade:toggle', async (ctx) => {
    const user = database.getUser(ctx.chat.id);
    database.setAutoTrade(ctx.chat.id, !user.auto_trade);
    logger.info('USER', `User ${ctx.chat.id} turned Auto-Trade ${!user.auto_trade ? 'ON' : 'OFF'}`);
    await ctx.answerCallbackQuery({ text: `Auto-Trade ${!user.auto_trade ? 'enabled' : 'disabled'}` });
    await showSettings(ctx);
  });

  bot.callbackQuery('settings:notifications:toggle', async (ctx) => {
    const user = database.getUser(ctx.chat.id);
    database.setNotifications(ctx.chat.id, !user.notifications_enabled);
    await ctx.answerCallbackQuery({ text: `Notifications ${!user.notifications_enabled ? 'enabled' : 'muted'}` });
    await showSettings(ctx);
  });

  bot.callbackQuery(/^settings:lang:(.+)$/, async (ctx) => {
    const code2 = ctx.match[1];
    database.setLanguage(ctx.chat.id, code2);
    await ctx.answerCallbackQuery({ text: `Language updated` });
    await showSettings(ctx);
  });

  bot.callbackQuery(/^trade:close:(\d+)$/, async (ctx) => {
    await handleCloseTrade(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery('trade:closeall', async (ctx) => {
    await handleCloseAll(ctx);
  });

  bot.callbackQuery(/^trade:movetp:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.step = `AWAITING_NEW_TP:${ctx.match[1]}`;
    await safeReply(ctx, `Send the new Take Profit price for trade #${ctx.match[1]}:`);
  });

  bot.callbackQuery(/^trade:movesl:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.step = `AWAITING_NEW_SL:${ctx.match[1]}`;
    await safeReply(ctx, `Send the new Stop Loss price for trade #${ctx.match[1]}:`);
  });

  // Text input router (handles multi-step conversations)
  bot.on('message:text', async (ctx, next) => {
    const step = ctx.session.step;
    if (!step) return next();

    if (step === 'AWAITING_API_KEY') return handleApiKeyInput(ctx);
    if (step === 'AWAITING_API_SECRET') return handleApiSecretInput(ctx);

    if (step.startsWith('AWAITING_NEW_TP:')) {
      const tradeId = Number(step.split(':')[1]);
      const value = Number(ctx.message.text.trim());
      ctx.session.step = null;
      if (Number.isNaN(value) || value <= 0) return ctx.reply('⚠️ Invalid price.');
      try {
        await moveTakeProfit(tradeId, value);
        await safeReply(ctx, `✅ TP for trade #${tradeId} updated to ${value}`);
      } catch (err) {
        await safeReply(ctx, `❌ Failed to update TP: ${escapeHtml(err.message)}`);
      }
      return;
    }

    if (step.startsWith('AWAITING_NEW_SL:')) {
      const tradeId = Number(step.split(':')[1]);
      const value = Number(ctx.message.text.trim());
      ctx.session.step = null;
      if (Number.isNaN(value) || value <= 0) return ctx.reply('⚠️ Invalid price.');
      try {
        await moveStopLoss(tradeId, value);
        await safeReply(ctx, `✅ SL for trade #${tradeId} updated to ${value}`);
      } catch (err) {
        await safeReply(ctx, `❌ Failed to update SL: ${escapeHtml(err.message)}`);
      }
      return;
    }

    return next();
  });
}

export { mainMenuKeyboard, safeEditOrReply, safeReply, MODE_LABELS };
