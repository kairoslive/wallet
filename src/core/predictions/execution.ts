import { HttpError } from '../http';
import { feeBlockOf, type EstimatedFee, type FeeBlock } from './fees';
import type { FeeBillingMode, FeeBillingScope, OrderResult, RoutedOrderResult, Side, SorFeeEstimate, WalletRoute } from './types';
import { parseMarketKey, type Venue } from './venues';

/**
 * Executing a routed buy: what the UI asks for, what comes back, and how a failed venue order is
 * read (was anything placed?) to decide whether the next venue may take the rest.
 */

/** A routed buy as the user confirmed it: the plan's legs, cheapest first. */
export interface RoutedBuyRequest {
  /** The market the user opened (wallet market key). */
  marketId: string;
  /** The outcome name on that market. */
  outcome: string;
  legs: {
    /** Wallet market key of this venue's market. */
    key: string;
    /** Limit price, 0–1. */
    price: number;
    /** Shares to buy on this venue. */
    size: number;
  }[];
  /** Highest all-in price per share the user accepted (fees included), 0–1. */
  maxPrice: number;
  /** Shares the plan delivers in total. */
  shares: number;
  slippageCents?: number;
  /** Hard collateral ceiling for the reviewed route. */
  maxSpend?: number;
}

/** A routed sell as the user confirmed it: the plan's sell legs across linked venues. */
export interface RoutedSellRequest {
  /** The market the user opened (wallet market key). */
  marketId: string;
  /** The outcome name on that market. */
  outcome: string;
  legs: {
    /** Wallet market key of this venue's market. */
    key: string;
    /** Floor limit price, 0–1. */
    price: number;
    /** Shares to sell on this venue. */
    size: number;
  }[];
  /** Lowest acceptable net price per share across legs (0–1). */
  minPrice?: number;
  /** Total shares to sell across venues. */
  shares: number;
  slippageCents?: number;
}

export type PreparedRoute =
  | { kind: 'kairos'; id: string; route: WalletRoute; expiresAtMs: number; estimatedFee?: EstimatedFee }
  | { kind: 'wallet'; note?: string; notes?: string[] }
  | { kind: 'failed'; execution: RouteExecution };

/** An order Kairos is holding at its signature while the user reviews its fee. */
export interface OrderQuote {
  id: string;
  venue: Venue;
  /** The Kairos and partner fee Kairos quotes for this order; absent when the order isn't billed. */
  estimatedFee?: EstimatedFee;
  /** Setup is signed first; the fee shows once Kairos reaches the order itself. */
  setupFirst: boolean;
  /** This specific pending step changes collateral mode for the entire HL account. */
  unifiedRequired?: boolean;
  expiresAtMs: number;
}

export type OrderConfirmation =
  | { kind: 'done'; result: OrderResult }
  /** Nothing was signed for the order: show this quote and ask again. */
  | { kind: 'review'; quote: OrderQuote; reason: 'fee-changed' | 'stale' | 'expired' | 'unified' };

export type LegStatus = 'filled' | 'partial' | 'working' | 'failed' | 'unknown' | 'skipped';

export interface RouteLegResult {
  venue: Venue;
  key: string;
  /** Shares asked of this venue. */
  size: number;
  status: LegStatus;
  filled?: number;
  avgPrice?: number;
  orderId?: string;
  error?: string;
  errorCode?: string;
}

export interface RouteExecution {
  /** `kairos`: Kairos' own routedOrder ran it. `wallet`: the wallet placed one order per venue itself. */
  mode: 'kairos' | 'wallet';
  side?: Side;
  legs: RouteLegResult[];
  /** Shares confirmed filled so far (orders still working may add more). */
  filled: number;
  /** Some leg may be live without confirmation: check orders before buying again. */
  uncertain: boolean;
  /** Enterprise SOR billing metadata when Kairos ran the routed order. */
  routeOrderId?: string;
  feeBillingMode?: FeeBillingMode;
  feeBillingScope?: FeeBillingScope;
  sorFeeEstimate?: SorFeeEstimate | null;
}

export type PredictionErrorCode =
  | 'POLYMARKET_SIGNER_MISMATCH'
  | 'POLYMARKET_SETUP_REQUIRED'
  | 'ORDER_OUTCOME_UNKNOWN'
  /** The wallet failed locally before it could submit a routed perpetual order. */
  | 'PERP_ROUTE_NOT_SUBMITTED'
  /** A buy refused until the wallet settles its trading fees; `fee` says what's owed. */
  | 'FEE_SETTLEMENT_REQUIRED'
  /** The fee terms the user saw can't be honoured: nothing was placed. Quote again and ask again. */
  | 'FEE_QUOTE_STALE'
  /** Kairos has no such fee settlement for this wallet. */
  | 'FEE_SETTLEMENT_NOT_FOUND'
  /** A perps venue the wallet hasn't enabled, or whose weekly trading access lapsed. */
  | 'PERPS_NOT_SET_UP';

export class PredictionOrderError extends Error {
  constructor(
    message: string,
    readonly code: PredictionErrorCode,
    readonly fee?: FeeBlock,
  ) {
    super(message);
  }
}

export function venueErrorCode(error: unknown): string | undefined {
  if (error instanceof HttpError && error.status === 422 && error.body && typeof error.body === 'object') {
    if ('code' in error.body && typeof error.body.code === 'string') return error.body.code;
  }
  if (error instanceof Error && 'step' in error && error.step && typeof error.step === 'object') {
    if ('errorCode' in error.step && typeof error.step.errorCode === 'string') return error.step.errorCode;
  }
}

export function needsPolymarketReconnect(order: { venue: Venue; errorCode?: string; error?: string }): boolean {
  return (
    order.venue === 'polymarket' &&
    order.errorCode === 'VENUE_REJECTED' &&
    /^(?:CLOB error: )?the order signer address has to be the address of the API KEY$/i.test(order.error?.trim() ?? '')
  );
}

/** Error codes meaning the venue placed nothing, so another venue may take the order. */
const NOTHING_PLACED = new Set(['NO_MATCH', 'VENUE_REJECTED', 'SIGNATURE_EXPIRED', 'FEE_QUOTE_STALE', 'FEE_SETTLEMENT_REQUIRED']);

/**
 * Reads a failed venue order: `nothing` (safe to try the next venue), `unknown` (it may be live:
 * stop), or `refused` (the wallet refused to sign: stop and say why).
 */
export function classifyLegError(e: unknown, signed = false): 'nothing' | 'unknown' | 'refused' {
  if (e instanceof PredictionOrderError && e.code === 'ORDER_OUTCOME_UNKNOWN') return 'unknown';
  // Unpaid fees refuse buys on that venue only, before anything is placed: another venue may take it.
  if (feeBlockOf(e)) return 'nothing';
  const err = e as { name?: string; message?: string; step?: { errorCode?: string | null }; status?: number };
  const code = venueErrorCode(e) ?? err?.step?.errorCode ?? undefined;
  if (signed) {
    if (code && NOTHING_PLACED.has(code)) return 'nothing';
    return 'unknown';
  }
  if (err?.name === 'UnsafeSigningRequestError') return 'refused';
  const message = String(err?.message ?? '');
  if (code === 'ORDER_OUTCOME_UNKNOWN' || /outcome not confirmed|outcome unknown/i.test(message)) return 'unknown';
  if (code && NOTHING_PLACED.has(code)) return 'nothing';
  if (/^(NO_MATCH|VENUE_REJECTED|SIGNATURE_EXPIRED)\b/.test(message)) return 'nothing';
  if (/no orders found to match|no liquidity|FOK_NOT_FILLED|MARKET_INSUFFICIENT_LIQUIDITY/i.test(message)) return 'nothing';
  // Timeouts, conflicts and rate limits say nothing about an order already sent: it may be live.
  if (e instanceof HttpError && (e.status === 408 || e.status === 409 || e.status === 429)) return 'unknown';
  if (e instanceof HttpError && e.status < 500) {
    // Refused before anything was signed: unavailable venue, disabled access, bad request.
    return 'nothing';
  }
  if (/is not available right now|API-key access to/i.test(message)) return 'nothing';
  // Timeouts and 5xx after signing may have reached the venue.
  return 'unknown';
}

/** Kairos refused a routedOrder before anything was signed, so the wallet can route the buy itself. */
export function routedOrderUnavailable(e: unknown): boolean {
  if (!(e instanceof HttpError)) return false;
  if (e.status === 403) return /routed orders? (?:are )?not enabled|routedOrder (?:is )?disabled/i.test(e.message);
  if (e.status === 404 || e.status === 405 || e.status === 501) return true;
  // Not linked, no venue can take a leg (Kairos' view may lag the wallet's), or an older node
  // that doesn't know the action type.
  if (e.status === 422 || e.status === 400)
    return /not linked|ROUTE_UNAVAILABLE|unknown variant|routedOrder|multi-venue/i.test(
      `${e.message} ${JSON.stringify(e.body ?? '')}`,
    );
  return false;
}

export function isUnconfirmedOrder(order: OrderResult | undefined): boolean {
  return order?.success === false && /outcome (?:not confirmed|unknown)/i.test(order.message ?? '');
}

/** One venue order's outcome as a route leg: filled, partly filled, still confirming, or unknown. */
export function legFromOrder(venue: Venue, key: string, size: number, r: OrderResult): RouteLegResult {
  const filled = r.filledSize === null || r.filledSize === undefined ? undefined : Number(r.filledSize);
  const avgPrice = r.avgPrice ? Number(r.avgPrice) : undefined;
  if (isUnconfirmedOrder(r)) return { venue, key, size, status: 'unknown', orderId: r.orderId, error: r.message ?? undefined };
  // Still matching (Predict.fun always answers so): it may yet fill all of it.
  if (r.final === false) return { venue, key, size, status: 'working', filled, avgPrice, orderId: r.orderId };
  const got = filled ?? size;
  return {
    venue,
    key,
    size,
    status: got <= 0 ? 'failed' : size - got > 1e-9 ? 'partial' : 'filled',
    filled: got,
    avgPrice,
    orderId: r.orderId,
    error: got <= 0 ? (r.message ?? 'Nothing filled') : undefined,
  };
}

/** Reads Kairos' routedOrder result in the same shape as a wallet-routed buy. */
export function toRouteExecution(result: RoutedOrderResult, legs: { key: string; market: { venue: Venue } }[]): RouteExecution {
  const keyOf = (venue: Venue, market: string) =>
    legs.find((l) => l.market.venue === venue)?.key ?? (venue === 'polymarket' ? market.replace(/^polymarket:/, '') : market);
  const out: RouteLegResult[] = (result.legs ?? []).map((l) => {
    const order = l.order;
    const filled = order?.filledSize === null || order?.filledSize === undefined ? undefined : Number(order.filledSize);
    const size = Number(l.size);
    let status: LegStatus;
    if (l.status === 'placed') {
      if (isUnconfirmedOrder(order)) status = 'unknown';
      else if (order?.final === false) status = 'working';
      else if (filled === undefined) status = 'working';
      else status = filled <= 0 ? 'failed' : filled + 1e-9 < size ? 'partial' : 'filled';
    } else status = l.status;
    return {
      venue: l.venue,
      key: keyOf(l.venue, l.market),
      size,
      status,
      filled,
      avgPrice: order?.avgPrice ? Number(order.avgPrice) : undefined,
      orderId: l.orderId || order?.orderId,
      error: l.error ?? (status === 'failed' || status === 'unknown' ? (order?.message ?? undefined) : undefined),
      errorCode: l.errorCode,
    };
  });
  return {
    mode: 'kairos',
    ...(result.side ? { side: result.side } : {}),
    legs: out,
    filled: out.reduce((s, l) => s + (l.filled ?? 0), 0),
    uncertain: out.some((l) => l.status === 'unknown'),
    ...(result.routeOrderId ? { routeOrderId: result.routeOrderId } : {}),
    ...(result.feeBillingMode ? { feeBillingMode: result.feeBillingMode } : {}),
    ...(result.feeBillingScope ? { feeBillingScope: result.feeBillingScope } : {}),
    ...(result.sorFeeEstimate !== undefined ? { sorFeeEstimate: result.sorFeeEstimate } : {}),
  };
}

/** The venue of a wallet market key. */
export const venueOfKey = (key: string): Venue => parseMarketKey(key).venue;
