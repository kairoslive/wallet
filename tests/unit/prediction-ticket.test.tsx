import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import { RouterProvider } from '../../src/ui/lib/router';
import { PredictMarket } from '../../src/ui/pages/PredictMarket';

// Every wallet call the ticket could make is a spy, so a call that must not happen is seen.
const { api, mockBooks } = vi.hoisted(() => {
  const calls: Record<string, ReturnType<typeof vi.fn>> = {};
  return {
    mockBooks: vi.fn(() => ({})),
    api: new Proxy(calls, {
      get: (target, name: string) => (target[name] ??= vi.fn(async () => undefined)),
    }),
  };
});

vi.mock('../../src/shared/build', () => ({ STAGING_BUILD: false, BUILD_ID: 'test' }));
vi.mock('../../src/ui/lib/api', () => ({ api }));
vi.mock('../../src/ui/components/useOrderbook', () => ({
  useOrderbooks: () => mockBooks(),
}));
vi.mock('../../src/ui/lib/store', () => ({
  useWallet: () => ({
    state: { settings: { networks: [], apis: { kairosEnabled: true, kairosStreamUrl: '' } } },
    account: { id: 'ticket-test-account', evmAddress: '0x123' },
    toast: () => undefined,
  }),
}));

let market = 0;
async function openMarket(linked = false, hl = false) {
  const id = (hl ? 'hyperliquid:' : '') + `ticket-${++market}`;
  if (hl) {
    api.predictionStatus.mockResolvedValue({ ready: true, venues: { hyperliquid: { ready: true, balance: '0' } } });
    api.predictionHoldings.mockResolvedValue({ GB: 16 });
    mockBooks.mockReturnValue({
      [id]: {
        status: 'live',
        book: {
          outcomes: [{ name: 'GB', tokenId: '1', asks: [{ price: 0.89334, size: 150 }], bids: [{ price: 0.89309, size: 246 }] }],
        },
      },
    });
  }
  api.predictionMarket.mockResolvedValue({
    marketId: id,
    conditionId: '0x' + 'a'.repeat(64),
    venue: hl ? 'hyperliquid' : 'polymarket',
    title: 'Will it rain in Lisbon tomorrow?',
    status: 'open',
    tickSize: hl ? 0.0001 : 0.01,
    tokens: [
      { tokenId: '1', outcome: hl ? 'GB' : 'Yes', price: 0.63 },
      { tokenId: '2', outcome: 'No', price: 0.37 },
    ],
  });
  if (linked) {
    api.predictionLink.mockResolvedValue({
      id: 'link',
      markets: [
        { key: id, venue: 'polymarket', tokenYes: '1', tokenNo: '2', bookKey: 'primary' },
        { key: 'predictfun:' + id, venue: 'predictfun', tokenYes: '1', tokenNo: '2', bookKey: 'other' },
      ],
    });
    mockBooks.mockReturnValue({
      ['0x' + 'a'.repeat(64)]: {
        status: 'live',
        book: {
          outcomes: [
            {
              name: 'Yes',
              tokenId: '1',
              asks: [{ price: 0.9, size: 100 }],
              bids: Array.from({ length: 10 }, (_, i) => ({ price: (85 - i) / 100, size: 42 })),
            },
          ],
        },
      },
    });
  }
  window.history.replaceState(null, '', `#/predict/market?id=${id}`);
  render(
    <RouterProvider>
      <PredictMarket />
    </RouterProvider>,
  );
}

/** Opens a fresh market's limit ticket with $5 at 50¢ typed in. Nothing else is touched. */
async function typeLimitBuy(linked = false) {
  await openMarket(linked);
  fireEvent.click(await screen.findByRole('button', { name: /^Yes/ }));
  fireEvent.change(await screen.findByLabelText('Order type'), { target: { value: 'limit' } });
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '5' } });
  fireEvent.change(screen.getByLabelText('Limit price (¢)'), { target: { value: '50' } });
}

const slide = () => screen.getByTestId('place-order') as HTMLButtonElement;

beforeEach(() => {
  for (const name of Object.keys(api)) api[name].mockReset().mockResolvedValue(undefined);
  mockBooks.mockReturnValue({});
  api.predictionStatus.mockResolvedValue({
    ready: true,
    balance: '100',
    venues: { polymarket: { ready: true, balance: '100' }, hyperliquid: { ready: false, next: 'setup', balance: '0' } },
  });
  api.predictionHoldings.mockResolvedValue({});
  api.predictionPriceHistory.mockResolvedValue([]);
  api.predictionCandles.mockResolvedValue([]);
  api.predictionLink.mockResolvedValue(null);
  api.predictionPositions.mockResolvedValue({ positions: [], history: [], totals: { value: 0, cost: 0, pnl: 0 } });
  api.predictionOrders.mockResolvedValue([]);
  api.predictionResolution.mockResolvedValue(null);
  api.predictionRules.mockResolvedValue(null);
  api.predictionFees.mockResolvedValue({ venues: [] });
  api.predictionQuoteOrder.mockImplementation(async (_account: string, order: { size: string }) => ({
    id: `quote-${order.size}`,
    venue: 'polymarket',
    expiresAtMs: Date.now() + 600_000,
  }));
});
afterEach(cleanup);

it('picks a live limit level and retires the previous quote without submitting', async () => {
  await typeLimitBuy(true);
  await waitFor(() => expect(slide().disabled).toBe(false));
  const input = screen.getByLabelText('Limit price (¢)') as HTMLInputElement;
  const bid = screen.getByRole('button', { name: 'Bid 76¢, 42 shares' });
  fireEvent.click(bid);
  expect(input.value).toBe('76');
  expect(bid.getAttribute('aria-pressed')).toBe('true');
  expect(slide().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Ask 90¢, 100 shares' }));
  expect(input.value).toBe('90');
  expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('5');
  await waitFor(() => expect(slide().disabled).toBe(false));
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();
});

it('prices a typed order in place and signs it only on an explicit confirmation', async () => {
  let release!: (value: unknown) => void;
  api.predictionConfirmOrder.mockReturnValue(new Promise((resolve) => (release = resolve)));
  await typeLimitBuy();

  // The slide is there from the start, shut, with no review step or popup in between.
  expect(slide().disabled).toBe(true);
  expect(screen.queryByTestId('review-order')).toBeNull();
  await waitFor(() => expect(slide().disabled).toBe(false));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.predictionQuoteOrder).toHaveBeenCalledTimes(1);
  expect(api.predictionQuoteOrder).toHaveBeenCalledWith(
    'ticket-test-account',
    expect.objectContaining({ side: 'buy', price: '0.5', size: '10', timeInForce: 'GTC' }),
  );
  expect(screen.getByTestId('order-terms').textContent).toContain('Buy 10 Yes at 50¢');
  expect(screen.getByTestId('order-terms').textContent).toContain('Pays $10.00 if Yes wins · No Kairos fees');
  expect(screen.getByTestId('estimated-fee').textContent).toContain('None on this order');

  // Changing the order shuts the slide in the same render, and the old quote is let go.
  fireEvent.change(screen.getByLabelText('Limit price (¢)'), { target: { value: '40' } });
  expect(slide().disabled).toBe(true);
  expect(screen.queryByTestId('order-terms')).toBeNull();
  await waitFor(() => expect(slide().disabled).toBe(false));
  expect(api.predictionDiscardOrder).toHaveBeenCalledWith('ticket-test-account', 'quote-10');
  expect(screen.getByTestId('order-terms').textContent).toContain('Buy 12.5 Yes at 40¢');
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();

  // Without a pointer, placing takes two deliberate activations.
  fireEvent.click(slide());
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();
  expect(slide().getAttribute('aria-label')).toBe('Confirm buy');
  fireEvent.click(slide());
  await waitFor(() => expect(api.predictionConfirmOrder).toHaveBeenCalledTimes(1));
  expect(api.predictionConfirmOrder).toHaveBeenCalledWith('ticket-test-account', 'quote-12.5', undefined);

  // The order in flight owns the step: no form, no slide, no way back, no order book.
  expect((await screen.findByRole('status')).textContent).toContain('Submitting buy order');
  expect(screen.queryByTestId('place-order')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
  expect(screen.queryByTestId('open-orderbook')).toBeNull();
  expect(screen.getByLabelText('Amount').closest('[hidden]')).not.toBeNull();

  release({ kind: 'done', result: { status: 'working' } });
  expect((await screen.findByTestId('order-result')).textContent).toContain('Order placed');
  expect(api.predictionConfirmOrder).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  expect(await screen.findByRole('button', { name: /^Yes/ })).toBeTruthy();
});

it('pays nothing when pricing alone is refused for unpaid fees', async () => {
  api.predictionQuoteOrder.mockRejectedValue(
    new PredictionOrderError('You owe $10.42 trading fees on Polygon. Settle them to keep buying.', 'FEE_SETTLEMENT_REQUIRED', {
      venue: 'polymarket',
      owedRaw: '10420000',
      thresholdRaw: '10000000',
    }),
  );
  api.predictionFeeOpen.mockResolvedValue({ kind: 'nothing' });
  await typeLimitBuy();

  // Typing got the refusal. The wallet's own fee payment waits for the user.
  expect((await screen.findByTestId('fee-hold')).textContent).toContain('You owe $10.42 trading fees');
  expect(screen.queryByTestId('fee-blocked')).toBeNull();
  expect(screen.queryByTestId('place-order')).toBeNull();
  expect(api.predictionFeeOpen).not.toHaveBeenCalled();
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Settle fees' }));
  expect(await screen.findByTestId('fee-blocked')).toBeTruthy();
  await waitFor(() => expect(api.predictionFeeOpen).toHaveBeenCalledWith('ticket-test-account', 'polymarket'));
});

it('holds the form when an order may be live, until the user moves on', async () => {
  api.predictionConfirmOrder.mockRejectedValue(
    new PredictionOrderError('The order outcome is unconfirmed.', 'ORDER_OUTCOME_UNKNOWN'),
  );
  await typeLimitBuy();
  await waitFor(() => expect(slide().disabled).toBe(false));
  fireEvent.click(slide());
  fireEvent.click(slide());

  expect(await screen.findByText(/Check your orders before trading again/)).toBeTruthy();
  expect(screen.queryByTestId('place-order')).toBeNull();
  const form = screen.getByLabelText('Amount').closest('.ticket-form')!;
  expect(form.hasAttribute('inert')).toBe(true);
  expect(screen.getByRole('button', { name: 'View orders' })).toBeTruthy();
  expect(api.predictionQuoteOrder).toHaveBeenCalledTimes(1);

  // Starting over is the user's call; only then is the order priced again.
  fireEvent.click(screen.getByRole('button', { name: 'New order' }));
  await waitFor(() => expect(form.hasAttribute('inert')).toBe(false));
  await waitFor(() => expect(slide().disabled).toBe(false));
  expect(api.predictionQuoteOrder).toHaveBeenCalledTimes(2);
  expect(api.predictionConfirmOrder).toHaveBeenCalledTimes(1);
});

it.each(['wallet', 'kairos'])('shows a one-leg %s fee without confirming anything', async (kind) => {
  const estimatedFee = { assetKey: 'polygon:pusd', decimals: 6, kairosFee: '0.0025', partnerFee: '0.001', totalFee: '0.0035' };
  api.predictionPrepareRoutedBuy.mockResolvedValue(
    kind === 'wallet'
      ? { kind }
      : {
          kind,
          estimatedFee,
          expiresAtMs: Date.now() + 60000,
          route: { legs: [{ venue: 'polymarket', market: '0', size: '5.5', price: '0.9' }] },
        },
  );
  api.predictionQuoteOrder.mockResolvedValue({ id: 'single', venue: 'polymarket', estimatedFee });
  await typeLimitBuy(true);
  fireEvent.change(screen.getByLabelText('Order type'), { target: { value: 'market' } });
  await waitFor(() => expect(api.predictionPrepareRoutedBuy).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByTestId('order-terms').textContent).toContain('Est. Kairos $0.0025 · Partner $0.001'));
  expect(api.predictionQuoteOrder).toHaveBeenCalledTimes(kind === 'wallet' ? 1 : 0);
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();
  expect(api.predictionExecuteRoutedBuy).not.toHaveBeenCalled();
  expect(api.predictionRoutedBuy).not.toHaveBeenCalled();
});

it.each([
  ['hyperliquid: wallet not set up — run setup to route here', 'polymarket', true],
  ['hyperliquid: balance unavailable — leg excluded', 'polymarket', false],
  ['predictfun: wallet not set up — run setup to route here', 'polymarket', false],
  ['hyperliquid: wallet not set up — run setup to route here', 'hyperliquid', false],
] as const)('checks HL setup disclosure for %s with a %s leg', async (note, venue, show) => {
  api.predictionPrepareRoutedBuy.mockResolvedValue({
    kind: 'kairos',
    expiresAtMs: Date.now() + 60000,
    route: { notes: [note], legs: [{ venue, market: '0', size: '5.5', price: '0.9' }] },
  });
  await typeLimitBuy(true);
  fireEvent.change(screen.getByLabelText('Order type'), { target: { value: 'market' } });
  await screen.findByText(note);
  expect(Boolean(screen.queryByText('HL excluded · Setup required'))).toBe(show);
  if (show) {
    fireEvent.click(screen.getByRole('button', { name: 'Review setup' }));
    fireEvent.click(await screen.findByText('Review unified account setup'));
    expect(await screen.findByText('HL unified account')).toBeTruthy();
    expect(api.predictionSetupUnifiedHL).not.toHaveBeenCalled();
    expect(api.predictionExecuteRoutedBuy).not.toHaveBeenCalled();
  }
});

it('defaults sparse weeks to a line and spaces manually selected candles by trade bucket', async () => {
  const candles = [0, 1, 2, 35].map((i) => ({ t: i * 14400000, open: 0.4, high: 0.6, low: 0.3, close: 0.5 }));
  api.predictionPriceHistory.mockResolvedValue(candles.map((c) => ({ t: c.t, price: c.close })));
  api.predictionCandles.mockResolvedValue(candles);
  await openMarket();
  const plot = await screen.findByTestId('price-chart');
  expect(plot.querySelectorAll('rect')).toHaveLength(0);
  fireEvent.click(await screen.findByLabelText('Show candles'));
  const chart = await screen.findByTestId('price-chart');
  const centers = Array.from(chart.querySelectorAll('g line'), (wick) => Number(wick.getAttribute('x1')));
  expect(centers).toEqual([40, 120, 200, 280]);
  vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 320 } as DOMRect);
  fireEvent.pointerMove(chart, { pointerType: 'mouse', clientX: 200, buttons: 1 });
  expect(chart.getAttribute('aria-valuenow')).toBe('2');
  expect(chart.getAttribute('aria-valuetext')).toContain(new Date(candles[2].t).toLocaleString());
});

it('keeps candles as the default on active markets', async () => {
  const candles = Array.from({ length: 32 }, (_, i) => ({ t: i * 14400000, open: 0.4, high: 0.6, low: 0.3, close: 0.5 }));
  api.predictionPriceHistory.mockResolvedValue(candles.map((c) => ({ t: c.t, price: c.close })));
  api.predictionCandles.mockResolvedValue(candles);
  await openMarket();
  expect((await screen.findByTestId('price-chart')).querySelectorAll('rect')).toHaveLength(32);
});

it('pauses a pending HL mode change until the user opts in and confirms again', async () => {
  api.predictionConfirmOrder
    .mockResolvedValueOnce({
      kind: 'review',
      reason: 'unified',
      quote: { id: 'hl-step', venue: 'hyperliquid', unifiedRequired: true, setupFirst: true, expiresAtMs: Date.now() + 60000 },
    })
    .mockReturnValueOnce(new Promise(() => {}));
  await typeLimitBuy();
  await waitFor(() => expect(slide().disabled).toBe(false));
  fireEvent.click(slide());
  fireEvent.click(slide());
  const approval = await screen.findByRole('checkbox', { name: /Switch my entire HL account/ });
  expect(slide().disabled).toBe(true);
  fireEvent.click(approval);
  expect(api.predictionConfirmOrder).toHaveBeenCalledTimes(1);
  expect(slide().disabled).toBe(false);
  fireEvent.click(slide());
  fireEvent.click(slide());
  await waitFor(() =>
    expect(api.predictionConfirmOrder).toHaveBeenLastCalledWith('ticket-test-account', 'hl-step', undefined, true),
  );
});

it('shows the prepared venue split without expanding terms or using the local one-leg estimate', async () => {
  api.predictionPrepareRoutedBuy.mockResolvedValue({
    kind: 'kairos',
    expiresAtMs: Date.now() + 60000,
    route: {
      legs: [
        { venue: 'polymarket', market: '0', size: '3', price: '0.90' },
        { venue: 'predictfun', market: '1', size: '2', price: '0.89' },
      ],
    },
  });
  await typeLimitBuy(true);
  fireEvent.change(screen.getByLabelText('Order type'), { target: { value: 'market' } });
  const preview = await screen.findByRole('group', { name: 'Planned order route' });
  expect(preview.closest('.ticket-dock')).toBeTruthy();
  const summary = preview.querySelector('summary')!;
  expect(Array.from(summary.querySelectorAll('img'), (logo) => logo.alt)).toEqual(['Polymarket', 'Predict.fun']);
  expect(summary.textContent).toBe('');
  expect(preview.hasAttribute('open')).toBe(false);
  fireEvent.click(summary);
  expect(preview.hasAttribute('open')).toBe(true);
  expect(preview.textContent).toContain('Polymarket60%3 shares up to 90¢');
  expect(preview.textContent).toContain('Predict.fun40%2 shares up to 89¢');
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '6' } });
  expect(screen.queryByRole('group', { name: 'Planned order route' })).toBeNull();
  expect(api.predictionExecuteRoutedBuy).not.toHaveBeenCalled();
});

it('locks a market buy after an unresolved HL timeout and removes the old approval', async () => {
  api.predictionPrepareRoutedBuy.mockResolvedValue({ kind: 'wallet' });
  api.predictionQuoteOrder.mockResolvedValue({
    id: 'hl',
    venue: 'hyperliquid',
    unifiedRequired: true,
    setupFirst: true,
    expiresAtMs: Date.now() + 60000,
  });
  api.predictionConfirmOrder.mockRejectedValue(new PredictionOrderError('Kairos timed out.', 'ORDER_OUTCOME_UNKNOWN'));
  await typeLimitBuy(true);
  fireEvent.change(screen.getByLabelText('Order type'), { target: { value: 'market' } });
  fireEvent.click(await screen.findByRole('checkbox', { name: /Switch my entire HL account/ }));
  await waitFor(() => expect(slide().disabled).toBe(false));
  fireEvent.click(slide());
  fireEvent.click(slide());
  expect(await screen.findByText(/Check your orders before trading again/)).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: /Switch my entire HL account/ })).toBeNull();
  expect(screen.queryByTestId('place-order')).toBeNull();
  expect(screen.getByRole('button', { name: 'View orders' })).toBeTruthy();
  expect(api.predictionConfirmOrder).toHaveBeenCalledTimes(1);
});

it('quotes the exact HL book price for a full limit sell even with coarse metadata', async () => {
  await openMarket(false, true);
  fireEvent.click((await screen.findAllByTestId('sell-held'))[0]);
  fireEvent.change(await screen.findByLabelText('Order type'), { target: { value: 'limit' } });
  fireEvent.click(screen.getByRole('button', { name: '100%' }));
  const input = screen.getByLabelText('Limit price (¢)') as HTMLInputElement;
  expect(input.value).toBe('89.309');
  fireEvent.click(screen.getByRole('button', { name: /Ask 89.334¢/ }));
  expect(input.value).toBe('89.334');
  await waitFor(() =>
    expect(api.predictionQuoteOrder).toHaveBeenCalledWith(
      'ticket-test-account',
      expect.objectContaining({ side: 'sell', size: '16', price: '0.89334' }),
    ),
  );
  expect(screen.getByTestId('order-terms').textContent).toContain('89.334¢');
  fireEvent.change(input, { target: { value: '89.3345' } });
  expect(screen.getByText(/Price must be in steps of 0.001¢/)).toBeTruthy();
  expect(api.predictionConfirmOrder).not.toHaveBeenCalled();
});
