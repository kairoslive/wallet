import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { FeeSettlementRequiredError } from '@kairos.trade/sdk';
import { HttpError } from '../../src/core/http';
import { MemoryStore } from '../../src/core/storage';
import { WalletService, type FeeAutoTiming } from '../../src/core/wallet/service';
import {
  addFees,
  checkFeeCeiling,
  feeBlockOf,
  feeStanding,
  isFeeQuoteStale,
  parseEstimatedFee,
  planFeeQuoteStale,
  sameEstimatedFee,
  stepFee,
  transferData,
  venueOfAsset,
  verifySettlement,
  type FeeSettlement,
  type VenueFees,
} from '../../src/core/predictions/fees';
import {
  IDLE,
  autoPayBlocker,
  busy,
  canRetry,
  settleProgress,
  settleStep,
  type FeeReview,
  type SettleState,
} from '../../src/core/predictions/feeFlow';
import { classifyLegError, PredictionOrderError } from '../../src/core/predictions/execution';
import { verifyComboResult, type ComboResult } from '../../src/core/predictions/combos';

/**
 * Kairos trading fees: what the wallet will and won't sign to pay them, the payment's progress, and
 * how buys refused for unpaid fees (or quoted on stale fee terms) are read.
 */

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const TREASURY = '0x3333333333333333333333333333333333333333';
const ATTACKER = '0x1234567890123456789012345678901234567890';
const PUSD = '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb';
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const ID = '4e1d2c3b-5a6f-4b7c-8d9e-0f1a2b3c4d5e';
const ID2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

const inHalfHour = () => String(Math.floor(Date.now() / 1000) + 1800);

/** The deposit-wallet batch exactly as Kairos builds it (`batch_eip712_json`). */
function batchDoc(o: { wallet?: string; calls?: unknown[]; chainId?: string; deadline?: string; extraType?: boolean } = {}) {
  const wallet = o.wallet ?? TRADING;
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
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
      ...(o.extraType ? { Permit: [{ name: 'spender', type: 'address' }] } : {}),
    },
    domain: { name: 'DepositWallet', version: '1', chainId: o.chainId ?? '137', verifyingContract: wallet },
    primaryType: 'Batch',
    message: {
      wallet,
      nonce: '7',
      deadline: o.deadline ?? inHalfHour(),
      calls: o.calls ?? [{ target: PUSD, value: '0', data: transferData(TREASURY, 12_500_000n) }],
    },
  };
}

/** Recovers who signed the batch document Kairos holds, hashed with the types it declares (chainId included). */
function recoverBatch(doc: ReturnType<typeof batchDoc>, signature: Hex) {
  return recoverTypedDataAddress({ ...doc, signature } as never);
}

function polySettlement(o: Partial<FeeSettlement> = {}, doc: unknown = batchDoc(), signer = USER): FeeSettlement {
  return {
    id: ID,
    venue: 'polymarket',
    status: 'awaiting_signature',
    holdingWallet: TRADING,
    assetKey: `evm:137:${PUSD}`,
    chainId: '137',
    token: PUSD,
    treasury: TREASURY,
    decimals: 6,
    amountRaw: '12500000',
    transactionHash: null,
    expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
    failure: null,
    walletRequest: {
      kind: 'signature',
      chainId: '0x89',
      request: { method: 'eth_signTypedData_v4', params: [signer, JSON.stringify(doc)] },
    },
    ...o,
  };
}

/** A batch and settlement that expire together, `seconds` from now. */
function expiringIn(seconds: number) {
  const deadline = Math.floor(Date.now() / 1000) + seconds;
  return polySettlement({ expiresAt: new Date(deadline * 1000).toISOString() }, batchDoc({ deadline: String(deadline) }));
}

const AMOUNT_18 = '5000000000000000000';
function transferTx(o: Record<string, unknown> = {}) {
  return { from: USER, to: USDT, value: '0x0', data: transferData(TREASURY, BigInt(AMOUNT_18)), chainId: '0x38', ...o };
}

function pfSettlement(o: Partial<FeeSettlement> = {}, tx: Record<string, unknown> = transferTx()): FeeSettlement {
  return {
    id: ID,
    venue: 'predictfun',
    status: 'awaiting_signature',
    holdingWallet: USER,
    assetKey: `evm:56:${USDT}`,
    chainId: '56',
    token: USDT,
    treasury: TREASURY,
    decimals: 18,
    amountRaw: AMOUNT_18,
    transactionHash: null,
    expiresAt: null,
    failure: null,
    walletRequest: { kind: 'transaction', chainId: '0x38', request: { method: 'eth_sendTransaction', params: [tx] } },
    ...o,
  };
}

const polyCtx = { wallet: USER, venue: 'polymarket' as const, tradingWallet: TRADING };
const pfCtx = { wallet: USER, venue: 'predictfun' as const };
const payCall = (data: string, target = PUSD, value = '0') => [{ target, value, data }];

describe('verifySettlement: a Polymarket deposit-wallet batch', () => {
  it('accepts one transfer of the amount to the treasury, and signs exactly what Kairos sent', async () => {
    const doc = batchDoc();
    const payment = verifySettlement(polySettlement({}, doc), polyCtx);
    expect(payment).toMatchObject({ kind: 'signature', amountRaw: '12500000', treasury: TREASURY, chainId: 137 });
    if (payment.kind !== 'signature') throw new Error('expected a signature');
    // What the wallet signs hashes the same as the document Kairos verifies.
    const signature = await privateKeyToAccount(USER_KEY).signTypedData(payment.typedData);
    expect(await recoverBatch(doc, signature)).toBe(USER);
  });

  it.each<[string, () => FeeSettlement, string]>([
    [
      'pays someone other than the treasury',
      () => polySettlement({}, batchDoc({ calls: payCall(transferData(ATTACKER, 12_500_000n)) })),
      'not a transfer of the settlement amount to its treasury',
    ],
    [
      'pays more than the settlement',
      () => polySettlement({}, batchDoc({ calls: payCall(transferData(TREASURY, 99_000_000n)) })),
      'not a transfer of the settlement amount',
    ],
    [
      'moves another token',
      () => polySettlement({}, batchDoc({ calls: payCall(transferData(TREASURY, 12_500_000n), USDT) })),
      'the call is not to pUSD',
    ],
    [
      'approves instead of transferring',
      () => polySettlement({}, batchDoc({ calls: payCall(`0x095ea7b3${transferData(TREASURY, 12_500_000n).slice(10)}`) })),
      'not a transfer',
    ],
    [
      'makes a second call',
      () =>
        polySettlement(
          {},
          batchDoc({
            calls: [...payCall(transferData(TREASURY, 12_500_000n)), ...payCall(transferData(ATTACKER, 1n))],
          }),
        ),
      'exactly one call',
    ],
    [
      'sends native funds',
      () => polySettlement({}, batchDoc({ calls: payCall(transferData(TREASURY, 12_500_000n), PUSD, '1') })),
      'native funds',
    ],
    ['is for another deposit wallet', () => polySettlement({}, batchDoc({ wallet: ATTACKER })), 'your trading wallet'],
    ['is on another chain', () => polySettlement({}, batchDoc({ chainId: '1' })), 'on Polygon'],
    [
      'asks to switch to another chain',
      () => polySettlement({ walletRequest: { ...polySettlement().walletRequest!, chainId: '0x1' } }),
      'another chain',
    ],
    ['is signed by another address', () => polySettlement({}, batchDoc(), ATTACKER), 'another signer'],
    ['already expired', () => expiringIn(-60), 'expires too soon'],
    ['expires before Kairos would still take the answer', () => expiringIn(10), 'expires too soon'],
    ['stays valid far longer than a settlement', () => expiringIn(2 * 3600), 'longer than a settlement'],
    ['stays valid forever', () => polySettlement({}, batchDoc({ deadline: (2n ** 255n).toString() })), 'not the settlement’s'],
    [
      'has a deadline other than the settlement’s',
      () => polySettlement({ expiresAt: new Date(Date.now() + 600_000).toISOString() }),
      'not the settlement’s',
    ],
    ['has no expiry', () => polySettlement({ expiresAt: null }), 'no valid deadline'],
    [
      'has an expiry with no time zone',
      () => polySettlement({ expiresAt: new Date(Date.now() + 1_800_000).toISOString().replace(/\.\d+Z$/, '') }),
      'no valid deadline',
    ],
    ['declares extra types', () => polySettlement({}, batchDoc({ extraType: true })), 'other types'],
    [
      'hides fields inside a field name',
      () => {
        const doc = batchDoc();
        (doc.types.Batch as { name: string; type: string }[]).splice(0, 2, { name: 'wallet:address nonce', type: 'uint256' });
        return polySettlement({}, doc);
      },
      'batch type is not the expected one',
    ],
    ['names another token', () => polySettlement({ token: USDT }), 'another asset'],
    ['names another asset key', () => polySettlement({ assetKey: `evm:137:${USDT}` }), 'another asset'],
    ['names other decimals', () => polySettlement({ decimals: 18 }), 'decimals'],
    ['has no payee', () => polySettlement({ treasury: '0x0000000000000000000000000000000000000000' }), 'no valid payee'],
    ['is for another venue', () => polySettlement({ venue: 'predictfun' }), 'is for predictfun'],
    ['is not waiting for a signature', () => polySettlement({ status: 'submitted' }), 'not waiting'],
    [
      'claims a treasury the batch does not pay',
      () => polySettlement({ treasury: ATTACKER }),
      'not a transfer of the settlement amount to its treasury',
    ],
    [
      'names a holding wallet that is not the trading wallet',
      () => polySettlement({ holdingWallet: ATTACKER }, batchDoc({ wallet: ATTACKER })),
      'not paid from your trading wallet',
    ],
  ])('refuses a batch that %s', (_name, make, reason) => {
    expect(() => verifySettlement(make(), polyCtx)).toThrow(reason);
  });

  it('accepts a batch from a device whose clock runs minutes slow or fast', () => {
    const s = polySettlement();
    expect(() => verifySettlement(s, { ...polyCtx, now: Date.now() - 5 * 60_000 })).not.toThrow();
    expect(() => verifySettlement(s, { ...polyCtx, now: Date.now() + 5 * 60_000 })).not.toThrow();
  });

  it('refuses a signature for a venue paid by transaction', () => {
    const s = pfSettlement({ walletRequest: { ...polySettlement().walletRequest!, chainId: '0x38' } });
    expect(() => verifySettlement(s, pfCtx)).toThrow('paid by transaction');
  });
});

describe('verifySettlement: a transfer the wallet sends', () => {
  it('accepts exactly token.transfer(treasury, amount) from this wallet on BNB Chain', () => {
    expect(verifySettlement(pfSettlement(), pfCtx)).toEqual({
      kind: 'transaction',
      venue: 'predictfun',
      chainId: 56,
      holdingWallet: USER,
      treasury: TREASURY,
      amountRaw: AMOUNT_18,
      tx: {
        from: USER,
        to: '0x55d398326f99059fF775485246999027B3197955',
        data: transferData(TREASURY, BigInt(AMOUNT_18)),
        value: 0n,
      },
    });
  });

  it('accepts a Polymarket wallet that holds its own pUSD, on Polygon', () => {
    const s = polySettlement({
      holdingWallet: USER,
      walletRequest: {
        kind: 'transaction',
        chainId: '0x89',
        request: {
          method: 'eth_sendTransaction',
          params: [{ from: USER, to: PUSD, value: '0x0', data: transferData(TREASURY, 12_500_000n), chainId: '0x89' }],
        },
      },
    });
    expect(verifySettlement(s, polyCtx)).toMatchObject({ kind: 'transaction', chainId: 137, holdingWallet: USER });
  });

  it.each<[string, () => FeeSettlement, string]>([
    ['sends another token', () => pfSettlement({}, transferTx({ to: PUSD })), 'not to USDT'],
    ['pays another address', () => pfSettlement({}, transferTx({ data: transferData(ATTACKER, BigInt(AMOUNT_18)) })), 'treasury'],
    ['pays a different amount', () => pfSettlement({}, transferTx({ data: transferData(TREASURY, 1n) })), 'settlement amount'],
    ['sends BNB too', () => pfSettlement({}, transferTx({ value: '0x1' })), 'native funds'],
    ['is for another chain', () => pfSettlement({}, transferTx({ chainId: '0x1' })), 'another chain'],
    [
      'carries an EIP-7702 authorization',
      () => pfSettlement({}, transferTx({ authorizationList: [{ address: ATTACKER }] })),
      'sets authorizationList',
    ],
    ['sets its own gas', () => pfSettlement({}, transferTx({ gas: '0x1' })), 'sets gas'],
    ['is from another address', () => pfSettlement({}, transferTx({ from: ATTACKER })), 'another address'],
    ['is paid by another wallet', () => pfSettlement({ holdingWallet: ATTACKER }), 'not paid from this wallet'],
    [
      'is not a transaction',
      () => pfSettlement({ walletRequest: { ...pfSettlement().walletRequest!, request: { method: 'eth_sign', params: [{}] } } }),
      'single transaction',
    ],
    ['pays in another currency', () => pfSettlement({ token: PUSD, assetKey: `evm:56:${PUSD}` }), 'another asset'],
    ['asks for another chain', () => pfSettlement({ chainId: '1' }), 'another asset or chain'],
    ['has a zero amount', () => pfSettlement({ amountRaw: '0' }), 'positive whole number'],
  ])('refuses a transfer that %s', (_name, make, reason) => {
    expect(() => verifySettlement(make(), pfCtx)).toThrow(reason);
  });
});

describe('fee refusals and quotes', () => {
  const body = {
    error: 'unpaid trading fees must be settled before the next trade',
    code: 'FEE_SETTLEMENT_REQUIRED',
    assetKey: `evm:137:${PUSD}`,
    owedRaw: '10420000',
    thresholdRaw: '10000000',
  };

  it('reads FEE_SETTLEMENT_REQUIRED from the wallet API, the SDK and a failed action', () => {
    const expected = { venue: 'polymarket', assetKey: body.assetKey, owedRaw: '10420000', thresholdRaw: '10000000' };
    expect(feeBlockOf(new HttpError(409, body.error, body))).toEqual(expected);
    expect(feeBlockOf(new FeeSettlementRequiredError(409, body.error, body))).toEqual(expected);
    expect(feeBlockOf({ step: { errorCode: 'FEE_SETTLEMENT_REQUIRED' } })).toEqual({});
    const carried = new PredictionOrderError('owed', 'FEE_SETTLEMENT_REQUIRED', { venue: 'predictfun', owedRaw: '1' });
    expect(feeBlockOf(carried)).toEqual({ venue: 'predictfun', owedRaw: '1' });
    expect(feeBlockOf(new HttpError(409, 'conflict', { code: 'CLIENT_ORDER_ID_CONFLICT' }))).toBeUndefined();
    expect(venueOfAsset('evm:56:0x55D398326F99059FF775485246999027B3197955')).toBe('predictfun');
  });

  it('treats a fee-blocked or stale-quoted leg as nothing placed', () => {
    expect(classifyLegError(new HttpError(409, body.error, body))).toBe('nothing');
    expect(classifyLegError({ step: { errorCode: 'FEE_QUOTE_STALE' } }, true)).toBe('nothing');
    // Any other conflict after sending may have placed something.
    expect(classifyLegError(new HttpError(409, 'conflict'))).toBe('unknown');
  });

  it('reads stale fee quotes on actions and plans', () => {
    expect(isFeeQuoteStale({ step: { errorCode: 'FEE_QUOTE_STALE' } })).toBe(true);
    expect(isFeeQuoteStale(new HttpError(409, 'stale', { code: 'FEE_QUOTE_STALE' }))).toBe(true);
    expect(isFeeQuoteStale({ step: { errorCode: 'NO_MATCH' } })).toBe(false);
    expect(
      planFeeQuoteStale({
        code: 'PREFLIGHT_REFUSED',
        message: "trade was refused before dispatch: 409 FEE_QUOTE_STALE: this plan's Kairos fee terms are out of date",
      }),
    ).toBe(true);
    expect(planFeeQuoteStale({ code: 'PREFLIGHT_REFUSED', message: 'venue paused' })).toBe(false);
  });

  it('reads estimatedFee, and compares quotes by amount', () => {
    const raw = {
      assetKey: `evm:137:${PUSD}`,
      decimals: 6,
      kairosFee: '0.025',
      partnerFee: '0.0125',
      totalFee: '0.0375',
      maxFeeBps: 75,
      partnerMaxFeeBps: 25,
    };
    const fee = parseEstimatedFee(raw);
    expect(fee).toEqual(raw);
    expect(sameEstimatedFee(fee, parseEstimatedFee({ ...raw, totalFee: '0.03750' }))).toBe(true);
    expect(sameEstimatedFee(fee, parseEstimatedFee({ ...raw, partnerFee: '0.02', totalFee: '0.045' }))).toBe(false);
    expect(parseEstimatedFee({ ...raw, totalFee: '-1' })).toBeUndefined();
    // Amounts are in the collateral's own units: its decimals, and no finer.
    expect(parseEstimatedFee({ ...raw, decimals: 18 })).toBeUndefined();
    expect(parseEstimatedFee({ ...raw, kairosFee: '0.0000005' })).toBeUndefined();
    expect(parseEstimatedFee({ ...raw, assetKey: 'evm:1:0xdead' })).toBeUndefined();
    expect(parseEstimatedFee(null)).toBeUndefined();
    expect(sameEstimatedFee(undefined, undefined)).toBe(true);
    expect(sameEstimatedFee(fee, undefined)).toBe(false);
  });

  it('refuses a fee estimate it cannot read rather than showing none', () => {
    const raw = { assetKey: `evm:137:${PUSD}`, decimals: 6, kairosFee: '0.26', partnerFee: '0.13', totalFee: '0.39' };
    expect(stepFee({})).toBeUndefined();
    expect(stepFee({ estimatedFee: null })).toBeUndefined();
    expect(stepFee({ estimatedFee: raw })).toMatchObject({ totalFee: '0.39' });
    expect(() => stepFee({ estimatedFee: { ...raw, kairosFee: 0.26 } })).toThrow('cannot read');
    expect(() => stepFee({ estimatedFee: { ...raw, totalFee: `0.${'1'.repeat(19)}` } })).toThrow('cannot read');
  });

  it('refuses a quoted fee above the 10% ceiling, or whose parts don’t add up', () => {
    const fee = (kairosFee: string, partnerFee: string, totalFee: string) => ({
      assetKey: `evm:137:${PUSD}`,
      decimals: 6,
      kairosFee,
      partnerFee,
      totalFee,
    });
    expect(() => checkFeeCeiling(fee('0.5', '0.5', '1'), 10)).not.toThrow();
    expect(() => checkFeeCeiling(fee('0.6', '0.5', '1.1'), 10)).toThrow('10% platform maximum');
    expect(() => checkFeeCeiling(fee('0.1', '0.1', '0.5'), 10)).toThrow('do not add up');
    expect(() => checkFeeCeiling(undefined, 10)).not.toThrow();
  });

  it('adds fees exactly, with no float noise', () => {
    const fee = (v: string) => ({ assetKey: `evm:137:${PUSD}`, decimals: 6, kairosFee: v, partnerFee: '0', totalFee: v });
    expect(addFees([fee('0.1'), fee('0.2')])).toMatchObject({ kairosFee: '0.3', totalFee: '0.3' });
    expect(addFees([])).toBeUndefined();
  });

  it('places debt against the limit that stops the next buy', () => {
    const row = (o: Partial<VenueFees>): VenueFees => ({
      venue: 'polymarket',
      holdingWallet: TRADING,
      assetKey: `evm:137:${PUSD}`,
      decimals: 6,
      owedRaw: '5000000',
      thresholdRaw: '10000000',
      settlementBlocking: true,
      settlement: null,
      ...o,
    });
    expect(feeStanding(row({}))).toMatchObject({ ratio: 0.5, blocked: false, overThreshold: false });
    expect(feeStanding(row({ owedRaw: '10420000' }))).toMatchObject({ ratio: 1, blocked: true });
    // Blocking off: past the threshold, buys continue until $10,000.
    expect(feeStanding(row({ owedRaw: '10420000', settlementBlocking: false }))).toMatchObject({
      blocked: false,
      overThreshold: true,
      limit: 10_000_000_000n,
    });
    expect(feeStanding(row({ owedRaw: '-250000' }))).toMatchObject({ credit: true, ratio: 0, blocked: false });
  });

  it('checks combo fees add up, partner fee included', () => {
    const quote: ComboResult = {
      side: 'buy',
      conditionId: '0x1',
      positionId: '5',
      price: '0.5',
      shares: '19.32381',
      exchangeFee: '0.33809',
      cost: '10',
      kairosFee: '0.1',
      partnerFee: '0.05',
      totalFee: '0.15',
      totalCost: '10.15',
    };
    const input = { legs: ['1', '2'], side: 'buy' as const, amount: '10' };
    expect(verifyComboResult(quote, input, 5n)).toBe(quote);
    expect(() => verifyComboResult({ ...quote, totalFee: '0.2' }, input, 5n)).toThrow('inconsistent combo fee');
    expect(() => verifyComboResult({ ...quote, totalCost: '10.1' }, input, 5n)).toThrow('invalid combo cost');
  });
});

describe('paying a settlement, step by step', () => {
  const submitted: FeeSettlement = { ...polySettlement(), status: 'submitted', walletRequest: null, transactionHash: '0xab' };
  const review = { settlement: polySettlement(), kind: 'signature' as const, resuming: false };
  const reviewing = () => settleStep(settleStep(IDLE, { type: 'open' }), { type: 'opened', result: { kind: 'review', review } });

  it('walks open → approve → submit → confirm', () => {
    let s: SettleState = settleStep(IDLE, { type: 'open' });
    expect(settleProgress(s)).toMatchObject({ step: 0, label: 'Opening the payment…' });
    s = settleStep(s, { type: 'opened', result: { kind: 'review', review } });
    expect(settleProgress(s)).toMatchObject({ step: 1, label: 'Waiting for your approval' });
    s = settleStep(s, { type: 'approve' });
    expect(s.phase).toBe('paying');
    expect(busy(s)).toBe(true);
    s = settleStep(s, { type: 'paid', settlement: submitted });
    expect(s.phase).toBe('submitted');
    s = settleStep(s, { type: 'polled', settlement: submitted });
    expect(s.phase).toBe('confirming');
    s = settleStep(s, { type: 'polled', settlement: { ...submitted, status: 'confirmed' } });
    expect(settleProgress(s)).toMatchObject({ step: 4, done: true, label: 'Payment confirmed' });
  });

  it('never opens a second payment while one is in flight', () => {
    const paying = settleStep(reviewing(), { type: 'approve' });
    expect(settleStep(paying, { type: 'open' })).toBe(paying);
    const confirming = settleStep(paying, { type: 'paid', settlement: submitted });
    expect(settleStep(confirming, { type: 'open' })).toBe(confirming);
    // Approving twice does nothing more.
    expect(settleStep(paying, { type: 'approve' })).toBe(paying);
    // A reply for another payment is ignored.
    expect(settleStep(paying, { type: 'paid', settlement: { ...submitted, id: ID2 } })).toBe(paying);
  });

  it('ignores a late read for another settlement, and keeps following through a failed read', () => {
    const confirming: SettleState = { phase: 'confirming', settlement: submitted };
    expect(settleStep(confirming, { type: 'polled', settlement: { ...submitted, id: ID2, status: 'failed' } })).toBe(confirming);
    expect(settleStep(confirming, { type: 'error', message: 'network' })).toBe(confirming);
  });

  it('ends failed or expired with the reason, and offers a fresh payment', () => {
    const confirming: SettleState = { phase: 'confirming', settlement: submitted };
    const failed = settleStep(confirming, {
      type: 'polled',
      settlement: { ...submitted, status: 'failed', failure: 'the transaction reverted' },
    });
    expect(failed).toMatchObject({ phase: 'failed', message: 'the transaction reverted' });
    expect(canRetry(failed)).toBe(true);
    const expired = settleStep({ phase: 'paying', review }, { type: 'error', message: '410 expired', ended: 'expired' });
    expect(expired).toMatchObject({ phase: 'expired', message: '410 expired' });
    expect(settleStep(expired, { type: 'open' }).phase).toBe('opening');
    // Kairos ended it while it was being paid: the answer comes back final.
    const ended = settleStep(
      { phase: 'paying', review },
      { type: 'paid', settlement: { ...submitted, status: 'expired', failure: 'the network refused the transaction' } },
    );
    expect(ended).toMatchObject({ phase: 'expired', message: 'the network refused the transaction' });
  });

  it('says when nothing is owed, and resumes a payment already on its way', () => {
    expect(settleStep({ phase: 'opening' }, { type: 'opened', result: { kind: 'nothing' } }).phase).toBe('nothing');
    expect(
      settleStep({ phase: 'opening' }, { type: 'opened', result: { kind: 'settlement', settlement: submitted } }).phase,
    ).toBe('confirming');
    expect(settleStep({ phase: 'opening' }, { type: 'error', message: 'Refused to sign: fee payment: x' })).toMatchObject({
      phase: 'error',
    });
  });
});

// ------------------------------------------------------------------ the service, against a stand-in Kairos and chain

let rpc: Server;
let rpcUrl = '';
/** pUSD/USDT the stand-in chain reports for any holder (base units). */
let tokenBalance = 10n ** 30n;

beforeAll(async () => {
  rpc = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body) as unknown;
      const calls = [parsed].flat() as { id: number; method: string }[];
      const answer = calls.map((c) => {
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id: c.id, result });
        if (c.method === 'eth_chainId') return ok('0x89');
        if (c.method === 'eth_call') return ok(`0x${tokenBalance.toString(16).padStart(64, '0')}`);
        if (c.method === 'eth_getBalance') return ok('0xde0b6b3a7640000');
        return { jsonrpc: '2.0', id: c.id, error: { code: -32601, message: 'unsupported' } };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(parsed) ? answer : answer[0]));
    });
  });
  await new Promise<void>((r) => rpc.listen(0, '127.0.0.1', r));
  rpcUrl = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
});
afterAll(() => rpc?.close());

const host = 'execution.kairos.trade';
const siwe = [
  `${host} wants you to sign in with your Ethereum account:`,
  USER,
  '',
  'Read your Kairos orders and positions.',
  '',
  `URI: https://${host}`,
  'Version: 1',
  'Chain ID: 137',
  'Nonce: abc123def456',
  'Issued At: 2026-10-15T00:00:00Z',
].join('\n');

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
  auth: string | null;
}

/** A wallet whose Kairos calls (after sign-in) go to `kairos`; `undefined` answers 404. */
async function wallet(kairos: (call: Call) => unknown, autoSettleFees?: FeeAutoTiming) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (u.pathname === `/v3/wallets/${USER}`) {
      return json({ wallet: USER, tradingWallet: TRADING, ready: true, balance: '100', next: null });
    }
    if (u.pathname === '/v3/actions' && (body?.action as { type?: string })?.type === 'login') {
      return json({
        id: 'login',
        type: 'login',
        status: 'needs_signature',
        request: { method: 'personal_sign', params: [stringToHex(siwe), USER] },
        description: 'Sign in',
        result: null,
        error: null,
      });
    }
    if (u.pathname === '/v3/actions/login') {
      return json({
        id: 'login',
        type: 'login',
        status: 'done',
        request: null,
        description: null,
        result: { token: 'tok', expiresAt: new Date(Date.now() + 864e5).toISOString() },
        error: null,
      });
    }
    const call: Call = {
      method: init?.method ?? 'GET',
      path: `${u.pathname}${u.search}`,
      body,
      auth: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    const r = (await kairos(call)) as { __status?: number } | undefined;
    if (r === undefined) return json({ error: 'not found' }, 404);
    return json(r, r.__status ?? 200);
  }) as unknown as typeof fetch;
  const service = new WalletService({
    store: new MemoryStore(),
    session: new MemoryStore(),
    pbkdf2Iterations: 1000,
    fetchFn,
    autoSettleFees,
  });
  await service.createWallet({
    password: 'password123',
    mnemonic: 'test test test test test test test test test test test junk',
  });
  for (const id of ['polygon', 'bsc']) {
    const n = (await service.getState()).settings.networks.find((x) => x.id === id)!;
    await service.upsertNetwork({ ...n, rpcUrl });
  }
  return Object.assign(service, { accountId: (await service.getState()).accounts[0].id, calls });
}

const pay = { id: ID, venue: 'polymarket' as const, amountRaw: '12500000', treasury: TREASURY };

describe('WalletService trading fees', () => {
  it('reads what is owed per venue with the sign-in token, blocking unless Kairos says otherwise', async () => {
    const service = await wallet((c) =>
      c.path.startsWith('/v3/fees?')
        ? {
            venues: [
              {
                venue: 'polymarket',
                holdingWallet: TRADING,
                assetKey: `evm:137:${PUSD}`,
                decimals: 6,
                owedRaw: '400000',
                thresholdRaw: '10000000',
                settlement: null,
              },
              {
                venue: 'predictfun',
                holdingWallet: USER,
                assetKey: `evm:56:${USDT}`,
                decimals: 18,
                owedRaw: '0',
                thresholdRaw: '1',
                settlementBlocking: false,
                settlement: null,
              },
            ],
          }
        : undefined,
    );
    const summary = await service.predictionFees(service.accountId);
    expect(summary.venues.map((v) => [v.venue, v.settlementBlocking])).toEqual([
      ['polymarket', true],
      ['predictfun', false],
    ]);
    expect(service.calls[0]).toMatchObject({ method: 'GET', path: `/v3/fees?wallet=${USER.toLowerCase()}`, auth: 'SIWE tok' });
  });

  it('refuses a summary in a unit the wallet would misread', async () => {
    const service = await wallet(() => ({
      venues: [
        {
          venue: 'polymarket',
          holdingWallet: TRADING,
          assetKey: `evm:137:${PUSD}`,
          decimals: 18,
          owedRaw: '1',
          thresholdRaw: '1',
          settlementBlocking: true,
          settlement: null,
        },
      ],
    }));
    await expect(service.predictionFees(service.accountId)).rejects.toThrow('unexpected unit');
  });

  it('says nothing is owed on 409 this wallet has no unpaid fees', async () => {
    const service = await wallet(() => ({ __status: 409, error: 'this wallet has no unpaid fees' }));
    await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).resolves.toEqual({ kind: 'nothing' });
  });

  it('pays a Polymarket settlement with one signature over exactly the batch Kairos sent', async () => {
    const doc = batchDoc();
    let status: FeeSettlement = polySettlement({}, doc);
    const service = await wallet((c) => {
      if (c.method === 'POST' && c.path === '/v3/fees/settlements') return status;
      if (c.method === 'GET' && c.path.startsWith(`/v3/fees/settlements/${ID}?`)) return status;
      if (c.method === 'POST' && c.path === `/v3/fees/settlements/${ID}/answer`) {
        status = { ...status, status: 'submitted', walletRequest: null };
        return status;
      }
    });
    const opened = await service.predictionFeeOpen(service.accountId, 'polymarket');
    expect(opened).toMatchObject({ kind: 'review', review: { kind: 'signature', balanceRaw: tokenBalance.toString() } });
    expect(service.calls[0].body).toEqual({ wallet: USER.toLowerCase(), venue: 'polymarket' });

    const paid = await service.predictionFeePay(service.accountId, pay);
    expect(paid.status).toBe('submitted');
    const answer = service.calls.find((c) => c.path.endsWith('/answer'))!;
    expect(Object.keys(answer.body!)).toEqual(['wallet', 'signature']);
    expect(await recoverBatch(doc, answer.body!.signature as Hex)).toBe(USER);

    status = { ...status, status: 'confirmed', transactionHash: `0x${'ab'.repeat(32)}` };
    await expect(service.predictionFeeSettlement(service.accountId, ID)).resolves.toMatchObject({ status: 'confirmed' });
    // Already paid: paying again answers nothing more.
    await service.predictionFeePay(service.accountId, pay);
    expect(service.calls.filter((c) => c.path.endsWith('/answer'))).toHaveLength(1);
  });

  it('signs nothing when the settlement changed since it was reviewed', async () => {
    let status = polySettlement();
    const service = await wallet((c) => (c.path.endsWith('/answer') ? { __status: 500 } : status));
    await service.predictionFeeOpen(service.accountId, 'polymarket');
    // Kairos now asks for more than the user approved…
    status = polySettlement({ amountRaw: '99000000' }, batchDoc({ calls: payCall(transferData(TREASURY, 99_000_000n)) }));
    await expect(service.predictionFeePay(service.accountId, pay)).rejects.toThrow('changed since you reviewed it');
    // …or names a new treasury.
    status = polySettlement({ treasury: ATTACKER }, batchDoc({ calls: payCall(transferData(ATTACKER, 12_500_000n)) }));
    await expect(service.predictionFeePay(service.accountId, pay)).rejects.toThrow('changed since you reviewed it');
    expect(service.calls.filter((c) => c.path.endsWith('/answer'))).toHaveLength(0);
  });

  it('refuses to review a settlement whose batch pays someone else', async () => {
    const service = await wallet(() => polySettlement({}, batchDoc({ calls: payCall(transferData(ATTACKER, 12_500_000n)) })));
    await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).rejects.toThrow('Refused to sign');
  });

  it('shows a settlement Kairos ended while answering as final, with its reason', async () => {
    let status = polySettlement();
    const service = await wallet((c) => {
      if (c.path.endsWith('/answer')) {
        status = { ...status, status: 'expired', walletRequest: null };
        return { __status: 410, error: 'this fee settlement expired; create a new one' };
      }
      return status;
    });
    await expect(service.predictionFeePay(service.accountId, pay)).resolves.toMatchObject({
      status: 'expired',
      failure: 'this fee settlement expired; create a new one',
    });
  });

  it('reads a 410 as expired even before Kairos marks it so', async () => {
    const service = await wallet((c) =>
      c.path.endsWith('/answer') ? { __status: 410, error: 'this fee settlement expired; create a new one' } : polySettlement(),
    );
    await expect(service.predictionFeePay(service.accountId, pay)).resolves.toMatchObject({
      id: ID,
      status: 'expired',
      walletRequest: null,
      failure: 'this fee settlement expired; create a new one',
    });
  });

  it('refuses a summary with amounts it cannot read', async () => {
    const row = {
      venue: 'polymarket',
      holdingWallet: TRADING,
      assetKey: `evm:137:${PUSD}`,
      decimals: 6,
      thresholdRaw: '10000000',
      settlementBlocking: true,
      settlement: null,
    };
    for (const owedRaw of ['12.5', '', null]) {
      const service = await wallet(() => ({ venues: [{ ...row, owedRaw }] }));
      await expect(service.predictionFees(service.accountId)).rejects.toThrow('cannot read');
    }
  });

  it('flags a treasury other than the one this environment last paid', async () => {
    let status = polySettlement();
    const service = await wallet((c) => {
      if (c.path.endsWith('/answer')) {
        status = { ...status, status: 'submitted', walletRequest: null };
        return status;
      }
      return status;
    });
    await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).resolves.toMatchObject({
      review: { treasuryChanged: false },
    });
    await service.predictionFeePay(service.accountId, pay);
    // The next settlement pays somewhere else: the review says so, and nothing pays it on its own.
    const moved = '0x4444444444444444444444444444444444444444';
    status = polySettlement({ id: ID2, treasury: moved }, batchDoc({ calls: payCall(transferData(moved, 12_500_000n)) }));
    await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).resolves.toMatchObject({
      review: { treasuryChanged: true },
    });
    status = polySettlement({ id: ID2 });
    await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).resolves.toMatchObject({
      review: { treasuryChanged: false },
    });
  });

  it('refuses an answer for another payment', async () => {
    const service = await wallet((c) =>
      c.path.endsWith('/answer') ? { ...polySettlement({ id: ID2 }), status: 'submitted' } : polySettlement(),
    );
    await expect(service.predictionFeePay(service.accountId, pay)).rejects.toThrow('another payment');
  });

  it('reads Kairos not knowing a settlement as its own error', async () => {
    const service = await wallet(() => ({ __status: 404, error: 'fee settlement not found' }));
    await expect(service.predictionFeeSettlement(service.accountId, ID)).rejects.toMatchObject({
      code: 'FEE_SETTLEMENT_NOT_FOUND',
    });
  });

  it('reports what the trading wallet holds, so the review can say what is missing', async () => {
    tokenBalance = 1_000_000n;
    try {
      const service = await wallet(() => polySettlement());
      await expect(service.predictionFeeOpen(service.accountId, 'polymarket')).resolves.toMatchObject({
        review: { balanceRaw: '1000000' },
      });
    } finally {
      tokenBalance = 10n ** 30n;
    }
  });

  it('refuses to pay on a network set to another chain', async () => {
    const service = await wallet(() => pfSettlement());
    const bsc = (await service.getState()).settings.networks.find((n) => n.id === 'bsc')!;
    await service.upsertNetwork({ ...bsc, chainId: 97 } as never);
    await expect(service.predictionFeeOpen(service.accountId, 'predictfun')).rejects.toThrow('set to another chain');
  });
});

// ------------------------------------------------------------------ orders: the fee before signing

const ORDER_DOC = {
  domain: {
    name: 'Polymarket CTF Exchange',
    version: '1',
    chainId: 137,
    verifyingContract: '0xe111180000d2663c0091e4f400237545b87b996b',
  },
  primaryType: 'Order',
  types: {
    Order: [
      { name: 'maker', type: 'address' },
      { name: 'signer', type: 'address' },
      { name: 'tokenId', type: 'uint256' },
      { name: 'makerAmount', type: 'uint256' },
      { name: 'takerAmount', type: 'uint256' },
      { name: 'side', type: 'uint8' },
    ],
  },
  message: { maker: TRADING, signer: USER, tokenId: '123', side: 0, makerAmount: '5000000', takerAmount: '10000000' },
};
const CLOB_AUTH = {
  domain: { chainId: 137, name: 'ClobAuthDomain', version: '1' },
  message: {
    address: USER,
    message: 'This message attests that I control the given wallet',
    nonce: 867522066,
    timestamp: '1792018079',
  },
  primaryType: 'ClobAuth',
  types: {
    ClobAuth: [
      { name: 'address', type: 'address' },
      { name: 'timestamp', type: 'string' },
      { name: 'nonce', type: 'uint256' },
      { name: 'message', type: 'string' },
    ],
  },
};
const sign = (td: unknown) => ({ method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(td)] });
const FEE = {
  assetKey: `evm:137:${PUSD}`,
  decimals: 6,
  kairosFee: '0.025',
  partnerFee: '0.0125',
  totalFee: '0.0375',
  maxFeeBps: 75,
  partnerMaxFeeBps: 25,
};
const MARKET = {
  market_id: '42',
  condition_id: '0xcond',
  title: 'Rain?',
  status: 'open',
  tick_size: 0.01,
  outcomes: [
    { outcome: 'Yes', token_id: '123' },
    { outcome: 'No', token_id: '456' },
  ],
};
const BUY = { marketId: '42', outcome: 'Yes', side: 'buy' as const, price: '0.5', size: '10' };
const OWED = {
  __status: 409,
  error: 'unpaid trading fees must be settled before the next trade',
  code: 'FEE_SETTLEMENT_REQUIRED',
  assetKey: `evm:137:${PUSD}`,
  owedRaw: '10420000',
  thresholdRaw: '10000000',
};

async function orders(
  answer: (call: Call, n: { actions: number; signatures: number }) => unknown,
  extra?: (c: Call) => unknown,
  autoSettleFees?: FeeAutoTiming,
) {
  const n = { actions: 0, signatures: 0 };
  const service = await wallet((c) => {
    if (c.path.startsWith('/v1/markets/polymarket/42')) return MARKET;
    if (c.path.startsWith('/v1/marks')) return { marks: [] };
    if (c.path.startsWith('/api/markets/discover')) return { markets: [] };
    const other = extra?.(c);
    if (other !== undefined) return other;
    if (c.path === '/v3/actions') n.actions++;
    if (c.body?.signature) n.signatures++;
    if (c.path.startsWith('/v3/actions')) return answer(c, n);
  }, autoSettleFees);
  return Object.assign(service, { n });
}

const step = (o: Record<string, unknown>) => ({ type: 'order', description: null, result: null, error: null, ...o });
const placed = { orderId: 'ord1', status: 'live', venueOrderId: null };

describe('WalletService orders quoted before signing', () => {
  it('shows the quoted fee, then signs at that fee', async () => {
    const service = await orders((c) =>
      c.body?.signature
        ? step({ id: 'o', status: 'done', request: null, result: placed })
        : step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: FEE }),
    );
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    expect(quote).toMatchObject({ estimatedFee: FEE, setupFirst: false, venue: 'polymarket' });
    expect(service.n.signatures).toBe(0);
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee)).resolves.toEqual({
      kind: 'done',
      result: placed,
    });
    expect(service.n).toEqual({ actions: 1, signatures: 1 });
    // A review is used once.
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee)).rejects.toThrow(
      'no longer valid',
    );
  });

  it('refuses a buy over the fee threshold before anything is signed', async () => {
    const service = await orders(() => OWED);
    const refused = await service.predictionQuoteOrder(service.accountId, BUY).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PredictionOrderError);
    expect(refused).toMatchObject({
      code: 'FEE_SETTLEMENT_REQUIRED',
      message: 'You owe $10.42 trading fees on Polygon. Settle them to keep buying.',
      fee: { venue: 'polymarket', owedRaw: '10420000', thresholdRaw: '10000000' },
    });
    expect(service.n.signatures).toBe(0);
  });

  it('reads what is owed when a buy that waited on setup ends FEE_SETTLEMENT_REQUIRED', async () => {
    const service = await orders(
      (c) =>
        c.body?.signature
          ? step({
              id: 'o',
              status: 'failed',
              request: null,
              error: 'unpaid trading fees must be settled before the next trade',
              errorCode: 'FEE_SETTLEMENT_REQUIRED',
            })
          : step({ id: 'o', status: 'needs_signature', request: sign(CLOB_AUTH) }),
      (c) =>
        c.path.startsWith('/v3/fees?')
          ? {
              venues: [
                {
                  venue: 'polymarket',
                  holdingWallet: TRADING,
                  assetKey: `evm:137:${PUSD}`,
                  decimals: 6,
                  owedRaw: '12000000',
                  thresholdRaw: '10000000',
                  settlementBlocking: true,
                  settlement: null,
                },
              ],
            }
          : undefined,
    );
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    expect(quote).toMatchObject({ setupFirst: true, estimatedFee: undefined });
    await expect(service.predictionConfirmOrder(service.accountId, quote.id)).rejects.toMatchObject({
      code: 'FEE_SETTLEMENT_REQUIRED',
      fee: { venue: 'polymarket', owedRaw: '12000000', thresholdRaw: '10000000' },
    });
  });

  it('stops at the order after setup to show its fee, then resumes the same action', async () => {
    const service = await orders((c, n) => {
      if (c.path === '/v3/actions') return step({ id: 'o', status: 'needs_signature', request: sign(CLOB_AUTH) });
      if (n.signatures === 1) return step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: FEE });
      return step({ id: 'o', status: 'done', request: null, result: placed });
    });
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    expect(quote.setupFirst).toBe(true);
    const first = await service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee);
    expect(first).toMatchObject({ kind: 'review', reason: 'fee-changed', quote: { id: quote.id, estimatedFee: FEE } });
    // Setup was signed; the order wasn't.
    expect(service.n).toEqual({ actions: 1, signatures: 1 });
    if (first.kind !== 'review') throw new Error('expected a review');
    await expect(
      service.predictionConfirmOrder(service.accountId, first.quote.id, first.quote.estimatedFee),
    ).resolves.toMatchObject({ kind: 'done' });
    expect(service.n).toEqual({ actions: 1, signatures: 2 });
  });

  it('never signs a fee other than the one on screen', async () => {
    const service = await orders(() => step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: FEE }));
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    const shown = { ...FEE, partnerFee: '0', totalFee: '0.025' };
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, shown)).resolves.toMatchObject({
      kind: 'review',
      reason: 'fee-changed',
    });
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, undefined)).resolves.toMatchObject({
      kind: 'review',
    });
    expect(service.n.signatures).toBe(0);
  });

  it('re-quotes once when the fee terms went stale, and never loops', async () => {
    const service = await orders((c, n) => {
      if (c.path === '/v3/actions') {
        const fee = n.actions === 1 ? FEE : { ...FEE, partnerFee: '0.025', totalFee: '0.05' };
        return step({ id: `o${n.actions}`, status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: fee });
      }
      return step({
        id: `o${n.actions}`,
        status: 'failed',
        request: null,
        errorCode: 'FEE_QUOTE_STALE',
        error: "this order's Kairos fee quote is missing or out of date; request a new quote and sign again",
      });
    });
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    const again = await service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee);
    expect(again).toMatchObject({ kind: 'review', reason: 'stale', quote: { estimatedFee: { totalFee: '0.05' } } });
    expect(service.n).toEqual({ actions: 2, signatures: 1 });
    // The new quote is a new order, with its own client order id.
    const ids = service.calls
      .filter((c) => c.path === '/v3/actions')
      .map((c) => (c.body!.action as { clientOrderId: string }).clientOrderId);
    expect(new Set(ids).size).toBe(2);
    if (again.kind !== 'review') throw new Error('expected a review');
    await expect(service.predictionConfirmOrder(service.accountId, again.quote.id, again.quote.estimatedFee)).rejects.toThrow(
      'changed again before the order was placed',
    );
    expect(service.n).toEqual({ actions: 2, signatures: 2 });
  });

  it('re-quotes an expired review instead of signing it', async () => {
    const service = await orders((_c, n) =>
      step({
        id: `o${n.actions}`,
        status: 'needs_signature',
        request: sign(ORDER_DOC),
        estimatedFee: FEE,
        expiresAtMs: n.actions === 1 ? Date.now() - 1 : undefined,
      }),
    );
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee)).resolves.toMatchObject({
      kind: 'review',
      reason: 'expired',
    });
    expect(service.n).toEqual({ actions: 2, signatures: 0 });
  });

  it('refuses a quoted buy above the spending limit before contacting Kairos', async () => {
    const service = await orders(() => step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC) }));
    await expect(service.predictionQuoteOrder(service.accountId, { ...BUY, maxSpend: 4 })).rejects.toThrow('spending limit');
    expect(service.n.actions).toBe(0);
  });

  it('refuses an order quoted with a fee it cannot read', async () => {
    const service = await orders(() =>
      step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: { ...FEE, kairosFee: 0.025 } }),
    );
    await expect(service.predictionQuoteOrder(service.accountId, BUY)).rejects.toThrow('cannot read');
    expect(service.n.signatures).toBe(0);
  });

  it('never signs an order whose quoted fee is above the 10% ceiling, routed or not', async () => {
    // A $5 buy may carry at most $0.50 of Kairos and partner fees.
    const greedy = { ...FEE, kairosFee: '0.5', partnerFee: '0.25', totalFee: '0.75' };
    const service = await orders(() =>
      step({ id: 'o', status: 'needs_signature', request: sign(ORDER_DOC), estimatedFee: greedy }),
    );
    const quote = await service.predictionQuoteOrder(service.accountId, BUY);
    await expect(service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee)).rejects.toThrow(
      '10% platform maximum',
    );
    await expect(service.predictionOrder(service.accountId, BUY)).rejects.toThrow('10% platform maximum');
    expect(service.n.signatures).toBe(0);
  });

  it('says when a wallet-routed buy was stopped by unpaid fees', async () => {
    const service = await orders(() => OWED);
    await expect(
      service.predictionRoutedBuy(
        service.accountId,
        { marketId: '42', outcome: 'Yes', maxPrice: 0.5, shares: 10, legs: [{ key: '42', price: 0.5, size: 10 }] },
        true,
      ),
    ).rejects.toMatchObject({ code: 'FEE_SETTLEMENT_REQUIRED', fee: { owedRaw: '10420000' } });
  });
});

// ------------------------------------------------------------------ fees paid right after a trade

/** Fast enough for a test: three looks for fees, then a payment followed for up to two seconds. */
const SOON: FeeAutoTiming = { watchMs: [5, 5, 5], pollMs: 5, followMs: 2_000 };

/**
 * A stand-in Kairos that fills every signed order, books `fee` for it, and settles Polymarket fees:
 * a payment confirms on the second read after its signature, and what it paid is no longer owed.
 */
async function trading(
  o: {
    fee?: bigint;
    timing?: FeeAutoTiming | null;
    /** The settlement Kairos opens for what's owed. */
    settlement?: (owed: bigint, n: number) => FeeSettlement;
    /** Kairos never takes a payment off what's owed. */
    keepsOwing?: boolean;
  } = {},
) {
  const k = { owed: 0n, opened: 0, reads: 0, settlement: undefined as FeeSettlement | undefined };
  const fee = o.fee ?? 12_500_000n;
  const open = () => (k.settlement && k.settlement.status !== 'confirmed' ? k.settlement : null);
  const service = await orders(
    (c) => {
      if (!c.body?.signature) {
        // A sell gives the shares and takes the dollars.
        const sell = (c.body?.action as { side?: string } | undefined)?.side === 'sell';
        const doc = sell
          ? { ...ORDER_DOC, message: { ...ORDER_DOC.message, side: 1, makerAmount: '10000000', takerAmount: '5000000' } }
          : ORDER_DOC;
        return step({ id: 'o', status: 'needs_signature', request: sign(doc), estimatedFee: FEE });
      }
      k.owed += fee;
      return step({ id: 'o', status: 'done', request: null, result: placed });
    },
    (c) => {
      if (c.path.startsWith('/v3/fees?')) {
        return {
          venues: [
            {
              venue: 'polymarket',
              holdingWallet: TRADING,
              assetKey: `evm:137:${PUSD}`,
              decimals: 6,
              owedRaw: k.owed.toString(),
              thresholdRaw: '10000000',
              settlement: open(),
            },
          ],
        };
      }
      if (c.method === 'POST' && c.path === '/v3/fees/settlements') {
        if (open()) return open();
        if (k.owed <= 0n) return { __status: 409, error: 'this wallet has no unpaid fees' };
        k.opened += 1;
        k.reads = 0;
        k.settlement = (o.settlement ?? (() => polySettlement()))(k.owed, k.opened);
        return k.settlement;
      }
      const s = k.settlement;
      if (s && c.method === 'POST' && c.path === `/v3/fees/settlements/${s.id}/answer`) {
        k.settlement = { ...s, status: 'submitted', walletRequest: null };
        return k.settlement;
      }
      if (s && c.method === 'GET' && c.path.startsWith(`/v3/fees/settlements/${s.id}?`)) {
        if (s.status === 'submitted' && ++k.reads >= 2) {
          k.settlement = { ...s, status: 'confirmed', transactionHash: `0x${'ab'.repeat(32)}` };
          if (!o.keepsOwing) k.owed -= BigInt(s.amountRaw);
        }
        return k.settlement;
      }
      return undefined;
    },
    o.timing === null ? undefined : (o.timing ?? SOON),
  );
  const answers = () => service.calls.filter((c) => c.path.endsWith('/answer') && c.path.startsWith('/v3/fees/'));
  return Object.assign(service, { k, answers });
}

const reviewOf = (o: Partial<FeeReview> = {}): FeeReview => ({
  settlement: polySettlement(),
  kind: 'signature',
  resuming: false,
  balanceRaw: '50000000',
  ...o,
});

describe('WalletService pays fees right after a trade', () => {
  it('pays what the fill booked with one signature, and follows it until it confirms', async () => {
    const doc = batchDoc();
    const service = await trading({ settlement: () => polySettlement({}, doc) });
    await expect(service.predictionOrder(service.accountId, BUY)).resolves.toEqual(placed);
    // Nobody asks for it: the trade returned, and the fee payment runs beside it.
    await service.feesSettled();
    expect(service.answers()).toHaveLength(1);
    expect(Object.keys(service.answers()[0].body!)).toEqual(['wallet', 'signature']);
    expect(await recoverBatch(doc, service.answers()[0].body!.signature as Hex)).toBe(USER);
    expect(service.k).toMatchObject({ owed: 0n, opened: 1, settlement: { status: 'confirmed' } });
    await expect(service.predictionFees(service.accountId)).resolves.toMatchObject({
      venues: [{ owedRaw: '0', auto: undefined }],
    });
  });

  it('pays after a sell too, and after an order confirmed from its review', async () => {
    const service = await trading();
    const quote = await service.predictionQuoteOrder(service.accountId, { ...BUY, side: 'sell' });
    expect(service.k.opened).toBe(0);
    await service.predictionConfirmOrder(service.accountId, quote.id, quote.estimatedFee);
    await service.feesSettled();
    expect(service.answers()).toHaveLength(1);
    expect(service.k.owed).toBe(0n);
  });

  it('opens nothing when the trade booked no fee', async () => {
    const service = await trading({ fee: 0n });
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.calls.filter((c) => c.path.startsWith('/v3/fees?'))).toHaveLength(SOON.watchMs.length);
    expect(service.calls.some((c) => c.path.startsWith('/v3/fees/settlements'))).toBe(false);
  });

  it('does nothing unless it is turned on', async () => {
    const service = await trading({ timing: null });
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    await new Promise((r) => setTimeout(r, 30));
    expect(service.calls.some((c) => c.path.startsWith('/v3/fees'))).toBe(false);
  });

  it('pays nothing for a buy refused before it was signed', async () => {
    const service = await orders(
      () => OWED,
      () => undefined,
      SOON,
    );
    await expect(service.predictionOrder(service.accountId, BUY)).rejects.toMatchObject({ code: 'FEE_SETTLEMENT_REQUIRED' });
    await service.feesSettled();
    expect(service.calls.some((c) => c.path.startsWith('/v3/fees/settlements'))).toBe(false);
  });

  it('leaves a payment over $100 for the user, and says so on the fees it reports', async () => {
    const big = 150_000_000n;
    const service = await trading({
      fee: big,
      settlement: () => polySettlement({ amountRaw: big.toString() }, batchDoc({ calls: payCall(transferData(TREASURY, big)) })),
    });
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.answers()).toHaveLength(0);
    // One look, one try: it doesn't open the payment again on every read.
    expect(service.k.opened).toBe(1);
    expect(service.calls.filter((c) => c.method === 'POST' && c.path === '/v3/fees/settlements')).toHaveLength(1);
    const { venues } = await service.predictionFees(service.accountId);
    expect(venues[0].auto).toEqual({ phase: 'waiting', message: 'Fee payments over $100 wait for you. Check it, then pay.' });
  });

  it('leaves a payment the trading wallet can’t cover, and pays it after the next trade once it can', async () => {
    tokenBalance = 1_000_000n;
    const service = await trading({ settlement: (_owed, n) => polySettlement({ id: n === 1 ? ID : ID2 }) });
    try {
      await service.predictionOrder(service.accountId, BUY);
      await service.feesSettled();
      expect(service.answers()).toHaveLength(0);
      expect((await service.predictionFees(service.accountId)).venues[0].auto).toMatchObject({
        phase: 'waiting',
        message: expect.stringContaining('Your trading wallet holds $1.00 pUSD on Polygon'),
      });
    } finally {
      tokenBalance = 10n ** 30n;
    }
    // Funded again: the next trade's look pays the settlement still open, then the second fill's fee.
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.answers().map((c) => c.path.split('/')[4])).toEqual([ID, ID2]);
    expect(service.k.owed).toBe(0n);
    expect((await service.predictionFees(service.accountId)).venues[0].auto).toBeUndefined();
  });

  it('never pays a treasury other than the last one on its own', async () => {
    const moved = '0x4444444444444444444444444444444444444444';
    const service = await trading({
      settlement: (_owed, n) =>
        n === 1
          ? polySettlement()
          : polySettlement({ id: ID2, treasury: moved }, batchDoc({ calls: payCall(transferData(moved, 12_500_000n)) })),
    });
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.answers()).toHaveLength(1);
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.answers()).toHaveLength(1);
    expect((await service.predictionFees(service.accountId)).venues[0].auto?.message).toContain('different fee address');
  });

  it('pays at most twice per trade, even if Kairos keeps saying the same fees are owed', async () => {
    let n = 0;
    const ids = [ID, ID2, '11111111-2222-4333-8444-555555555555', '66666666-7777-4888-8999-aaaaaaaaaaaa'];
    const service = await trading({
      keepsOwing: true,
      timing: { watchMs: [5, 5, 5, 5, 5], pollMs: 5, followMs: 2_000 },
      settlement: () => polySettlement({ id: ids[n++] }),
    });
    await service.predictionOrder(service.accountId, BUY);
    await service.feesSettled();
    expect(service.answers()).toHaveLength(2);
  });

  it('stops when the wallet locks, and signs nothing after', async () => {
    const service = await trading({ timing: { watchMs: [60, 5], pollMs: 5, followMs: 2_000 } });
    await service.predictionOrder(service.accountId, BUY);
    await service.lock();
    await service.feesSettled();
    expect(service.calls.some((c) => c.path.startsWith('/v3/fees'))).toBe(false);
  });
});

describe('a payment nobody is looking at', () => {
  it('goes through when it is small, covered, and to the treasury last paid', () => {
    expect(autoPayBlocker(reviewOf(), 'polymarket')).toBeUndefined();
    // Already signed: sending the same bytes again needs nothing.
    expect(autoPayBlocker(reviewOf({ kind: 'transaction', resuming: true, balanceRaw: '0' }), 'polymarket')).toBeUndefined();
  });

  it.each<[string, Partial<FeeReview>, string]>([
    ['too little collateral', { balanceRaw: '1000000' }, 'Add $11.50 more'],
    ['another treasury', { treasuryChanged: true }, 'different fee address'],
    ['over $100', { settlement: polySettlement({ amountRaw: '100000001' }), balanceRaw: '900000000' }, 'over $100'],
    ['no gas estimate', { kind: 'transaction' }, "couldn't be estimated"],
    ['too little gas', { kind: 'transaction', gasMaxWei: '10', gasBalanceWei: '9' }, 'to pay the network fee'],
  ])('waits for the user: %s', (_name, review, reason) => {
    expect(autoPayBlocker(reviewOf(review), 'polymarket')).toContain(reason);
  });

  it('pays exactly $100', () => {
    const review = reviewOf({ settlement: polySettlement({ amountRaw: '100000000' }), balanceRaw: '900000000' });
    expect(autoPayBlocker(review, 'polymarket')).toBeUndefined();
  });
});
