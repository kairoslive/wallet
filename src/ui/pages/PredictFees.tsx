import { STAGING_BUILD } from '../../shared/build';
import { FeeVenueCard, UnifiedFeeCard } from '../components/PredictionFees';
import { Empty, ErrorNote, Spinner, TopBar } from '../components/ui';
import { useFees } from '../lib/predictQueries';
import { useWallet } from '../lib/store';

/** Trading fees owed per venue and on the unified Enterprise SOR ledger, and paying them. */
export function PredictFees() {
  const { account } = useWallet();
  const accountId = account?.evmAddress ? account.id : undefined;
  const fees = useFees(accountId, { refreshMs: STAGING_BUILD ? 3000 : 20_000 });
  const hasUnified = fees.data?.unifiedOwedMicroUsd !== undefined;
  const isEmpty = fees.data && !fees.data.venues.length && !hasUnified;
  return (
    <div className="screen predictions">
      <TopBar title="Trading fees" />
      <div className="screen-body stack" style={{ gap: 12 }} data-testid="fees-screen">
        <div className="small muted">
          {STAGING_BUILD
            ? 'The unlocked wallet checks for fees automatically after trading. Network confirmation may take a moment.'
            : 'Review SOR fees here and choose a network to pay from. The wallet still pays individual venue fees automatically after trades.'}
        </div>
        {!accountId && <div className="notice">Switch to an account with an EVM address to see trading fees.</div>}
        {fees.loading && accountId && (
          <div className="row small muted" role="status" style={{ gap: 8 }}>
            <Spinner size={14} /> Reading what you owe…
          </div>
        )}
        <ErrorNote error={fees.error} />
        {isEmpty && <Empty title="No trading fees">Fees show here once your orders fill.</Empty>}
        {accountId && hasUnified && fees.data && <UnifiedFeeCard accountId={accountId} summary={fees.data} />}
        {accountId &&
          fees.data?.venues.map((row) => <FeeVenueCard key={`${accountId}:${row.venue}`} accountId={accountId} row={row} />)}
      </div>
    </div>
  );
}
