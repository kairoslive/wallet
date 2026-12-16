import { useEffect, useRef, useState } from 'react';
import { formatUnits, parseUnits } from '../../core/format';
import { donors, fundingTx, transactionLabel, type BridgeCommand, type BridgeView } from '../../core/predictions/autoBridge';
import { VENUE_INFO, type Venue } from '../../core/predictions/venues';
import { api } from '../lib/api';
import { invalidateAfterTrade } from '../lib/predictQueries';
import { Button, ErrorNote, Field, Sheet } from './ui';
import { SorFeeEstimateRows } from './PredictionFees';

type Props = { unavailable?: string; accountId: string; marketId: string; title: string; outcome: string };
const name = (v: Venue) => donors.find((d) => d.venue === v)?.label.split(' · ')[0];
export function AutoBridge(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button block variant="secondary" disabled={!!props.unavailable} onClick={() => setOpen(true)}>
        Buy across venues · Auto-bridge
      </Button>
      {props.unavailable && (
        <div role="status" className="small muted">
          {props.unavailable}
        </div>
      )}
      {open && <BridgeSheet {...props} onClose={() => setOpen(false)} />}
    </>
  );
}
function BridgeSheet({ accountId, marketId, title, outcome, onClose }: Props & { onClose: () => void }) {
  const top = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(''),
    [maxPrice, setPrice] = useState(''),
    [bps, setBps] = useState('100');
  const [caps, setCaps] = useState<Record<string, string>>({});
  const [addressReviewed, setAddressReviewed] = useState(false);
  const [view, setView] = useState<BridgeView | null>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [recover, setRecover] = useState(false);
  useEffect(() => {
    let current = true;
    void api
      .predictionAutoBridge(accountId, marketId, { kind: 'resume' })
      .then((v) => {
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
  }, [accountId, marketId]);
  async function run(kind: BridgeCommand['kind']) {
    setError('');
    setBusy(true);
    try {
      let cmd: BridgeCommand;
      if (kind === 'quote' || kind === 'prepare') {
        const funding = donors
          .filter((d) => caps[d.chain]?.trim())
          .map((d) => ({
            sourceChainId: d.chain,
            sourceToken: d.token,
            maxAmountRaw: parseUnits(caps[d.chain], d.decimals).toString(),
            maxGasCostRaw: parseUnits(caps[d.gas] || '0', 18).toString(),
            slippageBps: Number(bps),
          }));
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
        <div className="row spread">
          <span>Buy {view?.outcome ?? outcome}</span>
          <span className="small neg">Staging · Real funds</span>
        </div>
        {!view && !recover && (
          <>
            <div className="funded-order-fields">
              {field('Shares', 'shares', size, setSize, '50')}
              {field('Max $ per share', 'price', maxPrice, setPrice, '0.35')}
            </div>
            <div className="small muted">
              The price limit includes venue fees, bridge costs and estimated gas. The SOR fee is billed separately.
            </div>
            <strong>Bridge limits</strong>
            <div className="small muted">
              Enter a cap for each source you want to use. Leave others blank. Linked venues can still spend local balances.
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
        {view && <BridgeDetails view={view} />}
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
        {!recover && (!prepared || view?.review) && (
          <Button
            block
            loading={busy}
            disabled={
              (!!verifyAddress && !addressReviewed) ||
              (!view && (!size || !maxPrice || !bps || !donors.some((d) => caps[d.chain])))
            }
            onClick={() => void run(!view ? 'quote' : !prepared ? 'prepare' : 'confirm')}
          >
            {!view
              ? 'Preview route'
              : !prepared
                ? 'Prepare for review'
                : transaction
                  ? 'Confirm wallet transactions'
                  : 'Confirm ready orders'}
          </Button>
        )}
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
