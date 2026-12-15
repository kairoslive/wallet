import { formatAmount } from '../format';
import { feeRailOf, feeUsd, type FeeSettlement, type FeeTarget } from './fees';

/**
 * Paying a fee settlement, as the screen walks through it: open a settlement, show it for approval,
 * sign or send, then read it until it is final. Kairos is the source of truth: a reply for any
 * settlement other than the one on screen is ignored, so a late poll can't overwrite a fresh retry.
 */

/** What the wallet will do for an open settlement, checked and ready for the user to approve. */
export interface FeeReview {
  settlement: FeeSettlement;
  kind: 'signature' | 'transaction';
  /** Transaction kind: the most the network fee can be, in wei of the chain's gas coin. */
  gasMaxWei?: string;
  /** Transaction kind: the gas coin the wallet holds, in wei. */
  gasBalanceWei?: string;
  /** A transaction for this settlement was already signed: paying sends that same one again. */
  resuming: boolean;
  /** The collateral the paying wallet holds (base units), when it could be read. */
  balanceRaw?: string;
  /** It pays another treasury than this environment's last fee payment did. */
  treasuryChanged?: boolean;
}

/** Paying on its own is capped per payment: a larger fee bill waits for an explicit Pay. */
export const AUTO_PAY_MAX_USD = 100;

/** What stops a payment from going through, in words; nothing when it can go. */
export function reviewProblem(review: FeeReview, target: FeeTarget): string | undefined {
  // Already signed, maybe already on chain: resending it needs no balance now.
  if (review.resuming) return undefined;
  const rail = feeRailOf(target);
  const s = review.settlement;
  if (review.balanceRaw !== undefined && BigInt(review.balanceRaw) < BigInt(s.amountRaw)) {
    const missing = BigInt(s.amountRaw) - BigInt(review.balanceRaw);
    return `${review.kind === 'signature' ? 'Your trading wallet' : 'This wallet'} holds ${feeUsd(review.balanceRaw, rail.decimals)} ${rail.currency} on ${rail.network}. Add ${feeUsd(missing, rail.decimals)} more, or sell shares, then try again.`;
  }
  if (review.kind === 'transaction') {
    if (!review.gasMaxWei) return `The ${rail.gasSymbol} network fee couldn't be estimated. Try again in a moment.`;
    if (review.gasBalanceWei !== undefined && BigInt(review.gasBalanceWei) < BigInt(review.gasMaxWei)) {
      return `Add a little ${rail.gasSymbol} on ${rail.network} to pay the network fee (up to ${formatAmount(review.gasMaxWei, 18, 6)} ${rail.gasSymbol}), then try again.`;
    }
  }
  return undefined;
}

/**
 * Why a payment nobody is looking at (the one sent right after a trade) waits for the user instead:
 * it can't go through, it pays another treasury than the last payment did, or it is over $100.
 */
export function autoPayBlocker(review: FeeReview, target: FeeTarget): string | undefined {
  const problem = reviewProblem(review, target);
  if (problem) return problem;
  if (review.treasuryChanged) return 'Kairos names a different fee address than your last payment. Check it, then pay.';
  if (BigInt(review.settlement.amountRaw) > BigInt(AUTO_PAY_MAX_USD) * 10n ** BigInt(feeRailOf(target).decimals)) {
    return `Fee payments over $${AUTO_PAY_MAX_USD} wait for you. Check it, then pay.`;
  }
  return undefined;
}

export type FeeOpenResult =
  | { kind: 'nothing' }
  | { kind: 'review'; review: FeeReview }
  /** Already paid and on its way (or final): follow it. */
  | { kind: 'settlement'; settlement: FeeSettlement };

export type SettlePhase =
  | 'idle'
  | 'opening'
  | 'review'
  | 'paying'
  | 'submitted'
  | 'confirming'
  | 'confirmed'
  | 'failed'
  | 'expired'
  | 'nothing'
  | 'error';

export type SettleState =
  | { phase: 'idle' }
  | { phase: 'opening' }
  | { phase: 'nothing' }
  | { phase: 'review'; review: FeeReview }
  | { phase: 'paying'; review: FeeReview }
  | { phase: 'submitted' | 'confirming' | 'confirmed'; settlement: FeeSettlement }
  | { phase: 'failed' | 'expired'; settlement?: FeeSettlement; message: string }
  | { phase: 'error'; message: string; review?: FeeReview };

export type SettleEvent =
  | { type: 'open' }
  | { type: 'opened'; result: FeeOpenResult }
  | { type: 'approve' }
  | { type: 'paid'; settlement: FeeSettlement }
  | { type: 'polled'; settlement: FeeSettlement }
  /** `ended`: the settlement is over (a 410, or no longer this wallet’s): open a fresh one. */
  | { type: 'error'; message: string; ended?: 'expired' | 'failed' };

export const IDLE: SettleState = { phase: 'idle' };

/** The settlement the screen is following, if any. */
export function currentSettlement(state: SettleState): FeeSettlement | undefined {
  if ('settlement' in state && state.settlement) return state.settlement;
  if ('review' in state && state.review) return state.review.settlement;
  return undefined;
}

function follow(settlement: FeeSettlement, justPaid: boolean): SettleState {
  switch (settlement.status) {
    case 'submitted':
      return { phase: justPaid ? 'submitted' : 'confirming', settlement };
    case 'confirmed':
      return { phase: 'confirmed', settlement };
    case 'failed':
      return { phase: 'failed', settlement, message: settlement.failure || 'The payment did not go through.' };
    case 'refunded':
      return {
        phase: 'failed',
        settlement,
        message: settlement.failure || 'The bridge refunded this payment to your wallet. Open a new payment to try again.',
      };
    case 'expired':
      return {
        phase: 'expired',
        settlement,
        message: settlement.failure || 'The payment expired before it went through.',
      };
    default:
      return { phase: 'error', message: 'This payment is still waiting for a signature. Start it again.' };
  }
}

export function settleStep(state: SettleState, event: SettleEvent): SettleState {
  switch (event.type) {
    case 'open':
      // Never open a second payment while one is being signed or confirmed.
      return busy(state) ? state : { phase: 'opening' };
    case 'opened':
      if (state.phase !== 'opening') return state;
      if (event.result.kind === 'nothing') return { phase: 'nothing' };
      if (event.result.kind === 'review') return { phase: 'review', review: event.result.review };
      return follow(event.result.settlement, false);
    case 'approve':
      return state.phase === 'review' ? { phase: 'paying', review: state.review } : state;
    case 'paid':
      if (state.phase !== 'paying' || state.review.settlement.id !== event.settlement.id) return state;
      return follow(event.settlement, true);
    case 'polled': {
      if (state.phase !== 'submitted' && state.phase !== 'confirming') return state;
      if (state.settlement.id !== event.settlement.id) return state;
      return follow(event.settlement, false);
    }
    case 'error':
      if (event.ended) return { phase: event.ended, settlement: currentSettlement(state), message: event.message };
      // A failed read while confirming leaves the payment as it was: keep following it.
      if (state.phase === 'submitted' || state.phase === 'confirming') return state;
      return { phase: 'error', message: event.message, review: 'review' in state ? state.review : undefined };
  }
}

/** Waiting on the wallet or the chain: nothing else may start. */
export function busy(state: SettleState): boolean {
  return state.phase === 'opening' || state.phase === 'paying' || polling(state);
}

/** Kairos must be read again to move the settlement forward. */
export function polling(state: SettleState): state is { phase: 'submitted' | 'confirming'; settlement: FeeSettlement } {
  return state.phase === 'submitted' || state.phase === 'confirming';
}

/** A fresh settlement can be opened: the last one ended, or never opened. */
export function canRetry(state: SettleState): boolean {
  return state.phase === 'failed' || state.phase === 'expired' || state.phase === 'error';
}

/** The four steps the screen shows, and where the payment is. */
export const SETTLE_STEPS = ['Open', 'Check', 'Pay', 'Confirm'] as const;

export function settleProgress(state: SettleState): { step: number; done: boolean; label: string } {
  switch (state.phase) {
    case 'idle':
      return { step: -1, done: false, label: '' };
    case 'opening':
      return { step: 0, done: false, label: 'Opening the payment…' };
    case 'review':
      return { step: 1, done: false, label: 'Waiting for your approval' };
    case 'paying':
      return {
        step: 2,
        done: false,
        label: state.review.kind === 'signature' ? 'Signing the payment…' : 'Sending the payment…',
      };
    case 'submitted':
      return { step: 3, done: false, label: 'Submitted. Waiting for the network…' };
    case 'confirming':
      return { step: 3, done: false, label: 'Confirming on chain…' };
    case 'confirmed':
      return { step: 4, done: true, label: 'Payment confirmed' };
    case 'failed':
    case 'expired':
      // It ended at Confirm once a payment went out, else at Submit.
      return {
        step: state.settlement?.transactionHash ? 3 : 2,
        done: false,
        label: state.phase === 'failed' ? 'Payment failed' : 'Payment expired',
      };
    case 'nothing':
      return { step: -1, done: true, label: 'Nothing to pay' };
    case 'error':
      return { step: state.review ? 2 : 0, done: false, label: 'Payment didn’t finish' };
  }
}
