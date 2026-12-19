/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BjBotConfig,
  Candle,
  CRYPTO_ASSETS,
  CryptoSymbol,
  ExchangeId,
  formatCryptoPrice,
  getAssetPairLabel,
  Indicators,
  KeaConfig,
  RsiBbStrategyConfig,
  StrategyPairStats,
  StrategySignalEvent,
  SuperTrendConfig,
  TelegramConfig,
  TimeframeId,
  Trend4hInfo,
} from '../types/crypto';
import { DEFAULT_KEA_CONFIG } from '../math/keaAlpha';
import { DEFAULT_SUPERTREND_CONFIG } from '../math/supertrend';
import { fetchHistoricalCandles } from './exchangeService';
import { computeIndicators } from '../math/indicators';
import {
  build4hTrendTimeline,
  computeConfluenceScore,
  computeLatest4hTrendInfo,
  computeVolumeRatio,
  get4hTrendAtTimestamp,
  isSignalAllowedBy4hTrend,
  Trend4hTimelinePoint,
} from '../math/trendFilter';
import {
  evaluateStrategyStats,
  formatTelegramAllCoinsSummary,
  formatTelegramBothStrategiesReport,
  formatTelegramStrategyStatsReport,
} from '../math/strategyStats';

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

/**
 * Улучшенная стратегия RSI + Полосы Боллинджера (точные точки входа без спама):
 * 1) «Взводит» сетап (armed), когда RSI и цена заходят в зону экстремума (перепроданность/перекупленность);
 * 2) Вместо спама на каждой подряд красной/зелёной свече ждёт точного подтверждения разворота
 *    (разворотная свеча, перелом RSI в нужную сторону или длинная тень отклонения);
 * 3) После срабатывания включает cooldown + ожидание разгрузки RSI/возврата цены, чтобы не дублировать входы на одной волне;
 * 4) Начисляет Confluence Score (1/3..3/3) с учётом тренда 4h EMA 200 и объёма (опционально может строго фильтровать по 4h).
 */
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

    // Сброс блокировки спама, когда RSI остыл/разгрузился или цена дошла до средней линии BB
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

    // Взведение сетапа при входе в перепроданность / перекупленность (только для новой волны)
    if (!buyNeedsReset && status.activeSignal === 'OVERSOLD_BUY') {
      buyArmedBar = i;
      sellArmedBar = null;
    } else if (!sellNeedsReset && status.activeSignal === 'OVERBOUGHT_SELL') {
      sellArmedBar = i;
      buyArmedBar = null;
    }

    // Сброс устаревшего сетапа, если прошло > 5 свечей или RSI уже полностью ушёл в противоположную зону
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

export function formatConfluenceBadge(score?: 1 | 2 | 3): string {
  if (score === 3) return '🔥 3/3';
  if (score === 2) return '⚡ 2/3';
  return '⚪ 1/3';
}

export function formatSignalTelegramMessage(
  signal: StrategySignalEvent,
  _exchange: string,
  _config: RsiBbStrategyConfig,
  _bjConfig?: BjBotConfig
): string {
  const pairLabel = getAssetPairLabel(signal.symbol);
  const basePrice = signal.entryPrice || signal.price;
  const formatLevelPct = (lvl: number): string => {
    if (!basePrice || basePrice <= 0) return '';
    const pct = ((lvl - basePrice) / basePrice) * 100;
    return ` (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
  };
  const formatRR = (): string => {
    if (!basePrice || !signal.targetPrice || !signal.stopPrice) return '';
    const reward = Math.abs(signal.targetPrice - basePrice);
    const risk = Math.abs(basePrice - signal.stopPrice);
    if (risk <= 0 || reward <= 0) return '';
    return `⚖️ R:R:   <code>1 : ${(reward / risk).toFixed(2)}</code>`;
  };

  if (signal.type === 'BREAKEVEN') {
    const isShort =
      signal.entryPrice && signal.targetPrice ? signal.targetPrice < signal.entryPrice : false;
    const dirLabel = isShort ? 'SHORT' : 'LONG';
    const bePrice = signal.entryPrice || signal.price;
    return [
      `🛡 <b>БЕЗУБЫТОК · ${pairLabel} ${dirLabel}</b>`,
      `<i>Пройдено +50% к цели — перенесите SL в ноль</i>`,
      '',
      `🛡 SL → <code>$${formatCryptoPrice(bePrice, signal.symbol)}</code>`,
      `💵 Цена: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
      signal.targetPrice
        ? `🎯 TP:   <code>$${formatCryptoPrice(signal.targetPrice, signal.symbol)}</code>`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const scoreBadge = formatConfluenceBadge(signal.confluenceScore);

  if (signal.strategyName === 'KEA-30m') {
    const isExit = signal.type === 'KEA EXIT';
    const isShort = signal.type === 'KEA SHORT';
    const isShortExit =
      isExit &&
      signal.targetPrice !== undefined &&
      signal.entryPrice !== undefined &&
      signal.targetPrice < signal.entryPrice;
    const realizedPnlPct =
      isExit && signal.entryPrice && signal.entryPrice > 0
        ? isShortExit
          ? ((signal.entryPrice - signal.price) / signal.entryPrice) * 100
          : ((signal.price - signal.entryPrice) / signal.entryPrice) * 100
        : null;

    if (isExit) {
      const exitIcon = realizedPnlPct !== null ? (realizedPnlPct >= 0 ? '✅' : '❌') : '🟡';
      const dirText = isShortExit ? 'SHORT' : 'LONG';
      return [
        `${exitIcon} <b>ЗАКРЫТИЕ ${dirText} · ${pairLabel}</b>`,
        `<i>KEA-30m · ${signal.timeframe}</i>`,
        '',
        signal.entryPrice
          ? `📥 Вход:  <code>$${formatCryptoPrice(signal.entryPrice, signal.symbol)}</code>`
          : '',
        `📤 Выход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
        realizedPnlPct !== null
          ? `💰 Итог:  <b>${realizedPnlPct >= 0 ? '+' : ''}${realizedPnlPct.toFixed(2)}%</b>`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }

    const header = isShort ? `🔴 <b>SHORT · ${pairLabel}</b>` : `🟢 <b>LONG · ${pairLabel}</b>`;
    return [
      header,
      `<i>KEA-30m · ${signal.timeframe} · ${scoreBadge}</i>`,
      '',
      `💵 Вход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
      signal.targetPrice
        ? `🎯 TP:   <code>$${formatCryptoPrice(signal.targetPrice, signal.symbol)}</code>${formatLevelPct(signal.targetPrice)}`
        : '',
      signal.stopPrice
        ? `🛑 SL:   <code>$${formatCryptoPrice(signal.stopPrice, signal.symbol)}</code>${formatLevelPct(signal.stopPrice)}`
        : '',
      formatRR(),
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (signal.strategyName === 'Bj Bot') {
    const isExit = signal.type === 'L EXIT' || signal.type === 'S EXIT';
    const isShort = signal.type === 'SHORT';
    const isShortExit = signal.type === 'S EXIT';
    const realizedPnlPct =
      isExit && signal.entryPrice && signal.entryPrice > 0
        ? isShortExit
          ? ((signal.entryPrice - signal.price) / signal.entryPrice) * 100
          : ((signal.price - signal.entryPrice) / signal.entryPrice) * 100
        : null;

    if (isExit) {
      const exitIcon = realizedPnlPct !== null ? (realizedPnlPct >= 0 ? '✅' : '❌') : '🟡';
      const dirText = isShortExit ? 'SHORT' : 'LONG';
      return [
        `${exitIcon} <b>ЗАКРЫТИЕ ${dirText} · ${pairLabel}</b>`,
        `<i>Bj Bot · ${signal.timeframe}</i>`,
        '',
        signal.entryPrice
          ? `📥 Вход:  <code>$${formatCryptoPrice(signal.entryPrice, signal.symbol)}</code>`
          : '',
        `📤 Выход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
        realizedPnlPct !== null
          ? `💰 Итог:  <b>${realizedPnlPct >= 0 ? '+' : ''}${realizedPnlPct.toFixed(2)}%</b>`
          : '',
      ]
        .filter(Boolean)
        .join('\n');
    }

    const header = isShort ? `🔴 <b>SHORT · ${pairLabel}</b>` : `🟢 <b>LONG · ${pairLabel}</b>`;
    return [
      header,
      `<i>Bj Bot · ${signal.timeframe} · ${scoreBadge}</i>`,
      '',
      `💵 Вход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
      signal.targetPrice
        ? `🎯 TP:   <code>$${formatCryptoPrice(signal.targetPrice, signal.symbol)}</code>${formatLevelPct(signal.targetPrice)}`
        : '',
      signal.stopPrice
        ? `🛑 SL:   <code>$${formatCryptoPrice(signal.stopPrice, signal.symbol)}</code>${formatLevelPct(signal.stopPrice)}`
        : '',
      formatRR(),
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (signal.strategyName === 'SuperTrend') {
    const isShort = signal.type === 'ST SHORT';
    const header = isShort ? `🔴 <b>SHORT · ${pairLabel}</b>` : `🟢 <b>LONG · ${pairLabel}</b>`;
    const stMeta =
      signal.supertrendPeriods && signal.supertrendMultiplier
        ? `ATR(${signal.supertrendPeriods}) ×${signal.supertrendMultiplier.toFixed(1)}`
        : 'ATR SuperTrend';

    return [
      header,
      `<i>SuperTrend (${stMeta}) · ${signal.timeframe} · ${scoreBadge}</i>`,
      '',
      `💵 Вход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
      signal.targetPrice
        ? `🎯 TP:   <code>$${formatCryptoPrice(signal.targetPrice, signal.symbol)}</code>${formatLevelPct(signal.targetPrice)}`
        : '',
      signal.stopPrice
        ? `🛑 SL:   <code>$${formatCryptoPrice(signal.stopPrice, signal.symbol)}</code>${formatLevelPct(signal.stopPrice)}`
        : '',
      formatRR(),
    ]
      .filter(Boolean)
      .join('\n');
  }

  const isLong = signal.type === 'OVERSOLD_BUY';
  const header = isLong ? `🟢 <b>LONG · ${pairLabel}</b>` : `🔴 <b>SHORT · ${pairLabel}</b>`;

  return [
    header,
    `<i>RSI+BB · ${signal.timeframe} · ${scoreBadge}</i>`,
    '',
    `💵 Вход: <code>$${formatCryptoPrice(signal.price, signal.symbol)}</code>`,
    signal.targetPrice
      ? `🎯 TP:   <code>$${formatCryptoPrice(signal.targetPrice, signal.symbol)}</code>${formatLevelPct(signal.targetPrice)}`
      : '',
    signal.stopPrice
      ? `🛑 SL:   <code>$${formatCryptoPrice(signal.stopPrice, signal.symbol)}</code>${formatLevelPct(signal.stopPrice)}`
      : '',
    formatRR(),
  ]
    .filter(Boolean)
    .join('\n');
}

export const TG_STATS_BUTTON_TEXT = '📊 Статистика';
export const TG_TOP_PAIRS_BUTTON_TEXT = '🏆 Топ пар';
export const TG_MARKET_STATUS_BUTTON_TEXT = '📡 Рынок 4h';
export const TG_SETTINGS_BUTTON_TEXT = '⚙️ Фильтр';

export const DEFAULT_TG_REPLY_KEYBOARD = {
  keyboard: [
    [{ text: TG_STATS_BUTTON_TEXT }, { text: TG_TOP_PAIRS_BUTTON_TEXT }],
    [{ text: TG_MARKET_STATUS_BUTTON_TEXT }, { text: TG_SETTINGS_BUTTON_TEXT }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

export function buildStatsCoinsInlineKeyboard() {
  const rows: { text: string; callback_data: string }[][] = [];
  const cryptoAssets = CRYPTO_ASSETS.filter((a) => !a.category || a.category === 'crypto');
  const otherAssets = CRYPTO_ASSETS.filter((a) => a.category && a.category !== 'crypto');

  for (let i = 0; i < cryptoAssets.length; i += 3) {
    rows.push(
      cryptoAssets.slice(i, i + 3).map((a) => ({
        text: a.baseAsset,
        callback_data: `stat_coin:${a.symbol}`,
      }))
    );
  }

  for (let i = 0; i < otherAssets.length; i += 4) {
    rows.push(
      otherAssets.slice(i, i + 4).map((a) => ({
        text: a.baseAsset,
        callback_data: `stat_coin:${a.symbol}`,
      }))
    );
  }

  rows.push([
    { text: '📋 Сводка', callback_data: 'stat_all:summary' },
    { text: '🏆 Топ пар', callback_data: 'tg_top:list' },
  ]);
  return { inline_keyboard: rows };
}

export function buildStatsStrategyInlineKeyboard(symbol: CryptoSymbol) {
  return {
    inline_keyboard: [
      [
        { text: 'RSI+BB', callback_data: `stat_show:${symbol}:rsi_bb` },
        { text: 'Bj Bot', callback_data: `stat_show:${symbol}:bj_bot` },
      ],
      [
        { text: 'KEA-30m', callback_data: `stat_show:${symbol}:kea_alpha` },
        { text: 'SuperTrend', callback_data: `stat_show:${symbol}:supertrend` },
      ],
      [
        {
          text: '⚖️ Сравнить все 4',
          callback_data: `stat_show:${symbol}:both`,
        },
      ],
      [
        {
          text: '‹ Все активы',
          callback_data: 'stat_menu:coins',
        },
      ],
    ],
  };
}

export function buildStatsResultInlineKeyboard(
  symbol: CryptoSymbol,
  activeMode: 'rsi_bb' | 'bj_bot' | 'kea_alpha' | 'supertrend' | 'both'
) {
  const switchBtns: { text: string; callback_data: string }[] = [];

  if (activeMode !== 'rsi_bb') {
    switchBtns.push({
      text: 'RSI+BB',
      callback_data: `stat_show:${symbol}:rsi_bb`,
    });
  }
  if (activeMode !== 'bj_bot') {
    switchBtns.push({
      text: 'Bj Bot',
      callback_data: `stat_show:${symbol}:bj_bot`,
    });
  }
  if (activeMode !== 'kea_alpha') {
    switchBtns.push({
      text: 'KEA-30m',
      callback_data: `stat_show:${symbol}:kea_alpha`,
    });
  }
  if (activeMode !== 'supertrend') {
    switchBtns.push({
      text: 'SuperTrend',
      callback_data: `stat_show:${symbol}:supertrend`,
    });
  }
  if (activeMode !== 'both') {
    switchBtns.push({
      text: 'Все 4',
      callback_data: `stat_show:${symbol}:both`,
    });
  }

  const switchRows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < switchBtns.length; i += 2) {
    switchRows.push(switchBtns.slice(i, i + 2));
  }

  return {
    inline_keyboard: [
      ...switchRows,
      [
        {
          text: '🔄 Обновить',
          callback_data: `stat_show:${symbol}:${activeMode}`,
        },
        {
          text: '‹ Активы',
          callback_data: 'stat_menu:coins',
        },
      ],
    ],
  };
}

export function buildFilterSettingsInlineKeyboard(tgConfig: TelegramConfig) {
  const minScore = tgConfig.minConfluenceScore ?? 1;
  const notifyBe = tgConfig.notifyBreakeven ?? true;
  return {
    inline_keyboard: [
      [
        {
          text: `${minScore === 1 ? '✅ ' : ''}Все 1/3+`,
          callback_data: 'tg_filter:score:1',
        },
        {
          text: `${minScore === 2 ? '✅ ' : ''}От 2/3`,
          callback_data: 'tg_filter:score:2',
        },
        {
          text: `${minScore === 3 ? '✅ ' : ''}Только 3/3`,
          callback_data: 'tg_filter:score:3',
        },
      ],
      [
        {
          text: `🛡 Безубыток: ${notifyBe ? 'ВКЛ' : 'ВЫКЛ'}`,
          callback_data: 'tg_filter:toggle_be',
        },
      ],
      [
        {
          text: '‹ Статистика',
          callback_data: 'stat_menu:coins',
        },
      ],
    ],
  };
}

function formatFilterSettingsMessage(
  tgConfig: TelegramConfig,
  _strategyConfig: RsiBbStrategyConfig,
  _bjConfig: BjBotConfig
): string {
  const minScore = tgConfig.minConfluenceScore ?? 1;
  const scoreDesc =
    minScore === 3
      ? '🔥 Только сильные (3/3)'
      : minScore === 2
      ? '⚡ Средние и сильные (2/3+)'
      : '⚪ Все сигналы (1/3+)';

  return [
    '⚙️ <b>Фильтр сигналов</b>',
    '',
    `🎯 <b>Сила входа:</b> ${scoreDesc}`,
    `🛡 <b>Безубыток (+50%):</b> ${(tgConfig.notifyBreakeven ?? true) ? 'Вкл' : 'Выкл'}`,
    '',
    '<i>Нажмите кнопку ниже для переключения:</i>',
  ].join('\n');
}

export async function sendTelegramAlert(
  config: TelegramConfig,
  htmlText: string,
  replyMarkup?: Record<string, unknown>
): Promise<{ ok: boolean; error?: string }> {
  const token = config.botToken.trim();
  const chatId = config.chatId.trim();

  if (!token || !chatId) {
    return {
      ok: false,
      error: 'Укажите Bot Token и Chat ID в настройках Telegram-бота.',
    };
  }

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: replyMarkup || DEFAULT_TG_REPLY_KEYBOARD,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.ok) {
      return {
        ok: false,
        error: data?.description || `Ошибка Telegram API (${response.status})`,
      };
    }

    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'Ошибка сети при обращении к api.telegram.org',
    };
  }
}

export async function sendTelegramStatsInteractiveMenu(
  config: TelegramConfig
): Promise<{ ok: boolean; error?: string }> {
  await sendTelegramAlert(
    config,
    '🧭 <b>Панель бота обновлена</b> — используйте быстрые кнопки внизу.',
    DEFAULT_TG_REPLY_KEYBOARD
  );

  const menuText = [
    '📊 <b>Статистика · 30m</b>',
    '',
    'Выберите актив:',
  ].join('\n');

  return sendTelegramAlert(config, menuText, buildStatsCoinsInlineKeyboard());
}

async function editOrSendTelegramMessage(
  botToken: string,
  chatId: string | number,
  messageId: number | undefined,
  htmlText: string,
  replyMarkup?: Record<string, unknown>
): Promise<void> {
  const token = botToken.trim();
  if (!token) return;

  if (messageId) {
    try {
      const editRes = await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text: htmlText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: replyMarkup,
        }),
      });
      const editData = await editRes.json();
      if (editRes.ok && editData.ok) return;
      if (
        editData?.description &&
        String(editData.description).includes('message is not modified')
      ) {
        return;
      }
    } catch {
      // fallback to sendMessage
    }
  }

  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: replyMarkup || DEFAULT_TG_REPLY_KEYBOARD,
      }),
    });
  } catch {
    // ignore network error
  }
}

export interface MarketOverview4hRow {
  symbol: CryptoSymbol;
  baseAsset: string;
  price: number;
  trend4h: Trend4hInfo;
  rsi30m: number;
  bbWidth30m: number;
}

export interface TelegramStatsProvider {
  getPairStats30m: (
    symbol: CryptoSymbol
  ) => Promise<{
    rsi_bb: StrategyPairStats;
    bj_bot: StrategyPairStats;
    kea_alpha?: StrategyPairStats;
    supertrend?: StrategyPairStats;
  }>;
  getAllSummary30m: () => Promise<
    {
      rsi: StrategyPairStats;
      bj: StrategyPairStats;
      kea?: StrategyPairStats;
      st?: StrategyPairStats;
    }[]
  >;
  getMarketOverview4h?: () => Promise<MarketOverview4hRow[]>;
  getTelegramConfig?: () => TelegramConfig;
  updateTelegramConfig?: (patch: Partial<TelegramConfig>) => Promise<TelegramConfig>;
}

async function computeFallbackMarketOverview4h(
  exchange: ExchangeId,
  strategyConfig: RsiBbStrategyConfig
): Promise<MarketOverview4hRow[]> {
  return Promise.all(
    CRYPTO_ASSETS.map(async (asset) => {
      const [m4h, m30] = await Promise.all([
        fetchHistoricalCandles(exchange, '4h', 400, asset.symbol),
        fetchHistoricalCandles(exchange, '30m', 60, asset.symbol),
      ]);
      const trend4h = computeLatest4hTrendInfo(asset.symbol, m4h.candles);
      const inds = computeIndicators(m30.candles, {
        rsiPeriod: strategyConfig.rsiPeriod,
        bbPeriod: strategyConfig.bbPeriod,
        bbStdDev: strategyConfig.bbStdDev,
      }).indicators;
      const lastInd = inds[inds.length - 1];
      const lastPrice =
        m30.candles[m30.candles.length - 1]?.close || trend4h.price || asset.seedPrice;
      return {
        symbol: asset.symbol,
        baseAsset: asset.baseAsset,
        price: lastPrice,
        trend4h,
        rsi30m: lastInd?.rsi ?? 50,
        bbWidth30m: lastInd?.bbWidth ?? 3.5,
      };
    })
  );
}

async function buildTopPairsMessageAndKeyboard(
  exchange: ExchangeId,
  strategyConfig: RsiBbStrategyConfig,
  bjConfig: BjBotConfig,
  statsProvider?: TelegramStatsProvider,
  keaConfig: KeaConfig = DEFAULT_KEA_CONFIG,
  supertrendConfig: SuperTrendConfig = DEFAULT_SUPERTREND_CONFIG
): Promise<{ html: string; keyboard: Record<string, unknown> }> {
  const rows = statsProvider
    ? await statsProvider.getAllSummary30m()
    : await Promise.all(
        CRYPTO_ASSETS.map(async (asset) => {
          const [market30m, market4h] = await Promise.all([
            fetchHistoricalCandles(exchange, '30m', 1000, asset.symbol),
            fetchHistoricalCandles(exchange, '4h', 400, asset.symbol),
          ]);
          const trend4hTimeline = build4hTrendTimeline(asset.symbol, market4h.candles);
          return {
            rsi: evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'rsi_bb',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            ),
            bj: evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'bj_bot',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            ),
            kea: evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'kea_alpha',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            ),
            st: evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'supertrend',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            ),
          };
        })
      );

  const flattened: StrategyPairStats[] = [];
  for (const r of rows) {
    if (r.rsi.totalTrades > 0) flattened.push(r.rsi);
    if (r.bj.totalTrades > 0) flattened.push(r.bj);
    if (r.kea && r.kea.totalTrades > 0) flattened.push(r.kea);
    if (r.st && r.st.totalTrades > 0) flattened.push(r.st);
  }

  flattened.sort((a, b) => {
    if (Math.abs(b.winRate - a.winRate) > 0.5) return b.winRate - a.winRate;
    return b.totalPnlPercent - a.totalPnlPercent;
  });

  const top5 = flattened.slice(0, 6);
  const lines =
    top5.length > 0
      ? top5.map((st, idx) => {
          const medal = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `${idx + 1}.`;
          const stratShort =
            st.strategyId === 'rsi_bb'
              ? 'RSI+BB'
              : st.strategyId === 'bj_bot'
              ? 'Bj Bot'
              : st.strategyId === 'supertrend'
              ? 'SuperTrend'
              : 'KEA-30m';
          const pnlSign = st.totalPnlPercent >= 0 ? '+' : '';
          return `${medal} <b>${getAssetPairLabel(st.symbol)} · ${stratShort}</b>\n   WR <b>${st.winRate.toFixed(
            1
          )}%</b> (${st.winningTrades}W/${st.losingTrades}L) · <b>${pnlSign}${st.totalPnlPercent.toFixed(
            2
          )}%</b> · PF ${st.profitFactor.toFixed(2)}`;
        })
      : ['ℹ️ Пока нет завершённых сделок.'];

  const html = [
    '🏆 <b>Топ пар · 30m</b>',
    '',
    ...lines,
  ].join('\n');

  const quickButtons = top5.slice(0, 4).map((st) => ({
    text: `${st.baseAsset} · ${
      st.strategyId === 'rsi_bb'
        ? 'RSI+BB'
        : st.strategyId === 'bj_bot'
        ? 'BjBot'
        : st.strategyId === 'supertrend'
        ? 'SuperT'
        : 'KEA'
    }`,
    callback_data: `stat_show:${st.symbol}:${st.strategyId}`,
  }));

  const inlineRows: { text: string; callback_data: string }[][] = [];
  for (let i = 0; i < quickButtons.length; i += 2) {
    inlineRows.push(quickButtons.slice(i, i + 2));
  }
  inlineRows.push([
    { text: '🔄 Обновить', callback_data: 'tg_top:list' },
    { text: '‹ Активы', callback_data: 'stat_menu:coins' },
  ]);

  return { html, keyboard: { inline_keyboard: inlineRows } };
}

async function buildMarketOverviewMessageAndKeyboard(
  exchange: ExchangeId,
  strategyConfig: RsiBbStrategyConfig,
  bjConfig: BjBotConfig,
  statsProvider?: TelegramStatsProvider
): Promise<{ html: string; keyboard: Record<string, unknown> }> {
  const rows = statsProvider?.getMarketOverview4h
    ? await statsProvider.getMarketOverview4h()
    : await computeFallbackMarketOverview4h(exchange, strategyConfig);

  const minBb = bjConfig.minBbWidth ?? 1.5;

  const lines = rows.map((row) => {
    const tIcon =
      row.trend4h.trend === 'BULLISH' ? '🟢' : row.trend4h.trend === 'BEARISH' ? '🔴' : '⚪';
    const distSign = row.trend4h.distancePercent >= 0 ? '+' : '';
    const flatBadge = row.bbWidth30m < minBb ? ' 💤' : '';
    return `${tIcon} <b>${getAssetPairLabel(row.symbol)}</b> <code>$${formatCryptoPrice(
      row.price,
      row.symbol
    )}</code> · 4h ${distSign}${row.trend4h.distancePercent.toFixed(1)}% · RSI ${row.rsi30m.toFixed(
      0
    )}${flatBadge}`;
  });

  const html = [
    '📡 <b>Рынок 4h + 30m RSI</b>',
    '',
    ...lines,
  ].join('\n');

  return {
    html,
    keyboard: {
      inline_keyboard: [
        [
          { text: '🔄 Обновить', callback_data: 'tg_market:status' },
          { text: '🏆 Топ пар', callback_data: 'tg_top:list' },
        ],
      ],
    },
  };
}

export async function processTelegramBotUpdate(
  update: any,
  botToken: string,
  exchange: ExchangeId,
  strategyConfig: RsiBbStrategyConfig,
  bjConfig: BjBotConfig,
  statsProvider?: TelegramStatsProvider,
  keaConfig: KeaConfig = DEFAULT_KEA_CONFIG,
  supertrendConfig: SuperTrendConfig = DEFAULT_SUPERTREND_CONFIG
): Promise<void> {
  const token = botToken.trim();
  if (!token) return;

  const currentTgConfig: TelegramConfig = statsProvider?.getTelegramConfig
    ? statsProvider.getTelegramConfig()
    : { botToken: token, chatId: '', autoNotify: true, minConfluenceScore: 1, notifyBreakeven: true };

  const allowedChatId = String(currentTgConfig.chatId || '').trim();

  // 1. Обработка нажатий на Inline-кнопки
  if (update.callback_query) {
    const cq = update.callback_query;
    const data = String(cq.data || '');
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;

    if (!chatId) return;
    if (allowedChatId && String(chatId) !== allowedChatId) return;

    fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: cq.id }),
    }).catch(() => {});

    if (data === 'stat_menu:coins') {
      const menuText = [
        '📊 <b>Статистика · 30m</b>',
        '',
        'Выберите актив:',
      ].join('\n');
      await editOrSendTelegramMessage(
        token,
        chatId,
        messageId,
        menuText,
        buildStatsCoinsInlineKeyboard()
      );
      return;
    }

    if (data.startsWith('stat_coin:')) {
      const sym = data.replace('stat_coin:', '') as CryptoSymbol;
      const asset = CRYPTO_ASSETS.find((a) => a.symbol === sym) || CRYPTO_ASSETS[0];
      const text = [
        `📊 <b>${getAssetPairLabel(asset.symbol)}</b> · <i>${asset.name}</i>`,
        '',
        'Выберите стратегию:',
      ].join('\n');
      await editOrSendTelegramMessage(
        token,
        chatId,
        messageId,
        text,
        buildStatsStrategyInlineKeyboard(asset.symbol)
      );
      return;
    }

    if (data.startsWith('stat_show:')) {
      const parts = data.split(':');
      const sym = (parts[1] || 'BTCUSDT') as CryptoSymbol;
      const mode = (parts[2] || 'both') as
        | 'rsi_bb'
        | 'bj_bot'
        | 'kea_alpha'
        | 'supertrend'
        | 'both';
      const asset = CRYPTO_ASSETS.find((a) => a.symbol === sym) || CRYPTO_ASSETS[0];

      let rsiStats: StrategyPairStats;
      let bjStats: StrategyPairStats;
      let keaStats: StrategyPairStats;
      let stStats: StrategyPairStats;

      if (statsProvider) {
        const pair = await statsProvider.getPairStats30m(asset.symbol);
        rsiStats = pair.rsi_bb;
        bjStats = pair.bj_bot;
        if (pair.kea_alpha && pair.supertrend) {
          keaStats = pair.kea_alpha;
          stStats = pair.supertrend;
        } else {
          const [market30m, market4h] = await Promise.all([
            fetchHistoricalCandles(exchange, '30m', 1000, asset.symbol),
            fetchHistoricalCandles(exchange, '4h', 400, asset.symbol),
          ]);
          const trend4hTimeline = build4hTrendTimeline(asset.symbol, market4h.candles);
          keaStats =
            pair.kea_alpha ||
            evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'kea_alpha',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            );
          stStats =
            pair.supertrend ||
            evaluateStrategyStats(
              market30m.candles,
              strategyConfig,
              bjConfig,
              asset.symbol,
              'supertrend',
              '30m',
              trend4hTimeline,
              keaConfig,
              supertrendConfig
            );
        }
      } else {
        const [market30m, market4h] = await Promise.all([
          fetchHistoricalCandles(exchange, '30m', 1000, asset.symbol),
          fetchHistoricalCandles(exchange, '4h', 400, asset.symbol),
        ]);
        const trend4hTimeline = build4hTrendTimeline(asset.symbol, market4h.candles);
        rsiStats = evaluateStrategyStats(
          market30m.candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'rsi_bb',
          '30m',
          trend4hTimeline,
          keaConfig,
          supertrendConfig
        );
        bjStats = evaluateStrategyStats(
          market30m.candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'bj_bot',
          '30m',
          trend4hTimeline,
          keaConfig,
          supertrendConfig
        );
        keaStats = evaluateStrategyStats(
          market30m.candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'kea_alpha',
          '30m',
          trend4hTimeline,
          keaConfig,
          supertrendConfig
        );
        stStats = evaluateStrategyStats(
          market30m.candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'supertrend',
          '30m',
          trend4hTimeline,
          keaConfig,
          supertrendConfig
        );
      }

      const reportHtml =
        mode === 'rsi_bb'
          ? formatTelegramStrategyStatsReport(rsiStats)
          : mode === 'bj_bot'
          ? formatTelegramStrategyStatsReport(bjStats)
          : mode === 'kea_alpha'
          ? formatTelegramStrategyStatsReport(keaStats)
          : mode === 'supertrend'
          ? formatTelegramStrategyStatsReport(stStats)
          : formatTelegramBothStrategiesReport(rsiStats, bjStats, keaStats, stStats);

      await editOrSendTelegramMessage(
        token,
        chatId,
        messageId,
        reportHtml,
        buildStatsResultInlineKeyboard(asset.symbol, mode)
      );
      return;
    }

    if (data === 'stat_all:summary') {
      const rows = statsProvider
        ? await statsProvider.getAllSummary30m()
        : await Promise.all(
            CRYPTO_ASSETS.map(async (asset) => {
              const [market30m, market4h] = await Promise.all([
                fetchHistoricalCandles(exchange, '30m', 1000, asset.symbol),
                fetchHistoricalCandles(exchange, '4h', 400, asset.symbol),
              ]);
              const trend4hTimeline = build4hTrendTimeline(asset.symbol, market4h.candles);
              const rsi = evaluateStrategyStats(
                market30m.candles,
                strategyConfig,
                bjConfig,
                asset.symbol,
                'rsi_bb',
                '30m',
                trend4hTimeline,
                keaConfig,
                supertrendConfig
              );
              const bj = evaluateStrategyStats(
                market30m.candles,
                strategyConfig,
                bjConfig,
                asset.symbol,
                'bj_bot',
                '30m',
                trend4hTimeline,
                keaConfig,
                supertrendConfig
              );
              const kea = evaluateStrategyStats(
                market30m.candles,
                strategyConfig,
                bjConfig,
                asset.symbol,
                'kea_alpha',
                '30m',
                trend4hTimeline,
                keaConfig,
                supertrendConfig
              );
              const st = evaluateStrategyStats(
                market30m.candles,
                strategyConfig,
                bjConfig,
                asset.symbol,
                'supertrend',
                '30m',
                trend4hTimeline,
                keaConfig,
                supertrendConfig
              );
              return { rsi, bj, kea, st };
            })
          );

      const summaryHtml = formatTelegramAllCoinsSummary(rows);
      await editOrSendTelegramMessage(
        token,
        chatId,
        messageId,
        summaryHtml,
        buildStatsCoinsInlineKeyboard()
      );
      return;
    }

    if (data === 'tg_top:list') {
      const { html, keyboard } = await buildTopPairsMessageAndKeyboard(
        exchange,
        strategyConfig,
        bjConfig,
        statsProvider,
        keaConfig,
        supertrendConfig
      );
      await editOrSendTelegramMessage(token, chatId, messageId, html, keyboard);
      return;
    }

    if (data === 'tg_market:status') {
      const { html, keyboard } = await buildMarketOverviewMessageAndKeyboard(
        exchange,
        strategyConfig,
        bjConfig,
        statsProvider
      );
      await editOrSendTelegramMessage(token, chatId, messageId, html, keyboard);
      return;
    }

    if (data.startsWith('tg_filter:')) {
      let updatedCfg = { ...currentTgConfig };
      if (data.startsWith('tg_filter:score:')) {
        const val = Number(data.replace('tg_filter:score:', '')) as 1 | 2 | 3;
        if (val === 1 || val === 2 || val === 3) {
          updatedCfg = statsProvider?.updateTelegramConfig
            ? await statsProvider.updateTelegramConfig({ minConfluenceScore: val })
            : { ...updatedCfg, minConfluenceScore: val };
        }
      } else if (data === 'tg_filter:toggle_be') {
        const nextBe = !(currentTgConfig.notifyBreakeven ?? true);
        updatedCfg = statsProvider?.updateTelegramConfig
          ? await statsProvider.updateTelegramConfig({ notifyBreakeven: nextBe })
          : { ...updatedCfg, notifyBreakeven: nextBe };
      }

      const html = formatFilterSettingsMessage(updatedCfg, strategyConfig, bjConfig);
      await editOrSendTelegramMessage(
        token,
        chatId,
        messageId,
        html,
        buildFilterSettingsInlineKeyboard(updatedCfg)
      );
      return;
    }
  }

  // 2. Обработка текстовых команд и кнопок нижней панели 2×2
  if (update.message && update.message.chat?.id) {
    const chatId = update.message.chat.id;
    if (allowedChatId && String(chatId) !== allowedChatId) return;
    const text = String(update.message.text || '').trim();
    const lower = text.toLowerCase();

    if (text.startsWith('/start') || text.startsWith('/menu') || text.startsWith('/help')) {
      const welcome = [
        '👋 <b>QuantCrypto Bot</b>',
        '',
        'Быстрая панель внизу:',
        '• <b>📊 Статистика</b> — Win Rate и сделки (30m)',
        '• <b>🏆 Топ пар</b> — лидеры по доходности',
        '• <b>📡 Рынок 4h</b> — тренд и RSI',
        '• <b>⚙️ Фильтр</b> — сила сигналов и безубыток',
      ].join('\n');

      await editOrSendTelegramMessage(
        token,
        chatId,
        undefined,
        welcome,
        DEFAULT_TG_REPLY_KEYBOARD
      );
      await editOrSendTelegramMessage(
        token,
        chatId,
        undefined,
        '📊 <b>Статистика · 30m</b>\n\nВыберите актив:',
        buildStatsCoinsInlineKeyboard()
      );
      return;
    }

    if (
      text === TG_TOP_PAIRS_BUTTON_TEXT ||
      text.startsWith('/top') ||
      lower.includes('топ связ') ||
      lower.includes('топ пар')
    ) {
      const { html, keyboard } = await buildTopPairsMessageAndKeyboard(
        exchange,
        strategyConfig,
        bjConfig,
        statsProvider,
        keaConfig,
        supertrendConfig
      );
      await editOrSendTelegramMessage(token, chatId, undefined, html, keyboard);
      return;
    }

    if (
      text === TG_MARKET_STATUS_BUTTON_TEXT ||
      text.startsWith('/status') ||
      lower.includes('статус рынка') ||
      lower.includes('рынок 4h')
    ) {
      const { html, keyboard } = await buildMarketOverviewMessageAndKeyboard(
        exchange,
        strategyConfig,
        bjConfig,
        statsProvider
      );
      await editOrSendTelegramMessage(token, chatId, undefined, html, keyboard);
      return;
    }

    if (
      text === TG_SETTINGS_BUTTON_TEXT ||
      text.startsWith('/filter') ||
      text.startsWith('/settings') ||
      lower.includes('фильтр')
    ) {
      const html = formatFilterSettingsMessage(currentTgConfig, strategyConfig, bjConfig);
      await editOrSendTelegramMessage(
        token,
        chatId,
        undefined,
        html,
        buildFilterSettingsInlineKeyboard(currentTgConfig)
      );
      return;
    }

    if (
      text === TG_STATS_BUTTON_TEXT ||
      text === '📊 Статистика (30м)' ||
      text === '📊 Статистика сделок (30 мин)' ||
      text.startsWith('/stats') ||
      lower.includes('статистик')
    ) {
      const menuText = [
        '📊 <b>Статистика · 30m</b>',
        '',
        'Выберите актив:',
      ].join('\n');

      await editOrSendTelegramMessage(
        token,
        chatId,
        undefined,
        menuText,
        buildStatsCoinsInlineKeyboard()
      );
    }
  }
}
