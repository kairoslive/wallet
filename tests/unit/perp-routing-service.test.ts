import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import { MemoryStore } from '../../src/core/storage';
import { WalletService } from '../../src/core/wallet/service';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import { UnsafeSigningRequestError } from '../../src/core/predictions/verify';
import { KAIROS_ENVIRONMENTS } from '../../src/core/predictions/environments';

/**
 * End-to-end mock tests for staging cross-venue perpetual routing in WalletService:
 * - GET /perpetuals/instrument-matches
 * - POST /v3/wallets/{address}/route-quote ({ product: 'perpetual' })
 * - POST /v3/wallets/{address}/perp-routes (prefunded buy, fundingPreview, funding_required, 422 shortfalls, staging gate)
 * - Signing & continuing via POST/GET /v3/actions/{id}
 * - EIP-712 verification & unified SOR debt gate (409 FEE_SETTLEMENT_REQUIRED)
 */

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const PROXY = '0x4444444444444444444444444444444444444444';
const ROUTE_ACTION_ID = '01945000-0000-8000-8000-000000004b50'; // version 8 ending in "KP" (0x4b50)
const STAGING_HOST = 'staging-execution.kairos.trade';

const SIWE = [
  `${STAGING_HOST} wants you to sign in with your Ethereum account:`,
  USER,
  '',
  'Read your Kairos orders and positions.',
  '',
  `URI: https://${STAGING_HOST}`,
  'Version: 1',
  'Chain ID: 137',
  'Nonce: perproute123',
  'Issued At: 2026-12-15T09:00:00Z',
].join('\n');

const MATCHES = [
  {
    base_asset_id: 'BTC',
    multiple_listings_on_venue: false,
    instruments: [
      {
        instrument_id: 'hl-mainnet-btc-usdt',
        venue: 'hyperliquid',
        venue_instrument_id: 'BTC',
        display_symbol: 'BTC-USDT',
        base_asset_id: 'BTC',
        quote_asset_id: 'USDT',
        collateral_asset_id: 'USDC',
        settlement_asset_id: 'USDC',
        native_quantity_unit: 'base_asset',
        status: 'active',
        execution_venue: 'hyperliquid_perps',
        execution_instrument_id: 'BTC',
      },
      {
        instrument_id: 'poly-perps-mainnet-1',
        venue: 'polymarket_perps',
        venue_instrument_id: '1',
        display_symbol: 'BTC-USD',
        base_asset_id: 'BTC',
        quote_asset_id: 'pUSD',
        collateral_asset_id: 'pUSD',
        settlement_asset_id: 'pUSD',
        native_quantity_unit: 'base_asset',
        status: 'active',
        execution_venue: 'polymarket_perps',
        execution_instrument_id: 'BTC-USD',
      },
    ],
  },
];

function perpTypedData(venue: 'hyperliquid_perps' | 'polymarket_perps', overrides: Record<string, unknown> = {}) {
  const isPoly = venue === 'polymarket_perps';
  const primaryType = isPoly ? 'PlacePolymarketPerpOrder' : 'PlacePerpOrder';
  const fields = [
    { name: 'termsVersion', type: 'uint256' },
    { name: 'wallet', type: 'address' },
    { name: 'account', type: 'address' },
    ...(isPoly ? [{ name: 'proxy', type: 'address' }] : []),
    { name: 'partner', type: 'string' },
    { name: 'venue', type: 'string' },
    { name: 'instrument', type: 'string' },
    { name: 'side', type: 'string' },
    { name: 'orderType', type: 'string' },
    { name: 'timeInForce', type: 'string' },
    { name: 'postOnly', type: 'bool' },
    { name: 'reduceOnly', type: 'bool' },
    { name: 'price', type: 'string' },
    { name: 'quantity', type: 'string' },
    { name: 'leverage', type: 'uint256' },
    { name: 'marginMode', type: 'string' },
    { name: 'clientOrderId', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'expiresAt', type: 'uint256' },
  ];
  const message: Record<string, unknown> = {
    termsVersion: '1',
    wallet: USER,
    account: USER,
    ...(isPoly ? { proxy: PROXY } : {}),
    partner: 'wallet-pilot',
    venue,
    instrument: isPoly ? 'BTC-USD' : 'BTC',
    side: 'buy',
    orderType: 'limit',
    timeInForce: 'ioc',
    postOnly: false,
    reduceOnly: false,
    price: '95150',
    quantity: '0.001',
    leverage: '0',
    marginMode: '',
    clientOrderId: ROUTE_ACTION_ID.replace(/-/g, ''),
    action: ROUTE_ACTION_ID,
    expiresAt: String(Math.floor(Date.now() / 1000) + 300),
    ...overrides,
  };
  return {
    domain: { name: 'Kairos', version: '1', chainId: isPoly ? 137 : 42161 },
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
      [primaryType]: fields,
    },
    primaryType,
    message,
  };
}

async function setupPerpRouting(
  opts: {
    production?: boolean;
    selectedVenue?: 'hyperliquid_perps' | 'polymarket_perps';
    typedOverrides?: Record<string, unknown>;
    mode?: 'prefunded' | 'shortfall' | 'funding_required' | 'fee_blocked';
  } = {},
) {
  const venue = opts.selectedVenue ?? 'polymarket_perps';
  const calls: { method: string; url: string; body: unknown }[] = [];
  let signedPayload: ReturnType<typeof perpTypedData> | undefined;
  let capturedSignature: Hex | undefined;
  let pollCount = 0;

  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });

    if (u.pathname === '/perpetuals/instrument-matches') {
      return Response.json(MATCHES);
    }
    if (u.pathname === `/v3/wallets/${USER}`) {
      // Wallet with NO prediction markets set up yet — perps routing still logs in via SIWE.
      return Response.json({
        wallet: USER,
        tradingWallet: TRADING,
        ready: false,
        next: 'setup',
        balance: '0',
      });
    }
    if (u.pathname === '/v3/actions' && method === 'POST' && body?.action?.type === 'login') {
      return Response.json({
        id: 'login',
        type: 'login',
        status: 'needs_signature',
        request: { method: 'personal_sign', params: [stringToHex(SIWE), USER] },
        description: 'Sign in',
        result: null,
        error: null,
      });
    }
    if (u.pathname === '/v3/actions/login') {
      return Response.json({
        id: 'login',
        type: 'login',
        status: 'done',
        request: null,
        description: null,
        result: { token: 'perp-siwe-tok', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
        error: null,
      });
    }
    if (u.pathname === `/v3/wallets/${USER}/route-quote`) {
      return Response.json({
        product: 'perpetual',
        quote: {
          asset: body.asset,
          side: body.side,
          base_quantity: body.baseQuantity,
          comparison_asset: 'USD',
          pricing: 'indicative_before_fees',
          best_venue: 'polymarket_perps',
          fee_basis: 'reference_taker_tiers',
          best_venue_with_fees: 'polymarket_perps',
          book_time_gap_ms: 42,
          book_read_gap_ms: 11,
          quotes: [
            {
              venue: 'polymarket_perps',
              native_instrument: 'BTC-USD',
              quote_asset: 'pUSD',
              book_time: '2026-12-15T09:00:00Z',
              book_age_ms: 80,
              conversion_time: '2026-12-15T09:00:00Z',
              usd_per_quote_unit: '1',
              gross_usd: '95.10',
              vwap_usd: '95100',
              worst_price_usd: '95120',
              taker_fee_usd: '0.019',
              net_notional_usd: '95.119',
            },
            {
              venue: 'hyperliquid_perps',
              native_instrument: 'BTC',
              quote_asset: 'USDT',
              book_time: '2026-12-15T09:00:00Z',
              book_age_ms: 120,
              conversion_time: '2026-12-15T09:00:00Z',
              usd_per_quote_unit: '1',
              gross_usd: '95.15',
              vwap_usd: '95150',
              worst_price_usd: '95180',
              taker_fee_usd: '0.0428175',
              net_notional_usd: '95.1928175',
            },
          ],
          excluded: [],
        },
      });
    }
    if (u.pathname === `/v3/wallets/${USER}/perp-routes`) {
      if (body?.fundingPreview) {
        return Response.json({
          executable: false,
          estimatedBestVenue: 'polymarket_perps',
          quotes: [
            {
              forecast: {
                executable: false,
                venue: 'polymarket_perps',
                asset: 'BTC',
                side: 'buy',
                base_quantity: body.baseQuantity,
                comparison_asset: 'USD',
                all_in_per_base: '95119',
                margin: { collateral_asset: 'pUSD', available: '5', required: '20', shortfall: '15', wallet: 'separate' },
                expires_at: new Date(Date.now() + 30_000).toISOString(),
              },
              allInUsdPerBase: '95619',
              topUp: { sourceDebit: '15.5', creditFloor: '15', feeUsd: '0.5', estimatedWaitMs: 8000 },
            },
          ],
        });
      }
      if (opts.mode === 'fee_blocked') {
        return Response.json(
          {
            error: 'unpaid SOR trading fees must be settled before the next trade',
            code: 'FEE_SETTLEMENT_REQUIRED',
            unifiedOwedMicroUsd: '12500000',
            thresholdMicroUsd: '10000000',
          },
          { status: 409 },
        );
      }
      if (opts.mode === 'shortfall') {
        return Response.json(
          {
            error: 'no prefunded perpetual route',
            fundingForecasts: [
              {
                executable: false,
                venue: 'hyperliquid_perps',
                asset: 'BTC',
                side: 'buy',
                base_quantity: '0.001',
                comparison_asset: 'USD',
                all_in_per_base: '95192.81',
                margin: { collateral_asset: 'USDC', available: '2', required: '20', shortfall: '18', wallet: 'unified' },
                expires_at: new Date(Date.now() + 30_000).toISOString(),
              },
            ],
          },
          { status: 422 },
        );
      }
      if (opts.mode === 'funding_required') {
        return Response.json({
          id: ROUTE_ACTION_ID,
          status: 'funding_required',
          clientOrderId: body.clientOrderId,
          selectedVenue: 'polymarket_perps',
          funding: {
            from: { venue: 'predictfun', asset: 'USDT' },
            to: { venue: 'polymarket_perps', asset: 'pUSD' },
            transferId: 'tr-1',
            amountIn: '16',
            minimumReceived: '15',
            expiresAtMs: Date.now() + 60_000,
            prepared: true,
          },
        });
      }
      signedPayload = perpTypedData(venue, opts.typedOverrides);
      return Response.json({
        id: ROUTE_ACTION_ID,
        status: 'needs_signature',
        clientOrderId: body.clientOrderId,
        selectedVenue: venue,
        chainId: venue === 'polymarket_perps' ? '0x89' : '0xa4b1',
        expiresAtMs: Date.now() + 60_000,
        description: `Sign ${venue} routed buy`,
        request: { method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(signedPayload)] },
        result: null,
        error: null,
      });
    }
    if (u.pathname === `/v3/actions/${ROUTE_ACTION_ID}` && method === 'POST') {
      capturedSignature = body.signature as Hex;
      return Response.json({
        id: ROUTE_ACTION_ID,
        status: 'working',
        clientOrderId: 'cid-1',
        selectedVenue: venue,
        request: null,
        description: 'Submitting',
        result: null,
        error: null,
      });
    }
    if (u.pathname === `/v3/actions/${ROUTE_ACTION_ID}` && method === 'GET') {
      pollCount += 1;
      return Response.json({
        id: ROUTE_ACTION_ID,
        status: 'done',
        clientOrderId: 'cid-1',
        selectedVenue: venue,
        request: null,
        description: null,
        error: null,
        result: {
          venue,
          orderId: 'ord-perp-1',
          clientOrderId: ROUTE_ACTION_ID,
          status: 'filled',
          filledSize: '0.001',
          avgPrice: '95120',
          final: true,
          success: true,
        },
      });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  const service = new WalletService({
    store: new MemoryStore(),
    session: new MemoryStore(),
    pbkdf2Iterations: 1000,
    fetchFn,
  });
  await service.createWallet({
    password: 'password123',
    mnemonic: 'test test test test test test test test test test test junk',
  });
  const settings = await service.getSettings();
  const env = opts.production ? KAIROS_ENVIRONMENTS.production : KAIROS_ENVIRONMENTS.staging;
  await service.updateSettings({
    apis: { ...settings.apis, ...env, kairosPartnerId: 'wallet-pilot' },
  });
  const accountId = (await service.getState()).accounts[0].id;
  return {
    service,
    accountId,
    calls,
    getSigned: () => ({ payload: signedPayload, signature: capturedSignature, pollCount }),
  };
}

describe('WalletService staging cross-venue perpetual routing', () => {
  it('discovers cross-venue matches, previews route-quote, and executes a verified Polymarket Perps routed buy', async () => {
    const { service, accountId, getSigned } = await setupPerpRouting({ selectedVenue: 'polymarket_perps' });

    const matches = await service.perpInstrumentMatches('BTC');
    expect(matches).toHaveLength(1);
    expect(matches[0].routable).toBe(true);

    const quote = await service.perpRouteQuote(accountId, { asset: 'BTC', side: 'buy', baseQuantity: '0.001' });
    expect(quote.product).toBe('perpetual');
    expect(quote.quote.best_venue_with_fees).toBe('polymarket_perps');

    const prepared = await service.perpPrepareRoutedBuy(accountId, {
      asset: 'BTC',
      baseQuantity: '0.001',
      maxPricePerBase: '97000',
      clientOrderId: 'cid-poly-1',
    });
    expect(prepared.kind).toBe('review');
    if (prepared.kind !== 'review') throw new Error('expected review');
    expect(prepared.selectedVenue).toBe('polymarket_perps');
    expect(prepared.instrument).toBe('BTC-USD');
    expect(prepared.signedPrice).toBe('95150');

    const result = await service.perpExecuteRoutedBuy(accountId, prepared.id);
    expect(result.status).toBe('filled');
    expect(result.venue).toBe('polymarket_perps');

    const { payload, signature, pollCount } = getSigned();
    expect(pollCount).toBeGreaterThanOrEqual(1);
    const { EIP712Domain: _ignored, ...types } = payload!.types;
    const recovered = await recoverTypedDataAddress({
      domain: payload!.domain,
      types,
      primaryType: payload!.primaryType,
      message: payload!.message,
      signature: signature!,
    } as never);
    expect(recovered).toBe(USER);
  });

  it('identifies a missing review as a local failure without submitting anything', async () => {
    const service = new WalletService({ store: new MemoryStore() });
    await expect(service.perpExecuteRoutedBuy('a', 'lost-review')).rejects.toMatchObject({ code: 'PERP_ROUTE_NOT_SUBMITTED' });
  });

  it('verifies Hyperliquid Perps routed buy and refuses tampered instrument/price before returning review', async () => {
    const ok = await setupPerpRouting({ selectedVenue: 'hyperliquid_perps' });
    const prepared = await ok.service.perpPrepareRoutedBuy(ok.accountId, {
      asset: 'BTC',
      baseQuantity: '0.001',
      maxPricePerBase: '97000',
      clientOrderId: 'cid-hl-1',
    });
    expect(prepared.kind).toBe('review');
    if (prepared.kind === 'review') expect(prepared.selectedVenue).toBe('hyperliquid_perps');

    const tampered = await setupPerpRouting({
      selectedVenue: 'hyperliquid_perps',
      typedOverrides: { instrument: 'ETH' }, // swapped asset!
    });
    await expect(
      tampered.service.perpPrepareRoutedBuy(tampered.accountId, {
        asset: 'BTC',
        baseQuantity: '0.001',
        maxPricePerBase: '97000',
      }),
    ).rejects.toThrow(UnsafeSigningRequestError);
  });

  it('handles fundingPreview, funding_required, 422 shortfall forecasts, unified SOR fee blocks, and production guard', async () => {
    const prev = await setupPerpRouting();
    const preview = await prev.service.perpRouteFundingPreview(prev.accountId, {
      asset: 'BTC',
      baseQuantity: '0.001',
      maxPricePerBase: '97000',
      fundingPreview: { source: { venue: 'predictfun', asset: 'USDT' }, maxDebit: '25', maxFeeUsd: '1', maxWaitMs: 15_000 },
    });
    expect(preview.executable).toBe(false);
    expect(preview.estimatedBestVenue).toBe('polymarket_perps');

    const shortfall = await setupPerpRouting({ mode: 'shortfall' });
    const sf = await shortfall.service.perpPrepareRoutedBuy(shortfall.accountId, {
      asset: 'BTC',
      baseQuantity: '0.001',
      maxPricePerBase: '97000',
    });
    expect(sf.kind).toBe('shortfall');
    if (sf.kind === 'shortfall') expect(sf.forecasts[0].margin.shortfall).toBe('18');

    const funded = await setupPerpRouting({ mode: 'funding_required' });
    const fr = await funded.service.perpPrepareRoutedBuy(funded.accountId, {
      asset: 'BTC',
      baseQuantity: '0.001',
      maxPricePerBase: '97000',
      funding: { source: { venue: 'predictfun', asset: 'USDT' }, maxDebit: '25', maxFeeUsd: '1', maxWaitMs: 15_000 },
    });
    expect(fr.kind).toBe('funding');

    const blocked = await setupPerpRouting({ mode: 'fee_blocked' });
    const err = await blocked.service
      .perpPrepareRoutedBuy(blocked.accountId, { asset: 'BTC', baseQuantity: '0.001', maxPricePerBase: '97000' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PredictionOrderError);
    expect((err as PredictionOrderError).code).toBe('FEE_SETTLEMENT_REQUIRED');
    expect((err as PredictionOrderError).fee?.unified).toBe(true);

    const prod = await setupPerpRouting({ production: true });
    await expect(
      prod.service.perpPrepareRoutedBuy(prod.accountId, { asset: 'BTC', baseQuantity: '0.001', maxPricePerBase: '97000' }),
    ).rejects.toThrow(/Kairos Staging/);
  });
});
