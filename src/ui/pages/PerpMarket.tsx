import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  PerpCandle,
  PerpFundingPoint,
  PerpMarginMode,
  PerpOrderType,
  PerpSide,
  PerpSnapshot,
  PerpTimeInForce,
  PerpTrade,
  PerpVenue,
} from '../../core/perps/types';
import { isPerpVenue, perpVenueLabel } from '../../core/perps/types';
import { withLivePerp } from '../../core/perps/stream';
import { isPerpNotSetUp } from '../../core/perps/setup';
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
  const { account, toast } = useWallet();
  const route = useRoute();
  const rawVenue = route.query.get('venue') ?? 'hyperliquid_perps';
  const venue: PerpVenue = isPerpVenue(rawVenue) ? rawVenue : 'hyperliquid_perps';
  const instrument = route.query.get('instrument') ?? 'BTC';
  const mdInstrument = route.query.get('mdInstrument') || instrument;
  const symbol = route.query.get('symbol') || instrument;
  const maxLeverage = Number(route.query.get('maxLeverage')) || 20;
  const isolatedOnly = route.query.get('isolatedOnly') === '1';
  const collateral = route.query.get('collateral') || 'USDC';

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
  /** Whether this wallet has the venue enabled; unknown until Kairos answers. The first order enables it. */
  const [enabled, setEnabled] = useState<boolean>();

  const accountId = account?.id;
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
    if (!account) return;
    setSubmitError(undefined);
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
      setSubmitError((err as Error).message);
    } finally {
      setSubmitting(false);
      // The order enables the venue first, so that may have happened even if the order then failed.
      void checkEnabled();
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
              </div>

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

              {notional !== undefined && (
                <div className="muted num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span>Est. notional</span>
                  <span>
                    ${notional.toLocaleString('en-US', { maximumFractionDigits: 2 })} (margin ~ $
                    {(notional / leverage).toLocaleString('en-US', { maximumFractionDigits: 2 })})
                  </span>
                </div>
              )}

              <ErrorNote error={submitError} />

              {enabled === false && (
                <div className="notice info" style={{ fontSize: 12 }} data-testid="perp-first-order">
                  {venue === 'polymarket_perps'
                    ? `Your first order also turns on ${perpVenueLabel(venue)} for this wallet: one extra signature, no gas. It lasts 7 days, then your next order renews it.`
                    : `Your first order also turns on ${perpVenueLabel(venue)} trading for this wallet.`}
                </div>
              )}

              <Button type="submit" block loading={submitting} disabled={!quantity}>
                {side === 'buy' ? `Long ${symbol}` : `Short ${symbol}`}
              </Button>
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
