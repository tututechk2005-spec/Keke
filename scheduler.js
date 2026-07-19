import database from './database.js';
import logger from './logger.js';
import { CONFIG, MODES } from './config.js';
import { monitorTrade, tryExecuteSignal } from './trade.js';
import { getNextQueuedSignal, cleanupExpiredSignals } from './signals.js';

let monitorTimer = null;
let queueTimer = null;
let statsTimer = null;

async function monitorAllOpenTrades() {
  const openTrades = database.getOpenTrades();
  for (const trade of openTrades) {
    try {
      await monitorTrade(trade);
    } catch (err) {
      logger.error('TRADE', `monitorTrade failed for #${trade.id} (${trade.symbol}): ${err.message}`);
    }
  }
}

async function processQueues() {
  for (const mode of Object.values(MODES)) {
    try {
      cleanupExpiredSignals(mode);

      const maxActive = database.getMaxActiveTrades(mode) ?? CONFIG.DEFAULT_MAX_ACTIVE_TRADES;
      const openCount = database.countOpenTrades(mode);
      if (openCount >= maxActive) continue;

      const next = getNextQueuedSignal(mode);
      if (!next) continue;

      logger.info('SIGNAL', `Slot available for ${mode}, attempting queued signal #${next.id} (${next.symbol})`);
      await tryExecuteSignal(next);
    } catch (err) {
      logger.error('SIGNAL', `Queue processing failed for ${mode}: ${err.message}`);
    }
  }
}

function updateDailyStatsHeartbeat() {
  // Lightweight heartbeat log so admin "Live Logs" shows the bot is alive
  // even during quiet periods with no trades or signals.
  logger.debug('SYSTEM', 'Heartbeat: scheduler alive, trade monitor & queue processor running');
}

export function startScheduler() {
  monitorTimer = setInterval(() => {
    monitorAllOpenTrades().catch((err) => logger.error('TRADE', `Trade monitor loop error: ${err.message}`));
  }, CONFIG.TRADE_MONITOR_INTERVAL_MS);

  queueTimer = setInterval(() => {
    processQueues().catch((err) => logger.error('SIGNAL', `Queue processor loop error: ${err.message}`));
  }, CONFIG.SCAN_INTERVAL_MS);

  statsTimer = setInterval(updateDailyStatsHeartbeat, 5 * 60 * 1000);

  logger.success('SYSTEM', 'Scheduler started: trade monitor, queue processor, and heartbeat are running');
}

export function stopScheduler() {
  if (monitorTimer) clearInterval(monitorTimer);
  if (queueTimer) clearInterval(queueTimer);
  if (statsTimer) clearInterval(statsTimer);
  logger.warn('SYSTEM', 'Scheduler stopped');
}
