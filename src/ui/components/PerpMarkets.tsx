import { useEffect, useRef, useState } from 'react';
import type { PerpInstrument, PerpSnapshot } from '../../core/perps/types';
import { perpVenueLabel } from '../../core/perps/types';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { fmtFunding, fmtPrice } from '../lib/perpFormat';
import { Icon } from './Icon';
import { Empty } from './ui';

export function AssetMark({ asset }: { asset: string }) {
  const symbol = asset.toUpperCase();
  const mark =
    symbol === 'BTC' ? (
      <b>₿</b>
    ) : symbol === 'ETH' ? (
      <svg viewBox="0 0 32 32" fill="currentColor">
        <path d="M16 3 8 16l8 4zm0 19-8-4 8 11z" />
        <path opacity=".62" d="M16 3v17l8-4zm0 19v7l8-11z" />
      </svg>
    ) : symbol === 'SOL' ? (
      <svg viewBox="0 0 32 32" fill="currentColor">
        <path d="M9 8h17l-3 4H6zm-3 6h17l3 4H9zm3 6h17l-3 4H6z" />
      </svg>
    ) : (
      symbol.slice(0, 2)
    );
  return (
    <span aria-hidden="true" className="asset-mark" data-asset={symbol}>
      {mark}
    </span>
  );
}

type Quote = Pick<PerpSnapshot, 'markPrice' | 'fundingRate' | 'updatedAtMs'>;

// The catalogue has no prices. Only request snapshots for settled, visible rows,
// with two requests at a time and one result per instrument until refresh.
function useVisibleQuotes(instruments: PerpInstrument[]) {
  const list = useRef<HTMLDivElement>(null);
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const requested = useRef(new Set<string>());
  const pending = useRef(0);
  const resume = useRef<() => void>(undefined);
  useEffect(() => {
    const root = list.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const visible = new Set<number>();
    root.scrollTop = 0;
    let timer: ReturnType<typeof setTimeout>;
    function pump() {
      for (const index of visible) {
        if (pending.current >= 2) break;
        const inst = instruments[index];
        if (requested.current.has(inst.instrumentId)) continue;
        requested.current.add(inst.instrumentId);
        pending.current++;
        api
          .perpSnapshot(inst.executionVenue, inst.venueInstrumentId, 1)
          .then(({ markPrice, fundingRate, updatedAtMs }) => ({ markPrice, fundingRate, updatedAtMs }))
          .catch(() => ({}))
          .then((quote) => {
            setQuotes((prev) => ({ ...prev, [inst.instrumentId]: quote }));
            pending.current--;
            resume.current?.();
          });
      }
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.index);
        if (entry.isIntersecting) visible.add(index);
        else visible.delete(index);
      }
      clearTimeout(timer);
      resume.current = undefined;
      timer = setTimeout(() => {
        resume.current = pump;
        pump();
      }, 150);
    });
    root.querySelectorAll('[data-index]').forEach((row) => observer.observe(row));
    return () => {
      resume.current = undefined;
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [instruments]);
  return { list, quotes };
}

export function PerpMarkets({ instruments, clear }: { instruments: PerpInstrument[]; clear: () => void }) {
  const { list, quotes } = useVisibleQuotes(instruments);
  if (!instruments.length)
    return (
      <Empty title="No matching markets">
        <button className="link-btn" onClick={clear}>
          Clear search and show all venues
        </button>
      </Empty>
    );
  return (
    <>
      <div className="perp-columns label">
        <span>Market ({instruments.length})</span>
        <span title="Snapshots update when you refresh the list">Mark / Funding</span>
      </div>
      <div className="screen-body" ref={list}>
        {instruments.map((inst, index) => {
          const quote = quotes[inst.instrumentId];
          const rate = quote?.fundingRate;
          return (
            <button
              key={inst.instrumentId}
              data-index={index}
              className="list-item perp-row"
              onClick={() =>
                navigate('/perps/market', {
                  venue: inst.executionVenue,
                  instrument: inst.executionInstrumentId,
                  mdInstrument: inst.venueInstrumentId,
                  id: inst.instrumentId,
                  symbol: inst.displaySymbol,
                  maxLeverage: inst.maxLeverage ? String(inst.maxLeverage) : '',
                  isolatedOnly: inst.isolatedOnly ? '1' : '0',
                  collateral: inst.collateralAsset,
                })
              }
            >
              <AssetMark asset={inst.baseAsset} />
              <span className="main">
                <span className="perp-line">
                  <strong className="ellipsis" title={inst.displaySymbol}>
                    {inst.displaySymbol}
                  </strong>
                  {!!inst.maxLeverage && (
                    <span className="tag" title="Maximum leverage">
                      {inst.maxLeverage}x
                    </span>
                  )}
                </span>
                <span className="sub">
                  {perpVenueLabel(inst.executionVenue)} · {inst.collateralAsset}
                </span>
              </span>
              <span
                className="end num"
                title={quote?.updatedAtMs ? 'Snapshot · ' + new Date(quote.updatedAtMs).toLocaleString() : 'Market snapshot'}
              >
                <strong>{quote?.markPrice != null ? '$' + fmtPrice(quote.markPrice) : '—'}</strong>
                <span className={!rate ? 'sub' : rate > 0 ? 'sub pos' : 'sub neg'}>{fmtFunding(rate)}</span>
              </span>
              <Icon name="chevronRight" size={14} />
            </button>
          );
        })}
      </div>
    </>
  );
}
