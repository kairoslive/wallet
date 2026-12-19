import type { RouteLegResult } from '../../core/predictions/execution';
import type { Venue } from '../../core/predictions/venues';
import { venueName } from '../lib/venueName';
import { Icon } from './Icon';
import { OrderPulse } from './SlideOrder';

type SellLeg = Pick<RouteLegResult, 'venue' | 'size' | 'filled' | 'error' | 'orderId'> & { status: string };
const shares = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 6 });
const labels: Record<string, string> = {
  failed: 'Not filled',
  skipped: 'Skipped',
  unknown: 'Unconfirmed',
  working: 'Confirming',
};

/** A route is a plan. Only a reported fill contributes to the sold total and venue count. */
export function SellReceipt({
  outcome,
  legs,
  planned,
  waiting,
}: {
  outcome: string;
  legs: SellLeg[];
  planned: { venue: Venue; size: number }[];
  waiting: boolean;
}) {
  const missing = planned.filter((p) => !legs.some((l) => l.venue === p.venue));
  const rows: SellLeg[] = [...legs, ...missing.map((p) => ({ ...p, status: 'unknown' }))];
  const results = rows.map((leg) => {
    const filled = leg.filled && Number.isFinite(leg.filled) && leg.filled > 0 ? leg.filled : 0;
    if (leg.status === 'failed' || leg.status === 'skipped' || leg.status === 'unknown') return { ...leg, filled: 0 };
    if (leg.status === 'working') return { ...leg, filled, status: waiting && leg.orderId ? 'working' : 'unknown' };
    if (!Number.isFinite(leg.filled)) return { ...leg, filled: 0, status: 'unknown' };
    return { ...leg, filled, status: !filled ? 'failed' : filled + 1e-9 < leg.size ? 'partial' : 'filled' };
  });
  const total = results.reduce((sum, l) => sum + l.filled, 0);
  const count = new Set(results.filter((l) => l.filled > 0).map((l) => l.venue)).size;
  const unresolved = results.some((l) => l.status === 'working' || l.status === 'unknown');
  return (
    <>
      <div className={total && !unresolved ? 'exec-hero done' : 'exec-hero'} role="status">
        <span className="exec-mark" aria-hidden>
          {waiting ? <OrderPulse /> : <Icon name={unresolved || !total ? 'alert' : 'check'} size={24} />}
        </span>
        <div>
          <div className="exec-title">
            {total ? `Sold ${shares(total)} ${outcome}` : waiting ? 'Waiting for fill…' : 'No fill confirmed'}
          </div>
          <div className="small muted">
            {count > 0 && `Filled on ${count} ${count === 1 ? 'venue' : 'venues'}`}
            {count > 0 && unresolved && ' · '}
            {unresolved && (waiting ? 'Checking remaining fills…' : 'Check Orders before selling again.')}
          </div>
        </div>
      </div>
      <div className="exec-legs">
        {results.map((leg, i) => {
          const { status, filled } = leg;
          return (
            <div key={i} className={`exec-leg ${status}`}>
              <span className="exec-leg-dot" aria-hidden />
              <span style={{ flex: 1 }}>
                {venueName(leg.venue)}
                {leg.error && <span className="route-leg-error small muted">{leg.error}</span>}
              </span>
              <span className="num small">
                {filled > 0 && (
                  <>
                    {shares(filled)}
                    {status === 'partial' && ' of ' + shares(leg.size)} shares{labels[status] && ' · '}
                  </>
                )}
                {labels[status]}
              </span>
            </div>
          );
        })}
      </div>
    </>
  );
}
