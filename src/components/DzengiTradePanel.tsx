/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  CryptoSymbol,
  DzengiAccountSummary,
  DzengiAutoTradeConfig,
  DzengiMarketMode,
  DzengiOpenPosition,
  DzengiTradeExecutionLog,
  DzengiTradeRule,
  formatCryptoPrice,
  getAssetInfo,
  getAssetPairLabel,
  getDzengiTradableAssets,
  resolveDzengiOrderSymbol,
  StrategyId,
  StrategyPairStats,
} from '../types/crypto';
import { RefreshCw, Plus, Trash2, XCircle, ShieldAlert, Play } from 'lucide-react';

interface DzengiTradePanelProps {
  isAuthenticated: boolean;
  configured: boolean;
  demo: boolean;
  loading: boolean;
  saving: boolean;
  account: DzengiAccountSummary | null;
  positions: DzengiOpenPosition[];
  logs: DzengiTradeExecutionLog[];
  accountError: string | null;
  tradeFeedback: { type: 'success' | 'error'; message: string } | null;
  config: DzengiAutoTradeConfig;
  currentSymbol: CryptoSymbol;
  currentSpotPrice: number;
  stats30mBySymbol?: Partial<
    Record<
      CryptoSymbol,
      {
        rsi_bb: StrategyPairStats;
        bj_bot: StrategyPairStats;
        kea_alpha?: StrategyPairStats;
        supertrend?: StrategyPairStats;
      }
    >
  >;
  onUpdateConfig: (cfg: DzengiAutoTradeConfig) => Promise<void>;
  onRefreshStatus: () => Promise<void>;
  onFetchLeverageSettings: (
    sym: CryptoSymbol,
    mode: DzengiMarketMode
  ) => Promise<{ values: number[]; dzengiSymbol?: string; marketMode?: DzengiMarketMode }>;
  onManualOrder: (payload: {
    symbol: CryptoSymbol;
    strategyId: StrategyId;
    side: 'BUY' | 'SELL';
    marketMode: DzengiMarketMode;
    leverage: number;
    maxUsdPercent: number;
    attachSlTp: boolean;
    dryRun: boolean;
  }) => Promise<void>;
  onClosePosition: (positionId: string) => Promise<void>;
}

const STRATEGY_LABELS: Record<StrategyId, string> = {
  bj_bot: 'Bj Bot (3Commas)',
  kea_alpha: 'KEA-30m (Kalman)',
  supertrend: 'SuperTrend (ATR)',
  rsi_bb: 'RSI + Полосы Боллинджера',
};

export const DzengiTradePanel: React.FC<DzengiTradePanelProps> = ({
  isAuthenticated,
  configured,
  demo,
  loading,
  saving,
  account,
  positions,
  logs,
  accountError,
  tradeFeedback,
  config,
  currentSymbol,
  currentSpotPrice,
  stats30mBySymbol,
  onUpdateConfig,
  onRefreshStatus,
  onFetchLeverageSettings,
  onManualOrder,
  onClosePosition,
}) => {
  const tradableAssets = useMemo(() => getDzengiTradableAssets(), []);
  const initialSymbol = useMemo(() => {
    const found = tradableAssets.find((a) => a.symbol === currentSymbol);
    return found ? found.symbol : tradableAssets[0]?.symbol || 'BTCUSDT';
  }, [tradableAssets, currentSymbol]);

  const [draftSymbol, setDraftSymbol] = useState<CryptoSymbol>(initialSymbol);
  const [draftStrategy, setDraftStrategy] = useState<StrategyId>('bj_bot');
  const [draftMode, setDraftMode] = useState<DzengiMarketMode>('LEVERAGE');
  const [draftLeverage, setDraftLeverage] = useState<number>(10);
  const [draftUsdPercent, setDraftUsdPercent] = useState<number>(10);
  const [draftAttachSlTp, setDraftAttachSlTp] = useState<boolean>(true);
  const [draftCloseOnExit, setDraftCloseOnExit] = useState<boolean>(true);
  const [availableLeverages, setAvailableLeverages] = useState<number[]>([2, 5, 10, 20]);
  const [confirmLiveOpen, setConfirmLiveOpen] = useState<boolean>(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [ruleValidationError, setRuleValidationError] = useState<string | null>(null);

  const getPairStrategyPf = (
    sym: CryptoSymbol,
    strategyId: StrategyId
  ): { pf: number; totalTrades: number } | null => {
    const st = stats30mBySymbol?.[sym]?.[strategyId];
    if (!st || st.totalTrades <= 0 || !Number.isFinite(st.profitFactor)) {
      return null;
    }
    return { pf: st.profitFactor, totalTrades: st.totalTrades };
  };

  const draftPfInfo = getPairStrategyPf(draftSymbol, draftStrategy);
  const isDraftPfAllowed = draftPfInfo !== null && draftPfInfo.pf > 1;

  const draftAssetInfo = useMemo(() => getAssetInfo(draftSymbol), [draftSymbol]);
  const supportsLeverage = Boolean(draftAssetInfo.dzengiTradeLeverage);
  const supportsSpot = Boolean(draftAssetInfo.dzengiTradeSpot);
  const effectiveDraftMode: DzengiMarketMode =
    draftMode === 'LEVERAGE' && supportsLeverage
      ? 'LEVERAGE'
      : draftMode === 'SPOT' && supportsSpot
      ? 'SPOT'
      : supportsLeverage
      ? 'LEVERAGE'
      : 'SPOT';
  const resolvedDraft = resolveDzengiOrderSymbol(draftSymbol, effectiveDraftMode);

  useEffect(() => {
    if (!supportsLeverage && draftMode === 'LEVERAGE') {
      setDraftMode('SPOT');
    } else if (!supportsSpot && draftMode === 'SPOT') {
      setDraftMode('LEVERAGE');
    }
  }, [supportsLeverage, supportsSpot, draftMode]);

  useEffect(() => {
    if (!isAuthenticated || effectiveDraftMode !== 'LEVERAGE') {
      setAvailableLeverages([2, 5, 10, 20]);
      return;
    }
    let cancelled = false;
    onFetchLeverageSettings(draftSymbol, 'LEVERAGE')
      .then((res) => {
        if (!cancelled && Array.isArray(res.values) && res.values.length > 0) {
          setAvailableLeverages(res.values);
          if (!res.values.includes(draftLeverage)) {
            const lowerOrEq = res.values.filter((v) => v <= draftLeverage);
            setDraftLeverage(
              lowerOrEq.length > 0 ? Math.max(...lowerOrEq) : Math.min(...res.values)
            );
          }
        }
      })
      .catch(() => {
        // ignore transient error
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, draftSymbol, effectiveDraftMode, onFetchLeverageSettings, draftLeverage]);

  const usdFree = account
    ? effectiveDraftMode === 'LEVERAGE' && account.leverageUsdFree > 0
      ? account.leverageUsdFree
      : account.usdFree
    : 0;
  const previewMarginUsd = usdFree > 0 ? (usdFree * draftUsdPercent) / 100 : 0;
  const previewNotionalUsd =
    previewMarginUsd * (effectiveDraftMode === 'LEVERAGE' ? draftLeverage : 1);

  const handleAddRule = async () => {
    if (!resolvedDraft) return;
    if (!isDraftPfAllowed) {
      const pfLabel = draftPfInfo ? draftPfInfo.pf.toFixed(2) : 'нет сделок';
      setRuleValidationError(
        `Нельзя сохранить правило: требуется PF > 1 (сейчас для ${draftAssetInfo.baseAsset} · ${STRATEGY_LABELS[draftStrategy].split(' ')[0]}: ${pfLabel}).`
      );
      return;
    }
    setRuleValidationError(null);
    const newRule: DzengiTradeRule = {
      id: `rule-${Date.now()}-${draftSymbol}-${draftStrategy}`,
      symbol: draftSymbol,
      strategyId: draftStrategy,
      marketMode: resolvedDraft.effectiveMode,
      leverage: resolvedDraft.effectiveMode === 'LEVERAGE' ? draftLeverage : 1,
      maxUsdPercent: draftUsdPercent,
      enabled: true,
      attachSlTp: draftAttachSlTp,
      closeOnExitSignal: draftCloseOnExit,
    };
    const filtered = config.rules.filter(
      (r) => !(r.symbol === newRule.symbol && r.strategyId === newRule.strategyId)
    );
    await onUpdateConfig({
      ...config,
      rules: [newRule, ...filtered],
    });
  };

  const handleToggleRule = async (ruleId: string) => {
    await onUpdateConfig({
      ...config,
      rules: config.rules.map((r) =>
        r.id === ruleId ? { ...r, enabled: !r.enabled } : r
      ),
    });
  };

  const handleDeleteRule = async (ruleId: string) => {
    const remaining = config.rules.filter((r) => r.id !== ruleId);
    await onUpdateConfig({
      ...config,
      rules: remaining.length > 0 ? remaining : config.rules,
    });
  };

  const handleRunManual = async (rule: DzengiTradeRule, side: 'BUY' | 'SELL') => {
    setBusyActionId(`${rule.id}-${side}`);
    try {
      await onManualOrder({
        symbol: rule.symbol,
        strategyId: rule.strategyId,
        side,
        marketMode: rule.marketMode,
        leverage: rule.leverage,
        maxUsdPercent: rule.maxUsdPercent,
        attachSlTp: rule.attachSlTp,
        dryRun: config.dryRun,
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleClosePos = async (positionId: string) => {
    setBusyActionId(`close-${positionId}`);
    try {
      await onClosePosition(positionId);
    } finally {
      setBusyActionId(null);
    }
  };

  if (!isAuthenticated) {
    return (
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] p-4 text-xs text-slate-300 space-y-2">
        <div className="font-semibold text-white">Торговля на бирже Dzengi</div>
        <p className="text-slate-400 leading-relaxed">
          Войдите через Google в верхней панели, чтобы управлять правилами авто-торговли, просматривать баланс USD и открытые позиции Dzengi.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Блок 1: Счёт Dzengi и серверный статус ключей */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-white">
              Счёт Dzengi {demo ? '(Демо)' : '(Реальный)'}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              {configured
                ? 'API-ключи подключены на сервере (HMAC-SHA256)'
                : 'Добавьте DZENGI_API_KEY и DZENGI_API_SECRET в Settings → Secrets'}
            </div>
          </div>
          <button
            type="button"
            onClick={onRefreshStatus}
            disabled={loading}
            className="px-2.5 py-1.5 rounded-lg border border-white/[0.1] bg-[#141820] hover:bg-[#1B202B] text-slate-200 text-[11px] font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            <span>Обновить</span>
          </button>
        </div>

        {accountError && (
          <div className="text-[11px] text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-2.5 py-2">
            {accountError}
          </div>
        )}

        {account ? (
          <div className="space-y-2.5 pt-2 border-t border-white/[0.06]">
            {(() => {
              const totalPnl = positions.reduce(
                (acc, p) => acc + (p.unrealizedPnl ?? 0),
                0
              );
              const baseFree =
                account.usdFree > 0 ? account.usdFree : account.leverageUsdFree;
              const equity = baseFree + account.usdLocked + totalPnl;
              const nonZeroAssets = account.balances.filter(
                (b) => b.free > 0 || b.locked > 0
              );
              return (
                <>
                  <div className="grid grid-cols-3 gap-2 font-mono tabular-nums">
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Общий баланс</div>
                      <div className="text-xs font-semibold text-white mt-0.5">
                        ${equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">Доступно USD</div>
                      <div className="text-xs font-semibold text-emerald-400 mt-0.5">
                        ${baseFree.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] font-sans text-slate-500">
                        {positions.length > 0 ? `PnL (${positions.length})` : 'В ордерах'}
                      </div>
                      {positions.length > 0 ? (
                        <div
                          className={`text-xs font-semibold mt-0.5 ${
                            totalPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(2)}
                        </div>
                      ) : (
                        <div className="text-xs font-semibold text-slate-300 mt-0.5">
                          ${account.usdLocked.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                      )}
                    </div>
                  </div>

                  {nonZeroAssets.length > 0 && (
                    <div className="pt-2 border-t border-white/[0.05] flex flex-wrap gap-1.5">
                      {nonZeroAssets.slice(0, 8).map((bal, i) => (
                        <div
                          key={`${bal.asset}-${bal.accountId || i}`}
                          className="px-2 py-1 rounded bg-[#11151D] border border-white/[0.06] text-[10px] font-mono tabular-nums flex items-center gap-1.5"
                        >
                          <span className="font-sans font-medium text-slate-400">
                            {bal.asset}
                          </span>
                          <span className="text-slate-200 font-semibold">
                            {bal.asset.includes('USD')
                              ? `$${(bal.free + bal.locked).toLocaleString('en-US', {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })}`
                              : Number((bal.free + bal.locked).toFixed(6))}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        ) : configured ? (
          <div className="text-[11px] text-slate-400">
            Нажмите «Обновить» для загрузки баланса USD со счёта Dzengi.
          </div>
        ) : null}
      </div>

      {/* Блок 2: Главный рубильник и защита (Dry-Run vs Live) */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-white">Авто-торговля по сигналам</div>
            <div className="text-[11px] text-slate-400">
              Исполнение по закрытой свече для выбранных правил
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.enabled}
            aria-label="Включить авто-торговлю на Dzengi"
            disabled={saving}
            onClick={() => onUpdateConfig({ ...config, enabled: !config.enabled })}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
              config.enabled ? 'bg-emerald-500 border-transparent' : 'bg-[#171C26] border-white/[0.14]'
            }`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                config.enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`}
            />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-1.5 p-1 bg-[#11151D] border border-white/[0.06] rounded-lg">
          <button
            type="button"
            onClick={() => {
              setConfirmLiveOpen(false);
              onUpdateConfig({ ...config, dryRun: true });
            }}
            className={`py-1.5 px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
              config.dryRun
                ? 'bg-[#222936] text-amber-300 font-semibold'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Симуляция (Dry-Run)
          </button>
          <button
            type="button"
            onClick={() => {
              if (!config.dryRun) return;
              setConfirmLiveOpen(true);
            }}
            className={`py-1.5 px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
              !config.dryRun
                ? 'bg-emerald-600/25 border border-emerald-500/40 text-emerald-300 font-semibold'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Реальные ордера (Live)
          </button>
        </div>

        {confirmLiveOpen && config.dryRun && (
          <div className="p-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 space-y-2 text-[11px]">
            <div className="flex items-start gap-2 text-amber-200">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
              <span>
                В режиме Live сервер будет отправлять реальные ордера на биржу Dzengi с ваших средств USD. Включить?
              </span>
            </div>
            <div className="flex items-center gap-2 justify-end">
              <button
                type="button"
                onClick={() => setConfirmLiveOpen(false)}
                className="px-2.5 py-1 rounded border border-white/10 text-slate-300 hover:text-white cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmLiveOpen(false);
                  onUpdateConfig({ ...config, dryRun: false });
                }}
                className="px-2.5 py-1 rounded bg-emerald-500 text-slate-950 font-semibold hover:bg-emerald-400 cursor-pointer"
              >
                Подтвердить Live
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 pt-1">
          <div>
            <label className="block text-[10px] text-slate-400 mb-1">Мин. сила сигнала</label>
            <div className="grid grid-cols-3 gap-1 p-0.5 bg-[#11151D] border border-white/[0.06] rounded-md">
              {([1, 2, 3] as const).map((score) => (
                <button
                  key={score}
                  type="button"
                  onClick={() => onUpdateConfig({ ...config, minConfluenceScore: score })}
                  className={`py-1 rounded text-[11px] font-medium cursor-pointer ${
                    config.minConfluenceScore === score
                      ? 'bg-[#222936] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {score}/3
                </button>
              ))}
            </div>
          </div>
          <div>
            <label
              className="block text-[10px] text-slate-400 mb-1"
              title="Ограничивает суммарную маржу (залог) всех одновременно открытых сделок в % от баланса USD, без учёта умножения плечом."
            >
              Лимит маржи USD ({config.maxConcurrentExposurePercent}%)
            </label>
            <input
              type="range"
              min={10}
              max={100}
              step={5}
              value={config.maxConcurrentExposurePercent}
              onChange={(e) =>
                onUpdateConfig({
                  ...config,
                  maxConcurrentExposurePercent: Number(e.target.value),
                })
              }
              className="w-full accent-sky-400 cursor-pointer mt-1"
            />
          </div>
        </div>

        <div className="pt-2 border-t border-white/[0.06] space-y-2.5">
          <div>
            <div className="flex items-center justify-between text-[10px] mb-1">
              <span className="text-slate-400">Макс. спред перед входом</span>
              <span className="font-mono tabular-nums text-white font-semibold">
                {(config.maxSpreadPercent ?? 1.5) > 0
                  ? `${(config.maxSpreadPercent ?? 1.5).toFixed(1)}%`
                  : 'Выкл'}
              </span>
            </div>
            <div className="grid grid-cols-5 gap-1 p-0.5 bg-[#11151D] border border-white/[0.06] rounded-md">
              {([0.5, 1.0, 1.5, 3.0, 0] as const).map((val) => {
                const active =
                  val === 0
                    ? (config.maxSpreadPercent ?? 1.5) === 0
                    : Math.abs((config.maxSpreadPercent ?? 1.5) - val) < 0.05;
                return (
                  <button
                    key={val}
                    type="button"
                    disabled={saving}
                    onClick={() => onUpdateConfig({ ...config, maxSpreadPercent: val })}
                    className={`py-1 rounded text-[11px] font-mono tabular-nums cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#222936] text-white font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {val === 0 ? 'Выкл' : `${val.toFixed(1)}%`}
                  </button>
                );
              })}
            </div>
            <div className="text-[10px] text-slate-500 mt-1">
              Блокирует вход при широком спреде bid/ask (защита от неликвида вроде SHIB)
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <div>
              <div className="text-[11px] font-medium text-slate-200">
                Авто-безубыток SL → вход
              </div>
              <div className="text-[10px] text-slate-500">
                На +50% пути к TP переносит Stop Loss позиции на Dzengi в цену входа
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={config.autoBreakeven ?? true}
              aria-label="Авто-безубыток Stop Loss на Dzengi"
              disabled={saving}
              onClick={() =>
                onUpdateConfig({
                  ...config,
                  autoBreakeven: !(config.autoBreakeven ?? true),
                })
              }
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                (config.autoBreakeven ?? true)
                  ? 'bg-sky-500 border-transparent'
                  : 'bg-[#171C26] border-white/[0.14]'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                  (config.autoBreakeven ?? true) ? 'translate-x-[18px]' : 'translate-x-[3px]'
                }`}
              />
            </button>
          </div>

          <div className="pt-2 border-t border-white/[0.06] space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-medium text-slate-200">
                  Частичная фиксация прибыли (лесенка)
                </div>
                <div className="text-[10px] text-slate-500">
                  Фиксирует долю на +50% (SL → б/у) и +75% к TP (SL → +50%)
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={config.autoPartialTp ?? true}
                aria-label="Частичная фиксация прибыли"
                disabled={saving}
                onClick={() =>
                  onUpdateConfig({
                    ...config,
                    autoPartialTp: !(config.autoPartialTp ?? true),
                  })
                }
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer ${
                  (config.autoPartialTp ?? true)
                    ? 'bg-emerald-500 border-transparent'
                    : 'bg-[#171C26] border-white/[0.14]'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                    (config.autoPartialTp ?? true) ? 'translate-x-[18px]' : 'translate-x-[3px]'
                  }`}
                />
              </button>
            </div>

            {(config.autoPartialTp ?? true) && (() => {
              const mode = config.partialTpMode ?? 'ladder_25_25';
              const singlePct = config.partialTpPercent ?? 50;
              const p1 = mode === 'ladder_35_35' ? 35 : mode === 'single' ? singlePct : 25;
              const p2 = mode === 'ladder_35_35' ? 35 : mode === 'single' ? 0 : 25;
              const rem = 100 - p1 - p2;
              const out50 = p1 * 0.5;
              const out75 = mode === 'single' ? out50 : p1 * 0.5 + p2 * 0.75 + rem * 0.5;
              const out100 = mode === 'single' ? p1 * 0.5 + rem : p1 * 0.5 + p2 * 0.75 + rem;

              return (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-3 gap-1 p-0.5 bg-[#11151D] border border-white/[0.06] rounded-md">
                    {(
                      [
                        { id: 'ladder_25_25', label: '25 / 25 · Опт.' },
                        { id: 'ladder_35_35', label: '35 / 35 · Защ.' },
                        { id: 'single', label: '1 шаг (+50%)' },
                      ] as const
                    ).map((opt) => {
                      const active = mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            onUpdateConfig({ ...config, partialTpMode: opt.id })
                          }
                          className={`py-1 px-1.5 rounded text-[10px] font-medium cursor-pointer transition-colors ${
                            active
                              ? 'bg-emerald-500/20 text-emerald-300 font-semibold'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>

                  {mode === 'single' && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-slate-400">Доля на +50% TP</span>
                      <div className="grid grid-cols-3 gap-1 p-0.5 bg-[#11151D] border border-white/[0.06] rounded-md w-[150px]">
                        {([25, 50, 75] as const).map((pct) => {
                          const active = singlePct === pct;
                          return (
                            <button
                              key={pct}
                              type="button"
                              disabled={saving}
                              onClick={() =>
                                onUpdateConfig({ ...config, partialTpPercent: pct })
                              }
                              className={`py-1 rounded text-[10px] font-mono tabular-nums cursor-pointer transition-colors ${
                                active
                                  ? 'bg-emerald-500/20 text-emerald-300 font-semibold'
                                  : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {pct}%
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="text-[10px] font-mono tabular-nums text-slate-400 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <span>
                      {mode === 'single'
                        ? `Схема: ${p1}% @ +50% / ${rem}% → TP`
                        : `Схема: ${p1}% @ +50% · ${p2}% @ +75% · ${rem}% → TP`}
                    </span>
                    <span className="text-emerald-400/90">
                      Итог от TP: +{out50.toFixed(1)}% / +{out75.toFixed(1)}% / +{out100.toFixed(1)}%
                    </span>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Блок 3: Конструктор торгового правила */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] p-3.5 space-y-3">
        <div className="text-xs font-semibold text-white">Добавить правило торговли</div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <label className="block text-[10px] text-slate-400 mb-1">Токен / Инструмент</label>
            <select
              value={draftSymbol}
              onChange={(e) => {
                setDraftSymbol(e.target.value as CryptoSymbol);
                setRuleValidationError(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg bg-[#141820] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-400"
            >
              {tradableAssets.map((a) => (
                <option key={a.symbol} value={a.symbol}>
                  {getAssetPairLabel(a.symbol)} · {a.dzengiTradeLeverage ? 'Левередж / Спот' : 'Спот'}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[10px] text-slate-400 mb-1">Стратегия</label>
            <select
              value={draftStrategy}
              onChange={(e) => {
                setDraftStrategy(e.target.value as StrategyId);
                setRuleValidationError(null);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg bg-[#141820] border border-white/[0.1] text-xs text-white focus:outline-none focus:border-sky-400"
            >
              {(['bj_bot', 'kea_alpha', 'supertrend', 'rsi_bb'] as StrategyId[]).map((sid) => {
                const info = getPairStrategyPf(draftSymbol, sid);
                const pfText = info ? `PF ${info.pf.toFixed(2)}` : 'PF —';
                return (
                  <option key={sid} value={sid}>
                    {STRATEGY_LABELS[sid]} ({pfText})
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="block text-[10px] text-slate-400 mb-1">
              Режим Dzengi ({resolvedDraft?.dzengiSymbol})
            </label>
            <div className="grid grid-cols-2 gap-1 p-0.5 bg-[#141820] border border-white/[0.08] rounded-lg">
              <button
                type="button"
                disabled={!supportsLeverage}
                onClick={() => setDraftMode('LEVERAGE')}
                className={`py-1.5 rounded text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  effectiveDraftMode === 'LEVERAGE'
                    ? 'bg-[#222936] text-sky-300 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Левередж
              </button>
              <button
                type="button"
                disabled={!supportsSpot}
                onClick={() => setDraftMode('SPOT')}
                className={`py-1.5 rounded text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  effectiveDraftMode === 'SPOT'
                    ? 'bg-[#222936] text-white font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Спот
              </button>
            </div>
          </div>

          <div>
            <label className="block text-[10px] text-slate-400 mb-1">
              Левередж {effectiveDraftMode === 'LEVERAGE' ? `(${draftLeverage}x)` : '(1x Спот)'}
            </label>
            {effectiveDraftMode === 'LEVERAGE' ? (
              <div className="flex items-center gap-1 flex-wrap">
                {availableLeverages.slice(0, 6).map((lev) => (
                  <button
                    key={lev}
                    type="button"
                    onClick={() => setDraftLeverage(lev)}
                    className={`px-2 py-1 rounded text-[11px] font-mono tabular-nums cursor-pointer border ${
                      draftLeverage === lev
                        ? 'bg-sky-500/20 border-sky-400/50 text-sky-200 font-semibold'
                        : 'bg-[#141820] border-white/[0.08] text-slate-400 hover:text-white'
                    }`}
                  >
                    {lev}x
                  </button>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-slate-500 py-1.5">Без кредитного плеча</div>
            )}
          </div>
        </div>

        {!supportsLeverage && (
          <div className="text-[10px] leading-snug text-amber-300/80 bg-amber-500/5 border border-amber-500/20 rounded-lg px-2.5 py-1.5">
            В публичном API Dzengi для {draftAssetInfo.baseAsset} открыт только Спот. Торговля с Левереджем по API доступна для BTC, ETH, XRP, LTC, BCH, SHIB, Gold, Silver, Oil, Gas, US500, US100, US30 и EUR/USD.
          </div>
        )}

        <div>
          <div className="flex items-center justify-between text-[11px] mb-1">
            <span className="text-slate-400">Макс. размер от USD</span>
            <span className="font-mono tabular-nums text-white font-semibold">
              {draftUsdPercent}%
              {usdFree > 0 && (
                <span className="text-slate-400 font-normal ml-1.5">
                  (${previewMarginUsd.toFixed(2)} маржа → ${previewNotionalUsd.toFixed(2)} позиция)
                </span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="range"
              min={1}
              max={50}
              step={1}
              value={draftUsdPercent}
              onChange={(e) => setDraftUsdPercent(Number(e.target.value))}
              className="flex-1 accent-sky-400 cursor-pointer"
            />
            <div className="flex items-center gap-1 shrink-0">
              {[5, 10, 20].map((pct) => (
                <button
                  key={pct}
                  type="button"
                  onClick={() => setDraftUsdPercent(pct)}
                  className={`px-2 py-0.5 rounded text-[10px] font-mono tabular-nums cursor-pointer ${
                    draftUsdPercent === pct
                      ? 'bg-[#222936] text-white font-semibold'
                      : 'bg-[#141820] text-slate-400 hover:text-white'
                  }`}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-300">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={draftAttachSlTp}
              onChange={(e) => setDraftAttachSlTp(e.target.checked)}
              className="rounded border-white/20 bg-[#141820] accent-sky-400"
            />
            <span>Ставить SL / TP сигнала</span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={draftCloseOnExit}
              onChange={(e) => setDraftCloseOnExit(e.target.checked)}
              className="rounded border-white/20 bg-[#141820] accent-sky-400"
            />
            <span>Закрывать по Exit</span>
          </label>
        </div>

        <div
          className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] border ${
            isDraftPfAllowed
              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/25 text-rose-300'
          }`}
        >
          <span className="truncate">
            {isDraftPfAllowed
              ? `Допущено (PF > 1 · ${draftPfInfo!.totalTrades} сд.)`
              : draftPfInfo
              ? `Блок: нужен PF > 1 (сейчас ${draftPfInfo.totalTrades} сд.)`
              : 'Блок: нет статистики 30м (нужен PF > 1)'}
          </span>
          <span className="font-mono tabular-nums font-semibold shrink-0">
            PF {draftPfInfo ? draftPfInfo.pf.toFixed(2) : '—'}
          </span>
        </div>

        {ruleValidationError && (
          <div className="rounded-lg px-2.5 py-1.5 text-[11px] bg-rose-500/10 border border-rose-500/30 text-rose-300">
            {ruleValidationError}
          </div>
        )}

        <button
          type="button"
          onClick={handleAddRule}
          disabled={saving || !resolvedDraft || !isDraftPfAllowed}
          className="w-full py-2 px-3 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>
            {isDraftPfAllowed
              ? `Сохранить правило (${draftAssetInfo.baseAsset} · ${STRATEGY_LABELS[draftStrategy].split(' ')[0]})`
              : `Только при PF > 1 (${draftAssetInfo.baseAsset})`}
          </span>
        </button>
      </div>

      {tradeFeedback && (
        <div
          className={`rounded-lg px-3 py-2 text-[11px] border ${
            tradeFeedback.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}
        >
          {tradeFeedback.message}
        </div>
      )}

      {/* Блок 4: Активные правила */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] overflow-hidden">
        <div className="px-3.5 py-2.5 border-b border-white/[0.06] flex items-center justify-between gap-2">
          <div>
            <span className="text-xs font-semibold text-white">
              Активные правила ({config.rules.length})
            </span>
            <div className="text-[10px] text-slate-500">
              Макс. 1 открытая сделка по паре внутри каждой стратегии
            </div>
          </div>
          <span className="text-[10px] text-slate-400 shrink-0">
            {config.dryRun ? 'Тест-режим' : 'Боевой режим'}
          </span>
        </div>

        <div className="divide-y divide-white/[0.06]">
          {config.rules.map((rule) => {
            const resolved = resolveDzengiOrderSymbol(rule.symbol, rule.marketMode);
            const asset = getAssetInfo(rule.symbol);
            const pfInfo = getPairStrategyPf(rule.symbol, rule.strategyId);
            const pfOk = pfInfo !== null && pfInfo.pf > 1;
            return (
              <div key={rule.id} className="p-3 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap text-xs">
                      <span className="font-semibold text-white">{asset.baseAsset}</span>
                      <span className="text-slate-500">·</span>
                      <span className="text-sky-300 font-medium">
                        {rule.strategyId === 'bj_bot'
                          ? 'Bj Bot'
                          : rule.strategyId === 'kea_alpha'
                          ? 'KEA-30m'
                          : rule.strategyId === 'supertrend'
                          ? 'SuperTrend'
                          : 'RSI+BB'}
                      </span>
                      <span className="text-slate-500">·</span>
                      <span className="font-mono tabular-nums text-amber-300">
                        {rule.marketMode === 'LEVERAGE' ? `${rule.leverage}x` : 'Спот'}
                      </span>
                      <span className="text-slate-500">·</span>
                      <span className="font-mono tabular-nums text-emerald-300">
                        макс. {rule.maxUsdPercent}% USD
                      </span>
                      <span className="text-slate-500">·</span>
                      <span
                        className={`font-mono tabular-nums font-semibold ${
                          pfOk
                            ? 'text-emerald-400'
                            : pfInfo
                            ? 'text-rose-400'
                            : 'text-slate-400'
                        }`}
                        title={
                          pfInfo
                            ? `Profit Factor (30м) по ${pfInfo.totalTrades} сделкам`
                            : 'Нет закрытых 30м сделок для расчёта Profit Factor'
                        }
                      >
                        PF {pfInfo ? pfInfo.pf.toFixed(2) : '—'}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">
                      {resolved?.dzengiSymbol || rule.symbol}
                      {rule.attachSlTp ? ' · SL/TP' : ''}
                      {rule.closeOnExitSignal ? ' · Авто-закрытие' : ''}
                      {!pfOk ? ' · PF ≤ 1' : ''}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rule.enabled}
                      onClick={() => handleToggleRule(rule.id)}
                      className={`relative inline-flex h-4.5 w-8 items-center rounded-full border transition-colors cursor-pointer ${
                        rule.enabled ? 'bg-sky-500 border-transparent' : 'bg-[#171C26] border-white/[0.14]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3 w-3 transform rounded-full bg-white transition-transform ${
                          rule.enabled ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                    {config.rules.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteRule(rule.id)}
                        className="text-slate-500 hover:text-rose-400 transition-colors cursor-pointer"
                        title="Удалить правило"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 pt-0.5">
                  <button
                    type="button"
                    disabled={busyActionId !== null}
                    onClick={() => handleRunManual(rule, 'BUY')}
                    className="flex-1 py-1 px-2 rounded border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-[10px] font-medium flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-2.5 h-2.5" />
                    <span>{config.dryRun ? 'Сим. BUY' : 'Ордер BUY'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyActionId !== null}
                    onClick={() => handleRunManual(rule, 'SELL')}
                    className="flex-1 py-1 px-2 rounded border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-[10px] font-medium flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-2.5 h-2.5" />
                    <span>{config.dryRun ? 'Сим. SELL' : 'Ордер SELL'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Блок 5: Открытые позиции Dzengi */}
      {positions.length > 0 && (
        <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-white/[0.06] text-xs font-semibold text-white">
            Открытые позиции Dzengi ({positions.length})
          </div>
          <div className="divide-y divide-white/[0.06]">
            {positions.map((pos) => (
              <div key={pos.positionId} className="p-3 flex items-center justify-between gap-2 text-[11px]">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap font-mono tabular-nums">
                    <span className="font-sans font-semibold text-white">{pos.symbol}</span>
                    {pos.strategyId && (
                      <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 font-sans text-[10px] font-medium">
                        {pos.strategyId === 'bj_bot'
                          ? 'Bj Bot'
                          : pos.strategyId === 'kea_alpha'
                          ? 'KEA-30m'
                          : pos.strategyId === 'supertrend'
                          ? 'SuperTrend'
                          : 'RSI+BB'}
                      </span>
                    )}
                    {pos.appSymbol && pos.strategyId && (() => {
                      const posPf = getPairStrategyPf(pos.appSymbol, pos.strategyId);
                      return (
                        <span
                          className={`text-[10px] font-mono tabular-nums font-semibold ${
                            posPf && posPf.pf > 1
                              ? 'text-emerald-400'
                              : posPf
                              ? 'text-rose-400'
                              : 'text-slate-400'
                          }`}
                        >
                          PF {posPf ? posPf.pf.toFixed(2) : '—'}
                        </span>
                      );
                    })()}
                    <span className={pos.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>
                      {pos.side}
                    </span>
                    <span className="text-slate-300">{pos.quantity}</span>
                    {pos.leverage ? <span className="text-amber-300">{pos.leverage}x</span> : null}
                  </div>
                  <div className="text-[10px] font-mono tabular-nums text-slate-400">
                    Вход ${formatCryptoPrice(pos.openPrice, pos.appSymbol || 'BTCUSDT')}
                    {typeof pos.unrealizedPnl === 'number' && (
                      <span
                        className={`ml-2 font-semibold ${
                          pos.unrealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        PnL {pos.unrealizedPnl >= 0 ? '+' : ''}
                        ${pos.unrealizedPnl.toFixed(2)}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyActionId === `close-${pos.positionId}`}
                  onClick={() => handleClosePos(pos.positionId)}
                  className="px-2.5 py-1 rounded border border-rose-500/30 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 text-[10px] font-medium flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <XCircle className="w-3 h-3" />
                  <span>Закрыть</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Блок 6: Журнал исполнения */}
      <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] overflow-hidden">
        <div className="px-3.5 py-2.5 border-b border-white/[0.06] flex items-center justify-between">
          <span className="text-xs font-semibold text-white">
            Журнал ордеров{logs.length > 0 ? ` (${logs.length})` : ''}
          </span>
          {currentSpotPrice > 0 && (
            <span className="text-[10px] font-mono tabular-nums text-slate-500">
              {getAssetPairLabel(currentSymbol)} ${formatCryptoPrice(currentSpotPrice, currentSymbol)}
            </span>
          )}
        </div>
        {logs.length === 0 ? (
          <div className="px-3.5 py-4 text-[11px] text-slate-500 leading-relaxed">
            Записей пока нет — здесь будут появляться исполнения, симуляции, пропуски и ошибки по сигналам или ручным кнопкам.
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06] max-h-[260px] overflow-y-auto">
            {logs.slice(0, 30).map((log) => {
              const hasOutcome = typeof log.priceChangePercent === 'number';
              const pxPct = log.priceChangePercent ?? 0;
              const pnlPct = log.pnlPercent;
              return (
                <div key={log.id} className="px-3 py-2 text-[11px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`font-semibold shrink-0 ${
                          log.status === 'EXECUTED'
                            ? 'text-emerald-400'
                            : log.status === 'SIMULATED'
                            ? 'text-amber-300'
                            : log.status === 'ERROR'
                            ? 'text-rose-400'
                            : 'text-slate-400'
                        }`}
                      >
                        {log.status === 'EXECUTED'
                          ? 'ИСПОЛНЕНО'
                          : log.status === 'SIMULATED'
                          ? 'СИМУЛЯЦИЯ'
                          : log.status === 'ERROR'
                          ? 'ОШИБКА'
                          : 'ПРОПУЩЕНО'}
                      </span>

                      {log.action === 'BREAKEVEN' && (
                        <span className="px-1.5 py-0.5 rounded font-sans text-[10px] font-semibold bg-sky-500/15 text-sky-300 border border-sky-500/25 shrink-0">
                          SL → БЕЗУБЫТОК
                        </span>
                      )}

                      {log.action === 'PARTIAL_TP' && (
                        <span className="px-1.5 py-0.5 rounded font-sans text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0">
                          ЧАСТ. TP ({log.maxUsdPercent || 50}%)
                        </span>
                      )}

                      {hasOutcome && (
                        <span
                          className={`px-1.5 py-0.5 rounded font-mono tabular-nums text-[10px] font-semibold ${
                            pxPct >= 0
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25'
                              : 'bg-rose-500/15 text-rose-300 border border-rose-500/25'
                          }`}
                        >
                          Цена {pxPct >= 0 ? '+' : ''}
                          {pxPct.toFixed(2)}%
                        </span>
                      )}

                      {typeof pnlPct === 'number' && (log.leverage > 1 || typeof log.pnlUsd === 'number') && (
                        <span
                          className={`px-1.5 py-0.5 rounded font-mono tabular-nums text-[10px] font-semibold ${
                            pnlPct >= 0
                              ? 'bg-sky-500/15 text-sky-300 border border-sky-500/25'
                              : 'bg-rose-500/15 text-rose-300 border border-rose-500/25'
                          }`}
                        >
                          Итог {pnlPct >= 0 ? '+' : ''}
                          {pnlPct.toFixed(2)}%
                          {typeof log.pnlUsd === 'number' && !isNaN(log.pnlUsd)
                            ? ` (${log.pnlUsd >= 0 ? '+' : ''}$${log.pnlUsd.toFixed(2)})`
                            : ''}
                        </span>
                      )}
                    </div>

                    <span className="text-[10px] font-mono tabular-nums text-slate-500 shrink-0">
                      {new Date(log.timestamp).toLocaleTimeString('ru-RU', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                  </div>

                  {hasOutcome && log.entryPrice && log.exitPrice && (
                    <div className="text-[10px] font-mono tabular-nums text-slate-400">
                      Вход ${formatCryptoPrice(log.entryPrice, log.symbol)} → Выход $
                      {formatCryptoPrice(log.exitPrice, log.symbol)}
                    </div>
                  )}

                  <div className="text-slate-300 leading-snug">{log.message}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
