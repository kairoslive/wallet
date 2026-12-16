import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  stringToHex,
  type Hex,
  type TransactionSerialized,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { WalletService } from '../../src/core/wallet/service';
import { MemoryStore } from '../../src/core/storage';
import type { EvmNetwork } from '../../src/core/types';
import { transferData, type FeeSettlement } from '../../src/core/predictions/fees';
import { startAnvil, ANVIL_MNEMONIC, type AnvilInstance } from '../helpers/anvil';
import { compileContracts } from '../helpers/contracts';

/**
 * Paying Predict.fun fees: one USDT transfer on BNB Chain (a local chain with id 56, USDT's code at its
 * real address), sent by the wallet or signed for Kairos to broadcast, against a stand-in Kairos that
 * checks and credits what lands on chain.
 */

const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TRADING = '0xb767404cf2c0a9af65d47e83a5c979cf07056cca';
const TREASURY = '0x3333333333333333333333333333333333333333';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const E18 = 10n ** 18n;
const AMOUNT = 5n * E18;
const host = 'execution.kairos.trade';
const SIWE = [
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

const erc20 = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

/** An RPC in front of the local chain that refuses to send raw transactions, as an unreachable one would. */
const refusingRpc = (upstream: string) =>
  proxyRpc(upstream, (c) =>
    c.method === 'eth_sendRawTransaction'
      ? { jsonrpc: '2.0', id: c.id, error: { code: -32000, message: 'rpc unavailable' } }
      : undefined,
  );

/** An RPC whose node lags: it doesn't know transactions the chain already mined. */
const laggingRpc = (upstream: string) =>
  proxyRpc(upstream, (c) =>
    c.method === 'eth_getTransactionReceipt' || c.method === 'eth_getTransactionByHash'
      ? { jsonrpc: '2.0', id: c.id, result: null }
      : undefined,
  );

async function proxyRpc(upstream: string, answer: (call: { id: number; method: string }) => unknown) {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const calls = [JSON.parse(body)].flat() as { id: number; method: string }[];
      const answers = await Promise.all(
        calls.map(
          async (c) =>
            answer(c) ??
            (
              await fetch(upstream, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(c),
              })
            ).json(),
        ),
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}

describe('Predict.fun fee settlement on BNB Chain', () => {
  let anvil: AnvilInstance;
  let service: WalletService;
  let accountId: string;
  /** The settlements Kairos has, by id; the open one is the last. */
  const settlements: FeeSettlement[] = [];
  let answers: Record<string, unknown>[] = [];
  /** What Kairos answers to /answer instead of the usual, when set. */
  let answerOverride: ((s: FeeSettlement, body: Record<string, unknown>) => Response | undefined) | undefined;

  const chain = () => createPublicClient({ transport: http(anvil.rpcUrl) });
  const treasuryBalance = () => chain().readContract({ address: USDT, abi: erc20, functionName: 'balanceOf', args: [TREASURY] });
  const nonce = () => chain().getTransactionCount({ address: USER });

  function openSettlement(): FeeSettlement {
    const id = crypto.randomUUID();
    const s: FeeSettlement = {
      id,
      venue: 'predictfun',
      status: 'awaiting_signature',
      holdingWallet: USER.toLowerCase(),
      assetKey: `evm:56:${USDT.toLowerCase()}`,
      chainId: '56',
      token: USDT.toLowerCase(),
      treasury: TREASURY,
      decimals: 18,
      amountRaw: AMOUNT.toString(),
      transactionHash: null,
      expiresAt: null,
      failure: null,
      walletRequest: {
        kind: 'transaction',
        chainId: '0x38',
        request: {
          method: 'eth_sendTransaction',
          params: [
            {
              from: USER.toLowerCase(),
              to: USDT.toLowerCase(),
              value: '0x0',
              data: transferData(TREASURY, AMOUNT),
              chainId: '0x38',
            },
          ],
        },
      },
    };
    settlements.push(s);
    return s;
  }

  /** Reading advances a submitted settlement: confirmed once its transfer is mined. */
  async function refresh(s: FeeSettlement) {
    if (s.status !== 'submitted' || !s.transactionHash) return s;
    const receipt = await chain()
      .getTransactionReceipt({ hash: s.transactionHash as Hex })
      .catch(() => undefined);
    if (receipt) Object.assign(s, { status: receipt.status === 'success' ? 'confirmed' : 'failed' });
    return s;
  }

  beforeAll(async () => {
    anvil = await startAnvil({ chainId: 56 });
    // USDT's code at its real address, holding 100 USDT for the wallet.
    const { TestToken } = compileContracts();
    const deployer = createWalletClient({ account: privateKeyToAccount(USER_KEY), transport: http(anvil.rpcUrl) });
    const hash = await deployer.deployContract({
      abi: TestToken.abi,
      bytecode: TestToken.bytecode,
      args: ['Tether USD', 'USDT', 18, 0n],
      chain: null,
    });
    const deployed = (await chain().waitForTransactionReceipt({ hash })).contractAddress!;
    await anvil.rpc('anvil_setCode', [USDT, await chain().getCode({ address: deployed })]);
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 4n]));
    await anvil.rpc('anvil_setStorageAt', [USDT, slot, `0x${(100n * E18).toString(16).padStart(64, '0')}`]);

    const fetchFn = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (u.pathname === `/v3/wallets/${USER}`) {
        return json({ wallet: USER, tradingWallet: TRADING, ready: true, balance: '0', next: null });
      }
      if (u.pathname === '/v3/actions') {
        return json({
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
      if (u.pathname === '/v3/fees/settlements' && init?.method === 'POST') {
        const open = settlements.find((s) => s.status === 'awaiting_signature' || s.status === 'submitted');
        return json(open ?? openSettlement());
      }
      const m = /^\/v3\/fees\/settlements\/([0-9a-f-]{36})(\/answer)?$/.exec(u.pathname);
      const s = m && settlements.find((x) => x.id === m[1]);
      if (s && !m[2]) return json(await refresh(s));
      if (s && m[2] && body) {
        answers.push(body);
        const override = answerOverride?.(s, body);
        if (override) return override;
        if (s.status !== 'awaiting_signature') return json({ error: 'this fee settlement no longer accepts an answer' }, 409);
        if (typeof body.signedTransaction === 'string') {
          // Kairos checks it is exactly this transfer from the paying wallet, then broadcasts it.
          const raw = body.signedTransaction as TransactionSerialized;
          const tx = parseTransaction(raw);
          const from = await recoverTransactionAddress({ serializedTransaction: raw });
          if (
            from !== USER ||
            tx.chainId !== 56 ||
            tx.to?.toLowerCase() !== USDT.toLowerCase() ||
            (tx.value ?? 0n) !== 0n ||
            tx.data !== transferData(TREASURY, AMOUNT)
          ) {
            return json({ error: 'signedTransaction is not this settlement’s transfer' }, 400);
          }
          // Kairos binds the hash before broadcasting. Only a refusal meaning it can never be mined ends the
          // settlement; any other (nonce too low, already known) leaves it submitted for reads to settle.
          const refusal = await chain()
            .sendRawTransaction({ serializedTransaction: raw })
            .then(() => undefined)
            .catch((e: Error) => e.message);
          if (refusal && /insufficient funds|intrinsic gas/i.test(refusal)) {
            Object.assign(s, { status: 'expired', failure: `the network refused the transaction: ${refusal}` });
            return json({ error: `the network refused the transaction: ${refusal}; create a new settlement` }, 422);
          }
          Object.assign(s, { status: 'submitted', transactionHash: keccak256(raw), walletRequest: null });
          return json(s);
        }
        Object.assign(s, { status: 'submitted', transactionHash: body.transactionHash, walletRequest: null });
        return json(s);
      }
      throw new Error(`unexpected request ${init?.method ?? 'GET'} ${u.pathname}`);
    }) as unknown as typeof fetch;
    service = new WalletService({ store: new MemoryStore(), session: new MemoryStore(), pbkdf2Iterations: 1000, fetchFn });
    await service.createWallet({ password: 'password123', mnemonic: ANVIL_MNEMONIC });
    const bsc = (await service.getSettings()).networks.find((n) => n.id === 'bsc') as EvmNetwork;
    await service.upsertNetwork({ ...bsc, rpcUrl: anvil.rpcUrl, history: { kind: 'none' } });
    accountId = (await service.getState()).accounts[0].id;
  }, 120_000);

  afterAll(async () => anvil?.stop());

  let paidBefore = 0n;
  beforeEach(async () => {
    // Each case starts with no open settlement.
    for (const s of settlements) if (s.status === 'awaiting_signature' || s.status === 'submitted') s.status = 'expired';
    answers = [];
    answerOverride = undefined;
    paidBefore = await treasuryBalance();
    await anvil.rpc('evm_setAutomine', [true]);
  });

  async function review() {
    const opened = await service.predictionFeeOpen(accountId, 'predictfun');
    if (opened.kind !== 'review') throw new Error(`expected a review, got ${opened.kind}`);
    return opened.review;
  }

  const payment = (r: Awaited<ReturnType<typeof review>>, broadcast: 'wallet' | 'kairos' = 'wallet') => ({
    id: r.settlement.id,
    venue: 'predictfun' as const,
    amountRaw: r.settlement.amountRaw,
    treasury: r.settlement.treasury,
    gasMaxWei: r.gasMaxWei,
    broadcast,
  });

  it('sends exactly the requested USDT transfer, answers with its hash, and confirms', async () => {
    const r = await review();
    // Only fee payments move the wallet's USDT here, so it holds what the treasury hasn't received.
    expect(r).toMatchObject({ kind: 'transaction', resuming: false, balanceRaw: (100n * E18 - paidBefore).toString() });
    expect(BigInt(r.gasMaxWei!)).toBeGreaterThan(0n);
    expect(BigInt(r.gasBalanceWei!)).toBeGreaterThan(BigInt(r.gasMaxWei!));

    const paid = await service.predictionFeePay(accountId, payment(r));
    expect(paid.status).toBe('submitted');
    expect(Object.keys(answers[0])).toEqual(['wallet', 'transactionHash']);
    const tx = await chain().getTransaction({ hash: answers[0].transactionHash as Hex });
    expect(tx).toMatchObject({
      from: USER.toLowerCase(),
      to: USDT.toLowerCase(),
      value: 0n,
      input: transferData(TREASURY, AMOUNT),
      chainId: 56,
    });
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
    await expect(service.predictionFeeSettlement(accountId, r.settlement.id)).resolves.toMatchObject({ status: 'confirmed' });
    // It shows in the wallet's activity.
    expect((await service.getLocalTxs()).find((t) => t.hash === tx.hash)?.title).toBe('Paid 5 USDT in trading fees');
  });

  it('resends the same signed transfer after a lost answer, never a second one', async () => {
    const r = await review();
    const before = await nonce();
    answerOverride = () => new Response('{"error":"internal"}', { status: 500 });
    await expect(service.predictionFeePay(accountId, payment(r))).rejects.toThrow();
    // The transfer went out; Kairos never heard. Paying again answers with the same hash.
    answerOverride = undefined;
    await expect(service.predictionFeePay(accountId, payment(r))).resolves.toMatchObject({ status: 'submitted' });
    expect(answers.map((a) => a.transactionHash)).toEqual([answers[0].transactionHash, answers[0].transactionHash]);
    expect((await nonce()) - before).toBe(1);
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
  });

  it('signs the transfer for Kairos to broadcast', async () => {
    const r = await review();
    const paid = await service.predictionFeePay(accountId, payment(r, 'kairos'));
    expect(paid.status).toBe('submitted');
    expect(Object.keys(answers[0])).toEqual(['wallet', 'signedTransaction']);
    // The mock returns submitted as soon as Anvil accepts the broadcast.
    const hash = keccak256(answers[0].signedTransaction as Hex);
    await expect(chain().waitForTransactionReceipt({ hash, pollingInterval: 50, timeout: 5000 })).resolves.toMatchObject({
      status: 'success',
    });
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
    await expect(service.predictionFeeSettlement(accountId, r.settlement.id)).resolves.toMatchObject({ status: 'confirmed' });
  });

  it('ends on a 422, and the fresh payment takes the refused one’s nonce so only one can land', async () => {
    const first = await review();
    const before = await nonce();
    answerOverride = (s) => {
      Object.assign(s, { status: 'expired', failure: 'the network refused the transaction: insufficient funds for gas' });
      return new Response(
        JSON.stringify({ error: 'the network refused the transaction: insufficient funds for gas; create a new settlement' }),
        { status: 422 },
      );
    };
    await expect(service.predictionFeePay(accountId, payment(first, 'kairos'))).resolves.toMatchObject({
      status: 'expired',
      failure: 'the network refused the transaction: insufficient funds for gas',
    });
    const refused = parseTransaction(answers[0].signedTransaction as TransactionSerialized);
    answerOverride = undefined;

    const second = await review();
    expect(second.settlement.id).not.toBe(first.settlement.id);
    await service.predictionFeePay(accountId, payment(second));
    const sent = await chain().getTransaction({ hash: answers[1].transactionHash as Hex });
    expect(sent.nonce).toBe(refused.nonce);
    expect((await nonce()) - before).toBe(1);
    // Kairos can never land the refused bytes now: that nonce is spent.
    await expect(chain().sendRawTransaction({ serializedTransaction: answers[0].signedTransaction as Hex })).rejects.toThrow();
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
  });

  it('refuses a new payment while an earlier fee transfer is still pending', async () => {
    await anvil.rpc('evm_setAutomine', [false]);
    const first = await review();
    await service.predictionFeePay(accountId, payment(first));
    // Kairos gave up on it (never saw it on chain); the transfer still sits in the mempool.
    settlements.find((s) => s.id === first.settlement.id)!.status = 'expired';
    await expect(service.predictionFeeOpen(accountId, 'predictfun')).rejects.toThrow('still pending on BNB Chain');
    await anvil.rpc('evm_mine');
    await anvil.rpc('evm_setAutomine', [true]);
    // Mined: the next payment can open.
    await expect(service.predictionFeeOpen(accountId, 'predictfun')).resolves.toMatchObject({ kind: 'review' });
  });

  it('sends nothing when the network fee rose above what was reviewed', async () => {
    const r = await review();
    const before = await nonce();
    await expect(service.predictionFeePay(accountId, { ...payment(r), gasMaxWei: '1' })).rejects.toThrow('network fee went up');
    expect(await nonce()).toBe(before);
    expect(answers).toHaveLength(0);
  });

  it('sends nothing to an RPC that serves another chain', async () => {
    const r = await review();
    const other = await startAnvil({ chainId: 1 });
    try {
      const bsc = (await service.getSettings()).networks.find((n) => n.id === 'bsc') as EvmNetwork;
      await service.upsertNetwork({ ...bsc, rpcUrl: other.rpcUrl });
      await expect(service.predictionFeePay(accountId, payment(r))).rejects.toThrow('serves another chain');
      expect(answers).toHaveLength(0);
    } finally {
      const bsc = (await service.getSettings()).networks.find((n) => n.id === 'bsc') as EvmNetwork;
      await service.upsertNetwork({ ...bsc, rpcUrl: anvil.rpcUrl });
      await other.stop();
    }
  });

  it('reports a transfer that landed but went unreported, even once the wallet’s USDT is gone', async () => {
    const r = await review();
    answerOverride = () => new Response('{"error":"internal"}', { status: 500 });
    await expect(service.predictionFeePay(accountId, payment(r))).rejects.toThrow();
    answerOverride = undefined;
    // The user then moves every USDT they have left.
    const owner = createWalletClient({ account: privateKeyToAccount(USER_KEY), transport: http(anvil.rpcUrl) });
    const left = await chain().readContract({ address: USDT, abi: erc20, functionName: 'balanceOf', args: [USER] });
    const drain = await owner.writeContract({
      address: USDT,
      abi: erc20,
      functionName: 'transfer',
      args: ['0x000000000000000000000000000000000000dEaD', left],
      chain: null,
    });
    await chain().waitForTransactionReceipt({ hash: drain });

    // Resuming needs no balance: the payment already happened, it only has to be reported.
    const again = await review();
    expect(again).toMatchObject({ settlement: { id: r.settlement.id }, resuming: true });
    expect(again.balanceRaw).toBeUndefined();
    await expect(service.predictionFeePay(accountId, payment(again))).resolves.toMatchObject({ status: 'submitted' });
    expect(answers.map((a) => a.transactionHash)).toEqual([answers[0].transactionHash, answers[0].transactionHash]);
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
    // Put the wallet's USDT back for the cases after this one.
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 4n]));
    await anvil.rpc('anvil_setStorageAt', [USDT, slot, `0x${(100n * E18).toString(16).padStart(64, '0')}`]);
  });

  it('never replaces a saved transfer on its own: Kairos ends that settlement, then one new transfer pays', async () => {
    await anvil.rpc('evm_setAutomine', [false]);
    const r = await review();
    answerOverride = () => new Response('{"error":"internal"}', { status: 500 });
    await expect(service.predictionFeePay(accountId, payment(r))).rejects.toThrow();
    answerOverride = undefined;
    const dead = answers[0].transactionHash as Hex;
    // The node drops it, and another transaction from the wallet takes its nonce: it can never land.
    await anvil.rpc('anvil_dropTransaction', [dead]);
    const owner = createWalletClient({ account: privateKeyToAccount(USER_KEY), transport: http(anvil.rpcUrl) });
    await owner.sendTransaction({ to: USER, value: 0n, nonce: parseTransaction(await savedRaw(dead)).nonce, chain: null });
    await anvil.rpc('evm_mine');
    await anvil.rpc('evm_setAutomine', [true]);

    // The wallet can't prove that from its own RPC, so it reports those same bytes, nothing new.
    const again = await review();
    expect(again).toMatchObject({ settlement: { id: r.settlement.id }, resuming: true });
    await expect(service.predictionFeePay(accountId, payment(again))).resolves.toMatchObject({ status: 'submitted' });
    expect(keccak256(answers[1].signedTransaction as Hex)).toBe(dead);
    expect((await treasuryBalance()) - paidBefore).toBe(0n);

    // An hour on, Kairos expires the hash it never saw; the next settlement is paid once.
    settlements.find((s) => s.id === r.settlement.id)!.status = 'expired';
    const fresh = await review();
    expect(fresh.settlement.id).not.toBe(r.settlement.id);
    await expect(service.predictionFeePay(accountId, payment(fresh))).resolves.toMatchObject({ status: 'submitted' });
    expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
  });

  it('never pays twice behind an RPC that lags on receipts', async () => {
    const r = await review();
    answerOverride = () => new Response('{"error":"internal"}', { status: 500 });
    await expect(service.predictionFeePay(accountId, payment(r))).rejects.toThrow();
    answerOverride = undefined;
    // The transfer landed; the wallet's RPC now says it knows nothing about it.
    const lagging = await laggingRpc(anvil.rpcUrl);
    const bsc = (await service.getSettings()).networks.find((n) => n.id === 'bsc') as EvmNetwork;
    try {
      await service.upsertNetwork({ ...bsc, rpcUrl: lagging.url });
      const again = await review();
      expect(again).toMatchObject({ resuming: true });
      await expect(service.predictionFeePay(accountId, payment(again))).resolves.toMatchObject({ status: 'submitted' });
      await expect(service.predictionFeeSettlement(accountId, r.settlement.id)).resolves.toMatchObject({ status: 'confirmed' });
      expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
    } finally {
      await service.upsertNetwork({ ...bsc, rpcUrl: anvil.rpcUrl });
      lagging.close();
    }
  });

  it('hands the signed transfer to Kairos when the wallet’s RPC can’t send it', async () => {
    const proxy = await refusingRpc(anvil.rpcUrl);
    const bsc = (await service.getSettings()).networks.find((n) => n.id === 'bsc') as EvmNetwork;
    try {
      await service.upsertNetwork({ ...bsc, rpcUrl: proxy.url });
      const r = await review();
      await expect(service.predictionFeePay(accountId, payment(r))).resolves.toMatchObject({ status: 'submitted' });
      expect(Object.keys(answers[0])).toEqual(['wallet', 'signedTransaction']);
      // The mock returns submitted as soon as Anvil accepts the broadcast.
      const hash = keccak256(answers[0].signedTransaction as Hex);
      await expect(chain().waitForTransactionReceipt({ hash, pollingInterval: 50, timeout: 5000 })).resolves.toMatchObject({
        status: 'success',
      });
      expect((await treasuryBalance()) - paidBefore).toBe(AMOUNT);
    } finally {
      await service.upsertNetwork({ ...bsc, rpcUrl: anvil.rpcUrl });
      proxy.close();
    }
  });

  /** The raw bytes the wallet saved for a transfer, read back from the chain's view of it. */
  async function savedRaw(hash: Hex): Promise<TransactionSerialized> {
    const all = (await (service as unknown as { store: { get: (k: string) => Promise<unknown> } }).store.get(
      'predictionFeeTxs',
    )) as Record<string, Record<string, { hash: string; raw: TransactionSerialized }>>;
    const found = Object.values(all)
      .flatMap((scope) => Object.values(scope))
      .find((t) => t.hash === hash);
    if (!found) throw new Error('the wallet saved no such transfer');
    return found.raw;
  }
});
