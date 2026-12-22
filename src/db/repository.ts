/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { and, asc, desc, eq, gte, like, lt, sql } from 'drizzle-orm';
import { createPool, db, isDatabaseConfigured } from './index.ts';
import { botConfigs, dzengiClosedTrades, monthlyStats, sentSignals, trades } from './schema.ts';
import {
  BjBotConfig,
  CompletedTradeRecord,
  CRYPTO_ASSETS,
  CryptoSymbol,
  DEFAULT_DZENGI_TRADE_CONFIG,
  DzengiAutoTradeConfig,
  DzengiStrategyPositionRecord,
  DzengiTradeExecutionLog,
  ExchangeId,
  KeaConfig,
  MonthlyArchiveSummary,
  RsiBbStrategyConfig,
  StrategyId,
  StrategyPairStats,
  StrategySignalEvent,
  SuperTrendConfig,
  TelegramConfig,
  TimeframeId,
} from '../types/crypto.ts';
import { DEFAULT_KEA_CONFIG } from '../math/keaAlpha.ts';
import { DEFAULT_SUPERTREND_CONFIG } from '../math/supertrend.ts';
import { combineArchivesAndTrades, getMonthKeyFromTs } from '../math/strategyStats.ts';

let monthlyStatsTableEnsured = false;

export async function ensureMonthlyStatsTable(): Promise<boolean> {
  if (monthlyStatsTableEnsured) return true;
  if (!isDatabaseConfigured()) return false;
  const pool = createPool();
  try {
    const check = await pool.query(`SELECT to_regclass('public.monthly_stats') AS reg`);
    if (check.rows?.[0]?.reg) {
      monthlyStatsTableEnsured = true;
      return true;
    }
  } catch {
    // ignore check error and try creation below
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS monthly_stats (
        id SERIAL PRIMARY KEY,
        summary_key TEXT NOT NULL UNIQUE,
        month_key TEXT NOT NULL,
        month_label TEXT NOT NULL,
        symbol TEXT NOT NULL,
        base_asset TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        timeframe TEXT NOT NULL DEFAULT '30m',
        total_trades INTEGER NOT NULL,
        winning_trades INTEGER NOT NULL,
        losing_trades INTEGER NOT NULL,
        win_rate DOUBLE PRECISION NOT NULL,
        total_pnl_percent DOUBLE PRECISION NOT NULL,
        gross_profit_percent DOUBLE PRECISION NOT NULL,
        gross_loss_percent DOUBLE PRECISION NOT NULL,
        avg_win_percent DOUBLE PRECISION NOT NULL,
        avg_loss_percent DOUBLE PRECISION NOT NULL,
        profit_factor DOUBLE PRECISION NOT NULL,
        best_trade_percent DOUBLE PRECISION NOT NULL,
        worst_trade_percent DOUBLE PRECISION NOT NULL,
        period_start_timestamp BIGINT NOT NULL,
        period_end_timestamp BIGINT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS monthly_stats_month_sym_strat_idx
        ON monthly_stats (month_key, symbol, strategy_id);
    `);
    monthlyStatsTableEnsured = true;
    return true;
  } catch {
    // Пользователь БД без прав DDL на schema public: продолжаем работу по таблице trades без падения
    return false;
  }
}

function mapMonthlyArchiveRow(
  r: typeof monthlyStats.$inferSelect
): MonthlyArchiveSummary {
  return {
    monthKey: r.monthKey,
    monthLabel: r.monthLabel,
    totalTrades: Number(r.totalTrades),
    winningTrades: Number(r.winningTrades),
    losingTrades: Number(r.losingTrades),
    winRate: Number(r.winRate),
    totalPnlPercent: Number(r.totalPnlPercent),
    grossProfitPercent: Number(r.grossProfitPercent),
    grossLossPercent: Number(r.grossLossPercent),
    avgWinPercent: Number(r.avgWinPercent),
    avgLossPercent: Number(r.avgLossPercent),
    profitFactor: Number(r.profitFactor),
    bestTradePercent: Number(r.bestTradePercent),
    worstTradePercent: Number(r.worstTradePercent),
    periodStartTimestamp: Number(r.periodStartTimestamp),
    periodEndTimestamp: Number(r.periodEndTimestamp),
  };
}

export interface PersistedBotConfigPayload {
  exchange: ExchangeId;
  timeframe: TimeframeId;
  strategyConfig: RsiBbStrategyConfig;
  bjConfig: BjBotConfig;
  keaConfig?: KeaConfig;
  supertrendConfig?: SuperTrendConfig;
  dzengiTradeConfig?: DzengiAutoTradeConfig;
  dzengiLogs?: DzengiTradeExecutionLog[];
  dzengiStrategyPositions?: DzengiStrategyPositionRecord[];
  telegramConfig: TelegramConfig;
}

function summarizeTradeRows(
  symbol: CryptoSymbol,
  strategyId: StrategyId,
  rows: (typeof trades.$inferSelect)[],
  archives: MonthlyArchiveSummary[] = []
): StrategyPairStats {
  const mappedDesc: CompletedTradeRecord[] = rows.map((r) => ({
    id: r.tradeKey,
    symbol: r.symbol as CryptoSymbol,
    baseAsset: r.baseAsset,
    strategyId: r.strategyId as StrategyId,
    direction: r.direction as 'LONG' | 'SHORT',
    entryTimestamp: Number(r.entryTimestamp),
    exitTimestamp: Number(r.exitTimestamp),
    entryPrice: Number(r.entryPrice),
    exitPrice: Number(r.exitPrice),
    stopPrice: r.stopPrice !== null ? Number(r.stopPrice) : undefined,
    targetPrice: r.targetPrice !== null ? Number(r.targetPrice) : undefined,
    pnlPercent: Number(r.pnlPercent),
    isWin: Boolean(r.isWin),
    exitReason: r.exitReason as 'TP' | 'SL' | 'SIGNAL',
  }));

  const allAsc = [...mappedDesc].reverse();
  const combined = combineArchivesAndTrades(
    symbol,
    strategyId,
    '30m',
    archives,
    allAsc,
    archives.length > 0 ? { allMonthlyArchives: archives } : undefined
  );

  // Уточняем periodStartTimestamp/periodEndTimestamp по полной выборке строк (если архивы еще не все покрыли)
  let periodStartTimestamp = combined.periodStartTimestamp;
  let periodEndTimestamp = combined.periodEndTimestamp;
  for (const t of mappedDesc) {
    const sTs = t.entryTimestamp || t.exitTimestamp;
    if (sTs > 0 && (periodStartTimestamp === undefined || sTs < periodStartTimestamp)) {
      periodStartTimestamp = sTs;
    }
    if (
      t.exitTimestamp > 0 &&
      (periodEndTimestamp === undefined || t.exitTimestamp > periodEndTimestamp)
    ) {
      periodEndTimestamp = t.exitTimestamp;
    }
  }

  return {
    ...combined,
    periodStartTimestamp,
    periodEndTimestamp,
  };
}

function extractPersistedConfigs(row: typeof botConfigs.$inferSelect): PersistedBotConfigPayload {
  const rawStrategy = (row.strategyConfig || {}) as RsiBbStrategyConfig & {
    __keaConfig?: KeaConfig;
    __supertrendConfig?: SuperTrendConfig;
    __dzengiTradeConfig?: DzengiAutoTradeConfig;
    __dzengiLogs?: DzengiTradeExecutionLog[];
    __dzengiStrategyPositions?: DzengiStrategyPositionRecord[];
  };
  const {
    __keaConfig,
    __supertrendConfig,
    __dzengiTradeConfig,
    __dzengiLogs,
    __dzengiStrategyPositions,
    ...cleanStrategy
  } = rawStrategy;
  return {
    exchange: row.exchange as ExchangeId,
    timeframe: row.timeframe as TimeframeId,
    strategyConfig: cleanStrategy,
    bjConfig: row.bjConfig,
    keaConfig: __keaConfig ? { ...DEFAULT_KEA_CONFIG, ...__keaConfig } : DEFAULT_KEA_CONFIG,
    supertrendConfig: __supertrendConfig
      ? { ...DEFAULT_SUPERTREND_CONFIG, ...__supertrendConfig }
      : DEFAULT_SUPERTREND_CONFIG,
    dzengiTradeConfig: __dzengiTradeConfig
      ? { ...DEFAULT_DZENGI_TRADE_CONFIG, ...__dzengiTradeConfig }
      : DEFAULT_DZENGI_TRADE_CONFIG,
    dzengiLogs: Array.isArray(__dzengiLogs) ? __dzengiLogs.slice(0, 100) : [],
    dzengiStrategyPositions: Array.isArray(__dzengiStrategyPositions)
      ? __dzengiStrategyPositions.slice(0, 100)
      : [],
    telegramConfig: row.telegramConfig,
  };
}

export async function getUserBotConfig(
  userUid: string
): Promise<PersistedBotConfigPayload | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const rows = await db
      .select()
      .from(botConfigs)
      .where(eq(botConfigs.userUid, userUid))
      .limit(1);

    if (rows.length === 0) return null;
    return extractPersistedConfigs(rows[0]);
  } catch (error) {
    console.error('Database query failed (getUserBotConfig):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function getLatestBotConfig(): Promise<PersistedBotConfigPayload | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const rows = await db
      .select()
      .from(botConfigs)
      .orderBy(desc(botConfigs.updatedAt))
      .limit(1);

    if (rows.length === 0) return null;
    return extractPersistedConfigs(rows[0]);
  } catch (error) {
    console.error('Database query failed (getLatestBotConfig):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function upsertUserBotConfig(
  userUid: string,
  payload: PersistedBotConfigPayload
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const packedStrategyConfig = {
      ...payload.strategyConfig,
      ...(payload.keaConfig ? { __keaConfig: payload.keaConfig } : {}),
      ...(payload.supertrendConfig ? { __supertrendConfig: payload.supertrendConfig } : {}),
      ...(payload.dzengiTradeConfig ? { __dzengiTradeConfig: payload.dzengiTradeConfig } : {}),
      ...(Array.isArray(payload.dzengiLogs) && payload.dzengiLogs.length > 0
        ? { __dzengiLogs: payload.dzengiLogs.slice(0, 100) }
        : {}),
      ...(Array.isArray(payload.dzengiStrategyPositions) && payload.dzengiStrategyPositions.length > 0
        ? { __dzengiStrategyPositions: payload.dzengiStrategyPositions.slice(0, 100) }
        : {}),
    } as RsiBbStrategyConfig;

    await db
      .insert(botConfigs)
      .values({
        userUid,
        exchange: payload.exchange,
        timeframe: payload.timeframe,
        strategyConfig: packedStrategyConfig,
        bjConfig: payload.bjConfig,
        telegramConfig: payload.telegramConfig,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: botConfigs.userUid,
        set: {
          exchange: payload.exchange,
          timeframe: payload.timeframe,
          strategyConfig: packedStrategyConfig,
          bjConfig: payload.bjConfig,
          telegramConfig: payload.telegramConfig,
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    console.error('Database query failed (upsertUserBotConfig):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function saveCompletedTrades30m(
  records: CompletedTradeRecord[]
): Promise<void> {
  const validRecords = records.filter(
    (t) => !(t.strategyId === 'kea_alpha' && !t.id.startsWith('kea3-'))
  );
  if (!isDatabaseConfigured() || validRecords.length === 0) return;
  try {
    const values = validRecords.map((t) => ({
      tradeKey: t.id,
      symbol: t.symbol,
      baseAsset: t.baseAsset,
      strategyId: t.strategyId,
      timeframe: '30m',
      direction: t.direction,
      entryTimestamp: t.entryTimestamp,
      exitTimestamp: t.exitTimestamp,
      entryPrice: t.entryPrice,
      exitPrice: t.exitPrice,
      stopPrice: t.stopPrice ?? null,
      targetPrice: t.targetPrice ?? null,
      pnlPercent: t.pnlPercent,
      isWin: t.isWin,
      exitReason: t.exitReason,
    }));

    await db
      .insert(trades)
      .values(values)
      .onConflictDoNothing({ target: trades.tradeKey });
  } catch (error) {
    console.error('Database query failed (saveCompletedTrades30m):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export type Symbol30mStatsBundle = {
  rsi_bb: StrategyPairStats;
  bj_bot: StrategyPairStats;
  kea_alpha: StrategyPairStats;
  supertrend?: StrategyPairStats;
};

/**
 * Подсчитывает и сохраняет в таблицу monthly_stats итоги по завершенным календарным месяцам.
 * Текущий (незавершенный) месяц в monthly_stats не записывается.
 */
export async function archiveClosedMonthsInDb(options?: {
  nowMs?: number;
  targetMonthKeys?: string[];
  forcePrevMonth?: boolean;
}): Promise<number> {
  if (!isDatabaseConfigured()) return 0;
  const hasTable = await ensureMonthlyStatsTable();
  if (!hasTable) return 0;

  const nowMs = options?.nowMs ?? Date.now();
  const nowDate = new Date(nowMs);
  const currentMonthStartTs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    1,
    0,
    0,
    0,
    0
  ).getTime();
  const currentMonthKey = getMonthKeyFromTs(currentMonthStartTs);
  const prevMonthStartTs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - 1,
    1,
    0,
    0,
    0,
    0
  ).getTime();
  const prevMonthKey = getMonthKeyFromTs(prevMonthStartTs);

  const existingMonthRows = await db
    .selectDistinct({ monthKey: monthlyStats.monthKey })
    .from(monthlyStats);
  const existingMonthKeys = new Set(existingMonthRows.map((r) => r.monthKey));

  let closedTradeRows: (typeof trades.$inferSelect)[] = [];
  const requestedTargets = (options?.targetMonthKeys || []).filter(
    (k) => k < currentMonthKey
  );

  if (requestedTargets.length > 0) {
    // Загружаем только минимально нужный диапазон по переданным закрытым месяцам
    const sortedTargets = [...requestedTargets].sort();
    const [sy, sm] = sortedTargets[0].split('-').map(Number);
    const [ey, em] = sortedTargets[sortedTargets.length - 1].split('-').map(Number);
    const rangeStart = new Date(sy, (sm || 1) - 1, 1, 0, 0, 0, 0).getTime();
    const rangeEnd = Math.min(
      currentMonthStartTs,
      new Date(ey, em || 1, 1, 0, 0, 0, 0).getTime()
    );
    closedTradeRows = await db
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.timeframe, '30m'),
          gte(trades.exitTimestamp, rangeStart),
          lt(trades.exitTimestamp, rangeEnd)
        )
      );
  } else if (existingMonthKeys.size === 0) {
    // Первичная архивация всех уже завершенных месяцев из таблицы trades
    closedTradeRows = await db
      .select()
      .from(trades)
      .where(and(eq(trades.timeframe, '30m'), lt(trades.exitTimestamp, currentMonthStartTs)));
  } else if (!existingMonthKeys.has(prevMonthKey) || options?.forcePrevMonth) {
    // Обновляем только прошлый завершившийся месяц
    closedTradeRows = await db
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.timeframe, '30m'),
          gte(trades.exitTimestamp, prevMonthStartTs),
          lt(trades.exitTimestamp, currentMonthStartTs)
        )
      );
  } else {
    return 0;
  }

  if (closedTradeRows.length === 0) {
    return 0;
  }

  const buckets = new Map<string, (typeof trades.$inferSelect)[]>();
  for (const r of closedTradeRows) {
    if (r.strategyId === 'kea_alpha' && !r.tradeKey.startsWith('kea3-')) {
      continue;
    }
    const exitTs = Number(r.exitTimestamp);
    if (!Number.isFinite(exitTs) || exitTs >= currentMonthStartTs) {
      continue;
    }
    const monthKey = getMonthKeyFromTs(exitTs);
    if (requestedTargets.length > 0 && !requestedTargets.includes(monthKey)) {
      continue;
    }
    const key = `${monthKey}:${r.symbol}:${r.strategyId}`;
    const arr = buckets.get(key);
    if (arr) {
      arr.push(r);
    } else {
      buckets.set(key, [r]);
    }
  }

  if (buckets.size === 0) {
    return 0;
  }

  const valuesToUpsert: Array<typeof monthlyStats.$inferInsert> = [];
  for (const [key, list] of buckets.entries()) {
    const [monthKey, symbol, strategyId] = key.split(':');
    const [yStr, mStr] = monthKey.split('-');
    const monthDate = new Date(Number(yStr), (Number(mStr) || 1) - 1, 1);
    const rawLabel = monthDate.toLocaleDateString('ru-RU', {
      month: 'long',
      year: 'numeric',
    });
    const monthLabel = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
    const asset = CRYPTO_ASSETS.find((a) => a.symbol === symbol);
    const baseAsset = asset?.baseAsset || list[0].baseAsset;

    const totalTrades = list.length;
    let winningTrades = 0;
    let losingTrades = 0;
    let totalPnlPercent = 0;
    let grossProfitPercent = 0;
    let grossLossPercent = 0;
    let bestTradePercent = -Infinity;
    let worstTradePercent = Infinity;
    let periodStartTimestamp = Infinity;
    let periodEndTimestamp = 0;

    for (const r of list) {
      const pnl = Number(r.pnlPercent);
      totalPnlPercent += pnl;
      if (r.isWin) {
        winningTrades += 1;
        grossProfitPercent += pnl;
      } else {
        losingTrades += 1;
        grossLossPercent += Math.abs(pnl);
      }
      if (pnl > bestTradePercent) bestTradePercent = pnl;
      if (pnl < worstTradePercent) worstTradePercent = pnl;
      const startTs = Number(r.entryTimestamp) || Number(r.exitTimestamp);
      const exitTs = Number(r.exitTimestamp);
      if (startTs > 0 && startTs < periodStartTimestamp) periodStartTimestamp = startTs;
      if (exitTs > periodEndTimestamp) periodEndTimestamp = exitTs;
    }

    const winRate = totalTrades > 0 ? (winningTrades / totalTrades) * 100 : 0;
    const avgWinPercent = winningTrades > 0 ? grossProfitPercent / winningTrades : 0;
    const avgLossPercent = losingTrades > 0 ? -grossLossPercent / losingTrades : 0;
    const profitFactor =
      grossLossPercent > 0.0001
        ? grossProfitPercent / grossLossPercent
        : grossProfitPercent > 0
        ? 9.99
        : 0;

    valuesToUpsert.push({
      summaryKey: `${monthKey}:${symbol}:${strategyId}:30m`,
      monthKey,
      monthLabel,
      symbol,
      baseAsset,
      strategyId,
      timeframe: '30m',
      totalTrades,
      winningTrades,
      losingTrades,
      winRate,
      totalPnlPercent,
      grossProfitPercent,
      grossLossPercent,
      avgWinPercent,
      avgLossPercent,
      profitFactor,
      bestTradePercent: isFinite(bestTradePercent) ? bestTradePercent : 0,
      worstTradePercent: isFinite(worstTradePercent) ? worstTradePercent : 0,
      periodStartTimestamp: isFinite(periodStartTimestamp) ? periodStartTimestamp : 0,
      periodEndTimestamp,
    });
  }

  for (let i = 0; i < valuesToUpsert.length; i += 100) {
    const chunk = valuesToUpsert.slice(i, i + 100);
    await db
      .insert(monthlyStats)
      .values(chunk)
      .onConflictDoUpdate({
        target: monthlyStats.summaryKey,
        set: {
          monthLabel: sql`excluded.month_label`,
          totalTrades: sql`excluded.total_trades`,
          winningTrades: sql`excluded.winning_trades`,
          losingTrades: sql`excluded.losing_trades`,
          winRate: sql`excluded.win_rate`,
          totalPnlPercent: sql`excluded.total_pnl_percent`,
          grossProfitPercent: sql`excluded.gross_profit_percent`,
          grossLossPercent: sql`excluded.gross_loss_percent`,
          avgWinPercent: sql`excluded.avg_win_percent`,
          avgLossPercent: sql`excluded.avg_loss_percent`,
          profitFactor: sql`excluded.profit_factor`,
          bestTradePercent: sql`excluded.best_trade_percent`,
          worstTradePercent: sql`excluded.worst_trade_percent`,
          periodStartTimestamp: sql`excluded.period_start_timestamp`,
          periodEndTimestamp: sql`excluded.period_end_timestamp`,
        },
      });
  }

  return valuesToUpsert.length;
}

export async function getAll30mStatsFromDb(): Promise<
  Partial<Record<CryptoSymbol, Symbol30mStatsBundle>>
> {
  if (!isDatabaseConfigured()) return {};
  try {
    const hasMonthlyTable = await ensureMonthlyStatsTable();

    // Параллельно берем сделки из БД и архив закрытых месяцев
    const [rows, archiveRows] = await Promise.all([
      db
        .select()
        .from(trades)
        .where(eq(trades.timeframe, '30m'))
        .orderBy(desc(trades.exitTimestamp))
        .limit(10000),
      hasMonthlyTable
        ? db
            .select()
            .from(monthlyStats)
            .where(eq(monthlyStats.timeframe, '30m'))
            .orderBy(desc(monthlyStats.monthKey))
        : Promise.resolve([]),
    ]);

    const grouped: Record<string, (typeof trades.$inferSelect)[]> = {};
    for (const r of rows) {
      if (r.strategyId === 'kea_alpha' && !r.tradeKey.startsWith('kea3-')) {
        continue;
      }
      const key = `${r.symbol}:${r.strategyId}`;
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(r);
    }

    const groupedArchives: Record<string, MonthlyArchiveSummary[]> = {};
    for (const ar of archiveRows) {
      const key = `${ar.symbol}:${ar.strategyId}`;
      if (!groupedArchives[key]) groupedArchives[key] = [];
      groupedArchives[key].push(mapMonthlyArchiveRow(ar));
    }

    const result: Partial<Record<CryptoSymbol, Symbol30mStatsBundle>> = {};

    for (const asset of CRYPTO_ASSETS) {
      const rsiRows = grouped[`${asset.symbol}:rsi_bb`] || [];
      const bjRows = grouped[`${asset.symbol}:bj_bot`] || [];
      const keaRows = grouped[`${asset.symbol}:kea_alpha`] || [];
      const stRows = grouped[`${asset.symbol}:supertrend`] || [];
      const rsiArch = groupedArchives[`${asset.symbol}:rsi_bb`] || [];
      const bjArch = groupedArchives[`${asset.symbol}:bj_bot`] || [];
      const keaArch = groupedArchives[`${asset.symbol}:kea_alpha`] || [];
      const stArch = groupedArchives[`${asset.symbol}:supertrend`] || [];

      if (
        rsiRows.length > 0 ||
        bjRows.length > 0 ||
        keaRows.length > 0 ||
        stRows.length > 0 ||
        rsiArch.length > 0 ||
        bjArch.length > 0 ||
        keaArch.length > 0 ||
        stArch.length > 0
      ) {
        result[asset.symbol] = {
          rsi_bb: summarizeTradeRows(asset.symbol, 'rsi_bb', rsiRows, rsiArch),
          bj_bot: summarizeTradeRows(asset.symbol, 'bj_bot', bjRows, bjArch),
          kea_alpha: summarizeTradeRows(asset.symbol, 'kea_alpha', keaRows, keaArch),
          supertrend: summarizeTradeRows(asset.symbol, 'supertrend', stRows, stArch),
        };
      }
    }

    return result;
  } catch (error) {
    console.error('Database query failed (getAll30mStatsFromDb):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function getPairStats30mFromDb(
  symbol: CryptoSymbol
): Promise<Symbol30mStatsBundle> {
  if (!isDatabaseConfigured()) {
    return {
      rsi_bb: summarizeTradeRows(symbol, 'rsi_bb', []),
      bj_bot: summarizeTradeRows(symbol, 'bj_bot', []),
      kea_alpha: summarizeTradeRows(symbol, 'kea_alpha', []),
      supertrend: summarizeTradeRows(symbol, 'supertrend', []),
    };
  }
  try {
    const hasMonthlyTable = await ensureMonthlyStatsTable();
    const [rsiRows, bjRows, keaRows, stRows, archRows] = await Promise.all([
      db
        .select()
        .from(trades)
        .where(
          and(
            eq(trades.symbol, symbol),
            eq(trades.strategyId, 'rsi_bb'),
            eq(trades.timeframe, '30m')
          )
        )
        .orderBy(desc(trades.exitTimestamp))
        .limit(1000),
      db
        .select()
        .from(trades)
        .where(
          and(
            eq(trades.symbol, symbol),
            eq(trades.strategyId, 'bj_bot'),
            eq(trades.timeframe, '30m')
          )
        )
        .orderBy(desc(trades.exitTimestamp))
        .limit(1000),
      db
        .select()
        .from(trades)
        .where(
          and(
            eq(trades.symbol, symbol),
            eq(trades.strategyId, 'kea_alpha'),
            eq(trades.timeframe, '30m'),
            like(trades.tradeKey, 'kea3-%')
          )
        )
        .orderBy(desc(trades.exitTimestamp))
        .limit(1000),
      db
        .select()
        .from(trades)
        .where(
          and(
            eq(trades.symbol, symbol),
            eq(trades.strategyId, 'supertrend'),
            eq(trades.timeframe, '30m')
          )
        )
        .orderBy(desc(trades.exitTimestamp))
        .limit(1000),
      hasMonthlyTable
        ? db
            .select()
            .from(monthlyStats)
            .where(and(eq(monthlyStats.symbol, symbol), eq(monthlyStats.timeframe, '30m')))
            .orderBy(desc(monthlyStats.monthKey))
        : Promise.resolve([]),
    ]);

    const rsiArch = archRows.filter((a) => a.strategyId === 'rsi_bb').map(mapMonthlyArchiveRow);
    const bjArch = archRows.filter((a) => a.strategyId === 'bj_bot').map(mapMonthlyArchiveRow);
    const keaArch = archRows.filter((a) => a.strategyId === 'kea_alpha').map(mapMonthlyArchiveRow);
    const stArch = archRows.filter((a) => a.strategyId === 'supertrend').map(mapMonthlyArchiveRow);

    return {
      rsi_bb: summarizeTradeRows(symbol, 'rsi_bb', rsiRows, rsiArch),
      bj_bot: summarizeTradeRows(symbol, 'bj_bot', bjRows, bjArch),
      kea_alpha: summarizeTradeRows(symbol, 'kea_alpha', keaRows, keaArch),
      supertrend: summarizeTradeRows(symbol, 'supertrend', stRows, stArch),
    };
  } catch (error) {
    console.error('Database query failed (getPairStats30mFromDb):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function getRecentSentSignalIds(limitCount: number = 300): Promise<string[]> {
  if (!isDatabaseConfigured()) return [];
  try {
    const rows = await db
      .select({ signalId: sentSignals.signalId })
      .from(sentSignals)
      .orderBy(desc(sentSignals.id))
      .limit(limitCount);

    return rows.map((r) => r.signalId).reverse();
  } catch (error) {
    console.error('Database query failed (getRecentSentSignalIds):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function markSignalSentInDb(
  event: Pick<
    StrategySignalEvent,
    'id' | 'symbol' | 'strategyName' | 'type' | 'price' | 'candleTimestamp'
  >
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    await db
      .insert(sentSignals)
      .values({
        signalId: event.id,
        symbol: event.symbol,
        strategyName: event.strategyName,
        signalType: event.type,
        price: event.price,
        candleTimestamp: event.candleTimestamp,
      })
      .onConflictDoNothing({ target: sentSignals.signalId });
  } catch (error) {
    console.error('Database query failed (markSignalSentInDb):', error);
    throw new Error('Database query failed. Please try again later.', {
      cause: error,
    });
  }
}

/**
 * Удаляет из sent_signals устаревшие технические ключи старше daysToKeep (по умолчанию 14 дней),
 * сохраняя таблицу trades вечной и легкой для бесплатного тарифа Neon (500 MB).
 */
export async function cleanupOldSentSignals(daysToKeep: number = 14): Promise<number> {
  if (!isDatabaseConfigured()) return 0;
  try {
    const cutoff = new Date(Date.now() - daysToKeep * 24 * 60 * 60 * 1000);
    const deleted = await db
      .delete(sentSignals)
      .where(lt(sentSignals.createdAt, cutoff))
      .returning({ id: sentSignals.id });
    return deleted.length;
  } catch (error) {
    console.error('Database query failed (cleanupOldSentSignals):', error);
    return 0;
  }
}

/**
 * Обновляет telegramConfig в самой свежей записи bot_configs при изменении фильтра прямо из Telegram-бота.
 */
export async function updateLatestTelegramConfigInDb(
  telegramConfig: TelegramConfig
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const rows = await db
      .select({ id: botConfigs.id })
      .from(botConfigs)
      .orderBy(desc(botConfigs.updatedAt))
      .limit(1);

    if (rows.length === 0) return;
    await db
      .update(botConfigs)
      .set({
        telegramConfig,
        updatedAt: new Date(),
      })
      .where(eq(botConfigs.id, rows[0].id));
  } catch (error) {
    console.error('Database query failed (updateLatestTelegramConfigInDb):', error);
  }
}

export async function updateLatestDzengiLogsInDb(
  dzengiLogs: DzengiTradeExecutionLog[]
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const rows = await db
      .select({ id: botConfigs.id, strategyConfig: botConfigs.strategyConfig })
      .from(botConfigs)
      .orderBy(desc(botConfigs.updatedAt))
      .limit(1);

    if (rows.length === 0) return;
    const prev = (rows[0].strategyConfig || {}) as RsiBbStrategyConfig & {
      __dzengiLogs?: DzengiTradeExecutionLog[];
    };
    await db
      .update(botConfigs)
      .set({
        strategyConfig: {
          ...prev,
          __dzengiLogs: dzengiLogs.slice(0, 100),
        } as RsiBbStrategyConfig,
      })
      .where(eq(botConfigs.id, rows[0].id));
  } catch (error) {
    console.error('Database query failed (updateLatestDzengiLogsInDb):', error);
  }
}

export async function updateLatestDzengiStrategyPositionsInDb(
  positions: DzengiStrategyPositionRecord[]
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const rows = await db
      .select({ id: botConfigs.id, strategyConfig: botConfigs.strategyConfig })
      .from(botConfigs)
      .orderBy(desc(botConfigs.updatedAt))
      .limit(1);

    if (rows.length === 0) return;
    const prev = (rows[0].strategyConfig || {}) as RsiBbStrategyConfig & {
      __dzengiStrategyPositions?: DzengiStrategyPositionRecord[];
    };
    await db
      .update(botConfigs)
      .set({
        strategyConfig: {
          ...prev,
          __dzengiStrategyPositions: positions.slice(0, 100),
        } as RsiBbStrategyConfig,
      })
      .where(eq(botConfigs.id, rows[0].id));
  } catch (error) {
    console.error('Database query failed (updateLatestDzengiStrategyPositionsInDb):', error);
  }
}

let dzengiClosedTradesTableEnsured = false;

export function makeDzengiClosedTradeKey(log: DzengiTradeExecutionLog): string {
  const pid = String(log.positionId || log.orderId || '').trim();
  if (log.action === 'CLOSE' && pid) {
    return `close:${pid}`;
  }
  if (log.action === 'PARTIAL_TP') {
    const tsSec = log.timestamp > 0 ? Math.floor(log.timestamp / 1000) : 0;
    const qtyKey = Number.isFinite(log.quantity) ? log.quantity.toFixed(6) : '0';
    return pid && tsSec > 0 ? `ptp:${pid}:${tsSec}:${qtyKey}` : `ptp:${log.id}`;
  }
  return `log:${log.id}`;
}

export async function ensureDzengiClosedTradesTable(): Promise<boolean> {
  if (dzengiClosedTradesTableEnsured) return true;
  if (!isDatabaseConfigured()) return false;
  const pool = createPool();
  try {
    const check = await pool.query(`SELECT to_regclass('public.dzengi_closed_trades') AS reg`);
    if (check.rows?.[0]?.reg) {
      dzengiClosedTradesTableEnsured = true;
      return true;
    }
  } catch {
    // ignore check error and try creation below
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dzengi_closed_trades (
        id SERIAL PRIMARY KEY,
        trade_key TEXT NOT NULL UNIQUE,
        position_id TEXT,
        timestamp BIGINT NOT NULL,
        symbol TEXT NOT NULL,
        dzengi_symbol TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        signal_type TEXT NOT NULL,
        market_mode TEXT NOT NULL DEFAULT 'LEVERAGE',
        leverage DOUBLE PRECISION NOT NULL DEFAULT 1,
        quantity DOUBLE PRECISION NOT NULL DEFAULT 0,
        margin_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
        entry_price DOUBLE PRECISION,
        exit_price DOUBLE PRECISION,
        price_change_percent DOUBLE PRECISION,
        pnl_percent DOUBLE PRECISION,
        pnl_usd DOUBLE PRECISION,
        gross_pnl_usd DOUBLE PRECISION,
        fee_usd DOUBLE PRECISION,
        exchange_synced BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS dzengi_closed_trades_ts_idx
        ON dzengi_closed_trades (timestamp);
      CREATE INDEX IF NOT EXISTS dzengi_closed_trades_pos_idx
        ON dzengi_closed_trades (position_id);
    `);
    dzengiClosedTradesTableEnsured = true;
    return true;
  } catch {
    return false;
  }
}

export async function loadAllDzengiClosedTradesFromDb(): Promise<DzengiTradeExecutionLog[]> {
  if (!isDatabaseConfigured()) return [];
  const ready = await ensureDzengiClosedTradesTable();
  if (!ready) return [];
  try {
    const rows = await db
      .select()
      .from(dzengiClosedTrades)
      .orderBy(asc(dzengiClosedTrades.timestamp));

    return rows.map((r) => ({
      id: r.tradeKey,
      timestamp: Number(r.timestamp),
      symbol: r.symbol as CryptoSymbol,
      dzengiSymbol: r.dzengiSymbol,
      strategyId: r.strategyId as StrategyId,
      signalType: r.signalType,
      action: (r.action === 'PARTIAL_TP' ? 'PARTIAL_TP' : 'CLOSE') as 'CLOSE' | 'PARTIAL_TP',
      side: 'CLOSE' as const,
      marketMode: (r.marketMode === 'SPOT' ? 'SPOT' : 'LEVERAGE') as 'LEVERAGE' | 'SPOT',
      leverage: Number(r.leverage) || 1,
      maxUsdPercent: 0,
      marginUsd: Number(r.marginUsd) || 0,
      notionalUsd: Number(r.quantity || 0) * Number(r.exitPrice || r.entryPrice || 0),
      quantity: Number(r.quantity) || 0,
      price: r.exitPrice ?? r.entryPrice ?? 0,
      entryPrice: typeof r.entryPrice === 'number' ? r.entryPrice : undefined,
      exitPrice: typeof r.exitPrice === 'number' ? r.exitPrice : undefined,
      priceChangePercent:
        typeof r.priceChangePercent === 'number' ? r.priceChangePercent : undefined,
      pnlPercent: typeof r.pnlPercent === 'number' ? r.pnlPercent : undefined,
      pnlUsd: typeof r.pnlUsd === 'number' ? r.pnlUsd : undefined,
      grossPnlUsd: typeof r.grossPnlUsd === 'number' ? r.grossPnlUsd : undefined,
      feeUsd: typeof r.feeUsd === 'number' ? r.feeUsd : undefined,
      exchangeSynced: Boolean(r.exchangeSynced),
      orderId: r.positionId || undefined,
      positionId: r.positionId || undefined,
      status: (r.status === 'SIMULATED' ? 'SIMULATED' : 'EXECUTED') as 'EXECUTED' | 'SIMULATED',
      message: '',
    }));
  } catch (error) {
    console.error('Database query failed (loadAllDzengiClosedTradesFromDb):', error);
    return [];
  }
}

export async function upsertDzengiClosedTradesInDb(
  items: DzengiTradeExecutionLog[]
): Promise<number> {
  if (!isDatabaseConfigured() || items.length === 0) return 0;
  const ready = await ensureDzengiClosedTradesTable();
  if (!ready) return 0;

  // Дедуплицируем внутри батча по tradeKey (PostgreSQL ON CONFLICT не допускает дубли в одном INSERT)
  const dedup = new Map<string, DzengiTradeExecutionLog>();
  for (const item of items) {
    if (item.action !== 'CLOSE' && item.action !== 'PARTIAL_TP') continue;
    if (item.status !== 'EXECUTED' && item.status !== 'SIMULATED') continue;
    if (!item.timestamp || item.timestamp <= 0) continue;
    const key = makeDzengiClosedTradeKey(item);
    dedup.set(key, item);
  }
  const values = Array.from(dedup.entries()).map(([tradeKey, item]) => ({
    tradeKey,
    positionId: item.positionId || item.orderId || null,
    timestamp: Math.round(item.timestamp),
    symbol: item.symbol,
    dzengiSymbol: item.dzengiSymbol,
    strategyId: item.strategyId,
    action: item.action,
    status: item.status,
    signalType: item.signalType,
    marketMode: item.marketMode || 'LEVERAGE',
    leverage: Number.isFinite(item.leverage) ? item.leverage : 1,
    quantity: Number.isFinite(item.quantity) ? item.quantity : 0,
    marginUsd: Number.isFinite(item.marginUsd) ? item.marginUsd : 0,
    entryPrice:
      typeof item.entryPrice === 'number' && Number.isFinite(item.entryPrice) && item.entryPrice > 0
        ? item.entryPrice
        : null,
    exitPrice:
      typeof item.exitPrice === 'number' && Number.isFinite(item.exitPrice) && item.exitPrice > 0
        ? item.exitPrice
        : null,
    priceChangePercent:
      typeof item.priceChangePercent === 'number' && Number.isFinite(item.priceChangePercent)
        ? item.priceChangePercent
        : null,
    pnlPercent:
      typeof item.pnlPercent === 'number' && Number.isFinite(item.pnlPercent)
        ? item.pnlPercent
        : null,
    pnlUsd:
      typeof item.pnlUsd === 'number' && Number.isFinite(item.pnlUsd) ? item.pnlUsd : null,
    grossPnlUsd:
      typeof item.grossPnlUsd === 'number' && Number.isFinite(item.grossPnlUsd)
        ? item.grossPnlUsd
        : null,
    feeUsd:
      typeof item.feeUsd === 'number' && Number.isFinite(item.feeUsd) ? item.feeUsd : null,
    exchangeSynced: Boolean(item.exchangeSynced),
  }));

  if (values.length === 0) return 0;

  try {
    const CHUNK = 50;
    for (let i = 0; i < values.length; i += CHUNK) {
      const slice = values.slice(i, i + CHUNK);
      await db
        .insert(dzengiClosedTrades)
        .values(slice)
        .onConflictDoUpdate({
          target: dzengiClosedTrades.tradeKey,
          set: {
            timestamp: sql`EXCLUDED.timestamp`,
            strategyId: sql`CASE WHEN ${dzengiClosedTrades.signalType} = 'Вручную / Биржа' AND EXCLUDED.signal_type <> 'Вручную / Биржа' THEN EXCLUDED.strategy_id ELSE ${dzengiClosedTrades.strategyId} END`,
            signalType: sql`CASE WHEN ${dzengiClosedTrades.signalType} = 'Вручную / Биржа' AND EXCLUDED.signal_type <> 'Вручную / Биржа' THEN EXCLUDED.signal_type ELSE ${dzengiClosedTrades.signalType} END`,
            leverage: sql`GREATEST(${dzengiClosedTrades.leverage}, EXCLUDED.leverage)`,
            quantity: sql`COALESCE(NULLIF(EXCLUDED.quantity, 0), ${dzengiClosedTrades.quantity})`,
            marginUsd: sql`COALESCE(NULLIF(EXCLUDED.margin_usd, 0), ${dzengiClosedTrades.marginUsd})`,
            entryPrice: sql`COALESCE(EXCLUDED.entry_price, ${dzengiClosedTrades.entryPrice})`,
            exitPrice: sql`COALESCE(EXCLUDED.exit_price, ${dzengiClosedTrades.exitPrice})`,
            priceChangePercent: sql`COALESCE(EXCLUDED.price_change_percent, ${dzengiClosedTrades.priceChangePercent})`,
            pnlPercent: sql`COALESCE(EXCLUDED.pnl_percent, ${dzengiClosedTrades.pnlPercent})`,
            pnlUsd: sql`COALESCE(EXCLUDED.pnl_usd, ${dzengiClosedTrades.pnlUsd})`,
            grossPnlUsd: sql`COALESCE(EXCLUDED.gross_pnl_usd, ${dzengiClosedTrades.grossPnlUsd})`,
            feeUsd: sql`COALESCE(NULLIF(EXCLUDED.fee_usd, 0), ${dzengiClosedTrades.feeUsd})`,
            exchangeSynced: sql`(${dzengiClosedTrades.exchangeSynced} OR EXCLUDED.exchange_synced)`,
          },
        });
    }
    return values.length;
  } catch (error) {
    console.error('Database query failed (upsertDzengiClosedTradesInDb):', error);
    return 0;
  }
}
