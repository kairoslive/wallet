import { expect, it } from 'vitest';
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
  await expect(service.predictionConfirmOrder('account', 'id', undefined, true)).rejects.toThrow('duplicate HL');
});
