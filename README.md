# QuantCrypto — Стратегии и исходный код

В этом файле собрано описание и **точный исходный код** всех четырёх торговых стратегий, используемых в сервисе, а также общих индикаторов и фильтра старшего тренда `4h EMA 200`.

## Содержание

1. [Параметры стратегий по умолчанию](#1-параметры-стратегий-по-умолчанию)
2. [Общий фильтр тренда 4h EMA 200 и Confluence Score (`src/math/trendFilter.ts`)](#2-общий-фильтр-тренда-4h-ema-200-и-confluence-score)
3. [Базовые индикаторы (`src/math/indicators.ts`)](#3-базовые-индикаторы)
4. [Стратегия 1: RSI + Bollinger Bands (`rsi_bb`)](#4-стратегия-1-rsi--bollinger-bands-rsi_bb)
5. [Стратегия 2: Bj Bot (`bj_bot`)](#5-стратегия-2-bj-bot-bj_bot)
6. [Стратегия 3: Kalman-Entropy Alpha / KEA-30m (`kea_alpha`)](#6-стратегия-3-kalman-entropy-alpha--kea-30m-kea_alpha)
7. [Стратегия 4: SuperTrend (`supertrend`)](#7-стратегия-4-supertrend-supertrend)
8. [Автоторговля Dzengi: частичная фиксация прибыли](#8-автоторговля-dzengi-частичная-фиксация-прибыли)

---

## 1. Параметры стратегий по умолчанию

```ts
// src/App.tsx
const DEFAULT_STRATEGY_CONFIG: RsiBbStrategyConfig = {
  enabled: true,
  rsiPeriod: 14,
  rsiOversold: 30,
  rsiOverbought: 70,
  bbPeriod: 20,
  bbStdDev: 2.0,
  requireStrictTouch: false,
  requireReversalCandle: true,
  use4hTrendFilter: false,
  cooldownBars: 4,
};

const DEFAULT_BJ_CONFIG: BjBotConfig = {
  enabled: true,
  longTrades: true,
  shortTrades: true,
  useLimit: true,
  trailStop: false,
  flip: false,
  rnr: 1.0,
  riskM: 1.0,
  swingLookback: 5,
  atrLen: 14,
  trailStopSize: 1.0,
  trailSource: 'High/Low',
  rrExit: 0.0,
  maType1: 'EMA',
  maLength1: 21,
  maType2: 'EMA',
  maLength2: 50,
  drawEntry: false,
  exitLvl: true,
  use4hTrendFilter: true,
  useFlatFilter: true,
  minBbWidth: 1.5,
};

// src/math/keaAlpha.ts
export const DEFAULT_KEA_CONFIG: KeaConfig = {
  enabled: true,
  erPeriod: 20,
  vwapPeriod: 48,
  erImpulseThreshold: 0.25,
  erRevertThreshold: 0.20,
  zScoreEntry: 2.0,
  atrStopMult: 1.6,
  trailAfterR: 0.65,
  use4hTrendFilter: true,
  enableImpulseMode: true,
  enableRevertMode: true,
};

// src/math/supertrend.ts
export const DEFAULT_SUPERTREND_CONFIG: SuperTrendConfig = {
  enabled: true,
  periods: 10,
  multiplier: 3.0,
  changeAtr: true,
  highlighting: true,
  barColoring: false,
  use4hTrendFilter: false,
};
```

---

## 2. Общий фильтр тренда 4h EMA 200 и Confluence Score

Файл: `src/math/trendFilter.ts`

```ts
import { Candle, CryptoSymbol, Trend4hDirection, Trend4hInfo } from '../types/crypto';
import { calculateEMA } from './indicators';

export interface Trend4hTimelinePoint {
  timestamp: number;
  info: Trend4hInfo;
}

export function build4hTrendTimeline(
  symbol: CryptoSymbol,
  candles4h: Candle[]
): Trend4hTimelinePoint[] {
  if (!candles4h || candles4h.length < 30) {
    return [];
  }

  const closes = candles4h.map((c) => c.close);
  const emaPeriod = candles4h.length >= 200 ? 200 : Math.max(30, Math.floor(candles4h.length * 0.75));
  const emaSeries = calculateEMA(closes, emaPeriod);
  const timeline: Trend4hTimelinePoint[] = [];

  for (let i = 0; i < candles4h.length; i++) {
    const emaVal = emaSeries[i];
    if (isNaN(emaVal) || emaVal <= 0) continue;

    const prevIdx = Math.max(0, i - 3);
    const prevEma = emaSeries[prevIdx];
    const ema200Rising = !isNaN(prevEma) ? emaVal > prevEma : false;
    const price = candles4h[i].close;
    const distancePercent = ((price - emaVal) / emaVal) * 100;
    const trend: Trend4hDirection = price >= emaVal ? 'BULLISH' : 'BEARISH';

    timeline.push({
      timestamp: candles4h[i].timestamp,
      info: {
        symbol,
        trend,
        price,
        ema200: emaVal,
        ema200Rising,
        distancePercent,
        updatedAt: Date.now(),
      },
    });
  }

  return timeline;
}

export function get4hTrendAtTimestamp(
  timeline: Trend4hTimelinePoint[] | undefined,
  timestamp: number,
  fallbackLatest?: Trend4hInfo | null
): Trend4hInfo | null {
  if (!timeline || timeline.length === 0) {
    return fallbackLatest || null;
  }

  let low = 0;
  let high = timeline.length - 1;
  let matchIdx = -1;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (timeline[mid].timestamp <= timestamp) {
      matchIdx = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (matchIdx >= 0) {
    return timeline[matchIdx].info;
  }
  return timeline[0].info;
}

export function isSignalAllowedBy4hTrend(
  direction: 'LONG' | 'SHORT',
  trendInfo?: Trend4hInfo | null
): boolean {
  if (!trendInfo || trendInfo.trend === 'NEUTRAL') {
    return true;
  }
  if (direction === 'LONG') {
    return trendInfo.price >= trendInfo.ema200 || trendInfo.ema200Rising;
  }
  return trendInfo.price <= trendInfo.ema200;
}

export function computeVolumeRatio(
  candles: Candle[],
  index: number,
  lookback: number = 20
): number {
  if (index <= 0 || index >= candles.length) return 1;
  const start = Math.max(0, index - lookback);
  let sum = 0;
  let count = 0;
  for (let i = start; i < index; i++) {
    sum += candles[i].volume;
    count++;
  }
  const avgVol = count > 0 ? sum / count : 0;
  if (avgVol <= 0) return 1;
  return candles[index].volume / avgVol;
}

export function computeConfluenceScore(params: {
  direction: 'LONG' | 'SHORT';
  trend4h?: Trend4hInfo | null;
  volumeRatio: number;
  bbWidth: number;
  minBbWidth?: number;
}): {
  score: 1 | 2 | 3;
  reasons: string[];
  trend4hDirection: Trend4hDirection;
} {
  let score = 1;
  const reasons: string[] = ['Сигнал стратегии (+1)'];

  const trend4hDirection: Trend4hDirection = params.trend4h?.trend ?? 'NEUTRAL';
  const isTrendAligned =
    params.trend4h &&
    params.trend4h.trend !== 'NEUTRAL' &&
    isSignalAllowedBy4hTrend(params.direction, params.trend4h);

  if (isTrendAligned) {
    score += 1;
    reasons.push('По тренду 4h EMA200 (+1)');
  }

  const minBb = params.minBbWidth ?? 1.5;
  if (params.volumeRatio > 1.3 && params.bbWidth >= minBb) {
    score += 1;
    reasons.push(`Всплеск объема ×${params.volumeRatio.toFixed(1)} без флэта (+1)`);
  }

  return {
    score: Math.min(3, Math.max(1, score)) as 1 | 2 | 3,
    reasons,
    trend4hDirection,
  };
}
```

---

## 3. Базовые индикаторы

Основные функции, используемые стратегиями (`src/math/indicators.ts`):

```ts
export function calculateSMA(values: number[], period: number): number[] {
  const result: number[] = new Array(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) {
      sum -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = sum / period;
    }
  }
  return result;
}

export function calculateEMA(values: number[], period: number): number[] {
  const result: number[] = new Array(values.length).fill(NaN);
  const k = 2 / (period + 1);

  let initialSum = 0;
  for (let i = 0; i < period && i < values.length; i++) {
    initialSum += values[i];
  }

  if (values.length < period) return result;

  let currentEma = initialSum / period;
  result[period - 1] = currentEma;

  for (let i = period; i < values.length; i++) {
    currentEma = values[i] * k + currentEma * (1 - k);
    result[i] = currentEma;
  }

  return result;
}

export function calculateRollingStdDev(values: number[], period: number, sma: number[]): number[] {
  const result: number[] = new Array(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    const mean = sma[i];
    if (isNaN(mean)) continue;
    let varianceSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      varianceSum += Math.pow(values[j] - mean, 2);
    }
    result[i] = Math.sqrt(varianceSum / (period - 1));
  }
  return result;
}

export function calculateRSI(closes: number[], period: number = 14): number[] {
  const result: number[] = new Array(closes.length).fill(NaN);
  if (closes.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;

  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  result[period] = 100 - (100 / (1 + rs));

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    if (avgLoss === 0) {
      result[i] = 100;
    } else {
      const currentRs = avgGain / avgLoss;
      result[i] = 100 - (100 / (1 + currentRs));
    }
  }

  return result;
}

export function calculateATR(candles: Candle[], period: number = 14): { atr: number[]; atrPercent: number[] } {
  const atr: number[] = new Array(candles.length).fill(NaN);
  const atrPercent: number[] = new Array(candles.length).fill(NaN);
  if (candles.length < 2) return { atr, atrPercent };

  const tr: number[] = [candles[0].high - candles[0].low];
  for (let i = 1; i < candles.length; i++) {
    const hl = candles[i].high - candles[i].low;
    const hc = Math.abs(candles[i].high - candles[i - 1].close);
    const lc = Math.abs(candles[i].low - candles[i - 1].close);
    tr.push(Math.max(hl, hc, lc));
  }

  if (tr.length < period) return { atr, atrPercent };

  let currentAtr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  atr[period - 1] = currentAtr;
  atrPercent[period - 1] = (currentAtr / candles[period - 1].close) * 100;

  for (let i = period; i < candles.length; i++) {
    currentAtr = (currentAtr * (period - 1) + tr[i]) / period;
    atr[i] = currentAtr;
    atrPercent[i] = (currentAtr / candles[i].close) * 100;
  }

  return { atr, atrPercent };
}
```

---

## 4. Стратегия 1: RSI + Bollinger Bands (`rsi_bb`)

Логика:
1. «Взводит» сетап (`buyArmedBar` / `sellArmedBar`), когда RSI и цена заходят в зону экстремума (перепроданность/перекупленность по полосам Боллинджера).
2. Ждёт подтверждения разворота (разворотная свеча, перелом RSI на `±0.25` или закрытие в верхней/нижней 55% диапазона свечи).
3. После входа включает `cooldown` и ожидание разгрузки RSI или возврата цены к средней линии BB.
4. SL: `max(ATR * 1.5, price * 0.008)`. TP: `max/min(bbMiddle, price ± stopDist * 1.15)`.

### Генерация сигналов (`src/services/telegramService.ts`)

```ts
export interface LiveConfluenceStatus {
  isRsiOversold: boolean;
  isRsiOverbought: boolean;
  isBbOversold: boolean;
  isBbOverbought: boolean;
  activeSignal: 'OVERSOLD_BUY' | 'OVERBOUGHT_SELL' | 'NONE';
}

export function evaluateCandleConfluence(
  candle: Candle,
  ind: Indicators,
  config: RsiBbStrategyConfig
): LiveConfluenceStatus {
  const isRsiOversold = ind.rsi <= config.rsiOversold;
  const isRsiOverbought = ind.rsi >= config.rsiOverbought;

  const isBbOversold = config.requireStrictTouch
    ? candle.close <= ind.bbLower || candle.low <= ind.bbLower
    : ind.bbPercentB <= 0.1;

  const isBbOverbought = config.requireStrictTouch
    ? candle.close >= ind.bbUpper || candle.high >= ind.bbUpper
    : ind.bbPercentB >= 0.9;

  let activeSignal: 'OVERSOLD_BUY' | 'OVERBOUGHT_SELL' | 'NONE' = 'NONE';
  if (config.enabled) {
    if (isRsiOversold && isBbOversold) {
      activeSignal = 'OVERSOLD_BUY';
    } else if (isRsiOverbought && isBbOverbought) {
      activeSignal = 'OVERBOUGHT_SELL';
    }
  }

  return {
    isRsiOversold,
    isRsiOverbought,
    isBbOversold,
    isBbOverbought,
    activeSignal,
  };
}

export function detectRsiBbSignals(
  candles: Candle[],
  indicators: Indicators[],
  config: RsiBbStrategyConfig,
  timeframe: TimeframeId,
  symbol: CryptoSymbol = 'BTCUSDT',
  options?: {
    trend4hTimeline?: Trend4hTimelinePoint[];
    latestTrend4h?: Trend4hInfo | null;
    minBbWidth?: number;
  }
): StrategySignalEvent[] {
  if (!config.enabled || candles.length === 0 || indicators.length !== candles.length) {
    return [];
  }

  const asset = CRYPTO_ASSETS.find((a) => a.symbol === symbol) || CRYPTO_ASSETS[0];
  const signals: StrategySignalEvent[] = [];
  const warmup = Math.max(config.rsiPeriod, config.bbPeriod);

  const requireReversal = config.requireReversalCandle ?? true;
  const use4hTrendFilter = config.use4hTrendFilter ?? false;
  const cooldownBars = Math.max(2, config.cooldownBars ?? 4);
  const minBbWidth = options?.minBbWidth ?? 1.5;

  let buyArmedBar: number | null = null;
  let sellArmedBar: number | null = null;
  let buyCooldownUntil = -1;
  let sellCooldownUntil = -1;
  let buyNeedsReset = false;
  let sellNeedsReset = false;

  for (let i = warmup; i < candles.length; i++) {
    const c = candles[i];
    const ind = indicators[i];
    const prevInd = i > 0 ? indicators[i - 1] : ind;
    const status = evaluateCandleConfluence(c, ind, config);

    if (buyNeedsReset && i >= buyCooldownUntil) {
      if (ind.rsi >= config.rsiOversold + 5 || c.close >= ind.bbMiddle) {
        buyNeedsReset = false;
      }
    }
    if (sellNeedsReset && i >= sellCooldownUntil) {
      if (ind.rsi <= config.rsiOverbought - 5 || c.close <= ind.bbMiddle) {
        sellNeedsReset = false;
      }
    }

    if (!buyNeedsReset && status.activeSignal === 'OVERSOLD_BUY') {
      buyArmedBar = i;
      sellArmedBar = null;
    } else if (!sellNeedsReset && status.activeSignal === 'OVERBOUGHT_SELL') {
      sellArmedBar = i;
      buyArmedBar = null;
    }

    if (buyArmedBar !== null && (i - buyArmedBar > 5 || ind.rsi > 55)) {
      buyArmedBar = null;
    }
    if (sellArmedBar !== null && (i - sellArmedBar > 5 || ind.rsi < 45)) {
      sellArmedBar = null;
    }

    const candleRange = Math.max(1e-9, c.high - c.low);
    const closeStrengthFromLow = (c.close - c.low) / candleRange;
    const closeStrengthFromHigh = (c.high - c.close) / candleRange;

    const buyBounceConfirmed =
      !requireReversal ||
      c.close > c.open ||
      ind.rsi > prevInd.rsi + 0.25 ||
      closeStrengthFromLow >= 0.55;

    const sellBounceConfirmed =
      !requireReversal ||
      c.close < c.open ||
      ind.rsi < prevInd.rsi - 0.25 ||
      closeStrengthFromHigh >= 0.55;

    const trendAtBar = get4hTrendAtTimestamp(
      options?.trend4hTimeline,
      c.timestamp,
      options?.latestTrend4h
    );

    let signalType: 'OVERSOLD_BUY' | 'OVERBOUGHT_SELL' | null = null;

    if (
      buyArmedBar !== null &&
      !buyNeedsReset &&
      i >= buyCooldownUntil &&
      buyBounceConfirmed &&
      (!use4hTrendFilter || isSignalAllowedBy4hTrend('LONG', trendAtBar))
    ) {
      signalType = 'OVERSOLD_BUY';
      buyArmedBar = null;
      buyCooldownUntil = i + cooldownBars;
      buyNeedsReset = true;
      sellNeedsReset = false;
    } else if (
      sellArmedBar !== null &&
      !sellNeedsReset &&
      i >= sellCooldownUntil &&
      sellBounceConfirmed &&
      (!use4hTrendFilter || isSignalAllowedBy4hTrend('SHORT', trendAtBar))
    ) {
      signalType = 'OVERBOUGHT_SELL';
      sellArmedBar = null;
      sellCooldownUntil = i + cooldownBars;
      sellNeedsReset = true;
      buyNeedsReset = false;
    }

    if (signalType) {
      const volumeRatio = computeVolumeRatio(candles, i, 20);
      const isLongDir = signalType === 'OVERSOLD_BUY';
      const atr = ind.atr > 0 ? ind.atr : c.close * 0.01;
      const stopDist = Math.max(atr * 1.5, c.close * 0.008);
      const stopPrice = isLongDir ? c.close - stopDist : c.close + stopDist;
      const targetPrice = isLongDir
        ? Math.max(ind.bbMiddle, c.close + stopDist * 1.15)
        : Math.min(ind.bbMiddle, c.close - stopDist * 1.15);

      const confluence = computeConfluenceScore({
        direction: isLongDir ? 'LONG' : 'SHORT',
        trend4h: trendAtBar,
        volumeRatio,
        bbWidth: ind.bbWidth,
        minBbWidth,
      });

      signals.push({
        id: `${symbol}-${timeframe}-${c.timestamp}-${signalType}`,
        strategyName: 'RSI+BB',
        symbol,
        baseAsset: asset.baseAsset,
        timestamp: c.timestamp,
        candleTimestamp: c.timestamp,
        type: signalType,
        price: c.close,
        entryPrice: c.close,
        stopPrice,
        targetPrice,
        rsiValue: ind.rsi,
        bbUpper: ind.bbUpper,
        bbLower: ind.bbLower,
        percentB: ind.bbPercentB,
        confluenceScore: confluence.score,
        confluenceReasons: confluence.reasons,
        trend4h: confluence.trend4hDirection,
        volumeRatio,
        bbWidth: ind.bbWidth,
        timeframe,
        telegramSent: false,
      });
    }
  }

  return signals;
}
```

### Бэктест сделок (`src/math/strategyStats.ts`)

В бэктесте позиция удерживается до срабатывания `SL`, `TP`, противоположного сигнала RSI+BB или максимум **20 свечей**:

```ts
for (let j = i + 1; j <= Math.min(candles.length - 1, i + 20); j++) {
  const bar = candles[j];
  const barInd = indicators[j];

  if (direction === 'LONG') {
    if (bar.low <= stopPrice) {
      exitIdx = j; exitPrice = stopPrice; exitReason = 'SL'; break;
    }
    if (bar.high >= targetPrice) {
      exitIdx = j; exitPrice = targetPrice; exitReason = 'TP'; break;
    }
    if (barInd.rsi >= overboughtLvl && barInd.bbPercentB >= bbThresholdHigh) {
      exitIdx = j; exitPrice = bar.close; exitReason = 'SIGNAL'; break;
    }
  } else {
    if (bar.high >= stopPrice) {
      exitIdx = j; exitPrice = stopPrice; exitReason = 'SL'; break;
    }
    if (bar.low <= targetPrice) {
      exitIdx = j; exitPrice = targetPrice; exitReason = 'TP'; break;
    }
    if (barInd.rsi <= oversoldLvl && barInd.bbPercentB <= bbThresholdLow) {
      exitIdx = j; exitPrice = bar.close; exitReason = 'SIGNAL'; break;
    }
  }
}
```

---

## 5. Стратегия 2: Bj Bot (`bj_bot`)

Порт Pine Script v5 стратегии **Bj Bot (3Commas Bot)** с поддержкой разных типов MA (`EMA`, `SMA`, `HEMA`, `HMA`, `WMA`, `VWMA`, `VWAP`, `DEMA`, `T3`), фильтром флэта по `bbWidth`, фильтром старшего тренда `4h EMA 200`, трейлинг-стопом и сигналом безубытка на `+50%` пути к TP.

Файл: `src/math/bjBot.ts`

```ts
import {
  BjBotBarPoint,
  BjBotConfig,
  BjBotSignalType,
  BjMaType,
  Candle,
  CRYPTO_ASSETS,
  CryptoSymbol,
  Indicators,
  StrategySignalEvent,
  TimeframeId,
} from '../types/crypto';
import { calculateATR, calculateEMA, calculateSMA } from './indicators';
import {
  computeConfluenceScore,
  computeVolumeRatio,
  get4hTrendAtTimestamp,
  isSignalAllowedBy4hTrend,
  Trend4hTimelinePoint,
} from './trendFilter';
import type { Trend4hInfo } from '../types/crypto';

function calculateWMA(values: number[], period: number): number[] {
  const result: number[] = new Array(values.length).fill(NaN);
  if (period <= 1) return [...values];
  const weightSum = (period * (period + 1)) / 2;

  for (let i = period - 1; i < values.length; i++) {
    let acc = 0;
    for (let j = 0; j < period; j++) {
      const val = values[i - period + 1 + j];
      acc += val * (j + 1);
    }
    result[i] = acc / weightSum;
  }
  return result;
}

function calculateHMA(values: number[], period: number): number[] {
  const halfLen = Math.max(1, Math.floor(period / 2));
  const sqrtLen = Math.max(1, Math.floor(Math.sqrt(period)));
  const wmaHalf = calculateWMA(values, halfLen);
  const wmaFull = calculateWMA(values, period);

  const diffSeries: number[] = new Array(values.length).fill(0);
  for (let i = 0; i < values.length; i++) {
    const h = isNaN(wmaHalf[i]) ? values[i] : wmaHalf[i];
    const f = isNaN(wmaFull[i]) ? values[i] : wmaFull[i];
    diffSeries[i] = 2 * h - f;
  }
  return calculateWMA(diffSeries, sqrtLen);
}

function calculateVWMA(candles: Candle[], period: number): number[] {
  const result: number[] = new Array(candles.length).fill(NaN);
  for (let i = period - 1; i < candles.length; i++) {
    let pvSum = 0;
    let vSum = 0;
    for (let j = i - period + 1; j <= i; j++) {
      pvSum += candles[j].close * candles[j].volume;
      vSum += candles[j].volume;
    }
    result[i] = vSum > 0 ? pvSum / vSum : candles[i].close;
  }
  return result;
}

function calculateVWAP(candles: Candle[], period: number): number[] {
  const result: number[] = new Array(candles.length).fill(NaN);
  const win = Math.max(10, period);
  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - win + 1);
    let pv = 0;
    let v = 0;
    for (let j = start; j <= i; j++) {
      const typical = (candles[j].high + candles[j].low + candles[j].close) / 3;
      pv += typical * candles[j].volume;
      v += candles[j].volume;
    }
    result[i] = v > 0 ? pv / v : candles[i].close;
  }
  return result;
}

function calculateHaOpen(candles: Candle[]): number[] {
  const haOpen: number[] = new Array(candles.length).fill(0);
  let prevHaOpen = NaN;
  let prevHaClose = NaN;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const haClose = (c.open + c.high + c.low + c.close) / 4;
    const currentHaOpen = isNaN(prevHaOpen)
      ? (c.open + c.close) / 2
      : (prevHaOpen + prevHaClose) / 2;
    haOpen[i] = currentHaOpen;
    prevHaOpen = currentHaOpen;
    prevHaClose = haClose;
  }
  return haOpen;
}

function sanitizeSeries(series: number[], fallbackCloses: number[]): number[] {
  return series.map((v, i) => (isNaN(v) ? fallbackCloses[i] : v));
}

export function calculateBjMA(
  candles: Candle[],
  type: BjMaType,
  length: number
): number[] {
  const closes = candles.map((c) => c.close);
  const len = Math.max(1, Math.round(length));

  switch (type) {
    case 'SMA':
      return sanitizeSeries(calculateSMA(closes, len), closes);
    case 'HEMA': {
      const haOpen = calculateHaOpen(candles);
      return sanitizeSeries(calculateEMA(haOpen, len), closes);
    }
    case 'HMA':
      return sanitizeSeries(calculateHMA(closes, len), closes);
    case 'WMA':
      return sanitizeSeries(calculateWMA(closes, len), closes);
    case 'VWMA':
      return sanitizeSeries(calculateVWMA(candles, len), closes);
    case 'VWAP':
      return sanitizeSeries(calculateVWAP(candles, len), closes);
    case 'DEMA': {
      const e1 = sanitizeSeries(calculateEMA(closes, len), closes);
      const e2 = sanitizeSeries(calculateEMA(e1, len), closes);
      return e1.map((v, idx) => 2 * v - e2[idx]);
    }
    case 'T3': {
      const axe1 = sanitizeSeries(calculateEMA(closes, len), closes);
      const axe2 = sanitizeSeries(calculateEMA(axe1, len), closes);
      const axe3 = sanitizeSeries(calculateEMA(axe2, len), closes);
      const axe4 = sanitizeSeries(calculateEMA(axe3, len), closes);
      const axe5 = sanitizeSeries(calculateEMA(axe4, len), closes);
      const axe6 = sanitizeSeries(calculateEMA(axe5, len), closes);
      const ab = 0.7;
      const ac1 = -ab * ab * ab;
      const ac2 = 3 * ab * ab + 3 * ab * ab * ab;
      const ac3 = -6 * ab * ab - 3 * ab - 3 * ab * ab * ab;
      const ac4 = 1 + 3 * ab + ab * ab * ab + 3 * ab * ab;
      return closes.map(
        (_, i) => ac1 * axe6[i] + ac2 * axe5[i] + ac3 * axe4[i] + ac4 * axe3[i]
      );
    }
    case 'EMA':
    default:
      return sanitizeSeries(calculateEMA(closes, len), closes);
  }
}

export function computeBjBotSeries(
  candles: Candle[],
  indicators: Indicators[],
  config: BjBotConfig,
  timeframe: TimeframeId,
  symbol: CryptoSymbol = 'BTCUSDT',
  options?: {
    trend4hTimeline?: Trend4hTimelinePoint[];
    latestTrend4h?: Trend4hInfo | null;
  }
): {
  bars: BjBotBarPoint[];
  signals: StrategySignalEvent[];
} {
  if (candles.length === 0) {
    return { bars: [], signals: [] };
  }

  const asset = CRYPTO_ASSETS.find((a) => a.symbol === symbol) || CRYPTO_ASSETS[0];
  const ma1Series = calculateBjMA(candles, config.maType1, config.maLength1);
  const ma2Series = calculateBjMA(candles, config.maType2, config.maLength2);
  const { atr: atrSeries } = calculateATR(candles, Math.max(2, config.atrLen));

  const bars: BjBotBarPoint[] = [];
  const signals: StrategySignalEvent[] = [];

  let position: 0 | 1 | -1 = 0; // 0 = FLAT, 1 = LONG, -1 = SHORT
  let entryPrice = 0.0;
  let entryTimestamp = 0;
  let lookForExit = false;
  let tradeStopPrice = 0.0;
  let tradeTargetPrice = 0.0;
  let trailingStop = 0.0;
  let tradeExitTriggerPrice = 0.0;
  let breakevenSentForPosition = false;

  const warmup = Math.max(config.maLength1, config.maLength2, config.atrLen, config.swingLookback);
  const minBbWidth = config.minBbWidth ?? 1.5;
  const useFlatFilter = config.useFlatFilter ?? true;
  const use4hTrendFilter = config.use4hTrendFilter ?? true;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const ind = indicators[i];
    const ma1 = ma1Series[i];
    const ma2 = ma2Series[i];
    const prevMa1 = i > 0 ? ma1Series[i - 1] : ma1;
    const prevMa2 = i > 0 ? ma2Series[i - 1] : ma2;
    const atr = isNaN(atrSeries[i]) ? c.close * 0.015 : atrSeries[i];

    let lowestLow = c.low;
    let highestHigh = c.high;
    const lbStart = Math.max(0, i - Math.max(1, config.swingLookback) + 1);
    for (let j = lbStart; j <= i; j++) {
      if (candles[j].low < lowestLow) lowestLow = candles[j].low;
      if (candles[j].high > highestHigh) highestHigh = candles[j].high;
    }

    let barSignal: BjBotSignalType | null = null;
    let exitPriceForSignal: number | null = null;
    let barBreakevenTriggered = false;
    const closedEntryPrice = entryPrice;

    // 1. Проверка выхода по Stop Loss или Take Profit
    if (position === 1) {
      const activeStop = config.trailStop ? trailingStop : tradeStopPrice;
      if (c.low <= activeStop) {
        position = 0;
        lookForExit = false;
        breakevenSentForPosition = false;
        barSignal = 'L EXIT';
        exitPriceForSignal = activeStop;
      } else if (config.useLimit && !isNaN(tradeTargetPrice) && c.high >= tradeTargetPrice) {
        position = 0;
        lookForExit = false;
        breakevenSentForPosition = false;
        barSignal = 'L EXIT';
        exitPriceForSignal = tradeTargetPrice;
      }
    } else if (position === -1) {
      const activeStop = config.trailStop ? trailingStop : tradeStopPrice;
      if (c.high >= activeStop) {
        position = 0;
        lookForExit = false;
        breakevenSentForPosition = false;
        barSignal = 'S EXIT';
        exitPriceForSignal = activeStop;
      } else if (config.useLimit && !isNaN(tradeTargetPrice) && c.low <= tradeTargetPrice) {
        position = 0;
        lookForExit = false;
        breakevenSentForPosition = false;
        barSignal = 'S EXIT';
        exitPriceForSignal = tradeTargetPrice;
      }
    }

    // 1b. Проверка безубытка (+50% пути к TP)
    if (position === 1 && !breakevenSentForPosition && config.useLimit && !isNaN(tradeTargetPrice) && tradeTargetPrice > entryPrice) {
      const halfwayPrice = entryPrice + (tradeTargetPrice - entryPrice) * 0.5;
      if (c.high >= halfwayPrice || c.close >= halfwayPrice) {
        breakevenSentForPosition = true;
        barBreakevenTriggered = true;
      }
    } else if (position === -1 && !breakevenSentForPosition && config.useLimit && !isNaN(tradeTargetPrice) && tradeTargetPrice < entryPrice) {
      const halfwayPrice = entryPrice - (entryPrice - tradeTargetPrice) * 0.5;
      if (c.low <= halfwayPrice || c.close <= halfwayPrice) {
        breakevenSentForPosition = true;
        barBreakevenTriggered = true;
      }
    }

    // 2. Обновление трейлинг-стопа
    if (position === 1 && config.trailStop && lookForExit && i > 0) {
      const trailSrcLong =
        config.trailSource === 'Close'
          ? candles[i - 1].close
          : config.trailSource === 'Open'
          ? candles[i - 1].open
          : lowestLow;
      const trail = trailSrcLong - atr * config.trailStopSize;
      if (trail > trailingStop) trailingStop = trail;
    }

    if (position === -1 && config.trailStop && lookForExit && i > 0) {
      const trailSrcShort =
        config.trailSource === 'Close'
          ? candles[i - 1].close
          : config.trailSource === 'Open'
          ? candles[i - 1].open
          : highestHigh;
      const trail = trailSrcShort + atr * config.trailStopSize;
      if (trail < trailingStop) trailingStop = trail;
    }

    // 3. Кандидаты Stop Loss и Take Profit
    const longStop = lowestLow - atr * config.riskM;
    const shortStop = highestHigh + atr * config.riskM;
    const longRisk = Math.max(c.close * 0.001, c.close - longStop);
    const shortRisk = Math.max(c.close * 0.001, shortStop - c.close);
    const longLimit = c.close + config.rnr * longRisk;
    const shortLimit = c.close - config.rnr * shortRisk;
    const longLimitDist = c.close - longLimit;
    const shortLimitDist = shortLimit - c.close;

    // 4. Фильтр флэта (BB width) и старшего тренда 4h EMA 200
    const bbWidth = ind ? ind.bbWidth : 3.5;
    const isFlatSqueeze = useFlatFilter && bbWidth < minBbWidth;
    const trend4hInfo = get4hTrendAtTimestamp(
      options?.trend4hTimeline,
      c.timestamp,
      options?.latestTrend4h
    );
    const allowLongByTrend = !use4hTrendFilter || isSignalAllowedBy4hTrend('LONG', trend4hInfo);
    const allowShortByTrend = !use4hTrendFilter || isSignalAllowedBy4hTrend('SHORT', trend4hInfo);

    // 5. Пересечение MA1 / MA2 (вход в LONG / SHORT)
    const ma1CrossUp2 = i >= warmup && prevMa1 <= prevMa2 && ma1 > ma2;
    const ma1CrossDn2 = i >= warmup && prevMa1 >= prevMa2 && ma1 < ma2;

    if (
      ma1CrossDn2 &&
      !isFlatSqueeze &&
      allowShortByTrend &&
      (position === 0 || (position === 1 && config.flip)) &&
      config.shortTrades
    ) {
      position = -1;
      entryPrice = c.close;
      entryTimestamp = c.timestamp;
      tradeStopPrice = shortStop;
      tradeTargetPrice = config.useLimit ? shortLimit : NaN;
      tradeExitTriggerPrice = c.close + shortLimitDist * config.rrExit;
      lookForExit = false;
      breakevenSentForPosition = false;
      barBreakevenTriggered = false;
      trailingStop = tradeStopPrice;
      barSignal = 'SHORT';
      exitPriceForSignal = null;
    } else if (
      ma1CrossUp2 &&
      !isFlatSqueeze &&
      allowLongByTrend &&
      (position === 0 || (position === -1 && config.flip)) &&
      config.longTrades
    ) {
      position = 1;
      entryPrice = c.close;
      entryTimestamp = c.timestamp;
      tradeStopPrice = longStop;
      tradeTargetPrice = config.useLimit ? longLimit : NaN;
      tradeExitTriggerPrice = c.close - longLimitDist * config.rrExit;
      lookForExit = false;
      breakevenSentForPosition = false;
      barBreakevenTriggered = false;
      trailingStop = tradeStopPrice;
      barSignal = 'LONG';
      exitPriceForSignal = null;
    }

    if (
      position === 1 &&
      ((config.rrExit !== 0.0 && c.high >= tradeExitTriggerPrice && config.trailStop) ||
        (config.rrExit === 0.0 && config.trailStop))
    ) {
      lookForExit = true;
    }

    if (
      position === -1 &&
      ((config.rrExit !== 0.0 && c.low <= tradeExitTriggerPrice && config.trailStop) ||
        (config.rrExit === 0.0 && config.trailStop))
    ) {
      lookForExit = true;
    }

    const activeStopPrice =
      position !== 0 ? (config.trailStop ? trailingStop : tradeStopPrice) : null;
    const activeTargetPrice =
      position !== 0 && config.useLimit && !isNaN(tradeTargetPrice)
        ? tradeTargetPrice
        : null;
    const activeTriggerExit =
      position !== 0 && config.trailStop && config.exitLvl && !lookForExit
        ? tradeExitTriggerPrice
        : null;

    bars.push({
      ma1,
      ma2,
      ma1Rising: ma1 >= prevMa1,
      ma2Rising: ma2 >= prevMa2,
      entryPrice: position !== 0 && config.drawEntry ? entryPrice : null,
      stopPrice: activeStopPrice,
      targetPrice: activeTargetPrice,
      triggerExitPrice: activeTriggerExit,
      signal: barSignal,
      activePosition: position,
      activeEntryPrice: position !== 0 ? entryPrice : null,
      activeEntryTimestamp: position !== 0 ? entryTimestamp : null,
      breakevenTriggered: barBreakevenTriggered,
    });

    if (config.enabled && barSignal !== null) {
      const volumeRatio = computeVolumeRatio(candles, i, 20);
      const directionForScore: 'LONG' | 'SHORT' =
        barSignal === 'SHORT' || barSignal === 'S EXIT' ? 'SHORT' : 'LONG';
      const confluence = computeConfluenceScore({
        direction: directionForScore,
        trend4h: trend4hInfo,
        volumeRatio,
        bbWidth,
        minBbWidth,
      });

      signals.push({
        id: `${symbol}-${timeframe}-${c.timestamp}-${barSignal}`,
        strategyName: 'Bj Bot',
        symbol,
        baseAsset: asset.baseAsset,
        timestamp: c.timestamp,
        candleTimestamp: c.timestamp,
        type: barSignal,
        price: exitPriceForSignal ?? c.close,
        rsiValue: ind ? ind.rsi : 50,
        bbUpper: ind ? ind.bbUpper : c.close,
        bbLower: ind ? ind.bbLower : c.close,
        percentB: ind ? ind.bbPercentB : 0.5,
        stopPrice: activeStopPrice ?? undefined,
        targetPrice: activeTargetPrice ?? undefined,
        entryPrice: position !== 0 ? entryPrice : closedEntryPrice || undefined,
        confluenceScore: confluence.score,
        confluenceReasons: confluence.reasons,
        trend4h: confluence.trend4hDirection,
        volumeRatio,
        bbWidth,
        timeframe,
        telegramSent: false,
      });
    }
  }

  return { bars, signals };
}
```

---

## 6. Стратегия 3: Kalman-Entropy Alpha / KEA-30m (`kea_alpha`)

Авторская математическая стратегия, объединяющая:
- **Коэффициент фрактальной эффективности Кауфмана (ER)**
- **Адаптивный фильтр Калмана**, модулируемый `ER`
- **Скользящий суточный VWAP (48 свечей на 30m = 24ч) и объёмный Z-Score**
- **Отношение волатильностей Гармана–Класса (6 / 36 свечей)** для детекции сжатия энергии перед импульсом

Три режима входа:
- **A1 (IMPULSE breakout):** пробой линии Калмана сонаправленно с её наклоном после сжатия GK (`recentMinGk <= 0.95`, `gkRatio <= 1.20`), по `4h EMA 200` и 24ч VWAP (`|Z| ∈ [0.15, 1.35]`).
- **A2 (IMPULSE pullback):** откат по 4h-тренду к наклонной линии Калмана со свечой возобновления и подтверждением RSI.
- **B (Z_REVERT):** редкий возврат к 24ч VWAP в спокойном рынке (`ER <= erRevertThreshold`) строго по 4h-тренду (и без макро-перекоса `> 10%`).

Файл: `src/math/keaAlpha.ts`

```ts
function computeEfficiencyRatioSeries(candles: Candle[], period: number): number[] {
  const n = Math.max(5, period);
  const res: number[] = new Array(candles.length).fill(0);
  if (candles.length <= n) return res;

  for (let i = n; i < candles.length; i++) {
    const netChange = Math.abs(candles[i].close - candles[i - n].close);
    let pathSum = 0;
    for (let j = i - n + 1; j <= i; j++) {
      pathSum += Math.abs(candles[j].close - candles[j - 1].close);
    }
    res[i] = pathSum > 1e-12 ? Math.min(1, netChange / pathSum) : 0;
  }
  return res;
}

function computeAdaptiveKalmanSeries(candles: Candle[], erSeries: number[]): number[] {
  const res: number[] = new Array(candles.length).fill(0);
  if (candles.length === 0) return res;

  let xHat = candles[0].close;
  let p = Math.max(1e-8, Math.pow(candles[0].high - candles[0].low, 2));
  res[0] = xHat;

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const er = erSeries[i] ?? 0.2;
    const barDiff = Math.abs(c.close - candles[i - 1].close);
    const barSpan = Math.max(c.high - c.low, barDiff, c.close * 0.001);

    const rNoise = Math.max(1e-10, barSpan * barSpan);
    const qNoise = rNoise * (0.045 + 0.7 * er * er);

    const pPred = p + qNoise;
    const kGain = pPred / (pPred + rNoise);
    xHat = xHat + kGain * (c.close - xHat);
    p = (1 - kGain) * pPred;

    res[i] = xHat;
  }

  return res;
}

function computeRollingVwapAndZ(
  candles: Candle[],
  period: number,
  atrSeries: number[]
): { vwap: number[]; zScore: number[] } {
  const n = Math.max(10, period);
  const vwap: number[] = new Array(candles.length).fill(0);
  const zScore: number[] = new Array(candles.length).fill(0);

  for (let i = 0; i < candles.length; i++) {
    const start = Math.max(0, i - n + 1);
    let pvSum = 0;
    let vSum = 0;

    for (let j = start; j <= i; j++) {
      const bar = candles[j];
      const typical = (bar.high + bar.low + bar.close) / 3;
      const vol = Math.max(1e-6, bar.volume);
      pvSum += typical * vol;
      vSum += vol;
    }

    const meanVwap = vSum > 0 ? pvSum / vSum : candles[i].close;
    vwap[i] = meanVwap;

    let varSum = 0;
    for (let j = start; j <= i; j++) {
      const bar = candles[j];
      const typical = (bar.high + bar.low + bar.close) / 3;
      const vol = Math.max(1e-6, bar.volume);
      varSum += vol * Math.pow(typical - meanVwap, 2);
    }

    const atrFallback =
      !isNaN(atrSeries[i]) && atrSeries[i] > 0
        ? atrSeries[i] * 0.65
        : candles[i].close * 0.002;
    const stdVwap = Math.max(
      atrFallback,
      vSum > 0 ? Math.sqrt(varSum / vSum) : atrFallback
    );

    zScore[i] = (candles[i].close - meanVwap) / stdVwap;
  }

  return { vwap, zScore };
}

function computeGarmanKlassVolRatio(candles: Candle[]): number[] {
  const res: number[] = new Array(candles.length).fill(1.0);
  if (candles.length < 10) return res;

  const gkVar: number[] = new Array(candles.length).fill(0);
  const coeff = 2 * Math.LN2 - 1;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const safeO = Math.max(1e-9, c.open);
    const safeH = Math.max(1e-9, c.high);
    const safeL = Math.max(1e-9, c.low);
    const safeC = Math.max(1e-9, c.close);
    const hl = Math.log(safeH / safeL);
    const co = Math.log(safeC / safeO);
    gkVar[i] = Math.max(1e-12, 0.5 * hl * hl - coeff * co * co);
  }

  for (let i = 12; i < candles.length; i++) {
    const fastStart = Math.max(0, i - 5);
    const slowStart = Math.max(0, i - 35);
    let fastSum = 0;
    for (let j = fastStart; j <= i; j++) fastSum += gkVar[j];
    let slowSum = 0;
    for (let j = slowStart; j <= i; j++) slowSum += gkVar[j];

    const fastMean = fastSum / (i - fastStart + 1);
    const slowMean = slowSum / (i - slowStart + 1);
    res[i] = slowMean > 1e-12 ? Math.sqrt(fastMean / slowMean) : 1.0;
  }

  return res;
}
```

### Условия входа и выхода (`computeKeaAlphaSeries`)

```ts
// 1. Управление открытой позицией (пример для LONG; SHORT — зеркально)
if (c.low <= stopPrice) {
  closedPrice = stopPrice;
  closeReason = beMoved ? 'SIGNAL' : 'SL';
} else if (c.high >= targetPrice) {
  closedPrice = targetPrice;
  closeReason = 'TP';
} else if (activeMode === 'IMPULSE') {
  if (!beMoved && c.high >= entryPrice + initialRisk * config.trailAfterR) {
    beMoved = true;
    stopPrice = Math.max(stopPrice, entryPrice + initialRisk * 0.22);
  }
  if (beMoved) {
    const kalmanTrail = kalman - atr * 0.55;
    if (kalmanTrail > stopPrice) stopPrice = kalmanTrail;
  }
} else {
  // Z_REVERT: фиксация прибыли в +0.25R при 55% пути к цели + лимит удержания 22 свечи (11ч)
  if (!beMoved && c.high >= entryPrice + (targetPrice - entryPrice) * 0.55) {
    beMoved = true;
    stopPrice = Math.max(stopPrice, entryPrice + initialRisk * 0.25);
  }
  if (i - entryBarIndex >= 22) {
    closedPrice = c.close;
    closeReason = 'SIGNAL';
  }
}

// 2. Поиск входа (сжатие GK за последние 6 свечей)
let recentMinGk = gkRatio;
for (let k = Math.max(0, i - 5); k <= i; k++) {
  if (gkRatioSeries[k] < recentMinGk) recentMinGk = gkRatioSeries[k];
}
const hadControlledCompression = recentMinGk <= 0.95 && gkRatio <= 1.2;

// Режим A1: IMPULSE breakout (LONG)
const crossedAboveKalman = prevC.close <= prevKalman && c.close > kalman;
const kalmanPushUp = c.close > kalman && kalman > prevKalman && c.close > prevC.high;
if (
  config.enableImpulseMode &&
  er >= config.erImpulseThreshold &&
  hadControlledCompression &&
  allowLong4h &&
  (crossedAboveKalman || kalmanPushUp) &&
  kalman >= prevKalman &&
  c.close > vwap &&
  z >= 0.15 && z <= 1.35 &&
  closePos >= 0.55 &&
  volumeRatio >= 0.95 && volumeRatio <= 3.8 &&
  rsi < 74
) {
  entryDir = 'LONG';
  entryModeDetected = 'IMPULSE';
}

// Режим A2: IMPULSE pullback к Калману (LONG)
if (
  !entryDir && config.enableImpulseMode &&
  allowLong4h &&
  kalman >= prevKalman &&
  c.low <= kalman + atr * 0.25 &&
  c.close > kalman && c.close > c.open &&
  closePos >= 0.62 &&
  z >= -0.65 && z <= 1.0 &&
  rsi >= 42 && rsi <= 62 && rsi > prevRsi &&
  gkRatio <= 1.12 && volumeRatio >= 0.9
) {
  entryDir = 'LONG';
  entryModeDetected = 'IMPULSE';
}

// Режим B: Z_REVERT возврат к 24ч VWAP (LONG)
const bullReversal =
  c.close > c.open && c.close > prevC.close &&
  closePos >= 0.65 && rsi <= 34 && rsi > prevRsi + 1.2;
if (
  !entryDir && config.enableRevertMode &&
  er <= config.erRevertThreshold && gkRatio <= 1.15 &&
  (!config.use4hTrendFilter || macroDist <= 10) &&
  allowLong4h && revertBuyArmedBar !== null &&
  bullReversal && z <= -1.2 && c.close < vwap
) {
  entryDir = 'LONG';
  entryModeDetected = 'Z_REVERT';
}

// Стоп и цель при входе (LONG; SHORT — зеркально)
const slMult = entryModeDetected === 'Z_REVERT' ? Math.max(config.atrStopMult, 1.7) : config.atrStopMult;
const riskDist = Math.max(c.close * 0.0012, atr * slMult);
stopPrice = entryPrice - riskDist;
targetPrice =
  entryModeDetected === 'Z_REVERT'
    ? Math.max(entryPrice + riskDist * 1.1, Math.min(vwap, entryPrice + riskDist * 1.35))
    : entryPrice + riskDist * 1.45;
```

---

## 7. Стратегия 4: SuperTrend (`supertrend`)

Точная реализация Pine Script v4 стратегии **SuperTrend STRATEGY (© KivancOzbilgic)** с переворотом позиции при смене тренда, опциональным фильтром `4h EMA 200` и динамическим стопом по полосе SuperTrend.

Файл: `src/math/supertrend.ts`

```ts
export function computeSuperTrendSeries(
  candles: Candle[],
  indicators: Indicators[],
  config: SuperTrendConfig = DEFAULT_SUPERTREND_CONFIG,
  timeframe: TimeframeId = '30m',
  symbol: CryptoSymbol = 'BTCUSDT',
  options?: {
    trend4hTimeline?: Trend4hTimelinePoint[];
    latestTrend4h?: Trend4hInfo | null;
    minBbWidth?: number;
  }
): SuperTrendSimulationResult {
  if (candles.length === 0) {
    return { bars: [], signals: [], trades: [] };
  }

  const asset = CRYPTO_ASSETS.find((a) => a.symbol === symbol) || CRYPTO_ASSETS[0];
  const periods = Math.max(2, Math.round(config.periods || 10));
  const multiplier = Math.max(0.5, Number(config.multiplier) || 3.0);
  const useRmaAtr = config.changeAtr ?? true;
  const use4hTrendFilter = config.use4hTrendFilter ?? false;

  // 1. True Range + SMA(TR, Periods) + RMA/Wilder ATR(Periods)
  const trSeries: number[] = new Array(candles.length).fill(0);
  const atrRmaSeries: number[] = new Array(candles.length).fill(NaN);
  const atrSmaSeries: number[] = new Array(candles.length).fill(NaN);

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (i === 0) {
      trSeries[i] = Math.max(0, c.high - c.low);
    } else {
      const prevClose = candles[i - 1].close;
      trSeries[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose)
      );
    }

    if (i >= periods - 1) {
      let trSum = 0;
      for (let j = i - periods + 1; j <= i; j++) {
        trSum += trSeries[j];
      }
      const smaVal = trSum / periods;
      atrSmaSeries[i] = smaVal;

      if (i === periods - 1) {
        atrRmaSeries[i] = smaVal;
      } else {
        const prevRma = atrRmaSeries[i - 1];
        atrRmaSeries[i] = isNaN(prevRma)
          ? smaVal
          : (prevRma * (periods - 1) + trSeries[i]) / periods;
      }
    }
  }

  const bars: SuperTrendBarPoint[] = [];
  const signals: StrategySignalEvent[] = [];
  const trades: CompletedTradeRecord[] = [];

  let prevUp = 0;
  let prevDn = 0;
  let hasInitializedBands = false;
  let trend: 1 | -1 = 1;

  let position: 0 | 1 | -1 = 0;
  let entryPrice = 0;
  let entryTimestamp = 0;
  let activeStopPrice = 0;
  let activeTargetPrice = 0;

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const ind = indicators[i];
    const hl2 = (c.high + c.low) / 2;
    const ohlc4 = (c.open + c.high + c.low + c.close) / 4;
    const rawAtr = useRmaAtr ? atrRmaSeries[i] : atrSmaSeries[i];

    if (isNaN(rawAtr) || rawAtr <= 0) {
      const fallbackAtr = Math.max(c.high - c.low, c.close * 0.005);
      bars.push({
        up: hl2 - multiplier * fallbackAtr,
        dn: hl2 + multiplier * fallbackAtr,
        trend: 1,
        ohlc4,
        signal: null,
        stopPrice: null,
        targetPrice: null,
        activePosition: 0,
        activeEntryPrice: null,
        activeEntryTimestamp: null,
      });
      continue;
    }

    const baseUp = hl2 - multiplier * rawAtr;
    const baseDn = hl2 + multiplier * rawAtr;

    let up: number;
    let dn: number;
    let buySignal = false;
    let sellSignal = false;

    if (!hasInitializedBands) {
      up = baseUp;
      dn = baseDn;
      trend = 1;
      hasInitializedBands = true;
    } else {
      const prevClose = candles[i - 1].close;
      const up1 = prevUp;
      const dn1 = prevDn;
      up = prevClose > up1 ? Math.max(baseUp, up1) : baseUp;
      dn = prevClose < dn1 ? Math.min(baseDn, dn1) : baseDn;

      const prevTrend: 1 | -1 = trend;
      if (prevTrend === -1 && c.close > dn1) {
        trend = 1;
      } else if (prevTrend === 1 && c.close < up1) {
        trend = -1;
      } else {
        trend = prevTrend;
      }

      buySignal = trend === 1 && prevTrend === -1;
      sellSignal = trend === -1 && prevTrend === 1;
    }

    prevUp = up;
    prevDn = dn;

    const isLastBar = i === candles.length - 1;
    const trend4h =
      isLastBar && options?.latestTrend4h
        ? options.latestTrend4h
        : get4hTrendAtTimestamp(options?.trend4hTimeline, c.timestamp);
    const allowLong = !use4hTrendFilter || isSignalAllowedBy4hTrend('LONG', trend4h);
    const allowShort = !use4hTrendFilter || isSignalAllowedBy4hTrend('SHORT', trend4h);

    let barSignal: SuperTrendSignalType | null = null;
    const volRatio = computeVolumeRatio(candles, i);
    const rsiVal = ind?.rsi ?? 50;
    const bbUpper = ind?.bbUpper ?? c.close;
    const bbLower = ind?.bbLower ?? c.close;
    const percentB = ind?.bbPercentB ?? 0.5;
    const bbWidth = ind?.bbWidth ?? 3.5;

    if (buySignal) {
      if (position === -1) {
        const exitPrice = c.close;
        const pnlPercent = ((entryPrice - exitPrice) / entryPrice) * 100;
        trades.push({
          id: `st-${symbol}-${entryTimestamp}`,
          symbol,
          baseAsset: asset.baseAsset,
          strategyId: 'supertrend',
          direction: 'SHORT',
          entryTimestamp,
          exitTimestamp: c.timestamp,
          entryPrice,
          exitPrice,
          stopPrice: activeStopPrice,
          targetPrice: activeTargetPrice,
          pnlPercent,
          isWin: pnlPercent > 0,
          exitReason: 'SIGNAL',
        });
        position = 0;
      }

      if (allowLong) {
        const stopPx = up < c.close ? up : c.close - multiplier * rawAtr * 0.5;
        const risk = Math.max(c.close * 0.002, c.close - stopPx);
        const targetPx = c.close + risk * 2.0;

        position = 1;
        entryPrice = c.close;
        entryTimestamp = c.timestamp;
        activeStopPrice = stopPx;
        activeTargetPrice = targetPx;
        barSignal = 'ST LONG';

        const confluence = computeConfluenceScore({
          direction: 'LONG',
          trend4h,
          volumeRatio: volRatio,
          bbWidth,
          minBbWidth: options?.minBbWidth,
        });

        signals.push({
          id: `${symbol}-${timeframe}-${c.timestamp}-ST_LONG`,
          strategyName: 'SuperTrend',
          symbol,
          baseAsset: asset.baseAsset,
          timestamp: Date.now(),
          candleTimestamp: c.timestamp,
          type: 'ST LONG',
          price: c.close,
          entryPrice: c.close,
          stopPrice: stopPx,
          targetPrice: targetPx,
          rsiValue: rsiVal,
          bbUpper,
          bbLower,
          percentB,
          confluenceScore: confluence.score,
          confluenceReasons: confluence.reasons,
          trend4h: trend4h?.trend,
          volumeRatio: volRatio,
          bbWidth,
          supertrendPeriods: periods,
          supertrendMultiplier: multiplier,
          timeframe,
          telegramSent: false,
        });
      }
    } else if (sellSignal) {
      if (position === 1) {
        const exitPrice = c.close;
        const pnlPercent = ((exitPrice - entryPrice) / entryPrice) * 100;
        trades.push({
          id: `st-${symbol}-${entryTimestamp}`,
          symbol,
          baseAsset: asset.baseAsset,
          strategyId: 'supertrend',
          direction: 'LONG',
          entryTimestamp,
          exitTimestamp: c.timestamp,
          entryPrice,
          exitPrice,
          stopPrice: activeStopPrice,
          targetPrice: activeTargetPrice,
          pnlPercent,
          isWin: pnlPercent > 0,
          exitReason: 'SIGNAL',
        });
        position = 0;
      }

      if (allowShort) {
        const stopPx = dn > c.close ? dn : c.close + multiplier * rawAtr * 0.5;
        const risk = Math.max(c.close * 0.002, stopPx - c.close);
        const targetPx = c.close - risk * 2.0;

        position = -1;
        entryPrice = c.close;
        entryTimestamp = c.timestamp;
        activeStopPrice = stopPx;
        activeTargetPrice = targetPx;
        barSignal = 'ST SHORT';

        const confluence = computeConfluenceScore({
          direction: 'SHORT',
          trend4h,
          volumeRatio: volRatio,
          bbWidth,
          minBbWidth: options?.minBbWidth,
        });

        signals.push({
          id: `${symbol}-${timeframe}-${c.timestamp}-ST_SHORT`,
          strategyName: 'SuperTrend',
          symbol,
          baseAsset: asset.baseAsset,
          timestamp: Date.now(),
          candleTimestamp: c.timestamp,
          type: 'ST SHORT',
          price: c.close,
          entryPrice: c.close,
          stopPrice: stopPx,
          targetPrice: targetPx,
          rsiValue: rsiVal,
          bbUpper,
          bbLower,
          percentB,
          confluenceScore: confluence.score,
          confluenceReasons: confluence.reasons,
          trend4h: trend4h?.trend,
          volumeRatio: volRatio,
          bbWidth,
          supertrendPeriods: periods,
          supertrendMultiplier: multiplier,
          timeframe,
          telegramSent: false,
        });
      }
    }

    if (position === 1) activeStopPrice = up;
    else if (position === -1) activeStopPrice = dn;

    bars.push({
      up,
      dn,
      trend,
      ohlc4,
      signal: barSignal,
      stopPrice: position !== 0 ? (position === 1 ? up : dn) : null,
      targetPrice: position !== 0 ? activeTargetPrice : null,
      activePosition: position,
      activeEntryPrice: position !== 0 ? entryPrice : null,
      activeEntryTimestamp: position !== 0 ? entryTimestamp : null,
    });
  }

  return { bars, signals, trades };
}
```

---

## 8. Автоторговля Dzengi: частичная фиксация прибыли

В автоторговле используется лесенка **25 / 25**:
- **Ступень 1 (+50% пути к TP):** закрыть `25%` позиции и перевести `SL` в безубыток (`0%`).
- **Ступень 2 (+75% пути к TP):** закрыть ещё `25%` исходного объёма (`33%` от остатка) и подтянуть `SL` на `+50% TP`.
- **Остаток (50%):** ведётся до полного `TP` (итоговый результат по ступеням: `+12.5%`, `+56.3%` или `+81.3%` от полного `TP`).

Дополнительно действует фильтр **PF > 1**: автоторговля и Telegram-алерты по сигналам стратегий работают только для пар/стратегий с историческим Profit Factor строго выше `1.0`.
