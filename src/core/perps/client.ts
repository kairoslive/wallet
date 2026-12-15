import { getJson, joinUrl, type Fetch } from '../http';
import { WALLET_API_VERSION } from '../predictions/client';
import type { KairosConfig } from '../predictions/types';
import {
  isPerpVenue,
  PERP_VENUES,
  perpMarketDataVenue,
  type PerpCandle,
  type PerpFundingPoint,
  type PerpInstrument,
  type PerpInstrumentMatch,
  type PerpMarketDataVenue,
  type PerpOrderRow,
  type PerpPortfolio,
  type PerpSnapshot,
  type PerpTrade,
  type PerpTransfer,
  type PerpVenue,
  type PerpVenueInfo,
} from './types';
export { previewPerpRoute, startPerpRoute } from './routing';

// `null` is dropped too: an argument left out in the popup reaches the background as null.
const qs = (params: Record<string, string | number | boolean | null | undefined>) =>
  new URLSearchParams(
    Object.entries(params)
      .filter((e): e is [string, string | number | boolean] => e[1] !== undefined && e[1] !== null)
      .map(([k, v]) => [k, String(v)]),
  ).toString();

/** Parses a protobuf-JSON decimal `{ coefficient, scale }` or plain numeric string. */
export function parseProtoDecimal(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  if (v && typeof v === 'object' && 'coefficient' in v) {
    const coeff = Number((v as { coefficient?: unknown }).coefficient);
    const scale = Number((v as { scale?: unknown }).scale ?? 0);
    if (!Number.isFinite(coeff) || !Number.isFinite(scale)) return undefined;
    return coeff * 10 ** -scale;
  }
  return undefined;
}

function nsToMs(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e15 ? Math.floor(n / 1e6) : Math.floor(n);
}

// ------------------------------------------------------------------ public Data API

interface RawPerpVenue {
  venue: string;
  environment?: string;
  instruments?: boolean;
  book?: boolean;
  trades?: boolean;
  candles?: boolean;
  funding?: boolean;
  market_state?: boolean;
  notes?: string[];
}

export async function getPerpVenues(cfg: KairosConfig, fetchFn?: Fetch): Promise<PerpVenueInfo[]> {
  const rows = await getJson<RawPerpVenue[]>(joinUrl(cfg.dataUrl, 'perpetuals/venues'), {}, fetchFn);
  return (rows ?? []).map((r) => ({
    venue: r.venue,
    environment: r.environment ?? 'mainnet',
    instruments: !!r.instruments,
    book: !!r.book,
    trades: !!r.trades,
    candles: !!r.candles,
    funding: !!r.funding,
    marketState: !!r.market_state,
    notes: r.notes ?? [],
  }));
}

interface RawPerpInstrument {
  instrument_id: string;
  venue: string;
  venue_instrument_id: string;
  display_symbol: string;
  base_asset_id: string;
  quote_asset_id: string;
  collateral_asset_id: string;
  settlement_asset_id: string;
  native_quantity_unit: string;
  status: string;
  isolated_only?: boolean;
  max_leverage?: string | number | null;
  price_increment?: string | null;
  size_increment?: string | null;
  execution_venue?: string | null;
  execution_instrument_id?: string | null;
}

function mapRawPerpInstrument(r: RawPerpInstrument): PerpInstrument | null {
  const execVenue = r.execution_venue ?? (r.venue === 'hyperliquid' ? 'hyperliquid_perps' : r.venue);
  if (!isPerpVenue(execVenue)) return null;
  const maxLev = r.max_leverage !== null && r.max_leverage !== undefined ? Number(r.max_leverage) : undefined;
  return {
    instrumentId: r.instrument_id,
    venue: perpMarketDataVenue(execVenue),
    executionVenue: execVenue,
    venueInstrumentId: r.venue_instrument_id,
    executionInstrumentId: r.execution_instrument_id ?? r.venue_instrument_id,
    displaySymbol: r.display_symbol,
    baseAsset: r.base_asset_id,
    quoteAsset: r.quote_asset_id,
    collateralAsset: r.collateral_asset_id,
    settlementAsset: r.settlement_asset_id,
    nativeQuantityUnit: r.native_quantity_unit,
    status: r.status,
    isolatedOnly: !!r.isolated_only,
    maxLeverage: Number.isFinite(maxLev) ? maxLev : undefined,
    priceIncrement: r.price_increment ?? undefined,
    sizeIncrement: r.size_increment ?? undefined,
  };
}

export async function getPerpInstruments(
  cfg: KairosConfig,
  opts: { venue?: PerpVenue | PerpMarketDataVenue | null; status?: string; limit?: number } = {},
  fetchFn?: Fetch,
): Promise<PerpInstrument[]> {
  // No venue means every venue: the parameter is left out, never sent empty.
  const mdVenue = opts.venue === 'hyperliquid_perps' ? 'hyperliquid' : opts.venue || undefined;
  const query = qs({
    venue: mdVenue,
    limit: opts.limit,
  });
  const rows = await getJson<RawPerpInstrument[]>(
    joinUrl(cfg.dataUrl, query ? `perpetuals/instruments?${query}` : 'perpetuals/instruments'),
    {},
    fetchFn,
  );
  const out: PerpInstrument[] = [];
  for (const r of rows ?? []) {
    if (opts.status && r.status && r.status !== opts.status) continue;
    const mapped = mapRawPerpInstrument(r);
    if (mapped) out.push(mapped);
  }
  return out;
}

interface RawPerpInstrumentMatch {
  base_asset_id: string;
  multiple_listings_on_venue?: boolean;
  instruments?: RawPerpInstrument[];
}

export async function getPerpInstrumentMatches(
  cfg: KairosConfig,
  opts: { baseAsset?: string | null; venues?: (PerpVenue | PerpMarketDataVenue | string)[] | string | null } = {},
  fetchFn?: Fetch,
): Promise<PerpInstrumentMatch[]> {
  const baseAsset = opts.baseAsset?.trim().toUpperCase() || undefined;
  const toDataVenue = (v: string) => {
    const trimmed = v.trim();
    return trimmed === 'hyperliquid_perps' ? 'hyperliquid' : trimmed;
  };
  const venuesList = Array.isArray(opts.venues)
    ? opts.venues.map(toDataVenue).filter(Boolean)
    : typeof opts.venues === 'string'
      ? opts.venues.split(',').map(toDataVenue).filter(Boolean)
      : [];
  const query = qs({
    base_asset: baseAsset,
    venues: venuesList.length ? venuesList.join(',') : undefined,
  });
  const rows = await getJson<RawPerpInstrumentMatch[]>(
    joinUrl(cfg.dataUrl, query ? `perpetuals/instrument-matches?${query}` : 'perpetuals/instrument-matches'),
    {},
    fetchFn,
  );
  return (rows ?? []).map((group) => {
    const rawInstruments = group.instruments ?? [];
    const venues = Array.from(new Set(rawInstruments.map((r) => r.venue).filter(Boolean)));
    const instruments: PerpInstrument[] = [];
    for (const r of rawInstruments) {
      const mapped = mapRawPerpInstrument(r);
      if (mapped) instruments.push(mapped);
    }
    const activeVenues = new Set(
      instruments.filter((inst) => !inst.status || inst.status.toLowerCase() === 'active').map((inst) => inst.executionVenue),
    );
    return {
      baseAsset: group.base_asset_id,
      multipleListingsOnVenue: !!group.multiple_listings_on_venue,
      venues,
      instruments,
      routable: PERP_VENUES.every((v) => activeVenues.has(v)),
    };
  });
}

// ------------------------------------------------------------------ public Market Data API

interface RawPerpSnapshot {
  venue: string;
  canonical_instrument_id: string;
  venue_instrument_id: string;
  book?: {
    bids?: { price: string; quantity: string; order_count?: number | null }[];
    asks?: { price: string; quantity: string; order_count?: number | null }[];
    event_time_ns?: number | string | null;
  };
  market_state?: {
    status?: string | null;
    prices?: { price_type: string; value: string }[];
    measures?: { measure_type: string; value: string }[];
    funding_rate?: string | null;
    next_funding_time_ns?: number | string | null;
    event_time_ns?: number | string | null;
  };
  fetched_at_ns?: number | string | null;
}

export async function getPerpSnapshot(
  cfg: KairosConfig,
  venue: PerpVenue | PerpMarketDataVenue,
  instrument: string,
  depth = 15,
  fetchFn?: Fetch,
): Promise<PerpSnapshot> {
  const mdVenue: PerpMarketDataVenue = venue === 'hyperliquid_perps' ? 'hyperliquid' : venue;
  const execVenue: PerpVenue = mdVenue === 'hyperliquid' ? 'hyperliquid_perps' : 'polymarket_perps';
  const raw = await getJson<RawPerpSnapshot>(
    joinUrl(cfg.marketDataUrl, `v1/perpetuals/${mdVenue}/${encodeURIComponent(instrument)}/snapshot?${qs({ depth })}`),
    {},
    fetchFn,
  );
  const bids = (raw.book?.bids ?? [])
    .map((l) => ({ price: Number(l.price), quantity: Number(l.quantity), orderCount: l.order_count ?? undefined }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.quantity));
  const asks = (raw.book?.asks ?? [])
    .map((l) => ({ price: Number(l.price), quantity: Number(l.quantity), orderCount: l.order_count ?? undefined }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.quantity));
  const prices = raw.market_state?.prices ?? [];
  const priceOf = (t: string) => {
    const p = prices.find((x) => x.price_type === t);
    const n = p ? Number(p.value) : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  const oi = raw.market_state?.measures?.find((m) => m.measure_type === 'open_interest');
  const oiNum = oi ? Number(oi.value) : NaN;
  const frNum = raw.market_state?.funding_rate != null ? Number(raw.market_state.funding_rate) : NaN;
  const bestBid = bids[0]?.price;
  const bestAsk = asks[0]?.price;
  const mid = priceOf('mid') ?? (bestBid !== undefined && bestAsk !== undefined ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk));
  return {
    venue: mdVenue,
    executionVenue: execVenue,
    instrumentId: raw.canonical_instrument_id,
    venueInstrumentId: raw.venue_instrument_id,
    bids,
    asks,
    bestBid,
    bestAsk,
    mid,
    markPrice: priceOf('mark') ?? mid,
    oraclePrice: priceOf('oracle') ?? priceOf('index'),
    fundingRate: Number.isFinite(frNum) ? frNum : undefined,
    nextFundingAtMs: nsToMs(raw.market_state?.next_funding_time_ns),
    openInterest: Number.isFinite(oiNum) ? oiNum : undefined,
    status: raw.market_state?.status ?? undefined,
    updatedAtMs: nsToMs(raw.market_state?.event_time_ns ?? raw.book?.event_time_ns ?? raw.fetched_at_ns),
  };
}

interface RawPerpCandle {
  intervalStartNs?: string | number;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
  baseVolume?: unknown;
  quoteVolume?: unknown;
}

export async function getPerpCandles(
  cfg: KairosConfig,
  venue: PerpVenue | PerpMarketDataVenue,
  instrument: string,
  opts: { interval?: '1m' | '5m' | '15m' | '1h' | '4h' | '1d'; limit?: number } = {},
  fetchFn?: Fetch,
): Promise<PerpCandle[]> {
  const mdVenue: PerpMarketDataVenue = venue === 'hyperliquid_perps' ? 'hyperliquid' : venue;
  const res = await getJson<{ data?: RawPerpCandle[] }>(
    joinUrl(
      cfg.marketDataUrl,
      `v1/perpetuals/${mdVenue}/${encodeURIComponent(instrument)}/candles?${qs({
        interval: opts.interval ?? '1h',
        limit: opts.limit ?? 48,
      })}`,
    ),
    {},
    fetchFn,
  );
  return (res.data ?? [])
    .map((c) => ({
      t: nsToMs(c.intervalStartNs) ?? 0,
      open: parseProtoDecimal(c.open) ?? 0,
      high: parseProtoDecimal(c.high) ?? 0,
      low: parseProtoDecimal(c.low) ?? 0,
      close: parseProtoDecimal(c.close) ?? 0,
      volume: parseProtoDecimal(c.baseVolume) ?? 0,
    }))
    .filter((c) => c.t > 0 && c.close > 0)
    .sort((a, b) => a.t - b.t);
}

interface RawPerpTrade {
  tradeId?: string;
  eventTimeNs?: string | number;
  price?: unknown;
  quantity?: unknown;
  aggressorSide?: string;
}

export async function getPerpTrades(
  cfg: KairosConfig,
  venue: PerpVenue | PerpMarketDataVenue,
  instrument: string,
  opts: { limit?: number } = {},
  fetchFn?: Fetch,
): Promise<PerpTrade[]> {
  const mdVenue: PerpMarketDataVenue = venue === 'hyperliquid_perps' ? 'hyperliquid' : venue;
  const res = await getJson<{ data?: RawPerpTrade[] }>(
    joinUrl(
      cfg.marketDataUrl,
      `v1/perpetuals/${mdVenue}/${encodeURIComponent(instrument)}/trades?${qs({ limit: opts.limit ?? 25 })}`,
    ),
    {},
    fetchFn,
  );
  return (res.data ?? [])
    .map((t, i) => ({
      id: t.tradeId ?? `${i}`,
      t: nsToMs(t.eventTimeNs) ?? 0,
      price: parseProtoDecimal(t.price) ?? 0,
      quantity: parseProtoDecimal(t.quantity) ?? 0,
      side:
        t.aggressorSide === 'AGGRESSOR_SIDE_BUY'
          ? ('buy' as const)
          : t.aggressorSide === 'AGGRESSOR_SIDE_SELL'
            ? ('sell' as const)
            : ('unknown' as const),
    }))
    .filter((t) => t.price > 0);
}

interface RawPerpFunding {
  eventTimeNs?: string | number;
  rate?: unknown;
  paymentIntervalSeconds?: string | number;
}

export async function getPerpFunding(
  cfg: KairosConfig,
  venue: PerpVenue | PerpMarketDataVenue,
  instrument: string,
  opts: { limit?: number } = {},
  fetchFn?: Fetch,
): Promise<PerpFundingPoint[]> {
  const mdVenue: PerpMarketDataVenue = venue === 'hyperliquid_perps' ? 'hyperliquid' : venue;
  const res = await getJson<{ data?: RawPerpFunding[] }>(
    joinUrl(
      cfg.marketDataUrl,
      `v1/perpetuals/${mdVenue}/${encodeURIComponent(instrument)}/funding?${qs({ limit: opts.limit ?? 24 })}`,
    ),
    {},
    fetchFn,
  );
  return (res.data ?? [])
    .map((f) => ({
      t: nsToMs(f.eventTimeNs) ?? 0,
      rate: parseProtoDecimal(f.rate) ?? 0,
      intervalSeconds: f.paymentIntervalSeconds ? Number(f.paymentIntervalSeconds) : undefined,
    }))
    .filter((f) => f.t > 0);
}

// ------------------------------------------------------------------ authenticated v3 Wallet API reads

function authHeaders(cfg: KairosConfig, token: string): HeadersInit {
  if (!cfg.partnerId) throw new Error('Set a Kairos partner id in Settings → Swap & data providers');
  return {
    'X-Kairos-Partner-Id': cfg.partnerId,
    'X-Kairos-Wallet-Api': WALLET_API_VERSION,
    Authorization: `SIWE ${token}`,
  };
}

export async function getPerpPortfolio(
  cfg: KairosConfig,
  wallet: string,
  token: string,
  venue: PerpVenue = 'hyperliquid_perps',
  fetchFn?: Fetch,
): Promise<PerpPortfolio> {
  return getJson<PerpPortfolio>(
    joinUrl(cfg.executionUrl, `v3/wallets/${wallet}/perp-portfolio?${qs({ venue })}`),
    { headers: authHeaders(cfg, token) },
    fetchFn,
  );
}

export async function getPerpOrders(
  cfg: KairosConfig,
  wallet: string,
  token: string,
  opts: { venue?: PerpVenue; open?: boolean; clientOrderId?: string; limit?: number } = {},
  fetchFn?: Fetch,
): Promise<PerpOrderRow[]> {
  const res = await getJson<{ venue: PerpVenue; orders?: PerpOrderRow[] }>(
    joinUrl(
      cfg.executionUrl,
      `v3/wallets/${wallet}/perp-orders?${qs({
        venue: opts.venue ?? 'hyperliquid_perps',
        open: opts.open ? 'true' : undefined,
        clientOrderId: opts.clientOrderId,
        limit: opts.limit ?? 50,
      })}`,
    ),
    { headers: authHeaders(cfg, token) },
    fetchFn,
  );
  return res.orders ?? [];
}

export async function getPerpTransfer(
  cfg: KairosConfig,
  wallet: string,
  token: string,
  id: string,
  fetchFn?: Fetch,
): Promise<PerpTransfer> {
  return getJson<PerpTransfer>(
    joinUrl(cfg.executionUrl, `v3/wallets/${wallet}/perp-transfers/${encodeURIComponent(id)}`),
    { headers: authHeaders(cfg, token) },
    fetchFn,
  );
}
