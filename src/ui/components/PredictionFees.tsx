import { STAGING_BUILD } from '../../shared/build';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { formatAmount, formatUnits, shortAddress } from '../../core/format';
import {
  FINAL_SETTLEMENT,
  FEE_RAILS,
  MAX_FEE_DEBT_USD,
  feeRailOf,
  feeStanding,
  feeUsd,
  isDirectUnifiedFeeRail,
  isFeeVenue,
  type DirectUnifiedFeeRail,
  type EstimatedFee,
  type FeeBlock,
  type FeeSettlement,
  type FeeSummary,
  type FeeTarget,
  type FeeVenue,
  type VenueFees,
} from '../../core/predictions/fees';
import type { SorFeeEstimate } from '../../core/predictions/types';
import {
  AUTO_PAY_MAX_USD,
  IDLE,
  SETTLE_STEPS,
  busy,
  canRetry,
  currentSettlement,
  polling,
  reviewProblem,
  settleProgress,
  settleStep,
  type FeeReview,
  type SettleState,
} from '../../core/predictions/feeFlow';
import { PredictionOrderError } from '../../core/predictions/execution';
import type { Venue } from '../../core/predictions/venues';
import { explorerTxUrl } from '../../core/networks';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { useWallet } from '../lib/store';
import { invalidateAfterTrade, useFees } from '../lib/predictQueries';
import { Button, Spinner } from './ui';
import { Icon } from './Icon';
import { openTab } from './tx';

/** Positions header: what's owed (legacy per-venue + unified Enterprise SOR), and the way to the Fees screen. */
export function PredictionFees({ accountId }: { accountId: string }) {
  const { data } = useFees(accountId);
  const owing = (data?.venues ?? []).filter((v) => BigInt(v.owedRaw) > 0n);
  const unifiedOwed = data?.unifiedOwedMicroUsd ? BigInt(data.unifiedOwedMicroUsd) : 0n;
  const urgent = owing.some((v) => feeStanding(v).overThreshold) || unifiedOwed > 0n;
  const total =
    owing.reduce((sum, v) => sum + Number(formatUnits(v.owedRaw, v.decimals)), 0) +
    (unifiedOwed > 0n ? Number(formatUnits(unifiedOwed, 6)) : 0);
  const hasDebt = owing.length > 0 || unifiedOwed > 0n;
  return (
    <button
      className={`mini-btn ${urgent ? 'warn' : ''}`}
      onClick={() => navigate('/predict/fees')}
      data-testid="fees-open"
      title="Trading fees owed"
    >
      Fees{hasDebt ? ` · $${total.toFixed(2)}` : ''}
    </button>
  );
}

// ------------------------------------------------------------------ paying a settlement

export { AUTO_PAY_MAX_USD };
/** After paying (or trying to) on its own, the next refusal for the same venue or rail waits for the user. */
const AUTO_SETTLE_COOLDOWN_MS = 10 * 60_000;
const autoSettledAt = new Map<string, number>();
const autoKey = (accountId: string, target: FeeTarget | 'unified') => `${accountId}|${target}`;

/** Whether a refused buy may settle on its own now: once per venue/unified ledger every ten minutes, so it can't loop. */
export function autoSettleAllowed(accountId: string, target: FeeTarget | 'unified'): boolean {
  return Date.now() - (autoSettledAt.get(autoKey(accountId, target)) ?? 0) > AUTO_SETTLE_COOLDOWN_MS;
}

export function markAutoSettled(accountId: string, target: FeeTarget | 'unified') {
  autoSettledAt.set(autoKey(accountId, target), Date.now());
}

/** Why a payment that could go through on its own waits for the user, if it does. */
function waitsForUser(review: FeeReview, target: FeeTarget, limitRaw: string | undefined): string | undefined {
  const rail = feeRailOf(target);
  const amount = BigInt(review.settlement.amountRaw);
  if (limitRaw === undefined) return 'manual';
  if (review.treasuryChanged) return 'Kairos names a different fee address than your last payment. Check it, then pay.';
  if (amount > BigInt(limitRaw)) {
    return `This is more than the ${feeUsd(limitRaw, rail.decimals)} shown: fees from newer fills were added. Check it, then pay.`;
  }
  if (amount > BigInt(AUTO_PAY_MAX_USD) * 10n ** BigInt(rail.decimals)) {
    return `Fee payments over $${AUTO_PAY_MAX_USD} wait for you. Check it, then pay.`;
  }
  return undefined;
}

/**
 * Drives one venue or unified rail's fee payment: open, pay, then follow it until it's final. With
 * `autoPayUpToRaw` it pays on its own, as a second transaction the user doesn't approve, when nothing
 * needs them, the payment is at most that amount (taken when the payment starts) and at most $100,
 * and it pays the treasury this environment last paid. Anything else waits for an explicit Pay.
 */
export function useSettlement(
  accountId: string,
  target: FeeTarget,
  opts: {
    resume?: FeeSettlement;
    onConfirmed?: (settlement: FeeSettlement) => void;
    /** Kairos says nothing is owed (another payment got there first). */
    onNothing?: () => void;
    autoPayUpToRaw?: string;
  } = {},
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
  const onNothing = useRef(opts.onNothing);
  onNothing.current = opts.onNothing;
  const autoLimit = useRef(opts.autoPayUpToRaw);
  autoLimit.current = opts.autoPayUpToRaw;
  /** The limit as it stood when this payment started: later refreshes can't raise it. */
  const [limitRaw, setLimitRaw] = useState<string | undefined>(undefined);
  /** The settlement already paid on its own: never twice without the user asking again. */
  const autoPaid = useRef<string | undefined>(undefined);
  const failures = useRef(0);
  const notFound = useRef(0);
  const [pollError, setPollError] = useState<string>();

  const open = useCallback(async () => {
    if (inflight.current || busy(current.current)) return;
    inflight.current = true;
    autoPaid.current = undefined;
    failures.current = 0;
    notFound.current = 0;
    setPollError(undefined);
    setLimitRaw(autoLimit.current);
    dispatch({ type: 'open' });
    try {
      dispatch({ type: 'opened', result: await api.predictionFeeOpen(accountId, target) });
    } catch (e) {
      dispatch({ type: 'error', message: (e as Error).message });
    } finally {
      inflight.current = false;
    }
  }, [accountId, target]);

  const approve = useCallback(async () => {
    const s = current.current;
    if (inflight.current || s.phase !== 'review') return;
    inflight.current = true;
    const { settlement, gasMaxWei } = s.review;
    dispatch({ type: 'approve' });
    try {
      const paid = await api.predictionFeePay(accountId, {
        id: settlement.id,
        ...(isFeeVenue(target) ? { venue: target } : { rail: target }),
        amountRaw: settlement.amountRaw,
        treasury: settlement.treasury,
        gasMaxWei,
      });
      dispatch({ type: 'paid', settlement: paid });
    } catch (e) {
      dispatch({ type: 'error', message: (e as Error).message });
    } finally {
      inflight.current = false;
    }
  }, [accountId, target]);

  useEffect(() => {
    if (state.phase !== 'review') return;
    const { settlement } = state.review;
    if (autoPaid.current === settlement.id || reviewProblem(state.review, target)) return;
    if (waitsForUser(state.review, target, limitRaw)) return;
    autoPaid.current = settlement.id;
    void approve();
  }, [state, target, approve, limitRaw]);

  // Reading a settlement is what moves it forward: poll while it confirms. A failed read leaves the
  // payment as it was, so it reads again, more slowly, and says so after a few.
  useEffect(() => {
    if (!polling(state)) return;
    const id = state.settlement.id;
    const timer = setTimeout(
      async () => {
        try {
          dispatch({ type: 'polled', settlement: await api.predictionFeeSettlement(accountId, id) });
          failures.current = 0;
          notFound.current = 0;
          setPollError(undefined);
        } catch (e) {
          // Twice "not found" from Kairos itself: the payment isn't this wallet's (or no longer exists).
          if (e instanceof PredictionOrderError && e.code === 'FEE_SETTLEMENT_NOT_FOUND') {
            notFound.current += 1;
            if (notFound.current >= 2) {
              dispatch({ type: 'error', message: e.message, ended: 'failed' });
              return;
            }
          }
          failures.current += 1;
          if (failures.current >= 3) setPollError((e as Error).message);
        }
        setTick((t) => t + 1);
      },
      failures.current >= 3 ? 10_000 : state.phase === 'submitted' ? 1500 : 2500,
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
    if (state.phase === 'nothing' && announced.current !== 'nothing') {
      announced.current = 'nothing';
      onNothing.current?.();
    }
    if (state.phase === 'nothing' || state.phase === 'failed' || state.phase === 'expired') invalidateAfterTrade(accountId);
  }, [accountId, state]);

  const waiting =
    state.phase === 'review' && !reviewProblem(state.review, target) ? waitsForUser(state.review, target, limitRaw) : undefined;
  return { state, open, approve, waiting, pollError: polling(state) ? pollError : undefined };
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

/** What the payment moves, from where to whom: before it's paid, and as its receipt after. */
function ReviewRows({
  settlement: s,
  review,
  target,
  wallet,
}: {
  settlement: FeeSettlement;
  review?: FeeReview;
  target: FeeTarget;
  wallet?: string;
}) {
  const rail = feeRailOf(target);
  const fromSelf = sameAddr(s.holdingWallet, wallet);
  const waiting = s.status === 'awaiting_signature';
  const minutes = waiting && s.expiresAt ? Math.max(0, Math.round((Date.parse(s.expiresAt) - Date.now()) / 60_000)) : undefined;
  const gasless = (target === 'polymarket' || target === 'polygon:pusd') && !fromSelf;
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
          {gasless
            ? 'None, Kairos pays it'
            : review?.resuming
              ? 'Already signed'
              : review?.gasMaxWei
                ? `Up to ${formatAmount(review.gasMaxWei, 18, 6)} ${rail.gasSymbol}`
                : `Paid in ${rail.gasSymbol}`}
        </span>
      </div>
      {minutes !== undefined && (
        <div className="kv">
          <span>Pay within</span>
          <span>{minutes} min</span>
        </div>
      )}
    </div>
  );
}

/**
 * One venue or unified rail's payment, start to finish. `autoOpen` starts it at once; `autoPayUpToRaw`
 * lets it pay without a click (see {@link useSettlement}). `compact` is the one-line form a buy shows
 * while the wallet pays its fees first.
 */
export function SettlePanel({
  accountId,
  venue,
  rail: unifiedRail,
  resume,
  autoOpen,
  autoPayUpToRaw,
  compact,
  onConfirmed,
  onNothing,
  onClose,
  confirmedNote,
}: {
  accountId: string;
  venue?: FeeVenue;
  rail?: DirectUnifiedFeeRail;
  resume?: FeeSettlement;
  autoOpen?: boolean;
  autoPayUpToRaw?: string;
  compact?: boolean;
  onConfirmed?: (settlement: FeeSettlement) => void;
  onNothing?: () => void;
  /** Done once there's nothing left to do, or Not now when it couldn't go through. */
  onClose?: () => void;
  confirmedNote?: string;
}) {
  const target: FeeTarget = unifiedRail ?? venue ?? 'polymarket';
  const { account, state: wallet } = useWallet();
  const { state, open, approve, waiting, pollError } = useSettlement(accountId, target, {
    resume,
    onConfirmed,
    onNothing,
    autoPayUpToRaw,
  });
  const rail = feeRailOf(target);
  const started = useRef(false);
  useEffect(() => {
    if (autoOpen && !resume && !started.current) {
      started.current = true;
      void open();
    }
  }, [autoOpen, resume, open]);

  const progress = settleProgress(state);
  const network = wallet.settings.networks.find((n) => n.id === rail.networkId);
  const settlement = currentSettlement(state);
  const hash = settlement?.transactionHash ?? undefined;
  const review = state.phase === 'review' || state.phase === 'paying' ? state.review : undefined;
  const problem = state.phase === 'review' ? reviewProblem(state.review, target) : undefined;
  // Paid on its own unless something needs the user: then the review says what, and waits.
  const needsUser = state.phase === 'review' && !problem && !!waiting;
  const amount = settlement ? feeUsd(settlement.amountRaw, rail.decimals) : undefined;
  const label = compact
    ? state.phase === 'opening' || state.phase === 'paying' || (state.phase === 'review' && !problem && !waiting)
      ? `Paying the fees you owe on ${rail.network} first…`
      : state.phase === 'submitted' || state.phase === 'confirming'
        ? `Paid ${amount}. Waiting for ${rail.network} to confirm it…`
        : progress.label
    : progress.label;

  if (state.phase === 'idle') {
    return (
      <Button block onClick={() => void open()} data-testid="settle-now">
        Settle now
      </Button>
    );
  }
  return (
    <div className="stack settle-panel" style={{ gap: 10 }} data-testid="settle-panel" data-phase={state.phase}>
      {!compact && state.phase !== 'nothing' && <Steps state={state} />}
      <div className="row small settle-status" role="status">
        {(busy(state) || (state.phase === 'review' && !needsUser && !problem)) && <Spinner size={14} />}
        {state.phase === 'confirmed' && <Icon name="check" size={15} />}
        <span>{label}</span>
      </div>
      {settlement && (!compact || needsUser) && state.phase !== 'nothing' && (
        <ReviewRows settlement={settlement} review={review} target={target} wallet={account?.evmAddress} />
      )}
      {problem && <div className="notice">{problem}</div>}
      {needsUser && (
        <>
          <div className="small muted" data-testid="settle-waiting">
            {waiting !== 'manual'
              ? waiting
              : state.review.kind === 'signature'
                ? 'You sign one transfer from your trading wallet. Kairos submits it and pays the gas.'
                : `This wallet sends one ${rail.currency} transfer and pays the ${rail.gasSymbol} gas.`}
          </div>
          <Button block onClick={() => void approve()} data-testid="settle-approve">
            Pay {feeUsd(state.review.settlement.amountRaw, rail.decimals)}
          </Button>
        </>
      )}
      {!compact && (state.phase === 'submitted' || state.phase === 'confirming') && (
        <div className="small muted">
          {rail.chainId === 137
            ? 'Confirmation waits for a final block on Polygon, usually a few minutes.'
            : `Confirmation waits for a final block on ${rail.network}, usually seconds.`}{' '}
          The payment is on its way, so you can leave this screen; it shows here again when you come back.
        </div>
      )}
      {pollError && (
        <div className="notice" data-testid="settle-poll-error">
          Can’t check this payment right now ({sentence(pollError).replace(/\.$/, '')}). The payment itself is sent; this keeps
          checking.
        </div>
      )}
      {state.phase === 'confirmed' && (
        <div className="notice info" data-testid="settle-confirmed">
          Paid {amount} in trading fees. {confirmedNote ?? 'Fees from fills after this payment opened stay owed.'}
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
                : 'The payment didn’t finish.'}
          </strong>{' '}
          {sentence(state.message)}
        </div>
      )}
      {hash && network?.explorerUrl && !compact && (
        <button className="link-btn small" onClick={() => openTab(explorerTxUrl(network, hash))}>
          View payment on explorer
        </button>
      )}
      {(canRetry(state) || problem) && (
        <Button block onClick={() => void open()} data-testid="settle-retry">
          {state.phase === 'failed' || state.phase === 'expired' ? 'Try again with a new payment' : 'Try again'}
        </Button>
      )}
      {onClose && (state.phase === 'confirmed' || state.phase === 'nothing' || canRetry(state) || problem || pollError) && (
        <Button block variant="secondary" onClick={onClose}>
          {state.phase === 'confirmed' || state.phase === 'nothing' ? 'Done' : 'Not now'}
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ a buy refused for unpaid fees

/** Only suggest the relayed pUSD option when a separate deposit wallet is known.
 * A user's selection or an existing settlement always wins. Never start a payment here. */
function useFeeRails(summary?: FeeSummary) {
  const { account, state } = useWallet();
  const rails = (summary?.availableRails ?? []).filter(isDirectUnifiedFeeRail);
  const holding = summary?.venues.find((v) => v.venue === 'polymarket')?.holdingWallet;
  if (
    state.settings.preferGasSponsorship !== false &&
    account?.evmAddress &&
    holding &&
    !sameAddr(holding, account.evmAddress) &&
    rails.includes('polygon:pusd')
  ) {
    return ['polygon:pusd' as const, ...rails.filter((r) => r !== 'polygon:pusd')];
  }
  return rails;
}

/**
 * A buy or transfer Kairos refused until fees are settled: supports both legacy per-venue debt and
 * unified Enterprise SOR debt. Pays on its own once within cooldown, then calls `onSettled` to retry.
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
  const isUnified = !!fee.unified;
  const feesQuery = useFees(isUnified ? accountId : undefined, STAGING_BUILD ? { refreshMs: 3000, ttl: 0 } : undefined);
  const rails = useFeeRails(feesQuery.data);
  const settlement = feesQuery.data?.unifiedSettlement;
  const openUnifiedRail = settlement && !FINAL_SETTLEMENT.has(settlement.status) ? settlement.rail : undefined;
  const [selectedRail, setSelectedRail] = useState<DirectUnifiedFeeRail>(
    isDirectUnifiedFeeRail(openUnifiedRail) ? openUnifiedRail : rails[0],
  );
  const effectiveRail: DirectUnifiedFeeRail = isDirectUnifiedFeeRail(openUnifiedRail)
    ? openUnifiedRail
    : rails.includes(selectedRail)
      ? selectedRail
      : rails[0];
  const venue = isUnified ? undefined : fee.venue;
  const rail = venue ? FEE_RAILS[venue] : undefined;
  const owed = isUnified
    ? fee.unifiedOwedMicroUsd
      ? feeUsd(fee.unifiedOwedMicroUsd, 6)
      : undefined
    : rail && fee.owedRaw
      ? feeUsd(fee.owedRaw, rail.decimals)
      : undefined;
  const limit = isUnified
    ? fee.thresholdMicroUsd
      ? feeUsd(fee.thresholdMicroUsd, 6)
      : undefined
    : rail && fee.thresholdRaw
      ? feeUsd(fee.thresholdRaw, rail.decimals)
      : undefined;
  const backstop = isUnified
    ? !!fee.thresholdMicroUsd && BigInt(fee.thresholdMicroUsd) >= BigInt(MAX_FEE_DEBT_USD) * 1_000_000n
    : !!rail && !!fee.thresholdRaw && BigInt(fee.thresholdRaw) >= BigInt(MAX_FEE_DEBT_USD) * 10n ** BigInt(rail.decimals);
  // The worker owns automatic SOR payments. Only legacy fees use the inline payment flow.
  const cooldownKey = venue;
  const [eligible] = useState(() => !!cooldownKey && autoSettleAllowed(accountId, cooldownKey));
  const auto = !!cooldownKey && eligible;
  useEffect(() => {
    if (auto && cooldownKey) markAutoSettled(accountId, cooldownKey);
  }, [auto, accountId, cooldownKey]);
  if (STAGING_BUILD && isUnified) {
    const summary = feesQuery.data;
    const cleared = summary?.unifiedOwedMicroUsd != null && BigInt(summary.unifiedOwedMicroUsd) <= 0n && !openUnifiedRail;
    return (
      <div className="notice" role="status" data-testid="fee-blocked">
        {feesQuery.error ||
          (cleared
            ? 'Fees settled. Request a fresh quote.'
            : summary?.unifiedAuto?.message ||
              (settlement?.status === 'submitted'
                ? 'Waiting for fee payment confirmation…'
                : 'Checking automatic fee settlement…'))}
      </div>
    );
  }
  return (
    <div className="fee-blocked stack" style={{ gap: 8 }} data-testid="fee-blocked" data-auto={auto}>
      <div className="small muted">
        You owe {owed ?? 'unpaid'} in {isUnified ? 'SOR trading fees' : 'trading fees'}
        {limit ? (backstop ? `, the most trading allows (${limit})` : `, past the ${limit} limit`) : ''}
        {isUnified
          ? '. Review and settle the balance before requesting another quote.'
          : auto
            ? ', so the wallet pays them first, as a separate payment from your order.'
            : '. Kairos still refuses this trade after the last payment: pay what’s owed now, then it will be asked for again.'}
      </div>
      {isUnified && !effectiveRail ? (
        <div className="notice">Waiting for an available payment network.</div>
      ) : isUnified ? (
        <>
          {rails.length > 1 && !openUnifiedRail && (
            <label className="row small muted" style={{ justifyContent: 'space-between', gap: 8 }}>
              <span>Pay with</span>
              <select
                className="select"
                value={effectiveRail}
                onChange={(e) => setSelectedRail(e.target.value as DirectUnifiedFeeRail)}
                aria-label="Settlement rail"
                data-testid="unified-fee-rail"
              >
                {rails.map((r) => (
                  <option key={r} value={r}>
                    {feeRailOf(r).network} ({feeRailOf(r).currency})
                  </option>
                ))}
              </select>
            </label>
          )}
          <SettlePanel
            key={effectiveRail}
            accountId={accountId}
            rail={effectiveRail}
            compact
            onConfirmed={() => onSettled()}
            onNothing={() => onSettled()}
            confirmedNote="Getting your quote again…"
          />
        </>
      ) : venue ? (
        <SettlePanel
          accountId={accountId}
          venue={venue}
          compact
          autoOpen={auto}
          autoPayUpToRaw={auto ? fee.owedRaw : undefined}
          onConfirmed={() => onSettled()}
          onNothing={() => onSettled()}
          confirmedNote="Getting your quote again…"
        />
      ) : (
        <Button variant="secondary" onClick={() => navigate('/predict/fees')}>
          Open trading fees
        </Button>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ before signing an order

function formatExactUsd(v: string): string {
  const [whole, frac = ''] = v.split('.');
  const digits = frac.replace(/0+$/, '');
  return `$${Number(whole).toLocaleString('en-US')}.${digits.length < 2 ? digits.padEnd(2, '0') : digits}`;
}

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
  return (
    <div data-testid="estimated-fee">
      <div className="kv">
        <span>Kairos fee</span>
        <span className="num">{formatExactUsd(fee.kairosFee)}</span>
      </div>
      <div className="kv">
        <span>Partner fee</span>
        <span className="num">{formatExactUsd(fee.partnerFee)}</span>
      </div>
      <div className="kv">
        <span>Fees added to your balance</span>
        <span className="num" data-testid="estimated-fee-total">
          {formatExactUsd(fee.totalFee)}
        </span>
      </div>
      <div className="small muted">
        Charged on fills and paid right after, as a separate payment
        {fee.maxFeeBps !== undefined ? `; never more than ${(fee.maxFeeBps / 100).toFixed(2)}% of what fills` : ''}.
      </div>
    </div>
  );
}

/** The same fee in a few words, for the line beside the control that signs the order. */
export function feeBrief(fee: EstimatedFee | undefined, setupFirst?: boolean, venue?: Venue): string {
  if (fee) return feeSplit(fee.kairosFee, fee.partnerFee);
  return setupFirst ? 'Fees shown after setup' : venue === 'hyperliquid' ? 'Builder fee on fills' : 'No Kairos fees';
}

function feeSplit(kairos: string, partner: string) {
  return `Est. Kairos ${formatExactUsd(kairos)}${Number(partner) > 0 ? ` · Partner ${formatExactUsd(partner)}` : ''}`;
}

export function sorFeeBrief(estimate: SorFeeEstimate) {
  const split = feeSplit(estimate.estimatedKairosFeeUsd, estimate.estimatedPartnerFeeUsd);
  return estimate.billingMode === 'sor_shadow' ? `Preview only · ${split}` : split;
}

const BENCHMARK_LABEL: Record<SorFeeEstimate['benchmarkKind'], string> = {
  second_best_venue: '2nd-best venue',
  reference_venue: 'Reference venue',
  best_single_venue: 'Best single venue',
};

/** Pre-transaction Enterprise SOR fee & savings estimate shown on routed orders before signing. */
export function SorFeeEstimateRows({ estimate }: { estimate: SorFeeEstimate }) {
  const shadow = estimate.billingMode === 'sor_shadow';
  const benchPrice =
    estimate.estimatedBenchmarkPrice !== null ? `${(Number(estimate.estimatedBenchmarkPrice) * 100).toFixed(2)}¢` : undefined;
  return (
    <div data-testid="sor-fee-estimate">
      {estimate.benchmarkVenue && (
        <div className="kv">
          <span>Benchmark ({BENCHMARK_LABEL[estimate.benchmarkKind]})</span>
          <span className="num" data-testid="sor-benchmark">
            {estimate.benchmarkVenue}
            {benchPrice ? ` @ ${benchPrice}` : ''}
          </span>
        </div>
      )}
      <div className="kv">
        <span>Est. routing savings</span>
        <span className="num" data-testid="sor-savings">
          {estimate.isFullClose
            ? '$0.00 (full close)'
            : `${formatExactUsd(estimate.estimatedSavingsUsd)} (${estimate.estimatedSavingsBps} bps)`}
        </span>
      </div>
      <div className="kv">
        <span>Kairos SOR fee (est.)</span>
        <span className="num" data-testid="sor-kairos-fee">
          {formatExactUsd(estimate.estimatedKairosFeeUsd)}
        </span>
      </div>
      <div className="kv">
        <span>Partner savings share (est.)</span>
        <span className="num" data-testid="sor-partner-fee">
          {formatExactUsd(estimate.estimatedPartnerFeeUsd)}
        </span>
      </div>
      <div className="kv">
        <span>Total SOR fee (est.)</span>
        <span className="num" data-testid="sor-fee-total">
          {formatExactUsd(estimate.estimatedTotalFeeUsd)}
        </span>
      </div>
      {STAGING_BUILD && !shadow && (
        <div className="small muted">
          After fills, the wallet automatically pays outstanding SOR fees up to $100 from Polygon pUSD, then BNB Chain USDT if
          needed. Gas may apply.
        </div>
      )}
      <div className="small muted">
        {shadow
          ? 'Shadow mode: preview only; standard per-venue fees apply.'
          : `Billed once post-execution on actual fills${
              estimate.uncapped
                ? ' (savings share is uncapped)'
                : estimate.maxFeeUsd
                  ? ` (capped at ${formatExactUsd(estimate.maxFeeUsd)})`
                  : ''
            }; per-leg fees are suppressed.`}
      </div>
    </div>
  );
}

/** Unified Enterprise SOR fee ledger card on the Fees screen, with multi-rail EVM settlement. */
export function UnifiedFeeCard({ accountId, summary }: { accountId: string; summary: FeeSummary }) {
  const owedMicro = summary.unifiedOwedMicroUsd ? BigInt(summary.unifiedOwedMicroUsd) : 0n;
  const open =
    summary.unifiedSettlement && !FINAL_SETTLEMENT.has(summary.unifiedSettlement.status) ? summary.unifiedSettlement : undefined;
  const rails = useFeeRails(summary);
  const openRail = open?.rail && isDirectUnifiedFeeRail(open.rail) ? open.rail : undefined;
  const [selectedRail, setSelectedRail] = useState<DirectUnifiedFeeRail>(openRail ?? rails[0]);
  const rail: DirectUnifiedFeeRail = openRail ?? (rails.includes(selectedRail) ? selectedRail : rails[0]);
  const railInfo = rail && feeRailOf(rail);
  const [paying, setPaying] = useState<boolean>(!STAGING_BUILD && open?.status === 'submitted');

  const submitted = open?.status === 'submitted';
  useEffect(() => {
    if (!STAGING_BUILD && submitted) setPaying(true);
  }, [submitted]);
  if (!rail) return <div className="notice">No direct payment network is available for SOR fees.</div>;
  return (
    <div className="position-card fee-card" data-testid="fee-unified-sor">
      <div className="stack" style={{ gap: 8, padding: 12 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>Enterprise SOR fees (unified)</strong>
          <span className="small muted">Multi-rail USD</span>
        </div>
        <div className="row fee-owed" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
          <span className="small muted">{owedMicro < 0n ? 'Credit' : 'Owed'}</span>
          <span className="num" data-testid="fee-unified-owed">
            <strong>{feeUsd(owedMicro < 0n ? -owedMicro : owedMicro, 6)}</strong>
          </span>
        </div>
        <div className="small muted">
          {STAGING_BUILD
            ? 'Kairos and partner fees share one USD balance. Automatic payment uses pUSD first, then USDT if needed.'
            : 'Route-level Kairos and partner savings-share fees accrue on one USD balance and can be settled on any enabled network.'}
        </div>
        {STAGING_BUILD && summary.unifiedAuto && owedMicro > 0n && (
          <div className="small" role="status">
            {summary.unifiedAuto.message ?? 'Paying SOR fees…'}
          </div>
        )}
        {!paying && !STAGING_BUILD && rails.length > 0 && (
          <label className="row small muted" style={{ justifyContent: 'space-between', gap: 8 }}>
            <span>Settlement rail</span>
            <select
              className="select"
              value={rail}
              disabled={!!openRail}
              onChange={(e) => setSelectedRail(e.target.value as DirectUnifiedFeeRail)}
              aria-label="Unified settlement rail"
              data-testid="unified-rail-select"
            >
              {rails.map((r) => (
                <option key={r} value={r}>
                  {feeRailOf(r).network} ({feeRailOf(r).currency})
                </option>
              ))}
            </select>
          </label>
        )}
        {open && !paying && (
          <div className="small muted" data-testid="fee-unified-open">
            Open payment ({open.rail ?? rail}): {SETTLEMENT_LABEL[open.status]}
            {open.failure ? ` (${open.failure})` : ''}
          </div>
        )}
        {paying ? (
          <SettlePanel
            key={rail}
            accountId={accountId}
            rail={rail}
            resume={open?.status === 'submitted' ? open : undefined}
            autoOpen
            onClose={() => setPaying(false)}
          />
        ) : (
          !STAGING_BUILD &&
          (owedMicro > 0n || open) && (
            <Button block onClick={() => setPaying(true)} data-testid="settle-unified">
              {open?.status === 'awaiting_signature' ? 'Continue payment' : `Settle on ${railInfo.network}`}
            </Button>
          )
        )}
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
  // The wallet is paying this by itself (after a trade): the card follows it once Kairos has it.
  const autoPaying = row.auto?.phase === 'paying' && !paying;
  const submitted = open?.status === 'submitted';
  useEffect(() => {
    if (submitted) setPaying(true);
  }, [submitted]);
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
        {autoPaying && (
          <div className="row small settle-status" role="status" data-testid="fee-auto-paying">
            <Spinner size={14} />
            <span>Paying this now, on its own…</span>
          </div>
        )}
        {row.auto?.phase === 'waiting' && !paying && standing.owed > 0n && (
          <div className="notice" data-testid="fee-auto-waiting">
            The wallet couldn’t pay this on its own after your trade. {sentence(row.auto.message ?? '')}
          </div>
        )}
        {autoPaying ? null : paying ? (
          <SettlePanel
            accountId={accountId}
            venue={row.venue}
            resume={open?.status === 'submitted' ? open : undefined}
            autoOpen
            // One click pays what the card shows; anything more asks first.
            autoPayUpToRaw={standing.owed > 0n ? row.owedRaw : undefined}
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
  refunded: 'refunded to wallet',
};
