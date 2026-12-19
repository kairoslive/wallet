import { encodeAbiParameters, keccak256 } from 'viem';
import { getJson, joinUrl, type Fetch } from '../http';
import { KAIROS_ENVIRONMENTS } from './environments';

export interface ComboInput {
  /** Polymarket Protocol V2 outcome position IDs, one per market. */
  legs: string[];
  side: 'buy' | 'sell';
  /** pUSD including exchange fees on buys, shares on sells. */
  amount: string;
}

export type ComboTradeInput = ComboInput & ({ side: 'buy'; maxPrice: string } | { side: 'sell'; minProceeds: string });

export interface ComboResult {
  side: ComboInput['side'];
  conditionId: string;
  positionId: string;
  price: string;
  shares: string;
  exchangeFee: string;
  kairosFee: string;
  /** The partner's share of the platform fee; `totalFee` is it plus `kairosFee`. Both accrue as fee debt. */
  partnerFee?: string;
  totalFee?: string;
  cost?: string;
  totalCost?: string;
  grossProceeds?: string;
  proceeds?: string;
  netProceeds?: string;
  rfqId?: string;
  status?: string;
  transactionHash?: string;
}

export interface ComboPosition {
  market?: string;
  comboConditionId: string;
  comboPositionId: string;
  sharesBalance: string;
  totalCostUsdc?: string;
  redeemable: boolean;
  legsPending: number;
  legs: {
    legPositionId: string;
    imageUrl?: string;
    slug?: string;
    title?: string;
    outcome?: string;
    outcomeLabel?: string;
    legStatus?: string;
  }[];
}

export interface ComboMarket {
  id: string;
  title: string;
  image?: string;
  tags: string[];
  outcomes: [{ id: string; label: string; price?: number }, { id: string; label: string; price?: number }];
}

const MAX_UINT256 = (1n << 256n) - 1n;
const ZERO = 0n;

export function comboEnabled(executionUrl: string): boolean {
  const url = executionUrl.trim().replace(/\/+$/, '').toLowerCase();
  return url === KAIROS_ENVIRONMENTS.production.kairosExecutionUrl || url === KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl;
}

export function comboUnits(value: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,18}(\.\d{1,6})?$/.test(value)) throw new Error('Enter up to 6 decimal places.');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

/** Smallest six-decimal cap covering the maker's price, plus only the user's selected tolerance. */
export function comboBuyLimit(quote: Pick<ComboResult, 'price' | 'cost' | 'exchangeFee' | 'shares'>, toleranceBps = 0): string {
  if (![0, 50, 100, 200].includes(toleranceBps)) throw new Error('Invalid combo price tolerance.');
  const quoted = comboUnits(quote.price);
  const shares = comboUnits(quote.shares);
  const principal = comboUnits(quote.cost ?? '') - comboUnits(quote.exchangeFee);
  // The advertised price can be floored. Execution compares the unrounded maker/taker ratio.
  // Only correct a proven rounding remainder, never infer a larger cap from unrelated amounts.
  const numerator = principal * 1_000_000n;
  const roundedDown = shares > 0n && numerator / shares === quoted && numerator % shares > 0n;
  const base = quoted + (roundedDown ? 1n : 0n);
  const limit = base + (quoted * BigInt(toleranceBps)) / 10_000n;
  if (limit >= 1_000_000n) return '1';
  return '0.' + limit.toString().padStart(6, '0').replace(/0+$/, '');
}

function legId(raw: string): bigint {
  if (typeof raw !== 'string' || !/^\d{1,78}$/.test(raw)) throw new Error('Invalid combo leg.');
  const id = BigInt(raw);
  const module = id >> 248n;
  if (id > MAX_UINT256 || (module !== 1n && module !== 2n) || (id & 0xffn) > 1n) {
    throw new Error('Invalid combo leg.');
  }
  return id;
}

/** The low byte selects the outcome of a Polymarket V2 condition. */
export function legConditionId(raw: string): string | undefined {
  try {
    return '0x' + (legId(raw) & ~255n).toString(16).padStart(64, '0');
  } catch {
    return undefined;
  }
}

/** Mirror the deployed Polymarket CombinatorialModule.getConditionId and PositionIdLib.
 * https://polygonscan.com/address/0x30000034706C7d8e12009DAB006Be20000c031A8#code
 */
export function comboPositionId(legs: string[]): bigint {
  if (!Array.isArray(legs) || legs.length < 2 || legs.length > 10) throw new Error('Choose 2 to 10 outcomes.');
  const sorted = legs.map(legId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (new Set(sorted.map((id) => id >> 8n)).size !== sorted.length) throw new Error('Choose one outcome per market.');
  const module = 3n;
  const data = encodeAbiParameters([{ type: 'uint256[]' }], [sorted]);
  const hash = BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [module, data])));
  return (module << 248n) | ((hash & ((1n << 128n) - 1n)) << 120n);
}

export function validateCombo(input: ComboInput): bigint {
  if (input.side !== 'buy' && input.side !== 'sell') throw new Error('Choose a combo trade side.');
  if (comboUnits(input.amount) <= ZERO) throw new Error('Enter an amount greater than zero.');
  return comboPositionId(input.legs);
}

export function comboRedeemMarket(combo: ComboPosition): string {
  const id = comboPositionId(combo.legs.map((leg) => leg.legPositionId));
  if (!combo.redeemable || id.toString() !== combo.comboPositionId) throw new Error('This combo is not ready to redeem.');
  return `polymarket:0x${id.toString(16).padStart(64, '0')}`;
}

export function verifyComboResult(result: ComboResult, input: ComboInput, position: bigint): ComboResult {
  if (result?.side !== input.side || result.positionId !== position.toString())
    throw new Error('Kairos returned a price for a different combo.');
  const price = comboUnits(result.price);
  const shares = comboUnits(result.shares);
  const kairosFee = comboUnits(result.kairosFee);
  const partnerFee = result.partnerFee === undefined ? 0n : comboUnits(result.partnerFee);
  // `totalFee` is the Kairos and partner fee together; older nodes send only `kairosFee`.
  const fee = result.totalFee === undefined ? kairosFee : comboUnits(result.totalFee);
  if (fee !== kairosFee + partnerFee) throw new Error('Kairos returned an inconsistent combo fee.');
  comboUnits(result.exchangeFee);
  if (price <= 0n || price > 1_000_000n || shares <= 0n) throw new Error('Kairos returned an invalid combo quote.');
  if (input.side === 'buy') {
    const cost = comboUnits(result.cost ?? '');
    if (cost <= 0n || cost > comboUnits(input.amount) || comboUnits(result.totalCost ?? '') !== cost + fee) {
      throw new Error('Kairos returned an invalid combo cost.');
    }
  } else {
    const proceeds = comboUnits(result.proceeds ?? '');
    const net = comboUnits(result.netProceeds ?? '');
    if (shares !== comboUnits(input.amount) || net <= 0n || net !== proceeds - fee)
      throw new Error('Kairos returned an invalid cash-out quote.');
  }
  return result;
}

interface ComboMarketRow {
  id?: string;
  title?: string;
  image?: string;
  pending?: boolean;
  position_ids?: string[];
  outcomes?: string[];
  outcome_prices?: string[];
  tags?: string[];
}

/** Polymarket's active RFQ catalog, sorted by volume and paged with venue cursors. */
export async function getComboMarkets(cursor?: string, fetchFn?: Fetch): Promise<{ markets: ComboMarket[]; cursor?: string }> {
  const params = new URLSearchParams({ limit: '50' });
  if (cursor) params.set('cursor', cursor);
  const res = await getJson<{ markets: ComboMarketRow[]; next_cursor?: string | null }>(
    `https://combos-rfq-api.polymarket.com/v1/rfq/combo-markets?${params}`,
    {},
    fetchFn,
  );
  const markets = (res.markets ?? []).flatMap((market): ComboMarket[] => {
    const [yes, no] = market.position_ids ?? [];
    if (!yes || !no || !market.id || !market.title || market.pending) return [];
    try {
      const y = legId(yes);
      if ((y & 0xffn) !== 0n || legId(no) !== y + 1n) return [];
    } catch {
      return [];
    }
    const outcome = (id: string, i: number, fallback: string) => {
      const price = Number(market.outcome_prices?.[i] ?? NaN);
      return { id, label: market.outcomes?.[i] || fallback, price: price >= 0 && price <= 1 ? price : undefined };
    };
    return [
      {
        id: market.id,
        title: market.title,
        image: market.image,
        tags: market.tags ?? [],
        outcomes: [outcome(yes, 0, 'Yes'), outcome(no, 1, 'No')],
      },
    ];
  });
  return { markets, cursor: res.next_cursor || undefined };
}

export type ComboLegInfo = { title: string; outcome: string; image?: string };

/** Public metadata only. Match the exact token even when the returned rows are reordered. */
export async function comboLegInfo(url: string, ids: string[], fetchFn?: Fetch) {
  const info = new Map<string, ComboLegInfo>();
  const unique = [...new Set(ids.filter((id) => legConditionId(id)))];
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200);
    const post = <T>(path: string, body: unknown) =>
      getJson<T>(
        joinUrl(url, path),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        fetchFn,
        4000,
      );
    const resolved = await post<{ results: { found: boolean; identifier: string; market_id?: string }[] }>(
      'v1/market-identifiers/resolve',
      {
        requests: chunk.map((identifier) => ({ provider: 'polymarket', scope: 'outcome', identifier })),
      },
    ).catch(() => undefined);
    const byToken = new Map(resolved?.results?.filter((r) => r.found && r.market_id).map((r) => [r.identifier, r.market_id]));
    const market_ids = [...new Set(chunk.map((id) => byToken.get(id) || legConditionId(id)))];
    const batch = await post<{
      markets: Record<string, { title?: string; image?: string; outcomes?: { token_id: string; outcome: string }[] }>;
    }>('v1/markets/batch', { provider: 'polymarket', market_ids }).catch(() => undefined);
    for (const market of Object.values(batch?.markets ?? {})) {
      const title = market?.title?.trim();
      if (!title) continue;
      for (const token of market.outcomes ?? []) {
        if (chunk.includes(token.token_id))
          info.set(token.token_id, { title, outcome: token.outcome?.trim() || '', image: market.image });
      }
    }
  }
  return info;
}

export function labelComboLeg(leg: ComboPosition['legs'][number], info?: ComboLegInfo) {
  const title = info?.title || leg.title?.trim();
  const slug = leg.slug?.trim().replace(/-/g, ' ');
  const short = !title || /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?$/i.test(title);
  return {
    ...leg,
    imageUrl: leg.imageUrl?.trim() || info?.image?.trim() || undefined,
    title: (short && slug ? slug : title) || 'Market unavailable',
    outcomeLabel: info?.outcome || leg.outcomeLabel?.trim() || leg.outcome?.trim() || 'Outcome unavailable',
  };
}
