# 🤖 Binance AI Auto Trading Telegram Bot

A self-hosted Telegram bot that continuously scans Binance **Spot**, **Spot Testnet**, **Futures Testnet**, and **Futures Real** markets using a multi-timeframe, multi-confirmation technical strategy, and automatically executes trades with full risk management (dynamic SL/TP, trailing stop, break-even) — all controlled from Telegram.

Built with **Node.js (ES Modules)**, **grammY**, and Node's **built-in `node:sqlite` module** — no database service, no native compilation, nothing to install for storage. Everything lives in `database.sqlite`, created automatically on first run.

---

## ✨ Features

- **Per-user API connection** — each Telegram user connects their own Binance API key/secret (AES-256-GCM encrypted at rest, never stored in plaintext, never re-displayed).
- **4 trading modes** — Spot, Spot Testnet, Futures Testnet, Futures Real — selectable per user, each with its own verified API connection and independent Max Active Trades limit.
- **Continuous AI scanner** — scans every liquid USDT pair every 5 seconds in a rotating batch, never stops, immediately starts a new cycle after finishing one.
- **Multi-timeframe confluence engine** (1m, 3m, 5m, 15m, 1h) combining: EMA 20/50/200, RSI, MACD, ATR, ADX, VWAP, volume, support/resistance, liquidity sweeps, order blocks, fair value gaps, break of structure, change of character, market structure shifts, and candle confirmation.
- **60%+ confidence threshold** — trades are only opened when the weighted multi-timeframe confidence score is ≥ 60% (scale runs up to 100%) and reward:risk ≥ 2.0, both computed dynamically (never fixed).
- **Duplicate protection** — only one active signal and one active trade per symbol/mode at a time.
- **Signal Found broadcast** — the instant a signal clears the confidence/RR filter, every user subscribed to that mode (with notifications on) gets a 📡 alert with symbol/direction/confidence/RR/entry/SL/TP — independent of whether a trade actually opens, gets queued, or has no connected account to execute for.
- **Full auto-trading** — automatic position sizing (risk-based), leverage, take-profit, stop-loss, trailing stop, and break-even — no manual steps required.
- **Max Active Trades control** — admin sets a cap (1/2/3/5/10/Unlimited) independently for Spot, Spot Testnet, Futures Testnet, and Futures Real. Extra high-quality signals are queued and auto-opened the instant a slot frees up.
- **Full Telegram dashboard** — Home, Balance, Trade, Scanner, Signals, History, Statistics, API, Settings, Profile, Admin — all inline-button driven.
- **Admin Panel** (visible only to `ADMIN_CHAT_ID`) — live logs, scanner status, running trades, user count, connected APIs, DB size, CPU/memory, uptime, start/stop/restart scanner, restart bot, backup & export database, export logs, broadcast messages.
- **Resilient by design** — automatic retries on network errors, exchange-side TP/SL fill detection, graceful shutdown, continuous scanning even after individual pair errors.

> **Note on "AI":** the engine is a deterministic, rules-based multi-indicator + market-structure confluence scoring system (not a black-box ML model). This makes every decision explainable and auditable — every signal is logged with the exact confirmations that triggered it.

> **Note on dependencies:** this project has **zero native/compiled dependencies**. `axios`, `dotenv`, and `grammy` are all pure JavaScript, and SQLite storage uses Node's built-in `node:sqlite` module instead of a native addon like `better-sqlite3`. That means `npm install` never invokes a C++ compiler, `node-gyp`, or a prebuilt-binary downloader — it always installs cleanly on Railway, Render, Docker, Alpine, and any other Node ≥22.13 environment.

## 🆕 What's new in this revision (audit & optimization pass)

- **Fixed HTTP 451 (geo-block) errors**: the Binance client now automatically rotates through `api.binance.com` → `api1-4.binance.com` → `data-api.binance.vision` for Spot market data whenever a host returns 451, instead of failing outright. This is the single most common deployment blocker on US-region cloud hosts.
- **Smarter, status-aware retries**: 429/418 (rate-limited) responses now honor Binance's `Retry-After` header; 5xx errors get exponential backoff; non-retryable 4xx errors (bad request, auth failure) fail fast instead of burning retry attempts.
- **Global request pacing**: every outbound Binance call across all three scanners and every user's trade monitor now funnels through a shared pacer with a minimum inter-request gap, keeping the bot well under Binance's per-IP weight limits even under load.
- **Scanner resilience**: each scanner mode now tracks consecutive failures and automatically enters a cooldown period if errors keep happening, instead of hammering a failing endpoint in a tight loop. Scanner startup is staggered across the three modes to avoid a simultaneous request burst.
- **Confidence threshold lowered to 60%** (previously 90%), confidence scale now runs to a full 100% ceiling, and minimum reward:risk raised to **2.0** — higher RR is still allowed automatically whenever market structure supports it.
- **Per-user duplicate-trade protection**: the bot now explicitly refuses to open a second trade on a symbol a user already has open, on top of the existing one-active-signal-per-symbol protection.
- **Per-user risk % and leverage preference**: configurable in ⚙️ Settings (previously hard-coded globally in `config.js`).
- **Admin-adjustable Scanner Speed** (Slow/Normal/Fast presets), applied live with no restart required.
- **Logs are now strictly pull-only**: previously errors were auto-pushed to the admin chat as they happened; this violated the "don't send logs automatically" requirement and has been removed. Admin must tap 📜 Logs, which now supports category filters (System/Scanner/Signal/Trade/API/User/Database/Telegram/Errors), pagination (Previous/Next), Export, and Clear — all backed by SQLite.
- **Richer dashboard**: wallet balance, available balance, margin balance, unrealized PNL, today/weekly/monthly PNL, win/loss rate, scanner status, current/max active trades, and queue size, auto-refreshing every 10 seconds while the Home screen is open (safely capped and cleaned up when you navigate away).
- **Liquidation price & margin tracking**: fetched from Binance on trade open and shown on every open-trade card.
- **New 🧾 Orders view** (raw exchange working orders) and **🚪 Disconnect** button (revokes API + disables auto-trade in one tap).
- **Settings expanded**: Risk %, Leverage (with Auto option), Notifications on/off, Language preference — all persisted per user in SQLite.
- **Removed dead code** (`utils.js`'s unused generic `retry()` helper, now superseded by `binance.js`'s status-aware retry logic).

## 🆕 What's new in this revision (small-account safe trading, starting from 15 USDT)

- **Fixed the root cause of "Margin is insufficient" and "Quantity greater than max quantity"**: quantity was previously computed as `riskAmount * leverage / stopLossDistance` — multiplying by leverage directly inflates position size, which is wrong. Leverage only changes how much *margin* a given quantity requires; it should never scale the quantity itself. `computeSafePositionSize()` in `trade.js` now sizes purely from risk ÷ SL distance (leverage-independent), then separately caps the result so required margin never exceeds a safe ceiling, then validates against every Binance filter, with a final authoritative check against the account's real available balance (2% safety buffer) before ever building an order.
- **Dynamic leverage tiers**: `computeDynamicLeverage()` implements the exact requested table — under 20 USDT → 10x, 20–50 → 15x, 50–100 → 20x, above 100 → your configured/auto leverage. The small-balance tiers intentionally override your leverage preference below 100 USDT, since that's the safety-critical range.
- **Smart Small Account Mode** (balance < 20 USDT): required margin is capped at 10% of available balance per trade (vs. 90% for larger accounts — never 100%, per spec). If even the exchange's own minimum tradable quantity for a symbol (e.g. BTC, where 0.001 BTC alone can be $60+) would need more margin than that cap allows, the trade is cleanly rejected with a clear reason instead of forcing an oversized position — the scanner just moves on to lower-priced symbols the account genuinely can trade safely. Verified with real tests: a 15 USDT account correctly trades a low-priced altcoin but correctly (and safely) declines BTC.
- **One-shot corrective retry**: if Binance still rejects an order for margin-insufficient, max-quantity, precision, or min-notional reasons, the bot automatically corrects the quantity (pulls back 20% for margin errors, clamps to the exchange max, re-rounds for precision, or bumps to the minimum notional) and retries **exactly once** before reporting a final failure — verified end-to-end with a simulated rejected-then-corrected order.
- **Hedge Mode / One-way Mode compatibility**: the bot now detects which position mode the account uses (`GET /fapi/v1/positionSide/dual`) and includes the matching `positionSide` on every order when in Hedge Mode — previously this was never sent, which is a common real-world cause of orders failing with "-4061 Order's position side does not match user's setting." The mode is detected once per trade and stored with it, so later close/move-TP/move-SL/trailing-stop calls stay consistent.
- **Additional safety checks before every trade**: symbol trading status is re-verified at execution time (not just when the scanner last refreshed its list), and account/balance retrieval failures produce a clean `TRADE FAILED` message instead of an uncaught exception.
- **Updated Telegram message formats** per spec: the personalized pre-execution `🚨 NEW SIGNAL` now includes Risk / Required Margin / Available Margin / Leverage (computed with the specific recipient's real balance); `✅ TRADE OPENED` now includes Order ID; `❌ TRADE FAILED` now includes Reason / Available Margin / Required Margin / Quantity / Leverage / Binance Error.
- The scanner's per-user, per-symbol error isolation (already in place) means a failed trade for one user/symbol never stops the scanner from continuing to the next pair or losing other detected signals — confirmed unchanged by the full test suite.

## 🆕 What's new in this revision (pre-execution signal notification)

- **Added the missing "🚨 NEW SIGNAL" step to the flow**: `Scanner → Signal Found → Send Telegram Signal → Validate Binance Filters → Open Trade → Send Trade Success/Failure`. Previously the first Telegram message a user saw was only the trade outcome; now `signals.js` sends a `🚨 NEW SIGNAL` alert (Pair / Direction / Entry / Stop Loss / Take Profit / Confidence / Timeframe / `Status: Executing...`) the instant a signal clears the confidence/RR filter, strictly **before** any Binance filter validation or order placement happens. It's sent to every user subscribed to that mode with notifications on, **plus the admin unconditionally** as a guaranteed fallback — so it always goes out even if zero users have ever connected an API. Verified end-to-end with a real test confirming the message fires before any trade record exists, and confirming delivery with zero connected users.
- **Standardized the post-execution outcome messages** to `✅ TRADE OPENED` / `❌ TRADE FAILED` headers (previously "✅ Trade Opened" plus several differently-worded skip/error messages) — same underlying detail (entry/SL/TP/qty/leverage/margin/liquidation/reason), now with one consistent header per the two-state model.
- `strategy.js`'s `analyzeSymbol()` now also returns which timeframe drove the entry/SL/TP calculation, so the signal alert can show it.

## 🆕 What's new in this revision (order-size bug fix)

- **Fixed "Quantity greater than max quantity" trade failures**: `getSymbolFilters()` in `trade.js` never read Binance's `maxQty` (from `LOT_SIZE`/`MARKET_LOT_SIZE`) or `minNotional` (from `MIN_NOTIONAL`/`NOTIONAL`) filters — only `minQty` and `stepSize`. On low-priced symbols (e.g. LSKUSDT) with a tight stop-loss distance and leverage applied, the risk-based quantity calculation can legitimately compute a size far above what Binance allows for that symbol, and the order was rejected outright. The bot now clamps the computed quantity down to the symbol's `maxQty` instead of submitting an invalid order, and if that clamped size would then fall below Binance's minimum order value, it skips the trade cleanly with a clear explanation instead of a raw exchange error. Verified with a real end-to-end test reproducing the exact failure (a >133,000-unit raw quantity against a 5,000 max) and the edge case where clamping alone isn't enough.

## 🆕 What's new in this revision (Telegram formatting, geo-restriction & Railway region audit)

- **Fixed "400: Bad Request: can't parse entities"**: every `sendMessage`/`editMessageText` call across the whole bot was audited. The bot now uses Telegram's **HTML** parse mode everywhere instead of Markdown — HTML only needs `&`, `<`, `>` escaped (fully handled by new `escapeHtml`/`bold`/`italic`/`code`/`pre`/`spoiler`/`link` helpers in `utils.js`), so unmatched `_`/`*`/`` ` ``/`[` in usernames, Binance error messages, or admin broadcast text can no longer break a message. Every send/edit call also has a last-resort fallback that strips all formatting and retries as plain text, so a Telegram message can never crash a handler because of formatting — including the admin broadcast feature, which previously embedded the admin's raw free-typed text directly into a Markdown template.
- **Fixed Binance Futures Real / geo-restriction handling**: "Service unavailable from a restricted location according to Binance Terms" is now detected by message content (not just HTTP 451, since Binance returns this under varying status codes) and treated as a distinct, non-transient condition. A blocked mode now fails fast (no 4x retry storm per request), shows a clear `🚫 Geo-Restricted` status in both the admin and user dashboards, logs the warning **exactly once** per 10-minute cooldown window instead of spamming identical errors, and keeps using its last successfully cached symbol list where possible instead of grinding to a halt. Spot, Spot Testnet, and Futures Testnet are completely unaffected since each mode's scanner and host list are independent.
- **Fixed a real dashboard bug**: `isFutures` was computed as `mode !== MODES.SPOT`, which would have incorrectly shown futures-only fields (margin balance, unrealized PNL) for the new Spot Testnet mode. Replaced with an explicit `isFuturesMode()` check everywhere.
- **Fixed the Railway region lock**: `railway.json` previously included a `deploy` block (start command, replica count, sleep, restart policy). Railway's config-as-code always overrides dashboard settings for any field it manages, and in practice this also blocks the dashboard's region selector even when no region is explicitly set in the file. `railway.json` now only sets `build.builder: NIXPACKS`; start command, replicas, restart policy, and **region** are all controlled from the Railway dashboard again, with no code-based override. See the Railway deployment section below for the equivalent manual settings.
- **Added Spot Testnet mode** (`https://testnet.binance.vision`) as a fourth selectable mode alongside Spot, Futures Testnet, and Futures Real — lets you dry-run the Spot trading logic against Binance's Spot testnet with zero risk, the same way Futures Testnet already worked for futures.
- **Reduced duplicate log spam**: the Binance client now only logs a warning on the *first* retry attempt of a given request instead of once per attempt, and the scanner only logs a geo-restriction warning once per cooldown window instead of on every failed call.

---

## 📁 Project Structure

```
project/
├── index.js         # Entry point — boots DB, bot, scanners, scheduler
├── bot.js           # grammY bot instance, session, error handling
├── telegram.js      # Dashboard menus, API/settings/trade UI
├── admin.js         # Admin-only control panel
├── scanner.js       # Continuous multi-symbol scanner (never stops)
├── strategy.js      # Indicators + multi-timeframe AI confluence engine
├── signals.js       # Signal lifecycle & duplicate protection
├── trade.js         # Order execution, TP/SL/trailing/break-even
├── binance.js       # Signed REST client (Spot / Futures Testnet / Futures Real)
├── database.js      # SQLite schema + data access layer (Node's built-in node:sqlite)
├── scheduler.js      # Background jobs: trade monitor, queue processor
├── logger.js        # File + console + live in-app logging
├── config.js        # Environment & tunable constants
├── utils.js          # Encryption, formatting, retry helpers
├── package.json
├── .env.example
├── .gitignore
├── .nvmrc           # Pins Node version (22.13+) for node:sqlite support
├── railway.json     # Railway build config only (Nixpacks) — region/replicas/restart policy stay dashboard-managed
├── logs/            # Daily log files (auto-created)
├── backups/         # Database backups (auto-created)
└── database.sqlite  # Auto-created on first run
```

---

## 🚀 Installation

### Prerequisites
- Node.js **22.13+** (LTS recommended — e.g. Node 22 or 24). This is required because the bot uses Node's built-in `node:sqlite` module, which needs Node ≥22.13 to work without any flags. A `.nvmrc` is included so version managers (`nvm use`) and Railway/Nixpacks auto-detect the right version.
- A Telegram bot token from [@BotFather](https://t.me/BotFather)
- Your Telegram numeric chat ID (message [@userinfobot](https://t.me/userinfobot) to get it)

### Steps

```bash
# 1. Clone or extract the project
cd binance-ai-autotrade-telegram-bot

# 2. Install dependencies
npm install

# 3. Configure environment
cp .env.example .env
# then edit .env and fill in BOT_TOKEN and ADMIN_CHAT_ID

# 4. Run the bot
npm start
```

On first run, `database.sqlite` is created automatically with the full schema — no manual setup required.

---

## ⚙️ Configuration

`.env` only ever needs two values:

```env
BOT_TOKEN=123456789:AAExample-Your-Bot-Token-Here
ADMIN_CHAT_ID=123456789
```

Binance API keys are **never** stored in `.env`. Every user (including the admin) connects their own API key/secret directly through the Telegram bot via **🔐 API → Connect API**. Keys are encrypted with AES-256-GCM (key derived from your `BOT_TOKEN` via scrypt) before being written to SQLite.

All other tuning parameters (scan interval, confidence threshold, risk %, leverage bounds, trailing/break-even triggers, etc.) live in `config.js` and can be adjusted without touching any other file.

### Required Binance API permissions
When creating your API key on Binance, enable:
- ✅ Enable Reading
- ✅ Enable Spot & Margin Trading (for Spot mode)
- ✅ Enable Futures (for Futures Testnet/Real mode)
- ❌ Do **not** enable withdrawals

For **Futures Testnet**, generate your key at https://testnet.binancefuture.com (separate account from the real Binance site).

---

## ▶️ Running

```bash
npm start
```

The bot will:
1. Create/verify the SQLite database schema.
2. Launch the Telegram bot (long polling).
3. Start all three scanners (Spot, Futures Testnet, Futures Real) — continuously, every 5 seconds, forever.
4. Start the background scheduler (trade monitoring, signal queue processing).

Send `/start` to your bot in Telegram to open the dashboard. If your chat ID matches `ADMIN_CHAT_ID`, you'll also see the **🛠 Admin Panel** button.

For development with auto-restart on file changes:
```bash
npm run dev
```

---

## ☁️ Deployment

### Railway / Render
1. Push this project to a GitHub repository.
2. Create a new service from the repo on Railway or Render.
3. `railway.json` only pins `build.builder: NIXPACKS` — it deliberately does **not** set `deploy` options like start command, replicas, or region. Railway's config-as-code always overrides dashboard settings for any field it manages, and that includes region selection being locked out even when the file doesn't explicitly set one; keeping `railway.json` minimal means every deploy setting — **region included** — stays fully controlled from the Railway dashboard. Configure these manually in the dashboard's Settings tab:
   - **Start command**: `npm start` (Railway also auto-detects this from `package.json` even if left blank)
   - **Replicas**: `1` — important. Running more than one instance against the same `BOT_TOKEN` causes Telegram `"terminated by other getUpdates request"` conflicts.
   - **Restart policy**: On Failure, with a handful of retries
   - **Region**: whichever region you prefer — no longer locked by this repo
   - Render doesn't use `railway.json` at all; just set its start command to `npm start` manually.
4. Add environment variables `BOT_TOKEN` and `ADMIN_CHAT_ID` in the platform's dashboard.
5. Because SQLite is a local file, attach a **persistent volume/disk** mounted at the project root (e.g. `/app` on Railway) so `database.sqlite` and `logs/` survive restarts and deploys.

### VPS (Ubuntu)
```bash
sudo apt update && sudo apt install -y nodejs npm
git clone <your-repo-url>
cd binance-ai-autotrade-telegram-bot
npm install
cp .env.example .env && nano .env
npm install -g pm2
pm2 start index.js --name binance-ai-bot
pm2 save
pm2 startup
```

### Windows
```powershell
git clone <your-repo-url>
cd binance-ai-autotrade-telegram-bot
npm install
copy .env.example .env
notepad .env
npm start
```

No code changes are required for any of the above environments.

---

## 🕹 Using the Bot

1. **`/start`** — opens the dashboard.
2. **🔐 API → Connect API** — send your API Key, then your Secret Key. The bot verifies them against Binance immediately.
3. **⚙️ Settings** — choose your trading mode (Spot / Futures Testnet / Futures Real) and toggle Auto-Trade on/off.
4. Once your API is verified and Auto-Trade is on, the bot will automatically open trades whenever a ≥60% confidence signal is found in your selected mode (subject to the admin's Max Active Trades limit).
5. **📊 Trade** — view open positions with live PNL/ROI, and close/move TP/move SL/close all with one tap.
6. **📜 History**, **📈 Statistics**, **📡 Signals**, **🛰 Scanner** — monitor performance and scanner activity at any time.

### Admin Panel (`ADMIN_CHAT_ID` only)
- Live Logs, Scanner Status, Running Trades, Users, System (CPU/memory/uptime).
- **📈 Max Active Trades** — set 1 / 2 / 3 / 5 / 10 / Unlimited independently for each mode. Changes apply immediately, no restart needed, and are logged (`[ADMIN] Max Active Trades changed from X to Y`).
- Start/Stop/Restart Scanner, Restart Bot, Backup Database, Export Logs, Export Database, Broadcast a message to all users.

---

## 🧠 How the Strategy Works

For every scanned symbol, the bot pulls candles on 1m/3m/5m/15m/1h and computes, per timeframe:
EMA20/50/200 stack, RSI, MACD, ATR, ADX/DI, VWAP, volume vs. average, swing-based support/resistance, market structure (trend, Break of Structure, Change of Character), liquidity sweeps, order blocks, and fair value gaps.

Each confirmation contributes to a **long score** and a **short score**. Scores are weighted more heavily on higher timeframes (1h > 15m > 5m > 3m > 1m) and combined into a single 0–100% confidence value. A trade is only ever proposed when:
- confidence ≥ 60% (up to a ceiling of 100%), **and**
- reward:risk ≥ 2.0 (both entry, stop-loss and take-profit are computed dynamically from live ATR and market structure — never a fixed pip/percent value; higher RR is allowed automatically whenever structure supports it).

---

## 🛡 Security

- API keys/secrets are encrypted with **AES-256-GCM** before ever touching disk.
- Secret keys are never redisplayed, logged, or sent back to the user after saving.
- All user text input (API keys, prices) is validated before use.
- No withdrawal permission is ever requested or required.

---

## 🔧 Troubleshooting

| Symptom | Fix |
|---|---|
| Bot doesn't respond to `/start` | Check `BOT_TOKEN` is correct and the process is running (`npm start` logs "Telegram bot is now polling"). |
| `❌ API Verification Failed` | Re-check the key/secret, make sure Reading + Trading permissions are enabled, and that you used a **Futures Testnet** key for Futures Testnet mode. |
| No signals appearing | The scanner requires confidence ≥ 60% and RR ≥ 2.0. Check **🛰 Scanner** to confirm pairs are being scanned and see the current best opportunity score. |
| Geo-restriction errors (`HTTP 451`, or "Service unavailable from a restricted location") | Binance is blocking requests from your server's region for that account type — common on US-region cloud hosts (including Railway's default region). For Spot, the bot automatically rotates through `api1-4.binance.com` and `data-api.binance.vision`. Futures Real/Testnet and Spot Testnet each only have one official host, so a block there can't be routed around automatically — the scanner detects this, shows `🚫 Geo-Restricted` in the dashboard, logs the warning exactly once, and backs off for 10 minutes at a time (instead of spamming retries) while your other modes keep scanning normally. If it persists, deploy to a Railway region outside the US (see the Railway deployment section above). |
| `429`/`418` rate-limit warnings in the logs | Normal and self-healing — the client reads Binance's `Retry-After` header and backs off automatically. If it happens constantly, lower the Scanner Speed in the Admin Settings panel from Fast/Normal to Slow. |
| `Signal Queued` messages | The admin's Max Active Trades limit has been reached for that mode. The signal will auto-open as soon as a slot frees up. |
| Database locked errors | Ensure only one instance of the bot is running against the same `database.sqlite` file. |
| `No such built-in module: node:sqlite` on install/start | Your Node version is older than 22.13. Railway/Nixpacks reads the `engines.node` field in `package.json` and the included `.nvmrc` automatically, so this should only happen with a manually pinned older Node version — update it to 22.13+ (Node 22 or 24 LTS). |
| Need to reset everything | Stop the bot, delete `database.sqlite` (and `-wal`/`-shm` files), restart — the schema is recreated automatically. |

---

## ⚠️ Disclaimer

Cryptocurrency trading carries significant financial risk. This software is provided for educational purposes. Always test extensively on **Futures Testnet** before connecting a real-money account. You are solely responsible for any funds traded through this bot.

## 📄 License

MIT
