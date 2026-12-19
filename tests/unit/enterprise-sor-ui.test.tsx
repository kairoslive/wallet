import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  feeBrief,
  sorFeeBrief,
  FeeBlockedNotice,
  PredictionFees,
  SorFeeEstimateRows,
  UnifiedFeeCard,
} from '../../src/ui/components/PredictionFees';
import { PredictionOrderError } from '../../src/core/predictions/execution';
import type { FeeSettlement, FeeSummary } from '../../src/core/predictions/fees';
import type { SorFeeEstimate } from '../../src/core/predictions/types';

const mocks = vi.hoisted(() => ({
  staging: false,
  preferGasSponsorship: undefined as boolean | undefined,
  open: vi.fn(),
  pay: vi.fn(),
  read: vi.fn(),
  feesData: undefined as FeeSummary | undefined,
}));

vi.mock('../../src/shared/build', () => ({
  get STAGING_BUILD() {
    return mocks.staging;
  },
  BUILD_ID: 'test',
}));
vi.mock('../../src/ui/lib/api', () => ({
  api: { predictionFeeOpen: mocks.open, predictionFeePay: mocks.pay, predictionFeeSettlement: mocks.read },
}));
vi.mock('../../src/ui/lib/store', () => ({
  useWallet: () => ({
    account: { id: 'a', evmAddress: '0x01' },
    state: { settings: { networks: [], preferGasSponsorship: mocks.preferGasSponsorship } },
  }),
}));
vi.mock('../../src/ui/lib/router', () => ({ navigate: vi.fn() }));
vi.mock('../../src/ui/lib/predictQueries', () => ({
  invalidateAfterTrade: vi.fn(),
  useFees: () => ({ data: mocks.feesData }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.staging = false;
  mocks.preferGasSponsorship = undefined;
  mocks.feesData = undefined;
});

const TREASURY = '0x3333333333333333333333333333333333333333';

const unifiedSummary: FeeSummary = {
  venues: [],
  unifiedOwedMicroUsd: '2020000',
  availableRails: ['polygon:pusd', 'bsc:usdt', 'arbitrum:usdc', 'base:usdc'],
  unifiedSettlement: null,
};

const sampleEstimate: SorFeeEstimate = {
  billingMode: 'sor_active',
  isEstimate: true,
  benchmarkKind: 'second_best_venue',
  benchmarkVenue: 'predictfun',
  estimatedBenchmarkPrice: '0.44',
  estimatedFillPrice: '0.4',
  estimatedSavingsUsd: '4.000000',
  estimatedSavingsBps: '909',
  estimatedKairosFeeUsd: '0.020000',
  estimatedPartnerFeeUsd: '2.000000',
  estimatedTotalFeeUsd: '2.020000',
  maxFeeUsd: null,
  uncapped: true,
  isFullClose: false,
};

describe('Enterprise SOR UI components', () => {
  it('keeps the partner share out of the quoted Kairos fee and marks previews', () => {
    expect(sorFeeBrief(sampleEstimate)).toBe('Est. Kairos $0.02 · Partner $2.00');
    expect(sorFeeBrief({ ...sampleEstimate, billingMode: 'sor_shadow' })).toContain('Preview only');
    expect(
      feeBrief({ assetKey: 'polygon:pusd', decimals: 6, kairosFee: '0.002500', partnerFee: '0', totalFee: '0.002500' }),
    ).toBe('Est. Kairos $0.0025');
  });

  it('renders SorFeeEstimateRows with benchmark venue, savings bps, Kairos fee, partner share, and uncapped notice', () => {
    render(<SorFeeEstimateRows estimate={sampleEstimate} />);
    expect(screen.getByTestId('sor-benchmark').textContent).toContain('predictfun @ 44.00¢');
    expect(screen.getByTestId('sor-savings').textContent).toContain('$4.00 (909 bps)');
    expect(screen.getByTestId('sor-kairos-fee').textContent).toBe('$0.02');
    expect(screen.getByTestId('sor-partner-fee').textContent).toBe('$2.00');
    expect(screen.getByTestId('sor-fee-total').textContent).toBe('$2.02');
    expect(screen.getByTestId('sor-fee-estimate').textContent).toContain('savings share is uncapped');
  });

  it('shows full-close $0 savings label on routed full-close sells', () => {
    render(
      <SorFeeEstimateRows
        estimate={{
          ...sampleEstimate,
          isFullClose: true,
          estimatedSavingsUsd: '0.000000',
          estimatedSavingsBps: '0',
          estimatedPartnerFeeUsd: '0.000000',
          estimatedTotalFeeUsd: '0.020000',
        }}
      />,
    );
    expect(screen.getByTestId('sor-savings').textContent).toBe('$0.00 (full close)');
  });

  it('includes unified SOR debt in the PredictionFees header badge', () => {
    mocks.feesData = unifiedSummary;
    render(<PredictionFees accountId="a" />);
    expect(screen.getByTestId('fees-open').textContent).toBe('Fees · $2.02');
  });

  it('lets the user pick an EVM rail and settle unified SOR debt on UnifiedFeeCard', async () => {
    const arbSettlement: FeeSettlement = {
      id: '00000000-0000-4000-8000-000000000001',
      venue: null,
      rail: 'arbitrum:usdc',
      status: 'awaiting_signature',
      holdingWallet: '0x01',
      assetKey: 'evm:42161:0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      chainId: '42161',
      token: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
      treasury: TREASURY,
      decimals: 6,
      amountMicroUsd: '2020000',
      amountRaw: '2020000',
      transactionHash: null,
      expiresAt: null,
      failure: null,
      walletRequest: null,
    };
    mocks.open.mockResolvedValue({
      kind: 'review',
      review: {
        settlement: arbSettlement,
        kind: 'transaction',
        resuming: false,
        treasuryChanged: false,
        gasMaxWei: '100000000000000',
        gasBalanceWei: '1000000000000000',
      },
    });
    mocks.pay.mockResolvedValue({ ...arbSettlement, status: 'confirmed' });

    render(<UnifiedFeeCard accountId="a" summary={unifiedSummary} />);
    expect(screen.getByTestId('fee-unified-owed').textContent).toContain('$2.02');
    fireEvent.change(screen.getByTestId('unified-rail-select'), { target: { value: 'arbitrum:usdc' } });
    expect(screen.getByTestId('settle-unified').textContent).toBe('Settle on Arbitrum One');
    fireEvent.click(screen.getByTestId('settle-unified'));

    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith('a', 'arbitrum:usdc'));
    fireEvent.click(await screen.findByTestId('settle-approve'));
    await waitFor(() =>
      expect(mocks.pay).toHaveBeenCalledWith(
        'a',
        expect.objectContaining({ id: arbSettlement.id, rail: 'arbitrum:usdc', amountRaw: '2020000' }),
      ),
    );
  });

  it('settles unified SOR fee blocks inline via FeeBlockedNotice', async () => {
    mocks.feesData = {
      venues: [],
      unifiedOwedMicroUsd: '10400000',
      availableRails: ['polygon:pusd', 'base:usdc'],
      unifiedSettlement: null,
    };
    const polySettlement: FeeSettlement = {
      id: '00000000-0000-4000-8000-000000000002',
      venue: null,
      rail: 'polygon:pusd',
      status: 'awaiting_signature',
      holdingWallet: '0x26ca00000000000000000000000000000000e90b',
      assetKey: 'evm:137:0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
      chainId: '137',
      token: '0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb',
      treasury: TREASURY,
      decimals: 6,
      amountMicroUsd: '10400000',
      amountRaw: '10400000',
      transactionHash: null,
      expiresAt: null,
      failure: null,
      walletRequest: null,
    };
    mocks.open.mockResolvedValue({
      kind: 'review',
      review: { settlement: polySettlement, kind: 'signature', resuming: false, treasuryChanged: false },
    });
    mocks.pay.mockResolvedValue({ ...polySettlement, status: 'confirmed' });
    const onSettled = vi.fn();

    render(
      <FeeBlockedNotice
        accountId="unified-block-acct"
        error={
          new PredictionOrderError('You owe SOR fees', 'FEE_SETTLEMENT_REQUIRED', {
            unified: true,
            unifiedOwedMicroUsd: '10400000',
            thresholdMicroUsd: '10000000',
          })
        }
        onSettled={onSettled}
      />,
    );
    expect(mocks.open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('settle-now'));
    await waitFor(() => expect(mocks.open).toHaveBeenCalledWith('unified-block-acct', 'polygon:pusd'));
    fireEvent.click(await screen.findByTestId('settle-approve'));
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });
});

it('shows staging automatic fee progress without a payment prompt or a second payer', () => {
  mocks.staging = true;
  render(<UnifiedFeeCard accountId="a" summary={{ ...unifiedSummary, unifiedAuto: { phase: 'paying' } }} />);
  expect(screen.getByText(/Paying SOR fees/)).toBeTruthy();
  expect(screen.queryByTestId('settle-unified')).toBeNull();
  expect(screen.queryByTestId('unified-rail-select')).toBeNull();
  expect(mocks.open).not.toHaveBeenCalled();
});

it.each([
  [undefined, 'polygon:pusd'],
  [true, 'polygon:pusd'],
  [false, 'base:usdc'],
] as const)(
  'respects the gas preference (%s) for a separate trading wallet without opening a payment',
  (preference, expected) => {
    mocks.preferGasSponsorship = preference;
    const summary: FeeSummary = {
      ...unifiedSummary,
      availableRails: ['base:usdc', 'polygon:pusd'],
      venues: [
        {
          venue: 'polymarket',
          holdingWallet: TREASURY,
          assetKey: 'polygon:pusd',
          decimals: 6,
          owedRaw: '0',
          thresholdRaw: '10000000',
          settlementBlocking: true,
          settlement: null,
        },
      ],
    };
    render(<UnifiedFeeCard accountId="a" summary={summary} />);
    expect((screen.getByTestId('unified-rail-select') as HTMLSelectElement).value).toBe(expected);
    expect(mocks.open).not.toHaveBeenCalled();
    expect(mocks.pay).not.toHaveBeenCalled();
  },
);
