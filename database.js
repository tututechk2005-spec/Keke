import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import path from 'path';

const DB_PATH = path.resolve('./database.sqlite');

// Node's built-in SQLite module (node:sqlite, stable since Node 22.13 / 23.4,
// Release Candidate since Node 25.7). Using this instead of a native addon
// like better-sqlite3 means there is nothing to compile during `npm install`
// — SQLite ships inside the Node.js binary itself, so installs never fail
// due to missing build tools, glibc mismatches, or platform-specific
// prebuilt binary issues on Railway/Render/Docker/Alpine/etc.
const raw = new DatabaseSync(DB_PATH, { enableForeignKeyConstraints: true });
raw.exec('PRAGMA journal_mode = WAL;');
raw.exec('PRAGMA foreign_keys = ON;');

function migrate() {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS users (
      chat_id TEXT PRIMARY KEY,
      username TEXT,
      mode TEXT NOT NULL DEFAULT 'FUTURES_TESTNET',
      auto_trade INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      chat_id TEXT PRIMARY KEY,
      api_key_enc TEXT NOT NULL,
      api_secret_enc TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (chat_id) REFERENCES users(chat_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      mode TEXT NOT NULL,
      direction TEXT NOT NULL,
      confidence REAL NOT NULL,
      entry REAL NOT NULL,
      sl REAL NOT NULL,
      tp REAL NOT NULL,
      rr REAL NOT NULL,
      reasons TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_signals_symbol_mode_status
      ON signals(symbol, mode, status);

    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      signal_id INTEGER,
      chat_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      mode TEXT NOT NULL,
      side TEXT NOT NULL,
      entry_price REAL NOT NULL,
      qty REAL NOT NULL,
      leverage INTEGER NOT NULL DEFAULT 1,
      sl REAL NOT NULL,
      tp REAL NOT NULL,
      trailing_active INTEGER NOT NULL DEFAULT 0,
      break_even_applied INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN',
      entry_order_id TEXT,
      sl_order_id TEXT,
      tp_order_id TEXT,
      close_price REAL,
      pnl REAL,
      roi REAL,
      close_reason TEXT,
      opened_at TEXT NOT NULL DEFAULT (datetime('now')),
      closed_at TEXT,
      FOREIGN KEY (signal_id) REFERENCES signals(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_trades_status_mode ON trades(status, mode);
    CREATE INDEX IF NOT EXISTS idx_trades_chat ON trades(chat_id);

    CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      meta TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS stats_daily (
      date TEXT NOT NULL,
      mode TEXT NOT NULL,
      trades INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      profit REAL NOT NULL DEFAULT 0,
      loss REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (date, mode)
    );

    CREATE TABLE IF NOT EXISTS scanner_state (
      mode TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'STOPPED',
      pairs_scanned INTEGER NOT NULL DEFAULT 0,
      total_pairs INTEGER NOT NULL DEFAULT 0,
      last_scan_at TEXT,
      last_full_cycle_at TEXT,
      best_score REAL NOT NULL DEFAULT 0,
      best_symbol TEXT,
      signals_today INTEGER NOT NULL DEFAULT 0,
      signals_ignored_today INTEGER NOT NULL DEFAULT 0,
      duplicates_prevented_today INTEGER NOT NULL DEFAULT 0,
      day_stamp TEXT
    );
  `);

  for (const mode of ['SPOT', 'SPOT_TESTNET', 'FUTURES_TESTNET', 'FUTURES_REAL']) {
    const row = raw.prepare('SELECT mode FROM scanner_state WHERE mode = ?').get(mode);
    if (!row) {
      raw
        .prepare(
          `INSERT INTO scanner_state (mode, status, day_stamp) VALUES (?, 'STOPPED', date('now'))`
        )
        .run(mode);
    }
  }

  // Idempotent column additions for schema evolution. SQLite's
  // "ALTER TABLE ... ADD COLUMN" throws if the column already exists, so we
  // check PRAGMA table_info first. This lets existing databases upgrade
  // in-place without a destructive migration.
  addColumnIfMissing('users', 'risk_percent', "REAL NOT NULL DEFAULT 1");
  addColumnIfMissing('users', 'leverage_pref', "INTEGER NOT NULL DEFAULT 0"); // 0 = auto
  addColumnIfMissing('users', 'notifications_enabled', "INTEGER NOT NULL DEFAULT 1");
  addColumnIfMissing('users', 'language', "TEXT NOT NULL DEFAULT 'en'");
  addColumnIfMissing('trades', 'liquidation_price', 'REAL');
  addColumnIfMissing('trades', 'margin_used', 'REAL');
  addColumnIfMissing('trades', 'hedge_mode', 'INTEGER NOT NULL DEFAULT 0');
}

function addColumnIfMissing(table, column, definition) {
  const columns = raw.prepare(`PRAGMA table_info(${table})`).all();
  const exists = columns.some((c) => c.name === column);
  if (!exists) {
    raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

migrate();

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

class DB {
  // ---------- Users ----------
  upsertUser(chatId, username) {
    raw
      .prepare(
        `INSERT INTO users (chat_id, username) VALUES (?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET username = excluded.username, updated_at = datetime('now')`
      )
      .run(String(chatId), username || null);
    return this.getUser(chatId);
  }

  getUser(chatId) {
    return raw.prepare('SELECT * FROM users WHERE chat_id = ?').get(String(chatId));
  }

  setUserMode(chatId, mode) {
    raw
      .prepare(`UPDATE users SET mode = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(mode, String(chatId));
  }

  setAutoTrade(chatId, enabled) {
    raw
      .prepare(`UPDATE users SET auto_trade = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(enabled ? 1 : 0, String(chatId));
  }

  setRiskPercent(chatId, value) {
    raw
      .prepare(`UPDATE users SET risk_percent = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(value, String(chatId));
  }

  setLeveragePref(chatId, value) {
    raw
      .prepare(`UPDATE users SET leverage_pref = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(value, String(chatId));
  }

  setNotifications(chatId, enabled) {
    raw
      .prepare(`UPDATE users SET notifications_enabled = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(enabled ? 1 : 0, String(chatId));
  }

  setLanguage(chatId, lang) {
    raw
      .prepare(`UPDATE users SET language = ?, updated_at = datetime('now') WHERE chat_id = ?`)
      .run(lang, String(chatId));
  }

  getAllUsers() {
    return raw.prepare('SELECT * FROM users').all();
  }

  countUsers() {
    return raw.prepare('SELECT COUNT(*) c FROM users').get().c;
  }

  // ---------- API keys ----------
  saveApiKeys(chatId, apiKeyEnc, apiSecretEnc) {
    raw
      .prepare(
        `INSERT INTO api_keys (chat_id, api_key_enc, api_secret_enc, verified)
         VALUES (?, ?, ?, 0)
         ON CONFLICT(chat_id) DO UPDATE SET
           api_key_enc = excluded.api_key_enc,
           api_secret_enc = excluded.api_secret_enc,
           verified = 0,
           updated_at = datetime('now')`
      )
      .run(String(chatId), apiKeyEnc, apiSecretEnc);
  }

  getApiKeys(chatId) {
    return raw.prepare('SELECT * FROM api_keys WHERE chat_id = ?').get(String(chatId));
  }

  setApiVerified(chatId, verified) {
    raw
      .prepare(
        `UPDATE api_keys SET verified = ?, updated_at = datetime('now') WHERE chat_id = ?`
      )
      .run(verified ? 1 : 0, String(chatId));
  }

  removeApiKeys(chatId) {
    raw.prepare('DELETE FROM api_keys WHERE chat_id = ?').run(String(chatId));
  }

  countConnectedApis() {
    return raw.prepare('SELECT COUNT(*) c FROM api_keys WHERE verified = 1').get().c;
  }

  getUsersWithVerifiedApi(mode) {
    return raw
      .prepare(
        `SELECT u.*, k.api_key_enc, k.api_secret_enc
         FROM users u JOIN api_keys k ON k.chat_id = u.chat_id
         WHERE k.verified = 1 AND u.mode = ? AND u.auto_trade = 1`
      )
      .all(mode);
  }

  /**
   * Every user subscribed to a mode who hasn't muted notifications —
   * used for the "📡 Signal Found" broadcast, which is purely informational
   * and intentionally independent of whether the user has a connected API
   * or auto-trading enabled (they may just want to watch signals manually).
   */
  getNotifiableUsersForMode(mode) {
    return raw.prepare(`SELECT * FROM users WHERE mode = ? AND notifications_enabled = 1`).all(mode);
  }

  // ---------- Signals ----------
  hasActiveSignal(symbol, mode) {
    return !!raw
      .prepare(
        `SELECT id FROM signals WHERE symbol = ? AND mode = ? AND status IN ('PENDING','QUEUED','OPENED')`
      )
      .get(symbol, mode);
  }

  createSignal(data) {
    const info = raw
      .prepare(
        `INSERT INTO signals (symbol, mode, direction, confidence, entry, sl, tp, rr, reasons, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        data.symbol,
        data.mode,
        data.direction,
        data.confidence,
        data.entry,
        data.sl,
        data.tp,
        data.rr,
        data.reasons,
        data.status
      );
    return info.lastInsertRowid;
  }

  updateSignalStatus(id, status) {
    raw
      .prepare(`UPDATE signals SET status = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(status, id);
  }

  getSignal(id) {
    return raw.prepare('SELECT * FROM signals WHERE id = ?').get(id);
  }

  getQueuedSignals(mode) {
    return raw
      .prepare(
        `SELECT * FROM signals WHERE mode = ? AND status = 'QUEUED' ORDER BY confidence DESC, created_at ASC`
      )
      .all(mode);
  }

  expireOldQueuedSignals(mode, cutoffIso) {
    const rows = raw
      .prepare(
        `SELECT id FROM signals WHERE mode = ? AND status = 'QUEUED' AND created_at < ?`
      )
      .all(mode, cutoffIso);
    const stmt = raw.prepare(`UPDATE signals SET status = 'EXPIRED', updated_at = datetime('now') WHERE id = ?`);
    for (const r of rows) stmt.run(r.id);
    return rows.length;
  }

  getRecentSignals(limit = 20) {
    return raw.prepare(`SELECT * FROM signals ORDER BY created_at DESC LIMIT ?`).all(limit);
  }

  // ---------- Trades ----------
  createTrade(data) {
    const info = raw
      .prepare(
        `INSERT INTO trades
          (signal_id, chat_id, symbol, mode, side, entry_price, qty, leverage, sl, tp, entry_order_id, sl_order_id, tp_order_id, liquidation_price, margin_used, hedge_mode, status)
         VALUES
          (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`
      )
      .run(
        data.signal_id ?? null,
        data.chat_id,
        data.symbol,
        data.mode,
        data.side,
        data.entry_price,
        data.qty,
        data.leverage,
        data.sl,
        data.tp,
        data.entry_order_id ?? null,
        data.sl_order_id ?? null,
        data.tp_order_id ?? null,
        data.liquidation_price ?? null,
        data.margin_used ?? null,
        data.hedge_mode ? 1 : 0
      );
    return info.lastInsertRowid;
  }

  updateLiquidationPrice(id, liquidationPrice) {
    raw.prepare('UPDATE trades SET liquidation_price = ? WHERE id = ?').run(liquidationPrice, id);
  }

  getTrade(id) {
    return raw.prepare('SELECT * FROM trades WHERE id = ?').get(id);
  }

  getOpenTrades(mode) {
    if (mode) return raw.prepare(`SELECT * FROM trades WHERE status = 'OPEN' AND mode = ?`).all(mode);
    return raw.prepare(`SELECT * FROM trades WHERE status = 'OPEN'`).all();
  }

  getOpenTradesForUser(chatId) {
    return raw
      .prepare(`SELECT * FROM trades WHERE status = 'OPEN' AND chat_id = ? ORDER BY opened_at DESC`)
      .all(String(chatId));
  }

  getClosedTradesForUser(chatId, limit = 20) {
    return raw
      .prepare(
        `SELECT * FROM trades WHERE status = 'CLOSED' AND chat_id = ? ORDER BY closed_at DESC LIMIT ?`
      )
      .all(String(chatId), limit);
  }

  countOpenTradesForSymbol(symbol, mode) {
    return raw
      .prepare(`SELECT COUNT(*) c FROM trades WHERE symbol = ? AND mode = ? AND status = 'OPEN'`)
      .get(symbol, mode).c;
  }

  countOpenTrades(mode) {
    return raw.prepare(`SELECT COUNT(*) c FROM trades WHERE status = 'OPEN' AND mode = ?`).get(mode).c;
  }

  updateTradeManagement(id, { sl, trailing_active, break_even_applied }) {
    raw
      .prepare(
        `UPDATE trades SET sl = ?, trailing_active = ?, break_even_applied = ? WHERE id = ?`
      )
      .run(sl, trailing_active ? 1 : 0, break_even_applied ? 1 : 0, id);
  }

  closeTrade(id, { close_price, pnl, roi, close_reason }) {
    raw
      .prepare(
        `UPDATE trades SET status = 'CLOSED', close_price = ?, pnl = ?, roi = ?, close_reason = ?, closed_at = datetime('now') WHERE id = ?`
      )
      .run(close_price, pnl, roi, close_reason, id);
  }

  // ---------- Logs ----------
  insertLog(level, category, message, meta) {
    raw
      .prepare(`INSERT INTO logs (level, category, message, meta) VALUES (?, ?, ?, ?)`)
      .run(level, category, message, meta);
  }

  getRecentLogs(limit = 30) {
    return raw.prepare(`SELECT * FROM logs ORDER BY id DESC LIMIT ?`).all(limit);
  }

  getLogsPaginated({ category = null, page = 0, pageSize = 10 } = {}) {
    const offset = page * pageSize;
    if (category && category !== 'ALL') {
      return raw
        .prepare(`SELECT * FROM logs WHERE category = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(category, pageSize, offset);
    }
    return raw.prepare(`SELECT * FROM logs ORDER BY id DESC LIMIT ? OFFSET ?`).all(pageSize, offset);
  }

  countLogs(category = null) {
    if (category && category !== 'ALL') {
      return raw.prepare(`SELECT COUNT(*) c FROM logs WHERE category = ?`).get(category).c;
    }
    return raw.prepare(`SELECT COUNT(*) c FROM logs`).get().c;
  }

  clearLogs(category = null) {
    if (category && category !== 'ALL') {
      const info = raw.prepare(`DELETE FROM logs WHERE category = ?`).run(category);
      return Number(info.changes);
    }
    const info = raw.prepare(`DELETE FROM logs`).run();
    return Number(info.changes);
  }

  // ---------- Settings ----------
  getSetting(key, fallback = null) {
    const row = raw.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    raw
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(key, String(value));
  }

  getMaxActiveTrades(mode) {
    const val = this.getSetting(`max_active_trades_${mode}`, null);
    if (val === null) return null; // caller should use default
    const n = Number(val);
    return n === 0 ? Infinity : n;
  }

  setMaxActiveTrades(mode, value) {
    this.setSetting(`max_active_trades_${mode}`, value);
  }

  // ---------- Stats ----------
  recordTradeResult(mode, isWin, profit, loss) {
    const date = todayStamp();
    raw
      .prepare(
        `INSERT INTO stats_daily (date, mode, trades, wins, losses, profit, loss)
         VALUES (?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(date, mode) DO UPDATE SET
           trades = trades + 1,
           wins = wins + excluded.wins,
           losses = losses + excluded.losses,
           profit = profit + excluded.profit,
           loss = loss + excluded.loss`
      )
      .run(date, mode, isWin ? 1 : 0, isWin ? 0 : 1, profit > 0 ? profit : 0, loss < 0 ? Math.abs(loss) : 0);
  }

  getStatsSince(sinceDateIso) {
    return raw
      .prepare(
        `SELECT * FROM stats_daily WHERE date >= ?`
      )
      .all(sinceDateIso);
  }

  getAllTimeStats() {
    return raw
      .prepare(
        `SELECT
           COUNT(*) as total_trades,
           SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) as wins,
           SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END) as losses,
           SUM(CASE WHEN pnl > 0 THEN pnl ELSE 0 END) as total_profit,
           SUM(CASE WHEN pnl < 0 THEN pnl ELSE 0 END) as total_loss
         FROM trades WHERE status = 'CLOSED'`
      )
      .get();
  }

  // ---------- Scanner state (one row per mode) ----------
  getScannerState(mode) {
    const row = raw.prepare('SELECT * FROM scanner_state WHERE mode = ?').get(mode);
    const today = todayStamp();
    if (row.day_stamp !== today) {
      raw
        .prepare(
          `UPDATE scanner_state SET signals_today = 0, signals_ignored_today = 0, duplicates_prevented_today = 0, day_stamp = ? WHERE mode = ?`
        )
        .run(today, mode);
      return this.getScannerStateRaw(mode);
    }
    return row;
  }

  getScannerStateRaw(mode) {
    return raw.prepare('SELECT * FROM scanner_state WHERE mode = ?').get(mode);
  }

  getAllScannerStates() {
    return raw.prepare('SELECT * FROM scanner_state').all();
  }

  updateScannerState(mode, fields) {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const setClause = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => fields[k]);
    raw.prepare(`UPDATE scanner_state SET ${setClause} WHERE mode = ?`).run(...values, mode);
  }

  incrementScannerCounter(mode, field, by = 1) {
    raw.prepare(`UPDATE scanner_state SET ${field} = ${field} + ? WHERE mode = ?`).run(by, mode);
  }

  // ---------- Maintenance ----------
  getDbSizeBytes() {
    try {
      const pageCount = raw.prepare('PRAGMA page_count').get().page_count;
      const pageSize = raw.prepare('PRAGMA page_size').get().page_size;
      return Number(pageCount) * Number(pageSize);
    } catch {
      return 0;
    }
  }

  async vacuumBackup(destPath) {
    await sqliteBackup(raw, destPath);
  }

  rawConnection() {
    return raw;
  }
}

const database = new DB();
export default database;
