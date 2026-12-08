import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import { PerpMarket } from '../../src/ui/pages/PerpMarket';

const { api, toast } = vi.hoisted(() => ({
  api: {
    perpSnapshot: vi.fn(),
    perpCandles: vi.fn(),
    perpTrades: vi.fn(),
    perpFunding: vi.fn(),
    perpPortfolio: vi.fn(),
    perpOrder: vi.fn(),
    perpSetup: vi.fn(),
  },
  toast: vi.fn(),
}));
vi.mock('../../src/ui/lib/api', () => ({ api }));
vi.mock('../../src/ui/lib/store', () => ({ useWallet: () => ({ account: { id: 'account-1' }, toast }) }));
vi.mock('../../src/ui/lib/router', () => ({
  navigate: vi.fn(),
  useRoute: () => ({
    path: '/perps/market',
    query: new URLSearchParams({ venue: 'polymarket_perps', instrument: 'SP500-USD', symbol: 'SP500-USD', collateral: 'pUSD' }),
  }),
}));
vi.mock('../../src/ui/components/usePerpStream', () => ({ usePerpStream: () => ({ state: {}, status: 'connecting' }) }));

const notEnabled = () => new PredictionOrderError('Polymarket Perps isn’t enabled for this wallet yet.', 'PERPS_NOT_SET_UP');

beforeEach(() => {
  api.perpSnapshot.mockResolvedValue({
    venue: 'polymarket_perps',
    instrumentId: 'poly-perps-mainnet-1',
    venueInstrumentId: 'SP500-USD',
    markPrice: 6100,
    bestBid: 6099,
    bestAsk: 6101,
    bids: [],
    asks: [],
  });
  api.perpCandles.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const long = async () => {
  fireEvent.change(await screen.findByPlaceholderText('0.01'), { target: { value: '0.01' } });
  fireEvent.click(screen.getByRole('button', { name: 'Long SP500-USD' }));
};

it('says up front that the first order turns the venue on, and places it with one click', async () => {
  api.perpPortfolio.mockRejectedValueOnce(notEnabled()).mockResolvedValue({ positions: [] });
  api.perpOrder.mockResolvedValue({ status: 'filled' });
  render(<PerpMarket />);

  expect((await screen.findByTestId('perp-first-order')).textContent).toMatch(
    /first order also turns on Polymarket Perps for this wallet: one extra signature, no gas/,
  );
  await long();

  await waitFor(() => expect(api.perpOrder).toHaveBeenCalledTimes(1));
  expect(api.perpOrder.mock.calls[0][1]).toMatchObject({ venue: 'polymarket_perps', instrument: 'SP500-USD', side: 'buy' });
  // The background enables the venue inside that one call: the screen never asks for a separate step.
  expect(api.perpSetup).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Enable/ })).toBeNull();
  await waitFor(() => expect(screen.queryByTestId('perp-first-order')).toBeNull());
});

it('shows no such note for a wallet that already has the venue on', async () => {
  api.perpPortfolio.mockResolvedValue({ positions: [] });
  render(<PerpMarket />);
  await screen.findByRole('button', { name: 'Long SP500-USD' });
  await waitFor(() => expect(api.perpPortfolio).toHaveBeenCalledWith('account-1', 'polymarket_perps'));
  expect(screen.queryByTestId('perp-first-order')).toBeNull();
});

it('shows why an order failed in plain words and keeps the order button', async () => {
  api.perpPortfolio.mockRejectedValue(notEnabled());
  api.perpOrder.mockRejectedValue(
    new Error(
      'This wallet already trades Polymarket Perps through another app. It can be enabled here once that access expires, within 7 days.',
    ),
  );
  render(<PerpMarket />);
  await long();

  expect(await screen.findByText(/already trades Polymarket Perps through another app/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Long SP500-USD' })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/perpSetup|the exchange Perps/);
});
