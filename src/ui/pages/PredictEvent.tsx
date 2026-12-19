import { useLayoutEffect, useRef, useState } from 'react';
import type { PredictionOutcome } from '../../core/predictions/types';
import { ContractVenues, venueHint } from '../components/ContractVenues';
import { useContractLinks } from '../lib/predictQueries';
import { navigate, useRoute } from '../lib/router';
import { cachedEvent } from '../lib/predictCache';
import { Empty, Screen, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { compactUsd, pct, Thumb } from './Predict';

/** Outcomes of a grouped event (e.g. price ladders, multi-candidate races). */
export function PredictEvent() {
  const route = useRoute();
  const event = cachedEvent(route.query.get('id') ?? '');
  const coverage = useContractLinks(event?.outcomes);
  if (!event) {
    return (
      <Screen className="predictions">
        <TopBar title="Event" />
        <div className="screen-body">
          <Empty title="This event isn't loaded">
            <button className="link-btn" onClick={() => navigate('/predict', undefined, true)}>
              Back to markets
            </button>
          </Empty>
        </div>
      </Screen>
    );
  }
  const moneylines = event.outcomes
    .map((market) => ({ market, rank: moneylineRank(market, event.title) }))
    .filter(({ rank }) => rank < 100)
    .sort((a, b) => a.rank - b.rank);
  const outcomes = event.outcomes
    .filter((o) => moneylineRank(o, event.title) === 100)
    .sort((a, b) => (b.price ?? 0) - (a.price ?? 0));
  const open = (o: PredictionOutcome) => navigate('/predict/market', { id: o.marketId, ...venueHint(coverage(o).count) });
  return (
    <Screen className="predictions">
      <TopBar title="Event" />
      <div className="screen-body stack" style={{ gap: 10 }}>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          <Thumb image={event.image} title={event.title} />
          <div>
            <div className="market-title">{event.title}</div>
            <div className="small muted">
              {[
                event.volume24h && `${compactUsd(event.volume24h)} traded in 24h`,
                event.expiration && `ends ${new Date(event.expiration).toLocaleDateString()}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
        </div>
        <div className="list" data-testid="outcome-list">
          {moneylines.length > 0 && (
            <section className="moneylines" aria-label="Moneyline">
              <h2>Moneyline</h2>
              <div className="moneyline-grid">
                {moneylines.map(({ market, rank }) => {
                  const label = moneylineLabel(market, event.title, rank);
                  return (
                    <button
                      key={market.marketId}
                      className={rank === 0 ? 'full-game' : rank < 10 ? 'half' : undefined}
                      onClick={() => open(market)}
                    >
                      <span className="period">{label}</span>
                      <span className="num">{pct(market.price)}</span>
                      <ContractVenues {...coverage(market)} />
                      {rank === 0 && <Icon name="chevronRight" size={16} />}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
          {eventRows(outcomes, event.title).map((item) => {
            if ('lines' in item) {
              return (
                <TotalPicker key={JSON.stringify(item.lines.map((l) => l.market.marketId))} group={item} coverage={coverage} />
              );
            }
            const o = item;
            return (
              <button key={o.marketId} className="list-item" onClick={() => open(o)}>
                <div className="main">
                  <div className="title" style={{ fontSize: 13 }}>
                    {o.label ?? o.title}
                  </div>
                  {o.label && <div className="sub ellipsis">{o.title}</div>}
                  <ContractVenues {...coverage(o)} />
                  <div className="prob-bar" aria-hidden="true">
                    <span style={{ width: `${Math.round((o.price ?? 0) * 100)}%` }} />
                  </div>
                </div>
                <div className="end prob">{pct(o.price)}</div>
                <span className="muted">
                  <Icon name="chevronRight" size={16} />
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </Screen>
  );
}

function moneylineRank(market: PredictionOutcome, eventTitle: string) {
  const text = [market.label, market.title].join(' ');
  if (!/\bmoney[ -]?line\b/i.test(text)) {
    return market.title === eventTitle && /\bvs\b/i.test(eventTitle) && (!market.label || market.label === eventTitle) ? 0 : 100;
  }
  const period = /\b(?:([1-4])(?:st|nd|rd|th)?\s*(q(?:uarter)?|h(?:alf)?)|(q|h)([1-4]))\b/i.exec(text);
  if (!period) return 0;
  return (/^q/i.test(period[2] ?? period[3]) ? 10 : 0) + Number(period[1] ?? period[4]);
}

function moneylineLabel(market: PredictionOutcome, eventTitle: string, rank: number) {
  const title = market.title.startsWith(eventTitle + ': ') ? market.title.slice(eventTitle.length + 2) : market.title;
  const label = (market.label || title).replace(/\bmoney[ -]?line\b/i, '').trim();
  if (!rank) return !label || label === eventTitle ? 'Full game' : label;
  if (label && !/^(?:[1-4](?:st|nd|rd|th)?\s*(?:q(?:uarter)?|h(?:alf)?)|[qh][1-4])$/i.test(label)) return label;
  return rank > 10 ? 'Q' + (rank - 10) : rank === 1 ? '1st half' : '2nd half';
}

type TotalGroup = { name: string; lines: { total: number; market: PredictionOutcome }[] };

// Match the entire question and label apart from the line, so team and period totals stay separate.
function eventRows(outcomes: PredictionOutcome[], eventTitle: string) {
  const pattern = /\b(?:o\s*\/\s*u|over\s*(?:\/|or)\s*under)\s*:?\s*(\d+(?:\.\d+)?)\b/i;
  const groups = new Map<string, TotalGroup>();
  const membership = new Map<PredictionOutcome, TotalGroup>();
  for (const market of outcomes) {
    const label = market.label ?? '';
    const match = pattern.exec(market.title) ?? pattern.exec(label);
    if (!match) continue;
    const total = Number(match[1]);
    const title = market.title.replace(pattern, 'Over / Under');
    const short = label.replace(pattern, 'Over / Under');
    const key = JSON.stringify([title, short]);
    let group = groups.get(key);
    if (!group) {
      const context = title.startsWith(eventTitle + ': ') ? title.slice(eventTitle.length + 2) : title;
      group = {
        name:
          short.includes('Over / Under') && short !== 'Over / Under' ? short : context.includes('Over / Under') ? context : short,
        lines: [],
      };
      groups.set(key, group);
    }
    group.lines.push({ total, market });
    membership.set(market, group);
  }
  for (const group of groups.values()) {
    if (group.lines.length < 2 || new Set(group.lines.map((l) => l.total)).size !== group.lines.length) {
      for (const line of group.lines) membership.delete(line.market);
    }
  }
  const rows: (PredictionOutcome | TotalGroup)[] = [];
  for (const market of outcomes) {
    const group = membership.get(market);
    if (!group) {
      rows.push(market);
    } else if (group.lines[0].market === market) {
      rows.push({ ...group, lines: [...group.lines].sort((a, b) => a.total - b.total) });
    }
  }
  return rows;
}

function TotalPicker({ group: { name, lines }, coverage }: { group: TotalGroup; coverage: ReturnType<typeof useContractLinks> }) {
  const [index, setIndex] = useState(() => {
    const middle = Math.floor(lines.length / 2);
    return lines.reduce(
      (best, line, i) =>
        Math.abs((line.market.price ?? -1) - 0.5) < Math.abs((lines[best].market.price ?? -1) - 0.5) ? i : best,
      middle,
    );
  });
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; start: number; left: number; moved: boolean } | null>(null);
  const nearest = (el: HTMLDivElement) => {
    const width = el.firstElementChild!.getBoundingClientRect().width;
    return width ? Math.max(0, Math.min(lines.length - 1, Math.round(el.scrollLeft / width))) : index;
  };
  const { market, total } = lines[index];
  const select = (next: number) => {
    const target = Math.max(0, Math.min(lines.length - 1, next));
    setIndex(target);
    const el = strip.current!;
    const button = el.children[target] as HTMLElement;
    const previous = el.scrollLeft;
    el.scrollLeft = button.offsetLeft + button.offsetWidth / 2 - el.clientWidth / 2;
    // Move the labels visually while the selected market and native scroll snap update together.
    const delta = el.scrollLeft - previous;
    if (!delta || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const label of el.querySelectorAll('span')) {
      for (const animation of label.getAnimations()) animation.cancel();
      label.animate([{ transform: 'translateX(' + delta + 'px)' }, { transform: 'translateX(0)' }], {
        duration: 280,
        easing: 'cubic-bezier(.2,.8,.25,1)',
      });
    }
  };
  useLayoutEffect(() => {
    const el = strip.current!;
    const center = () => {
      const selected = el.querySelector<HTMLElement>('[aria-pressed="true"]')!;
      el.scrollLeft = selected.offsetLeft + selected.offsetWidth / 2 - el.clientWidth / 2;
    };
    center();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(center);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <section className="total-picker" aria-label={name}>
      <button
        className="list-item"
        aria-label={name + ' ' + total + ', open market'}
        onClick={() => navigate('/predict/market', { id: market.marketId, ...venueHint(coverage(market).count) })}
      >
        <div className="main">
          <div className="title">{name}</div>
          <ContractVenues {...coverage(market)} />
        </div>
        <div className="end prob">{pct(market.price)}</div>
        <Icon name="chevronRight" size={16} />
      </button>
      <div className="total-wheel">
        <div
          className="total-strip"
          ref={strip}
          onScroll={(e) => setIndex(nearest(e.currentTarget))}
          onPointerDown={(e) => {
            if (e.pointerType !== 'mouse' || e.button !== 0) return;
            const el = e.currentTarget;
            drag.current = { id: e.pointerId, start: e.clientX, left: el.scrollLeft, moved: false };
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            const dx = e.clientX - d.start;
            if (!d.moved && Math.abs(dx) < 4) return;
            const el = e.currentTarget;
            if (!d.moved) {
              d.moved = true;
              el.classList.add('dragging');
              for (const anim of el.getAnimations({ subtree: true })) anim.cancel();
            }
            el.scrollLeft = d.left - dx;
          }}
          onLostPointerCapture={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            drag.current = null;
            if (!d.moved) return;
            const el = e.currentTarget;
            select(nearest(el));
            el.classList.remove('dragging');
            // Pointer capture can send a click back to the button where the drag started.
            const suppress = (event: MouseEvent) => event.stopPropagation();
            el.addEventListener('click', suppress, { capture: true, once: true });
            setTimeout(() => el.removeEventListener('click', suppress, true), 0);
          }}
          onKeyDown={(e) => {
            const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: lines.length - 1 }[e.key];
            if (next === undefined) return;
            e.preventDefault();
            select(next);
            (strip.current!.children[Math.max(0, Math.min(lines.length - 1, next))] as HTMLElement).focus({
              preventScroll: true,
            });
          }}
        >
          {lines.map((line, i) => (
            <button
              key={line.market.marketId}
              aria-pressed={index === i}
              tabIndex={index === i ? 0 : -1}
              onClick={() => select(i)}
            >
              <span>{line.total}</span>
            </button>
          ))}
        </div>
        <button className="total-prev" aria-label="Lower total" disabled={!index} onClick={() => select(index - 1)}>
          <Icon name="back" size={15} />
        </button>
        <button
          className="total-next"
          aria-label="Higher total"
          disabled={index === lines.length - 1}
          onClick={() => select(index + 1)}
        >
          <Icon name="chevronRight" size={15} />
        </button>
      </div>
    </section>
  );
}
