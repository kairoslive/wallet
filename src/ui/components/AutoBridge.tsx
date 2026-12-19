import { SlideOrder } from './SlideOrder';
import { MarketVenues } from './ContractVenues';
import { fundedTicket, ticketCents } from '../../core/predictions/fundedTicket';
import { allInPrice, type RouteVenue } from '../../core/predictions/router';
import type { TradingStatus, WalletRoute } from '../../core/predictions/types';
import type { BridgeInput } from '../../core/predictions/autoBridge';
import { useEffect, useRef, useState } from 'react';
import { formatUnits, parseUnits } from '../../core/format';
import { donors, fundingTx, transactionLabel, type BridgeCommand, type BridgeView } from '../../core/predictions/autoBridge';
import { VENUE_INFO, type Venue } from '../../core/predictions/venues';
import { api } from '../lib/api';
import { invalidateAfterTrade } from '../lib/predictQueries';
import { Button, ErrorNote, Field, Sheet } from './ui';
import { SorFeeEstimateRows } from './PredictionFees';

type Ticket = { amount: string; venues: RouteVenue[]; listings: Venue[]; status?: TradingStatus };
type Props = { accountId: string; marketId: string; title: string; outcome: string; ticket: Ticket; unavailable?: string };
const name = (v: Venue) => donors.find((d) => d.venue === v)?.label.split(' · ')[0];
const cents = (p: number) => (p * 100).toFixed(2) + '¢';

function VenueComparison({ ticket, route }: { ticket: Ticket; route?: WalletRoute }) {
  const { venues, status, listings } = ticket;
  return (
    <details className="bridge-leg" open>
      <summary>Venue comparison · {listings.length === 1 ? '1 supported venue' : listings.length + ' supported'}</summary>
      {listings.map((venue) => {
        const v = venues.find((x) => x.venue === venue);
        const ask = v?.asks.find((a) => a.size > 0);
        const vs = status?.venues?.[venue] ?? (venue === 'polymarket' ? status : undefined);
        const selected = route?.legs.find((l) => l.venue === venue);
        const note = route?.notes?.find((n) => n.toLowerCase().startsWith(venue + ':'));
        const transfer = route?.funding?.bridges.find((b) => b.sourceVenue === venue);
        const reason = selected
          ? selected.size + ' shares selected'
          : transfer
            ? 'Funds ' + name(transfer.destinationVenue)
            : note?.slice(note.indexOf(':') + 1).trim() ||
              (!v
                ? 'No open listing loaded'
                : v.unavailable ||
                  (vs && 'error' in vs && vs.error) ||
                  (!vs?.ready
                    ? 'Setup or funding required'
                    : !ask
                      ? 'No asks loaded'
                      : route
                        ? 'No allocation from Kairos'
                        : Number(vs.balance) > 0
                          ? 'Locally funded'
                          : 'Requires funding'));
        return (
          <div key={venue} className="bridge-comparison">
            <div className="row spread">
              <strong>{name(venue)}</strong>
              <span>{vs?.balance != null ? vs.balance + ' ' + VENUE_INFO[venue].currency : 'Balance unavailable'}</span>
            </div>
            {ask && v && (
              <div className="small muted">
                {cents(ask.price)} × {ask.size} ·{' '}
                {v.fee || venue === 'hyperliquid' ? cents(allInPrice(v.fee, ask.price)) + ' incl. fees' : 'Fee unavailable'}
              </div>
            )}
            <div className={selected ? 'small pos' : 'small'}>{reason}</div>
          </div>
        );
      })}
    </details>
  );
}

type OpenTicket = { input?: BridgeInput; quote?: BridgeView; ticket: Ticket; recoveryOnly?: string };
export function AutoBridge(props: Props) {
  const { accountId, marketId, outcome, ticket, unavailable } = props;
  const [open, setOpen] = useState<OpenTicket>();
  const recoveryOnly =
    unavailable ||
    (!ticketCents(ticket.amount) ? 'Enter a dollar amount of at least $0.01 with up to two decimal places.' : undefined);
  const input = unavailable ? undefined : fundedTicket(outcome, ticket.amount, ticket.venues, ticket.status);
  // Changes to depth away from the best price shouldn't restart the debounce.
  const key = !open && !unavailable && input?.funding.length ? JSON.stringify(input) : '';
  const [answer, setAnswer] = useState<{ key: string; quote?: BridgeView; error?: string }>();
  useEffect(() => {
    if (!key) return;
    let current = true;
    let refresh: ReturnType<typeof setTimeout>;
    const request = () => {
      void api
        .predictionAutoBridge(accountId, marketId, { kind: 'indicative', input: JSON.parse(key) as BridgeInput })
        .then((quote) => {
          if (current) {
            setAnswer({ key, quote: quote ?? undefined });
            if (quote) refresh = setTimeout(request, 20000);
          }
        })
        .catch((e: Error) => {
          if (current) {
            setAnswer({ key, error: e.message });
            refresh = setTimeout(request, 20000);
          }
        });
    };
    const timer = setTimeout(request, 400);
    return () => {
      current = false;
      clearTimeout(timer);
      clearTimeout(refresh);
    };
  }, [key, accountId, marketId]);
  const result = answer?.key === key ? answer : undefined;
  const route = result?.quote?.route;
  return (
    <>
      <div className="trade-summary" data-testid="funded-summary">
        <div className="row spread">
          <strong>Smart routing</strong>
          <span className="small">Auto-bridge · Staging</span>
        </div>
        {route ? (
          <>
            <div className="trade-win num">
              {route.planned ?? route.legs.reduce((a, l) => a + Number(l.delivered ?? l.size), 0).toFixed(2)} shares
            </div>
            <div className="small">
              Est. ${route.funding!.estimatedCostIncludingBridge} incl. bridging · SOR fee $
              {route.sorFeeEstimate!.estimatedTotalFeeUsd} extra
            </div>
          </>
        ) : (
          <div className="small muted" role="status">
            {recoveryOnly ||
              result?.error ||
              (!input
                ? 'Check the amount and live asks or set limits manually.'
                : !input.funding.length
                  ? 'No ready source with a balance. Check funding limits.'
                  : result
                    ? 'Preview to sign in and compare venues.'
                    : 'Comparing funded routes…')}
          </div>
        )}
        {route?.funding?.bridges.map((b, i) => (
          <div className="small" key={i}>
            {name(b.sourceVenue)} → {name(b.destinationVenue)} · Bridge ${b.providerFeeUsd} · Gas ${b.originGasUsd}
          </div>
        ))}
        {input && (
          <div className="small muted">
            Up to {input.size} shares · {cents(Number(input.maxPrice))} max each · SOR fee separate
          </div>
        )}
      </div>
      <Button
        variant="dark"
        block
        data-testid="review-order"
        onClick={() => setOpen({ input, quote: result?.quote, ticket, recoveryOnly })}
      >
        {recoveryOnly
          ? 'Check saved route'
          : (route ? 'Review' : input?.funding.length ? 'Preview' : 'Set limits for') + ' ' + outcome}
      </Button>
      <VenueComparison ticket={ticket} route={route} />
      {open && (
        <BridgeSheet
          {...props}
          initial={open}
          onClose={() => {
            setAnswer(undefined);
            setOpen(undefined);
          }}
        />
      )}
    </>
  );
}
function BridgeSheet({
  accountId,
  marketId,
  title,
  outcome,
  initial,
  onClose,
}: Props & { initial: OpenTicket; onClose: () => void }) {
  const top = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(initial.input?.size ?? ''),
    [maxPrice, setPrice] = useState(initial.input?.maxPrice ?? ''),
    [bps, setBps] = useState('100');
  const [caps, setCaps] = useState<Record<string, string>>(() => {
    const caps: Record<string, string> = {};
    for (const f of initial.input?.funding ?? []) {
      const d = donors.find((d) => d.chain === f.sourceChainId)!;
      caps[d.chain] = formatUnits(f.maxAmountRaw, d.decimals);
      if (d.gas) caps[d.gas] = formatUnits(f.maxGasCostRaw!, 18);
    }
    return caps;
  });
  const [addressReviewed, setAddressReviewed] = useState(false);
  const [view, setView] = useState<BridgeView | null>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [recover, setRecover] = useState(false);
  useEffect(() => {
    let current = true;
    void api
      .predictionAutoBridge(accountId, marketId, { kind: 'resume' })
      .then(async (saved) => {
        if (!current) return;
        const v =
          saved ??
          initial.quote ??
          (initial.input?.funding.length
            ? await api.predictionAutoBridge(accountId, marketId, { kind: 'quote', input: initial.input }).catch((e: Error) => {
                if (current) setError(e.message);
                return null;
              })
            : null);
        if (current) setView(v);
      })
      .catch((e: Error) => {
        if (current) {
          setError(e.message);
          setRecover(true);
        }
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
    };
  }, [accountId, marketId, initial]);
  async function run(kind: Exclude<BridgeCommand['kind'], 'indicative'>) {
    setError('');
    setBusy(true);
    try {
      let cmd: BridgeCommand;
      if (kind === 'quote' || kind === 'prepare') {
        if (
          initial.ticket.amount &&
          parseUnits(size, 2) * parseUnits(maxPrice, 6) > parseUnits(initial.ticket.amount, 2) * 1000000n
        )
          throw new Error('Above the ticket amount. Reduce shares or price, or change the ticket.');
        const funding = donors
          .filter((d) => caps[d.chain]?.trim())
          .map((d) => ({
            sourceChainId: d.chain,
            sourceToken: d.token,
            maxAmountRaw: parseUnits(caps[d.chain], d.decimals).toString(),
            maxGasCostRaw: parseUnits(caps[d.gas] || '0', 18).toString(),
            slippageBps: Number(bps),
          }));
        if (
          initial.ticket.amount &&
          funding.some((source) => {
            const decimals = donors.find((d) => d.chain === source.sourceChainId)!.decimals;
            return BigInt(source.maxAmountRaw) > parseUnits(initial.ticket.amount, decimals);
          })
        )
          throw new Error('A bridge cap exceeds the ticket amount.');
        cmd = { kind, input: { outcome, size, maxPrice, funding } };
      } else if (kind === 'confirm') cmd = { kind, review: view!.review! };
      else cmd = { kind };
      const result = await api.predictionAutoBridge(accountId, marketId, cmd);
      setAddressReviewed(false);
      setView(result);
      if (top.current?.parentElement) top.current.parentElement.scrollTop = 0;
      setRecover(false);
      if (kind === 'confirm' || kind === 'resume') invalidateAfterTrade(accountId);
    } catch (e) {
      setError((e as Error).message);
      if (kind !== 'quote') setRecover(true);
    } finally {
      setBusy(false);
    }
  }
  function field(label: string, id: string, value: string, change: (s: string) => void, placeholder = '0.00') {
    return (
      <Field label={label} htmlFor={'bridge-' + id}>
        <input
          className="input"
          id={'bridge-' + id}
          value={value}
          disabled={busy}
          inputMode="decimal"
          placeholder={placeholder}
          onChange={(e) => change(e.target.value)}
        />
      </Field>
    );
  }
  const update = (key: string) => (value: string) => setCaps((prev) => ({ ...prev, [key]: value }));
  const prepared = view?.prepared;
  const verifyAddress = prepared?.legs.some(
    ({ plan }) =>
      plan &&
      !plan.execution.committed &&
      [plan.funding, plan.secondFunding].some((f) => f?.sourceChainId === '137' && f.maxGasCostRaw === '0'),
  );
  const transaction = prepared?.legs.some(
    (l) => l.plan?.execution.committed && l.plan.requests.some((r) => r.kind === 'transaction' && r.actionable),
  );
  return (
    <Sheet
      title="Auto-bridge"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div ref={top} className="stack bridge-sheet">
        <strong>{title}</strong>
        <MarketVenues />
        <div className="row spread">
          <span>Buy {view?.outcome ?? outcome}</span>
          <span className="small neg">Staging · Real funds</span>
        </div>
        {!view && !recover && !busy && initial.recoveryOnly && <div>No saved route. {initial.recoveryOnly}</div>}
        {!view && !recover && !busy && !initial.recoveryOnly && (
          <>
            {initial.ticket.amount && (
              <div className="small muted">Ticket limit ${initial.ticket.amount} before separate SOR billing.</div>
            )}
            <div className="funded-order-fields">
              {field('Shares', 'shares', size, setSize, '50')}
              {field('Max $ per share', 'price', maxPrice, setPrice, '0.35')}
            </div>
            <div className="small muted">
              The price limit includes venue fees, bridge costs and estimated gas. The SOR fee is billed separately.
            </div>
            <strong>Bridge limits</strong>
            <div className="small muted">
              Clear a cap to exclude that source. Local balances remain spendable. Native gas limits are separate.
            </div>
            {donors.map((d) => (
              <div className="bridge-source" key={d.chain}>
                {field(d.label, d.chain, caps[d.chain] ?? '', update(d.chain), 'Off')}
                {d.gas &&
                  caps[d.chain] &&
                  field(
                    'Max gas (' + d.gas + ')',
                    d.gas,
                    caps[d.gas] ?? '',
                    update(d.gas),
                    d.chain === '137' ? '0 for deposit wallet' : 'Required',
                  )}
              </div>
            ))}
            {field('Bridge slippage (bps)', 'bps', bps, setBps, '100')}
            <div className="small muted">
              100 bps = 1%. Kairos compares eligible sources and only bridges when it improves the quote.
            </div>
          </>
        )}
        {view && (
          <>
            <BridgeDetails view={view} />
            {view.outcome === outcome && <VenueComparison ticket={initial.ticket} route={view.route} />}
          </>
        )}
        {verifyAddress && view?.review && !recover && (
          <label className="row small">
            <input
              type="checkbox"
              disabled={busy}
              checked={addressReviewed}
              onChange={(event) => setAddressReviewed(event.target.checked)}
            />
            I trust the one-time pUSD destination shown above.
          </label>
        )}
        <ErrorNote error={error} />
        {recover && (
          <div className="notice">Check the original route before retrying. Only unsigned or finished routes can be cleared.</div>
        )}
        {!recover &&
          (view || !initial.recoveryOnly) &&
          (!prepared || view?.review) &&
          (prepared ? (
            <SlideOrder
              action={transaction ? 'confirm transactions' : 'confirm orders'}
              disabled={busy || (!!verifyAddress && !addressReviewed)}
              onSubmit={() => run('confirm')}
            />
          ) : (
            <Button
              block
              loading={busy}
              disabled={!view && (!size || !maxPrice || !bps || !donors.some((d) => caps[d.chain]))}
              onClick={() => void run(!view ? 'quote' : 'prepare')}
            >
              {!view ? 'Preview route' : 'Prepare for review'}
            </Button>
          ))}
        {(recover || prepared) && (
          <Button block variant="secondary" disabled={busy} onClick={() => void run('resume')}>
            Check status
          </Button>
        )}
        {(recover || view?.canDismiss) && (
          <button
            className="link-btn"
            disabled={busy}
            onClick={() => {
              if (prepared || recover) void run('dismiss');
              else setView(null);
            }}
          >
            {prepared || recover ? 'Clear route' : 'Edit limits'}
          </button>
        )}
      </div>
    </Sheet>
  );
}
function BridgeDetails({ view }: { view: BridgeView }) {
  const { route, prepared, body } = view;
  const f = route.funding!;
  return (
    <>
      <div className="kv">
        <span>{body.size} shares requested</span>
        <span>Max ${body.maxPrice} each</span>
      </div>
      {route.legs.map((leg, i) => {
        const entry = prepared?.legs[i],
          p = entry?.plan;
        return (
          <div key={leg.venue} className="bridge-leg">
            <div className="row spread">
              <strong>{name(leg.venue)}</strong>
              <span>
                {p?.order.size ?? leg.size} × ${leg.price}
              </span>
            </div>
            <div className="small">
              {leg.outcome} ·{' '}
              {p && Number(p.order.size) !== Number(leg.size)
                ? 'Rounded to venue lot'
                : (leg.delivered ?? leg.size) + ' est. delivered'}{' '}
              · Fill and kill
            </div>
            {p && (
              <>
                <div>
                  Max debit {formatUnits(p.tradeBudget.maxDebitRaw, p.tradeBudget.decimals)} {VENUE_INFO[p.venue].currency}
                </div>
                {[p.funding, p.secondFunding].map(
                  (s) =>
                    s && (
                      <div key={s.sourceChainId}>
                        Bridge {formatUnits(s.amountInRaw, s.sourceDecimals)} from{' '}
                        {donors.find((d) => d.chain === s.sourceChainId)?.label} · Min arrival{' '}
                        {formatUnits(s.minimumArrivalRaw, s.destinationDecimals)}
                      </div>
                    ),
                )}
                {p.requests
                  .filter((r) => r.kind === 'transaction' && r.actionable && p.execution.committed)
                  .map((r) => (
                    <strong key={r.id}>
                      {transactionLabel(r)} · Max gas {formatUnits(fundingTx(r).gas * fundingTx(r).maxFeePerGas, 18)}{' '}
                      {Number(r.chainId) === 56 ? 'BNB' : 'POL'}
                    </strong>
                  ))}
                <div className="small">
                  {p.status === 'completed' ? 'Accepted · Check fills' : p.status.replaceAll('_', ' ')} {p.error?.message}
                </div>
                {!p.execution.committed && (
                  <div className="small muted">Review by {new Date(p.executeBefore).toLocaleTimeString()}</div>
                )}
              </>
            )}
            {entry && !p && (
              <div className="small">
                {entry.status?.replaceAll('_', ' ')} {String(entry.error ?? '')}
              </div>
            )}
          </div>
        );
      })}
      {route.notes?.map((note, i) => (
        <div className="small muted" key={i}>
          {note}
        </div>
      ))}
      {f.bridges.length === 0 && <div>Local balances cover this route.</div>}
      {f.bridges.map((b, i) => (
        <div key={i} className="small">
          <strong>
            {name(b.sourceVenue)} → {name(b.destinationVenue)} · {b.provider}
          </strong>
          <div>
            Est. debit {b.sourceDebit} · Bridge ${b.providerFeeUsd} · Gas ${b.originGasUsd}
          </div>
        </div>
      ))}
      {prepared?.legs.some((l) =>
        [l.plan?.funding, l.plan?.secondFunding].some((f) => f?.sourceChainId === '137' && f.maxGasCostRaw === '0'),
      ) && (
        <div className="notice">
          Kairos supplies the one-time pUSD deposit address. The wallet cannot independently verify its owner.
        </div>
      )}
      {view.destinations.map((a, i) => (
        <div key={i} className="small muted">
          Transfer destination {a}
        </div>
      ))}
      {body.funding.map((s) => {
        const d = donors.find((d) => d.chain === s.sourceChainId)!;
        return (
          <div key={d.chain} className="small muted">
            {d.label} cap {formatUnits(s.maxAmountRaw, d.decimals)} · {s.slippageBps} bps
            {d.gas ? ' · Gas cap ' + formatUnits(s.maxGasCostRaw!, 18) + ' ' + d.gas : ''}
          </div>
        );
      })}
      <div className="kv">
        <strong>Est. with bridging</strong>
        <strong>${f.estimatedCostIncludingBridge}</strong>
      </div>
      <SorFeeEstimateRows estimate={route.sorFeeEstimate!} />
      {prepared ? (
        <>
          <div className="notice">
            Confirmation authorizes ready legs only. Transfers can settle even if an order fails or fills partially. Check status
            for further steps.
          </div>
          <div className="small muted">Route {prepared.routeId}</div>
        </>
      ) : (
        <div className="small muted">Indicative quote. Check the updated amounts before confirming.</div>
      )}
    </>
  );
}
