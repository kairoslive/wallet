import { ContractVenues, venueHint } from '../components/ContractVenues';
import { useEffect, useRef, useState } from 'react';
import type { CatalogEvent, CatalogSide, CatalogStatus, CatalogVenue, MatchedMarket } from '../../core/predictions/discover';
import { catalogTradeTarget } from '../../core/predictions/discover';
import { STAGING_BUILD } from '../../shared/build';
import { Icon } from '../components/Icon';
import { Button, Empty, ErrorNote, Screen, TopBar } from '../components/ui';
import { useCatalogQuotes } from '../components/useCatalogQuotes';
import { api } from '../lib/api';
import { prefetchMarket } from '../lib/predictQueries';
import { prefetch, useQuery } from '../lib/query';
import { back, navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { CATEGORIES as TOPICS, discoverSubcategories, type Subcategory } from '../../core/predictions/client';
import { cents, ListSkeleton, MarketResults } from './Predict';

const DISCOVER = '/predict/discover';
const EVENT = `${DISCOVER}/event`;
const MARKET = `${DISCOVER}/market`;
const TTL = 60_000;
const TIME_FILTERS = [
  { days: 1, label: '24h+' },
  { days: 7, label: '7d+' },
  { days: 30, label: '30d+' },
  { days: 0, label: 'Any time' },
];
const STATUS_LABEL: Record<CatalogStatus, string> = {
  live: 'Live',
  upcoming: 'Upcoming',
  open: 'Open',
  resolving: 'Resolving',
  ended: 'Event ended',
  closed: 'Closed',
  resolved: 'Resolved',
};
const venueCount = (count: number) => `${count} ${count === 1 ? 'venue' : 'venues'}`;
const categoryLabel = (category?: string | null) => category && category[0].toUpperCase() + category.slice(1);
const marketCount = (count: number) => `${count} ${count === 1 ? 'market' : 'markets'}`;
const catalogKey = (url: string, resource: string, id: string) => `p/catalog/${url}/${resource}/${id}`;

function timestamp(value: string | null): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function EventArtwork({ url, large }: { url?: string | null; large?: boolean }) {
  const [broken, setBroken] = useState(false);
  const cls = large ? 'catalog-art large' : 'catalog-art';
  return url && /^https:\/\//i.test(url) && !broken ? (
    <img className={cls} src={url} alt="" loading="lazy" onError={() => setBroken(true)} />
  ) : (
    <span className={cls} aria-hidden="true">
      <Icon name="predict" size={large ? 24 : 18} />
    </span>
  );
}

function CatalogStatusPill({ status }: { status: CatalogStatus }) {
  return (
    <span className={`catalog-status ${status}`} title={status === 'live' ? 'Based on the scheduled start time' : undefined}>
      {STATUS_LABEL[status]}
    </span>
  );
}

/** How widely an event is listed, without naming the venues. */
function VenueBadges({ venues }: { venues: CatalogVenue[] }) {
  return <div className="small muted catalog-venues">Listed on {venueCount(new Set(venues).size)}</div>;
}

function Subtopics({ items, selected, choose }: { items: Subcategory[]; selected?: string; choose: (slug?: string) => void }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const button = row.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selected]);
  const scroll = (direction: number) => {
    if (row.current) row.current.scrollBy({ left: direction * row.current.clientWidth * 0.8, behavior: 'smooth' });
  };
  return (
    <div className="discovery-subtopics">
      <button className="icon-btn" aria-label="Previous subcategories" onClick={() => scroll(-1)}>
        <Icon name="chevronRight" size={14} />
      </button>
      <div className="chip-row" role="group" aria-label="Subcategories" ref={row}>
        <button aria-pressed={!selected} onClick={() => choose()}>
          All
        </button>
        {items.map(({ slug, name }) => (
          <button key={slug} aria-pressed={selected === slug} onClick={() => choose(slug)}>
            {name}
          </button>
        ))}
      </div>
      <button className="icon-btn" aria-label="More subcategories" onClick={() => scroll(1)}>
        <Icon name="chevronRight" size={14} />
      </button>
    </div>
  );
}

export function PredictDiscover() {
  const { state: wallet } = useWallet();
  const route = useRoute();
  const enabled = wallet.settings.apis.kairosEnabled;
  const topic = TOPICS.find((t) => t === route.query.get('topic')) ?? 'all';
  const days = TIME_FILTERS.find((filter) => String(filter.days) === route.query.get('days'))?.days ?? 1;
  const dataUrl = wallet.settings.apis.kairosDataUrl;
  const {
    data: topics,
    error,
    reload,
  } = useQuery(
    enabled && topic !== 'all' ? `p/subcategories/${dataUrl}/${topic}` : undefined,
    async () => {
      try {
        return { items: await api.predictionSubcategories(topic) };
      } catch {
        // A hot-reloaded panel can outlive the worker's API. Older workers also ignore
        // the subcategory parameter, so use the same public client for filtered pages.
        return { items: await discoverSubcategories({ dataUrl }, topic), directUrl: dataUrl };
      }
    },
    { ttl: 300_000 },
  );
  const items = topics?.items;
  const subcategory = items?.find((item) => item.slug === route.query.get('subcategory'))?.slug;
  const explore = (nextTopic: string, nextDays: number, slug?: string) =>
    navigate(DISCOVER, { topic: nextTopic, days: String(nextDays), subcategory: slug }, true);
  return (
    <Screen className="predictions">
      <TopBar
        title="Discover"
        onBack={() => back('/predict')}
        right={
          <button className="link-btn catalog-all-link" onClick={() => back('/predict')}>
            All markets
          </button>
        }
      />
      {!enabled ? (
        <div className="screen-body">
          <Empty title="Prediction markets are off">
            <button className="link-btn" onClick={() => navigate('/settings/apis')}>
              Turn them on in Settings
            </button>
          </Empty>
        </div>
      ) : (
        <>
          <div className="catalog-controls">
            <div className="discovery-topics" role="group" aria-label="Topic">
              {TOPICS.map((t) => (
                <button key={t} aria-pressed={topic === t} onClick={() => explore(t, days)}>
                  {t === 'all' ? 'All' : categoryLabel(t)}
                </button>
              ))}
            </div>
            {items?.length ? (
              <Subtopics key={topic} items={items} selected={subcategory} choose={(slug) => explore(topic, days, slug)} />
            ) : error ? (
              <div className="small muted" role="status">
                Subcategories unavailable. {error}{' '}
                <button className="link-btn" onClick={() => void reload()}>
                  Retry
                </button>
              </div>
            ) : null}
            <div className="discovery-options">
              <div className="discovery-time" role="group" aria-label="Time remaining">
                <Icon name="clock" size={14} />
                {TIME_FILTERS.map((filter) => (
                  <button
                    key={filter.days}
                    aria-pressed={days === filter.days}
                    onClick={() => explore(topic, filter.days, subcategory)}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
              <button className="icon-btn" aria-label="Search markets" onClick={() => navigate('/predict/search')}>
                <Icon name="search" size={16} />
              </button>
            </div>
          </div>
          <div key={`${topic}|${subcategory ?? ''}|${days}`} className="screen-body discovery-feed">
            <MarketResults
              venue="all"
              category={topic}
              days={days}
              subcategory={subcategory}
              directUrl={subcategory ? topics?.directUrl : undefined}
            />
          </div>
        </>
      )}
    </Screen>
  );
}

function CatalogError({ error, retry }: { error: string; retry: () => Promise<unknown> }) {
  return (
    <div className="stack catalog-error">
      <ErrorNote error={error} />
      <Button small variant="secondary" onClick={() => void retry()}>
        Try again
      </Button>
    </div>
  );
}

function CatalogHeader({
  title,
  image,
  category,
  status,
  start,
}: {
  title: string;
  image?: string | null;
  category?: string | null;
  status: CatalogStatus;
  start: string | null;
}) {
  return (
    <header className="catalog-detail-header">
      <EventArtwork key={image} url={image} large />
      <div className="catalog-detail-heading">
        <div className="catalog-detail-meta">
          <CatalogStatusPill status={status} />
          {categoryLabel(category)}
        </div>
        <h2>{title}</h2>
        {start && (
          <time className="muted small" dateTime={start}>
            {timestamp(start)}
          </time>
        )}
      </div>
    </header>
  );
}

export function PredictDiscoverEvent() {
  const id = useRoute().query.get('id') ?? undefined;
  const { state: wallet } = useWallet();
  const { kairosEnabled: enabled, kairosMarketDataUrl: url } = wallet.settings.apis;
  const { data, error, reload } = useQuery(
    enabled && id ? catalogKey(url, 'event', id) : undefined,
    () => api.predictionCatalogEvent(id!),
    { ttl: TTL },
  );
  const event = data?.event;
  return (
    <Screen className="predictions">
      <TopBar title="Event" onBack={() => back(DISCOVER)} />
      <div className="screen-body stack catalog-detail">
        {!enabled && <Empty title="Prediction markets are off" />}
        {enabled && !id && <Empty title="Event not found" />}
        {enabled && id && !event && !error && <ListSkeleton rows={4} />}
        {error && <CatalogError error={error} retry={reload} />}
        {event && (
          <>
            <CatalogHeader
              title={event.title}
              image={event.image}
              category={event.category}
              status={event.status}
              start={event.start_time}
            />
            <VenueBadges venues={event.venues} />
            <h3 className="section-label">{marketCount(event.market_count)}</h3>
            <div className="list">
              {event.markets?.map((market) => (
                <CatalogMarketRow key={market.id} market={market} event={event} url={url} />
              ))}
            </div>
            {!event.markets?.length && <Empty title="No matched markets found" />}
          </>
        )}
      </div>
    </Screen>
  );
}

const listedVenues = (market: MatchedMarket) => new Set(market.venues.map((v) => v.exchange_id)).size;
function CatalogCoverage({ market }: { market: MatchedMarket }) {
  const count = listedVenues(market);
  const trading = new Set(market.venues.filter((v) => v.open && v.executable).map((v) => v.exchange_id)).size;
  return (
    <ContractVenues
      count={count}
      trading={trading}
      matched={!!(catalogTradeTarget(market, 'yes') || catalogTradeTarget(market, 'no'))}
    />
  );
}
function CatalogMarketRow({ market, event, url }: { market: MatchedMarket; event: CatalogEvent; url: string }) {
  return (
    <button
      className="catalog-market-row list-item market-row"
      onPointerDown={() => prefetch(catalogKey(url, 'market', market.id), () => api.predictionMatchedMarket(market.id), TTL)}
      onClick={() => navigate(MARKET, { id: market.id, event: event.id })}
    >
      <span className="main">
        <span className="title">{market.title}</span>
        <CatalogCoverage market={market} />
        <span className="sub">
          {market.outcomes.yes} · {market.outcomes.no}
        </span>
      </span>
      <Icon name="chevronRight" size={15} />
    </button>
  );
}

export function PredictDiscoverMarket() {
  const route = useRoute();
  const id = route.query.get('id') ?? undefined;
  const { state: wallet, account } = useWallet();
  const { kairosEnabled: enabled, kairosMarketDataUrl, kairosStreamUrl } = wallet.settings.apis;
  const { data, error, reload } = useQuery(
    enabled && id ? catalogKey(kairosMarketDataUrl, 'market', id) : undefined,
    () => api.predictionMatchedMarket(id!),
    { ttl: 20_000 },
  );
  const market = data?.market;
  const quote = useCatalogQuotes(kairosStreamUrl, market?.books?.yes, market?.books?.no);
  const eventId = data?.event.id ?? route.query.get('event');
  const goBack = () => back(eventId ? `${EVENT}?${new URLSearchParams({ id: eventId })}` : DISCOVER);
  return (
    <Screen className="predictions">
      <TopBar title="Market" onBack={goBack} />
      <div className="screen-body stack catalog-detail">
        {!enabled && <Empty title="Prediction markets are off" />}
        {enabled && !id && <Empty title="Matched market not found" />}
        {enabled && id && !market && !error && <ListSkeleton rows={4} />}
        {error && <CatalogError error={error} retry={reload} />}
        {market && (
          <>
            {data?.event.title && data.event.title !== market.title && <div className="small muted">{data.event.title}</div>}
            <CatalogHeader
              title={market.title}
              image={market.image}
              category={market.category}
              status={market.status}
              start={market.start_time}
            />
            {market.close_time && (
              <div className="small muted">
                <Icon name="clock" size={12} /> Trading ends by{' '}
                <time dateTime={market.close_time}>{timestamp(market.close_time)}</time>
              </div>
            )}
            <div className="panel stack catalog-trade-panel">
              <h3>Trade this market</h3>
              <div className="outcome-buttons">
                {(['yes', 'no'] as const).map((side) => (
                  <CatalogTradeButton key={side} market={market} side={side} ask={quote[side]} enabled={!!account?.evmAddress} />
                ))}
              </div>
              <div className="small muted">
                {(!account?.evmAddress && 'Switch to a wallet account with an EVM address to trade.') ||
                  (!catalogTradeTarget(market, 'yes') &&
                    !catalogTradeTarget(market, 'no') &&
                    'Trading is unavailable for this market.') ||
                  (quote.yes !== undefined || quote.no !== undefined
                    ? 'Indicative asks across venues. Your price depends on size and available venues.'
                    : 'Review live prices and available venues before placing an order.')}
              </div>
            </div>
            <div className="small muted" data-testid="catalog-listings">
              <CatalogCoverage market={market} />
            </div>
            {STAGING_BUILD && (
              <div className="small muted">
                {market.venues.map((v) => (
                  <div key={v.exchange_id}>
                    {v.exchange_id} · {!v.open ? 'Closed' : v.executable ? 'Open for routing' : 'Listed only'}
                  </div>
                ))}
                Wallet setup, balances and execution availability are checked separately.
              </div>
            )}
          </>
        )}
      </div>
    </Screen>
  );
}

function CatalogTradeButton({
  market,
  side,
  ask,
  enabled,
}: {
  market: MatchedMarket;
  side: CatalogSide;
  ask?: number;
  enabled: boolean;
}) {
  const target = catalogTradeTarget(market, side);
  return (
    <button
      className={`outcome-btn ${market.outcomes[side].toLowerCase() === side ? side : 'catalog-named-outcome'}`}
      disabled={!target || !enabled}
      onPointerDown={() => target && prefetchMarket(target.id)}
      onClick={() => target && navigate('/predict/market', { ...target, ...venueHint(listedVenues(market)) })}
    >
      <span>{market.outcomes[side]}</span>
      {ask !== undefined && <span className="outcome-price num">{cents(ask)}</span>}
    </button>
  );
}
