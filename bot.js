import { Bot, session } from 'grammy';
import { BOT_TOKEN, ADMIN_CHAT_ID } from './config.js';
import logger from './logger.js';
import { notifyBus, safeSendMessage, bold } from './utils.js';
import { registerTelegramHandlers } from './telegram.js';
import { registerAdminHandlers } from './admin.js';

export const bot = new Bot(BOT_TOKEN);

bot.use(
  session({
    initial: () => ({ step: null, tempApiKey: null }),
  })
);

registerTelegramHandlers(bot);
registerAdminHandlers(bot);

bot.catch((err) => {
  const ctx = err.ctx;
  logger.error('TELEGRAM', `Unhandled bot error for update ${ctx?.update?.update_id}: ${err.error?.message || err.message}`);
});

// All outbound notifications (trade opened/closed, signal queued, errors,
// etc.) funnel through here. safeSendMessage always uses HTML parse mode
// and falls back to plain text if Telegram ever rejects the formatting for
// any reason, so a bad message can never silently vanish or crash a caller.
notifyBus.on('notify', ({ chatId, text }) => {
  safeSendMessage(bot.api, chatId, text).catch((err) => {
    logger.warn('TELEGRAM', `Failed to deliver notification to ${chatId}: ${err.message}`);
  });
});

export async function launchBot() {
  logger.success('SYSTEM', 'Telegram bot launching...');
  bot.start({
    onStart: () => {
      logger.success('SYSTEM', 'Telegram bot is now polling for updates');
      notifyBus.emit('notify', {
        chatId: ADMIN_CHAT_ID,
        text: `🤖 ${bold('Bot Started')}\n\nThe Binance AI Auto Trading Bot is now online and scanning the market.`,
      });
    },
  });
}
