import { runAction } from '../../src/core/predictions/client';
import { RequestTimeoutError } from '../../src/core/http';
import { expect, it } from 'vitest';
import { messageArgs } from '../../src/ui/lib/api';
import { WalletService } from '../../src/core/wallet/service';
import { HL_UNIFIED } from '../../src/core/predictions/verify';

it('pauses at the exact HL step and rejects reusing approval later in the order', async () => {
  const step = { request: { method: 'eth_signTypedData_v4', params: ['wallet', { primaryType: HL_UNIFIED }] } };
  const pending = {
    accountId: 'account',
    executionUrl: 'mock',
    market: { venue: 'hyperliquid' },
    order: { market: 'hyperliquid:123' },
    step: {},
    expiresAtMs: Date.now() + 60000,
  };
  // Exercise the real pending-order state machine without a wallet, network or signer.
  const service = Object.assign(Object.create(WalletService.prototype), {
    kairosConfig: async () => ({ executionUrl: 'mock' }),
    pendingOrders: new Map([['id', pending]]),
    explainOrderError: (_id: string, _market: unknown, error: unknown) => error,
    runPredictionAction: async (
      _id: string,
      _action: unknown,
      _token: unknown,
      _route: unknown,
      options: { approveUnifiedOrder: (s: unknown) => void },
    ) => {
      options.approveUnifiedOrder(step);
      options.approveUnifiedOrder({ ...step });
    },
  }) as WalletService;
  const review = { kind: 'review', reason: 'unified', quote: { id: 'id', unifiedRequired: true } };
  await expect(service.predictionConfirmOrder('account', 'id', undefined, true)).resolves.toMatchObject(review);
  expect(pending.step).toBe(step);
  await expect(service.predictionConfirmOrder('account', 'id')).resolves.toMatchObject(review);
  // Chrome serializes a missing fee between the order ID and the approval as null.
  const args = JSON.parse(JSON.stringify(messageArgs(['account', 'id', undefined, true]))) as Parameters<
    WalletService['predictionConfirmOrder']
  >;
  expect(args[2]).toBeNull();
  const fee = { assetKey: 'hl:usdc', decimals: 6, kairosFee: '0.01', partnerFee: '0', totalFee: '0.01' };
  Object.assign(pending, { shownFee: fee });
  await expect(service.predictionConfirmOrder(...args)).resolves.toMatchObject({
    kind: 'review',
    reason: 'fee-changed',
    quote: { estimatedFee: fee },
  });
  Object.assign(pending, { shownFee: undefined });
  await expect(service.predictionConfirmOrder(...args)).rejects.toThrow('duplicate HL');
});

it.each(['done', 'needs_signature', 'other-id', 'offline', 'working'])(
  'reads back an HL timeout without replaying the answer (%s)',
  async (status) => {
    const calls: string[] = [];
    let answers = 0;
    const cfg = { executionUrl: 'https://exec.test', partnerId: 'test', dataUrl: '', marketDataUrl: '' };
    const initialStep = {
      id: 'a',
      type: 'order',
      status: 'needs_signature',
      request: null,
      result: null,
      description: null,
      error: null,
    } as const;
    const run = runAction(
      cfg,
      'wallet',
      { type: 'order', market: 'hyperliquid:1', outcome: 'GB', price: '0.89', size: '16', side: 'buy' },
      {
        initialStep,
        pollIntervalMs: 0,
        answer: async () => {
          answers++;
          return { result: 'mock' };
        },
        fetchFn: async (url, init) => {
          calls.push((init?.method ?? 'GET') + ' ' + url);
          if (init?.method === 'POST') throw new DOMException('timed out', 'AbortError');
          if (status === 'offline') throw new Error('offline');
          return Response.json({
            ...initialStep,
            id: status === 'other-id' ? 'b' : 'a',
            status: status === 'other-id' ? 'done' : status === 'done' && calls.length === 2 ? 'working' : status,
            result: { filledSize: '16' },
          });
        },
      },
    );
    if (status === 'done') await expect(run).resolves.toEqual({ filledSize: '16' });
    else await expect(run).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(answers).toBe(1);
    expect(calls).toEqual([
      'POST https://exec.test/v3/actions/a',
      ...Array(status === 'working' ? 3 : status === 'done' ? 2 : 1).fill('GET https://exec.test/v3/actions/a'),
    ]);
  },
);

it('retires the HL review when setup times out before an order signature', async () => {
  const pendingOrders = new Map([
    [
      'id',
      { accountId: 'acct', executionUrl: 'mock', market: { venue: 'hyperliquid' }, order: {}, expiresAtMs: Date.now() + 60000 },
    ],
  ]);
  const service = Object.assign(Object.create(WalletService.prototype), {
    kairosConfig: async () => ({ executionUrl: 'mock' }),
    pendingOrders,
    runPredictionAction: async () => {
      throw new RequestTimeoutError('timeout');
    },
  }) as WalletService;
  await expect(service.predictionConfirmOrder('acct', 'id')).rejects.toMatchObject({ code: 'ORDER_OUTCOME_UNKNOWN' });
  expect(pendingOrders.size).toBe(0);
});

it('preserves five decimals on HL quotes and rejects finer prices without changing other venues', async () => {
  const market = {
    venue: 'hyperliquid',
    status: 'open',
    venueMarketId: '1',
    tickSize: 0.0001,
    tokens: [{ outcome: 'GB', tokenId: '1' }],
  };
  const service = Object.assign(Object.create(WalletService.prototype), {
    predictionMarket: async () => market,
    predictionStatus: async () => ({ venues: { hyperliquid: {} } }),
    quoteOrder: async (_id: string, _market: unknown, order: unknown) => order,
  }) as WalletService;
  const quote = (price: string) =>
    service.predictionQuoteOrder('acct', { marketId: 'hyperliquid:1', outcome: 'GB', side: 'sell', size: '16', price });
  await expect(quote('0.89334')).resolves.toMatchObject({ price: '0.89334', size: '16' });
  await expect(quote('0.893345')).rejects.toThrow('multiple of 0.00001');
  market.venue = 'polymarket';
  await expect(quote('0.89334')).rejects.toThrow('multiple of 0.0001');
});
