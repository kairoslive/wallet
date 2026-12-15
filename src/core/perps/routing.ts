import { getAddress, isAddress } from 'viem';
import { getJson, joinUrl, type Fetch } from '../http';
import { WALLET_API_VERSION } from '../predictions/client';
import { KAIROS_ENVIRONMENTS } from '../predictions/environments';
import type { KairosConfig } from '../predictions/types';
import { UnsafeSigningRequestError, type TypedData } from '../predictions/verify';
import {
  isPerpVenue,
  type PerpFundingBudget,
  type PerpFundingForecast,
  type PerpRouteActionStep,
  type PerpRouteFundingPreview,
  type PerpRouteFundingStep,
  type PerpRouteQuoteInput,
  type PerpRouteQuoteResponse,
  type PerpRouteStartInput,
  type PerpRouteStartResult,
  type PerpRouteVerifyContext,
} from './types';

export type {
  PerpFundingBudget,
  PerpFundingEndpoint,
  PerpFundingForecast,
  PerpFundingMargin,
  PerpRouteActionStep,
  PerpRouteFundingCandidate,
  PerpRouteFundingPreview,
  PerpRouteFundingState,
  PerpRouteFundingStep,
  PerpRouteQuote,
  PerpRouteQuoteInput,
  PerpRouteQuoteLeg,
  PerpRouteQuoteResponse,
  PerpRouteStartInput,
  PerpRouteStartResult,
  PerpRouteVerifyContext,
  PerpTopUpEstimate,
} from './types';

const POLYGON_CHAIN_ID = 137;
const HYPERLIQUID_CHAIN_IDS = new Set([42161, 421614]);
const ACTION_STEP_STATUSES = new Set(['needs_signature', 'working', 'done', 'failed']);

/** Executable perpetual routing is currently enabled on Kairos Staging only. */
export function perpRouteEnabled(executionUrl: string): boolean {
  return executionUrl.trim().replace(/\/+$/, '').toLowerCase() === KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl;
}

function authHeaders(cfg: KairosConfig, token: string): HeadersInit {
  if (!cfg.partnerId) throw new Error('Set a Kairos partner id in Settings → Swap & data providers');
  return {
    'X-Kairos-Partner-Id': cfg.partnerId,
    'X-Kairos-Wallet-Api': WALLET_API_VERSION,
    Authorization: `SIWE ${token}`,
    'content-type': 'application/json',
  };
}

function parsePositiveDecimal(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a positive decimal string.`);
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) throw new Error(`${label} must be a positive decimal string.`);
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be greater than zero.`);
  return trimmed;
}

function parseNonNegativeDecimal(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a non-negative decimal string.`);
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) throw new Error(`${label} must be a non-negative decimal string.`);
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be non-negative.`);
  return trimmed;
}

function normalizeFundingBudget(budget: PerpFundingBudget): PerpFundingBudget {
  const venue = typeof budget.source?.venue === 'string' ? budget.source.venue.trim() : '';
  const asset = typeof budget.source?.asset === 'string' ? budget.source.asset.trim() : '';
  if (!venue || !asset) throw new Error('Funding source requires venue and asset.');
  const maxDebit = parsePositiveDecimal(budget.maxDebit, 'maxDebit');
  const maxFeeUsd = parseNonNegativeDecimal(budget.maxFeeUsd, 'maxFeeUsd');
  if (!Number.isInteger(budget.maxWaitMs) || budget.maxWaitMs <= 0) {
    throw new Error('maxWaitMs must be a positive integer.');
  }
  return {
    source: { venue, asset },
    maxDebit,
    maxFeeUsd,
    maxWaitMs: budget.maxWaitMs,
  };
}

/**
 * Read-only cross-venue perpetual route comparison (`POST /v3/wallets/{wallet}/route-quote`).
 * Returns per-venue gross/fee-inclusive quotes without creating an order or requesting a signature.
 */
export async function previewPerpRoute(
  cfg: KairosConfig,
  wallet: string,
  token: string,
  input: PerpRouteQuoteInput,
  fetchFn?: Fetch,
): Promise<PerpRouteQuoteResponse> {
  const asset = typeof input.asset === 'string' ? input.asset.trim().toUpperCase() : '';
  if (!asset) throw new Error('Enter an asset symbol to quote.');
  if (input.side !== 'buy' && input.side !== 'sell') {
    throw new Error('Choose a perpetual order side (buy or sell).');
  }
  const baseQuantity = parsePositiveDecimal(input.baseQuantity, 'baseQuantity');
  const body = {
    product: 'perpetual' as const,
    asset,
    side: input.side,
    baseQuantity,
  };
  return getJson<PerpRouteQuoteResponse>(
    joinUrl(cfg.executionUrl, `v3/wallets/${encodeURIComponent(wallet)}/route-quote`),
    {
      method: 'POST',
      headers: authHeaders(cfg, token),
      body: JSON.stringify(body),
    },
    fetchFn,
  );
}

/**
 * Staging executable cross-venue perpetual routing (`POST /v3/wallets/{wallet}/perp-routes`).
 * Supports prefunded IOC opening buys, read-only `fundingPreview`, and `funding`-budgeted top-ups.
 */
export async function startPerpRoute(
  cfg: KairosConfig,
  wallet: string,
  token: string,
  input: PerpRouteStartInput,
  fetchFn?: Fetch,
): Promise<PerpRouteStartResult> {
  if (!perpRouteEnabled(cfg.executionUrl)) {
    throw new Error('Perpetual routing is currently available on Kairos Staging.');
  }
  if (input.funding !== undefined && input.fundingPreview !== undefined) {
    throw new Error('Specify either funding or fundingPreview, not both.');
  }
  const clientOrderId = typeof input.clientOrderId === 'string' ? input.clientOrderId.trim() : '';
  if (!clientOrderId) throw new Error('A clientOrderId is required for perpetual routing.');
  const asset = typeof input.asset === 'string' ? input.asset.trim().toUpperCase() : '';
  if (!asset) throw new Error('Enter an asset symbol to route.');
  const baseQuantity = parsePositiveDecimal(input.baseQuantity, 'baseQuantity');
  const maxPricePerBase = parsePositiveDecimal(input.maxPricePerBase, 'maxPricePerBase');

  const body: PerpRouteStartInput = {
    clientOrderId,
    asset,
    baseQuantity,
    maxPricePerBase,
    ...(input.fundingPreview !== undefined ? { fundingPreview: normalizeFundingBudget(input.fundingPreview) } : {}),
    ...(input.funding !== undefined ? { funding: normalizeFundingBudget(input.funding) } : {}),
  };

  return getJson<PerpRouteStartResult>(
    joinUrl(cfg.executionUrl, `v3/wallets/${encodeURIComponent(wallet)}/perp-routes`),
    {
      method: 'POST',
      headers: authHeaders(cfg, token),
      body: JSON.stringify(body),
    },
    fetchFn,
  );
}

// ------------------------------------------------------------------ response guards & error helpers

export function isPerpRouteFundingPreview(res: unknown): res is PerpRouteFundingPreview {
  if (!res || typeof res !== 'object') return false;
  const r = res as Record<string, unknown>;
  return r.executable === false && Array.isArray(r.quotes);
}

export function isPerpRouteFundingStep(res: unknown): res is PerpRouteFundingStep {
  if (!res || typeof res !== 'object') return false;
  const r = res as Record<string, unknown>;
  return (
    (r.status === 'funding_required' || r.status === 'expired') &&
    typeof r.id === 'string' &&
    !!r.funding &&
    typeof r.funding === 'object'
  );
}

export function isPerpRouteActionStep(res: unknown): res is PerpRouteActionStep {
  if (!res || typeof res !== 'object') return false;
  const r = res as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.status === 'string' && ACTION_STEP_STATUSES.has(r.status);
}

function isPerpFundingForecast(v: unknown): v is PerpFundingForecast {
  if (!v || typeof v !== 'object') return false;
  const f = v as Record<string, unknown>;
  return (
    f.executable === false &&
    typeof f.venue === 'string' &&
    isPerpVenue(f.venue) &&
    typeof f.asset === 'string' &&
    typeof f.base_quantity === 'string' &&
    typeof f.all_in_per_base === 'string' &&
    !!f.margin &&
    typeof f.margin === 'object'
  );
}

/** Extracts `fundingForecasts` from a 422 insufficient-margin `HttpError` returned by `/perp-routes`. */
export function perpRouteShortfallsOf(err: unknown): PerpFundingForecast[] | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: unknown; body?: unknown };
  if (e.status !== 422 || !e.body || typeof e.body !== 'object') return undefined;
  const raw = (e.body as { fundingForecasts?: unknown }).fundingForecasts;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const forecasts = raw.filter(isPerpFundingForecast);
  return forecasts.length > 0 ? forecasts : undefined;
}

/** True when `/perp-routes` refused with 409 `CLIENT_ORDER_ID_CONFLICT`. */
export function isClientOrderIdConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; body?: unknown; code?: unknown };
  if (e.status !== 409) return false;
  const bodyCode = e.body && typeof e.body === 'object' ? (e.body as { code?: unknown }).code : undefined;
  return (bodyCode ?? e.code) === 'CLIENT_ORDER_ID_CONFLICT';
}

// ------------------------------------------------------------------ signing verification

const sameAddress = (a: unknown, b: string) =>
  typeof a === 'string' && isAddress(a) && isAddress(b) && getAddress(a) === getAddress(b);

const normId = (v: string) => v.trim().replace(/-/g, '').toLowerCase();

function parseSignedDecimal(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Keeps only declared struct fields recursively (matching EIP-712 hashing): undeclared fields are
 * never signed, so they must never satisfy a check or pass through to the signer.
 */
function signedView(
  types: Record<string, { name: string; type: string }[]>,
  type: string,
  value: unknown,
  fail: (r: string) => never,
  depth = 0,
): unknown {
  if (depth > 16) return fail('the typed data is nested too deeply');
  const element = /^(.*)\[\d*\]$/.exec(type);
  if (element) {
    if (!Array.isArray(value)) return fail(`the typed data field of type ${type} is not an array`);
    return value.map((v) => signedView(types, element[1], v, fail, depth + 1));
  }
  const fields = types[type];
  if (!fields) return value;
  if (!Array.isArray(fields)) return fail(`the typed data type ${type} is malformed`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return fail(`the typed data value of type ${type} is not a struct`);
  }
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || typeof f.type !== 'string') {
      return fail(`the typed data type ${type} has a malformed field`);
    }
    if (f.name in (value as Record<string, unknown>)) {
      out[f.name] = signedView(types, f.type, (value as Record<string, unknown>)[f.name], fail, depth + 1);
    }
  }
  return out;
}

/**
 * Verifies a `/perp-routes` opening IOC buy signing step against what the user confirmed, throwing
 * `UnsafeSigningRequestError` on any tampering or mismatch, and returns sanitized `TypedData` ready
 * for `evm.signTypedData`.
 */
export function verifyPerpRoutedStep(step: PerpRouteActionStep, ctx: PerpRouteVerifyContext): TypedData {
  function fail(reason: string): never {
    throw new UnsafeSigningRequestError(reason);
  }

  if (!step || typeof step !== 'object') fail('missing perpetual route step');
  if (step.status !== 'needs_signature') fail(`expected a needs_signature step, got ${String(step.status)}`);
  const request = step.request;
  if (!request) fail('the step has no signing request');
  if (request.method !== 'eth_signTypedData_v4') fail(`unsupported signing method ${String(request.method)}`);
  if (!Array.isArray(request.params) || request.params.length < 2) fail('malformed signing request params');
  if (typeof step.selectedVenue !== 'string' || !isPerpVenue(step.selectedVenue)) {
    fail(`unexpected perpetual venue ${String(step.selectedVenue)}`);
  }
  if (typeof step.id !== 'string' || !step.id.trim()) fail('the step is missing an id');
  if (typeof step.clientOrderId !== 'string' || step.clientOrderId !== ctx.clientOrderId) {
    fail('the step clientOrderId does not match your request');
  }

  const [address, raw] = request.params;
  if (!sameAddress(address, ctx.wallet)) fail('the request is for a different wallet');

  let parsed: TypedData;
  try {
    parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as TypedData;
  } catch {
    fail('the typed data is not valid JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.domain ||
    typeof parsed.domain !== 'object' ||
    !parsed.types ||
    typeof parsed.types !== 'object' ||
    typeof parsed.primaryType !== 'string' ||
    !parsed.primaryType ||
    !parsed.message ||
    typeof parsed.message !== 'object'
  ) {
    fail('malformed typed data');
  }
  if (!Array.isArray(parsed.types[parsed.primaryType])) {
    fail('the typed data does not declare its primary type');
  }

  const message = signedView(parsed.types, parsed.primaryType, parsed.message, fail) as Record<string, unknown>;

  if (parsed.domain.name !== 'Kairos' || parsed.domain.version !== '1') {
    fail('unexpected domain for routed perpetual order');
  }

  const domainChainId = Number(parsed.domain.chainId);
  if (!Number.isInteger(domainChainId)) fail(`unexpected chain ${String(parsed.domain.chainId)}`);

  if (step.selectedVenue === 'polymarket_perps') {
    if (parsed.primaryType !== 'PlacePolymarketPerpOrder') {
      fail(`expected PlacePolymarketPerpOrder, got ${parsed.primaryType}`);
    }
    if (domainChainId !== POLYGON_CHAIN_ID) {
      fail('Polymarket Perps routed order must sign on Polygon');
    }
    if (step.chainId !== undefined && step.chainId !== null && Number(step.chainId) !== POLYGON_CHAIN_ID) {
      fail('the step chainId does not match Polygon');
    }
  } else {
    if (parsed.primaryType !== 'PlacePerpOrder') {
      fail(`expected PlacePerpOrder, got ${parsed.primaryType}`);
    }
    if (!HYPERLIQUID_CHAIN_IDS.has(domainChainId)) {
      fail(`Hyperliquid routed order must sign on Arbitrum, got chain ${domainChainId}`);
    }
    if (step.chainId !== undefined && step.chainId !== null && Number(step.chainId) !== domainChainId) {
      fail('the step and typed data name different chains');
    }
  }

  if (!sameAddress(message.wallet, ctx.wallet)) fail('the order is for a different wallet');
  if (
    Number(message.termsVersion) !== 1 ||
    message.partner !== ctx.partnerId ||
    message.orderType !== 'limit' ||
    String(message.leverage) !== '0' ||
    message.marginMode !== ''
  )
    fail('unexpected routed order terms');
  if (!sameAddress(message.account, ctx.wallet)) {
    fail('the order account does not match your wallet');
  }
  if (message.venue !== step.selectedVenue) fail('the order venue does not match the selected route venue');
  if (typeof message.side !== 'string' || message.side.toLowerCase() !== 'buy') {
    fail('routed perpetual order must be a buy');
  }
  if (typeof message.timeInForce !== 'string' || message.timeInForce.toLowerCase() !== 'ioc') {
    fail('routed perpetual order must use IOC time in force');
  }
  if (message.reduceOnly !== false) fail('routed perpetual order must not be reduceOnly');
  if (message.postOnly !== false) fail('routed perpetual order must not be postOnly');

  const instrument = message.instrument;
  if (typeof instrument !== 'string' || !instrument.trim()) {
    fail('the order is missing an instrument');
  }
  const allowed = ctx.allowedInstruments?.[step.selectedVenue];
  if (!allowed?.length) fail('no verified instruments for the selected venue');
  if (allowed) {
    const signedInstrument = instrument.trim().toLowerCase();
    if (!allowed.some((entry) => entry.trim().toLowerCase() === signedInstrument)) {
      fail(`the order instrument ${instrument} is not allowed for ${ctx.asset} on ${step.selectedVenue}`);
    }
  }

  const expectedQty = parseSignedDecimal(ctx.baseQuantity);
  if (expectedQty === undefined || expectedQty <= 0) fail('invalid confirmed baseQuantity');
  const signedQty = parseSignedDecimal(message.quantity);
  if (signedQty === undefined || signedQty <= 0) fail('the order has an invalid quantity');
  if (Math.abs(signedQty - expectedQty) > 1e-9 || signedQty > expectedQty * (1 + 1e-9)) {
    fail('the order quantity does not match your request');
  }

  const maxPrice = parseSignedDecimal(ctx.maxPricePerBase);
  if (maxPrice === undefined || maxPrice <= 0) fail('invalid confirmed maxPricePerBase');
  const signedPrice = parseSignedDecimal(message.price);
  if (signedPrice === undefined || signedPrice <= 0) fail('the order has an invalid price');
  if (signedPrice > maxPrice * (1 + 1e-9)) {
    fail('the order price exceeds your maxPricePerBase');
  }

  const rawClientOrderId = message.clientOrderId;
  if (typeof rawClientOrderId !== 'string' || !normId(rawClientOrderId)) {
    fail('the order is missing a clientOrderId');
  }
  const signedClientOrderId = normId(rawClientOrderId);
  const expectedStepId = normId(step.id);
  const expectedCallerId = normId(ctx.clientOrderId);
  if (signedClientOrderId !== expectedStepId && signedClientOrderId !== expectedCallerId) {
    fail('the order clientOrderId does not match this route');
  }
  {
    if (typeof message.action !== 'string' || message.action.trim().toLowerCase() !== step.id.trim().toLowerCase()) {
      fail('the order action id does not match this step');
    }
  }

  {
    const expires =
      typeof message.expiresAt === 'number' || (typeof message.expiresAt === 'string' && message.expiresAt.trim() !== '')
        ? Number(message.expiresAt)
        : NaN;
    const maxExpires = Math.floor((ctx.now ?? Date.now()) / 1000) + 3600;
    if (!Number.isFinite(expires) || expires <= Math.floor((ctx.now ?? Date.now()) / 1000) || expires > maxExpires) {
      fail('the order authorization is expired or lasts too long');
    }
  }

  const types: Record<string, { name: string; type: string }[]> = {};
  for (const [k, v] of Object.entries(parsed.types)) {
    if (k === 'EIP712Domain') continue;
    types[k] = v;
  }

  return {
    domain: { ...parsed.domain, chainId: domainChainId },
    types,
    primaryType: parsed.primaryType,
    message,
  };
}
