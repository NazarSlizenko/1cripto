/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export type CryptoSymbol =
  | 'BTCUSDT'
  | 'ETHUSDT'
  | 'SOLUSDT'
  | 'BNBUSDT'
  | 'XRPUSDT'
  | 'DOGEUSDT'
  | 'ADAUSDT'
  | 'AVAXUSDT'
  | 'GRAMUSDT'
  | 'SUIUSDT'
  | 'LINKUSDT'
  | 'NEARUSDT'
  | 'LTCUSDT'
  | 'BCHUSDT'
  | 'SHIBUSDT'
  | 'GOLD'
  | 'SILVER'
  | 'OIL'
  | 'NATGAS'
  | 'US500'
  | 'US100'
  | 'US30'
  | 'EURUSD';

export type AssetCategory = 'crypto' | 'commodity' | 'index' | 'forex';
export type AssetSourceExchange = 'binance' | 'dzengi';

export interface CryptoAssetInfo {
  symbol: CryptoSymbol;
  baseAsset: string;
  quoteAsset?: string;
  name: string;
  category?: AssetCategory;
  sourceExchange?: AssetSourceExchange;
  dzengiSymbol?: string;
  dzengiTradeSpot?: string;
  dzengiTradeLeverage?: string;
  coinbaseProduct: string;
  krakenPair: string;
  seedPrice: number;
  decimals: number;
}

export const CRYPTO_ASSETS: CryptoAssetInfo[] = [
  {
    symbol: 'BTCUSDT',
    baseAsset: 'BTC',
    quoteAsset: 'USDT',
    name: 'Bitcoin',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'BTC/USD',
    dzengiTradeLeverage: 'BTC/USD_LEVERAGE',
    coinbaseProduct: 'BTC-USD',
    krakenPair: 'XBTUSD',
    seedPrice: 84200,
    decimals: 2,
  },
  {
    symbol: 'ETHUSDT',
    baseAsset: 'ETH',
    quoteAsset: 'USDT',
    name: 'Ethereum',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'ETH/USD',
    dzengiTradeLeverage: 'ETH/USD_LEVERAGE',
    coinbaseProduct: 'ETH-USD',
    krakenPair: 'ETHUSD',
    seedPrice: 2680,
    decimals: 2,
  },
  {
    symbol: 'SOLUSDT',
    baseAsset: 'SOL',
    quoteAsset: 'USDT',
    name: 'Solana',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'SOL/USD',
    coinbaseProduct: 'SOL-USD',
    krakenPair: 'SOLUSD',
    seedPrice: 186,
    decimals: 2,
  },
  {
    symbol: 'BNBUSDT',
    baseAsset: 'BNB',
    quoteAsset: 'USDT',
    name: 'BNB',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'BNB/USD',
    coinbaseProduct: 'BNB-USD',
    krakenPair: 'BNBUSD',
    seedPrice: 615,
    decimals: 2,
  },
  {
    symbol: 'XRPUSDT',
    baseAsset: 'XRP',
    quoteAsset: 'USDT',
    name: 'Ripple',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'XRP/USD',
    dzengiTradeLeverage: 'XRP/USD_LEVERAGE',
    coinbaseProduct: 'XRP-USD',
    krakenPair: 'XRPUSD',
    seedPrice: 2.45,
    decimals: 4,
  },
  {
    symbol: 'DOGEUSDT',
    baseAsset: 'DOGE',
    quoteAsset: 'USDT',
    name: 'Dogecoin',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'DOGE/USD',
    coinbaseProduct: 'DOGE-USD',
    krakenPair: 'XDGUSD',
    seedPrice: 0.265,
    decimals: 4,
  },
  {
    symbol: 'ADAUSDT',
    baseAsset: 'ADA',
    quoteAsset: 'USDT',
    name: 'Cardano',
    category: 'crypto',
    sourceExchange: 'binance',
    coinbaseProduct: 'ADA-USD',
    krakenPair: 'ADAUSD',
    seedPrice: 0.785,
    decimals: 4,
  },
  {
    symbol: 'AVAXUSDT',
    baseAsset: 'AVAX',
    quoteAsset: 'USDT',
    name: 'Avalanche',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'AVAX/USD',
    coinbaseProduct: 'AVAX-USD',
    krakenPair: 'AVAXUSD',
    seedPrice: 25.4,
    decimals: 2,
  },
  {
    symbol: 'GRAMUSDT',
    baseAsset: 'GRAM',
    quoteAsset: 'USDT',
    name: 'Gram',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiSymbol: 'GRAM/USD',
    dzengiTradeSpot: 'GRAM/USD',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 0.815,
    decimals: 4,
  },
  {
    symbol: 'SUIUSDT',
    baseAsset: 'SUI',
    quoteAsset: 'USDT',
    name: 'Sui',
    category: 'crypto',
    sourceExchange: 'binance',
    coinbaseProduct: 'SUI-USD',
    krakenPair: 'SUIUSD',
    seedPrice: 0.68,
    decimals: 4,
  },
  {
    symbol: 'LINKUSDT',
    baseAsset: 'LINK',
    quoteAsset: 'USDT',
    name: 'Chainlink',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'LINK/USD',
    coinbaseProduct: 'LINK-USD',
    krakenPair: 'LINKUSD',
    seedPrice: 9.17,
    decimals: 3,
  },
  {
    symbol: 'NEARUSDT',
    baseAsset: 'NEAR',
    quoteAsset: 'USDT',
    name: 'NEAR Protocol',
    category: 'crypto',
    sourceExchange: 'binance',
    coinbaseProduct: 'NEAR-USD',
    krakenPair: 'NEARUSD',
    seedPrice: 3.3,
    decimals: 3,
  },
  {
    symbol: 'LTCUSDT',
    baseAsset: 'LTC',
    quoteAsset: 'USDT',
    name: 'Litecoin',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'LTC/USD',
    dzengiTradeLeverage: 'LTC/USD_LEVERAGE',
    coinbaseProduct: 'LTC-USD',
    krakenPair: 'LTCUSD',
    seedPrice: 84.5,
    decimals: 2,
  },
  {
    symbol: 'BCHUSDT',
    baseAsset: 'BCH',
    quoteAsset: 'USDT',
    name: 'Bitcoin Cash',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'BCH/USD',
    dzengiTradeLeverage: 'BCH/USD_LEVERAGE',
    coinbaseProduct: 'BCH-USD',
    krakenPair: 'BCHUSD',
    seedPrice: 365,
    decimals: 2,
  },
  {
    symbol: 'SHIBUSDT',
    baseAsset: 'SHIB',
    quoteAsset: 'USDT',
    name: 'Shiba Inu',
    category: 'crypto',
    sourceExchange: 'binance',
    dzengiTradeSpot: 'SHIB/USD',
    dzengiTradeLeverage: 'SHIB/USD_LEVERAGE',
    coinbaseProduct: 'SHIB-USD',
    krakenPair: 'SHIBUSD',
    seedPrice: 0.000014,
    decimals: 8,
  },
  {
    symbol: 'GOLD',
    baseAsset: 'GOLD',
    quoteAsset: 'USD',
    name: 'Gold',
    category: 'commodity',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'Gold',
    dzengiTradeSpot: 'Gold',
    dzengiTradeLeverage: 'Gold.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 3560,
    decimals: 2,
  },
  {
    symbol: 'SILVER',
    baseAsset: 'SILVER',
    quoteAsset: 'USD',
    name: 'Silver',
    category: 'commodity',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'Silver',
    dzengiTradeSpot: 'Silver',
    dzengiTradeLeverage: 'Silver.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 42.2,
    decimals: 3,
  },
  {
    symbol: 'OIL',
    baseAsset: 'OIL',
    quoteAsset: 'USD',
    name: 'Crude Oil WTI',
    category: 'commodity',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'Oil - Crude.',
    dzengiTradeLeverage: 'Oil - Crude.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 82.5,
    decimals: 2,
  },
  {
    symbol: 'NATGAS',
    baseAsset: 'GAS',
    quoteAsset: 'USD',
    name: 'Natural Gas',
    category: 'commodity',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'Natural Gas.',
    dzengiTradeLeverage: 'Natural Gas.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 2.8,
    decimals: 3,
  },
  {
    symbol: 'US500',
    baseAsset: 'US500',
    quoteAsset: 'USD',
    name: 'S&P 500',
    category: 'index',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'US500',
    dzengiTradeSpot: 'US500',
    dzengiTradeLeverage: 'US500.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 7340,
    decimals: 2,
  },
  {
    symbol: 'US100',
    baseAsset: 'US100',
    quoteAsset: 'USD',
    name: 'Nasdaq 100',
    category: 'index',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'US100',
    dzengiTradeSpot: 'US100',
    dzengiTradeLeverage: 'US100.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 27200,
    decimals: 2,
  },
  {
    symbol: 'US30',
    baseAsset: 'US30',
    quoteAsset: 'USD',
    name: 'Dow Jones 30',
    category: 'index',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'US30',
    dzengiTradeSpot: 'US30',
    dzengiTradeLeverage: 'US30.',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 51090,
    decimals: 1,
  },
  {
    symbol: 'EURUSD',
    baseAsset: 'EUR',
    quoteAsset: 'USD',
    name: 'Euro / US Dollar',
    category: 'forex',
    sourceExchange: 'dzengi',
    dzengiSymbol: 'EUR/USD_LEVERAGE',
    dzengiTradeLeverage: 'EUR/USD_LEVERAGE',
    coinbaseProduct: '',
    krakenPair: '',
    seedPrice: 1.084,
    decimals: 5,
  },
];

export function getAssetInfo(symbol: CryptoSymbol = 'BTCUSDT'): CryptoAssetInfo {
  return CRYPTO_ASSETS.find((a) => a.symbol === symbol) || CRYPTO_ASSETS[0];
}

export function getAssetPairLabel(symbol: CryptoSymbol = 'BTCUSDT'): string {
  const asset = getAssetInfo(symbol);
  return `${asset.baseAsset}/${asset.quoteAsset || 'USDT'}`;
}

export function getAssetExchangeName(symbol: CryptoSymbol = 'BTCUSDT'): 'Binance' | 'Dzengi' {
  const asset = getAssetInfo(symbol);
  return asset.sourceExchange === 'dzengi' ? 'Dzengi' : 'Binance';
}

export function formatCryptoPrice(price: number, symbol: CryptoSymbol = 'BTCUSDT'): string {
  const asset = CRYPTO_ASSETS.find((a) => a.symbol === symbol);
  const decimals = asset ? asset.decimals : price < 10 ? 4 : 2;
  return price.toLocaleString('en-US', {
    minimumFractionDigits: decimals > 2 ? 3 : 0,
    maximumFractionDigits: decimals,
  });
}

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Indicators {
  rsi: number;
  macd: number;
  macdSignal: number;
  macdHist: number;
  ema9: number;
  ema21: number;
  ema50: number;
  ema200: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  bbWidth: number;
  bbPercentB: number;
  atr: number;
  atrPercent: number;
  obv: number;
  stochK: number;
  stochD: number;
  logReturn: number;
}

export type VolatilityRegime = 'COMPRESSION' | 'NORMAL' | 'EXPANSION' | 'EXTREME';

export interface VolatilityMetrics {
  parkinsonVolAnnualized: number;
  garmanKlassVolAnnualized: number;
  closeToCloseVolAnnualized: number;
  currentRegime: VolatilityRegime;
  regimeDescription: string;
  var95: number;
  var99: number;
  cvar95: number;
  skewness: number;
  kurtosis: number;
  efficiencyRatioGK: number;
}

export type Trend4hDirection = 'BULLISH' | 'BEARISH' | 'NEUTRAL';

export interface Trend4hInfo {
  symbol: CryptoSymbol;
  trend: Trend4hDirection;
  price: number;
  ema200: number;
  ema200Rising: boolean;
  distancePercent: number;
  updatedAt: number;
}

export interface RsiBbStrategyConfig {
  enabled: boolean;
  rsiPeriod: number;
  rsiOversold: number;
  rsiOverbought: number;
  bbPeriod: number;
  bbStdDev: number;
  requireStrictTouch: boolean;
  requireReversalCandle?: boolean;
  use4hTrendFilter?: boolean;
  cooldownBars?: number;
}

export type BjMaType = 'EMA' | 'HEMA' | 'SMA' | 'HMA' | 'WMA' | 'DEMA' | 'VWMA' | 'VWAP' | 'T3';

export interface BjBotConfig {
  enabled: boolean;
  longTrades: boolean;
  shortTrades: boolean;
  useLimit: boolean;
  trailStop: boolean;
  flip: boolean;
  rnr: number; // Reward to Risk Ratio (default 1.0)
  riskM: number; // ATR Risk Multiplier (default 1.0)
  swingLookback: number; // Swing High/Low Lookback (default 5)
  atrLen: number; // ATR period (default 14)
  trailStopSize: number; // ATR Trailing Stop Multiplier (default 1.0)
  trailSource: 'High/Low' | 'Close' | 'Open';
  rrExit: number; // R:R to trigger trail (default 0.0)
  maType1: BjMaType; // default 'EMA'
  maLength1: number; // default 21
  maType2: BjMaType; // default 'EMA'
  maLength2: number; // default 50
  drawEntry: boolean;
  exitLvl: boolean;
  use4hTrendFilter?: boolean;
  useFlatFilter?: boolean;
  minBbWidth?: number;
}

export type BjBotSignalType = 'LONG' | 'SHORT' | 'L EXIT' | 'S EXIT';

export interface BjBotBarPoint {
  ma1: number;
  ma2: number;
  ma1Rising: boolean;
  ma2Rising: boolean;
  entryPrice: number | null;
  stopPrice: number | null;
  targetPrice: number | null;
  triggerExitPrice: number | null;
  signal: BjBotSignalType | null;
  activePosition?: 0 | 1 | -1;
  activeEntryPrice?: number | null;
  activeEntryTimestamp?: number | null;
  breakevenTriggered?: boolean;
}

export interface KeaConfig {
  enabled: boolean;
  erPeriod: number;
  vwapPeriod: number;
  erImpulseThreshold: number;
  erRevertThreshold: number;
  zScoreEntry: number;
  atrStopMult: number;
  trailAfterR: number;
  use4hTrendFilter: boolean;
  enableImpulseMode: boolean;
  enableRevertMode: boolean;
}

export type KeaSignalType = 'KEA LONG' | 'KEA SHORT' | 'KEA EXIT';
export type KeaModeType = 'IMPULSE' | 'Z_REVERT';

export interface KeaBarPoint {
  kalman: number;
  vwap: number;
  er: number;
  zScore: number;
  gkVolRatio: number;
  regime: 'IMPULSE' | 'REVERT' | 'NEUTRAL';
  entryPrice: number | null;
  stopPrice: number | null;
  targetPrice: number | null;
  signal: KeaSignalType | null;
  signalMode?: KeaModeType;
}

export interface SuperTrendConfig {
  enabled: boolean;
  periods: number; // default 10
  multiplier: number; // default 3.0
  changeAtr: boolean; // true = RMA/Wilder ATR (atr()), false = SMA of TR
  highlighting: boolean; // fill between ohlc4 and up/dn line
  barColoring: boolean; // color candles according to active SuperTrend trend
  use4hTrendFilter: boolean;
}

export type SuperTrendSignalType = 'ST LONG' | 'ST SHORT';

export interface SuperTrendBarPoint {
  up: number;
  dn: number;
  trend: 1 | -1;
  ohlc4: number;
  signal: SuperTrendSignalType | null;
  stopPrice: number | null;
  targetPrice: number | null;
  activePosition?: 0 | 1 | -1;
  activeEntryPrice?: number | null;
  activeEntryTimestamp?: number | null;
}

export type StrategySignalType =
  | 'OVERSOLD_BUY'
  | 'OVERBOUGHT_SELL'
  | 'LONG'
  | 'SHORT'
  | 'L EXIT'
  | 'S EXIT'
  | 'BREAKEVEN'
  | 'KEA LONG'
  | 'KEA SHORT'
  | 'KEA EXIT'
  | 'ST LONG'
  | 'ST SHORT';

export interface StrategySignalEvent {
  id: string;
  strategyName: 'RSI+BB' | 'Bj Bot' | 'KEA-30m' | 'SuperTrend';
  symbol: CryptoSymbol;
  baseAsset: string;
  timestamp: number;
  candleTimestamp: number;
  type: StrategySignalType;
  price: number;
  rsiValue: number;
  bbUpper: number;
  bbLower: number;
  percentB: number;
  stopPrice?: number;
  targetPrice?: number;
  entryPrice?: number;
  confluenceScore?: 1 | 2 | 3;
  confluenceReasons?: string[];
  trend4h?: Trend4hDirection;
  volumeRatio?: number;
  bbWidth?: number;
  keaMode?: KeaModeType;
  erValue?: number;
  zScore?: number;
  gkVolRatio?: number;
  supertrendPeriods?: number;
  supertrendMultiplier?: number;
  timeframe: TimeframeId;
  telegramSent: boolean;
  telegramError?: string;
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
  autoNotify: boolean;
  minConfluenceScore?: 1 | 2 | 3;
  notifyBreakeven?: boolean;
}

export type ExchangeId = 'binance' | 'coinbase' | 'kraken' | 'coingecko';
export type TimeframeId = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d';

export type StrategyId = 'rsi_bb' | 'bj_bot' | 'kea_alpha' | 'supertrend';

export interface CompletedTradeRecord {
  id: string;
  symbol: CryptoSymbol;
  baseAsset: string;
  strategyId: StrategyId;
  direction: 'LONG' | 'SHORT';
  entryTimestamp: number;
  exitTimestamp: number;
  entryPrice: number;
  exitPrice: number;
  stopPrice?: number;
  targetPrice?: number;
  pnlPercent: number;
  isWin: boolean;
  exitReason: 'TP' | 'SL' | 'SIGNAL';
}

export type StatsPeriodFilter =
  | 'all'
  | '7d'
  | '30d'
  | 'current_month'
  | 'prev_month'
  | '3m'
  | '1y'
  | 'custom';

export interface CustomStatsDateRange {
  fromDate?: string;
  toDate?: string;
}

export interface MonthlyArchiveSummary {
  monthKey: string; // YYYY-MM
  monthLabel: string;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  totalPnlPercent: number;
  grossProfitPercent: number;
  grossLossPercent: number;
  avgWinPercent: number;
  avgLossPercent: number;
  profitFactor: number;
  bestTradePercent: number;
  worstTradePercent: number;
  periodStartTimestamp: number;
  periodEndTimestamp: number;
}

export interface StrategyPairStats {
  symbol: CryptoSymbol;
  baseAsset: string;
  coinName: string;
  strategyId: StrategyId;
  strategyTitle: string;
  timeframe: TimeframeId;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  winRate: number;
  totalPnlPercent: number;
  avgWinPercent: number;
  avgLossPercent: number;
  profitFactor: number;
  bestTradePercent: number;
  worstTradePercent: number;
  periodStartTimestamp?: number;
  periodEndTimestamp?: number;
  monthlyArchives?: MonthlyArchiveSummary[];
  trades: CompletedTradeRecord[];
}

export interface MonthlyStrategyStatsRow {
  monthKey: string;
  monthLabel: string;
  stats: StrategyPairStats;
}

export type DzengiMarketMode = 'LEVERAGE' | 'SPOT';

export interface DzengiTradeRule {
  id: string;
  symbol: CryptoSymbol;
  strategyId: StrategyId;
  marketMode: DzengiMarketMode;
  leverage: number;
  maxUsdPercent: number;
  enabled: boolean;
  attachSlTp: boolean;
  closeOnExitSignal: boolean;
}

export type DzengiPartialTpMode = 'ladder_25_25' | 'ladder_35_35' | 'single';

export interface DzengiAutoTradeConfig {
  enabled: boolean;
  dryRun: boolean;
  minConfluenceScore: 1 | 2 | 3;
  maxConcurrentExposurePercent: number;
  maxSpreadPercent: number;
  autoBreakeven: boolean;
  autoPartialTp?: boolean;
  partialTpMode?: DzengiPartialTpMode;
  partialTpPercent?: number;
  rules: DzengiTradeRule[];
}

export interface DzengiBalanceInfo {
  asset: string;
  free: number;
  locked: number;
  accountId?: string;
}

export interface DzengiAccountSummary {
  usdFree: number;
  usdLocked: number;
  leverageUsdFree: number;
  leverageAccountId?: string;
  accountType?: string;
  canTrade?: boolean;
  balances: DzengiBalanceInfo[];
  updatedAt: number;
}

export interface DzengiOpenPosition {
  positionId: string;
  symbol: string;
  appSymbol?: CryptoSymbol;
  strategyId?: StrategyId;
  side: 'LONG' | 'SHORT';
  quantity: number;
  openPrice: number;
  currentPrice?: number;
  leverage?: number;
  marginUsd?: number;
  unrealizedPnl?: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  accountId?: string;
  openTimestamp?: number;
}

export interface DzengiStrategyPositionRecord {
  positionId: string;
  symbol: CryptoSymbol;
  dzengiSymbol: string;
  strategyId: StrategyId;
  side: 'LONG' | 'SHORT';
  marketMode: DzengiMarketMode;
  openedAt: number;
  partialTpTaken?: boolean;
  partialTpStage?: 0 | 1 | 2;
  partialTpLockedSl?: boolean;
}

export interface DzengiTradeExecutionLog {
  id: string;
  timestamp: number;
  symbol: CryptoSymbol;
  dzengiSymbol: string;
  strategyId: StrategyId;
  signalType: string;
  action: 'OPEN' | 'CLOSE' | 'BREAKEVEN' | 'PARTIAL_TP';
  side: 'BUY' | 'SELL' | 'CLOSE';
  marketMode: DzengiMarketMode;
  leverage: number;
  maxUsdPercent: number;
  marginUsd: number;
  notionalUsd: number;
  quantity: number;
  price: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  entryPrice?: number;
  exitPrice?: number;
  priceChangePercent?: number;
  pnlPercent?: number;
  pnlUsd?: number;
  feeUsd?: number;
  grossPnlUsd?: number;
  exchangeSynced?: boolean;
  orderId?: string;
  positionId?: string;
  status: 'EXECUTED' | 'SIMULATED' | 'SKIPPED' | 'ERROR';
  message: string;
}

export const DEFAULT_DZENGI_TRADE_CONFIG: DzengiAutoTradeConfig = {
  enabled: false,
  dryRun: true,
  minConfluenceScore: 1,
  maxConcurrentExposurePercent: 40,
  maxSpreadPercent: 1.5,
  autoBreakeven: true,
  autoPartialTp: true,
  partialTpMode: 'ladder_25_25',
  partialTpPercent: 50,
  rules: [
    {
      id: 'rule-btc-bj-lev10',
      symbol: 'BTCUSDT',
      strategyId: 'bj_bot',
      marketMode: 'LEVERAGE',
      leverage: 10,
      maxUsdPercent: 10,
      enabled: true,
      attachSlTp: true,
      closeOnExitSignal: true,
    },
  ],
};

export function getDzengiTradableAssets(): CryptoAssetInfo[] {
  return CRYPTO_ASSETS.filter(
    (a) => Boolean(a.dzengiTradeLeverage || a.dzengiTradeSpot)
  );
}

export function resolveDzengiOrderSymbol(
  symbol: CryptoSymbol,
  marketMode: DzengiMarketMode
): { dzengiSymbol: string; effectiveMode: DzengiMarketMode } | null {
  const asset = getAssetInfo(symbol);
  if (marketMode === 'LEVERAGE') {
    if (asset.dzengiTradeLeverage) {
      return { dzengiSymbol: asset.dzengiTradeLeverage, effectiveMode: 'LEVERAGE' };
    }
    if (asset.dzengiTradeSpot) {
      return { dzengiSymbol: asset.dzengiTradeSpot, effectiveMode: 'SPOT' };
    }
    return null;
  }
  if (asset.dzengiTradeSpot) {
    return { dzengiSymbol: asset.dzengiTradeSpot, effectiveMode: 'SPOT' };
  }
  if (asset.dzengiTradeLeverage) {
    return { dzengiSymbol: asset.dzengiTradeLeverage, effectiveMode: 'LEVERAGE' };
  }
  return null;
}


