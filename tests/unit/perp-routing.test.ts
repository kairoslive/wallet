import { describe, expect, it } from 'vitest';
import { getPerpInstrumentMatches } from '../../src/core/perps/client';
import {
  isClientOrderIdConflict,
  isPerpRouteActionStep,
  isPerpRouteFundingPreview,
  isPerpRouteFundingStep,
  perpRouteEnabled,
  perpRouteShortfallsOf,
  previewPerpRoute,
  startPerpRoute,
  verifyPerpRoutedStep,
} from '../../src/core/perps/routing';
import type {
  PerpFundingForecast,
  PerpRouteActionStep,
  PerpRouteFundingPreview,
  PerpRouteFundingStep,
  PerpRouteQuoteResponse,
  PerpRouteVerifyContext,
} from '../../src/core/perps/types';
import { HttpError, type Fetch } from '../../src/core/http';
import type { KairosConfig } from '../../src/core/predictions/types';
import { UnsafeSigningRequestError } from '../../src/core/predictions/verify';

const WALLET = '0x1111111111111111111111111111111111111111';
const OTHER_WALLET = '0x2222222222222222222222222222222222222222';
const CHECKSUMMED_WALLET = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';

const stagingCfg: KairosConfig = {
  executionUrl: 'https://staging-execution.kairos.trade',
  dataUrl: 'https://staging-data.kairos.trade',
  marketDataUrl: 'https://staging-md.kairos.trade',
  partnerId: 'test-partner',
};

const prodCfg: KairosConfig = {
  executionUrl: 'https://execution.kairos.trade',
  dataUrl: 'https://data.kairos.trade',
  marketDataUrl: 'https://md.kairos.trade',
  partnerId: 'test-partner',
};

const jsonFetch =
  (body: unknown, inspect?: (url: string, init?: RequestInit) => void, status = 200): Fetch =>
  async (input, init) => {
    inspect?.(String(input), init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };

const rawInstrument = (overrides: Record<string, unknown> = {}) => ({
  instrument_id: 'hl-mainnet-btc-usd',
  venue: 'hyperliquid',
  venue_instrument_id: 'BTC',
  display_symbol: 'BTC-USD',
  base_asset_id: 'BTC',
  quote_asset_id: 'USD',
  collateral_asset_id: 'USDC',
  settlement_asset_id: 'USDC',
  native_quantity_unit: 'base_asset',
  status: 'active',
  isolated_only: false,
  max_leverage: '40',
  price_increment: '0.5',
  size_increment: '0.00001',
  execution_venue: 'hyperliquid_perps',
  execution_instrument_id: 'BTC',
  ...overrides,
});

describe('getPerpInstrumentMatches', () => {
  it('filters wallet-tradable instruments, preserves all venue names including kalshi_margin, and computes routable', async () => {
    const matches = await getPerpInstrumentMatches(
      stagingCfg,
      {},
      jsonFetch([
        {
          base_asset_id: 'BTC',
          multiple_listings_on_venue: true,
          instruments: [
            rawInstrument({ venue: 'hyperliquid', execution_venue: 'hyperliquid_perps', execution_instrument_id: 'BTC' }),
            rawInstrument({
              instrument_id: 'pm-btc-usd',
              venue: 'polymarket_perps',
              venue_instrument_id: '54',
              execution_venue: 'polymarket_perps',
              execution_instrument_id: '54',
            }),
            rawInstrument({
              instrument_id: 'pm-btc-alt',
              venue: 'polymarket_perps',
              venue_instrument_id: '55',
              execution_venue: 'polymarket_perps',
              execution_instrument_id: '55',
            }),
            rawInstrument({
              instrument_id: 'kalshi-btc',
              venue: 'kalshi_margin',
              venue_instrument_id: 'KXBTC-PERP',
              execution_venue: null,
              execution_instrument_id: null,
            }),
          ],
        },
        {
          base_asset_id: 'DOGE',
          multiple_listings_on_venue: false,
          instruments: [
            rawInstrument({ base_asset_id: 'DOGE', venue: 'hyperliquid', execution_venue: 'hyperliquid_perps' }),
            rawInstrument({
              instrument_id: 'kalshi-doge',
              base_asset_id: 'DOGE',
              venue: 'kalshi_margin',
              venue_instrument_id: 'KXDOGE',
              execution_venue: null,
            }),
          ],
        },
        {
          base_asset_id: 'ETH',
          instruments: [
            rawInstrument({ base_asset_id: 'ETH', venue: 'hyperliquid', execution_venue: 'hyperliquid_perps', status: 'active' }),
            rawInstrument({
              instrument_id: 'pm-eth',
              base_asset_id: 'ETH',
              venue: 'polymarket_perps',
              venue_instrument_id: '56',
              execution_venue: 'polymarket_perps',
              status: 'halted',
            }),
          ],
        },
      ]),
    );

    expect(matches).toHaveLength(3);

    expect(matches[0].baseAsset).toBe('BTC');
    expect(matches[0].multipleListingsOnVenue).toBe(true);
    expect(matches[0].venues).toEqual(['hyperliquid', 'polymarket_perps', 'kalshi_margin']);
    expect(matches[0].instruments).toHaveLength(3);
    expect(matches[0].instruments.map((i) => i.executionVenue)).toEqual([
      'hyperliquid_perps',
      'polymarket_perps',
      'polymarket_perps',
    ]);
    expect(matches[0].routable).toBe(true);

    expect(matches[1].baseAsset).toBe('DOGE');
    expect(matches[1].venues).toEqual(['hyperliquid', 'kalshi_margin']);
    expect(matches[1].instruments).toHaveLength(1);
    expect(matches[1].routable).toBe(false);

    expect(matches[2].baseAsset).toBe('ETH');
    expect(matches[2].instruments).toHaveLength(2);
    expect(matches[2].routable).toBe(false);
  });

  it('sends optional base_asset and venues query params cleanly', async () => {
    const urls: string[] = [];
    const fetchFn = jsonFetch([], (url) => urls.push(url));

    await getPerpInstrumentMatches(stagingCfg, {}, fetchFn);
    await getPerpInstrumentMatches(stagingCfg, { baseAsset: null, venues: null }, fetchFn);
    await getPerpInstrumentMatches(stagingCfg, { baseAsset: ' btc ' }, fetchFn);
    await getPerpInstrumentMatches(stagingCfg, { baseAsset: 'eth', venues: ['hyperliquid_perps', 'polymarket_perps'] }, fetchFn);
    await getPerpInstrumentMatches(stagingCfg, { venues: 'hyperliquid,kalshi_margin' }, fetchFn);

    expect(urls).toEqual([
      'https://staging-data.kairos.trade/perpetuals/instrument-matches',
      'https://staging-data.kairos.trade/perpetuals/instrument-matches',
      'https://staging-data.kairos.trade/perpetuals/instrument-matches?base_asset=BTC',
      'https://staging-data.kairos.trade/perpetuals/instrument-matches?base_asset=ETH&venues=hyperliquid%2Cpolymarket_perps',
      'https://staging-data.kairos.trade/perpetuals/instrument-matches?venues=hyperliquid%2Ckalshi_margin',
    ]);
  });
});

describe('previewPerpRoute', () => {
  it('posts read-only buy and sell comparisons with SIWE headers and parses fee-aware quotes and excluded venues', async () => {
    const seen: { url: string; method?: string; headers?: HeadersInit; body?: string }[] = [];
    const quoteResponse: PerpRouteQuoteResponse = {
      product: 'perpetual',
      quote: {
        asset: 'BTC',
        side: 'buy',
        base_quantity: '0.25',
        comparison_asset: 'USD',
        pricing: 'l2_book_sweep',
        best_venue: 'hyperliquid_perps',
        fee_basis: 'default_taker',
        best_venue_with_fees: 'polymarket_perps',
        book_time_gap_ms: 42,
        book_read_gap_ms: 15,
        quotes: [
          {
            venue: 'hyperliquid_perps',
            native_instrument: 'BTC',
            quote_asset: 'USDC',
            book_time: '2026-12-15T09:50:00Z',
            book_age_ms: 120,
            conversion_time: '2026-12-15T09:50:00Z',
            usd_per_quote_unit: '1.0',
            gross_usd: '17000.00',
            vwap_usd: '68000.00',
            worst_price_usd: '68010.00',
            taker_fee_usd: '7.65',
            net_notional_usd: '17007.65',
          },
          {
            venue: 'polymarket_perps',
            native_instrument: '54',
            quote_asset: 'USDC',
            book_time: '2026-12-15T09:50:00Z',
            book_age_ms: 78,
            conversion_time: '2026-12-15T09:50:00Z',
            usd_per_quote_unit: '1.0',
            gross_usd: '17002.00',
            vwap_usd: '68008.00',
            worst_price_usd: '68012.00',
            taker_fee_usd: '0.00',
            net_notional_usd: '17002.00',
          },
        ],
        excluded: [['kalshi_margin', { reason: 'unsupported_execution_venue' }]],
      },
    };

    const buyRes = await previewPerpRoute(
      stagingCfg,
      WALLET,
      'siwe-tok-1',
      { asset: ' btc ', side: 'buy', baseQuantity: '0.25' },
      jsonFetch(quoteResponse, (url, init) => {
        seen.push({ url, method: init?.method, headers: init?.headers, body: String(init?.body ?? '') });
      }),
    );

    const sellRes = await previewPerpRoute(
      prodCfg,
      WALLET,
      'siwe-tok-2',
      { asset: 'ETH', side: 'sell', baseQuantity: '2.5' },
      jsonFetch(
        { ...quoteResponse, quote: { ...quoteResponse.quote, asset: 'ETH', side: 'sell', base_quantity: '2.5' } },
        (url, init) => {
          seen.push({ url, method: init?.method, headers: init?.headers, body: String(init?.body ?? '') });
        },
      ),
    );

    expect(seen).toHaveLength(2);
    expect(seen[0].url).toBe(`https://staging-execution.kairos.trade/v3/wallets/${WALLET}/route-quote`);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].headers).toEqual({
      'X-Kairos-Partner-Id': 'test-partner',
      'X-Kairos-Wallet-Api': '2',
      Authorization: 'SIWE siwe-tok-1',
      'content-type': 'application/json',
    });
    expect(JSON.parse(seen[0].body!)).toEqual({
      product: 'perpetual',
      asset: 'BTC',
      side: 'buy',
      baseQuantity: '0.25',
    });
    expect(JSON.parse(seen[1].body!)).toEqual({
      product: 'perpetual',
      asset: 'ETH',
      side: 'sell',
      baseQuantity: '2.5',
    });

    expect(buyRes.product).toBe('perpetual');
    expect(buyRes.quote.best_venue).toBe('hyperliquid_perps');
    expect(buyRes.quote.best_venue_with_fees).toBe('polymarket_perps');
    expect(buyRes.quote.quotes[0].taker_fee_usd).toBe('7.65');
    expect(buyRes.quote.excluded).toEqual([['kalshi_margin', { reason: 'unsupported_execution_venue' }]]);
    expect(sellRes.quote.side).toBe('sell');
  });

  it('rejects empty asset or non-positive baseQuantity before calling fetch', async () => {
    let called = false;
    const spy: Fetch = async () => {
      called = true;
      return new Response('{}', { status: 200 });
    };

    await expect(
      previewPerpRoute(stagingCfg, WALLET, 'tok', { asset: '  ', side: 'buy', baseQuantity: '1' }, spy),
    ).rejects.toThrow();
    await expect(
      previewPerpRoute(stagingCfg, WALLET, 'tok', { asset: 'BTC', side: 'buy', baseQuantity: '0' }, spy),
    ).rejects.toThrow();
    await expect(
      previewPerpRoute(stagingCfg, WALLET, 'tok', { asset: 'BTC', side: 'buy', baseQuantity: '-1' }, spy),
    ).rejects.toThrow();
    expect(called).toBe(false);
  });
});

describe('startPerpRoute and error helpers', () => {
  const budget = {
    source: { venue: 'polymarket_perps', asset: 'USDC' },
    maxDebit: '500',
    maxFeeUsd: '2.50',
    maxWaitMs: 60_000,
  };

  it('gates executable routing to Kairos Staging only', async () => {
    expect(perpRouteEnabled('https://staging-execution.kairos.trade')).toBe(true);
    expect(perpRouteEnabled('  HTTPS://STAGING-EXECUTION.KAIROS.TRADE/// ')).toBe(true);
    expect(perpRouteEnabled('https://execution.kairos.trade')).toBe(false);
    expect(perpRouteEnabled('https://custom.example.com')).toBe(false);

    let called = false;
    const spy: Fetch = async () => {
      called = true;
      return new Response('{}', { status: 200 });
    };

    await expect(
      startPerpRoute(
        prodCfg,
        WALLET,
        'tok',
        { clientOrderId: 'route-1', asset: 'BTC', baseQuantity: '0.1', maxPricePerBase: '70000' },
        spy,
      ),
    ).rejects.toThrow('Perpetual routing is currently available on Kairos Staging.');
    expect(called).toBe(false);
  });

  it('refuses mutually exclusive funding and fundingPreview', async () => {
    let called = false;
    const spy: Fetch = async () => {
      called = true;
      return new Response('{}', { status: 200 });
    };

    await expect(
      startPerpRoute(
        stagingCfg,
        WALLET,
        'tok',
        {
          clientOrderId: 'route-both',
          asset: 'BTC',
          baseQuantity: '0.1',
          maxPricePerBase: '70000',
          fundingPreview: budget,
          funding: budget,
        },
        spy,
      ),
    ).rejects.toThrow(/funding.*fundingPreview/i);
    expect(called).toBe(false);
  });

  it('handles prefunded IOC buy returning needs_signature for hyperliquid_perps and polymarket_perps', async () => {
    const bodies: unknown[] = [];
    const hlStep: PerpRouteActionStep = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      status: 'needs_signature',
      type: 'perpRoute',
      clientOrderId: 'caller-hl-1',
      selectedVenue: 'hyperliquid_perps',
      request: { method: 'eth_signTypedData_v4', params: [WALLET, '{}'] },
      chainId: '0xa4b1',
      description: 'Sign Hyperliquid IOC buy',
      expiresAtMs: 1_800_000_000_000,
      result: null,
      error: null,
    };
    const pmStep: PerpRouteActionStep = {
      ...hlStep,
      id: '660e8400-e29b-41d4-a716-446655440001',
      clientOrderId: 'caller-pm-1',
      selectedVenue: 'polymarket_perps',
      chainId: '0x89',
      description: 'Sign Polymarket Perps IOC buy',
    };

    const r1 = await startPerpRoute(
      stagingCfg,
      WALLET,
      'tok-1',
      { clientOrderId: 'caller-hl-1', asset: 'btc', baseQuantity: '0.1', maxPricePerBase: '69000' },
      jsonFetch(hlStep, (_url, init) => bodies.push(JSON.parse(String(init?.body)))),
    );
    const r2 = await startPerpRoute(
      stagingCfg,
      WALLET,
      'tok-1',
      { clientOrderId: 'caller-pm-1', asset: 'BTC', baseQuantity: '0.1', maxPricePerBase: '69000' },
      jsonFetch(pmStep, (_url, init) => bodies.push(JSON.parse(String(init?.body)))),
    );

    expect(bodies[0]).toEqual({
      clientOrderId: 'caller-hl-1',
      asset: 'BTC',
      baseQuantity: '0.1',
      maxPricePerBase: '69000',
    });
    expect(isPerpRouteActionStep(r1)).toBe(true);
    expect(isPerpRouteFundingPreview(r1)).toBe(false);
    expect(isPerpRouteFundingStep(r1)).toBe(false);
    if (isPerpRouteActionStep(r1)) expect(r1.selectedVenue).toBe('hyperliquid_perps');

    expect(isPerpRouteActionStep(r2)).toBe(true);
    if (isPerpRouteActionStep(r2)) expect(r2.selectedVenue).toBe('polymarket_perps');
  });

  it('handles fundingPreview returning executable: false with snake_case forecast and camelCase topUp/allInUsdPerBase', async () => {
    let sentBody: unknown;
    const preview: PerpRouteFundingPreview = {
      executable: false,
      estimatedBestVenue: 'hyperliquid_perps',
      quotes: [
        {
          forecast: {
            executable: false,
            venue: 'hyperliquid_perps',
            asset: 'BTC',
            side: 'buy',
            base_quantity: '0.1',
            comparison_asset: 'USD',
            all_in_per_base: '68120.50',
            margin: {
              collateral_asset: 'USDC',
              available: '100.00',
              required: '350.00',
              shortfall: '250.00',
              wallet: 'separate',
            },
            expires_at: '2026-12-15T10:00:00Z',
          },
          allInUsdPerBase: '68125.00',
          topUp: {
            sourceDebit: '251.25',
            creditFloor: '250.00',
            feeUsd: '1.25',
            estimatedWaitMs: 12_000,
          },
          preparationStatus: 'needs_top_up',
        },
      ],
    };

    const res = await startPerpRoute(
      stagingCfg,
      WALLET,
      'tok-preview',
      {
        clientOrderId: 'caller-preview-1',
        asset: 'BTC',
        baseQuantity: '0.1',
        maxPricePerBase: '69000',
        fundingPreview: budget,
      },
      jsonFetch(preview, (_url, init) => {
        sentBody = JSON.parse(String(init?.body));
      }),
    );

    expect(sentBody).toEqual({
      clientOrderId: 'caller-preview-1',
      asset: 'BTC',
      baseQuantity: '0.1',
      maxPricePerBase: '69000',
      fundingPreview: budget,
    });
    expect(isPerpRouteFundingPreview(res)).toBe(true);
    expect(isPerpRouteFundingStep(res)).toBe(false);
    expect(isPerpRouteActionStep(res)).toBe(false);
    if (isPerpRouteFundingPreview(res)) {
      expect(res.estimatedBestVenue).toBe('hyperliquid_perps');
      expect(res.quotes[0].forecast.margin.shortfall).toBe('250.00');
      expect(res.quotes[0].allInUsdPerBase).toBe('68125.00');
      expect(res.quotes[0].topUp?.feeUsd).toBe('1.25');
    }
  });

  it('handles funding returning funding_required and expired (PERP_FUNDING_WAIT_EXPIRED)', async () => {
    const fundingReq: PerpRouteFundingStep = {
      id: '770e8400-e29b-41d4-a716-446655440002',
      status: 'funding_required',
      clientOrderId: 'caller-fund-1',
      selectedVenue: 'hyperliquid_perps',
      funding: {
        from: { venue: 'polymarket_perps', asset: 'USDC' },
        to: { venue: 'hyperliquid_perps', asset: 'USDC' },
        transferId: 'tr-123',
        amountIn: '251.25',
        minimumReceived: '250.00',
        expiresAtMs: 1_800_000_060_000,
        prepared: true,
        creditVerified: false,
        transferStatus: 'pending',
      },
      description: 'Top up Hyperliquid margin',
    };
    const expiredStep: PerpRouteFundingStep = {
      ...fundingReq,
      status: 'expired',
      funding: { ...fundingReq.funding, orderRecheck: 'refused', transferStatus: 'expired' },
      error: 'Funding wait window expired',
      errorCode: 'PERP_FUNDING_WAIT_EXPIRED',
    };

    const r1 = await startPerpRoute(
      stagingCfg,
      WALLET,
      'tok-fund',
      {
        clientOrderId: 'caller-fund-1',
        asset: 'BTC',
        baseQuantity: '0.1',
        maxPricePerBase: '69000',
        funding: budget,
      },
      jsonFetch(fundingReq),
    );
    const r2 = await startPerpRoute(
      stagingCfg,
      WALLET,
      'tok-fund',
      {
        clientOrderId: 'caller-fund-1',
        asset: 'BTC',
        baseQuantity: '0.1',
        maxPricePerBase: '69000',
        funding: budget,
      },
      jsonFetch(expiredStep),
    );

    expect(isPerpRouteFundingStep(r1)).toBe(true);
    expect(isPerpRouteActionStep(r1)).toBe(false);
    expect(isPerpRouteFundingPreview(r1)).toBe(false);
    if (isPerpRouteFundingStep(r1)) {
      expect(r1.status).toBe('funding_required');
      expect(r1.funding.transferId).toBe('tr-123');
    }

    expect(isPerpRouteFundingStep(r2)).toBe(true);
    if (isPerpRouteFundingStep(r2)) {
      expect(r2.status).toBe('expired');
      expect(r2.errorCode).toBe('PERP_FUNDING_WAIT_EXPIRED');
      expect(r2.funding.orderRecheck).toBe('refused');
    }
  });

  it('extracts fundingForecasts from 422 insufficient margin HttpError via perpRouteShortfallsOf', async () => {
    const forecast: PerpFundingForecast = {
      executable: false,
      venue: 'polymarket_perps',
      asset: 'BTC',
      side: 'buy',
      base_quantity: '0.5',
      comparison_asset: 'USD',
      all_in_per_base: '68200.00',
      margin: {
        collateral_asset: 'USDC',
        available: '50.00',
        required: '1705.00',
        shortfall: '1655.00',
        wallet: 'unified',
      },
      expires_at: '2026-12-15T10:00:00Z',
    };

    let caught: unknown;
    try {
      await startPerpRoute(
        stagingCfg,
        WALLET,
        'tok',
        { clientOrderId: 'caller-422', asset: 'BTC', baseQuantity: '0.5', maxPricePerBase: '69000' },
        jsonFetch({ error: 'Insufficient margin on all candidate venues', fundingForecasts: [forecast] }, undefined, 422),
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(perpRouteShortfallsOf(caught)).toEqual([forecast]);
    expect(perpRouteShortfallsOf(new HttpError(400, 'bad', { fundingForecasts: [forecast] }))).toBeUndefined();
    expect(perpRouteShortfallsOf(new HttpError(422, 'empty', { fundingForecasts: [] }))).toBeUndefined();
    expect(perpRouteShortfallsOf(new Error('other'))).toBeUndefined();
  });

  it('recognizes 409 CLIENT_ORDER_ID_CONFLICT via isClientOrderIdConflict', async () => {
    let caught: unknown;
    try {
      await startPerpRoute(
        stagingCfg,
        WALLET,
        'tok',
        { clientOrderId: 'dup-id', asset: 'BTC', baseQuantity: '0.1', maxPricePerBase: '69000' },
        jsonFetch(
          { error: 'clientOrderId already used for different parameters', code: 'CLIENT_ORDER_ID_CONFLICT' },
          undefined,
          409,
        ),
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(isClientOrderIdConflict(caught)).toBe(true);
    expect(isClientOrderIdConflict(new HttpError(409, 'other', { code: 'PERPS_NOT_SET_UP' }))).toBe(false);
    expect(isClientOrderIdConflict(new HttpError(422, 'wrong status', { code: 'CLIENT_ORDER_ID_CONFLICT' }))).toBe(false);
    expect(isClientOrderIdConflict(null)).toBe(false);
  });
});

describe('verifyPerpRoutedStep', () => {
  const NOW = 1_765_800_000_000; // unix seconds: 1765800000
  const EXPIRES_OK = Math.floor(NOW / 1000) + 300;
  const STEP_ID = '550e8400-e29b-41d4-a716-446655440000';
  const STEP_ID_COMPACT = '550e8400e29b41d4a716446655440000';
  const CALLER_COID = 'wallet-route-btc-001';

  const baseCtx: PerpRouteVerifyContext = {
    wallet: CHECKSUMMED_WALLET.toLowerCase(),
    asset: 'BTC',
    baseQuantity: '0.25',
    maxPricePerBase: '68500',
    clientOrderId: CALLER_COID,
    partnerId: 'test-partner',
    allowedInstruments: {
      hyperliquid_perps: ['BTC'],
      polymarket_perps: ['54', 'BTC-USD'],
    },
    now: NOW,
  };

  function makeStep(
    opts: {
      venue?: 'hyperliquid_perps' | 'polymarket_perps';
      chainId?: number;
      stepChainId?: string | null;
      primaryType?: string;
      domain?: Record<string, unknown>;
      message?: Record<string, unknown>;
      extraTypes?: Record<string, { name: string; type: string }[]>;
      omitFields?: string[];
      stepOverrides?: Partial<PerpRouteActionStep>;
      signerAddress?: string;
    } = {},
  ): PerpRouteActionStep {
    const venue = opts.venue ?? 'hyperliquid_perps';
    const isPm = venue === 'polymarket_perps';
    const primaryType = opts.primaryType ?? (isPm ? 'PlacePolymarketPerpOrder' : 'PlacePerpOrder');
    const chainId = opts.chainId ?? (isPm ? 137 : 42161);
    const baseMessage: Record<string, unknown> = {
      wallet: CHECKSUMMED_WALLET,
      account: CHECKSUMMED_WALLET,
      termsVersion: 1,
      partner: 'test-partner',
      orderType: 'limit',
      leverage: 0,
      marginMode: '',
      venue,
      instrument: isPm ? '54' : 'BTC',
      side: 'buy',
      price: '68450.5',
      quantity: '0.25',
      timeInForce: 'IOC',
      reduceOnly: false,
      postOnly: false,
      clientOrderId: STEP_ID_COMPACT,
      action: STEP_ID,
      expiresAt: EXPIRES_OK,
      ...(opts.message ?? {}),
    };
    const omit = new Set(opts.omitFields ?? []);
    const primaryFields = [
      { name: 'termsVersion', type: 'uint256' },
      { name: 'partner', type: 'string' },
      { name: 'orderType', type: 'string' },
      { name: 'leverage', type: 'uint256' },
      { name: 'marginMode', type: 'string' },
      { name: 'wallet', type: 'address' },
      ...(baseMessage.account !== undefined ? [{ name: 'account', type: 'address' }] : []),
      { name: 'venue', type: 'string' },
      { name: 'instrument', type: 'string' },
      { name: 'side', type: 'string' },
      { name: 'price', type: 'string' },
      { name: 'quantity', type: 'string' },
      { name: 'timeInForce', type: 'string' },
      { name: 'reduceOnly', type: 'bool' },
      { name: 'postOnly', type: 'bool' },
      { name: 'clientOrderId', type: 'string' },
      ...(baseMessage.action !== undefined ? [{ name: 'action', type: 'string' }] : []),
      ...(baseMessage.expiresAt !== undefined ? [{ name: 'expiresAt', type: 'uint256' }] : []),
    ].filter((f) => !omit.has(f.name));

    const typedData = {
      domain: { name: 'Kairos', version: '1', chainId, ...(opts.domain ?? {}) },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
        ],
        [primaryType]: primaryFields,
        ...(opts.extraTypes ?? {}),
      },
      primaryType,
      message: baseMessage,
    };

    return {
      id: STEP_ID,
      status: 'needs_signature',
      type: 'perpRoute',
      clientOrderId: CALLER_COID,
      selectedVenue: venue,
      request: {
        method: 'eth_signTypedData_v4',
        params: [opts.signerAddress ?? CHECKSUMMED_WALLET, JSON.stringify(typedData)],
      },
      chainId: opts.stepChainId !== undefined ? opts.stepChainId : `0x${chainId.toString(16)}`,
      description: 'Sign routed perp order',
      result: null,
      error: null,
      ...(opts.stepOverrides ?? {}),
    };
  }

  it('accepts valid PlacePerpOrder (Hyperliquid Arbitrum 42161 & 421614) and returns sanitized TypedData', () => {
    const step = makeStep({
      venue: 'hyperliquid_perps',
      chainId: 42161,
      message: { undeclaredField: 'sneaky' },
    });
    const td = verifyPerpRoutedStep(step, baseCtx);
    expect(td.primaryType).toBe('PlacePerpOrder');
    expect(td.domain).toEqual({ name: 'Kairos', version: '1', chainId: 42161 });
    expect(td.types.EIP712Domain).toBeUndefined();
    expect(td.types.PlacePerpOrder).toBeDefined();
    expect(td.message.instrument).toBe('BTC');
    expect(td.message.undeclaredField).toBeUndefined();

    // Arbitrum Sepolia testnet (421614) and caller clientOrderId binding also pass
    const testnetStep = makeStep({
      venue: 'hyperliquid_perps',
      chainId: 421614,
      message: { clientOrderId: CALLER_COID.toUpperCase(), price: '68500' },
    });
    const testnetTd = verifyPerpRoutedStep(testnetStep, baseCtx);
    expect(testnetTd.domain.chainId).toBe(421614);
  });

  it('accepts valid PlacePolymarketPerpOrder (Polygon 137) with numeric instrument and matching account', () => {
    const step = makeStep({
      venue: 'polymarket_perps',
      chainId: 137,
      message: {
        account: CHECKSUMMED_WALLET.toLowerCase(),
        instrument: '54',
        side: 'BUY',
        timeInForce: 'ioc',
        clientOrderId: STEP_ID,
      },
    });
    const td = verifyPerpRoutedStep(step, baseCtx);
    expect(td.primaryType).toBe('PlacePolymarketPerpOrder');
    expect(td.domain.chainId).toBe(137);
    expect(td.message.instrument).toBe('54');
    expect(td.message.account).toBe(CHECKSUMMED_WALLET.toLowerCase());
  });

  it('rejects tampered price above maxPricePerBase and invalid prices', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ message: { price: '68500.01' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { price: '0' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { price: '-10' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
  });

  it('rejects tampered quantity (higher or lower than baseQuantity)', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ message: { quantity: '0.26' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { quantity: '0.24' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { quantity: '0.250000001' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
  });

  it('rejects sell side, reduceOnly: true, postOnly: true, and non-IOC timeInForce', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ message: { side: 'sell' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { reduceOnly: true } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { postOnly: true } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { timeInForce: 'GTC' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
  });

  it('rejects wrong chainId, mismatched step.chainId, wrong primaryType, and wrong domain', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ venue: 'hyperliquid_perps', chainId: 137 }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ venue: 'polymarket_perps', chainId: 42161 }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() =>
      verifyPerpRoutedStep(makeStep({ venue: 'hyperliquid_perps', chainId: 42161, stepChainId: '0x89' }), baseCtx),
    ).toThrow(UnsafeSigningRequestError);
    expect(() =>
      verifyPerpRoutedStep(makeStep({ venue: 'polymarket_perps', chainId: 137, stepChainId: '0xa4b1' }), baseCtx),
    ).toThrow(UnsafeSigningRequestError);
    expect(() =>
      verifyPerpRoutedStep(makeStep({ venue: 'hyperliquid_perps', primaryType: 'PlacePolymarketPerpOrder' }), baseCtx),
    ).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ venue: 'polymarket_perps', primaryType: 'PlacePerpOrder' }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ domain: { name: 'Evil' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ domain: { version: '2' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
  });

  it('rejects wrong wallet, wrong account, wrong venue, and instrument not in allowedInstruments', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ signerAddress: OTHER_WALLET }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ message: { wallet: OTHER_WALLET } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { account: OTHER_WALLET } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { venue: 'polymarket_perps' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { instrument: 'ETH' } }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ venue: 'polymarket_perps', message: { instrument: '999' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { instrument: '' } }), { ...baseCtx, allowedInstruments: {} })).toThrow(
      UnsafeSigningRequestError,
    );
  });

  it('requires verified instruments, a current authorization and unchanged venue settings', () => {
    expect(() => verifyPerpRoutedStep(makeStep(), { ...baseCtx, allowedInstruments: {} })).toThrow(UnsafeSigningRequestError);
    for (const message of [
      { partner: 'other' },
      { marginMode: 'cross' },
      { leverage: 10 },
      { expiresAt: NOW / 1000 - 1 },
      { orderType: 'market' },
    ]) {
      expect(() => verifyPerpRoutedStep(makeStep({ message }), baseCtx)).toThrow(UnsafeSigningRequestError);
    }
  });

  it('rejects wrong clientOrderId, wrong action id, mismatched outer step.clientOrderId, and excessive expiresAt', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ message: { clientOrderId: 'deadbeef' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { action: 'other-action-id' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ stepOverrides: { clientOrderId: 'wrong-caller-id' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { expiresAt: Math.floor(NOW / 1000) + 3601 } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() => verifyPerpRoutedStep(makeStep({ message: { expiresAt: 0 } }), baseCtx)).toThrow(UnsafeSigningRequestError);
  });

  it('enforces signedView: rejects when a checked field is present in message but omitted from types', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ omitFields: ['price'] }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ omitFields: ['reduceOnly'] }), baseCtx)).toThrow(UnsafeSigningRequestError);
    expect(() => verifyPerpRoutedStep(makeStep({ omitFields: ['wallet'] }), baseCtx)).toThrow(UnsafeSigningRequestError);
  });

  it('rejects non-needs_signature steps, unsupported methods, and invalid JSON', () => {
    expect(() => verifyPerpRoutedStep(makeStep({ stepOverrides: { status: 'working' } }), baseCtx)).toThrow(
      UnsafeSigningRequestError,
    );
    expect(() =>
      verifyPerpRoutedStep(
        makeStep({ stepOverrides: { request: { method: 'personal_sign', params: ['hi', CHECKSUMMED_WALLET] } } }),
        baseCtx,
      ),
    ).toThrow(UnsafeSigningRequestError);
    expect(() =>
      verifyPerpRoutedStep(
        makeStep({ stepOverrides: { request: { method: 'eth_signTypedData_v4', params: [CHECKSUMMED_WALLET, '{bad json'] } } }),
        baseCtx,
      ),
    ).toThrow(UnsafeSigningRequestError);
  });
});
