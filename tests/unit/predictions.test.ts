import { describe, expect, it } from 'vitest';
import { recoverMessageAddress, recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import { WalletService } from '../../src/core/wallet/service';
import { MemoryStore } from '../../src/core/storage';
import { verifyLoginRequest, verifySigningRequest, type VerifyContext } from '../../src/core/predictions/verify';
import {
  discoverMarkets,
  discoverSubcategories,
  getMarket,
  getPositions,
  getOrders,
  getStatus,
  runAction,
  ActionFailedError,
} from '../../src/core/predictions/client';
import type { KairosConfig, Step } from '../../src/core/predictions/types';

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const PUSD = '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb';
const CTF = '0x4d97dcd97ec945f40cf65f87097ace5ea0476045';
const SPENDER = 'e111180000d2663c0091e4f400237545b87b996b';
const POSITION_MANAGER = '0x006f54f7f9a22e0000cc2ab60031000000ae9fef';
const EXCHANGE_V3 = 'e3333700ca9d93003f00f0f71f8515005f6c00aa';
const V2_ROUTER = '12121212006e4cd160d18e3f00711da5c3372600';
const AUTO_REDEEMER = 'a1200000d0002264c9a1698e001292d00e1b00af';
const MAX = 'f'.repeat(64);
const pad = (hex: string) => hex.padStart(64, '0');

const CFG: KairosConfig = {
  executionUrl: 'https://exec.test',
  dataUrl: 'https://data.test',
  marketDataUrl: 'https://md.test',
  partnerId: 'wallet-pilot',
};

/** Shapes captured from the staging setup flow. */
function clobAuth(address = USER, chainId = 137) {
  return {
    domain: { chainId, name: 'ClobAuthDomain', version: '1' },
    message: {
      address,
      message: 'This message attests that I control the given wallet',
      nonce: 867522066,
      timestamp: '1792018079',
    },
    primaryType: 'ClobAuth',
    types: {
      ClobAuth: [
        { name: 'address', type: 'address' },
        { name: 'timestamp', type: 'string' },
        { name: 'nonce', type: 'uint256' },
        { name: 'message', type: 'string' },
      ],
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
      ],
    },
  };
}

function batch(calls: { target: string; data: string; value?: string }[], wallet = TRADING) {
  return {
    domain: { chainId: 137, name: 'DepositWallet', verifyingContract: wallet, version: '1' },
    message: { calls: calls.map((c) => ({ value: '0', ...c })), deadline: '1792018687', nonce: '0', wallet },
    primaryType: 'Batch',
    types: {
      Batch: [
        { name: 'wallet', type: 'address' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
        { name: 'calls', type: 'Call[]' },
      ],
      Call: [
        { name: 'target', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
      ],
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
    },
  };
}

const approve = (spender = SPENDER, amount = MAX) => ({ target: PUSD, data: `0x095ea7b3${pad(spender)}${amount}` });
const approveAll = (op = SPENDER) => ({ target: CTF, data: `0xa22cb465${pad(op)}${pad('1')}` });

const req = (td: unknown, address = USER) => ({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(td)] });
const setupCtx: VerifyContext = { wallet: USER, tradingWallet: TRADING, action: { type: 'setup' } };
const orderCtx: VerifyContext = {
  wallet: USER,
  tradingWallet: TRADING,
  action: { type: 'order', market: '0xcond', outcome: 'Yes', side: 'buy', price: '0.5', size: '10' },
  tokenId: '123',
};

function order(overrides: Record<string, unknown> = {}) {
  return {
    domain: {
      name: 'Polymarket CTF Exchange',
      version: '1',
      chainId: 137,
      verifyingContract: '0xe111180000d2663c0091e4f400237545b87b996b',
    },
    primaryType: 'Order',
    types: {
      Order: [
        { name: 'maker', type: 'address' },
        { name: 'signer', type: 'address' },
        { name: 'tokenId', type: 'uint256' },
        { name: 'makerAmount', type: 'uint256' },
        { name: 'takerAmount', type: 'uint256' },
        { name: 'side', type: 'uint8' },
      ],
    },
    message: {
      maker: TRADING,
      signer: USER,
      tokenId: '123',
      side: 0,
      makerAmount: '5000000',
      takerAmount: '10000000',
      ...overrides,
    },
  };
}

describe('verifySigningRequest', () => {
  it('accepts the setup ownership proof and approval batch', () => {
    expect(verifySigningRequest(req(clobAuth()), setupCtx).primaryType).toBe('ClobAuth');
    expect(
      verifySigningRequest(req(batch([approve(), approveAll(), approve('d91e80cf2e7be2e162c6513ced06f1dd0da35296')])), setupCtx)
        .primaryType,
    ).toBe('Batch');
  });

  it('refuses other signing methods and other wallets', () => {
    expect(() => verifySigningRequest({ method: 'personal_sign', params: ['0x00', USER] }, setupCtx)).toThrow(
      'unsupported signing method',
    );
    expect(() => verifySigningRequest({ method: 'eth_sendTransaction', params: [{}] }, setupCtx)).toThrow(
      'unsupported signing method',
    );
    expect(() => verifySigningRequest(req(clobAuth(), TRADING), setupCtx)).toThrow('different wallet');
    expect(() => verifySigningRequest(null, setupCtx)).toThrow('no signing request');
  });

  it('refuses the wrong chain and malformed data', () => {
    expect(() => verifySigningRequest(req(clobAuth(USER, 1)), setupCtx)).toThrow('unexpected chain 1');
    expect(() => verifySigningRequest({ method: 'eth_signTypedData_v4', params: [USER, '{nope'] }, setupCtx)).toThrow(
      'not valid JSON',
    );
  });

  it('refuses an ownership proof for another address', () => {
    expect(() => verifySigningRequest(req(clobAuth('0x70997970C51812dc3A010C7d01b50e0d17dc79C8')), setupCtx)).toThrow(
      'different wallet',
    );
  });

  it.each([
    ['a pUSD transfer', [{ target: PUSD, data: `0xa9059cbb${pad(SPENDER)}${MAX}` }], 'unexpected pUSD call'],
    [
      'an unknown contract',
      [{ target: '0x1111111111111111111111111111111111111111', data: `0x095ea7b3${pad(SPENDER)}${MAX}` }],
      'unknown contract',
    ],
    ['an unknown spender', [approve('1234567890123456789012345678901234567890')], 'unknown spender'],
    ['an unknown operator', [approveAll('1234567890123456789012345678901234567890')], 'unknown spender'],
    ['native value', [{ ...approve(), value: '1' }], 'native funds'],
    ['extra calldata', [{ target: PUSD, data: `0x095ea7b3${pad(SPENDER)}${MAX}00` }], 'unexpected arguments'],
    ['a CTF transfer', [{ target: CTF, data: `0xf242432a${pad(SPENDER)}${pad('1')}` }], 'unexpected outcome-token call'],
  ])('refuses a setup batch with %s', (_name, calls, message) => {
    expect(() => verifySigningRequest(req(batch(calls)), setupCtx)).toThrow(message);
  });

  it('accepts the Protocol V2 tail setup appends while V2 trading is on', () => {
    const pm = (op: string) => ({ target: POSITION_MANAGER, data: `0xa22cb465${pad(op)}${pad('1')}` });
    const tail = [approve(EXCHANGE_V3), pm(EXCHANGE_V3), pm(V2_ROUTER), approve(V2_ROUTER), pm(AUTO_REDEEMER)];
    expect(() => verifySigningRequest(req(batch([approve(), approveAll(), ...tail])), setupCtx)).not.toThrow();
  });

  it.each([
    [
      'a PositionManager operator outside the V2 set',
      [{ target: POSITION_MANAGER, data: `0xa22cb465${pad(SPENDER)}${pad('1')}` }],
    ],
    ['a PositionManager approve', [{ target: POSITION_MANAGER, data: `0x095ea7b3${pad(EXCHANGE_V3)}${MAX}` }]],
    ['ExchangeV3 as a v1 outcome-token operator', [approveAll(EXCHANGE_V3)]],
  ])('refuses %s', (_name, calls) => {
    expect(() => verifySigningRequest(req(batch(calls)), setupCtx)).toThrow('Refused to sign');
  });

  it('refuses a batch for a different trading wallet', () => {
    expect(() => verifySigningRequest(req(batch([approve()], '0x2222222222222222222222222222222222222222')), setupCtx)).toThrow(
      'not for your trading wallet',
    );
  });

  it('refuses contract-call batches and ownership proofs outside setup', () => {
    const cancelCtx: VerifyContext = { ...setupCtx, action: { type: 'cancel', all: true } };
    expect(() => verifySigningRequest(req(batch([approve()])), cancelCtx)).toThrow('only expected during setup');
    expect(() => verifySigningRequest(req(clobAuth()), cancelCtx)).toThrow('only expected during setup');
  });

  it('accepts the setup steps an order runs first, still checking every approval', () => {
    expect(() => verifySigningRequest(req(batch([approve()])), orderCtx)).not.toThrow();
    expect(() => verifySigningRequest(req(clobAuth()), orderCtx)).not.toThrow();
    expect(() => verifySigningRequest(req(batch([approve('0x2222222222222222222222222222222222222222')])), orderCtx)).toThrow(
      'unknown spender',
    );
  });

  it('accepts an order matching what the user confirmed', () => {
    expect(verifySigningRequest(req(order()), orderCtx).primaryType).toBe('Order');
  });

  it('checks only the fields the typed data signs', () => {
    // A decoy `contents` is not part of the Order type, so it is dropped before any check.
    const decoy = order({ makerAmount: '9000000', contents: { tokenId: '123', side: 0, makerAmount: '5000000' } });
    expect(() => verifySigningRequest(req(decoy), orderCtx)).toThrow('spends more');
  });

  it.each([
    ['another outcome token', { tokenId: '999' }, 'different outcome'],
    ['the opposite side', { side: 1 }, 'side does not match'],
    ['a larger spend', { makerAmount: '9000000' }, 'spends more'],
    ['a foreign maker', { maker: '0x3333333333333333333333333333333333333333' }, 'maker is not your wallet'],
  ])('refuses an order for %s', (_name, overrides, message) => {
    expect(() => verifySigningRequest(req(order(overrides)), orderCtx)).toThrow(message);
  });
});

// ------------------------------------------------------------------ client

function router(routes: Record<string, (init?: RequestInit) => unknown>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response(JSON.stringify({ error: `no route ${url}` }), { status: 404 });
    return new Response(JSON.stringify(routes[key](init)));
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

describe('Kairos client', () => {
  it('loads subcategories and sends the chosen slug and time cutoff to discovery', async () => {
    const tags = [{ name: 'NBA', slug: 'nba' }];
    const { fetchFn, calls } = router({
      'api/markets/discover/v2/subcategories': () => ({ subcategories: tags }),
      'api/markets/discover/v2': () => ({ markets: [] }),
    });
    expect(await discoverSubcategories(CFG, 'all', fetchFn)).toEqual([]);
    expect(await discoverSubcategories(CFG, 'sports', fetchFn)).toEqual(tags);
    expect(new URL(calls[0].url).searchParams.get('category')).toBe('sports');
    const expirationAfter = '2027-01-01T00:00:00.000Z';
    await discoverMarkets(CFG, { category: 'sports', subcategory: 'nba', expirationAfter }, fetchFn);
    expect(Object.fromEntries(new URL(calls[1].url).searchParams)).toMatchObject({
      category: 'sports',
      subcategory: 'nba',
      expiration_after: expirationAfter,
    });
  });

  it('maps discover results into events with outcomes', async () => {
    const { fetchFn, calls } = router({
      'api/markets/discover/v2': () => ({
        markets: [
          {
            id: '1',
            event_id: 'e1',
            eventTitle: 'BTC on Friday?',
            title: 'BTC on Friday?',
            volume24h: 1000,
            outcomes: [
              { id: '1', title: 'Above 80k?', outcomeLabel: '↑ 80k', price: 0.4, condition_id: '0xa' },
              { id: '2', title: 'Above 90k?', outcomeLabel: '↑ 90k', price: 0.1, condition_id: '0xb' },
            ],
          },
          { id: '3', title: 'Simple?', price: 0.7, condition_id: '0xc' },
        ],
      }),
    });
    const events = await discoverMarkets(CFG, { category: 'crypto', search: ' btc ' }, fetchFn);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      id: 'e1',
      title: 'BTC on Friday?',
      outcomes: [{ marketId: '1', label: '↑ 80k', price: 0.4 }, { marketId: '2' }],
    });
    expect(events[1].outcomes).toEqual([expect.objectContaining({ marketId: '3', conditionId: '0xc', price: 0.7 })]);
    const url = new URL(calls[0].url);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      provider: 'polymarket',
      category: 'crypto',
      search: 'btc',
      sort_by: 'volume_24h',
    });
  });

  it('loads market detail with token marks on a 0–1 scale', async () => {
    const { fetchFn, calls } = router({
      'v1/markets/polymarket/42': () => ({
        market_id: '42',
        condition_id: '0xcond',
        title: 'Will it rain?',
        status: 'open',
        tick_size: 0.01,
        neg_risk: false,
        outcomes: [
          { outcome: 'Yes', token_id: 't1' },
          { outcome: 'No', token_id: 't2' },
        ],
      }),
      'v1/marks': () => ({ marks: [{ contract_id: '0xcond', token_id: 't1', price: 63.5 }] }),
    });
    const m = await getMarket(CFG, '42', fetchFn);
    expect(m.tokens).toEqual([
      { outcome: 'Yes', tokenId: 't1', price: 0.635 },
      { outcome: 'No', tokenId: 't2' },
    ]);
    expect(decodeURIComponent(calls[1].url)).toContain('pairs=0xcond:t1,0xcond:t2');
  });

  it('explains a host that no longer serves the wallet API', async () => {
    const fetchFn = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    await expect(getStatus(CFG, USER, fetchFn)).rejects.toThrow("exec.test doesn't serve the Kairos wallet API");
  });

  it('passes 401s through for a fresh sign-in and explains other refusals on read routes', async () => {
    const status = (code: number) =>
      (async () => new Response(JSON.stringify({ error: 'Missing authorization' }), { status: code })) as unknown as typeof fetch;
    await expect(getPositions(CFG, USER, 'tok', status(401))).rejects.toMatchObject({ status: 401 });
    await expect(getOrders(CFG, USER, 'tok', {}, status(429))).rejects.toThrow('rate-limiting');
    await expect(getOrders(CFG, USER, 'tok', {}, status(403))).rejects.toThrow('refused');
  });

  it('sends the sign-in token on private reads', async () => {
    const { fetchFn, calls } = router({ 'v3/wallets': () => ({ orders: [] }) });
    await getOrders(CFG, USER, 'tok1', { open: true }, fetchFn);
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe('SIWE tok1');
  });

  it('unwraps nested positions', async () => {
    const { fetchFn } = router({
      'v3/wallets': () => ({ positions: { positions: [{ size: '5' }], resolved: [{ size: '1' }] } }),
    });
    expect(await getPositions(CFG, USER, 'tok', fetchFn)).toEqual({ open: [{ size: '5' }], resolved: [{ size: '1' }] });
  });

  it('drives an action through signing and polling, sending the partner id', async () => {
    let n = 0;
    const steps: Step[] = [
      {
        id: 'a',
        type: 'setup',
        status: 'needs_signature',
        request: { method: 'x', params: [] },
        description: 'Sign',
        result: null,
        error: null,
      },
      { id: 'a', type: 'setup', status: 'working', request: null, description: null, result: null, error: null },
      { id: 'a', type: 'setup', status: 'done', request: null, description: null, result: { ready: true }, error: null },
    ];
    const { fetchFn, calls } = router({ 'v3/actions': () => steps[n++] });
    const signed: string[] = [];
    const res = await runAction(
      CFG,
      USER,
      { type: 'setup' },
      { fetchFn, pollIntervalMs: 1, answer: async (s) => (signed.push(s.id), { signature: '0xsig' }) },
    );
    expect(res).toEqual({ ready: true });
    expect(signed).toEqual(['a']);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ signature: '0xsig' });
    for (const c of calls) {
      expect((c.init?.headers as Record<string, string>)['X-Kairos-Partner-Id']).toBe('wallet-pilot');
      expect((c.init?.headers as Record<string, string>)['X-Kairos-Wallet-Api']).toBe('2');
    }
  });

  it('throws ActionFailedError with the reason', async () => {
    const { fetchFn } = router({
      'v3/actions': () => ({
        id: 'b',
        type: 'order',
        status: 'failed',
        request: null,
        description: null,
        result: null,
        error: 'insufficient balance',
      }),
    });
    const err = await runAction(CFG, USER, { type: 'setup' }, { fetchFn, answer: async () => ({ signature: '0x' }) }).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(ActionFailedError);
    expect((err as Error).message).toBe('insufficient balance');
  });
});

// ------------------------------------------------------------------ service

describe('WalletService prediction markets', () => {
  async function setup(steps: (body: unknown) => unknown) {
    const posts: { url: string; body: unknown; headers: Headers }[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (init?.method === 'POST') posts.push({ url, body, headers: new Headers(init.headers) });
      if (url.includes('/v3/wallets/')) {
        return new Response(JSON.stringify({ wallet: USER, tradingWallet: TRADING, ready: false, balance: '0', next: 'setup' }));
      }
      if (url.includes('/v1/markets/polymarket/42')) {
        return new Response(
          JSON.stringify({
            market_id: '42',
            condition_id: '0xcond',
            title: 'Rain?',
            status: 'open',
            tick_size: 0.01,
            outcomes: [
              { outcome: 'Yes', token_id: '123' },
              { outcome: 'No', token_id: '456' },
            ],
          }),
        );
      }
      if (url.includes('/v1/marks')) return new Response(JSON.stringify({ marks: [] }));
      if (url.includes('/v3/actions')) {
        const r = steps(body) as { __status?: number };
        return new Response(JSON.stringify(r), { status: r.__status ?? 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), pbkdf2Iterations: 1000, fetchFn });
    await service.createWallet({
      password: 'password123',
      mnemonic: 'test test test test test test test test test test test junk',
    });
    const accountId = (await service.getState()).accounts[0].id;
    return { service, accountId, posts };
  }

  it('signs a valid setup with the account key', async () => {
    const td = batch([approve(), approveAll()]);
    const { service, accountId, posts } = await setup((body) =>
      (body as { signature?: string }).signature
        ? {
            id: 's',
            type: 'setup',
            status: 'done',
            request: null,
            description: null,
            result: { ready: true, tradingWallet: TRADING },
            error: null,
          }
        : {
            id: 's',
            type: 'setup',
            status: 'needs_signature',
            request: req(td),
            description: 'Approve',
            result: null,
            error: null,
          },
    );
    expect(await service.predictionSetup(accountId)).toEqual({ ready: true, tradingWallet: TRADING });
    const sig = (posts[1].body as { signature: Hex }).signature;
    const types = { ...td.types } as Record<string, unknown>;
    delete types.EIP712Domain;
    const signer = await recoverTypedDataAddress({
      domain: td.domain,
      types,
      primaryType: 'Batch',
      message: td.message,
      signature: sig,
    } as unknown as Parameters<typeof recoverTypedDataAddress>[0]);
    expect(signer).toBe(USER);
  });

  it('reconnects Polymarket with a fresh ownership proof and no order', async () => {
    const { service, accountId, posts } = await setup((body) => ({
      id: 'reconnect',
      type: 'setup',
      status: (body as { signature?: string }).signature ? 'done' : 'needs_signature',
      request: req(clobAuth()),
      description: null,
      result: { ready: true, tradingWallet: TRADING },
      error: null,
    }));

    await expect(service.predictionReconnectPolymarket(accountId)).resolves.toEqual({
      ready: true,
      tradingWallet: TRADING,
    });
    expect(posts.map((post) => post.body)).toEqual([
      { wallet: USER, action: { type: 'setup' } },
      { signature: expect.stringMatching(/^0x[0-9a-f]{130}$/i) },
    ]);
    for (const post of posts) {
      expect(post.headers.get('x-kairos-wallet-api')).toBeNull();
      expect(post.headers.get('x-kairos-partner-id')).toBe('wallet-pilot');
    }
  });

  it('refuses noncanonical Polymarket ownership proofs', () => {
    const proof = clobAuth();
    const ctx: VerifyContext = { wallet: USER, tradingWallet: TRADING, action: { type: 'setup' } };
    for (const invalid of [
      { ...proof, domain: { ...proof.domain, verifyingContract: TRADING } },
      { ...proof, domain: { ...proof.domain, chainId: '137' } },
      { ...proof, message: { ...proof.message, timestamp: 1792018079 } },
    ]) {
      expect(() => verifySigningRequest(req(invalid), ctx)).toThrow('unexpected Polymarket ownership proof');
    }
  });

  it('asks for separate trading setup when reconnect reaches an approval step', async () => {
    const { service, accountId, posts } = await setup((body) => ({
      id: 'reconnect',
      type: 'setup',
      status: 'needs_signature',
      request: req((body as { signature?: string }).signature ? batch([approve()]) : clobAuth()),
      description: null,
      result: null,
      error: null,
    }));

    await expect(service.predictionReconnectPolymarket(accountId)).rejects.toMatchObject({
      code: 'POLYMARKET_SETUP_REQUIRED',
    });
    expect(posts).toHaveLength(2);
  });

  it('exposes a definitive Polymarket signer rejection across order paths', async () => {
    const message = 'the order signer address has to be the address of the API KEY';
    const { service, accountId } = await setup((body) => {
      if ((body as { signature?: string }).signature) {
        return { __status: 422, error: message, code: 'VENUE_REJECTED' };
      }
      return {
        id: 'order',
        type: 'order',
        status: 'needs_signature',
        request: req(order()),
        description: null,
        result: null,
        error: null,
      };
    });
    await expect(
      service.predictionOrder(accountId, { marketId: '42', outcome: 'Yes', side: 'buy', price: '0.5', size: '10' }),
    ).rejects.toMatchObject({ code: 'POLYMARKET_SIGNER_MISMATCH' });
    await expect(
      service.predictionRoutedBuy(
        accountId,
        {
          marketId: '42',
          outcome: 'Yes',
          maxPrice: 0.5,
          shares: 10,
          legs: [{ key: '42', price: 0.5, size: 10 }],
        },
        true,
      ),
    ).resolves.toMatchObject({
      filled: 0,
      uncertain: false,
      legs: [{ venue: 'polymarket', status: 'failed', error: message, errorCode: 'VENUE_REJECTED' }],
    });
  });

  it.each([
    { __status: 404, error: 'unknown or expired action' },
    { id: 'order', type: 'order', status: 'failed', errorCode: 'ORDER_OUTCOME_UNKNOWN', error: 'No liquidity not proven' },
  ])('preserves an unconfirmed order when the status poll returns $error', async (poll) => {
    const { service, accountId, posts } = await setup((body) => {
      if (!body) return poll;
      if ((body as { signature?: string }).signature) return { id: 'order', type: 'order', status: 'working' };
      return {
        id: 'order',
        type: 'order',
        status: 'needs_signature',
        request: req(order()),
        description: null,
        result: null,
        error: null,
      };
    });
    await expect(
      service.predictionOrder(accountId, { marketId: '42', outcome: 'Yes', side: 'buy', price: '0.5', size: '10' }),
    ).rejects.toMatchObject({ code: 'ORDER_OUTCOME_UNKNOWN' });
    expect(posts).toHaveLength(2);
  });

  it('refuses an approval request during Polymarket reconnect', async () => {
    const { service, accountId, posts } = await setup(() => ({
      id: 'reconnect',
      type: 'setup',
      status: 'needs_signature',
      request: req(batch([approve()])),
      description: null,
      result: null,
      error: null,
    }));

    await expect(service.predictionReconnectPolymarket(accountId)).rejects.toThrow('only requests a Polymarket ownership proof');
    expect(posts).toHaveLength(1);
  });

  it('never signs a malicious batch and never submits a signature', async () => {
    const evil = batch([{ target: PUSD, data: `0xa9059cbb${pad('1234567890123456789012345678901234567890')}${MAX}` }]);
    const { service, accountId, posts } = await setup(() => ({
      id: 's',
      type: 'setup',
      status: 'needs_signature',
      request: req(evil),
      description: 'Approve',
      result: null,
      error: null,
    }));
    await expect(service.predictionSetup(accountId)).rejects.toThrow('Refused to sign');
    expect(posts).toHaveLength(1);
  });

  it('validates orders against the market before contacting Kairos', async () => {
    const { service, accountId, posts } = await setup(() => ({}));
    const base = { marketId: '42', outcome: 'Yes', side: 'buy' as const, size: '10' };
    await expect(service.predictionOrder(accountId, { ...base, price: '0.505' })).rejects.toThrow('multiple of 0.01');
    await expect(service.predictionOrder(accountId, { ...base, price: '1.2' })).rejects.toThrow('between 0 and 1');
    await expect(service.predictionOrder(accountId, { ...base, price: '0.5', outcome: 'Maybe' })).rejects.toThrow(
      'Unknown outcome',
    );
    await expect(service.predictionOrder(accountId, { ...base, price: '0.5', size: '0' })).rejects.toThrow('number of shares');
    expect(posts).toHaveLength(0);
  });

  it('places an order, binding the signature check to the chosen outcome token', async () => {
    const { service, accountId, posts } = await setup((body) =>
      (body as { signature?: string }).signature
        ? {
            id: 'o',
            type: 'order',
            status: 'done',
            request: null,
            description: null,
            result: { orderId: 'ord1', status: 'live', venueOrderId: null },
            error: null,
          }
        : {
            id: 'o',
            type: 'order',
            status: 'needs_signature',
            request: req(order()),
            description: 'Confirm',
            result: null,
            error: null,
          },
    );
    const res = await service.predictionOrder(accountId, {
      marketId: '42',
      outcome: 'yes',
      side: 'buy',
      price: '0.5',
      size: '10',
    });
    expect(res.orderId).toBe('ord1');
    expect(posts[0].body).toMatchObject({
      wallet: USER,
      action: { type: 'order', market: '0xcond', outcome: 'Yes', side: 'buy', price: '0.5', size: '10', timeInForce: 'GTC' },
    });
  });

  it('explains when the Kairos node has trading switched off', async () => {
    const { service, accountId } = await setup(() => ({ __status: 503, error: 'trading is not available on this node' }));
    await expect(
      service.predictionOrder(accountId, { marketId: '42', outcome: 'Yes', side: 'buy', price: '0.5', size: '10' }),
    ).rejects.toThrow('order placement turned off');
  });

  it('explains a venue "no liquidity" rejection', async () => {
    const { service, accountId } = await setup(() => ({
      id: 'o',
      type: 'order',
      status: 'failed',
      request: null,
      description: null,
      result: null,
      error: 'No liquidity available at this price',
    }));
    await expect(
      service.predictionOrder(accountId, {
        marketId: '42',
        outcome: 'Yes',
        side: 'buy',
        price: '0.5',
        size: '10',
        timeInForce: 'FAK',
      }),
    ).rejects.toThrow('the price moved before the order reached the exchange');
  });

  it('refuses when prediction markets are turned off', async () => {
    const { service, accountId } = await setup(() => ({}));
    const s = await service.getSettings();
    await service.updateSettings({ apis: { ...s.apis, kairosEnabled: false } });
    await expect(service.predictionStatus(accountId)).rejects.toThrow('turned off');
  });
});

// ------------------------------------------------------------------ sign-in (login action)

const siwe = (o: { domain?: string; address?: string; uri?: string; version?: string } = {}) =>
  [
    `${o.domain ?? 'exec.test'} wants you to sign in with your Ethereum account:`,
    o.address ?? USER,
    '',
    'Sign in to read your Kairos orders and positions. This cannot trade.',
    '',
    `URI: ${o.uri ?? 'https://exec.test'}`,
    `Version: ${o.version ?? '1'}`,
    'Chain ID: 137',
    'Nonce: abc123def456',
    'Issued At: 2026-10-15T00:00:00Z',
    'Expiration Time: 2026-10-16T00:00:00Z',
  ].join('\n');
const loginReq = (msg: string, address = USER) => ({ method: 'personal_sign', params: [stringToHex(msg), address] });
const loginCtx = { wallet: USER, action: { type: 'login' as const }, executionUrl: 'https://exec.test' };

describe('verifyLoginRequest', () => {
  it('accepts a Sign-In with Ethereum message for this wallet from Kairos', () => {
    expect(verifyLoginRequest(loginReq(siwe()), loginCtx)).toBe(stringToHex(siwe()));
    expect(
      verifyLoginRequest(loginReq(siwe({ domain: 'staging-execution.kairos.trade', uri: 'https://kairos.trade' })), loginCtx),
    ).toBeTruthy();
    // Plain-text params are accepted as-is.
    expect(verifyLoginRequest({ method: 'personal_sign', params: [siwe(), USER] }, loginCtx)).toBe(siwe());
  });

  it('refuses sign-ins for other sites, wallets or versions', () => {
    expect(() => verifyLoginRequest(loginReq(siwe({ domain: 'opensea.io' })), loginCtx)).toThrow('not Kairos');
    expect(() => verifyLoginRequest(loginReq(siwe({ domain: 'kairos.trade.evil.com' })), loginCtx)).toThrow('not Kairos');
    expect(() => verifyLoginRequest(loginReq(siwe({ uri: 'https://evil.com' })), loginCtx)).toThrow('not Kairos');
    expect(() => verifyLoginRequest(loginReq(siwe({ address: TRADING })), loginCtx)).toThrow('different wallet');
    expect(() => verifyLoginRequest(loginReq(siwe(), TRADING), loginCtx)).toThrow('different wallet');
    expect(() => verifyLoginRequest(loginReq(siwe({ version: '2' })), loginCtx)).toThrow('version');
    expect(() => verifyLoginRequest(loginReq('Send me your funds'), loginCtx)).toThrow('not a Sign-In with Ethereum');
    expect(() => verifyLoginRequest({ method: 'personal_sign', params: ['0xff', USER] }, loginCtx)).toThrow('not readable');
  });

  it('only signs in during a login action, and never with typed data', () => {
    expect(() => verifyLoginRequest(loginReq(siwe()), { ...loginCtx, action: { type: 'setup' } })).toThrow(
      'only expected when signing in',
    );
    expect(() => verifyLoginRequest(req(clobAuth()), loginCtx)).toThrow('unsupported signing method');
    expect(() =>
      verifySigningRequest(req(clobAuth()), { wallet: USER, tradingWallet: TRADING, action: { type: 'login' } }),
    ).toThrow('personal_sign');
  });
});

describe('WalletService sign-in for orders and positions', () => {
  // The service runs on the default (production) wallet API host.
  const host = 'execution.kairos.trade';
  const message = siwe({ domain: host, uri: `https://${host}` });
  async function setup(opts: { next?: 'setup' | null; login?: () => unknown; ordersDown?: boolean } = {}) {
    const log = {
      logins: 0,
      signatures: [] as string[],
      auth: [] as (string | null)[],
      publicAuth: [] as (string | null)[],
      accept: new Set<string>(),
    };
    let n = 0;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (url.endsWith('/v3/actions')) {
        if (opts.login) return json(opts.login(), 422);
        log.logins++;
        return json({
          id: `l${++n}`,
          type: 'login',
          status: 'needs_signature',
          request: loginReq(message),
          description: 'Sign in',
          result: null,
          error: null,
        });
      }
      if (/\/v3\/actions\/l\d+$/.test(url)) {
        log.signatures.push(body.signature);
        const token = `tok${n}`;
        log.accept.add(token);
        return json({
          id: 'l',
          type: 'login',
          status: 'done',
          request: null,
          description: null,
          result: { token, expiresAt: '2999-01-01T00:00:00Z' },
          error: null,
        });
      }
      if (url.includes('/trader-stats/positions/')) {
        log.publicAuth.push(new Headers(init?.headers).get('authorization'));
        return json({ performance: { total_realized_pnl: '1.5' }, open_positions: [], closed_positions: [] });
      }
      if (/\/(orders|positions)/.test(url)) {
        const auth = new Headers(init?.headers).get('authorization');
        log.auth.push(auth);
        if (!auth || !log.accept.has(auth.replace('SIWE ', ''))) return json({ error: 'sign-in token has expired' }, 401);
        if (url.includes('/orders') && opts.ordersDown) return json({ error: 'upstream unavailable' }, 503);
        return url.includes('/orders')
          ? json({ orders: [{ id: 'o1' }] })
          : json({ positions: { positions: [{ net_size: '5' }], resolved: [], closed: [] } });
      }
      if (url.includes('/v3/wallets/')) {
        return json({
          wallet: USER,
          tradingWallet: TRADING,
          ready: opts.next !== 'setup',
          balance: '0',
          next: opts.next ?? null,
        });
      }
      return json({}, 404);
    }) as unknown as typeof fetch;
    const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), pbkdf2Iterations: 1000, fetchFn });
    await service.createWallet({
      password: 'password123',
      mnemonic: 'test test test test test test test test test test test junk',
    });
    const accountId = (await service.getState()).accounts[0].id;
    return { service, accountId, log };
  }

  it('signs in once with the account key and reuses the token', async () => {
    const { service, accountId, log } = await setup();
    expect((await service.predictionOrders(accountId, true)).map((o) => o.id)).toEqual(['o1']);
    expect((await service.predictionPositions(accountId)).positions.map((p) => p.shares)).toEqual([5]);
    expect(log.logins).toBe(1);
    // Orders, positions, and the recent orders positions checks on-chain, all on one sign-in.
    expect(log.auth).toEqual(['SIWE tok1', 'SIWE tok1', 'SIWE tok1']);
    // Past positions come from public trader stats: the sign-in token never goes there.
    expect(log.publicAuth).toEqual([null]);
    expect(await recoverMessageAddress({ message, signature: log.signatures[0] as Hex })).toBe(USER);
  });

  it('still shows positions when the recent orders read fails', async () => {
    const { service, accountId } = await setup({ ordersDown: true });
    expect((await service.predictionPositions(accountId)).positions.map((p) => p.shares)).toEqual([5]);
  });

  it('shares one sign-in between concurrent reads', async () => {
    const { service, accountId, log } = await setup();
    await Promise.all([service.predictionOrders(accountId), service.predictionPositions(accountId)]);
    expect(log.logins).toBe(1);
  });

  it('signs in again when Kairos rejects the token, and after a lock', async () => {
    const { service, accountId, log } = await setup();
    await service.predictionOrders(accountId);
    log.accept.clear();
    expect((await service.predictionOrders(accountId)).map((o) => o.id)).toEqual(['o1']);
    expect(log.logins).toBe(2);
    expect(log.auth.slice(-2)).toEqual(['SIWE tok1', 'SIWE tok2']);

    await service.lock();
    await service.unlock('password123');
    await service.predictionOrders(accountId);
    expect(log.logins).toBe(3);
  });

  it("shows nothing for a wallet that isn't set up, without signing in", async () => {
    const { service, accountId, log } = await setup({ next: 'setup' });
    expect(await service.predictionOrders(accountId)).toEqual([]);
    expect((await service.predictionPositions(accountId)).positions).toEqual([]);
    expect(log.logins).toBe(0);
  });

  it('explains a Kairos node that predates sign-in', async () => {
    const { service, accountId } = await setup({
      login: () =>
        'Failed to deserialize the JSON body into the target type: action.type: unknown variant `login`, expected one of `setup`, `order`, `cancel`',
    });
    await expect(service.predictionPositions(accountId)).rejects.toThrow("doesn't support signing in yet");
  });
});
