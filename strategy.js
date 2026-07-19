import { TIMEFRAMES, CONFIG } from './config.js';

// ============================================================
// Core indicator math (pure functions operating on candle arrays)
// candle = { openTime, open, high, low, close, volume, closeTime, quoteVolume }
// ============================================================

export function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev;
  for (let i = 0; i < values.length; i++) {
    if (i === 0) {
      prev = values[i];
    } else {
      prev = values[i] * k + prev * (1 - k);
    }
    out.push(prev);
  }
  return out;
}

export function sma(values, period) {
  const out = [];
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += values[j];
    out.push(sum / period);
  }
  return out;
}

export function rsi(values, period = 14) {
  const out = new Array(values.length).fill(null);
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i <= period) {
      gains += gain;
      losses += loss;
      if (i === period) {
        const avgGain = gains / period;
        const avgLoss = losses / period;
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
        out._avgGain = avgGain;
        out._avgLoss = avgLoss;
      }
    } else {
      const prevAvgGain = out._avgGain;
      const prevAvgLoss = out._avgLoss;
      const avgGain = (prevAvgGain * (period - 1) + gain) / period;
      const avgLoss = (prevAvgLoss * (period - 1) + loss) / period;
      out._avgGain = avgGain;
      out._avgLoss = avgLoss;
      out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    }
  }
  return out;
}

export function macd(values, fast = 12, slow = 26, signal = 9) {
  const emaFast = ema(values, fast);
  const emaSlow = ema(values, slow);
  const macdLine = values.map((_, i) => emaFast[i] - emaSlow[i]);
  const signalLine = ema(macdLine, signal);
  const histogram = macdLine.map((v, i) => v - signalLine[i]);
  return { macdLine, signalLine, histogram };
}

export function atr(candles, period = 14) {
  const trs = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
  return emaWilder(trs, period);
}

function emaWilder(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    if (i < period) {
      sum += values[i];
      if (i === period - 1) out[i] = sum / period;
      continue;
    }
    out[i] = (out[i - 1] * (period - 1) + values[i]) / period;
  }
  return out;
}

export function adx(candles, period = 14) {
  const plusDM = [];
  const minusDM = [];
  const tr = [];
  for (let i = 0; i < candles.length; i++) {
    if (i === 0) {
      plusDM.push(0);
      minusDM.push(0);
      tr.push(candles[i].high - candles[i].low);
      continue;
    }
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    const prevClose = candles[i - 1].close;
    tr.push(
      Math.max(
        candles[i].high - candles[i].low,
        Math.abs(candles[i].high - prevClose),
        Math.abs(candles[i].low - prevClose)
      )
    );
  }
  const smTR = emaWilder(tr, period);
  const smPlusDM = emaWilder(plusDM, period);
  const smMinusDM = emaWilder(minusDM, period);
  const plusDI = smTR.map((t, i) => (t ? (100 * smPlusDM[i]) / t : null));
  const minusDI = smTR.map((t, i) => (t ? (100 * smMinusDM[i]) / t : null));
  const dx = plusDI.map((p, i) => {
    if (p === null || minusDI[i] === null) return null;
    const sum = p + minusDI[i];
    return sum ? (100 * Math.abs(p - minusDI[i])) / sum : 0;
  });
  const filteredDx = dx.map((v) => (v === null ? 0 : v));
  const adxLine = emaWilder(filteredDx, period);
  return { adxLine, plusDI, minusDI };
}

export function vwap(candles) {
  let cumPV = 0;
  let cumVol = 0;
  return candles.map((c) => {
    const typical = (c.high + c.low + c.close) / 3;
    cumPV += typical * c.volume;
    cumVol += c.volume;
    return cumVol ? cumPV / cumVol : typical;
  });
}

export function avgVolume(candles, period = 20) {
  const vols = candles.map((c) => c.volume);
  const s = sma(vols, period);
  return s[s.length - 1];
}

// ---------- Structure detection (swings, BOS/CHOCH, order blocks, FVG, liquidity sweep) ----------

export function findSwings(candles, lookback = 3) {
  const highs = [];
  const lows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const window = candles.slice(i - lookback, i + lookback + 1);
    const isHigh = window.every((c) => candles[i].high >= c.high);
    const isLow = window.every((c) => candles[i].low <= c.low);
    if (isHigh) highs.push({ index: i, price: candles[i].high });
    if (isLow) lows.push({ index: i, price: candles[i].low });
  }
  return { highs, lows };
}

export function detectMarketStructure(candles, swings) {
  const { highs, lows } = swings;
  if (highs.length < 2 || lows.length < 2) {
    return { trend: 'RANGE', bos: false, choch: false, mss: false };
  }
  const lastHighs = highs.slice(-2);
  const lastLows = lows.slice(-2);
  const higherHigh = lastHighs[1].price > lastHighs[0].price;
  const higherLow = lastLows[1].price > lastLows[0].price;
  const lowerHigh = lastHighs[1].price < lastHighs[0].price;
  const lowerLow = lastLows[1].price < lastLows[0].price;

  let trend = 'RANGE';
  if (higherHigh && higherLow) trend = 'UP';
  else if (lowerHigh && lowerLow) trend = 'DOWN';

  const lastClose = candles[candles.length - 1].close;
  const bosUp = lastClose > lastHighs[1].price;
  const bosDown = lastClose < lastLows[1].price;
  const bos = bosUp || bosDown;

  // Change of character: trend was DOWN but price breaks above last lower-high swing (early reversal)
  const choch =
    (trend === 'DOWN' && lastClose > lastHighs[1].price) ||
    (trend === 'UP' && lastClose < lastLows[1].price);

  const mss = bos && trend !== 'RANGE';

  return { trend, bos, choch, mss, bosDirection: bosUp ? 'UP' : bosDown ? 'DOWN' : null };
}

export function detectLiquiditySweep(candles, swings) {
  const last = candles[candles.length - 1];
  const prevHighs = swings.highs.slice(-3);
  const prevLows = swings.lows.slice(-3);
  let sweptHigh = false;
  let sweptLow = false;
  for (const h of prevHighs) {
    if (last.high > h.price && last.close < h.price) sweptHigh = true;
  }
  for (const l of prevLows) {
    if (last.low < l.price && last.close > l.price) sweptLow = true;
  }
  return { sweptHigh, sweptLow };
}

export function detectOrderBlocks(candles) {
  // Simplified: last bearish candle before a strong bullish impulse = bullish OB, and vice versa
  const n = candles.length;
  if (n < 5) return { bullishOB: null, bearishOB: null };
  let bullishOB = null;
  let bearishOB = null;
  for (let i = n - 2; i > n - 15 && i > 1; i--) {
    const c = candles[i];
    const next = candles[i + 1];
    const bodyNext = Math.abs(next.close - next.open);
    const avgBody = candles.slice(Math.max(0, i - 10), i).reduce((s, x) => s + Math.abs(x.close - x.open), 0) / 10;
    if (!bullishOB && c.close < c.open && next.close > next.open && bodyNext > avgBody * 1.3) {
      bullishOB = { high: c.high, low: c.low, index: i };
    }
    if (!bearishOB && c.close > c.open && next.close < next.open && bodyNext > avgBody * 1.3) {
      bearishOB = { high: c.high, low: c.low, index: i };
    }
    if (bullishOB && bearishOB) break;
  }
  return { bullishOB, bearishOB };
}

export function detectFVG(candles) {
  // 3-candle fair value gap: gap between candle[i-1].high/low and candle[i+1].low/high
  const n = candles.length;
  const gaps = [];
  for (let i = Math.max(1, n - 20); i < n - 1; i++) {
    const a = candles[i - 1];
    const c = candles[i + 1];
    if (c.low > a.high) gaps.push({ type: 'BULLISH', top: c.low, bottom: a.high, index: i });
    if (c.high < a.low) gaps.push({ type: 'BEARISH', top: a.low, bottom: c.high, index: i });
  }
  return gaps.slice(-3);
}

export function findSupportResistance(candles) {
  const swings = findSwings(candles, 4);
  const resistance = swings.highs.length ? Math.max(...swings.highs.slice(-5).map((h) => h.price)) : null;
  const support = swings.lows.length ? Math.min(...swings.lows.slice(-5).map((l) => l.price)) : null;
  return { support, resistance };
}

// ============================================================
// Per-timeframe analysis
// ============================================================

export function analyzeTimeframe(candles) {
  if (!candles || candles.length < 60) return null;
  const closes = candles.map((c) => c.close);

  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const ema200 = closes.length >= 200 ? ema(closes, 200) : ema(closes, Math.min(100, closes.length - 1));
  const rsiArr = rsi(closes, 14);
  const { macdLine, signalLine, histogram } = macd(closes);
  const atrArr = atr(candles, 14);
  const { adxLine, plusDI, minusDI } = adx(candles, 14);
  const vwapArr = vwap(candles);
  const avgVol = avgVolume(candles, 20);

  const i = candles.length - 1;
  const price = closes[i];
  const swings = findSwings(candles, 3);
  const structure = detectMarketStructure(candles, swings);
  const sweep = detectLiquiditySweep(candles, swings);
  const ob = detectOrderBlocks(candles);
  const fvg = detectFVG(candles);
  const sr = findSupportResistance(candles);

  const lastCandle = candles[i];
  const bullishCandle = lastCandle.close > lastCandle.open;
  const bodySize = Math.abs(lastCandle.close - lastCandle.open);
  const candleRange = lastCandle.high - lastCandle.low || 1e-9;
  const strongBody = bodySize / candleRange > 0.55;

  let longScore = 0;
  let shortScore = 0;
  const reasons = [];

  // Trend (EMA stack)
  if (price > ema20[i] && ema20[i] > ema50[i] && ema50[i] > ema200[i]) {
    longScore += 3;
    reasons.push('EMA20>EMA50>EMA200 bullish stack');
  } else if (price < ema20[i] && ema20[i] < ema50[i] && ema50[i] < ema200[i]) {
    shortScore += 3;
    reasons.push('EMA20<EMA50<EMA200 bearish stack');
  }

  // RSI momentum
  const rsiVal = rsiArr[i];
  if (rsiVal !== null) {
    if (rsiVal > 50 && rsiVal < 75) {
      longScore += 1.5;
      reasons.push(`RSI bullish (${rsiVal.toFixed(1)})`);
    } else if (rsiVal < 50 && rsiVal > 25) {
      shortScore += 1.5;
      reasons.push(`RSI bearish (${rsiVal.toFixed(1)})`);
    }
  }

  // MACD
  if (histogram[i] > 0 && macdLine[i] > signalLine[i]) {
    longScore += 1.5;
    reasons.push('MACD bullish crossover');
  } else if (histogram[i] < 0 && macdLine[i] < signalLine[i]) {
    shortScore += 1.5;
    reasons.push('MACD bearish crossover');
  }

  // ADX trend strength
  const adxVal = adxLine[i];
  if (adxVal !== null && adxVal > 20) {
    if (plusDI[i] > minusDI[i]) {
      longScore += 1.5;
      reasons.push(`ADX trending up (${adxVal.toFixed(1)})`);
    } else {
      shortScore += 1.5;
      reasons.push(`ADX trending down (${adxVal.toFixed(1)})`);
    }
  }

  // Volume confirmation
  if (lastCandle.volume > avgVol * 1.4) {
    if (bullishCandle) {
      longScore += 1.5;
      reasons.push('Volume spike on bullish candle');
    } else {
      shortScore += 1.5;
      reasons.push('Volume spike on bearish candle');
    }
  }

  // VWAP
  if (price > vwapArr[i]) {
    longScore += 1;
    reasons.push('Price above VWAP');
  } else {
    shortScore += 1;
    reasons.push('Price below VWAP');
  }

  // Market structure (BOS / CHOCH / MSS)
  if (structure.mss && structure.bosDirection === 'UP') {
    longScore += 2.5;
    reasons.push('Bullish Break of Structure (MSS)');
  } else if (structure.mss && structure.bosDirection === 'DOWN') {
    shortScore += 2.5;
    reasons.push('Bearish Break of Structure (MSS)');
  }
  if (structure.choch) {
    if (structure.trend === 'DOWN') {
      longScore += 1.5;
      reasons.push('Change of Character (bullish reversal)');
    } else if (structure.trend === 'UP') {
      shortScore += 1.5;
      reasons.push('Change of Character (bearish reversal)');
    }
  }

  // Liquidity sweep
  if (sweep.sweptLow) {
    longScore += 2;
    reasons.push('Liquidity sweep below support (stop hunt)');
  }
  if (sweep.sweptHigh) {
    shortScore += 2;
    reasons.push('Liquidity sweep above resistance (stop hunt)');
  }

  // Order blocks
  if (ob.bullishOB && price >= ob.bullishOB.low && price <= ob.bullishOB.high * 1.01) {
    longScore += 1.5;
    reasons.push('Price reacting to bullish order block');
  }
  if (ob.bearishOB && price <= ob.bearishOB.high && price >= ob.bearishOB.low * 0.99) {
    shortScore += 1.5;
    reasons.push('Price reacting to bearish order block');
  }

  // Fair value gap
  const bullishFvg = fvg.find((g) => g.type === 'BULLISH' && price <= g.top && price >= g.bottom);
  const bearishFvg = fvg.find((g) => g.type === 'BEARISH' && price >= g.bottom && price <= g.top);
  if (bullishFvg) {
    longScore += 1;
    reasons.push('Price inside bullish Fair Value Gap');
  }
  if (bearishFvg) {
    shortScore += 1;
    reasons.push('Price inside bearish Fair Value Gap');
  }

  // Support / resistance proximity
  if (sr.support && Math.abs(price - sr.support) / price < 0.004) {
    longScore += 1;
    reasons.push('Price near key support');
  }
  if (sr.resistance && Math.abs(price - sr.resistance) / price < 0.004) {
    shortScore += 1;
    reasons.push('Price near key resistance');
  }

  // Candle confirmation
  if (strongBody && bullishCandle) {
    longScore += 1;
    reasons.push('Strong bullish candle confirmation');
  } else if (strongBody && !bullishCandle) {
    shortScore += 1;
    reasons.push('Strong bearish candle confirmation');
  }

  const maxPossible = 21;
  return {
    price,
    atr: atrArr[i],
    longScore,
    shortScore,
    maxPossible,
    reasons,
    support: sr.support,
    resistance: sr.resistance,
  };
}

// ============================================================
// Multi-timeframe confluence aggregation
// ============================================================

const TF_WEIGHTS = {
  '1m': 0.7,
  '3m': 0.9,
  '5m': 1.1,
  '15m': 1.3,
  '1h': 1.6,
};

export function analyzeSymbol(symbol, klinesByTf) {
  const perTf = {};
  let weightedLong = 0;
  let weightedShort = 0;
  let totalWeight = 0;
  const allReasons = [];

  for (const tf of TIMEFRAMES) {
    const candles = klinesByTf[tf];
    const result = analyzeTimeframe(candles);
    if (!result) continue;
    perTf[tf] = result;
    const weight = TF_WEIGHTS[tf] || 1;
    weightedLong += (result.longScore / result.maxPossible) * weight;
    weightedShort += (result.shortScore / result.maxPossible) * weight;
    totalWeight += weight;
    if (result.longScore > result.shortScore) {
      allReasons.push(...result.reasons.slice(0, 3).map((r) => `[${tf}] ${r}`));
    }
  }

  if (totalWeight === 0) return null;

  const longConfidence = (weightedLong / totalWeight) * 100;
  const shortConfidence = (weightedShort / totalWeight) * 100;

  const direction = longConfidence >= shortConfidence ? 'LONG' : 'SHORT';
  const confidence = Math.min(CONFIG.MAX_CONFIDENCE, Math.round(Math.max(longConfidence, shortConfidence)));

  const entryTfKey = perTf['5m'] ? '5m' : perTf['15m'] ? '15m' : perTf['1m'] ? '1m' : null;
  const entryTf = entryTfKey ? perTf[entryTfKey] : null;
  if (!entryTf || !entryTf.atr) return null;

  const entry = entryTf.price;
  const atrVal = entryTf.atr;

  // Dynamic risk: stop-loss distance based on ATR (never fixed)
  const slDistance = atrVal * 1.5;
  const sl = direction === 'LONG' ? entry - slDistance : entry + slDistance;

  // Dynamic reward target based on nearest structure level, falling back to ATR multiple
  let tp;
  if (direction === 'LONG') {
    const structuralTarget = entryTf.resistance && entryTf.resistance > entry ? entryTf.resistance : null;
    const atrTarget = entry + slDistance * 2.2;
    tp = structuralTarget && structuralTarget > entry + slDistance * 1.2
      ? structuralTarget
      : atrTarget;
  } else {
    const structuralTarget = entryTf.support && entryTf.support < entry ? entryTf.support : null;
    const atrTarget = entry - slDistance * 2.2;
    tp = structuralTarget && structuralTarget < entry - slDistance * 1.2
      ? structuralTarget
      : atrTarget;
  }

  const risk = Math.abs(entry - sl);
  const reward = Math.abs(tp - entry);
  const rr = risk > 0 ? Number((reward / risk).toFixed(2)) : 0;

  return {
    symbol,
    direction,
    confidence,
    entry,
    sl,
    tp,
    rr,
    atr: atrVal,
    timeframe: entryTfKey,
    reasons: allReasons.slice(0, 8),
    perTf,
  };
}

export function passesFilters(analysis) {
  if (!analysis) return false;
  if (analysis.confidence < CONFIG.MIN_CONFIDENCE) return false;
  if (analysis.rr < CONFIG.MIN_RR) return false;
  return true;
}
