import { describe, expect, it } from 'vitest';
import { recoverTypedDataAddress, type Hex } from 'viem';
import { WalletService } from '../../src/core/wallet/service';
import { MemoryStore } from '../../src/core/storage';
import {
  HYPERLIQUID_EXCHANGE_URL,
  HYPERLIQUID_INFO_URL,
  hyperliquidUsd,
  spotToPerpsAction,
  withdrawAction,
} from '../../src/core/predictions/hyperliquid';
import { withdrawTypedData } from '../helpers/hyperliquid';

const MNEMONIC = 'test test test test test test test test test test test junk';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

type Posted = { action: Record<string, unknown>; nonce: number; signature: { r: Hex; s: Hex; v: number } };

/** A wallet whose Hyperliquid account holds `spot` free USDC on spot and `perps` withdrawable on perps. */
async function setup(o: { spot: number; perps: number; refuse?: string }) {
  const posts: Posted[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (v: unknown) => new Response(JSON.stringify(v));
    if (url === HYPERLIQUID_INFO_URL) {
      if (body.type === 'spotClearinghouseState') return json({ balances: [{ coin: 'USDC', total: String(o.spot), hold: '0' }] });
      if (body.type === 'clearinghouseState') return json({ withdrawable: String(o.perps) });
    }
    if (url === HYPERLIQUID_EXCHANGE_URL) {
      posts.push(body);
      if (o.refuse && body.action.type === 'withdraw3') return json({ status: 'err', response: o.refuse });
      return json({ status: 'ok', response: { type: 'default' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  const service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), pbkdf2Iterations: 1000, fetchFn });
  await service.createWallet({ password: 'pw-123456789', mnemonic: MNEMONIC });
  const accountId = (await service.getState()).accounts[0].id;
  return { service, accountId, posts };
}

/** Who signed a posted action, recovered from the typed data the wallet should have signed for it. */
async function signerOf(p: Posted) {
  const a = p.action;
  const built =
    a.type === 'withdraw3'
      ? withdrawAction(String(a.destination), String(a.amount), Number(a.time))
      : spotToPerpsAction(String(a.amount), Number(a.nonce));
  expect(built.action).toEqual(a);
  const sig = `${p.signature.r}${p.signature.s.slice(2)}${(p.signature.v - 27 ? 0x1c : 0x1b).toString(16)}` as Hex;
  return recoverTypedDataAddress({ ...built.typed, signature: sig } as never);
}

describe('Hyperliquid withdrawal payloads', () => {
  it('writes amounts as Hyperliquid does, never rounding up', () => {
    expect(hyperliquidUsd(22)).toBe('22');
    expect(hyperliquidUsd(20.259)).toBe('20.25');
    expect(hyperliquidUsd(0.1 + 0.2)).toBe('0.3');
  });

  it('signs the same typed data Hyperliquid documents for a withdrawal', () => {
    const fixture = withdrawTypedData(USER.toLowerCase());
    const built = withdrawAction(USER, '100', 1792280000003);
    const types = { ...fixture.types } as Record<string, unknown>;
    delete types.EIP712Domain;
    expect(built.typed).toEqual({ ...fixture, types });
    expect(built.action).toMatchObject({ type: 'withdraw3', destination: USER.toLowerCase(), signatureChainId: '0xa4b1' });
  });
  // A withdrawal *requested by Kairos* is still refused: see venues.test.ts (verifyHyperliquidRequest).
});

describe('WalletService.hyperliquidWithdraw', () => {
  it('withdraws from perps straight to its own address when perps covers it', async () => {
    const { service, accountId, posts } = await setup({ spot: 3, perps: 20.25 });
    expect(await service.hyperliquidWithdraw(accountId, '10')).toEqual({ amount: '10', receive: '9', destination: USER });
    expect(posts).toHaveLength(1);
    expect(posts[0].action).toMatchObject({ type: 'withdraw3', amount: '10', destination: USER.toLowerCase() });
    expect(await signerOf(posts[0])).toBe(USER);
  });

  it('moves the shortfall from spot to perps first, then withdraws', async () => {
    const { service, accountId, posts } = await setup({ spot: 3, perps: 20.25 });
    await service.hyperliquidWithdraw(accountId, '22');
    expect(posts.map((p) => p.action.type)).toEqual(['usdClassTransfer', 'withdraw3']);
    expect(posts[0].action).toMatchObject({ amount: '1.75', toPerp: true });
    expect(posts[1].action).toMatchObject({ amount: '22' });
    expect(posts[1].nonce).toBeGreaterThan(posts[0].nonce);
    for (const p of posts) expect(await signerOf(p)).toBe(USER);
  });

  it('refuses amounts the fee would eat or the account does not have', async () => {
    const { service, accountId, posts } = await setup({ spot: 3, perps: 20.25 });
    await expect(service.hyperliquidWithdraw(accountId, '1')).rejects.toThrow('Hyperliquid takes a 1 USDC fee');
    await expect(service.hyperliquidWithdraw(accountId, '24')).rejects.toThrow('Only 23.25 USDC is free');
    expect(posts).toEqual([]);
  });

  it("shows Hyperliquid's own reason when it refuses", async () => {
    const { service, accountId } = await setup({ spot: 0, perps: 50, refuse: 'Insufficient balance for withdrawal' });
    await expect(service.hyperliquidWithdraw(accountId, '20')).rejects.toThrow(
      'Hyperliquid: Insufficient balance for withdrawal',
    );
  });
});
