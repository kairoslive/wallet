import { venueName } from '../lib/venueName';
import { SellReceipt } from '../components/SellReceipt';
import { useOrderFills } from '../components/useOrderFills';
import { OrderPulse, SlideOrder } from '../components/SlideOrder';
import { MarketCoverage, MarketVenues } from '../components/ContractVenues';
import { linkedListing, linkSide } from '../../core/predictions/links';
import { STAGING_BUILD } from '../../shared/build';
import { AutoBridge } from '../components/AutoBridge';
import { PositionTools } from '../components/PositionTools';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, useId } from 'react';
import { createPortal } from 'react-dom';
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
import { EstimatedFeeRows, FeeBlockedNotice, SorFeeEstimateRows, feeBrief, sorFeeBrief } from '../components/PredictionFees';
import type { MarketDetail, ResolutionEvent, TimeInForce, TradingStatus } from '../../core/predictions/types';
import { VENUE_INFO, orderTick, type Venue } from '../../core/predictions/venues';
import { describeResolution } from '../../core/predictions/resolution';
import { api } from '../lib/api';
import { back, navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { fetchQuery, invalidate, setQueryData } from '../lib/query';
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
import { Button, ErrorNote, Field, Screen, Spinner, TopBar, neutralError } from '../components/ui';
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

/**
 * Where the ticket is. `idle`: nothing priced. `quote`: an order is priced and can be slid.
 * `attention`: a slide came back with something to read. `locked`: an order may be live, so the form
 * waits for the user. `sending` and `done` replace the form with the order's status.
 */
type TicketStage = 'idle' | 'quote' | 'attention' | 'locked' | 'sending' | 'done';
/** How long the amount rests before the order is priced. Pricing signs nothing. */
const QUOTE_DELAY_MS = 350;
/** A priced market order is offered for this long; after that the user asks for a new price. */
const QUOTE_TTL_MS = 45_000;

const fmtShares = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
const usd = (v: number) => `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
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

function CloseMarket() {
  return (
    <button className="icon-btn" aria-label="Close market" onClick={() => back('/predict')}>
      <Icon name="close" />
    </button>
  );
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
  const [stage, setStage] = useState<TicketStage>('idle');
  const [ticketSide, setTicketSide] = useState<Side>(ticket?.side ?? 'buy');
  function startTicket(name: string, side: Side, price?: number, amount?: string) {
    setOutcome(name);
    setTicketSide(side);
    setStage('idle');
    setTicket({ side, price, amount });
  }
  function closeTicket() {
    setStage('idle');
    setTicket(undefined);
  }
  const accountId = account?.evmAddress ? account.id : undefined;
  const holdings = useAllHoldings(
    accountId,
    venues.markets.map((m) => m.key),
  );

  if (error && !market) {
    return (
      <Screen className="predictions prediction-detail">
        <TopBar title={null} noBack right={<CloseMarket />} />
        <div className="screen-body">
          <ErrorNote error={error} />
        </div>
      </Screen>
    );
  }
  if (!market) {
    return (
      <Screen className="predictions prediction-detail">
        <TopBar title={null} noBack right={<CloseMarket />} />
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
        <TopBar title={null} noBack right={<CloseMarket />} />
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
  const settling = !!ticket && (stage === 'sending' || stage === 'done');
  // One held outcome: its actions dock at the bottom. Several: each row carries its own.
  const heldOne = heldSides.length === 1 ? heldSides[0] : undefined;
  const heldShares = heldOne ? heldOn(heldOne, holdings).reduce((a, x) => a + x.shares, 0) : 0;
  const tradeHeld = (name: string, side: Side, shares: number) =>
    startTicket(name, side, undefined, side === 'sell' ? String(floorTo(shares, 0.01)) : undefined);

  return (
    <MarketCoverage.Provider
      value={{
        count: missingMatch ? hintedCount : linkError ? null : checkingLinks ? undefined : (link?.listedCount ?? 1),
        matched: matched && market.status === 'open',
      }}
    >
      <Screen className="predictions prediction-detail">
        <TopBar
          title={!ticket ? null : settling ? 'Order status' : `${ticketSide === 'sell' ? 'Sell' : 'Buy'} ${outcome}`}
          noBack={!ticket || stage === 'sending'}
          onBack={ticket ? closeTicket : undefined}
          right={
            // An order in flight owns the screen: nothing here may swap the ticket under it.
            settling ? undefined : (
              <>
                <button
                  className="chip"
                  aria-label="Order book"
                  title="Order book"
                  onClick={() => setShowBook(true)}
                  data-testid="open-orderbook"
                >
                  <Icon name="book" size={15} /> <span className="chip-text">Order book</span>
                </button>
                {!ticket && <CloseMarket />}
              </>
            )
          }
        />
        {ticket ? (
          <TradePanel
            key={JSON.stringify([outcome, ticket])}
            initial={ticket}
            stage={stage}
            onStage={setStage}
            onSide={setTicketSide}
            onFinish={closeTicket}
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
        ) : (
          <>
            <div className="screen-body market-screen">
              <div className="stack prediction-analysis">
                <MarketHeader market={market} />
                <ResolvedBanner market={market} />
                <ChartSection market={market} livePrice={livePrice} outcomeIndex={outcomeIndex} />
                {holdings && (
                  <YourPosition market={market} sides={venues.sides} holdings={holdings} actions={!heldOne} onTrade={tradeHeld} />
                )}
              </div>
              <div className="stack prediction-extras">
                {accountId && (
                  <details className="ticket-tools">
                    <summary>Position tools</summary>
                    <PositionTools accountId={accountId} market={market} initialToken={market.tokens[outcomeIndex]?.tokenId} />
                  </details>
                )}
                <About market={market} />
              </div>
            </div>
            {/* The next step stays under the thumb: pick a side, or act on what's held. */}
            {market.status === 'open' && (
              <div className="ticket-dock">
                {heldOne ? (
                  <div className="held-actions">
                    <Button variant="secondary" onClick={() => tradeHeld(heldOne.name, 'buy', heldShares)}>
                      Buy more
                    </Button>
                    <Button onClick={() => tradeHeld(heldOne.name, 'sell', heldShares)} data-testid="sell-held">
                      Sell
                    </Button>
                  </div>
                ) : heldSides.length ? null : accountId && !holdings ? (
                  <div className="small muted dock-note" role="status">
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
                )}
              </div>
            )}
          </>
        )}
        {showBook && (
          <OrderbookSheet
            sides={venues.sides}
            initialOutcome={outcome}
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

/** The market and the contract being traded, kept above the ticket without taking the amount's room. */
function TicketHeader({ market, outcome, price }: { market: MarketDetail; outcome: string; price?: number }) {
  return (
    <div className="ticket-head">
      <Thumb image={market.image} title={market.title} />
      <div style={{ minWidth: 0 }}>
        <h2 className="market-title" data-testid="market-title">
          {market.title}
        </h2>
        <div className="ticket-contract">
          <span className={`outcome-pill ${toneOf(market, outcome)}`}>{outcome}</span>
          <span className="num">{cents(price)}</span>
          <MarketVenues />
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
  const [mode, setMode] = useState<'auto' | 'line' | 'candles'>('auto');
  const [scrub, setScrub] = useState<ScrubPoint>();
  useEffect(() => setScrub(undefined), [outcomeIndex]);
  const { data: history, error: historyError } = useHistory(market.marketId, range.hours, range.tf, {
    refreshMs: range.tf === 60 ? 60_000 : undefined,
    outcomeIndex,
  });
  const {
    data: candles,
    error: candlesError,
    reload: reloadCandles,
  } = useCandles(mode !== 'line' ? market.marketId : undefined, range.hours, range.candleTf, {
    refreshMs: range.candleTf <= 300 ? 60_000 : undefined,
    outcomeIndex,
  });
  // Use trade coverage for the visible range, not all-time market volume.
  const sparse = candles !== undefined && candles.length < (range.hours * 3600) / range.candleTf / 4;
  const fallback =
    mode !== 'line' && (!!candlesError || (candles !== undefined && candles.length < 2)) && (history?.length ?? 0) >= 2;
  const showingCandles = mode !== 'line' && !fallback && !(mode === 'auto' && sparse && (history?.length ?? 0) >= 2);
  useEffect(() => setScrub(undefined), [showingCandles]);
  const chartError = showingCandles ? candlesError : historyError;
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
      ) : showingCandles ? (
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
      {fallback && <span className="small muted">Showing price history. Candles unavailable for this range.</span>}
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
          aria-label={showingCandles ? 'Show line' : 'Show candles'}
          title={showingCandles ? 'Line' : 'Candles'}
          aria-pressed={showingCandles}
          onClick={() => {
            setScrub(undefined);
            if (fallback) void reloadCandles();
            else setMode(showingCandles ? 'line' : 'candles');
          }}
          data-testid="chart-mode"
        >
          <Icon name={showingCandles ? 'chart' : 'candles'} size={18} />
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
  actions,
  onTrade,
}: {
  market: MarketDetail;
  sides: MarketSide[];
  holdings: Record<string, Record<string, number>>;
  /** Whether each row carries its own Buy more and Sell; a single position's are docked instead. */
  actions: boolean;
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
          {actions && market.status === 'open' && (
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

function SellSize({
  outcome,
  available,
  step,
  amount,
  onAmount,
}: {
  outcome: string;
  available: number;
  step: number;
  amount: string;
  onAmount: (value: string) => void;
}) {
  // Keep the chosen target through lot rounding, but never resize an order on a balance refresh.
  const [selection, setSelection] = useState<{ percent: number; amount: string; available: number; step: number }>();
  const max = floorTo(available, step);
  if (!(max > 0)) return null;
  const entered = Number(amount) || 0;
  const percent =
    selection?.amount === amount && selection.available === available && selection.step === step
      ? selection.percent
      : entered >= max
        ? 100
        : Math.min(99, Math.max(0, Math.round((entered / max) * 100)));
  function choose(value: number) {
    const percent = Math.max(0, Math.min(100, value));
    const shares = floorTo((max * percent) / 100, step);
    const amount = shares > 0 ? String(shares) : '';
    setSelection({ percent, amount, available, step });
    onAmount(amount);
  }
  return (
    <div className="sell-size">
      <div className="sell-sizing-caption amount-sub small muted num">
        You hold {fmtShares(available)} {outcome} · <span>{percent}% selected</span>
      </div>
      <div className="sell-range">
        <div className="sell-track" aria-hidden="true">
          <div className="sell-fill" style={{ width: percent + '%' }} />
        </div>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={percent}
          aria-label="Percentage to sell"
          aria-valuetext={percent + '%'}
          onChange={(e) => choose(Math.round(Number(e.target.value) / 10) * 10)}
          onKeyDown={(e) => {
            const right = e.key === 'ArrowRight' || e.key === 'ArrowUp';
            if (!right && e.key !== 'ArrowLeft' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            choose((right ? Math.floor(percent / 10) + 1 : Math.ceil(percent / 10) - 1) * 10);
          }}
        />
      </div>
      <div className="quick-amounts">
        {[25, 50, 75, 100].map((n) => (
          <button type="button" key={n} aria-pressed={n === percent} onClick={() => choose(n)}>
            {n}%
          </button>
        ))}
      </div>
    </div>
  );
}

const bookCents = (price: number) => String(Number((price * 100).toFixed(6)));
const orderCents = (price: number) => bookCents(price) + '¢';
const bookSize = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function LimitBook({ listing, price, onPick }: { listing: SideVenue; price: number; onPick: (value: string) => void }) {
  const book = listing.feed === 'live' ? listing.book : undefined;
  const venue = venueName(listing.venue);
  if (!book || (!book.bids.length && !book.asks.length)) {
    return (
      <div className="muted small">
        {venue} ·{' '}
        {book
          ? 'No bids or asks'
          : listing.feed === 'connecting'
            ? 'Loading order book…'
            : listing.feed === 'waiting'
              ? 'Refreshing order book…'
              : 'Order book offline'}
      </div>
    );
  }
  const { bids, asks } = book;
  let maxSize = 0;
  for (const levels of [bids, asks]) {
    for (const level of levels) maxSize = Math.max(maxSize, level.size);
  }
  const column = (side: 'Bid' | 'Ask', levels: typeof bids) => (
    <div className={side === 'Bid' ? 'limit-bids' : 'limit-asks'}>
      <div className="limit-book-label">
        <span>Shares</span>
        <span>{side}</span>
      </div>
      {!levels.length && <div className="muted small">No {side.toLowerCase()}s</div>}
      {levels.map(({ price: level, size }) => {
        const cents = bookCents(level);
        return (
          <button
            type="button"
            key={level}
            aria-label={side + ' ' + cents + '¢, ' + fmtShares(size) + ' shares'}
            aria-pressed={price === level}
            onClick={() => onPick(cents)}
          >
            <span className="limit-depth" style={{ width: (size / maxSize) * 100 + '%' }} />
            <span className="limit-size">{size < 0.01 ? '<0.01' : size < 1000 ? fmtShares(size) : bookSize.format(size)}</span>
            <span>{cents}¢</span>
          </button>
        );
      })}
    </div>
  );
  return (
    <section className="limit-book" aria-label={venue + ' limit order book'}>
      <div className="limit-book-header">
        <span>{venue}</span>
        {asks[0] && bids[0] && <span>{bookCents(asks[0].price - bids[0].price)}¢ spread</span>}
      </div>
      <div className="limit-book-scroll" key={listing.tokenId}>
        {column('Bid', bids)}
        {column('Ask', asks)}
      </div>
    </section>
  );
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
  stage,
  onStage,
  onSide,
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
  stage: TicketStage;
  onStage: (stage: TicketStage) => void;
  onSide: (side: Side) => void;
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
  const [review, setReview] = useState<{
    key: string;
    at: number;
    linked: boolean;
    plan: typeof plan;
    sellLegs: typeof sellLegs;
  }>();
  /** Inputs the user asked a price for, where pricing waits for a tap. */
  const [asked, setAsked] = useState<string>();
  /** Inputs whose market price aged out before a slide. */
  const [lapsed, setLapsed] = useState<string>();
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const amountRef = useRef<HTMLInputElement>(null);
  useEffect(() => amountRef.current?.focus({ preventScroll: true }), []);
  const [venueOpen, setVenueOpen] = useState<Venue>();
  const [polymarketSetupNeeded, setPolymarketSetupNeeded] = useState(false);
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
  const tick = orderTick(market);
  const decimals = Math.max(0, Math.round(-Math.log10(tick)) - 2);
  const amt = Number(amount);

  const skipSeed = useRef(initial.price !== undefined);
  useEffect(() => {
    if (initial.price !== undefined) setPriceCents((roundToTick(initial.price, tick) * 100).toFixed(decimals));
  }, [initial.price, tick, decimals]);

  // Seed the limit price from the primary market's quote whenever the outcome or side changes.
  useEffect(() => {
    if (skipSeed.current) {
      skipSeed.current = false;
      return;
    }
    const p = side === 'buy' ? primary?.book?.asks[0]?.price : primary?.book?.bids[0]?.price;
    if (p !== undefined) setPriceCents((roundToTick(p, tick) * 100).toFixed(decimals));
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
    if (priceCents && !(limitPrice > 0 && limitPrice < 1)) problem = 'Price must be above 0¢ and below 100¢';
    else if (priceCents && Math.abs(Number(priceCents) / 100 / tick - Math.round(limitPrice / tick)) > 1e-6)
      problem = `Price must be in steps of ${orderCents(tick)}`;
    else if (side === 'buy' && amt > primaryBalance) problem = `More than you can spend on this market (${usd(primaryBalance)})`;
    else if (side === 'buy' && amt > 0 && limitPrice > 0 && !(limitShares > 0))
      problem = `At ${orderCents(limitPrice)} this order fills in lots of ${fmtShares(limitLot)} shares (${usd(limitLot * limitPrice)}). Spend more, or choose "Cancelled".`;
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
  const sellProceeds = sellLegs?.reduce((s, l) => s + l.proceeds, 0) ?? 0;
  const sellShares = sellLegs?.reduce((s, l) => s + l.shares, 0) ?? 0;
  const ready =
    !(STAGING_BUILD && kind === 'market' && !linked && (checkingLinks || listings.length > 0)) &&
    !notReady &&
    !problem &&
    amt > 0 &&
    (kind === 'limit' ? limitShares > 0 : side === 'buy' ? !!plan?.legs.length : !!sellLegs?.length);
  const quick = side === 'buy' ? [5, 20, 100] : [];

  // ---- the order the slide signs: priced once the inputs rest, frozen until they change
  const inputsKey = JSON.stringify([
    account?.id,
    side,
    kind,
    outcome,
    amt,
    kind === 'limit' ? [limitPrice, tif] : side === 'buy' ? buySlippage : 0,
  ]);
  const latest = useRef({ linked, plan, sellLegs });
  latest.current = { linked, plan, sellLegs };
  // An order that was slid stays on screen until the user moves on, whatever the books do.
  const held = stage === 'locked' || stage === 'sending' || stage === 'done';
  const current =
    review && (held || (review.key === inputsKey && (ready || stage === 'attention'))) && !useFunded ? review : undefined;
  const quotable = ready && !useFunded;
  // Staging settles owed routing fees by itself when a route is refused for them, so a matched
  // market order is priced on a tap there, never by typing.
  const tapToQuote = STAGING_BUILD && kind === 'market' && linked;
  const awaitsTap = quotable && !current && (lapsed === inputsKey || (tapToQuote && asked !== inputsKey));
  useEffect(() => {
    if (held || current || !quotable || awaitsTap) return;
    const timer = setTimeout(() => {
      // A tap prices the order once: if that price goes away, the next one is asked for again.
      setAsked(undefined);
      setReview({ key: inputsKey, at: Date.now(), ...latest.current });
    }, QUOTE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [held, current, quotable, awaitsTap, inputsKey]);
  // Books move: a market price nobody slid is asked for again rather than left under the thumb.
  useEffect(() => {
    if (!current || kind !== 'market' || stage !== 'quote') return;
    const timer = setTimeout(
      () => {
        setLapsed(current.key);
        setReview(undefined);
      },
      Math.max(0, current.at + QUOTE_TTL_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [current, kind, stage]);
  const requote = () => {
    setLapsed(undefined);
    setAsked(inputsKey);
    setReview(undefined);
  };

  const entry = stage !== 'sending' && stage !== 'done';
  const tone = toneOf(market, outcome);
  const spendable = kind === 'market' ? buyingPower : primaryBalance;
  const digits = (amount || '0').length;
  const quoted =
    side === 'buy' ? (sideData?.bestAsk?.allIn ?? market.tokens[sideData?.index ?? 0]?.price) : sideData?.bestBid?.price;

  // The estimate updates in place as the books move; the priced order takes its place once it's ready.
  const estimate =
    !(amt > 0) || problem
      ? undefined
      : side === 'buy' && kind === 'market' && shown && shown.legs.length > 0
        ? {
            label: `Pays if ${outcome} wins`,
            value: usd(shown.shares),
            sub: `${fmtShares(shown.shares)} shares · avg ${cents(shown.avgPrice)} incl. fees · cost ${usd(shown.spend)}`,
          }
        : side === 'sell' && kind === 'market' && sellLegs && sellLegs.length > 0
          ? {
              label: 'You receive',
              value: usd(sellProceeds),
              sub: `${fmtShares(sellShares)} shares · avg ${cents(sellShares ? sellProceeds / sellShares : undefined)}`,
            }
          : kind === 'limit' && limitShares > 0
            ? {
                label: side === 'buy' ? `Pays if ${outcome} wins` : 'You receive',
                value: usd(side === 'buy' ? limitShares : limitShares * limitPrice),
                sub: `${fmtShares(limitShares)} shares at ${orderCents(limitPrice)}${side === 'buy' ? ` · cost ${usd(limitShares * limitPrice)}` : ''}`,
              }
            : undefined;
  const routeTools = side === 'buy' && kind === 'market' && linked && shown && shown.legs.length > 0 && (
    <div className="route-tools">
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
      {single && plan && plan.shares - single.shares >= 0.01 && (
        <span className="small pos">Local estimate · +{fmtShares(plan.shares - single.shares)} shares vs. one venue</span>
      )}
    </div>
  );

  // What the dock says while there's nothing to slide yet. Waiting on prices isn't a fault.
  const pending = !!problem && problem.startsWith('Getting live prices');
  const fixVenue = notReady && notReady === venueProblem && fixable;
  const waiting = !(amt > 0)
    ? side === 'buy'
      ? 'Enter an amount'
      : 'Enter the shares to sell'
    : problem
      ? undefined
      : kind === 'limit' && !(limitShares > 0)
        ? 'Enter a limit price'
        : quotable
          ? 'Checking price and fees…'
          : 'Waiting for a price…';
  const host = {
    dock,
    tone,
    onStage,
    onClose: () => setReview(undefined),
    onDone: onFinish,
    onPolymarketSetup: openPolymarketSetup,
    onHLSetup: status?.venues?.hyperliquid ? () => setVenueOpen('hyperliquid') : undefined,
  };

  return (
    <>
      <div className={`screen-body market-screen ${entry ? 'ticket-step' : 'ticket-status'}`}>
        <TicketHeader market={market} outcome={outcome} price={quoted} />
        <ResolvedBanner market={market} />
        <div className="trade stack">
          <div className="ticket-form stack" hidden={!entry} inert={stage === 'locked'}>
            <div className="ticket-mode">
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
                      onSide(s);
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

            <div className="ticket-amount">
              <label htmlFor="trade-amount" className="label">
                {side === 'buy' ? 'Amount' : 'Shares'}
              </label>
              {/* The whole line is the field: a tap anywhere on it starts typing. */}
              <div
                className={`amount-hero ${digits > 9 ? 's' : digits > 6 ? 'm' : ''}`}
                onClick={() => amountRef.current?.focus()}
              >
                {side === 'buy' && (
                  <span className="amount-unit" aria-hidden="true">
                    $
                  </span>
                )}
                <span className="amount-fit num" data-value={amount || '0'}>
                  <input
                    ref={amountRef}
                    id="trade-amount"
                    className="num"
                    inputMode="decimal"
                    placeholder="0"
                    autoComplete="off"
                    size={1}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
                  />
                </span>
              </div>
              {side === 'buy' && (
                <div className="amount-sub small muted num">
                  {status ? (kind === 'market' ? `Buying power ${usd(buyingPower)}` : `Available ${usd(primaryBalance)}`) : ' '}
                </div>
              )}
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
                  <button type="button" disabled={!(spendable > 0)} onClick={() => setAmount(String(floorTo(spendable, 0.01)))}>
                    Max
                  </button>
                </div>
              ) : (
                <SellSize
                  outcome={outcome}
                  available={kind === 'limit' ? primaryHeld : heldTotal}
                  step={
                    (
                      kind === 'limit'
                        ? market.venue === 'hyperliquid'
                        : sideData && heldOn(sideData, holdings).every((x) => x.v.venue === 'hyperliquid')
                    )
                      ? 1
                      : 0.01
                  }
                  amount={amount}
                  onAmount={setAmount}
                />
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

            {kind === 'limit' && primary && <LimitBook listing={primary} price={limitPrice} onPick={setPriceCents} />}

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
          </div>

          {entry && useFunded && accountId ? (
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
            entry && (
              <>
                {!current && estimate && (!quotable || awaitsTap) && (
                  <div className="order-review" data-testid="trade-summary">
                    <OrderTotal {...estimate} />
                    {routeTools}
                  </div>
                )}
                <LiquidityNotices notices={notices} />
                {needsFunds && <div className="notice">Add funds to buy at {cents(quote!.avgPrice)}.</div>}
                {notReady && <div className="notice">{notReady}</div>}
                {STAGING_BUILD && accountId && side === 'buy' && kind === 'market' && !smartBuy && (
                  <div className="small muted">Auto-bridge unavailable. {linkStatus}</div>
                )}
              </>
            )
          )}

          {current && account && side === 'buy' && kind === 'market' && current.plan && (
            <RouteSheet
              key={current.key}
              {...host}
              accountId={account.id}
              outcome={outcome}
              plan={current.plan}
              slippageCents={buySlippage}
              budget={amt}
              linked={current.linked}
              tools={routeTools}
              setupVenues={current.plan.legs
                .filter((l) => l.shares > 0 && l.venue !== 'polymarket' && venueStatus(status, l.venue)?.next === 'setup')
                .map((l) => l.venue)}
              market={market}
            />
          )}
          {current &&
            account &&
            side === 'sell' &&
            kind === 'market' &&
            current.linked &&
            current.sellLegs &&
            current.sellLegs.length > 0 && (
              <RoutedSellSheet
                key={current.key}
                {...host}
                accountId={account.id}
                market={market}
                outcome={outcome}
                orders={current.sellLegs.map((l) => ({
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
                    current.sellLegs
                      .map((l) => l.v.venue)
                      .filter((v) => v !== 'polymarket' && venueStatus(status, v)?.next === 'setup'),
                  ),
                ]}
              />
            )}
          {current &&
            account &&
            ((side === 'sell' && (kind === 'limit' || !current.linked)) || (side === 'buy' && kind === 'limit')) && (
              <OrderSheet
                key={current.key}
                {...host}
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
                    : (current.sellLegs ?? []).map((l) => ({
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
                    (kind === 'limit' ? [market.venue] : (current.sellLegs ?? []).map((l) => l.v.venue)).filter(
                      (v) => v !== 'polymarket' && venueStatus(status, v)?.next === 'setup',
                    ),
                  ),
                ]}
              />
            )}
        </div>
      </div>

      {/* Docked under the form: the one line that says what a slide does, then the slide. */}
      <div className="ticket-dock">
        <div className="dock-slot" ref={setDock} />
        {entry &&
          !current &&
          !useFunded &&
          (notReady ? (
            fixVenue && (
              <Button variant="secondary" block onClick={() => setVenueOpen(market.venue)}>
                {primaryVs?.next === 'setup' ? 'Set up' : 'Add funds'}
              </Button>
            )
          ) : needsFunds ? (
            <Button
              variant="secondary"
              block
              onClick={() => setVenueOpen(quote?.legs.find((l) => l.shares > 0)?.venue ?? market.venue)}
            >
              Add funds
            </Button>
          ) : awaitsTap ? (
            <>
              <DockLine>{lapsed === inputsKey ? 'This price is out of date.' : 'Check the live route and fees first.'}</DockLine>
              <Button variant="secondary" block onClick={requote} data-testid="quote-order">
                {lapsed === inputsKey ? 'Refresh price' : 'Check price'}
              </Button>
            </>
          ) : (
            <>
              <DockLine tone={problem && !pending ? 'neg' : undefined} busy={pending || (!problem && quotable)}>
                {problem ?? waiting}
              </DockLine>
              <SlideOrder action={side} tone={tone} disabled onSubmit={async () => undefined} />
            </>
          ))}
      </div>

      {venueOpen && account && status && (
        <VenueSheet
          venue={venueOpen}
          status={status}
          accountId={account.id}
          onChange={async () => {
            await reload();
            if (venueOpen === 'hyperliquid' && review) requote();
          }}
          requireSetup={venueOpen === 'polymarket' && polymarketSetupNeeded}
          onClose={() => {
            setVenueOpen(undefined);
            setPolymarketSetupNeeded(false);
          }}
        />
      )}
    </>
  );
}

// ------------------------------------------------------------------ the order, inline

function HLRouteNotice({ notes, legs, onReview }: { notes?: string[]; legs: { venue: Venue }[]; onReview?: () => void }) {
  // An absent leg alone says nothing about account mode, price or available liquidity.
  if (legs.some((leg) => leg.venue === 'hyperliquid')) return null;
  const reason = notes?.find(
    (note) =>
      /^\s*(?:hyperliquid|hl)\s*:/i.test(note) &&
      /\b(?:not set up|run setup|setup (?:required|incomplete)|requires? (?:a )?(?:setup|unified\s*account)|unified\s*account (?:is )?required)\b/i.test(
        note,
      ),
  );
  if (!reason) return null;
  return (
    <div className="dock-line detail" role="status" title={reason}>
      <span>HL excluded · Setup required</span>
      {onReview && (
        <button type="button" className="link-btn" onClick={onReview}>
          Review setup
        </button>
      )}
    </div>
  );
}

/** What a review needs from the ticket it sits in. */
interface ReviewHost {
  /** Where the slide goes: the ticket's dock, outside the scrolling form. */
  dock: HTMLElement | null;
  tone: string;
  onStage: (stage: TicketStage) => void;
  /** Drops this review; the ticket prices the order again. */
  onClose: () => void;
  onDone: () => void;
  onPolymarketSetup: () => void;
  onHLSetup?: () => void;
}

/** Tells the ticket where this review is, before paint, so the form and the status never show together. */
function useStage(stage: TicketStage | undefined, onStage: (stage: TicketStage) => void) {
  useLayoutEffect(() => {
    if (stage) onStage(stage);
  }, [stage, onStage]);
  useLayoutEffect(() => () => onStage('idle'), [onStage]);
}

function Dock({ at, children }: { at: HTMLElement | null; children: ReactNode }) {
  return at ? createPortal(children, at) : null;
}

/** The line above the slide: what it does, and what it costs or returns. */
function DockLine({ children, amount, tone, busy }: { children: ReactNode; amount?: ReactNode; tone?: 'neg'; busy?: boolean }) {
  return (
    <div className={`dock-line ${tone ?? ''}`} role="status">
      <span className="dock-line-text">
        {busy && <Spinner size={11} />}
        {children}
      </span>
      {amount !== undefined && <strong className="num">{amount}</strong>}
    </div>
  );
}

function useReceipt() {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    if (expanded) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [expanded]);
  return { id, ref, expanded, toggle: () => setExpanded((value) => !value) };
}

function DockTerms({
  children,
  amount,
  detail,
  terms,
}: {
  children: ReactNode;
  amount: ReactNode;
  detail: ReactNode;
  /** The order's full terms, to bring into view. */
  terms: ReturnType<typeof useReceipt>;
}) {
  return (
    <div className="dock-terms" data-testid="order-terms">
      <div data-testid="trade-summary">
        <DockLine amount={amount}>{children}</DockLine>
      </div>
      <div className="dock-line detail">
        <span className="dock-line-text">{detail}</span>
        <button type="button" className="link-btn" aria-controls={terms.id} aria-expanded={terms.expanded} onClick={terms.toggle}>
          {terms.expanded ? 'Hide details' : 'Details'}
        </button>
      </div>
    </div>
  );
}

function OrderTotal({ label, value, sub }: { label: string; value: string; sub: ReactNode }) {
  return (
    <div className="order-total">
      <div className="order-total-row">
        <span>{label}</span>
        <span className="trade-win num">{value}</span>
      </div>
      <div className="small muted num">{sub}</div>
    </div>
  );
}

/** Scrolls what needs reading into view: on a short screen the order's details sit below the fold. */
function Alerts({ when, children }: { when: unknown; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (when) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [when]);
  return (
    <div className="stack review-alerts" ref={ref}>
      {children}
    </div>
  );
}

/**
 * Unpaid fees can be settled by the wallet on its own. That is a payment, so it starts only after
 * something the user did: a slide (`explicit`), or the tap here when pricing alone was refused.
 */
function FeeGate({
  accountId,
  error,
  explicit,
  onSettled,
}: {
  accountId: string;
  error: PredictionOrderError;
  explicit: boolean;
  onSettled: () => void;
}) {
  const [open, setOpen] = useState(explicit);
  if (open || explicit) return <FeeBlockedNotice accountId={accountId} error={error} onSettled={onSettled} />;
  return (
    <div className="notice" data-testid="fee-hold">
      {neutralError(error.message)}{' '}
      <button className="link-btn" onClick={() => setOpen(true)}>
        Settle fees
      </button>
    </div>
  );
}

type RouteAllocation = { venue: Venue; shares: number; limitPrice: number };

/** Order sizes, before any fees charged in shares. Prices are limits, not fills. */
function RoutePreview({
  legs,
  side,
  limit = false,
  tools,
}: {
  legs: RouteAllocation[];
  side: Side;
  limit?: boolean;
  tools?: ReactNode;
}) {
  const active = legs.filter((l) => l.shares > 0);
  if (!active.length) return null;
  const split = active.length > 1;
  const total = active.reduce((sum, l) => sum + l.shares, 0);
  const priceLabel = limit ? 'at' : side === 'buy' ? 'up to' : 'down to';
  return (
    <details className="route-preview" aria-label="Planned order route" data-testid="route-breakdown">
      <summary>
        {active.map((leg, i) => (
          <span
            key={leg.venue + i}
            className="route-venue"
            title={venueName(leg.venue) + ' · ' + fmtShares(leg.shares) + ' shares'}
          >
            <img className={'venue-logo ' + leg.venue} src={'/icons/venues/' + leg.venue + '.svg'} alt={venueName(leg.venue)} />
          </span>
        ))}
        <Icon name="chevronDown" size={14} />
      </summary>
      <div className="route-content">
        {active.map((l, i) => {
          const percent = (l.shares / total) * 100;
          return (
            <div key={l.venue + i} className="route-allocation">
              <span>
                <img className={'venue-logo ' + l.venue} src={'/icons/venues/' + l.venue + '.svg'} alt="" />
                {venueName(l.venue)}
              </span>
              {split && <span className="num muted">{percent < 1 ? '<1' : percent > 99 ? '>99' : Math.round(percent)}%</span>}
              <span className="num">
                {fmtShares(l.shares)} {l.shares === 1 ? 'share' : 'shares'}{' '}
                <span className="muted">
                  {priceLabel} {cents(l.limitPrice)}
                </span>
              </span>
            </div>
          );
        })}
        {tools}
      </div>
    </details>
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
  invalidate(keys.positions(accountId));
  invalidate(`p/orders/${accountId}/`);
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
  tools,
  setupVenues,
  dock,
  tone,
  onStage,
  onClose,
  onDone,
  onPolymarketSetup,
  onHLSetup,
}: ReviewHost & {
  accountId: string;
  market: MarketDetail;
  outcome: string;
  plan: RoutePlan;
  slippageCents: number;
  budget: number;
  linked: boolean;
  /** The ticket's routing controls, kept with the order they shape. */
  tools: ReactNode;
  /** Venues whose first order this is: it also runs their one-time setup. */
  setupVenues: Venue[];
}) {
  const [frozen] = useState(plan);
  const [routed] = useState(linked);
  const terms = useReceipt();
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
  // Whether the user has slid this order: only then may a fee refusal start paying by itself.
  const [attempted, setAttempted] = useState(false);
  const [result, setResult] = useState<RouteExecution>();
  const { legs: tracked, waiting } = useOrderFills(accountId, result?.legs);
  const [error, setError] = useState<string>();
  // One venue's buy is one order: quote it, so its Kairos fee shows before it's signed.
  // A linked market may still fall back to one wallet order after routing is checked.
  const single = prepared?.kind === 'wallet' && legs.length === 1;
  const [singleOrder] = useState<SimpleOrder[]>(() =>
    legs.length === 1
      ? [
          {
            key: legs[0].key,
            venue: legs[0].venue,
            outcome: legs[0].outcome,
            side: 'buy',
            price: Number(legs[0].limitPrice.toFixed(6)),
            size: legs[0].shares,
            timeInForce: 'FAK',
            maxSpend: request.maxSpend ?? budget,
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
  const legFee = prepared?.kind === 'kairos' ? prepared.estimatedFee : undefined;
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
    setAttempted(true);
    setPhase('sending');
    setError(undefined);
    setNote(undefined);
    try {
      let r: RouteExecution;
      if (single) {
        const quote = quoted.quotes[0];
        if (!quote) throw new Error('Review the order again.');
        const confirmed = await quoted.confirm(quote);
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
      const unknown =
        (e instanceof PredictionOrderError && e.code === 'ORDER_OUTCOME_UNKNOWN') ||
        /outcome unknown|not confirmed|check your orders/i.test(msg);
      setError(unknown && !/check your orders/i.test(msg) ? msg + ' Check your orders before trading again.' : msg);
      setUncertain(unknown);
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

  const status = phase !== 'review' && (result || phase === 'sending');
  useStage(
    status
      ? phase === 'sending'
        ? 'sending'
        : 'done'
      : uncertain
        ? 'locked'
        : error || feeBlock || note || expired
          ? 'attention'
          : 'quote',
    onStage,
  );

  if (status) {
    const filled = Math.max(result?.filled ?? 0, tracked?.reduce((sum, l) => sum + (l.filled ?? 0), 0) ?? 0);
    const working = tracked?.some((l) => l.status === 'working');
    return (
      <>
        <div className="stack execution" data-testid="order-result">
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
        </div>
        {phase === 'done' && (
          <Dock at={dock}>
            <div className="dock-actions">
              <Button variant="secondary" onClick={() => navigate('/predict', { tab: 'orders' })}>
                View orders
              </Button>
              <Button onClick={finish}>Done</Button>
            </div>
          </Dock>
        )}
      </>
    );
  }

  const shownError = error ?? (feeBlock ? undefined : quoteError?.message);
  return (
    <>
      <div className="order-review" id={terms.id} ref={terms.ref} hidden={!terms.expanded}>
        <OrderTotal
          label={`Pays if ${outcome} wins`}
          value={usd(plannedShares)}
          sub={`${fmtShares(plannedShares)} shares · est. ${usd(estimatedSpend)} · avg ${cents(effectiveAverage)} incl. venue fees`}
        />
        <div className="receipt">
          {preparing && (
            <div className="row small muted" role="status" style={{ gap: 8 }}>
              <Spinner size={14} /> Checking live venue prices…
            </div>
          )}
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
          ) : legFee ? (
            <EstimatedFeeRows fee={legFee} />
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
          {route?.feeBillingMode === 'sor_active' && (
            <div className="small muted">
              {STAGING_BUILD
                ? 'Automatic SOR payments are separate from the order cap.'
                : 'SOR fees are separate from your order cap. Review and pay them in Trading fees.'}
            </div>
          )}
        </div>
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
        <div className="small muted">Each venue fills what it can at your limit and cancels any remainder.</div>
      </div>
      {(!prepared || expired || quoteError) && tools}
      {route && Number(route.unfilled) > 0 && (
        <div className="notice">
          This route leaves {fmtShares(Number(route.unfilled))} shares unfilled
          {route.stop === 'effective_cap' ? ' at your price cap' : ''}.
        </div>
      )}
      {prepared?.kind === 'wallet' && setupVenues.map((v) => <FirstOrderNotice key={v} venue={v} />)}
      <Alerts when={note ?? shownError ?? feeBlock}>
        {note && (
          <div className="notice info" role="status" data-testid="fee-requoted">
            {note}
          </div>
        )}
        {feeBlock && <FeeGate accountId={accountId} error={feeBlock} explicit={attempted} onSettled={settled} />}
        <ErrorNote error={shownError} />
      </Alerts>
      <Dock at={dock}>
        {prepared && !preparing && !expired && !uncertain && !quoteError && (
          <RoutePreview legs={reviewLegs} side="buy" tools={tools} />
        )}
        {single && !uncertain && !error && quoted.approval}
        <HLRouteNotice
          notes={prepared?.kind === 'wallet' ? prepared.notes : route?.notes}
          legs={reviewLegs}
          onReview={onHLSetup}
        />
        <DockTerms
          terms={terms}
          amount={`${usd(request.maxSpend ?? budget)} max${route?.feeBillingMode === 'sor_active' ? ' before SOR fees' : ''}`}
          detail={
            <>
              Pays {usd(plannedShares)} if {outcome} wins ·{' '}
              {single
                ? quoted.quotes[0]
                  ? feeBrief(quoted.quotes[0].estimatedFee, quoted.quotes[0].setupFirst, legs[0].venue)
                  : quoted.quoting || !quoteError
                    ? 'Getting fees…'
                    : 'Fee quote failed'
                : route?.sorFeeEstimate
                  ? sorFeeBrief(route.sorFeeEstimate)
                  : legFee
                    ? feeBrief(legFee)
                    : preparing
                      ? 'Getting fees…'
                      : 'Kairos fee estimate unavailable'}
            </>
          }
        >
          Buy {fmtShares(plannedShares)} {outcome}
          {reviewLegs.length === 1 && ` up to ${cents(reviewLegs[0].limitPrice)}`}
        </DockTerms>
        {feeBlock ? null : uncertain ? (
          <div className="dock-actions">
            <Button variant="secondary" onClick={onClose}>
              New order
            </Button>
            <Button onClick={() => navigate('/predict', { tab: 'orders' })}>View orders</Button>
          </div>
        ) : single && (error || quoteError) ? (
          <Button
            variant="secondary"
            block
            onClick={() => {
              setError(undefined);
              quoted.requote();
            }}
          >
            Refresh quote
          </Button>
        ) : expired || (!preparing && !prepared) ? (
          <Button variant="secondary" block onClick={refresh}>
            Refresh route
          </Button>
        ) : (
          <SlideOrder
            action="buy"
            tone={tone}
            onSubmit={submit}
            disabled={preparing || (single && (quoted.needsApproval || quoted.quoting || !quoted.quotes[0]))}
          />
        )}
      </Dock>
    </>
  );
}

/** Market sell across linked venues: prepares a Kairos routed sell (with Enterprise SOR estimate) and falls back to per-venue sells if routing is unavailable. */
function RoutedSellSheet({
  accountId,
  market,
  outcome,
  orders,
  setupVenues,
  ...host
}: ReviewHost & {
  accountId: string;
  market: MarketDetail;
  outcome: string;
  orders: SimpleOrder[];
  setupVenues: Venue[];
}) {
  const { dock, tone, onStage, onClose, onDone } = host;
  const terms = useReceipt();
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
  const [attempted, setAttempted] = useState(false);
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

  // Routing is off for this node: the wallet places the same sells itself, and that review reports the stage.
  const direct = prepared?.kind === 'wallet';
  const status = phase !== 'review' && (!!result || phase === 'sending');
  useStage(
    direct
      ? undefined
      : status
        ? phase === 'sending'
          ? 'sending'
          : 'done'
        : uncertain
          ? 'locked'
          : error || blocked || expired
            ? 'attention'
            : 'quote',
    onStage,
  );
  if (direct) {
    return (
      <OrderSheet
        {...host}
        accountId={accountId}
        market={market}
        orders={frozen}
        routeNotes={prepared.notes}
        kind="market"
        outcome={outcome}
        setupVenues={setupVenues}
      />
    );
  }

  const route = prepared?.kind === 'kairos' ? prepared.route : undefined;
  const legFee = prepared?.kind === 'kairos' ? prepared.estimatedFee : undefined;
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
    setAttempted(true);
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

  if (status) {
    return (
      <>
        <div className="stack execution" data-testid="order-result">
          {phase === 'sending' ? (
            <div className="order-wait" role="status">
              <OrderPulse />
              <strong>Selling {outcome}…</strong>
              <span className="small muted">{reviewLegs.map((l) => venueName(l.venue)).join(' · ')}</span>
            </div>
          ) : (
            <SellReceipt
              outcome={outcome}
              waiting={waiting}
              legs={tracked ?? []}
              planned={route ? reviewLegs.map((l) => ({ venue: l.venue, size: l.shares })) : []}
            />
          )}
        </div>
        {phase === 'done' && (
          <Dock at={dock}>
            <div className="dock-actions">
              <Button variant="secondary" onClick={() => navigate('/predict', { tab: 'orders', view: 'history' })}>
                View orders
              </Button>
              <Button onClick={finish}>Done</Button>
            </div>
          </Dock>
        )}
      </>
    );
  }

  return (
    <>
      <div className="order-review" id={terms.id} ref={terms.ref} hidden={!terms.expanded}>
        <OrderTotal
          label="Est. proceeds after fees"
          value={usd(estProceeds - sorFee)}
          sub={`${fmtShares(plannedShares)} shares · avg ${cents(avgNet)} before SOR fees${route?.isFullClose ? ' · full close' : ''}`}
        />
        <div className="receipt">
          {preparing && (
            <div className="row small muted" role="status" style={{ gap: 8 }}>
              <Spinner size={14} /> Checking live venue bids…
            </div>
          )}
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
          ) : legFee ? (
            <EstimatedFeeRows fee={legFee} />
          ) : (
            <div className="kv">
              <span>Kairos fees</span>
              <span>Added per fill, paid right after</span>
            </div>
          )}
        </div>
      </div>
      <Alerts when={error ?? blocked}>
        {blocked && <FeeGate accountId={accountId} error={blocked} explicit={attempted} onSettled={refresh} />}
        <ErrorNote error={error} />
      </Alerts>
      <Dock at={dock}>
        {route && !preparing && !expired && !uncertain && <RoutePreview legs={reviewLegs} side="sell" />}
        <HLRouteNotice notes={route?.notes} legs={reviewLegs} onReview={host.onHLSetup} />
        <DockTerms
          terms={terms}
          amount={`≈ ${usd(estProceeds - sorFee)}`}
          detail={
            route?.sorFeeEstimate
              ? sorFeeBrief(route.sorFeeEstimate)
              : legFee
                ? feeBrief(legFee)
                : preparing
                  ? 'Getting fees…'
                  : 'Kairos fee estimate unavailable'
          }
        >
          Sell {fmtShares(plannedShares)} {outcome}
        </DockTerms>
        {blocked ? null : uncertain ? (
          <div className="dock-actions">
            <Button variant="secondary" onClick={onClose}>
              New order
            </Button>
            <Button onClick={() => navigate('/predict', { tab: 'orders', view: 'history' })}>View orders</Button>
          </div>
        ) : expired || (!preparing && !prepared) ? (
          <Button variant="secondary" block onClick={refresh}>
            Refresh sell route
          </Button>
        ) : (
          <SlideOrder action="sell" tone={tone} onSubmit={submit} disabled={preparing || !prepared} />
        )}
      </Dock>
    </>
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
  unified: 'Review the HL account change before confirming this order.',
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
function useOrderQuotes(accountId: string, orders: SimpleOrder[], enabled = true, placed = 0) {
  const [quotes, setQuotes] = useState<(OrderQuote | undefined)[]>([]);
  const [quoting, setQuoting] = useState(enabled);
  const [error, setError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const live = useRef<OrderQuote[]>([]);
  const [approved, setApproved] = useState<string>();
  const unified = enabled ? quotes.slice(placed).find((q) => q?.unifiedRequired) : undefined;
  const needsApproval = !!unified && approved !== unified.id;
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
    needsApproval,
    approval: unified && (
      <label className="row small" style={{ alignItems: 'flex-start', cursor: 'pointer' }}>
        <input
          type="checkbox"
          checked={!needsApproval}
          onChange={(e) => setApproved(e.target.checked ? unified.id : undefined)}
        />
        <span>Switch my entire HL account to unified mode. Spot balances can cover cross-margin losses in the same asset.</span>
      </label>
    ),
    confirm: (quote: OrderQuote) => {
      if (!quote.unifiedRequired) return api.predictionConfirmOrder(accountId, quote.id, quote.estimatedFee);
      if (approved !== quote.id) throw new Error('Review the HL account change first.');
      setApproved(undefined);
      return api.predictionConfirmOrder(accountId, quote.id, quote.estimatedFee, true);
    },
    replace: (i: number, quote: OrderQuote) => {
      live.current = live.current.map((q, j) => (j === i ? quote : q));
      setQuotes((qs) => qs.map((q, j) => (j === i ? quote : q)));
    },
    requote: () => setRevision((r) => r + 1),
  };
}

/** Limit orders, and market sells (one per venue the shares are on). */
function OrderSheet({
  routeNotes,
  accountId,
  market,
  orders,
  kind,
  outcome,
  setupVenues,
  dock,
  tone,
  onStage,
  onClose,
  onDone,
  onPolymarketSetup,
  onHLSetup,
}: ReviewHost & {
  accountId: string;
  market: MarketDetail;
  routeNotes?: string[];
  orders: SimpleOrder[];
  kind: OrderKind;
  outcome: string;
  setupVenues: Venue[];
}) {
  const [frozen] = useState(orders);
  const terms = useReceipt();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [blocked, setBlocked] = useState<PredictionOrderError>();
  type OrderSummary = { venue: Venue; status: string; filled?: number; size: number; orderId?: string };
  const [submitted, setDone] = useState<OrderSummary[]>();
  const { legs: done, waiting } = useOrderFills(accountId, submitted);
  const [placed, setPlaced] = useState<OrderSummary[]>([]);
  const quoted = useOrderQuotes(accountId, frozen, true, placed.length);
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
  useStage(
    busy
      ? 'sending'
      : done
        ? 'done'
        : outcomeUnknown || reviewAgain || reconnectRequired
          ? 'locked'
          : error || note || feeBlock || quoteError
            ? 'attention'
            : 'quote',
    onStage,
  );

  if (busy)
    return (
      <div className="order-wait" role="status">
        <OrderPulse />
        <strong>Submitting {side} order…</strong>
        <span className="small muted">Waiting for the venue to respond</span>
      </div>
    );
  if (done) {
    const filled = done.reduce((s, d) => s + (d.filled ?? 0), 0);
    return (
      <>
        <div className="stack execution" data-testid="order-result">
          {kind === 'market' && side === 'sell' ? (
            <SellReceipt outcome={outcome} waiting={waiting} legs={done} planned={frozen} />
          ) : (
            <div className="exec-hero done" role="status">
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
                <div className="small muted">
                  {verb} {fmtShares(size)} {outcome}
                  {kind === 'limit' && ` at ${orderCents(frozen[0].price)}`}
                </div>
                <div className="small muted">Status: {done.map((d) => d.status).join(', ')}</div>
              </div>
            </div>
          )}
        </div>
        <Dock at={dock}>
          <div className="dock-actions">
            <Button
              variant="secondary"
              onClick={() => navigate('/predict', { tab: 'orders', view: kind === 'market' ? 'history' : undefined })}
            >
              View orders
            </Button>
            <Button onClick={onDone}>Done</Button>
          </div>
        </Dock>
      </>
    );
  }

  const confirm = async () => {
    if (!ready || quoted.needsApproval || busy || outcomeUnknown || reviewAgain || feeBlock || reconnectRequired) return;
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
        const r = await quoted.confirm(quote);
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
          status:
            kind === 'market' && (r.result.final === false || (filled === undefined && r.result.success !== false))
              ? 'working'
              : r.result.status,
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

  const cost = frozen.reduce((s, o) => s + o.size * o.price, 0);
  const shownError = error ?? (feeBlock ? undefined : quoteError?.message);
  return (
    <>
      <div className="order-review" id={terms.id} ref={terms.ref} hidden={!terms.expanded}>
        <OrderTotal
          label={side === 'buy' ? `Pays if ${outcome} wins` : 'You receive (est.)'}
          value={usd(side === 'buy' ? size : value)}
          sub={`${fmtShares(size)} shares ${kind === 'limit' ? `at ${orderCents(frozen[0].price)}` : `· avg ${cents(size ? value / size : undefined)}`}`}
        />
        <div className="receipt">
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
              <span className="num">
                {frozen.length > 1 ? `${fmtShares(o.size)} @ ${orderCents(o.price)}` : orderCents(o.price)}
              </span>
            </div>
          ))}
          <div className="kv">
            <span>{side === 'buy' ? 'Est. cost' : 'Est. proceeds'}</span>
            <span className="num">
              {usd(side === 'buy' ? cost : value)} {[...new Set(frozen.map((o) => VENUE_INFO[o.venue].currency))].join('/')}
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
        <div className="small muted">
          Signed by this wallet. Placing and cancelling orders costs no gas; venue fees may apply.
        </div>
      </div>
      {setupVenues.map((v) => (
        <FirstOrderNotice key={v} venue={v} />
      ))}
      <Alerts when={note ?? shownError ?? feeBlock ?? (priorOrders.length || undefined)}>
        {note && (
          <div className="notice info" role="status" data-testid="fee-requoted">
            {note}
          </div>
        )}
        {feeBlock && (
          <FeeGate
            accountId={accountId}
            error={feeBlock}
            explicit={!!blocked}
            onSettled={() => {
              // Paid and confirmed: ask Kairos for this buy again, once.
              setBlocked(undefined);
              quoted.requote();
            }}
          />
        )}
        <ErrorNote error={shownError} />
        {priorOrders.map((order, index) => (
          <div className="small muted" key={index}>
            {venueName(order.venue)} · {order.status}
            {order.filled !== undefined && ` · ${fmtShares(order.filled)} filled`}
          </div>
        ))}
        {reconnectRequired && (
          <ReconnectPolymarket
            accountId={accountId}
            onClose={onClose}
            onSetup={onPolymarketSetup}
            requireOrderCheck={reviewAgain}
          />
        )}
      </Alerts>
      <Dock at={dock}>
        {ready && !outcomeUnknown && !reviewAgain && (
          <RoutePreview
            side={side}
            limit={kind === 'limit'}
            legs={frozen.slice(placed.length).map((o) => ({ venue: o.venue, shares: o.size, limitPrice: o.price }))}
          />
        )}
        {!outcomeUnknown && !reviewAgain && quoted.approval}
        <HLRouteNotice notes={routeNotes} legs={frozen} onReview={onHLSetup} />
        <DockTerms
          terms={terms}
          amount={side === 'buy' ? usd(cost) : `≈ ${usd(value)}`}
          detail={
            <>
              {side === 'buy' && `Pays ${usd(size)} if ${outcome} wins · `}
              {quoted.quoting
                ? 'Getting fees…'
                : ready
                  ? feeBrief(
                      sumFees(quoted.quotes.slice(placed.length)),
                      quoted.quotes.slice(placed.length).some((q) => q?.setupFirst),
                      frozen[placed.length]?.venue,
                    )
                  : 'Fees unavailable'}
            </>
          }
        >
          {verb} {fmtShares(size)} {outcome}
          {frozen.length === 1 &&
            ` ${kind === 'limit' ? 'at' : side === 'buy' ? 'up to' : 'down to'} ${orderCents(frozen[0].price)}`}
        </DockTerms>
        {outcomeUnknown ? (
          <div className="dock-actions">
            <Button variant="secondary" onClick={onClose}>
              New order
            </Button>
            <Button onClick={() => navigate('/predict', { tab: 'orders', view: kind === 'market' ? 'history' : undefined })}>
              View orders
            </Button>
          </div>
        ) : reconnectRequired || feeBlock ? null : reviewAgain ? (
          <Button block onClick={onClose}>
            Review a new order
          </Button>
        ) : quoteError ? (
          <Button variant="secondary" block onClick={quoted.requote}>
            Try again
          </Button>
        ) : (
          <SlideOrder action={side} tone={tone} onSubmit={confirm} disabled={!ready || quoted.needsApproval} />
        )}
      </Dock>
    </>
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
