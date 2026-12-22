/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'crypto';
import {
  CRYPTO_ASSETS,
  CryptoSymbol,
  DEFAULT_DZENGI_TRADE_CONFIG,
  DzengiAccountSummary,
  DzengiAutoTradeConfig,
  DzengiBalanceInfo,
  DzengiMarketMode,
  DzengiOpenPosition,
  DzengiPartialTpMode,
  DzengiStrategyPositionRecord,
  DzengiTradeExecutionLog,
  DzengiTradeRule,
  resolveDzengiOrderSymbol,
  StrategyId,
} from '../types/crypto.ts';

interface DzengiSymbolRule {
  symbol: string;
  marketType: 'SPOT' | 'LEVERAGE';
  minQty: number;
  maxQty: number;
  stepSize: number;
  minNotional: number;
  tickSize: number;
  baseAssetPrecision: number;
  quotePrecision: number;
  minSLGap?: number;
  maxSLGap?: number;
  minTPGap?: number;
  maxTPGap?: number;
}

const EXCHANGE_INFO_TTL_MS = 15 * 60 * 1000;
const TIME_OFFSET_TTL_MS = 5 * 60 * 1000;

let cachedSymbolRules: { updatedAt: number; map: Map<string, DzengiSymbolRule> } | null = null;
let cachedTimeOffset: { updatedAt: number; offsetMs: number } | null = null;

function getDzengiBaseUrl(): string {
  const isDemo = String(process.env.DZENGI_DEMO || '').toLowerCase() === 'true';
  return isDemo ? 'https://demo-api-adapter.dzengi.com' : 'https://api-adapter.dzengi.com';
}

function getDzengiCredentials(): { apiKey: string; apiSecret: string } | null {
  const apiKey = (process.env.DZENGI_API_KEY || '').trim();
  const apiSecret = (process.env.DZENGI_API_SECRET || '').trim();
  if (!apiKey || !apiSecret) return null;
  return { apiKey, apiSecret };
}

export function isDzengiTradingConfigured(): { configured: boolean; demo: boolean } {
  return {
    configured: getDzengiCredentials() !== null,
    demo: String(process.env.DZENGI_DEMO || '').toLowerCase() === 'true',
  };
}

async function getServerTimeOffsetMs(): Promise<number> {
  if (cachedTimeOffset && Date.now() - cachedTimeOffset.updatedAt < TIME_OFFSET_TTL_MS) {
    return cachedTimeOffset.offsetMs;
  }
  try {
    const t0 = Date.now();
    const res = await fetch(`${getDzengiBaseUrl()}/api/v1/time`, {
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const data = await res.json();
      const serverTime = Number(data?.serverTime);
      if (!isNaN(serverTime) && serverTime > 0) {
        const t1 = Date.now();
        const offsetMs = serverTime - Math.round((t0 + t1) / 2);
        cachedTimeOffset = { updatedAt: Date.now(), offsetMs };
        return offsetMs;
      }
    }
  } catch {
    // ignore transient time sync error
  }
  return cachedTimeOffset?.offsetMs ?? 0;
}

function buildSortedSignedQuery(
  rawParams: Record<string, string | number | boolean | undefined>,
  apiSecret: string
): string {
  const keys = Object.keys(rawParams)
    .filter((k) => rawParams[k] !== undefined && rawParams[k] !== null && rawParams[k] !== '')
    .sort();
  const search = new URLSearchParams();
  for (const k of keys) {
    search.append(k, String(rawParams[k]));
  }
  const unsigned = search.toString();
  const signature = crypto.createHmac('sha256', apiSecret).update(unsigned).digest('hex');
  return unsigned ? `${unsigned}&signature=${signature}` : `signature=${signature}`;
}

async function dzengiSignedRequest<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {}
): Promise<T> {
  const creds = getDzengiCredentials();
  if (!creds) {
    throw new Error('DZENGI_API_KEY / DZENGI_API_SECRET не настроены на сервере');
  }

  const offsetMs = await getServerTimeOffsetMs();
  const payloadParams: Record<string, string | number | boolean | undefined> = {
    ...params,
    recvWindow: 10000,
    timestamp: Date.now() + offsetMs,
  };
  const signedString = buildSortedSignedQuery(payloadParams, creds.apiSecret);
  const baseUrl = getDzengiBaseUrl();

  const headers: Record<string, string> = {
    'X-MBX-APIKEY': creds.apiKey,
    Accept: 'application/json',
  };

  let url = `${baseUrl}${endpoint}`;
  let body: string | undefined;

  if (method === 'GET' || method === 'DELETE') {
    url = `${url}?${signedString}`;
  } else {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = signedString;
  }

  const res = await fetch(url, {
    method,
    headers,
    body,
  });

  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const errMsg = json?.msg || json?.message || json?.error || text || `HTTP ${res.status}`;
    throw new Error(`Dzengi API (${res.status}): ${errMsg}`);
  }

  return json as T;
}

export async function getDzengiSymbolRulesMap(): Promise<Map<string, DzengiSymbolRule>> {
  if (cachedSymbolRules && Date.now() - cachedSymbolRules.updatedAt < EXCHANGE_INFO_TTL_MS) {
    return cachedSymbolRules.map;
  }

  const res = await fetch(`${getDzengiBaseUrl()}/api/v1/exchangeInfo`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    if (cachedSymbolRules) return cachedSymbolRules.map;
    throw new Error(`Dzengi exchangeInfo HTTP ${res.status}`);
  }

  const data = await res.json();
  const map = new Map<string, DzengiSymbolRule>();
  for (const s of data?.symbols || []) {
    const lotFilter = (s.filters || []).find((f: any) => f.filterType === 'LOT_SIZE');
    const minNotionalFilter = (s.filters || []).find(
      (f: any) => f.filterType === 'MIN_NOTIONAL'
    );
    map.set(s.symbol, {
      symbol: s.symbol,
      marketType: s.marketType === 'LEVERAGE' ? 'LEVERAGE' : 'SPOT',
      minQty: parseFloat(lotFilter?.minQty || '0.0001') || 0.0001,
      maxQty: parseFloat(lotFilter?.maxQty || '1000000') || 1000000,
      stepSize: parseFloat(lotFilter?.stepSize || '0.0001') || 0.0001,
      minNotional: parseFloat(minNotionalFilter?.minNotional || '5') || 5,
      tickSize: parseFloat(s.tickSize || '0.01') || 0.01,
      baseAssetPrecision: Number(s.baseAssetPrecision ?? 4),
      quotePrecision: Number(s.quotePrecision ?? 2),
      minSLGap: typeof s.minSLGap === 'number' ? s.minSLGap : undefined,
      maxSLGap: typeof s.maxSLGap === 'number' ? s.maxSLGap : undefined,
      minTPGap: typeof s.minTPGap === 'number' ? s.minTPGap : undefined,
      maxTPGap: typeof s.maxTPGap === 'number' ? s.maxTPGap : undefined,
    });
  }

  cachedSymbolRules = { updatedAt: Date.now(), map };
  return map;
}

function decimalsFromStep(step: number): number {
  const s = step.toString();
  if (s.includes('e-')) {
    return Number(s.split('e-')[1]) || 4;
  }
  const parts = s.split('.');
  return parts[1] ? parts[1].length : 0;
}

function getTickDecimals(tick: number, maxDecimals: number = 8): number {
  const stepDec = decimalsFromStep(tick);
  if (maxDecimals <= 0 && tick < 1) return stepDec;
  return Math.min(Math.max(maxDecimals, stepDec), 10);
}

function formatPlainDecimal(value: number, decimals: number): string {
  if (!isFinite(value)) return '0';
  const dec = Math.max(0, Math.min(10, decimals));
  const fixed = value.toFixed(dec);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

function floorToStep(value: number, step: number, maxDecimals: number = 8): number {
  if (!step || step <= 0 || !isFinite(value)) return value;
  const dec = Math.min(maxDecimals, decimalsFromStep(step));
  if (step >= 1) {
    const floored = Math.floor((value + 1e-9) / step) * step;
    return Number(floored.toFixed(dec));
  }
  const inv = Math.round(1 / step);
  const floored = Math.floor(value * inv + 1e-9) / inv;
  return Number(floored.toFixed(dec));
}

function roundToTickDirectional(
  value: number,
  tick: number,
  maxDecimals: number = 8,
  direction: 'up' | 'down' | 'nearest' = 'nearest'
): number {
  if (!tick || tick <= 0 || !isFinite(value)) return value;
  const dec = getTickDecimals(tick, maxDecimals);
  const ratio = value / tick;
  const ticks =
    direction === 'up'
      ? Math.ceil(ratio - 1e-9)
      : direction === 'down'
      ? Math.floor(ratio + 1e-9)
      : Math.round(ratio);
  const rounded = ticks * tick;
  return Number(rounded.toFixed(dec));
}

export async function fetchDzengiSymbolTicker(
  dzengiSymbol: string
): Promise<{ bidPrice: number; askPrice: number; lastPrice: number } | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(
      `${getDzengiBaseUrl()}/api/v1/ticker/24hr?symbol=${encodeURIComponent(dzengiSymbol)}`,
      {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    const bidPrice = parseFloat(data?.bidPrice ?? '0') || 0;
    const askPrice = parseFloat(data?.askPrice ?? '0') || 0;
    const lastPrice = parseFloat(data?.lastPrice ?? '0') || 0;
    if (bidPrice <= 0 && askPrice <= 0 && lastPrice <= 0) return null;
    return { bidPrice, askPrice, lastPrice };
  } catch {
    return null;
  }
}

function mapDzengiSymbolToAppSymbol(dzSym: string): CryptoSymbol | undefined {
  const found = CRYPTO_ASSETS.find(
    (a) =>
      a.dzengiTradeLeverage === dzSym ||
      a.dzengiTradeSpot === dzSym ||
      a.dzengiSymbol === dzSym
  );
  return found?.symbol;
}

export async function fetchDzengiAccountSummary(): Promise<DzengiAccountSummary> {
  const raw = await dzengiSignedRequest<any>('GET', '/api/v2/account', {
    showZeroBalance: true,
  });

  const rawBalances = Array.isArray(raw?.balances) ? raw.balances : [];
  const balances: DzengiBalanceInfo[] = rawBalances
    .map((b: any) => ({
      asset: String(b.asset || b.currency || ''),
      free: parseFloat(b.free ?? b.available ?? '0') || 0,
      locked: parseFloat(b.locked ?? b.reserved ?? '0') || 0,
      accountId: b.accountId ? String(b.accountId) : undefined,
    }))
    .filter((b: DzengiBalanceInfo) => b.asset.length > 0 && (b.free > 0 || b.locked > 0 || b.asset.includes('USD')));

  const usdEntries = balances.filter((b) => b.asset === 'USD');
  const usdLevEntries = balances.filter((b) => b.asset === 'USD_LEVERAGE');
  const usdtBal = balances.find((b) => b.asset === 'USDT');

  const sumUsdFree = usdEntries.reduce((acc, b) => acc + b.free, 0);
  const sumUsdLevFree = usdLevEntries.reduce((acc, b) => acc + b.free, 0);
  const sumUsdLocked =
    usdEntries.reduce((acc, b) => acc + b.locked, 0) +
    usdLevEntries.reduce((acc, b) => acc + b.locked, 0);

  const primaryUsd = usdEntries.reduce<DzengiBalanceInfo | undefined>(
    (best, cur) => (!best || cur.free + cur.locked > best.free + best.locked ? cur : best),
    undefined
  );
  const primaryLev = usdLevEntries.reduce<DzengiBalanceInfo | undefined>(
    (best, cur) => (!best || cur.free + cur.locked > best.free + best.locked ? cur : best),
    undefined
  );

  const usdFree = sumUsdFree > 0 ? sumUsdFree : sumUsdLevFree > 0 ? sumUsdLevFree : usdtBal?.free ?? 0;
  const usdLocked = sumUsdLocked;
  const leverageUsdFree = sumUsdLevFree > 0 ? sumUsdLevFree : primaryUsd?.free ?? usdFree;
  const leverageAccountId =
    primaryLev?.accountId ||
    primaryUsd?.accountId ||
    (raw?.accountId ? String(raw.accountId) : undefined);

  return {
    usdFree,
    usdLocked,
    leverageUsdFree,
    leverageAccountId,
    accountType: raw?.accountType ? String(raw.accountType) : undefined,
    canTrade: typeof raw?.canTrade === 'boolean' ? raw.canTrade : true,
    balances,
    updatedAt: Date.now(),
  };
}

export async function fetchDzengiLeverageSettings(
  dzengiSymbol: string
): Promise<{ values: number[]; currentValue?: number }> {
  try {
    const raw = await dzengiSignedRequest<any>('GET', '/api/v2/leverageSettings', {
      symbol: dzengiSymbol,
    });
    const values: number[] = Array.isArray(raw?.values)
      ? raw.values.map((v: any) => Number(v)).filter((n: number) => !isNaN(n) && n >= 1)
      : [];
    const currentValue = typeof raw?.value === 'number' ? raw.value : undefined;
    return { values, currentValue };
  } catch {
    return { values: [] };
  }
}

export async function fetchDzengiOpenPositions(): Promise<DzengiOpenPosition[]> {
  const raw = await dzengiSignedRequest<any>('GET', '/api/v2/tradingPositions', {});
  const list = Array.isArray(raw?.positions)
    ? raw.positions
    : Array.isArray(raw)
    ? raw
    : [];

  return list
    .filter((p: any) => {
      const qty = parseFloat(p.openQuantity ?? p.quantity ?? '0') || 0;
      const st = String(p.state ?? p.status ?? '').toUpperCase();
      return Math.abs(qty) > 0 && st !== 'CLOSED' && st !== 'CANCELLED' && st !== 'REJECTED';
    })
    .map((p: any) => {
      const qty = parseFloat(p.openQuantity ?? p.quantity ?? '0') || 0;
      const rawSide = String(p.side || '').toUpperCase();
      const isShort = rawSide === 'SELL' || rawSide === 'SHORT' || qty < 0;
      const sym = String(p.symbol || '');
      const qtyAbs = Math.abs(qty);
      const openPx = parseFloat(p.openPrice ?? p.entryPrice ?? '0') || 0;
      const rawLevVal = p.leverage ?? p.leverageValue;
      const parsedLev =
        typeof rawLevVal === 'number'
          ? rawLevVal
          : typeof rawLevVal === 'string'
          ? parseFloat(rawLevVal.replace(/[^\d.]/g, ''))
          : NaN;
      const levNum = Number.isFinite(parsedLev) && parsedLev > 0 ? parsedLev : undefined;
      const rawAccId = p.accountId ?? p.account_id;
      const cleanAccId =
        rawAccId !== undefined &&
        rawAccId !== null &&
        String(rawAccId).trim() !== '' &&
        String(rawAccId).trim().toLowerCase() !== 'null' &&
        String(rawAccId).trim().toLowerCase() !== 'undefined'
          ? String(rawAccId).trim()
          : undefined;
      const rawMargin = p.margin !== undefined ? parseFloat(p.margin) : undefined;
      const rawCost = p.cost !== undefined ? parseFloat(p.cost) : undefined;
      const estNotional = qtyAbs * openPx;
      let marginUsd: number | undefined = rawMargin;
      if (marginUsd === undefined || isNaN(marginUsd)) {
        if (rawCost !== undefined && !isNaN(rawCost)) {
          // В API Dzengi поле cost для leverage-позиций часто возвращает полный номинал (qty * price), а не маржу
          const isNotionalCost =
            levNum && levNum > 1 && estNotional > 0 && Math.abs(rawCost - estNotional) <= estNotional * 0.15;
          marginUsd = isNotionalCost ? rawCost / levNum : rawCost;
        } else if (estNotional > 0) {
          marginUsd = estNotional / Math.max(1, levNum || 10);
        }
      }

      return {
        positionId: String(p.positionId ?? p.id ?? ''),
        symbol: sym,
        appSymbol: mapDzengiSymbolToAppSymbol(sym),
        side: isShort ? 'SHORT' : 'LONG',
        quantity: qtyAbs,
        openPrice: openPx,
        currentPrice: p.currentPrice !== undefined ? parseFloat(p.currentPrice) : undefined,
        leverage: levNum,
        marginUsd,
        unrealizedPnl:
          p.upl !== undefined
            ? parseFloat(p.upl)
            : p.unrealizedProfit !== undefined
            ? parseFloat(p.unrealizedProfit)
            : undefined,
        stopLoss: p.stopLoss !== undefined && p.stopLoss !== null ? parseFloat(p.stopLoss) : null,
        takeProfit:
          p.takeProfit !== undefined && p.takeProfit !== null ? parseFloat(p.takeProfit) : null,
        accountId: cleanAccId,
        openTimestamp: p.openTimestamp ? Number(p.openTimestamp) : undefined,
      };
    });
}

function normalizeDzengiAccountId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim();
  if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') return undefined;
  return s;
}

export async function closeDzengiPositionById(
  positionId: string,
  accountId?: string
): Promise<{ ok: boolean; result?: any; error?: string }> {
  try {
    if (!positionId || positionId.trim().length === 0) {
      return { ok: false, error: 'Не указан positionId для закрытия' };
    }
    const cleanId = positionId.trim();
    const cleanAcc = normalizeDzengiAccountId(accountId);
    const params: Record<string, string | number | boolean | undefined> = {
      positionId: cleanId,
      ...(cleanAcc ? { accountId: cleanAcc } : {}),
    };
    try {
      const result = await dzengiSignedRequest<any>('POST', '/api/v2/closeTradingPosition', params);
      return { ok: true, result };
    } catch (firstErr: any) {
      const msg = String(firstErr?.message || '').toLowerCase();
      if (!cleanAcc && msg.includes('can not find account')) {
        const accSummary = await fetchDzengiAccountSummary().catch(() => null);
        const fallbackAcc = normalizeDzengiAccountId(accSummary?.leverageAccountId);
        if (fallbackAcc) {
          const retryResult = await dzengiSignedRequest<any>(
            'POST',
            '/api/v2/closeTradingPosition',
            { positionId: cleanId, accountId: fallbackAcc }
          );
          return { ok: true, result: retryResult };
        }
      }
      throw firstErr;
    }
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Ошибка закрытия позиции на Dzengi' };
  }
}

export interface ExecuteDzengiTradeInput {
  symbol: CryptoSymbol;
  strategyId: StrategyId;
  signalType: string;
  side: 'BUY' | 'SELL';
  marketMode: DzengiMarketMode;
  leverage: number;
  maxUsdPercent: number;
  currentPrice: number;
  attachSlTp: boolean;
  stopLoss?: number;
  targetPrice?: number;
  dryRun: boolean;
  maxConcurrentExposurePercent: number;
  maxSpreadPercent?: number;
  previewAccountUsd?: number;
  activeStrategyPositions?: DzengiStrategyPositionRecord[];
}

export async function executeDzengiTradeOrder(
  input: ExecuteDzengiTradeInput
): Promise<DzengiTradeExecutionLog> {
  const resolved = resolveDzengiOrderSymbol(input.symbol, input.marketMode);
  const now = Date.now();
  const baseLog: Omit<DzengiTradeExecutionLog, 'id' | 'status' | 'message'> = {
    timestamp: now,
    symbol: input.symbol,
    dzengiSymbol: resolved?.dzengiSymbol || input.symbol,
    strategyId: input.strategyId,
    signalType: input.signalType,
    action: 'OPEN',
    side: input.side,
    marketMode: resolved?.effectiveMode || input.marketMode,
    leverage: input.marketMode === 'LEVERAGE' ? Math.max(1, Math.round(input.leverage)) : 1,
    maxUsdPercent: input.maxUsdPercent,
    marginUsd: 0,
    notionalUsd: 0,
    quantity: 0,
    price: input.currentPrice,
    stopLoss: input.stopLoss ?? null,
    takeProfit: input.targetPrice ?? null,
  };

  if (!resolved) {
    return {
      ...baseLog,
      id: `dz-skip-${now}-${input.symbol}`,
      status: 'SKIPPED',
      message: `${input.symbol} не торгуется на Dzengi (доступен только для аналитики/сигналов)`,
    };
  }

  const credsConfigured = isDzengiTradingConfigured().configured;
  if (!input.dryRun && !credsConfigured) {
    return {
      ...baseLog,
      id: `dz-err-${now}-${input.symbol}`,
      status: 'ERROR',
      message: 'DZENGI_API_KEY / DZENGI_API_SECRET не заданы в Secrets сервера',
    };
  }

  try {
    const [rulesMap, dzTicker] = await Promise.all([
      getDzengiSymbolRulesMap(),
      fetchDzengiSymbolTicker(resolved.dzengiSymbol),
    ]);
    const symRule = rulesMap.get(resolved.dzengiSymbol);
    if (!symRule) {
      return {
        ...baseLog,
        id: `dz-err-${now}-${input.symbol}`,
        status: 'ERROR',
        message: `Инструмент ${resolved.dzengiSymbol} не найден в спецификации Dzengi`,
      };
    }

    const bidPrice = dzTicker && dzTicker.bidPrice > 0 ? dzTicker.bidPrice : 0;
    const askPrice = dzTicker && dzTicker.askPrice > 0 ? dzTicker.askPrice : 0;
    const lastDzPrice = dzTicker && dzTicker.lastPrice > 0 ? dzTicker.lastPrice : 0;

    // Фильтр максимального спреда перед входом на Dzengi
    const maxSpread =
      typeof input.maxSpreadPercent === 'number' && !isNaN(input.maxSpreadPercent)
        ? input.maxSpreadPercent
        : 0;
    if (maxSpread > 0 && bidPrice > 0 && askPrice > bidPrice) {
      const midPrice = (bidPrice + askPrice) / 2;
      const spreadPercent = ((askPrice - bidPrice) / midPrice) * 100;
      if (spreadPercent > maxSpread) {
        const tick = symRule.tickSize > 0 ? symRule.tickSize : midPrice * 1e-6;
        const priceDec = getTickDecimals(tick, symRule.quotePrecision);
        return {
          ...baseLog,
          price: midPrice,
          id: `dz-skip-${now}-${input.symbol}`,
          status: 'SKIPPED',
          message: `Спред ${resolved.dzengiSymbol} слишком широкий: ${spreadPercent.toFixed(
            2
          )}% > ${maxSpread.toFixed(1)}% (bid ${formatPlainDecimal(
            bidPrice,
            priceDec
          )} / ask ${formatPlainDecimal(askPrice, priceDec)})`,
        };
      }
    }

    let usdFree = input.previewAccountUsd ?? 1000;
    let usdLocked = 0;
    let leverageAccountId: string | undefined;
    let openPositions: DzengiOpenPosition[] = [];

    if (credsConfigured) {
      const account = await fetchDzengiAccountSummary();
      usdFree =
        resolved.effectiveMode === 'LEVERAGE' && account.leverageUsdFree > 0
          ? account.leverageUsdFree
          : account.usdFree;
      usdLocked = account.usdLocked;
      leverageAccountId = account.leverageAccountId;
      if (resolved.effectiveMode === 'LEVERAGE') {
        openPositions = await fetchDzengiOpenPositions().catch(() => []);
      }
    }

    if (usdFree <= 0) {
      return {
        ...baseLog,
        id: `dz-skip-${now}-${input.symbol}`,
        status: 'SKIPPED',
        message: 'Доступный USD баланс на счёте Dzengi равен 0',
      };
    }

    const stratLabel =
      input.strategyId === 'bj_bot'
        ? 'Bj Bot'
        : input.strategyId === 'kea_alpha'
        ? 'KEA-30m'
        : input.strategyId === 'supertrend'
        ? 'SuperTrend'
        : 'RSI+BB';

    // Максимум 1 открытая сделка по одной паре ВНУТРИ одной стратегии
    // (для одного токена допускается несколько сделок разных стратегий одновременно)
    if (input.dryRun) {
      const existingSim = (input.activeStrategyPositions || []).find(
        (r) => r.symbol === input.symbol && r.strategyId === input.strategyId
      );
      if (existingSim) {
        return {
          ...baseLog,
          id: `dz-skip-${now}-${input.symbol}`,
          status: 'SKIPPED',
          message: `Защита от дубля (${stratLabel} · ${input.side}): по ${resolved.dzengiSymbol} в стратегии ${stratLabel} уже открыта позиция ${existingSim.side}`,
        };
      }
    } else if (resolved.effectiveMode === 'LEVERAGE') {
      const trackedList = input.activeStrategyPositions;
      const existingSame = openPositions.find((p) => {
        const sameSym = p.symbol === resolved.dzengiSymbol || p.appSymbol === input.symbol;
        if (!sameSym) return false;
        if (trackedList === undefined) return true;
        return trackedList.some(
          (r) => r.positionId === p.positionId && r.strategyId === input.strategyId
        );
      });
      if (existingSame) {
        return {
          ...baseLog,
          id: `dz-skip-${now}-${input.symbol}`,
          status: 'SKIPPED',
          message: `Защита от дубля (${stratLabel} · ${input.side}): по ${resolved.dzengiSymbol} в стратегии ${stratLabel} уже открыта позиция ${existingSame.side} (#${existingSame.positionId})`,
        };
      }
    } else if (resolved.effectiveMode === 'SPOT' && input.side === 'BUY') {
      const existingSpot = (input.activeStrategyPositions || []).find(
        (r) =>
          r.symbol === input.symbol &&
          r.strategyId === input.strategyId &&
          r.marketMode === 'SPOT'
      );
      if (existingSpot) {
        return {
          ...baseLog,
          id: `dz-skip-${now}-${input.symbol}`,
          status: 'SKIPPED',
          message: `Защита от дубля (${stratLabel} · BUY): по ${resolved.dzengiSymbol} в стратегии ${stratLabel} уже открыта спот-позиция`,
        };
      }
    }

    // Проверка суммарной загрузки залога (маржи) по всем позициям и ордерам (только при лимите < 100%)
    if (input.maxConcurrentExposurePercent < 100) {
      const positionsMargin = openPositions.reduce(
        (acc, p) =>
          acc + (p.marginUsd ?? (p.quantity * p.openPrice) / Math.max(1, p.leverage || 10)),
        0
      );
      const usedMargin = usdLocked > 0 ? usdLocked : positionsMargin;
      const totalEquity = usdFree + usedMargin;
      const requestedMargin = usdFree * (Math.max(1, Math.min(100, input.maxUsdPercent)) / 100);
      const projectedPct =
        totalEquity > 0 ? ((usedMargin + requestedMargin) / totalEquity) * 100 : 0;
      if (projectedPct > input.maxConcurrentExposurePercent + 1e-6) {
        return {
          ...baseLog,
          id: `dz-skip-${now}-${input.symbol}`,
          status: 'SKIPPED',
          message: `Превышен лимит суммарной загрузки маржи USD (${projectedPct.toFixed(1)}% > ${input.maxConcurrentExposurePercent}%)`,
        };
      }
    }

    let effectiveLeverage =
      resolved.effectiveMode === 'LEVERAGE' ? Math.max(1, Math.round(input.leverage)) : 1;

    if (credsConfigured && resolved.effectiveMode === 'LEVERAGE') {
      const levSettings = await fetchDzengiLeverageSettings(resolved.dzengiSymbol);
      if (levSettings.values.length > 0 && !levSettings.values.includes(effectiveLeverage)) {
        const lowerOrEq = levSettings.values.filter((v) => v <= effectiveLeverage);
        effectiveLeverage =
          lowerOrEq.length > 0
            ? Math.max(...lowerOrEq)
            : Math.min(...levSettings.values);
      }
    }

    const dzExecPrice =
      input.side === 'BUY'
        ? askPrice || lastDzPrice
        : bidPrice || lastDzPrice;

    const clampedPct = Math.max(1, Math.min(100, input.maxUsdPercent));
    const marginUsd = Number((usdFree * (clampedPct / 100)).toFixed(2));
    const notionalUsd = Number((marginUsd * effectiveLeverage).toFixed(2));
    const safePrice =
      dzExecPrice > 0 ? dzExecPrice : input.currentPrice > 0 ? input.currentPrice : 0;

    if (safePrice <= 0) {
      return {
        ...baseLog,
        id: `dz-err-${now}-${input.symbol}`,
        status: 'ERROR',
        message: 'Некорректная текущая цена для расчёта объёма',
      };
    }

    const rawQty = notionalUsd / safePrice;
    const qty = floorToStep(rawQty, symRule.stepSize, symRule.baseAssetPrecision);
    const actualNotional = Number((qty * safePrice).toFixed(2));
    const minOrderUsd = Number(
      Math.max(symRule.minNotional, symRule.minQty * safePrice).toFixed(2)
    );

    if (qty < symRule.minQty || actualNotional < symRule.minNotional) {
      const neededMarginUsd = minOrderUsd / Math.max(1, effectiveLeverage);
      const neededPct =
        usdFree > 0 ? Math.min(100, Math.ceil((neededMarginUsd / usdFree) * 100)) : 100;
      const reasonMsg =
        notionalUsd < minOrderUsd
          ? `Расчётный объём $${notionalUsd.toFixed(2)} (маржа $${marginUsd.toFixed(
              2
            )} × ${effectiveLeverage}x) меньше минимума Dzengi для ${
              resolved.dzengiSymbol
            }: ~$${minOrderUsd.toFixed(2)} (minQty ${symRule.minQty}). ${
              neededPct <= 100
                ? `Увеличьте % сделки минимум до ${neededPct}% или плечо.`
                : `Нужна позиция от $${minOrderUsd.toFixed(2)}.`
            }`
          : `С учётом шага лота (${symRule.stepSize}) объём $${notionalUsd.toFixed(
              2
            )} округлился до ${qty} ($${actualNotional.toFixed(
              2
            )}), что ниже минимума Dzengi ~$${minOrderUsd.toFixed(2)} (minQty ${symRule.minQty}).`;

      return {
        ...baseLog,
        price: safePrice,
        leverage: effectiveLeverage,
        marginUsd,
        notionalUsd,
        quantity: qty,
        id: `dz-skip-${now}-${input.symbol}`,
        status: 'SKIPPED',
        message: reasonMsg,
      };
    }

    const finalQty = Math.min(qty, symRule.maxQty);
    let roundedSl: number | undefined;
    let roundedTp: number | undefined;

    // Привязываем % дистанцию SL и TP к реальному bid/ask Dzengi (учитывает спред и разницу котировок Binance/Dzengi)
    if (input.attachSlTp && resolved.effectiveMode === 'LEVERAGE') {
      const sigRefPrice = input.currentPrice > 0 ? input.currentPrice : safePrice;
      const tick = symRule.tickSize > 0 ? symRule.tickSize : safePrice * 1e-6;
      const tickDec = getTickDecimals(tick, symRule.quotePrecision);

      const lowerMarketBound =
        Math.min(
          ...[safePrice, bidPrice, askPrice, lastDzPrice].filter((v) => v > 0)
        ) || safePrice;
      const upperMarketBound =
        Math.max(
          ...[safePrice, bidPrice, askPrice, lastDzPrice].filter((v) => v > 0)
        ) || safePrice;

      const minSlGapPct = Math.max((symRule.minSLGap ?? 0) / 100, 0.0005);
      const maxSlGapPct =
        symRule.maxSLGap && symRule.maxSLGap > 0 ? (symRule.maxSLGap * 0.98) / 100 : 0.45;
      const minTpGapPct = Math.max((symRule.minTPGap ?? 0) / 100, 0.0005);
      const maxTpGapPct =
        symRule.maxTPGap && symRule.maxTPGap > 0 ? (symRule.maxTPGap * 0.98) / 100 : 0.9;

      if (typeof input.stopLoss === 'number' && input.stopLoss > 0) {
        const rawSlPct =
          input.side === 'BUY' && input.stopLoss < sigRefPrice
            ? (sigRefPrice - input.stopLoss) / sigRefPrice
            : input.side === 'SELL' && input.stopLoss > sigRefPrice
            ? (input.stopLoss - sigRefPrice) / sigRefPrice
            : 0;
        if (rawSlPct > 0) {
          const slPct = Math.min(maxSlGapPct, Math.max(minSlGapPct, rawSlPct));
          if (input.side === 'BUY') {
            const rawTargetSl = lowerMarketBound * (1 - slPct);
            let candidate = roundToTickDirectional(rawTargetSl, tick, tickDec, 'down');
            if (candidate >= lowerMarketBound) {
              candidate = roundToTickDirectional(lowerMarketBound - tick, tick, tickDec, 'down');
            }
            if (candidate > 0 && candidate < lowerMarketBound) {
              roundedSl = candidate;
            }
          } else {
            const rawTargetSl = upperMarketBound * (1 + slPct);
            let candidate = roundToTickDirectional(rawTargetSl, tick, tickDec, 'up');
            if (candidate <= upperMarketBound) {
              candidate = roundToTickDirectional(upperMarketBound + tick, tick, tickDec, 'up');
            }
            if (candidate > upperMarketBound) {
              roundedSl = candidate;
            }
          }
        }
      }

      if (typeof input.targetPrice === 'number' && input.targetPrice > 0) {
        const rawTpPct =
          input.side === 'BUY' && input.targetPrice > sigRefPrice
            ? (input.targetPrice - sigRefPrice) / sigRefPrice
            : input.side === 'SELL' && input.targetPrice < sigRefPrice
            ? (sigRefPrice - input.targetPrice) / sigRefPrice
            : 0;
        if (rawTpPct > 0) {
          const tpPct = Math.min(maxTpGapPct, Math.max(minTpGapPct, rawTpPct));
          if (input.side === 'BUY') {
            const rawTargetTp = upperMarketBound * (1 + tpPct);
            let candidate = roundToTickDirectional(rawTargetTp, tick, tickDec, 'up');
            if (candidate <= upperMarketBound) {
              candidate = roundToTickDirectional(upperMarketBound + tick, tick, tickDec, 'up');
            }
            if (candidate > upperMarketBound) {
              roundedTp = candidate;
            }
          } else {
            const rawTargetTp = lowerMarketBound * (1 - tpPct);
            let candidate = roundToTickDirectional(rawTargetTp, tick, tickDec, 'down');
            if (candidate >= lowerMarketBound) {
              candidate = roundToTickDirectional(lowerMarketBound - tick, tick, tickDec, 'down');
            }
            if (candidate > 0 && candidate < lowerMarketBound) {
              roundedTp = candidate;
            }
          }
        }
      }
    }

    if (input.dryRun) {
      return {
        ...baseLog,
        id: `dz-sim-${now}-${input.symbol}`,
        price: safePrice,
        leverage: effectiveLeverage,
        marginUsd,
        notionalUsd: actualNotional,
        quantity: finalQty,
        stopLoss: roundedSl ?? null,
        takeProfit: roundedTp ?? null,
        status: 'SIMULATED',
        message: `Симуляция: ${input.side} ${finalQty} ${resolved.dzengiSymbol} (${effectiveLeverage}x, маржа $${marginUsd.toFixed(2)} = ${clampedPct}% от $${usdFree.toFixed(2)})`,
      };
    }

    const qtyDec = Math.min(symRule.baseAssetPrecision, decimalsFromStep(symRule.stepSize));
    const priceDec = getTickDecimals(
      symRule.tickSize > 0 ? symRule.tickSize : safePrice * 1e-6,
      symRule.quotePrecision
    );

    const orderParams: Record<string, string | number | boolean | undefined> = {
      symbol: resolved.dzengiSymbol,
      side: input.side,
      type: 'MARKET',
      quantity: formatPlainDecimal(finalQty, qtyDec),
    };

    if (resolved.effectiveMode === 'LEVERAGE') {
      orderParams.leverage = effectiveLeverage;
      if (leverageAccountId) {
        orderParams.accountId = leverageAccountId;
      }
      if (roundedSl !== undefined) {
        orderParams.stopLoss = formatPlainDecimal(roundedSl, priceDec);
      }
      if (roundedTp !== undefined) {
        orderParams.takeProfit = formatPlainDecimal(roundedTp, priceDec);
      }
    }

    const beforePositionIds = new Set(openPositions.map((p) => p.positionId).filter(Boolean));
    const orderRes = await dzengiSignedRequest<any>('POST', '/api/v2/order', orderParams);
    const orderId = String(orderRes?.orderId ?? orderRes?.id ?? orderRes?.positionId ?? '');
    let createdPositionId = orderRes?.positionId ? String(orderRes.positionId) : undefined;

    if (!createdPositionId && resolved.effectiveMode === 'LEVERAGE') {
      const targetSide = input.side === 'SELL' ? 'SHORT' : 'LONG';
      const afterPositions = await fetchDzengiOpenPositions().catch(() => []);
      const newlyOpened =
        afterPositions.find(
          (p) =>
            (p.symbol === resolved.dzengiSymbol || p.appSymbol === input.symbol) &&
            p.side === targetSide &&
            p.positionId &&
            !beforePositionIds.has(p.positionId)
        ) ||
        afterPositions.find(
          (p) =>
            (p.symbol === resolved.dzengiSymbol || p.appSymbol === input.symbol) &&
            p.side === targetSide &&
            p.positionId === orderId
        );
      if (newlyOpened?.positionId) {
        createdPositionId = newlyOpened.positionId;
      }
    }

    return {
      ...baseLog,
      id: `dz-live-${now}-${input.symbol}`,
      price: safePrice,
      leverage: effectiveLeverage,
      marginUsd,
      notionalUsd: actualNotional,
      quantity: finalQty,
      stopLoss: roundedSl ?? null,
      takeProfit: roundedTp ?? null,
      orderId,
      positionId: createdPositionId,
      status: 'EXECUTED',
      message: `Ордер исполнен: ${input.side} ${finalQty} ${resolved.dzengiSymbol} (${effectiveLeverage}x, маржа $${marginUsd.toFixed(2)})`,
    };
  } catch (err: any) {
    return {
      ...baseLog,
      id: `dz-err-${now}-${input.symbol}`,
      status: 'ERROR',
      message: err?.message || 'Ошибка отправки ордера на Dzengi',
    };
  }
}

export interface DzengiClosedHistoryItem {
  positionId: string;
  symbol: string;
  appSymbol?: CryptoSymbol;
  side: 'LONG' | 'SHORT';
  quantity: number;
  leverage?: number;
  marginUsd?: number;
  openPrice?: number;
  closePrice?: number;
  profit?: number;
  grossProfit?: number;
  feeUsd?: number;
  swapUsd?: number;
  closeOrderId?: string;
  openTimestamp?: number;
  closeTimestamp?: number;
}

function toFiniteNumber(val: any): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = typeof val === 'number' ? val : parseFloat(String(val));
  return Number.isFinite(n) ? n : undefined;
}

function extractFeeAndNetProfit(params: {
  raw: any;
  openPrice?: number;
  closePrice?: number;
  quantity?: number;
  side: 'LONG' | 'SHORT';
  extraFeeUsd?: number;
}): {
  profit?: number;
  grossProfit?: number;
  feeUsd?: number;
  swapUsd?: number;
} {
  const h = params.raw || {};
  const singleFeeRaw =
    toFiniteNumber(h.totalFee) ??
    toFiniteNumber(h.fee) ??
    toFiniteNumber(h.commission) ??
    toFiniteNumber(h.feeAmount);
  const openFeeRaw = toFiniteNumber(h.openFee) ?? toFiniteNumber(h.openCommission);
  const closeFeeRaw = toFiniteNumber(h.closeFee) ?? toFiniteNumber(h.closeCommission);
  const swapRaw =
    toFiniteNumber(h.swap) ??
    toFiniteNumber(h.fundingFee) ??
    toFiniteNumber(h.overnightFee);

  let rawFeeUsd: number | undefined;
  if (openFeeRaw !== undefined || closeFeeRaw !== undefined) {
    rawFeeUsd = Math.abs(openFeeRaw ?? 0) + Math.abs(closeFeeRaw ?? 0);
  } else if (singleFeeRaw !== undefined) {
    rawFeeUsd = Math.abs(singleFeeRaw);
  }
  if (rawFeeUsd === undefined && typeof params.extraFeeUsd === 'number' && params.extraFeeUsd > 0) {
    rawFeeUsd = params.extraFeeUsd;
  } else if (
    rawFeeUsd !== undefined &&
    rawFeeUsd === 0 &&
    typeof params.extraFeeUsd === 'number' &&
    params.extraFeeUsd > 0
  ) {
    rawFeeUsd = params.extraFeeUsd;
  }

  const swapCost = swapRaw !== undefined && swapRaw < 0 ? Math.abs(swapRaw) : 0;
  const totalFeeUsd =
    rawFeeUsd !== undefined || swapCost > 0
      ? Number(((rawFeeUsd ?? 0) + swapCost).toFixed(4))
      : undefined;

  const explicitNetProfit = toFiniteNumber(h.netProfit);
  const rawProfit =
    explicitNetProfit ??
    toFiniteNumber(h.rpl) ??
    toFiniteNumber(h.realizedProfit) ??
    toFiniteNumber(h.realizedPnl) ??
    toFiniteNumber(h.closeProfit) ??
    toFiniteNumber(h.profit);

  const hasPriceInputs =
    typeof params.openPrice === 'number' &&
    params.openPrice > 0 &&
    typeof params.closePrice === 'number' &&
    params.closePrice > 0 &&
    typeof params.quantity === 'number' &&
    params.quantity > 0;
  const grossFromPrice = hasPriceInputs
    ? (params.closePrice! - params.openPrice!) *
      params.quantity! *
      (params.side === 'SHORT' ? -1 : 1)
    : undefined;

  let profit = rawProfit;
  let grossProfit: number | undefined;
  const feeForCheck = totalFeeUsd ?? 0;

  if (explicitNetProfit !== undefined) {
    profit = explicitNetProfit;
    grossProfit = feeForCheck > 0 ? explicitNetProfit + feeForCheck : explicitNetProfit;
  } else if (rawProfit !== undefined) {
    if (feeForCheck > 0 && grossFromPrice !== undefined) {
      const diff = grossFromPrice - rawProfit;
      // Если rpl уже меньше ценового PnL примерно на размер комиссии — не вычитаем дважды
      if (diff >= feeForCheck * 0.45) {
        profit = rawProfit;
        grossProfit = rawProfit + feeForCheck;
      } else if (Math.abs(diff) <= Math.max(0.05, Math.abs(grossFromPrice) * 0.05)) {
        // rpl совпадает с грязным PnL по ценам — комиссия ещё не вычтена
        grossProfit = rawProfit;
        profit = rawProfit - feeForCheck;
      } else {
        profit = rawProfit;
        grossProfit = rawProfit + feeForCheck;
      }
    } else if (feeForCheck > 0) {
      profit = rawProfit;
      grossProfit = rawProfit + feeForCheck;
    } else {
      profit = rawProfit;
      grossProfit = rawProfit;
    }
  } else if (grossFromPrice !== undefined) {
    grossProfit = grossFromPrice;
    profit = feeForCheck > 0 ? grossFromPrice - feeForCheck : grossFromPrice;
  }

  return {
    profit,
    grossProfit,
    feeUsd: totalFeeUsd !== undefined && totalFeeUsd > 0 ? totalFeeUsd : undefined,
    swapUsd: swapRaw,
  };
}

export async function fetchDzengiTradeFillSummary(
  dzengiSymbol: string,
  opts?: {
    orderId?: string;
    afterTimestamp?: number;
    limit?: number;
  }
): Promise<{
  avgPrice?: number;
  totalQty?: number;
  commissionUsd?: number;
  tradeCount: number;
} | null> {
  if (!isDzengiTradingConfigured().configured || !dzengiSymbol) return null;
  try {
    const raw = await dzengiSignedRequest<any>('GET', '/api/v2/myTrades', {
      symbol: dzengiSymbol,
      limit: Math.max(10, Math.min(100, opts?.limit ?? 30)),
    });
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.trades) ? raw.trades : [];
    if (list.length === 0) return null;

    const targetOrderId = opts?.orderId ? String(opts.orderId).trim() : '';
    const afterTs = opts?.afterTimestamp ?? 0;

    let matched = targetOrderId
      ? list.filter(
          (t: any) =>
            String(t.orderId ?? '') === targetOrderId ||
            String(t.positionId ?? '') === targetOrderId
        )
      : [];
    if (matched.length === 0 && afterTs > 0) {
      matched = list.filter((t: any) => {
        const ts = Number(t.time ?? t.timestamp ?? 0);
        return ts >= afterTs - 15000;
      });
    }
    if (matched.length === 0) return null;

    let sumQty = 0;
    let sumQuote = 0;
    let sumCommUsd = 0;
    let hasComm = false;

    for (const t of matched) {
      const px = toFiniteNumber(t.price) ?? 0;
      const qty = Math.abs(toFiniteNumber(t.qty ?? t.quantity) ?? 0);
      if (px > 0 && qty > 0) {
        sumQty += qty;
        sumQuote += px * qty;
      }
      const comm = toFiniteNumber(t.commission ?? t.fee);
      if (comm !== undefined && comm !== 0) {
        const asset = String(t.commissionAsset ?? t.feeAsset ?? 'USD').toUpperCase();
        if (asset.includes('USD') || asset === 'USDT' || asset === 'USDC' || asset === '') {
          sumCommUsd += Math.abs(comm);
          hasComm = true;
        } else if (px > 0) {
          // Если комиссия списана в базовом активе, переводим по цене исполнения
          sumCommUsd += Math.abs(comm) * px;
          hasComm = true;
        }
      }
    }

    return {
      avgPrice: sumQty > 0 ? sumQuote / sumQty : undefined,
      totalQty: sumQty > 0 ? sumQty : undefined,
      commissionUsd: hasComm ? Number(sumCommUsd.toFixed(4)) : undefined,
      tradeCount: matched.length,
    };
  } catch {
    return null;
  }
}

export async function resolveDzengiCloseSettlement(params: {
  positionId: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  openPrice: number;
  quantity: number;
  orderRes?: any;
  fallbackClosePrice: number;
  fallbackProfit?: number;
  startedAt?: number;
  waitForSettlement?: boolean;
}): Promise<{
  closePrice: number;
  realizedProfit?: number;
  grossProfit?: number;
  feeUsd?: number;
  exchangeSynced: boolean;
}> {
  const resData = params.orderRes || {};
  const directClosePx =
    toFiniteNumber(resData.closePrice) ??
    toFiniteNumber(resData.closedPrice) ??
    toFiniteNumber(resData.avgClosePrice) ??
    toFiniteNumber(resData.avgPrice) ??
    toFiniteNumber(resData.execPrice) ??
    toFiniteNumber(resData.executionPrice) ??
    toFiniteNumber(resData.price);
  const resOrderId = String(resData.orderId ?? resData.id ?? '').trim() || undefined;

  let closePrice = directClosePx && directClosePx > 0 ? directClosePx : undefined;
  let histItem: DzengiClosedHistoryItem | undefined;

  const lookupHistory = async () => {
    const history = await fetchDzengiClosedHistory(15).catch(() => []);
    return history.find((h) => h.positionId === params.positionId);
  };

  if (params.positionId && isDzengiTradingConfigured().configured) {
    histItem = await lookupHistory();
    if (!histItem && params.waitForSettlement) {
      await new Promise((r) => setTimeout(r, 900));
      histItem = await lookupHistory();
    }
  }

  let fillSummary: Awaited<ReturnType<typeof fetchDzengiTradeFillSummary>> = null;
  if (
    isDzengiTradingConfigured().configured &&
    (!closePrice || !histItem?.feeUsd)
  ) {
    fillSummary = await fetchDzengiTradeFillSummary(params.symbol, {
      orderId: histItem?.closeOrderId || resOrderId,
      afterTimestamp: params.startedAt ?? Date.now() - 10000,
    });
  }

  if (histItem?.closePrice && histItem.closePrice > 0) {
    closePrice = histItem.closePrice;
  } else if (!closePrice && fillSummary?.avgPrice && fillSummary.avgPrice > 0) {
    closePrice = fillSummary.avgPrice;
  }

  const finalClosePrice =
    closePrice && closePrice > 0 ? closePrice : params.fallbackClosePrice;

  const directParsed = extractFeeAndNetProfit({
    raw: resData,
    openPrice: params.openPrice,
    closePrice: finalClosePrice,
    quantity: params.quantity,
    side: params.side,
    extraFeeUsd: fillSummary?.commissionUsd,
  });

  const feeUsd =
    histItem?.feeUsd ??
    directParsed.feeUsd ??
    (fillSummary?.commissionUsd && fillSummary.commissionUsd > 0
      ? fillSummary.commissionUsd
      : undefined);

  let realizedProfit = histItem?.profit ?? directParsed.profit ?? params.fallbackProfit;
  let grossProfit = histItem?.grossProfit ?? directParsed.grossProfit;

  // Если histItem вернул чистый profit, но без feeUsd, а myTrades дал комиссию
  if (
    histItem &&
    !histItem.feeUsd &&
    fillSummary?.commissionUsd &&
    fillSummary.commissionUsd > 0 &&
    typeof realizedProfit === 'number'
  ) {
    const grossFromPrice =
      params.openPrice > 0 && finalClosePrice > 0 && params.quantity > 0
        ? (finalClosePrice - params.openPrice) *
          params.quantity *
          (params.side === 'SHORT' ? -1 : 1)
        : undefined;
    if (
      grossFromPrice !== undefined &&
      Math.abs(grossFromPrice - realizedProfit) <=
        Math.max(0.05, Math.abs(grossFromPrice) * 0.05)
    ) {
      grossProfit = realizedProfit;
      realizedProfit = realizedProfit - fillSummary.commissionUsd;
    } else if (grossProfit === undefined) {
      grossProfit = realizedProfit + fillSummary.commissionUsd;
    }
  }

  const exchangeSynced = Boolean(
    (histItem && (histItem.closePrice || typeof histItem.profit === 'number')) ||
      (directClosePx && directClosePx > 0) ||
      (fillSummary && fillSummary.avgPrice && fillSummary.avgPrice > 0)
  );

  return {
    closePrice: finalClosePrice,
    realizedProfit,
    grossProfit,
    feeUsd,
    exchangeSynced,
  };
}

let loggedDzengiHistoryShape = false;

function parseDzengiTimestampMs(val: any): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return undefined;
    // Если пришли секунды (10 цифр) — переводим в миллисекунды
    const ms = val < 1e12 ? Math.round(val * 1000) : Math.round(val);
    return ms >= 1500000000000 && ms <= 4102444800000 ? ms : undefined;
  }
  const str = String(val).trim();
  if (!str) return undefined;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    const ms = num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    return ms >= 1500000000000 && ms <= 4102444800000 ? ms : undefined;
  }
  const parsed = Date.parse(str);
  if (Number.isFinite(parsed) && parsed >= 1500000000000 && parsed <= 4102444800000) {
    return parsed;
  }
  return undefined;
}

export async function fetchDzengiClosedHistory(
  limit: number = 100
): Promise<DzengiClosedHistoryItem[]> {
  if (!isDzengiTradingConfigured().configured) return [];
  try {
    let raw: any;
    try {
      raw = await dzengiSignedRequest<any>('GET', '/api/v2/tradingPositionsHistory', {
        limit,
      });
    } catch (firstErr) {
      if (limit > 100) {
        raw = await dzengiSignedRequest<any>('GET', '/api/v2/tradingPositionsHistory', {
          limit: 100,
        });
      } else {
        throw firstErr;
      }
    }
    const list: any[] = Array.isArray(raw?.history)
      ? raw.history
      : Array.isArray(raw?.positions)
      ? raw.positions
      : Array.isArray(raw?.data)
      ? raw.data
      : Array.isArray(raw)
      ? raw
      : [];

    if (!loggedDzengiHistoryShape && list.length > 0 && list[0] && typeof list[0] === 'object') {
      loggedDzengiHistoryShape = true;
      console.log(
        '[DzengiHistoryShape] count=',
        list.length,
        'keys=',
        Object.keys(list[0]).join(','),
        'topKeys=',
        raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw).join(',') : 'array'
      );
    }

    const OPEN_ONLY_STATES = new Set([
      'OPEN',
      'OPENED',
      'CREATED',
      'ACTIVE',
      'NEW',
      'PENDING',
      'CANCELLED',
      'REJECTED',
      'EDIT',
      'EDITED',
      'MODIFIED',
    ]);

    // Группируем события по positionId: Dzengi может отдавать OPEN + CLOSE отдельными строками
    const grouped = new Map<string, { open?: DzengiClosedHistoryItem; close?: DzengiClosedHistoryItem; isOpenOnly: boolean }>();

    for (const h of list) {
      if (!h || typeof h !== 'object') continue;
      const posId = String(h.positionId ?? h.id ?? h.orderId ?? h.dealId ?? '').trim();
      const sym = String(h.symbol || raw?.symbol || '').trim();
      if (!posId || !sym) continue;

      const stateStr = String(
        h.state ?? h.status ?? h.eventType ?? h.action ?? h.operation ?? ''
      )
        .trim()
        .toUpperCase();
      const isOpenOnlyEvent = Boolean(stateStr && OPEN_ONLY_STATES.has(stateStr));

      const rawQty =
        toFiniteNumber(
          h.openQuantity ??
            h.closeQuantity ??
            h.closedQuantity ??
            h.quantity ??
            h.openAmount ??
            h.amount ??
            h.size ??
            h.qty ??
            h.executedQty
        ) ?? 0;
      const rawSide = String(h.side ?? h.direction ?? h.type ?? '').toUpperCase();
      const isShort = rawSide === 'SELL' || rawSide === 'SHORT' || rawQty < 0;
      const side: 'LONG' | 'SHORT' = isShort ? 'SHORT' : 'LONG';
      const qtyAbs = Math.abs(rawQty);

      const openPx =
        toFiniteNumber(h.openPrice) ??
        toFiniteNumber(h.entryPrice) ??
        toFiniteNumber(h.avgOpenPrice) ??
        toFiniteNumber(h.startPrice) ??
        toFiniteNumber(h.openExecPrice);
      const closePx =
        toFiniteNumber(h.closePrice) ??
        toFiniteNumber(h.closedPrice) ??
        toFiniteNumber(h.avgClosePrice) ??
        toFiniteNumber(h.execPrice) ??
        toFiniteNumber(h.executionPrice) ??
        toFiniteNumber(h.closeExecPrice) ??
        toFiniteNumber(h.avgPrice) ??
        toFiniteNumber(h.price);
      const validOpenPx = openPx !== undefined && openPx > 0 ? openPx : undefined;
      const validClosePx = closePx !== undefined && closePx > 0 ? closePx : undefined;

      const levRaw = toFiniteNumber(h.leverage);
      const levNum = levRaw !== undefined && levRaw > 0 ? levRaw : undefined;
      const rawMargin = toFiniteNumber(h.margin);
      const rawCost = toFiniteNumber(h.cost);
      const estNotional = qtyAbs * (validOpenPx ?? validClosePx ?? 0);
      let marginUsd: number | undefined =
        rawMargin !== undefined && rawMargin > 0 ? rawMargin : undefined;
      if (marginUsd === undefined) {
        if (rawCost !== undefined && rawCost > 0) {
          const isNotionalCost =
            levNum &&
            levNum > 1 &&
            estNotional > 0 &&
            Math.abs(rawCost - estNotional) <= estNotional * 0.15;
          marginUsd = isNotionalCost ? rawCost / levNum : rawCost;
        } else if (estNotional > 0) {
          marginUsd = estNotional / Math.max(1, levNum || 10);
        }
      }

      const parsedFin = extractFeeAndNetProfit({
        raw: h,
        openPrice: validOpenPx,
        closePrice: validClosePx,
        quantity: qtyAbs,
        side,
      });

      const closeTs =
        parseDzengiTimestampMs(h.closeTimestamp) ??
        parseDzengiTimestampMs(h.closedTimestamp) ??
        parseDzengiTimestampMs(h.execTimestamp) ??
        parseDzengiTimestampMs(h.executionTimestamp) ??
        parseDzengiTimestampMs(h.closeTime) ??
        parseDzengiTimestampMs(h.closedTime) ??
        parseDzengiTimestampMs(h.execTime) ??
        parseDzengiTimestampMs(h.updatedTimestamp) ??
        parseDzengiTimestampMs(h.updateTime) ??
        parseDzengiTimestampMs(h.closedAt) ??
        parseDzengiTimestampMs(h.timestamp) ??
        parseDzengiTimestampMs(h.time) ??
        parseDzengiTimestampMs(h.date);
      const openTs =
        parseDzengiTimestampMs(h.openTimestamp) ??
        parseDzengiTimestampMs(h.openTime) ??
        parseDzengiTimestampMs(h.createdTimestamp) ??
        parseDzengiTimestampMs(h.createdAt) ??
        parseDzengiTimestampMs(h.startTime);
      const closeOrderId = h.closeOrderId ?? h.orderId;

      const parsedItem: DzengiClosedHistoryItem = {
        positionId: posId,
        symbol: sym,
        appSymbol: mapDzengiSymbolToAppSymbol(sym),
        side,
        quantity: qtyAbs,
        leverage: levNum,
        marginUsd,
        openPrice: validOpenPx,
        closePrice: validClosePx,
        profit: parsedFin.profit,
        grossProfit: parsedFin.grossProfit,
        feeUsd: parsedFin.feeUsd,
        swapUsd: parsedFin.swapUsd,
        closeOrderId: closeOrderId ? String(closeOrderId) : undefined,
        openTimestamp: openTs,
        closeTimestamp: closeTs,
      };

      const entry = grouped.get(posId) || { isOpenOnly: true };
      if (isOpenOnlyEvent && parsedFin.profit === undefined && !validClosePx) {
        if (!entry.open || (parsedItem.openPrice && !entry.open.openPrice)) {
          entry.open = parsedItem;
        }
      } else {
        entry.isOpenOnly = false;
        const prevTs = entry.close?.closeTimestamp ?? 0;
        const nextTs = parsedItem.closeTimestamp ?? 0;
        if (!entry.close || nextTs >= prevTs) {
          entry.close = {
            ...entry.close,
            ...parsedItem,
            openPrice: parsedItem.openPrice ?? entry.close?.openPrice ?? entry.open?.openPrice,
            closePrice: parsedItem.closePrice ?? entry.close?.closePrice,
            marginUsd: parsedItem.marginUsd ?? entry.close?.marginUsd ?? entry.open?.marginUsd,
            leverage: parsedItem.leverage ?? entry.close?.leverage ?? entry.open?.leverage,
            quantity: parsedItem.quantity > 0 ? parsedItem.quantity : entry.close?.quantity || entry.open?.quantity || 0,
            profit: parsedItem.profit ?? entry.close?.profit,
            grossProfit: parsedItem.grossProfit ?? entry.close?.grossProfit,
            feeUsd: parsedItem.feeUsd ?? entry.close?.feeUsd,
            openTimestamp: parsedItem.openTimestamp ?? entry.close?.openTimestamp ?? entry.open?.openTimestamp,
            closeTimestamp: parsedItem.closeTimestamp ?? entry.close?.closeTimestamp,
          };
        } else if (entry.close) {
          entry.close.openPrice = entry.close.openPrice ?? parsedItem.openPrice;
          entry.close.openTimestamp = entry.close.openTimestamp ?? parsedItem.openTimestamp;
          entry.close.feeUsd = entry.close.feeUsd ?? parsedItem.feeUsd;
          entry.close.profit = entry.close.profit ?? parsedItem.profit;
        }
      }
      grouped.set(posId, entry);
    }

    const result: DzengiClosedHistoryItem[] = [];
    for (const entry of grouped.values()) {
      if (entry.isOpenOnly || !entry.close) continue;
      const merged = entry.close;
      if (!merged.openPrice && entry.open?.openPrice) {
        merged.openPrice = entry.open.openPrice;
      }
      if (!merged.openTimestamp && entry.open?.openTimestamp) {
        merged.openTimestamp = entry.open.openTimestamp;
      }
      result.push(merged);
    }

    return result;
  } catch {
    return [];
  }
}

export function createDzengiCloseLogFromHistoryItem(
  item: DzengiClosedHistoryItem,
  opts?: {
    strategyId?: StrategyId;
    isExternal?: boolean;
    fallbackEntryPrice?: number;
    fallbackMarginUsd?: number;
  }
): DzengiTradeExecutionLog {
  const appSymbol = item.appSymbol || mapDzengiSymbolToAppSymbol(item.symbol) || 'BTCUSDT';
  const lev = Math.max(1, item.leverage || 1);
  const openPx =
    item.openPrice && item.openPrice > 0
      ? item.openPrice
      : opts?.fallbackEntryPrice && opts.fallbackEntryPrice > 0
      ? opts.fallbackEntryPrice
      : 0;
  const closePx = item.closePrice && item.closePrice > 0 ? item.closePrice : 0;
  const effectiveMargin = item.marginUsd ?? opts?.fallbackMarginUsd;
  // НЕ подставляем Date.now(), если биржа не прислала реальное время сделки
  const ts =
    item.closeTimestamp && item.closeTimestamp > 0
      ? item.closeTimestamp
      : item.openTimestamp && item.openTimestamp > 0
      ? item.openTimestamp
      : 0;
  const outcome = computeDzengiTradeOutcome({
    openPrice: openPx,
    closePrice: closePx > 0 ? closePx : openPx,
    side: item.side,
    leverage: lev,
    marginUsd: effectiveMargin,
    realizedProfit: item.profit,
  });

  // Если биржа вернула фактический profit (в т.ч. комиссии/проскальзывание/б-у) и известна маржа, считаем % от маржи
  const pnlPercent =
    typeof item.profit === 'number' &&
    !isNaN(item.profit) &&
    effectiveMargin &&
    effectiveMargin > 0
      ? (item.profit / effectiveMargin) * 100
      : openPx > 0 && closePx > 0
      ? outcome.pnlPercent
      : undefined;

  const finalOutcome = {
    ...outcome,
    pnlPercent: pnlPercent ?? 0,
  };
  const hasRealPrices = openPx > 0 && closePx > 0;
  const suffix =
    hasRealPrices || typeof finalOutcome.pnlUsd === 'number'
      ? ` — ${formatOutcomeSuffix(finalOutcome, item.feeUsd)}`
      : '';
  const signalType = opts?.isExternal ? 'Вручную / Биржа' : 'SL / TP / Биржа';

  return {
    id: `dz-hist-${item.positionId}`,
    timestamp: ts,
    symbol: appSymbol,
    dzengiSymbol: item.symbol,
    strategyId: opts?.strategyId || 'bj_bot',
    signalType,
    action: 'CLOSE',
    side: 'CLOSE',
    marketMode: lev > 1 ? 'LEVERAGE' : 'SPOT',
    leverage: lev,
    maxUsdPercent: 0,
    marginUsd: effectiveMargin ? Number(effectiveMargin.toFixed(2)) : 0,
    notionalUsd:
      item.quantity > 0 && (closePx || openPx) > 0
        ? Number((item.quantity * (closePx || openPx)).toFixed(2))
        : 0,
    quantity: item.quantity,
    price: closePx > 0 ? closePx : openPx,
    entryPrice: openPx > 0 ? openPx : undefined,
    exitPrice: closePx > 0 ? closePx : undefined,
    priceChangePercent: hasRealPrices ? outcome.priceChangePercent : undefined,
    pnlPercent,
    pnlUsd: finalOutcome.pnlUsd,
    feeUsd: item.feeUsd,
    grossPnlUsd: item.grossProfit,
    exchangeSynced: Boolean(closePx > 0 || typeof item.profit === 'number'),
    orderId: item.positionId,
    positionId: item.positionId,
    status: 'EXECUTED',
    message: `${opts?.isExternal ? 'Закрыто вручную/на бирже' : 'Закрыто'} #${item.positionId} (${item.symbol} · ${item.side})${suffix}`,
  };
}

export function computeDzengiTradeOutcome(params: {
  openPrice: number;
  closePrice: number;
  side: 'LONG' | 'SHORT';
  leverage?: number;
  marginUsd?: number;
  realizedProfit?: number;
}): {
  entryPrice: number;
  exitPrice: number;
  priceChangePercent: number;
  pnlPercent: number;
  pnlUsd?: number;
} {
  const entryPrice = params.openPrice > 0 ? params.openPrice : 0;
  const exitPrice = params.closePrice > 0 ? params.closePrice : entryPrice;
  const priceChangePercent =
    entryPrice > 0 ? ((exitPrice - entryPrice) / entryPrice) * 100 : 0;
  const directionalMove =
    params.side === 'SHORT' ? -priceChangePercent : priceChangePercent;
  const lev = Math.max(1, params.leverage || 1);
  const pnlPercent = directionalMove * lev;
  const pnlUsd =
    typeof params.realizedProfit === 'number' && !isNaN(params.realizedProfit)
      ? params.realizedProfit
      : params.marginUsd && params.marginUsd > 0
      ? (params.marginUsd * pnlPercent) / 100
      : undefined;

  return {
    entryPrice,
    exitPrice,
    priceChangePercent,
    pnlPercent,
    pnlUsd,
  };
}

function formatOutcomeSuffix(
  outcome: {
    entryPrice: number;
    exitPrice: number;
    priceChangePercent: number;
    pnlPercent: number;
    pnlUsd?: number;
  },
  feeUsd?: number
): string {
  const pxSign = outcome.priceChangePercent >= 0 ? '+' : '';
  const pnlSign = outcome.pnlPercent >= 0 ? '+' : '';
  const usdText =
    typeof outcome.pnlUsd === 'number' && !isNaN(outcome.pnlUsd)
      ? ` (${outcome.pnlUsd >= 0 ? '+' : ''}$${outcome.pnlUsd.toFixed(2)})`
      : '';
  const feeText =
    typeof feeUsd === 'number' && feeUsd > 0 ? ` | ком. -$${feeUsd.toFixed(2)}` : '';
  return `цена ${pxSign}${outcome.priceChangePercent.toFixed(2)}% | итог ${pnlSign}${outcome.pnlPercent.toFixed(2)}%${usdText}${feeText}`;
}

export function createDzengiCloseLogFromPosition(params: {
  position: DzengiOpenPosition;
  closePrice: number;
  realizedProfit?: number;
  grossProfit?: number;
  feeUsd?: number;
  exchangeSynced?: boolean;
  strategyId?: StrategyId;
  signalType: string;
  status: 'EXECUTED' | 'SIMULATED' | 'ERROR';
  errorMessage?: string;
}): DzengiTradeExecutionLog {
  const pos = params.position;
  const now = Date.now();
  const appSymbol =
    pos.appSymbol || mapDzengiSymbolToAppSymbol(pos.symbol) || 'BTCUSDT';
  const lev = pos.leverage || 1;
  const outcome = computeDzengiTradeOutcome({
    openPrice: pos.openPrice,
    closePrice: params.closePrice || pos.currentPrice || pos.openPrice,
    side: pos.side,
    leverage: lev,
    marginUsd: pos.marginUsd,
    realizedProfit:
      typeof params.realizedProfit === 'number'
        ? params.realizedProfit
        : pos.unrealizedPnl,
  });

  // Если биржа вернула фактический итог (после комиссий) и известна маржа, считаем % от маржи
  const pnlPercent =
    typeof params.realizedProfit === 'number' &&
    !isNaN(params.realizedProfit) &&
    pos.marginUsd &&
    pos.marginUsd > 0
      ? (params.realizedProfit / pos.marginUsd) * 100
      : outcome.pnlPercent;

  const finalOutcome = {
    ...outcome,
    pnlPercent,
  };
  const suffix =
    finalOutcome.entryPrice > 0
      ? ` — ${formatOutcomeSuffix(finalOutcome, params.feeUsd)}`
      : '';

  return {
    id: `dz-close-${now}-${pos.positionId || appSymbol}`,
    timestamp: now,
    symbol: appSymbol,
    dzengiSymbol: pos.symbol,
    strategyId: params.strategyId || 'bj_bot',
    signalType: params.signalType,
    action: 'CLOSE',
    side: 'CLOSE',
    marketMode: lev > 1 ? 'LEVERAGE' : 'SPOT',
    leverage: lev,
    maxUsdPercent: 0,
    marginUsd: pos.marginUsd || 0,
    notionalUsd: pos.quantity * finalOutcome.exitPrice,
    quantity: pos.quantity,
    price: finalOutcome.exitPrice,
    entryPrice: finalOutcome.entryPrice,
    exitPrice: finalOutcome.exitPrice,
    priceChangePercent: finalOutcome.priceChangePercent,
    pnlPercent: finalOutcome.pnlPercent,
    pnlUsd: finalOutcome.pnlUsd,
    feeUsd: params.feeUsd,
    grossPnlUsd: params.grossProfit,
    exchangeSynced: params.exchangeSynced,
    orderId: pos.positionId,
    positionId: pos.positionId,
    status: params.status,
    message:
      params.status === 'ERROR'
        ? params.errorMessage || 'Ошибка закрытия позиции'
        : `${
            params.status === 'SIMULATED' ? 'Симуляция закрытия' : 'Закрыто'
          } #${pos.positionId || 'sim'} (${pos.symbol} · ${pos.side})${suffix}`,
  };
}

export async function closeMatchingDzengiPositions(params: {
  symbol: CryptoSymbol;
  strategyId: StrategyId;
  signalType: string;
  dryRun: boolean;
  marketMode: DzengiMarketMode;
  currentPrice?: number;
  onlySide?: 'LONG' | 'SHORT';
  allowedPositionIds?: string[];
  simulatedPosition?: {
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    leverage: number;
    marginUsd: number;
    quantity: number;
  };
  onClosedPositionId?: (positionId: string) => void;
}): Promise<DzengiTradeExecutionLog[]> {
  const resolved = resolveDzengiOrderSymbol(params.symbol, params.marketMode);
  if (!resolved || resolved.effectiveMode !== 'LEVERAGE') return [];
  const now = Date.now();

  if (params.dryRun) {
    const simPos = params.simulatedPosition;
    if (!simPos) {
      return [];
    }
    if (params.onlySide && simPos.side !== params.onlySide) {
      return [];
    }
    const exitPx = params.currentPrice || simPos?.entryPrice || 0;
    const entryPx = simPos?.entryPrice || exitPx;
    const outcome = computeDzengiTradeOutcome({
      openPrice: entryPx,
      closePrice: exitPx,
      side: simPos?.side || 'LONG',
      leverage: simPos?.leverage || 1,
      marginUsd: simPos?.marginUsd || 0,
    });
    const suffix = entryPx > 0 && exitPx > 0 ? ` — ${formatOutcomeSuffix(outcome)}` : '';

    return [
      {
        id: `dz-sim-close-${now}-${params.symbol}`,
        timestamp: now,
        symbol: params.symbol,
        dzengiSymbol: resolved.dzengiSymbol,
        strategyId: params.strategyId,
        signalType: params.signalType,
        action: 'CLOSE',
        side: 'CLOSE',
        marketMode: 'LEVERAGE',
        leverage: simPos?.leverage || 1,
        maxUsdPercent: 0,
        marginUsd: simPos?.marginUsd || 0,
        notionalUsd: (simPos?.quantity || 0) * exitPx,
        quantity: simPos?.quantity || 0,
        price: exitPx,
        entryPrice: entryPx > 0 ? entryPx : undefined,
        exitPrice: exitPx > 0 ? exitPx : undefined,
        priceChangePercent: entryPx > 0 ? outcome.priceChangePercent : undefined,
        pnlPercent: entryPx > 0 ? outcome.pnlPercent : undefined,
        pnlUsd: entryPx > 0 ? outcome.pnlUsd : undefined,
        status: 'SIMULATED',
        message: `Симуляция закрытия ${resolved.dzengiSymbol} (${params.signalType})${suffix}`,
      },
    ];
  }

  if (!isDzengiTradingConfigured().configured) return [];

  try {
    const positions = await fetchDzengiOpenPositions();
    const matching = positions.filter((p) => {
      const sameSym = p.symbol === resolved.dzengiSymbol || p.appSymbol === params.symbol;
      const sameSide = !params.onlySide || p.side === params.onlySide;
      if (!sameSym || !sameSide) return false;
      if (params.allowedPositionIds !== undefined) {
        return params.allowedPositionIds.includes(p.positionId);
      }
      return true;
    });
    const logs: DzengiTradeExecutionLog[] = [];
    for (const pos of matching) {
      params.onClosedPositionId?.(pos.positionId);
      const startedAt = Date.now();
      const closed = await closeDzengiPositionById(pos.positionId, pos.accountId);
      let closePrice = pos.currentPrice || params.currentPrice || pos.openPrice;
      let realizedProfit = pos.unrealizedPnl;
      let grossProfit: number | undefined;
      let feeUsd: number | undefined;
      let exchangeSynced = false;

      if (closed.ok) {
        const settled = await resolveDzengiCloseSettlement({
          positionId: pos.positionId,
          symbol: pos.symbol,
          side: pos.side,
          openPrice: pos.openPrice,
          quantity: pos.quantity,
          orderRes: closed.result,
          fallbackClosePrice: closePrice,
          fallbackProfit: pos.unrealizedPnl,
          startedAt,
          waitForSettlement: true,
        });
        closePrice = settled.closePrice;
        realizedProfit = settled.realizedProfit;
        grossProfit = settled.grossProfit;
        feeUsd = settled.feeUsd;
        exchangeSynced = settled.exchangeSynced;
      }

      logs.push(
        createDzengiCloseLogFromPosition({
          position: pos,
          closePrice,
          realizedProfit,
          grossProfit,
          feeUsd,
          exchangeSynced,
          strategyId: params.strategyId,
          signalType: params.signalType,
          status: closed.ok ? 'EXECUTED' : 'ERROR',
          errorMessage: closed.error,
        })
      );
    }
    return logs;
  } catch (err: any) {
    return [
      {
        id: `dz-close-err-${now}-${params.symbol}`,
        timestamp: now,
        symbol: params.symbol,
        dzengiSymbol: resolved.dzengiSymbol,
        strategyId: params.strategyId,
        signalType: params.signalType,
        action: 'CLOSE',
        side: 'CLOSE',
        marketMode: 'LEVERAGE',
        leverage: 1,
        maxUsdPercent: 0,
        marginUsd: 0,
        notionalUsd: 0,
        quantity: 0,
        price: 0,
        status: 'ERROR',
        message: err?.message || 'Не удалось проверить открытые позиции для закрытия',
      },
    ];
  }
}

export interface PartialTpStageSpec {
  stage: 1 | 2;
  atProgress: number; // e.g. 0.5 (+50% to TP), 0.75 (+75% to TP)
  shareOfInitial: number; // % of original position size to close at this stage
  relativePctOfRemaining: number; // % of current remaining quantity to pass to partial close
  moveSlToProgress?: number; // 0 = breakeven, 0.5 = +50% of TP
  label: string;
}

export interface PartialTpPlan {
  mode: DzengiPartialTpMode;
  stages: PartialTpStageSpec[];
  runnerPct: number;
}

export function getPartialTpPlan(_config?: {
  partialTpMode?: DzengiPartialTpMode;
  partialTpPercent?: number;
}): PartialTpPlan {
  const p1 = 25;
  const p2 = 25;
  const rel2 = Math.round((p2 / (100 - p1)) * 100);

  return {
    mode: 'ladder_25_25',
    stages: [
      {
        stage: 1,
        atProgress: 0.5,
        shareOfInitial: p1,
        relativePctOfRemaining: p1,
        moveSlToProgress: 0,
        label: `PARTIAL TP 1/2 (${p1}% на +50%)`,
      },
      {
        stage: 2,
        atProgress: 0.75,
        shareOfInitial: p2,
        relativePctOfRemaining: rel2,
        moveSlToProgress: 0.5,
        label: `PARTIAL TP 2/2 (${p2}% на +75%)`,
      },
    ],
    runnerPct: 100 - p1 - p2,
  };
}

export function getPriceAtTpProgress(
  pos: DzengiOpenPosition,
  progress: number
): number | null {
  if (!pos.openPrice || pos.openPrice <= 0) return null;
  if (typeof pos.takeProfit !== 'number' || pos.takeProfit <= 0) return null;
  if (pos.side === 'LONG') {
    if (pos.takeProfit <= pos.openPrice) return null;
    return pos.openPrice + (pos.takeProfit - pos.openPrice) * progress;
  }
  if (pos.takeProfit >= pos.openPrice) return null;
  return pos.openPrice - (pos.openPrice - pos.takeProfit) * progress;
}

export function hasPositionReachedTpProgress(
  pos: DzengiOpenPosition,
  progress: number,
  livePrice?: number
): boolean {
  const target = getPriceAtTpProgress(pos, progress);
  if (target === null) return false;
  const curPx =
    typeof livePrice === 'number' && livePrice > 0
      ? livePrice
      : pos.currentPrice && pos.currentPrice > 0
      ? pos.currentPrice
      : 0;
  if (curPx <= 0) return false;
  return pos.side === 'LONG' ? curPx >= target : curPx <= target;
}

export function hasPositionReachedBreakeven50Pct(
  pos: DzengiOpenPosition,
  livePrice?: number
): boolean {
  return hasPositionReachedTpProgress(pos, 0.5, livePrice);
}

export async function moveDzengiPositionToBreakeven(
  pos: DzengiOpenPosition,
  opts?: {
    strategyId?: StrategyId;
    dryRun?: boolean;
    currentPrice?: number;
    signalType?: string;
    targetStopPrice?: number;
    targetLabel?: string;
  }
): Promise<{
  log?: DzengiTradeExecutionLog;
  alreadyMoved?: boolean;
  retryLater?: boolean;
}> {
  const now = Date.now();
  const appSymbol =
    pos.appSymbol || mapDzengiSymbolToAppSymbol(pos.symbol) || 'BTCUSDT';
  const lev = pos.leverage || 1;
  const strategyId: StrategyId = opts?.strategyId || 'bj_bot';
  const isProfitLock =
    typeof opts?.targetStopPrice === 'number' && opts.targetStopPrice > 0;
  const targetLabel = opts?.targetLabel || (isProfitLock ? '+50% TP' : 'безубыток');
  const signalType = opts?.signalType || (isProfitLock ? 'SL → +50% TP' : 'BREAKEVEN +50%');

  if (!pos.openPrice || pos.openPrice <= 0) {
    return { retryLater: false };
  }

  const [rulesMap, dzTicker] = await Promise.all([
    getDzengiSymbolRulesMap().catch(() => null),
    fetchDzengiSymbolTicker(pos.symbol).catch(() => null),
  ]);
  const symRule = rulesMap?.get(pos.symbol);
  const tick = symRule && symRule.tickSize > 0 ? symRule.tickSize : pos.openPrice * 1e-6;
  const priceDec = getTickDecimals(tick, symRule?.quotePrecision ?? 8);
  const desiredRawSl = isProfitLock ? opts!.targetStopPrice! : pos.openPrice;
  const roundedBe = roundToTickDirectional(desiredRawSl, tick, priceDec, 'nearest');
  const beSl = roundedBe > 0 ? roundedBe : desiredRawSl;
  const beFormatted = formatPlainDecimal(beSl, priceDec);

  if (pos.side === 'LONG') {
    if (typeof pos.stopLoss === 'number' && pos.stopLoss >= beSl - tick * 0.5) {
      return { alreadyMoved: true };
    }
  } else {
    if (
      typeof pos.stopLoss === 'number' &&
      pos.stopLoss > 0 &&
      pos.stopLoss <= beSl + tick * 0.5
    ) {
      return { alreadyMoved: true };
    }
  }

  const curBid =
    dzTicker && dzTicker.bidPrice > 0
      ? dzTicker.bidPrice
      : opts?.currentPrice || pos.currentPrice || 0;
  const curAsk =
    dzTicker && dzTicker.askPrice > 0
      ? dzTicker.askPrice
      : opts?.currentPrice || pos.currentPrice || 0;
  const minGapPct = symRule?.minSLGap && symRule.minSLGap > 0 ? symRule.minSLGap / 100 : 0;

  if (pos.side === 'LONG') {
    if (curBid > 0 && beSl >= curBid * (1 - minGapPct) - tick * 0.5) {
      return { retryLater: true };
    }
  } else {
    if (curAsk > 0 && beSl <= curAsk * (1 + minGapPct) + tick * 0.5) {
      return { retryLater: true };
    }
  }

  const baseBeLog = {
    id: `dz-be-${now}-${pos.positionId || appSymbol}`,
    timestamp: now,
    symbol: appSymbol,
    dzengiSymbol: pos.symbol,
    strategyId,
    signalType,
    action: 'BREAKEVEN' as const,
    side: pos.side === 'LONG' ? ('BUY' as const) : ('SELL' as const),
    marketMode:
      lev > 1 || pos.symbol.toUpperCase().includes('_LEVERAGE')
        ? ('LEVERAGE' as const)
        : ('SPOT' as const),
    leverage: lev,
    maxUsdPercent: 0,
    marginUsd: pos.marginUsd || 0,
    notionalUsd: pos.quantity * pos.openPrice,
    quantity: pos.quantity,
    price: pos.side === 'LONG' ? curBid || pos.openPrice : curAsk || pos.openPrice,
    stopLoss: beSl,
    takeProfit: pos.takeProfit ?? null,
    entryPrice: pos.openPrice,
    orderId: pos.positionId,
  };

  if (opts?.dryRun) {
    return {
      log: {
        ...baseBeLog,
        id: `dz-sim-be-${now}-${appSymbol}`,
        status: 'SIMULATED',
        message: `Симуляция переноса SL ${pos.symbol} (${pos.side}): SL → ${targetLabel} $${beFormatted}`,
      },
    };
  }

  if (!isDzengiTradingConfigured().configured) {
    return { retryLater: false };
  }

  try {
    const params: Record<string, string | number | boolean | undefined> = {
      positionId: pos.positionId,
      stopLoss: beFormatted,
    };
    if (typeof pos.takeProfit === 'number' && pos.takeProfit > 0) {
      params.takeProfit = formatPlainDecimal(pos.takeProfit, priceDec);
    }

    try {
      await dzengiSignedRequest<any>('POST', '/api/v2/updateTradingPosition', params);
    } catch (errV2: any) {
      const msg = String(errV2?.message || '');
      if (msg.includes('(404)') || msg.toLowerCase().includes('not found')) {
        await dzengiSignedRequest<any>('POST', '/api/v1/updateTradingPosition', params);
      } else {
        throw errV2;
      }
    }

    return {
      log: {
        ...baseBeLog,
        status: 'EXECUTED',
        message: `SL → ${targetLabel} #${pos.positionId} (${pos.symbol} · ${pos.side}): $${beFormatted}`,
      },
    };
  } catch (err: any) {
    return {
      log: {
        ...baseBeLog,
        id: `dz-be-err-${now}-${pos.positionId || appSymbol}`,
        status: 'ERROR',
        message: `Ошибка переноса SL (${targetLabel}) #${pos.positionId} (${pos.symbol}): ${
          err?.message || 'Ошибка API'
        }`,
      },
      retryLater: true,
    };
  }
}

export function sanitizeDzengiTradeConfig(
  raw: any,
  fallback: DzengiAutoTradeConfig = DEFAULT_DZENGI_TRADE_CONFIG
): DzengiAutoTradeConfig {
  if (!raw || typeof raw !== 'object') return fallback;
  const minScore =
    raw.minConfluenceScore === 2 || raw.minConfluenceScore === 3 ? raw.minConfluenceScore : 1;
  const maxExposure = Math.max(
    5,
    Math.min(100, Number(raw.maxConcurrentExposurePercent) || fallback.maxConcurrentExposurePercent)
  );
  const rawSpread = Number(raw.maxSpreadPercent);
  const maxSpreadPercent =
    raw.maxSpreadPercent === undefined || raw.maxSpreadPercent === null || isNaN(rawSpread)
      ? fallback.maxSpreadPercent ?? 1.5
      : rawSpread <= 0
      ? 0
      : Number(Math.max(0.1, Math.min(20, rawSpread)).toFixed(1));
  const autoBreakeven =
    typeof raw.autoBreakeven === 'boolean'
      ? raw.autoBreakeven
      : fallback.autoBreakeven ?? true;
  const autoPartialTp =
    typeof raw.autoPartialTp === 'boolean'
      ? raw.autoPartialTp
      : fallback.autoPartialTp ?? true;
  const rawPartialPct = Number(raw.partialTpPercent);
  const partialTpPercent =
    raw.partialTpPercent === undefined || raw.partialTpPercent === null || isNaN(rawPartialPct)
      ? fallback.partialTpPercent ?? 50
      : Math.max(10, Math.min(90, Math.round(rawPartialPct)));
  const partialTpMode: DzengiPartialTpMode =
    raw.partialTpMode === 'ladder_35_35' ||
    raw.partialTpMode === 'single' ||
    raw.partialTpMode === 'ladder_25_25'
      ? raw.partialTpMode
      : fallback.partialTpMode ?? 'ladder_25_25';

  const validRules: DzengiTradeRule[] = [];
  const hasExplicitRules = Array.isArray(raw.rules);
  if (hasExplicitRules) {
    for (const r of raw.rules.slice(0, 20)) {
      if (!r || typeof r !== 'object') continue;
      const symExists = CRYPTO_ASSETS.some((a) => a.symbol === r.symbol);
      if (!symExists) continue;
      const strategyId: StrategyId =
        r.strategyId === 'rsi_bb' ||
        r.strategyId === 'bj_bot' ||
        r.strategyId === 'kea_alpha' ||
        r.strategyId === 'supertrend'
          ? r.strategyId
          : 'bj_bot';
      const requestedMode: DzengiMarketMode = r.marketMode === 'SPOT' ? 'SPOT' : 'LEVERAGE';
      const resolved = resolveDzengiOrderSymbol(r.symbol, requestedMode);
      if (!resolved) continue;
      validRules.push({
        id: typeof r.id === 'string' && r.id.length > 0 ? r.id.slice(0, 64) : `rule-${Date.now()}-${validRules.length}`,
        symbol: r.symbol,
        strategyId,
        marketMode: resolved.effectiveMode,
        leverage:
          resolved.effectiveMode === 'LEVERAGE'
            ? Math.max(1, Math.min(50, Math.round(Number(r.leverage) || 10)))
            : 1,
        maxUsdPercent: Math.max(1, Math.min(100, Math.round(Number(r.maxUsdPercent) || 10))),
        enabled: r.enabled !== false,
        attachSlTp: r.attachSlTp !== false,
        closeOnExitSignal: r.closeOnExitSignal !== false,
      });
    }
  }

  return {
    enabled: Boolean(raw.enabled),
    dryRun: raw.dryRun !== false,
    minConfluenceScore: minScore,
    maxConcurrentExposurePercent: maxExposure,
    maxSpreadPercent,
    autoBreakeven,
    autoPartialTp,
    partialTpMode,
    partialTpPercent,
    rules: hasExplicitRules ? validRules : fallback.rules,
  };
}

export async function partialCloseDzengiPosition(
  pos: DzengiOpenPosition,
  opts: {
    strategyId?: StrategyId;
    dryRun?: boolean;
    currentPrice?: number;
    percent?: number;
    signalType?: string;
  }
): Promise<{
  log?: DzengiTradeExecutionLog;
  executed?: boolean;
  fullyClosed?: boolean;
  tooSmall?: boolean;
  remainingQuantity?: number;
  remainingMarginUsd?: number;
}> {
  const now = Date.now();
  const appSymbol =
    pos.appSymbol || mapDzengiSymbolToAppSymbol(pos.symbol) || 'BTCUSDT';
  const lev = Math.max(1, pos.leverage || 1);
  const strategyId: StrategyId = opts.strategyId || 'bj_bot';
  const pct = Math.max(10, Math.min(90, Math.round(opts.percent ?? 50)));
  const signalType = opts.signalType || `PARTIAL TP ${pct}% (+50%)`;

  if (!pos.openPrice || pos.openPrice <= 0 || !pos.quantity || pos.quantity <= 0) {
    return { tooSmall: true };
  }

  const [rulesMap, dzTicker] = await Promise.all([
    getDzengiSymbolRulesMap().catch(() => null),
    fetchDzengiSymbolTicker(pos.symbol).catch(() => null),
  ]);
  const symRule = rulesMap?.get(pos.symbol);
  const stepSize = symRule?.stepSize && symRule.stepSize > 0 ? symRule.stepSize : 0.0001;
  const minQty = symRule?.minQty && symRule.minQty > 0 ? symRule.minQty : stepSize;
  const qtyDec = Math.min(symRule?.baseAssetPrecision ?? 6, decimalsFromStep(stepSize));

  const closeQty = floorToStep(pos.quantity * (pct / 100), stepSize, qtyDec);
  const remQty = Number((pos.quantity - closeQty).toFixed(qtyDec));
  if (closeQty < minQty || remQty < minQty) {
    return { tooSmall: true };
  }

  const exitPx =
    pos.side === 'LONG'
      ? (dzTicker && dzTicker.bidPrice > 0 ? dzTicker.bidPrice : opts.currentPrice || pos.currentPrice || pos.openPrice)
      : (dzTicker && dzTicker.askPrice > 0 ? dzTicker.askPrice : opts.currentPrice || pos.currentPrice || pos.openPrice);

  const totalMarginUsd = pos.marginUsd ?? (pos.quantity * pos.openPrice) / lev;
  const closeRatio = Math.min(1, Math.max(0, closeQty / pos.quantity));
  const closedMarginUsd = Number((totalMarginUsd * closeRatio).toFixed(2));
  const remainingMarginUsd = Number(Math.max(0, totalMarginUsd - closedMarginUsd).toFixed(2));

  const outcome = computeDzengiTradeOutcome({
    openPrice: pos.openPrice,
    closePrice: exitPx,
    side: pos.side,
    leverage: lev,
    marginUsd: closedMarginUsd,
  });

  const pnlSign = outcome.pnlPercent >= 0 ? '+' : '';
  const usdSuffix =
    typeof outcome.pnlUsd === 'number' && !isNaN(outcome.pnlUsd)
      ? `, ${outcome.pnlUsd >= 0 ? '+' : ''}$${outcome.pnlUsd.toFixed(2)}`
      : '';

  const isLeveragePos =
    lev > 1 ||
    pos.symbol.toUpperCase().includes('_LEVERAGE') ||
    symRule?.marketType === 'LEVERAGE' ||
    Boolean(normalizeDzengiAccountId(pos.accountId));

  const baseLog = {
    id: `dz-ptp-${now}-${pos.positionId || appSymbol}`,
    timestamp: now,
    symbol: appSymbol,
    dzengiSymbol: pos.symbol,
    strategyId,
    signalType,
    action: 'PARTIAL_TP' as const,
    side: 'CLOSE' as const,
    marketMode: isLeveragePos ? ('LEVERAGE' as const) : ('SPOT' as const),
    leverage: lev,
    maxUsdPercent: pct,
    marginUsd: closedMarginUsd,
    notionalUsd: Number((closeQty * exitPx).toFixed(2)),
    quantity: closeQty,
    price: exitPx,
    stopLoss: pos.stopLoss ?? null,
    takeProfit: pos.takeProfit ?? null,
    entryPrice: outcome.entryPrice,
    exitPrice: outcome.exitPrice,
    priceChangePercent: outcome.priceChangePercent,
    pnlPercent: outcome.pnlPercent,
    pnlUsd: outcome.pnlUsd,
    orderId: pos.positionId,
    positionId: pos.positionId,
  };

  if (opts.dryRun) {
    return {
      executed: true,
      fullyClosed: false,
      remainingQuantity: remQty,
      remainingMarginUsd,
      log: {
        ...baseLog,
        id: `dz-sim-ptp-${now}-${appSymbol}`,
        status: 'SIMULATED',
        message: `Симуляция частичной фиксации ${pct}% (${closeQty} ${pos.symbol}): ${pnlSign}${outcome.pnlPercent.toFixed(2)}%${usdSuffix}. Осталось ${remQty}`,
      },
    };
  }

  if (!isDzengiTradingConfigured().configured) {
    return {};
  }

  const posAccountId = normalizeDzengiAccountId(pos.accountId);
  let attemptedEndpoint = isLeveragePos ? '/api/v2/closeTradingPosition' : '/api/v2/order';
  let hadAccountId = Boolean(posAccountId);

  try {
    const qtyStr = formatPlainDecimal(closeQty, qtyDec);
    if (isLeveragePos) {
      const startedAt = Date.now();
      const closeParams: Record<string, string | number | boolean | undefined> = {
        positionId: pos.positionId,
        quantity: qtyStr,
        ...(posAccountId ? { accountId: posAccountId } : {}),
      };
      let result: any;
      try {
        result = await dzengiSignedRequest<any>(
          'POST',
          '/api/v2/closeTradingPosition',
          closeParams
        );
      } catch (firstErr: any) {
        const errMsg = String(firstErr?.message || '').toLowerCase();
        if (!posAccountId && errMsg.includes('can not find account')) {
          const accSummary = await fetchDzengiAccountSummary().catch(() => null);
          const fallbackAcc = normalizeDzengiAccountId(accSummary?.leverageAccountId);
          if (fallbackAcc) {
            hadAccountId = true;
            result = await dzengiSignedRequest<any>(
              'POST',
              '/api/v2/closeTradingPosition',
              { ...closeParams, accountId: fallbackAcc }
            );
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }

      const [afterPositions, fillSummary] = await Promise.all([
        fetchDzengiOpenPositions().catch(() => null),
        fetchDzengiTradeFillSummary(pos.symbol, {
          orderId: result?.orderId ? String(result.orderId) : undefined,
          afterTimestamp: startedAt,
        }),
      ]);
      const stillOpen = afterPositions?.find((p) => p.positionId === pos.positionId);
      const actualClosedQty = stillOpen
        ? Math.max(0, Number((pos.quantity - stillOpen.quantity).toFixed(qtyDec)))
        : pos.quantity;
      const fullyClosed = afterPositions !== null && !stillOpen;
      const effectiveClosedQty = actualClosedQty > 0 ? actualClosedQty : closeQty;
      const effectiveRatio = Math.min(1, Math.max(0, effectiveClosedQty / pos.quantity));
      const effectiveClosedMargin = Number((totalMarginUsd * effectiveRatio).toFixed(2));
      const resCloseRaw =
        toFiniteNumber(result?.closePrice) ??
        toFiniteNumber(result?.closedPrice) ??
        toFiniteNumber(result?.avgPrice) ??
        toFiniteNumber(result?.execPrice) ??
        toFiniteNumber(result?.price);
      const finalExitPx =
        resCloseRaw && resCloseRaw > 0
          ? resCloseRaw
          : fillSummary?.avgPrice && fillSummary.avgPrice > 0
          ? fillSummary.avgPrice
          : exitPx;

      const parsedFin = extractFeeAndNetProfit({
        raw: result,
        openPrice: pos.openPrice,
        closePrice: finalExitPx,
        quantity: effectiveClosedQty,
        side: pos.side,
        extraFeeUsd: fillSummary?.commissionUsd,
      });

      const finalOutcome = computeDzengiTradeOutcome({
        openPrice: pos.openPrice,
        closePrice: finalExitPx,
        side: pos.side,
        leverage: lev,
        marginUsd: effectiveClosedMargin,
        realizedProfit: parsedFin.profit,
      });
      const pnlPercent =
        typeof parsedFin.profit === 'number' &&
        !isNaN(parsedFin.profit) &&
        effectiveClosedMargin > 0
          ? (parsedFin.profit / effectiveClosedMargin) * 100
          : finalOutcome.pnlPercent;

      const fSign = pnlPercent >= 0 ? '+' : '';
      const fUsd =
        typeof finalOutcome.pnlUsd === 'number' && !isNaN(finalOutcome.pnlUsd)
          ? `, ${finalOutcome.pnlUsd >= 0 ? '+' : ''}$${finalOutcome.pnlUsd.toFixed(2)}`
          : '';
      const feeText =
        parsedFin.feeUsd && parsedFin.feeUsd > 0
          ? ` (ком. -$${parsedFin.feeUsd.toFixed(2)})`
          : '';

      return {
        executed: true,
        fullyClosed,
        remainingQuantity: stillOpen ? stillOpen.quantity : 0,
        remainingMarginUsd: stillOpen
          ? stillOpen.marginUsd ?? Math.max(0, totalMarginUsd - effectiveClosedMargin)
          : 0,
        log: {
          ...baseLog,
          quantity: effectiveClosedQty,
          marginUsd: effectiveClosedMargin,
          notionalUsd: Number((effectiveClosedQty * finalExitPx).toFixed(2)),
          price: finalExitPx,
          exitPrice: finalOutcome.exitPrice,
          priceChangePercent: finalOutcome.priceChangePercent,
          pnlPercent,
          pnlUsd: finalOutcome.pnlUsd,
          feeUsd: parsedFin.feeUsd,
          grossPnlUsd: parsedFin.grossProfit,
          exchangeSynced: Boolean(
            (resCloseRaw && resCloseRaw > 0) ||
              (fillSummary?.avgPrice && fillSummary.avgPrice > 0)
          ),
          status: 'EXECUTED',
          message: fullyClosed
            ? `Биржа закрыла позицию полностью при частичной фиксации (${effectiveClosedQty} ${pos.symbol}): ${fSign}${pnlPercent.toFixed(2)}%${fUsd}${feeText}`
            : `Зафиксировано ${pct}% прибыли (${effectiveClosedQty} ${pos.symbol}): ${fSign}${pnlPercent.toFixed(2)}%${fUsd}${feeText}. Осталось ${stillOpen?.quantity ?? remQty}`,
        },
      };
    }

    // SPOT partial sell
    const startedAt = Date.now();
    const sellSide = pos.side === 'LONG' ? 'SELL' : 'BUY';
    const orderRes = await dzengiSignedRequest<any>('POST', '/api/v2/order', {
      symbol: pos.symbol,
      side: sellSide,
      type: 'MARKET',
      quantity: qtyStr,
    });
    const orderId = String(orderRes?.orderId ?? orderRes?.id ?? pos.positionId);
    const fillSummary = await fetchDzengiTradeFillSummary(pos.symbol, {
      orderId,
      afterTimestamp: startedAt,
    });
    const spotExitPx =
      fillSummary?.avgPrice && fillSummary.avgPrice > 0 ? fillSummary.avgPrice : exitPx;
    const spotParsed = extractFeeAndNetProfit({
      raw: orderRes,
      openPrice: pos.openPrice,
      closePrice: spotExitPx,
      quantity: closeQty,
      side: pos.side,
      extraFeeUsd: fillSummary?.commissionUsd,
    });
    const spotOutcome = computeDzengiTradeOutcome({
      openPrice: pos.openPrice,
      closePrice: spotExitPx,
      side: pos.side,
      leverage: 1,
      marginUsd: closedMarginUsd,
      realizedProfit: spotParsed.profit,
    });
    const spotPct =
      typeof spotParsed.profit === 'number' && closedMarginUsd > 0
        ? (spotParsed.profit / closedMarginUsd) * 100
        : spotOutcome.pnlPercent;
    const sSign = spotPct >= 0 ? '+' : '';
    const sUsd =
      typeof spotOutcome.pnlUsd === 'number' && !isNaN(spotOutcome.pnlUsd)
        ? `, ${spotOutcome.pnlUsd >= 0 ? '+' : ''}$${spotOutcome.pnlUsd.toFixed(2)}`
        : '';
    const sFee =
      spotParsed.feeUsd && spotParsed.feeUsd > 0
        ? ` (ком. -$${spotParsed.feeUsd.toFixed(2)})`
        : '';

    return {
      executed: true,
      fullyClosed: false,
      remainingQuantity: remQty,
      remainingMarginUsd,
      log: {
        ...baseLog,
        orderId,
        price: spotExitPx,
        exitPrice: spotOutcome.exitPrice,
        priceChangePercent: spotOutcome.priceChangePercent,
        pnlPercent: spotPct,
        pnlUsd: spotOutcome.pnlUsd,
        feeUsd: spotParsed.feeUsd,
        grossPnlUsd: spotParsed.grossProfit,
        exchangeSynced: Boolean(fillSummary?.avgPrice && fillSummary.avgPrice > 0),
        status: 'EXECUTED',
        message: `Зафиксировано ${pct}% (спот ${closeQty} ${pos.symbol}): ${sSign}${spotPct.toFixed(2)}%${sUsd}${sFee}. Осталось ${remQty}`,
      },
    };
  } catch (err: any) {
    console.warn('[DzengiPartialClose] failed', {
      symbol: pos.symbol,
      positionId: pos.positionId,
      leverage: pos.leverage,
      isLeveragePos,
      endpoint: attemptedEndpoint,
      hadAccountId,
      error: err?.message,
    });
    return {
      executed: false,
      log: {
        ...baseLog,
        id: `dz-ptp-err-${now}-${pos.positionId || appSymbol}`,
        status: 'ERROR',
        message: `Частичная фиксация ${pos.symbol} отклонена: ${err?.message || 'ошибка API Dzengi'}`,
      },
    };
  }
}
