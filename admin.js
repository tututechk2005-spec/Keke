import fs from 'fs';
import path from 'path';
import os from 'os';
import { InlineKeyboard, InputFile } from 'grammy';
import database from './database.js';
import logger from './logger.js';
import { ADMIN_CHAT_ID, ADMIN_MAX_TRADE_OPTIONS, MODES, CONFIG, LOG_CATEGORIES, SCANNER_SPEED_PRESETS } from './config.js';
import { startAllScanners, stopAllScanners, restartAllScanners, getScannerSpeedKey, setScannerSpeedKey } from './scanner.js';
import { isAdmin, safeEditOrReply, safeReply } from './telegram.js';
import { bytesToMb, nowIso, bold, italic, code, escapeHtml } from './utils.js';

const START_TIME = Date.now();
const BACKUP_DIR = path.resolve('./backups');
if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });

const LOG_PAGE_SIZE = 10;
const LOG_FILTERS = ['ALL', ...LOG_CATEGORIES, 'ERRORS'];
const MODE_DISPLAY = {
  SPOT: '💰 Spot',
  SPOT_TESTNET: '🧫 Spot Testnet',
  FUTURES_TESTNET: '🧪 Futures Testnet',
  FUTURES_REAL: '🔥 Futures Real',
};

function guard(ctx) {
  return isAdmin(ctx.chat.id);
}

function adminHomeKeyboard() {
  return new InlineKeyboard()
    .text('📊 Dashboard', 'admin:home')
    .text('👥 Users', 'admin:users')
    .row()
    .text('📈 Statistics', 'admin:stats')
    .text('🛰 Scanner', 'admin:scanner')
    .row()
    .text('📜 Logs', 'admin:logs')
    .text('⚙️ Settings', 'admin:settings')
    .row()
    .text('📊 Running Trades', 'admin:trades')
    .text('📈 Max Active Trades', 'admin:maxtrades')
    .row()
    .text('▶️ Start Scanner', 'admin:scanner:start')
    .text('⏹ Stop Scanner', 'admin:scanner:stop')
    .row()
    .text('🔁 Restart Scanner', 'admin:scanner:restart')
    .text('♻️ Restart Bot', 'admin:restartbot')
    .row()
    .text('💾 Backup Database', 'admin:backup')
    .text('📤 Export Database', 'admin:exportdb')
    .row()
    .text('📢 Broadcast', 'admin:broadcast')
    .row()
    .text('⬅️ Back', 'menu:home');
}

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${d}d ${h}h ${m}m ${sec}s`;
}

function totalQueueSize() {
  let total = 0;
  for (const mode of Object.values(MODES)) total += database.getQueuedSignals(mode).length;
  return total;
}

async function showAdminHome(ctx) {
  const totalUsers = database.countUsers();
  const connectedApis = database.countConnectedApis();
  const states = database.getAllScannerStates();
  const runningTrades = database.getOpenTrades().length;
  const dbSize = bytesToMb(database.getDbSizeBytes());
  const queueSize = totalQueueSize();

  let signalsToday = 0;
  let tradesToday = 0;
  const today = new Date().toISOString().slice(0, 10);
  for (const s of states) signalsToday += s.signals_today;
  for (const s of database.getStatsSince(today)) tradesToday += s.trades;

  const scannerRunning = states.some((s) => s.status === 'RUNNING');
  const anyGeoBlocked = states.some((s) => s.status === 'GEO_BLOCKED');

  const text =
    `🛠 ${bold('Admin Dashboard')}\n\n` +
    `👥 Connected Users: ${bold(totalUsers)}\n` +
    `🔐 Connected APIs: ${bold(connectedApis)}\n` +
    `📡 Signals Today: ${bold(signalsToday)}\n` +
    `📊 Trades Today: ${bold(tradesToday)}\n` +
    `⏳ Queue Size: ${bold(queueSize)}\n` +
    `💾 Database Status: ${bold('OK (' + dbSize + ' MB)')}\n` +
    `🛰 Scanner Status: ${bold(scannerRunning ? 'RUNNING ✅' : 'STOPPED ⛔')}${anyGeoBlocked ? ' ⚠️ (one or more modes geo-restricted)' : ''}\n` +
    `📊 Running Trades: ${bold(runningTrades)}\n` +
    `🖥 CPU Load (1m): ${bold(os.loadavg()[0].toFixed(2))}\n` +
    `🧠 RAM Used: ${bold(bytesToMb(process.memoryUsage().rss) + ' MB')}\n` +
    `⏱ Bot Uptime: ${bold(formatUptime(Date.now() - START_TIME))}\n\n` +
    `Use the buttons below for full control.`;

  await safeEditOrReply(ctx, text, adminHomeKeyboard());
}

// ---------------------------------------------------------------
// Logs (pull-only — never pushed automatically, per requirements)
// ---------------------------------------------------------------

function logsKeyboard(ctx, filter, page, hasMore) {
  const kb = new InlineKeyboard();
  // Category filter row(s), 3 per row
  for (let i = 0; i < LOG_FILTERS.length; i += 3) {
    const slice = LOG_FILTERS.slice(i, i + 3);
    slice.forEach((f) => kb.text(f === filter ? `• ${f}` : f, `admin:logs:filter:${f}`));
    kb.row();
  }
  kb.text('⬅️ Previous', `admin:logs:page:${Math.max(0, page - 1)}`)
    .text('Next ➡️', `admin:logs:page:${hasMore ? page + 1 : page}`)
    .row();
  kb.text('🔄 Refresh', 'admin:logs').text('📤 Export', 'admin:logs:export').row();
  kb.text('🗑 Clear', 'admin:logs:clear:confirm').row();
  kb.text('⬅️ Back', 'admin:home');
  return kb;
}

async function showLogs(ctx) {
  const filter = ctx.session.adminLogFilter || 'ALL';
  const page = ctx.session.adminLogPage || 0;

  let rows;
  let total;
  if (filter === 'ERRORS') {
    const offset = page * LOG_PAGE_SIZE;
    rows = database
      .rawConnection()
      .prepare('SELECT * FROM logs WHERE level = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .all('ERROR', LOG_PAGE_SIZE, offset);
    total = database.rawConnection().prepare('SELECT COUNT(*) c FROM logs WHERE level = ?').get('ERROR').c;
  } else {
    rows = database.getLogsPaginated({ category: filter, page, pageSize: LOG_PAGE_SIZE });
    total = database.countLogs(filter);
  }

  const hasMore = (page + 1) * LOG_PAGE_SIZE < total;

  let text = `📜 ${bold('Logs')} — ${escapeHtml(filter)} (page ${page + 1}/${Math.max(1, Math.ceil(total / LOG_PAGE_SIZE))}, ${total} total)\n\n`;
  if (rows.length === 0) {
    text += italic('No logs in this category.');
  } else {
    for (const l of rows) {
      const time = (l.created_at || '').replace('T', ' ').slice(0, 19);
      // Log messages can contain arbitrary text (Binance error bodies, stack
      // fragments, etc.) so every field is escaped individually — this is
      // exactly the kind of dynamic content that used to trigger
      // "can't parse entities" under Markdown mode.
      text += `${code(time)} [${escapeHtml(l.level)}] [${escapeHtml(l.category)}] ${escapeHtml(l.message)}\n`;
    }
  }
  if (text.length > 3900) text = text.slice(0, 3900) + '\n...';

  await safeEditOrReply(ctx, text, logsKeyboard(ctx, filter, page, hasMore));
}

async function exportLogsFiltered(ctx) {
  const filter = ctx.session.adminLogFilter || 'ALL';
  let rows;
  if (filter === 'ERRORS') {
    rows = database.rawConnection().prepare('SELECT * FROM logs WHERE level = ? ORDER BY id DESC LIMIT 2000').all('ERROR');
  } else if (filter === 'ALL') {
    rows = database.rawConnection().prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 2000').all();
  } else {
    rows = database.rawConnection().prepare('SELECT * FROM logs WHERE category = ? ORDER BY id DESC LIMIT 2000').all(filter);
  }

  const content = rows
    .map((l) => `[${l.created_at}] [${l.level}] [${l.category}] ${l.message}${l.meta ? ' ' + l.meta : ''}`)
    .join('\n');

  const tmpPath = path.join(BACKUP_DIR, `logs-${filter}-${nowIso().replace(/[:.]/g, '-')}.txt`);
  fs.writeFileSync(tmpPath, content || 'No logs.');
  await ctx.replyWithDocument(new InputFile(tmpPath), { caption: `📤 Logs export — ${filter} (${rows.length} entries)` });
  fs.unlinkSync(tmpPath);
}

// ---------------------------------------------------------------

async function showScannerDetail(ctx) {
  const states = database.getAllScannerStates();
  const speedKey = getScannerSpeedKey();
  let text = `🛰 ${bold('Scanner Detail')}\n\nSpeed: ${bold(SCANNER_SPEED_PRESETS[speedKey]?.label || speedKey)}\n\n`;
  for (const s of states) {
    const statusLabel = s.status === 'GEO_BLOCKED' ? '🚫 GEO_BLOCKED (region restricted)' : s.status;
    text +=
      `${bold(MODE_DISPLAY[s.mode] || s.mode)}\n` +
      `Status: ${escapeHtml(statusLabel)}\n` +
      `Pairs Scanned: ${s.pairs_scanned} / ${s.total_pairs}\n` +
      `Last Scan: ${escapeHtml(s.last_scan_at || 'N/A')}\n` +
      `Last Full Cycle: ${escapeHtml(s.last_full_cycle_at || 'N/A')}\n` +
      `Best Opportunity: ${escapeHtml(s.best_symbol || 'N/A')} (${(s.best_score || 0).toFixed(1)}%)\n` +
      `Signals Today: ${s.signals_today}\n` +
      `Ignored Today: ${s.signals_ignored_today}\n` +
      `Duplicates Prevented: ${s.duplicates_prevented_today}\n` +
      `Queued: ${database.getQueuedSignals(s.mode).length}\n\n`;
  }
  await safeEditOrReply(ctx, text, new InlineKeyboard().text('🔄 Refresh', 'admin:scanner').row().text('⬅️ Back', 'admin:home'));
}

async function showRunningTrades(ctx) {
  const trades = database.getOpenTrades();
  if (trades.length === 0) {
    await safeEditOrReply(ctx, `📊 ${bold('Running Trades')}\n\nNo open trades currently.`, new InlineKeyboard().text('⬅️ Back', 'admin:home'));
    return;
  }
  let text = `📊 ${bold('Running Trades')} (${trades.length})\n\n`;
  for (const t of trades) {
    const direction = t.side === 'BUY' ? 'LONG' : 'SHORT';
    text += `#${t.id} ${bold(t.symbol)} ${direction} — ${escapeHtml(t.mode)} — Entry ${escapeHtml(t.entry_price)}\n`;
  }
  await safeEditOrReply(ctx, text, new InlineKeyboard().text('🔄 Refresh', 'admin:trades').row().text('⬅️ Back', 'admin:home'));
}

async function showUsers(ctx) {
  const users = database.getAllUsers();
  let text = `👥 ${bold('Users')} (${users.length})\n\n`;
  for (const u of users.slice(0, 30)) {
    const apiRow = database.getApiKeys(u.chat_id);
    text += `${code(u.chat_id)} — ${escapeHtml(u.mode)} — API: ${apiRow ? (apiRow.verified ? '✅' : '⚠️') : '❌'}\n`;
  }
  if (users.length > 30) text += `\n${italic('...and ' + (users.length - 30) + ' more')}`;
  await safeEditOrReply(ctx, text, new InlineKeyboard().text('⬅️ Back', 'admin:home'));
}

async function showStats(ctx) {
  const all = database.getAllTimeStats();
  const totalTrades = all.total_trades || 0;
  const wins = all.wins || 0;
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);

  const sumProfit = (rows) => rows.reduce((s, r) => s + r.profit - r.loss, 0);
  const todayStats = database.getStatsSince(today);
  const weekStats = database.getStatsSince(weekAgo);
  const monthStats = database.getStatsSince(monthAgo);

  const text =
    `📈 ${bold('Global Statistics')}\n\n` +
    `Total Trades: ${bold(totalTrades)}\n` +
    `Win Rate: ${bold(winRate.toFixed(1) + '%')}\n` +
    `Total Profit: ${bold('$' + (all.total_profit || 0).toFixed(2))}\n` +
    `Total Loss: ${bold('$' + Math.abs(all.total_loss || 0).toFixed(2))}\n` +
    `Net PNL: ${bold('$' + ((all.total_profit || 0) + (all.total_loss || 0)).toFixed(2))}\n\n` +
    `Today's PNL: ${bold('$' + sumProfit(todayStats).toFixed(2))}\n` +
    `Weekly PNL: ${bold('$' + sumProfit(weekStats).toFixed(2))}\n` +
    `Monthly PNL: ${bold('$' + sumProfit(monthStats).toFixed(2))}`;

  await safeEditOrReply(ctx, text, new InlineKeyboard().text('🔄 Refresh', 'admin:stats').row().text('⬅️ Back', 'admin:home'));
}

function settingsKeyboard() {
  const speedKey = getScannerSpeedKey();
  const kb = new InlineKeyboard();
  for (const [key, preset] of Object.entries(SCANNER_SPEED_PRESETS)) {
    kb.text(key === speedKey ? `• ${preset.label}` : preset.label, `admin:settings:speed:${key}`).row();
  }
  kb.text('📈 Max Active Trades', 'admin:maxtrades').row();
  kb.text('⬅️ Back', 'admin:home');
  return kb;
}

async function showAdminSettings(ctx) {
  await safeEditOrReply(
    ctx,
    `⚙️ ${bold('Admin Settings')}\n\nScanner speed controls how many symbols are analyzed per tick — faster speeds find signals sooner but use more of your Binance API rate-limit headroom.`,
    settingsKeyboard()
  );
}

function maxTradesModeKeyboard() {
  return new InlineKeyboard()
    .text('💰 Spot', 'admin:maxtrades:mode:SPOT')
    .row()
    .text('🧫 Spot Testnet', 'admin:maxtrades:mode:SPOT_TESTNET')
    .row()
    .text('🧪 Futures Testnet', 'admin:maxtrades:mode:FUTURES_TESTNET')
    .row()
    .text('🔥 Futures Real', 'admin:maxtrades:mode:FUTURES_REAL')
    .row()
    .text('⬅️ Back', 'admin:home');
}

async function showMaxTradesMenu(ctx) {
  let text = `📈 ${bold('Max Active Trades')}\n\nCurrent limits:\n\n`;
  for (const mode of Object.values(MODES)) {
    const val = database.getMaxActiveTrades(mode);
    const display = val === null ? CONFIG.DEFAULT_MAX_ACTIVE_TRADES : val === Infinity ? 'Unlimited' : val;
    const openCount = database.countOpenTrades(mode);
    text += `${bold(mode)}: ${display} (currently ${openCount} open)\n`;
  }
  text += `\nSelect a mode to change its limit:`;
  await safeEditOrReply(ctx, text, maxTradesModeKeyboard());
}

function maxTradesValueKeyboard(mode) {
  const kb = new InlineKeyboard();
  for (const val of ADMIN_MAX_TRADE_OPTIONS) {
    const label = val === 0 ? 'Unlimited' : String(val);
    kb.text(label, `admin:maxtrades:set:${mode}:${val}`).row();
  }
  kb.text('⬅️ Back', 'admin:maxtrades');
  return kb;
}

async function showMaxTradesValues(ctx, mode) {
  const current = database.getMaxActiveTrades(mode);
  const display = current === null ? CONFIG.DEFAULT_MAX_ACTIVE_TRADES : current === Infinity ? 'Unlimited' : current;
  await safeEditOrReply(
    ctx,
    `📈 ${bold('Max Active Trades — ' + mode)}\n\nCurrent: ${bold(display)}\n\nChoose a new limit:`,
    maxTradesValueKeyboard(mode)
  );
}

async function setMaxTrades(ctx, mode, value) {
  const current = database.getMaxActiveTrades(mode);
  const currentDisplay = current === null ? CONFIG.DEFAULT_MAX_ACTIVE_TRADES : current === Infinity ? 'Unlimited' : current;
  const newDisplay = value === 0 ? 'Unlimited' : value;

  database.setMaxActiveTrades(mode, value);
  logger.success('SYSTEM', `[ADMIN] Max Active Trades changed from ${currentDisplay} to ${newDisplay} (${mode})`);

  await ctx.answerCallbackQuery({ text: `Max active trades for ${mode} set to ${newDisplay}` });
  await showMaxTradesMenu(ctx);
}

async function doBackup(ctx) {
  const filename = `backup-${nowIso().replace(/[:.]/g, '-')}.sqlite`;
  const destPath = path.join(BACKUP_DIR, filename);
  try {
    await database.vacuumBackup(destPath);
    logger.success('DATABASE', `Database backup created: ${filename}`);
    await ctx.replyWithDocument(new InputFile(destPath), { caption: `💾 Database backup: ${filename}` });
  } catch (err) {
    logger.error('DATABASE', `Database backup failed: ${err.message}`);
    await safeReply(ctx, `❌ Backup failed: ${escapeHtml(err.message)}`);
  }
}

async function doExportDatabase(ctx) {
  const dbPath = path.resolve('./database.sqlite');
  logger.info('DATABASE', 'Admin exported live database file');
  await ctx.replyWithDocument(new InputFile(dbPath), { caption: '📤 Live database export' });
}

export function registerAdminHandlers(bot) {
  bot.command('admin', async (ctx) => {
    if (!guard(ctx)) return;
    await showAdminHome(ctx);
  });

  bot.callbackQuery('admin:home', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showAdminHome(ctx);
  });

  bot.callbackQuery('admin:logs', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    ctx.session.adminLogPage = 0;
    await showLogs(ctx);
  });

  bot.callbackQuery(/^admin:logs:filter:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    ctx.session.adminLogFilter = ctx.match[1];
    ctx.session.adminLogPage = 0;
    await showLogs(ctx);
  });

  bot.callbackQuery(/^admin:logs:page:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    ctx.session.adminLogPage = Number(ctx.match[1]);
    await showLogs(ctx);
  });

  bot.callbackQuery('admin:logs:export', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Exporting...' });
    if (!guard(ctx)) return;
    await exportLogsFiltered(ctx);
  });

  bot.callbackQuery('admin:logs:clear:confirm', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    const filter = ctx.session.adminLogFilter || 'ALL';
    await safeEditOrReply(
      ctx,
      `🗑 Clear ${bold(filter)} logs?\n\nThis cannot be undone.`,
      new InlineKeyboard()
        .text('✅ Yes, clear', 'admin:logs:clear:do')
        .text('❌ Cancel', 'admin:logs')
        .row()
    );
  });

  bot.callbackQuery('admin:logs:clear:do', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Clearing...' });
    if (!guard(ctx)) return;
    const filter = ctx.session.adminLogFilter || 'ALL';
    const deleted = filter === 'ERRORS'
      ? database.rawConnection().prepare('DELETE FROM logs WHERE level = ?').run('ERROR').changes
      : database.clearLogs(filter);
    ctx.session.adminLogPage = 0;
    logger.warn('SYSTEM', `[ADMIN] Cleared ${deleted} log entries (filter: ${filter})`);
    await showLogs(ctx);
  });

  bot.callbackQuery('admin:scanner', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showScannerDetail(ctx);
  });

  bot.callbackQuery('admin:trades', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showRunningTrades(ctx);
  });

  bot.callbackQuery('admin:users', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showUsers(ctx);
  });

  bot.callbackQuery('admin:stats', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showStats(ctx);
  });

  bot.callbackQuery('admin:settings', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showAdminSettings(ctx);
  });

  bot.callbackQuery(/^admin:settings:speed:(.+)$/, async (ctx) => {
    if (!guard(ctx)) return ctx.answerCallbackQuery();
    const key = ctx.match[1];
    const previous = getScannerSpeedKey();
    setScannerSpeedKey(key);
    logger.success('SYSTEM', `[ADMIN] Scanner speed changed from ${previous} to ${key}`);
    await ctx.answerCallbackQuery({ text: `Scanner speed set to ${key}` });
    await showAdminSettings(ctx);
  });

  bot.callbackQuery('admin:maxtrades', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showMaxTradesMenu(ctx);
  });

  bot.callbackQuery(/^admin:maxtrades:mode:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    await showMaxTradesValues(ctx, ctx.match[1]);
  });

  bot.callbackQuery(/^admin:maxtrades:set:(.+):(\d+)$/, async (ctx) => {
    if (!guard(ctx)) return ctx.answerCallbackQuery();
    await setMaxTrades(ctx, ctx.match[1], Number(ctx.match[2]));
  });

  bot.callbackQuery('admin:scanner:start', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Starting scanner...' });
    if (!guard(ctx)) return;
    startAllScanners();
    await showAdminHome(ctx);
  });

  bot.callbackQuery('admin:scanner:stop', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Stopping scanner...' });
    if (!guard(ctx)) return;
    stopAllScanners();
    await showAdminHome(ctx);
  });

  bot.callbackQuery('admin:scanner:restart', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Restarting scanner...' });
    if (!guard(ctx)) return;
    restartAllScanners();
    await showAdminHome(ctx);
  });

  bot.callbackQuery('admin:restartbot', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Restarting bot process...' });
    if (!guard(ctx)) return;
    logger.warn('SYSTEM', '[ADMIN] Admin triggered full bot restart');
    await safeReply(ctx, '♻️ Restarting bot process now...');
    setTimeout(() => process.exit(0), 500); // process manager (Railway/pm2/docker/systemd) should auto-restart
  });

  bot.callbackQuery('admin:backup', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Creating backup...' });
    if (!guard(ctx)) return;
    await doBackup(ctx);
  });

  bot.callbackQuery('admin:exportdb', async (ctx) => {
    await ctx.answerCallbackQuery({ text: 'Exporting database...' });
    if (!guard(ctx)) return;
    await doExportDatabase(ctx);
  });

  bot.callbackQuery('admin:broadcast', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!guard(ctx)) return;
    ctx.session.step = 'AWAITING_BROADCAST';
    await safeReply(ctx, '📢 Send the message you want to broadcast to all users:');
  });

  bot.on('message:text', async (ctx, next) => {
    if (ctx.session.step === 'AWAITING_BROADCAST' && guard(ctx)) {
      ctx.session.step = null;
      const users = database.getAllUsers();
      // The admin's free-typed announcement is untrusted, arbitrary text —
      // it is escaped before being embedded, so whatever the admin types
      // (including literal <, >, & characters or anything resembling
      // markup) is shown exactly as typed and can never break parsing.
      const announcement = `📢 ${bold('Announcement')}\n\n${escapeHtml(ctx.message.text)}`;
      let sent = 0;
      for (const u of users) {
        try {
          await ctx.api.sendMessage(u.chat_id, announcement, { parse_mode: 'HTML' });
          sent++;
        } catch (err) {
          logger.warn('SYSTEM', `Broadcast failed to ${u.chat_id}: ${err.message}`);
        }
      }
      logger.success('SYSTEM', `[ADMIN] Broadcast sent to ${sent}/${users.length} users`);
      await safeReply(ctx, `✅ Broadcast sent to ${sent}/${users.length} users.`);
      return;
    }
    return next();
  });

  // NOTE: logs are intentionally pull-only. Admin must tap "📜 Logs" to view
  // them — nothing is pushed to Telegram automatically, per requirements.
}
