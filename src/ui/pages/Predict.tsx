import { venueName } from '../lib/venueName';
import { ContractVenues, venueHint, type Coverage } from '../components/ContractVenues';
import { STAGING_BUILD } from '../../shared/build';
import { TradeActivitySheet } from '../components/TradeActivity';
import { PredictionFees } from '../components/PredictionFees';
import { PositionIntentSheet } from '../components/PositionTools';
import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { PredictionEvent, TradingStatus, VenueStatus } from '../../core/predictions/types';
import { VENUE_INFO, VENUES, type Venue } from '../../core/predictions/venues';
import type { OrderView, PositionView } from '../../core/predictions/portfolio';
import type { RecoveryState } from '../../core/predictions/recovery';
import type { Category } from '../../core/predictions/client';
import { CATEGORIES, discoverMarkets } from '../../core/predictions/client';
import { formatAmount, shortAddress } from '../../core/format';
import { floorTo } from '../../core/predictions/router';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useWallet } from '../lib/store';
import { cacheEvents } from '../lib/predictCache';
import {
  invalidateAfterTrade,
  keys,
  prefetchMarket,
  useContractLinks,
  useOrders,
  usePositions,
  useTradingStatus,
} from '../lib/predictQueries';
import { setQueryData, useQuery } from '../lib/query';
import { comboEnabled, type ComboPosition } from '../../core/predictions/combos';
import { contractKeys, type MarketLink } from '../../core/predictions/links';
import { leadingOutcome, mergeLinked, type LinkedEvent } from '../../core/predictions/search';
import { Button, CopyButton, Empty, ErrorNote, Sheet, Spinner, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { AddFundsSheet, type AddFundsPreset } from '../components/AddFundsSheet';
import { ARBITRUM_USDC, HYPERLIQUID_MIN_DEPOSIT, HYPERLIQUID_WITHDRAW_FEE } from '../../core/predictions/hyperliquid';

type Tab = 'markets' | 'positions' | 'orders';

export const pct = (p?: number) => (p === undefined ? '—' : `${Math.round(p * 100)}%`);
const positionCents = (p?: number) => (p === undefined ? '—' : Number((p * 100).toFixed(3)) + '¢');
export const cents = (p?: number) => (p === undefined ? '—' : `${(p * 100).toFixed(p * 100 < 1 ? 1 : 0)}¢`);

export function compactUsd(v?: number): string {
  if (v === undefined) return '';
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

/** USDT on BNB Chain: what Predict.fun trades in. */
export const USDT_BSC = '0x55d398326f99059fF775485246999027B3197955';

/** One venue's readiness and balance. Polymarket is the top level; other venues exist only on a multi-venue node. */
export function venueStatus(status: TradingStatus | undefined, venue: Venue): VenueStatus | undefined {
  if (!status) return undefined;
  if (venue === 'polymarket') return { ready: status.ready, next: status.next, balance: status.balance, currency: 'pUSD' };
  return status.venues?.[venue];
}

/**
 * What a venue reporting `next: "fund"` is short of. Predict.fun also reports `fund` when the
 * wallet has collateral but no BNB to send its one-time approvals with.
 */
export function venueShortfall(vs?: VenueStatus): { gas: boolean; collateral: boolean } | undefined {
  if (vs?.next !== 'fund') return undefined;
  const detail = vs.venueDetail ?? {};
  // Hyperliquid: USDC on the wallet's perps covers it; the next order asks to move what it needs to spot.
  if (perpsUsdc(vs) > 0) return undefined;
  const gas = Number(detail.missingApprovals ?? 0) > 0 && detail.gasBalance !== undefined && !(Number(detail.gasBalance) > 0);
  const collateral = !(Number(vs.balance ?? 0) > 0);
  // Nothing identifiable: the collateral is the likelier gap.
  return { gas, collateral: collateral || !gas };
}

/** Plain words for a shortfall, e.g. "Add a few cents of BNB on BNB Chain to pay for the one-time approvals." */
export function shortfallText(venue: Venue, short: { gas: boolean; collateral: boolean }): string {
  const { currency } = VENUE_INFO[venue];
  if (venue === 'polymarket') return 'Add pUSD to start trading.';
  if (venue === 'hyperliquid')
    return `Deposit ${currency} to your Hyperliquid account (at least ${HYPERLIQUID_MIN_DEPOSIT} ${currency}).`;
  if (short.gas && short.collateral) return `Add ${currency} and a few cents of BNB on BNB Chain to this wallet.`;
  if (short.gas) return `Add a few cents of BNB on BNB Chain to pay for the one-time approvals.`;
  return `Add ${currency} on BNB Chain to this wallet.`;
}

/** Where to get what's missing: BNB for gas first, else the collateral. */
export function getFunds(short: { gas: boolean; collateral: boolean }) {
  if (short.gas) navigate('/swap', { mode: 'bridge', toNetwork: 'bsc', to: 'native' });
  else navigate('/swap', { mode: 'bridge', toNetwork: 'bsc', to: USDT_BSC });
}

/** USDC on the wallet's Hyperliquid perps that the next order can move to spot. */
export function perpsUsdc(vs?: VenueStatus): number {
  const t = vs?.venueDetail?.transferFromPerps as { available?: string } | undefined;
  return Number(t?.available ?? 0) || 0;
}

/** Why a venue can't take orders right now, other than setup and funding: still confirming, or ruled out. */
export function venueHold(vs?: VenueStatus): string | undefined {
  if (vs?.next === 'wait') return 'Your approvals are still confirming. Try again in a minute.';
  if (vs?.next === 'blocked') {
    const reason = vs.venueDetail?.reason;
    return `This account can't trade here${typeof reason === 'string' && reason ? `: ${reason}` : '.'}`;
  }
  return undefined;
}

/** A small label naming the venue, used on markets and orders. */
export function VenueTag({ venue }: { venue: Venue }) {
  return <span className={`venue-tag ${venue}`}>{venueName(venue)}</span>;
}

/** Where each venue's trading money sits. */
const VENUE_HOLDING: Record<Venue, string> = {
  polymarket: 'pUSD in your trading wallet on Polygon',
  predictfun: 'USDT on BNB Chain, in this wallet',
  hyperliquid: 'USDC on your Hyperliquid account',
};

/** How each venue gets ready, in one line, for the venue sheet. */
const VENUE_SETUP: Record<Venue, string> = {
  polymarket: 'Setup creates a trading wallet owned by this wallet and approves the exchange contracts. Two signatures, no gas.',
  predictfun:
    'Your first order approves the exchange contracts on BNB Chain (a few cents of BNB, once) and signs you in to the exchange.',
  hyperliquid:
    'Your first order lets Kairos place trades for you on Hyperliquid. It can only place and cancel trades, never withdraw. No gas.',
};

/** Taking money out of a venue whose funds aren't in a Kairos trading wallet. */
const VENUE_WITHDRAW: Record<Exclude<Venue, 'polymarket'>, string> = {
  predictfun: 'The USDT is already in this wallet: send it like any other token.',
  hyperliquid: 'Withdraw sends USDC back to this wallet on Arbitrum. The wallet signs it itself; Kairos never moves funds out.',
};

/**
 * Where a venue stands: `text` in full (the venue sheet), `action` as the row's short label when
 * something must happen before it can trade.
 */
export function venueLine(venue: Venue, vs: VenueStatus): { text: string; attention: boolean; action?: string } {
  const hold = venueHold(vs);
  if (hold) return { text: hold, attention: true, action: vs.next === 'wait' ? 'Confirming' : 'Unavailable' };
  if (venue === 'polymarket' && vs.next === 'setup')
    return { text: 'Set up to start trading.', attention: true, action: 'Set up' };
  const short = venueShortfall(vs);
  if (short) return { text: shortfallText(venue, short), attention: true, action: short.gas ? 'Add BNB' : 'Add funds' };
  const perps = perpsUsdc(vs);
  if (perps > 0) return { text: `${usd(perps)} more in your Hyperliquid perps`, attention: false };
  if (venue === 'hyperliquid' && vs.next === 'setup')
    return { text: 'Complete HL setup to enable routing.', attention: true, action: 'Set up' };
  if (vs.next === 'setup') return { text: 'Sets up with your first order', attention: false };
  return { text: VENUE_HOLDING[venue], attention: false };
}

/** The venues this node trades, in the wallet's order. */
export function tradedVenues(status?: TradingStatus): Venue[] {
  return VENUES.filter((v) => venueStatus(status, v));
}

/** One venue as a row: name and balance, or what it needs first. Details live in its sheet. */
function VenueRow({ venue, vs, onOpen }: { venue: Venue; vs: VenueStatus; onOpen: () => void }) {
  const line = venueLine(venue, vs);
  const balance = Number(vs.balance ?? 0);
  return (
    <button
      className="venue-row"
      onClick={onOpen}
      data-testid={`venue-balance-${venue}`}
      title={line.text}
      aria-label={`${venueName(venue)}, ${usd(balance)}. ${line.text}`}
    >
      <span className={`venue-dot ${venue}`} aria-hidden />
      <span className="name">{venueName(venue)}</span>
      {line.action && (
        <span className="venue-action" data-testid="venue-shortfall">
          {line.action}
        </span>
      )}
      {(!line.action || balance > 0) && (
        <span className="num amount" title={`${vs.balance ?? '0'} ${vs.currency ?? VENUE_INFO[venue].currency}`}>
          {usd(balance)}
        </span>
      )}
      <span className="chevron" aria-hidden />
    </button>
  );
}

/**
 * Everything about one venue in one place, the same shape for each: balance, what it still needs,
 * and its actions (set up, add funds, withdraw). Used from the Predictions card and the trade panel.
 */
export function VenueSheet({
  venue,
  status,
  accountId,
  onChange,
  onWithdraw,
  onClose,
  requireSetup = false,
}: {
  venue: Venue;
  status: TradingStatus;
  accountId: string;
  onChange: () => Promise<void> | void;
  onWithdraw?: () => void;
  onClose: () => void;
  requireSetup?: boolean;
}) {
  const { toast } = useWallet();
  const [view, setView] = useState<'main' | 'add-pusd' | 'deposit' | 'withdraw' | 'unified'>('main');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [setupNeeded, setSetupNeeded] = useState(requireSetup);
  const vs = venueStatus(status, venue);
  if (!vs) return null;
  const name = venueName(venue);
  const line = venueLine(venue, vs);
  const short = venueShortfall(vs);
  const balance = Number(vs.balance ?? 0);
  const needsSetup = venue === 'polymarket' && (vs.next === 'setup' || setupNeeded);

  if (venue === 'hyperliquid' && view === 'unified') {
    return (
      <Sheet title="HL unified account" onClose={busy ? () => undefined : onClose}>
        <div className="stack" style={{ gap: 14 }}>
          <div>
            Setup can switch this entire Hyperliquid account to unified mode. Spot balances can back cross-margin positions in the
            same asset and are exposed to losses on those positions.
          </div>
          <div className="small muted">
            Setup can also authorize Kairos to trade and cancel orders and approve a builder fee of up to 0.1%. It cannot withdraw
            funds. No order will be placed.
          </div>
          <ErrorNote error={error} />
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(undefined);
              try {
                const result = await api.predictionSetupUnifiedHL(accountId);
                if (!(result.venues?.hyperliquid?.ready ?? result.ready))
                  throw new Error('HL setup is not ready. Check your venue status.');
                toast('HL trading ready');
                await onChange();
                onClose();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            Approve unified HL setup
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setError(undefined);
              setView('main');
            }}
          >
            Cancel
          </Button>
        </div>
      </Sheet>
    );
  }
  if (view === 'add-pusd') {
    return <AddFundsSheet tradingWallet={status.tradingWallet} onClose={onClose} onDone={async () => void (await onChange())} />;
  }
  if (view === 'deposit') {
    return <HyperliquidDepositSheet accountId={accountId} onClose={onClose} onDone={() => void onChange()} />;
  }
  if (view === 'withdraw') {
    return <HyperliquidWithdrawSheet accountId={accountId} onClose={onClose} onDone={() => void onChange()} />;
  }

  const addFunds = () => {
    if (venue === 'polymarket') setView('add-pusd');
    else if (venue === 'hyperliquid') setView('deposit');
    else navigate('/swap', { mode: 'bridge', toNetwork: 'bsc', to: USDT_BSC });
  };

  return (
    <Sheet title={name} onClose={onClose}>
      <div className="stack" style={{ gap: 12 }} data-testid={`venue-sheet-${venue}`}>
        <div className="panel">
          <div className="small muted">Balance</div>
          <div className="num" style={{ fontWeight: 600, fontSize: 24, letterSpacing: '-0.02em' }}>
            {usd(balance)}
          </div>
          <div className="small muted">{VENUE_HOLDING[venue]}</div>
        </div>
        {(line.attention || perpsUsdc(vs) > 0) && (
          <div className="notice">{line.attention ? line.text : `${line.text}. Your next order asks to move what it needs.`}</div>
        )}
        <div className="small ink2">{VENUE_SETUP[venue]}</div>
        <ErrorNote error={error} />
        {needsSetup ? (
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(undefined);
              try {
                // Other venues set up inside their first order, so nobody pays their gas without trading there.
                await api.predictionSetup(accountId, status.venues ? ['polymarket'] : undefined);
                setSetupNeeded(false);
                toast('Trading wallet ready');
                await onChange();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Setting up (about 30 seconds)…' : 'Set up trading'}
          </Button>
        ) : (
          <div className="row" style={{ gap: 8 }}>
            {short?.gas && (
              <Button style={{ flex: 1 }} onClick={() => getFunds(short)}>
                Get BNB
              </Button>
            )}
            {vs.next !== 'blocked' && (
              <Button style={{ flex: 1 }} variant={short?.gas ? 'secondary' : 'primary'} icon="plus" onClick={addFunds}>
                Add funds
              </Button>
            )}
            {venue === 'polymarket' && balance > 0 && onWithdraw && (
              <Button style={{ flex: 1 }} variant="secondary" icon="send" onClick={onWithdraw} data-testid="withdraw-open">
                Withdraw
              </Button>
            )}
            {venue === 'hyperliquid' && balance + perpsUsdc(vs) > 0 && (
              <Button
                style={{ flex: 1 }}
                variant="secondary"
                icon="send"
                onClick={() => setView('withdraw')}
                data-testid="hl-withdraw-open"
              >
                Withdraw
              </Button>
            )}
          </div>
        )}
        {venue === 'hyperliquid' && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setError(undefined);
              setView('unified');
            }}
          >
            Review unified account setup
          </Button>
        )}
        {venue !== 'polymarket' && <div className="small muted">{VENUE_WITHDRAW[venue]}</div>}
      </div>
    </Sheet>
  );
}

/** Trading status through the shared cache: every screen showing it shares one request. */
export function usePredictionStatus(accountId?: string) {
  const { data: status, error, reload } = useTradingStatus(accountId);
  const load = useCallback(async () => {
    await reload();
  }, [reload]);
  return { status, error, reload: load };
}

export function Predict() {
  const { state } = useWallet();
  // Remount when the Kairos environment changes in Settings so balances, positions and orders reload from the new endpoints.
  return <PredictScreen key={state.settings.apis.kairosExecutionUrl} />;
}

function PredictScreen() {
  const { state, account } = useWallet();
  const route = useRoute();
  const requestedTab = route.query.get('tab');
  const tab: Tab = requestedTab === 'positions' || requestedTab === 'orders' ? requestedTab : 'markets';
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [tab]);
  const { status, error, reload } = usePredictionStatus(account?.evmAddress ? account.id : undefined);
  useEffect(() => {
    if (STAGING_BUILD && account?.evmAddress) void api.predictionResumeFees(account.id).catch(() => undefined);
  }, [account?.id, account?.evmAddress]);
  const [addFunds, setAddFunds] = useState<{ preset?: AddFundsPreset }>();
  const [withdrawing, setWithdrawing] = useState(false);
  /** Bumped when a withdrawal starts, to remount the recovery card and run its first step. */
  const [recoveryKey, setRecoveryKey] = useState(0);

  if (!state.settings.apis.kairosEnabled) {
    return (
      <div className="screen">
        <TopBar title="Predictions" />
        <div className="screen-body">
          <Empty title="Prediction markets are off">
            <button className="link-btn" onClick={() => navigate('/settings/apis')}>
              Turn them on in Settings
            </button>
          </Empty>
        </div>
      </div>
    );
  }

  return (
    <div className="screen predictions">
      <TopBar
        title="Predictions"
        noBack
        right={
          <>
            {(!account?.evmAddress || error || (!status?.venues && status?.next === 'setup')) && (
              <button className="combo-nav" onClick={() => navigate('/', undefined, true)}>
                Wallet
              </button>
            )}
            <button className="combo-nav" onClick={() => navigate('/predict/combos')}>
              <Icon name="layers" size={15} /> Combos
            </button>
          </>
        }
      />
      <div className="tabs wallet-tabs" role="tablist" aria-label="Predictions">
        {(['markets', 'positions', 'orders'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={tab === t ? 'active' : ''}
            onClick={() => navigate('/predict', { ...Object.fromEntries(route.query), tab: t }, true)}
          >
            {t === 'markets' ? 'Markets' : t === 'positions' ? 'Positions' : 'Orders'}
          </button>
        ))}
      </div>
      <div ref={scroll} className="screen-body stack prediction-body">
        {account && !account.evmAddress ? (
          <div className="notice">
            Switch to an account with an EVM address to {tab === 'markets' ? 'trade predictions' : 'view your ' + tab}.
          </div>
        ) : (
          tab !== 'positions' && (
            <>
              <TradingCard
                key={status?.venues ? tab : undefined}
                status={status}
                error={error}
                onChange={reload}
                onAddFunds={() => setAddFunds({})}
                onWithdraw={() => setWithdrawing(true)}
              />
              {status && account && (
                <RecoveryCard
                  key={recoveryKey}
                  autoStart={recoveryKey > 0}
                  accountId={account.id}
                  onChange={reload}
                  onConvert={() => setAddFunds({ preset: { networkId: 'polygon', address: USDC_POLYGON } })}
                />
              )}
            </>
          )
        )}
        {tab === 'markets' && <MarketList />}
        {tab === 'positions' && account?.evmAddress && (
          <Positions
            accountId={account.id}
            combos={state.settings.apis.kairosEnabled && comboEnabled(state.settings.apis.kairosExecutionUrl)}
          />
        )}
        {tab === 'orders' && account?.evmAddress && <Orders accountId={account.id} />}
      </div>
      {withdrawing && status && account && (
        <WithdrawSheet
          accountId={account.id}
          balance={status.balance ?? '0'}
          owner={account.evmAddress ?? ''}
          onClose={() => setWithdrawing(false)}
          onStarted={() => {
            setWithdrawing(false);
            setRecoveryKey((k) => k + 1);
          }}
        />
      )}
      {addFunds && status && (
        <AddFundsSheet
          tradingWallet={status.tradingWallet}
          preset={addFunds.preset}
          onClose={() => setAddFunds(undefined)}
          onDone={reload}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------ trading wallet status

function TradingActions({ accountId }: { accountId: string }) {
  const [panel, setPanel] = useState<'menu' | 'activity'>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setPanel(undefined);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (panel !== 'menu') return;
    const dismiss = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setPanel(undefined);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [panel]);
  return (
    <>
      <div className="trading-actions" ref={root}>
        <button
          ref={trigger}
          className="trading-more"
          aria-label="More trading options"
          aria-expanded={panel === 'menu'}
          onClick={() => setPanel(panel === 'menu' ? undefined : 'menu')}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
            <circle cx="3" cy="9" r="1.4" />
            <circle cx="9" cy="9" r="1.4" />
            <circle cx="15" cy="9" r="1.4" />
          </svg>
        </button>
        {panel === 'menu' && (
          <div className="trading-dropdown">
            <PredictionFees accountId={accountId} />
            <button className="mini-btn" onClick={() => setPanel('activity')}>
              Trade activity
            </button>
            <button className="mini-btn wallet-exit" onClick={() => navigate('/', undefined, true)}>
              Back to wallet
            </button>
          </div>
        )}
      </div>
      {panel === 'activity' && <TradeActivitySheet accountId={accountId} onClose={close} />}
    </>
  );
}

function TradingCard({
  status,
  error,
  onChange,
  onAddFunds,
  onWithdraw,
}: {
  status?: TradingStatus;
  error?: string;
  onChange: () => Promise<void>;
  onAddFunds: () => void;
  onWithdraw: () => void;
}) {
  const { account, toast } = useWallet();
  const [busy, setBusy] = useState(false);
  const [setupError, setSetupError] = useState<string>();

  if (error) return <div className="notice error">Couldn't reach Kairos: {error}</div>;
  if (!status || !account) {
    return (
      <div className="panel row">
        <Spinner size={14} /> <span className="muted">Checking your trading wallet…</span>
      </div>
    );
  }

  // A multi-venue node: every venue as the same row, under one total.
  if (status.venues) return <VenuesCard status={status} accountId={account.id} onChange={onChange} onWithdraw={onWithdraw} />;

  if (status.next === 'setup') {
    return (
      <div className="panel stack" style={{ gap: 10 }} data-testid="prediction-setup">
        <div>
          <div style={{ fontWeight: 600 }}>Set up prediction trading</div>
          <div className="small ink2" style={{ marginTop: 4 }}>
            Creates a trading wallet owned by {shortAddress(status.wallet)} and approves the exchange contracts to use it. You'll
            sign twice in this wallet. No gas is needed.
          </div>
        </div>
        <ErrorNote error={setupError} />
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            setSetupError(undefined);
            try {
              await api.predictionSetup(account.id);
              toast('Trading wallet ready');
              await onChange();
            } catch (e) {
              setSetupError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Setting up (about 30 seconds)…' : 'Set up trading'}
        </Button>
      </div>
    );
  }

  return (
    <div className="prediction-funds" data-testid="prediction-balance">
      <div className="row">
        <div style={{ flex: 1 }}>
          <div className="label">Buying power</div>
          <div className="buying-power num" title={`${status.balance ?? '0'} pUSD`}>
            {usd(Number(status.balance ?? 0))}
          </div>
        </div>
        <div className="stack" style={{ gap: 6 }}>
          <div className="row">
            <Button small variant={status.next === 'fund' ? 'primary' : 'secondary'} icon="plus" onClick={onAddFunds}>
              Add funds
            </Button>
            <TradingActions accountId={account.id} />
          </div>
          {Number(status.balance ?? 0) > 0 && (
            <Button small variant="secondary" icon="send" onClick={onWithdraw} data-testid="withdraw-open">
              Withdraw
            </Button>
          )}
        </div>
      </div>
      {status.next === 'fund' && (
        <div className="small ink2" style={{ marginTop: 6 }}>
          Add pUSD to start trading.
        </div>
      )}
    </div>
  );
}

/** The trading card on a multi-venue node: one total, then each venue as the same row. */
function VenuesCard({
  status,
  accountId,
  onChange,
  onWithdraw,
}: {
  status: TradingStatus;
  accountId: string;
  onChange: () => Promise<void>;
  onWithdraw: () => void;
}) {
  const venues = tradedVenues(status);
  const [expanded, setExpanded] = useState(false);
  const [open, setOpen] = useState<Venue>();
  const [choosing, setChoosing] = useState(false);
  const total = venues.reduce((t, v) => t + Number(venueStatus(status, v)?.balance ?? 0), 0);
  const rows = (onOpen: (v: Venue) => void) => (
    <div className="venue-rows">
      {venues.map((v) => (
        <VenueRow key={v} venue={v} vs={venueStatus(status, v)!} onOpen={() => onOpen(v)} />
      ))}
    </div>
  );
  return (
    <div className="prediction-funds" data-testid="prediction-balance">
      <div className="row">
        <button
          className="funds-toggle"
          aria-expanded={expanded}
          aria-label={`Buying power ${usd(total)}, venue balances`}
          onClick={() => setExpanded(!expanded)}
        >
          <span className="label">
            Buying power <Icon name="chevronDown" size={14} />
          </span>
          <span className="buying-power num">{usd(total)}</span>
        </button>
        <Button small variant={total > 0 ? 'secondary' : 'primary'} icon="plus" onClick={() => setChoosing(true)}>
          Add funds
        </Button>
        <TradingActions accountId={accountId} />
      </div>
      {expanded && rows(setOpen)}
      {choosing && (
        <Sheet title="Add funds to" onClose={() => setChoosing(false)}>
          <div className="stack" style={{ gap: 8 }}>
            <div className="small muted">Each account holds its own funds. Buys use them all, cheapest prices first.</div>
            {rows((v) => {
              setChoosing(false);
              setOpen(v);
            })}
          </div>
        </Sheet>
      )}
      {open && (
        <VenueSheet
          venue={open}
          status={status}
          accountId={accountId}
          onChange={onChange}
          onWithdraw={() => {
            setOpen(undefined);
            onWithdraw();
          }}
          onClose={() => setOpen(undefined)}
        />
      )}
    </div>
  );
}

/**
 * Deposits USDC on Arbitrum to the wallet's own Hyperliquid account through Hyperliquid's bridge.
 * The bridge credits perps; the first order that needs it asks to move it to spot.
 */
export function HyperliquidDepositSheet({
  accountId,
  onClose,
  onDone,
}: {
  accountId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [balances, setBalances] = useState<{ arbitrumUsdc: number; spotUsdc: number; perpsUsdc: number }>();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState<string>();
  useEffect(() => {
    api
      .hyperliquidBalances(accountId)
      .then(setBalances)
      .catch((e: Error) => setError(e.message));
  }, [accountId]);
  const max = balances?.arbitrumUsdc ?? 0;
  const amt = Number(amount);
  const problem = !amount
    ? undefined
    : !(amt > 0)
      ? 'Enter an amount'
      : amt < HYPERLIQUID_MIN_DEPOSIT
        ? `Deposit at least ${HYPERLIQUID_MIN_DEPOSIT} USDC. Hyperliquid loses smaller deposits.`
        : amt > max
          ? `You have ${usd(max)} USDC on Arbitrum`
          : undefined;

  if (sent) {
    return (
      <Sheet title="Deposit sent" onClose={onClose}>
        <div className="stack" data-testid="hl-deposit-sent">
          <div className="result">
            <div className="ink2">{usd(Number(sent))} USDC is on its way to your Hyperliquid account.</div>
            <div className="small muted">Hyperliquid usually credits it within a minute.</div>
          </div>
          <Button onClick={onClose}>Done</Button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title="Deposit to Hyperliquid" onClose={onClose}>
      <div className="stack" style={{ gap: 12 }} data-testid="hl-deposit-sheet">
        <div>
          <div className="row small" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <label htmlFor="hl-deposit-amount" className="muted" style={{ fontWeight: 600 }}>
              USDC from Arbitrum
            </label>
            <span className="muted num">{balances ? `Available ${usd(max)}` : <Spinner />}</span>
          </div>
          <div className="amount-input">
            <span className="amount-prefix">$</span>
            <input
              id="hl-deposit-amount"
              className="num"
              inputMode="decimal"
              placeholder="0"
              autoComplete="off"
              autoFocus
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            />
          </div>
          <div className="quick-amounts">
            <button
              type="button"
              disabled={!(max >= HYPERLIQUID_MIN_DEPOSIT)}
              onClick={() => setAmount(String(floorTo(max, 0.01)))}
            >
              Max
            </button>
          </div>
        </div>
        {balances && (
          <div className="small muted num">
            On Hyperliquid now: {usd(balances.spotUsdc)} spot, {usd(balances.perpsUsdc)} perps
          </div>
        )}
        {balances && max < HYPERLIQUID_MIN_DEPOSIT && (
          <div className="notice">
            You need at least {HYPERLIQUID_MIN_DEPOSIT} USDC on Arbitrum.{' '}
            <button
              className="link-btn"
              onClick={() => navigate('/swap', { mode: 'bridge', toNetwork: 'arbitrum', to: ARBITRUM_USDC })}
            >
              Get USDC on Arbitrum
            </button>
          </div>
        )}
        <div className="small muted">
          Sent to Hyperliquid&apos;s bridge on Arbitrum, which credits your own Hyperliquid account (your address there is this
          wallet&apos;s). Costs a little ETH on Arbitrum for gas.
        </div>
        {problem && <div className="small neg">{problem}</div>}
        <ErrorNote error={error} />
        <Button
          variant="dark"
          loading={busy}
          disabled={!amount || !!problem || !balances}
          data-testid="hl-deposit-confirm"
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              const tx = await api.hyperliquidDeposit(accountId, amount);
              setSent(tx.amount ?? amount);
              onDone();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Deposit {amt >= HYPERLIQUID_MIN_DEPOSIT ? usd(amt) : ''}
        </Button>
      </div>
    </Sheet>
  );
}

/**
 * Takes USDC out of the account's Hyperliquid account (prediction spot and perps alike) back to this
 * wallet as USDC on Arbitrum. Shared by Predictions and Perps.
 */
export function HyperliquidWithdrawSheet({
  accountId,
  onClose,
  onDone,
}: {
  accountId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [balances, setBalances] = useState<{ spotUsdc: number; perpsUsdc: number }>();
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState<{ receive: string }>();
  useEffect(() => {
    api
      .hyperliquidBalances(accountId)
      .then(setBalances)
      .catch((e: Error) => setError(e.message));
  }, [accountId]);
  const max = floorTo((balances?.spotUsdc ?? 0) + (balances?.perpsUsdc ?? 0), 0.01);
  const amt = Number(amount);
  const problem = !amount
    ? undefined
    : !(amt > 0)
      ? 'Enter an amount'
      : amt <= HYPERLIQUID_WITHDRAW_FEE
        ? `Withdraw more than ${HYPERLIQUID_WITHDRAW_FEE} USDC: Hyperliquid takes a ${HYPERLIQUID_WITHDRAW_FEE} USDC fee.`
        : amt > max
          ? `You have ${usd(max)} free to withdraw`
          : undefined;

  if (sent) {
    return (
      <Sheet title="Withdrawal sent" onClose={onClose}>
        <div className="stack" data-testid="hl-withdraw-sent">
          <div className="result">
            <div className="ink2">{usd(Number(sent.receive))} USDC is on its way to this wallet on Arbitrum.</div>
            <div className="small muted">Hyperliquid usually pays out within 5 minutes. It shows up in your main balance.</div>
          </div>
          <Button onClick={onClose}>Done</Button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet title="Withdraw from Hyperliquid" onClose={onClose}>
      <div className="stack" style={{ gap: 12 }} data-testid="hl-withdraw-sheet">
        <div>
          <div className="row small" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <label htmlFor="hl-withdraw-amount" className="muted" style={{ fontWeight: 600 }}>
              USDC to this wallet
            </label>
            <span className="muted num">{balances ? `Free ${usd(max)}` : <Spinner />}</span>
          </div>
          <div className="amount-input">
            <span className="amount-prefix">$</span>
            <input
              id="hl-withdraw-amount"
              className="num"
              inputMode="decimal"
              placeholder="0"
              autoComplete="off"
              autoFocus
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))}
            />
          </div>
          <div className="quick-amounts">
            <button type="button" disabled={!(max > HYPERLIQUID_WITHDRAW_FEE)} onClick={() => setAmount(String(max))}>
              Max
            </button>
          </div>
        </div>
        {balances && (
          <div className="kv" style={{ padding: 0 }}>
            <span>You receive on Arbitrum</span>
            <span className="num">{amt > HYPERLIQUID_WITHDRAW_FEE && !problem ? usd(amt - HYPERLIQUID_WITHDRAW_FEE) : '—'}</span>
          </div>
        )}
        <div className="small muted">
          Hyperliquid sends USDC to this wallet&apos;s own address on Arbitrum and takes a {HYPERLIQUID_WITHDRAW_FEE} USDC fee. No
          gas. USDC held by open orders or open positions isn&apos;t free until you cancel or close them.
        </div>
        {problem && <div className="small neg">{problem}</div>}
        <ErrorNote error={error} />
        <Button
          loading={busy}
          disabled={!amount || !!problem || !balances}
          data-testid="hl-withdraw-confirm"
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              const res = await api.hyperliquidWithdraw(accountId, amount);
              setSent({ receive: res.receive });
              onDone();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Withdraw {amt > HYPERLIQUID_WITHDRAW_FEE && !problem ? usd(amt) : ''}
        </Button>
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ recovering non-pUSD deposits

const USDC_POLYGON = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const PUSD_POLYGON = '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB';

/** Shown when the trading wallet holds tokens trading can't use; walks the owner through the timelocked exit. */
function RecoveryCard({
  accountId,
  autoStart,
  onChange,
  onConvert,
}: {
  accountId: string;
  /** Run the first step as soon as the state loads (right after the user starts a withdrawal). */
  autoStart?: boolean;
  onChange: () => Promise<void>;
  onConvert: () => void;
}) {
  const { account, toast } = useWallet();
  const [state, setState] = useState<RecoveryState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [recovered, setRecovered] = useState<'stray' | 'pusd'>();
  const [needGas, setNeedGas] = useState<{ address: string; have: string; needed: string }>();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const load = useCallback(() => {
    api
      .predictionRecoveryState(accountId)
      .then(setState)
      .catch(() => setState(undefined));
  }, [accountId]);
  useEffect(load, [load]);
  useEffect(() => {
    if (state?.next !== 'wait') return;
    const t = setInterval(() => {
      const n = Math.floor(Date.now() / 1000);
      setNow(n);
      // Re-read the chain once the timelock has passed.
      if (n > state.unlocksAt) load();
    }, 15_000);
    return () => clearInterval(t);
  }, [state, load]);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current || state?.next !== 'pause') return;
    autoStarted.current = true;
    void stepRef.current?.();
  }, [autoStart, state]);
  const stepRef = useRef<() => Promise<void>>(undefined);

  if (recovered === 'pusd') {
    return (
      <div className="panel stack" style={{ gap: 8 }} data-testid="withdraw-done">
        <div style={{ fontWeight: 600 }}>pUSD is in your wallet</div>
        <div className="small ink2">
          It's on Polygon in {account?.name ?? 'this account'}. Convert it to USDC to use it anywhere.
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button small onClick={() => navigate('/swap', { network: 'polygon', from: PUSD_POLYGON, to: USDC_POLYGON })}>
            Convert to USDC
          </Button>
          <Button small variant="secondary" onClick={() => setRecovered(undefined)}>
            Done
          </Button>
        </div>
      </div>
    );
  }
  if (recovered) {
    return (
      <div className="panel stack" style={{ gap: 8 }}>
        <div style={{ fontWeight: 600 }}>Funds recovered to your wallet</div>
        <div className="small ink2">Convert them to pUSD and add them to your trading balance in one step.</div>
        <Button small onClick={onConvert}>
          Convert to pUSD and add funds
        </Button>
      </div>
    );
  }
  if (!state || state.next === 'none' || !account?.evmAddress) return null;
  const notOwner = state.owner.toLowerCase() !== account.evmAddress.toLowerCase();
  const total = state.stray.map((t) => `${formatAmount(t.amount, t.decimals)} ${t.symbol}`).join(' and ');
  const minutes = Math.max(0, Math.ceil((state.unlocksAt - now) / 60));

  const step = async () => {
    if (!state) return;
    setBusy(true);
    setError(undefined);
    try {
      // Without enough POL for gas, prompt for it and continue automatically once it arrives.
      const gas = await api.predictionRecoveryGas(accountId);
      if (BigInt(gas.have) < BigInt(gas.needed)) {
        setNeedGas(gas);
        return;
      }
      setNeedGas(undefined);
      const prev = state.next;
      const next = await api.predictionRecoveryStep(accountId);
      setState(next);
      if (prev === 'withdraw') {
        setRecovered(state.withdrawal && !state.stray.length ? 'pusd' : 'stray');
        toast(state.withdrawal ? 'Withdrawn to your wallet' : 'Funds recovered');
      } else if (prev === 'pause') toast(state.withdrawal ? 'Withdrawal started' : 'Recovery started');
      await onChange();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  stepRef.current = step;
  const w = state.withdrawal;
  const cancel = async () => {
    setBusy(true);
    try {
      setState(await api.predictionWithdrawCancel(accountId));
      toast('Withdrawal cancelled');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel stack" style={{ gap: 8 }} data-testid="recovery-card">
      <div>
        <div style={{ fontWeight: 600 }}>
          {w
            ? `Withdrawing $${formatAmount(w.amount, 6, 2)} to your wallet`
            : state.stray.length
              ? `Recover ${total}`
              : 'Finish recovery'}
        </div>
        <div className="small ink2" style={{ marginTop: 4 }}>
          {w
            ? `pUSD moves from your trading wallet to ${shortAddress(account.evmAddress)} on Polygon${state.stray.length ? `, along with ${total}` : ''}.`
            : state.stray.length
              ? 'Your trading wallet holds tokens that trading can’t use (only pUSD counts). Move them back to your wallet, then convert them to pUSD.'
              : 'Your trading wallet is still paused from a withdrawal. Resume it to keep trading normally.'}
        </div>
      </div>
      {state.next === 'pause' && (
        <div className="small muted">
          Step 1 of 2: start the {Math.round(state.timelockSeconds / 60)}-minute safety delay. Needs a little POL for gas.
        </div>
      )}
      {state.next === 'wait' && (
        <div className="small muted">
          Step 2 unlocks at {new Date(state.unlocksAt * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}{' '}
          (about {minutes} min). You can close the wallet and come back.
        </div>
      )}
      {state.next === 'withdraw' && (
        <div className="small muted">Step 2 of 2: withdraw to your wallet and resume the trading wallet.</div>
      )}
      {notOwner && <div className="notice">This trading wallet is owned by another account.</div>}
      {w && (state.next === 'pause' || state.next === 'wait') && !busy && (
        <button className="link-btn small" style={{ alignSelf: 'flex-start' }} onClick={cancel}>
          Cancel withdrawal
        </button>
      )}
      <ErrorNote error={error} />
      {needGas && state.next !== 'wait' && <GasTopUp gas={needGas} onFunded={() => void step()} />}
      {state.next !== 'wait' && !notOwner && !needGas && (
        <Button small loading={busy} onClick={step}>
          {state.next === 'pause'
            ? w
              ? 'Start withdrawal'
              : 'Start recovery'
            : state.next === 'withdraw'
              ? 'Withdraw to my wallet'
              : 'Resume trading wallet'}
        </Button>
      )}
    </div>
  );
}

/** Starts moving pUSD from the trading wallet back to the main wallet. */
function WithdrawSheet({
  accountId,
  balance,
  owner,
  onClose,
  onStarted,
}: {
  accountId: string;
  balance: string;
  owner: string;
  onClose: () => void;
  onStarted: () => void;
}) {
  const [amount, setAmount] = useState('');
  /** Max withdraws everything, including sub-cent dust the field doesn't show. */
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const max = Number(balance);
  const amt = Number(amount);
  const problem = amount && !(amt > 0) ? 'Enter an amount' : !all && amt > max ? `You have ${usd(max)} to withdraw` : undefined;

  return (
    <Sheet title="Withdraw to your wallet" onClose={onClose}>
      <div className="stack" style={{ gap: 12 }} data-testid="withdraw-sheet">
        <div>
          <div className="row small" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <label htmlFor="withdraw-amount" className="muted" style={{ fontWeight: 600 }}>
              Amount
            </label>
            <span className="muted num">Available {usd(max)}</span>
          </div>
          <div className="amount-input">
            <span className="amount-prefix">$</span>
            <input
              id="withdraw-amount"
              className="num"
              inputMode="decimal"
              placeholder="0"
              autoComplete="off"
              autoFocus
              value={amount}
              onChange={(e) => {
                setAll(false);
                setAmount(e.target.value.replace(/[^0-9.]/g, ''));
              }}
            />
          </div>
          <div className="quick-amounts">
            {[0.25, 0.5].map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => {
                  setAll(false);
                  setAmount(String(floorTo(max * f, 0.01)));
                }}
              >
                {f * 100}%
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setAll(true);
                setAmount(String(floorTo(max, 0.01)));
              }}
            >
              Max
            </button>
          </div>
        </div>

        <div className="panel stack" style={{ gap: 6 }}>
          <div className="kv">
            <span>To</span>
            <span className="num">{shortAddress(owner)} · Polygon</span>
          </div>
          <div className="kv">
            <span>Arrives in</span>
            <span>About 1 hour</span>
          </div>
          <div className="kv">
            <span>Network fee</span>
            <span>A few cents of POL</span>
          </div>
        </div>
        <div className="small muted">
          Your trading wallet has a 60-minute safety delay before money can leave it. Trading keeps working meanwhile, but cancel
          open orders that would need this money. You can close the wallet and come back to finish.
        </div>
        {problem && <div className="small neg">{problem}</div>}
        <ErrorNote error={error} />
        <Button
          block
          loading={busy}
          disabled={!(amt > 0) || !!problem}
          data-testid="withdraw-start"
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              await api.predictionWithdrawStart(accountId, all ? 'all' : amount);
              onStarted();
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {amt > 0 ? `Withdraw ${usd(all ? floorTo(max, 0.01) : amt)}` : 'Withdraw'}
        </Button>
      </div>
    </Sheet>
  );
}

/** Prompts for the POL the next recovery step needs, polls the balance, and fires onFunded once it's there. */
function GasTopUp({ gas, onFunded }: { gas: { address: string; have: string; needed: string }; onFunded: () => void }) {
  const { account } = useWallet();
  const [qr, setQr] = useState<string>();
  const fired = useRef(false);
  useEffect(() => {
    QRCode.toDataURL(gas.address, { margin: 1, width: 240, color: { dark: '#0b0b0d', light: '#ffffff' } }).then(setQr, () => {});
  }, [gas.address]);
  useEffect(() => {
    if (!account) return;
    const t = setInterval(async () => {
      try {
        const g = await api.predictionRecoveryGas(account.id);
        if (!fired.current && BigInt(g.have) >= BigInt(g.needed)) {
          fired.current = true;
          clearInterval(t);
          onFunded();
        }
      } catch {
        // Keep polling.
      }
    }, 6000);
    return () => clearInterval(t);
  }, [account, onFunded]);
  const missing = BigInt(gas.needed) - BigInt(gas.have);
  return (
    <div className="stack" style={{ gap: 8 }} data-testid="gas-topup">
      <div className="notice info">
        Your account needs about <strong>{formatAmount(missing > 0n ? missing : 0n, 18, 4)} POL</strong> on Polygon to pay the
        network fee (a few cents). Send POL to the address below from any wallet or exchange. Recovery continues automatically
        once it arrives.
      </div>
      <div className="row" style={{ alignItems: 'center' }}>
        {qr && <img src={qr} alt="QR code for your Polygon address" width={88} height={88} />}
        <div style={{ minWidth: 0 }}>
          <div className="small muted">Your Polygon address</div>
          <div className="mono">{gas.address}</div>
          <CopyButton text={gas.address} label="Copy address" />
        </div>
      </div>
      <div className="row small muted">
        <Spinner size={12} /> Waiting for POL…
      </div>
      <Button small variant="secondary" onClick={() => navigate('/swap', { mode: 'bridge', toNetwork: 'polygon', to: 'native' })}>
        Bridge POL from another network
      </Button>
    </div>
  );
}

// ------------------------------------------------------------------ markets

type VenueFilter = Venue | 'all';
const PAGE = 30;
/** Per venue when listing them all together; merged by 24h volume. */
const ALL_PAGE = 15;

/**
 * One page of markets: one venue's, or every venue's merged by 24h volume. `loaded` counts what each
 * venue has already shown, so the next page continues each list; `exhausted` lists venues with no more.
 */
async function marketPage(
  filter: VenueFilter,
  q: { category: Category; subcategory?: string; expirationAfter?: string },
  loaded: PredictionEvent[],
  discovery = false,
  directUrl?: string,
): Promise<{ events: PredictionEvent[]; exhausted: Venue[] }> {
  const venues = filter === 'all' ? VENUES : [filter];
  const limit = filter === 'all' && !discovery ? ALL_PAGE : PAGE;
  const pages = await Promise.allSettled(
    venues.map((venue) => {
      const query = { venue, ...q, limit, offset: loaded.filter((e) => e.venue === venue).length };
      return directUrl ? discoverMarkets({ dataUrl: directUrl }, query) : api.predictionMarkets(query);
    }),
  );
  // One venue being down shouldn't hide the others; with nothing at all, say why.
  if (pages.every((p) => p.status === 'rejected')) throw (pages[0] as PromiseRejectedResult).reason;
  const exhausted = venues.filter(
    (_, i) => pages[i].status === 'rejected' || (pages[i] as PromiseFulfilledResult<PredictionEvent[]>).value.length < limit,
  );
  const events = pages
    .flatMap((p) => (p.status === 'fulfilled' ? p.value : []))
    .sort((a, b) => (b.volume24h ?? 0) - (a.volume24h ?? 0));
  return { events, exhausted };
}

type ListEvent = LinkedEvent;

async function withLinks(events: ListEvent[]): Promise<Record<string, MarketLink> | null> {
  const ids = events.filter((e) => e.outcomes.length > 0 && !e.linkId).flatMap((e) => contractKeys(leadingOutcome(e)));
  if (!ids.length) return {};
  return api.predictionLinks(ids).catch(() => null);
}

/** Lists from earlier visits this session, shown at once while they refresh. */
const listCache = new Map<string, ListEvent[]>();

function MarketList() {
  const route = useRoute();
  const asked = route.query.get('venue');
  // Every venue together by default; `?venue=` still narrows to one.
  const venue: VenueFilter = VENUES.find((v) => v === asked) ?? 'all';
  const category = CATEGORIES.find((c) => c === route.query.get('category')) ?? 'all';
  const choose = (value: Category) => navigate('/predict', { ...Object.fromEntries(route.query), category: value }, true);
  // Keep four complete shortcuts visible, including a category selected from the menu.
  const shortcuts = CATEGORIES.slice(0, 4);
  if (!shortcuts.includes(category)) shortcuts[3] = category;
  return (
    <div className="prediction-markets">
      <div className="prediction-tools">
        <button type="button" className="search-field" onClick={() => navigate('/predict/search')} data-testid="open-search">
          <Icon name="search" size={16} /> Search markets
        </button>
        <button className="chip" onClick={() => navigate('/predict/discover')} title="Explore events across exchanges">
          <Icon name="globe" size={15} /> Discover
        </button>
      </div>
      <div className="category-picker">
        <div className="chip-row" role="tablist" aria-label="Categories">
          {shortcuts.map((c) => (
            <button
              key={c}
              role="tab"
              aria-selected={category === c}
              className={`chip ${category === c ? 'active' : ''}`}
              onClick={() => choose(c)}
            >
              {categoryName(c)}
            </button>
          ))}
        </div>
        <label>
          <Icon name="chevronDown" size={15} />
          <select aria-label="All categories" value={category} onChange={(e) => choose(e.target.value as Category)}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {categoryName(c)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <MarketResults key={venue + '|' + category} venue={venue} category={category} />
    </div>
  );
}

function categoryName(c: Category) {
  return c === 'all' ? 'Trending' : c[0].toUpperCase() + c.slice(1);
}

/** Keep the highest-volume result from each topic ahead of repeats from a single topic. */
function discoveryRows(events: ListEvent[], days: number) {
  const cutoff = Date.now() + days * 86_400_000;
  const rounds: ListEvent[][] = [];
  const seen = new Map<string, number>();
  for (const event of events) {
    const end = Date.parse(event.expiration ?? '');
    if (Number.isFinite(end) ? end <= cutoff : days > 0) continue;
    const topic = event.category?.toLowerCase() || 'other';
    const index = seen.get(topic) ?? 0;
    (rounds[index] ??= []).push(event);
    seen.set(topic, index + 1);
  }
  return rounds.flat();
}

export function MarketResults({
  venue,
  category,
  days,
  subcategory,
  directUrl,
}: {
  venue: VenueFilter;
  category: Category;
  days?: number;
  subcategory?: string;
  directUrl?: string;
}) {
  // Keep the same cutoff across pages. Discover remounts the list when its filters change.
  const [expirationAfter] = useState(() => (days ? new Date(Date.now() + days * 86_400_000).toISOString() : undefined));
  const cacheKey = `${venue}|${category}|${days ?? 'markets'}|${subcategory ?? ''}|${directUrl ?? ''}`;
  const raw = useRef<PredictionEvent[]>([]);
  const discovery = days !== undefined;
  const [events, setEvents] = useState<ListEvent[] | undefined>(() => listCache.get(cacheKey));
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhausted, setExhausted] = useState<Venue[]>([]);
  const done = venue === 'all' ? VENUES.every((v) => exhausted.includes(v)) : exhausted.includes(venue);

  useEffect(() => {
    let stale = false;
    marketPage(venue, { category, subcategory, expirationAfter }, [], discovery, directUrl)
      .then(async (page) => {
        if (stale) return;
        raw.current = page.events;
        cacheEvents(page.events);
        if (!listCache.has(cacheKey)) setEvents(page.events);
        setExhausted(page.exhausted);
        const merged = mergeLinked(page.events, await withLinks(page.events));
        if (stale) return;
        listCache.set(cacheKey, merged);
        setEvents(merged);
      })
      .catch((e: Error) => !stale && setError(e.message));
    return () => {
      stale = true;
    };
  }, [venue, category, cacheKey, discovery, subcategory, expirationAfter, directUrl]);

  const more = async () => {
    setLoadingMore(true);
    setError(undefined);
    try {
      const page = await marketPage(venue, { category, subcategory, expirationAfter }, raw.current, discovery, directUrl);
      raw.current = [...raw.current, ...page.events];
      cacheEvents(page.events);
      const links = await withLinks(page.events);
      // Appended, not re-sorted, so rows already on screen stay put.
      setEvents((cur) => {
        const next = mergeLinked([...(cur ?? []), ...page.events.filter((n) => !cur?.some((c) => c.id === n.id))], links);
        listCache.set(cacheKey, next);
        return next;
      });
      setExhausted((cur) => [...new Set([...cur, ...page.exhausted])]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  const valid = events?.filter((e) => e.outcomes.length);
  const listed = valid && days !== undefined ? discoveryRows(valid, days) : valid;
  return (
    <div className="prediction-results">
      <div className="prediction-columns label">
        <span>Market</span>
        <span>Chance</span>
      </div>
      <ErrorNote error={error} />
      {!events && !error && <ListSkeleton />}
      {listed && !listed.length && (
        <Empty title="No markets found">
          {discovery ? 'Try a shorter time frame or another topic.' : 'Try another category.'}
        </Empty>
      )}
      <div className="list" data-testid="market-list">
        {listed?.map((e) => (
          <EventRow key={e.linkId ?? e.id} event={e} discovery={discovery} />
        ))}
      </div>
      {events && events.length > 0 && !done && (
        <Button variant="secondary" small block loading={loadingMore} onClick={more}>
          Load more
        </Button>
      )}
    </div>
  );
}

export function ListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="list" aria-busy="true" aria-label="Loading markets">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="list-item">
          <span className="market-thumb skeleton" />
          <div className="main stack" style={{ gap: 6 }}>
            <span className="skeleton" style={{ height: 12, width: `${70 - i * 6}%` }} />
            <span className="skeleton" style={{ height: 10, width: '35%' }} />
          </div>
          <span className="skeleton" style={{ height: 18, width: 36 }} />
        </div>
      ))}
    </div>
  );
}

function EventRow({ event, discovery }: { event: ListEvent; discovery: boolean }) {
  const single = event.outcomes.length === 1;
  const lead = leadingOutcome(event);
  const outcome = single ? (event.sides?.[0] ?? 'Yes') : (lead.label ?? lead.title);
  const ends = event.expiration ? Date.parse(event.expiration) : NaN;
  const details = [
    discovery && event.category && event.category !== 'all' && event.category,
    discovery &&
      Number.isFinite(ends) &&
      'Ends ' + new Date(ends).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
    event.volume24h != null && `${compactUsd(event.volume24h)} vol 24h`,
    !single && `${event.outcomes.length} outcomes`,
    !discovery &&
      single &&
      Number.isFinite(ends) &&
      'Ends ' + new Date(ends).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    single && event.sides?.join(' vs '),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      className="list-item market-row"
      // Warm the market screen on press, so it opens with its data.
      onPointerDown={() => single && prefetchMarket(event.outcomes[0].marketId)}
      onClick={() =>
        single
          ? navigate('/predict/market', { id: event.outcomes[0].marketId, ...venueHint(event.listedCount) })
          : navigate('/predict/event', { id: event.id })
      }
    >
      <Thumb image={event.image} title={event.title} />
      <div className="main">
        <div className="title market-row-title">{event.title}</div>
        {!single && <span className="small muted">Leader · </span>}
        <ContractVenues count={event.listedCount} matched={single ? !!event.linkId : event.leadMatched} />
        <div className="sub ellipsis" title={details}>
          {details || event.category || 'Yes / No'}
        </div>
      </div>
      <Chance price={lead.price} outcome={outcome} />
    </button>
  );
}

// ------------------------------------------------------------------ positions & orders

const usd = (v: number) =>
  `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedUsd = (v: number) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toFixed(2)}`;
const signedPct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
const shareCount = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });

function timeAgo(iso?: string): string | undefined {
  if (!iso) return undefined;
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(s)) return undefined;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const outcomeTone = (o: string) => (/^no$/i.test(o) ? 'no' : /^yes$/i.test(o) ? 'yes' : 'neutral');

export function Chance({ price, outcome }: { price?: number; outcome?: string }) {
  return (
    <div className="end prediction-chance">
      <div className="prob num">{pct(price)}</div>
      {outcome && (
        <div className="sub ellipsis" title={outcome}>
          {outcome}
        </div>
      )}
    </div>
  );
}

export function Thumb({ image, title }: { image?: string; title: string }) {
  const [failed, setFailed] = useState<string>();
  return image && failed !== image ? (
    <img className="market-thumb" src={image} alt="" onError={() => setFailed(image)} />
  ) : (
    <span className="market-thumb market-thumb-letter" aria-hidden="true">
      {title
        .split(/\s+/)
        .filter((word) => word && !/^(will|what|which|the|is|a|an|in|to|by|be|at|on|of)$/i.test(word))
        .slice(0, 2)
        .map((word) => word[0])
        .join('')
        .toUpperCase() || '?'}
    </span>
  );
}

function Positions({ accountId, combos }: { accountId: string; combos: boolean }) {
  // Shown at once on revisit, refreshed behind it.
  const { data, error, refreshError, refreshing, reload } = usePositions(accountId, true);
  const coverage = useContractLinks(data?.positions);
  const { state } = useWallet();
  // Same key and options as the combos screen, so the two share one cache entry.
  const comboQuery = useQuery<ComboPosition[]>(
    combos ? `p/combos/${accountId}/${state.settings.apis.kairosExecutionUrl}` : undefined,
    () => api.predictionCombos(accountId),
    { refreshMs: 15_000 },
  );
  const liveCombos = combos ? (comboQuery.data ?? []).filter((c) => Number(c.sharesBalance) > 0) : [];
  if (error) return <ErrorNote error={error} />;
  if (!data) return <ListSkeleton rows={3} />;
  const { totals } = data;
  const valued = data.positions.every((p) => p.value !== undefined);
  const priced = data.positions.every((p) => p.avgPrice !== undefined);
  const open = data.positions.filter((p) => p.state === 'open');
  const resolved = data.positions.filter((p) => p.state !== 'open');
  return (
    <div className="stack" style={{ gap: 12 }}>
      {data.hlUnavailable && (
        <div role="status" className="small muted center">
          Couldn’t verify HL balances. Positions may be incomplete.
        </div>
      )}
      {refreshError && (
        <div role="status" className="small muted center">
          Couldn’t refresh positions. Showing the last update.
        </div>
      )}
      {!data.positions.length && !liveCombos.length && (
        <div className="small muted center stack" style={{ gap: 6 }}>
          <span role="status">{refreshing ? 'Checking positions…' : 'No open positions reported yet.'}</span>
          <span>Recent fills can take a moment to appear.</span>
          <div>
            <button className="link-btn" onClick={() => navigate('/predict', { tab: 'orders', view: 'history' }, true)}>
              Order history
            </button>
            {' · '}
            <button className="link-btn" disabled={refreshing} onClick={() => void reload()}>
              Refresh
            </button>
          </div>
        </div>
      )}
      {data.positions.length > 0 && (
        <div className="portfolio-summary" data-testid="positions-summary">
          <div>
            <div className="small muted">Positions value</div>
            <div className="portfolio-value num">{valued ? usd(totals.value) : '—'}</div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div className="small muted">Unrealized P&amp;L</div>
            <div className={`num portfolio-pnl ${totals.pnl >= 0 ? 'pos' : 'neg'}`}>
              {priced && valued ? signedUsd(totals.pnl) : '—'}
              {priced && valued && totals.pnlPct !== undefined && <span className="small"> ({signedPct(totals.pnlPct)})</span>}
            </div>
          </div>
        </div>
      )}
      <div className="stack" style={{ gap: 8 }} data-testid="position-list">
        {open.map((p) => (
          <PositionCard coverage={coverage(p)} key={p.key} p={p} accountId={accountId} />
        ))}
      </div>
      {resolved.length > 0 && (
        <>
          <div className="section-label">Resolved</div>
          <div className="stack" style={{ gap: 8 }}>
            {resolved.map((p) => (
              <PositionCard coverage={coverage(p)} key={p.key} p={p} accountId={accountId} />
            ))}
          </div>
        </>
      )}
      {liveCombos.length > 0 && <ComboPositions combos={liveCombos} />}
      {data.historyUnavailable && (
        <div className="small muted center" role="status">
          {data.history.length ? 'Closed positions may be out of date.' : 'Couldn’t load closed positions.'}{' '}
          <button className="link-btn" disabled={refreshing} onClick={() => void reload()}>
            {refreshing ? 'Refreshing…' : 'Retry'}
          </button>
        </div>
      )}
      {data.history.length > 0 && <ClosedPositions history={data.history} realized={totals.realized} />}
    </div>
  );
}

/** Open combos (parlays) next to single positions; trading and redeeming stay on the combos screen. */
function ComboPositions({ combos }: { combos: ComboPosition[] }) {
  const open = () => navigate('/predict/combos', { tab: 'positions' });
  return (
    <div className="stack" style={{ gap: 8 }} data-testid="combo-positions">
      <div className="section-label">Combos</div>
      {combos.map((c) => {
        const lost = c.legs.some((leg) => leg.legStatus === 'RESOLVED_LOSS');
        const status = c.redeemable
          ? 'Ready to redeem'
          : lost
            ? 'Lost'
            : c.legsPending > 0
              ? `${c.legsPending} pending`
              : 'Settled';
        return (
          <button type="button" className="position-card combo-preview" key={c.comboPositionId} onClick={open}>
            <span className="combo-preview-head">
              <strong>{c.legs.length}-leg combo</strong>
              <span className="num">{shareCount(Number(c.sharesBalance))} shares</span>
            </span>
            {c.legs.slice(0, 4).map((leg) => {
              const title = leg.title?.trim() || 'Market unavailable';
              const outcome = leg.outcomeLabel?.trim() || leg.outcome?.trim() || '—';
              const side = outcome.toLowerCase();
              return (
                <span className="combo-preview-leg" key={leg.legPositionId} title={title + ' · ' + outcome}>
                  <Thumb image={leg.imageUrl} title={title} />
                  <span className="combo-preview-question">{title}</span>
                  <span className={'combo-leg-side ' + (side === 'yes' || side === 'no' ? side : '')}>{outcome}</span>
                </span>
              );
            })}
            <span className="combo-preview-foot">
              <span className={c.redeemable ? 'pos' : lost ? 'neg' : ''}>{status}</span>
              <span>
                {c.legs.length > 4 ? `View all ${c.legs.length} legs` : 'View combo'}
                <Icon name="chevronRight" size={13} />
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const CLOSED_PREVIEW = 5;

/** Positions sold down to nothing, with what each one made or lost. */
function ClosedPositions({ history, realized }: { history: PositionView[]; realized?: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? history : history.slice(0, CLOSED_PREVIEW);
  const coverage = useContractLinks(shown);
  return (
    <>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
        <div className="section-label">Closed</div>
        {realized !== undefined && (
          <div className="small num" data-testid="realized-total">
            <span className="muted">Realized P&amp;L </span>
            <span className={realized >= 0 ? 'pos' : 'neg'} style={{ fontWeight: 600 }}>
              {signedUsd(realized)}
            </span>
          </div>
        )}
      </div>
      <div className="stack" style={{ gap: 8 }} data-testid="closed-list">
        {shown.map((p) => (
          <ClosedCard count={coverage(p).count} key={p.key} p={p} />
        ))}
      </div>
      {history.length > CLOSED_PREVIEW && (
        <button className="link-btn small" onClick={() => setAll(!all)}>
          {all ? 'Show less' : `Show all ${history.length}`}
        </button>
      )}
    </>
  );
}

function ClosedCard({ p, count }: { count?: number | null; p: PositionView }) {
  const pnl = p.realizedPnl ?? 0;
  return (
    <div className="position-card closed" data-venue={p.venue}>
      <button
        className="position-main"
        onClick={() => p.marketId && navigate('/predict/market', { id: p.marketId, outcome: p.outcome, ...venueHint(count) })}
        disabled={!p.marketId}
      >
        <Thumb image={p.image} title={p.title} />
        <div className="main">
          <div className="position-title" title={venueName(p.venue)}>
            {p.title}
          </div>
          {p.subtitle && p.subtitle.trim() !== p.title.trim() && <div className="small muted ellipsis">{p.subtitle}</div>}
          <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
            <span className={`outcome-pill ${outcomeTone(p.outcome)}`}>{p.outcome}</span>
            <ContractVenues count={count} />
            {p.avgPrice !== undefined && <span className="small muted num">Avg {positionCents(p.avgPrice)}</span>}
          </div>
        </div>
        <div className="end">
          <div className={`num ${Math.abs(pnl) < 0.005 ? 'muted' : pnl > 0 ? 'pos' : 'neg'}`} style={{ fontWeight: 600 }}>
            {signedUsd(pnl)}
          </div>
          <div className="small muted">{p.closedAt ? `Closed ${timeAgo(p.closedAt)}` : 'Closed'}</div>
        </div>
      </button>
    </div>
  );
}

function PositionCard({ p, accountId, coverage }: { coverage: Coverage; p: PositionView; accountId: string }) {
  const [showRedeem, setShowRedeem] = useState(false);
  const go = (side?: 'buy' | 'sell') =>
    p.marketId &&
    navigate('/predict/market', { id: p.marketId, outcome: p.outcome, ...venueHint(coverage.count), ...(side ? { side } : {}) });
  return (
    <div className="position-card" data-venue={p.venue}>
      <button className="position-main" onClick={() => go()} disabled={!p.marketId}>
        <Thumb image={p.image} title={p.title} />
        <div className="main">
          <div className="position-title" title={venueName(p.venue)}>
            {p.title}
          </div>
          {p.subtitle && p.subtitle.trim() !== p.title.trim() && <div className="small muted ellipsis">{p.subtitle}</div>}
          <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
            <span className={`outcome-pill ${outcomeTone(p.outcome)}`}>{p.outcome}</span>
            <span className="small num" style={{ fontWeight: 550 }}>
              {shareCount(p.shares)} shares
            </span>
            <ContractVenues count={coverage.count} matched={p.state === 'open' && coverage.matched} />
          </div>
          {p.avgPrice !== undefined && (
            <div className="small muted num" style={{ marginTop: 3 }}>
              Avg {positionCents(p.avgPrice)}
              {p.state === 'open' && p.price !== undefined && ` → now ${positionCents(p.price)}`}
            </div>
          )}
        </div>
        <div className="end">
          {p.state === 'open' ? (
            <>
              <div className="num" style={{ fontWeight: 600 }}>
                {p.value !== undefined ? usd(p.value) : '—'}
              </div>
              {p.pnl !== undefined && (
                <div className={`small num ${p.pnl >= 0 ? 'pos' : 'neg'}`} style={{ fontWeight: 550 }}>
                  {signedUsd(p.pnl)}
                  {p.pnlPct !== undefined && ` (${signedPct(p.pnlPct)})`}
                </div>
              )}
            </>
          ) : (
            <>
              <span className={`status-badge ${p.state === 'won' ? 'filled' : 'failed'}`}>
                {p.state === 'won' ? 'Won' : 'Lost'}
              </span>
              {p.value !== undefined && (
                <div className="small num muted" style={{ marginTop: 4 }}>
                  {usd(p.value)}
                </div>
              )}
            </>
          )}
        </div>
      </button>
      {p.state === 'open' && p.marketId && (
        <div className="position-actions">
          {p.endDate && (
            <span className="small muted">
              Ends {new Date(p.endDate).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
            </span>
          )}
          <span className="spacer" />
          <button className="mini-btn" onClick={() => go('buy')}>
            Buy more
          </button>
          <button className="mini-btn strong" onClick={() => go('sell')} data-testid="sell-position">
            Sell
          </button>
        </div>
      )}
      {p.redemption && (
        <div className="position-actions">
          <span className="small muted">Winning shares</span>
          <span className="spacer" />
          <button className="mini-btn strong" onClick={() => setShowRedeem(true)}>
            Redeem
          </button>
        </div>
      )}
      {showRedeem && p.redemption && (
        <PositionIntentSheet
          accountId={accountId}
          title={p.title}
          draft={{ operation: 'redeem', ...p.redemption }}
          onClose={() => setShowRedeem(false)}
        />
      )}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pending',
  queued: 'Pending',
  locked: 'Pending',
  orphaned: 'Pending',
  executing: 'Sending',
  live: 'Open',
  open: 'Open',
  partial: 'Partly filled',
  filled: 'Filled',
  cancelled: 'Cancelled',
  expired: 'Expired',
  failed: 'Failed',
};

function Orders({ accountId }: { accountId: string }) {
  const { toast } = useWallet();
  const route = useRoute();
  const [open, setOpen] = useState(() => route.query.get('view') !== 'history');
  const { data: orders, error, reload } = useOrders(accountId, open);
  const coverage = useContractLinks(orders);
  const [busy, setBusy] = useState<string>();

  const cancel = async (ids: string[] | 'all') => {
    setBusy(ids === 'all' ? 'all' : ids[0]);
    try {
      await api.predictionCancel(accountId, ids);
      toast(ids === 'all' ? 'Open orders cancelled' : 'Order cancelled');
      // Off the open list at once; the refresh below confirms it.
      setQueryData<OrderView[]>(keys.orders(accountId, true), (cur) =>
        ids === 'all' ? [] : cur?.filter((o) => !ids.includes(o.id)),
      );
      invalidateAfterTrade(accountId);
      void reload();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="row">
        <div className="chip-row" style={{ flex: 1, padding: 0 }}>
          <button aria-pressed={open} className={`chip ${open ? 'active' : ''}`} onClick={() => setOpen(true)}>
            Open
          </button>
          <button aria-pressed={!open} className={`chip ${!open ? 'active' : ''}`} onClick={() => setOpen(false)}>
            History
          </button>
        </div>
        {open && !!orders?.length && (
          <Button small variant="secondary" loading={busy === 'all'} onClick={() => cancel('all')}>
            Cancel all
          </Button>
        )}
      </div>
      <ErrorNote error={error} />
      {!orders && !error && <ListSkeleton rows={3} />}
      {orders && !orders.length && (
        <Empty title={open ? 'No open orders' : 'No orders yet'}>
          {open ? 'Limit orders waiting to fill show up here.' : 'Orders you place show up here.'}
        </Empty>
      )}
      <div className="stack" style={{ gap: 8 }} data-testid="order-list">
        {orders?.map((o) => (
          <OrderCard count={coverage(o).count} key={o.id} o={o} busy={busy} onCancel={() => cancel([o.id])} />
        ))}
      </div>
    </div>
  );
}

function OrderCard({ o, busy, onCancel, count }: { count?: number | null; o: OrderView; busy?: string; onCancel: () => void }) {
  const fillPct = o.shares > 0 ? Math.min(1, o.filled / o.shares) : 0;
  const shownPrice = o.avgFillPrice ?? o.price;
  return (
    <div className="position-card">
      <button
        className="position-main"
        onClick={() => o.marketId && navigate('/predict/market', { id: o.marketId, ...venueHint(count) })}
        disabled={!o.marketId}
      >
        <Thumb image={o.image} title={o.title} />
        <div className="main">
          <div className="position-title">{o.title}</div>
          {o.subtitle && <div className="small muted ellipsis">{o.subtitle}</div>}
          <div className="row" style={{ gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
            <span className={`outcome-pill ${outcomeTone(o.outcome)}`}>
              {o.side === 'buy' ? 'Buy' : 'Sell'} {o.outcome}
            </span>
            <span className="small muted num">
              {shareCount(o.shares)} @ {positionCents(o.price)}
            </span>
            <VenueTag venue={o.venue} />
            <ContractVenues count={count} />
          </div>
        </div>
        <div className="end">
          <span className={`status-badge ${o.status}`}>{STATUS_LABEL[o.status] ?? o.status}</span>
          <div className="small muted" style={{ marginTop: 4 }}>
            {timeAgo(o.createdAt)}
          </div>
        </div>
      </button>
      {(o.open || o.filled > 0 || o.error) && (
        <div className="position-actions">
          <div style={{ flex: 1, minWidth: 0 }}>
            {o.error && o.status === 'failed' ? (
              <div className="small neg ellipsis" title={o.error}>
                {o.error}
              </div>
            ) : (
              <>
                <div className="small muted num">
                  {shareCount(o.filled)} of {shareCount(o.shares)} filled
                  {o.filled > 0 && shownPrice !== undefined && ` · avg ${positionCents(shownPrice)}`}
                  {o.filled > 0 && shownPrice !== undefined && ` · ${usd(o.filled * shownPrice)}`}
                </div>
                {o.open && (
                  <div className="fill-bar" aria-hidden="true">
                    <span style={{ width: `${fillPct * 100}%` }} />
                  </div>
                )}
              </>
            )}
          </div>
          {o.open && (
            <button className="mini-btn" disabled={!!busy} onClick={onCancel}>
              {busy === o.id ? <Spinner size={12} /> : 'Cancel'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
