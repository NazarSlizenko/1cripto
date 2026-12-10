/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Candle,
  CompletedTradeRecord,
  CRYPTO_ASSETS,
  CryptoSymbol,
  Indicators,
  StrategySignalEvent,
  SuperTrendBarPoint,
  SuperTrendConfig,
  SuperTrendSignalType,
  TimeframeId,
  Trend4hInfo,
} from '../types/crypto';
import {
  computeConfluenceScore,
  computeVolumeRatio,
  get4hTrendAtTimestamp,
  isSignalAllowedBy4hTrend,
  Trend4hTimelinePoint,
} from './trendFilter';

export const DEFAULT_SUPERTREND_CONFIG: SuperTrendConfig = {
  enabled: true,
  periods: 10,
  multiplier: 3.0,
  changeAtr: true,
  highlighting: true,
  barColoring: false,
  use4hTrendFilter: false,
};

export interface SuperTrendSimulationResult {
  bars: SuperTrendBarPoint[];
  signals: StrategySignalEvent[];
  trades: CompletedTradeRecord[];
}

/**
 * Точная реализация Pine Script v4 стратегии "SuperTrend STRATEGY" (© KivancOzbilgic):
 * - atr2 = sma(tr, Periods)
 * - atr = changeATR ? atr(Periods) [RMA/Wilder] : atr2
 * - up = hl2 - Multiplier * atr; up := close[1] > up[1] ? max(up, up[1]) : up
 * - dn = hl2 + Multiplier * atr; dn := close[1] < dn[1] ? min(dn, dn[1]) : dn
 * - trend := trend == -1 and close > dn[1] ? 1 : trend == 1 and close < up[1] ? -1 : trend
 * - buySignal = trend == 1 and trend[1] == -1 -> flip/entry LONG
 * - sellSignal = trend == -1 and trend[1] == 1 -> flip/entry SHORT
 */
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

  // Симуляция позиции как в strategy.entry("BUY"/long) и strategy.entry("SELL"/short)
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
      const approxUp = hl2 - multiplier * fallbackAtr;
      const approxDn = hl2 + multiplier * fallbackAtr;
      bars.push({
        up: approxUp,
        dn: approxDn,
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
      // Первая валидная свеча: nz(up[1], up), nz(dn[1], dn), trend = 1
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

    // Проверка фильтра старшего тренда 4h EMA 200 (опционально)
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

    // Обновляем динамический стоп по полосе SuperTrend пока открыта позиция
    if (position === 1) {
      activeStopPrice = up;
    } else if (position === -1) {
      activeStopPrice = dn;
    }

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
