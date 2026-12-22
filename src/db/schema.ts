/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type {
  BjBotConfig,
  RsiBbStrategyConfig,
  TelegramConfig,
} from '../types/crypto.ts';

// Таблица пользователей (привязка к Firebase Auth UID)
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Таблица настроек торговых стратегий и Telegram-бота пользователя
export const botConfigs = pgTable('bot_configs', {
  id: serial('id').primaryKey(),
  userUid: text('user_uid')
    .references(() => users.uid)
    .notNull()
    .unique(),
  exchange: text('exchange').notNull().default('binance'),
  timeframe: text('timeframe').notNull().default('30m'),
  strategyConfig: jsonb('strategy_config').$type<RsiBbStrategyConfig>().notNull(),
  bjConfig: jsonb('bj_config').$type<BjBotConfig>().notNull(),
  telegramConfig: jsonb('telegram_config').$type<TelegramConfig>().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// Таблица завершенных сделок (интервал 30 мин) для каждой валюты и стратегии
export const trades = pgTable(
  'trades',
  {
    id: serial('id').primaryKey(),
    tradeKey: text('trade_key').notNull().unique(),
    symbol: text('symbol').notNull(),
    baseAsset: text('base_asset').notNull(),
    strategyId: text('strategy_id').notNull(), // 'rsi_bb' | 'bj_bot'
    timeframe: text('timeframe').notNull().default('30m'),
    direction: text('direction').notNull(), // 'LONG' | 'SHORT'
    entryTimestamp: bigint('entry_timestamp', { mode: 'number' }).notNull(),
    exitTimestamp: bigint('exit_timestamp', { mode: 'number' }).notNull(),
    entryPrice: doublePrecision('entry_price').notNull(),
    exitPrice: doublePrecision('exit_price').notNull(),
    stopPrice: doublePrecision('stop_price'),
    targetPrice: doublePrecision('target_price'),
    pnlPercent: doublePrecision('pnl_percent').notNull(),
    isWin: boolean('is_win').notNull(),
    exitReason: text('exit_reason').notNull(), // 'TP' | 'SL' | 'SIGNAL'
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('trades_symbol_strategy_exit_idx').on(
      table.symbol,
      table.strategyId,
      table.exitTimestamp
    ),
  ]
);

// Таблица архивной помесячной статистики по завершенным календарным месяцам
export const monthlyStats = pgTable(
  'monthly_stats',
  {
    id: serial('id').primaryKey(),
    summaryKey: text('summary_key').notNull().unique(), // 'YYYY-MM:SYMBOL:STRATEGY:30m'
    monthKey: text('month_key').notNull(), // 'YYYY-MM'
    monthLabel: text('month_label').notNull(),
    symbol: text('symbol').notNull(),
    baseAsset: text('base_asset').notNull(),
    strategyId: text('strategy_id').notNull(),
    timeframe: text('timeframe').notNull().default('30m'),
    totalTrades: integer('total_trades').notNull(),
    winningTrades: integer('winning_trades').notNull(),
    losingTrades: integer('losing_trades').notNull(),
    winRate: doublePrecision('win_rate').notNull(),
    totalPnlPercent: doublePrecision('total_pnl_percent').notNull(),
    grossProfitPercent: doublePrecision('gross_profit_percent').notNull(),
    grossLossPercent: doublePrecision('gross_loss_percent').notNull(),
    avgWinPercent: doublePrecision('avg_win_percent').notNull(),
    avgLossPercent: doublePrecision('avg_loss_percent').notNull(),
    profitFactor: doublePrecision('profit_factor').notNull(),
    bestTradePercent: doublePrecision('best_trade_percent').notNull(),
    worstTradePercent: doublePrecision('worst_trade_percent').notNull(),
    periodStartTimestamp: bigint('period_start_timestamp', { mode: 'number' }).notNull(),
    periodEndTimestamp: bigint('period_end_timestamp', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('monthly_stats_month_sym_strat_idx').on(
      table.monthKey,
      table.symbol,
      table.strategyId
    ),
  ]
);

// Таблица отправленных Telegram-сигналов (защита от дубликатов при перезапуске Render)
export const sentSignals = pgTable('sent_signals', {
  id: serial('id').primaryKey(),
  signalId: text('signal_id').notNull().unique(),
  symbol: text('symbol').notNull(),
  strategyName: text('strategy_name').notNull(),
  signalType: text('signal_type').notNull(),
  price: doublePrecision('price').notNull(),
  candleTimestamp: bigint('candle_timestamp', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Таблица всех закрытых сделок Dzengi (полная история для графика доходности и статистики, не вытесняется лимитом журнала ордеров)
export const dzengiClosedTrades = pgTable(
  'dzengi_closed_trades',
  {
    id: serial('id').primaryKey(),
    tradeKey: text('trade_key').notNull().unique(),
    positionId: text('position_id'),
    timestamp: bigint('timestamp', { mode: 'number' }).notNull(),
    symbol: text('symbol').notNull(),
    dzengiSymbol: text('dzengi_symbol').notNull(),
    strategyId: text('strategy_id').notNull(),
    action: text('action').notNull(), // 'CLOSE' | 'PARTIAL_TP'
    status: text('status').notNull(), // 'EXECUTED' | 'SIMULATED'
    signalType: text('signal_type').notNull(),
    marketMode: text('market_mode').notNull().default('LEVERAGE'),
    leverage: doublePrecision('leverage').notNull().default(1),
    quantity: doublePrecision('quantity').notNull().default(0),
    marginUsd: doublePrecision('margin_usd').notNull().default(0),
    entryPrice: doublePrecision('entry_price'),
    exitPrice: doublePrecision('exit_price'),
    priceChangePercent: doublePrecision('price_change_percent'),
    pnlPercent: doublePrecision('pnl_percent'),
    pnlUsd: doublePrecision('pnl_usd'),
    grossPnlUsd: doublePrecision('gross_pnl_usd'),
    feeUsd: doublePrecision('fee_usd'),
    exchangeSynced: boolean('exchange_synced').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('dzengi_closed_trades_ts_idx').on(table.timestamp),
    index('dzengi_closed_trades_pos_idx').on(table.positionId),
  ]
);

export const usersRelations = relations(users, ({ one }) => ({
  botConfig: one(botConfigs, {
    fields: [users.uid],
    references: [botConfigs.userUid],
  }),
}));

export const botConfigsRelations = relations(botConfigs, ({ one }) => ({
  owner: one(users, {
    fields: [botConfigs.userUid],
    references: [users.uid],
  }),
}));
