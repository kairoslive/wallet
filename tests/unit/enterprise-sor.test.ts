import { describe, expect, it, vi } from 'vitest';
import { recoverTypedDataAddress, stringToHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { HttpError } from '../../src/core/http';
import { MemoryStore } from '../../src/core/storage';
import { WalletService, type FeeAutoTiming } from '../../src/core/wallet/service';
import {
  ARBITRUM_USDC_ADDRESS,
  BASE_USDC_ADDRESS,
  FINAL_SETTLEMENT,
  feeBlockOf,
  microUsdToRaw,
  nothingOwed,
  parseSorFeeEstimate,
  transferData,
  verifySettlement,
  type DirectUnifiedFeeRail,
  type FeeSettlement,
} from '../../src/core/predictions/fees';
import { IDLE, settleProgress, settleStep } from '../../src/core/predictions/feeFlow';
import { PredictionOrderError, type RoutedBuyRequest, type RoutedSellRequest } from '../../src/core/predictions/execution';
import {
  BSC_USDT_ADDRESS,
  PUSD_ADDRESS,
  UnsafeSigningRequestError,
  verifyRoutePlan,
  verifyRoutedStep,
  type RouteContext,
  type RouteProgress,
} from '../../src/core/predictions/verify';
import type { SorFeeEstimate, WalletRoute } from '../../src/core/predictions/types';

/**
 * Enterprise SOR rev-share billing & unified multi-rail settlements (matching staging `wallet-pilot`:
 * 5 bps of filled notional for Kairos + 50% of realized savings for partner vs second-best venue).
 */

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const TREASURY = '0x3333333333333333333333333333333333333333';
const ATTACKER = '0x1234567890123456789012345678901234567890';
const SETTLEMENT_ID = '5f2e3d4c-6b7a-4c8d-9e0f-1a2b3c4d5e6f';
const ROUTE_ORDER_ID = '9c4f1d2e-1111-4222-8333-444455556666';

const inHalfHour = () => String(Math.floor(Date.now() / 1000) + 1800);

const LINK = {
  id: 'L-SOR',
  title: 'Will ETH hit $5,000?',
  sideLabels: { yes: 'Yes', no: 'No' },
  venues: [
    { provider: 'polymarket', marketId: '0xcondsor', streamKey: '99', tokenIdYes: '1001', tokenIdNo: '1002', executable: true },
    { provider: 'predictfun', marketId: '88', tokenIdYes: '2001', tokenIdNo: '2002', executable: true },
  ],
};

/** Exact staging `wallet-pilot` Enterprise SOR estimate: 5 bps Kairos + 50% realized savings partner vs 2nd-best venue. */
const WALLET_PILOT_ESTIMATE: SorFeeEstimate = {
  billingMode: 'sor_active',
  isEstimate: true,
  benchmarkKind: 'second_best_venue',
  benchmarkVenue: 'predictfun',
  estimatedBenchmarkPrice: '0.44',
  estimatedFillPrice: '0.4',
  estimatedSavingsUsd: '4.000000',
  estimatedSavingsBps: '909',
  estimatedKairosFeeUsd: '0.020000', // 5 bps of $40.00 notional
  estimatedPartnerFeeUsd: '2.000000', // 50% of $4.00 realized savings
  estimatedTotalFeeUsd: '2.020000',
  maxFeeUsd: null,
  uncapped: true,
  isFullClose: false,
};

/** Uncapped >10% of notional savings scenario (1¢ fill vs 4¢ second-best venue => 150.05% total fee of notional). */
const UNCAPPED_DEEP_SAVINGS_ESTIMATE: SorFeeEstimate = {
  billingMode: 'sor_active',
  isEstimate: true,
  benchmarkKind: 'second_best_venue',
  benchmarkVenue: 'predictfun',
  estimatedBenchmarkPrice: '0.04',
  estimatedFillPrice: '0.01',
  estimatedSavingsUsd: '3.000000',
  estimatedSavingsBps: '7500',
  estimatedKairosFeeUsd: '0.000500', // 5 bps of $1.00 notional
  estimatedPartnerFeeUsd: '1.500000', // 50% of $3.00 realized savings
  estimatedTotalFeeUsd: '1.500500',
  maxFeeUsd: null,
  uncapped: true,
  isFullClose: false,
};

function polyOrder(makerAmount: string, takerAmount: string, side: 0 | 1, tokenId = '1001') {
  return {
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
    message: { maker: TRADING, signer: USER, tokenId, makerAmount, takerAmount, side },
  };
}

function pfOrder(makerAmount: string, takerAmount: string, side: 0 | 1, tokenId = '2001') {
  return {
    domain: {
      name: 'predict.fun CTF Exchange',
      version: '1',
      chainId: 56,
      verifyingContract: '0x8BC070BEdAB741406F4B1Eb65A72bee27894B689',
    },
    primaryType: 'Order',
    types: {
      Order: [
        { name: 'maker', type: 'address' },
        { name: 'signer', type: 'address' },
        { name: 'taker', type: 'address' },
        { name: 'tokenId', type: 'uint256' },
        { name: 'makerAmount', type: 'uint256' },
        { name: 'takerAmount', type: 'uint256' },
        { name: 'side', type: 'uint8' },
        { name: 'signatureType', type: 'uint8' },
      ],
    },
    message: {
      maker: USER,
      signer: USER,
      taker: '0x0000000000000000000000000000000000000000',
      tokenId,
      makerAmount,
      takerAmount,
      side,
      signatureType: 0,
    },
  };
}

function depositBatchDoc(amountRaw: bigint, deadline = inHalfHour()) {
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
    },
    domain: { name: 'DepositWallet', version: '1', chainId: '137', verifyingContract: TRADING },
    primaryType: 'Batch',
    message: {
      wallet: TRADING,
      nonce: '11',
      deadline,
      calls: [{ target: PUSD_ADDRESS, value: '0', data: transferData(TREASURY, amountRaw) }],
    },
  };
}

function unifiedSettlementFor(rail: DirectUnifiedFeeRail, amountMicroUsd: string, o: Partial<FeeSettlement> = {}): FeeSettlement {
  const configs: Record<DirectUnifiedFeeRail, { chainId: number; token: string; decimals: number }> = {
    'polygon:pusd': { chainId: 137, token: PUSD_ADDRESS.toLowerCase(), decimals: 6 },
    'bsc:usdt': { chainId: 56, token: BSC_USDT_ADDRESS.toLowerCase(), decimals: 18 },
    'arbitrum:usdc': { chainId: 42161, token: ARBITRUM_USDC_ADDRESS.toLowerCase(), decimals: 6 },
    'base:usdc': { chainId: 8453, token: BASE_USDC_ADDRESS.toLowerCase(), decimals: 6 },
  };
  const c = configs[rail];
  const amountRaw = microUsdToRaw(amountMicroUsd, c.decimals).toString();
  const hexChain = `0x${c.chainId.toString(16)}`;
  const deadline = Math.floor(Date.now() / 1000) + 1800;
  const isBatch = rail === 'polygon:pusd';
  return {
    id: SETTLEMENT_ID,
    venue: null,
    rail,
    status: 'awaiting_signature',
    holdingWallet: isBatch ? TRADING : USER,
    assetKey: `evm:${c.chainId}:${c.token}`,
    chainId: String(c.chainId),
    token: c.token,
    treasury: TREASURY,
    decimals: c.decimals,
    amountMicroUsd,
    amountRaw,
    sourceChainId: String(c.chainId),
    sourceToken: c.token,
    relayRequestId: null,
    transactionHash: null,
    destTxHash: null,
    expiresAt: new Date(deadline * 1000).toISOString(),
    failure: null,
    walletRequest: isBatch
      ? {
          kind: 'signature',
          chainId: hexChain,
          request: {
            method: 'eth_signTypedData_v4',
            params: [USER, JSON.stringify(depositBatchDoc(BigInt(amountRaw), String(deadline)))],
          },
        }
      : {
          kind: 'transaction',
          chainId: hexChain,
          request: {
            method: 'eth_sendTransaction',
            params: [
              {
                from: USER,
                to: c.token,
                value: '0x0',
                data: transferData(TREASURY, amountRaw),
                chainId: hexChain,
              },
            ],
          },
        },
    ...o,
  };
}

describe('Enterprise SOR fee estimate parsing & validation', () => {
  it('accepts staging wallet-pilot 5 bps + 50% savings estimate and uncapped >10% savings estimates', () => {
    expect(parseSorFeeEstimate(WALLET_PILOT_ESTIMATE)).toEqual(WALLET_PILOT_ESTIMATE);
    expect(parseSorFeeEstimate(UNCAPPED_DEEP_SAVINGS_ESTIMATE)).toEqual(UNCAPPED_DEEP_SAVINGS_ESTIMATE);
  });

  it('rejects malformed or inconsistent SOR fee estimates', () => {
    expect(
      parseSorFeeEstimate({
        ...WALLET_PILOT_ESTIMATE,
        estimatedTotalFeeUsd: '9.990000', // kairos (0.02) + partner (2.00) != 9.99
      }),
    ).toBeUndefined();
    expect(
      parseSorFeeEstimate({
        ...WALLET_PILOT_ESTIMATE,
        maxFeeUsd: '1.000000',
        uncapped: false, // total 2.02 > maxFeeUsd 1.00
      }),
    ).toBeUndefined();
    expect(parseSorFeeEstimate({ ...WALLET_PILOT_ESTIMATE, billingMode: 'legacy' })).toBeUndefined();
  });
});

describe('Unified Enterprise SOR fee blocks, settlement verification, and refunded status', () => {
  it('parses unified 409 FEE_SETTLEMENT_REQUIRED and matches "no unpaid SOR fees"', () => {
    const err = new HttpError(409, 'unpaid SOR trading fees must be settled before the next trade', {
      error: 'unpaid SOR trading fees must be settled before the next trade',
      code: 'FEE_SETTLEMENT_REQUIRED',
      unifiedOwedMicroUsd: '10400000',
      thresholdMicroUsd: '10000000',
    });
    expect(feeBlockOf(err)).toEqual({
      unified: true,
      unifiedOwedMicroUsd: '10400000',
      thresholdMicroUsd: '10000000',
    });
    expect(nothingOwed(new HttpError(409, 'this wallet has no unpaid SOR fees'))).toBe(true);
    expect(nothingOwed(new HttpError(409, 'this wallet has no unpaid fees'))).toBe(true);
  });

  it('verifies unified direct EVM settlements across polygon:pusd, bsc:usdt, arbitrum:usdc, and base:usdc', async () => {
    const poly = verifySettlement(unifiedSettlementFor('polygon:pusd', '2020000'), {
      wallet: USER,
      rail: 'polygon:pusd',
      tradingWallet: TRADING,
    });
    expect(poly).toMatchObject({ kind: 'signature', venue: null, rail: 'polygon:pusd', chainId: 137, amountRaw: '2020000' });
    if (poly.kind !== 'signature') throw new Error('expected signature');
    const sig = await privateKeyToAccount(USER_KEY).signTypedData(poly.typedData);
    expect(await recoverTypedDataAddress({ ...poly.typedData, signature: sig })).toBe(USER);

    const bsc = verifySettlement(unifiedSettlementFor('bsc:usdt', '2020000'), { wallet: USER, rail: 'bsc:usdt' });
    expect(bsc).toMatchObject({
      kind: 'transaction',
      venue: null,
      rail: 'bsc:usdt',
      chainId: 56,
      amountRaw: '2020000000000000000', // 10^12 scaling from 6dp micro-USD to 18dp USDT
    });

    const arb = verifySettlement(unifiedSettlementFor('arbitrum:usdc', '2020000'), { wallet: USER, rail: 'arbitrum:usdc' });
    expect(arb).toMatchObject({ kind: 'transaction', venue: null, rail: 'arbitrum:usdc', chainId: 42161, amountRaw: '2020000' });

    const base = verifySettlement(unifiedSettlementFor('base:usdc', '2020000'), { wallet: USER, rail: 'base:usdc' });
    expect(base).toMatchObject({ kind: 'transaction', venue: null, rail: 'base:usdc', chainId: 8453, amountRaw: '2020000' });
  });

  it('refuses tampered unified settlements (rail mismatch, micro-USD scaling mismatch, signature on non-Polygon, attacker payee)', () => {
    expect(() => verifySettlement(unifiedSettlementFor('arbitrum:usdc', '2020000'), { wallet: USER, rail: 'base:usdc' })).toThrow(
      /for arbitrum:usdc, not base:usdc/,
    );

    expect(() =>
      verifySettlement(unifiedSettlementFor('bsc:usdt', '2020000', { amountRaw: '2020000' }), { wallet: USER, rail: 'bsc:usdt' }),
    ).toThrow(/does not match its micro-USD debt/);

    expect(() =>
      verifySettlement(
        unifiedSettlementFor('arbitrum:usdc', '2020000', {
          walletRequest: {
            kind: 'signature',
            chainId: '0xa4b1',
            request: { method: 'eth_signTypedData_v4', params: [USER, '{}'] },
          },
        }),
        { wallet: USER, rail: 'arbitrum:usdc' },
      ),
    ).toThrow(/paid by transaction/);

    expect(() =>
      verifySettlement(
        unifiedSettlementFor('base:usdc', '2020000', {
          walletRequest: {
            kind: 'transaction',
            chainId: '0x2105',
            request: {
              method: 'eth_sendTransaction',
              params: [
                { from: USER, to: BASE_USDC_ADDRESS, value: '0x0', data: transferData(ATTACKER, '2020000'), chainId: '0x2105' },
              ],
            },
          },
        }),
        { wallet: USER, rail: 'base:usdc' },
      ),
    ).toThrow(/not a transfer of the settlement amount to its treasury/);
  });

  it('treats refunded as a terminal settlement state in feeFlow', () => {
    expect(FINAL_SETTLEMENT.has('refunded')).toBe(true);
    const refunded = unifiedSettlementFor('polygon:pusd', '2020000', { status: 'refunded', walletRequest: null });
    const next = settleStep(settleStep(IDLE, { type: 'open' }), {
      type: 'opened',
      result: { kind: 'settlement', settlement: refunded },
    });
    expect(next.phase).toBe('failed');
    if (next.phase !== 'failed') throw new Error('expected failed phase');
    expect(next.message).toMatch(/refunded/i);
    expect(settleProgress(next).label).toBe('Payment failed');
  });
});

describe('verifyRoutePlan & verifyRoutedStep for routed sells', () => {
  const sellCtx: RouteContext = {
    side: 'sell',
    markets: [
      { venue: 'polymarket', market: 'polymarket:0xcondsor', tokenId: '1001', outcome: 'Yes' },
      { venue: 'predictfun', market: 'predictfun:88', tokenId: '2001', outcome: 'Yes' },
    ],
    maxPrice: 1,
    minPrice: 0.55,
    maxSpend: Number.POSITIVE_INFINITY,
    maxShares: 50,
  };

  const validSellRoute: WalletRoute = {
    linkId: 'L-SOR',
    side: 'sell',
    isFullClose: false,
    requested: '50',
    planned: '50',
    unfilled: '0',
    blendedEffective: '0.60',
    feeBillingMode: 'sor_active',
    feeBillingScope: 'route_parent',
    routeOrderId: ROUTE_ORDER_ID,
    sorFeeEstimate: WALLET_PILOT_ESTIMATE,
    legs: [
      {
        venue: 'polymarket',
        market: 'polymarket:0xcondsor',
        outcome: 'Yes',
        price: '0.62',
        size: '30',
        estGrossProceeds: '18.6',
        estFee: '0.3',
        estNetProceeds: '18.3',
        effectiveLimit: '0.61',
        timeInForce: 'FAK',
      },
      {
        venue: 'predictfun',
        market: 'predictfun:88',
        outcome: 'Yes',
        price: '0.59',
        size: '20',
        estGrossProceeds: '11.8',
        estFee: '0.1',
        estNetProceeds: '11.7',
        effectiveLimit: '0.585',
        timeInForce: 'FAK',
      },
    ],
  };

  it('accepts valid routed sell plans and returns side: sell on each leg step', () => {
    const progress: RouteProgress = { signed: new Set() };
    verifyRoutePlan(validSellRoute, { route: sellCtx, progress });
    expect(() => verifyRoutePlan({ ...validSellRoute, routeOrderId: 'different' }, { route: sellCtx, progress })).toThrow(
      /plan changed/,
    );
    expect(() => verifyRoutePlan({ ...validSellRoute, feeBillingMode: 'sor_shadow' }, { route: sellCtx, progress })).toThrow(
      /plan changed/,
    );
    const leg1 = verifyRoutedStep(
      {
        id: 'step-sell',
        type: 'routed_order',
        status: 'needs_signature',
        request: null,
        description: null,
        venue: 'polymarket',
        result: null,
        error: null,
        route: validSellRoute,
        leg: { index: 1, of: 2 },
      },
      { route: sellCtx, progress },
    );
    expect(leg1.action.side).toBe('sell');
    expect(leg1.action.market).toBe('polymarket:0xcondsor');
    expect(leg1.tokenId).toBe('1001');
  });

  it('rejects routed sells priced below the confirmed floor or switched to buy', () => {
    expect(() =>
      verifyRoutePlan(
        {
          ...validSellRoute,
          legs: [{ ...validSellRoute.legs[0], price: '0.50', effectiveLimit: '0.49' }],
        },
        { route: sellCtx, progress: { signed: new Set() } },
      ),
    ).toThrow(UnsafeSigningRequestError);

    expect(() =>
      verifyRoutePlan({ ...validSellRoute, side: 'buy' }, { route: sellCtx, progress: { signed: new Set() } }),
    ).toThrow(/does not match your sell/);
  });
});

const build = vi.hoisted(() => ({ STAGING_BUILD: true, BUILD_ID: 'test' }));
vi.mock('../../src/shared/build', () => build);

describe('WalletService end-to-end Enterprise SOR integration (staging wallet-pilot mock)', () => {
  const host = 'staging-execution.kairos.trade';
  const siwe = [
    `${host} wants you to sign in with your Ethereum account:`,
    USER,
    '',
    'Read your Kairos orders and positions.',
    '',
    `URI: https://${host}`,
    'Version: 1',
    'Chain ID: 137',
    'Nonce: sor123456',
    'Issued At: 2026-12-15T09:00:00Z',
  ].join('\n');

  async function sorEnv(
    opts: {
      polyNext?: 'setup' | null;
      match?: 'listedOnly' | 'missingDetail' | 'wrongToken' | 'unmatched';
      feeAutoTiming?: FeeAutoTiming;
      sorEstimate?: SorFeeEstimate;
      unifiedOwedMicroUsd?: string;
      blockBuysWithUnifiedFee?: boolean;
      legFeeBlock?: boolean;
      delayedDebt?: boolean;
      changedDebt?: boolean;
      blockPerpsWithUnifiedFee?: boolean;
      answerExpired?: boolean;
    } = {},
  ) {
    const requests: { method: string; url: string; headers: Record<string, string>; body: unknown }[] = [];
    let feeReads = 0;
    let unifiedOwed = opts.unifiedOwedMicroUsd ?? '0';
    let settlement: FeeSettlement | null = null;
    const estimate = opts.sorEstimate ?? WALLET_PILOT_ESTIMATE;
    let sellStep = 0;

    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      requests.push({ method, url, headers: hdrs, body });

      if (u.pathname === `/v3/wallets/${USER}`) {
        return Response.json({
          wallet: USER,
          tradingWallet: TRADING,
          ready: opts.polyNext !== 'setup',
          next: opts.polyNext ?? null,
          balance: '100',
          venues: {
            polymarket: {
              ready: opts.polyNext !== 'setup',
              next: opts.polyNext ?? null,
              balance: '100',
              currency: 'pUSD',
              tradingWallet: TRADING,
            },
            predictfun: { ready: true, next: null, balance: '100', currency: 'USDT' },
          },
        });
      }
      if (u.pathname.toLowerCase() === `/v3/wallets/${USER.toLowerCase()}/route-quote`) {
        const isSell = body?.side === 'sell';
        const quote: WalletRoute = isSell
          ? {
              linkId: LINK.id,
              linkTitle: LINK.title,
              side: 'sell',
              isFullClose: true,
              requested: body.size,
              planned: body.size,
              unfilled: '0',
              blendedEffective: '0.6',
              feeBillingMode: 'sor_active',
              feeBillingScope: 'route_parent',
              sorFeeEstimate: {
                ...estimate,
                estimatedSavingsUsd: '0.000000',
                estimatedSavingsBps: '0',
                estimatedPartnerFeeUsd: '0.000000',
                estimatedTotalFeeUsd: estimate.estimatedKairosFeeUsd,
                isFullClose: true,
              },
              legs: [
                {
                  venue: 'polymarket',
                  market: 'polymarket:0xcondsor',
                  outcome: 'Yes',
                  price: '0.6',
                  size: body.size,
                  estGrossProceeds: '6',
                  estFee: '0',
                  estNetProceeds: '6',
                  effectiveLimit: '0.6',
                  timeInForce: 'FAK',
                },
              ],
            }
          : {
              linkId: LINK.id,
              linkTitle: LINK.title,
              side: 'buy',
              requested: body.size,
              planned: body.size,
              unfilled: '0',
              blendedEffective: estimate.estimatedFillPrice,
              feeBillingMode: 'sor_active',
              feeBillingScope: 'route_parent',
              sorFeeEstimate: estimate,
              legs: [
                {
                  venue: 'polymarket',
                  market: 'polymarket:0xcondsor',
                  outcome: 'Yes',
                  price: estimate.estimatedFillPrice,
                  size: body.size,
                  delivered: body.size,
                  estCost: String(Number(estimate.estimatedFillPrice) * Number(body.size)),
                  estFee: '0',
                  effectiveLimit: estimate.estimatedFillPrice,
                  timeInForce: 'FAK',
                },
              ],
            };
        if (body.funding)
          quote.funding = {
            sourceVenue: 'polymarket',
            estimatedTradingCost: '4',
            estimatedCostIncludingBridge: '4',
            bridges: [],
          };
        return Response.json(quote);
      }
      if (u.pathname === '/v3/fees') {
        return Response.json({
          venues: [],
          unifiedOwedMicroUsd: opts.delayedDebt && feeReads++ === 0 ? '0' : unifiedOwed,
          availableRails: ['polygon:pusd', 'bsc:usdt', 'arbitrum:usdc', 'base:usdc'],
          ...(settlement ? { unifiedSettlement: settlement } : {}),
        });
      }
      if (u.pathname === '/v3/fees/settlements' && method === 'POST') {
        if (BigInt(unifiedOwed) <= 0n) {
          return Response.json({ error: 'this wallet has no unpaid SOR fees' }, { status: 409 });
        }
        settlement = unifiedSettlementFor(body.rail as DirectUnifiedFeeRail, opts.changedDebt ? '2000000' : unifiedOwed);
        return Response.json(settlement);
      }
      if (u.pathname === `/v3/fees/settlements/${SETTLEMENT_ID}` && method === 'GET') {
        return Response.json(settlement ?? { error: 'fee settlement not found' }, { status: settlement ? 200 : 404 });
      }
      if (u.pathname === `/v3/fees/settlements/${SETTLEMENT_ID}/answer` && method === 'POST') {
        if (opts.answerExpired) {
          return Response.json({ error: 'this fee settlement has expired; open a new settlement' }, { status: 409 });
        }
        if (settlement) {
          settlement = { ...settlement, status: 'confirmed', walletRequest: null, transactionHash: `0x${'ab'.repeat(32)}` };
          unifiedOwed = '0';
        }
        return Response.json(settlement);
      }
      if (u.pathname.includes('/v1/markets/polymarket/99') || u.pathname.includes('/v1/markets/polymarket/0xcondsor')) {
        return Response.json({
          market_id: '99',
          condition_id: '0xcondsor',
          status: 'open',
          tick_size: 0.01,
          outcomes: [
            { outcome: 'Yes', token_id: '1001' },
            { outcome: 'No', token_id: '1002' },
          ],
        });
      }
      if (u.pathname.includes('/v1/markets/predictfun/88')) {
        if (opts.match === 'missingDetail') return Response.json({}, { status: 503 });
        return Response.json({
          market_id: '88',
          condition_id: '0xpfsor',
          raw: { fee_rate_bps: 200 },
          status: 'open',
          tick_size: 0.01,
          outcomes: [
            { outcome: 'Yes', token_id: '2001' },
            { outcome: 'No', token_id: '2002' },
          ],
        });
      }
      if (u.pathname.includes('/v1/marks')) return Response.json({ marks: [] });
      if (u.pathname.includes('/market-links/lookup')) {
        if (!opts.match) return Response.json({ links: { 'polymarket:99': LINK } });
        const ref = 'polymarket:0xcondsor';
        if (u.searchParams.get('markets') !== ref || opts.match === 'unmatched') return Response.json({ links: {} });
        const primary = { ...LINK.venues[0], tokenIdYes: opts.match === 'wrongToken' ? 'unrelated' : '1001' };
        const other = opts.match === 'listedOnly' ? { provider: 'kalshi', marketId: 'K', executable: false } : LINK.venues[1];
        return Response.json({ links: { [ref]: { ...LINK, venues: [primary, other] } } });
      }
      if (u.pathname.includes('/api/markets/discover')) return Response.json({ markets: [] });
      if (u.pathname === '/v3/actions' && method === 'POST') {
        const action = body.action as { type: string; side?: string; size?: string };
        if (action.type === 'login') {
          return Response.json({
            id: 'login',
            type: 'login',
            status: 'needs_signature',
            request: { method: 'personal_sign', params: [stringToHex(siwe), USER] },
            description: 'Sign in',
            result: null,
            error: null,
          });
        }
        if (
          opts.blockPerpsWithUnifiedFee &&
          (action.type === 'perpOrder' || action.type === 'perpDeposit' || action.type === 'perpWithdraw')
        ) {
          return Response.json(
            {
              error: 'unpaid SOR trading fees must be settled before the next trade',
              code: 'FEE_SETTLEMENT_REQUIRED',
              unifiedOwedMicroUsd: '10400000',
              thresholdMicroUsd: '10000000',
            },
            { status: 409 },
          );
        }
        if (opts.legFeeBlock && action.type === 'routedOrder') {
          return Response.json({
            id: 'blocked',
            type: 'routedOrder',
            status: 'failed',
            result: {
              routed: true,
              placed: 0,
              failed: 1,
              legs: [
                {
                  venue: 'polymarket',
                  market: 'polymarket:0xcondsor',
                  size: '10',
                  status: 'failed',
                  error: 'unpaid trading fees must be settled before the next trade',
                },
              ],
            },
          });
        }
        if (opts.blockBuysWithUnifiedFee && action.type === 'routedOrder' && action.side !== 'sell') {
          return Response.json(
            {
              error: 'unpaid SOR trading fees must be settled before the next trade',
              code: 'FEE_SETTLEMENT_REQUIRED',
              unifiedOwedMicroUsd: '10400000',
              thresholdMicroUsd: '10000000',
            },
            { status: 409 },
          );
        }
        if (action.type === 'routedOrder' && action.side === 'sell') {
          sellStep = 1;
          const route: WalletRoute = {
            linkId: LINK.id,
            side: 'sell',
            isFullClose: false,
            requested: '50',
            planned: '50',
            unfilled: '0',
            blendedEffective: '0.60',
            feeBillingMode: 'sor_active',
            feeBillingScope: 'route_parent',
            routeOrderId: ROUTE_ORDER_ID,
            sorFeeEstimate: estimate,
            legs: [
              {
                venue: 'polymarket',
                market: 'polymarket:0xcondsor',
                outcome: 'Yes',
                price: '0.62',
                size: '30',
                estGrossProceeds: '18.6',
                estFee: '0',
                estNetProceeds: '18.6',
                effectiveLimit: '0.62',
                timeInForce: 'FAK',
                routeOrderId: ROUTE_ORDER_ID,
                feeBillingScope: 'route_parent',
              },
              {
                venue: 'predictfun',
                market: 'predictfun:88',
                outcome: 'Yes',
                price: '0.58',
                size: '20',
                estGrossProceeds: '11.6',
                estFee: '0',
                estNetProceeds: '11.6',
                effectiveLimit: '0.58',
                timeInForce: 'FAK',
                routeOrderId: ROUTE_ORDER_ID,
                feeBillingScope: 'route_parent',
              },
            ],
          };
          return Response.json({
            id: 'route-sell-1',
            type: 'routed_order',
            status: 'needs_signature',
            venue: 'polymarket',
            chainId: '0x89',
            expiresAtMs: Date.now() + 60_000,
            request: { method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(polyOrder('30000000', '18600000', 1))] },
            description: 'Sell leg 1',
            route,
            leg: { index: 1, of: 2 },
            result: null,
            error: null,
          });
        }
        if (action.type === 'routedOrder') {
          const fillPrice = estimate.estimatedFillPrice;
          const sz = Number(action.size ?? '100');
          const costRaw = String(Math.round(Number(fillPrice) * sz * 1e6));
          const sharesRaw = String(Math.round(sz * 1e6));
          const route: WalletRoute = {
            linkId: LINK.id,
            linkTitle: LINK.title,
            side: 'buy',
            requested: String(sz),
            planned: String(sz),
            unfilled: '0',
            blendedEffective: fillPrice,
            feeBillingMode: 'sor_active',
            feeBillingScope: 'route_parent',
            routeOrderId: ROUTE_ORDER_ID,
            sorFeeEstimate: estimate,
            legs: [
              {
                venue: 'polymarket',
                market: 'polymarket:0xcondsor',
                outcome: 'Yes',
                price: fillPrice,
                size: String(sz),
                delivered: String(sz),
                estCost: String(Number(fillPrice) * sz),
                estFee: '0',
                effectiveLimit: fillPrice,
                timeInForce: 'FAK',
                routeOrderId: ROUTE_ORDER_ID,
                feeBillingScope: 'route_parent',
              },
            ],
          };
          return Response.json({
            id: 'route-buy-1',
            type: 'routed_order',
            status: 'needs_signature',
            venue: 'polymarket',
            chainId: '0x89',
            expiresAtMs: Date.now() + 60_000,
            request: { method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(polyOrder(costRaw, sharesRaw, 0))] },
            description: 'Buy leg 1',
            route,
            leg: { index: 1, of: 1 },
            result: null,
            error: null,
          });
        }
      }
      if (u.pathname === '/v3/actions/login') {
        return Response.json({
          id: 'login',
          type: 'login',
          status: 'done',
          request: null,
          description: null,
          result: { token: 'siwe-token-1', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
          error: null,
        });
      }
      if (u.pathname === '/v3/actions/route-buy-1') {
        // Post-fill: Enterprise SOR bills unified micro-USD fee (5 bps Kairos + 50% partner savings).
        unifiedOwed = String(Math.round(Number(estimate.estimatedTotalFeeUsd) * 1_000_000));
        return Response.json({
          id: 'route-buy-1',
          type: 'routed_order',
          status: 'done',
          request: null,
          description: null,
          error: null,
          result: {
            routed: true,
            side: 'buy',
            placed: 1,
            failed: 0,
            routeOrderId: ROUTE_ORDER_ID,
            feeBillingMode: 'sor_active',
            feeBillingScope: 'route_parent',
            sorFeeEstimate: estimate,
            legs: [
              {
                venue: 'polymarket',
                market: 'polymarket:0xcondsor',
                outcome: 'Yes',
                price: estimate.estimatedFillPrice,
                size: '100',
                status: 'placed',
                orderId: 'ord-1',
                order: {
                  orderId: 'ord-1',
                  status: 'matched',
                  venueOrderId: 'v-1',
                  filledSize: '100',
                  avgPrice: estimate.estimatedFillPrice,
                  final: true,
                  success: true,
                },
              },
            ],
          },
        });
      }
      if (u.pathname === '/v3/actions/route-sell-1') {
        if (sellStep === 1) {
          sellStep = 2;
          return Response.json({
            id: 'route-sell-1',
            type: 'routed_order',
            status: 'needs_signature',
            venue: 'predictfun',
            chainId: '0x38',
            expiresAtMs: Date.now() + 60_000,
            request: {
              method: 'eth_signTypedData_v4',
              params: [USER, JSON.stringify(pfOrder('20000000000000000000', '11600000000000000000', 1))],
            },
            description: 'Sell leg 2',
            route: {
              linkId: LINK.id,
              side: 'sell',
              isFullClose: false,
              requested: '50',
              planned: '50',
              unfilled: '0',
              blendedEffective: '0.60',
              feeBillingMode: 'sor_active',
              feeBillingScope: 'route_parent',
              routeOrderId: ROUTE_ORDER_ID,
              sorFeeEstimate: estimate,
              legs: [
                {
                  venue: 'polymarket',
                  market: 'polymarket:0xcondsor',
                  outcome: 'Yes',
                  price: '0.62',
                  size: '30',
                  estGrossProceeds: '18.6',
                  estFee: '0',
                  estNetProceeds: '18.6',
                  effectiveLimit: '0.62',
                  timeInForce: 'FAK',
                  routeOrderId: ROUTE_ORDER_ID,
                  feeBillingScope: 'route_parent',
                },
                {
                  venue: 'predictfun',
                  market: 'predictfun:88',
                  outcome: 'Yes',
                  price: '0.58',
                  size: '20',
                  estGrossProceeds: '11.6',
                  estFee: '0',
                  estNetProceeds: '11.6',
                  effectiveLimit: '0.58',
                  timeInForce: 'FAK',
                  routeOrderId: ROUTE_ORDER_ID,
                  feeBillingScope: 'route_parent',
                },
              ],
            },
            leg: { index: 2, of: 2 },
            result: null,
            error: null,
          });
        }
        return Response.json({
          id: 'route-sell-1',
          type: 'routed_order',
          status: 'done',
          request: null,
          description: null,
          error: null,
          result: {
            routed: true,
            side: 'sell',
            placed: 2,
            failed: 0,
            routeOrderId: ROUTE_ORDER_ID,
            feeBillingMode: 'sor_active',
            feeBillingScope: 'route_parent',
            sorFeeEstimate: estimate,
            legs: [
              {
                venue: 'polymarket',
                market: 'polymarket:0xcondsor',
                outcome: 'Yes',
                price: '0.62',
                size: '30',
                status: 'placed',
                orderId: 's-1',
                order: {
                  orderId: 's-1',
                  status: 'matched',
                  venueOrderId: 'vs-1',
                  filledSize: '30',
                  avgPrice: '0.62',
                  final: true,
                  success: true,
                },
              },
              {
                venue: 'predictfun',
                market: 'predictfun:88',
                outcome: 'Yes',
                price: '0.58',
                size: '20',
                status: 'placed',
                orderId: 's-2',
                order: {
                  orderId: 's-2',
                  status: 'matched',
                  venueOrderId: 'vs-2',
                  filledSize: '20',
                  avgPrice: '0.58',
                  final: true,
                  success: true,
                },
              },
            ],
          },
        });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const service = new WalletService({
      store: new MemoryStore(),
      session: new MemoryStore(),
      pbkdf2Iterations: 1000,
      fetchFn,
      autoSettleFees: opts.feeAutoTiming,
    });
    await service.createWallet({
      password: 'password123',
      mnemonic: 'test test test test test test test test test test test junk',
    });
    const settings = await service.getSettings();
    const polygon = settings.networks.find((n) => n.id === 'polygon');
    if (polygon) await service.upsertNetwork({ ...polygon, rpcUrl: 'http://127.0.0.1:1' });
    await service.updateSettings({
      apis: {
        ...settings.apis,
        kairosExecutionUrl: `https://${host}`,
        kairosDataUrl: 'https://staging-data.kairos.trade',
        kairosMarketDataUrl: 'https://staging-md.kairos.trade',
        kairosPartnerId: 'wallet-pilot',
      },
    });
    const accountId = (await service.getState()).accounts[0].id;
    return { service, accountId, requests };
  }

  const ticket = {
    outcome: 'Yes',
    size: '10',
    maxPrice: '0.45',
    funding: [
      {
        sourceChainId: '137',
        sourceToken: PUSD_ADDRESS.toLowerCase(),
        maxAmountRaw: '5000000',
        maxGasCostRaw: '0',
        slippageBps: 100,
      },
    ],
  };
  it.each(['listedOnly', 'missingDetail'] as const)(
    'tries funded SOR with one loaded venue and a condition-only match (%s)',
    async (match) => {
      const { service, accountId, requests } = await sorEnv({ match });
      await service.predictionFees(accountId);
      const view = await service.predictionAutoBridge(accountId, '99', { kind: 'indicative', input: ticket });
      expect(view?.route.legs).toHaveLength(1);
      expect(requests.filter((r) => r.url.endsWith('/route-quote')).map((r) => r.body)).toEqual([
        { ...ticket, market: 'polymarket:0xcondsor' },
      ]);
      expect(requests.some((r) => r.url.endsWith('/trade-plans/routed'))).toBe(false);
    },
  );
  it.each(['wrongToken', 'unmatched'] as const)('does not submit a quote for an unverified match (%s)', async (match) => {
    const { service, accountId, requests } = await sorEnv({ match });
    await expect(service.predictionAutoBridge(accountId, '99', { kind: 'indicative', input: ticket })).rejects.toThrow(
      /matched outcome/,
    );
    expect(requests.some((r) => r.url.endsWith('/route-quote'))).toBe(false);
  });
  it('previews buy and sell route-quotes with wallet-pilot headers even when only Predict.fun is set up', async () => {
    const { service, accountId, requests } = await sorEnv({ polyNext: 'setup' });
    const buyQuote = await service.predictionRouteQuote(accountId, {
      market: 'polymarket:0xcondsor',
      outcome: 'Yes',
      size: '100',
    });
    expect(buyQuote.feeBillingMode).toBe('sor_active');
    expect(buyQuote.feeBillingScope).toBe('route_parent');
    expect(buyQuote.sorFeeEstimate).toEqual(WALLET_PILOT_ESTIMATE);

    const quoteReq = requests.find((r) => r.url.includes('/route-quote'));
    expect(quoteReq?.headers['x-kairos-partner-id']).toBe('wallet-pilot');
    expect(quoteReq?.headers['x-kairos-wallet-api']).toBe('2');
    expect(quoteReq?.headers.authorization).toBe('SIWE siwe-token-1');

    const sellQuote = await service.predictionRouteQuote(accountId, {
      market: 'polymarket:0xcondsor',
      outcome: 'Yes',
      side: 'sell',
      size: '10',
    });
    expect(sellQuote.side).toBe('sell');
    expect(sellQuote.isFullClose).toBe(true);
    expect(sellQuote.sorFeeEstimate?.estimatedPartnerFeeUsd).toBe('0.000000');
  });

  it('executes an uncapped (>10% notional) SOR routed buy and automatically settles unified debt on Polygon', async () => {
    const { service, accountId, requests } = await sorEnv({
      sorEstimate: UNCAPPED_DEEP_SAVINGS_ESTIMATE,
      feeAutoTiming: { watchMs: [1], pollMs: 1, followMs: 50 },
    });
    const req: RoutedBuyRequest = {
      marketId: '99',
      outcome: 'Yes',
      legs: [{ key: '99', price: 0.01, size: 100 }],
      maxPrice: 0.02,
      maxSpend: 2,
      shares: 100,
    };
    const prepared = await service.predictionPrepareRoutedBuy(accountId, req);
    expect(prepared.kind).toBe('kairos');
    if (prepared.kind !== 'kairos') throw new Error('expected kairos route');
    expect(prepared.route.sorFeeEstimate).toEqual(UNCAPPED_DEEP_SAVINGS_ESTIMATE);
    expect(prepared.route.routeOrderId).toBe(ROUTE_ORDER_ID);

    const exec = await service.predictionExecuteRoutedBuy(accountId, prepared.id);
    expect(exec.filled).toBe(100);
    expect(exec.routeOrderId).toBe(ROUTE_ORDER_ID);
    expect(exec.feeBillingMode).toBe('sor_active');
    expect(exec.feeBillingScope).toBe('route_parent');
    expect(exec.sorFeeEstimate?.estimatedTotalFeeUsd).toBe('1.500500');

    await service.feesSettled();
    expect(requests.filter((r) => r.url.endsWith('/v3/fees/settlements'))).toHaveLength(1);
    const createCall = requests.find((r) => r.url.endsWith('/v3/fees/settlements') && r.method === 'POST');
    expect(createCall?.body).toEqual({ wallet: USER.toLowerCase(), rail: 'polygon:pusd' });
    const answerCall = requests.find((r) => r.url.endsWith(`/v3/fees/settlements/${SETTLEMENT_ID}/answer`));
    expect((answerCall?.body as { signature?: string })?.signature).toMatch(/^0x[0-9a-f]+$/i);

    const summaryAfter = await service.predictionFees(accountId);
    expect(summaryAfter.unifiedOwedMicroUsd).toBe('0');
  });

  it('keeps an exact 7¢ sell limit less a 2% venue fee at 0.0686', async () => {
    const { service, accountId, requests } = await sorEnv();
    await service.predictionPrepareRoutedSell(accountId, {
      marketId: '99',
      outcome: 'Yes',
      legs: [{ key: 'predictfun:88', price: 0.07, size: 50 }],
      shares: 50,
    });
    expect(
      requests.find(
        (r) => r.url.endsWith('/v3/actions') && (r.body as { action?: { type: string } }).action?.type === 'routedOrder',
      )?.body,
    ).toMatchObject({ action: { maxPrice: '0.0686' } });
  });

  it('prepares and executes a multi-venue routed sell (Polymarket + Predict.fun) with Enterprise SOR metadata', async () => {
    const { service, accountId, requests } = await sorEnv();
    const req: RoutedSellRequest = {
      marketId: '99',
      outcome: 'Yes',
      legs: [
        { key: '99', price: 0.62, size: 30 },
        { key: 'predictfun:88', price: 0.58, size: 20 },
      ],
      shares: 50,
    };
    const prepared = await service.predictionPrepareRoutedSell(accountId, req);
    expect(prepared.kind).toBe('kairos');
    if (prepared.kind !== 'kairos') throw new Error('expected kairos route');
    expect(prepared.route.side).toBe('sell');
    expect(prepared.route.sorFeeEstimate).toEqual(WALLET_PILOT_ESTIMATE);

    const startCall = requests.find(
      (r) => r.url.endsWith('/v3/actions') && (r.body as { action?: { type: string } }).action?.type === 'routedOrder',
    );
    expect((startCall?.body as { action?: { side?: string } }).action?.side).toBe('sell');

    // 58¢ gross less 2% of min(58¢, 42¢) is 57.16¢ net.
    expect(startCall?.body).toMatchObject({ action: { maxPrice: '0.5716' } });
    const exec = await service.predictionExecuteRoutedSell(accountId, prepared.id);
    expect(exec.side).toBe('sell');
    expect(exec.filled).toBe(50);
    expect(exec.legs).toHaveLength(2);
    expect(exec.routeOrderId).toBe(ROUTE_ORDER_ID);
  });

  it.each([
    { debt: '10000', changedDebt: false, answers: 1, opened: 1 },
    { debt: '10000', changedDebt: true, answers: 0, opened: 1 },
    { debt: '100000001', changedDebt: false, answers: 0, opened: 0 },
    { debt: '-5', changedDebt: false, answers: 0, opened: 0 },
  ])(
    'handles delayed SOR balance $debt after a refused leg without repeating the trade (changed=$changedDebt)',
    async ({ debt, changedDebt, answers, opened }) => {
      const { service, accountId, requests } = await sorEnv({
        unifiedOwedMicroUsd: debt,
        legFeeBlock: true,
        changedDebt,
        delayedDebt: true,
        feeAutoTiming: { watchMs: [1, 1], pollMs: 1, followMs: 10 },
      });
      const result = await service.predictionPrepareRoutedBuy(accountId, {
        marketId: '99',
        outcome: 'Yes',
        legs: [{ key: '99', price: 0.4, size: 100 }],
        maxPrice: 0.45,
        maxSpend: 45,
        shares: 100,
      });
      expect(result.kind).toBe('failed');
      await service.feesSettled();
      expect(requests.filter((r) => r.url.endsWith('/v3/fees/settlements'))).toHaveLength(opened);
      expect(requests.filter((r) => r.url.endsWith('/answer') && r.url.includes('/fees/'))).toHaveLength(answers);
      expect(requests.filter((r) => (r.body as { action?: { type: string } })?.action?.type === 'routedOrder')).toHaveLength(1);
    },
  );

  it('checks outstanding debt on return only with a current session and follows a single payment', async () => {
    const { service, accountId, requests } = await sorEnv({
      unifiedOwedMicroUsd: '21000',
      feeAutoTiming: { watchMs: [1], pollMs: 1, followMs: 10 },
    });
    await service.predictionResumeFees(accountId);
    expect(requests).toHaveLength(0);
    await service.predictionFees(accountId);
    expect(requests.some((r) => r.url.endsWith('/v3/fees/settlements'))).toBe(false);
    await Promise.all([service.predictionResumeFees(accountId), service.predictionResumeFees(accountId)]);
    await service.feesSettled();
    expect(requests.filter((r) => r.url.endsWith('/v3/fees/settlements'))).toHaveLength(1);
    expect((await service.predictionFees(accountId)).unifiedOwedMicroUsd).toBe('0');
  });

  it.each(['10000000000000', '500000000000001'])(
    'uses available BNB collateral only within its gas limit (%s wei)',
    async (gasMaxWei) => {
      const { service, accountId } = await sorEnv({
        polyNext: 'setup',
        unifiedOwedMicroUsd: '21000',
        feeAutoTiming: { watchMs: [], pollMs: 1, followMs: 10 },
      });
      await service.predictionFees(accountId);
      const settlement = unifiedSettlementFor('bsc:usdt', '21000');
      const open = vi.spyOn(service, 'predictionFeeOpen').mockResolvedValue({
        kind: 'review',
        review: { settlement, kind: 'transaction', resuming: false, gasBalanceWei: '1000000000000000', gasMaxWei },
      });
      const pay = vi.spyOn(service, 'predictionFeePay').mockResolvedValue({ ...settlement, status: 'confirmed' });
      await service.predictionResumeFees(accountId);
      await service.feesSettled();
      expect(open).toHaveBeenCalledExactlyOnceWith(accountId, 'bsc:usdt');
      if (BigInt(gasMaxWei) > 500000000000000n) expect(pay).not.toHaveBeenCalled();
      else
        expect(pay).toHaveBeenCalledExactlyOnceWith(
          accountId,
          expect.objectContaining({ rail: 'bsc:usdt', amountRaw: '21000000000000000', gasMaxWei }),
        );
    },
  );

  it('keeps the regular build from automatically paying unified debt even with staging URLs', async () => {
    build.STAGING_BUILD = false;
    try {
      const { service, accountId, requests } = await sorEnv({
        unifiedOwedMicroUsd: '21000',
        feeAutoTiming: { watchMs: [1], pollMs: 1, followMs: 10 },
      });
      await service.predictionFees(accountId);
      await service.predictionResumeFees(accountId);
      await service.feesSettled();
      expect(requests.some((r) => r.url.endsWith('/v3/fees/settlements'))).toBe(false);
    } finally {
      build.STAGING_BUILD = true;
    }
  });

  it('surfaces unified 409 FEE_SETTLEMENT_REQUIRED on routed buys and perps actions, and handles expired unified answers', async () => {
    const { service, accountId } = await sorEnv({
      unifiedOwedMicroUsd: '10400000',
      blockBuysWithUnifiedFee: true,
      blockPerpsWithUnifiedFee: true,
      answerExpired: true,
    });
    const buyErr = await service
      .predictionPrepareRoutedBuy(accountId, {
        marketId: '99',
        outcome: 'Yes',
        legs: [{ key: '99', price: 0.4, size: 100 }],
        maxPrice: 0.45,
        maxSpend: 45,
        shares: 100,
      })
      .catch((e: unknown) => e);
    expect(buyErr).toBeInstanceOf(PredictionOrderError);
    expect((buyErr as PredictionOrderError).code).toBe('FEE_SETTLEMENT_REQUIRED');
    expect((buyErr as PredictionOrderError).fee).toEqual({
      unified: true,
      unifiedOwedMicroUsd: '10400000',
      thresholdMicroUsd: '10000000',
    });

    const perpErr = await service
      .perpOrder(accountId, {
        venue: 'polymarket_perps',
        instrument: 'BTC-USD',
        side: 'buy',
        orderType: 'market',
        price: '95000',
        quantity: '0.001',
      })
      .catch((e: unknown) => e);
    expect(perpErr).toBeInstanceOf(PredictionOrderError);
    expect((perpErr as PredictionOrderError).code).toBe('FEE_SETTLEMENT_REQUIRED');
    expect((perpErr as PredictionOrderError).fee?.unified).toBe(true);

    // Opening unified settlement on polygon:pusd and answering after 409 expired returns expired status cleanly.
    const opened = await service.predictionFeeOpen(accountId, 'polygon:pusd');
    expect(opened.kind).toBe('review');
    if (opened.kind !== 'review') throw new Error('expected review');
    const paid = await service.predictionFeePay(accountId, {
      id: opened.review.settlement.id,
      rail: 'polygon:pusd',
      amountRaw: opened.review.settlement.amountRaw,
      treasury: opened.review.settlement.treasury,
    });
    expect(paid.status).toBe('expired');
    expect(paid.failure).toMatch(/expired/i);
  });
});
