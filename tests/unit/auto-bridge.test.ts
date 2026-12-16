import { toFunctionSelector, zeroAddress } from 'viem';
import { describe, it, expect, vi } from 'vitest';
import { type FundingPlan, type TradePlanWalletRequest } from '@kairos.trade/sdk';
import { MemoryStore } from '../../src/core/storage';
import { WalletService } from '../../src/core/wallet/service';
import { BATCH_TYPES } from '../../src/core/predictions/fees';
import {
  canonical,
  consent,
  digest,
  donors,
  manifestHash,
  reviewRoute,
  validateInput,
  validateQuote,
  verifyFundingRequests,
  type BridgePlan,
  type BridgeRecord,
  type BridgeRoute,
} from '../../src/core/predictions/autoBridge';
import type { SorFeeEstimate, WalletRoute } from '../../src/core/predictions/types';
vi.mock('../../src/shared/build', () => ({ STAGING_BUILD: true, BUILD_ID: 'test' }));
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
const wallet = '0x' + '1'.repeat(40),
  holder = '0x' + '2'.repeat(40),
  recipient = '0x' + '3'.repeat(40);
const audience = 'https://staging-execution.kairos.trade',
  partner = 'wallet-pilot';
const input = {
  outcome: 'Yes',
  size: '100',
  maxPrice: '0.5',
  funding: [
    { sourceChainId: '137', sourceToken: donors[0].token, maxAmountRaw: '21000000', maxGasCostRaw: '0', slippageBps: 100 },
  ],
};
const market = 'hyperliquid:7';
const ctx = {
  markets: [
    { venue: 'hyperliquid', market, outcome: 'Yes', tokenId: '#70' },
    { venue: 'predictfun', market: 'predictfun:8', outcome: 'Yes', tokenId: '8' },
  ],
  maxPrice: 0.5,
  maxSpend: 50,
  maxShares: 100,
};
const route: WalletRoute = {
  feeBillingMode: 'sor_active',
  feeBillingScope: 'route_parent',
  routeOrderId: 'parent',
  sorFeeEstimate: WALLET_PILOT_ESTIMATE,
  legs: [
    { venue: 'hyperliquid', market, outcome: 'Yes', price: '0.4', size: '50' },
    { venue: 'predictfun', market: 'predictfun:8', outcome: 'Yes', price: '0.4', size: '50' },
  ],
  funding: {
    sourceVenue: 'polymarket',
    estimatedTradingCost: '40',
    estimatedCostIncludingBridge: '40.1',
    bridges: [
      {
        sourceVenue: 'polymarket',
        destinationVenue: 'hyperliquid',
        provider: 'relay',
        requiredArrival: '20',
        guaranteedArrival: '20',
        sourceDebit: '20.1',
        providerFeeUsd: '0.1',
        originGasUsd: '0',
      },
    ],
  },
};
function request(purpose: string, doc: unknown, chainId: number) {
  const request = { method: 'eth_signTypedData_v4', params: [wallet, canonical(doc)] };
  return {
    id: purpose,
    purpose,
    signer: wallet,
    kind: 'signature',
    chainId: String(chainId),
    request,
    requestHash: digest(request),
    collectAfter: [],
    executeAfter: [],
    status: 'ready',
    actionable: true,
  } as TradePlanWalletRequest;
}
function fixture() {
  const tradeSubmitBefore = new Date(Date.now() + 200000).toISOString();
  const body = { ...input, market, wallet, tradeSubmitBefore };
  const record: BridgeRecord = { key: 'key', body, outcome: 'Yes', attempted: false, pins: [], txs: {} };
  const order = {
    market,
    outcome: '#70',
    side: 'buy',
    price: '0.4',
    size: '50',
    timeInForce: 'FAK',
    postOnly: false,
    clientOrderId: 'mock',
  };
  const trade = request(
    'trade',
    {
      domain: { name: 'Kairos', version: '1', chainId: 42161 },
      primaryType: 'PlaceOrder',
      types: {
        PlaceOrder: 'wallet market outcome side price size timeInForce postOnly action expiresAt'
          .split(' ')
          .map((name) => ({ name, type: 'string' })),
      },
      message: { ...order, wallet, action: 'test', expiresAt: Math.floor(Date.parse(tradeSubmitBefore) / 1000) },
    },
    42161,
  );
  const collateral = { kind: 'hypercore', environment: 'mainnet', ledger: 'spot', token: 'USDC' };
  const funding = {
    sourceChainId: '137',
    sourceToken: donors[0].token,
    sourceDecimals: 6,
    amountInRaw: '20100000',
    maxAmountRaw: '21000000',
    maxGasCostRaw: '0',
    slippageBps: 100,
    recipient: wallet,
    refundRecipient: holder,
    destination: collateral,
    destinationDecimals: 6,
    minimumArrivalRaw: '20000000',
    expectedArrivalRaw: '20000000',
    requiredArrivalRaw: '20000000',
    fundingSubmitBefore: tradeSubmitBefore,
  };
  const batch = request(
    'funding',
    {
      primaryType: 'Batch',
      domain: { name: 'DepositWallet', version: '1', chainId: 137, verifyingContract: holder },
      types: {
        ...BATCH_TYPES,
        EIP712Domain: ['name:string', 'version:string', 'chainId:uint256', 'verifyingContract:address'].map((s) => {
          const [name, type] = s.split(':');
          return { name, type };
        }),
      },
      message: {
        wallet: holder,
        nonce: '1',
        deadline: Math.floor(Date.parse(tradeSubmitBefore) / 1000) + 100,
        calls: [
          {
            target: donors[0].token,
            value: '0',
            data:
              '0xa9059cbb' + recipient.slice(2).padStart(64, '0') + BigInt(funding.amountInRaw).toString(16).padStart(64, '0'),
          },
        ],
      },
    },
    137,
  );
  const p = {
    contractVersion: 1,
    id: 'root',
    wallet,
    tradingWallet: wallet,
    partnerId: partner,
    audience,
    submission: { funding: 'kairos', trade: 'kairos' },
    status: 'needs_signatures',
    venue: 'hyperliquid',
    order,
    tradeBudget: {
      decimals: 6,
      collateral,
      notionalRaw: '20000000',
      maxCollateralFeeRaw: '0',
      maxDebitRaw: '20000000',
      existingSpendableRaw: '0',
    },
    funding,
    requests: [batch, trade],
    execution: { committed: false },
    tradeSubmitBefore,
    executeBefore: tradeSubmitBefore,
  } as unknown as BridgePlan;
  p.planHash = manifestHash(p);
  p.requests.unshift(request('plan', consent(p), 42161));
  const result: BridgeRoute = {
    routeId: 'root',
    route: structuredClone(route),
    legs: [
      { index: 0, plan: p },
      { index: 1, status: 'waiting_for_prior_funding' },
    ],
  };
  return { record, result, p, batch, body };
}
describe('auto-bridge', () => {
  it('only previews inline with a current session and preserves server exclusions on failure', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: 'No route', route: { notes: ['predictfun: not available right now — leg excluded'] } }),
          { status: 422 },
        ),
    );
    const session = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue({ token: 'mock', expiresAt: new Date(Date.now() + 120000).toISOString() });
    const service = Object.assign(new WalletService({ store: new MemoryStore(), fetchFn }), {
      kairosConfig: async () => ({ partnerId: partner, executionUrl: audience }),
      predictionAccount: async () => ({ evmAddress: wallet }),
      resolveRoutedBuy: async () => ({
        ctx,
        action: { market, outcome: 'Yes' },
        linked: true,
        legs: [{ market: { status: 'open' } }],
      }),
      kairosCredentials: session,
    }) as unknown as WalletService;
    const command = { kind: 'indicative' as const, input };
    expect(await service.predictionAutoBridge('a', market, command)).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
    await expect(service.predictionAutoBridge('a', market, command)).rejects.toThrow('predictfun: not available right now');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledWith(
      audience + '/v3/wallets/' + wallet + '/route-quote',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ market, outcome: 'Yes', size: input.size, maxPrice: input.maxPrice, funding: input.funding }),
      }),
    );
  });
  it('reviews a gasless Polygon to HyperCore buy with a waiting sibling and preserves the reviewed manifest', () => {
    const { record, result, p } = fixture();
    const v = reviewRoute(record, result, ctx, partner, holder);
    expect(v.destinations).toEqual([recipient]);
    expect(v.review).toBeTruthy();
    p.execution.committed = true;
    p.status = 'funding_pending';
    record.attempted = true;
    expect(reviewRoute(record, result, ctx, partner, holder)).toMatchObject({ canDismiss: false, review: undefined });
    result.route.legs[0].price = '0.41';
    expect(() => reviewRoute(record, result, ctx, partner, holder)).toThrow(/route changed/);
  });
  it('refuses a bridge premium above the executable leg price even when the blended quote fits', () => {
    const { record, result } = fixture();
    record.body.maxPrice = '0.4015';
    expect(() => reviewRoute(record, result, ctx, partner, holder)).toThrow(/trade and bridge/);
  });
  it('rejects a substituted batch, changed request, and cap violations', () => {
    const { record, result, p, batch } = fixture();
    expect(() => verifyFundingRequests([batch], { ...p.funding!, amountInRaw: '1' }, wallet, holder)).toThrow(/amount/);
    record.body.funding = [{ ...input.funding[0], maxAmountRaw: '20000000' }];
    expect(() => reviewRoute(record, result, ctx, partner, holder)).toThrow(/cap/);
    batch.request.params[1] = String(batch.request.params[1]).replace(recipient.slice(2), wallet.slice(2));
    expect(() => reviewRoute(record, result, ctx, partner, holder)).toThrow(/signature request/);
  });
  it('refuses missing SOR terms, high bridge cost and missing BNB gas', () => {
    expect(() => validateQuote({ ...route, sorFeeEstimate: null }, input, ctx)).toThrow(/SOR/);
    expect(() =>
      validateQuote({ ...route, funding: { ...route.funding!, estimatedCostIncludingBridge: '51' } }, input, ctx),
    ).toThrow(/price/);
    expect(() =>
      validateInput({ ...input, funding: [{ ...input.funding[0], sourceChainId: '56', sourceToken: donors[1].token }] }),
    ).toThrow(/gas/);
  });
  it('checks the Relay deposit contract, amount and network fee before a client transaction', () => {
    const target = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
    const data = '0xe8017952' + [wallet.slice(2), donors[1].token.slice(2), 'ff', '1'].map((s) => s.padStart(64, '0')).join('');
    const tx = {
      from: wallet,
      to: target,
      data,
      chainId: '0x38',
      value: '0x0',
      gas: '0x10',
      maxFeePerGas: '0x2',
      maxPriorityFeePerGas: '0x1',
      nonce: '0x1',
    };
    const r = { kind: 'transaction', chainId: '0x38', request: { params: [tx] } } as unknown as TradePlanWalletRequest;
    const f = { sourceChainId: '56', sourceToken: donors[1].token, amountInRaw: '255', maxGasCostRaw: '32' } as FundingPlan;
    expect(verifyFundingRequests([r], f, wallet, wallet)).toBe(target);
    expect(() => verifyFundingRequests([r], { ...f, maxGasCostRaw: '31' }, wallet, wallet)).toThrow(/gas/);
    tx.to = recipient;
    expect(() => verifyFundingRequests([r], f, wallet, wallet)).toThrow(/deposit/);
  });
  it('matches the exact Across approval, store order and nonce sequence', () => {
    const adapter = '0xc3c54deb984e847949cb0400e0bada8103e1f069',
      token = donors[1].token;
    const id = '0x' + '4'.repeat(64);
    const encode = (v: string) => v.slice(2).padStart(64, '0');
    const calls = [
      { to: token, data: '0x095ea7b3' + encode(adapter) + encode('0xff') },
      { to: adapter, data: toFunctionSelector('store(bytes32,address,uint256)') + encode(id) + encode(token) + encode('0xff') },
    ];
    const rs = calls.map((call, i) => ({
      kind: 'transaction',
      id: String(i),
      executeAfter: i ? ['0'] : [],
      chainId: '0x38',
      request: {
        params: [
          {
            ...call,
            from: wallet,
            chainId: '0x38',
            value: '0x0',
            gas: '0x10',
            maxFeePerGas: '0x2',
            maxPriorityFeePerGas: '0x1',
            nonce: '0x' + i,
          },
        ],
      },
    })) as unknown as TradePlanWalletRequest[];
    const f = {
      quoteId: 'wallet-funding-across:mock',
      providerRequestId: id,
      sourceChainId: '56',
      sourceToken: token,
      amountInRaw: '255',
      maxGasCostRaw: '64',
    } as FundingPlan;
    expect(verifyFundingRequests(rs, f, wallet, wallet)).toBe(adapter);
    expect(() => verifyFundingRequests(rs, { ...f, providerRequestId: '0x' + '1'.repeat(64) }, wallet, wallet)).toThrow(
      /Across transfer/,
    );
  });
  it('binds a HyperCore spot send to its mapping and the fixed Relay address', () => {
    const types = (list: string) =>
      list.split(' ').map((field) => {
        const [name, type] = field.split(':');
        return { name, type };
      });
    const EIP712Domain = types('name:string version:string chainId:uint256 verifyingContract:address');
    const mapping = request(
      'funding',
      {
        primaryType: 'NonceMapping',
        domain: { name: 'RelayNonceMapping', version: '2', chainId: 1, verifyingContract: zeroAddress },
        types: { EIP712Domain, NonceMapping: types('chainId:string wallet:address depositor:address id:bytes32 nonce:uint256') },
        message: { wallet, depositor: wallet, id: '0x' + '1'.repeat(64), chainId: 'hyperliquid', nonce: '42' },
      },
      1,
    );
    const destination = '0x66cf0aace1b4e562593bec10ec7868fba9932224';
    const primaryType = 'HyperliquidTransaction:SpotSend';
    const send = (time: string) =>
      request(
        'funding',
        {
          primaryType,
          domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: zeroAddress },
          types: {
            EIP712Domain,
            [primaryType]: types('hyperliquidChain:string destination:string token:string amount:string time:uint64'),
          },
          message: { destination, time, amount: '5', token: 'USDC:' + donors[2].token, hyperliquidChain: 'Mainnet' },
        },
        42161,
      );
    const f = { sourceChainId: '1337', amountInRaw: '500000000' } as FundingPlan;
    expect(verifyFundingRequests([mapping, send('42')], f, wallet, wallet)).toBe(destination);
    expect(() => verifyFundingRequests([mapping, send('43')], f, wallet, wallet)).toThrow(/spot transfer/);
  });
  it('reconciles a lost execute response on the original plan and blocks a duplicate after restart', async () => {
    const store = new MemoryStore();
    const { result, p } = fixture();
    // All requests already accepted by the mock. No wallet signer or RPC is installed.
    p.status = 'ready_to_execute';
    for (const r of p.requests) {
      r.actionable = false;
      r.status = 'accepted';
    }
    let executions = 0;
    const mockRequest = vi.fn(
      async (_: string, method: string, path: string, opts: { body: { tradeSubmitBefore: string; answers?: unknown[] } }) => {
        expect(method).toBe('POST');
        if (path === '/v3/trade-plans/routed') {
          if (p.tradeSubmitBefore !== opts.body.tradeSubmitBefore) {
            p.tradeSubmitBefore = opts.body.tradeSubmitBefore;
            p.planHash = manifestHash(p);
            p.requests[0] = { ...request('plan', consent(p), 42161), actionable: false, status: 'accepted' };
          }
          return structuredClone(result);
        }
        expect(path).toBe('/v3/trade-plans/root/execute');
        expect(opts.body.answers).toEqual([]);
        executions++;
        p.execution.committed = true;
        p.status = 'funding_pending';
        throw new Error('lost execute response');
      },
    );
    const feeCheck = vi.fn().mockResolvedValue({ venues: [] });
    const worker = () =>
      Object.assign(new WalletService({ store, autoSettleFees: { watchMs: [], pollMs: 1, followMs: 10 } }), {
        isUnlocked: () => true,
        predictionFees: feeCheck,
        kairosConfig: async () => ({ partnerId: partner, executionUrl: audience }),
        predictionAccount: async () => ({ evmAddress: wallet }),
        resolveRoutedBuy: async () => ({
          ctx,
          action: { market, outcome: 'Yes' },
          linked: true,
          legs: [{ market: { status: 'open' } }],
        }),
        tradingWalletOf: async () => holder,
        predictionSdkContext: () => ({ request: mockRequest }),
      }) as unknown as WalletService;
    const first = await worker().predictionAutoBridge('a', market, { kind: 'prepare', input });
    const confirm = { kind: 'confirm' as const, review: first!.review! };
    expect(feeCheck).not.toHaveBeenCalled();
    const committing = worker();
    await expect(committing.predictionAutoBridge('a', market, confirm)).rejects.toThrow(/lost execute/);
    await committing.feesSettled();
    expect(feeCheck).toHaveBeenCalledExactlyOnceWith('a');
    await expect(worker().predictionAutoBridge('a', market, { kind: 'resume' })).resolves.toMatchObject({
      review: undefined,
      canDismiss: false,
    });
    await expect(worker().predictionAutoBridge('a', market, confirm)).rejects.toThrow(/route changed/);
    await expect(worker().predictionAutoBridge('a', market, { kind: 'dismiss' })).rejects.toThrow(/pending/);
    expect(executions).toBe(1);
  });
  it('resumes an ambiguous prepare after worker restart using the same body and idempotency header', async () => {
    const store = new MemoryStore(),
      calls: RequestInit[] = [];
    const service = () =>
      Object.assign(
        new WalletService({
          store,
          fetchFn: async (url, opts) => {
            expect(String(url)).toBe(audience + '/v3/trade-plans/routed');
            calls.push(opts!);
            throw new Error('lost response');
          },
        }),
        {
          kairosConfig: async () => ({ partnerId: partner, executionUrl: audience }),
          predictionAccount: async () => ({ evmAddress: wallet }),
          resolveRoutedBuy: async () => ({
            ctx,
            action: { market, outcome: 'Yes' },
            linked: true,
            legs: [{ market: { status: 'open' } }],
          }),
          tradingWalletOf: async () => holder,
          kairosRead: async (_: unknown, _fallback: unknown, fn: (cfg: unknown, address: string, session: string) => unknown) =>
            fn({}, wallet, 'mock'),
        },
      ) as unknown as WalletService;
    await expect(service().predictionAutoBridge('a', market, { kind: 'prepare', input })).rejects.toThrow();
    await expect(service().predictionAutoBridge('a', market, { kind: 'resume' })).rejects.toThrow();
    expect(calls).toHaveLength(2);
    const key = new Headers(calls[0].headers).get('idempotency-key');
    expect(key).toBeTruthy();
    expect(new Headers(calls[1].headers).get('idempotency-key')).toBe(key);
    expect(calls[0].body).toBe(calls[1].body);
    expect(JSON.parse(String(calls[0].body))).toEqual({ ...input, market, wallet, tradeSubmitBefore: expect.any(String) });
  });
});
