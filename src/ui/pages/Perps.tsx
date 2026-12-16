import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PerpInstrument, PerpOrderRow, PerpPortfolio, PerpVenue } from '../../core/perps/types';
import { PERP_VENUES, perpVenueLabel } from '../../core/perps/types';
import { isPerpNotSetUp } from '../../core/perps/setup';
import { api } from '../lib/api';
import { fmtPrice } from '../lib/perpFormat';
import { navigate } from '../lib/router';
import { useWallet } from '../lib/store';
import { Button, Empty, ErrorNote, Field, Sheet, Spinner, TopBar } from '../components/ui';
import { PerpMarkets } from '../components/PerpMarkets';
import { Icon } from '../components/Icon';
import { HyperliquidDepositSheet, HyperliquidWithdrawSheet } from './Predict';

type VenueFilter = 'all' | PerpVenue;
type Tab = 'markets' | 'positions' | 'orders';

const WORKING_STATUSES = new Set(['pending', 'submitted', 'open', 'partially_filled', 'unknown']);

function fmtUsd(v: string | number | null | undefined, price = false): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  if (price) return '$' + fmtPrice(n);
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
}

export function Perps() {
  const { account, toast } = useWallet();
  const [venueFilter, setVenueFilter] = useState<VenueFilter>('all');
  const [tab, setTab] = useState<Tab>('markets');
  const [search, setSearch] = useState('');
  const [instruments, setInstruments] = useState<PerpInstrument[]>([]);
  const [loadingInstruments, setLoadingInstruments] = useState(true);
  const [instrumentsError, setInstrumentsError] = useState<string>();

  const activeVenue: PerpVenue = venueFilter === 'all' ? 'hyperliquid_perps' : venueFilter;
  const [portfolio, setPortfolio] = useState<PerpPortfolio | null>(null);
  const [orders, setOrders] = useState<PerpOrderRow[]>([]);
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [accountError, setAccountError] = useState<string>();
  const [needsSetup, setNeedsSetup] = useState(false);
  const [busyAction, setBusyAction] = useState<string>();
  const [transferSheet, setTransferSheet] = useState<'deposit' | 'withdraw'>();
  const [transferAmount, setTransferAmount] = useState('');
  const [hlSheet, setHlSheet] = useState<'deposit' | 'withdraw'>();

  const [revision, setRevision] = useState(0);
  const accountRequest = useRef(0);
  const isMarkets = tab === 'markets';
  useEffect(() => {
    if (!isMarkets) return;
    let active = true;
    setLoadingInstruments(true);
    setInstrumentsError(undefined);
    api
      .perpInstruments(venueFilter === 'all' ? undefined : venueFilter)
      .then((list) => {
        if (active) setInstruments(list);
      })
      .catch((e: Error) => {
        if (active) setInstrumentsError(e.message);
      })
      .finally(() => {
        if (active) setLoadingInstruments(false);
      });
    return () => {
      active = false;
    };
  }, [isMarkets, venueFilter, revision]);

  const loadAccount = useCallback(async () => {
    if (!account) return;
    const request = ++accountRequest.current;
    setLoadingAccount(true);
    setAccountError(undefined);
    setNeedsSetup(false);
    try {
      const [p, o] = await Promise.all([
        api.perpPortfolio(account.id, activeVenue),
        api.perpOrders(account.id, activeVenue, false),
      ]);
      if (request !== accountRequest.current) return;
      setPortfolio(p);
      setOrders(o);
    } catch (e) {
      if (request !== accountRequest.current) return;
      if (isPerpNotSetUp(e)) {
        setNeedsSetup(true);
      } else {
        setAccountError((e as Error).message);
      }
      setPortfolio(null);
      setOrders([]);
    } finally {
      if (request === accountRequest.current) setLoadingAccount(false);
    }
  }, [account, activeVenue]);

  useEffect(() => {
    if (!isMarkets) void loadAccount();
    else accountRequest.current++;
  }, [isMarkets, loadAccount, revision]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return instruments;
    return instruments.filter(
      (i) =>
        i.displaySymbol.toLowerCase().includes(q) ||
        i.baseAsset.toLowerCase().includes(q) ||
        i.collateralAsset.toLowerCase().includes(q) ||
        i.venueInstrumentId.toLowerCase().includes(q),
    );
  }, [instruments, search]);

  const handleSetup = async (venue: PerpVenue) => {
    if (!account) return;
    setBusyAction('setup');
    try {
      await api.perpSetup(account.id, venue);
      toast(`${perpVenueLabel(venue)} enabled`);
      setNeedsSetup(false);
      await loadAccount();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyAction(undefined);
    }
  };

  const handleCancel = async (order: PerpOrderRow) => {
    if (!account) return;
    setBusyAction(`cancel:${order.client_order_id}`);
    try {
      const venue = (order.venue ?? activeVenue) as PerpVenue;
      await api.perpCancel(account.id, venue, order.client_order_id);
      toast('Order cancelled');
      await loadAccount();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyAction(undefined);
    }
  };

  const handleClosePosition = async (instrument: string, qtyStr: string, venue: PerpVenue) => {
    if (!account) return;
    const qty = Number(qtyStr);
    if (!Number.isFinite(qty) || qty === 0) return;
    setBusyAction(`close:${instrument}`);
    try {
      const side = qty > 0 ? 'sell' : 'buy';
      const snap = await api.perpSnapshot(venue, instrument, 5);
      const ref = side === 'sell' ? (snap.bestBid ?? snap.markPrice) : (snap.bestAsk ?? snap.markPrice);
      if (!ref) throw new Error('No live price available to close position');
      const slippagePrice = side === 'sell' ? ref * 0.97 : ref * 1.03;
      await api.perpOrder(account.id, {
        venue,
        instrument,
        side,
        orderType: 'market',
        quantity: String(Math.abs(qty)),
        price: slippagePrice.toPrecision(6),
        reduceOnly: true,
        timeInForce: 'IOC',
      });
      toast(`Closed ${instrument}`);
      await loadAccount();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyAction(undefined);
    }
  };

  const handleTransfer = async () => {
    if (!account || !transferSheet) return;
    const amt = transferAmount.trim();
    if (!(Number(amt) > 0) || !Number.isFinite(Number(amt))) return;
    setBusyAction(transferSheet);
    try {
      if (transferSheet === 'deposit') {
        await api.perpDeposit(account.id, amt);
        toast(`Deposited ${amt} pUSD to Polymarket Perps`);
      } else {
        await api.perpWithdraw(account.id, amt);
        toast(`Withdrew ${amt} pUSD from Polymarket Perps`);
      }
      setTransferSheet(undefined);
      setTransferAmount('');
      await loadAccount();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusyAction(undefined);
    }
  };

  const venues: VenueFilter[] = isMarkets ? ['all', ...PERP_VENUES] : [...PERP_VENUES];
  const selected = isMarkets ? venueFilter : activeVenue;
  const positions = portfolio?.positions ?? [];
  const margin = portfolio?.account;
  const transfer = (kind: 'deposit' | 'withdraw') => {
    if (activeVenue === 'hyperliquid_perps') setHlSheet(kind);
    else {
      setTransferAmount('');
      setTransferSheet(kind);
    }
  };
  return (
    <div className="screen perps">
      <TopBar
        title="Perpetuals"
        onBack={() => navigate('/')}
        right={
          <button
            className="icon-btn"
            aria-label="Refresh perpetuals"
            disabled={isMarkets ? loadingInstruments : loadingAccount || !!busyAction}
            onClick={() => setRevision((r) => r + 1)}
          >
            <Icon name="refresh" size={16} />
          </button>
        }
      />
      <div className="tabs wallet-tabs" role="tablist" aria-label="Perpetuals">
        {(['markets', 'positions', 'orders'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={tab === t ? 'active' : ''}
            disabled={!!busyAction}
            onClick={() => setTab(t)}
          >
            {t === 'markets' ? 'Markets' : t === 'positions' ? 'Positions' : 'Orders'}
          </button>
        ))}
      </div>
      <div className="perp-filters">
        {isMarkets && (
          <div className="wallet-search">
            <Icon name="search" size={16} />
            <input
              aria-label="Search markets"
              placeholder="Search symbol or collateral"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button className="icon-btn" aria-label="Clear search" onClick={() => setSearch('')}>
                <Icon name="close" size={15} />
              </button>
            )}
          </div>
        )}
        <div className="wallet-switch" role="group" aria-label="Venue">
          {venues.map((v) => (
            <button key={v} disabled={!!busyAction} aria-pressed={selected === v} onClick={() => setVenueFilter(v)}>
              {v === 'all' ? 'All venues' : perpVenueLabel(v)}
            </button>
          ))}
        </div>
      </div>
      {isMarkets ? (
        loadingInstruments ? (
          <Loading />
        ) : instrumentsError ? (
          <div className="screen-body">
            <ErrorNote error={instrumentsError} />
          </div>
        ) : (
          <PerpMarkets
            instruments={filtered}
            clear={() => {
              setSearch('');
              setVenueFilter('all');
            }}
          />
        )
      ) : loadingAccount ? (
        <Loading />
      ) : (
        <div className="screen-body" key={tab}>
          <ErrorNote error={accountError} />
          <section className="perp-account">
            {!needsSetup && !accountError && (
              <>
                <div className="perp-line">
                  <span className="label">Account equity</span>
                  {margin?.risk && (
                    <span className={margin.risk === 'healthy' ? 'pos' : 'neg'}>{margin.risk.replaceAll('_', ' ')}</span>
                  )}
                </div>
                <div className="perp-equity num">{fmtUsd(margin?.equity)}</div>
                <div className="perp-stats">
                  <span>
                    Available <strong>{fmtUsd(margin?.available)}</strong>
                  </span>
                  <span>
                    Withdrawable <strong>{fmtUsd(margin?.withdrawable)}</strong>
                  </span>
                </div>
              </>
            )}
            {needsSetup && (
              <div className="stack small">
                Enable {perpVenueLabel(activeVenue)} to view positions and place perpetual orders.
                <Button block loading={busyAction === 'setup'} onClick={() => void handleSetup(activeVenue)}>
                  Enable {perpVenueLabel(activeVenue)}
                </Button>
              </div>
            )}
            {(!needsSetup || activeVenue === 'hyperliquid_perps') && (
              <div className="perp-actions">
                <Button variant="secondary" icon="receive" disabled={!!busyAction} onClick={() => transfer('deposit')}>
                  Deposit
                </Button>
                <Button
                  variant="secondary"
                  icon="send"
                  disabled={!!busyAction}
                  onClick={() => transfer('withdraw')}
                  data-testid={activeVenue === 'hyperliquid_perps' ? 'perps-hl-withdraw' : undefined}
                >
                  Withdraw
                </Button>
              </div>
            )}
          </section>
          {!accountError && !needsSetup && (
            <>
              <div className="label">
                {tab === 'positions' ? 'Open positions' : 'Recent orders'} ·{' '}
                {tab === 'positions' ? positions.length : orders.length}
              </div>
              {(tab === 'positions' ? !positions.length : !orders.length) && (
                <Empty title={tab === 'positions' ? 'No open positions' : 'No perpetual orders'}>
                  <button
                    className="link-btn"
                    onClick={() => {
                      setVenueFilter(activeVenue);
                      setTab('markets');
                      setSearch('');
                    }}
                  >
                    Browse {perpVenueLabel(activeVenue)} markets
                  </button>
                </Empty>
              )}
              {tab === 'positions'
                ? positions.map((pos) => {
                    const qty = Number(pos.quantity);
                    return (
                      <section className="perp-record" key={pos.instrument}>
                        <div className="perp-line">
                          <strong>{pos.instrument}</strong>
                          <span className={qty >= 0 ? 'pos' : 'neg'}>
                            {qty >= 0 ? 'Long' : 'Short'} {pos.leverage && pos.leverage + 'x'} {pos.margin_mode}
                          </span>
                          <Button
                            variant="secondary"
                            small
                            disabled={!!busyAction}
                            loading={busyAction === 'close:' + pos.instrument}
                            onClick={() => void handleClosePosition(pos.instrument, pos.quantity, pos.venue ?? activeVenue)}
                          >
                            Close
                          </Button>
                        </div>
                        <div className="perp-stats">
                          <span>
                            Size <strong>{Math.abs(qty)}</strong>
                          </span>
                          <span>
                            Entry <strong>{fmtUsd(pos.entry_price, true)}</strong>
                          </span>
                          <span>
                            Liq. price <strong>{fmtUsd(pos.liquidation_price, true)}</strong>
                          </span>
                        </div>
                      </section>
                    );
                  })
                : orders.map((o) => (
                    <section className="perp-record" key={o.id}>
                      <div className="perp-line">
                        <strong>{o.instrument}</strong>
                        <span className={o.side === 'buy' ? 'pos' : o.side === 'sell' ? 'neg' : ''}>
                          {o.side} {o.kind}
                        </span>
                        <span className="ink2">{(o.status ?? 'unknown').replaceAll('_', ' ')}</span>
                        {WORKING_STATUSES.has(o.status ?? '') && (
                          <Button
                            variant="secondary"
                            small
                            disabled={!!busyAction}
                            loading={busyAction === 'cancel:' + o.client_order_id}
                            onClick={() => void handleCancel(o)}
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                      <div className="perp-stats">
                        <span>
                          Quantity <strong>{o.quantity}</strong>
                        </span>
                        <span>
                          Filled <strong>{o.filled_quantity}</strong>
                        </span>
                        <span>
                          Price <strong>{fmtUsd(o.price, true)}</strong>
                        </span>
                      </div>
                    </section>
                  ))}
            </>
          )}
        </div>
      )}

      {transferSheet && (
        <Sheet
          title={transferSheet === 'deposit' ? 'Deposit to Polymarket Perps' : 'Withdraw from Polymarket Perps'}
          onClose={() => setTransferSheet(undefined)}
        >
          <div className="stack" style={{ gap: 12 }}>
            <div className="muted" style={{ fontSize: 12 }}>
              {transferSheet === 'deposit'
                ? 'Move pUSD from your Polymarket deposit wallet into your Polymarket Perps margin account (min 10 pUSD).'
                : 'Move available pUSD from your Polymarket Perps margin account back to your Polymarket deposit wallet.'}
            </div>
            {transferSheet === 'withdraw' && (
              <div className="notice info">
                This lands in your Polygon trading wallet. To get it into your main balance, then use{' '}
                <button className="link-btn" onClick={() => navigate('/predict')}>
                  Withdraw in Predictions
                </button>{' '}
                (Polygon).
              </div>
            )}
            <Field label="Amount (pUSD)" htmlFor="perp-transfer-amount">
              <input
                id="perp-transfer-amount"
                className="input num"
                inputMode="decimal"
                placeholder={transferSheet === 'deposit' ? '25.00' : '10.00'}
                value={transferAmount}
                onChange={(e) => setTransferAmount(e.target.value)}
              />
            </Field>
            <Button
              block
              loading={busyAction === transferSheet}
              disabled={!(Number(transferAmount) > 0) || !Number.isFinite(Number(transferAmount))}
              onClick={() => void handleTransfer()}
            >
              {transferSheet === 'deposit' ? 'Deposit pUSD' : 'Withdraw pUSD'}
            </Button>
          </div>
        </Sheet>
      )}

      {account && hlSheet === 'withdraw' && (
        <HyperliquidWithdrawSheet
          accountId={account.id}
          onClose={() => setHlSheet(undefined)}
          onDone={() => void loadAccount()}
        />
      )}
      {account && hlSheet === 'deposit' && (
        <HyperliquidDepositSheet accountId={account.id} onClose={() => setHlSheet(undefined)} onDone={() => void loadAccount()} />
      )}
    </div>
  );
}

function Loading() {
  return (
    <div className="center perp-loading" role="status" aria-label="Loading">
      <Spinner size={22} />
    </div>
  );
}
