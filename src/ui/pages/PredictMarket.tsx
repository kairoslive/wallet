import { useOrderFills } from '../components/useOrderFills';
import { OrderPulse, SlideOrder } from '../components/SlideOrder';
import { MarketCoverage, MarketVenues } from '../components/ContractVenues';
import { linkedListing, linkSide } from '../../core/predictions/links';
import { STAGING_BUILD } from '../../shared/build';
import { AutoBridge } from '../components/AutoBridge';
import { PositionTools } from '../components/PositionTools';
import { useEffect, useMemo, useRef, useState } from 'react';
import { liquidityNotices, marketLimitPrice, walkBook, type LiquidityNotice } from '../../core/predictions/orderbook';
import { buyLot, floorTo, planBuy, routeBounds, type RoutePlan, type RouteVenue } from '../../core/predictions/router';
import {
  legFromOrder,
  needsPolymarketReconnect,
  PredictionOrderError,
  type OrderConfirmation,
  type OrderQuote,
  type PreparedRoute,
  type RouteExecution,
  type RouteLegResult,
  type RoutedBuyRequest,
  type RoutedSellRequest,
} from '../../core/predictions/execution';
import { addFees, type EstimatedFee } from '../../core/predictions/fees';
import { EstimatedFeeRows, FeeBlockedNotice, SorFeeEstimateRows } from '../components/PredictionFees';
import type { MarketDetail, ResolutionEvent, TimeInForce, TradingStatus } from '../../core/predictions/types';
import { VENUE_INFO, type Venue } from '../../core/predictions/venues';
import { describeResolution } from '../../core/predictions/resolution';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { fetchQuery, setQueryData } from '../lib/query';
import {
  invalidateAfterTrade,
  keys,
  useCandles,
  useHistory,
  useLink,
  useMarket,
  useResolution,
  useRules,
  usePositions,
  useTradingStatus,
} from '../lib/predictQueries';
import { Button, ErrorNote, Field, Screen, Sheet, Spinner, TopBar } from '../components/ui';
import { PriceChart, type ScrubPoint } from '../components/PriceChart';
import { Icon } from '../components/Icon';
import { OrderbookSheet } from '../components/OrderbookSheet';
import type { FeedStatus } from '../components/useOrderbook';
import { useMarketVenues, type MarketSide, type SideVenue } from '../components/useMarketVenues';
import { cents, pct, Thumb, perpsUsdc, shortfallText, venueHold, venueShortfall, venueStatus, VenueSheet } from './Predict';

/** Chart ranges. Short ones use 1-minute buckets and refresh every minute; candles use wider buckets. */
const RANGES = [
  { key: '1H', label: 'past hour', hours: 1, tf: 60, candleTf: 60 },
  { key: '6H', label: 'past 6 hours', hours: 6, tf: 60, candleTf: 300 },
  { key: '1D', label: 'past day', hours: 24, tf: 60, candleTf: 900 },
  { key: '1W', label: 'past week', hours: 24 * 7, tf: 3600, candleTf: 14400 },
  { key: '1M', label: 'past month', hours: 24 * 30, tf: 14400, candleTf: 86400 },
] as const;
type Range = (typeof RANGES)[number];

type Side = 'buy' | 'sell';
type OrderKind = 'market' | 'limit';

/** Market orders accept fills up to this far from the best price. */
const MAX_SLIPPAGE = 0.05;

const fmtShares = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
const usd = (v: number) => `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const venueName = (v: Venue) => VENUE_INFO[v].name;
const toneOf = (market: MarketDetail, name: string) =>
  name.toLowerCase() === 'no' || market.tokens.findIndex((t) => t.outcome === name) === 1 ? 'no' : 'yes';

function roundToTick(p: number, tick: number) {
  const r = Math.round(p / tick) * tick;
  return Math.min(1 - tick, Math.max(tick, Number(r.toFixed(6))));
}

const midpoint = (bid?: number, ask?: number) => (bid !== undefined && ask !== undefined ? (bid + ask) / 2 : (bid ?? ask));

export function PredictMarket() {
  const route = useRoute();
  const { account } = useWallet();
  return <MarketScreen key={JSON.stringify([account?.id, route.query.toString()])} />;
}

function MarketScreen() {
  const route = useRoute();
  const [chosen, setOutcome] = useState<string>();
  const id = route.query.get('id') ?? '';
  const catalogToken = route.query.get('token');
  const { account } = useWallet();
  const { data: market, error } = useMarket(id);
  const hintedCount = Number(route.query.get('venues'));
  const expectedMatch = STAGING_BUILD && Number.isSafeInteger(hintedCount) && hintedCount > 1;
  const { data: link, loading: checkingLinks, error: linkError } = useLink(id, expectedMatch);
  const missingMatch = expectedMatch && !link;
  const venues = useMarketVenues(market, link);
  const [showBook, setShowBook] = useState(false);
  const [ticket, setTicket] = useState<{ side: Side; price?: number; amount?: string } | undefined>(() =>
    route.query.get('side') === 'sell' ? { side: 'sell' } : catalogToken ? { side: 'buy' } : undefined,
  );
  function startTicket(name: string, side: Side, price?: number, amount?: string) {
    setOutcome(name);
    setTicket({ side, price, amount });
  }
  const accountId = account?.evmAddress ? account.id : undefined;
  const holdings = useAllHoldings(
    accountId,
    venues.markets.map((m) => m.key),
  );

  if (error && !market) {
    return (
      <Screen className="predictions prediction-detail">
        <TopBar title="Predictions" />
        <div className="screen-body">
          <ErrorNote error={error} />
        </div>
      </Screen>
    );
  }
  if (!market) {
    return (
      <Screen className="predictions prediction-detail">
        <TopBar title="Predictions" />
        <div className="screen-body stack" style={{ gap: 14 }}>
          <div className="skeleton" style={{ height: 44, width: '80%' }} />
          <div className="skeleton" style={{ height: 36, width: 120 }} />
          <div className="skeleton price-chart" />
          <div className="skeleton" style={{ height: 120 }} />
        </div>
      </Screen>
    );
  }

  const catalogOutcomeIndex = catalogToken ? market.tokens.findIndex((t) => t.tokenId === catalogToken) : 0;
  if (catalogOutcomeIndex < 0) {
    return (
      <Screen className="predictions prediction-detail">
        <TopBar title="Market" />
        <div className="screen-body stack">
          <ErrorNote error="This venue no longer lists the selected outcome." />
          <Button variant="secondary" onClick={() => navigate('/predict/discover')}>
            Back to Discover
          </Button>
        </div>
      </Screen>
    );
  }

  // The ticket, history and order book should all refer to the same outcome.
  const heldSides = venues.sides.filter((s) => heldOn(s, holdings).length);
  const requested =
    chosen ?? (catalogToken ? market.tokens[catalogOutcomeIndex].outcome : route.query.get('outcome')) ?? heldSides[0]?.name;
  const outcomeIndex = Math.max(
    0,
    market.tokens.findIndex((t) => t.outcome.toLowerCase() === requested?.toLowerCase()),
  );
  const outcome = market.tokens[outcomeIndex]?.outcome ?? 'Yes';
  const listing = linkedListing(link, market);
  const matched = !!listing && !!linkSide(listing, market.tokens[outcomeIndex]?.tokenId);
  const chartSide = venues.sides[outcomeIndex];
  // Across every venue: the best bid and the best ask, so the price is the market's, not one venue's.
  const livePrice = midpoint(chartSide?.bestBid?.price, chartSide?.bestAsk?.price) ?? market.tokens[outcomeIndex]?.price;

  return (
    <MarketCoverage.Provider
      value={{
        count: missingMatch ? hintedCount : linkError ? null : checkingLinks ? undefined : (link?.listedCount ?? 1),
        matched: matched && market.status === 'open',
      }}
    >
      <Screen className="predictions prediction-detail">
        <TopBar
          title={ticket ? 'Amount' : 'Predictions'}
          onBack={ticket ? () => setTicket(undefined) : undefined}
          right={
            <div className="row">
              <span className="price-feed small muted" role="status">
                <span className={`live-dot ${venues.feed}`} aria-hidden="true" />
                {venues.feed === 'live'
                  ? 'Live'
                  : venues.feed === 'waiting'
                    ? 'Delayed'
                    : venues.feed === 'offline'
                      ? 'Offline'
                      : 'Connecting'}
              </span>
              <button
                className="chip"
                aria-label="Order book"
                title="Order book"
                onClick={() => setShowBook(true)}
                data-testid="open-orderbook"
              >
                <Icon name="book" size={15} /> Order book
              </button>
            </div>
          }
        />
        <div key={ticket ? 'ticket' : 'chart'} className={`screen-body market-screen ${ticket ? 'ticket-step' : ''}`}>
          <div className="stack prediction-analysis">
            <MarketHeader market={market} />
            <ResolvedBanner market={market} />
            {!ticket && <ChartSection market={market} livePrice={livePrice} outcomeIndex={outcomeIndex} />}
            {!ticket && holdings && (
              <YourPosition
                market={market}
                sides={venues.sides}
                holdings={holdings}
                onTrade={(name, side, shares) =>
                  startTicket(name, side, undefined, side === 'sell' ? String(floorTo(shares, 0.01)) : undefined)
                }
              />
            )}
          </div>
          {!ticket &&
            market.status === 'open' &&
            !heldSides.length &&
            (accountId && !holdings ? (
              <div className="small muted" role="status">
                Checking positions…
              </div>
            ) : (
              <div className="outcome-buttons ticket-outcomes">
                {venues.sides.map((s) => (
                  <button
                    key={s.name}
                    className={`outcome-btn ${toneOf(market, s.name)}`}
                    onClick={() => startTicket(s.name, 'buy')}
                  >
                    <span className="ellipsis">{s.name}</span>
                    <span className="outcome-price num">{cents(s.bestAsk?.allIn ?? market.tokens[s.index]?.price)}</span>
                  </button>
                ))}
              </div>
            ))}
          {ticket && (
            <TradePanel
              key={JSON.stringify([outcome, ticket])}
              initial={ticket}
              onFinish={() => setTicket(undefined)}
              matched={matched}
              listings={[...new Set(link?.markets.map((m) => m.venue))]}
              checkingLinks={checkingLinks || !!linkError || missingMatch}
              linkStatus={
                checkingLinks
                  ? 'Checking linked venues…'
                  : linkError
                    ? expectedMatch
                      ? 'Could not load linked venues. Retrying automatically.'
                      : 'Could not load linked venues. Reopen the market to retry.'
                    : missingMatch
                      ? 'Waiting for Kairos to verify this match. Retrying automatically.'
                      : link?.markets.length
                        ? 'Could not verify this outcome against the matched market.'
                        : 'This market has no linked venues.'
              }
              market={market}
              outcome={outcome}
              sides={venues.sides}
              feed={venues.feed}
              holdings={holdings}
            />
          )}
          {!ticket && (
            <div className="stack prediction-extras">
              {accountId && (
                <details className="ticket-tools">
                  <summary>Position tools</summary>
                  <PositionTools accountId={accountId} market={market} initialToken={market.tokens[outcomeIndex]?.tokenId} />
                </details>
              )}
              <About market={market} />
            </div>
          )}
        </div>
        {showBook && (
          <OrderbookSheet
            market={market}
            initialOutcome={outcome}
            book={venues.primaryBook}
            feed={venues.sides[0]?.venues[0]?.feed ?? 'connecting'}
            onClose={() => setShowBook(false)}
            onPick={(p) => {
              startTicket(p.outcome, p.side, p.price);
              setShowBook(false);
            }}
          />
        )}
      </Screen>
    </MarketCoverage.Provider>
  );
}

function MarketHeader({ market }: { market: MarketDetail }) {
  return (
    <div className="market-head">
      <Thumb image={market.image} title={market.title} />
      <div style={{ minWidth: 0 }}>
        {market.eventTitle && market.eventTitle !== market.title && (
          <div className="market-head-event ellipsis">{market.eventTitle}</div>
        )}
        <h1 className="market-title" data-testid="market-title">
          {market.title}
        </h1>
        <MarketVenues />
        <div className="small muted">
          {[
            market.category,
            market.endDate &&
              `Ends ${new Date(market.endDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`,
            market.status !== 'open' && 'Closed',
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ price and chart

/** When the scrubbed point is, as precisely as the range needs. */
function scrubTime(t: number, hours: number): string {
  const d = new Date(t);
  if (hours <= 24) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (hours <= 24 * 7) return d.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function ChartSection({ market, livePrice, outcomeIndex }: { market: MarketDetail; livePrice?: number; outcomeIndex: number }) {
  const [range, setRange] = useState<Range>(RANGES[3]);
  const [mode, setMode] = useState<'line' | 'candles'>('line');
  const [scrub, setScrub] = useState<ScrubPoint>();
  useEffect(() => setScrub(undefined), [outcomeIndex]);
  const { data: history, error: historyError } = useHistory(market.marketId, range.hours, range.tf, {
    refreshMs: range.tf === 60 ? 60_000 : undefined,
    outcomeIndex,
  });
  const { data: candles, error: candlesError } = useCandles(
    mode === 'candles' ? market.marketId : undefined,
    range.hours,
    range.candleTf,
    {
      refreshMs: range.candleTf <= 300 ? 60_000 : undefined,
      outcomeIndex,
    },
  );
  const chartError = mode === 'candles' ? candlesError : historyError;
  const price = scrub?.price ?? livePrice ?? history?.at(-1)?.price;
  const base = history?.[0]?.price;
  const change = price !== undefined && base !== undefined && history && history.length > 1 ? price - base : undefined;
  // Candles only exist for minutes with trades; carry the line to now at the live price.
  const points =
    history && history.length && livePrice !== undefined ? [...history, { t: Date.now(), price: livePrice }] : (history ?? []);
  const up = change === undefined || change >= 0;
  const c = scrub?.candle;

  return (
    <div className="prediction-chart">
      <div className="price-head">
        <div className="price-big num" aria-live="polite">
          {pct(price)}
          <span className="price-big-unit">{market.tokens[outcomeIndex]?.outcome ?? 'chance'}</span>
        </div>
        <div className={`price-change num ${change === undefined ? 'muted' : up ? 'pos' : 'neg'}`}>
          {c ? (
            <span className="muted">
              {scrubTime(c.t, range.hours)} · O {cents(c.open)} H {cents(c.high)} L {cents(c.low)} C {cents(c.close)}
            </span>
          ) : change !== undefined ? (
            <>
              {up ? '▲' : '▼'} {Math.abs(Math.round(change * 100))} pts{' '}
              <span className="muted">{scrub ? scrubTime(scrub.t, range.hours) : range.label}</span>
            </>
          ) : (
            ' '
          )}
        </div>
      </div>
      {chartError ? (
        <div className="price-chart price-chart-empty muted small" role="status">
          Chart unavailable. Try another time range.
        </div>
      ) : mode === 'candles' ? (
        candles ? (
          <PriceChart key={range.key + 'candles' + outcomeIndex} points={[]} candles={candles} onScrub={setScrub} />
        ) : (
          <div className="skeleton price-chart" />
        )
      ) : history ? (
        <PriceChart
          key={range.key + 'line' + outcomeIndex}
          points={points}
          color={up ? 'var(--yes)' : 'var(--no)'}
          onScrub={setScrub}
        />
      ) : (
        <div className="skeleton price-chart" />
      )}
      <div className="chart-controls">
        <div className="range-tabs" role="tablist" aria-label="Chart range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              role="tab"
              aria-selected={range.key === r.key}
              className={range.key === r.key ? 'active' : ''}
              onClick={() => {
                setScrub(undefined);
                setRange(r);
              }}
            >
              {r.key}
            </button>
          ))}
        </div>
        <button
          className="icon-btn chart-mode"
          aria-label={mode === 'line' ? 'Show candles' : 'Show line'}
          title={mode === 'line' ? 'Candles' : 'Line'}
          aria-pressed={mode === 'candles'}
          onClick={() => {
            setScrub(undefined);
            setMode(mode === 'line' ? 'candles' : 'line');
          }}
          data-testid="chart-mode"
        >
          <Icon name={mode === 'line' ? 'candles' : 'chart'} size={18} />
        </button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ holdings

/** Shares held per market key and outcome, across every venue listing the question (read on-chain). */
function useAllHoldings(accountId: string | undefined, marketKeys: string[]) {
  const [held, setHeld] = useState<Record<string, Record<string, number>>>();
  const joined = marketKeys.join('|');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!accountId || !joined) return;
    let stale = false;
    const ks = joined.split('|');
    const load = () =>
      Promise.all(
        ks.map((k) =>
          fetchQuery(keys.holdings(accountId, k), () => api.predictionHoldings(accountId, k), 10_000)
            .then((h) => [k, h] as const)
            .catch(() => [k, {} as Record<string, number>] as const),
        ),
      ).then((rows) => !stale && setHeld(Object.fromEntries(rows)));
    void load();
    return () => {
      stale = true;
    };
  }, [accountId, joined, tick]);
  // Re-read when a trade writes optimistic holdings or invalidates them.
  useEffect(() => {
    const onTrade = () => setTick((t) => t + 1);
    window.addEventListener('predict:traded', onTrade);
    return () => window.removeEventListener('predict:traded', onTrade);
  }, []);
  return held;
}

/** Shares of one outcome held on each venue. */
const heldOn = (side: MarketSide, holdings: Record<string, Record<string, number>> | undefined) =>
  side.venues.map((v) => ({ v, shares: holdings?.[v.key]?.[v.outcome] ?? 0 })).filter((x) => x.shares >= 0.01);

/** What this wallet holds in the market across venues: shares, value at the best bid, one Sell. */
function YourPosition({
  market,
  sides,
  holdings,
  onTrade,
}: {
  market: MarketDetail;
  sides: MarketSide[];
  holdings: Record<string, Record<string, number>>;
  onTrade: (outcome: string, side: Side, shares: number) => void;
}) {
  const { account } = useWallet();
  // Average entry from Kairos positions, weighted across every venue the shares are on.
  const { data: positions } = usePositions(account?.evmAddress ? account.id : undefined);
  const rows = sides
    .map((s) => {
      const on = heldOn(s, holdings);
      const shares = on.reduce((a, x) => a + x.shares, 0);
      const value = on.reduce((a, x) => a + x.shares * (x.v.book?.bids[0]?.price ?? s.bestBid?.price ?? 0), 0);
      let costed = 0;
      let cost = 0;
      for (const { v, shares: held } of on) {
        const p = positions?.positions.find(
          (x) => x.state === 'open' && x.marketId === v.key && x.outcome.toLowerCase() === v.outcome.toLowerCase(),
        );
        if (p?.avgPrice === undefined) continue;
        costed += held;
        cost += held * p.avgPrice;
      }
      const avg = costed > 0 ? cost / costed : undefined;
      const pnl = avg !== undefined && value > 0 ? value - shares * avg : undefined;
      return { s, shares, value, avg, pnl };
    })
    .filter((r) => r.shares >= 0.01);
  if (!rows.length) return null;
  return (
    <div className="your-position" data-testid="your-position">
      <div className="section-label">Your position</div>
      {rows.map(({ s, shares, value, avg, pnl }) => (
        <div key={s.name} className="stack held-contract">
          <div className="your-position-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row" style={{ gap: 8 }}>
                <span className={`outcome-pill ${toneOf(market, s.name)}`}>{s.name}</span>
                <span className="num nowrap" style={{ fontWeight: 600 }}>
                  {fmtShares(shares)} shares
                </span>
              </div>
              <div className="small muted num" style={{ marginTop: 3 }}>
                {avg !== undefined ? `Avg ${cents(avg)} · ` : ''}pays {usd(shares)} if {s.name} wins
              </div>
            </div>
            <div className="nowrap num" style={{ textAlign: 'right' }}>
              <div style={{ fontWeight: 600 }}>{value > 0 ? usd(value) : '—'}</div>
              {pnl !== undefined && (
                <div className={`small ${pnl >= 0 ? 'pos' : 'neg'}`} style={{ fontWeight: 550 }}>
                  {pnl >= 0 ? '+' : '−'}${Math.abs(pnl).toFixed(2)}
                </div>
              )}
            </div>
          </div>
          {market.status === 'open' && (
            <div className="held-actions">
              <Button variant="secondary" onClick={() => onTrade(s.name, 'buy', shares)}>
                Buy more
              </Button>
              <Button onClick={() => onTrade(s.name, 'sell', shares)} data-testid="sell-held">
                Sell
              </Button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

/** What a venue's first order also does, said before it's signed. */
function FirstOrderNotice({ venue }: { venue: Venue }) {
  return (
    <div className="notice" data-testid="first-order-setup">
      {venue === 'hyperliquid'
        ? "Your first Hyperliquid order also asks you to let Kairos place Hyperliquid trades for you. Kairos can only place and cancel trades: it can't withdraw or transfer, costs no gas, and you can revoke it on Hyperliquid at any time."
        : `Your first order on ${venueName(venue)} also signs you in to the exchange and approves its contracts. That's a one-time set of transactions from this wallet, paid in BNB.`}
    </div>
  );
}

// ------------------------------------------------------------------ trading

/** What each venue can spend now, and why one can't take a leg. */
function routeVenues(side: MarketSide, status: TradingStatus | undefined): RouteVenue[] {
  return side.venues.map((v) => {
    const vs = venueStatus(status, v.venue);
    const hold = venueHold(vs);
    const short = v.venue === 'polymarket' ? undefined : venueShortfall(vs);
    const unavailable = !status
      ? 'Checking your balance…'
      : !vs
        ? 'Not available to this wallet yet'
        : hold
          ? hold
          : v.venue === 'polymarket' && vs.next === 'setup'
            ? 'Set up first'
            : short?.gas
              ? shortfallText(v.venue, short)
              : undefined;
    return {
      venue: v.venue,
      key: v.key,
      outcome: v.outcome,
      tokenId: v.tokenId,
      asks: v.book?.asks ?? [],
      tick: v.tick,
      fee: v.fee,
      balance: Number(vs?.balance ?? 0) + perpsUsdc(vs),
      unavailable,
    };
  });
}

function TradePanel({
  matched,
  listings,
  checkingLinks,
  linkStatus,
  market,
  sides,
  feed,
  holdings,
  outcome,
  initial,
  onFinish,
}: {
  matched: boolean;
  listings: Venue[];
  checkingLinks: boolean;
  linkStatus: string;
  market: MarketDetail;
  sides: MarketSide[];
  feed: FeedStatus;
  holdings?: Record<string, Record<string, number>>;
  outcome: string;
  initial: { side: Side; price?: number; amount?: string };
  onFinish: () => void;
}) {
  const { account } = useWallet();
  const accountId = account?.evmAddress ? account.id : undefined;
  const { data: status, reload } = useTradingStatus(accountId);
  const [side, setSide] = useState<Side>(initial.side);
  const [kind, setKind] = useState<OrderKind>(initial.price === undefined ? 'market' : 'limit');
  const [tif, setTif] = useState<TimeInForce>('GTC');
  const [amount, setAmount] = useState(initial.amount ?? '');
  const [priceCents, setPriceCents] = useState('');
  // Live books and holdings can change during review or after a fill. Keep the reviewed
  // route mounted through the result, even if selling emptied the position.
  const [review, setReview] = useState<{ linked: boolean; plan: typeof plan; sellLegs: typeof sellLegs }>();
  const [venueOpen, setVenueOpen] = useState<Venue>();
  const [polymarketSetupNeeded, setPolymarketSetupNeeded] = useState(false);
  const [showRoute, setShowRoute] = useState(false);
  const [buySlippage, setBuySlippage] = useState(5);
  // A review belongs to the account that opened it.
  useEffect(() => {
    setReview(undefined);
    setVenueOpen(undefined);
    setPolymarketSetupNeeded(false);
  }, [account?.id]);

  const openPolymarketSetup = () => {
    setReview(undefined);
    setPolymarketSetupNeeded(true);
    setVenueOpen('polymarket');
    void reload();
  };

  const sideData = sides.find((s) => s.name === outcome) ?? sides[0];
  const primary = sideData?.venues[0];
  const primaryVs = venueStatus(status, market.venue);
  const decimals = Math.max(0, Math.round(-Math.log10(market.tickSize)) - 2);
  const amt = Number(amount);

  const skipSeed = useRef(initial.price !== undefined);
  useEffect(() => {
    if (initial.price !== undefined) setPriceCents((roundToTick(initial.price, market.tickSize) * 100).toFixed(decimals));
  }, [initial.price, market.tickSize, decimals]);

  // Seed the limit price from the primary market's quote whenever the outcome or side changes.
  useEffect(() => {
    if (skipSeed.current) {
      skipSeed.current = false;
      return;
    }
    const p = side === 'buy' ? primary?.book?.asks[0]?.price : primary?.book?.bids[0]?.price;
    if (p !== undefined) setPriceCents((roundToTick(p, market.tickSize) * 100).toFixed(decimals));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outcome, side, kind]);

  // ---- buy at market: routed across venues
  const rvs = useMemo(() => (sideData ? routeVenues(sideData, status) : []), [sideData, status]);
  const buyingPower = rvs.filter((v) => !v.unavailable).reduce((s, v) => s + (v.balance ?? 0), 0);
  const plan = useMemo(
    () => (side === 'buy' && kind === 'market' && amt > 0 ? planBuy(rvs, amt, { maxSlippage: buySlippage / 100 }) : undefined),
    [rvs, side, kind, amt, buySlippage],
  );
  // What anyone could get, ignoring this wallet's balances: shown while it has no funds where the price is.
  const quote = useMemo(
    () =>
      side === 'buy' && kind === 'market' && amt > 0
        ? planBuy(rvs, amt, { maxSlippage: buySlippage / 100, quote: true })
        : undefined,
    [rvs, side, kind, amt, buySlippage],
  );
  /** The best single venue for the same money, to show what routing adds. */
  const single = useMemo(() => {
    if (!plan || plan.legs.length < 2) return undefined;
    return rvs
      .filter((v) => !v.unavailable)
      .map((v) => planBuy([v], amt, { maxSlippage: buySlippage / 100 }))
      .sort((a, b) => b.shares - a.shares)[0];
  }, [plan, rvs, amt, buySlippage]);

  // ---- sell at market: where the shares are, best bid first
  const sellLegs = useMemo(() => {
    if (side !== 'sell' || kind !== 'market' || !sideData || !(amt > 0)) return undefined;
    let left = amt;
    const legs: { v: SideVenue; shares: number; avg: number; limit: number; proceeds: number }[] = [];
    for (const { v, shares } of heldOn(sideData, holdings).sort(
      (a, b) => (b.v.book?.bids[0]?.price ?? 0) - (a.v.book?.bids[0]?.price ?? 0),
    )) {
      if (left <= 1e-9 || !v.book?.bids.length) continue;
      const step = v.venue === 'hyperliquid' ? 1 : 0.01;
      const take = floorTo(Math.min(shares, left), step);
      const fill = take > 0 ? walkBook(v.book, 'sell', take, MAX_SLIPPAGE) : undefined;
      if (!fill) continue;
      const limit = marketLimitPrice('sell', fill, v.book.bids[0].price, v.tick, MAX_SLIPPAGE);
      const sold = floorTo(fill.shares, step);
      legs.push({ v, shares: sold, avg: fill.avgPrice, limit, proceeds: sold * fill.avgPrice });
      left -= sold;
    }
    return legs;
  }, [side, kind, sideData, holdings, amt]);
  const heldTotal = sideData ? heldOn(sideData, holdings).reduce((a, x) => a + x.shares, 0) : 0;

  // ---- limit: on the opened market
  // 94.9 / 100 is 0.9490000000000001: the venue must get the tick price itself.
  const limitPrice = Number((Number(priceCents) / 100).toFixed(6));
  const primaryHeld = primary ? (holdings?.[primary.key]?.[primary.outcome] ?? 0) : 0;
  // A fill-now Polymarket buy spends whole cents, so it buys in lots that depend on the price.
  const limitLot =
    tif === 'GTC' || tif === 'GTD' ? (market.venue === 'hyperliquid' ? 1 : 0.01) : buyLot(market.venue, limitPrice);
  const limitShares = side === 'buy' ? (limitPrice > 0 ? floorTo(amt / limitPrice, limitLot) : 0) : amt;
  const primaryBalance = Number(primaryVs?.balance ?? 0) + perpsUsdc(primaryVs);

  const notices = useMemo(
    () => (kind === 'market' && side === 'sell' && primary?.book ? liquidityNotices(primary.book, side, amt, MAX_SLIPPAGE) : []),
    [kind, side, primary?.book, amt],
  );

  /** A venue that could take the buy (set up, funded) hasn't streamed its book yet. */
  const fundedLoading = rvs.some(
    (v) =>
      !v.unavailable && (v.balance ?? 0) > 0 && !v.asks.length && sideData?.venues.find((x) => x.key === v.key)?.feed !== 'live',
  );

  let problem: string | undefined;
  if (amount && !(amt > 0)) problem = 'Enter an amount';
  else if (kind === 'limit') {
    if (priceCents && !(limitPrice > 0 && limitPrice < 1)) problem = 'Price must be between 1¢ and 99¢';
    else if (priceCents && Math.abs(limitPrice / market.tickSize - Math.round(limitPrice / market.tickSize)) > 1e-6)
      problem = `Price must be in steps of ${market.tickSize * 100}¢`;
    else if (side === 'buy' && amt > primaryBalance) problem = `More than you can spend on this market (${usd(primaryBalance)})`;
    else if (side === 'buy' && amt > 0 && limitPrice > 0 && !(limitShares > 0))
      problem = `At ${cents(limitPrice)} this order fills in lots of ${fmtShares(limitLot)} shares (${usd(limitLot * limitPrice)}). Spend more, or choose "Cancelled".`;
    else if (side === 'sell' && amt > primaryHeld + 1e-9)
      problem =
        primaryHeld > 0 ? `You can sell up to ${fmtShares(primaryHeld)} at a limit here` : `You don't hold ${outcome} here`;
  } else if (side === 'buy' && amt > 0) {
    if ((feed !== 'live' || fundedLoading) && !plan?.legs.length)
      problem = feed === 'waiting' ? 'Live prices are unavailable right now. Use a limit order.' : 'Getting live prices…';
    else if (amt > buyingPower + 1e-9 && buyingPower > 0) problem = `More than your buying power (${usd(buyingPower)})`;
    else if (plan && !plan.legs.length && quote?.legs.length)
      problem = undefined; // shown as a funding notice below
    else if (plan && !plan.legs.length) problem = plan.skipped[0]?.reason ?? 'No sellers near the current price';
  } else if (side === 'sell' && amt > 0) {
    if (amt > heldTotal + 1e-9)
      problem = heldTotal > 0 ? `You hold ${fmtShares(heldTotal)} ${outcome} shares` : `You don't hold any ${outcome} shares`;
    else if (!sellLegs?.length) problem = feed === 'live' ? 'No buyers near the current price' : 'Getting live prices…';
  }

  // Only when nothing funded can take it: a funded venue whose book is still loading is "getting prices", not "add funds".
  const needsFunds =
    side === 'buy' && kind === 'market' && amt > 0 && !!plan && !plan.legs.length && !!quote?.legs.length && !fundedLoading;
  // The opened market's own venue: what it needs before it can trade.
  const polymarket = market.venue === 'polymarket';
  const hold = venueHold(primaryVs);
  const short = polymarket ? undefined : venueShortfall(primaryVs);
  const venueProblem = !status
    ? undefined
    : !primaryVs
      ? "This Kairos node doesn't trade this market yet. You can still follow it here."
      : hold
        ? hold
        : polymarket && primaryVs.next === 'setup'
          ? 'Set up prediction trading first.'
          : short && (short.gas || side === 'buy')
            ? short.gas && !short.collateral
              ? `You have ${usd(primaryBalance)} ${VENUE_INFO[market.venue].currency}. ${shortfallText(market.venue, short)}`
              : shortfallText(market.venue, short)
            : polymarket && primaryVs.next === 'fund' && side === 'buy'
              ? 'Add pUSD to your trading balance first.'
              : undefined;
  // Another venue listing the same question can take a market buy: routing sends it there.
  const elsewhere =
    side === 'buy' && kind === 'market' && rvs.some((v) => v.key !== market.marketId && !v.unavailable && (v.balance ?? 0) > 0);
  const notReady = !account?.evmAddress
    ? 'Switch to an account with an EVM address to trade.'
    : market.status !== 'open'
      ? 'This market is closed for trading.'
      : elsewhere
        ? undefined
        : venueProblem;
  const fixable =
    !!primaryVs && !hold && (primaryVs.next === 'setup' ? polymarket : primaryVs.next === 'fund' && (polymarket || !!short));

  const shown = plan?.legs.length ? plan : quote;
  // A single loaded book or a single locally funded leg is still a matched market.
  const linked = STAGING_BUILD ? matched : (sideData?.venues.length ?? 0) > 1;
  const [localOnly, setLocalOnly] = useState<string>();
  const ticketKey = JSON.stringify([accountId, market.marketId, outcome]);
  const smartBuy = STAGING_BUILD && accountId && side === 'buy' && kind === 'market' && (listings.length > 0 || checkingLinks);
  const useFunded = smartBuy && localOnly !== ticketKey;
  const legCount = shown?.legs.filter((leg) => leg.shares > 0).length ?? 0;
  const sellProceeds = sellLegs?.reduce((s, l) => s + l.proceeds, 0) ?? 0;
  const sellShares = sellLegs?.reduce((s, l) => s + l.shares, 0) ?? 0;
  const ready =
    !(STAGING_BUILD && kind === 'market' && !linked && (checkingLinks || listings.length > 0)) &&
    !notReady &&
    !problem &&
    amt > 0 &&
    (kind === 'limit' ? limitShares > 0 : side === 'buy' ? !!plan?.legs.length : !!sellLegs?.length);
  const quick = side === 'buy' ? [5, 20, 100] : [];

  return (
    <div className="trade stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="wallet-switch" role="tablist" aria-label="Side">
          {(['buy', 'sell'] as const).map((s) => (
            <button
              key={s}
              role="tab"
              aria-selected={side === s}
              className={side === s ? 'active' : ''}
              onClick={() => {
                // Buy amounts are dollars and sell amounts are shares; don't carry one over as the other.
                if (s !== side) setAmount('');
                setSide(s);
              }}
            >
              {s === 'buy' ? 'Buy' : 'Sell'}
            </button>
          ))}
        </div>
        <select
          className="select-pill"
          value={kind}
          onChange={(e) => setKind(e.target.value as OrderKind)}
          aria-label="Order type"
        >
          <option value="market">Market</option>
          <option value="limit">Limit</option>
        </select>
      </div>

      <div className="ticket-contract">
        <span className={`outcome-pill ${toneOf(market, outcome)}`}>{outcome}</span>
        <span className="num">
          {cents(
            side === 'buy' ? (sideData?.bestAsk?.allIn ?? market.tokens[sideData?.index ?? 0]?.price) : sideData?.bestBid?.price,
          )}
        </span>
      </div>

      <div>
        <div className="row small" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
          <label htmlFor="trade-amount" className="muted" style={{ fontWeight: 550 }}>
            {side === 'buy' ? 'Amount' : 'Shares'}
          </label>
          {side === 'buy' && status && (
            <span className="muted num">
              {kind === 'market' ? `Buying power ${usd(buyingPower)}` : `Available ${usd(primaryBalance)}`}
            </span>
          )}
          {side === 'sell' && heldTotal > 0 && (
            <span className="muted num">
              You hold {fmtShares(heldTotal)} {outcome}
            </span>
          )}
        </div>
        <div className="amount-input">
          {side === 'buy' && <span className="amount-prefix">$</span>}
          <input
            id="trade-amount"
            className="num"
            inputMode="decimal"
            placeholder="0"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
          />
        </div>
        {side === 'buy' ? (
          <div className="quick-amounts">
            {quick.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => setAmount(String(Math.round(((Number(amount) || 0) + q) * 100) / 100))}
              >
                +${q}
              </button>
            ))}
            <button
              type="button"
              disabled={!((kind === 'market' ? buyingPower : primaryBalance) > 0)}
              onClick={() => setAmount(String(floorTo(kind === 'market' ? buyingPower : primaryBalance, 0.01)))}
            >
              Max
            </button>
          </div>
        ) : (
          heldTotal > 0 && (
            <div className="quick-amounts">
              {[0.25, 0.5, 1].map((f) => (
                <button key={f} type="button" onClick={() => setAmount(String(floorTo(heldTotal * f, 0.01)))}>
                  {f === 1 ? 'Max' : `${f * 100}%`}
                </button>
              ))}
            </div>
          )
        )}
      </div>

      {kind === 'limit' && (
        <div className="prediction-limit">
          <Field label="Limit price (¢)" htmlFor="trade-price">
            <input
              id="trade-price"
              className="input num"
              inputMode="decimal"
              value={priceCents}
              onChange={(e) => setPriceCents(e.target.value.replace(/[^0-9.]/g, ''))}
            />
          </Field>
          <Field label="Until">
            <select
              className="select"
              value={tif}
              onChange={(e) => setTif(e.target.value as TimeInForce)}
              aria-label="Time in force"
            >
              <option value="GTC">{market.venue === 'predictfun' ? 'Cancelled, max 1 day' : 'Cancelled'}</option>
              {market.venue === 'hyperliquid' ? (
                <option value="FAK">Fill now, cancel the rest</option>
              ) : (
                <option value="FOK">Fill now or cancel</option>
              )}
            </select>
          </Field>
        </div>
      )}

      {STAGING_BUILD && kind === 'market' && (linked || checkingLinks || listings.length > 0) && (
        <div>
          <MarketVenues />
          {!linked && !useFunded && <div className="small muted">{linkStatus}</div>}
        </div>
      )}
      {smartBuy && (
        <div className="wallet-switch row" aria-label="Market buy routing">
          <button type="button" aria-pressed={!!useFunded} onClick={() => setLocalOnly(undefined)}>
            Auto-bridge
          </button>
          <button type="button" aria-pressed={!useFunded} onClick={() => setLocalOnly(ticketKey)}>
            Prefunded only
          </button>
        </div>
      )}
      {useFunded && accountId ? (
        <AutoBridge
          key={ticketKey}
          accountId={accountId}
          marketId={market.marketId}
          title={market.title}
          outcome={outcome}
          ticket={{ amount, venues: rvs, listings, status }}
          unavailable={market.status !== 'open' ? 'This market is closed.' : linked ? undefined : linkStatus}
        />
      ) : (
        <>
          {/* The estimate updates in place as the books move; nothing jumps. */}
          {amt > 0 && !problem && (
            <div className="trade-summary" data-testid="trade-summary">
              {side === 'buy' && kind === 'market' && shown && shown.legs.length > 0 && (
                <>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <span>Pays if {outcome} wins</span>
                    <span className="trade-win num">{usd(shown.shares)}</span>
                  </div>
                  <div className="small muted num">
                    {fmtShares(shown.shares)} shares · avg {cents(shown.avgPrice)} incl. fees · cost {usd(shown.spend)}
                  </div>
                  {linked && (
                    <button
                      type="button"
                      className="route-chip"
                      onClick={() => setShowRoute(!showRoute)}
                      aria-expanded={showRoute}
                      data-testid="route-chip"
                    >
                      <Icon name="route" size={14} />
                      {legCount > 1 ? `Best price across ${legCount} markets` : 'Routing & price limits'}
                      {single && plan && plan.shares - single.shares >= 0.01 && (
                        <span className="pos"> · +{fmtShares(plan.shares - single.shares)} shares</span>
                      )}
                    </button>
                  )}
                  {showRoute && (
                    <>
                      <RouteBreakdown plan={shown} />
                      <label className="route-slippage small muted">
                        Max price movement from best offer
                        <select className="select" value={buySlippage} onChange={(e) => setBuySlippage(Number(e.target.value))}>
                          {[1, 3, 5, 10].map((value) => (
                            <option key={value} value={value}>
                              {value}¢
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}
                </>
              )}
              {side === 'sell' && kind === 'market' && sellLegs && sellLegs.length > 0 && (
                <>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <span>You receive</span>
                    <span className="trade-win num">{usd(sellProceeds)}</span>
                  </div>
                  <div className="small muted num">
                    {fmtShares(sellShares)} shares · avg {cents(sellShares ? sellProceeds / sellShares : undefined)}
                  </div>
                </>
              )}
              {kind === 'limit' && limitShares > 0 && (
                <>
                  <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                    <span>{side === 'buy' ? `Pays if ${outcome} wins` : 'You receive'}</span>
                    <span className="trade-win num">{usd(side === 'buy' ? limitShares : limitShares * limitPrice)}</span>
                  </div>
                  <div className="small muted num">
                    {fmtShares(limitShares)} shares at {cents(limitPrice)}
                    {side === 'buy' ? ` · cost ${usd(limitShares * limitPrice)}` : ''}
                  </div>
                </>
              )}
            </div>
          )}
          <LiquidityNotices notices={notices} />
          {problem && amount && <div className="small neg">{problem}</div>}
          {needsFunds && (
            <div className="notice">
              Add funds to buy at {cents(quote!.avgPrice)}.{' '}
              <button
                className="link-btn"
                onClick={() => setVenueOpen(quote?.legs.find((l) => l.shares > 0)?.venue ?? market.venue)}
              >
                Add funds
              </button>
            </div>
          )}
          {notReady ? (
            <div className="notice">
              {notReady}{' '}
              {notReady === venueProblem && fixable && (
                <button className="link-btn" onClick={() => setVenueOpen(market.venue)}>
                  {primaryVs?.next === 'setup' ? 'Set up' : 'Add funds'}
                </button>
              )}
            </div>
          ) : (
            <Button
              variant="dark"
              block
              className={`trade-cta ${toneOf(market, outcome)}`}
              disabled={!ready}
              onClick={() => setReview({ linked, plan, sellLegs })}
              data-testid="review-order"
            >
              Review {side} · {outcome}
            </Button>
          )}
          {STAGING_BUILD && accountId && side === 'buy' && kind === 'market' && !smartBuy && (
            <div className="small muted">Auto-bridge unavailable. {linkStatus}</div>
          )}
        </>
      )}
      {venueOpen && account && status && (
        <VenueSheet
          venue={venueOpen}
          status={status}
          accountId={account.id}
          onChange={async () => void (await reload())}
          requireSetup={venueOpen === 'polymarket' && polymarketSetupNeeded}
          onClose={() => {
            setVenueOpen(undefined);
            setPolymarketSetupNeeded(false);
          }}
        />
      )}
      {review && account && side === 'buy' && kind === 'market' && review.plan && (
        <RouteSheet
          accountId={account.id}
          market={market}
          outcome={outcome}
          plan={review.plan}
          slippageCents={buySlippage}
          budget={amt}
          linked={review.linked}
          setupVenues={review.plan.legs
            .filter((l) => l.shares > 0 && l.venue !== 'polymarket' && venueStatus(status, l.venue)?.next === 'setup')
            .map((l) => l.venue)}
          onClose={() => setReview(undefined)}
          onDone={onFinish}
          onPolymarketSetup={openPolymarketSetup}
        />
      )}
      {review &&
        account &&
        side === 'sell' &&
        kind === 'market' &&
        review.linked &&
        review.sellLegs &&
        review.sellLegs.length > 0 && (
          <RoutedSellSheet
            accountId={account.id}
            market={market}
            outcome={outcome}
            orders={review.sellLegs.map((l) => ({
              key: l.v.key,
              venue: l.v.venue,
              outcome: l.v.outcome,
              side: 'sell' as const,
              price: l.limit,
              size: l.shares,
              timeInForce: 'FAK' as TimeInForce,
              avg: l.avg,
            }))}
            setupVenues={[
              ...new Set(
                review.sellLegs
                  .map((l) => l.v.venue)
                  .filter((v) => v !== 'polymarket' && venueStatus(status, v)?.next === 'setup'),
              ),
            ]}
            notices={notices.filter((n) => n.level === 'danger')}
            onClose={() => setReview(undefined)}
            onDone={onFinish}
            onPolymarketSetup={openPolymarketSetup}
          />
        )}
      {review &&
        account &&
        ((side === 'sell' && (kind === 'limit' || !review.linked)) || (side === 'buy' && kind === 'limit')) && (
          <OrderSheet
            accountId={account.id}
            market={market}
            orders={
              kind === 'limit'
                ? [
                    {
                      key: market.marketId,
                      venue: market.venue,
                      outcome: primary?.outcome ?? outcome,
                      side,
                      price: limitPrice,
                      size: limitShares,
                      timeInForce: tif,
                    },
                  ]
                : (review.sellLegs ?? []).map((l) => ({
                    key: l.v.key,
                    venue: l.v.venue,
                    outcome: l.v.outcome,
                    side,
                    price: l.limit,
                    size: l.shares,
                    timeInForce: 'FAK' as TimeInForce,
                    avg: l.avg,
                  }))
            }
            kind={kind}
            outcome={outcome}
            setupVenues={[
              ...new Set(
                (kind === 'limit' ? [market.venue] : (review.sellLegs ?? []).map((l) => l.v.venue)).filter(
                  (v) => v !== 'polymarket' && venueStatus(status, v)?.next === 'setup',
                ),
              ),
            ]}
            notices={notices.filter((n) => n.level === 'danger')}
            onClose={() => setReview(undefined)}
            onDone={onFinish}
            onPolymarketSetup={openPolymarketSetup}
          />
        )}
    </div>
  );
}

/** Where the order goes: each market's share, at its average. */
function RouteBreakdown({ plan }: { plan: RoutePlan }) {
  const legs = plan.legs.filter((l) => l.shares > 0);
  return (
    <div className="route-breakdown" data-testid="route-breakdown">
      {legs.map((l) => (
        <div key={l.venue} className="route-leg">
          <span className="route-bar" style={{ width: `${Math.max(6, (l.delivered / plan.shares) * 100)}%` }} />
          <span className="route-leg-text">
            <span className="num">{fmtShares(l.delivered)} sh</span>
            <span className="muted"> at {cents(l.avgPrice)}</span>
          </span>
          <span className="muted small">{venueName(l.venue)}</span>
        </div>
      ))}
      <div className="small muted">Your buy starts with the cheapest available shares, including venue fees.</div>
    </div>
  );
}

// ------------------------------------------------------------------ confirm and execute

/** Applies a finished trade to what's on screen at once; the next refresh confirms it. */
function applyTrade(accountId: string, legs: { key: string; outcome: string; shares: number; side: Side }[]) {
  for (const l of legs) {
    if (!(l.shares > 0)) continue;
    setQueryData<Record<string, number>>(keys.holdings(accountId, l.key), (h) =>
      h ? { ...h, [l.outcome]: Math.max(0, (h[l.outcome] ?? 0) + (l.side === 'buy' ? l.shares : -l.shares)) } : h,
    );
  }
  window.dispatchEvent(new Event('predict:traded'));
  // Fills settle on-chain over the next seconds: re-read then, and once more.
  for (const ms of [4_000, 15_000])
    setTimeout(() => (invalidateAfterTrade(accountId), window.dispatchEvent(new Event('predict:traded'))), ms);
}

const LEG_LABEL: Record<RouteLegResult['status'], string> = {
  filled: 'Filled',
  partial: 'Partly filled',
  working: 'Confirming',
  failed: 'Not filled',
  unknown: 'Unconfirmed',
  skipped: 'Skipped',
};

function RouteSheet({
  accountId,
  market,
  outcome,
  plan,
  slippageCents,
  budget,
  linked,
  setupVenues,
  onClose,
  onDone,
  onPolymarketSetup,
}: {
  accountId: string;
  market: MarketDetail;
  outcome: string;
  plan: RoutePlan;
  slippageCents: number;
  budget: number;
  linked: boolean;
  /** Venues whose first order this is: it also runs their one-time setup. */
  setupVenues: Venue[];
  onClose: () => void;
  onDone: () => void;
  onPolymarketSetup: () => void;
}) {
  const [frozen] = useState(plan);
  const [routed] = useState(linked);
  const legs = frozen.legs.filter((l) => l.shares > 0);
  const bounds = routeBounds(frozen);
  const [request] = useState<RoutedBuyRequest>(() => ({
    marketId: market.marketId,
    outcome,
    legs: legs.map((l) => ({ key: l.key, price: l.limitPrice, size: l.shares })),
    maxPrice: bounds.maxPrice,
    maxSpend: Math.min(bounds.maxSpend, budget),
    shares: frozen.shares,
    slippageCents,
  }));
  const [phase, setPhase] = useState<'review' | 'sending' | 'done'>('review');
  const [prepared, setPrepared] = useState<Exclude<PreparedRoute, { kind: 'failed' }> | undefined>(
    routed ? undefined : { kind: 'wallet' },
  );
  const [preparing, setPreparing] = useState(routed);
  const [revision, setRevision] = useState(0);
  const [expired, setExpired] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<RouteExecution>();
  const { legs: tracked, waiting } = useOrderFills(accountId, result?.legs);
  const [error, setError] = useState<string>();
  // One venue's buy is one order: quote it, so its Kairos fee shows before it's signed.
  const single = !routed && legs.length === 1;
  const [singleOrder] = useState<SimpleOrder[]>(() =>
    single
      ? [
          {
            key: legs[0].key,
            venue: legs[0].venue,
            outcome: legs[0].outcome,
            side: 'buy',
            price: Number(legs[0].limitPrice.toFixed(6)),
            size: legs[0].shares,
            timeInForce: 'FAK',
            maxSpend: budget,
          },
        ]
      : [],
  );
  const quoted = useOrderQuotes(accountId, singleOrder, single);
  const [note, setNote] = useState<string>();
  const [blocked, setBlocked] = useState<PredictionOrderError>();
  const [resubmit, setResubmit] = useState(false);
  const quoteError = quoted.error as Error | undefined;
  const feeBlock = blocked ?? (isFeeBlock(quoteError) ? quoteError : undefined);
  const outcomeOf = (key: string) => legs.find((l) => l.key === key)?.outcome ?? outcome;
  const route = prepared?.kind === 'kairos' ? prepared.route : undefined;
  const reviewLegs =
    route?.legs.map((l) => ({
      key: legs.find((v) => v.venue === l.venue)?.key ?? l.market,
      venue: l.venue,
      shares: Number(l.size),
      delivered: Number(l.delivered ?? l.size),
      fee: Number(l.estFee ?? 0),
      limitPrice: Number(l.price),
      cost: Number(l.estCost ?? Number(l.price) * Number(l.size)),
    })) ?? legs;
  const plannedShares = route ? reviewLegs.reduce((sum, l) => sum + l.delivered, 0) : frozen.shares;
  const estimatedSpend = route ? reviewLegs.reduce((sum, l) => sum + l.cost, 0) : frozen.spend;
  const sorCost = route?.feeBillingMode === 'sor_active' ? Number(route.sorFeeEstimate?.estimatedTotalFeeUsd ?? 0) : 0;
  const effectiveAverage = route ? Number(route.blendedEffective ?? estimatedSpend / plannedShares) : frozen.avgPrice;

  useEffect(() => {
    if (!routed) return;
    let active = true;
    void api.predictionPrepareRoutedBuy(accountId, request).then(
      (next) => {
        if (active) {
          if (next.kind === 'failed') {
            setResult(next.execution);
            setPhase('done');
          } else {
            setPrepared(next);
          }
          setPreparing(false);
        }
      },
      (err: Error) => {
        if (active) {
          if (isFeeBlock(err)) setBlocked(err);
          else setError(err.message);
          setPreparing(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [accountId, request, revision, routed]);

  useEffect(() => {
    if (prepared?.kind !== 'kairos') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, prepared.expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [prepared]);

  const refresh = () => {
    setPrepared(undefined);
    setError(undefined);
    setExpired(false);
    setPreparing(true);
    setRevision((value) => value + 1);
  };

  // The ticket resets only once the results are dismissed, so they stay on screen until then.
  const finish = () => {
    onDone();
    onClose();
  };

  const submit = async () => {
    if (!prepared || expired || uncertain || phase !== 'review') return;
    setPhase('sending');
    setError(undefined);
    setNote(undefined);
    try {
      let r: RouteExecution;
      if (single) {
        const quote = quoted.quotes[0];
        if (!quote) throw new Error('Review the order again.');
        const confirmed = await api.predictionConfirmOrder(accountId, quote.id, quote.estimatedFee);
        if (confirmed.kind === 'review') {
          // Nothing was signed: show the order's fee and ask again.
          quoted.replace(0, confirmed.quote);
          setNote(REVIEW_NOTE[confirmed.reason]);
          setPhase('review');
          return;
        }
        const leg = legFromOrder(legs[0].venue, legs[0].key, legs[0].shares, confirmed.result);
        if (confirmed.result.filledSize == null && leg.status === 'filled') {
          leg.status = 'unknown';
          leg.filled = undefined;
        }
        r = { mode: 'wallet', legs: [leg], filled: leg.filled ?? 0, uncertain: leg.status === 'unknown' };
      } else {
        r =
          prepared.kind === 'kairos'
            ? await api.predictionExecuteRoutedBuy(accountId, prepared.id)
            : await api.predictionRoutedBuy(accountId, request, true);
      }
      setResult(r);
      setPhase('done');
      applyTrade(
        accountId,
        r.legs.map((l) => ({ key: l.key, outcome: outcomeOf(l.key), shares: l.filled ?? 0, side: 'buy' })),
      );
    } catch (e) {
      const msg = (e as Error).message;
      if (isFeeBlock(e)) {
        setBlocked(e);
        setPhase('review');
        return;
      }
      setError(msg);
      setUncertain(
        (e instanceof PredictionOrderError && e.code === 'ORDER_OUTCOME_UNKNOWN') ||
          /outcome unknown|not confirmed|check your orders/i.test(msg),
      );
      if (prepared.kind === 'kairos') setExpired(true);
      setPhase('review');
    }
  };

  // The wallet-routed buy was already confirmed: once the fees are paid, send it again, once.
  useEffect(() => {
    if (!resubmit) return;
    setResubmit(false);
    void submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resubmit]);

  const settled = () => {
    setBlocked(undefined);
    if (single) quoted.requote();
    else if (routed) refresh();
    else setResubmit(true);
  };

  if (phase !== 'review' && (result || phase === 'sending')) {
    const filled = Math.max(result?.filled ?? 0, tracked?.reduce((sum, l) => sum + (l.filled ?? 0), 0) ?? 0);
    const working = tracked?.some((l) => l.status === 'working');
    return (
      <Sheet
        title={phase === 'sending' ? 'Submitting order' : 'Order results'}
        onClose={phase === 'sending' ? () => undefined : finish}
      >
        <div className="stack execution" style={{ gap: 14 }} data-testid="order-result">
          <div role="status" className={`exec-hero ${phase}`}>
            <span className="exec-mark" aria-hidden>
              {phase === 'sending' || waiting ? (
                <OrderPulse />
              ) : (
                <Icon name={result?.uncertain || !filled ? 'alert' : 'check'} size={24} />
              )}
            </span>
            <div>
              <div className="exec-title">
                {phase === 'sending'
                  ? `Buying ${outcome}…`
                  : filled > 0
                    ? `Bought ${fmtShares(filled)} ${outcome}`
                    : result?.uncertain
                      ? 'Order outcome unconfirmed'
                      : waiting
                        ? 'Waiting for fill…'
                        : working
                          ? 'Order sent'
                          : 'Nothing filled'}
              </div>
              <div className="small muted">
                {phase === 'sending'
                  ? reviewLegs.length > 1
                    ? `Submitting ${reviewLegs.length} venue orders, cheapest first`
                    : 'Signing and sending'
                  : result?.uncertain
                    ? 'An order may still be live. Check your orders before buying again.'
                    : working
                      ? waiting
                        ? 'Checking venue fills…'
                        : 'Check Orders for the latest fill status.'
                      : filled
                        ? 'Shares show up in your position as they settle.'
                        : 'Check the venue results below.'}
              </div>
            </div>
          </div>
          <div className="exec-legs">
            {(tracked ?? reviewLegs.map((l) => ({ venue: l.venue, key: l.key, size: l.shares, status: 'sending' as const }))).map(
              (l, i) => (
                <div key={`${l.key}-${i}`} className={`exec-leg ${l.status}`}>
                  <span className="exec-leg-dot" aria-hidden>
                    {l.status === 'sending' ? <Spinner size={12} /> : null}
                  </span>
                  <span className="num" style={{ flex: 1 }}>
                    {'filled' in l && l.filled !== undefined
                      ? `${fmtShares(l.filled)} of ${fmtShares(l.size)}`
                      : fmtShares(l.size)}{' '}
                    shares
                    <span className="muted small"> · {venueName(l.venue)}</span>
                    {'error' in l && l.error && <span className="route-leg-error small muted">{l.error}</span>}
                    {'errorCode' in l && l.errorCode === 'FEE_SETTLEMENT_REQUIRED' && (
                      <button className="link-btn small" onClick={() => navigate('/predict/fees')}>
                        {STAGING_BUILD ? 'View automatic fee settlement' : 'Settle fees to buy here'}
                      </button>
                    )}
                  </span>
                  <span className="small">{l.status === 'sending' ? '' : LEG_LABEL[l.status]}</span>
                </div>
              ),
            )}
          </div>
          {result?.legs.some(needsPolymarketReconnect) && (
            <ReconnectPolymarket
              accountId={accountId}
              onClose={finish}
              onSetup={onPolymarketSetup}
              requireOrderCheck={result.uncertain || !!working}
            />
          )}
          {phase === 'done' && (
            <div className="row" style={{ gap: 8 }}>
              <Button variant="secondary" style={{ flex: 1 }} onClick={() => navigate('/predict', { tab: 'orders' })}>
                View orders
              </Button>
              <Button style={{ flex: 1 }} onClick={finish}>
                Done
              </Button>
            </div>
          )}
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title={`Buy ${outcome}`} onClose={onClose}>
      <div className="stack" style={{ gap: 14 }}>
        {preparing && (
          <div className="row small muted" role="status" style={{ gap: 8 }}>
            <Spinner size={14} /> Checking live venue prices…
          </div>
        )}
        <div className="review-hero">
          <div className="small muted">Pays if {outcome} wins</div>
          <div className="review-amount num">{usd(plannedShares)}</div>
          <div className="small muted num">
            {fmtShares(plannedShares)} shares · est. {usd(estimatedSpend)} · avg {cents(effectiveAverage)} incl. venue fees
          </div>
        </div>
        <div className="panel">
          <div className="kv">
            <span>Market</span>
            <span>
              {market.title}
              <br />
              <MarketVenues />
            </span>
          </div>
          {reviewLegs.map((l) => (
            <div className="kv" key={l.key}>
              <span>{venueName(l.venue)}</span>
              <span className="num">
                {fmtShares(l.shares)} shares up to {cents(l.limitPrice)}
              </span>
            </div>
          ))}
          <div className="kv">
            <span>Venue fees (est.)</span>
            <span className="num">{usd(reviewLegs.reduce((s, l) => s + l.fee, 0))}</span>
          </div>
          {single ? (
            quoted.quoting ? (
              <div className="kv">
                <span>Kairos fees</span>
                <span className="row small muted" style={{ gap: 6 }}>
                  <Spinner size={12} /> Getting a quote…
                </span>
              </div>
            ) : (
              quoted.quotes[0] && (
                <EstimatedFeeRows
                  fee={quoted.quotes[0].estimatedFee}
                  setupFirst={quoted.quotes[0].setupFirst}
                  venue={legs[0].venue}
                />
              )
            )
          ) : route?.sorFeeEstimate ? (
            <SorFeeEstimateRows estimate={route.sorFeeEstimate} />
          ) : (
            <div className="kv">
              <span>Kairos fees</span>
              <span>Added per fill, paid right after</span>
            </div>
          )}
          <div className="kv">
            <span>Price cap incl. venue fees</span>
            <span className="num">{cents(bounds.maxPrice)} / share</span>
          </div>
          <div className="kv">
            <span>{route?.feeBillingMode === 'sor_active' ? 'Order cap before SOR fees' : 'Maximum spend'}</span>
            <span className="num">{usd(request.maxSpend ?? budget)}</span>
          </div>
          {route?.feeBillingMode === 'sor_active' && (
            <div className="kv">
              <strong>Est. total with SOR fees</strong>
              <strong>{usd(estimatedSpend + sorCost)}</strong>
            </div>
          )}
          <div className="small muted">
            {route?.feeBillingMode === 'sor_active' &&
              (STAGING_BUILD
                ? 'Automatic SOR payments are separate from the order cap.'
                : 'SOR fees are separate from your order cap. Review and pay them in Trading fees.')}
          </div>
        </div>
        {route && Number(route.unfilled) > 0 && (
          <div className="notice">
            This route leaves {fmtShares(Number(route.unfilled))} shares unfilled
            {route.stop === 'effective_cap' ? ' at your price cap' : ''}.
          </div>
        )}
        {route?.notes?.length ? (
          <details className="small muted">
            <summary>Venue availability</summary>
            <ul className="route-notes">
              {route.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </details>
        ) : null}
        {prepared?.kind === 'wallet' && prepared.note && (
          <div className="small muted">{prepared.note} Your wallet will submit the venue orders shown above.</div>
        )}
        {prepared?.kind === 'wallet' && setupVenues.map((v) => <FirstOrderNotice key={v} venue={v} />)}
        <div className="small muted">Each venue fills what it can at your limit and cancels any remainder.</div>
        {note && (
          <div className="notice info" role="status" data-testid="fee-requoted">
            {note}
          </div>
        )}
        {feeBlock && <FeeBlockedNotice accountId={accountId} error={feeBlock} onSettled={settled} />}
        <ErrorNote error={error ?? (feeBlock ? undefined : quoteError?.message)} />
        {feeBlock ? null : uncertain ? (
          <Button variant="secondary" onClick={() => navigate('/predict', { tab: 'orders' })}>
            View orders
          </Button>
        ) : expired || (!preparing && !prepared) ? (
          <Button variant="secondary" onClick={refresh}>
            Refresh route
          </Button>
        ) : (
          <SlideOrder action="buy" onSubmit={submit} disabled={preparing || (single && (quoted.quoting || !quoted.quotes[0]))} />
        )}
      </div>
    </Sheet>
  );
}

/** Market sell across linked venues: prepares a Kairos routed sell (with Enterprise SOR estimate) and falls back to per-venue sells if routing is unavailable. */
function RoutedSellSheet({
  accountId,
  market,
  outcome,
  orders,
  setupVenues,
  notices,
  onClose,
  onDone,
  onPolymarketSetup,
}: {
  accountId: string;
  market: MarketDetail;
  outcome: string;
  orders: SimpleOrder[];
  setupVenues: Venue[];
  notices: LiquidityNotice[];
  onClose: () => void;
  onDone: () => void;
  onPolymarketSetup: () => void;
}) {
  const [frozen] = useState(orders);
  const totalShares = frozen.reduce((sum, o) => sum + o.size, 0);
  const [request] = useState<RoutedSellRequest>(() => ({
    marketId: market.marketId,
    outcome,
    legs: frozen.map((o) => ({ key: o.key, price: o.price, size: o.size })),
    shares: totalShares,
    slippageCents: 5,
  }));
  const [phase, setPhase] = useState<'review' | 'sending' | 'done'>('review');
  const [prepared, setPrepared] = useState<Exclude<PreparedRoute, { kind: 'failed' }> | undefined>();
  const [preparing, setPreparing] = useState(true);
  const [revision, setRevision] = useState(0);
  const [expired, setExpired] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<RouteExecution>();
  const { legs: tracked, waiting } = useOrderFills(accountId, result?.legs);
  const [blocked, setBlocked] = useState<PredictionOrderError>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    void api.predictionPrepareRoutedSell(accountId, request).then(
      (next) => {
        if (!active) return;
        if (next.kind === 'failed') {
          setResult(next.execution);
          setPhase('done');
        } else {
          setPrepared(next);
        }
        setPreparing(false);
      },
      (err: Error) => {
        if (!active) return;
        if (isFeeBlock(err)) setBlocked(err);
        else setError(err.message);
        setPreparing(false);
      },
    );
    return () => {
      active = false;
    };
  }, [accountId, request, revision]);

  useEffect(() => {
    if (prepared?.kind !== 'kairos') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, prepared.expiresAtMs - Date.now()));
    return () => clearTimeout(timer);
  }, [prepared]);

  if (prepared?.kind === 'wallet') {
    return (
      <OrderSheet
        accountId={accountId}
        market={market}
        orders={frozen}
        kind="market"
        outcome={outcome}
        setupVenues={setupVenues}
        notices={notices}
        onClose={onClose}
        onDone={onDone}
        onPolymarketSetup={onPolymarketSetup}
      />
    );
  }

  const route = prepared?.kind === 'kairos' ? prepared.route : undefined;
  const reviewLegs =
    route?.legs.map((l) => ({
      key: frozen.find((o) => o.venue === l.venue)?.key ?? l.market,
      venue: l.venue,
      outcome: frozen.find((o) => o.venue === l.venue)?.outcome ?? outcome,
      shares: Number(l.size),
      limitPrice: Number(l.price),
      netProceeds: Number(l.estNetProceeds ?? Number(l.price) * Number(l.size)),
      fee: Number(l.estFee ?? 0),
    })) ??
    frozen.map((o) => ({
      key: o.key,
      venue: o.venue,
      outcome: o.outcome,
      shares: o.size,
      limitPrice: o.price,
      netProceeds: o.size * (o.avg ?? o.price),
      fee: 0,
    }));
  const plannedShares = route ? Number(route.planned ?? totalShares) : totalShares;
  const estProceeds = reviewLegs.reduce((sum, l) => sum + l.netProceeds, 0);
  const sorFee = route?.feeBillingMode === 'sor_active' ? Number(route.sorFeeEstimate?.estimatedTotalFeeUsd ?? 0) : 0;
  const avgNet = route?.blendedEffective ? Number(route.blendedEffective) : plannedShares > 0 ? estProceeds / plannedShares : 0;

  const finish = () => {
    onDone();
    onClose();
  };

  const refresh = () => {
    setBlocked(undefined);
    setPrepared(undefined);
    setError(undefined);
    setExpired(false);
    setPreparing(true);
    setRevision((v) => v + 1);
  };

  const submit = async () => {
    if (prepared?.kind !== 'kairos' || expired || uncertain || phase !== 'review') return;
    setPhase('sending');
    setError(undefined);
    try {
      const r = await api.predictionExecuteRoutedSell(accountId, prepared.id);
      setResult(r);
      setPhase('done');
      applyTrade(
        accountId,
        r.legs.map((l) => ({
          key: l.key,
          outcome: reviewLegs.find((x) => x.key === l.key)?.outcome ?? outcome,
          shares: l.filled ?? 0,
          side: 'sell',
        })),
      );
    } catch (e) {
      const msg = (e as Error).message;
      if (isFeeBlock(e)) setBlocked(e);
      else setError(msg);
      setUncertain(
        (e instanceof PredictionOrderError && e.code === 'ORDER_OUTCOME_UNKNOWN') ||
          /outcome unknown|not confirmed|check your orders/i.test(msg),
      );
      setExpired(true);
      setPhase('review');
    }
  };

  if (phase !== 'review' && (result || phase === 'sending')) {
    const filled = Math.max(result?.filled ?? 0, tracked?.reduce((sum, l) => sum + (l.filled ?? 0), 0) ?? 0);
    const working = tracked?.some((l) => l.status === 'working');
    return (
      <Sheet
        title={phase === 'sending' ? 'Submitting sell' : 'Sell results'}
        onClose={phase === 'sending' ? () => undefined : finish}
      >
        <div className="stack execution" style={{ gap: 14 }} data-testid="order-result">
          <div role="status" className={`exec-hero ${phase}`}>
            <span className="exec-mark" aria-hidden>
              {phase === 'sending' || waiting ? (
                <OrderPulse />
              ) : (
                <Icon name={result?.uncertain || !filled ? 'alert' : 'check'} size={24} />
              )}
            </span>
            <div>
              <div className="exec-title">
                {phase === 'sending'
                  ? `Selling ${outcome}…`
                  : filled > 0
                    ? `Sold ${fmtShares(filled)} ${outcome}`
                    : result?.uncertain
                      ? 'Order outcome unconfirmed'
                      : waiting
                        ? 'Waiting for fill…'
                        : working
                          ? 'Sell sent'
                          : 'Nothing filled'}
              </div>
              <div className="small muted">
                {phase === 'sending'
                  ? reviewLegs.length > 1
                    ? `Submitting ${reviewLegs.length} venue sell orders, best bids first`
                    : 'Signing and sending'
                  : working
                    ? 'Check Orders for the latest fill status.'
                    : 'Check the venue results below.'}
              </div>
            </div>
          </div>
          <div className="exec-legs">
            {(tracked ?? reviewLegs.map((l) => ({ venue: l.venue, key: l.key, size: l.shares, status: 'sending' as const }))).map(
              (l, i) => (
                <div key={`${l.key}-${i}`} className={`exec-leg ${l.status}`}>
                  <span className="exec-leg-dot" aria-hidden>
                    {l.status === 'sending' ? <Spinner size={12} /> : null}
                  </span>
                  <span className="num" style={{ flex: 1 }}>
                    {'filled' in l && l.filled !== undefined
                      ? `${fmtShares(l.filled)} of ${fmtShares(l.size)}`
                      : fmtShares(l.size)}{' '}
                    shares
                    <span className="muted small"> · {venueName(l.venue)}</span>
                    {'error' in l && l.error && <span className="route-leg-error small muted">{l.error}</span>}
                  </span>
                  <span className="small">{l.status === 'sending' ? '' : LEG_LABEL[l.status]}</span>
                </div>
              ),
            )}
          </div>
          {phase === 'done' && (
            <div className="row" style={{ gap: 8 }}>
              <Button variant="secondary" style={{ flex: 1 }} onClick={() => navigate('/predict', { tab: 'orders' })}>
                View orders
              </Button>
              <Button style={{ flex: 1 }} onClick={finish}>
                Done
              </Button>
            </div>
          )}
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title={`Sell ${outcome}`} onClose={onClose}>
      <div className="stack" style={{ gap: 14 }}>
        {preparing && (
          <div className="row small muted" role="status" style={{ gap: 8 }}>
            <Spinner size={14} /> Checking live venue bids…
          </div>
        )}
        <div className="review-hero">
          <div className="small muted">Est. proceeds after fees</div>
          <div className="review-amount num">{usd(estProceeds - sorFee)}</div>
          <div className="small muted num">
            {fmtShares(plannedShares)} shares · avg {cents(avgNet)} before SOR fees
            {route?.isFullClose ? ' · full close' : ''}
          </div>
        </div>
        <div className="panel">
          <div className="kv">
            <span>Market</span>
            <span>
              {market.title}
              <br />
              <MarketVenues />
            </span>
          </div>
          {reviewLegs.map((l) => (
            <div className="kv" key={l.key}>
              <span>{venueName(l.venue)}</span>
              <span className="num">
                {fmtShares(l.shares)} shares down to {cents(l.limitPrice)}
              </span>
            </div>
          ))}
          {route?.sorFeeEstimate ? (
            <SorFeeEstimateRows estimate={route.sorFeeEstimate} />
          ) : (
            <div className="kv">
              <span>Kairos fees</span>
              <span>Added per fill, paid right after</span>
            </div>
          )}
        </div>
        <ErrorNote error={error} />
        {blocked ? (
          <FeeBlockedNotice accountId={accountId} error={blocked} onSettled={refresh} />
        ) : uncertain ? (
          <Button variant="secondary" onClick={() => navigate('/predict', { tab: 'orders' })}>
            View orders
          </Button>
        ) : expired || (!preparing && !prepared) ? (
          <Button variant="secondary" onClick={refresh}>
            Refresh sell route
          </Button>
        ) : (
          <SlideOrder action="sell" onSubmit={submit} disabled={preparing || !prepared} />
        )}
      </div>
    </Sheet>
  );
}

function ReconnectPolymarket({
  accountId,
  onClose,
  onSetup,
  requireOrderCheck = false,
}: {
  accountId: string;
  onClose: () => void;
  onSetup: () => void;
  requireOrderCheck?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [reconnected, setReconnected] = useState(false);
  const [error, setError] = useState<string>();
  const [setupRequired, setSetupRequired] = useState(false);

  if (reconnected || setupRequired) {
    let message = error;
    if (reconnected && requireOrderCheck) message = 'Polymarket reconnected. Check your orders before trading again.';
    else if (reconnected) message = 'Polymarket reconnected. Review a new order to try again.';
    return (
      <>
        <div className="notice" role="status">
          {message}
        </div>
        {setupRequired && <Button onClick={onSetup}>Set up Polymarket</Button>}
        {reconnected && <Button onClick={onClose}>Back to market</Button>}
      </>
    );
  }
  return (
    <>
      <ErrorNote error={error} />
      <Button
        loading={busy}
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            await api.predictionReconnectPolymarket(accountId);
            setReconnected(true);
          } catch (err) {
            setSetupRequired(err instanceof PredictionOrderError && err.code === 'POLYMARKET_SETUP_REQUIRED');
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        Reconnect Polymarket
      </Button>
    </>
  );
}

interface SimpleOrder {
  key: string;
  venue: Venue;
  outcome: string;
  side: Side;
  price: number;
  size: number;
  timeInForce: TimeInForce;
  avg?: number;
  /** Buys: the most the order may spend, venue fee included. */
  maxSpend?: number;
}

const isFeeBlock = (e: unknown): e is PredictionOrderError =>
  e instanceof PredictionOrderError && e.code === 'FEE_SETTLEMENT_REQUIRED';

const REVIEW_NOTE: Record<Extract<OrderConfirmation, { kind: 'review' }>['reason'], string> = {
  'fee-changed': 'Check the fee for this order, then confirm again to place it.',
  stale:
    'The fee terms changed before the order was placed, so nothing was placed. This is a new quote: check the fee, then confirm again.',
  expired: 'Your quote expired, so this is a new one. Check the fee, then confirm again.',
};

/** Several quotes' fees as one: what all of them add to the fee balance. */
function sumFees(quotes: (OrderQuote | undefined)[]): EstimatedFee | undefined {
  return addFees(quotes.map((q) => q?.estimatedFee).filter((f): f is EstimatedFee => !!f));
}

/**
 * Kairos's fee quote for each order. Quoting starts the orders without signing anything, so a buy
 * over the fee threshold is refused here, before the user confirms.
 */
function useOrderQuotes(accountId: string, orders: SimpleOrder[], enabled = true) {
  const [quotes, setQuotes] = useState<(OrderQuote | undefined)[]>([]);
  const [quoting, setQuoting] = useState(enabled);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const live = useRef<OrderQuote[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setQuoting(true);
    setError(undefined);
    setQuotes([]);
    void (async () => {
      const next: OrderQuote[] = [];
      try {
        for (const o of orders) {
          next.push(
            await api.predictionQuoteOrder(accountId, {
              marketId: o.key,
              outcome: o.outcome,
              side: o.side,
              price: String(o.price),
              size: String(o.size),
              timeInForce: o.timeInForce,
              maxSpend: o.maxSpend,
            }),
          );
        }
        if (!active) throw new Error('closed');
        live.current = next;
        setQuotes(next);
      } catch (e) {
        for (const q of next) void api.predictionDiscardOrder(accountId, q.id);
        if (active) setError(e);
      } finally {
        if (active) setQuoting(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [accountId, orders, revision, enabled]);
  // Orders reviewed but never confirmed: let the background forget them.
  useEffect(() => () => live.current.forEach((q) => void api.predictionDiscardOrder(accountId, q.id)), [accountId]);
  return {
    quotes,
    quoting,
    error,
    replace: (i: number, quote: OrderQuote) => {
      live.current = live.current.map((q, j) => (j === i ? quote : q));
      setQuotes((qs) => qs.map((q, j) => (j === i ? quote : q)));
    },
    requote: () => setRevision((r) => r + 1),
  };
}

/** Limit orders, and market sells (one per venue the shares are on). */
function OrderSheet({
  accountId,
  market,
  orders,
  kind,
  outcome,
  setupVenues,
  notices,
  onClose,
  onDone,
  onPolymarketSetup,
}: {
  accountId: string;
  market: MarketDetail;
  orders: SimpleOrder[];
  kind: OrderKind;
  outcome: string;
  setupVenues: Venue[];
  notices: LiquidityNotice[];
  onClose: () => void;
  onDone: () => void;
  onPolymarketSetup: () => void;
}) {
  const [frozen] = useState(orders);
  const quoted = useOrderQuotes(accountId, frozen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [blocked, setBlocked] = useState<PredictionOrderError>();
  type OrderSummary = { venue: Venue; status: string; filled?: number; size: number; orderId?: string };
  const [submitted, setDone] = useState<OrderSummary[]>();
  const { legs: done, waiting } = useOrderFills(accountId, submitted);
  const [placed, setPlaced] = useState<OrderSummary[]>([]);
  const [priorOrders, setPriorOrders] = useState<OrderSummary[]>([]);
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [reconnectRequired, setReconnectRequired] = useState(false);
  const [reviewAgain, setReviewAgain] = useState(false);
  const side = frozen[0]?.side ?? 'sell';
  const verb = side === 'buy' ? 'Buy' : 'Sell';
  const size = frozen.reduce((s, o) => s + o.size, 0);
  const value = frozen.reduce((s, o) => s + o.size * (o.avg ?? o.price), 0);
  const quoteError = quoted.error as Error | undefined;
  const feeBlock = blocked ?? (isFeeBlock(quoteError) ? quoteError : undefined);
  const ready = !quoted.quoting && !quoteError && frozen.every((_, i) => i < placed.length || quoted.quotes[i]);

  if (busy)
    return (
      <Sheet title="Submitting order" onClose={() => undefined}>
        <div className="order-wait" role="status">
          <OrderPulse />
          <strong>Submitting {side} order…</strong>
          <span className="small muted">Waiting for the venue to respond</span>
        </div>
      </Sheet>
    );
  if (done) {
    const filled = done.reduce((s, d) => s + (d.filled ?? 0), 0);
    return (
      <Sheet title="Predictions" onClose={onDone}>
        <div className="stack execution" style={{ gap: 14 }} data-testid="order-result">
          <div className="exec-hero done">
            <span className="exec-mark" aria-hidden>
              {waiting ? <OrderPulse /> : <Icon name={kind === 'limit' || filled > 0 ? 'check' : 'alert'} size={24} />}
            </span>
            <div>
              <div className="exec-title">
                {kind === 'limit'
                  ? 'Order placed'
                  : filled > 0
                    ? `${side === 'buy' ? 'Bought' : 'Sold'} ${fmtShares(filled)} ${outcome}`
                    : waiting
                      ? 'Waiting for fill…'
                      : 'No fill confirmed'}
              </div>
              <div className="small muted">Status: {done.map((d) => d.status).join(', ')}</div>
            </div>
          </div>
          <Button onClick={onDone}>Done</Button>
          <Button variant="secondary" onClick={() => navigate('/predict', { tab: 'orders' })}>
            View orders
          </Button>
        </div>
      </Sheet>
    );
  }

  const confirm = async () => {
    if (!ready || busy || outcomeUnknown || reviewAgain || feeBlock || reconnectRequired) return;
    setBusy(true);
    setError(undefined);
    setNote(undefined);
    const results = [...placed];
    const applied: { key: string; outcome: string; shares: number; side: Side }[] = [];
    try {
      for (let i = results.length; i < frozen.length; i++) {
        const o = frozen[i];
        const quote = quoted.quotes[i];
        if (!quote) throw new Error('Review the order again.');
        const r = await api.predictionConfirmOrder(accountId, quote.id, quote.estimatedFee);
        if (r.kind === 'review') {
          // Nothing was signed for this order: show its fee and ask again, from this order on.
          quoted.replace(i, r.quote);
          setNote(REVIEW_NOTE[r.reason]);
          applyTrade(accountId, applied);
          return;
        }
        const filled = r.result.filledSize ? Number(r.result.filledSize) : undefined;
        results.push({
          venue: o.venue,
          status: kind === 'market' && r.result.final === false ? 'working' : r.result.status,
          filled,
          size: o.size,
          orderId: kind === 'market' ? r.result.orderId : undefined,
        });
        if (filled) applied.push({ key: o.key, outcome: o.outcome, shares: filled, side: o.side });
      }
      setDone(results);
      applyTrade(accountId, applied);
    } catch (e) {
      const msg = (e as Error).message;
      if (isFeeBlock(e) && !results.length) {
        setBlocked(e);
        return;
      }
      if (e instanceof PredictionOrderError && e.code === 'POLYMARKET_SIGNER_MISMATCH') setReconnectRequired(true);
      const unknown = e instanceof PredictionOrderError && e.code === 'ORDER_OUTCOME_UNKNOWN';
      setOutcomeUnknown(unknown);
      if (results.length) {
        setPriorOrders(results);
        setReviewAgain(true);
      }
      applyTrade(accountId, applied);
      if (unknown) setError(`${msg} Check your orders before trading again.`);
      else setError(msg);
    } finally {
      setPlaced(results);
      setBusy(false);
    }
  };

  return (
    <Sheet title={`${verb} ${outcome}`} onClose={onClose}>
      <div className="stack" style={{ gap: 14 }}>
        <div className="review-hero">
          <div className="small muted">{side === 'buy' ? `Pays if ${outcome} wins` : 'You receive (est.)'}</div>
          <div className="review-amount num">{usd(side === 'buy' ? size : value)}</div>
          <div className="small muted num">
            {fmtShares(size)} shares{' '}
            {kind === 'limit' ? `at ${cents(frozen[0]?.price)}` : `· avg ${cents(size ? value / size : undefined)}`}
          </div>
        </div>
        <div className="panel">
          <div className="kv">
            <span>Market</span>
            <span>
              {market.title}
              <br />
              <MarketVenues countOnly />
            </span>
          </div>
          {frozen.map((o) => (
            <div className="kv" key={o.key}>
              <span>
                {frozen.length > 1
                  ? `Order on ${venueName(o.venue)}`
                  : kind === 'limit'
                    ? 'Limit price'
                    : side === 'buy'
                      ? 'Worst price accepted'
                      : 'Lowest price accepted'}
              </span>
              <span className="num">{frozen.length > 1 ? `${fmtShares(o.size)} @ ${cents(o.price)}` : cents(o.price)}</span>
            </div>
          ))}
          <div className="kv">
            <span>{side === 'buy' ? 'Est. cost' : 'Est. proceeds'}</span>
            <span className="num">
              {usd(side === 'buy' ? frozen.reduce((s, o) => s + o.size * o.price, 0) : value)}{' '}
              {[...new Set(frozen.map((o) => VENUE_INFO[o.venue].currency))].join('/')}
            </span>
          </div>
          <div className="kv">
            <span>Type</span>
            <span>
              {kind === 'market'
                ? 'Market, fills now; any unfilled part is cancelled'
                : frozen[0].timeInForce === 'GTC'
                  ? market.venue === 'predictfun'
                    ? 'Limit, open until filled or cancelled (up to about a day)'
                    : 'Limit, open until filled or cancelled'
                  : frozen[0].timeInForce === 'FAK'
                    ? 'Limit, fills what it can now; the rest is cancelled'
                    : 'Limit, fill now or cancel'}
            </span>
          </div>
          {quoted.quoting ? (
            <div className="kv">
              <span>Kairos fees</span>
              <span className="row small muted" style={{ gap: 6 }}>
                <Spinner size={12} /> Getting a quote…
              </span>
            </div>
          ) : (
            ready && (
              <EstimatedFeeRows
                fee={sumFees(quoted.quotes.slice(placed.length))}
                setupFirst={quoted.quotes.slice(placed.length).some((q) => q?.setupFirst)}
                venue={frozen[placed.length]?.venue}
              />
            )
          )}
        </div>
        {note && (
          <div className="notice info" role="status" data-testid="fee-requoted">
            {note}
          </div>
        )}
        <LiquidityNotices notices={notices} />
        {setupVenues.map((v) => (
          <FirstOrderNotice key={v} venue={v} />
        ))}
        <div className="small muted">
          Signed by this wallet. Placing and cancelling orders costs no gas; venue fees may apply.
        </div>
        {feeBlock && (
          <FeeBlockedNotice
            accountId={accountId}
            error={feeBlock}
            onSettled={() => {
              // Paid and confirmed: ask Kairos for this buy again, once.
              setBlocked(undefined);
              quoted.requote();
            }}
          />
        )}
        <ErrorNote error={error ?? (feeBlock ? undefined : quoteError?.message)} />
        {priorOrders.map((order, index) => (
          <div className="small muted" key={index}>
            {venueName(order.venue)} · {order.status}
            {order.filled !== undefined && ` · ${fmtShares(order.filled)} filled`}
          </div>
        ))}
        {outcomeUnknown && <Button onClick={() => navigate('/predict', { tab: 'orders' })}>View orders</Button>}
        {reconnectRequired && (
          <ReconnectPolymarket
            accountId={accountId}
            onClose={onClose}
            onSetup={onPolymarketSetup}
            requireOrderCheck={reviewAgain}
          />
        )}
        {reviewAgain && !reconnectRequired && !outcomeUnknown && <Button onClick={onClose}>Review a new order</Button>}
        {!reconnectRequired &&
          !reviewAgain &&
          !outcomeUnknown &&
          !feeBlock &&
          (quoteError ? (
            <Button variant="secondary" onClick={quoted.requote}>
              Try again
            </Button>
          ) : (
            <SlideOrder action={side} onSubmit={confirm} disabled={!ready} />
          ))}
      </div>
    </Sheet>
  );
}

function LiquidityNotices({ notices }: { notices: LiquidityNotice[] }) {
  if (!notices.length) return null;
  return (
    <div className="stack" style={{ gap: 6 }} data-testid="liquidity-notices">
      {notices.map((n) => (
        <div
          key={n.text}
          className={`notice row ${n.level === 'danger' ? 'error' : ''}`}
          style={{ alignItems: 'flex-start', gap: 8 }}
        >
          <span style={{ flexShrink: 0, marginTop: 1 }}>
            <Icon name="alert" size={15} />
          </span>
          <span>{n.text}</span>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ rules and resolution

const EVENT_LABEL: Record<string, string> = {
  initialized: 'Market created',
  price_requested: 'Result requested',
  proposed: 'Result proposed',
  proposal: 'Result proposed',
  disputed: 'Disputed',
  dispute: 'Disputed',
  reset: 'Reset for a new proposal',
  settled: 'Settled',
  resolved: 'Resolved',
};

function ResolvedBanner({ market }: { market: MarketDetail }) {
  const { data } = useResolution(market.status !== 'open' ? market.marketId : undefined);
  if (!data) return null;
  const d = describeResolution(market, data.resolution);
  if (d.stage === 'open') return null;
  return (
    <div className={`resolve-banner ${d.stage}`} data-testid="resolution-banner">
      <Icon name={d.stage === 'resolved' ? 'check' : 'clock'} size={16} />
      <div>
        <div style={{ fontWeight: 600 }}>{d.title}</div>
        {d.detail && <div className="small">{d.detail}</div>}
      </div>
    </div>
  );
}

function About({ market }: { market: MarketDetail }) {
  const { data: rules } = useRules(market.marketId);
  const { data: res } = useResolution(market.marketId);
  const [more, setMore] = useState(false);
  const d = res && describeResolution(market, res.resolution);
  const events = (res?.events ?? []).filter((e: ResolutionEvent) => EVENT_LABEL[e.type]);
  return (
    <section className="about stack" style={{ gap: 12 }}>
      <div className="section-label">About</div>
      {d && (
        <div className={`resolve-status ${d.stage}`} data-testid="resolution-status">
          <div className="row" style={{ gap: 8 }}>
            <span className={`resolve-dot ${d.stage}`} aria-hidden />
            <span style={{ fontWeight: 600 }}>{d.title}</span>
          </div>
          {d.detail && (
            <div className="small muted" style={{ marginLeft: 16 }}>
              {d.detail}
            </div>
          )}
          {d.stage !== 'open' && events.length > 1 && (
            <ol className="timeline">
              {events.map((e, i) => (
                <li key={`${e.type}-${i}`}>
                  <span>{EVENT_LABEL[e.type]}</span>
                  <span className="muted num">
                    {new Date(e.at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
      {rules?.description && (
        <div>
          <div className="small muted" style={{ fontWeight: 550, marginBottom: 4 }}>
            Rules
          </div>
          <p className={`rules ${more ? 'open' : ''}`} data-testid="market-rules">
            {rules.description}
          </p>
          {rules.description.length > 220 && (
            <button className="link-btn small" onClick={() => setMore(!more)}>
              {more ? 'Show less' : 'Read more'}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
