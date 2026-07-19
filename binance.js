import axios from 'axios';
import crypto from 'crypto';
import { BASE_URL_CANDIDATES, MODES, CONFIG } from './config.js';
import { sleep } from './utils.js';
import logger from './logger.js';

function sign(queryString, secret) {
  return crypto.createHmac('sha256', secret).update(queryString).digest('hex');
}

function toQuery(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

// ------------------------------------------------------------------
// Global request pacer: every outbound Binance request (across every
// BinanceClient instance — three scanners plus per-user trade calls)
// funnels through this so we never burst past Binance's per-IP weight
// limits, regardless of how many things are running concurrently.
// ------------------------------------------------------------------
let lastRequestAt = 0;
let pacerChain = Promise.resolve();

function paced(fn) {
  const run = async () => {
    const wait = lastRequestAt + CONFIG.MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    return fn();
  };
  const next = pacerChain.then(run, run);
  // Keep the chain alive even if this particular request rejects.
  pacerChain = next.catch(() => {});
  return next;
}

// Tracks, per trading mode, which base-URL candidate is currently believed
// to be working, so repeated calls don't re-probe from scratch every time.
const activeHostIndex = new Map();

function isGeoBlockMessage(msg) {
  return /restricted location|eligib/i.test(String(msg || ''));
}

export class BinanceClient {
  constructor({ apiKey, apiSecret, mode }) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.mode = mode;
    this.isFutures = mode === MODES.FUTURES_TESTNET || mode === MODES.FUTURES_REAL;
    this.hosts = BASE_URL_CANDIDATES[mode] || [];
    if (!activeHostIndex.has(mode)) activeHostIndex.set(mode, 0);
  }

  get baseUrl() {
    const idx = activeHostIndex.get(this.mode) || 0;
    return this.hosts[Math.min(idx, this.hosts.length - 1)];
  }

  rotateHost(reason) {
    const idx = activeHostIndex.get(this.mode) || 0;
    if (idx < this.hosts.length - 1) {
      activeHostIndex.set(this.mode, idx + 1);
      logger.warn(
        'API',
        `${this.mode}: switching Binance host ${this.hosts[idx]} → ${this.hosts[idx + 1]} (${reason})`
      );
      return true;
    }
    // Exhausted the list — wrap back to the first host on the next attempt
    // rather than getting permanently stuck on the last (possibly also bad) one.
    activeHostIndex.set(this.mode, 0);
    return false;
  }

  httpFor(baseUrl) {
    return axios.create({
      baseURL: baseUrl,
      timeout: 15000,
      headers: this.apiKey ? { 'X-MBX-APIKEY': this.apiKey } : {},
      validateStatus: () => true, // we handle status codes ourselves below
    });
  }

  /**
   * Executes a single HTTP call with host-failover + status-aware retry:
   *  - Geo-restriction ("Service unavailable from a restricted location..."
   *    — Binance returns this under varying HTTP status codes, not always
   *    451): rotate to the next candidate host once; if there are no more
   *    hosts left to try (e.g. Futures Real only has one), fail immediately
   *    with a tagged GEO_BLOCKED error instead of burning through the
   *    remaining retry attempts in a near-instant tight loop.
   *  - 429/418 (rate limited / IP auto-banned): honor the `Retry-After`
   *    header if present, otherwise use growing backoff.
   *  - 5xx: standard exponential backoff, same host.
   *  - anything else (4xx auth/validation errors): fail immediately,
   *    retrying would never help.
   */
  async execute(requestFn, { attempts = 4, label = 'request' } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const baseUrl = this.baseUrl;
      const http = this.httpFor(baseUrl);
      try {
        const res = await paced(() => requestFn(http));

        if (res.status >= 200 && res.status < 300) {
          return res.data;
        }

        const status = res.status;
        const body = res.data;
        const msg = (body && (body.msg || body.message)) || `HTTP ${status}`;
        const err = new Error(msg);
        err.response = { status, data: body, headers: res.headers };

        const geoBlocked = status === 451 || isGeoBlockMessage(msg);
        if (geoBlocked) {
          err.code = 'GEO_BLOCKED';
          const hasMoreHosts = this.rotateHost(`geo-restriction: ${msg}`);
          lastErr = err;
          if (!hasMoreHosts) {
            // No alternate host left for this mode — further attempts would
            // just hit the same restriction instantly. Fail fast so the
            // caller (scanner.js) can apply a long, single-warning cooldown
            // instead of us looping through the remaining attempts.
            throw err;
          }
          await sleep(150); // small pacing gap before trying the next host
          continue;
        }

        if (status === 429 || status === 418) {
          const retryAfterHeader = res.headers?.['retry-after'];
          const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : 2000 * attempt;
          if (attempt === 1) {
            logger.warn('API', `${this.mode}: rate limited (HTTP ${status}) on ${label}, waiting ${retryAfterMs}ms`);
          }
          lastErr = err;
          await sleep(Math.min(retryAfterMs, 60_000));
          continue;
        }

        if (status >= 500) {
          if (attempt === 1) {
            logger.warn('API', `${this.mode}: Binance server error (HTTP ${status}) on ${label}, retrying...`);
          }
          lastErr = err;
          await sleep(500 * attempt);
          continue;
        }

        // Non-retryable client error (bad request, auth failure, invalid
        // symbol, etc.) — fail fast instead of burning retry attempts.
        throw err;
      } catch (err) {
        if (err.response || err.code === 'GEO_BLOCKED') throw err; // already logged/handled above, or non-retryable
        // Network-level failure (timeout, DNS, connection reset)
        lastErr = err;
        if (attempt === 1) {
          logger.warn('API', `${this.mode}: network error on ${label}, retrying...: ${err.message}`);
        }
        await sleep(500 * attempt);
      }
    }
    throw lastErr || new Error(`${label} failed after ${attempts} attempts`);
  }

  async publicRequest(path, params = {}) {
    return this.execute((http) => http.get(path, { params }), { attempts: 4, label: path });
  }

  async signedRequest(method, path, params = {}) {
    return this.execute(
      (http) => {
        const timestamp = Date.now();
        const fullParams = { ...params, timestamp, recvWindow: 10000 };
        const query = toQuery(fullParams);
        const signature = sign(query, this.apiSecret);
        const url = `${path}?${query}&signature=${signature}`;
        return http.request({ method, url });
      },
      { attempts: 3, label: path }
    );
  }

  // ---------------- Market data ----------------

  async exchangeInfo() {
    return this.isFutures
      ? this.publicRequest('/fapi/v1/exchangeInfo')
      : this.publicRequest('/api/v3/exchangeInfo');
  }

  async tickers24hr() {
    return this.isFutures
      ? this.publicRequest('/fapi/v1/ticker/24hr')
      : this.publicRequest('/api/v3/ticker/24hr');
  }

  async klines(symbol, interval, limit = 220) {
    const path = this.isFutures ? '/fapi/v1/klines' : '/api/v3/klines';
    const raw = await this.publicRequest(path, { symbol, interval, limit });
    return raw.map((k) => ({
      openTime: k[0],
      open: Number(k[1]),
      high: Number(k[2]),
      low: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
      closeTime: k[6],
      quoteVolume: Number(k[7]),
    }));
  }

  async price(symbol) {
    const path = this.isFutures ? '/fapi/v1/ticker/price' : '/api/v3/ticker/price';
    const data = await this.publicRequest(path, { symbol });
    return Number(data.price);
  }

  // ---------------- Account ----------------

  async accountInfo() {
    const path = this.isFutures ? '/fapi/v2/account' : '/api/v3/account';
    return this.signedRequest('GET', path);
  }

  async testConnectivity() {
    await this.accountInfo();
    return true;
  }

  async availableBalance(asset = 'USDT') {
    const info = await this.accountInfo();
    if (this.isFutures) {
      const a = (info.assets || []).find((x) => x.asset === asset);
      return a ? Number(a.availableBalance) : 0;
    }
    const b = (info.balances || []).find((x) => x.asset === asset);
    return b ? Number(b.free) : 0;
  }

  /** Full account snapshot used by the dashboard — wallet/margin/PNL/positions/orders. */
  async accountSnapshot() {
    const info = await this.accountInfo();
    if (this.isFutures) {
      const openPositions = (info.positions || []).filter((p) => Number(p.positionAmt) !== 0);
      return {
        walletBalance: Number(info.totalWalletBalance || 0),
        availableBalance: Number(info.availableBalance || 0),
        marginBalance: Number(info.totalMarginBalance || 0),
        unrealizedPnl: Number(info.totalUnrealizedProfit || 0),
        crossMargin: Number(info.totalCrossWalletBalance || 0),
        openPositions: openPositions.length,
        canTrade: info.canTrade !== false,
      };
    }
    const usdt = (info.balances || []).find((x) => x.asset === 'USDT') || { free: '0', locked: '0' };
    return {
      walletBalance: Number(usdt.free) + Number(usdt.locked),
      availableBalance: Number(usdt.free),
      marginBalance: null,
      unrealizedPnl: null,
      crossMargin: null,
      openPositions: null,
      canTrade: info.canTrade !== false,
    };
  }

  async positionRisk(symbol) {
    if (!this.isFutures) return null;
    const data = await this.signedRequest('GET', '/fapi/v2/positionRisk', symbol ? { symbol } : {});
    if (!symbol) return Array.isArray(data) ? data.filter((p) => Number(p.positionAmt) !== 0) : [];
    return Array.isArray(data) ? data[0] : data;
  }

  /**
   * Detects whether the account is in Hedge Mode (dualSidePosition = true)
   * or One-way Mode (false). Orders in Hedge Mode MUST include a matching
   * `positionSide` (LONG/SHORT) or Binance rejects them with
   * "-4061 Order's position side does not match user's setting" — a common,
   * confusing failure for bots that assume One-way mode. Defaults to
   * One-way (false) if the check itself fails, since that's the more common
   * account configuration and keeps existing behavior unchanged for it.
   */
  async getPositionMode() {
    if (!this.isFutures) return false;
    try {
      const data = await this.signedRequest('GET', '/fapi/v1/positionSide/dual');
      return data?.dualSidePosition === true || data?.dualSidePosition === 'true';
    } catch (err) {
      logger.warn('API', `Could not determine position mode (assuming One-way): ${err.message}`);
      return false;
    }
  }

  // ---------------- Trading (Futures) ----------------

  async setLeverage(symbol, leverage) {
    if (!this.isFutures) return null;
    return this.signedRequest('POST', '/fapi/v1/leverage', { symbol, leverage });
  }

  async setMarginType(symbol, marginType = 'ISOLATED') {
    if (!this.isFutures) return null;
    try {
      return await this.signedRequest('POST', '/fapi/v1/marginType', { symbol, marginType });
    } catch (err) {
      // already set -> Binance returns error, safe to ignore
      return null;
    }
  }

  async futuresMarketOrder(symbol, side, quantity, positionSide) {
    const params = { symbol, side, type: 'MARKET', quantity };
    if (positionSide) params.positionSide = positionSide;
    return this.signedRequest('POST', '/fapi/v1/order', params);
  }

  async futuresStopMarket(symbol, side, stopPrice, closePosition = true, quantity, positionSide) {
    const params = {
      symbol,
      side,
      type: 'STOP_MARKET',
      stopPrice,
      workingType: 'MARK_PRICE',
      priceProtect: 'TRUE',
    };
    if (closePosition) params.closePosition = 'true';
    else params.quantity = quantity;
    if (positionSide) params.positionSide = positionSide;
    return this.signedRequest('POST', '/fapi/v1/order', params);
  }

  async futuresTakeProfitMarket(symbol, side, stopPrice, closePosition = true, quantity, positionSide) {
    const params = {
      symbol,
      side,
      type: 'TAKE_PROFIT_MARKET',
      stopPrice,
      workingType: 'MARK_PRICE',
      priceProtect: 'TRUE',
    };
    if (closePosition) params.closePosition = 'true';
    else params.quantity = quantity;
    if (positionSide) params.positionSide = positionSide;
    return this.signedRequest('POST', '/fapi/v1/order', params);
  }

  async futuresClosePosition(symbol, side, quantity, positionSide) {
    const params = { symbol, side, type: 'MARKET', quantity };
    // reduceOnly and positionSide are mutually exclusive in Hedge Mode —
    // positionSide alone identifies which side's position to reduce there.
    if (positionSide) params.positionSide = positionSide;
    else params.reduceOnly = 'true';
    return this.signedRequest('POST', '/fapi/v1/order', params);
  }

  async cancelOrder(symbol, orderId) {
    const path = this.isFutures ? '/fapi/v1/order' : '/api/v3/order';
    return this.signedRequest('DELETE', path, { symbol, orderId });
  }

  async openOrders(symbol) {
    const path = this.isFutures ? '/fapi/v1/openOrders' : '/api/v3/openOrders';
    return this.signedRequest('GET', path, symbol ? { symbol } : {});
  }

  // ---------------- Trading (Spot) ----------------

  async spotMarketBuy(symbol, quantity) {
    return this.signedRequest('POST', '/api/v3/order', {
      symbol,
      side: 'BUY',
      type: 'MARKET',
      quantity,
    });
  }

  async spotMarketSell(symbol, quantity) {
    return this.signedRequest('POST', '/api/v3/order', {
      symbol,
      side: 'SELL',
      type: 'MARKET',
      quantity,
    });
  }

  async spotOco(symbol, quantity, takeProfitPrice, stopPrice, stopLimitPrice) {
    return this.signedRequest('POST', '/api/v3/order/oco', {
      symbol,
      side: 'SELL',
      quantity,
      price: takeProfitPrice,
      stopPrice,
      stopLimitPrice,
      stopLimitTimeInForce: 'GTC',
    });
  }
}

export async function verifyApiKeys(apiKey, apiSecret, mode) {
  const client = new BinanceClient({ apiKey, apiSecret, mode });
  try {
    await client.testConnectivity();
    return { ok: true };
  } catch (err) {
    let msg = err?.response?.data?.msg || err.message;
    if (err.code === 'GEO_BLOCKED') {
      msg =
        "Binance is blocking requests from this server's region for this account type. " +
        (client.hosts.length > 1
          ? 'The bot automatically rotates through alternate API hosts — try again in a moment.'
          : 'This mode only has one Binance host available, so a regional block cannot be routed around automatically; try a different server region.');
    }
    logger.warn('API', `API key verification failed for mode ${mode}: ${msg}`);
    return { ok: false, error: msg };
  }
}

export function getPublicClient(mode) {
  return new BinanceClient({ apiKey: null, apiSecret: null, mode });
}
