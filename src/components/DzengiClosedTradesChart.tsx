/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  DzengiTradeExecutionLog,
  formatCryptoPrice,
  getAssetInfo,
  StrategyId,
} from '../types/crypto';

interface DzengiClosedTradesChartProps {
  logs: DzengiTradeExecutionLog[];
}

type TradeFilterMode = 'all' | 'live' | 'sim';
type MetricUnit = 'usd' | 'pct';
type TimePeriodFilter = 'all' | '1d' | '7d' | '30d' | '90d' | 'custom';

const PERIOD_OPTIONS: Array<{ id: TimePeriodFilter; label: string; ms?: number }> = [
  { id: '1d', label: '24ч', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', label: 'Неделя', ms: 7 * 24 * 60 * 60 * 1000 },
  { id: '30d', label: 'Месяц', ms: 30 * 24 * 60 * 60 * 1000 },
  { id: '90d', label: '3 мес', ms: 90 * 24 * 60 * 60 * 1000 },
  { id: 'all', label: 'Всё' },
  { id: 'custom', label: 'Даты' },
];

function formatDateInputValue(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const STRATEGY_SHORT: Record<StrategyId, string> = {
  bj_bot: 'Bj Bot',
  kea_alpha: 'KEA-30m',
  supertrend: 'SuperTrend',
  rsi_bb: 'RSI+BB',
};

interface NormalizedClosedTrade {
  id: string;
  timestamp: number;
  symbol: DzengiTradeExecutionLog['symbol'];
  baseAsset: string;
  strategyId: StrategyId;
  action: 'CLOSE' | 'PARTIAL_TP';
  status: 'EXECUTED' | 'SIMULATED';
  signalType: string;
  entryPrice?: number;
  exitPrice?: number;
  leverage: number;
  pnlPercent: number;
  pnlUsd: number;
  hasUsd: boolean;
  feeUsd?: number;
  exchangeSynced?: boolean;
  isExternal: boolean;
}

function formatSignedUsd(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(val).toFixed(2)}`;
}

function formatSignedPct(val: number): string {
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

export const DzengiClosedTradesChart: React.FC<DzengiClosedTradesChartProps> = ({
  logs,
}) => {
  const [filterMode, setFilterMode] = useState<TradeFilterMode>('all');
  const [unit, setUnit] = useState<MetricUnit>('usd');
  const [period, setPeriod] = useState<TimePeriodFilter>('all');
  const [customFrom, setCustomFrom] = useState<string>(() =>
    formatDateInputValue(Date.now() - 30 * 24 * 60 * 60 * 1000)
  );
  const [customTo, setCustomTo] = useState<string>(() => formatDateInputValue(Date.now()));
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const dedupedInPeriod = useMemo<NormalizedClosedTrade[]>(() => {
    const nowMs = Date.now();
    let startTs = 0;
    let endTs = Number.POSITIVE_INFINITY;

    if (period === 'custom') {
      if (customFrom) {
        const parsed = Date.parse(`${customFrom}T00:00:00`);
        if (Number.isFinite(parsed)) startTs = parsed;
      }
      if (customTo) {
        const parsed = Date.parse(`${customTo}T23:59:59.999`);
        if (Number.isFinite(parsed)) endTs = parsed;
      }
    } else {
      const opt = PERIOD_OPTIONS.find((o) => o.id === period);
      if (opt?.ms) {
        startTs = nowMs - opt.ms;
      }
    }

    const dedupMap = new Map<string, NormalizedClosedTrade>();
    for (const log of logs) {
      if (log.action !== 'CLOSE' && log.action !== 'PARTIAL_TP') continue;
      if (log.status !== 'EXECUTED' && log.status !== 'SIMULATED') continue;
      if (log.timestamp < startTs || log.timestamp > endTs) continue;

      let hasPct = typeof log.pnlPercent === 'number' && Number.isFinite(log.pnlPercent);
      const hasUsd = typeof log.pnlUsd === 'number' && Number.isFinite(log.pnlUsd);
      let pnlPercent = hasPct ? log.pnlPercent! : 0;

      // Резервный расчёт % если старая запись содержит только цены входа и выхода
      if (
        !hasPct &&
        !hasUsd &&
        typeof log.entryPrice === 'number' &&
        log.entryPrice > 0 &&
        typeof log.exitPrice === 'number' &&
        log.exitPrice > 0
      ) {
        const move = ((log.exitPrice - log.entryPrice) / log.entryPrice) * 100;
        pnlPercent = move * Math.max(1, log.leverage || 1);
        hasPct = true;
      }

      if (!hasPct && !hasUsd) continue;

      const pnlUsd = hasUsd ? log.pnlUsd! : 0;
      const pid = String(log.positionId || log.orderId || '').trim();
      const dedupKey = log.action === 'CLOSE' && pid ? `close:${pid}` : log.id;

      const nextItem: NormalizedClosedTrade = {
        id: log.id,
        timestamp: log.timestamp,
        symbol: log.symbol,
        baseAsset: getAssetInfo(log.symbol).baseAsset,
        strategyId: log.strategyId,
        action: log.action,
        status: log.status,
        signalType: log.signalType,
        entryPrice: log.entryPrice,
        exitPrice: log.exitPrice,
        leverage: log.leverage || 1,
        pnlPercent,
        pnlUsd,
        hasUsd,
        feeUsd:
          typeof log.feeUsd === 'number' && Number.isFinite(log.feeUsd) && log.feeUsd > 0
            ? log.feeUsd
            : undefined,
        exchangeSynced: Boolean(log.exchangeSynced),
        isExternal: log.signalType === 'Вручную / Биржа',
      };

      const prev = dedupMap.get(dedupKey);
      if (!prev) {
        dedupMap.set(dedupKey, nextItem);
      } else {
        const prevScore =
          (prev.exchangeSynced ? 4 : 0) +
          (prev.feeUsd ? 2 : 0) +
          (prev.entryPrice && prev.exitPrice ? 2 : 0) +
          (!prev.isExternal ? 1 : 0);
        const nextScore =
          (nextItem.exchangeSynced ? 4 : 0) +
          (nextItem.feeUsd ? 2 : 0) +
          (nextItem.entryPrice && nextItem.exitPrice ? 2 : 0) +
          (!nextItem.isExternal ? 1 : 0);
        dedupMap.set(dedupKey, nextScore >= prevScore ? { ...prev, ...nextItem } : prev);
      }
    }
    return Array.from(dedupMap.values()).sort((a, b) => a.timestamp - b.timestamp);
  }, [logs, period, customFrom, customTo]);

  const closedTradesAsc = useMemo<NormalizedClosedTrade[]>(() => {
    if (filterMode === 'live') {
      return dedupedInPeriod.filter((t) => t.status === 'EXECUTED');
    }
    if (filterMode === 'sim') {
      return dedupedInPeriod.filter((t) => t.status === 'SIMULATED');
    }
    return dedupedInPeriod;
  }, [dedupedInPeriod, filterMode]);

  const effectiveUnit: MetricUnit = useMemo(() => {
    if (unit === 'usd' && closedTradesAsc.some((t) => !t.hasUsd)) {
      return closedTradesAsc.some((t) => t.hasUsd) ? 'usd' : 'pct';
    }
    return unit;
  }, [unit, closedTradesAsc]);

  const stats = useMemo(() => {
    const valOf = (t: NormalizedClosedTrade) =>
      effectiveUnit === 'usd' ? t.pnlUsd : t.pnlPercent;
    const beEpsilon = effectiveUnit === 'usd' ? 0.005 : 0.01;
    const isBeVal = (v: number) => Math.abs(v) < beEpsilon;

    const total = closedTradesAsc.length;
    const wins = closedTradesAsc.filter((t) => valOf(t) >= beEpsilon);
    const losses = closedTradesAsc.filter((t) => valOf(t) <= -beEpsilon);
    const breakevens = closedTradesAsc.filter((t) => isBeVal(valOf(t)));
    const grossProfit = wins.reduce((acc, t) => acc + valOf(t), 0);
    const grossLoss = Math.abs(losses.reduce((acc, t) => acc + valOf(t), 0));
    const totalPnl = closedTradesAsc.reduce((acc, t) => acc + valOf(t), 0);
    const totalPnlUsd = closedTradesAsc.reduce((acc, t) => acc + t.pnlUsd, 0);
    const totalPnlPct = closedTradesAsc.reduce((acc, t) => acc + t.pnlPercent, 0);
    const totalFeeUsd = closedTradesAsc.reduce((acc, t) => acc + (t.feeUsd ?? 0), 0);

    const winRate = total > 0 ? (wins.length / total) * 100 : 0;
    const profitFactor =
      grossLoss > 0.0001 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;
    const avgWin = wins.length > 0 ? grossProfit / wins.length : 0;
    const avgLoss = losses.length > 0 ? -grossLoss / losses.length : 0;

    let best: NormalizedClosedTrade | null = null;
    let worst: NormalizedClosedTrade | null = null;
    for (const t of closedTradesAsc) {
      if (!best || valOf(t) > valOf(best)) best = t;
      if (!worst || valOf(t) < valOf(worst)) worst = t;
    }

    const points: Array<{
      label: string;
      cumVal: number;
      tradeVal: number;
      trade?: NormalizedClosedTrade;
    }> = [
      {
        label: 'Старт',
        cumVal: 0,
        tradeVal: 0,
      },
    ];
    let running = 0;
    for (let i = 0; i < closedTradesAsc.length; i++) {
      const t = closedTradesAsc[i];
      const v = valOf(t);
      running += v;
      const dt = new Date(t.timestamp);
      const timeLabel = dt.toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      points.push({
        label: `#${i + 1} · ${timeLabel}`,
        cumVal: running,
        tradeVal: v,
        trade: t,
      });
    }

    return {
      total,
      winningCount: wins.length,
      losingCount: losses.length,
      breakevenCount: breakevens.length,
      beEpsilon,
      winRate,
      profitFactor,
      avgWin,
      avgLoss,
      best,
      worst,
      totalPnl,
      totalPnlUsd,
      totalPnlPct,
      totalFeeUsd,
      points,
    };
  }, [closedTradesAsc, effectiveUnit]);

  const fmtVal = (v: number) =>
    effectiveUnit === 'usd' ? formatSignedUsd(v) : formatSignedPct(v);

  // SVG chart dimensions matching StatsAnalyticsChart
  const W = 760;
  const H = 216;
  const PAD_L = 62;
  const PAD_R = 16;
  const PAD_T = 16;
  const PAD_B = 30;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;

  const liveCount = useMemo(
    () => dedupedInPeriod.filter((t) => t.status === 'EXECUTED').length,
    [dedupedInPeriod]
  );
  const simCount = useMemo(
    () => dedupedInPeriod.filter((t) => t.status === 'SIMULATED').length,
    [dedupedInPeriod]
  );

  const renderEquitySvg = () => {
    const pts = stats.points;
    if (pts.length < 2) {
      return (
        <div className="py-10 px-4 text-center text-xs text-slate-500">
          Нет закрытых сделок{period !== 'all' ? ' за выбранный период' : ''}
          {filterMode !== 'all' ? ' в выбранном режиме' : ''}. После первого закрытия или частичной фиксации прибыли здесь появится кривая доходности.
        </div>
      );
    }

    const vals = pts.map((p) => p.cumVal);
    const minV = Math.min(0, ...vals);
    const maxV = Math.max(0, ...vals);
    const span = Math.max(effectiveUnit === 'usd' ? 1 : 0.5, maxV - minV);
    const yMin = minV - span * 0.1;
    const yMax = maxV + span * 0.12;
    const ySpan = yMax - yMin;

    const xForIdx = (i: number) => PAD_L + (i / (pts.length - 1)) * plotW;
    const yForVal = (v: number) => PAD_T + ((yMax - v) / ySpan) * plotH;
    const zeroY = yForVal(0);

    const coords = pts.map((p, i) => ({
      x: xForIdx(i),
      y: yForVal(p.cumVal),
      p,
      i,
    }));

    const linePath = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaPath = `${coords[0].x.toFixed(1)},${zeroY.toFixed(1)} ${linePath} ${coords[
      coords.length - 1
    ].x.toFixed(1)},${zeroY.toFixed(1)}`;
    const isPositive = stats.totalPnl >= 0;
    const stroke = isPositive ? '#34d399' : '#fb7185';
    const fillId = isPositive ? 'dzEquityGradPos' : 'dzEquityGradNeg';

    const activeIdx =
      hoveredIdx !== null && hoveredIdx < pts.length ? hoveredIdx : null;
    const activePoint = activeIdx !== null ? coords[activeIdx] : null;

    const yTicks = [yMin, (yMin + yMax) / 2, yMax];
    const xTickIndices = Array.from(
      new Set([
        0,
        Math.floor((pts.length - 1) * 0.33),
        Math.floor((pts.length - 1) * 0.66),
        pts.length - 1,
      ])
    );

    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 text-xs font-mono tabular-nums min-h-[20px]">
          {activePoint ? (
            <>
              <span className="text-slate-300 truncate font-sans">
                {activePoint.p.label}
                {activePoint.p.trade && (
                  <>
                    {' · '}
                    <span className="text-white font-semibold">
                      {activePoint.p.trade.baseAsset}
                    </span>
                    {' · '}
                    <span className={activePoint.p.trade.isExternal ? 'text-slate-300' : 'text-sky-300'}>
                      {activePoint.p.trade.isExternal
                        ? 'Вручную'
                        : STRATEGY_SHORT[activePoint.p.trade.strategyId]}
                    </span>
                    {activePoint.p.trade.action === 'PARTIAL_TP' && (
                      <span className="text-emerald-300 ml-1.5">Част. TP</span>
                    )}
                    {Math.abs(activePoint.p.tradeVal) < stats.beEpsilon && (
                      <span className="text-slate-400 ml-1.5">Б/У</span>
                    )}
                    <span className="text-slate-500 ml-1.5">
                      ({activePoint.p.trade.status === 'EXECUTED' ? 'Live' : 'Сим.'})
                    </span>
                  </>
                )}
              </span>
              <span className="shrink-0 flex items-center gap-3">
                {activePoint.p.trade && (
                  <span
                    className={
                      Math.abs(activePoint.p.tradeVal) < stats.beEpsilon
                        ? 'text-slate-300'
                        : activePoint.p.tradeVal > 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }
                  >
                    Сделка: {Math.abs(activePoint.p.tradeVal) < stats.beEpsilon ? 'Б/У ' : ''}
                    {fmtVal(activePoint.p.tradeVal)}
                    {activePoint.p.trade.feeUsd && activePoint.p.trade.feeUsd > 0 ? (
                      <span className="text-amber-300/90 ml-1.5 font-normal">
                        (ком. -${activePoint.p.trade.feeUsd.toFixed(2)})
                      </span>
                    ) : null}
                  </span>
                )}
                <span
                  className={
                    activePoint.p.cumVal >= 0
                      ? 'text-emerald-300 font-semibold'
                      : 'text-rose-300 font-semibold'
                  }
                >
                  Итого: {fmtVal(activePoint.p.cumVal)}
                </span>
              </span>
            </>
          ) : (
            <>
              <span className="text-slate-400 font-sans text-[11px]">
                Наведите на точку графика, чтобы увидеть детали сделки
              </span>
              <span
                className={`font-semibold ${
                  isPositive ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                Кривая: {fmtVal(stats.totalPnl)}
              </span>
            </>
          )}
        </div>

        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto block select-none"
          onMouseLeave={() => setHoveredIdx(null)}
        >
          <defs>
            <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
              <stop offset="100%" stopColor={stroke} stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {/* Horizontal grid ticks */}
          {yTicks.map((tv, idx) => {
            const yy = yForVal(tv);
            return (
              <g key={idx}>
                <line
                  x1={PAD_L}
                  y1={yy}
                  x2={W - PAD_R}
                  y2={yy}
                  stroke="rgba(255,255,255,0.06)"
                  strokeWidth="1"
                />
                <text
                  x={PAD_L - 8}
                  y={yy + 3.5}
                  textAnchor="end"
                  fill="#64748b"
                  fontSize="10"
                  fontFamily="ui-monospace, SFMono-Regular, monospace"
                >
                  {effectiveUnit === 'usd'
                    ? `${tv >= 0 ? '' : '-'}$${Math.abs(tv).toFixed(tv >= 100 || tv <= -100 ? 0 : 1)}`
                    : `${tv.toFixed(1)}%`}
                </text>
              </g>
            );
          })}

          {/* Zero baseline */}
          <line
            x1={PAD_L}
            y1={zeroY}
            x2={W - PAD_R}
            y2={zeroY}
            stroke="rgba(148,163,184,0.35)"
            strokeDasharray="4 4"
            strokeWidth="1"
          />

          {/* Area fill & line */}
          <polygon points={areaPath} fill={`url(#${fillId})`} />
          <polyline
            points={linePath}
            fill="none"
            stroke={stroke}
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
          />

          {/* Vertical hover guide */}
          {activePoint && (
            <line
              x1={activePoint.x}
              y1={PAD_T}
              x2={activePoint.x}
              y2={H - PAD_B}
              stroke="rgba(148,163,184,0.3)"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          )}

          {/* Points */}
          {coords.map((c) => {
            if (c.i === 0) return null;
            const isActive = activeIdx === c.i;
            const isPartial = c.p.trade?.action === 'PARTIAL_TP';
            const isBe = Math.abs(c.p.tradeVal) < stats.beEpsilon;
            const dotColor = isBe ? '#94a3b8' : c.p.tradeVal > 0 ? '#34d399' : '#fb7185';
            return (
              <circle
                key={c.i}
                cx={c.x}
                cy={c.y}
                r={isActive ? 5 : isPartial ? 3.5 : 3}
                fill={dotColor}
                stroke={isActive ? '#ffffff' : isPartial ? '#fde68a' : '#0B0E14'}
                strokeWidth={isActive ? 1.5 : 1.2}
              />
            );
          })}

          {/* X-axis ticks */}
          {xTickIndices.map((idx) => {
            const c = coords[idx];
            return (
              <text
                key={idx}
                x={c.x}
                y={H - 10}
                textAnchor={idx === 0 ? 'start' : idx === pts.length - 1 ? 'end' : 'middle'}
                fill="#64748b"
                fontSize="10"
                fontFamily="ui-monospace, SFMono-Regular, monospace"
              >
                {idx === 0 ? 'Старт' : `#${idx}`}
              </text>
            );
          })}

          {/* Invisible hit zones for smooth hover */}
          {coords.map((c) => {
            const segW = plotW / Math.max(1, coords.length - 1);
            return (
              <rect
                key={`hit-${c.i}`}
                x={Math.max(PAD_L, c.x - segW / 2)}
                y={PAD_T}
                width={segW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoveredIdx(c.i)}
              />
            );
          })}
        </svg>
      </div>
    );
  };

  return (
    <div className="rounded-xl border border-white/[0.08] bg-[#0B0E14] overflow-hidden">
      {/* Header */}
      <div className="px-4 py-3 border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h3 className="text-sm font-semibold text-white">
            Закрытые сделки Dzengi · Доходность
          </h3>
          <div className="text-[11px] text-slate-400 mt-0.5">
            Реальные: {liveCount} · Симуляция: {simCount}
            {stats.totalFeeUsd > 0 ? (
              <span className="text-amber-300/90 font-mono tabular-nums ml-2">
                · Комиссии: -${stats.totalFeeUsd.toFixed(2)}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center p-0.5 rounded-lg bg-[#11151D] border border-white/[0.06]">
            {(
              [
                { id: 'all', label: 'Все' },
                { id: 'live', label: `Реальные (${liveCount})` },
                { id: 'sim', label: `Симуляция (${simCount})` },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setFilterMode(opt.id);
                  setHoveredIdx(null);
                }}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                  filterMode === opt.id
                    ? 'bg-[#222936] text-white font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex items-center p-0.5 rounded-lg bg-[#11151D] border border-white/[0.06]">
            {(
              [
                { id: 'usd', label: 'USD' },
                { id: 'pct', label: '%' },
              ] as const
            ).map((u) => (
              <button
                key={u.id}
                type="button"
                onClick={() => setUnit(u.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-mono tabular-nums font-medium transition-colors cursor-pointer ${
                  effectiveUnit === u.id
                    ? 'bg-sky-500/20 text-sky-300 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {u.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Period Filter Bar */}
      <div className="px-4 py-2 border-b border-white/[0.06] bg-[#0D1118] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center p-0.5 rounded-lg bg-[#11151D] border border-white/[0.06] flex-wrap">
          {PERIOD_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => {
                setPeriod(opt.id);
                setHoveredIdx(null);
              }}
              className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                period === opt.id
                  ? 'bg-[#222936] text-white font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        {period === 'custom' && (
          <div className="flex items-center gap-2 text-[11px] text-slate-400">
            <label className="flex items-center gap-1.5">
              <span>с</span>
              <input
                type="date"
                value={customFrom}
                onChange={(e) => {
                  setCustomFrom(e.target.value);
                  setHoveredIdx(null);
                }}
                className="px-2 py-1 rounded-md bg-[#11151D] border border-white/[0.08] text-slate-200 font-mono text-[11px] outline-none focus:border-sky-500/50"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span>по</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setHoveredIdx(null);
                }}
                className="px-2 py-1 rounded-md bg-[#11151D] border border-white/[0.08] text-slate-200 font-mono text-[11px] outline-none focus:border-sky-500/50"
              />
            </label>
          </div>
        )}
      </div>

      {/* KPI Metrics Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-px bg-white/[0.06] border-b border-white/[0.06]">
        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Прибыльных сделок</div>
          <div className="text-sm font-mono tabular-nums font-semibold text-white mt-0.5">
            {stats.winningCount} / {stats.total}
            <span className="text-[10px] text-slate-500 font-normal ml-1.5">
              (убыт. {stats.losingCount}
              {stats.breakevenCount > 0 ? ` · б/у ${stats.breakevenCount}` : ''})
            </span>
          </div>
        </div>

        <div
          className="bg-[#0B0E14] px-3.5 py-2.5"
          title="Прибыльные сделки / все закрытые сделки (включая закрытия в безубыток 0)"
        >
          <div className="text-[10px] text-slate-500">Винрейт</div>
          <div
            className={`text-sm font-mono tabular-nums font-semibold mt-0.5 ${
              stats.total === 0
                ? 'text-slate-400'
                : stats.winRate >= 50
                ? 'text-emerald-400'
                : 'text-rose-400'
            }`}
          >
            {stats.total > 0 ? `${stats.winRate.toFixed(1)}%` : '—'}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Профит-фактор</div>
          <div
            className={`text-sm font-mono tabular-nums font-semibold mt-0.5 ${
              stats.total === 0
                ? 'text-slate-400'
                : stats.profitFactor > 1
                ? 'text-emerald-400'
                : 'text-rose-400'
            }`}
          >
            {stats.total > 0 ? stats.profitFactor.toFixed(2) : '—'}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Итого PnL</div>
          <div
            className={`text-sm font-mono tabular-nums font-semibold mt-0.5 ${
              stats.total === 0
                ? 'text-slate-400'
                : stats.totalPnl >= 0
                ? 'text-emerald-400'
                : 'text-rose-400'
            }`}
          >
            {stats.total > 0 ? fmtVal(stats.totalPnl) : '—'}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Средняя прибыль</div>
          <div className="text-sm font-mono tabular-nums font-semibold text-emerald-400 mt-0.5">
            {stats.winningCount > 0 ? fmtVal(stats.avgWin) : '—'}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Средний убыток</div>
          <div className="text-sm font-mono tabular-nums font-semibold text-rose-400 mt-0.5">
            {stats.losingCount > 0 ? fmtVal(stats.avgLoss) : '—'}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Лучшая сделка</div>
          <div className="text-sm font-mono tabular-nums font-semibold text-emerald-400 mt-0.5 truncate">
            {stats.best ? (
              <>
                {fmtVal(effectiveUnit === 'usd' ? stats.best.pnlUsd : stats.best.pnlPercent)}
                <span className="text-[10px] font-sans font-normal text-slate-400 ml-1.5">
                  {stats.best.baseAsset}
                </span>
              </>
            ) : (
              '—'
            )}
          </div>
        </div>

        <div className="bg-[#0B0E14] px-3.5 py-2.5">
          <div className="text-[10px] text-slate-500">Худшая сделка</div>
          <div className="text-sm font-mono tabular-nums font-semibold text-rose-400 mt-0.5 truncate">
            {stats.worst ? (
              <>
                {fmtVal(effectiveUnit === 'usd' ? stats.worst.pnlUsd : stats.worst.pnlPercent)}
                <span className="text-[10px] font-sans font-normal text-slate-400 ml-1.5">
                  {stats.worst.baseAsset}
                </span>
              </>
            ) : (
              '—'
            )}
          </div>
        </div>
      </div>

      {/* Equity Curve Chart */}
      <div className="p-4">{renderEquitySvg()}</div>

      {/* Recent Closed Trades List (latest 25 records) */}
      {closedTradesAsc.length > 0 && (
        <div className="border-t border-white/[0.06]">
          <div className="px-3.5 py-1.5 bg-[#0D1118] border-b border-white/[0.04] flex items-center justify-between text-[10px] text-slate-500">
            <span>Последние {Math.min(25, closedTradesAsc.length)} сделок</span>
          </div>
          <div className="overflow-x-auto max-h-[320px] overflow-y-auto">
            <table className="w-full text-[11px] font-mono tabular-nums">
              <thead className="sticky top-0 bg-[#10141C] text-slate-500 font-sans text-[10px] border-b border-white/[0.06]">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Время</th>
                  <th className="text-left px-3 py-2 font-medium">Инструмент</th>
                  <th className="text-left px-3 py-2 font-medium">Тип</th>
                  <th
                    className="text-right px-3 py-2 font-medium"
                    title="Цена открытия позиции → цена закрытия позиции"
                  >
                    Вход → Выход
                  </th>
                  <th className="text-right px-3 py-2 font-medium">Ком.</th>
                  <th className="text-right px-3 py-2 font-medium">PnL %</th>
                  <th className="text-right px-3 py-2 font-medium">PnL $</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.04]">
                {[...closedTradesAsc].slice(-25).reverse().map((t) => {
                  const tradeVal = effectiveUnit === 'usd' ? t.pnlUsd : t.pnlPercent;
                  const isBe = Math.abs(tradeVal) < stats.beEpsilon;
                  return (
                <tr key={t.id} className="hover:bg-white/[0.02]">
                  <td className="px-3 py-2 text-slate-400 whitespace-nowrap">
                    {t.timestamp > 0
                      ? new Date(t.timestamp).toLocaleString('ru-RU', {
                          day: '2-digit',
                          month: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : '—'}
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap font-sans">
                    <span className="text-white font-semibold">{t.baseAsset}</span>
                    <span
                      className={`text-[10px] ml-1.5 ${
                        t.isExternal ? 'text-slate-400' : 'text-sky-300'
                      }`}
                    >
                      {t.isExternal ? 'Вручную' : STRATEGY_SHORT[t.strategyId]}
                    </span>
                    <span className="text-amber-300/90 text-[10px] ml-1 font-mono">
                      {t.leverage > 1 ? `${t.leverage}x` : 'Спот'}
                    </span>
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap font-sans">
                    {t.action === 'PARTIAL_TP' ? (
                      <span className="text-emerald-300 font-medium">Част. TP</span>
                    ) : isBe ? (
                      <span className="text-slate-300 font-medium">Б/У</span>
                    ) : (
                      <span className="text-slate-300">Закрытие</span>
                    )}
                    <span className="text-slate-500 text-[10px] ml-1.5">
                      {t.status === 'EXECUTED' ? 'Live' : 'Сим.'}
                    </span>
                  </td>
                  <td
                    className="px-3 py-2 text-right text-slate-400 whitespace-nowrap"
                    title={
                      t.entryPrice && t.exitPrice
                        ? t.exchangeSynced
                          ? 'Цены открытия и закрытия сверены с исполнением Dzengi'
                          : 'Расчётная цена на момент сигнала/закрытия'
                        : 'Биржа Dzengi не передала обе цены (входа/выхода) для этой записи'
                    }
                  >
                    {t.entryPrice && t.exitPrice ? (
                      <>
                        ${formatCryptoPrice(t.entryPrice, t.symbol)} → $
                        {formatCryptoPrice(t.exitPrice, t.symbol)}
                        {t.exchangeSynced && (
                          <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400/80 ml-1.5 align-middle" />
                        )}
                      </>
                    ) : t.entryPrice ? (
                      <span>вх. ${formatCryptoPrice(t.entryPrice, t.symbol)} → —</span>
                    ) : t.exitPrice ? (
                      <span>— → вых. ${formatCryptoPrice(t.exitPrice, t.symbol)}</span>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-3 py-2 text-right text-amber-300/80 whitespace-nowrap">
                    {t.feeUsd && t.feeUsd > 0 ? `-$${t.feeUsd.toFixed(2)}` : '—'}
                  </td>
                  <td
                    className={`px-3 py-2 text-right font-semibold whitespace-nowrap ${
                      Math.abs(t.pnlPercent) < 0.01
                        ? 'text-slate-400'
                        : t.pnlPercent > 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }`}
                  >
                    {formatSignedPct(t.pnlPercent)}
                  </td>
                  <td
                    className={`px-3 py-2 text-right font-semibold whitespace-nowrap ${
                      Math.abs(t.pnlUsd) < 0.005
                        ? 'text-slate-400'
                        : t.pnlUsd > 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }`}
                  >
                    {t.hasUsd ? formatSignedUsd(t.pnlUsd) : '—'}
                  </td>
                </tr>
                );
              })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
