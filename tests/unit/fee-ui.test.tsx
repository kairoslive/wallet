import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { FeeBlockedNotice, FeeVenueCard } from '../../src/ui/components/PredictionFees';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import type { FeeSettlement, VenueFees } from '../../src/core/predictions/fees';

/**
 * A buy refused for unpaid fees pays them on its own, once: the refusal can't loop it into paying
 * again, and a bigger bill, a new payee or a larger amount than shown waits for the user.
 */

const mocks = vi.hoisted(() => ({ open: vi.fn(), pay: vi.fn(), read: vi.fn() }));

vi.mock('../../src/ui/lib/api', () => ({
  api: { predictionFeeOpen: mocks.open, predictionFeePay: mocks.pay, predictionFeeSettlement: mocks.read },
}));
vi.mock('../../src/ui/lib/store', () => ({
  useWallet: () => ({ account: { id: 'a', evmAddress: '0x01' }, state: { settings: { networks: [] } } }),
}));
vi.mock('../../src/ui/lib/router', () => ({ navigate: vi.fn() }));
vi.mock('../../src/ui/lib/predictQueries', () => ({ invalidateAfterTrade: vi.fn(), useFees: () => ({}) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const TREASURY = '0x3333333333333333333333333333333333333333';
let n = 0;
const settlement = (amountRaw: string): FeeSettlement => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  venue: 'polymarket',
  status: 'awaiting_signature',
  holdingWallet: '0x26ca00000000000000000000000000000000e90b',
  assetKey: 'evm:137:0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
  chainId: '137',
  token: '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
  treasury: TREASURY,
  decimals: 6,
  amountRaw,
  transactionHash: null,
  expiresAt: null,
  failure: null,
  walletRequest: null,
});

const owed = (owedRaw: string) =>
  new PredictionOrderError('You owe fees', 'FEE_SETTLEMENT_REQUIRED', { venue: 'polymarket', owedRaw, thresholdRaw: '10000000' });

/** A sheet that asks for the buy again after each payment, and is refused every time. */
function AlwaysRefused({ accountId, owedRaw }: { accountId: string; owedRaw: string }) {
  const [attempt, setAttempt] = useState(0);
  return (
    <div data-attempt={attempt}>
      <FeeBlockedNotice key={attempt} accountId={accountId} error={owed(owedRaw)} onSettled={() => setAttempt((a) => a + 1)} />
    </div>
  );
}

function payable(amountRaw: string, review: Record<string, unknown> = {}) {
  mocks.open.mockImplementation(async () => ({
    kind: 'review',
    review: { settlement: settlement(amountRaw), kind: 'signature', resuming: false, treasuryChanged: false, ...review },
  }));
  mocks.pay.mockImplementation(async (_account: string, paid: { id: string }) => ({
    ...settlement(amountRaw),
    id: paid.id,
    status: 'confirmed',
  }));
}

it('pays once on its own, and a buy refused again waits for the user instead of paying again', async () => {
  payable('10420000');
  render(<AlwaysRefused accountId="loop" owedRaw="10420000" />);
  await waitFor(() => expect(screen.getByTestId('fee-blocked').getAttribute('data-auto')).toBe('false'));
  // Let any stray effects run.
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(mocks.pay).toHaveBeenCalledTimes(1);
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('settle-now')).toBeTruthy();
});

it('never loops on "nothing owed" either', async () => {
  mocks.open.mockResolvedValue({ kind: 'nothing' });
  render(<AlwaysRefused accountId="nothing" owedRaw="10420000" />);
  await waitFor(() => expect(screen.getByTestId('fee-blocked').getAttribute('data-auto')).toBe('false'));
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(mocks.open).toHaveBeenCalledTimes(1);
  expect(mocks.pay).not.toHaveBeenCalled();
});

it.each([
  ['over the $100 cap', '150000000', '150000000', {}, 'Fee payments over $100 wait for you'],
  ['more than Kairos said is owed', '12000000', '10420000', {}, 'more than the $10.42 shown'],
  ['to a new treasury', '10420000', '10420000', { treasuryChanged: true }, 'different fee address'],
])('waits for the user before paying %s', async (_name, amount, shown, review, reason) => {
  payable(amount, review);
  render(<AlwaysRefused accountId={`wait-${_name}`} owedRaw={shown} />);
  expect((await screen.findByTestId('settle-waiting')).textContent).toContain(reason);
  expect(mocks.pay).not.toHaveBeenCalled();
  expect(screen.getByTestId('settle-approve').textContent).toMatch(/^Pay \$/);
});

// ------------------------------------------------------------------ the payment the wallet makes after a trade

const row = (o: Partial<VenueFees> = {}): VenueFees => ({
  venue: 'polymarket',
  holdingWallet: '0x26ca00000000000000000000000000000000e90b',
  assetKey: 'evm:137:0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
  decimals: 6,
  owedRaw: '400000',
  thresholdRaw: '10000000',
  settlementBlocking: true,
  settlement: null,
  ...o,
});

it('shows the wallet paying a trade’s fees on its own, with nothing to click', () => {
  render(<FeeVenueCard accountId="a" row={row({ auto: { phase: 'paying' } })} />);
  expect(screen.getByTestId('fee-auto-paying').textContent).toContain('on its own');
  expect(screen.queryByTestId('settle-polymarket')).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
});

it('says why that payment waits for the user, and offers Settle now', () => {
  const message = 'Fee payments over $100 wait for you. Check it, then pay.';
  render(<FeeVenueCard accountId="a" row={row({ auto: { phase: 'waiting', message } })} />);
  expect(screen.getByTestId('fee-auto-waiting').textContent).toContain(
    `couldn’t pay this on its own after your trade. ${message}`,
  );
  expect(screen.getByTestId('settle-polymarket').textContent).toBe('Settle now');
});

it('follows the payment once Kairos has it', async () => {
  const submitted: FeeSettlement = { ...settlement('400000'), status: 'submitted' };
  mocks.read.mockResolvedValue(submitted);
  const view = render(<FeeVenueCard accountId="a" row={row({ auto: { phase: 'paying' } })} />);
  view.rerender(<FeeVenueCard accountId="a" row={row({ settlement: submitted })} />);
  await waitFor(() => expect(screen.getByTestId('settle-panel').getAttribute('data-phase')).toBe('confirming'));
  expect(screen.queryByTestId('fee-auto-paying')).toBeNull();
  // It was already paid: the card only reads it.
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.pay).not.toHaveBeenCalled();
});
