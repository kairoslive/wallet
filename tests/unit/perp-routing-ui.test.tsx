import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import { PerpMarket } from '../../src/ui/pages/PerpMarket';
import { KAIROS_ENVIRONMENTS } from '../../src/core/predictions/environments';

const mocks = vi.hoisted(() => ({
  api: {
    perpPortfolio: vi.fn(),
    perpSnapshot: vi.fn(),
    perpCandles: vi.fn(),
    perpTrades: vi.fn(),
    perpFunding: vi.fn(),
    perpOrder: vi.fn(),
    perpInstrumentMatches: vi.fn(),
    perpRouteQuote: vi.fn(),
    perpPrepareRoutedBuy: vi.fn(),
    perpExecuteRoutedBuy: vi.fn(),
    perpRoutedBuyStatus: vi.fn(),
  },
  toast: vi.fn(),
  executionUrl: 'https://staging-execution.kairos.trade',
}));

vi.mock('../../src/ui/lib/api', () => ({ api: mocks.api }));
vi.mock('../../src/ui/lib/store', () => ({
  useWallet: () => ({
    account: { id: 'acct-1', evmAddress: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
    state: { settings: { apis: { kairosExecutionUrl: mocks.executionUrl }, networks: [] } },
    toast: mocks.toast,
  }),
}));
vi.mock('../../src/ui/lib/router', () => ({
  navigate: vi.fn(),
  useRoute: () => ({
    path: '/perps/market',
    query: new URLSearchParams('venue=hyperliquid_perps&instrument=BTC&symbol=BTC-USDT&maxLeverage=20'),
  }),
}));
vi.mock('../../src/ui/components/usePerpStream', () => ({
  usePerpStream: () => ({ book: undefined, state: {}, status: 'live' }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  mocks.executionUrl = KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl;
});

function setupMocks() {
  mocks.api.perpPortfolio.mockResolvedValue({ venue: 'hyperliquid_perps', positions: [] });
  mocks.api.perpSnapshot.mockResolvedValue({
    venue: 'hyperliquid',
    executionVenue: 'hyperliquid_perps',
    instrumentId: 'hl-mainnet-btc-usdt',
    venueInstrumentId: 'BTC',
    bids: [{ price: 95000, quantity: 2 }],
    asks: [{ price: 95100, quantity: 2 }],
    bestBid: 95000,
    bestAsk: 95100,
    markPrice: 95050,
  });
  mocks.api.perpCandles.mockResolvedValue([]);
  mocks.api.perpInstrumentMatches.mockResolvedValue([
    {
      baseAsset: 'BTC',
      multipleListingsOnVenue: false,
      venues: ['hyperliquid', 'polymarket_perps'],
      instruments: [],
      routable: true,
    },
  ]);
  mocks.api.perpRouteQuote.mockResolvedValue({
    product: 'perpetual',
    quote: {
      asset: 'BTC',
      side: 'buy',
      base_quantity: '0.001',
      comparison_asset: 'USD',
      pricing: 'indicative_before_fees',
      best_venue: 'polymarket_perps',
      fee_basis: 'reference_taker_tiers',
      best_venue_with_fees: 'polymarket_perps',
      book_time_gap_ms: 40,
      book_read_gap_ms: 10,
      quotes: [
        {
          venue: 'polymarket_perps',
          native_instrument: 'BTC-USD',
          quote_asset: 'pUSD',
          book_time: '2026-12-15T09:00:00Z',
          book_age_ms: 50,
          conversion_time: '2026-12-15T09:00:00Z',
          usd_per_quote_unit: '1',
          gross_usd: '95.10',
          vwap_usd: '95100',
          worst_price_usd: '95120',
          taker_fee_usd: '0.019',
          net_notional_usd: '95.119',
        },
      ],
      excluded: [],
    },
  });
  mocks.api.perpPrepareRoutedBuy.mockResolvedValue({
    kind: 'review',
    id: 'prep-1',
    actionId: '01945000-0000-8000-8000-000000004b50',
    clientOrderId: 'cid-1',
    selectedVenue: 'polymarket_perps',
    asset: 'BTC',
    instrument: 'BTC-USD',
    baseQuantity: '0.001',
    signedPrice: '95150',
    maxPricePerBase: '97002',
    expiresAtMs: Date.now() + 60_000,
  });
  mocks.api.perpExecuteRoutedBuy.mockResolvedValue({
    venue: 'polymarket_perps',
    orderId: 'ord-1',
    clientOrderId: 'cid-1',
    status: 'filled',
    filledSize: '0.001',
    final: true,
    success: true,
  });
}

describe('PerpMarket cross-venue compare & staging Smart Route UI', () => {
  it('shows cross-venue route comparison and runs two-step prepare -> confirm Smart Route on Staging', async () => {
    setupMocks();
    render(<PerpMarket />);

    const toggle = await screen.findByTestId('perp-smart-route-toggle');
    fireEvent.click(toggle);

    fireEvent.change(screen.getByLabelText(/Size \(BTC\)/), { target: { value: '0.001' } });
    await waitFor(() => expect(screen.getByTestId('perp-route-best').textContent).toContain('Polymarket Perps'), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }));
    await waitFor(() => expect(screen.getByTestId('perp-route-selected').textContent).toBe('Polymarket Perps'));
    expect(mocks.api.perpExecuteRoutedBuy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('perp-route-confirm'));
    await waitFor(() => expect(mocks.api.perpExecuteRoutedBuy).toHaveBeenCalledWith('acct-1', 'prep-1'));
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Routed Long BTC via Polymarket Perps'));
  });

  it('allows another preview after the worker lost its unsigned review', async () => {
    setupMocks();
    mocks.api.perpExecuteRoutedBuy.mockRejectedValueOnce(new PredictionOrderError('Review expired', 'PERP_ROUTE_NOT_SUBMITTED'));
    render(<PerpMarket />);
    fireEvent.click(await screen.findByTestId('perp-smart-route-toggle'));
    fireEvent.change(screen.getByLabelText(/Size \(BTC\)/), { target: { value: '0.001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }));
    fireEvent.click(await screen.findByTestId('perp-route-confirm'));
    await screen.findByText('Review expired');
    fireEvent.click(screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }));
    await screen.findByTestId('perp-route-confirm');
    expect(mocks.api.perpRoutedBuyStatus).not.toHaveBeenCalled();
    expect(mocks.api.perpExecuteRoutedBuy).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost submission by action ID across popup opens without another buy', async () => {
    setupMocks();
    const id = '01945000-0000-8000-8000-000000004b50';
    mocks.api.perpExecuteRoutedBuy.mockRejectedValueOnce(new Error('response lost'));
    mocks.api.perpRoutedBuyStatus
      .mockResolvedValueOnce({ id, status: 'working' })
      .mockResolvedValueOnce({ id, status: 'done', selectedVenue: 'polymarket_perps', result: { status: 'filled' } });
    const view = render(<PerpMarket />);
    fireEvent.click(await screen.findByTestId('perp-smart-route-toggle'));
    fireEvent.change(screen.getByLabelText(/Size \(BTC\)/), { target: { value: '0.001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }));
    fireEvent.click(await screen.findByTestId('perp-route-confirm'));
    await screen.findByText('Check order status');
    expect(mocks.api.perpRoutedBuyStatus).toHaveBeenCalledWith('acct-1', id);
    view.unmount();
    render(<PerpMarket />);
    fireEvent.click(await screen.findByTestId('perp-smart-route-toggle'));
    expect(screen.queryByText(/Preview Smart Route/)).toBeNull();
    fireEvent.click(screen.getByText('Check order status'));
    await screen.findByText(/Preview Smart Route/);
    expect(mocks.api.perpExecuteRoutedBuy).toHaveBeenCalledTimes(1);
    expect(mocks.api.perpPrepareRoutedBuy).toHaveBeenCalledTimes(1);
  });

  it('discards a preview received after the size changed', async () => {
    setupMocks();
    let resolve!: (review: unknown) => void;
    mocks.api.perpPrepareRoutedBuy.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    render(<PerpMarket />);
    fireEvent.click(await screen.findByTestId('perp-smart-route-toggle'));
    expect(screen.queryByRole('slider')).toBeNull();
    const input = screen.getByLabelText(/Size \(BTC\)/);
    fireEvent.change(input, { target: { value: '0.001' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }));
    expect(mocks.api.perpPrepareRoutedBuy).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: '0.002' } });
    resolve({ kind: 'review', id: 'stale', expiresAtMs: Date.now() + 60000 });
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Preview Smart Route (BTC)' }) as HTMLButtonElement).disabled).toBe(false),
    );
    expect(screen.queryByTestId('perp-route-confirm')).toBeNull();
  });

  it('hides executable Smart Route toggle on Production while still allowing read-only cross-venue compare', async () => {
    mocks.executionUrl = KAIROS_ENVIRONMENTS.production.kairosExecutionUrl;
    setupMocks();
    render(<PerpMarket />);

    fireEvent.change(await screen.findByLabelText(/Size \(BTC\)/), { target: { value: '0.001' } });
    await waitFor(() => expect(screen.getByTestId('perp-route-best').textContent).toContain('Polymarket Perps'), {
      timeout: 3000,
    });
    expect(screen.queryByTestId('perp-smart-route-toggle')).toBeNull();
  });
});
