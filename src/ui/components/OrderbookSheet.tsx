import { venueName } from '../lib/venueName';
import { useState } from 'react';
import type { BookLevel } from '../../core/predictions/orderbook';
import type { Venue } from '../../core/predictions/venues';
import type { MarketSide, SideVenue } from './useMarketVenues';
import type { FeedStatus } from './useOrderbook';
import { Sheet, Spinner } from './ui';

const DEPTH = 8;
const BOOK_ORDER: Venue[] = ['hyperliquid', 'polymarket', 'predictfun'];

/** A clicked price level: asks become a buy at that price, bids a sell. */
export interface BookPick {
  outcome: string;
  side: 'buy' | 'sell';
  price: number;
}

const STATUS_TEXT: Record<FeedStatus, string> = {
  live: 'No book for this outcome.',
  connecting: 'Connecting…',
  waiting: 'Waiting for the book…',
  offline: 'Reconnecting…',
};

/** Merge the matched outcome at raw prices, before fees. Apply display depth after combining. */
function levels(venues: SideVenue[], side: 'asks' | 'bids') {
  const sizes = new Map<number, number>();
  for (const venue of venues) {
    for (const { price, size } of venue.book?.[side].slice(0, DEPTH) ?? []) {
      sizes.set(price, (sizes.get(price) ?? 0) + size);
    }
  }
  return Array.from(sizes, ([price, size]) => ({ price, size }))
    .sort((a, b) => (side === 'asks' ? a.price - b.price : b.price - a.price))
    .slice(0, DEPTH);
}

export function OrderbookSheet({
  sides,
  initialOutcome,
  onClose,
  onPick,
}: {
  sides: MarketSide[];
  initialOutcome?: string;
  onClose: () => void;
  onPick?: (p: BookPick) => void;
}) {
  const [outcome, setOutcome] = useState(initialOutcome ?? sides[0]?.name);
  const [source, setSource] = useState<Venue | 'unified'>('unified');
  const side = sides.find((s) => s.name === outcome) ?? sides[0];
  const venues = [...(side?.venues ?? [])].sort((a, b) => BOOK_ORDER.indexOf(a.venue) - BOOK_ORDER.indexOf(b.venue));
  const sourceAvailable = source === 'unified' || venues.some((v) => v.venue === source);
  const combined = source === 'unified' && venues.length > 1;
  const selected = source === 'unified' ? venues : venues.filter((v) => v.venue === source);
  const available = selected.filter(
    (v, i) => v.feed === 'live' && v.book && selected.findIndex((other) => other.bookKey === v.bookKey) === i,
  );
  // Limit tickets are tied to the opened market, never silently target it from another book.
  const pick = !combined && available[0]?.primary ? onPick : undefined;
  const asks = levels(available, 'asks');
  const bids = levels(available, 'bids');
  // Depth bars show cumulative size from the spread outward.
  const cumAsks = cumulative(asks);
  const cumBids = cumulative(bids);
  const max = Math.max(1, cumAsks.at(-1) ?? 0, cumBids.at(-1) ?? 0);
  const spread = asks.length && bids.length ? asks[0].price - bids[0].price : undefined;
  const mid = spread !== undefined ? (asks[0].price + bids[0].price) / 2 : undefined;
  const unavailable = !selected.length
    ? 'Venue unavailable for this outcome.'
    : combined
      ? 'Waiting for venue books…'
      : STATUS_TEXT[selected[0].feed];
  return (
    <Sheet title="Order book" onClose={onClose}>
      <div className="stack" style={{ gap: 10 }} data-testid="orderbook">
        <div className="wallet-switch" role="group" aria-label="Book outcome">
          {sides.map(({ name: n, venues: choices }) => (
            <button
              key={n}
              aria-pressed={side.name === n}
              onClick={() => {
                setOutcome(n);
                if (source !== 'unified' && !choices.some((v) => v.venue === source)) setSource('unified');
              }}
            >
              {n}
            </button>
          ))}
        </div>
        {venues.length > 1 || !sourceAvailable ? (
          <div className="ob-sources" role="group" aria-label="Book venue">
            {venues.length > 1 && (
              <button aria-pressed={combined} onClick={() => setSource('unified')}>
                Unified
              </button>
            )}
            {venues.map((v) => (
              <button key={v.key} aria-pressed={source === v.venue} onClick={() => setSource(v.venue)}>
                {venueName(v.venue)}
              </button>
            ))}
          </div>
        ) : (
          venues[0] && <span className="small muted">{venueName(venues[0].venue)}</span>
        )}
        {combined && available.length > 0 && available.length < selected.length && (
          <span role="status" className="small muted">
            Showing {available.length} of {selected.length} venues
          </span>
        )}
        {!available.length ? (
          <div className="row small muted" role="status" style={{ padding: 16 }}>
            {selected.some((v) => v.feed !== 'live') && <Spinner size={14} />} {unavailable}
          </div>
        ) : !asks.length && !bids.length ? (
          <div className="center muted small">No resting orders yet.</div>
        ) : (
          <div className="ob">
            <div className="ob-row ob-head">
              <span>Price</span>
              <span>Shares</span>
              <span>Total</span>
            </div>
            {asks
              .map((l, i) => (
                <Row
                  key={`a${l.price}`}
                  level={l}
                  depth={cumAsks[i] / max}
                  side="ask"
                  onClick={pick && (() => pick({ outcome: side.name, side: 'buy', price: l.price }))}
                />
              ))
              .reverse()}
            <div className="ob-spread">
              {mid !== undefined ? (
                <>
                  <span className="ob-mid">{fmtCents(mid)}</span>
                  <span>
                    {spread! < 0 ? 'Crossed by' : 'Spread'} {fmtCents(Math.abs(spread!))}
                  </span>
                </>
              ) : (
                <span>One-sided book</span>
              )}
            </div>
            {bids.map((l, i) => (
              <Row
                key={`b${l.price}`}
                level={l}
                depth={cumBids[i] / max}
                side="bid"
                onClick={pick && (() => pick({ outcome: side.name, side: 'sell', price: l.price }))}
              />
            ))}
          </div>
        )}
        <div className="small muted">
          {combined ? 'Combined depth before fees · View only' : pick ? 'Tap a price to prefill a limit order.' : 'View only'}
        </div>
      </div>
    </Sheet>
  );
}

function cumulative(levels: BookLevel[]): number[] {
  let sum = 0;
  return levels.map((l) => (sum += l.size));
}

function fmtCents(p: number) {
  return `${Number((p * 100).toFixed(4))}¢`;
}

function Row({ level, depth, side, onClick }: { level: BookLevel; depth: number; side: 'bid' | 'ask'; onClick?: () => void }) {
  const content = (
    <>
      <span className="ob-bar" style={{ width: `${Math.max(2, depth * 100)}%` }} />
      <span className="ob-price">{fmtCents(level.price)}</span>
      <span>{level.size.toLocaleString(undefined, { maximumFractionDigits: 5 })}</span>
      <span>${(level.size * level.price).toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>
    </>
  );
  if (!onClick) return <div className={`ob-row ${side}`}>{content}</div>;
  return (
    <button
      type="button"
      className={`ob-row ${side} clickable`}
      onClick={onClick}
      title={`${side === 'ask' ? 'Buy' : 'Sell'} at ${fmtCents(level.price)}`}
      aria-label={`${side === 'ask' ? 'Buy' : 'Sell'} at ${fmtCents(level.price)}`}
    >
      {content}
      <span className="ob-action" aria-hidden="true">
        {side === 'ask' ? 'Buy' : 'Sell'}
      </span>
    </button>
  );
}
