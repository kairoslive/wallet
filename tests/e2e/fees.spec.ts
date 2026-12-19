import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Page } from '@playwright/test';
import { test, expect, onboardWithMnemonic } from './fixtures';
import { startAnvil, type AnvilInstance } from '../helpers/anvil';
import { compileContracts } from '../helpers/contracts';

/**
 * Trading fees end to end in the built extension, against a stand-in Kairos wallet API and market
 * data, a stand-in Polygon RPC, and a local chain playing BNB Chain with USDT's code at its address.
 * Nothing here reaches the public internet.
 */

const SHOTS = process.env.SHOTS_DIR;
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const USER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TRADING = '0x26ca00000000000000000000000000000000e90b';
const TREASURY = '0x3333333333333333333333333333333333333333';
const PUSD = '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const MARKET_ID = '601826';
const COND = '0x9a68a7b7a0c4f6c3d7b8e2f1a3b5c7d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f';
const YES = '109876868437950584369987384406356259939519193117253465815665152916226511121427';
const NO = '209876868437950584369987384406356259939519193117253465815665152916226511121427';
const E18 = 10n ** 18n;

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const transfer = (to: string, amount: bigint) => `0xa9059cbb${word(to)}${word(amount.toString(16))}`;

interface Settlement {
  id: string;
  venue: 'polymarket' | 'predictfun';
  status: 'awaiting_signature' | 'submitted' | 'confirmed' | 'failed' | 'expired';
  amountRaw: string;
  transactionHash: string | null;
  failure: string | null;
  doc?: ReturnType<typeof batchDoc>;
  reads: number;
}

function batchDoc(amount: bigint) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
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
    },
    domain: { name: 'DepositWallet', version: '1', chainId: '137', verifyingContract: TRADING },
    primaryType: 'Batch',
    message: {
      wallet: TRADING,
      nonce: '3',
      deadline: String(Math.floor(Date.now() / 1000) + 1800),
      calls: [{ target: PUSD, value: '0', data: transfer(TREASURY, amount) }],
    },
  };
}

const erc20 = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

let server: Server;
let base = '';
let anvil: AnvilInstance;
/** Fees owed per venue, in base units. */
let owed: Record<'polymarket' | 'predictfun', bigint>;
let settlements: Settlement[];
/** Buys are refused with FEE_SETTLEMENT_REQUIRED while Polymarket fees are owed. */
let blockBuys: boolean;
/** The next Polymarket answer arrives too late: Kairos expires the settlement (410). */
let expireNextAnswer: boolean;
let orderSignatures: number;
/** What each placed order adds to the Polymarket fees owed, as its fill would. */
let feePerFill: bigint;

const view = (s: Settlement) => {
  const poly = s.venue === 'polymarket';
  return {
    id: s.id,
    venue: s.venue,
    status: s.status,
    holdingWallet: poly ? TRADING : USER.toLowerCase(),
    assetKey: poly ? `evm:137:${PUSD}` : `evm:56:${USDT.toLowerCase()}`,
    chainId: poly ? '137' : '56',
    token: poly ? PUSD : USDT.toLowerCase(),
    treasury: TREASURY,
    decimals: poly ? 6 : 18,
    amountRaw: s.amountRaw,
    transactionHash: s.transactionHash,
    expiresAt: poly ? new Date(Date.now() + 1_800_000).toISOString() : null,
    failure: s.failure,
    walletRequest:
      s.status !== 'awaiting_signature'
        ? null
        : poly
          ? {
              kind: 'signature',
              chainId: '0x89',
              request: { method: 'eth_signTypedData_v4', params: [USER.toLowerCase(), JSON.stringify(s.doc)] },
            }
          : {
              kind: 'transaction',
              chainId: '0x38',
              request: {
                method: 'eth_sendTransaction',
                params: [
                  {
                    from: USER.toLowerCase(),
                    to: USDT.toLowerCase(),
                    value: '0x0',
                    data: transfer(TREASURY, BigInt(s.amountRaw)),
                    chainId: '0x38',
                  },
                ],
              },
            },
  };
};

const fees = () => ({
  venues: [
    {
      venue: 'polymarket',
      holdingWallet: TRADING,
      assetKey: `evm:137:${PUSD}`,
      decimals: 6,
      owedRaw: owed.polymarket.toString(),
      thresholdRaw: '10000000',
      settlementBlocking: true,
      settlement: null,
    },
    {
      venue: 'predictfun',
      holdingWallet: USER.toLowerCase(),
      assetKey: `evm:56:${USDT.toLowerCase()}`,
      decimals: 18,
      owedRaw: owed.predictfun.toString(),
      thresholdRaw: (10n * E18).toString(),
      settlementBlocking: false,
      settlement: null,
    },
  ],
});

const orderDoc = (makerAmount: string, takerAmount: string) => ({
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
  message: { maker: TRADING, signer: USER, tokenId: YES, side: 0, makerAmount, takerAmount },
});

/** Reading a settlement advances it: confirmed on the second read after it was answered. */
async function advance(s: Settlement) {
  if (s.status !== 'submitted') return;
  s.reads++;
  if (s.venue === 'predictfun') {
    const receipt = await createPublicClient({ transport: http(anvil.rpcUrl) })
      .getTransactionReceipt({ hash: s.transactionHash as Hex })
      .catch(() => undefined);
    if (!receipt) return;
  } else if (s.reads < 2) {
    return;
  }
  s.status = 'confirmed';
  owed[s.venue] -= BigInt(s.amountRaw);
  if (s.venue === 'polymarket') blockBuys = false;
}

test.beforeAll(async () => {
  anvil = await startAnvil({ chainId: 56 });
  const { TestToken } = compileContracts();
  const chain = createPublicClient({ transport: http(anvil.rpcUrl) });
  const deployer = createWalletClient({ account: privateKeyToAccount(USER_KEY), transport: http(anvil.rpcUrl) });
  const hash = await deployer.deployContract({
    abi: TestToken.abi,
    bytecode: TestToken.bytecode,
    args: ['Tether USD', 'USDT', 18, 0n],
    chain: null,
  });
  const deployed = (await chain.waitForTransactionReceipt({ hash })).contractAddress!;
  await anvil.rpc('anvil_setCode', [USDT, await chain.getCode({ address: deployed })]);
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 4n]));
  await anvil.rpc('anvil_setStorageAt', [USDT, slot, `0x${word((100n * E18).toString(16))}`]);

  server = createServer((req, res) => {
    const url = new URL(req.url!, base);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => void handle(url, req.method ?? 'GET', raw ? JSON.parse(raw) : undefined));
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify(v));
    };
    async function handle(url: URL, method: string, body: Record<string, unknown> | undefined) {
      const p = url.pathname;
      // Polygon: every holder has plenty of pUSD and no outcome shares.
      if (p === '/polygon-rpc') {
        const calls = [body].flat() as unknown as { id: number; method: string; params: { data?: string; input?: string }[] }[];
        const answer = calls.map((c) => {
          const ok = (result: unknown) => ({ jsonrpc: '2.0', id: c.id, result });
          if (c.method === 'eth_chainId') return ok('0x89');
          if (c.method === 'eth_call') {
            const input = c.params[0].data ?? c.params[0].input ?? '0x';
            if (input.startsWith('0x70a08231')) return ok(`0x${word((10n ** 12n).toString(16))}`);
            if (input.startsWith('0x4e1273f4')) {
              const n = Number(BigInt(`0x${input.slice(10 + 64 * 2, 10 + 64 * 3)}`));
              return ok(`0x${word('20')}${word(n.toString(16))}${word('0').repeat(n)}`);
            }
            return ok(`0x${word('0')}`);
          }
          if (c.method === 'eth_getBalance') return ok('0xde0b6b3a7640000');
          if (c.method === 'eth_blockNumber') return ok('0x1');
          return { jsonrpc: '2.0', id: c.id, error: { code: -32601, message: 'unsupported' } };
        });
        return json(Array.isArray(body) ? answer : answer[0]);
      }
      if (p === `/v3/wallets/${USER}`) {
        return json({
          wallet: USER,
          tradingWallet: TRADING,
          ready: true,
          balance: '100',
          next: null,
          venues: {
            polymarket: { ready: true, next: null, tradingWallet: TRADING, balance: '100', currency: 'pUSD' },
            predictfun: { ready: true, next: null, balance: '100', currency: 'USDT' },
          },
        });
      }
      if (p === '/v3/actions' && method === 'POST') {
        const action = body?.action as { type: string; size?: string; price?: string };
        if (action.type === 'login') {
          const msg = [
            `${new URL(base).host} wants you to sign in with your Ethereum account:`,
            USER,
            '',
            'Read your Kairos orders and positions.',
            '',
            `URI: ${base}`,
            'Version: 1',
            'Chain ID: 137',
            'Nonce: e2e12345',
            `Issued At: ${new Date().toISOString()}`,
          ].join('\n');
          return json({
            id: 'login',
            type: 'login',
            status: 'needs_signature',
            request: { method: 'personal_sign', params: [stringToHex(msg), USER] },
            description: 'Sign in',
            result: null,
            error: null,
          });
        }
        if (blockBuys) {
          return json(
            {
              error: 'unpaid trading fees must be settled before the next trade',
              code: 'FEE_SETTLEMENT_REQUIRED',
              assetKey: `evm:137:${PUSD}`,
              owedRaw: owed.polymarket.toString(),
              thresholdRaw: '10000000',
            },
            409,
          );
        }
        const size = Number(action.size);
        const maker = String(Math.round(size * Number(action.price) * 1e6));
        return json({
          id: 'order',
          type: 'order',
          status: 'needs_signature',
          request: {
            method: 'eth_signTypedData_v4',
            params: [USER, JSON.stringify(orderDoc(maker, String(Math.round(size * 1e6))))],
          },
          estimatedFee: {
            assetKey: `evm:137:${PUSD}`,
            decimals: 6,
            kairosFee: '0.025',
            partnerFee: '0.0125',
            totalFee: '0.0375',
            maxFeeBps: 75,
            partnerMaxFeeBps: 25,
          },
          description: 'Confirm your order',
          result: null,
          error: null,
        });
      }
      if (p === '/v3/actions/login') {
        return json({
          id: 'login',
          type: 'login',
          status: 'done',
          request: null,
          description: null,
          result: { token: 'e2e-token', expiresAt: new Date(Date.now() + 864e5).toISOString() },
          error: null,
        });
      }
      if (p === '/v3/actions/order') {
        orderSignatures++;
        owed.polymarket += feePerFill;
        return json({
          id: 'order',
          type: 'order',
          status: 'done',
          request: null,
          description: null,
          result: { orderId: 'ord-e2e', status: 'live', venueOrderId: null },
          error: null,
        });
      }
      if (p === '/v3/fees') return json(fees());
      if (p === '/v3/fees/settlements' && method === 'POST') {
        const venue = body!.venue as Settlement['venue'];
        const open = settlements.find(
          (s) => s.venue === venue && (s.status === 'awaiting_signature' || s.status === 'submitted'),
        );
        if (open) return json(view(open));
        if (owed[venue] <= 0n) return json({ error: 'this wallet has no unpaid fees' }, 409);
        const s: Settlement = {
          id: crypto.randomUUID(),
          venue,
          status: 'awaiting_signature',
          amountRaw: owed[venue].toString(),
          transactionHash: null,
          failure: null,
          doc: venue === 'polymarket' ? batchDoc(owed[venue]) : undefined,
          reads: 0,
        };
        settlements.push(s);
        return json(view(s));
      }
      const m = /^\/v3\/fees\/settlements\/([0-9a-f-]{36})(\/answer)?$/.exec(p);
      const s = m ? settlements.find((x) => x.id === m[1]) : undefined;
      if (s && !m![2]) {
        await advance(s);
        return json(view(s));
      }
      if (s && m![2]) {
        if (s.status !== 'awaiting_signature') return json({ error: 'this fee settlement no longer accepts an answer' }, 409);
        if (s.venue === 'polymarket') {
          if (expireNextAnswer) {
            expireNextAnswer = false;
            Object.assign(s, { status: 'expired', failure: 'the batch deadline passed unsigned' });
            return json({ error: 'this fee settlement expired; create a new one' }, 410);
          }
          // Kairos credits only a signature by the owner over exactly this batch.
          const signer = await recoverTypedDataAddress({ ...(s.doc as object), signature: body!.signature as Hex } as never);
          if (signer !== USER) return json({ error: 'signature does not authorize this fee settlement' }, 401);
          Object.assign(s, { status: 'submitted', transactionHash: `0x${'5e'.repeat(32)}` });
          return json(view(s));
        }
        Object.assign(s, { status: 'submitted', transactionHash: body!.transactionHash });
        return json(view(s));
      }
      // Market data for the one market the buy runs on.
      if (p === `/v1/markets/polymarket/${MARKET_ID}`) {
        return json({
          market_id: MARKET_ID,
          condition_id: COND,
          title: 'Will it rain in Lisbon tomorrow?',
          status: 'open',
          tick_size: 0.01,
          neg_risk: false,
          outcomes: [
            { outcome: 'Yes', token_id: YES },
            { outcome: 'No', token_id: NO },
          ],
        });
      }
      if (p === '/v1/marks')
        return json({
          marks: [
            { token_id: YES, price: 50 },
            { token_id: NO, price: 50 },
          ],
        });
      if (p === '/v1/candles') return json({ candles: [] });
      if (p.endsWith('/resolution')) return json({ status: 'initialized' });
      if (p.endsWith('/resolution/events')) return json({ events: [] });
      if (p === '/api/markets/discover/v2') return json({ markets: [] });
      if (p === '/markets/metadata') return json({ description: 'Resolves Yes if it rains.' });
      if (p === '/market-links/lookup') return json({ links: {} });
      return json({ error: 'not found' }, 404);
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  server?.close();
  await anvil?.stop();
});

test.beforeEach(() => {
  owed = { polymarket: 10_420_000n, predictfun: 3n * E18 };
  settlements = [];
  blockBuys = false;
  expireNextAnswer = false;
  orderSignatures = 0;
  feePerFill = 0n;
});

/** A fresh wallet pointed at the stand-ins, with every other network off. */
async function setUp(openWallet: (hash?: string) => Promise<Page>) {
  const page = await openWallet('/onboarding');
  await onboardWithMnemonic(page);
  await page.evaluate(
    async ({ url, bscRpc }) => {
      const send = (method: string, args: unknown[]) => chrome.runtime.sendMessage({ kind: 'wallet', method, args });
      const state = (await send('getState', [])) as {
        result: { settings: { apis: Record<string, unknown>; networks: { id: string; rpcUrl: string; enabled: boolean }[] } };
      };
      for (const n of state.result.settings.networks) {
        const rpcUrl = n.id === 'polygon' ? `${url}/polygon-rpc` : n.id === 'bsc' ? bscRpc : n.rpcUrl;
        await send('upsertNetwork', [{ ...n, rpcUrl, enabled: n.id === 'polygon' || n.id === 'bsc' }]);
      }
      await send('updateSettings', [
        {
          apis: {
            ...state.result.settings.apis,
            kairosExecutionUrl: url,
            kairosDataUrl: url,
            kairosMarketDataUrl: url,
            kairosStreamUrl: 'ws://127.0.0.1:9',
          },
        },
      ]);
    },
    { url: base, bscRpc: anvil.rpcUrl },
  );
  return page;
}

const go = (page: Page, hash: string) => page.goto(page.url().replace(/#.*/, `#${hash}`));

test('shows what is owed per network, against the limit that stops buys', async ({ openWallet }) => {
  const page = await setUp(openWallet);
  await go(page, '/predict?tab=orders');
  await page.getByRole('button', { name: 'More trading options' }).click();
  await expect(page.getByTestId('fees-open')).toHaveText('Fees · $13.42', { timeout: 30_000 });
  await page.getByTestId('fees-open').click();

  const polygon = page.getByTestId('fee-venue-polymarket');
  await expect(polygon.getByTestId('fee-owed')).toContainText('$10.42');
  await expect(polygon.getByTestId('fee-owed')).toContainText('10.42 pUSD');
  await expect(polygon.getByRole('meter')).toHaveAttribute('aria-valuenow', '100');
  await expect(polygon.getByTestId('fee-limit')).toHaveText(
    'Buys stop at $10.00 owed until you settle. Sells are never refused.',
  );
  await expect(polygon.getByTestId('fee-blocked-now')).toBeVisible();

  const bnb = page.getByTestId('fee-venue-predictfun');
  await expect(bnb.getByTestId('fee-owed')).toContainText('$3.00');
  await expect(bnb.getByTestId('fee-owed')).toContainText('3 USDT');
  await expect(bnb.getByTestId('fee-limit')).toHaveText(
    'Settle any time from $10.00. Buys continue until $10,000.00 is owed. Sells are never refused.',
  );
  await expect(bnb.getByRole('meter')).toHaveAttribute('aria-valuenow', '0');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees.png`, fullPage: true });
});

test('settles Polygon fees in one click, with one signature from the trading wallet', async ({ openWallet }) => {
  const page = await setUp(openWallet);
  await go(page, '/predict/fees');
  const card = page.getByTestId('fee-venue-polymarket');
  await card.getByTestId('settle-polymarket').click();

  // No second click: it signs, submits and confirms, and shows what it paid to whom.
  await expect(card.getByTestId('settle-panel')).toHaveAttribute('data-phase', /submitted|confirming/, { timeout: 20_000 });
  const receipt = card.getByTestId('settle-review');
  await expect(receipt).toContainText('10.42 pUSD · $10.42');
  await expect(receipt).toContainText('Your trading wallet');
  await expect(receipt).toContainText('None, Kairos pays it');
  await expect(card.getByTestId('settle-treasury')).toHaveAttribute('title', TREASURY);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-settle-confirming.png`, fullPage: true });
  await expect(card.getByTestId('settle-confirmed')).toContainText('Paid $10.42 in trading fees', { timeout: 20_000 });
  // The stand-in only confirms a signature by the wallet over exactly its batch.
  expect(settlements.map((s) => s.status)).toEqual(['confirmed']);
  await expect(card.getByTestId('fee-owed')).toContainText('$0.00', { timeout: 20_000 });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-settle-confirmed.png`, fullPage: true });
});

test('settles BNB Chain fees in one click by sending the USDT transfer from the wallet', async ({ openWallet }) => {
  const chain = createPublicClient({ transport: http(anvil.rpcUrl) });
  const before = await chain.readContract({ address: USDT, abi: erc20, functionName: 'balanceOf', args: [TREASURY] });
  const page = await setUp(openWallet);
  await go(page, '/predict/fees');
  const card = page.getByTestId('fee-venue-predictfun');
  await card.getByTestId('settle-predictfun').click();

  await expect(card.getByTestId('settle-confirmed')).toContainText('Paid $3.00 in trading fees', { timeout: 20_000 });
  const receipt = card.getByTestId('settle-review');
  await expect(receipt).toContainText('3 USDT · $3.00');
  await expect(receipt).toContainText('This wallet');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-settle-bnb.png`, fullPage: true });

  const paid = settlements[0];
  const tx = await chain.getTransaction({ hash: paid.transactionHash as Hex });
  expect(tx).toMatchObject({ from: USER.toLowerCase(), to: USDT.toLowerCase(), value: 0n, input: transfer(TREASURY, 3n * E18) });
  expect((await chain.readContract({ address: USDT, abi: erc20, functionName: 'balanceOf', args: [TREASURY] })) - before).toBe(
    3n * E18,
  );
});

test('pays the fees by itself when a buy is refused for them, then shows the buy’s fee before signing', async ({
  openWallet,
}) => {
  blockBuys = true;
  const page = await setUp(openWallet);
  await go(page, `/predict/market?id=${MARKET_ID}`);
  await expect(page.getByTestId('market-title')).toContainText('rain in Lisbon', { timeout: 30_000 });
  await page.locator('.ticket-outcomes button').first().click();
  await page.getByLabel('Order type').selectOption('limit');
  await page.getByLabel('Limit price (¢)').fill('50');
  await page.locator('#trade-amount').fill('5');

  // Typing prices the order, and pricing is refused for the fees: nothing is paid until the user asks.
  await expect(page.getByTestId('fee-hold')).toContainText('$10.42', { timeout: 20_000 });
  await expect(page.getByTestId('fee-blocked')).toHaveCount(0);
  expect(settlements).toHaveLength(0);
  await page.getByRole('button', { name: 'Settle fees' }).click();

  // Then the refusal is paid off as a second payment, and the buy is asked for again once.
  await expect(page.getByTestId('fee-blocked')).toContainText('You owe $10.42 in trading fees', { timeout: 20_000 });
  await expect(page.getByTestId('fee-blocked').getByTestId('settle-approve')).toHaveCount(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-blocked-buy.png` });
  const fee = page.getByTestId('estimated-fee');
  await expect(fee).toContainText('Kairos fee$0.025', { timeout: 30_000 });
  await expect(fee).toContainText('Partner fee$0.0125');
  await expect(page.getByTestId('estimated-fee-total')).toHaveText('$0.0375');
  await expect(fee).toContainText('never more than 0.75% of what fills');
  await expect(page.getByTestId('fee-blocked')).toHaveCount(0);
  expect(settlements.map((s) => s.status)).toEqual(['confirmed']);
  expect(orderSignatures).toBe(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-order-review.png` });

  await expect(page.getByTestId('place-order')).toBeEnabled();
  await page.getByTestId('place-order').press('Enter');
  await page.getByTestId('place-order').press('Enter');
  await expect(page.getByTestId('order-result')).toContainText('Order placed');
  expect(orderSignatures).toBe(1);
});

test('pays a trade’s fee by itself right after the order is placed', async ({ openWallet }) => {
  owed = { polymarket: 0n, predictfun: 0n };
  feePerFill = 37_500n;
  const page = await setUp(openWallet);
  await go(page, `/predict/market?id=${MARKET_ID}`);
  await expect(page.getByTestId('market-title')).toContainText('rain in Lisbon', { timeout: 30_000 });
  await page.locator('.ticket-outcomes button').first().click();
  await page.getByLabel('Order type').selectOption('limit');
  await page.getByLabel('Limit price (¢)').fill('50');
  await page.locator('#trade-amount').fill('5');
  await expect(page.getByTestId('estimated-fee')).toContainText('paid right after', { timeout: 30_000 });
  await expect(page.getByTestId('place-order')).toBeEnabled();
  await page.getByTestId('place-order').press('Enter');
  await page.getByTestId('place-order').press('Enter');
  await expect(page.getByTestId('order-result')).toContainText('Order placed');

  // Nothing else is clicked: the wallet opens, signs and follows the payment from the background.
  await expect.poll(() => settlements.map((s) => `${s.status} ${s.amountRaw}`), { timeout: 30_000 }).toEqual(['confirmed 37500']);
  expect(owed.polymarket).toBe(0n);
  await go(page, '/predict/fees');
  await expect(page.getByTestId('fee-venue-polymarket').getByTestId('fee-owed')).toContainText('$0.00');
  await expect(page.getByTestId('settle-polymarket')).toHaveCount(0);
});

test('asks before paying more than it showed', async ({ openWallet }) => {
  const page = await setUp(openWallet);
  await go(page, '/predict/fees');
  const card = page.getByTestId('fee-venue-polymarket');
  await expect(card.getByTestId('fee-owed')).toContainText('$10.42');
  // A fill lands after the screen loaded: the settlement freezes the larger balance.
  owed.polymarket = 12_420_000n;
  await card.getByTestId('settle-polymarket').click();

  await expect(card.getByTestId('settle-approve')).toHaveText('Pay $12.42', { timeout: 20_000 });
  await expect(card).toContainText('This is more than the $10.42 shown: fees from newer fills were added.');
  expect(settlements.map((s) => s.status)).toEqual(['awaiting_signature']);
  await card.getByTestId('settle-approve').click();
  await expect(card.getByTestId('settle-confirmed')).toContainText('Paid $12.42', { timeout: 20_000 });
});

test('offers a fresh payment when a settlement expires', async ({ openWallet }) => {
  expireNextAnswer = true;
  const page = await setUp(openWallet);
  await go(page, '/predict/fees');
  const card = page.getByTestId('fee-venue-polymarket');
  await card.getByTestId('settle-polymarket').click();

  await expect(card.getByTestId('settle-problem')).toHaveText('This payment expired. The batch deadline passed unsigned.', {
    timeout: 20_000,
  });
  await expect(card.getByTestId('settle-panel')).toHaveAttribute('data-phase', 'expired');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/fees-settle-expired.png`, fullPage: true });
  await card.getByTestId('settle-retry').click();
  await expect(card.getByTestId('settle-confirmed')).toBeVisible({ timeout: 20_000 });
  expect(settlements.map((s) => s.status)).toEqual(['expired', 'confirmed']);
});
