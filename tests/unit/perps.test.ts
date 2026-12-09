import { describe, expect, it } from 'vitest';
import {
  getPerpCandles,
  getPerpFunding,
  getPerpInstruments,
  getPerpOrders,
  getPerpPortfolio,
  getPerpSnapshot,
  getPerpTrades,
  getPerpTransfer,
  getPerpVenues,
  parseProtoDecimal,
} from '../../src/core/perps/client';
import { UnsafeSigningRequestError, verifySigningRequest } from '../../src/core/predictions/verify';
import type { KairosConfig } from '../../src/core/predictions/types';
import type { Fetch } from '../../src/core/http';
import { messageArgs } from '../../src/ui/lib/api';

const cfg: KairosConfig = {
  executionUrl: 'https://staging-execution.kairos.trade',
  dataUrl: 'https://staging-data.kairos.trade',
  marketDataUrl: 'https://staging-md.kairos.trade',
  partnerId: 'test-partner',
};

const jsonFetch =
  (body: unknown, inspect?: (url: string, init?: RequestInit) => void): Fetch =>
  async (input, init) => {
    inspect?.(String(input), init);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };

describe('perps client', () => {
  it('parses protobuf decimals and numeric strings', () => {
    expect(parseProtoDecimal({ coefficient: '62799079', scale: 5 })).toBeCloseTo(627.99079);
    expect(parseProtoDecimal({ coefficient: '77338' })).toBe(77338);
    expect(parseProtoDecimal({ coefficient: '16', scale: 7 })).toBeCloseTo(0.0000016);
    expect(parseProtoDecimal('48279.5')).toBe(48279.5);
    expect(parseProtoDecimal(null)).toBeUndefined();
  });

  it('fetches venues and instruments from data API', async () => {
    const venues = await getPerpVenues(
      cfg,
      jsonFetch([
        {
          venue: 'hyperliquid',
          environment: 'mainnet',
          instruments: true,
          book: true,
          trades: true,
          candles: true,
          funding: true,
          market_state: true,
          notes: ['ok'],
        },
      ]),
    );
    expect(venues[0].venue).toBe('hyperliquid');
    expect(venues[0].marketState).toBe(true);

    const instruments = await getPerpInstruments(
      cfg,
      { venue: 'hyperliquid_perps' },
      jsonFetch([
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
          isolated_only: false,
          max_leverage: '40',
          size_increment: '0.00001',
          execution_venue: 'hyperliquid_perps',
          execution_instrument_id: 'BTC',
        },
      ]),
    );
    expect(instruments).toHaveLength(1);
    expect(instruments[0].executionVenue).toBe('hyperliquid_perps');
    expect(instruments[0].maxLeverage).toBe(40);
  });

  it('lists every venue without a venue parameter, even when the popup’s left-out venue arrives as null', async () => {
    const urls: string[] = [];
    const fetchFn = jsonFetch([], (url) => urls.push(url));
    await getPerpInstruments(cfg, {}, fetchFn);
    // `api.perpInstruments(undefined)` crosses chrome.runtime.sendMessage as `[null]`.
    await getPerpInstruments(cfg, { venue: null, status: 'active' }, fetchFn);
    await getPerpInstruments(cfg, { venue: 'hyperliquid_perps' }, fetchFn);
    await getPerpInstruments(cfg, { venue: 'polymarket_perps' }, fetchFn);
    expect(urls).toEqual([
      'https://staging-data.kairos.trade/perpetuals/instruments',
      'https://staging-data.kairos.trade/perpetuals/instruments',
      'https://staging-data.kairos.trade/perpetuals/instruments?venue=hyperliquid',
      'https://staging-data.kairos.trade/perpetuals/instruments?venue=polymarket_perps',
    ]);
  });

  it('drops arguments left out at the end before they cross to the background', () => {
    expect(messageArgs([undefined])).toEqual([]);
    expect(messageArgs(['a', undefined, undefined])).toEqual(['a']);
    // One in the middle keeps its place.
    expect(messageArgs([undefined, 'b'])).toEqual([undefined, 'b']);
    expect(messageArgs(['a', null])).toEqual(['a', null]);
  });

  it('parses snapshot, candles, trades, and funding from market-data API', async () => {
    const snap = await getPerpSnapshot(
      cfg,
      'hyperliquid_perps',
      'BTC',
      5,
      jsonFetch({
        venue: 'hyperliquid',
        canonical_instrument_id: 'hl-mainnet-btc-usdt',
        venue_instrument_id: 'BTC',
        book: {
          bids: [{ price: '48288', quantity: '1.05', order_count: 3 }],
          asks: [{ price: '48289', quantity: '2.12', order_count: 8 }],
        },
        market_state: {
          status: 'active',
          prices: [
            { price_type: 'mark', value: '48279' },
            { price_type: 'oracle', value: '48298.2' },
          ],
          measures: [{ measure_type: 'open_interest', value: '49526.1' }],
          funding_rate: '0.0000125',
          next_funding_time_ns: 1796626800000000000,
        },
      }),
    );
    expect(snap.bestBid).toBe(48288);
    expect(snap.bestAsk).toBe(48289);
    expect(snap.markPrice).toBe(48279);
    expect(snap.oraclePrice).toBe(48298.2);
    expect(snap.openInterest).toBe(49526.1);
    expect(snap.fundingRate).toBe(0.0000125);

    const candles = await getPerpCandles(
      cfg,
      'hyperliquid_perps',
      'BTC',
      { interval: '1h', limit: 2 },
      jsonFetch({
        data: [
          {
            intervalStartNs: '1793404800000000000',
            open: { coefficient: '77338' },
            high: { coefficient: '77540' },
            low: { coefficient: '77238' },
            close: { coefficient: '77536' },
            baseVolume: { coefficient: '62799079', scale: 5 },
          },
        ],
      }),
    );
    expect(candles).toHaveLength(1);
    expect(candles[0].close).toBe(77536);
    expect(candles[0].volume).toBeCloseTo(627.99079);

    const trades = await getPerpTrades(
      cfg,
      'hyperliquid_perps',
      'BTC',
      { limit: 1 },
      jsonFetch({
        data: [
          {
            tradeId: 't1',
            eventTimeNs: '1796021034203000000',
            price: { coefficient: '60082' },
            quantity: { coefficient: '93175', scale: 5 },
            aggressorSide: 'AGGRESSOR_SIDE_BUY',
          },
        ],
      }),
    );
    expect(trades[0].side).toBe('buy');
    expect(trades[0].price).toBe(60082);

    const funding = await getPerpFunding(
      cfg,
      'hyperliquid_perps',
      'BTC',
      { limit: 1 },
      jsonFetch({
        data: [{ eventTimeNs: '1765152000031000000', rate: { coefficient: '16', scale: 7 }, paymentIntervalSeconds: '3600' }],
      }),
    );
    expect(funding[0].rate).toBeCloseTo(0.0000016);
    expect(funding[0].intervalSeconds).toBe(3600);
  });

  it('sends X-Kairos-Wallet-Api: 2 and SIWE auth on v3 perp reads', async () => {
    const seen: { url: string; headers: HeadersInit | undefined }[] = [];
    const mock = jsonFetch(
      {
        venue: 'hyperliquid_perps',
        wallet: '0x1111111111111111111111111111111111111111',
        account: null,
        positions: [],
        observedAt: null,
        readAt: '2026-12-07T00:00:00Z',
        orders: [],
      },
      (url, init) => {
        seen.push({ url, headers: init?.headers });
      },
    );

    await getPerpPortfolio(cfg, '0x1111111111111111111111111111111111111111', 'tok-123', 'hyperliquid_perps', mock);
    await getPerpOrders(
      cfg,
      '0x1111111111111111111111111111111111111111',
      'tok-123',
      { venue: 'polymarket_perps', open: true },
      mock,
    );
    await getPerpTransfer(cfg, '0x1111111111111111111111111111111111111111', 'tok-123', 'tx-1', mock);

    expect(seen).toHaveLength(3);
    for (const s of seen) {
      const h = s.headers as Record<string, string>;
      expect(h['X-Kairos-Wallet-Api']).toBe('2');
      expect(h['X-Kairos-Partner-Id']).toBe('test-partner');
      expect(h.Authorization).toBe('SIWE tok-123');
    }
    expect(seen[0].url).toContain(
      '/v3/wallets/0x1111111111111111111111111111111111111111/perp-portfolio?venue=hyperliquid_perps',
    );
    expect(seen[1].url).toContain(
      '/v3/wallets/0x1111111111111111111111111111111111111111/perp-orders?venue=polymarket_perps&open=true',
    );
    expect(seen[2].url).toContain('/v3/wallets/0x1111111111111111111111111111111111111111/perp-transfers/tx-1');
  });
});

describe('verifySigningRequest for v3 perps actions', () => {
  const wallet = '0x1111111111111111111111111111111111111111';
  const tradingWallet = '0x2222222222222222222222222222222222222222';

  it('accepts valid PlacePerpOrder and rejects mismatched instrument', () => {
    const td = {
      domain: { name: 'Kairos', version: '1', chainId: 137 },
      types: {
        PlacePerpOrder: [
          { name: 'instrument', type: 'string' },
          { name: 'side', type: 'string' },
        ],
      },
      primaryType: 'PlacePerpOrder',
      message: { instrument: 'BTC', side: 'buy' },
    };
    expect(() =>
      verifySigningRequest(
        { method: 'eth_signTypedData_v4', params: [wallet, JSON.stringify(td)] },
        {
          wallet,
          tradingWallet,
          action: {
            type: 'perpOrder',
            venue: 'hyperliquid_perps',
            instrument: 'BTC',
            side: 'buy',
            orderType: 'market',
            price: '50000',
            quantity: '0.01',
          },
        },
      ),
    ).not.toThrow();

    expect(() =>
      verifySigningRequest(
        {
          method: 'eth_signTypedData_v4',
          params: [wallet, JSON.stringify({ ...td, message: { instrument: 'ETH', side: 'buy' } })],
        },
        {
          wallet,
          tradingWallet,
          action: {
            type: 'perpOrder',
            venue: 'hyperliquid_perps',
            instrument: 'BTC',
            side: 'buy',
            orderType: 'market',
            price: '50000',
            quantity: '0.01',
          },
        },
      ),
    ).toThrow(UnsafeSigningRequestError);
  });

  it('accepts valid perpSetup, perpCancel, perpDeposit, and perpWithdraw', () => {
    const setupTd = {
      domain: { name: 'Polymarket', version: '1', chainId: 137 },
      types: { CreateProxy: [{ name: 'proxy', type: 'address' }] },
      primaryType: 'CreateProxy',
      message: { proxy: '0x3333333333333333333333333333333333333333' },
    };
    expect(() =>
      verifySigningRequest(
        { method: 'eth_signTypedData_v4', params: [wallet, JSON.stringify(setupTd)] },
        { wallet, tradingWallet, action: { type: 'perpSetup', venue: 'polymarket_perps' } },
      ),
    ).not.toThrow();

    const cancelTd = {
      domain: { name: 'Kairos', version: '1', chainId: 137 },
      types: { CancelPolymarketPerpOrder: [{ name: 'clientOrderId', type: 'string' }] },
      primaryType: 'CancelPolymarketPerpOrder',
      message: { clientOrderId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    };
    expect(() =>
      verifySigningRequest(
        { method: 'eth_signTypedData_v4', params: [wallet, JSON.stringify(cancelTd)] },
        {
          wallet,
          tradingWallet,
          action: { type: 'perpCancel', venue: 'polymarket_perps', clientOrderId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        },
      ),
    ).not.toThrow();

    const depositTd = {
      domain: { name: 'DepositWallet', version: '1', chainId: 137, verifyingContract: tradingWallet },
      types: { Batch: [{ name: 'nonce', type: 'uint256' }] },
      primaryType: 'Batch',
      message: { nonce: 1 },
    };
    expect(() =>
      verifySigningRequest(
        { method: 'eth_signTypedData_v4', params: [wallet, JSON.stringify(depositTd)] },
        { wallet, tradingWallet, action: { type: 'perpDeposit', venue: 'polymarket_perps', amount: '25' } },
      ),
    ).not.toThrow();

    const withdrawTd = {
      domain: { name: 'Polymarket', version: '1', chainId: 137 },
      types: {
        Withdraw: [
          { name: 'account', type: 'address' },
          { name: 'to', type: 'address' },
        ],
      },
      primaryType: 'Withdraw',
      message: { account: wallet, to: tradingWallet },
    };
    expect(() =>
      verifySigningRequest(
        { method: 'eth_signTypedData_v4', params: [wallet, JSON.stringify(withdrawTd)] },
        { wallet, tradingWallet, action: { type: 'perpWithdraw', venue: 'polymarket_perps', amount: '10' } },
      ),
    ).not.toThrow();
  });
});
