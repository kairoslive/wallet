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
import { fmtFunding, fmtPrice, fmtSize } from '../lib/perpFormat';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { AssetMark } from '../components/PerpMarkets';
import { PerpChart } from '../components/PerpChart';
import { Button, ErrorNote, Spinner, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { usePerpStream } from '../components/usePerpStream';

type Interval = '15m' | '1h' | '4h' | '1d';
type DetailTab = 'chart' | 'book' | 'trades' | 'funding';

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
  const [candles, setCandles] = useState<PerpCandle[]>();
  const [historyVersion, setHistoryVersion] = useState(0);
  const [interval, setInterval] = useState<Interval>('1h');
  const [detailTab, setDetailTab] = useState<DetailTab>('chart');
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.('(min-width: 800px)');
    if (!media) return;
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const selectedTab = wide && detailTab === 'chart' ? 'book' : detailTab;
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

  const candleRequest = useRef(0);
  const sizeInput = useRef<HTMLInputElement>(null);
  const loadCandles = useCallback(async () => {
    const request = ++candleRequest.current;
    setCandles(undefined);
    try {
      const rows = await api.perpCandles(venue, mdInstrument, { interval, limit: 48 });
      if (request === candleRequest.current) {
        setCandles(rows.filter((c) => c.low > 0 && c.low <= Math.min(c.open, c.close) && c.high >= Math.max(c.open, c.close)));
      }
    } catch {
      if (request === candleRequest.current) setCandles([]);
    }
  }, [venue, mdInstrument, interval]);

  useEffect(() => {
    setLoading(true);
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    void loadCandles();
  }, [loadCandles]);

  const loadData = useCallback(async () => {
    setHistoryVersion((v) => v + 1);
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
    if (!q || !Number.isFinite(Number(q)) || Number(q) <= 0) {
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
    } else if (!orderPrice || !Number.isFinite(Number(orderPrice)) || Number(orderPrice) <= 0) {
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

  const marketTabs = (
    <div className="tabs wallet-tabs" role="tablist" aria-label="Market data">
      {(['chart', 'book', 'trades', 'funding'] as const)
        .filter((t) => !wide || t !== 'chart')
        .map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={selectedTab === t}
            className={selectedTab === t ? 'active' : ''}
            onClick={() => setDetailTab(t)}
          >
            {t === 'chart' ? 'Chart' : t === 'book' ? 'Order book' : t === 'trades' ? 'Trades' : 'Funding'}
          </button>
        ))}
    </div>
  );
  const bids = snapshot?.bids.slice(0, 8) ?? [];
  const asks = snapshot?.asks.slice(0, 8) ?? [];
  const maxDepth = Math.max(...[...bids, ...asks].map((level) => level.quantity), 0);
  return (
    <div className="screen perps perp-market">
      <TopBar
        title={
          <span className="perp-line">
            <AssetMark asset={baseAsset} />
            <span className="ellipsis">
              {symbol}
              <small>
                {perpVenueLabel(venue)} · {collateral}
              </small>
            </span>
          </span>
        }
        onBack={() => navigate('/perps')}
        right={
          <button className="icon-btn" aria-label="Refresh market" onClick={() => void loadData()}>
            <Icon name="refresh" size={16} />
          </button>
        }
      />
      <div className="screen-body perp-workspace">
        <section className="perp-data">
          <div className="perp-line perp-quote num">
            <div>
              <span className="label">Mark price</span>
              <div className="perp-equity">{snapshot?.markPrice != null ? '$' + fmtPrice(snapshot.markPrice) : '—'}</div>
            </div>
            <div>
              <span className="label">Funding</span>
              <div className={snapshot?.fundingRate == null ? 'ink2' : snapshot.fundingRate >= 0 ? 'pos' : 'neg'}>
                {fmtFunding(snapshot?.fundingRate)}
              </div>
            </div>
          </div>
          <ErrorNote error={liveBook ? undefined : error} />
          {!wide && marketTabs}
          {(wide || selectedTab === 'chart') && (
            <>
              <PerpChart key={interval} candles={candles} />
              <div className="perp-line perp-chart-controls">
                <div className="wallet-switch" role="group" aria-label="Candle interval">
                  {(['15m', '1h', '4h', '1d'] as const).map((iv) => (
                    <button key={iv} type="button" aria-pressed={interval === iv} onClick={() => setInterval(iv)}>
                      {iv}
                    </button>
                  ))}
                </div>
                <div className="perp-oracle num">
                  Oracle {snapshot?.oraclePrice != null ? '$' + fmtPrice(snapshot.oraclePrice) : '—'}
                  <br />
                  <span title="Open interest">
                    OI {snapshot?.openInterest?.toLocaleString('en-US', { maximumFractionDigits: 1 }) ?? '—'}
                  </span>
                </div>
              </div>
            </>
          )}
          {wide && marketTabs}
          {selectedTab === 'book' && (
            <div className="row small perp-feed" role="status" data-testid="perp-feed" data-status={feed}>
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

          {selectedTab === 'book' && (
            <div className="perp-book num" data-testid="perp-book">
              {[bids, asks].map((levels, index) => (
                <div key={index}>
                  <div className="perp-line label">
                    <span>{index ? 'Asks' : 'Bids'}</span>
                    <span>Size</span>
                  </div>
                  {!levels.length && <span className="ink2">—</span>}
                  {levels.map((level, i) => (
                    <button
                      type="button"
                      key={i}
                      className="perp-line"
                      aria-label={`Set limit price to ${level.price}, ${index ? 'ask' : 'bid'} size ${level.quantity}`}
                      onClick={() => {
                        setOrderType('limit');
                        setPrice(String(level.price));
                        sizeInput.current?.focus();
                      }}
                    >
                      <span className="perp-depth" style={{ width: (maxDepth ? (level.quantity / maxDepth) * 100 : 0) + '%' }} />
                      <span className={index ? 'neg' : 'pos'}>{fmtPrice(level.price)}</span>
                      <span title={String(level.quantity)}>{fmtSize(level.quantity)}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          )}
          {(selectedTab === 'trades' || selectedTab === 'funding') && (
            <MarketHistory key={selectedTab + historyVersion} tab={selectedTab} venue={venue} instrument={mdInstrument} />
          )}
        </section>
        {loading && !snapshot ? (
          <div className="center perp-loading">
            <Spinner />
          </div>
        ) : (
          <form onSubmit={handlePlaceOrder} className="stack perp-ticket" data-side={side}>
            <div className="wallet-switch perp-side" role="group" aria-label="Side">
              {(['buy', 'sell'] as const).map((direction) => (
                <button type="button" key={direction} aria-pressed={side === direction} onClick={() => setSide(direction)}>
                  <Icon name="perps" size={16} />
                  {direction === 'buy' ? 'Long' : 'Short'}
                </button>
              ))}
            </div>
            <div className="perp-line">
              <div className="wallet-switch" role="group" aria-label="Order type">
                {(['market', 'limit'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={orderType === t}
                    onClick={() => {
                      setOrderType(t);
                      if (t === 'limit' && !price && refPrice) setPrice(String(refPrice));
                    }}
                  >
                    {t === 'market' ? 'Market' : 'Limit'}
                  </button>
                ))}
              </div>
              {!useSmartRoute &&
                (isolatedOnly ? (
                  <span className="small ink2">Isolated only</span>
                ) : (
                  <select
                    aria-label="Margin mode"
                    className="chip"
                    value={marginMode}
                    onChange={(e) => setMarginMode(e.target.value as PerpMarginMode)}
                  >
                    <option value="cross">Cross</option>
                    <option value="isolated">Isolated</option>
                  </select>
                ))}
            </div>
            {useSmartRoute ? (
              <div className="notice">
                Uses the selected venue’s existing leverage and margin settings. Staging can trade real funds.
              </div>
            ) : (
              <label className="perp-line perp-leverage">
                Leverage
                <input
                  type="range"
                  min={1}
                  max={maxLeverage}
                  value={leverage}
                  aria-label="Leverage"
                  aria-valuetext={leverage + 'x'}
                  onChange={(e) => setLeverage(Number(e.target.value))}
                />
                <strong className="num">{leverage}x</strong>
                <span>Max {maxLeverage}x</span>
              </label>
            )}
            {orderType === 'limit' && (
              <label className="perp-input">
                Limit price (USD)
                <input
                  id="perp-price"
                  className="num"
                  inputMode="decimal"
                  placeholder={refPrice ? String(refPrice) : '0.00'}
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                />
              </label>
            )}
            <label className="perp-input">
              Size ({baseAsset})
              <input
                ref={sizeInput}
                id="perp-qty"
                className="num"
                inputMode="decimal"
                placeholder="0.01"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </label>
            <div className="perp-line perp-options">
              <label>
                <input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} />
                Reduce only
              </label>
              {orderType === 'limit' && (
                <>
                  <label>
                    <input
                      type="checkbox"
                      disabled={tif !== 'GTC'}
                      checked={postOnly && tif === 'GTC'}
                      onChange={(e) => setPostOnly(e.target.checked)}
                    />
                    Post only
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
                </>
              )}
            </div>
            {!useSmartRoute && notional !== undefined && (
              <div className="perp-stats">
                <span>
                  Est. notional <strong>${notional.toLocaleString('en-US', { maximumFractionDigits: 2 })}</strong>
                </span>
                <span>
                  Est. margin <strong>${(notional / leverage).toLocaleString('en-US', { maximumFractionDigits: 2 })}</strong>
                </span>
              </div>
            )}
            {canSmartRoute && (
              <div className="wallet-switch" data-testid="perp-route-mode">
                <button type="button" aria-pressed={!smartRoute} onClick={() => setSmartRoute(false)}>
                  Direct · {perpVenueLabel(venue)}
                </button>
                <button
                  type="button"
                  aria-pressed={smartRoute}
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
              <Button type="submit" block loading={submitting} disabled={notional === undefined}>
                {useSmartRoute ? `Preview Smart Route (${baseAsset})` : side === 'buy' ? `Long ${symbol}` : `Short ${symbol}`}
              </Button>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

function MarketHistory({ tab, venue, instrument }: { tab: 'trades' | 'funding'; venue: PerpVenue; instrument: string }) {
  const [rows, setRows] = useState<(PerpTrade | PerpFundingPoint)[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    const request = tab === 'trades' ? api.perpTrades(venue, instrument, 15) : api.perpFunding(venue, instrument, 12);
    request
      .then((data) => {
        if (active) setRows(data);
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [tab, venue, instrument]);
  if (error) return <ErrorNote error={error} />;
  if (!rows)
    return (
      <div className="center perp-loading">
        <Spinner />
      </div>
    );
  if (!rows.length) return <div className="ink2 small">{tab === 'trades' ? 'No recent trades.' : 'No funding history.'}</div>;
  return (
    <div className="perp-history num small">
      <div className="perp-line label">
        {tab === 'trades' ? (
          <>
            <span>Price</span>
            <span>Size</span>
            <span>Time</span>
          </>
        ) : (
          <>
            <span>Time</span>
            <span>Rate</span>
          </>
        )}
      </div>
      {rows.map((row, i) =>
        'rate' in row ? (
          <div className="perp-line" key={i}>
            <span>
              {new Date(row.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </span>
            <span className={row.rate >= 0 ? 'pos' : 'neg'}>{fmtFunding(row.rate)}</span>
          </div>
        ) : (
          <div className="perp-line" key={row.id}>
            <span className={row.side === 'buy' ? 'pos' : row.side === 'sell' ? 'neg' : ''}>${fmtPrice(row.price)}</span>
            <span title={String(row.quantity)}>{fmtSize(row.quantity)}</span>
            <span className="ink2">
              {new Date(row.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            </span>
          </div>
        ),
      )}
    </div>
  );
}
