import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { SellReceipt } from '../../src/ui/components/SellReceipt';
import { useOrderFills } from '../../src/ui/components/useOrderFills';
import { toRouteExecution } from '../../src/core/predictions/execution';
import type { RoutedOrderResult } from '../../src/core/predictions/types';

const orders = vi.hoisted(() => vi.fn());
vi.mock('../../src/ui/lib/api', () => ({ api: { predictionOrders: orders } }));
vi.mock('../../src/ui/lib/predictQueries', () => ({ invalidateAfterTrade: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
const planned = [
  { venue: 'polymarket' as const, size: 17.2 },
  { venue: 'hyperliquid' as const, size: 8 },
];
const first = { ...planned[0], filled: 17.2, status: 'filled' };
it('tracks nested order IDs and totals two confirmed sell venues when the second fill arrives', async () => {
  vi.useFakeTimers();
  const route = toRouteExecution(
    {
      routed: true,
      side: 'sell',
      placed: 2,
      failed: 0,
      legs: [
        {
          venue: 'polymarket',
          market: 'polymarket:1',
          size: '17.2',
          status: 'placed',
          order: { orderId: 'a', final: true, filledSize: '17.2' },
        },
        {
          venue: 'hyperliquid',
          market: 'hyperliquid:7',
          size: '8',
          status: 'placed',
          order: { orderId: 'b', final: false, filledSize: null },
        },
      ],
    } as RoutedOrderResult,
    [],
  );
  function Receipt() {
    const { legs, waiting } = useOrderFills('test', route.legs);
    return <SellReceipt legs={legs!} waiting={waiting} outcome="Chiefs" planned={planned} />;
  }
  orders.mockResolvedValue([{ venue: 'hyperliquid', id: 'b', filled: 8, status: 'filled', open: false }]);
  render(<Receipt />);
  expect(screen.getByRole('status').textContent).toContain('Filled on 1 venue · Checking');
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(screen.getByRole('status').textContent).toContain('Sold 25.2 Chiefs');
  expect(screen.getByRole('status').textContent).toContain('Filled on 2 venues');
  expect(screen.getByText('HL').parentElement?.textContent).toContain('8 shares');
  expect(screen.getByText('Polymarket').parentElement?.textContent).toContain('17.2 shares');
});
it('keeps an omitted venue unconfirmed and never counts a quote as a fill', () => {
  render(<SellReceipt outcome="Chiefs" legs={[first]} planned={planned} waiting={false} />);
  expect(screen.getByText('HL').parentElement?.textContent).toContain('Unconfirmed');
  expect(screen.getByRole('status').textContent).toContain('Sold 17.2 Chiefs');
  expect(screen.getByRole('status').textContent).toContain('Check Orders');
});
it('shows partial and skipped results without inflating the venue count', () => {
  render(
    <SellReceipt
      outcome="Chiefs"
      legs={[
        { ...first, filled: 5 },
        { ...planned[1], status: 'skipped' },
      ]}
      planned={planned}
      waiting={false}
    />,
  );
  expect(screen.getByText('HL').parentElement?.textContent).toContain('Skipped');
  expect(screen.getByText('Polymarket').parentElement?.textContent).toContain('5 of 17.2 shares');
  expect(screen.getByRole('status').textContent).toContain('Filled on 1 venue');
});
