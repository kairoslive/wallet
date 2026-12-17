import { createContext, useContext } from 'react';
import { STAGING_BUILD } from '../../shared/build';

/** A navigation hint can block a direct order, never authorize a route. */
export function venueHint(count?: number | null) {
  return STAGING_BUILD && count && count > 1 ? { venues: String(count) } : {};
}
export type Coverage = { count?: number | null; matched?: boolean; trading?: number };
export const MarketCoverage = createContext<Coverage | undefined>(undefined);
export function MarketVenues({ countOnly = false }: { countOnly?: boolean } = {}) {
  const coverage = useContext(MarketCoverage);
  return coverage ? <ContractVenues {...coverage} matched={!countOnly && coverage.matched} /> : null;
}

export function ContractVenues({ count, matched, trading }: Coverage) {
  const sor = STAGING_BUILD && matched && count != null && count > 1;
  return (
    <span
      className="contract-venues"
      title={
        sor
          ? 'Smart order routing for matched market orders. A quote can select just one venue.'
          : 'Listed venues, including read-only listings.'
      }
    >
      {count == null ? (
        count === null ? (
          'Venues unavailable'
        ) : (
          'Checking venues…'
        )
      ) : (
        <>
          {count} {count === 1 ? 'venue' : 'venues'}
          {trading !== undefined && <> · {trading} trading</>}
          {sor && <strong>SOR</strong>}
        </>
      )}
    </span>
  );
}
