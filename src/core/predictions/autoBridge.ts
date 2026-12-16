import { isTradePlanFinal, type FundingPlan, type TradePlan, type TradePlanWalletRequest } from '@kairos.trade/sdk';
import { keccak256, stringToHex, zeroAddress, type Hex } from 'viem';
import { formatUnits, parseUnits } from '../format';
import { immediateBuyShares } from './router';
import { KAIROS_ENVIRONMENTS } from './environments';
import { BATCH_TYPES, parseSorFeeEstimate } from './fees';
import type { WalletRoute, WalletRouteFundingSource } from './types';
import { VENUE_INFO, type Venue } from './venues';
import {
  BSC_USDT_ADDRESS,
  PUSD_ADDRESS,
  UnsafeSigningRequestError,
  verifyRoutePlan,
  verifySigningRequest,
  type RouteContext,
  type TypedData,
} from './verify';

export const donors = [
  { venue: 'polymarket', label: 'Polymarket · pUSD', chain: '137', token: PUSD_ADDRESS.toLowerCase(), decimals: 6, gas: 'POL' },
  {
    venue: 'predictfun',
    label: 'Predict.fun · USDT',
    chain: '56',
    token: BSC_USDT_ADDRESS.toLowerCase(),
    decimals: 18,
    gas: 'BNB',
  },
  {
    venue: 'hyperliquid',
    label: 'Hyperliquid · Spot USDC',
    chain: '1337',
    token: '0x6d1e7cde53ba9467b783cb7c530ce054',
    decimals: 8,
    gas: '',
  },
] as const;
export type BridgeInput = { outcome: string; size: string; maxPrice: string; funding: WalletRouteFundingSource[] };
export type BridgeBody = BridgeInput & { wallet: string; market: string; tradeSubmitBefore: string };
export type BridgePlan = TradePlan & { secondFunding?: FundingPlan | null };
export type BridgeRoute = {
  routeId: string;
  route: WalletRoute;
  legs: { index: number; plan?: BridgePlan; status?: string; error?: string }[];
};
export type BridgeRecord = {
  key: string;
  body: BridgeBody;
  outcome: string;
  routeId?: string;
  pins: string[];
  attempted: boolean;
  finished?: boolean;
  txs: Record<string, Hex>;
};
export type BridgeCommand =
  | { kind: 'indicative' | 'quote' | 'prepare'; input: BridgeInput }
  | { kind: 'resume' | 'dismiss' }
  | { kind: 'confirm'; review: string };
export type BridgeView = {
  outcome: string;
  route: WalletRoute;
  prepared?: BridgeRoute;
  review?: string;
  canDismiss: boolean;
  destinations: string[];
  body: BridgeInput;
};
export function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new UnsafeSigningRequestError(why);
}
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
function raw(s: unknown) {
  check(typeof s === 'string' && /^\d+$/.test(s), 'invalid bridge amount');
  return BigInt(s);
}
export function validateInput(i: BridgeInput) {
  const size = parseUnits(i.size, 2),
    price = parseUnits(i.maxPrice, 6);
  check(size > 0n && price > 0n && price <= 1000000n, 'enter shares and a price between $0 and $1');
  check(
    i.funding.length > 0 && i.funding.length <= 3 && new Set(i.funding.map((f) => f.sourceChainId)).size === i.funding.length,
    'select distinct funding sources',
  );
  for (const f of i.funding) {
    const d = donors.find((d) => d.chain === f.sourceChainId);
    check(d && d.token === f.sourceToken && raw(f.maxAmountRaw) > 0n, 'invalid funding source or cap');
    const gas = raw(f.maxGasCostRaw);
    check(d.chain === '56' ? gas > 0n : d.chain === '137' || gas === 0n, 'check the source gas limit');
    check(Number.isInteger(f.slippageBps) && f.slippageBps! >= 0 && f.slippageBps! <= 10000, 'invalid bridge slippage');
  }
  return { size: formatUnits(size, 2), maxPrice: formatUnits(price, 6) };
}
export function validateQuote(route: WalletRoute, input: BridgeInput, ctx: RouteContext) {
  // Predict.fun can deduct fees in shares. Bound gross shares by the local fee model,
  // then check the actual delivered quantity against the ticket below.
  const maxRate = Math.max(0, ...ctx.markets.map((m) => (m.fee?.kind === 'min' ? m.fee.rate : 0)));
  check(maxRate < 1, 'invalid venue fee');
  verifyRoutePlan(route, {
    route: { ...ctx, maxShares: Math.max(ctx.maxShares, Number(input.size) / (1 - maxRate)) },
    progress: { signed: new Set() },
  });
  const fee = parseSorFeeEstimate(route.sorFeeEstimate);
  check(
    route.feeBillingMode === 'sor_active' &&
      route.feeBillingScope === 'route_parent' &&
      fee?.isEstimate === true &&
      fee.billingMode === 'sor_active' &&
      fee.benchmarkKind === 'second_best_venue',
    'missing active second-best SOR fee',
  );
  const f = route.funding;
  if (!f) throw new Error(['No eligible bridge source. Check venue setup and balances.', ...(route.notes ?? [])].join(' '));
  const delivered = route.legs.reduce((sum, l) => sum + Number(l.delivered ?? l.size), 0);
  check(
    f &&
      Array.isArray(f.bridges) &&
      delivered <= Number(input.size) + 1e-6 &&
      Number(f.estimatedTradingCost) > 0 &&
      Number(f.estimatedCostIncludingBridge) >= Number(f.estimatedTradingCost) &&
      Number(f.estimatedCostIncludingBridge) <= delivered * Number(input.maxPrice) + 1e-6,
    'invalid cost or price above your limit',
  );
  for (const b of f.bridges)
    check(
      input.funding.some((s) => donors.find((d) => d.chain === s.sourceChainId)?.venue === b.sourceVenue) &&
        route.legs.some((l) => l.venue === b.destinationVenue) &&
        Number(b.sourceDebit) > 0,
      'unexpected bridge',
    );
}
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (typeof v === 'number') check(Number.isSafeInteger(v), 'invalid number in trade plan');
    return v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v;
  });
}
export const digest = (value: unknown) => keccak256(stringToHex(canonical(value)));
export function manifestHash(plan: BridgePlan) {
  const pinned: Record<string, unknown> = { ...plan };
  for (const key of ['planHash', 'revision', 'status', 'execution', 'error']) delete pinned[key];
  pinned.requests = plan.requests
    .filter((r) => r.purpose !== 'plan')
    .map(({ id, purpose, kind, signer, chainId, requestHash, collectAfter, executeAfter, externalSubmission }) => ({
      id,
      purpose,
      kind,
      signer,
      chainId: chainId ?? null,
      requestHash,
      collectAfter,
      executeAfter,
      ...(externalSubmission ? { externalSubmission } : {}),
    }));
  return digest(pinned);
}
const fields = (s: string) =>
  s.split(' ').map((pair) => {
    const [name, type] = pair.split(':');
    return { name, type };
  });
const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000));
export function consent(p: BridgePlan) {
  return {
    domain: { name: 'KairosTradePlan', version: '1', chainId: VENUE_INFO[p.venue].chainId },
    primaryType: 'TradePlan',
    types: {
      EIP712Domain: fields('name:string version:string chainId:uint256'),
      TradePlan: fields(
        'wallet:address partnerId:string audience:string planId:string planHash:bytes32 executeBefore:uint256 tradeSubmitBefore:uint256',
      ),
    },
    message: {
      wallet: p.wallet,
      partnerId: p.partnerId,
      audience: p.audience,
      planId: p.id,
      planHash: p.planHash,
      executeBefore: seconds(p.executeBefore),
      tradeSubmitBefore: seconds(p.tradeSubmitBefore),
    },
  };
}
export function documentOf(r: TradePlanWalletRequest): TypedData {
  return JSON.parse(String(r.request.params[1])) as TypedData;
}
function verifyRequests(p: BridgePlan, tokenId: string) {
  check(manifestHash(p) === p.planHash, 'trade plan hash mismatch');
  check(
    new Set(p.requests.map((r) => r.id)).size === p.requests.length &&
      ['plan', 'trade'].every((k) => p.requests.filter((r) => r.purpose === k).length === 1),
    'invalid trade plan requests',
  );
  for (const r of p.requests) {
    const { method, params } = r.request;
    check(
      same(r.signer, p.wallet) && ['plan', 'trade', 'funding', 'second_funding'].includes(r.purpose),
      'unexpected plan signer or purpose',
    );
    if (r.kind === 'transaction') {
      check(
        method === 'eth_sendTransaction' &&
          params.length === 1 &&
          digest({ method, params }) === r.requestHash &&
          ['funding', 'second_funding'].includes(r.purpose),
        'unexpected transaction',
      );
      continue;
    }
    check(
      r.kind === 'signature' && method === 'eth_signTypedData_v4' && params.length === 2 && same(params[0], p.wallet),
      'unexpected signature',
    );
    const td = documentOf(r);
    check(
      digest({ method, params: [params[0], canonical(td)] }) === r.requestHash && Number(r.chainId) === Number(td.domain.chainId),
      'changed signature request',
    );
    if (r.purpose === 'plan') check(canonical(td) === canonical(consent(p)), 'invalid plan consent');
    if (r.purpose === 'trade') {
      check(
        Number(td.domain.chainId) === VENUE_INFO[p.venue].chainId &&
          ['Order', 'TypedDataSign', 'PlaceOrder'].includes(td.primaryType),
        'unexpected trade authorization',
      );
      verifySigningRequest(r.request, {
        wallet: p.wallet,
        tradingWallet: p.tradingWallet,
        tokenId,
        noSetup: true,
        action: { type: 'order', ...p.order },
      });
    }
  }
}
const relay = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
const word = (v: string) => v.replace(/^0x/, '').padStart(64, '0');
// Current staging deployments. Do not approve retired adapters, or arbitrary spenders from the quote.
const adapter = '0xc3c54deb984e847949cb0400e0bada8103e1f069';
const offramp = '0x2957922eb93258b93368531d39facca3b4dc5854';
const usdce = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174';
const gateway = '0x998d7c178a1f9607b47ea3a8e22426451b3ce707';
const isAcross = (f: FundingPlan) => f.quoteId?.startsWith('wallet-funding-across:');
const selector = (signature: string) => keccak256(stringToHex(signature)).slice(0, 10);
const unwrap = selector('unwrap(address,address,uint256)');
const storeDeposit = selector('store(bytes32,address,uint256)');
const orderIdValid = (s: string) => /^0x[a-f0-9]{64}$/i.test(s) && BigInt(s) > 0n;
export function transactionLabel(r: TradePlanWalletRequest) {
  const { data } = fundingTx(r);
  if (data.startsWith(unwrap)) return 'Unwrap pUSD to USDC.e';
  if (data.startsWith(storeDeposit)) return 'Deposit to Across';
  if (data.startsWith('0x095ea7b3')) return BigInt('0x' + data.slice(-64)) === 0n ? 'Reset allowance' : 'Approve exact transfer';
  return 'Deposit to Relay';
}
function acrossCalls(f: FundingPlan, wallet: string, count: number) {
  const amount = word(raw(f.amountInRaw).toString(16));
  const approval = (token: string, spender: string, value = amount) => ({
    to: token,
    data: '0x095ea7b3' + word(spender) + value,
  });
  const polygon = f.sourceChainId === '137',
    token = polygon ? usdce : donors[1].token;
  check(orderIdValid(f.providerRequestId), 'invalid Across order');
  const calls = polygon
    ? [approval(donors[0].token, offramp), { to: offramp, data: unwrap + word(usdce) + word(wallet.toLowerCase()) + amount }]
    : [];
  if (count === calls.length + 3) calls.push(approval(token, adapter, word('0')));
  calls.push(approval(token, adapter), {
    to: adapter,
    data: storeDeposit + word(f.providerRequestId.toLowerCase()) + word(token) + amount,
  });
  check(calls.length === count, 'unexpected Across transaction sequence');
  return calls;
}
export function fundingTx(r: TradePlanWalletRequest) {
  const tx = r.request.params[0] as Record<string, string>;
  check(
    ['gas', 'nonce', 'chainId', 'maxFeePerGas', 'maxPriorityFeePerGas', 'value'].every((k) => /^0x[\da-f]+$/i.test(tx[k])) &&
      BigInt(tx.value) === 0n &&
      Number.isSafeInteger(Number(tx.nonce)),
    'invalid gas or nonce',
  );
  return {
    to: tx.to.toLowerCase() as Hex,
    data: tx.data.toLowerCase() as Hex,
    nonce: Number(tx.nonce),
    gas: BigInt(tx.gas),
    maxFeePerGas: BigInt(tx.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
  };
}
export function verifyFundingRequests(rs: TradePlanWalletRequest[], f: FundingPlan, wallet: string, holder: string) {
  const amount = raw(f.amountInRaw);
  if (rs[0]?.kind === 'transaction') {
    const calls = isAcross(f) ? acrossCalls(f, wallet, rs.length) : undefined;
    check(
      same(holder, wallet) && ['56', '137'].includes(f.sourceChainId) && (calls || rs.length <= 2),
      'unexpected wallet transaction',
    );
    let gas = 0n;
    for (const [i, r] of rs.entries()) {
      const t = fundingTx(r),
        original = r.request.params[0] as Record<string, string>;
      check(
        r.kind === 'transaction' &&
          same(original.from, wallet) &&
          Number(original.chainId) === Number(f.sourceChainId) &&
          Number(r.chainId) === Number(f.sourceChainId) &&
          t.gas > 0n &&
          t.maxFeePerGas > 0n &&
          t.maxPriorityFeePerGas <= t.maxFeePerGas,
        'wrong bridge chain or sender',
      );
      gas += t.gas * t.maxFeePerGas;
      if (i)
        check(t.nonce === fundingTx(rs[i - 1]).nonce + 1 && r.executeAfter.includes(rs[i - 1].id), 'invalid approval sequence');
      if (calls) check(t.to === calls[i].to && t.data === calls[i].data, 'unexpected Across transfer');
      else if (i === rs.length - 1) {
        const prefix = '0xe8017952' + word(wallet.toLowerCase()) + word(f.sourceToken.toLowerCase()) + word(amount.toString(16));
        check(
          t.to === relay && t.data.startsWith(prefix) && orderIdValid('0x' + t.data.slice(prefix.length)),
          'invalid Relay deposit',
        );
      } else
        check(
          same(t.to, f.sourceToken) && t.data === '0x095ea7b3' + word(relay) + word(amount.toString(16)),
          'invalid bridge approval',
        );
    }
    check(gas <= raw(f.maxGasCostRaw), 'bridge gas exceeds limit');
    return calls ? adapter : relay;
  }
  check(rs.length && rs.every((r) => r.kind === 'signature'), 'missing funding authorization');
  const [a, b] = rs.map(documentOf);
  const m = a.message;
  const domain = fields('name:string version:string chainId:uint256 verifyingContract:address');
  if (isAcross(f)) {
    // HyperCore moves the user's own spot USDC to HyperEVM. The second authorization
    // pulls that same six-decimal amount for this one Across order.
    const permit = b?.message;
    const sent = parseUnits(String(m.amount), 6);
    check(
      rs.length === 2 &&
        f.sourceChainId === '1337' &&
        a.primaryType === 'HyperliquidTransaction:SendAsset' &&
        canonical(a.domain) ===
          canonical({ name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: zeroAddress }) &&
        canonical(a.types) ===
          canonical({
            EIP712Domain: domain,
            [a.primaryType]: fields(
              'hyperliquidChain:string destination:string sourceDex:string destinationDex:string token:string amount:string fromSubAccount:string nonce:uint64',
            ),
          }) &&
        m.sourceDex === 'spot' &&
        m.destinationDex === 'spot' &&
        m.fromSubAccount === '' &&
        m.hyperliquidChain === 'Mainnet' &&
        m.token === 'USDC:' + donors[2].token &&
        m.destination === '0x2000000000000000000000000000000000000000' &&
        sent > 0n &&
        sent * 100n <= amount,
      'unexpected HyperEVM transfer',
    );
    check(
      b.primaryType === 'ReceiveWithAuthorization' &&
        canonical(b.domain) ===
          canonical({
            name: 'USDC',
            version: '2',
            chainId: 999,
            verifyingContract: '0xb88339cb7199b77e23db6e890353e22632ba630f',
          }) &&
        canonical(b.types) ===
          canonical({
            EIP712Domain: domain,
            ReceiveWithAuthorization: fields(
              'from:address to:address value:uint256 validAfter:uint256 validBefore:uint256 nonce:bytes32',
            ),
          }) &&
        same(permit.from, wallet) &&
        same(permit.to, gateway) &&
        raw(permit.value) === sent &&
        permit.validAfter === '0' &&
        Number(permit.validBefore) >= Date.parse(f.fundingSubmitBefore) / 1000 &&
        Number(permit.validBefore) <= Date.parse(f.fundingSubmitBefore) / 1000 + 3600 &&
        orderIdValid(f.providerRequestId) &&
        same(permit.nonce, f.providerRequestId),
      'unexpected Across authorization',
    );
    return gateway;
  }
  if (f.sourceChainId === '137') {
    check(
      rs.length === 1 &&
        !same(holder, wallet) &&
        a.primaryType === 'Batch' &&
        a.domain.name === 'DepositWallet' &&
        a.domain.version === '1' &&
        Number(a.domain.chainId) === 137 &&
        same(a.domain.verifyingContract, holder) &&
        same(m.wallet, holder) &&
        Number(m.deadline) <= Date.parse(f.fundingSubmitBefore) / 1000 + 3600 &&
        canonical(a.types) === canonical({ ...BATCH_TYPES, EIP712Domain: domain }),
      'invalid deposit wallet batch',
    );
    const calls = m.calls as { target: string; value: string; data: string }[];
    check(calls.length === 1 && same(calls[0].target, PUSD_ADDRESS) && BigInt(calls[0].value) === 0n, 'unexpected pUSD transfer');
    const data = calls[0].data.toLowerCase();
    check(
      /^0xa9059cbb0{24}[a-f0-9]{104}$/.test(data) && data.slice(-64) === word(amount.toString(16)),
      'incorrect pUSD transfer amount',
    );
    const address = '0x' + data.slice(34, 74);
    check(address !== zeroAddress, 'empty deposit address');
    return address;
  }
  check(
    f.sourceChainId === '1337' &&
      rs.length === 2 &&
      a.primaryType === 'NonceMapping' &&
      a.domain.name === 'RelayNonceMapping' &&
      a.domain.version === '2' &&
      Number(a.domain.chainId) === 1 &&
      a.domain.verifyingContract === zeroAddress &&
      canonical(a.types) ===
        canonical({
          EIP712Domain: domain,
          NonceMapping: fields('chainId:string wallet:address depositor:address id:bytes32 nonce:uint256'),
        }) &&
      m.chainId === 'hyperliquid' &&
      same(m.wallet, wallet) &&
      same(m.depositor, wallet) &&
      /^0x[\da-f]{64}$/i.test(String(m.id)),
    'unexpected HyperCore nonce mapping',
  );
  const send = b.message,
    spot = b.primaryType === 'HyperliquidTransaction:SpotSend';
  const schema = spot
    ? 'hyperliquidChain:string destination:string token:string amount:string time:uint64'
    : 'hyperliquidChain:string destination:string sourceDex:string destinationDex:string token:string amount:string fromSubAccount:string nonce:uint64';
  const destination = '0x66cf0aace1b4e562593bec10ec7868fba9932224';
  check(
    (spot ||
      (b.primaryType === 'HyperliquidTransaction:SendAsset' &&
        send.sourceDex === 'spot' &&
        send.fromSubAccount === '' &&
        ['', 'spot'].includes(String(send.destinationDex)))) &&
      canonical(b.types) === canonical({ EIP712Domain: domain, [b.primaryType]: fields(schema) }) &&
      b.domain.name === 'HyperliquidSignTransaction' &&
      b.domain.version === '1' &&
      Number(b.domain.chainId) === 42161 &&
      b.domain.verifyingContract === zeroAddress &&
      send.hyperliquidChain === 'Mainnet' &&
      same(send.destination, destination) &&
      send.token === 'USDC:' + donors[2].token &&
      parseUnits(String(send.amount), 8) === amount &&
      String(spot ? send.time : send.nonce) === String(m.nonce),
    'unexpected HyperCore spot transfer',
  );
  return destination;
}

function collateral(venue: Venue, p: BridgePlan) {
  const d = donors.find((d) => d.venue === venue)!;
  const { collateral: c, decimals } = p.tradeBudget;
  check(
    decimals === (venue === 'hyperliquid' ? 6 : d.decimals) &&
      (venue === 'hyperliquid'
        ? c.kind === 'hypercore' && c.environment === 'mainnet' && c.ledger === 'spot' && c.token === 'USDC'
        : c.kind === 'evm' && c.chainId === d.chain && same(c.token, d.token)),
    'unexpected trade collateral',
  );
}
export function canAdvance(p: BridgePlan) {
  return (
    !isTradePlanFinal(p) &&
    (p.execution.committed
      ? p.execution.phase === 'funding' && p.requests.some((r) => r.actionable && r.kind === 'transaction')
      : Date.parse(p.executeBefore) > Date.now() &&
        p.requests.filter((r) => r.kind === 'signature').every((r) => r.actionable || r.status === 'accepted'))
  );
}
// Re-check the full allocation, including already committed siblings, on every resume.
export function reviewRoute(
  record: BridgeRecord,
  result: BridgeRoute,
  ctx: RouteContext,
  partner: string,
  polygonWallet: string,
): BridgeView {
  const { body } = record,
    { route, routeId, legs } = result;
  validateQuote(route, body, ctx);
  check(
    route.routeOrderId &&
      routeId &&
      legs[0]?.plan?.id === routeId &&
      (!record.routeId || record.routeId === routeId) &&
      legs.length === route.legs.length,
    'incomplete or changed allocation',
  );
  const destinations: string[] = [];
  const spent = new Map<string, bigint>(),
    gas = new Map<string, bigint>();
  const pins = [...record.pins];
  const routeHash = digest(route);
  check(!pins[0] || pins[0] === routeHash, 'route changed during recovery');
  pins[0] = routeHash;
  for (const [index, entry] of legs.entries()) {
    const p = entry.plan,
      leg = route.legs[index];
    check(entry.index === index, 'unexpected route leg');
    if (!p) {
      check(
        !pins[index + 1] && ['expired', 'prepare_error', 'waiting_for_prior_funding'].includes(entry.status ?? ''),
        'missing trade plan',
      );
      continue;
    }
    check(!pins[index + 1] || pins[index + 1] === p.planHash, 'a reviewed leg changed');
    pins[index + 1] = p.planHash;
    const o = p.order;
    const tokenId = ctx.markets.find((m) => m.venue === p.venue)!.tokenId;
    const expectedSize = p.venue === 'polymarket' ? String(immediateBuyShares(Number(leg.price), Number(leg.size))) : leg.size;
    check(
      p.contractVersion === 1 &&
        p.audience === KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl &&
        same(p.wallet, body.wallet) &&
        p.partnerId === partner &&
        p.venue === leg.venue &&
        same(p.tradingWallet, p.venue === 'polymarket' ? polygonWallet : body.wallet) &&
        p.submission.trade === 'kairos' &&
        !p.ctfDependencies?.length &&
        Date.parse(p.tradeSubmitBefore) === Date.parse(body.tradeSubmitBefore) &&
        Date.parse(p.executeBefore) <= Date.parse(body.tradeSubmitBefore),
      'wrong plan owner, venue or deadline',
    );
    check(
      o.side === 'buy' &&
        o.market === leg.market &&
        (o.outcome.toLowerCase() === leg.outcome.toLowerCase() || o.outcome === tokenId) &&
        parseUnits(o.size, 18) === parseUnits(expectedSize, 18) &&
        parseUnits(o.price, 18) === parseUnits(leg.price, 18) &&
        !o.postOnly &&
        ['FAK', 'IOC'].includes(o.timeInForce) &&
        (!leg.clientOrderId || o.clientOrderId === leg.clientOrderId),
      'order differs from allocation',
    );
    collateral(leg.venue, p);
    const budget = p.tradeBudget;
    check(
      raw(budget.maxDebitRaw) === raw(budget.notionalRaw) + raw(budget.maxCollateralFeeRaw) &&
        Number(formatUnits(budget.maxDebitRaw, budget.decimals)) <=
          Number(leg.delivered ?? leg.size) * Number(body.maxPrice) + 1e-6,
      'trade budget exceeds limit',
    );
    verifyRequests(p, tokenId);
    check(!p.secondFunding || (p.funding && p.funding.sourceChainId !== p.secondFunding.sourceChainId), 'invalid paired donors');
    const transfers = route.funding!.bridges.filter((b) => b.destinationVenue === p.venue);
    // Compare the executable debit, bridge premium and origin gas at a common USD scale.
    const usd = (value: string, decimals: number) => raw(value) * 10n ** BigInt(18 - decimals);
    let total = usd(budget.maxDebitRaw, budget.decimals);
    const shortfall = raw(budget.maxDebitRaw) - raw(budget.existingSpendableRaw);
    const arrivals = [p.funding, p.secondFunding].reduce((sum, f) => sum + (f ? raw(f.requiredArrivalRaw) : 0n), 0n);
    check(
      arrivals === (shortfall > 0n ? shortfall : 0n) &&
        (!arrivals || transfers.length === [p.funding, p.secondFunding].filter(Boolean).length),
      'bridge does not match the trade shortfall',
    );
    for (const [purpose, f] of [
      ['funding', p.funding],
      ['second_funding', p.secondFunding],
    ] as const) {
      const rs = p.requests.filter((r) => String(r.purpose) === purpose);
      if (!f) {
        check(!rs.length, 'unplanned transfer');
        continue;
      }
      const d = donors.find((d) => d.chain === f.sourceChainId),
        cap = body.funding.find((s) => s.sourceChainId === f.sourceChainId);
      const b = transfers.find((b) => b.sourceVenue === d?.venue);
      check(
        d &&
          cap &&
          b &&
          d.venue !== leg.venue &&
          same(f.sourceToken, d.token) &&
          f.sourceDecimals === d.decimals &&
          f.slippageBps <= cap.slippageBps!,
        'unexpected bridge source',
      );
      check(b.provider.toLowerCase() === (isAcross(f) ? 'across' : 'relay'), 'bridge provider changed');
      const holder = d.chain === '137' ? polygonWallet : body.wallet;
      check(
        same(f.recipient, p.tradingWallet) &&
          same(f.refundRecipient, holder) &&
          canonical(f.destination) === canonical(budget.collateral) &&
          f.destinationDecimals === budget.decimals &&
          raw(f.minimumArrivalRaw) >= raw(f.requiredArrivalRaw) &&
          raw(f.requiredArrivalRaw) > 0n,
        'unexpected destination or refund',
      );
      const amount = raw(f.amountInRaw);
      const arrival = usd(f.requiredArrivalRaw, f.destinationDecimals);
      const expected = usd(f.expectedArrivalRaw, f.destinationDecimals);
      const surplus = parseUnits(b.guaranteedArrival ?? b.requiredArrival, 18) - parseUnits(b.requiredArrival, 18);
      const credited = arrival + (surplus > 0n ? surplus : 0n);
      const premium = usd(f.amountInRaw, f.sourceDecimals) - (expected < credited ? expected : credited);
      total += (premium > 0n ? premium : 0n) + parseUnits(b.originGasUsd, 18);
      spent.set(d.chain, (spent.get(d.chain) ?? 0n) + amount);
      gas.set(d.chain, (gas.get(d.chain) ?? 0n) + raw(f.maxGasCostRaw));
      check(
        amount > 0n &&
          amount <= raw(f.maxAmountRaw) &&
          amount * 10000n <= parseUnits(b.sourceDebit, d.decimals) * BigInt(10000 + cap.slippageBps!) &&
          spent.get(d.chain)! <= raw(cap.maxAmountRaw) &&
          gas.get(d.chain)! <= raw(cap.maxGasCostRaw),
        'aggregate source or gas cap exceeded',
      );
      check(
        rs.every((r) =>
          r.kind === 'transaction'
            ? p.submission.funding === 'client' && r.externalSubmission?.requestId
            : purpose === 'second_funding' || p.submission.funding === 'kairos',
        ),
        'unexpected funding submission',
      );
      destinations.push(verifyFundingRequests(rs, f, body.wallet, holder));
    }
    check(
      total * 1000000n <= parseUnits(body.maxPrice, 6) * parseUnits(leg.delivered ?? leg.size, 18),
      'trade and bridge exceed your price limit',
    );
  }
  record.routeId = routeId;
  record.pins = pins;
  const canDismiss =
    !record.attempted ||
    legs.every((l) =>
      l.plan ? isTradePlanFinal(l.plan) : l.status === 'expired' || Date.parse(body.tradeSubmitBefore) <= Date.now(),
    );
  return {
    outcome: record.outcome,
    route,
    body,
    prepared: result,
    canDismiss,
    destinations,
    review: legs.some((l) => l.plan && canAdvance(l.plan))
      ? digest({
          routeId,
          pins,
          steps: legs.map(
            ({ plan }) =>
              plan && [plan.execution.committed, canAdvance(plan), plan.requests.filter((r) => r.actionable).map((r) => r.id)],
          ),
        })
      : undefined,
  };
}
