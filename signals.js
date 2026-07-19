import database from './database.js';
import logger from './logger.js';
import { CONFIG, ADMIN_CHAT_ID } from './config.js';
import { notify, bold, italic, code } from './utils.js';

/**
 * Sends the "🚨 NEW SIGNAL" alert — this fires the instant a signal clears
 * the confidence/RR filter, BEFORE any Binance filter validation or trade
 * execution is attempted. It is sent unconditionally: independent of
 * whether any user has a connected API, independent of auto-trade being on,
 * and independent of whatever tryExecuteSignal() decides to do afterwards
 * (open / queue / reject). The admin always receives it as a guaranteed
 * fallback recipient (deduplicated against subscribed users), on top of
 * every user subscribed to this mode who hasn't muted notifications.
 */
function notifySignalFound(analysis, mode) {
  const text =
    `🚨 ${bold('NEW SIGNAL')}\n\n` +
    `Pair: ${bold(analysis.symbol)}\n` +
    `Direction: ${bold(analysis.direction)}\n` +
    `Entry: ${code(analysis.entry)}\n` +
    `Stop Loss: ${code(analysis.sl)}\n` +
    `Take Profit: ${code(analysis.tp)}\n` +
    `Confidence: ${bold(analysis.confidence + '%')}\n` +
    `Timeframe: ${bold(analysis.timeframe || 'Multi-TF')}\n` +
    `Status: ${italic('Executing...')}`;

  const recipients = new Set(database.getNotifiableUsersForMode(mode).map((u) => String(u.chat_id)));
  recipients.add(String(ADMIN_CHAT_ID)); // always guaranteed, even with zero subscribed users

  for (const chatId of recipients) {
    notify(chatId, text);
  }
}

/**
 * Attempts to register a brand-new signal for a symbol/mode.
 * Enforces "one active signal per symbol" duplicate protection.
 * Returns { created: boolean, id, duplicate }
 */
export function registerSignal(analysis, mode) {
  const { symbol } = analysis;

  if (database.hasActiveSignal(symbol, mode)) {
    database.incrementScannerCounter(mode, 'duplicates_prevented_today', 1);
    logger.info('SIGNAL', `Duplicate signal ignored for ${symbol} (${mode})`);
    return { created: false, duplicate: true };
  }

  const id = database.createSignal({
    symbol,
    mode,
    direction: analysis.direction,
    confidence: analysis.confidence,
    entry: analysis.entry,
    sl: analysis.sl,
    tp: analysis.tp,
    rr: analysis.rr,
    reasons: JSON.stringify(analysis.reasons || []),
    status: 'PENDING',
  });

  database.incrementScannerCounter(mode, 'signals_today', 1);
  logger.success(
    'SIGNAL',
    `New signal found: ${symbol} ${analysis.direction} (${analysis.confidence}% confidence, RR ${analysis.rr})`
  );

  // Step 2 of the flow (Scanner -> Signal Found -> Send Telegram Signal ->
  // Validate Binance Filters -> Open Trade -> Send Trade Success/Failure):
  // the alert goes out here, BEFORE tryExecuteSignal() (called by the
  // scanner right after this returns) ever touches Binance.
  notifySignalFound(analysis, mode);

  return { created: true, id, duplicate: false };
}

export function ignoreSignal(symbol, mode, reason) {
  database.incrementScannerCounter(mode, 'signals_ignored_today', 1);
  logger.info('SIGNAL', `Signal ignored for ${symbol} (${mode}): ${reason}`);
}

export function queueSignal(signalId) {
  database.updateSignalStatus(signalId, 'QUEUED');
  logger.info('SIGNAL', `Signal #${signalId} queued (max active trades reached)`);
}

export function markSignalOpened(signalId) {
  database.updateSignalStatus(signalId, 'OPENED');
}

export function markSignalIgnoredAfterCreation(signalId) {
  database.updateSignalStatus(signalId, 'IGNORED');
}

export function getNextQueuedSignal(mode) {
  const queued = database.getQueuedSignals(mode);
  return queued.length ? queued[0] : null;
}

export function cleanupExpiredSignals(mode) {
  const cutoff = new Date(Date.now() - CONFIG.SIGNAL_EXPIRY_MS).toISOString();
  const expired = database.expireOldQueuedSignals(mode, cutoff);
  if (expired > 0) {
    logger.info('SIGNAL', `${expired} queued signal(s) expired for ${mode}`);
  }
  return expired;
}
