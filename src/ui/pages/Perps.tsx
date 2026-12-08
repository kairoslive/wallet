import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PerpInstrument, PerpOrderRow, PerpPortfolio, PerpVenue } from '../../core/perps/types';
import { perpVenueLabel } from '../../core/perps/types';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { useWallet } from '../lib/store';
import { Button, Empty, ErrorNote, Field, Sheet, Spinner, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { HyperliquidDepositSheet, HyperliquidWithdrawSheet } from './Predict';

type VenueFilter = 'all' | PerpVenue;
type Tab = 'markets' | 'positions' | 'orders';

const WORKING_STATUSES = new Set(['pending', 'submitted', 'open', 'partially_filled', 'unknown']);

function fmtUsd(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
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

  const loadInstruments = useCallback(async () => {
    setLoadingInstruments(true);
    setInstrumentsError(undefined);
    try {
      const list = await api.perpInstruments(venueFilter === 'all' ? undefined : venueFilter);
      setInstruments(list);
    } catch (e) {
      setInstrumentsError((e as Error).message);
    } finally {
      setLoadingInstruments(false);
    }
  }, [venueFilter]);

  const loadAccount = useCallback(async () => {
    if (!account) return;
    setLoadingAccount(true);
    setAccountError(undefined);
    setNeedsSetup(false);
    try {
      const [p, o] = await Promise.all([
        api.perpPortfolio(account.id, activeVenue),
        api.perpOrders(account.id, activeVenue, false),
      ]);
      setPortfolio(p);
      setOrders(o);
    } catch (e) {
      const msg = (e as Error).message;
      const status = (e as { status?: number }).status;
      if (status === 409 || /PERPS_NOT_SET_UP|not set up|run a perpSetup|proxy set up/i.test(msg)) {
        setNeedsSetup(true);
      } else {
        setAccountError(msg);
      }
      setPortfolio(null);
      setOrders([]);
    } finally {
      setLoadingAccount(false);
    }
  }, [account, activeVenue]);

  useEffect(() => {
    void loadInstruments();
  }, [loadInstruments]);

  useEffect(() => {
    if (tab !== 'markets') void loadAccount();
  }, [tab, loadAccount]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return instruments;
    return instruments.filter(
      (i) =>
        i.displaySymbol.toLowerCase().includes(q) ||
        i.baseAsset.toLowerCase().includes(q) ||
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
    if (!amt || Number(amt) <= 0) return;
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

  return (
    <div className="screen">
      <TopBar
        title="Perpetuals"
        onBack={() => navigate('/')}
        right={
          <button
            className="icon-btn"
            aria-label="Refresh perpetuals"
            onClick={() => {
              void loadInstruments();
              if (tab !== 'markets') void loadAccount();
            }}
          >
            <Icon name="refresh" size={16} />
          </button>
        }
      />

      <div style={{ padding: '0 16px 8px', display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {(['all', 'hyperliquid_perps', 'polymarket_perps'] as VenueFilter[]).map((v) => (
          <button
            key={v}
            className={`chip ${venueFilter === v ? 'active' : ''}`}
            style={
              venueFilter === v ? { background: 'var(--surface-3)', borderColor: 'var(--dim)', color: 'var(--ink)' } : undefined
            }
            onClick={() => setVenueFilter(v)}
          >
            {v === 'all' ? 'All venues' : perpVenueLabel(v)}
          </button>
        ))}
      </div>

      <div className="tabs" role="tablist">
        {(['markets', 'positions', 'orders'] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t === 'markets' ? 'Markets' : t === 'positions' ? 'Positions' : 'Orders'}
          </button>
        ))}
      </div>

      <div className="screen-body stack" style={{ gap: 10, paddingTop: 10 }}>
        {tab === 'markets' && (
          <>
            <input
              className="input"
              placeholder="Search BTC, ETH, SP500…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <ErrorNote error={instrumentsError} />
            {loadingInstruments ? (
              <div className="center" style={{ padding: 32 }}>
                <Spinner size={22} />
              </div>
            ) : filtered.length === 0 ? (
              <Empty title="No perpetual markets">Try clearing the search or switching venues.</Empty>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {filtered.map((inst) => (
                  <button
                    key={inst.instrumentId}
                    className="row-btn"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-m)',
                      background: 'var(--surface)',
                      border: '1px solid var(--line)',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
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
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14 }}>{inst.displaySymbol}</div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {perpVenueLabel(inst.executionVenue)} · {inst.collateralAsset}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      {inst.maxLeverage && (
                        <span
                          className="num"
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            padding: '2px 6px',
                            borderRadius: 'var(--radius-s)',
                            background: 'var(--accent-soft)',
                            color: 'var(--ink-2)',
                          }}
                        >
                          {inst.maxLeverage}x
                        </span>
                      )}
                      <Icon name="chevronRight" size={14} />
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {tab !== 'markets' && (
          <>
            <div
              style={{
                padding: 12,
                borderRadius: 'var(--radius-m)',
                background: 'var(--surface)',
                border: '1px solid var(--line)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <span style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap' }}>{perpVenueLabel(activeVenue)}</span>
                {activeVenue === 'polymarket_perps' && !needsSetup && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className="chip"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => setTransferSheet('deposit')}
                    >
                      Deposit
                    </button>
                    <button
                      className="chip"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => setTransferSheet('withdraw')}
                    >
                      Withdraw
                    </button>
                  </div>
                )}
                {activeVenue === 'hyperliquid_perps' && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="chip" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setHlSheet('deposit')}>
                      Deposit
                    </button>
                    <button
                      className="chip"
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => setHlSheet('withdraw')}
                      data-testid="perps-hl-withdraw"
                    >
                      Withdraw
                    </button>
                  </div>
                )}
              </div>
              {needsSetup ? (
                <div className="stack" style={{ gap: 8 }}>
                  <div className="muted" style={{ fontSize: 12 }}>
                    Enable {perpVenueLabel(activeVenue)} to view positions and place perpetual orders.
                  </div>
                  <Button block loading={busyAction === 'setup'} onClick={() => void handleSetup(activeVenue)}>
                    Enable {perpVenueLabel(activeVenue)}
                  </Button>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                  <div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      Equity
                    </div>
                    <div className="num" style={{ fontWeight: 600 }}>
                      {fmtUsd(portfolio?.account?.equity)}
                    </div>
                  </div>
                  <div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      Available
                    </div>
                    <div className="num" style={{ fontWeight: 600 }}>
                      {fmtUsd(portfolio?.account?.available)}
                    </div>
                  </div>
                  <div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      Withdrawable
                    </div>
                    <div className="num" style={{ fontWeight: 600 }}>
                      {fmtUsd(portfolio?.account?.withdrawable)}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <ErrorNote error={accountError} />

            {loadingAccount ? (
              <div className="center" style={{ padding: 28 }}>
                <Spinner size={22} />
              </div>
            ) : tab === 'positions' ? (
              !portfolio?.positions?.length ? (
                <Empty title="No open positions">Open a perpetual position on {perpVenueLabel(activeVenue)} from Markets.</Empty>
              ) : (
                <div className="stack" style={{ gap: 8 }}>
                  {portfolio.positions.map((pos) => {
                    const qty = Number(pos.quantity);
                    const isLong = qty >= 0;
                    const venue = (pos.venue ?? activeVenue) as PerpVenue;
                    return (
                      <div
                        key={`${pos.instrument}-${pos.opened_at ?? ''}`}
                        style={{
                          padding: 12,
                          borderRadius: 'var(--radius-m)',
                          background: 'var(--surface)',
                          border: '1px solid var(--line)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontWeight: 600 }}>{pos.instrument}</span>
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                padding: '2px 6px',
                                borderRadius: 'var(--radius-s)',
                                background: isLong ? 'var(--yes-soft)' : 'var(--no-soft)',
                                color: isLong ? 'var(--yes-ink)' : 'var(--no-ink)',
                              }}
                            >
                              {isLong ? 'LONG' : 'SHORT'} {pos.leverage ? `${pos.leverage}x` : ''}
                            </span>
                          </div>
                          <Button
                            variant="secondary"
                            small
                            loading={busyAction === `close:${pos.instrument}`}
                            onClick={() => void handleClosePosition(pos.instrument, pos.quantity, venue)}
                          >
                            Close
                          </Button>
                        </div>
                        <div
                          className="num"
                          style={{
                            display: 'grid',
                            gridTemplateColumns: '1fr 1fr 1fr',
                            gap: 6,
                            marginTop: 8,
                            fontSize: 12,
                          }}
                        >
                          <div>
                            <div className="muted" style={{ fontSize: 11 }}>
                              Size
                            </div>
                            <div>{Math.abs(qty)}</div>
                          </div>
                          <div>
                            <div className="muted" style={{ fontSize: 11 }}>
                              Entry
                            </div>
                            <div>{fmtUsd(pos.entry_price)}</div>
                          </div>
                          <div>
                            <div className="muted" style={{ fontSize: 11 }}>
                              Liq. price
                            </div>
                            <div>{fmtUsd(pos.liquidation_price)}</div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : !orders.length ? (
              <Empty title="No perpetual orders">Your {perpVenueLabel(activeVenue)} orders will appear here.</Empty>
            ) : (
              <div className="stack" style={{ gap: 8 }}>
                {orders.map((o) => {
                  const working = o.status ? WORKING_STATUSES.has(o.status) : false;
                  return (
                    <div
                      key={o.id}
                      style={{
                        padding: 12,
                        borderRadius: 'var(--radius-m)',
                        background: 'var(--surface)',
                        border: '1px solid var(--line)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontWeight: 600 }}>{o.instrument}</span>
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              color: o.side === 'buy' ? 'var(--yes-ink)' : 'var(--no-ink)',
                            }}
                          >
                            {o.side?.toUpperCase()} {o.kind?.toUpperCase()}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span className="muted" style={{ fontSize: 11 }}>
                            {o.status ?? 'unknown'}
                          </span>
                          {working && (
                            <Button
                              variant="secondary"
                              small
                              loading={busyAction === `cancel:${o.client_order_id}`}
                              onClick={() => void handleCancel(o)}
                            >
                              Cancel
                            </Button>
                          )}
                        </div>
                      </div>
                      <div className="muted num" style={{ fontSize: 12, marginTop: 4 }}>
                        Qty {o.quantity} · Filled {o.filled_quantity}
                        {o.price ? ` · @ ${fmtUsd(o.price)}` : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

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
              disabled={!transferAmount || Number(transferAmount) <= 0}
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
