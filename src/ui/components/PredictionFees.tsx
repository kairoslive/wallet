import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { formatAmount, formatUnits, shortAddress } from '../../core/format';
import {
  FEE_RAILS,
  MAX_FEE_DEBT_USD,
  feeStanding,
  feeUsd,
  type EstimatedFee,
  type FeeBlock,
  type FeeSettlement,
  type FeeVenue,
  type VenueFees,
} from '../../core/predictions/fees';
import {
  IDLE,
  SETTLE_STEPS,
  busy,
  canRetry,
  polling,
  settleProgress,
  settleStep,
  type FeeReview,
  type SettleState,
} from '../../core/predictions/feeFlow';
import type { PredictionOrderError } from '../../core/predictions/execution';
import type { Venue } from '../../core/predictions/venues';
import { explorerTxUrl } from '../../core/networks';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { useWallet } from '../lib/store';
import { invalidateAfterTrade, useFees } from '../lib/predictQueries';
import { Button, Spinner } from './ui';
import { Icon } from './Icon';
import { openTab } from './tx';

/** Positions header: what's owed, and the way to the Fees screen. */
export function PredictionFees({ accountId }: { accountId: string }) {
  const { data } = useFees(accountId);
  const owing = (data?.venues ?? []).filter((v) => BigInt(v.owedRaw) > 0n);
  const urgent = owing.some((v) => feeStanding(v).overThreshold);
  const total = owing.reduce((sum, v) => sum + Number(formatUnits(v.owedRaw, v.decimals)), 0);
  return (
    <button
      className={`mini-btn ${urgent ? 'warn' : ''}`}
      onClick={() => navigate('/predict/fees')}
      data-testid="fees-open"
      title="Trading fees owed"
    >
      Fees{owing.length ? ` · $${total.toFixed(2)}` : ''}
    </button>
  );
}

// ------------------------------------------------------------------ paying a settlement

/** Drives one venue's fee payment: open, approve, sign or send, then follow it until it's final. */
export function useSettlement(
  accountId: string,
  venue: FeeVenue,
  opts: { resume?: FeeSettlement; onConfirmed?: (settlement: FeeSettlement) => void } = {},
) {
  const [state, dispatch] = useReducer(settleStep, opts.resume, (resume): SettleState =>
    resume ? settleStep({ phase: 'opening' }, { type: 'opened', result: { kind: 'settlement', settlement: resume } }) : IDLE,
  );
  const current = useRef(state);
  current.current = state;
  const inflight = useRef(false);
  const [tick, setTick] = useState(0);
  const onConfirmed = useRef(opts.onConfirmed);
  onConfirmed.current = opts.onConfirmed;

  const open = useCallback(async () => {
    if (inflight.current || busy(current.current)) return;
    inflight.current = true;
    dispatch({ type: 'open' });
    try {
      dispatch({ type: 'opened', result: await api.predictionFeeOpen(accountId, venue) });
    } catch (e) {
      dispatch({ type: 'error', message: (e as Error).message });
    } finally {
      inflight.current = false;
    }
  }, [accountId, venue]);

  const approve = useCallback(
    async (broadcast: 'wallet' | 'kairos' = 'wallet') => {
      const s = current.current;
      if (inflight.current || s.phase !== 'review') return;
      inflight.current = true;
      const { settlement, gasMaxWei } = s.review;
      dispatch({ type: 'approve' });
      try {
        const paid = await api.predictionFeePay(accountId, {
          id: settlement.id,
          venue,
          amountRaw: settlement.amountRaw,
          treasury: settlement.treasury,
          gasMaxWei,
          broadcast,
        });
        dispatch({ type: 'paid', settlement: paid });
      } catch (e) {
        dispatch({ type: 'error', message: (e as Error).message });
      } finally {
        inflight.current = false;
      }
    },
    [accountId, venue],
  );

  // Reading a settlement is what moves it forward: poll while it confirms, even past a failed read.
  useEffect(() => {
    if (!polling(state)) return;
    const id = state.settlement.id;
    const timer = setTimeout(
      async () => {
        try {
          dispatch({ type: 'polled', settlement: await api.predictionFeeSettlement(accountId, id) });
        } catch {
          // A failed read leaves the payment as it was; read again.
        }
        setTick((t) => t + 1);
      },
      state.phase === 'submitted' ? 1500 : 2500,
    );
    return () => clearTimeout(timer);
  }, [accountId, state, tick]);

  const announced = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (state.phase === 'confirmed' && announced.current !== state.settlement.id) {
      announced.current = state.settlement.id;
      invalidateAfterTrade(accountId);
      onConfirmed.current?.(state.settlement);
    }
    if (state.phase === 'nothing' || state.phase === 'failed' || state.phase === 'expired') invalidateAfterTrade(accountId);
  }, [accountId, state]);

  return { state, open, approve };
}

function Steps({ state }: { state: SettleState }) {
  const { step, done } = settleProgress(state);
  const ended = state.phase === 'failed' || state.phase === 'expired' || state.phase === 'error';
  return (
    <ol className="settle-steps" aria-label="Payment progress">
      {SETTLE_STEPS.map((label, i) => {
        const cls = done || i < step ? 'done' : i === step ? (ended ? 'ended' : 'active') : '';
        return (
          <li key={label} className={cls} aria-current={i === step && !done ? 'step' : undefined}>
            <span className="settle-dot" aria-hidden>
              {cls === 'done' ? <Icon name="check" size={11} strokeWidth={3} /> : null}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}

/** A reason from Kairos or the chain as a sentence: capitalized, with a full stop. */
function sentence(text: string): string {
  const t = text.trim().replace(/^Refused to sign: /, 'Refused: ');
  if (!t) return '';
  return `${t[0].toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? '' : '.'}`;
}

const sameAddr = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function ReviewRows({ review, venue, wallet }: { review: FeeReview; venue: FeeVenue; wallet?: string }) {
  const rail = FEE_RAILS[venue];
  const s = review.settlement;
  const fromSelf = sameAddr(s.holdingWallet, wallet);
  const minutes = s.expiresAt ? Math.max(0, Math.round((Date.parse(s.expiresAt) - Date.now()) / 60_000)) : undefined;
  return (
    <div className="panel" data-testid="settle-review">
      <div className="kv">
        <span>Pay</span>
        <span className="num">
          {formatAmount(s.amountRaw, rail.decimals)} {rail.currency} · {feeUsd(s.amountRaw, rail.decimals)}
        </span>
      </div>
      <div className="kv">
        <span>From</span>
        <span title={s.holdingWallet}>
          {fromSelf ? 'This wallet' : 'Your trading wallet'} {shortAddress(s.holdingWallet)}
        </span>
      </div>
      <div className="kv">
        <span>To (Kairos treasury)</span>
        <span title={s.treasury} data-testid="settle-treasury">
          {shortAddress(s.treasury, 6)}
        </span>
      </div>
      <div className="kv">
        <span>Network</span>
        <span>{rail.network}</span>
      </div>
      <div className="kv">
        <span>Network fee</span>
        <span className="num">
          {review.kind === 'signature'
            ? 'None, Kairos pays it'
            : review.resuming
              ? 'Already signed'
              : review.gasMaxWei
                ? `Up to ${formatAmount(review.gasMaxWei, 18, 6)} ${rail.gasSymbol}`
                : '—'}
        </span>
      </div>
      {minutes !== undefined && (
        <div className="kv">
          <span>Approve within</span>
          <span>{minutes} min</span>
        </div>
      )}
    </div>
  );
}

/** What stops a reviewed payment from going through, in words; nothing when it can go. */
function reviewProblem(review: FeeReview, venue: FeeVenue): string | undefined {
  const rail = FEE_RAILS[venue];
  const s = review.settlement;
  if (review.balanceRaw !== undefined && BigInt(review.balanceRaw) < BigInt(s.amountRaw)) {
    const missing = BigInt(s.amountRaw) - BigInt(review.balanceRaw);
    return `${review.kind === 'signature' ? 'Your trading wallet' : 'This wallet'} holds ${feeUsd(review.balanceRaw, rail.decimals)} ${rail.currency} on ${rail.network}. Add ${feeUsd(missing, rail.decimals)} more, or sell shares, then pay.`;
  }
  if (review.kind === 'transaction' && !review.resuming) {
    if (!review.gasMaxWei) return `The ${rail.gasSymbol} network fee couldn't be estimated. Try again in a moment.`;
    if (review.gasBalanceWei !== undefined && BigInt(review.gasBalanceWei) < BigInt(review.gasMaxWei)) {
      return `Add a little ${rail.gasSymbol} on ${rail.network} to pay the network fee (up to ${formatAmount(review.gasMaxWei, 18, 6)} ${rail.gasSymbol}).`;
    }
  }
  return undefined;
}

/**
 * One venue's payment, start to finish. `autoOpen` opens the settlement at once (Settle and retry);
 * otherwise it starts from `resume` or a Settle now button.
 */
export function SettlePanel({
  accountId,
  venue,
  resume,
  autoOpen,
  onConfirmed,
  onClose,
  confirmedNote,
}: {
  accountId: string;
  venue: FeeVenue;
  resume?: FeeSettlement;
  autoOpen?: boolean;
  onConfirmed?: (settlement: FeeSettlement) => void;
  /** Cancel before approving, or Done once there's nothing left to do. */
  onClose?: () => void;
  confirmedNote?: string;
}) {
  const { account, state: wallet } = useWallet();
  const { state, open, approve } = useSettlement(accountId, venue, { resume, onConfirmed });
  const [kairosBroadcast, setKairosBroadcast] = useState(false);
  const rail = FEE_RAILS[venue];
  const started = useRef(false);
  useEffect(() => {
    if (autoOpen && !resume && !started.current) {
      started.current = true;
      void open();
    }
  }, [autoOpen, resume, open]);

  const progress = settleProgress(state);
  const network = wallet.settings.networks.find((n) => n.id === rail.networkId);
  const hash = 'settlement' in state && state.settlement?.transactionHash ? state.settlement.transactionHash : undefined;
  const review = state.phase === 'review' || state.phase === 'paying' ? state.review : undefined;
  const problem = state.phase === 'review' ? reviewProblem(state.review, venue) : undefined;

  if (state.phase === 'idle') {
    return (
      <Button block onClick={() => void open()} data-testid="settle-now">
        Settle now
      </Button>
    );
  }
  return (
    <div className="stack settle-panel" style={{ gap: 10 }} data-testid="settle-panel" data-phase={state.phase}>
      {state.phase !== 'nothing' && <Steps state={state} />}
      <div className="row small settle-status" role="status">
        {busy(state) && <Spinner size={14} />}
        {state.phase === 'confirmed' && <Icon name="check" size={15} />}
        <span>{progress.label}</span>
      </div>
      {review && <ReviewRows review={review} venue={venue} wallet={account?.evmAddress} />}
      {state.phase === 'review' && (
        <>
          {problem && <div className="notice">{problem}</div>}
          {state.review.kind === 'transaction' && !state.review.resuming && (
            <label className="row small muted settle-option">
              <input type="checkbox" checked={kairosBroadcast} onChange={(e) => setKairosBroadcast(e.target.checked)} />
              Sign it here and let Kairos broadcast it
            </label>
          )}
          <div className="small muted">
            {state.review.kind === 'signature'
              ? `You sign one transfer from your trading wallet. Kairos submits it and pays the gas.`
              : `This wallet sends one ${rail.currency} transfer and pays the ${rail.gasSymbol} gas.`}{' '}
            The amount and payee are checked against this payment before anything is signed.
          </div>
          <div className="row" style={{ gap: 8 }}>
            {onClose && (
              <Button variant="secondary" style={{ flex: 1 }} onClick={onClose}>
                Cancel
              </Button>
            )}
            <Button
              style={{ flex: 2 }}
              disabled={!!problem}
              onClick={() => void approve(kairosBroadcast ? 'kairos' : 'wallet')}
              data-testid="settle-approve"
            >
              Approve and pay {feeUsd(state.review.settlement.amountRaw, rail.decimals)}
            </Button>
          </div>
        </>
      )}
      {(state.phase === 'submitted' || state.phase === 'confirming') && (
        <div className="small muted">
          {venue === 'polymarket'
            ? 'Confirmation waits for a final block on Polygon, usually a few minutes.'
            : 'Confirmation waits for a final block on BNB Chain, usually seconds.'}{' '}
          The payment is on its way, so you can leave this screen; it shows here again when you come back.
        </div>
      )}
      {state.phase === 'confirmed' && (
        <div className="notice info" data-testid="settle-confirmed">
          Paid {feeUsd(state.settlement.amountRaw, rail.decimals)} in trading fees.{' '}
          {confirmedNote ?? 'Fees from fills after this payment opened stay owed.'}
        </div>
      )}
      {state.phase === 'nothing' && <div className="notice info">Nothing to pay: you don’t owe fees here.</div>}
      {(state.phase === 'failed' || state.phase === 'expired' || state.phase === 'error') && (
        <div className="notice error" data-testid="settle-problem">
          <strong>
            {state.phase === 'expired'
              ? 'This payment expired.'
              : state.phase === 'failed'
                ? 'This payment failed.'
                : 'The payment was not sent.'}
          </strong>{' '}
          {sentence(state.message)}
        </div>
      )}
      {hash && network?.explorerUrl && (
        <button className="link-btn small" onClick={() => openTab(explorerTxUrl(network, hash))}>
          View payment on explorer
        </button>
      )}
      {canRetry(state) && (
        <Button block onClick={() => void open()} data-testid="settle-retry">
          {state.phase === 'error' && !state.review ? 'Try again' : 'Try again with a new payment'}
        </Button>
      )}
      {onClose && (state.phase === 'confirmed' || state.phase === 'nothing' || canRetry(state)) && (
        <Button block variant="secondary" onClick={onClose}>
          {state.phase === 'confirmed' || state.phase === 'nothing' ? 'Done' : 'Not now'}
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ a buy refused for unpaid fees

/**
 * "You owe $X in fees; settle to keep buying", with Settle and retry: pays the venue's fees, waits for
 * the payment to confirm, then calls `onSettled` once so the screen can retry the buy.
 */
export function FeeBlockedNotice({
  accountId,
  error,
  onSettled,
}: {
  accountId: string;
  error: PredictionOrderError;
  onSettled: () => void;
}) {
  const fee: FeeBlock = error.fee ?? {};
  const [settling, setSettling] = useState(false);
  const venue = fee.venue;
  const rail = venue ? FEE_RAILS[venue] : undefined;
  const owed = rail && fee.owedRaw ? feeUsd(fee.owedRaw, rail.decimals) : undefined;
  const limit = rail && fee.thresholdRaw ? feeUsd(fee.thresholdRaw, rail.decimals) : undefined;
  const backstop =
    rail && fee.thresholdRaw && BigInt(fee.thresholdRaw) >= BigInt(MAX_FEE_DEBT_USD) * 10n ** BigInt(rail.decimals);
  return (
    <div className="fee-blocked stack" style={{ gap: 8 }} data-testid="fee-blocked">
      <div className="notice">
        <strong>You owe {owed ?? 'unpaid'} in fees; settle to keep buying.</strong>
        <div className="small">
          {limit
            ? backstop
              ? `Buys${rail ? ` on ${rail.network}` : ''} stop once ${limit} is owed.`
              : `Buys${rail ? ` on ${rail.network}` : ''} stop at ${limit} owed until it’s settled.`
            : 'Buys stop until the fees are settled.'}{' '}
          Selling still works.
        </div>
      </div>
      {!venue ? (
        <Button variant="secondary" onClick={() => navigate('/predict/fees')}>
          Open trading fees
        </Button>
      ) : settling ? (
        <SettlePanel
          accountId={accountId}
          venue={venue}
          autoOpen
          onConfirmed={() => onSettled()}
          onClose={() => setSettling(false)}
          confirmedNote="Retrying your buy…"
        />
      ) : (
        <Button onClick={() => setSettling(true)} data-testid="settle-and-retry">
          Settle and retry
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ before signing an order

/** The Kairos and partner fee an order is quoted at, shown before it's signed. */
export function EstimatedFeeRows({ fee, setupFirst, venue }: { fee?: EstimatedFee; setupFirst?: boolean; venue?: Venue }) {
  if (!fee) {
    return (
      <div className="kv" data-testid="estimated-fee">
        <span>Kairos fees</span>
        <span>
          {setupFirst
            ? 'Shown after setup, before you sign'
            : venue === 'hyperliquid'
              ? 'A builder fee, taken by Hyperliquid on each fill'
              : 'None on this order'}
        </span>
      </div>
    );
  }
  // Exact to the collateral's unit, so a sub-cent fee never rounds into another amount.
  const usd = (v: string) => {
    const [whole, frac = ''] = v.split('.');
    const digits = frac.replace(/0+$/, '');
    return `$${Number(whole).toLocaleString('en-US')}.${digits.length < 2 ? digits.padEnd(2, '0') : digits}`;
  };
  return (
    <div data-testid="estimated-fee">
      <div className="kv">
        <span>Kairos fee</span>
        <span className="num">{usd(fee.kairosFee)}</span>
      </div>
      <div className="kv">
        <span>Partner fee</span>
        <span className="num">{usd(fee.partnerFee)}</span>
      </div>
      <div className="kv">
        <span>Fees added to your balance</span>
        <span className="num" data-testid="estimated-fee-total">
          {usd(fee.totalFee)}
        </span>
      </div>
      <div className="small muted">
        Charged on fills and paid later in one settlement
        {fee.maxFeeBps !== undefined ? `; never more than ${(fee.maxFeeBps / 100).toFixed(2)}% of what fills` : ''}.
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the Fees screen's venue card

export function FeeVenueCard({ accountId, row }: { accountId: string; row: VenueFees }) {
  const rail = FEE_RAILS[row.venue];
  const standing = feeStanding(row);
  const open = row.settlement && row.settlement.status !== 'confirmed' ? row.settlement : undefined;
  const [paying, setPaying] = useState<boolean>(!!open && open.status === 'submitted');
  const pct = Math.round(standing.ratio * 100);
  const limitUsd = feeUsd(standing.limit, row.decimals);
  return (
    <div className="position-card fee-card" data-testid={`fee-venue-${row.venue}`}>
      <div className="stack" style={{ gap: 8, padding: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>{rail.network}</strong>
          <span className="small muted">{rail.currency}</span>
        </div>
        <div className="row fee-owed" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span className="small muted">{standing.credit ? 'Credit' : 'Owed'}</span>
          <span className="num" data-testid="fee-owed">
            <strong>{feeUsd(row.owedRaw.replace(/^-/, ''), row.decimals)}</strong>{' '}
            <span className="small muted">
              {formatAmount(row.owedRaw.replace(/^-/, ''), row.decimals)} {rail.currency}
            </span>
          </span>
        </div>
        <div
          className={`fee-meter ${standing.blocked ? 'full' : standing.overThreshold ? 'over' : ''}`}
          role="meter"
          aria-label={`Owed against the ${limitUsd} limit`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
        <div className="small muted" data-testid="fee-limit">
          {row.settlementBlocking
            ? `Buys stop at ${feeUsd(row.thresholdRaw, row.decimals)} owed until you settle.`
            : `Settle any time from ${feeUsd(row.thresholdRaw, row.decimals)}. Buys continue until ${limitUsd} is owed.`}{' '}
          Sells are never refused.
        </div>
        {standing.blocked && (
          <div className="notice" data-testid="fee-blocked-now">
            Buys here are paused until you settle.
          </div>
        )}
        {standing.credit && <div className="small muted">You paid ahead: the credit covers your next fees.</div>}
        {open && !paying && (
          <div className="small muted" data-testid="fee-open-settlement">
            Open payment: {SETTLEMENT_LABEL[open.status]}
            {open.failure ? ` (${open.failure})` : ''}
          </div>
        )}
        {paying ? (
          <SettlePanel
            accountId={accountId}
            venue={row.venue}
            resume={open?.status === 'submitted' ? open : undefined}
            autoOpen
            onClose={() => setPaying(false)}
          />
        ) : (
          (standing.owed > 0n || open) && (
            <Button block onClick={() => setPaying(true)} data-testid={`settle-${row.venue}`}>
              {open?.status === 'awaiting_signature' ? 'Continue payment' : 'Settle now'}
            </Button>
          )
        )}
      </div>
    </div>
  );
}

const SETTLEMENT_LABEL: Record<FeeSettlement['status'], string> = {
  awaiting_signature: 'waiting for your approval',
  submitted: 'submitted, confirming',
  confirmed: 'confirmed',
  failed: 'failed',
  expired: 'expired',
};
