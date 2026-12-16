import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fundedTicket } from '../../src/core/predictions/fundedTicket';
import type { RouteVenue } from '../../src/core/predictions/router';
import type { TradingStatus } from '../../src/core/predictions/types';
import { AutoBridge } from '../../src/ui/components/AutoBridge';
const mock = vi.hoisted(() => vi.fn());
vi.mock('../../src/ui/lib/api', () => ({ api: { predictionAutoBridge: mock } }));
vi.mock('../../src/ui/components/PredictionFees', () => ({ SorFeeEstimateRows: () => null }));
afterEach(() => {
  cleanup();
  mock.mockReset();
});
const venues: RouteVenue[] = [
  {
    venue: 'polymarket',
    outcome: 'Capitals',
    tokenId: 'yes',
    key: '1',
    asks: [{ price: 0.48, size: 200 }],
    tick: 0.01,
    fee: { kind: 'curve', rate: 0.05, exponent: 1 },
  },
  {
    venue: 'predictfun',
    outcome: 'WSH',
    tokenId: 'win',
    key: 'predictfun:2',
    asks: [{ price: 0.47, size: 40 }],
    tick: 0.01,
    fee: { kind: 'min', rate: 0.02 },
  },
];
const status: TradingStatus = {
  wallet: 'owner',
  tradingWallet: 'deposit',
  ready: true,
  next: null,
  balance: '100',
  venues: { predictfun: { ready: true, next: null, balance: '0' }, hyperliquid: { ready: true, next: null, balance: '2.50' } },
};
const props = {
  accountId: 'test',
  marketId: '1',
  outcome: 'Capitals',
  title: 'Capitals vs. Stars',
  ticket: { amount: '5', venues, status, listings: venues.map((v) => v.venue) },
};
it('sizes from the cheaper unfunded ask and caps each donor without using perp margin', () => {
  const ticket = fundedTicket('Capitals', '5', venues, status)!;
  expect(ticket).toMatchObject({
    size: '9.44',
    maxPrice: '0.529592',
    funding: [
      { sourceChainId: '137', maxAmountRaw: '5000000', maxGasCostRaw: '0' },
      { sourceChainId: '1337', maxAmountRaw: '250000000' },
    ],
  });
  expect(Number(ticket.size) * Number(ticket.maxPrice)).toBeLessThanOrEqual(5);
  expect(fundedTicket('Capitals', '5.001', venues, status)).toBeUndefined();
  const direct = fundedTicket('Capitals', '5', venues, {
    ...status,
    tradingWallet: 'owner',
    venues: { predictfun: { ready: true, next: null, balance: '1.1' } },
  });
  expect(direct?.funding).toMatchObject([
    { maxGasCostRaw: '50000000000000000' },
    { sourceChainId: '56', maxAmountRaw: '1100000000000000000', maxGasCostRaw: '500000000000000' },
  ]);
});
it('shows the funded quote and server exclusion, then preserves the inputs through review', async () => {
  const input = fundedTicket('Capitals', '5', venues, status)!;
  const quote = {
    body: input,
    outcome: 'Capitals',
    canDismiss: true,
    destinations: [],
    route: {
      legs: [{ venue: 'polymarket', outcome: 'Capitals', size: '9', price: '0.48' }],
      funding: { bridges: [], estimatedCostIncludingBridge: '4.43' },
      sorFeeEstimate: { estimatedTotalFeeUsd: '0.02' },
      notes: ['predictfun: not available right now — leg excluded'],
    },
  };
  mock
    .mockResolvedValueOnce(quote)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...quote, prepared: { routeId: 'mock', legs: [] } });
  render(<AutoBridge {...props} />);
  expect(await screen.findByText('not available right now — leg excluded')).toBeTruthy();
  expect(screen.getByText(/47.00¢ × 40.*47.96¢/)).toBeTruthy();
  expect(mock).toHaveBeenCalledWith('test', '1', { kind: 'indicative', input });
  fireEvent.click(screen.getByText('Review Capitals'));
  fireEvent.click(await screen.findByText('Prepare for review'));
  await waitFor(() => expect(mock).toHaveBeenLastCalledWith('test', '1', { kind: 'prepare', input }));
  expect(await screen.findByText('Route mock')).toBeTruthy();
});
it('ignores a late quote when the dollar ticket changes', async () => {
  let resolve!: (value: unknown) => void;
  mock.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const { rerender } = render(<AutoBridge {...props} />);
  await waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
  rerender(<AutoBridge {...props} ticket={{ ...props.ticket, amount: '' }} />);
  resolve({ route: { legs: [] } });
  expect(await screen.findByText(/Enter a dollar amount/)).toBeTruthy();
  expect(mock).toHaveBeenCalledTimes(1);
});
it('ignores unavailable asks when setting the ceiling', () => {
  const blocked = { ...venues[1], unavailable: 'Blocked', asks: [{ price: 0.2, size: 10 }] };
  expect(fundedTicket('Capitals', '5', [venues[0], blocked], status)).toEqual(fundedTicket('Capitals', '5', [venues[0]], status));
});
it('keeps recovery available without offering a preview for fractional cents', async () => {
  mock.mockResolvedValueOnce(null);
  render(<AutoBridge {...props} ticket={{ ...props.ticket, amount: '1.001' }} />);
  fireEvent.click(screen.getByText('Check saved route'));
  expect(await screen.findByText(/No saved route/)).toBeTruthy();
  expect(screen.queryByText('Preview route')).toBeNull();
  expect(mock).toHaveBeenCalledExactlyOnceWith('test', '1', { kind: 'resume' });
});
it('retries a failed refresh without another edit', async () => {
  vi.useFakeTimers();
  try {
    mock.mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce(null);
    render(<AutoBridge {...props} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByText('Network error')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(screen.getByText(/Preview to sign in/)).toBeTruthy();
    expect(mock).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
