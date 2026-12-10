/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  CRYPTO_ASSETS,
  CryptoSymbol,
  CustomStatsDateRange,
  getAssetPairLabel,
  StatsPeriodFilter,
  StrategyPairStats,
} from '../types/crypto';
import {
  filterPairStatsByPeriod,
  formatStatsPeriodLabel,
  groupPairStatsByMonth,
} from '../math/strategyStats';

type ChartMode = 'equity' | 'pf' | 'monthly';

interface StatsAnalyticsChartProps {
  symbol: CryptoSymbol;
  onSelectSymbol: (sym: CryptoSymbol) => void;
  selectedStrategy: 'rsi_bb' | 'bj_bot' | 'kea_alpha' | 'supertrend' | 'both';
  statsPeriod: StatsPeriodFilter;
  customRange: CustomStatsDateRange;
  nowMs: number;
  activePairStats?: {
    rsi_bb: StrategyPairStats;
    bj_bot: StrategyPairStats;
    kea_alpha?: StrategyPairStats;
    supertrend?: StrategyPairStats;
  };
  rawActivePairStats?: {
    rsi_bb: StrategyPairStats;
    bj_bot: StrategyPairStats;
    kea_alpha?: StrategyPairStats;
    supertrend?: StrategyPairStats;
  };
  stats30mBySymbol: Partial<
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
}

interface EquityPoint {
  ts: number;
  cumPnl: number;
  tradePnl: number;
  label: string;
  direction?: 'LONG' | 'SHORT';
  isArchiveMilestone?: boolean;
}

function buildEquityPoints(st?: StrategyPairStats): {
  points: EquityPoint[];
  maxDrawdown: number;
} {
  if (!st || st.totalTrades === 0) {
    return { points: [], maxDrawdown: 0 };
  }

  const chronRaw = [...st.trades].sort((a, b) => a.exitTimestamp - b.exitTimestamp);
  const rawSum = chronRaw.reduce((acc, t) => acc + t.pnlPercent, 0);
  const earliestRawTs = chronRaw.length > 0 ? chronRaw[0].exitTimestamp : Infinity;

  const priorArchives = (st.monthlyArchives || [])
    .filter((m) => m.periodEndTimestamp > 0 && m.periodEndTimestamp < earliestRawTs)
    .sort((a, b) => a.periodEndTimestamp - b.periodEndTimestamp);

  const priorArchSum = priorArchives.reduce((acc, m) => acc + m.totalPnlPercent, 0);
  const remainderOffset = Number((st.totalPnlPercent - (rawSum + priorArchSum)).toFixed(4));

  const points: EquityPoint[] = [];
  let cum = Math.abs(remainderOffset) > 0.05 && priorArchives.length === 0 ? remainderOffset : 0;

  const firstTs =
    priorArchives.length > 0
      ? priorArchives[0].periodStartTimestamp || priorArchives[0].periodEndTimestamp - 86400000
      : chronRaw.length > 0
      ? chronRaw[0].entryTimestamp || chronRaw[0].exitTimestamp - 1800000
      : Date.now();

  points.push({
    ts: firstTs,
    cumPnl: cum,
    tradePnl: 0,
    label: 'Старт периода',
  });

  if (priorArchives.length > 0 && Math.abs(remainderOffset) > 0.05) {
    cum += remainderOffset;
  }

  for (const m of priorArchives) {
    cum += m.totalPnlPercent;
    points.push({
      ts: m.periodEndTimestamp,
      cumPnl: cum,
      tradePnl: m.totalPnlPercent,
      label: `${m.monthLabel} (архив)`,
      isArchiveMilestone: true,
    });
  }

  for (const t of chronRaw) {
    cum += t.pnlPercent;
    points.push({
      ts: t.exitTimestamp,
      cumPnl: cum,
      tradePnl: t.pnlPercent,
      label: new Date(t.exitTimestamp).toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }),
      direction: t.direction,
    });
  }

  let peak = points[0]?.cumPnl ?? 0;
  let maxDd = 0;
  for (const p of points) {
    if (p.cumPnl > peak) peak = p.cumPnl;
    const dd = peak - p.cumPnl;
    if (dd > maxDd) maxDd = dd;
  }

  return { points, maxDrawdown: maxDd };
}

function combinePfRowStats(items: Array<StrategyPairStats | undefined>) {
  let totalTrades = 0;
  let winningTrades = 0;
  let losingTrades = 0;
  let totalPnlPercent = 0;
  let grossProfit = 0;
  let grossLoss = 0;

  for (const st of items) {
    if (!st || st.totalTrades === 0) continue;
    totalTrades += st.totalTrades;
    winningTrades += st.winningTrades;
    losingTrades += st.losingTrades;
    totalPnlPercent += st.totalPnlPercent;
    grossProfit += st.winningTrades * st.avgWinPercent;
    grossLoss += st.losingTrades * Math.abs(st.avgLossPercent);
  }

  const winRate = totalTrades > 0 ? (winningTrades / totalTrades) * 100 : 0;
  const profitFactor =
    grossLoss > 0.0001 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;

  return {
    totalTrades,
    winningTrades,
    losingTrades,
    winRate,
    totalPnlPercent,
    profitFactor,
  };
}

export const StatsAnalyticsChart: React.FC<StatsAnalyticsChartProps> = ({
  symbol,
  onSelectSymbol,
  selectedStrategy,
  statsPeriod,
  customRange,
  nowMs,
  activePairStats,
  rawActivePairStats,
  stats30mBySymbol,
}) => {
  const [chartMode, setChartMode] = useState<ChartMode>('equity');
  const [hoveredEquityIdx, setHoveredEquityIdx] = useState<number | null>(null);
  const [hoveredPfSymbol, setHoveredPfSymbol] = useState<CryptoSymbol | null>(null);
  const [hoveredMonthKey, setHoveredMonthKey] = useState<string | null>(null);

  const singleStats: StrategyPairStats | undefined =
    selectedStrategy === 'bj_bot'
      ? activePairStats?.bj_bot
      : selectedStrategy === 'kea_alpha'
      ? activePairStats?.kea_alpha
      : selectedStrategy === 'supertrend'
      ? activePairStats?.supertrend
      : activePairStats?.rsi_bb;

  const periodLabel = formatStatsPeriodLabel(
    singleStats?.periodStartTimestamp ?? activePairStats?.bj_bot.periodStartTimestamp,
    singleStats?.periodEndTimestamp ?? activePairStats?.bj_bot.periodEndTimestamp
  );

  // 1. Кривая доходности (Equity Curve)
  const equityData = useMemo(() => {
    if (selectedStrategy !== 'both') {
      const { points, maxDrawdown } = buildEquityPoints(singleStats);
      return {
        isBoth: false as const,
        singlePoints: points,
        maxDrawdown,
        endPnl: singleStats?.totalPnlPercent ?? 0,
      };
    }

    const rsi = buildEquityPoints(activePairStats?.rsi_bb);
    const bj = buildEquityPoints(activePairStats?.bj_bot);
    const kea = buildEquityPoints(activePairStats?.kea_alpha);
    const st = buildEquityPoints(activePairStats?.supertrend);
    return {
      isBoth: true as const,
      series: [
        {
          id: 'rsi_bb' as const,
          label: 'RSI+BB',
          color: '#38bdf8',
          ...rsi,
          endPnl: activePairStats?.rsi_bb.totalPnlPercent ?? 0,
        },
        {
          id: 'bj_bot' as const,
          label: 'Bj Bot',
          color: '#34d399',
          ...bj,
          endPnl: activePairStats?.bj_bot.totalPnlPercent ?? 0,
        },
        {
          id: 'kea_alpha' as const,
          label: 'KEA-30m',
          color: '#e879f9',
          ...kea,
          endPnl: activePairStats?.kea_alpha?.totalPnlPercent ?? 0,
        },
        {
          id: 'supertrend' as const,
          label: 'SuperTrend',
          color: '#fb923c',
          ...st,
          endPnl: activePairStats?.supertrend?.totalPnlPercent ?? 0,
        },
      ],
    };
  }, [selectedStrategy, singleStats, activePairStats]);

  // 2. Рейтинг Profit Factor по всем активам за выбранный период
  const pfRanking = useMemo(() => {
    const rows = CRYPTO_ASSETS.map((asset) => {
      const bundle = stats30mBySymbol[asset.symbol];
      if (!bundle) return null;

      if (selectedStrategy === 'both') {
        const r = filterPairStatsByPeriod(bundle.rsi_bb, statsPeriod, nowMs, customRange);
        const b = filterPairStatsByPeriod(bundle.bj_bot, statsPeriod, nowMs, customRange);
        const k = bundle.kea_alpha
          ? filterPairStatsByPeriod(bundle.kea_alpha, statsPeriod, nowMs, customRange)
          : undefined;
        const s = bundle.supertrend
          ? filterPairStatsByPeriod(bundle.supertrend, statsPeriod, nowMs, customRange)
          : undefined;
        const combined = combinePfRowStats([r, b, k, s]);
        if (combined.totalTrades === 0) return null;
        return { asset, ...combined };
      }

      const rawTarget =
        selectedStrategy === 'bj_bot'
          ? bundle.bj_bot
          : selectedStrategy === 'kea_alpha'
          ? bundle.kea_alpha
          : selectedStrategy === 'supertrend'
          ? bundle.supertrend
          : bundle.rsi_bb;
      if (!rawTarget) return null;
      const st = filterPairStatsByPeriod(rawTarget, statsPeriod, nowMs, customRange);
      if (st.totalTrades === 0) return null;
      return {
        asset,
        totalTrades: st.totalTrades,
        winningTrades: st.winningTrades,
        losingTrades: st.losingTrades,
        winRate: st.winRate,
        totalPnlPercent: st.totalPnlPercent,
        profitFactor: st.profitFactor,
      };
    }).filter((x): x is NonNullable<typeof x> => x !== null);

    rows.sort((a, b) => {
      if (Math.abs(b.profitFactor - a.profitFactor) > 0.001) {
        return b.profitFactor - a.profitFactor;
      }
      return b.totalPnlPercent - a.totalPnlPercent;
    });

    return rows;
  }, [stats30mBySymbol, selectedStrategy, statsPeriod, nowMs, customRange]);

  // 3. Помесячная динамика (хронологически слева направо)
  const monthlyChartRows = useMemo(() => {
    if (!rawActivePairStats) return [];
    const rsiM = groupPairStatsByMonth(rawActivePairStats.rsi_bb);
    const bjM = groupPairStatsByMonth(rawActivePairStats.bj_bot);
    const keaM = rawActivePairStats.kea_alpha
      ? groupPairStatsByMonth(rawActivePairStats.kea_alpha)
      : [];
    const stM = rawActivePairStats.supertrend
      ? groupPairStatsByMonth(rawActivePairStats.supertrend)
      : [];

    if (selectedStrategy !== 'both') {
      const list =
        selectedStrategy === 'bj_bot'
          ? bjM
          : selectedStrategy === 'kea_alpha'
          ? keaM
          : selectedStrategy === 'supertrend'
          ? stM
          : rsiM;
      return [...list]
        .sort((a, b) => a.monthKey.localeCompare(b.monthKey))
        .slice(-12)
        .map((m) => ({
          monthKey: m.monthKey,
          monthLabel: m.monthLabel,
          shortLabel: new Date(
            Number(m.monthKey.split('-')[0]),
            Number(m.monthKey.split('-')[1]) - 1,
            1
          )
            .toLocaleDateString('ru-RU', { month: 'short', year: '2-digit' })
            .replace('.', ''),
          single: m.stats,
          rsi: undefined as StrategyPairStats | undefined,
          bj: undefined as StrategyPairStats | undefined,
          kea: undefined as StrategyPairStats | undefined,
          st: undefined as StrategyPairStats | undefined,
        }));
    }

    const keys = Array.from(
      new Set([
        ...rsiM.map((m) => m.monthKey),
        ...bjM.map((m) => m.monthKey),
        ...keaM.map((m) => m.monthKey),
        ...stM.map((m) => m.monthKey),
      ])
    )
      .sort((a, b) => a.localeCompare(b))
      .slice(-12);

    return keys.map((key) => {
      const rRow = rsiM.find((m) => m.monthKey === key);
      const bRow = bjM.find((m) => m.monthKey === key);
      const kRow = keaM.find((m) => m.monthKey === key);
      const sRow = stM.find((m) => m.monthKey === key);
      const [yStr, mStr] = key.split('-');
      const shortLabel = new Date(Number(yStr), Number(mStr) - 1, 1)
        .toLocaleDateString('ru-RU', { month: 'short', year: '2-digit' })
        .replace('.', '');
      return {
        monthKey: key,
        monthLabel:
          rRow?.monthLabel || bRow?.monthLabel || kRow?.monthLabel || sRow?.monthLabel || key,
        shortLabel,
        single: undefined as StrategyPairStats | undefined,
        rsi: rRow?.stats,
        bj: bRow?.stats,
        kea: kRow?.stats,
        st: sRow?.stats,
      };
    });
  }, [rawActivePairStats, selectedStrategy]);

  const W = 760;
  const H = 228;
  const PAD_L = 54;
  const PAD_R = 16;
  const PAD_T = 16;
  const PAD_B = 34;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const renderEquityChart = () => {
    if (!equityData.isBoth) {
      const pts = equityData.singlePoints;
      if (pts.length < 2) {
        return (
          <div className="py-12 px-4 text-center text-xs text-slate-500">
            Для построения кривой доходности по {getAssetPairLabel(symbol)} пока недостаточно сделок.
          </div>
        );
      }

      const vals = pts.map((p) => p.cumPnl);
      const minV = Math.min(0, ...vals);
      const maxV = Math.max(0, ...vals);
      const span = Math.max(1, maxV - minV);
      const yMin = minV - span * 0.08;
      const yMax = maxV + span * 0.1;
      const ySpan = yMax - yMin;

      const xForIdx = (i: number) => PAD_L + (i / (pts.length - 1)) * plotW;
      const yForVal = (v: number) => PAD_T + ((yMax - v) / ySpan) * plotH;
      const zeroY = yForVal(0);

      const coords = pts.map((p, i) => ({
        x: xForIdx(i),
        y: yForVal(p.cumPnl),
        p,
        i,
      }));

      const polylineStr = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
      const areaStr = `${coords[0].x.toFixed(1)},${zeroY.toFixed(1)} ${polylineStr} ${coords[
        coords.length - 1
      ].x.toFixed(1)},${zeroY.toFixed(1)}`;
      const isPositiveEnd = equityData.endPnl >= 0;
      const strokeColor = isPositiveEnd ? '#34d399' : '#fb7185';
      const activeIdx =
        hoveredEquityIdx !== null && hoveredEquityIdx < pts.length ? hoveredEquityIdx : null;
      const activePoint = activeIdx !== null ? coords[activeIdx] : null;

      const xTickIndices = Array.from(
        new Set([
          0,
          Math.floor((pts.length - 1) * 0.25),
          Math.floor((pts.length - 1) * 0.5),
          Math.floor((pts.length - 1) * 0.75),
          pts.length - 1,
        ])
      );

      return (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-3 text-xs font-mono tabular-nums min-h-[20px]">
            {activePoint ? (
              <>
                <span className="text-slate-300 truncate font-sans">
                  {activePoint.p.label}
                  {activePoint.p.direction ? ` · ${activePoint.p.direction}` : ''}
                </span>
                <span className="shrink-0">
                  {activePoint.p.tradePnl !== 0 && (
                    <span
                      className={
                        activePoint.p.tradePnl >= 0 ? 'text-emerald-400 mr-3' : 'text-rose-400 mr-3'
                      }
                    >
                      Сделка: {activePoint.p.tradePnl >= 0 ? '+' : ''}
                      {activePoint.p.tradePnl.toFixed(2)}%
                    </span>
                  )}
                  <strong
                    className={activePoint.p.cumPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}
                  >
                    Итог: {activePoint.p.cumPnl >= 0 ? '+' : ''}
                    {activePoint.p.cumPnl.toFixed(2)}%
                  </strong>
                </span>
              </>
            ) : (
              <>
                <span className="text-slate-400 font-sans truncate">
                  {getAssetPairLabel(symbol)} · Сделок:{' '}
                  <span className="font-mono text-slate-200">{singleStats?.totalTrades ?? 0}</span> ·
                  Макс. просадка:{' '}
                  <span className="font-mono text-rose-400">
                    -{equityData.maxDrawdown.toFixed(2)}%
                  </span>
                </span>
                <span
                  className={`font-semibold shrink-0 ${
                    isPositiveEnd ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {isPositiveEnd ? '+' : ''}
                  {equityData.endPnl.toFixed(2)}%
                </span>
              </>
            )}
          </div>

          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-56 sm:h-60 select-none overflow-visible"
            onMouseLeave={() => setHoveredEquityIdx(null)}
          >
            <defs>
              <linearGradient id="eqAreaGradWide" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={strokeColor} stopOpacity="0.22" />
                <stop offset="100%" stopColor={strokeColor} stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Опорные горизонтальные линии */}
            <line
              x1={PAD_L}
              y1={PAD_T}
              x2={W - PAD_R}
              y2={PAD_T}
              stroke="rgba(255,255,255,0.05)"
              strokeWidth="1"
            />
            <line
              x1={PAD_L}
              y1={zeroY}
              x2={W - PAD_R}
              y2={zeroY}
              stroke="rgba(255,255,255,0.18)"
              strokeDasharray="4 4"
              strokeWidth="1"
            />
            <line
              x1={PAD_L}
              y1={PAD_T + plotH}
              x2={W - PAD_R}
              y2={PAD_T + plotH}
              stroke="rgba(255,255,255,0.05)"
              strokeWidth="1"
            />

            {/* Подписи Y */}
            <text
              x={PAD_L - 8}
              y={PAD_T + 6}
              textAnchor="end"
              className="fill-slate-400 text-[10px] font-mono"
            >
              {maxV >= 0 ? `+${maxV.toFixed(1)}%` : `${maxV.toFixed(1)}%`}
            </text>
            <text
              x={PAD_L - 8}
              y={zeroY + 3}
              textAnchor="end"
              className="fill-slate-300 text-[10px] font-mono"
            >
              0%
            </text>
            {minV < -0.1 && (
              <text
                x={PAD_L - 8}
                y={PAD_T + plotH + 2}
                textAnchor="end"
                className="fill-slate-400 text-[10px] font-mono"
              >
                {minV.toFixed(1)}%
              </text>
            )}

            <polygon points={areaStr} fill="url(#eqAreaGradWide)" />
            <polyline
              fill="none"
              stroke={strokeColor}
              strokeWidth="2.2"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={polylineStr}
            />

            {/* Точки сделок (показываем при <= 50 точках) */}
            {coords.length <= 50 &&
              coords.slice(1).map((c) => (
                <circle
                  key={c.i}
                  cx={c.x}
                  cy={c.y}
                  r={activeIdx === c.i ? 4.5 : 2.3}
                  fill={c.p.tradePnl >= 0 ? '#34d399' : '#fb7185'}
                  stroke="#11151D"
                  strokeWidth="1"
                />
              ))}

            {activePoint && (
              <>
                <line
                  x1={activePoint.x}
                  y1={PAD_T}
                  x2={activePoint.x}
                  y2={PAD_T + plotH}
                  stroke="rgba(255,255,255,0.25)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                />
                <circle
                  cx={activePoint.x}
                  cy={activePoint.y}
                  r="5"
                  fill={strokeColor}
                  stroke="#11151D"
                  strokeWidth="1.5"
                />
              </>
            )}

            {coords.map((c, idx) => {
              const prevX = idx === 0 ? PAD_L : (coords[idx - 1].x + c.x) / 2;
              const nextX =
                idx === coords.length - 1 ? W - PAD_R : (c.x + coords[idx + 1].x) / 2;
              return (
                <rect
                  key={idx}
                  x={prevX}
                  y={PAD_T}
                  width={Math.max(4, nextX - prevX)}
                  height={plotH}
                  fill="transparent"
                  className="cursor-crosshair"
                  onMouseEnter={() => setHoveredEquityIdx(idx)}
                />
              );
            })}

            {xTickIndices.map((idx) => (
              <text
                key={idx}
                x={coords[idx].x}
                y={H - 10}
                textAnchor={idx === 0 ? 'start' : idx === pts.length - 1 ? 'end' : 'middle'}
                className="fill-slate-500 text-[10px] font-mono"
              >
                {new Date(pts[idx].ts).toLocaleDateString('ru-RU', {
                  day: '2-digit',
                  month: '2-digit',
                })}
              </text>
            ))}
          </svg>
        </div>
      );
    }

    // Режим «Все 3» стратегии
    const activeSeries = equityData.series.filter((s) => s.points.length >= 2);
    if (activeSeries.length === 0) {
      return (
        <div className="py-12 px-4 text-center text-xs text-slate-500">
          Для сравнения кривых доходности по {getAssetPairLabel(symbol)} пока недостаточно сделок.
        </div>
      );
    }

    const allPoints = activeSeries.flatMap((s) => s.points);
    const minTs = Math.min(...allPoints.map((p) => p.ts));
    const maxTs = Math.max(...allPoints.map((p) => p.ts));
    const tsSpan = Math.max(1, maxTs - minTs);
    const minV = Math.min(0, ...allPoints.map((p) => p.cumPnl));
    const maxV = Math.max(0, ...allPoints.map((p) => p.cumPnl));
    const span = Math.max(1, maxV - minV);
    const yMin = minV - span * 0.08;
    const yMax = maxV + span * 0.1;
    const ySpan = yMax - yMin;

    const xForTs = (ts: number) => PAD_L + ((ts - minTs) / tsSpan) * plotW;
    const yForVal = (v: number) => PAD_T + ((yMax - v) / ySpan) * plotH;
    const zeroY = yForVal(0);

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between flex-wrap gap-x-4 gap-y-1 text-xs font-mono tabular-nums">
          <span className="text-slate-400 font-sans">{getAssetPairLabel(symbol)} · Сравнение стратегий</span>
          <div className="flex items-center gap-4 flex-wrap">
            {equityData.series.map((s) => (
              <span key={s.id} className="flex items-center gap-1.5">
                <span
                  className="w-3 h-0.5 rounded-full shrink-0"
                  style={{ backgroundColor: s.color }}
                />
                <span className="font-sans text-slate-300">{s.label}</span>
                <span className={s.endPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {s.endPnl >= 0 ? '+' : ''}
                  {s.endPnl.toFixed(1)}%
                </span>
              </span>
            ))}
          </div>
        </div>

        <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-56 sm:h-60 select-none overflow-visible">
          <text
            x={PAD_L - 8}
            y={PAD_T + 6}
            textAnchor="end"
            className="fill-slate-400 text-[10px] font-mono"
          >
            {maxV >= 0 ? `+${maxV.toFixed(1)}%` : `${maxV.toFixed(1)}%`}
          </text>
          <text
            x={PAD_L - 8}
            y={zeroY + 3}
            textAnchor="end"
            className="fill-slate-300 text-[10px] font-mono"
          >
            0%
          </text>
          {minV < -0.1 && (
            <text
              x={PAD_L - 8}
              y={PAD_T + plotH + 2}
              textAnchor="end"
              className="fill-slate-400 text-[10px] font-mono"
            >
              {minV.toFixed(1)}%
            </text>
          )}
          <line
            x1={PAD_L}
            y1={zeroY}
            x2={W - PAD_R}
            y2={zeroY}
            stroke="rgba(255,255,255,0.18)"
            strokeDasharray="4 4"
            strokeWidth="1"
          />

          {activeSeries.map((s) => {
            const poly = s.points
              .map((p) => `${xForTs(p.ts).toFixed(1)},${yForVal(p.cumPnl).toFixed(1)}`)
              .join(' ');
            const lastP = s.points[s.points.length - 1];
            return (
              <g key={s.id}>
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2.1"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={poly}
                />
                <circle cx={xForTs(lastP.ts)} cy={yForVal(lastP.cumPnl)} r="3.5" fill={s.color} />
              </g>
            );
          })}

          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const ts = minTs + tsSpan * frac;
            return (
              <text
                key={frac}
                x={xForTs(ts)}
                y={H - 10}
                textAnchor={frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle'}
                className="fill-slate-500 text-[10px] font-mono"
              >
                {new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })}
              </text>
            );
          })}
        </svg>
      </div>
    );
  };

  const renderPfChart = () => {
    if (pfRanking.length === 0) {
      return (
        <div className="py-12 px-4 text-center text-xs text-slate-500">
          За выбранный период нет завершенных сделок для рейтинга Profit Factor.
        </div>
      );
    }

    const profitableCount = pfRanking.filter((r) => r.profitFactor >= 1.0).length;
    const SCALE_MAX = 4.0;
    const yForPf = (pf: number) => {
      const clamped = Math.min(SCALE_MAX, Math.max(0, pf));
      return PAD_T + ((SCALE_MAX - clamped) / SCALE_MAX) * plotH;
    };
    const thresholdY = yForPf(1.0);
    const colW = plotW / pfRanking.length;
    const activeRow =
      (hoveredPfSymbol ? pfRanking.find((r) => r.asset.symbol === hoveredPfSymbol) : null) ||
      pfRanking.find((r) => r.asset.symbol === symbol) ||
      pfRanking[0];

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between flex-wrap gap-2 text-xs font-mono tabular-nums min-h-[20px]">
          <span className="font-sans text-slate-400">
            В плюсе (PF ≥ 1.0):{' '}
            <strong className="font-mono text-emerald-400">{profitableCount}</strong> из{' '}
            <span className="font-mono text-slate-200">{pfRanking.length}</span>
          </span>
          {activeRow && (
            <span className="flex items-center gap-2">
              <strong className="text-white">{getAssetPairLabel(activeRow.asset.symbol)}</strong>
              <span
                className={
                  activeRow.profitFactor >= 1.0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                }
              >
                PF {activeRow.profitFactor.toFixed(2)}
              </span>
              <span className="text-slate-400">
                {activeRow.winningTrades}W/{activeRow.losingTrades}L ({activeRow.winRate.toFixed(0)}%)
              </span>
              <span
                className={
                  activeRow.totalPnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }
              >
                {activeRow.totalPnlPercent >= 0 ? '+' : ''}
                {activeRow.totalPnlPercent.toFixed(2)}%
              </span>
            </span>
          )}
        </div>

        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-56 sm:h-60 select-none overflow-visible"
          onMouseLeave={() => setHoveredPfSymbol(null)}
        >
          {/* Горизонтальные уровни шкалы PF */}
          {[4.0, 3.0, 2.0, 1.0, 0].map((val) => {
            const y = yForPf(val);
            const isThresh = val === 1.0;
            return (
              <g key={val}>
                <line
                  x1={PAD_L}
                  y1={y}
                  x2={W - PAD_R}
                  y2={y}
                  stroke={isThresh ? 'rgba(251, 191, 36, 0.55)' : 'rgba(255,255,255,0.06)'}
                  strokeDasharray={isThresh ? '4 4' : undefined}
                  strokeWidth="1"
                />
                <text
                  x={PAD_L - 8}
                  y={y + 3}
                  textAnchor="end"
                  className={`text-[10px] font-mono ${
                    isThresh ? 'fill-amber-300 font-semibold' : 'fill-slate-500'
                  }`}
                >
                  {val === 4.0 ? '4.0+' : val.toFixed(1)}
                </text>
              </g>
            );
          })}

          {pfRanking.map((r, idx) => {
            const xCenter = PAD_L + colW * (idx + 0.5);
            const barW = Math.min(24, Math.max(8, colW * 0.62));
            const topY = yForPf(r.profitFactor);
            const baseY = yForPf(0);
            const barH = Math.max(3, baseY - topY);
            const isSelected = r.asset.symbol === symbol;
            const isHovered = hoveredPfSymbol === r.asset.symbol;
            const isProfitable = r.profitFactor >= 1.0;

            return (
              <g
                key={r.asset.symbol}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredPfSymbol(r.asset.symbol)}
                onClick={() => onSelectSymbol(r.asset.symbol)}
              >
                <rect
                  x={PAD_L + colW * idx}
                  y={PAD_T}
                  width={colW}
                  height={plotH}
                  fill={
                    isSelected
                      ? 'rgba(56, 189, 248, 0.08)'
                      : isHovered
                      ? 'rgba(255,255,255,0.04)'
                      : 'transparent'
                  }
                />
                <rect
                  x={xCenter - barW / 2}
                  y={topY}
                  width={barW}
                  height={barH}
                  rx="2.5"
                  fill={isProfitable ? '#10b981' : '#f43f5e'}
                  opacity={isSelected || isHovered ? 1 : 0.78}
                  stroke={isSelected ? '#38bdf8' : 'none'}
                  strokeWidth={isSelected ? '1.5' : '0'}
                />
                {r.profitFactor >= SCALE_MAX && (
                  <text
                    x={xCenter}
                    y={topY - 3}
                    textAnchor="middle"
                    className="fill-emerald-300 text-[8px] font-mono"
                  >
                    {r.profitFactor.toFixed(1)}
                  </text>
                )}
                <text
                  x={xCenter}
                  y={H - 18}
                  textAnchor="end"
                  transform={`rotate(-35 ${xCenter} ${H - 18})`}
                  className={`text-[9px] font-mono ${
                    isSelected
                      ? 'fill-sky-300 font-semibold'
                      : isHovered
                      ? 'fill-white font-semibold'
                      : 'fill-slate-400'
                  }`}
                >
                  {r.asset.baseAsset}
                </text>
              </g>
            );
          })}
          {/* Перерисуем линию PF 1.0 поверх баров для четкой читаемости порога */}
          <line
            x1={PAD_L}
            y1={thresholdY}
            x2={W - PAD_R}
            y2={thresholdY}
            stroke="rgba(251, 191, 36, 0.45)"
            strokeDasharray="4 4"
            strokeWidth="1"
            pointerEvents="none"
          />
        </svg>
      </div>
    );
  };

  const renderMonthlyChart = () => {
    if (monthlyChartRows.length === 0) {
      return (
        <div className="py-12 px-4 text-center text-xs text-slate-500">
          Для {getAssetPairLabel(symbol)} пока нет помесячных данных.
        </div>
      );
    }

    const allVals: number[] = [0];
    for (const row of monthlyChartRows) {
      if (row.single) allVals.push(row.single.totalPnlPercent);
      if (row.rsi) allVals.push(row.rsi.totalPnlPercent);
      if (row.bj) allVals.push(row.bj.totalPnlPercent);
      if (row.kea) allVals.push(row.kea.totalPnlPercent);
      if (row.st) allVals.push(row.st.totalPnlPercent);
    }

    const minV = Math.min(0, ...allVals);
    const maxV = Math.max(0, ...allVals);
    const span = Math.max(1, maxV - minV);
    const yMin = minV - span * 0.1;
    const yMax = maxV + span * 0.14;
    const ySpan = yMax - yMin;
    const yForVal = (v: number) => PAD_T + ((yMax - v) / ySpan) * plotH;
    const zeroY = yForVal(0);

    const activeRow =
      (hoveredMonthKey
        ? monthlyChartRows.find((r) => r.monthKey === hoveredMonthKey)
        : null) || monthlyChartRows[monthlyChartRows.length - 1];

    const colW = plotW / monthlyChartRows.length;

    return (
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums min-h-[20px] flex-wrap">
          {activeRow && selectedStrategy !== 'both' && activeRow.single ? (
            <>
              <span className="font-sans text-slate-300 truncate">{activeRow.monthLabel}</span>
              <span className="shrink-0">
                <span className="text-slate-400 mr-3">
                  PF {activeRow.single.profitFactor.toFixed(2)} · {activeRow.single.winningTrades}W/
                  {activeRow.single.losingTrades}L ({activeRow.single.winRate.toFixed(0)}%)
                </span>
                <strong
                  className={
                    activeRow.single.totalPnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }
                >
                  {activeRow.single.totalPnlPercent >= 0 ? '+' : ''}
                  {activeRow.single.totalPnlPercent.toFixed(2)}%
                </strong>
              </span>
            </>
          ) : activeRow ? (
            <>
              <span className="font-sans text-slate-300 truncate">{activeRow.monthLabel}</span>
              <span className="shrink-0 flex items-center gap-3 flex-wrap text-[11px]">
                <span className="text-sky-400">
                  RSI+BB:{' '}
                  {activeRow.rsi
                    ? `${activeRow.rsi.totalPnlPercent >= 0 ? '+' : ''}${activeRow.rsi.totalPnlPercent.toFixed(1)}%`
                    : '—'}
                </span>
                <span className="text-emerald-400">
                  Bj Bot:{' '}
                  {activeRow.bj
                    ? `${activeRow.bj.totalPnlPercent >= 0 ? '+' : ''}${activeRow.bj.totalPnlPercent.toFixed(1)}%`
                    : '—'}
                </span>
                <span className="text-fuchsia-400">
                  KEA:{' '}
                  {activeRow.kea
                    ? `${activeRow.kea.totalPnlPercent >= 0 ? '+' : ''}${activeRow.kea.totalPnlPercent.toFixed(1)}%`
                    : '—'}
                </span>
                <span className="text-orange-400">
                  SuperT:{' '}
                  {activeRow.st
                    ? `${activeRow.st.totalPnlPercent >= 0 ? '+' : ''}${activeRow.st.totalPnlPercent.toFixed(1)}%`
                    : '—'}
                </span>
              </span>
            </>
          ) : null}
        </div>

        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-56 sm:h-60 select-none overflow-visible"
          onMouseLeave={() => setHoveredMonthKey(null)}
        >
          <text
            x={PAD_L - 8}
            y={PAD_T + 6}
            textAnchor="end"
            className="fill-slate-400 text-[10px] font-mono"
          >
            +{maxV.toFixed(1)}%
          </text>
          <text
            x={PAD_L - 8}
            y={zeroY + 3}
            textAnchor="end"
            className="fill-slate-300 text-[10px] font-mono"
          >
            0%
          </text>
          {minV < -0.5 && (
            <text
              x={PAD_L - 8}
              y={PAD_T + plotH + 2}
              textAnchor="end"
              className="fill-slate-400 text-[10px] font-mono"
            >
              {minV.toFixed(1)}%
            </text>
          )}

          <line
            x1={PAD_L}
            y1={zeroY}
            x2={W - PAD_R}
            y2={zeroY}
            stroke="rgba(255,255,255,0.18)"
            strokeDasharray="4 4"
            strokeWidth="1"
          />

          {monthlyChartRows.map((row, idx) => {
            const xCenter = PAD_L + colW * (idx + 0.5);
            const isHovered = activeRow?.monthKey === row.monthKey;

            if (selectedStrategy !== 'both' && row.single) {
              const val = row.single.totalPnlPercent;
              const yVal = yForVal(val);
              const barH = Math.max(3, Math.abs(zeroY - yVal));
              const barY = val >= 0 ? zeroY - barH : zeroY;
              const barW = Math.min(44, Math.max(14, colW * 0.45));

              return (
                <g
                  key={row.monthKey}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredMonthKey(row.monthKey)}
                >
                  <rect
                    x={PAD_L + colW * idx}
                    y={PAD_T}
                    width={colW}
                    height={plotH}
                    fill={isHovered ? 'rgba(255,255,255,0.04)' : 'transparent'}
                  />
                  <rect
                    x={xCenter - barW / 2}
                    y={barY}
                    width={barW}
                    height={barH}
                    rx="3"
                    fill={val >= 0 ? '#10b981' : '#f43f5e'}
                    opacity={isHovered ? 1 : 0.82}
                  />
                  <text
                    x={xCenter}
                    y={val >= 0 ? barY - 4 : barY + barH + 10}
                    textAnchor="middle"
                    className={`text-[9px] font-mono ${
                      val >= 0 ? 'fill-emerald-400' : 'fill-rose-400'
                    }`}
                  >
                    {val >= 0 ? '+' : ''}
                    {val.toFixed(1)}%
                  </text>
                  <text
                    x={xCenter}
                    y={H - 10}
                    textAnchor="middle"
                    className={`text-[10px] font-sans capitalize ${
                      isHovered ? 'fill-white font-semibold' : 'fill-slate-400'
                    }`}
                  >
                    {row.shortLabel}
                  </text>
                </g>
              );
            }

            const groupBars = [
              { val: row.rsi?.totalPnlPercent, color: '#38bdf8' },
              { val: row.bj?.totalPnlPercent, color: '#34d399' },
              { val: row.kea?.totalPnlPercent, color: '#e879f9' },
              { val: row.st?.totalPnlPercent, color: '#fb923c' },
            ];
            const subW = Math.min(13, Math.max(5, (colW * 0.62) / 4));
            const totalSubW = subW * 4 + 9;

            return (
              <g
                key={row.monthKey}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredMonthKey(row.monthKey)}
              >
                <rect
                  x={PAD_L + colW * idx}
                  y={PAD_T}
                  width={colW}
                  height={plotH}
                  fill={isHovered ? 'rgba(255,255,255,0.04)' : 'transparent'}
                />
                {groupBars.map((b, bi) => {
                  if (b.val === undefined) return null;
                  const yVal = yForVal(b.val);
                  const barH = Math.max(3, Math.abs(zeroY - yVal));
                  const barY = b.val >= 0 ? zeroY - barH : zeroY;
                  const bx = xCenter - totalSubW / 2 + bi * (subW + 3);
                  return (
                    <rect
                      key={bi}
                      x={bx}
                      y={barY}
                      width={subW}
                      height={barH}
                      rx="2"
                      fill={b.color}
                      opacity={isHovered ? 1 : 0.84}
                    />
                  );
                })}
                <text
                  x={xCenter}
                  y={H - 10}
                  textAnchor="middle"
                  className={`text-[10px] font-sans capitalize ${
                    isHovered ? 'fill-white font-semibold' : 'fill-slate-400'
                  }`}
                >
                  {row.shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  };

  return (
    <div className="bg-[#11151D] text-slate-100 rounded-xl p-4 sm:p-5 border border-white/[0.08] space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap pb-3 border-b border-white/[0.06]">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-white">
            Аналитический график (30м)
          </h3>
          <div className="text-xs text-slate-400 mt-0.5">
            {chartMode === 'pf'
              ? 'Сравнение Profit Factor по всем активам (клик по столбцу выбирает актив)'
              : `${getAssetPairLabel(symbol)}${periodLabel ? ` · ${periodLabel}` : ''}`}
          </div>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#0B0E14] border border-white/[0.07] rounded-lg shrink-0">
          {(
            [
              { id: 'equity', label: 'Доходность' },
              { id: 'pf', label: 'Profit Factor' },
              { id: 'monthly', label: 'По месяцам' },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setChartMode(m.id)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                chartMode === m.id
                  ? 'bg-[#222936] text-white font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-lg bg-[#0B0E14] border border-white/[0.06] p-3">
        {chartMode === 'equity'
          ? renderEquityChart()
          : chartMode === 'pf'
          ? renderPfChart()
          : renderMonthlyChart()}
      </div>
    </div>
  );
};
