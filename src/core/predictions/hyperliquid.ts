import { parseSignature, zeroAddress, type Hex } from 'viem';
import { getJson, type Fetch } from '../http';

/**
 * Hyperliquid's own account reads (public, no key), and where deposits go. HIP-4 outcome markets
 * trade on HyperCore spot: the wallet's account there is its own address, USDC arrives through
 * Hyperliquid's Arbitrum bridge, and outcome shares are spot balances.
 */

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
/** Hyperliquid's bridge on Arbitrum: native USDC sent here is credited to the sender's Hyperliquid perps account. */
export const HYPERLIQUID_BRIDGE = '0x2Df1c51E09aECF9cacB7bc98cB1742757f163dF7';
/** Native (Circle) USDC on Arbitrum, the only token the bridge credits. */
export const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
/** Hyperliquid loses deposits below this: the bridge does not credit them. */
export const HYPERLIQUID_MIN_DEPOSIT = 5;

export interface HyperliquidAccount {
  /** Free USDC on spot, which outcome orders spend. */
  spotUsdc: number;
  /** USDC the perps account can release to spot (what a bridge deposit lands in). */
  perpsUsdc: number;
  /** Outcome shares held, by token id (`#<encoding>`, as market data names them). */
  shares: Map<string, number>;
}

interface SpotState {
  balances?: { coin: string; total: string; hold?: string }[];
}

/** HIP-4 outcome assets are numbered from here; `#<encoding>` is asset `100000000 + encoding`. */
const ASSET_BASE = 100_000_000;

/** One form for an outcome token: `#<encoding>`, from `#…`, `+…` (spot balances) or a full asset id. */
export function outcomeToken(id: string): string {
  const digits = id.replace(/^[#+]/, '');
  if (!/^\d+$/.test(digits)) return id;
  const n = Number(digits);
  return `#${n >= ASSET_BASE ? n - ASSET_BASE : n}`;
}

const info = <T>(body: unknown, fetchFn?: Fetch) =>
  getJson<T>(
    HYPERLIQUID_INFO_URL,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    fetchFn,
  );

/** The wallet's Hyperliquid balances. Spot names outcome shares `+<encoding>`; the order book `#<encoding>`. */
export async function hyperliquidSpot(user: string, fetchFn?: Fetch) {
  const spot = await info<SpotState>({ type: 'spotClearinghouseState', user }, fetchFn);
  if (!Array.isArray(spot?.balances)) throw new Error('HL spot balances unavailable.');
  let spotUsdc = 0;
  const shares = new Map<string, number>();
  for (const b of spot.balances) {
    const total = Number(b.total);
    if (b.coin === 'USDC') spotUsdc = total - Number(b.hold ?? 0);
    else if (/^[+#]\d+[01]$/.test(b.coin) && Number.isFinite(total) && total > 0) shares.set(outcomeToken(b.coin), total);
  }
  return { spotUsdc, shares };
}

export async function hyperliquidAccount(user: string, fetchFn?: Fetch): Promise<HyperliquidAccount> {
  const [spot, perps] = await Promise.all([
    hyperliquidSpot(user, fetchFn),
    info<{ withdrawable?: string }>({ type: 'clearinghouseState', user }, fetchFn).catch(() => ({ withdrawable: '0' })),
  ]);
  return { ...spot, perpsUsdc: Math.max(0, Number(perps.withdrawable ?? 0)) };
}

// ---------------------------------------------------------------- withdrawals (wallet-initiated)
//
// The wallet builds these itself, from the user's own click, always to its own address. Requests
// that arrive from Kairos still go through `verifyHyperliquidRequest`, which refuses withdrawals.

export const HYPERLIQUID_EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
/** Hyperliquid's flat fee for a withdrawal to Arbitrum, taken out of the amount. */
export const HYPERLIQUID_WITHDRAW_FEE = 1;

/** User-signed actions: Hyperliquid's fixed domain, named for Arbitrum (0xa4b1) as setup does. */
const USER_DOMAIN = { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: zeroAddress } as const;
const SIGNATURE_CHAIN_ID = '0xa4b1';

export interface HyperliquidUserAction {
  /** What Hyperliquid's /exchange receives. */
  action: Record<string, unknown>;
  nonce: number;
  /** The EIP-712 typed data the wallet signs for it. */
  typed: {
    domain: typeof USER_DOMAIN;
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  };
}

/** A USDC amount as Hyperliquid writes it: at most 2 decimals, no trailing zeros. */
export function hyperliquidUsd(amount: number): string {
  return String(Math.floor(Math.round(amount * 1e6) / 1e4) / 100);
}

/** Moves USDC from the account's spot balance to its perps balance, where withdrawals come from. */
export function spotToPerpsAction(amount: string, nonce: number): HyperliquidUserAction {
  return {
    action: {
      type: 'usdClassTransfer',
      hyperliquidChain: 'Mainnet',
      signatureChainId: SIGNATURE_CHAIN_ID,
      amount,
      toPerp: true,
      nonce,
    },
    nonce,
    typed: {
      domain: USER_DOMAIN,
      types: {
        'HyperliquidTransaction:UsdClassTransfer': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'amount', type: 'string' },
          { name: 'toPerp', type: 'bool' },
          { name: 'nonce', type: 'uint64' },
        ],
      },
      primaryType: 'HyperliquidTransaction:UsdClassTransfer',
      message: { hyperliquidChain: 'Mainnet', amount, toPerp: true, nonce },
    },
  };
}

/** Withdraws USDC from the account's perps balance to `destination` on Arbitrum, through Hyperliquid's bridge. */
export function withdrawAction(destination: string, amount: string, time: number): HyperliquidUserAction {
  const dest = destination.toLowerCase();
  return {
    action: {
      type: 'withdraw3',
      hyperliquidChain: 'Mainnet',
      signatureChainId: SIGNATURE_CHAIN_ID,
      destination: dest,
      amount,
      time,
    },
    nonce: time,
    typed: {
      domain: USER_DOMAIN,
      types: {
        'HyperliquidTransaction:Withdraw': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'destination', type: 'string' },
          { name: 'amount', type: 'string' },
          { name: 'time', type: 'uint64' },
        ],
      },
      primaryType: 'HyperliquidTransaction:Withdraw',
      message: { hyperliquidChain: 'Mainnet', destination: dest, amount, time },
    },
  };
}

/** Sends a signed user action to Hyperliquid, throwing its own message when it refuses. */
export async function submitHyperliquidAction(a: HyperliquidUserAction, signature: Hex, fetchFn?: Fetch): Promise<void> {
  const { r, s, yParity } = parseSignature(signature);
  const res = await getJson<{ status?: string; response?: unknown }>(
    HYPERLIQUID_EXCHANGE_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: a.action, nonce: a.nonce, signature: { r, s, v: 27 + yParity }, vaultAddress: null }),
    },
    fetchFn,
  );
  if (res?.status !== 'ok') {
    const msg = typeof res?.response === 'string' ? res.response : 'Hyperliquid refused the request';
    throw new Error(`Hyperliquid: ${msg}`);
  }
}

/** HIP-4 marks can have inconsistent scales even within one pair. Use the
 * matching Discover listing (0–1), keyed by outcome side, never by array order. */
export function priceHlListing(marketId: string, tokens: { tokenId: string; price?: number }[], price?: number | null) {
  if (tokens.length !== 2 || typeof price !== 'number' || !(price >= 0 && price <= 1)) return;
  const first = tokens.find((t) => outcomeToken(t.tokenId) === '#' + marketId + '0');
  const second = tokens.find((t) => outcomeToken(t.tokenId) === '#' + marketId + '1');
  if (!first || !second) return;
  first.price = price;
  second.price = Number((1 - price).toFixed(10));
}
