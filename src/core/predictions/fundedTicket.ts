import { formatUnits, parseUnits } from '../format';
import { donors, type BridgeInput } from './autoBridge';
import { bestPrices, type RouteVenue } from './router';
import type { TradingStatus } from './types';

// The endpoint sizes in delivered shares. Round DOWN so the displayed dollar amount
// still covers the full quantity at the limit. SOR debt and native gas are separate.
export function fundedTicket(
  outcome: string,
  amount: string,
  venues: RouteVenue[],
  status?: TradingStatus,
): BridgeInput | undefined {
  const best = bestPrices(venues.filter((v) => !v.unavailable))[0];
  const cents = ticketCents(amount);
  if (!cents || !best || !status || !(best.allIn > 0)) return;
  const price = BigInt(Math.min(1000000, Math.ceil(best.allIn * 1e6) + 50000));
  const quantity = (cents * 1000000n) / price;
  if (quantity <= 0n) return;
  const funding = donors.flatMap((d) => {
    const v = status.venues?.[d.venue] ?? (d.venue === 'polymarket' ? status : undefined);
    if (!v?.balance || !v.ready || v.next === 'blocked' || v.next === 'wait' || ('error' in v && v.error)) return [];
    const cap = cents * 10n ** BigInt(d.decimals - 2);
    let balance: bigint;
    try {
      balance = parseUnits(v.balance, d.decimals);
    } catch {
      return [];
    }
    if (balance <= 0n) return [];
    const direct = d.chain === '137' && status.tradingWallet?.toLowerCase() === status.wallet.toLowerCase();
    return [
      {
        sourceChainId: d.chain,
        sourceToken: d.token,
        maxAmountRaw: String(balance < cap ? balance : cap),
        maxGasCostRaw: parseUnits(d.chain === '56' ? '0.0005' : direct ? '0.05' : '0', 18).toString(),
        slippageBps: 100,
      },
    ];
  });
  return { outcome, size: formatUnits(quantity, 2), maxPrice: formatUnits(price, 6), funding };
}

export function ticketCents(amount: string) {
  try {
    return parseUnits(amount, 2);
  } catch {
    return 0n;
  }
}
