import { useEffect, useState } from 'react';
import type { Venue } from '../../core/predictions/venues';
import { api } from '../lib/api';
import { invalidateAfterTrade } from '../lib/predictQueries';

interface Submitted {
  orderId?: string;
  venue: Venue;
  status: string;
  size: number;
  filled?: number;
}

/** Follow only acknowledged market orders. Reading status must never re-submit an order. */
export function useOrderFills<T extends Submitted>(accountId: string, submitted: T[] | undefined) {
  const [updates, setUpdates] = useState<T[]>();
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!submitted?.some((l) => l.status === 'working' && l.orderId)) return;
    let current = submitted;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
    };
    const timeout = setTimeout(() => {
      stop();
      setTimedOut(true);
    }, 30_000);
    const check = async () => {
      try {
        const orders = await api.predictionOrders(accountId, false);
        if (stopped) return;
        current = current.map((leg) => {
          if (leg.status !== 'working' || !leg.orderId) return leg;
          const order = orders.find((o) => o.id === leg.orderId && o.venue === leg.venue);
          if (!order || !Number.isFinite(order.filled) || order.filled < (leg.filled ?? 0)) return leg;
          const filled = order.filled;
          const terminal =
            !order.open &&
            ['filled', 'matched', 'cancelled', 'canceled', 'expired', 'failed', 'rejected', 'completed'].includes(order.status);
          const status = !terminal ? 'working' : filled >= leg.size - 1e-9 ? 'filled' : filled > 0 ? 'partial' : 'failed';
          return { ...leg, filled, status };
        });
        setUpdates(current);
        if (!current.some((l) => l.status === 'working' && l.orderId)) {
          clearTimeout(timeout);
          invalidateAfterTrade(accountId);
          window.dispatchEvent(new Event('predict:traded'));
          return;
        }
      } catch {
        // An unavailable order history says nothing about whether the trade filled.
      }
      if (!stopped) timer = setTimeout(check, 2500);
    };
    timer = setTimeout(check, 1200);
    return () => {
      stop();
      clearTimeout(timeout);
    };
  }, [accountId, submitted]);
  const legs = updates ?? submitted;
  return { legs, waiting: !timedOut && !!legs?.some((l) => l.status === 'working' && l.orderId) };
}
