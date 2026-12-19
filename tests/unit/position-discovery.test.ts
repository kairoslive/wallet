import { expect, it, vi } from 'vitest';
import { MemoryStore } from '../../src/core/storage';
import { WalletService } from '../../src/core/wallet/service';
import { POSITION_MANAGER_ADDRESS } from '../../src/core/predictions/verify';
import { HYPERLIQUID_INFO_URL } from '../../src/core/predictions/hyperliquid';
import { hlHoldings, missingHlHoldings } from '../../src/core/predictions/portfolio';

const read = vi.hoisted(() => vi.fn());
vi.mock('../../src/core/evm/client', async (original) => ({
  ...(await original<typeof import('../../src/core/evm/client')>()),
  publicClient: () => ({ readContract: read }),
}));

it('finds HL shares absent from orders alongside a Polymarket V2 fill with zero legacy balance', async () => {
  const token = ((1n << 248n) + 256n).toString();
  const wallet = '0x0000000000000000000000000000000000000001';
  const json = (data: unknown) => new Response(JSON.stringify(data));
  const fetchFn: typeof fetch = async (url, opts) => {
    if (String(url) === HYPERLIQUID_INFO_URL)
      return json({
        balances: [
          { coin: '+701', total: '42' },
          { coin: 'USDC', total: '14.67' },
        ],
      });
    if (String(url).includes('/markets/batch')) {
      const hl = JSON.parse(String(opts?.body)).provider === 'hyperliquid';
      const id = hl ? '70' : '123';
      return json({
        markets: {
          [id]: {
            market_id: id,
            condition_id: '',
            title: 'Patriots vs. Chiefs',
            outcomes: [{ outcome: 'Chiefs', token_id: hl ? '#701' : token }],
          },
        },
      });
    }
    if (String(url).includes('/v3/wallets/')) return json({ tradingWallet: wallet });
    return json({});
  };
  const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), fetchFn });
  Object.assign(service, {
    predictionAccount: async () => ({ evmAddress: wallet }),
    predictionTraderStats: async () => undefined,
    kairosRead: async (_: string, empty: unknown) =>
      Array.isArray(empty)
        ? [{ venue: 'polymarket', marketId: '123', tokenId: token, side: 'buy', filledSize: '17.2', avgFillPrice: '0.85' }]
        : empty,
  });
  read.mockImplementation(({ address }: { address: string }) => [address === POSITION_MANAGER_ADDRESS ? 17200000n : 0n]);
  const { positions } = await service.predictionPositions('test');
  expect(positions).toHaveLength(2);
  expect(positions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ venue: 'hyperliquid', marketId: 'hyperliquid:70', outcome: 'Chiefs', shares: 42 }),
      expect.objectContaining({ venue: 'polymarket', outcome: 'Chiefs', shares: 17.2 }),
    ]),
  );
});

it('deduplicates equivalent HL tokens and keeps separate outcomes without metadata', () => {
  const rows = hlHoldings(
    new Map([
      ['#700', 10],
      ['#701', 4],
      ['#81', 0],
      ['USDC', 20],
    ]),
  );
  expect(missingHlHoldings(rows, [{ venue: 'hyperliquid', tokenId: '100000700' }], new Map())).toMatchObject([
    { tokenId: '#701', net_size: '4' },
  ]);
});

it('shows closed wallet rows with known results during a trader stats outage', async () => {
  const fetchFn: typeof fetch = async (url) => {
    if (String(url) === HYPERLIQUID_INFO_URL) return Response.json({ balances: [] });
    return Response.json({});
  };
  const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), fetchFn });
  Object.assign(service, {
    predictionAccount: async () => ({ evmAddress: '0x0000000000000000000000000000000000000001' }),
    predictionTraderStats: async () => {
      throw new Error('history unavailable');
    },
    kairosRead: async (_: string, empty: unknown) =>
      Array.isArray(empty)
        ? []
        : {
            open: [],
            resolved: [],
            closed: [{ tokenId: '12', market_name: 'Past market', realizedPnl: '-0.65', outcome: 'Yes' }, { tokenId: '13' }],
          },
  });
  const view = await service.predictionPositions('test');
  expect(view.historyUnavailable).toBe(true);
  expect(view.history).toMatchObject([{ title: 'Past market', realizedPnl: -0.65, state: 'closed' }]);
  expect(view.totals.realized).toBeUndefined();
});
