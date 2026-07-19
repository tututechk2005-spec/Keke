import database from './database.js';
import logger from './logger.js';
import { getPublicClient } from './binance.js';
import { analyzeSymbol, passesFilters } from './strategy.js';
import { registerSignal, ignoreSignal } from './signals.js';
import { tryExecuteSignal } from './trade.js';
import { CONFIG, MODES, TIMEFRAMES, SCANNER_SPEED_PRESETS, DEFAULT_SCANNER_SPEED } from './config.js';

function getSpeedPreset() {
  const key = database.getSetting('scanner_speed', DEFAULT_SCANNER_SPEED);
  return SCANNER_SPEED_PRESETS[key] || SCANNER_SPEED_PRESETS[DEFAULT_SCANNER_SPEED];
}

class Scanner {
  constructor(mode) {
    this.mode = mode;
    this.client = getPublicClient(mode);
    this.symbols = [];
    this.cursor = 0;
    this.running = false;
    this.timer = null;
    this.lastSymbolsRefresh = 0;
    this.consecutiveErrors = 0;
    this.cooldownUntil = 0;
    this.geoBlocked = false;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    database.updateScannerState(this.mode, { status: 'RUNNING' });
    logger.success('SCANNER', `Scanner started for ${this.mode}`);
    await this.refreshSymbols();
    this.scheduleNextTick(0);
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    database.updateScannerState(this.mode, { status: 'STOPPED' });
    logger.warn('SCANNER', `Scanner stopped for ${this.mode}`);
  }

  scheduleNextTick(delay) {
    if (!this.running) return;
    const interval = delay !== undefined ? delay : getSpeedPreset().scanIntervalMs;
    this.timer = setTimeout(() => {
      this.tick().finally(() => this.scheduleNextTick());
    }, interval);
  }

  async refreshSymbols() {
    try {
      const info = await this.client.exchangeInfo();
      const tickers = await this.client.tickers24hr();
      const volumeBySymbol = new Map(tickers.map((t) => [t.symbol, Number(t.quoteVolume)]));

      const isFutures = this.mode === MODES.FUTURES_TESTNET || this.mode === MODES.FUTURES_REAL;

      // Ignore delisted/halted pairs (status !== TRADING) and low-volume pairs.
      const freshSymbols = info.symbols
        .filter((s) => {
          if (isFutures) {
            if (s.status !== 'TRADING' || s.contractType !== 'PERPETUAL') return false;
          } else if (s.status !== 'TRADING') {
            return false;
          }
          if (!s.symbol.endsWith('USDT')) return false;
          const vol = volumeBySymbol.get(s.symbol) || 0;
          return vol >= CONFIG.MIN_QUOTE_VOLUME_USDT;
        })
        .map((s) => s.symbol);

      this.symbols = freshSymbols;
      this.cursor = 0;
      this.lastSymbolsRefresh = Date.now();
      this.clearErrorState();
      database.updateScannerState(this.mode, { total_pairs: this.symbols.length, status: 'RUNNING' });
      logger.info('SCANNER', `${this.mode}: symbol universe refreshed (${this.symbols.length} tradable pairs)`);
    } catch (err) {
      // Deliberately do NOT touch this.symbols here — if we already had a
      // cached list from a previous successful refresh, the scanner keeps
      // scanning against it instead of grinding to a halt. Only a first-run
      // failure (no cache yet) leaves the symbol list empty.
      this.registerError(err, 'refreshing symbol list');
    }
  }

  clearErrorState() {
    this.consecutiveErrors = 0;
    if (this.geoBlocked) {
      this.geoBlocked = false;
      logger.success('SCANNER', `${this.mode}: geo-restriction cleared, resuming normal scanning`);
    }
  }

  /**
   * Tracks consecutive failures and forces a cooldown pause if the API
   * keeps failing, so the scanner backs off instead of hammering Binance in
   * a tight error loop. Geo-restriction gets special handling: it is not
   * transient like a rate limit, so it gets a much longer cooldown and is
   * only logged ONCE per cooldown window instead of on every failed request
   * (which would otherwise spam identical log lines for hours).
   */
  registerError(err, context) {
    if (err?.code === 'GEO_BLOCKED') {
      const wasAlreadyBlocked = this.geoBlocked;
      this.geoBlocked = true;
      // Always push the cooldown window forward, even on repeat hits, so a
      // single scan tick can't slip through and hammer Binance again the
      // moment the previous cooldown timer happens to expire.
      this.cooldownUntil = Date.now() + CONFIG.SCANNER_GEO_BLOCK_COOLDOWN_MS;

      if (!wasAlreadyBlocked) {
        const hadCachedSymbols = this.symbols.length > 0;
        logger.error(
          'SCANNER',
          `${this.mode}: Binance reports this server's region is restricted for this account type. ` +
            `Pausing this scanner for ${CONFIG.SCANNER_GEO_BLOCK_COOLDOWN_MS / 60000} minutes` +
            (hadCachedSymbols
              ? ` (continuing to use the last known ${this.symbols.length} cached symbols where possible).`
              : ' (no cached symbol list yet, so this mode is idle until the block clears or the deployment region changes).')
        );
        database.updateScannerState(this.mode, { status: 'GEO_BLOCKED' });
      }
      // While already known geo-blocked, silently ignore further identical
      // failures within this cooldown window — no duplicate log spam.
      return;
    }

    this.consecutiveErrors++;
    logger.error('SCANNER', `${this.mode}: error ${context}: ${err.message}`);
    if (this.consecutiveErrors >= CONFIG.SCANNER_ERROR_THRESHOLD) {
      this.cooldownUntil = Date.now() + CONFIG.SCANNER_COOLDOWN_MS;
      logger.warn(
        'SCANNER',
        `${this.mode}: ${this.consecutiveErrors} consecutive errors — cooling down for ${CONFIG.SCANNER_COOLDOWN_MS / 1000}s`
      );
      this.consecutiveErrors = 0;
    }
  }

  async tick() {
    if (!this.running) return;
    if (Date.now() < this.cooldownUntil) return; // sitting out a cooldown period after repeated failures

    if (Date.now() - this.lastSymbolsRefresh > CONFIG.SYMBOLS_REFRESH_MS || this.symbols.length === 0) {
      await this.refreshSymbols();
      if (this.symbols.length === 0) return;
    }

    const symbolsPerTick = getSpeedPreset().symbolsPerTick;
    const batch = [];
    for (let i = 0; i < symbolsPerTick && this.symbols.length > 0; i++) {
      batch.push(this.symbols[this.cursor]);
      this.cursor = (this.cursor + 1) % this.symbols.length;
      if (this.cursor === 0) {
        // completed a full cycle through the symbol universe — the next
        // batch immediately begins a fresh cycle, so the scanner never stops.
        database.updateScannerState(this.mode, { last_full_cycle_at: new Date().toISOString() });
        logger.info('SCANNER', `${this.mode}: full scan cycle completed — starting new scan`);
      }
    }

    for (const symbol of batch) {
      await this.analyzeOne(symbol);
      if (this.geoBlocked) break; // stop burning through the rest of the batch once blocked
    }

    if (!this.geoBlocked) {
      const state = database.getScannerState(this.mode);
      database.updateScannerState(this.mode, {
        pairs_scanned: state.pairs_scanned + batch.length,
        last_scan_at: new Date().toISOString(),
      });
    }
  }

  async analyzeOne(symbol) {
    try {
      const klinesByTf = {};
      for (const tf of TIMEFRAMES) {
        klinesByTf[tf] = await this.client.klines(symbol, tf, CONFIG.KLINES_LIMIT);
      }
      this.clearErrorState();

      const analysis = analyzeSymbol(symbol, klinesByTf);
      if (!analysis) return;

      const state = database.getScannerStateRaw(this.mode);
      if (analysis.confidence > state.best_score) {
        database.updateScannerState(this.mode, { best_score: analysis.confidence, best_symbol: symbol });
      }

      if (!passesFilters(analysis)) {
        ignoreSignal(symbol, this.mode, `confidence ${analysis.confidence}% or RR ${analysis.rr} below threshold`);
        return;
      }

      const { created, id } = registerSignal(analysis, this.mode);
      if (!created) return;

      const signal = database.getSignal(id);
      await tryExecuteSignal(signal);
    } catch (err) {
      this.registerError(err, `analyzing ${symbol}`);
    }
  }
}

const scanners = {
  [MODES.SPOT]: new Scanner(MODES.SPOT),
  [MODES.SPOT_TESTNET]: new Scanner(MODES.SPOT_TESTNET),
  [MODES.FUTURES_TESTNET]: new Scanner(MODES.FUTURES_TESTNET),
  [MODES.FUTURES_REAL]: new Scanner(MODES.FUTURES_REAL),
};

export function startAllScanners() {
  // Stagger startup slightly so scanners don't fire their first
  // exchangeInfo/ticker24hr burst in the exact same tick.
  let delay = 0;
  for (const mode of Object.keys(scanners)) {
    setTimeout(() => scanners[mode].start(), delay);
    delay += 400;
  }
}

export function stopAllScanners() {
  for (const mode of Object.keys(scanners)) scanners[mode].stop();
}

export function restartAllScanners() {
  stopAllScanners();
  setTimeout(() => startAllScanners(), 1000);
}

export function getScanner(mode) {
  return scanners[mode];
}

export function getScannerSpeedKey() {
  return database.getSetting('scanner_speed', DEFAULT_SCANNER_SPEED);
}

export function setScannerSpeedKey(key) {
  database.setSetting('scanner_speed', key);
}

export default scanners;
