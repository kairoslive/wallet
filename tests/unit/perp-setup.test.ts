import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import { HttpError } from '../../src/core/http';
import { MemoryStore } from '../../src/core/storage';
import { WalletService } from '../../src/core/wallet/service';
import { ActionFailedError } from '../../src/core/predictions/client';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import { isPerpNotSetUp, perpError, perpNotSetUp } from '../../src/core/perps/setup';

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const PROXY = '0x3333333333333333333333333333333333333333';

// What Kairos answers, word for word (wallet_api/perp_polymarket.rs, perp_actions.rs).
const NO_PROXY = {
  error: 'this wallet has no Polymarket Perps trading proxy for this partner; run a perpSetup action for polymarket_perps first',
  code: 'PERPS_NOT_SET_UP',
};
const NO_ACCOUNT = { error: 'this wallet is not set up yet; run a perpSetup action for polymarket_perps first' };
const NO_HYPERLIQUID = {
  error: 'this wallet is not set up for Hyperliquid perps; run a setup action for hyperliquid first',
  code: 'PERPS_NOT_SET_UP',
};
const ALREADY_ACTIVE = {
  error: 'this wallet already has an active Polymarket Perps proxy; it can be enrolled again after that proxy expires',
  code: 'PROXY_ALREADY_ACTIVE',
};
const EXPIRING = {
  error: "the wallet's Polymarket Perps proxy expires too soon; run perpSetup after it expires",
  code: 'PROXY_EXPIRING',
};

describe('recognising a perps venue that is not enabled', () => {
  it('reads the code from a refused request, a failed step, or an error reworded earlier', () => {
    expect(perpNotSetUp(new HttpError(409, NO_PROXY.error, NO_PROXY))).toBe(true);
    expect(perpNotSetUp(new HttpError(409, NO_HYPERLIQUID.error, NO_HYPERLIQUID))).toBe(true);
    expect(perpNotSetUp(new ActionFailedError({ errorCode: 'PERPS_NOT_SET_UP', error: 'gone' } as never))).toBe(true);
    expect(perpNotSetUp(new PredictionOrderError('x', 'PERPS_NOT_SET_UP'))).toBe(true);
  });

  it('recognises a wallet Kairos has never seen, which is refused without a code', () => {
    expect(perpNotSetUp(new HttpError(409, NO_ACCOUNT.error, NO_ACCOUNT))).toBe(true);
  });

  it('leaves every other refusal alone', () => {
    expect(perpNotSetUp(new HttpError(409, ALREADY_ACTIVE.error, ALREADY_ACTIVE))).toBe(false);
    expect(perpNotSetUp(new HttpError(409, 'clientOrderId already names an order with different terms'))).toBe(false);
    expect(perpNotSetUp(new HttpError(400, 'insufficient margin'))).toBe(false);
    expect(perpNotSetUp(new HttpError(403, NO_ACCOUNT.error))).toBe(false);
    expect(perpNotSetUp(new Error('network down'))).toBe(false);
  });

  it('rewords it without naming an API action, and keeps a code the popup can read', () => {
    const e = perpError(new HttpError(409, NO_PROXY.error, NO_PROXY), 'polymarket_perps') as PredictionOrderError;
    expect(e).toBeInstanceOf(PredictionOrderError);
    expect(e.message).toBe('Polymarket Perps isn’t enabled for this wallet yet.');
    expect(isPerpNotSetUp(e)).toBe(true);
    expect((perpError(new HttpError(409, NO_HYPERLIQUID.error, NO_HYPERLIQUID), 'hyperliquid_perps') as Error).message).toBe(
      'Hyperliquid isn’t enabled for this wallet yet.',
    );
  });

  it('explains the two refusals enabling cannot fix, and passes the rest through untouched', () => {
    const expiring = perpError(new HttpError(409, EXPIRING.error, EXPIRING), 'polymarket_perps') as Error;
    expect(expiring.message).toMatch(/about to expire.*Try again in a few minutes/);
    const elsewhere = perpError(new HttpError(409, ALREADY_ACTIVE.error, ALREADY_ACTIVE), 'polymarket_perps') as Error;
    expect(elsewhere.message).toMatch(/through another app/);
    for (const e of [expiring, elsewhere]) expect(e.message).not.toMatch(/perpSetup|proxy/i);
    const other = new HttpError(400, 'insufficient margin');
    expect(perpError(other, 'polymarket_perps')).toBe(other);
  });
});

// ------------------------------------------------------------------ the wallet, against a stand-in Kairos

const host = 'execution.kairos.trade';
const siwe = [
  `${host} wants you to sign in with your Ethereum account:`,
  USER,
  '',
  'Read your Kairos orders and positions.',
  '',
  `URI: https://${host}`,
  'Version: 1',
  'Chain ID: 137',
  'Nonce: abc123def456',
  'Issued At: 2026-10-15T00:00:00Z',
].join('\n');

const SETUP_DOC = {
  domain: { name: 'Polymarket', version: '1', chainId: 137 },
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
    ],
    CreateProxy: [
      { name: 'proxy', type: 'address' },
      { name: 'expiry', type: 'uint64' },
    ],
  },
  primaryType: 'CreateProxy',
  message: { proxy: PROXY, expiry: '1765756800000' },
};

const orderDoc = (primaryType: string, message: Record<string, string>) => ({
  domain: { name: 'Kairos', version: '1', chainId: 137 },
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
    ],
    [primaryType]: Object.keys(message).map((name) => ({ name, type: 'string' })),
  },
  primaryType,
  message,
});

const BATCH_DOC = {
  domain: { name: 'DepositWallet', version: '1', chainId: 137, verifyingContract: TRADING },
  types: {
    EIP712Domain: [
      { name: 'name', type: 'string' },
      { name: 'version', type: 'string' },
      { name: 'chainId', type: 'uint256' },
      { name: 'verifyingContract', type: 'address' },
    ],
    Batch: [{ name: 'nonce', type: 'uint256' }],
  },
  primaryType: 'Batch',
  message: { nonce: '7' },
};

const WITHDRAW_DOC = {
  domain: { name: 'Polymarket', version: '1', chainId: 137 },
  types: {
    EIP712Domain: SETUP_DOC.types.EIP712Domain,
    Withdraw: [
      { name: 'account', type: 'address' },
      { name: 'to', type: 'address' },
    ],
  },
  primaryType: 'Withdraw',
  message: { account: USER, to: TRADING },
};

interface Action {
  type: string;
  venue?: string;
  venues?: string[];
  clientOrderId?: string;
  instrument?: string;
  side?: string;
  custody?: string;
}
interface Started {
  action: Action;
  refused: boolean;
}

/**
 * A Kairos that refuses perps actions until the wallet has signed a setup, as the real one does.
 * `setup` changes how the setup itself goes; `enables: false` leaves the venue refused after it.
 */
async function perpWallet(
  o: {
    enabled?: boolean;
    refusal?: { error: string; code?: string };
    setup?: { __status: number; error: string; code?: string };
    enables?: boolean;
    /** The order is asked for, signed, and only then found without a proxy: a failed step. */
    lapsesAfterSigning?: boolean;
    order?: { __status: number; error: string; code?: string };
  } = {},
) {
  let enabled = o.enabled ?? false;
  let lapse = o.lapsesAfterSigning ?? false;
  const started: Started[] = [];
  const signatures: { type: string; signature: Hex }[] = [];
  const open = new Map<string, Action>();
  const reads: string[] = [];
  const refusal = o.refusal ?? NO_PROXY;
  const step = (id: string, action: Action, doc: unknown) => ({
    id,
    type: action.type,
    status: 'needs_signature',
    request: { method: 'eth_signTypedData_v4', params: [USER, JSON.stringify(doc)] },
    description: 'Sign',
    result: null,
    error: null,
  });
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (u.pathname === `/v3/wallets/${USER}`) {
      return json({ wallet: USER, tradingWallet: TRADING, ready: true, balance: '100', next: null });
    }
    if (u.pathname === `/v3/wallets/${USER}/perp-portfolio` || u.pathname === `/v3/wallets/${USER}/perp-orders`) {
      reads.push(u.pathname.split('/').pop()!);
      if (!enabled) return json(refusal, 409);
      return json(u.pathname.endsWith('perp-orders') ? { orders: [] } : { venue: u.searchParams.get('venue'), positions: [] });
    }
    if (u.pathname === '/v3/actions') {
      const action = body!.action as Action;
      if (action.type === 'login') {
        return json({
          id: 'login',
          type: 'login',
          status: 'needs_signature',
          request: { method: 'personal_sign', params: [stringToHex(siwe), USER] },
          description: 'Sign in',
          result: null,
          error: null,
        });
      }
      const isSetup = action.type === 'perpSetup' || action.type === 'setup';
      if (isSetup && o.setup) {
        started.push({ action, refused: true });
        return json(o.setup, o.setup.__status);
      }
      if (!isSetup && o.order) {
        started.push({ action, refused: true });
        return json(o.order, o.order.__status);
      }
      if (!isSetup && !enabled && !lapse) {
        started.push({ action, refused: true });
        return json(refusal, 409);
      }
      started.push({ action, refused: false });
      const id = `a${started.length}`;
      open.set(id, action);
      if (isSetup) return json(step(id, action, SETUP_DOC));
      if (action.type === 'perpOrder') {
        return json(
          step(id, action, orderDoc('PlacePolymarketPerpOrder', { instrument: action.instrument!, side: action.side! })),
        );
      }
      if (action.type === 'perpCancel') {
        return json(step(id, action, orderDoc('CancelPolymarketPerpOrder', { clientOrderId: action.clientOrderId! })));
      }
      return json(step(id, action, action.type === 'perpWithdraw' ? WITHDRAW_DOC : BATCH_DOC));
    }
    if (u.pathname === '/v3/actions/login') {
      return json({
        id: 'login',
        type: 'login',
        status: 'done',
        request: null,
        description: null,
        result: { token: 'tok', expiresAt: new Date(Date.now() + 864e5).toISOString() },
        error: null,
      });
    }
    const id = u.pathname.split('/').pop()!;
    const action = open.get(id);
    if (!action) return json({ error: 'not found' }, 404);
    signatures.push({ type: action.type, signature: body!.signature as Hex });
    const done = (result: unknown) =>
      json({ id, type: action.type, status: 'done', request: null, description: null, result, error: null });
    if (action.type === 'perpSetup' || action.type === 'setup') {
      enabled = o.enables ?? true;
      return done({ venue: 'polymarket_perps', ready: true, custody: 'managed', wallet: USER, proxy: PROXY });
    }
    if (lapse) {
      lapse = false;
      return json({
        id,
        type: action.type,
        status: 'failed',
        request: null,
        description: null,
        result: null,
        error: NO_PROXY.error,
        errorCode: NO_PROXY.code,
      });
    }
    if (action.type === 'perpOrder') {
      return done({ venue: action.venue, orderId: 'o-1', clientOrderId: action.clientOrderId, status: 'filled' });
    }
    if (action.type === 'perpCancel')
      return done({ venue: action.venue, clientOrderId: action.clientOrderId, status: 'cancelled' });
    return done({ id: 't-1', venue: 'polymarket_perps', status: 'submitted' });
  }) as unknown as typeof fetch;
  const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), pbkdf2Iterations: 1000, fetchFn });
  await service.createWallet({
    password: 'password123',
    mnemonic: 'test test test test test test test test test test test junk',
  });
  return Object.assign(service, {
    accountId: (await service.getState()).accounts[0].id,
    started,
    signatures,
    reads,
    asked: () => started.map((s) => `${s.action.type}${s.refused ? ' (refused)' : ''}`),
  });
}

const LONG = {
  venue: 'polymarket_perps' as const,
  instrument: 'SP500-USD',
  side: 'buy' as const,
  orderType: 'market' as const,
  price: '6100',
  quantity: '0.01',
};

describe('WalletService enables a perps venue by itself', () => {
  it('places the first order in one go: refused, enabled, then the same order again', async () => {
    const w = await perpWallet();
    const result = await w.perpOrder(w.accountId, LONG);
    expect(result.status).toBe('filled');
    expect(w.asked()).toEqual(['perpOrder (refused)', 'perpSetup', 'perpOrder']);
    // Kairos holds the trading key: the wallet asks for the managed kind, and for this venue only.
    expect(w.started[1].action).toEqual({ type: 'perpSetup', venue: 'polymarket_perps', custody: 'managed' });
    // The second ask is the same order, not a second one.
    expect(w.started[2].action.clientOrderId).toBe(w.started[0].action.clientOrderId);
    expect(w.started[2].action.clientOrderId).toMatch(/^[0-9a-f]{32}$/);
    // The grant is signed by the wallet's own key.
    const { EIP712Domain: _domain, ...types } = SETUP_DOC.types;
    const signer = await recoverTypedDataAddress({
      domain: SETUP_DOC.domain,
      types,
      primaryType: 'CreateProxy',
      message: SETUP_DOC.message,
      signature: w.signatures[0].signature,
    } as never);
    expect(signer).toBe(USER);
    expect(w.signatures.map((s) => s.type)).toEqual(['perpSetup', 'perpOrder']);
  });

  it('does the same for a wallet Kairos has never seen', async () => {
    const w = await perpWallet({ refusal: NO_ACCOUNT });
    await expect(w.perpOrder(w.accountId, LONG)).resolves.toMatchObject({ status: 'filled' });
    expect(w.asked()).toEqual(['perpOrder (refused)', 'perpSetup', 'perpOrder']);
  });

  it('does nothing extra once the venue is enabled', async () => {
    const w = await perpWallet({ enabled: true });
    await w.perpOrder(w.accountId, LONG);
    expect(w.asked()).toEqual(['perpOrder']);
  });

  it('renews access that lapsed between the ask and the signature', async () => {
    const w = await perpWallet({ lapsesAfterSigning: true });
    await expect(w.perpOrder(w.accountId, LONG)).resolves.toMatchObject({ status: 'filled' });
    expect(w.asked()).toEqual(['perpOrder', 'perpSetup', 'perpOrder']);
    expect(w.started[2].action.clientOrderId).toBe(w.started[0].action.clientOrderId);
  });

  it('enables it for a cancel, a deposit and a withdrawal too', async () => {
    const cancel = await perpWallet();
    await cancel.perpCancel(cancel.accountId, 'polymarket_perps', 'ab'.repeat(16));
    expect(cancel.asked()).toEqual(['perpCancel (refused)', 'perpSetup', 'perpCancel']);

    const deposit = await perpWallet();
    await deposit.perpDeposit(deposit.accountId, '25');
    expect(deposit.asked()).toEqual(['perpDeposit (refused)', 'perpSetup', 'perpDeposit']);

    const withdraw = await perpWallet();
    await withdraw.perpWithdraw(withdraw.accountId, '10');
    expect(withdraw.asked()).toEqual(['perpWithdraw (refused)', 'perpSetup', 'perpWithdraw']);
  });

  it('enables Hyperliquid with its own setup', async () => {
    const w = await perpWallet({
      refusal: NO_HYPERLIQUID,
      setup: { __status: 503, error: 'venue paused', code: 'VENUE_PAUSED' },
    });
    await expect(w.perpOrder(w.accountId, { ...LONG, venue: 'hyperliquid_perps', instrument: 'BTC' })).rejects.toThrow(
      'venue paused',
    );
    expect(w.started[1].action).toEqual({ type: 'setup', venues: ['hyperliquid'] });
  });

  it('tries once: a venue still refused after enabling is reported, not retried', async () => {
    const w = await perpWallet({ enables: false });
    const e = await w.perpOrder(w.accountId, LONG).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PredictionOrderError);
    expect((e as PredictionOrderError).code).toBe('PERPS_NOT_SET_UP');
    expect((e as Error).message).toBe('Polymarket Perps isn’t enabled for this wallet yet.');
    expect(w.asked()).toEqual(['perpOrder (refused)', 'perpSetup', 'perpOrder (refused)']);
  });

  it('says why when the venue cannot be enabled here, and does not ask for the order again', async () => {
    const w = await perpWallet({ setup: { __status: 409, ...ALREADY_ACTIVE } });
    await expect(w.perpOrder(w.accountId, LONG)).rejects.toThrow(/already trades Polymarket Perps through another app/);
    expect(w.asked()).toEqual(['perpOrder (refused)', 'perpSetup (refused)']);
  });

  it('leaves any other refusal as it is, without enabling anything', async () => {
    const w = await perpWallet({ enabled: true, order: { __status: 400, error: 'insufficient margin for this order' } });
    await expect(w.perpOrder(w.accountId, LONG)).rejects.toThrow('insufficient margin for this order');
    expect(w.asked()).toEqual(['perpOrder (refused)']);

    const expiring = await perpWallet({ enabled: true, order: { __status: 409, ...EXPIRING } });
    await expect(expiring.perpOrder(expiring.accountId, LONG)).rejects.toThrow(/about to expire/);
    expect(expiring.asked()).toEqual(['perpOrder (refused)']);
  });

  it('never enables anything from a read: the account screen is told, and asks the user', async () => {
    const w = await perpWallet();
    const portfolio = await w.perpPortfolio(w.accountId, 'polymarket_perps').catch((x: unknown) => x);
    const orders = await w.perpOrders(w.accountId, 'polymarket_perps').catch((x: unknown) => x);
    for (const e of [portfolio, orders]) {
      expect(isPerpNotSetUp(e)).toBe(true);
      expect((e as Error).message).toBe('Polymarket Perps isn’t enabled for this wallet yet.');
    }
    expect(w.reads).toEqual(['perp-portfolio', 'perp-orders']);
    expect(w.asked()).toEqual([]);
    expect(w.signatures).toEqual([]);

    // The Enable button on that screen.
    await w.perpSetup(w.accountId, 'polymarket_perps');
    await expect(w.perpPortfolio(w.accountId, 'polymarket_perps')).resolves.toMatchObject({ positions: [] });
  });
});
