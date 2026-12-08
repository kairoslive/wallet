import { FeeVenueCard } from '../components/PredictionFees';
import { Empty, ErrorNote, Spinner, TopBar } from '../components/ui';
import { useFees } from '../lib/predictQueries';
import { useWallet } from '../lib/store';

/** Trading fees owed per venue, how close each is to stopping buys, and paying them. */
export function PredictFees() {
  const { account } = useWallet();
  const accountId = account?.evmAddress ? account.id : undefined;
  const fees = useFees(accountId, { refreshMs: 20_000 });
  return (
    <div className="screen">
      <TopBar title="Trading fees" />
      <div className="screen-body stack" style={{ gap: 12 }} data-testid="fees-screen">
        <div className="small muted">
          Kairos and partner fees on your fills add up here, per network. The wallet pays them on its own right after each trade,
          as a separate payment; anything still owed can be settled here. Fees are never taken from your orders.
        </div>
        {!accountId && <div className="notice">Switch to an account with an EVM address to see trading fees.</div>}
        {fees.loading && accountId && (
          <div className="row small muted" role="status" style={{ gap: 8 }}>
            <Spinner size={14} /> Reading what you owe…
          </div>
        )}
        <ErrorNote error={fees.error} />
        {fees.data && !fees.data.venues.length && <Empty title="No trading fees">Fees show here once your orders fill.</Empty>}
        {accountId &&
          fees.data?.venues.map((row) => <FeeVenueCard key={`${accountId}:${row.venue}`} accountId={accountId} row={row} />)}
      </div>
    </div>
  );
}
