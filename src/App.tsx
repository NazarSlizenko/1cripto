/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import { auth, googleAuthProvider } from './lib/firebase';
import {
  BjBotBarPoint,
  BjBotConfig,
  Candle,
  CRYPTO_ASSETS,
  CryptoSymbol,
  CustomStatsDateRange,
  DEFAULT_DZENGI_TRADE_CONFIG,
  DzengiAccountSummary,
  DzengiAutoTradeConfig,
  DzengiMarketMode,
  DzengiOpenPosition,
  DzengiTradeExecutionLog,
  ExchangeId,
  formatCryptoPrice,
  getAssetExchangeName,
  getAssetPairLabel,
  Indicators,
  KeaBarPoint,
  KeaConfig,
  RsiBbStrategyConfig,
  StatsPeriodFilter,
  StrategyId,
  StrategyPairStats,
  StrategySignalEvent,
  SuperTrendBarPoint,
  SuperTrendConfig,
  TelegramConfig,
  TimeframeId,
  Trend4hInfo,
} from './types/crypto';
import { fetchHistoricalCandles, fetchLatestSpotPrice } from './services/exchangeService';
import { computeIndicators } from './math/indicators';
import { computeBjBotSeries } from './math/bjBot';
import { computeKeaAlphaSeries, DEFAULT_KEA_CONFIG } from './math/keaAlpha';
import { computeSuperTrendSeries, DEFAULT_SUPERTREND_CONFIG } from './math/supertrend';
import {
  build4hTrendTimeline,
  computeLatest4hTrendInfo,
  Trend4hTimelinePoint,
} from './math/trendFilter';
import {
  evaluateStrategyStats,
  filterPairStatsByPeriod,
  formatTelegramBothStrategiesReport,
  formatTelegramStrategyStatsReport,
  mergeDbAndLive30mStats,
} from './math/strategyStats';
import {
  buildStatsResultInlineKeyboard,
  detectRsiBbSignals,
  formatSignalTelegramMessage,
  processTelegramBotUpdate,
  sendTelegramAlert,
  sendTelegramStatsInteractiveMenu,
} from './services/telegramService';
import { InteractiveChart } from './components/InteractiveChart';
import { RightControlPanel } from './components/RightControlPanel';
import { StatsAnalyticsChart } from './components/StatsAnalyticsChart';
import { DzengiClosedTradesChart } from './components/DzengiClosedTradesChart';
import { LogIn, LogOut, RefreshCw, Wallet } from 'lucide-react';

const SYNC_INTERVAL_MS = 10000;
const BACKGROUND_SYNC_INTERVAL_MS = 45000;
const TREND_4H_INTERVAL_MS = 45 * 60 * 1000;
const STORAGE_KEY_TG = 'quantbtc_telegram_config_v1';
const STORAGE_KEY_STRATEGY = 'quantbtc_rsibb_strategy_v2';
const STORAGE_KEY_BJBOT = 'quantbtc_bjbot_config_v1';
const STORAGE_KEY_KEA = 'quantbtc_kea_config_v3';
const STORAGE_KEY_SUPERTREND = 'quantbtc_supertrend_config_v1';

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

const DEFAULT_TELEGRAM_CONFIG: TelegramConfig = {
  botToken: '',
  chatId: '',
  autoNotify: true,
  minConfluenceScore: 1,
  notifyBreakeven: true,
};

export default function App() {
  const [symbol, setSymbol] = useState<CryptoSymbol>('BTCUSDT');
  const exchange: ExchangeId = 'binance';
  const [timeframe, setTimeframe] = useState<TimeframeId>('30m');
  const [rightPanelTab, setRightPanelTab] = useState<
    'strategy' | 'trading' | 'stats30m' | 'telegram' | 'signals'
  >('strategy');
  const [selectedStatsStrategy, setSelectedStatsStrategy] = useState<
    'rsi_bb' | 'bj_bot' | 'kea_alpha' | 'supertrend' | 'both'
  >('rsi_bb');
  const [statsPeriod, setStatsPeriod] = useState<StatsPeriodFilter>('all');
  const [statsCustomRange, setStatsCustomRange] = useState<CustomStatsDateRange>(() => {
    const now = new Date();
    const toLocal = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate()
      ).padStart(2, '0')}`;
    const start = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    return { fromDate: toLocal(start), toDate: toLocal(now) };
  });

  // Свечи по всем криптовалютам для одновременного поиска сигналов
  const [candlesBySymbol, setCandlesBySymbol] = useState<
    Partial<Record<CryptoSymbol, Candle[]>>
  >({});

  // Отдельный буфер 30-минутных свечей (30m) по всем криптовалютам для расчета статистики успешности сделок
  const [candles30mBySymbol, setCandles30mBySymbol] = useState<
    Partial<Record<CryptoSymbol, Candle[]>>
  >({});

  // Кэш 4-часовых свечей (4h) для глобального фильтра тренда EMA 200 (обновляется раз в 45 мин)
  const [candles4hBySymbol, setCandles4hBySymbol] = useState<
    Partial<Record<CryptoSymbol, Candle[]>>
  >({});

  const [spotTicker, setSpotTicker] = useState<{
    price: number;
    change24h: number;
    changePercent24h: number;
    high24h: number;
    low24h: number;
    volume24h: number;
  }>({
    price: 0,
    change24h: 0,
    changePercent24h: 0,
    high24h: 0,
    low24h: 0,
    volume24h: 0,
  });

  // Конфигурация стратегии №1: RSI + Полосы Боллинджера
  const [strategyConfig, setStrategyConfig] = useState<RsiBbStrategyConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_STRATEGY);
      if (saved) return { ...DEFAULT_STRATEGY_CONFIG, ...JSON.parse(saved) };
    } catch {
      // ignore
    }
    return DEFAULT_STRATEGY_CONFIG;
  });

  // Конфигурация стратегии №2: Bj Bot (3Commas Bot)
  const [bjConfig, setBjConfig] = useState<BjBotConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_BJBOT);
      if (saved) return { ...DEFAULT_BJ_CONFIG, ...JSON.parse(saved) };
    } catch {
      // ignore
    }
    return DEFAULT_BJ_CONFIG;
  });

  // Конфигурация стратегии №3: KEA-30m (Kalman-Entropy Alpha)
  const [keaConfig, setKeaConfig] = useState<KeaConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_KEA);
      if (saved) return { ...DEFAULT_KEA_CONFIG, ...JSON.parse(saved) };
    } catch {
      // ignore
    }
    return DEFAULT_KEA_CONFIG;
  });

  // Конфигурация стратегии №4: SuperTrend (ATR Flip)
  const [supertrendConfig, setSupertrendConfig] = useState<SuperTrendConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_SUPERTREND);
      if (saved) return { ...DEFAULT_SUPERTREND_CONFIG, ...JSON.parse(saved) };
    } catch {
      // ignore
    }
    return DEFAULT_SUPERTREND_CONFIG;
  });

  // Конфигурация Telegram-бота пользователя
  const [telegramConfig, setTelegramConfig] = useState<TelegramConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_TG);
      if (saved) return { ...DEFAULT_TELEGRAM_CONFIG, ...JSON.parse(saved) };
    } catch {
      // ignore
    }
    return DEFAULT_TELEGRAM_CONFIG;
  });

  const [isSendingTelegram, setIsSendingTelegram] = useState<boolean>(false);
  const [telegramFeedback, setTelegramFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const sentSignalIdsRef = useRef<Set<string>>(new Set());
  const [sentSignalIds, setSentSignalIds] = useState<string[]>([]);
  const [hasServerBackend, setHasServerBackend] = useState<boolean>(true);
  const lastBackgroundSyncRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });

  const [authUser, setAuthUser] = useState<User | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(true);
  const idTokenRef = useRef<string | null>(null);
  const [dbStats30mBySymbol, setDbStats30mBySymbol] = useState<
    Partial<
      Record<
        CryptoSymbol,
        {
          rsi_bb: StrategyPairStats;
          bj_bot: StrategyPairStats;
          kea_alpha?: StrategyPairStats;
          supertrend?: StrategyPairStats;
        }
      >
    >
  >({});

  // Состояние торгового прокси Dzengi (ключи хранятся только на сервере в process.env)
  const [dzengiConfigured, setDzengiConfigured] = useState<boolean>(false);
  const [dzengiDemo, setDzengiDemo] = useState<boolean>(false);
  const [dzengiLoading, setDzengiLoading] = useState<boolean>(false);
  const [dzengiSaving, setDzengiSaving] = useState<boolean>(false);
  const [dzengiAccount, setDzengiAccount] = useState<DzengiAccountSummary | null>(null);
  const [dzengiPositions, setDzengiPositions] = useState<DzengiOpenPosition[]>([]);
  const [dzengiLogs, setDzengiLogs] = useState<DzengiTradeExecutionLog[]>([]);
  const [dzengiClosedTrades, setDzengiClosedTrades] = useState<DzengiTradeExecutionLog[]>([]);
  const [dzengiClosedSyncing, setDzengiClosedSyncing] = useState<boolean>(false);
  const dzengiClosedVersionRef = useRef<number>(0);
  const [dzengiAccountError, setDzengiAccountError] = useState<string | null>(null);
  const [dzengiFeedback, setDzengiFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [dzengiConfig, setDzengiConfig] = useState<DzengiAutoTradeConfig>(
    DEFAULT_DZENGI_TRADE_CONFIG
  );

  const fetchDzengiClosedTrades = useCallback(async (tokenOverride?: string, force = false) => {
    const token = tokenOverride || idTokenRef.current;
    if (!token) return;
    try {
      const res = await fetch('/api/dzengi/closed-trades', {
        headers: { Authorization: `Bearer ${token}` },
        cache: force ? 'no-cache' : 'default',
      });
      if (res.status === 304 || !res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.trades)) {
        setDzengiClosedTrades(data.trades);
      }
      if (typeof data?.version === 'number') {
        dzengiClosedVersionRef.current = data.version;
      }
    } catch {
      // ignore transient error
    }
  }, []);

  const handleSyncDzengiClosedHistory = useCallback(async () => {
    const token = idTokenRef.current;
    if (!token || dzengiClosedSyncing) return;
    setDzengiClosedSyncing(true);
    try {
      const res = await fetch('/api/dzengi/closed-trades/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        await fetchDzengiClosedTrades(token, true);
        if (typeof data?.addedCount === 'number' && data.addedCount > 0) {
          setDzengiFeedback({
            type: 'success',
            message: `Загружено новых закрытых сделок в БД: ${data.addedCount}`,
          });
        }
      }
    } catch {
      // ignore transient error
    } finally {
      setDzengiClosedSyncing(false);
    }
  }, [dzengiClosedSyncing, fetchDzengiClosedTrades]);

  const fetchDzengiStatus = useCallback(
    async (tokenOverride?: string) => {
      const token = tokenOverride || idTokenRef.current;
      if (!token) return;
      setDzengiLoading(true);
      try {
        const res = await fetch('/api/dzengi/status', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          if (err?.error) setDzengiAccountError(err.error);
          return;
        }
        const data = await res.json();
        setDzengiConfigured(Boolean(data.configured));
        setDzengiDemo(Boolean(data.demo));
        if (data.config) setDzengiConfig(data.config);
        if (Array.isArray(data.logs)) setDzengiLogs(data.logs);
        setDzengiAccount(data.account || null);
        setDzengiPositions(Array.isArray(data.positions) ? data.positions : []);
        setDzengiAccountError(data.accountError || null);
        const serverClosedVer =
          typeof data.closedTradesVersion === 'number' ? data.closedTradesVersion : 0;
        if (
          dzengiClosedVersionRef.current === 0 ||
          (serverClosedVer > 0 && serverClosedVer !== dzengiClosedVersionRef.current)
        ) {
          void fetchDzengiClosedTrades(token, true);
        }
      } catch {
        // ignore transient network error
      } finally {
        setDzengiLoading(false);
      }
    },
    [fetchDzengiClosedTrades]
  );

  const fetchServerStats30m = useCallback(async (_token?: string) => {
    try {
      const res = await fetch('/api/stats/30m', { cache: 'no-cache' });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.stats) {
        setDbStats30mBySymbol(data.stats);
      }
    } catch {
      // ignore offline
    }
  }, []);

  // Проверка доступности серверного бэкенда и первичная загрузка 30м статистики из БД
  const [backendChecked, setBackendChecked] = useState(false);
  useEffect(() => {
    fetch('/api/health')
      .then((r) => setHasServerBackend(r.ok))
      .catch(() => setHasServerBackend(false))
      .finally(() => setBackendChecked(true));
    fetchServerStats30m();
  }, [fetchServerStats30m]);

  // Подписка на авторизацию Firebase Google Auth (токен хранится только в памяти)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setAuthUser(user);
      setIsAuthLoading(false);
      if (!user) {
        idTokenRef.current = null;
        return;
      }

      try {
        const token = await user.getIdToken();
        idTokenRef.current = token;

        const stateRes = await fetch('/api/bot/state', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (stateRes.ok) {
          setHasServerBackend(true);
          const data = await stateRes.json();
          if (Array.isArray(data.sentSignalIds)) {
            data.sentSignalIds.forEach((id: string) =>
              sentSignalIdsRef.current.add(id)
            );
            setSentSignalIds(data.sentSignalIds);
          }
          if (
            data.telegramConfig?.botToken &&
            data.telegramConfig?.chatId &&
            !localStorage.getItem(STORAGE_KEY_TG)
          ) {
            setTelegramConfig({ ...DEFAULT_TELEGRAM_CONFIG, ...data.telegramConfig });
          }
          if (data.keaConfig && !localStorage.getItem(STORAGE_KEY_KEA)) {
            setKeaConfig({ ...DEFAULT_KEA_CONFIG, ...data.keaConfig });
          }
          if (data.supertrendConfig && !localStorage.getItem(STORAGE_KEY_SUPERTREND)) {
            setSupertrendConfig({ ...DEFAULT_SUPERTREND_CONFIG, ...data.supertrendConfig });
          }
        }

        await fetchDzengiStatus(token);
      } catch {
        // ignore network error
      }
    });

    return () => unsubscribe();
  }, [fetchDzengiStatus]);

  // Экономный опрос сервера: пауза в фоновых вкладках, 30м статистика раз в 3 мин (с ETag/304), Dzengi раз в 30 сек, state раз в 60 сек
  useEffect(() => {
    const STATS_POLL_MS = 3 * 60 * 1000;
    const BOT_STATE_POLL_MS = 60 * 1000;
    const DZENGI_POLL_MS = 30 * 1000;

    let lastStatsAt = Date.now();
    let lastStateAt = Date.now();
    let lastDzengiAt = Date.now();

    const pollIfDue = async () => {
      if (document.hidden) return;
      const now = Date.now();

      try {
        if (now - lastStatsAt >= STATS_POLL_MS) {
          lastStatsAt = now;
          await fetchServerStats30m();
        }

        if (!authUser) return;

        let token = idTokenRef.current;
        const needDzengi = now - lastDzengiAt >= DZENGI_POLL_MS;
        const needState = now - lastStateAt >= BOT_STATE_POLL_MS;
        if (!needDzengi && !needState) return;

        if (!token || needState) {
          token = await authUser.getIdToken();
          idTokenRef.current = token;
        }

        if (needDzengi) {
          lastDzengiAt = now;
          await fetchDzengiStatus(token);
        }

        if (needState) {
          lastStateAt = now;
          const stateRes = await fetch('/api/bot/state', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (stateRes.ok) {
            const data = await stateRes.json();
            if (Array.isArray(data.sentSignalIds)) {
              let changed = false;
              for (const id of data.sentSignalIds as string[]) {
                if (!sentSignalIdsRef.current.has(id)) {
                  sentSignalIdsRef.current.add(id);
                  changed = true;
                }
              }
              if (changed) {
                setSentSignalIds(Array.from(sentSignalIdsRef.current));
              }
            }
          }
        }
      } catch {
        // ignore
      }
    };

    const timer = setInterval(pollIfDue, 15000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        pollIfDue();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [authUser, fetchServerStats30m, fetchDzengiStatus]);

  const handleSignInGoogle = async () => {
    try {
      await signInWithPopup(auth, googleAuthProvider);
    } catch {
      // user closed popup or auth cancelled
    }
  };

  const handleSignOutGoogle = async () => {
    try {
      idTokenRef.current = null;
      await signOut(auth);
      setDzengiAccount(null);
      setDzengiPositions([]);
      fetchServerStats30m();
    } catch {
      // ignore
    }
  };

  // Резервный опрос кнопок Telegram-бота из браузера (только если серверный бэкенд недоступен)
  useEffect(() => {
    if (!backendChecked || hasServerBackend || !telegramConfig.botToken.trim()) return;
    let offset = 0;
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const token = telegramConfig.botToken.trim();
        const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=0`;
        const res = await fetch(url);
        if (!res.ok) return;
        const data = await res.json();
        if (data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            if (typeof upd.update_id === 'number') {
              offset = Math.max(offset, upd.update_id + 1);
            }
            await processTelegramBotUpdate(
              upd,
              token,
              exchange,
              strategyConfig,
              bjConfig,
              undefined,
              keaConfig,
              supertrendConfig
            );
          }
        }
      } catch {
        // ignore
      } finally {
        busy = false;
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [
    backendChecked,
    hasServerBackend,
    telegramConfig.botToken,
    exchange,
    strategyConfig,
    bjConfig,
    keaConfig,
    supertrendConfig,
  ]);

  // Автоматическая синхронизация всех настроек с сервером с дебаунсом 800мс (только для авторизованного пользователя)
  useEffect(() => {
    const token = idTokenRef.current;
    if (!authUser || !token) return;

    const timer = setTimeout(() => {
      fetch('/api/bot/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          exchange,
          timeframe,
          strategyConfig,
          bjConfig,
          keaConfig,
          supertrendConfig,
          telegramConfig,
        }),
      }).catch(() => {
        // ignore network error
      });
    }, 800);

    return () => clearTimeout(timer);
  }, [
    authUser,
    exchange,
    timeframe,
    strategyConfig,
    bjConfig,
    keaConfig,
    supertrendConfig,
    telegramConfig,
  ]);

  const handleUpdateStrategy = (cfg: RsiBbStrategyConfig) => {
    setStrategyConfig(cfg);
    try {
      localStorage.setItem(STORAGE_KEY_STRATEGY, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleUpdateBjConfig = (cfg: BjBotConfig) => {
    setBjConfig(cfg);
    try {
      localStorage.setItem(STORAGE_KEY_BJBOT, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleUpdateKeaConfig = (cfg: KeaConfig) => {
    setKeaConfig(cfg);
    try {
      localStorage.setItem(STORAGE_KEY_KEA, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleUpdateSupertrendConfig = (cfg: SuperTrendConfig) => {
    setSupertrendConfig(cfg);
    try {
      localStorage.setItem(STORAGE_KEY_SUPERTREND, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleUpdateTelegram = (cfg: TelegramConfig) => {
    setTelegramConfig(cfg);
    setTelegramFeedback(null);
    try {
      localStorage.setItem(STORAGE_KEY_TG, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  };

  const handleUpdateDzengiConfig = async (cfg: DzengiAutoTradeConfig) => {
    const prevConfig = dzengiConfig;
    setDzengiConfig(cfg);
    setDzengiFeedback(null);
    const token = idTokenRef.current;
    if (!token) return;
    setDzengiSaving(true);
    try {
      const res = await fetch('/api/dzengi/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(cfg),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.config) {
        setDzengiConfig(data.config);
      } else {
        setDzengiConfig(prevConfig);
        setDzengiFeedback({
          type: 'error',
          message: data?.error || 'Ошибка сохранения настроек Dzengi',
        });
      }
    } catch {
      setDzengiConfig(prevConfig);
      setDzengiFeedback({ type: 'error', message: 'Ошибка сохранения настроек Dzengi' });
    } finally {
      setDzengiSaving(false);
    }
  };

  const handleFetchDzengiLeverage = useCallback(
    async (sym: CryptoSymbol, mode: DzengiMarketMode) => {
      const token = idTokenRef.current;
      if (!token) return { values: mode === 'LEVERAGE' ? [2, 5, 10, 20] : [1] };
      const res = await fetch(
        `/api/dzengi/leverage-settings?symbol=${encodeURIComponent(sym)}&marketMode=${mode}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!res.ok) return { values: mode === 'LEVERAGE' ? [2, 5, 10, 20] : [1] };
      return res.json();
    },
    []
  );

  const handleManualDzengiOrder = async (payload: {
    symbol: CryptoSymbol;
    strategyId: StrategyId;
    side: 'BUY' | 'SELL';
    marketMode: DzengiMarketMode;
    leverage: number;
    maxUsdPercent: number;
    attachSlTp: boolean;
    dryRun: boolean;
  }) => {
    const token = idTokenRef.current;
    if (!token) return;
    setDzengiFeedback(null);
    try {
      const refCandles = candlesBySymbol[payload.symbol];
      const latestPx =
        payload.symbol === symbol && spotTicker.price > 0
          ? spotTicker.price
          : refCandles && refCandles.length > 0
          ? refCandles[refCandles.length - 1].close
          : 0;
      const matchingSig = allSignals.find(
        (s) =>
          s.symbol === payload.symbol &&
          ((payload.strategyId === 'bj_bot' && s.strategyName === 'Bj Bot') ||
            (payload.strategyId === 'kea_alpha' && s.strategyName === 'KEA-30m') ||
            (payload.strategyId === 'supertrend' && s.strategyName === 'SuperTrend') ||
            (payload.strategyId === 'rsi_bb' && s.strategyName === 'RSI+BB'))
      );

      const res = await fetch('/api/dzengi/order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...payload,
          price: latestPx,
          stopLoss: matchingSig?.stopPrice,
          targetPrice: matchingSig?.targetPrice,
        }),
      });
      const data = await res.json().catch(() => null);
      if (data?.log) {
        setDzengiLogs((prev) => [data.log, ...prev].slice(0, 30));
        setDzengiFeedback({
          type: data.ok ? 'success' : 'error',
          message: data.log.message,
        });
        await fetchDzengiStatus(token);
      } else {
        setDzengiFeedback({
          type: 'error',
          message: data?.error || 'Ошибка отправки ордера',
        });
      }
    } catch {
      setDzengiFeedback({ type: 'error', message: 'Ошибка сети при отправке ордера' });
    }
  };

  const handleCloseDzengiPosition = async (positionId: string) => {
    const token = idTokenRef.current;
    if (!token) return;
    setDzengiFeedback(null);
    try {
      const res = await fetch('/api/dzengi/close-position', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ positionId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        if (data.log) {
          setDzengiLogs((prev) => [data.log, ...prev].slice(0, 30));
        }
        setDzengiFeedback({
          type: 'success',
          message: data.log?.message || `Позиция #${positionId} закрыта на Dzengi`,
        });
        await fetchDzengiStatus(token);
      } else {
        setDzengiFeedback({
          type: 'error',
          message: data?.error || 'Не удалось закрыть позицию',
        });
      }
    } catch {
      setDzengiFeedback({ type: 'error', message: 'Ошибка сети при закрытии позиции' });
    }
  };

  const activeCandles = candlesBySymbol[symbol] || [];

  // Вычисление индикаторов для всех загруженных криптовалют
  const indicatorsBySymbol = useMemo(() => {
    const result: Partial<Record<CryptoSymbol, Indicators[]>> = {};
    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      if (cList && cList.length > 0) {
        result[asset.symbol] = computeIndicators(cList, {
          rsiPeriod: strategyConfig.rsiPeriod,
          bbPeriod: strategyConfig.bbPeriod,
          bbStdDev: strategyConfig.bbStdDev,
        }).indicators;
      }
    }
    return result;
  }, [
    candlesBySymbol,
    strategyConfig.rsiPeriod,
    strategyConfig.bbPeriod,
    strategyConfig.bbStdDev,
  ]);

  // Построение шкалы старшего тренда 4h EMA 200 для всех 8 монет
  const { trend4hTimelineBySymbol, trend4hLatestBySymbol } = useMemo(() => {
    const timelineMap: Partial<Record<CryptoSymbol, Trend4hTimelinePoint[]>> = {};
    const latestMap: Partial<Record<CryptoSymbol, Trend4hInfo>> = {};

    for (const asset of CRYPTO_ASSETS) {
      const c4h = candles4hBySymbol[asset.symbol];
      if (c4h && c4h.length > 0) {
        const timeline = build4hTrendTimeline(asset.symbol, c4h);
        timelineMap[asset.symbol] = timeline;
        latestMap[asset.symbol] =
          timeline.length > 0
            ? timeline[timeline.length - 1].info
            : computeLatest4hTrendInfo(asset.symbol, c4h);
      }
    }
    return { trend4hTimelineBySymbol: timelineMap, trend4hLatestBySymbol: latestMap };
  }, [candles4hBySymbol]);

  // Вычисление Bj Bot (3Commas Bot) по всем загруженным криптовалютам
  const bjDataBySymbol = useMemo(() => {
    const result: Partial<
      Record<CryptoSymbol, { bars: BjBotBarPoint[]; signals: StrategySignalEvent[] }>
    > = {};
    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      const indList = indicatorsBySymbol[asset.symbol];
      if (cList && indList && cList.length > 0) {
        result[asset.symbol] = computeBjBotSeries(
          cList,
          indList,
          bjConfig,
          timeframe,
          asset.symbol,
          {
            trend4hTimeline: trend4hTimelineBySymbol[asset.symbol],
            latestTrend4h: trend4hLatestBySymbol[asset.symbol],
          }
        );
      }
    }
    return result;
  }, [
    candlesBySymbol,
    indicatorsBySymbol,
    bjConfig,
    timeframe,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
  ]);

  // Вычисление KEA-30m (Kalman-Entropy Alpha) по всем загруженным криптовалютам
  const keaDataBySymbol = useMemo(() => {
    const result: Partial<
      Record<CryptoSymbol, { bars: KeaBarPoint[]; signals: StrategySignalEvent[] }>
    > = {};
    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      const indList = indicatorsBySymbol[asset.symbol];
      if (cList && indList && cList.length > 0) {
        const sim = computeKeaAlphaSeries(
          cList,
          indList,
          keaConfig,
          timeframe,
          asset.symbol,
          {
            trend4hTimeline: trend4hTimelineBySymbol[asset.symbol],
            latestTrend4h: trend4hLatestBySymbol[asset.symbol],
            minBbWidth: bjConfig.minBbWidth ?? 1.5,
          }
        );
        result[asset.symbol] = { bars: sim.bars, signals: sim.signals };
      }
    }
    return result;
  }, [
    candlesBySymbol,
    indicatorsBySymbol,
    keaConfig,
    bjConfig.minBbWidth,
    timeframe,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
  ]);

  // Вычисление SuperTrend (ATR Flip) по всем загруженным активам
  const supertrendDataBySymbol = useMemo(() => {
    const result: Partial<
      Record<CryptoSymbol, { bars: SuperTrendBarPoint[]; signals: StrategySignalEvent[] }>
    > = {};
    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      const indList = indicatorsBySymbol[asset.symbol];
      if (cList && indList && cList.length > 0) {
        const sim = computeSuperTrendSeries(
          cList,
          indList,
          supertrendConfig,
          timeframe,
          asset.symbol,
          {
            trend4hTimeline: trend4hTimelineBySymbol[asset.symbol],
            latestTrend4h: trend4hLatestBySymbol[asset.symbol],
            minBbWidth: bjConfig.minBbWidth ?? 1.5,
          }
        );
        result[asset.symbol] = { bars: sim.bars, signals: sim.signals };
      }
    }
    return result;
  }, [
    candlesBySymbol,
    indicatorsBySymbol,
    supertrendConfig,
    bjConfig.minBbWidth,
    timeframe,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
  ]);

  const activeIndicators = indicatorsBySymbol[symbol] || [];
  const activeBjBars = bjDataBySymbol[symbol]?.bars || [];
  const activeKeaBars = keaDataBySymbol[symbol]?.bars || [];
  const activeSupertrendBars = supertrendDataBySymbol[symbol]?.bars || [];

  // Статистика успешности сделок (интервал 30 мин) для каждой валюты и каждой стратегии
  // Объединяет накопную историю с сервера с актуальным расчетом по свежим 30m свечам
  const stats30mBySymbol = useMemo(() => {
    const result: Partial<
      Record<
        CryptoSymbol,
        {
          rsi_bb: StrategyPairStats;
          bj_bot: StrategyPairStats;
          kea_alpha: StrategyPairStats;
          supertrend: StrategyPairStats;
        }
      >
    > = {};
    for (const asset of CRYPTO_ASSETS) {
      const dbEntry = dbStats30mBySymbol[asset.symbol];
      const c30 =
        candles30mBySymbol[asset.symbol] ||
        (timeframe === '30m' ? candlesBySymbol[asset.symbol] : undefined);
      const t4h = trend4hTimelineBySymbol[asset.symbol];

      if (c30 && c30.length > 0) {
        const liveRsi = evaluateStrategyStats(
          c30,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'rsi_bb',
          '30m',
          t4h,
          keaConfig,
          supertrendConfig
        );
        const liveBj = evaluateStrategyStats(
          c30,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'bj_bot',
          '30m',
          t4h,
          keaConfig,
          supertrendConfig
        );
        const liveKea = evaluateStrategyStats(
          c30,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'kea_alpha',
          '30m',
          t4h,
          keaConfig,
          supertrendConfig
        );
        const liveSt = evaluateStrategyStats(
          c30,
          strategyConfig,
          bjConfig,
          asset.symbol,
          'supertrend',
          '30m',
          t4h,
          keaConfig,
          supertrendConfig
        );

        const liveWindowStartTs = c30[0].timestamp;
        result[asset.symbol] = {
          rsi_bb: mergeDbAndLive30mStats(dbEntry?.rsi_bb, liveRsi, liveWindowStartTs),
          bj_bot: mergeDbAndLive30mStats(dbEntry?.bj_bot, liveBj, liveWindowStartTs),
          kea_alpha: mergeDbAndLive30mStats(dbEntry?.kea_alpha, liveKea, liveWindowStartTs),
          supertrend: mergeDbAndLive30mStats(dbEntry?.supertrend, liveSt, liveWindowStartTs),
        };
      } else if (dbEntry) {
        result[asset.symbol] = {
          rsi_bb: dbEntry.rsi_bb,
          bj_bot: dbEntry.bj_bot,
          kea_alpha:
            dbEntry.kea_alpha ||
            evaluateStrategyStats(
              [],
              strategyConfig,
              bjConfig,
              asset.symbol,
              'kea_alpha',
              '30m',
              t4h,
              keaConfig,
              supertrendConfig
            ),
          supertrend:
            dbEntry.supertrend ||
            evaluateStrategyStats(
              [],
              strategyConfig,
              bjConfig,
              asset.symbol,
              'supertrend',
              '30m',
              t4h,
              keaConfig,
              supertrendConfig
            ),
        };
      }
    }
    return result;
  }, [
    dbStats30mBySymbol,
    candles30mBySymbol,
    candlesBySymbol,
    timeframe,
    strategyConfig,
    bjConfig,
    keaConfig,
    supertrendConfig,
    trend4hTimelineBySymbol,
  ]);

  // Все сигналы по выбранной на графике монете (чтобы на графике отображались все метки BUY/SELL, LONG/SHORT/EXIT, KEA и SuperTrend)
  const activeSymbolSignals: StrategySignalEvent[] = useMemo(() => {
    const list: StrategySignalEvent[] = [];
    const cList = candlesBySymbol[symbol];
    const indList = indicatorsBySymbol[symbol];
    if (cList && indList && cList.length > 0) {
      const rsiBbSignals = detectRsiBbSignals(
        cList,
        indList,
        strategyConfig,
        timeframe,
        symbol,
        {
          trend4hTimeline: trend4hTimelineBySymbol[symbol],
          latestTrend4h: trend4hLatestBySymbol[symbol],
          minBbWidth: bjConfig.minBbWidth ?? 1.5,
        }
      );
      list.push(...rsiBbSignals);
      const bjSignals = bjDataBySymbol[symbol]?.signals || [];
      list.push(...bjSignals);
      const keaSignals = keaDataBySymbol[symbol]?.signals || [];
      list.push(...keaSignals);
      const stSignals = supertrendDataBySymbol[symbol]?.signals || [];
      list.push(...stSignals);
    }
    return list;
  }, [
    candlesBySymbol,
    indicatorsBySymbol,
    bjDataBySymbol,
    keaDataBySymbol,
    supertrendDataBySymbol,
    strategyConfig,
    bjConfig.minBbWidth,
    timeframe,
    symbol,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
  ]);

  // Поиск сигналов одновременно по ВСЕМ криптовалютам (максимум 50 последних сигналов)
  const allSignals: StrategySignalEvent[] = useMemo(() => {
    const combined: StrategySignalEvent[] = [];
    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      const indList = indicatorsBySymbol[asset.symbol];
      if (cList && indList && cList.length > 0) {
        const rsiBbSignals = detectRsiBbSignals(
          cList,
          indList,
          strategyConfig,
          timeframe,
          asset.symbol,
          {
            trend4hTimeline: trend4hTimelineBySymbol[asset.symbol],
            latestTrend4h: trend4hLatestBySymbol[asset.symbol],
            minBbWidth: bjConfig.minBbWidth ?? 1.5,
          }
        );
        for (const sig of rsiBbSignals) {
          combined.push({
            ...sig,
            telegramSent: sentSignalIds.includes(sig.id),
          });
        }

        const bjSignals = bjDataBySymbol[asset.symbol]?.signals || [];
        for (const sig of bjSignals) {
          combined.push({
            ...sig,
            telegramSent: sentSignalIds.includes(sig.id),
          });
        }

        const keaSignals = keaDataBySymbol[asset.symbol]?.signals || [];
        for (const sig of keaSignals) {
          combined.push({
            ...sig,
            telegramSent: sentSignalIds.includes(sig.id),
          });
        }

        const stSignals = supertrendDataBySymbol[asset.symbol]?.signals || [];
        for (const sig of stSignals) {
          combined.push({
            ...sig,
            telegramSent: sentSignalIds.includes(sig.id),
          });
        }
      }
    }
    combined.sort((a, b) => b.candleTimestamp - a.candleTimestamp);
    return combined.slice(0, 50);
  }, [
    candlesBySymbol,
    indicatorsBySymbol,
    bjDataBySymbol,
    keaDataBySymbol,
    supertrendDataBySymbol,
    strategyConfig,
    bjConfig.minBbWidth,
    timeframe,
    sentSignalIds,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
  ]);

  const latestCandle =
    activeCandles.length > 0 ? activeCandles[activeCandles.length - 1] : null;
  const latestInd =
    activeIndicators.length > 0
      ? activeIndicators[activeIndicators.length - 1]
      : null;

  // Синхронизация активной монеты + фоновый опрос всех остальных криптовалют (до 1000 30m свечей для полной истории ~21 день)
  const syncAllMarkets = useCallback(async () => {
    try {
      const activeLimit = timeframe === '30m' ? 1000 : 280;
      const [activeMarket, liveSpot] = await Promise.all([
        fetchHistoricalCandles(exchange, timeframe, activeLimit, symbol),
        fetchLatestSpotPrice(symbol),
      ]);

      const fetchedActive = [...activeMarket.candles];
      if (liveSpot && fetchedActive.length > 0) {
        const lastIdx = fetchedActive.length - 1;
        const updatedLast = { ...fetchedActive[lastIdx] };
        updatedLast.close = liveSpot;
        if (liveSpot > updatedLast.high) updatedLast.high = liveSpot;
        if (liveSpot < updatedLast.low) updatedLast.low = liveSpot;
        fetchedActive[lastIdx] = updatedLast;
      }

      setCandlesBySymbol((prev) => ({
        ...prev,
        [symbol]: fetchedActive,
      }));
      if (timeframe === '30m') {
        setCandles30mBySymbol((prev) => ({
          ...prev,
          [symbol]: fetchedActive,
        }));
      }

      const lastC = fetchedActive[fetchedActive.length - 1];
      const prev24C =
        fetchedActive[Math.max(0, fetchedActive.length - 25)] || fetchedActive[0];

      if (lastC && prev24C) {
        const currentPrice = liveSpot || lastC.close;
        const chg = currentPrice - prev24C.close;
        const recentSlice = fetchedActive.slice(-24);
        setSpotTicker({
          price: currentPrice,
          change24h: chg,
          changePercent24h: (chg / prev24C.close) * 100,
          high24h: Math.max(...recentSlice.map((c: Candle) => c.high)),
          low24h: Math.min(...recentSlice.map((c: Candle) => c.low)),
          volume24h: recentSlice.reduce((acc: number, c: Candle) => acc + c.volume, 0),
        });
      }

      const bgKey = `${exchange}:${timeframe}`;
      const now = Date.now();
      if (
        lastBackgroundSyncRef.current.key === bgKey &&
        now - lastBackgroundSyncRef.current.at < BACKGROUND_SYNC_INTERVAL_MS
      ) {
        return;
      }
      lastBackgroundSyncRef.current = { key: bgKey, at: now };

      const otherAssets = CRYPTO_ASSETS.filter((a) => a.symbol !== symbol);
      const otherResults = await Promise.all(
        otherAssets.map(async (asset) => {
          const data = await fetchHistoricalCandles(
            exchange,
            timeframe,
            activeLimit,
            asset.symbol
          );
          return { sym: asset.symbol, candles: data.candles };
        })
      );

      setCandlesBySymbol((prev) => {
        const next = { ...prev, [symbol]: fetchedActive };
        for (const item of otherResults) {
          next[item.sym] = item.candles;
        }
        return next;
      });

      if (timeframe === '30m') {
        setCandles30mBySymbol((prev) => {
          const next = { ...prev, [symbol]: fetchedActive };
          for (const item of otherResults) {
            next[item.sym] = item.candles;
          }
          return next;
        });
      } else {
        // Если на графике выбран другой таймфрейм, подгружаем до 1000 30m свечей для полной 30-минутной статистики
        const results30m = await Promise.all(
          CRYPTO_ASSETS.map(async (asset) => {
            const data30 = await fetchHistoricalCandles(
              exchange,
              '30m',
              1000,
              asset.symbol
            );
            return { sym: asset.symbol, candles: data30.candles };
          })
        );
        setCandles30mBySymbol((prev) => {
          const next = { ...prev };
          for (const item of results30m) {
            next[item.sym] = item.candles;
          }
          return next;
        });
      }
    } catch {
      // silent retry on next tick
    }
  }, [exchange, timeframe, symbol]);

  useEffect(() => {
    syncAllMarkets();
    const timer = setInterval(syncAllMarkets, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [syncAllMarkets]);

  // Фоновая загрузка 4h свечей раз в 45 минут для фильтра глобального тренда EMA 200 (400 свечей = полный прогрев на весь ~21-дневный диапазон 30м)
  const sync4hTrendCandles = useCallback(async () => {
    try {
      const results4h = await Promise.all(
        CRYPTO_ASSETS.map(async (asset) => {
          const data4h = await fetchHistoricalCandles(exchange, '4h', 400, asset.symbol);
          return { sym: asset.symbol, candles: data4h.candles };
        })
      );
      setCandles4hBySymbol(() => {
        const next: Partial<Record<CryptoSymbol, Candle[]>> = {};
        for (const item of results4h) {
          next[item.sym] = item.candles;
        }
        return next;
      });
    } catch {
      // ignore transient error
    }
  }, [exchange]);

  useEffect(() => {
    sync4hTrendCandles();
    const timer = setInterval(sync4hTrendCandles, TREND_4H_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [sync4hTrendCandles]);

  // Резервная отправка уведомлений из браузера (если серверный бэкенд не активен или пользователь не авторизован)
  // Сигналы входа/выхода проверяются строго по последней ЗАКРЫТОЙ свече (length - 2), чтобы избежать ложных алертов на незакрытой свече.
  useEffect(() => {
    if (hasServerBackend && authUser) {
      return;
    }
    if (
      !telegramConfig.autoNotify ||
      !telegramConfig.botToken.trim() ||
      !telegramConfig.chatId.trim()
    ) {
      return;
    }

    const minScore = telegramConfig.minConfluenceScore ?? 1;
    const notifyBe = telegramConfig.notifyBreakeven ?? true;
    const hasPfAbove1 = (sym: CryptoSymbol, stratId: StrategyId): boolean => {
      const st = stats30mBySymbol[sym]?.[stratId];
      return Boolean(st && st.totalTrades > 0 && Number.isFinite(st.profitFactor) && st.profitFactor > 1);
    };

    for (const asset of CRYPTO_ASSETS) {
      const cList = candlesBySymbol[asset.symbol];
      const indList = indicatorsBySymbol[asset.symbol];
      const bjData = bjDataBySymbol[asset.symbol];
      if (!cList || !indList || cList.length < 2 || indList.length < 2) continue;

      const lastClosedC = cList[cList.length - 2];
      const lastC = cList[cList.length - 1];
      const lastI = indList[indList.length - 1];

      // 1. Проверка сигнала RSI + BB по закрытой свече
      if (strategyConfig.enabled) {
        const rsiSignals = detectRsiBbSignals(
          cList,
          indList,
          strategyConfig,
          timeframe,
          asset.symbol,
          {
            trend4hTimeline: trend4hTimelineBySymbol[asset.symbol],
            latestTrend4h: trend4hLatestBySymbol[asset.symbol],
            minBbWidth: bjConfig.minBbWidth ?? 1.5,
          }
        );
        const latestRsiSig = rsiSignals.find((s) => s.candleTimestamp === lastClosedC.timestamp);
        if (
          latestRsiSig &&
          hasPfAbove1(asset.symbol, 'rsi_bb') &&
          (latestRsiSig.confluenceScore ?? 1) >= minScore &&
          !sentSignalIdsRef.current.has(latestRsiSig.id)
        ) {
          sentSignalIdsRef.current.add(latestRsiSig.id);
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
          sendTelegramAlert(telegramConfig, msg).then((res) => {
            if (res.ok) {
              setSentSignalIds((prev) => [...prev, latestRsiSig.id]);
              setTelegramFeedback({
                type: 'success',
                message: `Алерт ${getAssetPairLabel(asset.symbol)} (RSI+BB · ${latestRsiSig.confluenceScore ?? 1}/3) отправлен в Telegram`,
              });
            } else {
              sentSignalIdsRef.current.delete(latestRsiSig.id);
            }
          });
        }
      }

      // 2. Проверка сигнала Bj Bot (закрытая свеча) + уведомления о безубытке (+50% до TP live)
      if (bjConfig.enabled && bjData && bjData.bars.length > 0) {
        const lastBjBar = bjData.bars[bjData.bars.length - 1];
        const latestBjSig = bjData.signals.find((s) => s.candleTimestamp === lastClosedC.timestamp);

        if (
          latestBjSig &&
          hasPfAbove1(asset.symbol, 'bj_bot') &&
          (latestBjSig.confluenceScore ?? 1) >= minScore &&
          !sentSignalIdsRef.current.has(latestBjSig.id)
        ) {
          sentSignalIdsRef.current.add(latestBjSig.id);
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
          sendTelegramAlert(telegramConfig, msg).then((res) => {
            if (res.ok) {
              setSentSignalIds((prev) => [...prev, latestBjSig.id]);
              setTelegramFeedback({
                type: 'success',
                message: `Алерт ${getAssetPairLabel(asset.symbol)} (Bj Bot · ${latestBjSig.confluenceScore ?? 1}/3) отправлен в Telegram`,
              });
            } else {
              sentSignalIdsRef.current.delete(latestBjSig.id);
            }
          });
        }

        if (
          notifyBe &&
          lastBjBar.breakevenTriggered &&
          lastBjBar.activeEntryTimestamp &&
          lastBjBar.activeEntryPrice
        ) {
          const beId = `${asset.symbol}-${timeframe}-${lastBjBar.activeEntryTimestamp}-BREAKEVEN`;
          if (!sentSignalIdsRef.current.has(beId)) {
            sentSignalIdsRef.current.add(beId);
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
            sendTelegramAlert(telegramConfig, beMsg).then((res) => {
              if (res.ok) {
                setSentSignalIds((prev) => [...prev, beId]);
              } else {
                sentSignalIdsRef.current.delete(beId);
              }
            });
          }
        }
      }

      // 3. Проверка сигнала KEA-30m по закрытой свече
      const keaData = keaDataBySymbol[asset.symbol];
      if (keaConfig.enabled && keaData && keaData.bars.length > 0) {
        const latestKeaSig = keaData.signals.find((s) => s.candleTimestamp === lastClosedC.timestamp);
        if (
          latestKeaSig &&
          hasPfAbove1(asset.symbol, 'kea_alpha') &&
          (latestKeaSig.confluenceScore ?? 1) >= minScore &&
          !sentSignalIdsRef.current.has(latestKeaSig.id)
        ) {
          sentSignalIdsRef.current.add(latestKeaSig.id);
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
          sendTelegramAlert(telegramConfig, msg).then((res) => {
            if (res.ok) {
              setSentSignalIds((prev) => [...prev, latestKeaSig.id]);
              setTelegramFeedback({
                type: 'success',
                message: `Алерт ${getAssetPairLabel(asset.symbol)} (KEA-30m · ${latestKeaSig.confluenceScore ?? 1}/3) отправлен в Telegram`,
              });
            } else {
              sentSignalIdsRef.current.delete(latestKeaSig.id);
            }
          });
        }
      }

      // 4. Проверка сигнала SuperTrend по закрытой свече
      const stData = supertrendDataBySymbol[asset.symbol];
      if (supertrendConfig.enabled && stData && stData.bars.length > 0) {
        const latestStSig = stData.signals.find((s) => s.candleTimestamp === lastClosedC.timestamp);
        if (
          latestStSig &&
          hasPfAbove1(asset.symbol, 'supertrend') &&
          (latestStSig.confluenceScore ?? 1) >= minScore &&
          !sentSignalIdsRef.current.has(latestStSig.id)
        ) {
          sentSignalIdsRef.current.add(latestStSig.id);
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
          sendTelegramAlert(telegramConfig, msg).then((res) => {
            if (res.ok) {
              setSentSignalIds((prev) => [...prev, latestStSig.id]);
              setTelegramFeedback({
                type: 'success',
                message: `Алерт ${getAssetPairLabel(asset.symbol)} (SuperTrend · ${latestStSig.confluenceScore ?? 1}/3) отправлен в Telegram`,
              });
            } else {
              sentSignalIdsRef.current.delete(latestStSig.id);
            }
          });
        }
      }
    }
  }, [
    hasServerBackend,
    authUser,
    candlesBySymbol,
    indicatorsBySymbol,
    bjDataBySymbol,
    keaDataBySymbol,
    supertrendDataBySymbol,
    strategyConfig,
    bjConfig,
    keaConfig,
    supertrendConfig,
    telegramConfig,
    timeframe,
    exchange,
    trend4hTimelineBySymbol,
    trend4hLatestBySymbol,
    stats30mBySymbol,
  ]);

  // Тестовая отправка сообщения в Telegram
  const handleSendTestTelegram = async () => {
    setIsSendingTelegram(true);
    setTelegramFeedback(null);
    const assetInfo = CRYPTO_ASSETS.find((a) => a.symbol === symbol) || CRYPTO_ASSETS[0];
    const priceStr = formatCryptoPrice(
      spotTicker.price || latestCandle?.close || 0,
      symbol
    );
    const pairLabel = getAssetPairLabel(symbol);
    const testMessage = [
      `✅ <b>QuantCrypto · Подключено</b>`,
      '',
      `🪙 Актив: <b>${pairLabel}</b> · <code>$${priceStr}</code>`,
      `⏱ Таймфрейм: <b>${timeframe}</b>`,
    ].join('\n');

    const res = await sendTelegramAlert(telegramConfig, testMessage);
    setIsSendingTelegram(false);
    if (res.ok) {
      setTelegramFeedback({
        type: 'success',
        message: 'Тестовое сообщение доставлено в ваш Telegram!',
      });
    } else {
      setTelegramFeedback({
        type: 'error',
        message: res.error || 'Ошибка отправки в Telegram',
      });
    }
  };

  // Принудительная отправка текущей сводки
  const handleSendManualSummaryTelegram = async () => {
    if (!latestCandle || !latestInd) return;
    setIsSendingTelegram(true);
    setTelegramFeedback(null);

    const pairLabel = getAssetPairLabel(symbol);
    const summaryMsg = [
      `📊 <b>${pairLabel} · ${timeframe}</b>`,
      '',
      `💵 Цена: <code>$${formatCryptoPrice(spotTicker.price || latestCandle.close, symbol)}</code>`,
      `📈 RSI:  <b>${latestInd.rsi.toFixed(1)}</b> · BB %B: <b>${(latestInd.bbPercentB * 100).toFixed(0)}%</b>`,
    ].join('\n');

    const res = await sendTelegramAlert(telegramConfig, summaryMsg);
    setIsSendingTelegram(false);
    if (res.ok) {
      setTelegramFeedback({
        type: 'success',
        message: 'Сводка отправлена в ваш Telegram!',
      });
    } else {
      setTelegramFeedback({
        type: 'error',
        message: res.error || 'Ошибка отправки сводки',
      });
    }
  };

  // Отправка интерактивного меню выбора валюты и стратегии в Telegram-бот
  const handleSendTelegramStatsMenu = async () => {
    setIsSendingTelegram(true);
    setTelegramFeedback(null);
    const res = await sendTelegramStatsInteractiveMenu(telegramConfig);
    setIsSendingTelegram(false);
    if (res.ok) {
      setTelegramFeedback({
        type: 'success',
        message:
          'Кнопка и интерактивное меню выбора валюты и стратегии отправлены в ваш Telegram-бот!',
      });
    } else {
      setTelegramFeedback({
        type: 'error',
        message: res.error || 'Ошибка отправки меню в Telegram',
      });
    }
  };

  // Отправка конкретного отчета статистики 30м в Telegram с кнопками переключения (идентично сайту и ТГ-боту)
  const handleSendSelectedStatsTelegram = async (
    targetSymbol: CryptoSymbol,
    mode: 'rsi_bb' | 'bj_bot' | 'kea_alpha' | 'supertrend' | 'both'
  ) => {
    const pairStats = stats30mBySymbol[targetSymbol] || dbStats30mBySymbol[targetSymbol];
    if (!pairStats) return;
    const keaStats =
      pairStats.kea_alpha ||
      stats30mBySymbol[targetSymbol]?.kea_alpha ||
      evaluateStrategyStats(
        [],
        strategyConfig,
        bjConfig,
        targetSymbol,
        'kea_alpha',
        '30m',
        undefined,
        keaConfig,
        supertrendConfig
      );
    const stStats =
      pairStats.supertrend ||
      stats30mBySymbol[targetSymbol]?.supertrend ||
      evaluateStrategyStats(
        [],
        strategyConfig,
        bjConfig,
        targetSymbol,
        'supertrend',
        '30m',
        undefined,
        keaConfig,
        supertrendConfig
      );
    setIsSendingTelegram(true);
    setTelegramFeedback(null);

    const htmlReport =
      mode === 'rsi_bb'
        ? formatTelegramStrategyStatsReport(pairStats.rsi_bb)
        : mode === 'bj_bot'
        ? formatTelegramStrategyStatsReport(pairStats.bj_bot)
        : mode === 'kea_alpha'
        ? formatTelegramStrategyStatsReport(keaStats)
        : mode === 'supertrend'
        ? formatTelegramStrategyStatsReport(stStats)
        : formatTelegramBothStrategiesReport(
            pairStats.rsi_bb,
            pairStats.bj_bot,
            keaStats,
            stStats
          );

    const res = await sendTelegramAlert(
      telegramConfig,
      htmlReport,
      buildStatsResultInlineKeyboard(targetSymbol, mode)
    );
    setIsSendingTelegram(false);
    if (res.ok) {
      setTelegramFeedback({
        type: 'success',
        message: `Статистика ${getAssetPairLabel(targetSymbol)} (30м) с кнопками отправлена в Telegram!`,
      });
    } else {
      setTelegramFeedback({
        type: 'error',
        message: res.error || 'Ошибка отправки статистики в Telegram',
      });
    }
  };

  return (
    <div className="min-h-screen bg-[#090B0E] text-slate-100 flex flex-col font-sans overflow-x-hidden">
      {/* Верхняя панель терминала: бренд, выбор биржи и профиль */}
      <header className="border-b border-white/[0.08] bg-[#0B0E14]">
        <div className="max-w-[1680px] mx-auto px-3 sm:px-6 h-13 flex items-center justify-between gap-4 sm:gap-8">
          <div className="flex items-center gap-4">
            <div className="text-base font-bold tracking-tight text-white whitespace-nowrap shrink-0">
              QuantCrypto
            </div>
            <span className="px-2 py-0.5 rounded bg-[#141820] border border-white/[0.08] text-[11px] font-medium text-amber-400 whitespace-nowrap">
              Binance · Dzengi
            </span>
          </div>

          <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
            {authUser && dzengiAccount && (
              <div
                className="flex items-center gap-2 px-2.5 py-1 rounded-lg border border-white/[0.08] bg-[#11151D] text-xs"
                title={
                  dzengiAccount.updatedAt
                    ? `Баланс Dzengi обновлён в ${new Date(dzengiAccount.updatedAt).toLocaleTimeString('ru-RU')}`
                    : 'Баланс Dzengi'
                }
              >
                <Wallet className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="hidden sm:inline text-[11px] text-slate-400">
                  Dzengi{dzengiDemo ? ' (Демо)' : ''}:
                </span>
                <span className="font-mono tabular-nums font-semibold text-emerald-300">
                  $
                  {(
                    (dzengiAccount.usdFree > 0
                      ? dzengiAccount.usdFree
                      : dzengiAccount.leverageUsdFree) + dzengiAccount.usdLocked
                  ).toLocaleString('en-US', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}
                </span>
                {dzengiPositions.length > 0 && (() => {
                  const totalPnl = dzengiPositions.reduce(
                    (acc, p) => acc + (p.unrealizedPnl ?? 0),
                    0
                  );
                  return (
                    <span
                      className={`hidden md:inline font-mono tabular-nums text-[11px] font-medium ${
                        totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      ({totalPnl >= 0 ? '+' : ''}
                      ${totalPnl.toFixed(2)})
                    </span>
                  );
                })()}
                <button
                  type="button"
                  onClick={() => fetchDzengiStatus()}
                  disabled={dzengiLoading}
                  title="Обновить баланс Dzengi"
                  className="text-slate-400 hover:text-white transition-colors cursor-pointer disabled:opacity-40"
                >
                  <RefreshCw className={`w-3 h-3 ${dzengiLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
            )}

            {isAuthLoading ? (
              <span className="text-xs text-slate-500 whitespace-nowrap">Профиль...</span>
            ) : authUser ? (
              <div className="flex items-center gap-2.5">
                <span className="hidden md:inline text-xs text-slate-400 truncate max-w-[180px]">
                  {authUser.email}
                </span>
                <button
                  type="button"
                  onClick={handleSignOutGoogle}
                  className="px-3 py-1.5 rounded-lg border border-white/[0.1] bg-[#141820] hover:bg-[#1B202B] text-slate-200 text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5 text-slate-400" />
                  <span>Выйти</span>
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleSignInGoogle}
                className="px-3.5 py-1.5 rounded-lg bg-slate-100 hover:bg-white text-slate-950 text-xs font-semibold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Войти через Google</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Вращающаяся лента быстрого переключения всех активов (Binance + Dzengi) */}
      <div className="border-b border-white/[0.06] bg-[#0D1017]">
        <div className="max-w-[1680px] mx-auto px-2 sm:px-4 py-1.5 overflow-hidden asset-ticker-viewport">
          <div className="asset-ticker-track flex w-max items-center">
            {[0, 1].map((loopCopy) => (
              <div
                key={loopCopy}
                aria-hidden={loopCopy === 1 ? true : undefined}
                className="flex items-center gap-1.5 pr-1.5 shrink-0"
              >
                <div className="flex items-center gap-1.5 pr-1 shrink-0">
                  <span className="h-3.5 w-px bg-white/[0.12]" />
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-sky-400/80">
                    Binance
                  </span>
                </div>
                {CRYPTO_ASSETS.map((asset, idx) => {
                  const prevAsset = idx > 0 ? CRYPTO_ASSETS[idx - 1] : null;
                  const showDzengiDivider =
                    asset.sourceExchange === 'dzengi' && prevAsset?.sourceExchange !== 'dzengi';
                  const cList = candlesBySymbol[asset.symbol];
                  const lastBar = cList && cList.length > 0 ? cList[cList.length - 1] : null;
                  const prevBar =
                    cList && cList.length > 1
                      ? cList[Math.max(0, cList.length - 25)] || cList[0]
                      : null;
                  const displayPrice =
                    asset.symbol === symbol && spotTicker.price > 0
                      ? spotTicker.price
                      : lastBar?.close || asset.seedPrice;
                  const pct =
                    asset.symbol === symbol && spotTicker.price > 0
                      ? spotTicker.changePercent24h
                      : lastBar && prevBar && prevBar.close > 0
                      ? ((lastBar.close - prevBar.close) / prevBar.close) * 100
                      : 0;
                  const isSelected = asset.symbol === symbol;
                  const isUp = pct >= 0;

                  return (
                    <React.Fragment key={`${loopCopy}-${asset.symbol}`}>
                      {showDzengiDivider && (
                        <div className="flex items-center gap-1.5 pl-1.5 pr-1 shrink-0">
                          <span className="h-3.5 w-px bg-white/[0.12]" />
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-400/80">
                            Dzengi
                          </span>
                        </div>
                      )}
                      <button
                        type="button"
                        tabIndex={loopCopy === 1 ? -1 : undefined}
                        onClick={() => setSymbol(asset.symbol)}
                        className={`px-3 py-1.5 rounded-lg flex items-center gap-2 text-xs transition-colors whitespace-nowrap shrink-0 border ${
                          isSelected
                            ? 'bg-[#171C26] border-sky-400/50 text-white'
                            : 'bg-transparent border-transparent hover:bg-white/[0.04] text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <span
                          className={`font-semibold ${
                            isSelected
                              ? 'text-white'
                              : asset.sourceExchange === 'dzengi'
                              ? 'text-amber-200'
                              : 'text-slate-300'
                          }`}
                        >
                          {asset.baseAsset}
                        </span>
                        <span className="font-mono tabular-nums text-[11px] text-slate-300">
                          ${formatCryptoPrice(displayPrice, asset.symbol)}
                        </span>
                        <span
                          className={`font-mono tabular-nums text-[11px] font-medium ${
                            isUp ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {isUp ? '+' : ''}
                          {pct.toFixed(1)}%
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Основная рабочая сетка терминала */}
      <main className="flex-1 max-w-[1680px] w-full mx-auto px-3 sm:px-6 py-4 grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* ЛЕВАЯ КОЛОНКА: Интерактивный график + график статистики в разделе «Статистика 30м» */}
        <div
          className={
            rightPanelTab === 'stats30m' || rightPanelTab === 'trading'
              ? 'lg:col-span-8 flex flex-col gap-4 min-w-0'
              : 'lg:col-span-8 lg:sticky lg:top-4 min-w-0'
          }
        >
          <InteractiveChart
            symbol={symbol}
            onSymbolChange={setSymbol}
            candles={activeCandles}
            indicators={activeIndicators}
            bjBars={activeBjBars}
            keaBars={activeKeaBars}
            supertrendBars={activeSupertrendBars}
            signals={activeSymbolSignals}
            strategyConfig={strategyConfig}
            onUpdateStrategy={handleUpdateStrategy}
            bjConfig={bjConfig}
            onUpdateBjConfig={handleUpdateBjConfig}
            keaConfig={keaConfig}
            onUpdateKeaConfig={handleUpdateKeaConfig}
            supertrendConfig={supertrendConfig}
            onUpdateSupertrendConfig={handleUpdateSupertrendConfig}
            timeframe={timeframe}
            onTimeframeChange={setTimeframe}
          />

          {rightPanelTab === 'stats30m' && (() => {
            const statsNowMs = Date.now();
            const rawStats = stats30mBySymbol[symbol];
            const filteredStats = rawStats
              ? {
                  rsi_bb: filterPairStatsByPeriod(
                    rawStats.rsi_bb,
                    statsPeriod,
                    statsNowMs,
                    statsCustomRange
                  ),
                  bj_bot: filterPairStatsByPeriod(
                    rawStats.bj_bot,
                    statsPeriod,
                    statsNowMs,
                    statsCustomRange
                  ),
                  kea_alpha: rawStats.kea_alpha
                    ? filterPairStatsByPeriod(
                        rawStats.kea_alpha,
                        statsPeriod,
                        statsNowMs,
                        statsCustomRange
                      )
                    : undefined,
                  supertrend: rawStats.supertrend
                    ? filterPairStatsByPeriod(
                        rawStats.supertrend,
                        statsPeriod,
                        statsNowMs,
                        statsCustomRange
                      )
                    : undefined,
                }
              : undefined;
            return (
              <StatsAnalyticsChart
                symbol={symbol}
                onSelectSymbol={setSymbol}
                selectedStrategy={selectedStatsStrategy}
                statsPeriod={statsPeriod}
                customRange={statsCustomRange}
                nowMs={statsNowMs}
                activePairStats={filteredStats}
                rawActivePairStats={rawStats}
                stats30mBySymbol={stats30mBySymbol}
              />
            );
          })()}

          {rightPanelTab === 'trading' && (
            <DzengiClosedTradesChart
              logs={dzengiClosedTrades.length > 0 ? dzengiClosedTrades : dzengiLogs}
              onSyncHistory={dzengiConfigured ? handleSyncDzengiClosedHistory : undefined}
              syncingHistory={dzengiClosedSyncing}
            />
          )}
        </div>

        {/* ПРАВАЯ КОЛОНКА: Аналитика, стратегии, статистика и Telegram-управление */}
        <div className="lg:col-span-4 flex flex-col min-w-0">
          <RightControlPanel
            symbol={symbol}
            onSelectSymbol={setSymbol}
            spotPrice={spotTicker.price || latestCandle?.close || 0}
            change24h={spotTicker.change24h}
            changePercent24h={spotTicker.changePercent24h}
            high24h={spotTicker.high24h}
            low24h={spotTicker.low24h}
            volume24h={spotTicker.volume24h}
            latestCandle={latestCandle}
            latestInd={latestInd}
            strategyConfig={strategyConfig}
            onUpdateStrategy={handleUpdateStrategy}
            bjConfig={bjConfig}
            onUpdateBjConfig={handleUpdateBjConfig}
            keaConfig={keaConfig}
            onUpdateKeaConfig={handleUpdateKeaConfig}
            supertrendConfig={supertrendConfig}
            onUpdateSupertrendConfig={handleUpdateSupertrendConfig}
            telegramConfig={telegramConfig}
            onUpdateTelegram={handleUpdateTelegram}
            onSendTestTelegram={handleSendTestTelegram}
            onSendManualSummaryTelegram={handleSendManualSummaryTelegram}
            onSendTelegramStatsMenu={handleSendTelegramStatsMenu}
            onSendSelectedStatsTelegram={handleSendSelectedStatsTelegram}
            isSendingTelegram={isSendingTelegram}
            telegramFeedback={telegramFeedback}
            allSignals={allSignals}
            stats30mBySymbol={stats30mBySymbol}
            trend4hBySymbol={trend4hLatestBySymbol}
            timeframe={timeframe}
            isAuthenticated={Boolean(authUser)}
            dzengiConfigured={dzengiConfigured}
            dzengiDemo={dzengiDemo}
            dzengiLoading={dzengiLoading}
            dzengiSaving={dzengiSaving}
            dzengiAccount={dzengiAccount}
            dzengiPositions={dzengiPositions}
            dzengiLogs={dzengiLogs}
            dzengiAccountError={dzengiAccountError}
            dzengiFeedback={dzengiFeedback}
            dzengiConfig={dzengiConfig}
            onUpdateDzengiConfig={handleUpdateDzengiConfig}
            onRefreshDzengiStatus={() => fetchDzengiStatus()}
            onFetchDzengiLeverage={handleFetchDzengiLeverage}
            onManualDzengiOrder={handleManualDzengiOrder}
            onCloseDzengiPosition={handleCloseDzengiPosition}
            activeTab={rightPanelTab}
            onTabChange={setRightPanelTab}
            selectedStatsStrategy={selectedStatsStrategy}
            onSelectStatsStrategy={setSelectedStatsStrategy}
            statsPeriod={statsPeriod}
            onChangeStatsPeriod={setStatsPeriod}
            customRange={statsCustomRange}
            onChangeCustomRange={setStatsCustomRange}
          />
        </div>
      </main>
    </div>
  );
}
