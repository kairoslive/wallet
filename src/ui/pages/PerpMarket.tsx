import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PerpCandle,
  PerpFundingForecast,
  PerpFundingPoint,
  PerpInstrumentMatch,
  PerpMarginMode,
  PerpOrderType,
  PerpRouteQuote,
  PerpSide,
  PerpSnapshot,
  PerpTimeInForce,
  PerpTrade,
  PerpVenue,
} from '../../core/perps/types';
import { isPerpVenue, perpVenueLabel } from '../../core/perps/types';
import { perpRouteEnabled } from '../../core/perps/routing';
import { withLivePerp } from '../../core/perps/stream';
import { isPerpNotSetUp } from '../../core/perps/setup';
import { PredictionOrderError } from '../../core/predictions/execution';
import { FeeBlockedNotice } from '../components/PredictionFees';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { Button, ErrorNote, Field, Spinner, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { usePerpStream } from '../components/usePerpStream';

type Interval = '15m' | '1h' | '4h' | '1d';
type DetailTab = 'book' | 'trades' | 'funding';

function fmtPrice(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return n.toPrecision(4);
}

function fmtFunding(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(4)}%`;
}

export function PerpMarket() {
  const { account, state: walletState, toast } = useWallet();
  const route = useRoute();
  const rawVenue = route.query.get('venue') ?? 'hyperliquid_perps';
  const venue: PerpVenue = isPerpVenue(rawVenue) ? rawVenue : 'hyperliquid_perps';
  const instrument = route.query.get('instrument') ?? 'BTC';
  const mdInstrument = route.query.get('mdInstrument') || instrument;
  const symbol = route.query.get('symbol') || instrument;
  const baseAsset = symbol.split('-')[0].trim().toUpperCase();
  const maxLeverage = Number(route.query.get('maxLeverage')) || 20;
  const isolatedOnly = route.query.get('isolatedOnly') === '1';
  const collateral = route.query.get('collateral') || 'USDC';
  const stagingRouting = perpRouteEnabled(walletState?.settings?.apis?.kairosExecutionUrl ?? '');

  /** The book as it stood when the screen opened; the stream replaces it as soon as it connects. */
  const [restSnapshot, setRestSnapshot] = useState<PerpSnapshot>();
  const [candles, setCandles] = useState<PerpCandle[]>([]);
  const [trades, setTrades] = useState<PerpTrade[]>([]);
  const [funding, setFunding] = useState<PerpFundingPoint[]>([]);
  const [interval, setInterval] = useState<Interval>('1h');
  const [detailTab, setDetailTab] = useState<DetailTab>('book');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  // Order ticket state
  const [side, setSide] = useState<PerpSide>('buy');
  const [orderType, setOrderType] = useState<PerpOrderType>('market');
  const [marginMode, setMarginMode] = useState<PerpMarginMode>(isolatedOnly ? 'isolated' : 'cross');
  const [leverage, setLeverage] = useState(Math.min(5, maxLeverage));
  const [price, setPrice] = useState('');
  const [quantity, setQuantity] = useState('');
  const [tif, setTif] = useState<PerpTimeInForce>('GTC');
  const [reduceOnly, setReduceOnly] = useState(false);
  const [postOnly, setPostOnly] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const [feeBlock, setFeeBlock] = useState<PredictionOrderError>();
  /** Whether this wallet has the venue enabled; unknown until Kairos answers. The first order enables it. */
  const [enabled, setEnabled] = useState<boolean>();
  // Cross-venue routing state (read-only compare everywhere; executable Smart Route on Staging).
  const [match, setMatch] = useState<PerpInstrumentMatch>();
  const [routeQuote, setRouteQuote] = useState<PerpRouteQuote>();
  const [quotingRoute, setQuotingRoute] = useState(false);
  const [smartRoute, setSmartRoute] = useState(false);
  const [routeReview, setRouteReview] = useState<{
    id: string;
    actionId: string;
    selectedVenue: PerpVenue;
    instrument: string;
    baseQuantity: string;
    signedPrice: string;
    maxPricePerBase: string;
    expiresAtMs: number;
  }>();
  const [shortfalls, setShortfalls] = useState<PerpFundingForecast[]>();
  const [confirmingRoute, setConfirmingRoute] = useState(false);

  const ticketRevision = useRef(0);
  const accountId = account?.id;
  // Keep the action through popup closes. A fresh client order ID could duplicate a lost fill.
  const pendingKey = stagingRouting && accountId ? `perp-route:${accountId}:${baseAsset}` : undefined;
  const [checking, setChecking] = useState(false);
  const pendingId = pendingKey && localStorage.getItem(pendingKey);
  const needsStatus = !!pendingId && side === 'buy' && !reduceOnly;
  const canSmartRoute = stagingRouting && !!match?.routable && side === 'buy' && orderType === 'market' && !reduceOnly;
  const useSmartRoute = canSmartRoute && smartRoute;

  useEffect(() => {
    let active = true;
    setMatch(undefined);
    api
      .perpInstrumentMatches?.(baseAsset)
      ?.then((rows) => {
        if (!active) return;
        setMatch(rows.find((r) => r.baseAsset.toUpperCase() === baseAsset));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [baseAsset]);

  useEffect(() => {
    ticketRevision.current++;
    setRouteReview(undefined);
    setShortfalls(undefined);
  }, [accountId, baseAsset, instrument, venue, side, orderType, quantity, reduceOnly, useSmartRoute]);

  useEffect(() => {
    if (!routeReview) return;
    const timer = setTimeout(
      () => {
        setRouteReview(undefined);
        setSubmitError('Route expired. Preview again for current prices.');
      },
      Math.max(0, routeReview.expiresAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [routeReview]);

  useEffect(() => {
    setQuotingRoute(false);
    setRouteQuote(undefined);
    if (!accountId || !match?.routable) {
      setRouteQuote(undefined);
      return;
    }
    const q = quantity.trim();
    if (!q || !(Number(q) > 0)) {
      setRouteQuote(undefined);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      setQuotingRoute(true);
      api
        .perpRouteQuote(accountId, { asset: baseAsset, side, baseQuantity: q })
        .then((res) => {
          if (active) setRouteQuote(res.quote);
        })
        .catch(() => {
          if (active) setRouteQuote(undefined);
        })
        .finally(() => {
          if (active) setQuotingRoute(false);
        });
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [accountId, match?.routable, baseAsset, side, quantity]);
  const checkEnabled = useCallback(async () => {
    if (!accountId) return;
    try {
      await api.perpPortfolio(accountId, venue);
      setEnabled(true);
    } catch (e) {
      setEnabled(isPerpNotSetUp(e) ? false : undefined);
    }
  }, [accountId, venue]);

  useEffect(() => {
    setEnabled(undefined);
    void checkEnabled();
  }, [checkEnabled]);

  const loadSnapshot = useCallback(async () => {
    setError(undefined);
    try {
      const snap = await api.perpSnapshot(venue, mdInstrument, 10);
      setRestSnapshot(snap);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [venue, mdInstrument]);

  // The stream is keyed by the canonical instrument id: from the list, else from the snapshot.
  const {
    book: liveBook,
    state: liveState,
    status: feed,
  } = usePerpStream(venue, route.query.get('id') || restSnapshot?.instrumentId);
  const snapshot = useMemo(
    () => withLivePerp(restSnapshot, { venue, venueInstrumentId: mdInstrument }, { book: liveBook, state: liveState }),
    [restSnapshot, venue, mdInstrument, liveBook, liveState],
  );

  const loadCandles = useCallback(async () => {
    try {
      setCandles(await api.perpCandles(venue, mdInstrument, { interval, limit: 48 }));
    } catch {
      // Keep existing candles if rate-limited
    }
  }, [venue, mdInstrument, interval]);

  useEffect(() => {
    setLoading(true);
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    void loadCandles();
  }, [loadCandles]);

  useEffect(() => {
    if (detailTab === 'trades' && trades.length === 0) {
      api
        .perpTrades(venue, mdInstrument, 20)
        .then(setTrades)
        .catch(() => {});
    } else if (detailTab === 'funding' && funding.length === 0) {
      api
        .perpFunding(venue, mdInstrument, 12)
        .then(setFunding)
        .catch(() => {});
    }
  }, [detailTab, venue, mdInstrument, trades.length, funding.length]);

  const loadData = useCallback(async () => {
    await Promise.all([loadSnapshot(), loadCandles()]);
  }, [loadSnapshot, loadCandles]);

  const refPrice = side === 'buy' ? (snapshot?.bestAsk ?? snapshot?.markPrice) : (snapshot?.bestBid ?? snapshot?.markPrice);
  const effectivePrice = orderType === 'limit' ? Number(price) : (refPrice ?? 0);
  const notional = useMemo(() => {
    const q = Number(quantity);
    if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(effectivePrice) || effectivePrice <= 0) return undefined;
    return q * effectivePrice;
  }, [quantity, effectivePrice]);

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!account || submitting || confirmingRoute || routeReview || needsStatus) return;
    setSubmitError(undefined);
    setFeeBlock(undefined);
    setShortfalls(undefined);
    const q = quantity.trim();
    if (!q || Number(q) <= 0) {
      setSubmitError('Enter a valid quantity');
      return;
    }
    let orderPrice = price.trim();
    if (orderType === 'market') {
      if (!refPrice) {
        setSubmitError('No live price available');
        return;
      }
      // 2% slippage protection for immediate market execution
      const slipped = side === 'buy' ? refPrice * 1.02 : refPrice * 0.98;
      orderPrice = slipped.toPrecision(6);
    } else if (!orderPrice || Number(orderPrice) <= 0) {
      setSubmitError('Enter a valid limit price');
      return;
    }

    setSubmitting(true);
    try {
      if (useSmartRoute) {
        const revision = ticketRevision.current;
        const prepared = await api.perpPrepareRoutedBuy(account.id, {
          asset: baseAsset,
          baseQuantity: q,
          maxPricePerBase: orderPrice,
        });
        if (revision !== ticketRevision.current) return;
        if (prepared.kind === 'review') {
          setRouteReview(prepared);
          return;
        }
        if (prepared.kind === 'shortfall') {
          setShortfalls(prepared.forecasts);
          setSubmitError(prepared.message);
          return;
        }
        if (prepared.kind === 'funding') {
          setSubmitError(`Additional funding required on ${perpVenueLabel(prepared.step.selectedVenue)}.`);
          return;
        }
        toast(`Routed Long ${baseAsset} via ${perpVenueLabel(prepared.selectedVenue)}: ${prepared.result.status}`);
        setQuantity('');
        void loadData();
        return;
      }
      const res = await api.perpOrder(account.id, {
        venue,
        instrument,
        side,
        orderType,
        price: orderPrice,
        quantity: q,
        timeInForce: orderType === 'market' ? 'IOC' : tif,
        postOnly: orderType === 'limit' && tif === 'GTC' ? postOnly : undefined,
        reduceOnly: reduceOnly || undefined,
        leverage,
        marginMode,
      });
      toast(`${side === 'buy' ? 'Long' : 'Short'} ${symbol}: ${res.status}`);
      setQuantity('');
      void loadData();
    } catch (err) {
      if (err instanceof PredictionOrderError && err.code === 'FEE_SETTLEMENT_REQUIRED') {
        setFeeBlock(err);
      } else {
        setSubmitError((err as Error).message);
      }
    } finally {
      setSubmitting(false);
      // The order enables the venue first, so that may have happened even if the order then failed.
      void checkEnabled();
    }
  };

  async function checkRoute(key: string, actionId: string) {
    if (!account || checking) return;
    setChecking(true);
    try {
      const step = await api.perpRoutedBuyStatus(account.id, actionId);
      if (step.id !== actionId || (step.status !== 'done' && step.status !== 'failed')) {
        setSubmitError('Order outcome pending. Check status again before placing another buy.');
        return;
      }
      if (localStorage.getItem(key) !== actionId) return;
      localStorage.removeItem(key);
      setQuantity('');
      if (step.status === 'failed') setSubmitError(step.error || 'The routed buy failed.');
      else {
        setSubmitError(undefined);
        toast(`Routed buy via ${perpVenueLabel(step.selectedVenue)} · ${step.result?.status ?? 'completed'}`);
      }
      void loadData();
    } catch {
      setSubmitError('Could not confirm the previous order. Check its status again.');
    } finally {
      setChecking(false);
    }
  }

  const handleConfirmRoutedBuy = async () => {
    if (!pendingKey || localStorage.getItem(pendingKey)) return;
    if (!account || !routeReview || confirmingRoute || !useSmartRoute || Date.now() >= routeReview.expiresAtMs) return;
    setConfirmingRoute(true);
    setSubmitError(undefined);
    setFeeBlock(undefined);
    try {
      localStorage.setItem(pendingKey, routeReview.actionId);
      const res = await api.perpExecuteRoutedBuy(account.id, routeReview.id);
      localStorage.removeItem(pendingKey);
      toast(`Routed Long ${baseAsset} via ${perpVenueLabel(routeReview.selectedVenue)}: ${res.status}`);
      setRouteReview(undefined);
      setQuantity('');
      void loadData();
    } catch (err) {
      if (err instanceof PredictionOrderError && err.code === 'FEE_SETTLEMENT_REQUIRED') {
        localStorage.removeItem(pendingKey);
        setFeeBlock(err);
      } else if (err instanceof PredictionOrderError && err.code === 'PERP_ROUTE_NOT_SUBMITTED') {
        localStorage.removeItem(pendingKey);
        setSubmitError(err.message);
      } else {
        await checkRoute(pendingKey, routeReview.actionId);
      }
      setRouteReview(undefined);
    } finally {
      setConfirmingRoute(false);
    }
  };

  return (
    <div className="screen">
      <TopBar
        title={symbol}
        onBack={() => navigate('/perps')}
        right={
          <button className="icon-btn" aria-label="Refresh market" onClick={() => void loadData()}>
            <Icon name="refresh" size={16} />
          </button>
        }
      />

      <div className="screen-body stack" style={{ gap: 12, paddingTop: 6 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div>
            <div className="num" style={{ fontSize: 24, fontWeight: 600, letterSpacing: '-0.02em' }}>
              ${fmtPrice(snapshot?.markPrice)}
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              {perpVenueLabel(venue)} · {collateral} · up to {maxLeverage}x
            </div>
          </div>
          <div style={{ textAlign: 'right', fontSize: 12 }} className="num">
            <div className="muted">Funding</div>
            <div style={{ color: (snapshot?.fundingRate ?? 0) >= 0 ? 'var(--pos)' : 'var(--neg)', fontWeight: 600 }}>
              {fmtFunding(snapshot?.fundingRate)}
            </div>
          </div>
        </div>

        {/* A snapshot that couldn't be fetched (rate limit) doesn't matter once the stream has the book. */}
        <ErrorNote error={liveBook ? undefined : error} />

        {loading && !snapshot ? (
          <div className="center" style={{ padding: 24 }}>
            <Spinner size={22} />
          </div>
        ) : (
          <>
            {/* Compact Sparkline Chart */}
            <div
              style={{
                padding: 10,
                borderRadius: 'var(--radius-m)',
                background: 'var(--surface)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <span className="muted" style={{ fontSize: 11 }}>
                  Oracle ${fmtPrice(snapshot?.oraclePrice)} · OI{' '}
                  {snapshot?.openInterest !== undefined
                    ? snapshot.openInterest.toLocaleString('en-US', { maximumFractionDigits: 1 })
                    : '—'}
                </span>
                <div style={{ display: 'flex', gap: 4 }}>
                  {(['15m', '1h', '4h', '1d'] as Interval[]).map((iv) => (
                    <button
                      key={iv}
                      type="button"
                      className="chip"
                      style={{
                        padding: '2px 6px',
                        fontSize: 11,
                        ...(interval === iv
                          ? { background: 'var(--surface-3)', borderColor: 'var(--dim)', color: 'var(--ink)' }
                          : {}),
                      }}
                      onClick={() => setInterval(iv)}
                    >
                      {iv}
                    </button>
                  ))}
                </div>
              </div>
              <MiniCandleChart candles={candles} />
            </div>

            {/* Order Ticket */}
            <form
              onSubmit={handlePlaceOrder}
              className="stack"
              style={{
                gap: 10,
                padding: 12,
                borderRadius: 'var(--radius-m)',
                background: 'var(--surface)',
                border: '1px solid var(--line)',
              }}
            >
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 1fr',
                  gap: 4,
                  padding: 3,
                  borderRadius: 'var(--radius-m)',
                  background: 'var(--bg)',
                  border: '1px solid var(--line)',
                }}
              >
                <button
                  type="button"
                  style={{
                    background: side === 'buy' ? 'var(--yes-soft)' : 'transparent',
                    color: side === 'buy' ? 'var(--yes-ink)' : 'var(--muted)',
                    border: side === 'buy' ? '1px solid rgba(106, 168, 132, 0.35)' : '1px solid transparent',
                    borderRadius: 'var(--radius-s)',
                    padding: '7px 0',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                  onClick={() => setSide('buy')}
                >
                  Long
                </button>
                <button
                  type="button"
                  style={{
                    background: side === 'sell' ? 'var(--no-soft)' : 'transparent',
                    color: side === 'sell' ? 'var(--no-ink)' : 'var(--muted)',
                    border: side === 'sell' ? '1px solid rgba(192, 113, 106, 0.35)' : '1px solid transparent',
                    borderRadius: 'var(--radius-s)',
                    padding: '7px 0',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                  onClick={() => setSide('sell')}
                >
                  Short
                </button>
              </div>

              <div style={{ display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', gap: 4 }}>
                  {(['market', 'limit'] as PerpOrderType[]).map((t) => (
                    <button
                      key={t}
                      type="button"
                      className="chip"
                      style={
                        orderType === t
                          ? { background: 'var(--surface-3)', borderColor: 'var(--dim)', color: 'var(--ink)' }
                          : undefined
                      }
                      onClick={() => {
                        setOrderType(t);
                        if (t === 'limit' && !price && refPrice) setPrice(String(refPrice));
                      }}
                    >
                      {t === 'market' ? 'Market' : 'Limit'}
                    </button>
                  ))}
                </div>
                {!useSmartRoute && (
                  <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                    {!isolatedOnly && (
                      <button
                        type="button"
                        className="chip"
                        onClick={() => setMarginMode((m) => (m === 'cross' ? 'isolated' : 'cross'))}
                      >
                        {marginMode === 'cross' ? 'Cross' : 'Isolated'}
                      </button>
                    )}
                    <span className="chip num" style={{ color: 'var(--ink-2)' }}>
                      {leverage}x
                    </span>
                  </div>
                )}
              </div>

              {useSmartRoute ? (
                <div className="notice">
                  Uses the selected venue’s existing leverage and margin settings. Staging can trade real funds.
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="muted" style={{ fontSize: 11 }}>
                    Leverage
                  </span>
                  <input
                    type="range"
                    min={1}
                    max={maxLeverage}
                    value={leverage}
                    onChange={(e) => setLeverage(Number(e.target.value))}
                    style={{ flex: 1, accentColor: 'var(--accent)' }}
                  />
                  <span className="num" style={{ fontSize: 12, width: 32, textAlign: 'right' }}>
                    {leverage}x
                  </span>
                </div>
              )}

              {orderType === 'limit' && (
                <Field label="Limit price (USD)" htmlFor="perp-price">
                  <input
                    id="perp-price"
                    className="input num"
                    inputMode="decimal"
                    placeholder={refPrice ? String(refPrice) : '0.00'}
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                  />
                </Field>
              )}

              <Field label={`Size (${symbol.split('-')[0]})`} htmlFor="perp-qty">
                <input
                  id="perp-qty"
                  className="input num"
                  inputMode="decimal"
                  placeholder="0.01"
                  value={quantity}
                  onChange={(e) => setQuantity(e.target.value)}
                />
              </Field>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} />
                  <span className="muted">Reduce only</span>
                </label>
                {orderType === 'limit' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
                      <input type="checkbox" checked={postOnly} onChange={(e) => setPostOnly(e.target.checked)} />
                      <span className="muted">Post only</span>
                    </label>
                    <select
                      className="chip"
                      value={tif}
                      onChange={(e) => setTif(e.target.value as PerpTimeInForce)}
                      aria-label="Time in force"
                    >
                      <option value="GTC">GTC</option>
                      <option value="IOC">IOC</option>
                      {venue === 'polymarket_perps' && <option value="FOK">FOK</option>}
                    </select>
                  </div>
                )}
              </div>

              {!useSmartRoute && notional !== undefined && (
                <div className="muted num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span>Est. notional</span>
                  <span>
                    ${notional.toLocaleString('en-US', { maximumFractionDigits: 2 })} (margin ~ $
                    {(notional / leverage).toLocaleString('en-US', { maximumFractionDigits: 2 })})
                  </span>
                </div>
              )}

              {canSmartRoute && (
                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }} data-testid="perp-route-mode">
                  <button
                    type="button"
                    className="chip"
                    style={
                      !smartRoute ? { background: 'var(--surface-3)', borderColor: 'var(--dim)', color: 'var(--ink)' } : undefined
                    }
                    onClick={() => setSmartRoute(false)}
                  >
                    Direct · {perpVenueLabel(venue)}
                  </button>
                  <button
                    type="button"
                    className="chip"
                    style={
                      smartRoute ? { background: 'var(--surface-3)', borderColor: 'var(--dim)', color: 'var(--ink)' } : undefined
                    }
                    onClick={() => setSmartRoute(true)}
                    data-testid="perp-smart-route-toggle"
                  >
                    Smart Route (Staging)
                  </button>
                </div>
              )}

              {match?.routable && (quotingRoute || routeQuote) && (
                <div className="panel stack" style={{ gap: 4, padding: 8, fontSize: 12 }} data-testid="perp-route-compare">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="muted">Cross-venue compare</span>
                    {quotingRoute ? (
                      <Spinner size={12} />
                    ) : (
                      routeQuote && (
                        <strong data-testid="perp-route-best">
                          Best:{' '}
                          {routeQuote.best_venue_with_fees
                            ? perpVenueLabel(routeQuote.best_venue_with_fees)
                            : routeQuote.best_venue
                              ? perpVenueLabel(routeQuote.best_venue)
                              : 'Unavailable'}
                        </strong>
                      )
                    )}
                  </div>
                  {routeQuote?.quotes.map((leg) => (
                    <div key={leg.venue} className="num" style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span className="muted">{perpVenueLabel(leg.venue)}</span>
                      <span>
                        VWAP ${fmtPrice(Number(leg.vwap_usd))}
                        {leg.taker_fee_usd ? ` · fee $${Number(leg.taker_fee_usd).toFixed(4)}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {routeReview && (
                <div className="panel stack" style={{ gap: 6, padding: 10, fontSize: 12 }} data-testid="perp-route-review">
                  <div style={{ fontWeight: 600 }}>Review routed buy</div>
                  <div className="kv">
                    <span>Immediate or cancel</span>
                    <strong>
                      {routeReview.baseQuantity} {baseAsset}
                    </strong>
                  </div>
                  <div className="kv">
                    <span>Max. notional before fees</span>
                    <strong>
                      $
                      {(Number(routeReview.baseQuantity) * Number(routeReview.signedPrice)).toLocaleString('en-US', {
                        maximumFractionDigits: 6,
                      })}
                    </strong>
                  </div>
                  <div className="kv">
                    <span>Selected venue</span>
                    <span data-testid="perp-route-selected">{perpVenueLabel(routeReview.selectedVenue)}</span>
                  </div>
                  <div className="kv">
                    <span>Instrument</span>
                    <span className="num">{routeReview.instrument}</span>
                  </div>
                  <div className="kv">
                    <span>Limit / cap</span>
                    <span className="num">
                      ${fmtPrice(Number(routeReview.signedPrice))} (max ${fmtPrice(Number(routeReview.maxPricePerBase))})
                    </span>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <Button
                      type="button"
                      variant="secondary"
                      style={{ flex: 1 }}
                      onClick={() => setRouteReview(undefined)}
                      disabled={confirmingRoute}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      style={{ flex: 1 }}
                      loading={confirmingRoute}
                      onClick={() => void handleConfirmRoutedBuy()}
                      data-testid="perp-route-confirm"
                    >
                      Confirm routed buy
                    </Button>
                  </div>
                </div>
              )}

              {shortfalls && shortfalls.length > 0 && (
                <div className="notice stack" style={{ gap: 4, fontSize: 12 }} data-testid="perp-route-shortfalls">
                  <strong>Margin shortfall by venue</strong>
                  {shortfalls.map((f) => (
                    <div key={f.venue} className="num">
                      {perpVenueLabel(f.venue)}: need {f.margin.shortfall} {f.margin.collateral_asset} more (avail{' '}
                      {f.margin.available} / req {f.margin.required})
                    </div>
                  ))}
                </div>
              )}

              {feeBlock && account && (
                <FeeBlockedNotice accountId={account.id} error={feeBlock} onSettled={() => setFeeBlock(undefined)} />
              )}

              <ErrorNote error={submitError} />

              {enabled === false && !useSmartRoute && (
                <div className="notice info" style={{ fontSize: 12 }} data-testid="perp-first-order">
                  {venue === 'polymarket_perps'
                    ? `Your first order also turns on ${perpVenueLabel(venue)} for this wallet: one extra signature, no gas. It lasts 7 days, then your next order renews it.`
                    : `Your first order also turns on ${perpVenueLabel(venue)} trading for this wallet.`}
                </div>
              )}

              {needsStatus && pendingKey && pendingId && !confirmingRoute && (
                <div className="notice stack">
                  <span>A previous routed buy may have filled. Check it before buying again.</span>
                  <small style={{ overflowWrap: 'anywhere' }}>Action {pendingId}</small>
                  <Button type="button" loading={checking} onClick={() => void checkRoute(pendingKey, pendingId)}>
                    Check order status
                  </Button>
                </div>
              )}
              {!routeReview && !needsStatus && (
                <Button type="submit" block loading={submitting} disabled={!quantity}>
                  {useSmartRoute ? `Preview Smart Route (${baseAsset})` : side === 'buy' ? `Long ${symbol}` : `Short ${symbol}`}
                </Button>
              )}
            </form>

            {/* Book / Trades / Funding Tabs */}
            <div className="tabs" role="tablist">
              {(['book', 'trades', 'funding'] as DetailTab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={detailTab === t}
                  className={detailTab === t ? 'active' : ''}
                  onClick={() => setDetailTab(t)}
                >
                  {t === 'book' ? 'Orderbook' : t === 'trades' ? 'Trades' : 'Funding'}
                </button>
              ))}
            </div>

            {detailTab === 'book' && (
              <div className="row small" style={{ gap: 6 }} role="status" data-testid="perp-feed" data-status={feed}>
                <span className={`live-dot ${feed}`} aria-hidden="true" />
                <span className="muted">
                  {feed === 'live'
                    ? 'Live order book'
                    : feed === 'waiting'
                      ? 'Order book delayed'
                      : feed === 'offline'
                        ? 'Order book offline. Reconnecting…'
                        : 'Connecting to the live order book…'}
                </span>
              </div>
            )}
            {detailTab === 'book' && (
              <div
                style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 12 }}
                className="num"
                data-testid="perp-book"
              >
                <div>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                    Bids
                  </div>
                  {(snapshot?.bids ?? []).slice(0, 8).map((l, i) => (
                    <div
                      key={i}
                      style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', cursor: 'pointer' }}
                      onClick={() => {
                        setOrderType('limit');
                        setPrice(String(l.price));
                      }}
                    >
                      <span style={{ color: 'var(--yes-ink)' }}>{fmtPrice(l.price)}</span>
                      <span className="muted">{l.quantity}</span>
                    </div>
                  ))}
                </div>
                <div>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                    Asks
                  </div>
                  {(snapshot?.asks ?? []).slice(0, 8).map((l, i) => (
                    <div
                      key={i}
                      style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', cursor: 'pointer' }}
                      onClick={() => {
                        setOrderType('limit');
                        setPrice(String(l.price));
                      }}
                    >
                      <span style={{ color: 'var(--no-ink)' }}>{fmtPrice(l.price)}</span>
                      <span className="muted">{l.quantity}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {detailTab === 'trades' && (
              <div className="stack num" style={{ gap: 4, fontSize: 12 }}>
                {trades.slice(0, 15).map((t) => (
                  <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span
                      style={{ color: t.side === 'buy' ? 'var(--yes-ink)' : t.side === 'sell' ? 'var(--no-ink)' : 'var(--ink)' }}
                    >
                      ${fmtPrice(t.price)}
                    </span>
                    <span>{t.quantity}</span>
                    <span className="muted">
                      {new Date(t.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                  </div>
                ))}
                {!trades.length && <div className="muted">No recent trades.</div>}
              </div>
            )}

            {detailTab === 'funding' && (
              <div className="stack num" style={{ gap: 4, fontSize: 12 }}>
                {funding.slice(0, 12).map((f, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span className="muted">
                      {new Date(f.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                    </span>
                    <span style={{ color: f.rate >= 0 ? 'var(--yes-ink)' : 'var(--no-ink)' }}>{fmtFunding(f.rate)}</span>
                  </div>
                ))}
                {!funding.length && <div className="muted">No funding history.</div>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function MiniCandleChart({ candles }: { candles: PerpCandle[] }) {
  if (candles.length < 2) {
    return (
      <div
        className="muted"
        style={{ height: 64, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12 }}
      >
        No candle history
      </div>
    );
  }
  const w = 300;
  const h = 64;
  const closes = candles.map((c) => c.close);
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const span = max - min || 1;
  const pts = closes
    .map((v, i) => {
      const x = (i / (closes.length - 1)) * w;
      const y = h - 4 - ((v - min) / span) * (h - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const up = closes[closes.length - 1] >= closes[0];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 64, display: 'block' }} aria-hidden="true">
      <polyline fill="none" stroke={up ? 'var(--pos)' : 'var(--neg)'} strokeWidth="1.5" strokeLinejoin="round" points={pts} />
    </svg>
  );
}
