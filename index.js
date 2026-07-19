import database from './database.js';
import logger, { attachDatabase } from './logger.js';
import { launchBot, bot } from './bot.js';
import { startAllScanners, stopAllScanners } from './scanner.js';
import { startScheduler, stopScheduler } from './scheduler.js';

attachDatabase(database);

async function main() {
  logger.success('SYSTEM', '========================================');
  logger.success('SYSTEM', ' Binance AI Auto Trading Telegram Bot');
  logger.success('SYSTEM', '========================================');

  await launchBot();
  startAllScanners();
  startScheduler();

  logger.success('SYSTEM', 'All systems operational. Scanner running continuously, never stopping.');
}

async function shutdown(signal) {
  logger.warn('SYSTEM', `Received ${signal}, shutting down gracefully...`);
  try {
    stopAllScanners();
    stopScheduler();
    await bot.stop();
  } catch (err) {
    logger.error('SYSTEM', `Error during shutdown: ${err.message}`);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error('SYSTEM', `Unhandled rejection: ${reason?.message || reason}`);
});

process.on('uncaughtException', (err) => {
  logger.error('SYSTEM', `Uncaught exception: ${err.message}`);
});

main().catch((err) => {
  logger.error('SYSTEM', `Fatal startup error: ${err.message}`);
  process.exit(1);
});
