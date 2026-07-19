import 'dotenv/config';

function required(name) {
  const value = process.env[name];
  if (!value || String(value).trim() === '') {
    console.error(`[CONFIG ERROR] Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value.trim();
}

export const BOT_TOKEN = required('BOT_TOKEN');
export const ADMIN_CHAT_ID = String(required('ADMIN_CHAT_ID'));

export const MODES = {
  SPOT: 'SPOT',
  SPOT_TESTNET: 'SPOT_TESTNET',
  FUTURES_TESTNET: 'FUTURES_TESTNET',
  FUTURES_REAL: 'FUTURES_REAL',
};

// Binance sometimes returns an error to requests originating from datacenter
// IPs in restricted regions (e.g. HTTP 451, or a 403 carrying the message
// "Service unavailable from a restricted location according to Binance
// Terms" — Binance is inconsistent about which status code it uses). This
// is common on US-region cloud hosts, which is where Railway's default
// region lives. Binance publishes several interchangeable API hostnames for
// Spot specifically to route around exactly this kind of regional/host
// issue, and also runs a dedicated public market-data mirror
// (data-api.binance.vision) that only serves read-only endpoints
// (klines/tickers/exchangeInfo) and is not subject to the same restrictions
// as the trading API. The client in binance.js walks this list in order and
// sticks with the first host that works, only rotating again if that host
// starts failing.
export const BASE_URL_CANDIDATES = {
  [MODES.SPOT]: [
    'https://api.binance.com',
    'https://api1.binance.com',
    'https://api2.binance.com',
    'https://api3.binance.com',
    'https://api4.binance.com',
    'https://data-api.binance.vision',
  ],
  [MODES.SPOT_TESTNET]: ['https://testnet.binance.vision'],
  [MODES.FUTURES_TESTNET]: ['https://testnet.binancefuture.com'],
  [MODES.FUTURES_REAL]: ['https://fapi.binance.com'],
};

// First candidate is used as the default/starting host for each mode.
export const BASE_URLS = Object.fromEntries(
  Object.entries(BASE_URL_CANDIDATES).map(([mode, hosts]) => [mode, hosts[0]])
);

export const TIMEFRAMES = ['1m', '3m', '5m', '15m', '1h'];

// Scanner speed presets, selectable by the admin at runtime (stored in the
// `settings` table under key `scanner_speed`). Controls how many symbols are
// fully analyzed per tick and how far apart ticks run — the two main levers
// for trading off scan freshness against Binance rate-limit headroom.
export const SCANNER_SPEED_PRESETS = {
  SLOW: { label: '🐢 Slow (rate-limit safest)', scanIntervalMs: 8000, symbolsPerTick: 4 },
  NORMAL: { label: '🚶 Normal (recommended)', scanIntervalMs: 5000, symbolsPerTick: 8 },
  FAST: { label: '🏃 Fast (higher API usage)', scanIntervalMs: 3000, symbolsPerTick: 12 },
};
export const DEFAULT_SCANNER_SPEED = 'NORMAL';

export const CONFIG = {
  // Scanner (defaults; overridden at runtime by the admin's scanner speed setting)
  SCAN_INTERVAL_MS: SCANNER_SPEED_PRESETS[DEFAULT_SCANNER_SPEED].scanIntervalMs,
  SYMBOLS_PER_TICK: SCANNER_SPEED_PRESETS[DEFAULT_SCANNER_SPEED].symbolsPerTick,
  SYMBOLS_REFRESH_MS: 15 * 60 * 1000, // refresh tradable symbol list every 15 min
  MIN_QUOTE_VOLUME_USDT: 5_000_000, // ignore low liquidity pairs
  KLINES_LIMIT: 220,

  // Rate-limit pacing: minimum gap enforced between consecutive outbound
  // Binance requests (across all scanners/clients combined), to stay well
  // under Binance's per-IP request-weight limits even with three scanners
  // and multiple users' trade-monitor calls running concurrently.
  MIN_REQUEST_GAP_MS: 120,

  // How many consecutive request failures a scanner tolerates before it
  // backs off for a cooldown period instead of hammering the API further.
  SCANNER_ERROR_THRESHOLD: 6,
  SCANNER_COOLDOWN_MS: 30_000,

  // Geo-restriction ("Service unavailable from a restricted location...")
  // is not transient like a rate limit — retrying every 30s is pointless
  // and just spams the logs. Modes with no alternate host to fail over to
  // (Futures Real/Testnet, Spot Testnet) back off for much longer instead,
  // and only log the warning once per cooldown period.
  SCANNER_GEO_BLOCK_COOLDOWN_MS: 10 * 60 * 1000,

  // Strategy
  MIN_CONFIDENCE: 60,
  MAX_CONFIDENCE: 100,
  MIN_RR: 2,

  // Risk management (defaults; overridden per-user by users.risk_percent / users.leverage_pref)
  RISK_PER_TRADE_PCT: 1, // % of available balance risked per trade
  DEFAULT_LEVERAGE: 5,
  MAX_LEVERAGE: 20,
  MIN_LEVERAGE: 1,

  // Trade monitor
  TRADE_MONITOR_INTERVAL_MS: 4000,
  BREAK_EVEN_TRIGGER_RR: 1, // move SL to entry once price reaches 1R profit
  TRAILING_ACTIVATION_RR: 1.5, // start trailing after 1.5R profit
  TRAILING_STEP_ATR_MULT: 1.0,

  // Defaults
  DEFAULT_MAX_ACTIVE_TRADES: 3,

  // Housekeeping
  STATS_UPDATE_INTERVAL_MS: 60 * 1000,
  SIGNAL_EXPIRY_MS: 10 * 60 * 1000, // queued signals expire after 10 minutes if unopened

  // Dashboard
  DASHBOARD_AUTO_REFRESH_MS: 10_000,
  DASHBOARD_AUTO_REFRESH_MAX_TICKS: 30, // auto-stop live refresh after ~5 minutes to save resources
};

export const ADMIN_MAX_TRADE_OPTIONS = [1, 2, 3, 5, 10, 0]; // 0 = Unlimited

export const RISK_PERCENT_OPTIONS = [0.5, 1, 1.5, 2, 3, 5];
export const LEVERAGE_OPTIONS = [0, 2, 3, 5, 10, 15, 20]; // 0 = auto (confidence/RR based)
export const LANGUAGE_OPTIONS = [
  { code: 'en', label: '🇬🇧 English' },
  { code: 'es', label: '🇪🇸 Español' },
];

export const LOG_CATEGORIES = ['SYSTEM', 'SCANNER', 'SIGNAL', 'TRADE', 'API', 'USER', 'DATABASE', 'TELEGRAM'];
