import { getAddress, isAddress, type Hex } from 'viem';
import { formatUnits, parseUnits } from '../format';
import { HttpError } from '../http';
import { BSC_USDT_ADDRESS, PUSD_ADDRESS, UnsafeSigningRequestError } from './verify';

/**
 * Kairos trading fees (`/v3/fees`): the Kairos and partner fee on each fill accrue as a debt per
 * venue, paid in one settlement the wallet signs (Polymarket deposit wallet) or sends (Predict.fun,
 * or a Polymarket wallet that holds its own pUSD). Everything Kairos asks the wallet to sign or send
 * for a settlement is checked here first.
 */

export type FeeVenue = 'polymarket' | 'predictfun';
export const FEE_VENUES: FeeVenue[] = ['polymarket', 'predictfun'];
export const isFeeVenue = (v: unknown): v is FeeVenue => v === 'polymarket' || v === 'predictfun';

export interface FeeRail {
  chainId: number;
  /** The collateral fees are paid in. */
  token: string;
  decimals: number;
  currency: string;
  /** The wallet's network id for the chain. */
  networkId: string;
  network: string;
  /** What gas is paid in, for a settlement the wallet sends itself. */
  gasSymbol: string;
}

export const FEE_RAILS: Record<FeeVenue, FeeRail> = {
  polymarket: {
    chainId: 137,
    token: PUSD_ADDRESS,
    decimals: 6,
    currency: 'pUSD',
    networkId: 'polygon',
    network: 'Polygon',
    gasSymbol: 'POL',
  },
  predictfun: {
    chainId: 56,
    token: BSC_USDT_ADDRESS,
    decimals: 18,
    currency: 'USDT',
    networkId: 'bsc',
    network: 'BNB Chain',
    gasSymbol: 'BNB',
  },
};

/** With settlement blocking off, buys are refused only once a wallet owes this much on a venue. */
export const MAX_FEE_DEBT_USD = 10_000;

export const assetKeyOf = (venue: FeeVenue) => `evm:${FEE_RAILS[venue].chainId}:${FEE_RAILS[venue].token.toLowerCase()}`;

/** The venue whose collateral an `evm:<chainId>:<token>` asset key names. */
export function venueOfAsset(assetKey: unknown): FeeVenue | undefined {
  if (typeof assetKey !== 'string') return undefined;
  return FEE_VENUES.find((v) => assetKeyOf(v) === assetKey.toLowerCase());
}

export type FeeSettlementStatus = 'awaiting_signature' | 'submitted' | 'confirmed' | 'failed' | 'expired';
export const FINAL_SETTLEMENT = new Set<FeeSettlementStatus>(['confirmed', 'failed', 'expired']);

export interface FeeWalletRequest {
  kind: 'signature' | 'transaction';
  /** EIP-155 hex. */
  chainId: string;
  request: { method: string; params: unknown[] };
}

export interface FeeSettlement {
  id: string;
  venue: FeeVenue;
  status: FeeSettlementStatus;
  holdingWallet: string;
  assetKey: string;
  /** Decimal. */
  chainId: string;
  token: string;
  treasury: string;
  decimals: number;
  amountRaw: string;
  transactionHash: string | null;
  expiresAt: string | null;
  failure: string | null;
  walletRequest: FeeWalletRequest | null;
}

export interface VenueFees {
  venue: FeeVenue;
  holdingWallet: string;
  assetKey: string;
  decimals: number;
  /** Negative is a credit against later fees. */
  owedRaw: string;
  thresholdRaw: string;
  /** False: buys continue past the threshold and stop only at {@link MAX_FEE_DEBT_USD}. */
  settlementBlocking: boolean;
  settlement: FeeSettlement | null;
  /** The wallet's own payment after a trade, while it is being sent or when it had to stop. */
  auto?: FeeAuto;
}

/**
 * Where the payment the wallet makes by itself after a trade stands, until Kairos has it (then the
 * open `settlement` says). `waiting`: it couldn't go through on its own, and `message` says why.
 */
export interface FeeAuto {
  phase: 'paying' | 'waiting';
  message?: string;
}

export interface FeeSummary {
  venues: VenueFees[];
}

/** `estimatedFee` on an order or combo waiting for its signature: amounts in whole collateral units. */
export interface EstimatedFee {
  assetKey: string;
  decimals: number;
  kairosFee: string;
  partnerFee: string;
  totalFee: string;
  maxFeeBps?: number;
  partnerMaxFeeBps?: number;
}

const DECIMAL = /^\d{1,15}(\.\d{1,18})?$/;

/** Reads `estimatedFee`, or nothing when it's absent or malformed (Kairos isn't billing that order). */
export function parseEstimatedFee(raw: unknown): EstimatedFee | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const f = raw as Record<string, unknown>;
  const amounts = [f.kairosFee, f.partnerFee, f.totalFee];
  if (!amounts.every((a) => typeof a === 'string' && DECIMAL.test(a))) return undefined;
  // Amounts are in the venue's collateral: its decimals, and no finer than them.
  const venue = venueOfAsset(f.assetKey);
  if (!venue || f.decimals !== FEE_RAILS[venue].decimals) return undefined;
  if (amounts.some((a) => ((a as string).split('.')[1] ?? '').length > FEE_RAILS[venue].decimals)) return undefined;
  const bps = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000 ? (v as number) : undefined);
  return {
    assetKey: f.assetKey as string,
    decimals: f.decimals as number,
    kairosFee: f.kairosFee as string,
    partnerFee: f.partnerFee as string,
    totalFee: f.totalFee as string,
    maxFeeBps: bps(f.maxFeeBps),
    partnerMaxFeeBps: bps(f.partnerMaxFeeBps),
  };
}

/**
 * A step's fee: nothing when Kairos sent none (the order isn't billed), refused when it sent one the
 * wallet can't read, since showing "no fee" for a billed order would mislead.
 */
export function stepFee(step: { estimatedFee?: unknown }): EstimatedFee | undefined {
  if (step.estimatedFee === undefined || step.estimatedFee === null) return undefined;
  const fee = parseEstimatedFee(step.estimatedFee);
  if (!fee) throw new UnsafeSigningRequestError('Kairos sent a fee estimate the wallet cannot read');
  return fee;
}

/** Kairos's fee plus the partner's is at most 10% of what fills: refuse to sign an estimate above that. */
export const MAX_PLATFORM_FEE_BPS = 1000;

export function checkFeeCeiling(fee: EstimatedFee | undefined, notional: number): void {
  if (!fee) return;
  // Allow for the signed amounts' rounding (a tenth of a percent) and the fee's own $0.000001.
  if (Number(fee.totalFee) > ((notional * MAX_PLATFORM_FEE_BPS) / 10_000) * 1.001 + 1e-6) {
    throw new UnsafeSigningRequestError('the quoted fee is above the 10% platform maximum');
  }
  if (Math.abs(Number(fee.kairosFee) + Number(fee.partnerFee) - Number(fee.totalFee)) > 1e-6) {
    throw new UnsafeSigningRequestError('the quoted fee parts do not add up');
  }
}

/** Fees added exactly, in the collateral's own units, so sums never show float noise. */
export function addFees(fees: EstimatedFee[]): EstimatedFee | undefined {
  if (!fees.length) return undefined;
  const decimals = Math.max(...fees.map((f) => f.decimals));
  const sum = (k: 'kairosFee' | 'partnerFee' | 'totalFee') =>
    formatUnits(
      fees.reduce((s, f) => s + parseUnits(f[k], decimals), 0n),
      decimals,
    );
  const bps = fees.map((f) => f.maxFeeBps).filter((b): b is number => b !== undefined);
  return {
    ...fees[0],
    decimals,
    kairosFee: sum('kairosFee'),
    partnerFee: sum('partnerFee'),
    totalFee: sum('totalFee'),
    maxFeeBps: bps.length === fees.length ? Math.max(...bps) : undefined,
  };
}

export function sameEstimatedFee(a: EstimatedFee | undefined, b: EstimatedFee | undefined): boolean {
  if (!a || !b) return a === b;
  const n = (v: string) => Number(v);
  return (
    a.assetKey.toLowerCase() === b.assetKey.toLowerCase() &&
    n(a.kairosFee) === n(b.kairosFee) &&
    n(a.partnerFee) === n(b.partnerFee) &&
    n(a.totalFee) === n(b.totalFee) &&
    a.maxFeeBps === b.maxFeeBps &&
    a.partnerMaxFeeBps === b.partnerMaxFeeBps
  );
}

// ------------------------------------------------------------------ refusals Kairos sends

/** A buy refused with `FEE_SETTLEMENT_REQUIRED`: what's owed, and the limit that refused it. */
export interface FeeBlock {
  venue?: FeeVenue;
  assetKey?: string;
  owedRaw?: string;
  thresholdRaw?: string;
}

const codeOf = (body: unknown): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { code?: unknown; errorCode?: unknown };
  return typeof b.code === 'string' ? b.code : typeof b.errorCode === 'string' ? b.errorCode : undefined;
};

const raw = (v: unknown) => (typeof v === 'string' && /^-?\d+$/.test(v) ? v : undefined);

/**
 * The fee block behind a refusal: a `409 FEE_SETTLEMENT_REQUIRED` (wallet API or SDK), or an action
 * that ended with that code (a buy that was waiting on setup carries no amounts).
 */
export function feeBlockOf(e: unknown): FeeBlock | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const err = e as { fee?: FeeBlock; code?: unknown; body?: unknown; step?: { errorCode?: unknown }; status?: number };
  if (err.code === 'FEE_SETTLEMENT_REQUIRED' && err.fee) return err.fee;
  const body = err.body && typeof err.body === 'object' ? (err.body as Record<string, unknown>) : undefined;
  if ((e instanceof HttpError || typeof err.status === 'number') && codeOf(body) === 'FEE_SETTLEMENT_REQUIRED') {
    return {
      venue: venueOfAsset(body?.assetKey),
      assetKey: body?.assetKey as string,
      owedRaw: raw(body?.owedRaw),
      thresholdRaw: raw(body?.thresholdRaw),
    };
  }
  if (err.step?.errorCode === 'FEE_SETTLEMENT_REQUIRED') return {};
  return undefined;
}

/** The signature arrived on fee terms Kairos can no longer honour: nothing was placed. */
export function isFeeQuoteStale(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const err = e as { step?: { errorCode?: unknown }; body?: unknown; code?: unknown };
  return err.step?.errorCode === 'FEE_QUOTE_STALE' || codeOf(err.body) === 'FEE_QUOTE_STALE' || err.code === 'FEE_QUOTE_STALE';
}

/** A trade plan refused before dispatch because its fee terms went out of date. */
export function planFeeQuoteStale(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === 'PREFLIGHT_REFUSED' && /FEE_QUOTE_STALE/.test(error.message ?? '');
}

/** `this wallet has no unpaid fees`: nothing to settle. */
export function nothingOwed(e: unknown): boolean {
  const err = e as { status?: number; message?: string };
  return err?.status === 409 && /no unpaid fees/i.test(err.message ?? '');
}

// ------------------------------------------------------------------ amounts

/** Whole collateral units as a dollar string (fee collateral is pUSD or USDT, both $1). */
export function feeUsd(amountRaw: string | bigint, decimals: number): string {
  const v = Number(formatUnits(BigInt(amountRaw), decimals));
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return `${v < 0 ? '−' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** Where a venue's debt stands against the limit that would stop the next buy. */
export function feeStanding(row: VenueFees) {
  const owed = BigInt(row.owedRaw);
  const threshold = BigInt(row.thresholdRaw);
  const ceiling = BigInt(MAX_FEE_DEBT_USD) * 10n ** BigInt(row.decimals);
  // Blocking off: the threshold is advisory and buys stop at the $10,000 backstop.
  const limit = row.settlementBlocking ? threshold : ceiling > threshold ? ceiling : threshold;
  const ratio = owed <= 0n || limit <= 0n ? 0 : Math.min(1, Number((owed * 10_000n) / limit) / 10_000);
  return {
    owed,
    threshold,
    limit,
    credit: owed < 0n,
    blocked: owed > 0n && owed >= limit,
    overThreshold: owed > 0n && owed >= threshold,
    ratio,
  };
}

// ------------------------------------------------------------------ the payment

/** ERC-20 `transfer(to, amount)` calldata. */
export function transferData(to: string, amountRaw: string | bigint): Hex {
  const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  return `0xa9059cbb${word(to)}${word(BigInt(amountRaw).toString(16))}`;
}

export interface BatchTypedData {
  domain: { name: 'DepositWallet'; version: '1'; chainId: number; verifyingContract: Hex };
  types: {
    Batch: { name: string; type: string }[];
    Call: { name: string; type: string }[];
  };
  primaryType: 'Batch';
  message: { wallet: Hex; nonce: bigint; deadline: bigint; calls: { target: Hex; value: bigint; data: Hex }[] };
}

/** The deposit wallet's batch types; what's signed uses these, never the server's copy. */
const BATCH_TYPES: BatchTypedData['types'] = {
  Batch: [
    { name: 'wallet', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'calls', type: 'Call[]' },
  ],
  Call: [
    { name: 'target', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
  ],
};

/** A settlement batch is signed for 30 minutes; the rest allows for a device clock running slow. */
const BATCH_MAX_SECONDS = 40 * 60;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

interface PaymentBase {
  venue: FeeVenue;
  chainId: number;
  holdingWallet: string;
  treasury: string;
  amountRaw: string;
}

/** Exactly what a settlement asks the wallet to do, once checked. */
export type FeePayment =
  | (PaymentBase & { kind: 'signature'; typedData: BatchTypedData; deadline: number })
  | (PaymentBase & { kind: 'transaction'; tx: { from: Hex; to: Hex; data: Hex; value: 0n } });

export interface FeeCheckContext {
  /** The account's own address: it signs, or sends the transfer. */
  wallet: string;
  venue: FeeVenue;
  /** Polymarket's deposit wallet, which pays a `kind: signature` settlement. */
  tradingWallet?: string;
  now?: number;
}

const ZERO = '0x0000000000000000000000000000000000000000';
const isAddr = (a: unknown): a is string => typeof a === 'string' && isAddress(a, { strict: false });
const same = (a: unknown, b: unknown) => isAddr(a) && isAddr(b) && getAddress(a) === getAddress(b);
const uint = (v: unknown): bigint | undefined => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v !== 'string' || !/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(v)) return undefined;
  return BigInt(v);
};
/** A declared type's fields, exactly, as `[name, type]` pairs. */
const fields = (list: unknown) =>
  Array.isArray(list) ? JSON.stringify(list.map((f: { name?: unknown; type?: unknown }) => [f?.name, f?.type])) : '';
const DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

/**
 * Checks a settlement awaiting the wallet and returns exactly what to sign or send. Refuses anything
 * but one transfer of `amountRaw` of the venue's collateral, on the venue's chain, from the holding
 * wallet to the settlement's `treasury`.
 */
export function verifySettlement(input: unknown, ctx: FeeCheckContext): FeePayment {
  const fail = (reason: string): never => {
    throw new UnsafeSigningRequestError(`fee payment: ${reason}`);
  };
  if (!input || typeof input !== 'object') return fail('no settlement');
  const s = input as FeeSettlement;
  const rail = FEE_RAILS[ctx.venue];
  if (s.venue !== ctx.venue) fail(`it is for ${String(s.venue)}, not ${ctx.venue}`);
  if (s.status !== 'awaiting_signature' || !s.walletRequest) fail('it is not waiting for this wallet');
  if (!same(s.token, rail.token) || String(s.chainId) !== String(rail.chainId)) fail(`it pays in another asset or chain`);
  if (typeof s.assetKey !== 'string' || s.assetKey.toLowerCase() !== assetKeyOf(ctx.venue)) fail('it names another asset');
  if (s.decimals !== rail.decimals) fail('it names the wrong number of decimals');
  if (typeof s.amountRaw !== 'string' || !/^[1-9]\d{0,77}$/.test(s.amountRaw)) fail('its amount is not a positive whole number');
  if (!isAddr(s.treasury) || same(s.treasury, ZERO) || same(s.treasury, rail.token)) fail('it has no valid payee');
  if (!isAddr(s.holdingWallet)) fail('it has no paying wallet');
  const req = s.walletRequest!;
  if (uint(req.chainId) !== BigInt(rail.chainId)) fail('it asks for another chain');
  const request = req.request;
  if (!request || typeof request !== 'object' || !Array.isArray(request.params)) fail('it has no request');
  const transfer = transferData(s.treasury, s.amountRaw);
  const base: PaymentBase = {
    venue: ctx.venue,
    chainId: rail.chainId,
    holdingWallet: getAddress(s.holdingWallet),
    treasury: getAddress(s.treasury),
    amountRaw: s.amountRaw,
  };

  if (req.kind === 'signature') {
    // Only a Polymarket deposit wallet pays by signature: its owner signs a batch the relayer runs.
    if (ctx.venue !== 'polymarket') fail('this venue is paid by transaction');
    if (!ctx.tradingWallet || !same(s.holdingWallet, ctx.tradingWallet)) fail('it is not paid from your trading wallet');
    if (same(s.holdingWallet, ctx.wallet)) fail('a signature cannot pay from this wallet itself');
    if (request.method !== 'eth_signTypedData_v4' || request.params.length !== 2) fail('it is not a typed-data signature');
    if (!same(request.params[0], ctx.wallet)) fail('it is for another signer');
    let doc: Record<string, unknown>;
    try {
      doc = (typeof request.params[1] === 'string' ? JSON.parse(request.params[1]) : request.params[1]) as Record<
        string,
        unknown
      >;
    } catch {
      return fail('the typed data is not valid JSON');
    }
    if (!doc || typeof doc !== 'object') fail('the typed data is missing');
    const types = (doc.types ?? {}) as Record<string, unknown>;
    const domain = (doc.domain ?? {}) as Record<string, unknown>;
    const message = (doc.message ?? {}) as Record<string, unknown>;
    if (doc.primaryType !== 'Batch') fail('it is not a deposit-wallet batch');
    if (Object.keys(types).some((t) => !['EIP712Domain', 'Batch', 'Call'].includes(t))) fail('it declares other types');
    if (fields(types.Batch) !== fields(BATCH_TYPES.Batch)) fail('the batch type is not the expected one');
    if (fields(types.Call) !== fields(BATCH_TYPES.Call)) fail('the call type is not the expected one');
    if (types.EIP712Domain !== undefined && fields(types.EIP712Domain) !== fields(DOMAIN_TYPE)) {
      fail('the domain type is not the expected one');
    }
    if (
      domain.name !== 'DepositWallet' ||
      domain.version !== '1' ||
      uint(domain.chainId) !== BigInt(rail.chainId) ||
      !same(domain.verifyingContract, s.holdingWallet) ||
      'salt' in domain
    )
      fail('it is not for your trading wallet on Polygon');
    if (!same(message.wallet, s.holdingWallet)) fail('the batch names another wallet');
    const nonce = uint(message.nonce);
    const deadline = uint(message.deadline);
    if (nonce === undefined || deadline === undefined) fail('the batch has no nonce or deadline');
    // Kairos signs batches for 30 minutes and refuses answers in the last 30 s; a longer-lived signature
    // would stay spendable after Kairos gives up on it.
    const now = Math.floor((ctx.now ?? Date.now()) / 1000);
    const expires = typeof s.expiresAt === 'string' && RFC3339.test(s.expiresAt) ? Date.parse(s.expiresAt) / 1000 : NaN;
    if (!Number.isFinite(expires)) fail('it has no valid deadline');
    if (Math.abs(expires - Number(deadline)) > 120) fail('the batch deadline is not the settlement’s');
    if (Number(deadline) < now + 45) fail('the batch expires too soon to be paid; try again in a minute');
    // Loose enough for a device clock some minutes off, tight enough that no signature outlives its settlement.
    if (Number(deadline) > now + BATCH_MAX_SECONDS) fail('the batch stays valid for longer than a settlement does');
    const calls = message.calls;
    if (!Array.isArray(calls) || calls.length !== 1) fail('the batch must make exactly one call');
    const call = (calls as Record<string, unknown>[])[0];
    if (!same(call?.target, rail.token)) fail(`the call is not to ${rail.currency}`);
    if (uint(call.value) !== 0n) fail('the call sends native funds');
    if (typeof call.data !== 'string' || call.data.toLowerCase() !== transfer) {
      fail('the call is not a transfer of the settlement amount to its treasury');
    }
    return {
      ...base,
      kind: 'signature',
      deadline: Number(deadline),
      typedData: {
        domain: { name: 'DepositWallet', version: '1', chainId: rail.chainId, verifyingContract: getAddress(s.holdingWallet) },
        types: BATCH_TYPES,
        primaryType: 'Batch',
        message: {
          wallet: getAddress(s.holdingWallet),
          nonce: nonce!,
          deadline: deadline!,
          calls: [{ target: getAddress(rail.token), value: 0n, data: transfer }],
        },
      },
    };
  }

  if (req.kind === 'transaction') {
    // The wallet pays from its own address: Predict.fun, or a Polymarket wallet that holds its own pUSD.
    if (!same(s.holdingWallet, ctx.wallet)) fail('it is not paid from this wallet');
    if (request.method !== 'eth_sendTransaction' || request.params.length !== 1) fail('it is not a single transaction');
    const tx = request.params[0] as Record<string, unknown> | undefined;
    if (!tx || typeof tx !== 'object') fail('the transaction is missing');
    const extra = Object.keys(tx!).filter((k) => !['from', 'to', 'value', 'data', 'chainId'].includes(k));
    if (extra.length) fail(`the transaction sets ${extra.join(', ')}`);
    if (!same(tx!.from, ctx.wallet)) fail('the transaction is from another address');
    if (!same(tx!.to, rail.token)) fail(`the transaction is not to ${rail.currency}`);
    if (tx!.value !== undefined && uint(tx!.value) !== 0n) fail('the transaction sends native funds');
    if (tx!.chainId !== undefined && uint(tx!.chainId) !== BigInt(rail.chainId)) fail('the transaction is for another chain');
    if (typeof tx!.data !== 'string' || tx!.data.toLowerCase() !== transfer) {
      fail('the transaction is not a transfer of the settlement amount to its treasury');
    }
    return {
      ...base,
      kind: 'transaction',
      tx: { from: getAddress(ctx.wallet), to: getAddress(rail.token), data: transfer, value: 0n },
    };
  }
  return fail(`unknown request kind ${String((req as { kind?: unknown }).kind)}`);
}
