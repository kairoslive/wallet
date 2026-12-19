import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useOrderFills } from '../../src/ui/components/useOrderFills';

const { orders, invalidate } = vi.hoisted(() => ({ orders: vi.fn(), invalidate: vi.fn() }));
vi.mock('../../src/ui/lib/api', () => ({ api: { predictionOrders: orders } }));
vi.mock('../../src/ui/lib/predictQueries', () => ({ invalidateAfterTrade: invalidate }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
const legs = [{ venue: 'polymarket' as const, orderId: 'target', size: 10, status: 'working', filled: 0 }];

it('tracks the exact working order through partial and complete fills', async () => {
  vi.useFakeTimers();
  orders
    .mockResolvedValueOnce([
      { venue: 'predictfun', id: 'target', filled: 10, status: 'filled', open: false },
      { venue: 'polymarket', id: 'other', filled: 10, status: 'filled', open: false },
      { venue: 'polymarket', id: 'target', filled: 3, status: 'partial', open: true },
    ])
    .mockResolvedValueOnce([{ venue: 'polymarket', id: 'target', filled: 10, status: 'filled', open: false }]);
  const { result } = renderHook(() => useOrderFills('account', legs));
  expect(result.current.waiting).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(result.current.legs?.[0]).toMatchObject({ status: 'working', filled: 3 });
  await act(() => vi.advanceTimersByTimeAsync(2500));
  expect(result.current.legs?.[0]).toMatchObject({ status: 'filled', filled: 10 });
  expect(result.current.waiting).toBe(false);
  expect(invalidate).toHaveBeenCalledWith('account');
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(orders).toHaveBeenCalledTimes(2);
});

it('stops on timeout without turning an unavailable order into a fill', async () => {
  vi.useFakeTimers();
  orders.mockRejectedValue(new Error('Offline'));
  const { result } = renderHook(() => useOrderFills('account', legs));
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(result.current).toEqual({ legs, waiting: false });
  const calls = orders.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(orders).toHaveBeenCalledTimes(calls);
  expect(invalidate).not.toHaveBeenCalled();
});
