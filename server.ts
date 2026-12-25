/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import compression from 'compression';
import crypto from 'crypto';
import zlib from 'zlib';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import {
  BjBotConfig,
  CompletedTradeRecord,
  CRYPTO_ASSETS,
  CryptoSymbol,
  DEFAULT_DZENGI_TRADE_CONFIG,
  DzengiAutoTradeConfig,
  DzengiMarketMode,
  DzengiOpenPosition,
  DzengiStrategyPositionRecord,
  DzengiTradeExecutionLog,
  ExchangeId,
  KeaConfig,
  resolveDzengiOrderSymbol,
  RsiBbStrategyConfig,
  StrategyId,
  StrategyPairStats,
  StrategySignalEvent,
  SuperTrendConfig,
  TelegramConfig,
  TimeframeId,
  Trend4hInfo,
} from './src/types/crypto.ts';
import { fetchHistoricalCandles, fetchLatestSpotPrice } from './src/services/exchangeService.ts';
import {
  closeDzengiPositionById,
  closeMatchingDzengiPositions,
  createDzengiCloseLogFromHistoryItem,
  createDzengiCloseLogFromPosition,
  executeDzengiTradeOrder,
  fetchDzengiAccountSummary,
  fetchDzengiClosedHistory,
  fetchDzengiLeverageSettings,
  fetchDzengiOpenPositions,
  fetchDzengiTradeFillSummary,
  getPartialTpPlan,
  getPriceAtTpProgress,
  hasPositionReachedBreakeven50Pct,
  hasPositionReachedTpProgress,
  isDzengiTradingConfigured,
  moveDzengiPositionToBreakeven,
  partialCloseDzengiPosition,
  resolveDzengiCloseSettlement,
  sanitizeDzengiTradeConfig,
} from './src/services/dzengiTradeService.ts';
import { computeIndicators } from './src/math/indicators.ts';
import { computeBjBotSeries } from './src/math/bjBot.ts';
import { computeKeaAlphaSeries, DEFAULT_KEA_CONFIG } from './src/math/keaAlpha.ts';
import { computeSuperTrendSeries, DEFAULT_SUPERTREND_CONFIG } from './src/math/supertrend.ts';
import {
  build4hTrendTimeline,
  computeLatest4hTrendInfo,
  Trend4hTimelinePoint,
} from './src/math/trendFilter.ts';
import {
  evaluateStrategyStats,
  getMonthKeyFromTs,
  mergeDbAndLive30mStats,
} from './src/math/strategyStats.ts';
import {
  detectRsiBbSignals,
  formatSignalTelegramMessage,
  processTelegramBotUpdate,
  sendTelegramAlert,
} from './src/services/telegramService.ts';
import { AuthRequest, requireAuth } from './src/middleware/auth.ts';
import { isDatabaseConfigured } from './src/db/index.ts';
import {
  archiveClosedMonthsInDb,
  cleanupOldSentSignals,
  getAll30mStatsFromDb,
  getLatestBotConfig,
  getRecentSentSignalIds,
  getUserBotConfig,
  loadAllDzengiClosedTradesFromDb,
  makeDzengiClosedTradeKey,
  markSignalSentInDb,
  saveCompletedTrades30m,
  Symbol30mStatsBundle,
  updateLatestDzengiLogsInDb,
  updateLatestDzengiStrategyPositionsInDb,
  updateLatestTelegramConfigInDb,
  upsertDzengiClosedTradesInDb,
  upsertUserBotConfig,
} from './src/db/repository.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SERVER_SCAN_INTERVAL_MS = 15000;
const STATS_SYNC_INTERVAL_MS = 30 * 60 * 1000; // 30 мин (под таймфрейм 30m), пишем в БД только при появлении новых закрытых сделок
const STATS_CACHE_TTL_MS = 120000; // 2 мин кэш живого расчета в памяти сервера
const DB_STATS_SNAPSHOT_TTL_MS = 5 * 60 * 1000; // 5 минут кэш снимка БД (обнуляется мгновенно при новых сделках)
const DB_QUOTA_BACKOFF_MS = 30 * 60 * 1000;
const DB_ERROR_BACKOFF_MS = 2 * 60 * 1000;
const TREND_4H_REFRESH_MS = 45 * 60 * 1000;
const SENT_SIGNALS_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface ServerBotState {
  exchange: ExchangeId;
  timeframe: TimeframeId;
  strategyConfig: RsiBbStrategyConfig;
  bjConfig: BjBotConfig;
  keaConfig: KeaConfig;
  supertrendConfig: SuperTrendConfig;
  dzengiTradeConfig: DzengiAutoTradeConfig;
  telegramConfig: TelegramConfig;
  sentSignalIds: string[];
  lastScanAt: number | null;
}

const defaultState: ServerBotState = {
  exchange: 'binance',
  timeframe: '30m',
  strategyConfig: {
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
  },
  bjConfig: {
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
  },
  keaConfig: { ...DEFAULT_KEA_CONFIG },
  supertrendConfig: { ...DEFAULT_SUPERTREND_CONFIG },
  dzengiTradeConfig: {
    ...DEFAULT_DZENGI_TRADE_CONFIG,
    rules: DEFAULT_DZENGI_TRADE_CONFIG.rules.map((r) => ({ ...r })),
  },
  telegramConfig: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    autoNotify: true,
    minConfluenceScore: 1,
    notifyBreakeven: true,
  },
  sentSignalIds: [],
  lastScanAt: null,
};

let botState: ServerBotState = { ...defaultState };
const sentSet = new Set<string>();
const executedTradeSignalIds = new Set<string>();
const dzengiExecutionLogs: DzengiTradeExecutionLog[] = [];
const dzengiClosedTradesMap = new Map<string, DzengiTradeExecutionLog>();
let dzengiClosedTradesVersion = 1;
let dzengiClosedTradesCache: { version: number; etag: string; gzip: Buffer; count: number } | null =
  null;
let hasDoneInitialDzengiBackfill = false;
const knownDzengiPositions = new Map<string, DzengiOpenPosition>();
const recentlyClosedPositionIds = new Set<string>();
const breakevenMovedPositionIds = new Set<string>();
const profitLockMovedPositionIds = new Set<string>();
const breakevenRetryAfterByPosId = new Map<string, number>();
const partialTpStageByPosId = new Map<string, 0 | 1 | 2>();
const partialTpRetryAfterByPosId = new Map<string, number>();
const BREAKEVEN_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const simulatedPositionsByKey = new Map<
  string,
  {
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    leverage: number;
    marginUsd: number;
    quantity: number;
    dzengiSymbol?: string;
    stopLoss?: number | null;
    takeProfit?: number | null;
    breakevenMoved?: boolean;
    profitLockMoved?: boolean;
    partialTpTaken?: boolean;
    partialTpStage?: 0 | 1 | 2;
  }
>();
let strategyPositionsRegistry: DzengiStrategyPositionRecord[] = [];
let hasSyncedInitialDzengiPositions = false;
let lastDzengiClosedHistorySyncAt = 0;
const DZENGI_CLOSED_HISTORY_SYNC_MS = 60 * 1000;
const persistedTradeIds = new Set<string>();
const existingTradesByBucket = new Map<
  string,
  Array<{ entryTimestamp: number; exitTimestamp: number; direction: string }>
>();
const cachedUserConfigByUid = new Map<string, string>();
let ownerUidLock: string | null = null;
let dbHydrated = false;
let dbBackoffUntil = 0;
let isScanning = false;
let lastStatsSyncAt = 0;
let isSyncingStats = false;
let lastArchivedMonthKey = '';
let lastSentSignalsCleanupAt = Date.now(); // не запускаем лишний DELETE сразу при старте

let cachedDbStats30m: {
  updatedAt: number;
  data: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>;
} | null = null;

interface CachedStats30mEntry {
  updatedAt: number;
  data: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>;
  gzip: Buffer;
  etag: string;
  etagHash: string;
}

let cachedStats30m: CachedStats30mEntry | null = null;
let inFlightStats30mPromise: Promise<CachedStats30mEntry> | null = null;

function canUseDb(): boolean {
  return isDatabaseConfigured() && Date.now() >= dbBackoffUntil;
}

function handleDbError(context: string, err: unknown): void {
  const msg = String((err as any)?.cause?.message || (err as any)?.message || err || '');
  const lower = msg.toLowerCase();
  const isQuotaError =
    lower.includes('allowance') ||
    lower.includes('compute') ||
    lower.includes('quota') ||
    lower.includes('limit') ||
    lower.includes('exceeded');
  const waitMs = isQuotaError ? DB_QUOTA_BACKOFF_MS : DB_ERROR_BACKOFF_MS;
  const wasActive = Date.now() >= dbBackoffUntil;
  dbBackoffUntil = Date.now() + waitMs;
  if (wasActive) {
    console.warn(
      `[DB] ${context}: ${msg || 'Database unavailable'} — пауза обращений к БД на ${Math.round(
        waitMs / 60000
      )} мин (работаем в памяти).`
    );
  }
}

const trend4hCache: Record<
  string,
  {
    updatedAt: number;
    timeline: Trend4hTimelinePoint[];
    latest: Trend4hInfo;
  }
> = {};

async function getCached4hTrend(
  symbol: CryptoSymbol,
  exchange: ExchangeId
): Promise<{ timeline: Trend4hTimelinePoint[]; latest: Trend4hInfo }> {
  const key = `${exchange}:${symbol}`;
  const existing = trend4hCache[key];
  if (existing && Date.now() - existing.updatedAt < TREND_4H_REFRESH_MS) {
    return existing;
  }

  try {
    const market4h = await fetchHistoricalCandles(exchange, '4h', 400, symbol);
    const timeline = build4hTrendTimeline(symbol, market4h.candles);
    const latest =
      timeline.length > 0
        ? timeline[timeline.length - 1].info
        : computeLatest4hTrendInfo(symbol, market4h.candles);

    const entry = {
      updatedAt: Date.now(),
      timeline,
      latest,
    };
    trend4hCache[key] = entry;
    return entry;
  } catch {
    if (existing) return existing;
    return {
      timeline: [],
      latest: computeLatest4hTrendInfo(symbol, []),
    };
  }
}

async function runSentSignalsCleanupIfNeeded(): Promise<void> {
  if (!canUseDb()) return;
  if (Date.now() - lastSentSignalsCleanupAt < SENT_SIGNALS_CLEANUP_INTERVAL_MS) return;
  lastSentSignalsCleanupAt = Date.now();
  try {
    await cleanupOldSentSignals(14);
  } catch (err) {
    handleDbError('cleanupOldSentSignals', err);
  }
}

function normalizeMigratedKeaConfig(raw?: Partial<KeaConfig> | null): KeaConfig {
  if (!raw) return { ...DEFAULT_KEA_CONFIG };
  // Если в БД остались старые дефолтные параметры v1 или v2 (до апгрейда KEA-30m v3), обновляем их на v3
  const isLegacyV1Default =
    raw.erImpulseThreshold === 0.32 &&
    raw.zScoreEntry === 2.1 &&
    raw.atrStopMult === 1.35;
  const isLegacyV2Default =
    raw.erImpulseThreshold === 0.27 &&
    raw.zScoreEntry === 1.9 &&
    raw.atrStopMult === 1.55 &&
    raw.trailAfterR === 1.15;
  if (isLegacyV1Default || isLegacyV2Default) {
    return {
      ...DEFAULT_KEA_CONFIG,
      enabled: raw.enabled ?? true,
      use4hTrendFilter: raw.use4hTrendFilter ?? true,
      enableImpulseMode: raw.enableImpulseMode ?? true,
      enableRevertMode: raw.enableRevertMode ?? true,
    };
  }
  return { ...DEFAULT_KEA_CONFIG, ...raw };
}

function rememberSignalId(signalId: string): void {
  if (!sentSet.has(signalId)) {
    sentSet.add(signalId);
    if (sentSet.size > 500) {
      const oldest = sentSet.values().next().value;
      if (oldest) sentSet.delete(oldest);
    }
    botState.sentSignalIds.push(signalId);
    if (botState.sentSignalIds.length > 300) {
      botState.sentSignalIds = botState.sentSignalIds.slice(-300);
    }
  }
}

function rememberExecutedTradeSignalId(key: string): void {
  if (!executedTradeSignalIds.has(key)) {
    executedTradeSignalIds.add(key);
    if (executedTradeSignalIds.size > 500) {
      const oldest = executedTradeSignalIds.values().next().value;
      if (oldest) executedTradeSignalIds.delete(oldest);
    }
  }
}

function forgetSignalId(signalId: string): void {
  sentSet.delete(signalId);
  botState.sentSignalIds = botState.sentSignalIds.filter((id) => id !== signalId);
}

async function hydrateStateFromDbOnce(): Promise<void> {
  if (dbHydrated || !canUseDb()) return;
  try {
    const [latestCfg, recentSent] = await Promise.all([
      getLatestBotConfig(),
      getRecentSentSignalIds(300),
    ]);
    if (latestCfg) {
      botState = {
        ...botState,
        exchange: 'binance',
        timeframe: latestCfg.timeframe,
        strategyConfig: { ...botState.strategyConfig, ...latestCfg.strategyConfig },
        bjConfig: { ...botState.bjConfig, ...latestCfg.bjConfig },
        keaConfig: normalizeMigratedKeaConfig(latestCfg.keaConfig),
        supertrendConfig: { ...DEFAULT_SUPERTREND_CONFIG, ...latestCfg.supertrendConfig },
        dzengiTradeConfig: sanitizeDzengiTradeConfig(
          latestCfg.dzengiTradeConfig,
          botState.dzengiTradeConfig
        ),
        telegramConfig: {
          ...botState.telegramConfig,
          ...latestCfg.telegramConfig,
          botToken:
            latestCfg.telegramConfig?.botToken ||
            process.env.TELEGRAM_BOT_TOKEN ||
            '',
          chatId:
            latestCfg.telegramConfig?.chatId || process.env.TELEGRAM_CHAT_ID || '',
        },
      };
      if (Array.isArray(latestCfg.dzengiLogs) && dzengiExecutionLogs.length === 0) {
        dzengiExecutionLogs.push(...latestCfg.dzengiLogs.slice(0, 100));
      }
      if (
        Array.isArray(latestCfg.dzengiStrategyPositions) &&
        strategyPositionsRegistry.length === 0
      ) {
        strategyPositionsRegistry = [...latestCfg.dzengiStrategyPositions];
        for (const rec of strategyPositionsRegistry) {
          if (!rec.positionId) continue;
          if (rec.partialTpStage === 1 || rec.partialTpStage === 2) {
            partialTpStageByPosId.set(rec.positionId, rec.partialTpStage);
          } else if (rec.partialTpTaken) {
            // Совместимость со старыми записями (1 шаг) — считаем уже полностью закрытыми по частичному TP
            partialTpStageByPosId.set(rec.positionId, 2);
          }
          if (rec.partialTpLockedSl) {
            profitLockMovedPositionIds.add(rec.positionId);
          }
        }
      }
    }
    for (const id of recentSent) {
      rememberSignalId(id);
    }

    // Загружаем полную историю закрытых сделок Dzengi из отдельной таблицы dzengi_closed_trades
    const dbClosedTrades = await loadAllDzengiClosedTradesFromDb();
    for (const tr of dbClosedTrades) {
      recordClosedDzengiTrade(tr, false);
    }

    // Однократный перенос существующих CLOSE/PARTIAL_TP из старого журнала __dzengiLogs в dzengi_closed_trades
    const migratedFromLogs: DzengiTradeExecutionLog[] = [];
    for (const log of dzengiExecutionLogs) {
      if (isValidClosedTradeForAnalytics(log)) {
        const key = makeDzengiClosedTradeKey(log);
        const existed = dzengiClosedTradesMap.has(key);
        const merged = mergeClosedDzengiTrade(dzengiClosedTradesMap.get(key), log);
        if (!existed || merged !== dzengiClosedTradesMap.get(key)) {
          dzengiClosedTradesMap.set(key, merged);
          migratedFromLogs.push(merged);
        }
      }
    }
    if (migratedFromLogs.length > 0) {
      bumpDzengiClosedTradesCache();
      if (canUseDb()) {
        upsertDzengiClosedTradesInDb(migratedFromLogs).catch((err) =>
          handleDbError('upsertDzengiClosedTradesInDb', err)
        );
      }
    }

    dbHydrated = true;
  } catch (err) {
    handleDbError('hydrateStateFromDbOnce', err);
  }
}

function addExistingTradeToIndex(t: CompletedTradeRecord): void {
  persistedTradeIds.add(t.id);
  const bucketKey = `${t.symbol}:${t.strategyId}`;
  const list = existingTradesByBucket.get(bucketKey) || [];
  list.push({
    entryTimestamp: t.entryTimestamp,
    exitTimestamp: t.exitTimestamp,
    direction: t.direction,
  });
  existingTradesByBucket.set(bucketKey, list);
}

function seedPersistedTradeIds(
  dbData: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>
): void {
  existingTradesByBucket.clear();
  for (const bundle of Object.values(dbData)) {
    if (!bundle) continue;
    for (const t of bundle.rsi_bb.trades) addExistingTradeToIndex(t);
    for (const t of bundle.bj_bot.trades) addExistingTradeToIndex(t);
    for (const t of bundle.kea_alpha.trades) addExistingTradeToIndex(t);
    if (bundle.supertrend) {
      for (const t of bundle.supertrend.trades) addExistingTradeToIndex(t);
    }
  }
}

async function getCachedDbAll30mStats(): Promise<
  Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>
> {
  if (
    cachedDbStats30m &&
    Date.now() - cachedDbStats30m.updatedAt < DB_STATS_SNAPSHOT_TTL_MS
  ) {
    return cachedDbStats30m.data;
  }
  if (!canUseDb()) {
    return cachedDbStats30m?.data || {};
  }
  try {
    const currentMonthKey = getMonthKeyFromTs(Date.now());
    if (lastArchivedMonthKey !== currentMonthKey) {
      const wasEmpty = lastArchivedMonthKey === '';
      await archiveClosedMonthsInDb({ forcePrevMonth: !wasEmpty });
      lastArchivedMonthKey = currentMonthKey;
    }
    const dbData = await getAll30mStatsFromDb();
    seedPersistedTradeIds(dbData);
    cachedDbStats30m = { updatedAt: Date.now(), data: dbData };
    return dbData;
  } catch (err) {
    handleDbError('getAll30mStatsFromDb', err);
    return cachedDbStats30m?.data || {};
  }
}

/**
 * Собирает завершенные 30-минутные сделки по всем 8 монетам и записывает ТОЛЬКО новые сделки в PostgreSQL
 * (вызывается раз в 30 минут; если новых сделок нет — базу Neon вообще не будим).
 */
async function sync30mTradesToPostgres(): Promise<void> {
  if (isSyncingStats || !canUseDb()) return;
  isSyncingStats = true;
  try {
    // На первом прогоне подгружаем уже известные ID сделок из кэша БД, чтобы не слать повторный INSERT впустую
    if (persistedTradeIds.size === 0 && !cachedDbStats30m) {
      await getCachedDbAll30mStats();
    }

    const { exchange, strategyConfig, bjConfig, keaConfig, supertrendConfig } = botState;
    const closedTradesToPersist: CompletedTradeRecord[] = [];

    for (const asset of CRYPTO_ASSETS) {
      try {
        const [market30m, trend4h] = await Promise.all([
          fetchHistoricalCandles(exchange, '30m', 1000, asset.symbol),
          getCached4hTrend(asset.symbol, exchange),
        ]);
        if (market30m.actualSource === 'CALIBRATED_STREAM') continue;
        const candles = market30m.candles;
        if (!candles || candles.length < 30) continue;

        const latestOpenCandleTs = candles[candles.length - 1].timestamp;
        const backfillCutoffTs = Date.now() - 36 * 60 * 60 * 1000;

        const rsiStats = evaluateStrategyStats(
          candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'rsi_bb',
          '30m',
          trend4h.timeline,
          keaConfig,
          supertrendConfig
        );
        const bjStats = evaluateStrategyStats(
          candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'bj_bot',
          '30m',
          trend4h.timeline,
          keaConfig,
          supertrendConfig
        );
        const keaStats = evaluateStrategyStats(
          candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'kea_alpha',
          '30m',
          trend4h.timeline,
          keaConfig,
          supertrendConfig
        );
        const stStats = evaluateStrategyStats(
          candles,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'supertrend',
          '30m',
          trend4h.timeline,
          keaConfig,
          supertrendConfig
        );

        for (const t of [
          ...rsiStats.trades,
          ...bjStats.trades,
          ...keaStats.trades,
          ...stStats.trades,
        ]) {
          if (persistedTradeIds.has(t.id)) continue;
          if (t.exitTimestamp >= latestOpenCandleTs && t.exitReason === 'SIGNAL') continue;

          const bucketKey = `${t.symbol}:${t.strategyId}`;
          const existingBucket = existingTradesByBucket.get(bucketKey) || [];
          // Если у пары уже есть история в БД, не дописываем задним числом старые (>36ч) сделки с края окна
          if (existingBucket.length > 0 && t.exitTimestamp < backfillCutoffTs) {
            continue;
          }
          // Исключаем сдвинутые по свече дубли той же сделки
          const overlapsExisting = existingBucket.some(
            (ex) =>
              ex.direction === t.direction &&
              ((t.entryTimestamp < ex.exitTimestamp && t.exitTimestamp > ex.entryTimestamp) ||
                Math.abs(t.exitTimestamp - ex.exitTimestamp) <= 30 * 60 * 1000)
          );
          if (overlapsExisting) {
            persistedTradeIds.add(t.id);
            continue;
          }

          closedTradesToPersist.push(t);
          addExistingTradeToIndex(t);
        }
      } catch {
        // continue to next coin
      }
    }

    if (closedTradesToPersist.length > 0 && canUseDb()) {
      await saveCompletedTrades30m(closedTradesToPersist);
      cachedDbStats30m = null;
      cachedStats30m = null;
    }

    if (canUseDb()) {
      const currentMonthKey = getMonthKeyFromTs(Date.now());
      const touchedClosedMonths = Array.from(
        new Set(
          closedTradesToPersist
            .map((t) => getMonthKeyFromTs(t.exitTimestamp))
            .filter((k) => k < currentMonthKey)
        )
      );
      if (lastArchivedMonthKey !== currentMonthKey || touchedClosedMonths.length > 0) {
        const archivedCount = await archiveClosedMonthsInDb({
          targetMonthKeys: touchedClosedMonths.length > 0 ? touchedClosedMonths : undefined,
          forcePrevMonth: lastArchivedMonthKey !== '' && lastArchivedMonthKey !== currentMonthKey,
        });
        lastArchivedMonthKey = currentMonthKey;
        if (archivedCount > 0) {
          cachedDbStats30m = null;
          cachedStats30m = null;
        }
      }
    }
    lastStatsSyncAt = Date.now();
  } catch (err) {
    handleDbError('sync30mTradesToPostgres', err);
  } finally {
    isSyncingStats = false;
  }
}

async function computeReconciledPairStats30m(
  symbol: CryptoSymbol,
  dbEntry?: Symbol30mStatsBundle
): Promise<Symbol30mStatsBundle> {
  const [market30m, trend4h] = await Promise.all([
    fetchHistoricalCandles(botState.exchange, '30m', 1000, symbol),
    getCached4hTrend(symbol, botState.exchange),
  ]);
  const candles = market30m.candles;
  const liveWindowStartTs = candles.length > 0 ? candles[0].timestamp : 0;

  const liveRsi = evaluateStrategyStats(
    candles,
    botState.strategyConfig,
    botState.bjConfig,
    symbol,
    'rsi_bb',
    '30m',
    trend4h.timeline,
    botState.keaConfig,
    botState.supertrendConfig
  );
  const liveBj = evaluateStrategyStats(
    candles,
    botState.strategyConfig,
    botState.bjConfig,
    symbol,
    'bj_bot',
    '30m',
    trend4h.timeline,
    botState.keaConfig,
    botState.supertrendConfig
  );
  const liveKea = evaluateStrategyStats(
    candles,
    botState.strategyConfig,
    botState.bjConfig,
    symbol,
    'kea_alpha',
    '30m',
    trend4h.timeline,
    botState.keaConfig,
    botState.supertrendConfig
  );
  const liveSt = evaluateStrategyStats(
    candles,
    botState.strategyConfig,
    botState.bjConfig,
    symbol,
    'supertrend',
    '30m',
    trend4h.timeline,
    botState.keaConfig,
    botState.supertrendConfig
  );

  return {
    rsi_bb: mergeDbAndLive30mStats(dbEntry?.rsi_bb, liveRsi, liveWindowStartTs),
    bj_bot: mergeDbAndLive30mStats(dbEntry?.bj_bot, liveBj, liveWindowStartTs),
    kea_alpha: mergeDbAndLive30mStats(dbEntry?.kea_alpha, liveKea, liveWindowStartTs),
    supertrend: mergeDbAndLive30mStats(dbEntry?.supertrend, liveSt, liveWindowStartTs),
  };
}

async function getCachedAll30mStatsPayload(): Promise<CachedStats30mEntry> {
  if (cachedStats30m && Date.now() - cachedStats30m.updatedAt < STATS_CACHE_TTL_MS) {
    return cachedStats30m;
  }
  if (inFlightStats30mPromise) {
    return inFlightStats30mPromise;
  }

  inFlightStats30mPromise = (async () => {
    const dbData = await getCachedDbAll30mStats();
    const data: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>> = {};

    // Обрабатываем монеты небольшими пачками по 3 штуки вместо 23 параллельно — снижает пиковое потребление RAM
    const BATCH_SIZE = 3;
    for (let i = 0; i < CRYPTO_ASSETS.length; i += BATCH_SIZE) {
      const batch = CRYPTO_ASSETS.slice(i, i + BATCH_SIZE);
      const entries = await Promise.all(
        batch.map(async (asset) => {
          const reconciled = await computeReconciledPairStats30m(
            asset.symbol,
            dbData[asset.symbol]
          );
          return [asset.symbol, reconciled] as const;
        })
      );
      for (const [sym, bundle] of entries) {
        data[sym] = bundle;
      }
    }

    const json = JSON.stringify({ stats: data });
    const etagHash = crypto.createHash('sha1').update(json).digest('hex');
    const etag = `W/"${etagHash}"`;
    const gzip = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });

    cachedStats30m = { updatedAt: Date.now(), data, gzip, etag, etagHash };
    return cachedStats30m;
  })().finally(() => {
    inFlightStats30mPromise = null;
  });

  return inFlightStats30mPromise;
}

async function getCachedAll30mStats(): Promise<
  Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>
> {
  const payload = await getCachedAll30mStatsPayload();
  return payload.data;
}

function getPairStrategyPfFromStats(
  statsMap: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>,
  symbol: CryptoSymbol,
  strategyId: StrategyId
): number | null {
  const st = statsMap[symbol]?.[strategyId];
  if (!st || st.totalTrades <= 0 || !Number.isFinite(st.profitFactor)) {
    return null;
  }
  return st.profitFactor;
}

function isValidClosedTradeForAnalytics(log: DzengiTradeExecutionLog): boolean {
  if (log.action !== 'CLOSE' && log.action !== 'PARTIAL_TP') return false;
  if (log.status !== 'EXECUTED' && log.status !== 'SIMULATED') return false;
  if (!log.timestamp || log.timestamp <= 0) return false;
  const hasUsd = typeof log.pnlUsd === 'number' && Number.isFinite(log.pnlUsd);
  const hasPct = typeof log.pnlPercent === 'number' && Number.isFinite(log.pnlPercent);
  const hasPrices =
    typeof log.entryPrice === 'number' &&
    log.entryPrice > 0 &&
    typeof log.exitPrice === 'number' &&
    log.exitPrice > 0;
  return hasUsd || hasPct || hasPrices;
}

function mergeClosedDzengiTrade(
  prev: DzengiTradeExecutionLog | undefined,
  next: DzengiTradeExecutionLog
): DzengiTradeExecutionLog {
  const key = makeDzengiClosedTradeKey(next);
  if (!prev) {
    return { ...next, id: key };
  }
  const prevIsExt = prev.signalType === 'Вручную / Биржа';
  const nextIsExt = next.signalType === 'Вручную / Биржа';
  const keepPrevStrategy = !prevIsExt && nextIsExt;

  const entryPrice =
    typeof next.entryPrice === 'number' && next.entryPrice > 0
      ? next.entryPrice
      : prev.entryPrice;
  const exitPrice =
    typeof next.exitPrice === 'number' && next.exitPrice > 0
      ? next.exitPrice
      : prev.exitPrice;
  const pnlUsd =
    typeof next.pnlUsd === 'number' && Number.isFinite(next.pnlUsd)
      ? next.pnlUsd
      : prev.pnlUsd;
  const pnlPercent =
    typeof next.pnlPercent === 'number' && Number.isFinite(next.pnlPercent)
      ? next.pnlPercent
      : prev.pnlPercent;
  const grossPnlUsd =
    typeof next.grossPnlUsd === 'number' && Number.isFinite(next.grossPnlUsd)
      ? next.grossPnlUsd
      : prev.grossPnlUsd;
  const feeUsd =
    typeof next.feeUsd === 'number' && Number.isFinite(next.feeUsd) && next.feeUsd > 0
      ? next.feeUsd
      : prev.feeUsd;
  const exchangeSynced = Boolean(prev.exchangeSynced || next.exchangeSynced);
  const nextTs =
    next.id.startsWith('dz-hist-') && next.timestamp > 0
      ? next.timestamp
      : prev.timestamp > 0
      ? prev.timestamp
      : next.timestamp;
  const strategyId = keepPrevStrategy ? prev.strategyId : next.strategyId || prev.strategyId;
  const signalType = keepPrevStrategy ? prev.signalType : next.signalType || prev.signalType;
  const marginUsd = next.marginUsd > 0 ? next.marginUsd : prev.marginUsd;
  const quantity = next.quantity > 0 ? next.quantity : prev.quantity;
  const leverage = Math.max(prev.leverage || 1, next.leverage || 1);

  const changed =
    prev.timestamp !== nextTs ||
    prev.strategyId !== strategyId ||
    prev.signalType !== signalType ||
    prev.entryPrice !== entryPrice ||
    prev.exitPrice !== exitPrice ||
    prev.pnlUsd !== pnlUsd ||
    prev.pnlPercent !== pnlPercent ||
    prev.grossPnlUsd !== grossPnlUsd ||
    prev.feeUsd !== feeUsd ||
    prev.exchangeSynced !== exchangeSynced ||
    prev.marginUsd !== marginUsd ||
    prev.quantity !== quantity ||
    prev.leverage !== leverage;

  if (!changed) return prev;

  return {
    ...prev,
    ...next,
    id: key,
    timestamp: nextTs,
    strategyId,
    signalType,
    entryPrice,
    exitPrice,
    price: exitPrice ?? next.price ?? prev.price,
    pnlUsd,
    pnlPercent,
    grossPnlUsd,
    feeUsd,
    exchangeSynced,
    marginUsd,
    quantity,
    leverage,
  };
}

function bumpDzengiClosedTradesCache(): void {
  dzengiClosedTradesVersion += 1;
  dzengiClosedTradesCache = null;
}

function recordClosedDzengiTrade(log: DzengiTradeExecutionLog, persist = true): boolean {
  if (!isValidClosedTradeForAnalytics(log)) return false;
  const key = makeDzengiClosedTradeKey(log);
  const prev = dzengiClosedTradesMap.get(key);
  const merged = mergeClosedDzengiTrade(prev, log);
  if (prev && merged === prev) return false;
  dzengiClosedTradesMap.set(key, merged);
  bumpDzengiClosedTradesCache();
  if (persist && canUseDb()) {
    upsertDzengiClosedTradesInDb([merged]).catch((err) =>
      handleDbError('upsertDzengiClosedTradesInDb', err)
    );
  }
  return true;
}

function getDzengiClosedTradesCache(): {
  version: number;
  etag: string;
  gzip: Buffer;
  count: number;
} {
  if (dzengiClosedTradesCache && dzengiClosedTradesCache.version === dzengiClosedTradesVersion) {
    return dzengiClosedTradesCache;
  }
  const list = Array.from(dzengiClosedTradesMap.values()).sort(
    (a, b) => a.timestamp - b.timestamp
  );
  const payloadJson = JSON.stringify({
    version: dzengiClosedTradesVersion,
    totalCount: list.length,
    trades: list,
  });
  const gzip = zlib.gzipSync(Buffer.from(payloadJson, 'utf8'));
  const etag = `W/"dz-closed-v${dzengiClosedTradesVersion}-${list.length}-${gzip.length}"`;
  dzengiClosedTradesCache = {
    version: dzengiClosedTradesVersion,
    etag,
    gzip,
    count: list.length,
  };
  return dzengiClosedTradesCache;
}

function appendDzengiLog(log: DzengiTradeExecutionLog): void {
  dzengiExecutionLogs.unshift(log);
  if (dzengiExecutionLogs.length > 150) {
    dzengiExecutionLogs.length = 150;
  }
  if (canUseDb()) {
    updateLatestDzengiLogsInDb(dzengiExecutionLogs.slice(0, 100)).catch((err) =>
      handleDbError('updateLatestDzengiLogsInDb', err)
    );
  }
  recordClosedDzengiTrade(log, true);
}

function markClosedPositionId(positionId: string): void {
  if (!positionId) return;
  recentlyClosedPositionIds.add(positionId);
  breakevenMovedPositionIds.delete(positionId);
  profitLockMovedPositionIds.delete(positionId);
  breakevenRetryAfterByPosId.delete(positionId);
  partialTpStageByPosId.delete(positionId);
  partialTpRetryAfterByPosId.delete(positionId);
  if (recentlyClosedPositionIds.size > 200) {
    const first = recentlyClosedPositionIds.values().next().value;
    if (first) recentlyClosedPositionIds.delete(first);
  }
}

function persistStrategyPositionsRegistry(): void {
  if (canUseDb()) {
    updateLatestDzengiStrategyPositionsInDb(strategyPositionsRegistry.slice(0, 100)).catch((err) =>
      handleDbError('updateLatestDzengiStrategyPositionsInDb', err)
    );
  }
}

function getActiveStrategyPositionsForOrder(dryRun: boolean): DzengiStrategyPositionRecord[] {
  if (!dryRun) {
    return strategyPositionsRegistry;
  }
  const simRecords: DzengiStrategyPositionRecord[] = [];
  for (const [key, sim] of simulatedPositionsByKey.entries()) {
    const [sym, strat] = key.split(':');
    if (!sym || !strat) continue;
    simRecords.push({
      positionId: `sim:${key}`,
      symbol: sym as CryptoSymbol,
      dzengiSymbol: sim.dzengiSymbol || sym,
      strategyId: strat as StrategyId,
      side: sim.side,
      marketMode: 'LEVERAGE',
      openedAt: Date.now(),
    });
  }
  return simRecords;
}

function registerOpenedPositionFromLog(
  log: DzengiTradeExecutionLog,
  strategyId: StrategyId,
  symbol: CryptoSymbol
): void {
  if (log.status !== 'EXECUTED') return;
  let changed = false;

  if (log.marketMode === 'LEVERAGE' && log.positionId) {
    strategyPositionsRegistry = strategyPositionsRegistry.filter(
      (r) => r.positionId !== log.positionId
    );
    strategyPositionsRegistry.unshift({
      positionId: log.positionId,
      symbol,
      dzengiSymbol: log.dzengiSymbol,
      strategyId,
      side: log.side === 'SELL' ? 'SHORT' : 'LONG',
      marketMode: 'LEVERAGE',
      openedAt: log.timestamp,
    });
    if (strategyPositionsRegistry.length > 100) {
      strategyPositionsRegistry.length = 100;
    }
    changed = true;
  } else if (log.marketMode === 'SPOT') {
    const spotId = `spot:${symbol}:${strategyId}`;
    if (log.side === 'BUY') {
      strategyPositionsRegistry = strategyPositionsRegistry.filter((r) => r.positionId !== spotId);
      strategyPositionsRegistry.unshift({
        positionId: spotId,
        symbol,
        dzengiSymbol: log.dzengiSymbol,
        strategyId,
        side: 'LONG',
        marketMode: 'SPOT',
        openedAt: log.timestamp,
      });
      changed = true;
    } else if (log.side === 'SELL') {
      const prevLen = strategyPositionsRegistry.length;
      strategyPositionsRegistry = strategyPositionsRegistry.filter((r) => r.positionId !== spotId);
      if (strategyPositionsRegistry.length !== prevLen) changed = true;
    }
  }

  if (changed) {
    persistStrategyPositionsRegistry();
  }
}

function unregisterClosedPositionId(positionId: string): void {
  if (!positionId) return;
  const prevLen = strategyPositionsRegistry.length;
  strategyPositionsRegistry = strategyPositionsRegistry.filter((r) => r.positionId !== positionId);
  if (strategyPositionsRegistry.length !== prevLen) {
    persistStrategyPositionsRegistry();
  }
}

function reconcileStrategyPositionsWithLive(livePositions: DzengiOpenPosition[]): void {
  const liveIds = new Set(livePositions.map((p) => p.positionId).filter(Boolean));
  let changed = false;

  // Удаляем закрытые leverage-позиции из реестра
  const pruned = strategyPositionsRegistry.filter(
    (r) => r.marketMode === 'SPOT' || liveIds.has(r.positionId)
  );
  if (pruned.length !== strategyPositionsRegistry.length) {
    strategyPositionsRegistry = pruned;
    changed = true;
  }

  // Восстанавливаем strategyId для живых позиций по логам, если реестр ещё пуст/неполный
  const mappedIds = new Set(strategyPositionsRegistry.map((r) => r.positionId));
  for (const pos of livePositions) {
    if (!pos.positionId) continue;
    const existing = strategyPositionsRegistry.find((r) => r.positionId === pos.positionId);
    if (existing) {
      pos.strategyId = existing.strategyId;
      continue;
    }
    const matchingOpenLog = dzengiExecutionLogs.find(
      (l) =>
        l.action === 'OPEN' &&
        l.status === 'EXECUTED' &&
        (l.positionId === pos.positionId ||
          ((l.dzengiSymbol === pos.symbol || l.symbol === pos.appSymbol) &&
            (l.side === 'SELL' ? 'SHORT' : 'LONG') === pos.side &&
            (!l.positionId || !mappedIds.has(l.positionId))))
    );
    if (matchingOpenLog) {
      const appSym = pos.appSymbol || matchingOpenLog.symbol;
      strategyPositionsRegistry.unshift({
        positionId: pos.positionId,
        symbol: appSym,
        dzengiSymbol: pos.symbol,
        strategyId: matchingOpenLog.strategyId,
        side: pos.side,
        marketMode: 'LEVERAGE',
        openedAt: matchingOpenLog.timestamp || pos.openTimestamp || Date.now(),
      });
      mappedIds.add(pos.positionId);
      pos.strategyId = matchingOpenLog.strategyId;
      changed = true;
    }
  }

  if (changed) {
    persistStrategyPositionsRegistry();
  }
}

async function syncKnownDzengiPositions(
  currentPositions: DzengiOpenPosition[]
): Promise<void> {
  reconcileStrategyPositionsWithLive(currentPositions);

  if (!hasSyncedInitialDzengiPositions) {
    for (const p of currentPositions) {
      if (p.positionId) knownDzengiPositions.set(p.positionId, p);
    }
    hasSyncedInitialDzengiPositions = true;
    return;
  }

  const currentMap = new Map<string, DzengiOpenPosition>();
  for (const p of currentPositions) {
    if (p.positionId) currentMap.set(p.positionId, p);
  }

  const disappeared: DzengiOpenPosition[] = [];
  for (const [pid, prevPos] of knownDzengiPositions.entries()) {
    if (!currentMap.has(pid) && !recentlyClosedPositionIds.has(pid)) {
      disappeared.push(prevPos);
    }
  }

  if (disappeared.length > 0) {
    const history = await fetchDzengiClosedHistory(25).catch(() => []);
    for (const prevPos of disappeared) {
      const tracked = strategyPositionsRegistry.find((r) => r.positionId === prevPos.positionId);
      markClosedPositionId(prevPos.positionId);
      unregisterClosedPositionId(prevPos.positionId);
      const histItem = history.find((h) => h.positionId === prevPos.positionId);
      let closePrice = histItem?.closePrice;
      let fillSummary: Awaited<ReturnType<typeof fetchDzengiTradeFillSummary>> = null;
      if (!closePrice || closePrice <= 0 || !histItem?.feeUsd) {
        fillSummary = await fetchDzengiTradeFillSummary(prevPos.symbol, {
          orderId: histItem?.closeOrderId,
          afterTimestamp: Date.now() - 120000,
        }).catch(() => null);
      }
      if ((!closePrice || closePrice <= 0) && fillSummary?.avgPrice && fillSummary.avgPrice > 0) {
        closePrice = fillSummary.avgPrice;
      }
      if (!closePrice || closePrice <= 0) {
        const spot = prevPos.appSymbol
          ? await fetchLatestSpotPrice(prevPos.appSymbol).catch(() => null)
          : null;
        closePrice = spot || prevPos.currentPrice || prevPos.openPrice;
      }
      const feeUsd =
        histItem?.feeUsd ??
        (fillSummary?.commissionUsd && fillSummary.commissionUsd > 0
          ? fillSummary.commissionUsd
          : undefined);
      const exchangeSynced = Boolean(
        (histItem && (histItem.closePrice || typeof histItem.profit === 'number')) ||
          (fillSummary?.avgPrice && fillSummary.avgPrice > 0)
      );
      const closeLog = createDzengiCloseLogFromPosition({
        position: prevPos,
        closePrice,
        realizedProfit: histItem?.profit,
        grossProfit: histItem?.grossProfit,
        feeUsd,
        exchangeSynced,
        strategyId: tracked?.strategyId || prevPos.strategyId || 'bj_bot',
        signalType: 'SL / TP / Биржа',
        status: 'EXECUTED',
      });
      appendDzengiLog(closeLog);
      scheduleDzengiHistoryRefresh();
    }
  }

  knownDzengiPositions.clear();
  for (const [pid, pos] of currentMap.entries()) {
    knownDzengiPositions.set(pid, pos);
  }
}

let dzengiHistoryRefreshTimer: NodeJS.Timeout | null = null;
function scheduleDzengiHistoryRefresh(delayMs = 4000): void {
  if (!isDzengiTradingConfigured().configured) return;
  if (dzengiHistoryRefreshTimer) return;
  dzengiHistoryRefreshTimer = setTimeout(() => {
    dzengiHistoryRefreshTimer = null;
    syncDzengiClosedHistoryIntoLogs(true).catch(() => undefined);
  }, delayMs);
}

async function syncDzengiClosedHistoryIntoLogs(
  force = false,
  limitOverride?: number
): Promise<number> {
  if (!isDzengiTradingConfigured().configured) return 0;
  if (!force && Date.now() - lastDzengiClosedHistorySyncAt < DZENGI_CLOSED_HISTORY_SYNC_MS) {
    return 0;
  }
  lastDzengiClosedHistorySyncAt = Date.now();

  const hasLiveClosedInDb = Array.from(dzengiClosedTradesMap.values()).some(
    (t) => t.status === 'EXECUTED' && t.action === 'CLOSE'
  );
  const fetchLimit =
    limitOverride ?? (!hasDoneInitialDzengiBackfill || !hasLiveClosedInDb ? 500 : 100);
  hasDoneInitialDzengiBackfill = true;

  const history = await fetchDzengiClosedHistory(fetchLimit).catch(() => []);
  if (history.length === 0) return 0;

  let changed = 0;
  const closedUpserts: DzengiTradeExecutionLog[] = [];
  let addedClosedCount = 0;

  // Автоматическая очистка битых dz-hist-* записей от старой версии (одинаковое время sync и/или пустые цены+PnL)
  const histBySecCount = new Map<number, number>();
  for (const log of dzengiExecutionLogs) {
    if (log.id.startsWith('dz-hist-') && log.timestamp > 0) {
      const sec = Math.floor(log.timestamp / 5000);
      histBySecCount.set(sec, (histBySecCount.get(sec) || 0) + 1);
    }
  }
  const freshHistIds = new Set(history.map((h) => h.positionId));
  for (let i = dzengiExecutionLogs.length - 1; i >= 0; i--) {
    const log = dzengiExecutionLogs[i];
    if (!log.id.startsWith('dz-hist-')) continue;
    const isGhostEmpty =
      !log.entryPrice && !log.exitPrice && typeof log.pnlUsd !== 'number';
    const sec = Math.floor((log.timestamp || 0) / 5000);
    const isClusteredBogus =
      !freshHistIds.has(log.positionId || log.orderId || '') &&
      (histBySecCount.get(sec) || 0) >= 3;
    const hasZeroTs = !log.timestamp || log.timestamp <= 0;
    if (isGhostEmpty || isClusteredBogus || hasZeroTs) {
      dzengiExecutionLogs.splice(i, 1);
      changed += 1;
    }
  }

  // Карты для восстановления реальной стратегии и цены входа по positionId (включая постоянную таблицу БД)
  const botLogByPosId = new Map<string, DzengiTradeExecutionLog>();
  const existingCloseByPosId = new Map<string, number>();
  for (let i = 0; i < dzengiExecutionLogs.length; i++) {
    const log = dzengiExecutionLogs[i];
    const pid = String(log.positionId || log.orderId || '').trim();
    if (!pid) continue;
    if (
      (log.action === 'OPEN' || log.action === 'PARTIAL_TP' || log.action === 'BREAKEVEN') &&
      log.status === 'EXECUTED'
    ) {
      const existing = botLogByPosId.get(pid);
      if (!existing || (log.action === 'OPEN' && existing.action !== 'OPEN')) {
        botLogByPosId.set(pid, log);
      }
    }
    if (log.action === 'CLOSE' && log.status === 'EXECUTED' && !existingCloseByPosId.has(pid)) {
      existingCloseByPosId.set(pid, i);
    }
  }

  for (const item of history) {
    if (!item.positionId) continue;
    const tracked = strategyPositionsRegistry.find((r) => r.positionId === item.positionId);
    const botLog = botLogByPosId.get(item.positionId);
    const savedClose = dzengiClosedTradesMap.get(`close:${item.positionId}`);
    const savedWasBot = savedClose && savedClose.signalType !== 'Вручную / Биржа';
    const resolvedStrategyId =
      tracked?.strategyId ?? botLog?.strategyId ?? (savedWasBot ? savedClose.strategyId : undefined);
    const isExternal = !tracked && !botLog && !savedWasBot;
    const fallbackEntryPrice =
      botLog?.entryPrice ??
      (botLog?.action === 'OPEN' ? botLog.price : undefined) ??
      savedClose?.entryPrice;
    const fallbackMarginUsd =
      botLog?.marginUsd && botLog.marginUsd > 0
        ? botLog.marginUsd
        : savedClose?.marginUsd && savedClose.marginUsd > 0
        ? savedClose.marginUsd
        : undefined;

    const settled = createDzengiCloseLogFromHistoryItem(item, {
      strategyId: resolvedStrategyId,
      isExternal,
      fallbackEntryPrice,
      fallbackMarginUsd,
    });

    // Сохраняем в постоянное хранилище dzengi_closed_trades (НИКОГДА не вытесняется лимитом журнала)
    if (isValidClosedTradeForAnalytics(settled)) {
      const dbKey = makeDzengiClosedTradeKey(settled);
      const prevDb = dzengiClosedTradesMap.get(dbKey);
      const mergedDb = mergeClosedDzengiTrade(prevDb, settled);
      if (!prevDb || mergedDb !== prevDb) {
        if (!prevDb) addedClosedCount += 1;
        dzengiClosedTradesMap.set(dbKey, mergedDb);
        closedUpserts.push(mergedDb);
      }
    }

    const existingIdx = existingCloseByPosId.get(item.positionId);
    if (existingIdx !== undefined) {
      const prev = dzengiExecutionLogs[existingIdx];
      const isHistRow = prev.id.startsWith('dz-hist-');
      const prevExit = prev.exitPrice ?? prev.price ?? 0;
      const nextExit = settled.exitPrice ?? 0;
      const exitChanged = nextExit > 0 && Math.abs(prevExit - nextExit) > 1e-6;
      const entryChanged =
        Boolean(settled.entryPrice) &&
        (!prev.entryPrice || Math.abs(prev.entryPrice - settled.entryPrice!) > 1e-6);
      const pnlChanged =
        typeof settled.pnlUsd === 'number' &&
        (typeof prev.pnlUsd !== 'number' || Math.abs(prev.pnlUsd - settled.pnlUsd) > 0.005);
      const feeChanged =
        typeof settled.feeUsd === 'number' &&
        settled.feeUsd > 0 &&
        Math.abs((prev.feeUsd ?? 0) - settled.feeUsd) > 0.001;
      const needsSyncFlag = !prev.exchangeSynced && Boolean(settled.exchangeSynced);
      const tsChanged =
        isHistRow &&
        settled.timestamp > 0 &&
        Math.abs((prev.timestamp || 0) - settled.timestamp) > 1000;
      const strategyFixed =
        isHistRow &&
        !isExternal &&
        (prev.signalType === 'Вручную / Биржа' || prev.strategyId !== resolvedStrategyId);

      if (exitChanged || entryChanged || pnlChanged || feeChanged || needsSyncFlag || tsChanged || strategyFixed) {
        const feeText =
          settled.feeUsd && settled.feeUsd > 0 ? ` | ком. -$${settled.feeUsd.toFixed(2)}` : '';
        const pxChg =
          typeof settled.priceChangePercent === 'number' ? settled.priceChangePercent : 0;
        const pct = typeof settled.pnlPercent === 'number' ? settled.pnlPercent : 0;
        const usdStr =
          typeof settled.pnlUsd === 'number'
            ? ` (${settled.pnlUsd >= 0 ? '+' : ''}$${settled.pnlUsd.toFixed(2)})`
            : '';
        const nextSignalType = strategyFixed
          ? 'SL / TP / Биржа'
          : prev.signalType;
        const isManualOrStrat = nextSignalType && nextSignalType !== 'Вручную / Биржа';
        dzengiExecutionLogs[existingIdx] = {
          ...prev,
          timestamp: tsChanged ? settled.timestamp : prev.timestamp,
          strategyId: strategyFixed && resolvedStrategyId ? resolvedStrategyId : prev.strategyId,
          signalType: nextSignalType,
          entryPrice: settled.entryPrice ?? prev.entryPrice,
          exitPrice: nextExit > 0 ? nextExit : prev.exitPrice,
          price: nextExit > 0 ? nextExit : prev.price,
          priceChangePercent: settled.priceChangePercent ?? prev.priceChangePercent,
          pnlPercent: settled.pnlPercent ?? prev.pnlPercent,
          pnlUsd: settled.pnlUsd ?? prev.pnlUsd,
          feeUsd: settled.feeUsd ?? prev.feeUsd,
          grossPnlUsd: settled.grossPnlUsd ?? prev.grossPnlUsd,
          exchangeSynced: settled.exchangeSynced || prev.exchangeSynced,
          message: isManualOrStrat
            ? `Закрыто #${item.positionId} (${prev.dzengiSymbol} · ${item.side})${settled.entryPrice && nextExit > 0 ? ` — цена ${pxChg >= 0 ? '+' : ''}${pxChg.toFixed(2)}% | итог ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%${usdStr}${feeText}` : typeof settled.pnlUsd === 'number' ? ` — итог${usdStr}${feeText}` : feeText}`
            : settled.message,
        };
        changed += 1;
      }
      continue;
    }

    // Не добавляем в журнал пустые или без реального времени записи
    if (settled.timestamp <= 0) continue;
    if (!settled.entryPrice && !settled.exitPrice && typeof settled.pnlUsd !== 'number') continue;

    dzengiExecutionLogs.push(settled);
    existingCloseByPosId.set(item.positionId, dzengiExecutionLogs.length - 1);
    changed += 1;
  }

  if (closedUpserts.length > 0) {
    bumpDzengiClosedTradesCache();
    if (canUseDb()) {
      upsertDzengiClosedTradesInDb(closedUpserts).catch((err) =>
        handleDbError('upsertDzengiClosedTradesInDb', err)
      );
    }
  }

  if (changed > 0) {
    dzengiExecutionLogs.sort((a, b) => b.timestamp - a.timestamp);
    if (dzengiExecutionLogs.length > 150) {
      dzengiExecutionLogs.length = 150;
    }
    if (canUseDb()) {
      updateLatestDzengiLogsInDb(dzengiExecutionLogs.slice(0, 100)).catch((err) =>
        handleDbError('updateLatestDzengiLogsInDb', err)
      );
    }
  }

  return addedClosedCount;
}

function getEntrySideFromSignal(signalType: string): 'BUY' | 'SELL' | null {
  if (
    signalType === 'OVERSOLD_BUY' ||
    signalType === 'LONG' ||
    signalType === 'KEA LONG' ||
    signalType === 'ST LONG'
  ) {
    return 'BUY';
  }
  if (
    signalType === 'OVERBOUGHT_SELL' ||
    signalType === 'SHORT' ||
    signalType === 'KEA SHORT' ||
    signalType === 'ST SHORT'
  ) {
    return 'SELL';
  }
  return null;
}

async function handleAutoTradeForClosedSignal(
  signalEvent: StrategySignalEvent,
  strategyId: StrategyId,
  livePrice: number
): Promise<void> {
  const cfg = botState.dzengiTradeConfig;
  if (!cfg.enabled) return;

  const matchingRules = cfg.rules.filter(
    (r) => r.enabled && r.symbol === signalEvent.symbol && r.strategyId === strategyId
  );
  if (matchingRules.length === 0) return;

  const entrySide = getEntrySideFromSignal(signalEvent.type);
  const isExitSignal =
    signalEvent.type === 'L EXIT' ||
    signalEvent.type === 'S EXIT' ||
    signalEvent.type === 'KEA EXIT';

  for (const rule of matchingRules) {
    const simKey = `${rule.symbol}:${strategyId}`;
    if (entrySide) {
      if ((signalEvent.confluenceScore ?? 1) < cfg.minConfluenceScore) continue;
      const tradeKey = `open:${rule.id}:${signalEvent.id}`;
      if (executedTradeSignalIds.has(tradeKey)) continue;
      rememberExecutedTradeSignalId(tradeKey);

      const entryPx = livePrice || signalEvent.price;
      const ownedPositionIds = strategyPositionsRegistry
        .filter((r) => r.symbol === rule.symbol && r.strategyId === strategyId)
        .map((r) => r.positionId);

      // Для разворотной стратегии SuperTrend переворачиваем только позицию этой стратегии перед новым входом
      if (strategyId === 'supertrend' && rule.closeOnExitSignal) {
        const oppositeSide: 'LONG' | 'SHORT' = entrySide === 'BUY' ? 'SHORT' : 'LONG';
        const simPos = simulatedPositionsByKey.get(simKey);
        const flipCloseLogs = await closeMatchingDzengiPositions({
          symbol: rule.symbol,
          strategyId,
          signalType: signalEvent.type,
          dryRun: cfg.dryRun,
          marketMode: rule.marketMode,
          currentPrice: entryPx,
          onlySide: oppositeSide,
          allowedPositionIds: ownedPositionIds,
          simulatedPosition: simPos,
          onClosedPositionId: (pid) => {
            markClosedPositionId(pid);
            unregisterClosedPositionId(pid);
          },
        });
        if (cfg.dryRun && simPos?.side === oppositeSide) {
          simulatedPositionsByKey.delete(simKey);
        }
        for (const cl of flipCloseLogs) {
          appendDzengiLog(cl);
        }
      }

      const log = await executeDzengiTradeOrder({
        symbol: rule.symbol,
        strategyId,
        signalType: signalEvent.type,
        side: entrySide,
        marketMode: rule.marketMode,
        leverage: rule.leverage,
        maxUsdPercent: rule.maxUsdPercent,
        currentPrice: entryPx,
        attachSlTp: rule.attachSlTp,
        stopLoss: signalEvent.stopPrice,
        targetPrice: signalEvent.targetPrice,
        dryRun: cfg.dryRun,
        maxConcurrentExposurePercent: cfg.maxConcurrentExposurePercent,
        maxSpreadPercent: cfg.maxSpreadPercent,
        activeStrategyPositions: getActiveStrategyPositionsForOrder(cfg.dryRun),
      });
      appendDzengiLog(log);

      if (!cfg.dryRun && log.status === 'EXECUTED') {
        registerOpenedPositionFromLog(log, strategyId, rule.symbol);
      }

      if (cfg.dryRun && log.status === 'SIMULATED' && (log.price > 0 || entryPx > 0)) {
        simulatedPositionsByKey.set(simKey, {
          side: entrySide === 'SELL' ? 'SHORT' : 'LONG',
          entryPrice: log.price > 0 ? log.price : entryPx,
          leverage: log.leverage,
          marginUsd: log.marginUsd,
          quantity: log.quantity,
          dzengiSymbol: log.dzengiSymbol,
          stopLoss: log.stopLoss ?? null,
          takeProfit: log.takeProfit ?? null,
          breakevenMoved: false,
        });
      }

      if (
        (log.status === 'EXECUTED' || log.status === 'ERROR') &&
        botState.telegramConfig.botToken.trim() &&
        botState.telegramConfig.chatId.trim()
      ) {
        const icon = log.status === 'EXECUTED' ? '⚡' : '⚠️';
        await sendTelegramAlert(
          botState.telegramConfig,
          `${icon} <b>Dzengi Авто-торговля (${signalEvent.strategyName})</b>\n${log.message}`
        ).catch(() => {});
      }
    } else if (isExitSignal && rule.closeOnExitSignal) {
      const closeKey = `close:${rule.id}:${signalEvent.id}`;
      if (executedTradeSignalIds.has(closeKey)) continue;
      rememberExecutedTradeSignalId(closeKey);

      const ownedPositionIds = strategyPositionsRegistry
        .filter((r) => r.symbol === rule.symbol && r.strategyId === strategyId)
        .map((r) => r.positionId);
      const simPos = simulatedPositionsByKey.get(simKey);
      const closeLogs = await closeMatchingDzengiPositions({
        symbol: rule.symbol,
        strategyId,
        signalType: signalEvent.type,
        dryRun: cfg.dryRun,
        marketMode: rule.marketMode,
        currentPrice: livePrice || signalEvent.price,
        allowedPositionIds: ownedPositionIds,
        simulatedPosition: simPos,
        onClosedPositionId: (pid) => {
          markClosedPositionId(pid);
          unregisterClosedPositionId(pid);
        },
      });
      if (cfg.dryRun) {
        simulatedPositionsByKey.delete(simKey);
      }
      for (const cl of closeLogs) {
        appendDzengiLog(cl);
        if (
          cl.status === 'EXECUTED' &&
          botState.telegramConfig.botToken.trim() &&
          botState.telegramConfig.chatId.trim()
        ) {
          await sendTelegramAlert(
            botState.telegramConfig,
            `✅ <b>Dzengi Закрытие (${signalEvent.strategyName})</b>\n${cl.message}`
          ).catch(() => {});
        }
      }
    }
  }
}

/**
 * Фоновый серверный сканер 24/7:
 * Опрашивает активы на сервере, шлет Telegram-алерты, исполняет авто-сделки на Dzengi и периодически сохраняет 30m сделки в PostgreSQL.
 */
async function runServerMarketScan(): Promise<void> {
  if (isScanning) return;
  isScanning = true;

  try {
    await hydrateStateFromDbOnce();
    await runSentSignalsCleanupIfNeeded();

    if (Date.now() - lastStatsSyncAt >= STATS_SYNC_INTERVAL_MS) {
      await sync30mTradesToPostgres();
    }

    const {
      exchange,
      timeframe,
      strategyConfig,
      bjConfig,
      keaConfig,
      supertrendConfig,
      telegramConfig,
      dzengiTradeConfig,
    } = botState;
    botState.lastScanAt = Date.now();

    const canSendTg =
      telegramConfig.autoNotify &&
      telegramConfig.botToken.trim().length > 0 &&
      telegramConfig.chatId.trim().length > 0;
    const canAutoTrade =
      dzengiTradeConfig.enabled && dzengiTradeConfig.rules.some((r) => r.enabled);

    if (!canSendTg && !canAutoTrade) {
      return;
    }

    let liveDzengiPositions: DzengiOpenPosition[] = [];

    async function tryMoveLivePositionToBreakeven(
      pos: DzengiOpenPosition,
      livePrice?: number,
      strategyId: StrategyId = 'bj_bot',
      signalType: string = 'BREAKEVEN +50%',
      opts?: { targetStopPrice?: number; targetLabel?: string; isProfitLock?: boolean }
    ): Promise<void> {
      if (!pos.positionId) return;
      const isProfitLock = Boolean(opts?.isProfitLock);
      const movedSet = isProfitLock ? profitLockMovedPositionIds : breakevenMovedPositionIds;
      const retryKey = isProfitLock ? `${pos.positionId}:lock` : pos.positionId;
      if (movedSet.has(pos.positionId)) return;
      const retryAfter = breakevenRetryAfterByPosId.get(retryKey) || 0;
      if (Date.now() < retryAfter) return;

      const res = await moveDzengiPositionToBreakeven(pos, {
        strategyId,
        dryRun: false,
        currentPrice: livePrice,
        signalType,
        targetStopPrice: opts?.targetStopPrice,
        targetLabel: opts?.targetLabel,
      });
      if (res.alreadyMoved) {
        movedSet.add(pos.positionId);
        return;
      }
      if (res.log) {
        appendDzengiLog(res.log);
        if (res.log.status === 'EXECUTED') {
          movedSet.add(pos.positionId);
          if (typeof res.log.stopLoss === 'number') {
            pos.stopLoss = res.log.stopLoss;
          }
          if (isProfitLock) {
            const tracked = strategyPositionsRegistry.find((r) => r.positionId === pos.positionId);
            if (tracked) {
              tracked.partialTpLockedSl = true;
              persistStrategyPositionsRegistry();
            }
          }
          if (
            botState.telegramConfig.botToken.trim() &&
            botState.telegramConfig.chatId.trim()
          ) {
            const heading = isProfitLock
              ? '🔒 <b>Dzengi Фиксация стопа (+50% TP)</b>'
              : '🛡 <b>Dzengi SL → безубыток</b>';
            await sendTelegramAlert(
              botState.telegramConfig,
              `${heading}\n${res.log.message}`
            ).catch(() => {});
          }
        } else if (res.log.status === 'ERROR') {
          breakevenRetryAfterByPosId.set(
            retryKey,
            Date.now() + BREAKEVEN_ERROR_COOLDOWN_MS
          );
          if (
            botState.telegramConfig.botToken.trim() &&
            botState.telegramConfig.chatId.trim()
          ) {
            await sendTelegramAlert(
              botState.telegramConfig,
              `⚠️ <b>Dzengi Стоп-лосс</b>\n${res.log.message}`
            ).catch(() => {});
          }
        }
      } else if (res.retryLater) {
        breakevenRetryAfterByPosId.set(retryKey, Date.now() + 30000);
      }
    }

    async function manageLivePositionTpAndStop(
      pos: DzengiOpenPosition,
      livePrice?: number,
      strategyId: StrategyId = 'bj_bot'
    ): Promise<void> {
      if (!pos.positionId) return;
      const doBe = dzengiTradeConfig.autoBreakeven ?? true;
      const doPartial = dzengiTradeConfig.autoPartialTp ?? true;
      if (!doBe && !doPartial) return;

      const plan = getPartialTpPlan(dzengiTradeConfig);
      const currentStage = partialTpStageByPosId.get(pos.positionId) ?? 0;

      const executeStageClose = async (stageSpec: (typeof plan.stages)[number], nextStage: 1 | 2) => {
        const retryAfter = partialTpRetryAfterByPosId.get(pos.positionId) || 0;
        if (Date.now() < retryAfter) return;

        const res = await partialCloseDzengiPosition(pos, {
          strategyId,
          dryRun: false,
          currentPrice: livePrice,
          percent: stageSpec.relativePctOfRemaining,
          signalType: stageSpec.label,
        });
        if (res.tooSmall || res.skippedUnsupported) {
          partialTpStageByPosId.set(pos.positionId, 2);
          const tracked = strategyPositionsRegistry.find((r) => r.positionId === pos.positionId);
          if (tracked) {
            tracked.partialTpTaken = true;
            tracked.partialTpStage = 2;
            persistStrategyPositionsRegistry();
          }
          return;
        }
        if (res.log) {
          appendDzengiLog(res.log);
          if (res.log.status === 'EXECUTED') {
            const targetStage: 1 | 2 = res.fullyClosed ? 2 : nextStage;
            partialTpStageByPosId.set(pos.positionId, targetStage);
            if (res.fullyClosed) {
              markClosedPositionId(pos.positionId);
              unregisterClosedPositionId(pos.positionId);
            } else {
              const tracked = strategyPositionsRegistry.find((r) => r.positionId === pos.positionId);
              if (tracked) {
                tracked.partialTpTaken = true;
                tracked.partialTpStage = targetStage;
                persistStrategyPositionsRegistry();
              }
              if (typeof res.remainingQuantity === 'number' && res.remainingQuantity > 0) {
                pos.quantity = res.remainingQuantity;
              }
              if (typeof res.remainingMarginUsd === 'number') {
                pos.marginUsd = res.remainingMarginUsd;
              }
            }
            if (
              botState.telegramConfig.botToken.trim() &&
              botState.telegramConfig.chatId.trim()
            ) {
              await sendTelegramAlert(
                botState.telegramConfig,
                `✂️ <b>Dzengi Частичная фиксация (${stageSpec.stage}/${plan.stages.length})</b>\n${res.log.message}`
              ).catch(() => {});
            }
          } else if (res.log.status === 'ERROR') {
            partialTpRetryAfterByPosId.set(
              pos.positionId,
              Date.now() + BREAKEVEN_ERROR_COOLDOWN_MS
            );
            if (
              botState.telegramConfig.botToken.trim() &&
              botState.telegramConfig.chatId.trim()
            ) {
              await sendTelegramAlert(
                botState.telegramConfig,
                `⚠️ <b>Dzengi Частичная фиксация</b>\n${res.log.message}`
              ).catch(() => {});
            }
          }
        }
      };

      // Ступень 1: +50% пути к TP -> закрыть первую часть и перевести SL в безубыток
      if (hasPositionReachedBreakeven50Pct(pos, livePrice)) {
        if (doPartial && currentStage === 0) {
          const s1 = plan.stages[0];
          const nextStage: 1 | 2 = plan.stages.length >= 2 ? 1 : 2;
          await executeStageClose(s1, nextStage);
        }
        if (doBe && !recentlyClosedPositionIds.has(pos.positionId)) {
          await tryMoveLivePositionToBreakeven(pos, livePrice, strategyId, 'BREAKEVEN +50%');
        }
      }

      // Ступень 2 (лесенка): +75% пути к TP -> закрыть вторую часть и подтянуть SL на +50% TP
      if (
        plan.stages.length >= 2 &&
        hasPositionReachedTpProgress(pos, 0.75, livePrice) &&
        !recentlyClosedPositionIds.has(pos.positionId)
      ) {
        const refreshedStage = partialTpStageByPosId.get(pos.positionId) ?? 0;
        if (doPartial && currentStage === 1 && refreshedStage === 1) {
          await executeStageClose(plan.stages[1], 2);
        }
        if ((doBe || doPartial) && !recentlyClosedPositionIds.has(pos.positionId)) {
          const lockSl = getPriceAtTpProgress(pos, 0.5);
          if (lockSl && lockSl > 0) {
            await tryMoveLivePositionToBreakeven(pos, livePrice, strategyId, 'SL → +50% TP', {
              targetStopPrice: lockSl,
              targetLabel: '+50% TP',
              isProfitLock: true,
            });
          }
        }
      }
    }

    if (canAutoTrade && !dzengiTradeConfig.dryRun && isDzengiTradingConfigured().configured) {
      const livePos = await fetchDzengiOpenPositions().catch(() => null);
      if (livePos) {
        liveDzengiPositions = livePos;
        await syncKnownDzengiPositions(livePos);
        if ((dzengiTradeConfig.autoBreakeven ?? true) || (dzengiTradeConfig.autoPartialTp ?? true)) {
          for (const pos of liveDzengiPositions) {
            if (hasPositionReachedBreakeven50Pct(pos)) {
              const trackedStrat =
                pos.strategyId ||
                strategyPositionsRegistry.find((r) => r.positionId === pos.positionId)?.strategyId ||
                'bj_bot';
              await manageLivePositionTpAndStop(pos, pos.currentPrice, trackedStrat);
            }
          }
        }
      }
    }

    const minScore = telegramConfig.minConfluenceScore ?? 1;
    const notifyBe = telegramConfig.notifyBreakeven ?? true;
    const tgStats30m = canSendTg
      ? await getCachedAll30mStats().catch(() => ({}))
      : {};

    for (const asset of CRYPTO_ASSETS) {
      try {
        const [market, trend4h] = await Promise.all([
          fetchHistoricalCandles(exchange, timeframe, 220, asset.symbol),
          getCached4hTrend(asset.symbol, exchange),
        ]);
        if (market.actualSource === 'CALIBRATED_STREAM') continue;
        const cList = market.candles;
        if (!cList || cList.length < 30) continue;

        const indList = computeIndicators(cList, {
          rsiPeriod: strategyConfig.rsiPeriod,
          bbPeriod: strategyConfig.bbPeriod,
          bbStdDev: strategyConfig.bbStdDev,
        }).indicators;
        if (indList.length < 2) continue;

        // Сигналы входа/выхода проверяем строго по последней ЗАКРЫТОЙ свече (length - 2), чтобы исключить ложные алерты внутри незакрытого бара
        const lastClosedC = cList[cList.length - 2];
        const lastC = cList[cList.length - 1];
        const lastI = indList[indList.length - 1];

        // 1. Проверка стратегии №1: RSI + Полосы Боллинджера (по закрытой свече)
        if (strategyConfig.enabled) {
          const rsiSignals = detectRsiBbSignals(
            cList,
            indList,
            strategyConfig,
            timeframe,
            asset.symbol,
            {
              trend4hTimeline: trend4h.timeline,
              latestTrend4h: trend4h.latest,
              minBbWidth: bjConfig.minBbWidth ?? 1.5,
            }
          );
          const latestRsiSig = rsiSignals.find(
            (s) => s.candleTimestamp === lastClosedC.timestamp
          );
          if (latestRsiSig) {
            if (canAutoTrade) {
              await handleAutoTradeForClosedSignal(latestRsiSig, 'rsi_bb', lastC.close);
            }
            const rsiPf = getPairStrategyPfFromStats(tgStats30m, asset.symbol, 'rsi_bb');
            if (
              canSendTg &&
              rsiPf !== null &&
              rsiPf > 1 &&
              (latestRsiSig.confluenceScore ?? 1) >= minScore &&
              !sentSet.has(latestRsiSig.id)
            ) {
              rememberSignalId(latestRsiSig.id);
              const signalEvent: StrategySignalEvent = {
                ...latestRsiSig,
                telegramSent: true,
              };

              const msg = formatSignalTelegramMessage(
                signalEvent,
                exchange,
                strategyConfig,
                bjConfig
              );
              const res = await sendTelegramAlert(telegramConfig, msg);
              if (!res.ok) {
                forgetSignalId(latestRsiSig.id);
              } else if (canUseDb()) {
                await markSignalSentInDb(signalEvent).catch((err) =>
                  handleDbError('markSignalSentInDb', err)
                );
              }
            }
          }
        }

        // 2. Проверка стратегии №2: Bj Bot (сигналы по закрытой свече + безубыток +50% live)
        if (bjConfig.enabled) {
          const bjData = computeBjBotSeries(
            cList,
            indList,
            bjConfig,
            timeframe,
            asset.symbol,
            {
              trend4hTimeline: trend4h.timeline,
              latestTrend4h: trend4h.latest,
            }
          );
          if (bjData.bars.length > 0) {
            const lastBjBar = bjData.bars[bjData.bars.length - 1];
            const latestBjSig = bjData.signals.find(
              (s) => s.candleTimestamp === lastClosedC.timestamp
            );

            if (latestBjSig) {
              if (canAutoTrade) {
                await handleAutoTradeForClosedSignal(latestBjSig, 'bj_bot', lastC.close);
              }
              const bjPf = getPairStrategyPfFromStats(tgStats30m, asset.symbol, 'bj_bot');
              if (
                canSendTg &&
                bjPf !== null &&
                bjPf > 1 &&
                (latestBjSig.confluenceScore ?? 1) >= minScore &&
                !sentSet.has(latestBjSig.id)
              ) {
                rememberSignalId(latestBjSig.id);
                const signalEvent: StrategySignalEvent = {
                  ...latestBjSig,
                  telegramSent: true,
                };

                const msg = formatSignalTelegramMessage(
                  signalEvent,
                  exchange,
                  strategyConfig,
                  bjConfig
                );
                const res = await sendTelegramAlert(telegramConfig, msg);
                if (!res.ok) {
                  forgetSignalId(latestBjSig.id);
                } else if (canUseDb()) {
                  await markSignalSentInDb(signalEvent).catch((err) =>
                    handleDbError('markSignalSentInDb', err)
                  );
                }
              }
            }

            // Проверка перевода SL в безубыток (+50% пути к TP)
            if (
              lastBjBar.breakevenTriggered &&
              lastBjBar.activeEntryTimestamp &&
              lastBjBar.activeEntryPrice
            ) {
              if (canAutoTrade && (dzengiTradeConfig.autoBreakeven ?? true)) {
                const bjRuleForAsset = dzengiTradeConfig.rules.find(
                  (r) => r.enabled && r.symbol === asset.symbol && r.strategyId === 'bj_bot'
                );
                if (bjRuleForAsset) {
                  if (!dzengiTradeConfig.dryRun) {
                    const matchingPos = liveDzengiPositions.filter((p) => {
                      const sameSym =
                        p.appSymbol === asset.symbol ||
                        p.symbol === resolveDzengiOrderSymbol(asset.symbol, bjRuleForAsset.marketMode)?.dzengiSymbol;
                      if (!sameSym) return false;
                      return !p.strategyId || p.strategyId === 'bj_bot';
                    });
                    for (const pos of matchingPos) {
                      await tryMoveLivePositionToBreakeven(
                        pos,
                        lastC.close,
                        'bj_bot',
                        'Bj Bot BE +50%'
                      );
                    }
                  } else {
                    const simKey = `${asset.symbol}:bj_bot`;
                    const simPos = simulatedPositionsByKey.get(simKey);
                    if (simPos && !simPos.breakevenMoved) {
                      const simRes = await moveDzengiPositionToBreakeven(
                        {
                          positionId: `sim-${asset.symbol}`,
                          symbol:
                            simPos.dzengiSymbol ||
                            resolveDzengiOrderSymbol(asset.symbol, bjRuleForAsset.marketMode)?.dzengiSymbol ||
                            asset.symbol,
                          appSymbol: asset.symbol,
                          side: simPos.side,
                          quantity: simPos.quantity,
                          openPrice: simPos.entryPrice,
                          currentPrice: lastC.close,
                          leverage: simPos.leverage,
                          marginUsd: simPos.marginUsd,
                          stopLoss: simPos.stopLoss ?? null,
                          takeProfit: simPos.takeProfit ?? null,
                        },
                        {
                          strategyId: 'bj_bot',
                          dryRun: true,
                          currentPrice: lastC.close,
                          signalType: 'Bj Bot BE +50%',
                        }
                      );
                      if (simRes.log) {
                        simPos.breakevenMoved = true;
                        simPos.stopLoss = simRes.log.stopLoss ?? simPos.entryPrice;
                        appendDzengiLog(simRes.log);
                      }
                    }
                  }
                }
              }

              if (canSendTg && notifyBe) {
                const beId = `${asset.symbol}-${timeframe}-${lastBjBar.activeEntryTimestamp}-BREAKEVEN`;
                if (!sentSet.has(beId)) {
                  rememberSignalId(beId);
                  const beEvent: StrategySignalEvent = {
                    id: beId,
                    strategyName: 'Bj Bot',
                    symbol: asset.symbol,
                    baseAsset: asset.baseAsset,
                    timestamp: Date.now(),
                    candleTimestamp: lastC.timestamp,
                    type: 'BREAKEVEN',
                    price: lastC.close,
                    entryPrice: lastBjBar.activeEntryPrice,
                    targetPrice: lastBjBar.targetPrice ?? undefined,
                    rsiValue: lastI.rsi,
                    bbUpper: lastI.bbUpper,
                    bbLower: lastI.bbLower,
                    percentB: lastI.bbPercentB,
                    confluenceScore: 3,
                    timeframe,
                    telegramSent: true,
                  };

                  const beMsg = formatSignalTelegramMessage(
                    beEvent,
                    exchange,
                    strategyConfig,
                    bjConfig
                  );
                  const res = await sendTelegramAlert(telegramConfig, beMsg);
                  if (!res.ok) {
                    forgetSignalId(beId);
                  } else if (canUseDb()) {
                    await markSignalSentInDb(beEvent).catch((err) =>
                      handleDbError('markSignalSentInDb', err)
                    );
                  }
                }
              }
            }
          }
        }

        // 3. Проверка стратегии №3: KEA-30m (сигналы по закрытой свече)
        if (keaConfig.enabled) {
          const keaData = computeKeaAlphaSeries(
            cList,
            indList,
            keaConfig,
            timeframe,
            asset.symbol,
            {
              trend4hTimeline: trend4h.timeline,
              latestTrend4h: trend4h.latest,
              minBbWidth: bjConfig.minBbWidth ?? 1.5,
            }
          );
          const latestKeaSig = keaData.signals.find(
            (s) => s.candleTimestamp === lastClosedC.timestamp
          );
          if (latestKeaSig) {
            if (canAutoTrade) {
              await handleAutoTradeForClosedSignal(latestKeaSig, 'kea_alpha', lastC.close);
            }
            const keaPf = getPairStrategyPfFromStats(tgStats30m, asset.symbol, 'kea_alpha');
            if (
              canSendTg &&
              keaPf !== null &&
              keaPf > 1 &&
              (latestKeaSig.confluenceScore ?? 1) >= minScore &&
              !sentSet.has(latestKeaSig.id)
            ) {
              rememberSignalId(latestKeaSig.id);
              const signalEvent: StrategySignalEvent = {
                ...latestKeaSig,
                telegramSent: true,
              };

              const msg = formatSignalTelegramMessage(
                signalEvent,
                exchange,
                strategyConfig,
                bjConfig
              );
              const res = await sendTelegramAlert(telegramConfig, msg);
              if (!res.ok) {
                forgetSignalId(latestKeaSig.id);
              } else if (canUseDb()) {
                await markSignalSentInDb(signalEvent).catch((err) =>
                  handleDbError('markSignalSentInDb', err)
                );
              }
            }
          }
        }

        // 4. Проверка стратегии №4: SuperTrend (сигналы по закрытой свече)
        if (supertrendConfig.enabled) {
          const stData = computeSuperTrendSeries(
            cList,
            indList,
            supertrendConfig,
            timeframe,
            asset.symbol,
            {
              trend4hTimeline: trend4h.timeline,
              latestTrend4h: trend4h.latest,
            }
          );
          const latestStSig = stData.signals.find(
            (s) => s.candleTimestamp === lastClosedC.timestamp
          );
          if (latestStSig) {
            if (canAutoTrade) {
              await handleAutoTradeForClosedSignal(latestStSig, 'supertrend', lastC.close);
            }
            const stPf = getPairStrategyPfFromStats(tgStats30m, asset.symbol, 'supertrend');
            if (
              canSendTg &&
              stPf !== null &&
              stPf > 1 &&
              (latestStSig.confluenceScore ?? 1) >= minScore &&
              !sentSet.has(latestStSig.id)
            ) {
              rememberSignalId(latestStSig.id);
              const signalEvent: StrategySignalEvent = {
                ...latestStSig,
                telegramSent: true,
              };

              const msg = formatSignalTelegramMessage(
                signalEvent,
                exchange,
                strategyConfig,
                bjConfig
              );
              const res = await sendTelegramAlert(telegramConfig, msg);
              if (!res.ok) {
                forgetSignalId(latestStSig.id);
              } else if (canUseDb()) {
                await markSignalSentInDb(signalEvent).catch((err) =>
                  handleDbError('markSignalSentInDb', err)
                );
              }
            }
          }
        }
        // Универсальный контроль лесенки частичной фиксации (+50% / +75% к TP) и переноса SL (б/у -> +50% TP)
        const doAutoBe = dzengiTradeConfig.autoBreakeven ?? true;
        const doAutoPartial = dzengiTradeConfig.autoPartialTp ?? true;
        if (canAutoTrade && (doAutoBe || doAutoPartial)) {
          if (!dzengiTradeConfig.dryRun) {
            for (const pos of liveDzengiPositions) {
              if (
                pos.appSymbol === asset.symbol &&
                hasPositionReachedBreakeven50Pct(pos, lastC.close)
              ) {
                const matchingRule = dzengiTradeConfig.rules.find(
                  (r) => r.enabled && r.symbol === asset.symbol
                );
                const trackedStrat =
                  pos.strategyId ||
                  strategyPositionsRegistry.find((r) => r.positionId === pos.positionId)?.strategyId ||
                  matchingRule?.strategyId ||
                  'bj_bot';
                await manageLivePositionTpAndStop(pos, lastC.close, trackedStrat);
              }
            }
          } else {
            const simPlan = getPartialTpPlan(dzengiTradeConfig);
            for (const rule of dzengiTradeConfig.rules) {
              if (!rule.enabled || rule.symbol !== asset.symbol) continue;
              const simKey = `${rule.symbol}:${rule.strategyId}`;
              const simPos = simulatedPositionsByKey.get(simKey);
              if (!simPos) continue;
              const virtualPos: DzengiOpenPosition = {
                positionId: `sim-${rule.symbol}`,
                symbol:
                  simPos.dzengiSymbol ||
                  resolveDzengiOrderSymbol(rule.symbol, rule.marketMode)?.dzengiSymbol ||
                  rule.symbol,
                appSymbol: rule.symbol,
                side: simPos.side,
                quantity: simPos.quantity,
                openPrice: simPos.entryPrice,
                currentPrice: lastC.close,
                leverage: simPos.leverage,
                marginUsd: simPos.marginUsd,
                stopLoss: simPos.stopLoss ?? null,
                takeProfit: simPos.takeProfit ?? null,
              };
              if (!hasPositionReachedBreakeven50Pct(virtualPos, lastC.close)) continue;

              const prevSimStage: 0 | 1 | 2 =
                simPos.partialTpStage ?? (simPos.partialTpTaken ? 2 : 0);

              if (doAutoPartial && prevSimStage === 0) {
                const s1 = simPlan.stages[0];
                const partialRes = await partialCloseDzengiPosition(virtualPos, {
                  strategyId: rule.strategyId,
                  dryRun: true,
                  currentPrice: lastC.close,
                  percent: s1.relativePctOfRemaining,
                  signalType: s1.label,
                });
                simPos.partialTpTaken = true;
                simPos.partialTpStage = simPlan.stages.length >= 2 ? 1 : 2;
                if (partialRes.log) {
                  if (typeof partialRes.remainingQuantity === 'number' && partialRes.remainingQuantity > 0) {
                    simPos.quantity = partialRes.remainingQuantity;
                    virtualPos.quantity = partialRes.remainingQuantity;
                  }
                  if (typeof partialRes.remainingMarginUsd === 'number') {
                    simPos.marginUsd = partialRes.remainingMarginUsd;
                    virtualPos.marginUsd = partialRes.remainingMarginUsd;
                  }
                  appendDzengiLog(partialRes.log);
                }
              }

              if (doAutoBe && !simPos.breakevenMoved) {
                const simRes = await moveDzengiPositionToBreakeven(virtualPos, {
                  strategyId: rule.strategyId,
                  dryRun: true,
                  currentPrice: lastC.close,
                  signalType: 'BREAKEVEN +50%',
                });
                if (simRes.log) {
                  simPos.breakevenMoved = true;
                  simPos.stopLoss = simRes.log.stopLoss ?? simPos.entryPrice;
                  virtualPos.stopLoss = simPos.stopLoss;
                  appendDzengiLog(simRes.log);
                }
              }

              // Ступень 2 (лесенка): +75% пути к TP -> закрыть 2-ю долю и подтянуть SL на +50% TP
              if (
                simPlan.stages.length >= 2 &&
                hasPositionReachedTpProgress(virtualPos, 0.75, lastC.close)
              ) {
                if (doAutoPartial && prevSimStage === 1) {
                  const s2 = simPlan.stages[1];
                  const partialRes2 = await partialCloseDzengiPosition(virtualPos, {
                    strategyId: rule.strategyId,
                    dryRun: true,
                    currentPrice: lastC.close,
                    percent: s2.relativePctOfRemaining,
                    signalType: s2.label,
                  });
                  simPos.partialTpStage = 2;
                  if (partialRes2.log) {
                    if (typeof partialRes2.remainingQuantity === 'number' && partialRes2.remainingQuantity > 0) {
                      simPos.quantity = partialRes2.remainingQuantity;
                      virtualPos.quantity = partialRes2.remainingQuantity;
                    }
                    if (typeof partialRes2.remainingMarginUsd === 'number') {
                      simPos.marginUsd = partialRes2.remainingMarginUsd;
                      virtualPos.marginUsd = partialRes2.remainingMarginUsd;
                    }
                    appendDzengiLog(partialRes2.log);
                  }
                }
                if (doAutoBe && !simPos.profitLockMoved) {
                  const lockSl = getPriceAtTpProgress(virtualPos, 0.5);
                  if (lockSl && lockSl > 0) {
                    const lockRes = await moveDzengiPositionToBreakeven(virtualPos, {
                      strategyId: rule.strategyId,
                      dryRun: true,
                      currentPrice: lastC.close,
                      signalType: 'SL → +50% TP',
                      targetStopPrice: lockSl,
                      targetLabel: '+50% TP',
                    });
                    if (lockRes.log) {
                      simPos.profitLockMoved = true;
                      simPos.stopLoss = lockRes.log.stopLoss ?? lockSl;
                      appendDzengiLog(lockRes.log);
                    }
                  }
                }
              }
            }
          }
        }
      } catch {
        // continue scanning next coin
      }
    }
  } finally {
    isScanning = false;
  }
}

async function startServer() {
  const app = express();
  app.use(compression({ threshold: 1024 }));
  app.use(express.json());

  // Healthcheck для Render и внешних мониторов (UptimeRobot / Cron)
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      lastScanAt: botState.lastScanAt,
      monitoredAssets: CRYPTO_ASSETS.map((a) => a.symbol),
      timeframe: botState.timeframe,
      exchange: botState.exchange,
    });
  });

  function isDzengiOwnerAllowed(req: AuthRequest): boolean {
    const email = (req.user?.email || '').toLowerCase();
    const uid = req.user?.uid || '';
    const allowEnv = (process.env.DZENGI_ALLOWED_EMAIL || '').trim();
    if (allowEnv.length > 0) {
      const allowed = allowEnv
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return Boolean(email && allowed.includes(email));
    }
    if (!ownerUidLock && uid) {
      ownerUidLock = uid;
    }
    return Boolean(uid && ownerUidLock === uid);
  }

  const ALLOWED_TIMEFRAMES: ReadonlySet<string> = new Set([
    '1m',
    '5m',
    '15m',
    '30m',
    '1h',
    '4h',
    '1d',
  ]);

  // Кэшированный срез старшего тренда 4h EMA 200 по всем активам (обновляется раз в 45 мин)
  app.get('/api/market/trend4h', async (req, res) => {
    try {
      const ex: ExchangeId =
        typeof req.query.exchange === 'string' && req.query.exchange === 'binance'
          ? 'binance'
          : botState.exchange;
      const entries = await Promise.all(
        CRYPTO_ASSETS.map(async (asset) => {
          const data = await getCached4hTrend(asset.symbol, ex);
          return [asset.symbol, data.latest] as const;
        })
      );
      const trends: Partial<Record<CryptoSymbol, Trend4hInfo>> = {};
      for (const [sym, info] of entries) {
        trends[sym] = info;
      }
      res.json({ trends });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to compute 4h trends' });
    }
  });

  // Проверка текущей авторизации пользователя
  app.get('/api/auth/me', requireAuth, (req: AuthRequest, res) => {
    res.json({
      uid: req.user?.uid,
      email: req.user?.email || '',
    });
  });

  // Получение состояния бота и настроек пользователя (только для владельца, чтобы не раскрывать Telegram token)
  app.get('/api/bot/state', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ к настройкам бота ограничен владельцем' });
      }
      await hydrateStateFromDbOnce();
      const uid = req.user?.uid;

      if (uid && !cachedUserConfigByUid.has(uid) && canUseDb()) {
        try {
          const userCfg = await getUserBotConfig(uid);
          if (userCfg) {
            const migratedKea = normalizeMigratedKeaConfig(userCfg.keaConfig);
            botState = {
              ...botState,
              exchange: 'binance',
              timeframe: userCfg.timeframe,
              strategyConfig: { ...botState.strategyConfig, ...userCfg.strategyConfig },
              bjConfig: { ...botState.bjConfig, ...userCfg.bjConfig },
              keaConfig: migratedKea,
              supertrendConfig: {
                ...DEFAULT_SUPERTREND_CONFIG,
                ...userCfg.supertrendConfig,
              },
              dzengiTradeConfig: userCfg.dzengiTradeConfig
                ? sanitizeDzengiTradeConfig(userCfg.dzengiTradeConfig, botState.dzengiTradeConfig)
                : botState.dzengiTradeConfig,
              telegramConfig: { ...botState.telegramConfig, ...userCfg.telegramConfig },
            };
            cachedUserConfigByUid.set(
              uid,
              JSON.stringify({
                exchange: 'binance',
                timeframe: botState.timeframe,
                strategyConfig: botState.strategyConfig,
                bjConfig: botState.bjConfig,
                keaConfig: botState.keaConfig,
                supertrendConfig: botState.supertrendConfig,
                dzengiTradeConfig: botState.dzengiTradeConfig,
                telegramConfig: botState.telegramConfig,
              })
            );
          } else {
            cachedUserConfigByUid.set(uid, '');
          }
        } catch (err) {
          handleDbError('getUserBotConfig', err);
        }
      }

      res.json({
        exchange: botState.exchange,
        timeframe: botState.timeframe,
        strategyConfig: botState.strategyConfig,
        bjConfig: botState.bjConfig,
        keaConfig: botState.keaConfig,
        supertrendConfig: botState.supertrendConfig,
        telegramConfig: botState.telegramConfig,
        sentSignalIds: botState.sentSignalIds.slice(-150),
        lastScanAt: botState.lastScanAt,
      });
    } catch (error: any) {
      console.error('Failed to load bot state:', error);
      res.status(500).json({ error: error.message || 'Failed to load bot state' });
    }
  });

  // Сохранение настроек стратегий и Telegram-бота (только для владельца, Dzengi-правила принимаются только через /api/dzengi/config)
  app.post('/api/bot/config', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ к изменению настроек бота ограничен владельцем' });
      }
      const uid = req.user?.uid;
      const body = req.body || {};
      botState.exchange = 'binance';
      if (typeof body.timeframe === 'string' && ALLOWED_TIMEFRAMES.has(body.timeframe)) {
        botState.timeframe = body.timeframe as TimeframeId;
      }
      let statsConfigChanged = false;
      if (body.strategyConfig && typeof body.strategyConfig === 'object') {
        botState.strategyConfig = {
          ...botState.strategyConfig,
          ...body.strategyConfig,
        };
        statsConfigChanged = true;
      }
      if (body.bjConfig && typeof body.bjConfig === 'object') {
        botState.bjConfig = {
          ...botState.bjConfig,
          ...body.bjConfig,
        };
        statsConfigChanged = true;
      }
      if (body.keaConfig && typeof body.keaConfig === 'object') {
        botState.keaConfig = {
          ...botState.keaConfig,
          ...body.keaConfig,
        };
        statsConfigChanged = true;
      }
      if (body.supertrendConfig && typeof body.supertrendConfig === 'object') {
        botState.supertrendConfig = {
          ...botState.supertrendConfig,
          ...body.supertrendConfig,
        };
        statsConfigChanged = true;
      }
      if (body.telegramConfig && typeof body.telegramConfig === 'object') {
        botState.telegramConfig = {
          ...botState.telegramConfig,
          ...body.telegramConfig,
        };
      }
      if (statsConfigChanged) {
        cachedStats30m = null;
      }

      const payloadToSave = {
        exchange: botState.exchange,
        timeframe: botState.timeframe,
        strategyConfig: botState.strategyConfig,
        bjConfig: botState.bjConfig,
        keaConfig: botState.keaConfig,
        supertrendConfig: botState.supertrendConfig,
        dzengiTradeConfig: botState.dzengiTradeConfig,
        telegramConfig: botState.telegramConfig,
      };
      const signature = JSON.stringify(payloadToSave);

      if (uid && cachedUserConfigByUid.get(uid) !== signature) {
        cachedUserConfigByUid.set(uid, signature);
        if (canUseDb()) {
          await upsertUserBotConfig(uid, {
            ...payloadToSave,
            dzengiLogs: dzengiExecutionLogs.slice(0, 100),
            dzengiStrategyPositions: strategyPositionsRegistry.slice(0, 100),
          }).catch((err) => handleDbError('upsertUserBotConfig', err));
        }
      }

      res.json({ ok: true, lastScanAt: botState.lastScanAt });
    } catch (error: any) {
      console.error('Failed to save bot config:', error);
      res.status(500).json({ error: error.message || 'Failed to save bot config' });
    }
  });

  // Безопасный прокси-статус аккаунта Dzengi и правил авто-торговли (ключи только в process.env)
  app.get('/api/dzengi/status', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ к торговому API Dzengi ограничен владельцем' });
      }
      await hydrateStateFromDbOnce();
      const { configured, demo } = isDzengiTradingConfigured();
      let account = null;
      let positions: any[] = [];
      let accountError: string | null = null;

      if (configured) {
        try {
          const [acc, pos] = await Promise.all([
            fetchDzengiAccountSummary(),
            fetchDzengiOpenPositions().catch(() => []),
          ]);
          account = acc;
          positions = pos;
          await syncKnownDzengiPositions(pos);
          await syncDzengiClosedHistoryIntoLogs();
        } catch (err: any) {
          accountError = err?.message || 'Не удалось получить баланс аккаунта Dzengi';
        }
      }

      res.json({
        configured,
        demo,
        config: botState.dzengiTradeConfig,
        logs: dzengiExecutionLogs.slice(0, 100),
        closedTradesVersion: dzengiClosedTradesVersion,
        closedTradesCount: dzengiClosedTradesMap.size,
        account,
        positions,
        accountError,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to load Dzengi status' });
    }
  });

  // Полная история закрытых сделок из таблицы БД dzengi_closed_trades (ETag + pre-gzipped кэш)
  app.get('/api/dzengi/closed-trades', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      await hydrateStateFromDbOnce();
      const cache = getDzengiClosedTradesCache();
      res.setHeader('ETag', cache.etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('Vary', 'Accept-Encoding');
      if (req.headers['if-none-match'] === cache.etag) {
        return res.status(304).end();
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const acceptEncoding = String(req.headers['accept-encoding'] || '');
      if (acceptEncoding.includes('gzip')) {
        res.setHeader('Content-Encoding', 'gzip');
        return res.status(200).send(cache.gzip);
      }
      return res.status(200).send(zlib.gunzipSync(cache.gzip));
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to load closed trades' });
    }
  });

  // Принудительная догрузка глубокой истории с Dzengi API в БД (без удаления старых записей)
  app.post('/api/dzengi/closed-trades/sync', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      await hydrateStateFromDbOnce();
      const addedCount = await syncDzengiClosedHistoryIntoLogs(true, 500);
      res.json({
        ok: true,
        addedCount,
        version: dzengiClosedTradesVersion,
        totalCount: dzengiClosedTradesMap.size,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to sync closed trades' });
    }
  });

  app.get('/api/dzengi/leverage-settings', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const sym = String(req.query.symbol || 'BTCUSDT') as CryptoSymbol;
      if (!CRYPTO_ASSETS.some((a) => a.symbol === sym)) {
        return res.status(400).json({ error: 'Неподдерживаемый инструмент' });
      }
      const mode = req.query.marketMode === 'SPOT' ? 'SPOT' : 'LEVERAGE';
      const resolved = resolveDzengiOrderSymbol(sym, mode);
      if (!resolved) {
        return res.json({ tradable: false, values: [] });
      }
      const { configured } = isDzengiTradingConfigured();
      const settings =
        configured && resolved.effectiveMode === 'LEVERAGE'
          ? await fetchDzengiLeverageSettings(resolved.dzengiSymbol)
          : { values: resolved.effectiveMode === 'LEVERAGE' ? [2, 5, 10, 20] : [1] };

      res.json({
        tradable: true,
        dzengiSymbol: resolved.dzengiSymbol,
        marketMode: resolved.effectiveMode,
        values:
          settings.values.length > 0
            ? settings.values
            : resolved.effectiveMode === 'LEVERAGE'
            ? [2, 5, 10, 20]
            : [1],
        currentValue: settings.currentValue,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to load leverage settings' });
    }
  });

  app.post('/api/dzengi/config', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      const uid = req.user?.uid;
      const prevRules = botState.dzengiTradeConfig.rules || [];
      const nextConfig = sanitizeDzengiTradeConfig(
        req.body,
        botState.dzengiTradeConfig
      );

      // Проверяем PF > 1 только для новых, изменённых или повторно включённых правил,
      // чтобы не блокировать изменение общих настроек или отключение уже существующих правил
      const rulesToValidate = nextConfig.rules.filter((rule) => {
        const prev = prevRules.find(
          (p) => p.symbol === rule.symbol && p.strategyId === rule.strategyId
        );
        if (!prev) return true;
        if (!prev.enabled && rule.enabled) return true;
        return (
          prev.marketMode !== rule.marketMode ||
          prev.leverage !== rule.leverage ||
          prev.maxUsdPercent !== rule.maxUsdPercent ||
          prev.attachSlTp !== rule.attachSlTp ||
          prev.closeOnExitSignal !== rule.closeOnExitSignal
        );
      });

      if (rulesToValidate.length > 0) {
        const stats30m = await getCachedAll30mStats().catch(() => ({}));
        for (const rule of rulesToValidate) {
          const pf = getPairStrategyPfFromStats(stats30m, rule.symbol, rule.strategyId);
          if (pf === null || pf <= 1) {
            const pfText = pf !== null ? pf.toFixed(2) : 'нет сделок';
            return res.status(400).json({
              error: `Можно сохранять только правила с PF > 1 (${rule.symbol} · ${rule.strategyId}: сейчас ${pfText})`,
            });
          }
        }
      }

      botState.dzengiTradeConfig = nextConfig;

      const payloadToSave = {
        exchange: botState.exchange,
        timeframe: botState.timeframe,
        strategyConfig: botState.strategyConfig,
        bjConfig: botState.bjConfig,
        keaConfig: botState.keaConfig,
        supertrendConfig: botState.supertrendConfig,
        dzengiTradeConfig: botState.dzengiTradeConfig,
        telegramConfig: botState.telegramConfig,
      };
      const signature = JSON.stringify(payloadToSave);
      if (uid && cachedUserConfigByUid.get(uid) !== signature) {
        cachedUserConfigByUid.set(uid, signature);
        if (canUseDb()) {
          await upsertUserBotConfig(uid, {
            ...payloadToSave,
            dzengiLogs: dzengiExecutionLogs.slice(0, 100),
            dzengiStrategyPositions: strategyPositionsRegistry.slice(0, 100),
          }).catch((err) => handleDbError('upsertUserBotConfig', err));
        }
      }
      res.json({ ok: true, config: botState.dzengiTradeConfig });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Failed to save Dzengi config' });
    }
  });

  app.post('/api/dzengi/order', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      const body = req.body || {};
      const symbol = String(body.symbol || '') as CryptoSymbol;
      if (!CRYPTO_ASSETS.some((a) => a.symbol === symbol)) {
        return res.status(400).json({ error: 'Некорректный тикер инструмента' });
      }
      const side = body.side === 'SELL' ? 'SELL' : body.side === 'BUY' ? 'BUY' : null;
      if (!side) {
        return res.status(400).json({ error: 'Направление сделки должно быть BUY или SELL' });
      }
      const marketMode = body.marketMode === 'SPOT' ? 'SPOT' : 'LEVERAGE';
      const strategyId: StrategyId =
        body.strategyId === 'rsi_bb' ||
        body.strategyId === 'bj_bot' ||
        body.strategyId === 'kea_alpha' ||
        body.strategyId === 'supertrend'
          ? body.strategyId
          : 'bj_bot';
      const leverage = Math.max(1, Math.min(50, Math.round(Number(body.leverage) || 10)));
      const maxUsdPercent = Math.max(1, Math.min(100, Number(body.maxUsdPercent) || 10));
      const attachSlTp = body.attachSlTp !== false;
      const dryRun = body.dryRun !== false;

      // Всегда предпочитаем актуальную серверную цену, клиентскую используем только как резерв
      let price = (await fetchLatestSpotPrice(symbol).catch(() => null)) || 0;
      if (
        price <= 0 &&
        typeof body.price === 'number' &&
        Number.isFinite(body.price) &&
        body.price > 0
      ) {
        price = body.price;
      }
      if (price <= 0) {
        return res.status(400).json({ error: 'Не удалось получить текущую рыночную цену' });
      }

      const stopLoss =
        typeof body.stopLoss === 'number' && Number.isFinite(body.stopLoss) && body.stopLoss > 0
          ? body.stopLoss
          : undefined;
      const targetPrice =
        typeof body.targetPrice === 'number' &&
        Number.isFinite(body.targetPrice) &&
        body.targetPrice > 0
          ? body.targetPrice
          : undefined;

      await hydrateStateFromDbOnce();
      if (!dryRun && marketMode === 'LEVERAGE' && isDzengiTradingConfigured().configured) {
        await fetchDzengiOpenPositions()
          .then((pos) => syncKnownDzengiPositions(pos))
          .catch(() => {});
      }

      const log = await executeDzengiTradeOrder({
        symbol,
        strategyId,
        signalType: 'MANUAL',
        side,
        marketMode,
        leverage,
        maxUsdPercent,
        currentPrice: price,
        attachSlTp,
        stopLoss,
        targetPrice,
        dryRun,
        maxConcurrentExposurePercent:
          botState.dzengiTradeConfig.maxConcurrentExposurePercent || 100,
        maxSpreadPercent: botState.dzengiTradeConfig.maxSpreadPercent,
        activeStrategyPositions: getActiveStrategyPositionsForOrder(dryRun),
      });
      appendDzengiLog(log);

      if (!dryRun && log.status === 'EXECUTED') {
        registerOpenedPositionFromLog(log, strategyId, symbol);
      } else if (dryRun && log.status === 'SIMULATED' && (log.price > 0 || price > 0)) {
        simulatedPositionsByKey.set(`${symbol}:${strategyId}`, {
          side: side === 'SELL' ? 'SHORT' : 'LONG',
          entryPrice: log.price > 0 ? log.price : price,
          leverage: log.leverage,
          marginUsd: log.marginUsd,
          quantity: log.quantity,
          dzengiSymbol: log.dzengiSymbol,
          stopLoss: log.stopLoss ?? null,
          takeProfit: log.takeProfit ?? null,
          breakevenMoved: false,
        });
      }

      res.json({ ok: log.status === 'EXECUTED' || log.status === 'SIMULATED', log });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Ошибка выполнения ордера Dzengi' });
    }
  });

  app.post('/api/dzengi/close-position', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      const positionId = String(req.body?.positionId || '').trim();
      if (!positionId || positionId.length > 80) {
        return res.status(400).json({ error: 'Некорректный positionId' });
      }

      let pos = knownDzengiPositions.get(positionId);
      if (!pos) {
        const list = await fetchDzengiOpenPositions().catch(() => []);
        pos = list.find((p) => p.positionId === positionId);
      }

      const trackedPos = strategyPositionsRegistry.find((r) => r.positionId === positionId);
      const startedAt = Date.now();
      markClosedPositionId(positionId);
      const closed = await closeDzengiPositionById(positionId, pos?.accountId);
      if (!closed.ok) {
        return res.status(400).json({ ok: false, error: closed.error });
      }
      unregisterClosedPositionId(positionId);

      let closeLog: DzengiTradeExecutionLog | undefined;
      if (pos) {
        let fallbackPx = pos.currentPrice || 0;
        if (fallbackPx <= 0 && pos.appSymbol) {
          fallbackPx =
            (await fetchLatestSpotPrice(pos.appSymbol).catch(() => null)) || pos.openPrice;
        }
        const settled = await resolveDzengiCloseSettlement({
          positionId,
          symbol: pos.symbol,
          side: pos.side,
          openPrice: pos.openPrice,
          quantity: pos.quantity,
          orderRes: closed.result,
          fallbackClosePrice: fallbackPx || pos.openPrice,
          fallbackProfit: pos.unrealizedPnl,
          startedAt,
          waitForSettlement: true,
        });

        closeLog = createDzengiCloseLogFromPosition({
          position: pos,
          closePrice: settled.closePrice,
          realizedProfit: settled.realizedProfit,
          grossProfit: settled.grossProfit,
          feeUsd: settled.feeUsd,
          exchangeSynced: settled.exchangeSynced,
          strategyId: trackedPos?.strategyId || pos.strategyId || 'bj_bot',
          signalType: 'MANUAL CLOSE',
          status: 'EXECUTED',
        });
        appendDzengiLog(closeLog);
        knownDzengiPositions.delete(positionId);
        scheduleDzengiHistoryRefresh();
      }

      res.json({ ok: true, result: closed.result, log: closeLog });
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Ошибка закрытия позиции Dzengi' });
    }
  });

  // Отметка сигнала как отправленного (только для владельца)
  app.post('/api/bot/mark-sent', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!isDzengiOwnerAllowed(req)) {
        return res.status(403).json({ error: 'Доступ ограничен владельцем аккаунта' });
      }
      const { signalId, symbol, strategyName, signalType, price, candleTimestamp } =
        req.body || {};
      if (typeof signalId === 'string' && signalId.length > 0) {
        rememberSignalId(signalId);
        if (canUseDb()) {
          await markSignalSentInDb({
            id: signalId,
            symbol: (symbol || 'BTCUSDT') as CryptoSymbol,
            strategyName:
              strategyName === 'Bj Bot'
                ? 'Bj Bot'
                : strategyName === 'KEA-30m'
                ? 'KEA-30m'
                : strategyName === 'SuperTrend'
                ? 'SuperTrend'
                : 'RSI+BB',
            type: signalType || 'OVERSOLD_BUY',
            price: Number(price) || 0,
            candleTimestamp: Number(candleTimestamp) || Date.now(),
          }).catch((err) => handleDbError('markSignalSentInDb', err));
        }
      }
      res.json({ ok: true });
    } catch (error: any) {
      console.error('Failed to mark signal sent:', error);
      res.status(500).json({ error: error.message || 'Failed to mark signal sent' });
    }
  });

  // Единая статистика 30м (Cloud SQL архив + свежие закрытые 30м сделки, идентичная для сайта и Telegram-бота)
  app.get('/api/stats/30m', async (req, res) => {
    try {
      const payload = await getCachedAll30mStatsPayload();
      res.setHeader('ETag', payload.etag);
      res.setHeader('Cache-Control', 'no-cache');
      const ifNoneMatch = req.headers['if-none-match'];
      if (typeof ifNoneMatch === 'string' && ifNoneMatch.includes(payload.etagHash)) {
        return res.status(304).end();
      }
      res.setHeader('Vary', 'Accept-Encoding');
      const acceptEnc = String(req.headers['accept-encoding'] || '');
      if (acceptEnc.includes('gzip')) {
        res.setHeader('Content-Encoding', 'gzip');
        return res.type('application/json').send(payload.gzip);
      }
      return res.type('application/json').send(zlib.gunzipSync(payload.gzip));
    } catch (error: any) {
      console.error('Failed to fetch 30m trade statistics:', error);
      res
        .status(500)
        .json({ error: error.message || 'Failed to fetch 30m trade statistics' });
    }
  });

  const distPath = path.join(__dirname, 'dist');
  const isProd =
    (process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER)) &&
    fs.existsSync(path.join(distPath, 'index.html'));

  if (isProd) {
    app.use(
      express.static(distPath, {
        maxAge: '30d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  let tgUpdateOffset = 0;
  let isPollingTg = false;
  let tgConflictBackoffUntil = 0;

  async function pollServerTelegramUpdates(): Promise<void> {
    if (isPollingTg || Date.now() < tgConflictBackoffUntil) return;
    await hydrateStateFromDbOnce();
    const token = botState.telegramConfig.botToken.trim();
    if (!token) return;

    isPollingTg = true;
    try {
      const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${tgUpdateOffset}&timeout=0&allowed_updates=${encodeURIComponent(
        JSON.stringify(['message', 'callback_query'])
      )}`;
      const res = await fetch(url);
      if (res.status === 409) {
        tgConflictBackoffUntil = Date.now() + 20000;
        return;
      }
      const data = await res.json();
      if (res.ok && data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          if (typeof update.update_id === 'number') {
            tgUpdateOffset = Math.max(tgUpdateOffset, update.update_id + 1);
          }
          await processTelegramBotUpdate(
            update,
            token,
            botState.exchange,
            botState.strategyConfig,
            botState.bjConfig,
            {
              getPairStats30m: async (sym) => {
                const all = await getCachedAll30mStats();
                if (all[sym]) return all[sym]!;
                return computeReconciledPairStats30m(sym);
              },
              getAllSummary30m: async () => {
                const all = await getCachedAll30mStats();
                return CRYPTO_ASSETS.map((a) => {
                  const entry = all[a.symbol];
                  return {
                    rsi:
                      entry?.rsi_bb ||
                      evaluateStrategyStats(
                        [],
                        botState.strategyConfig,
                        botState.bjConfig,
                        a.symbol,
                        'rsi_bb',
                        '30m',
                        undefined,
                        botState.keaConfig,
                        botState.supertrendConfig
                      ),
                    bj:
                      entry?.bj_bot ||
                      evaluateStrategyStats(
                        [],
                        botState.strategyConfig,
                        botState.bjConfig,
                        a.symbol,
                        'bj_bot',
                        '30m',
                        undefined,
                        botState.keaConfig,
                        botState.supertrendConfig
                      ),
                    kea:
                      entry?.kea_alpha ||
                      evaluateStrategyStats(
                        [],
                        botState.strategyConfig,
                        botState.bjConfig,
                        a.symbol,
                        'kea_alpha',
                        '30m',
                        undefined,
                        botState.keaConfig,
                        botState.supertrendConfig
                      ),
                    st:
                      entry?.supertrend ||
                      evaluateStrategyStats(
                        [],
                        botState.strategyConfig,
                        botState.bjConfig,
                        a.symbol,
                        'supertrend',
                        '30m',
                        undefined,
                        botState.keaConfig,
                        botState.supertrendConfig
                      ),
                  };
                });
              },
              getMarketOverview4h: async () => {
                return Promise.all(
                  CRYPTO_ASSETS.map(async (asset) => {
                    const [t4h, m30] = await Promise.all([
                      getCached4hTrend(asset.symbol, botState.exchange),
                      fetchHistoricalCandles(botState.exchange, '30m', 60, asset.symbol),
                    ]);
                    const inds = computeIndicators(m30.candles, {
                      rsiPeriod: botState.strategyConfig.rsiPeriod,
                      bbPeriod: botState.strategyConfig.bbPeriod,
                      bbStdDev: botState.strategyConfig.bbStdDev,
                    }).indicators;
                    const lastInd = inds[inds.length - 1];
                    const lastPrice =
                      m30.candles[m30.candles.length - 1]?.close ||
                      t4h.latest.price ||
                      asset.seedPrice;
                    return {
                      symbol: asset.symbol,
                      baseAsset: asset.baseAsset,
                      price: lastPrice,
                      trend4h: t4h.latest,
                      rsi30m: lastInd?.rsi ?? 50,
                      bbWidth30m: lastInd?.bbWidth ?? 3.5,
                    };
                  })
                );
              },
              getTelegramConfig: () => botState.telegramConfig,
              updateTelegramConfig: async (patch) => {
                botState.telegramConfig = {
                  ...botState.telegramConfig,
                  ...patch,
                };
                if (canUseDb()) {
                  await updateLatestTelegramConfigInDb(botState.telegramConfig).catch(
                    (err) => handleDbError('updateLatestTelegramConfigInDb', err)
                  );
                }
                return botState.telegramConfig;
              },
            },
            botState.keaConfig,
            botState.supertrendConfig
          );
        }
      }
    } catch {
      // ignore transient network errors
    } finally {
      isPollingTg = false;
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
    // Запускаем круглосуточный фоновый опрос после старта сервера (без eager probes при загрузке модуля)
    runServerMarketScan();
    setInterval(runServerMarketScan, SERVER_SCAN_INTERVAL_MS);
    setInterval(pollServerTelegramUpdates, 2500);
    setInterval(runSentSignalsCleanupIfNeeded, SENT_SIGNALS_CLEANUP_INTERVAL_MS);
  });
}

startServer();
