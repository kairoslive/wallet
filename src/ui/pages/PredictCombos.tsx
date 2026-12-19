import { ContractVenues } from '../components/ContractVenues';
import { useContractLinks } from '../lib/predictQueries';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  comboEnabled,
  comboBuyLimit,
  legConditionId,
  comboRedeemMarket,
  comboUnits,
  type ComboInput,
  type ComboMarket,
  type ComboPosition,
  type ComboResult,
} from '../../core/predictions/combos';
import { Button, Empty, ErrorNote, Field, Screen, Sheet, Spinner, TopBar } from '../components/ui';
import { Icon } from '../components/Icon';
import { PositionIntentSheet } from '../components/PositionTools';
import { FeeBlockedNotice } from '../components/PredictionFees';
import { PredictionOrderError } from '../../core/predictions/execution';
import { api } from '../lib/api';
import { navigate, useRoute } from '../lib/router';
import { useQuery } from '../lib/query';
import { invalidateAfterTrade, useTradingStatus } from '../lib/predictQueries';
import { useWallet } from '../lib/store';
import { Thumb, venueHold, venueStatus, VenueSheet } from './Predict';

const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const amount = (value: string | number) => decimal.format(Number(value));
const pusd = (value: string | number | undefined) => (value === undefined ? '—' : `${money.format(Number(value))} pUSD`);
const price = (value: string | number) => `${decimal.format(Number(value) * 100)}¢`;

interface Pick {
  market: ComboMarket;
  outcome: ComboMarket['outcomes'][number];
}

function positive(value: string) {
  try {
    return comboUnits(value) > 0n;
  } catch {
    return false;
  }
}

export function PredictCombos() {
  const { state, account } = useWallet();
  const execution = state.settings.apis.kairosExecutionUrl;
  const eligible = state.settings.apis.kairosEnabled && comboEnabled(execution);
  return (
    <Screen className="predictions">
      <TopBar title="Combos" onBack={() => navigate('/predict', undefined, true)} />
      {eligible ? (
        <ComboScreen key={`${execution}|${account?.id ?? ''}`} accountId={account?.evmAddress ? account.id : undefined} />
      ) : (
        <div className="screen-body">
          <Empty title="Combos require Kairos">
            <p>Enable Kairos and choose Production or Staging in provider settings.</p>
            <Button small onClick={() => navigate('/settings/apis')}>
              Open provider settings
            </Button>
          </Empty>
        </div>
      )}
    </Screen>
  );
}

const comboRef = (market: ComboMarket) => ({ marketId: market.id, conditionId: legConditionId(market.outcomes[0].id) });
const heldRef = (leg: ComboPosition['legs'][number]) => ({ marketId: legConditionId(leg.legPositionId) });

function ComboScreen({ accountId }: { accountId?: string }) {
  const route = useRoute();
  const tab = route.query.get('tab') === 'positions' ? 'positions' : 'build';
  const { data: status, error: statusError, reload } = useTradingStatus(accountId);
  const { state } = useWallet();
  const positions = useQuery(
    accountId && tab === 'positions' ? `p/combos/${accountId}/${state.settings.apis.kairosExecutionUrl}` : undefined,
    () => api.predictionCombos(accountId!),
    { refreshMs: 15_000 },
  );
  const [picks, setPicks] = useState<Pick[]>([]);
  const coverage = useContractLinks(picks.map((p) => comboRef(p.market)));
  const [stake, setStake] = useState('');
  const [manageFunds, setManageFunds] = useState(false);
  const [trade, setTrade] = useState<{ input: ComboInput; picks?: Pick[]; position?: ComboPosition }>();
  const [redeem, setRedeem] = useState<ComboPosition>();
  const balance = status?.balance;
  const ready = status?.ready;
  const hold = venueHold(venueStatus(status, 'polymarket'));
  const canQuote = !!accountId && !!ready && picks.length >= 2 && positive(stake) && Number(stake) <= Number(balance ?? 0);

  const choose = (market: ComboMarket, outcome: Pick['outcome']) => {
    setPicks((prev) => {
      const existing = prev.find((p) => p.market.id === market.id);
      if (!existing && prev.length === 10) return prev;
      if (existing?.outcome.id === outcome.id) return prev.filter((p) => p.market.id !== market.id);
      if (existing) return prev.map((p) => (p.market.id === market.id ? { market, outcome } : p));
      return [...prev, { market, outcome }];
    });
  };

  const positionsTab = () => navigate('/predict/combos', { tab: 'positions' }, true);
  const finish = () => {
    if (accountId) invalidateAfterTrade(accountId);
    void reload();
    void positions.reload();
    setTrade(undefined);
    setRedeem(undefined);
    positionsTab();
  };

  return (
    <div className="screen-body stack combo-screen">
      <div className="segmented" role="tablist" aria-label="Combos">
        <button
          role="tab"
          aria-selected={tab === 'build'}
          className={tab === 'build' ? 'active' : ''}
          onClick={() => navigate('/predict/combos', undefined, true)}
        >
          Build combo
        </button>
        <button
          role="tab"
          aria-selected={tab === 'positions'}
          className={tab === 'positions' ? 'active' : ''}
          onClick={positionsTab}
        >
          My combos
        </button>
      </div>
      {tab === 'build' ? (
        <>
          <div className="combo-ticket stack">
            <div className="combo-ticket-heading">
              <div className="row" style={{ gap: 7 }}>
                <Icon name="layers" size={16} />
                <h2>Your combo</h2>
              </div>
              <span className="combo-count num">{picks.length} / 10</span>
            </div>
            <div className="small muted">Pick 2–10 outcomes. Every leg must win for the combo to pay out.</div>
            {picks.length > 0 && (
              <ol className="combo-picks">
                {picks.map(({ market, outcome }) => (
                  <li key={market.id}>
                    <ComboLeg
                      title={market.title}
                      image={market.image}
                      outcome={outcome.label}
                      count={coverage(comboRef(market)).count}
                    />
                    <button className="icon-btn" aria-label={`Remove ${market.title}`} onClick={() => choose(market, outcome)}>
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ol>
            )}
            <Field
              htmlFor="combo-stake"
              label="Stake (pUSD)"
              hint={balance === undefined || balance === null ? undefined : `${pusd(balance)} available`}
            >
              <input
                className="input num"
                id="combo-stake"
                inputMode="decimal"
                placeholder="0.00"
                value={stake}
                onChange={(event) => {
                  if (/^\d{0,18}(\.\d{0,6})?$/.test(event.target.value)) setStake(event.target.value);
                }}
              />
            </Field>
            {!accountId ? (
              <div className="small muted">Switch to an EVM account to trade.</div>
            ) : statusError ? (
              <ErrorNote error={statusError} />
            ) : hold ? (
              <div className="small muted" role="status">
                {hold}
              </div>
            ) : status?.next === 'setup' || (status && Number(balance ?? 0) < Number(stake)) ? (
              <Button variant="secondary" onClick={() => setManageFunds(true)}>
                {status.next === 'setup' ? 'Set up trading' : 'Add pUSD'}
              </Button>
            ) : (
              <Button
                block
                disabled={!canQuote}
                onClick={() =>
                  setTrade({ input: { legs: picks.map((pick) => pick.outcome.id), side: 'buy', amount: stake }, picks })
                }
              >
                Get combo quote
              </Button>
            )}
          </div>
          <ComboCatalog picks={picks} onChoose={choose} />
        </>
      ) : (
        <ComboHoldings
          accountId={accountId}
          data={positions.data}
          error={positions.error}
          reload={positions.reload}
          onSell={(position) =>
            setTrade({
              position,
              input: { legs: position.legs.map((leg) => leg.legPositionId), side: 'sell', amount: position.sharesBalance },
            })
          }
          onRedeem={setRedeem}
        />
      )}
      {manageFunds && accountId && status && (
        <VenueSheet
          venue="polymarket"
          status={status}
          accountId={accountId}
          onChange={async () => {
            await reload();
          }}
          onClose={() => setManageFunds(false)}
        />
      )}
      {trade && accountId && (
        <ComboQuoteSheet
          accountId={accountId}
          input={trade.input}
          picks={trade.picks}
          position={trade.position}
          balance={balance}
          onClose={() => setTrade(undefined)}
          onDone={(confirmed) => {
            if (confirmed && trade.input.side === 'buy') {
              setPicks([]);
              setStake('');
            }
            finish();
          }}
        />
      )}
      {redeem && accountId && <ComboRedeemSheet position={redeem} accountId={accountId} onClose={finish} />}
    </div>
  );
}

function ComboCatalog({ picks, onChoose }: { picks: Pick[]; onChoose: (market: ComboMarket, outcome: Pick['outcome']) => void }) {
  const first = useQuery('predict:combo-markets', () => api.predictionComboMarkets(), { ttl: 60_000 });
  const [pages, setPages] = useState<{ markets: ComboMarket[]; cursor?: string }[]>([]);
  const [term, setTerm] = useState('');
  const [limit, setLimit] = useState(12);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const cursor = (pages.at(-1) ?? first.data)?.cursor;
  const markets = useMemo(() => {
    const all = new Map((first.data?.markets ?? []).map((market) => [market.id, market]));
    for (const page of pages) for (const market of page.markets) all.set(market.id, market);
    const needle = term.trim().toLowerCase();
    return [...all.values()].filter(
      (market) => !needle || `${market.title} ${market.tags.join(' ')}`.toLowerCase().includes(needle),
    );
  }, [first.data, pages, term]);

  const coverage = useContractLinks(markets.slice(0, limit).map(comboRef));
  const load = async () => {
    if (limit < markets.length) {
      setLimit((count) => count + 12);
      return;
    }
    if (!cursor || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      const next = await api.predictionComboMarkets(cursor);
      setPages((previous) => [...previous, next.cursor === cursor ? { ...next, cursor: undefined } : next]);
      setLimit((count) => count + 12);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="stack combo-catalog" aria-labelledby="combo-catalog-heading">
      <h2 id="combo-catalog-heading">Eligible markets</h2>
      <Field htmlFor="combo-market-search" label="Filter listed markets">
        <div className="combo-search">
          <Icon name="search" size={16} />
          <input
            className="input"
            id="combo-market-search"
            placeholder="Market or topic"
            value={term}
            onChange={(event) => {
              setTerm(event.target.value);
              setLimit(12);
            }}
          />
        </div>
      </Field>
      {first.loading && (
        <div className="row small muted" role="status">
          <Spinner size={14} /> Loading eligible markets…
        </div>
      )}
      {first.error && (
        <>
          <ErrorNote error={first.error} />
          <Button variant="secondary" onClick={() => void first.reload()}>
            Retry
          </Button>
        </>
      )}
      {first.data && markets.length === 0 && (
        <Empty title="No matches in the listed markets">Load more markets or try a different search.</Empty>
      )}
      {markets.slice(0, limit).map((market) => {
        const selected = picks.find((pick) => pick.market.id === market.id);
        return (
          <article className="combo-market" key={market.id}>
            <div className="combo-market-title">
              {market.image && <img className="market-thumb" src={market.image} alt="" loading="lazy" />}
              <h3>
                {market.title}
                <br />
                <ContractVenues count={coverage(comboRef(market)).count} />
              </h3>
            </div>
            <div className="outcome-buttons">
              {market.outcomes.map((outcome, i) => {
                const picked = selected?.outcome.id === outcome.id;
                return (
                  <button
                    className={`outcome-btn ${i === 0 ? 'yes' : 'no'} ${picked ? 'selected' : ''}`}
                    key={outcome.id}
                    aria-label={`${outcome.label} · ${market.title}`}
                    aria-pressed={picked}
                    disabled={picks.length >= 10 && !selected}
                    onClick={() => onChoose(market, outcome)}
                  >
                    <span>
                      {picked && <Icon name="check" size={13} />}
                      {outcome.label}
                    </span>
                    {outcome.price !== undefined && <span className="num">{price(outcome.price)}</span>}
                  </button>
                );
              })}
            </div>
          </article>
        );
      })}
      <ErrorNote error={error} />
      {(limit < markets.length || cursor) && (
        <Button variant="secondary" loading={loading} onClick={() => void load()}>
          Load more markets
        </Button>
      )}
    </section>
  );
}

function ComboLeg({
  title,
  image,
  outcome,
  status,
  count,
}: {
  title: string;
  image?: string;
  outcome: string;
  status?: string;
  count?: number | null;
}) {
  const tone = outcome.toLowerCase();
  return (
    <>
      <Thumb image={image} title={title} />
      <div className="combo-leg">
        <strong>{title}</strong>
        <div className="combo-leg-meta">
          <span className={'combo-leg-side ' + (tone === 'yes' || tone === 'no' ? tone : '')}>{outcome}</span>
          <ContractVenues count={count} />
          {status && <span className={status === 'Won' ? 'pos' : status === 'Lost' ? 'neg' : 'muted'}>{status}</span>}
        </div>
      </div>
    </>
  );
}

function ComboHoldings({
  accountId,
  data,
  error,
  reload,
  onSell,
  onRedeem,
}: {
  accountId?: string;
  data?: ComboPosition[];
  error?: string;
  reload: () => Promise<unknown>;
  onSell: (position: ComboPosition) => void;
  onRedeem: (position: ComboPosition) => void;
}) {
  const coverage = useContractLinks(data?.flatMap((p) => p.legs.map(heldRef)));
  if (!accountId) return <Empty title="Switch to an EVM account to see your combos" />;
  if (error)
    return (
      <>
        <ErrorNote error={error} />
        <Button variant="secondary" onClick={() => void reload()}>
          Retry
        </Button>
      </>
    );
  if (!data)
    return (
      <div className="row small muted" role="status">
        <Spinner size={14} /> Loading your combos…
      </div>
    );
  if (!data.length) return <Empty title="No combo positions yet">Your trades will appear here once they settle.</Empty>;
  return data.map((position) => {
    const lost = position.legs.some((leg) => leg.legStatus === 'RESOLVED_LOSS');
    const sellable = positive(position.sharesBalance) && !lost && !position.redeemable && position.legsPending > 0;
    return (
      <article className="combo-ticket combo-held stack" key={position.comboPositionId}>
        <div className="combo-ticket-heading">
          <div>
            <h2>{position.legs.length}-leg combo</h2>
            <span className="small muted num">{amount(position.sharesBalance)} shares</span>
          </div>
          <span className="combo-count">
            {position.redeemable
              ? 'Ready to redeem'
              : lost
                ? 'Lost'
                : position.legsPending > 0
                  ? `${position.legsPending} pending`
                  : 'Settled'}
          </span>
        </div>
        <ul className="combo-picks">
          {position.legs.map((leg) => (
            <li key={leg.legPositionId}>
              <ComboLeg
                title={leg.title || 'Market unavailable'}
                image={leg.imageUrl}
                outcome={leg.outcomeLabel || leg.outcome || 'Outcome unavailable'}
                count={coverage(heldRef(leg)).count}
                status={
                  leg.legStatus === 'RESOLVED_WIN'
                    ? 'Won'
                    : leg.legStatus === 'RESOLVED_LOSS'
                      ? 'Lost'
                      : position.legsPending === position.legs.length
                        ? undefined
                        : 'Pending'
                }
              />
            </li>
          ))}
        </ul>
        <div className="combo-values">
          {position.totalCostUsdc && (
            <div>
              <span>Cost</span>
              <strong className="num">{pusd(position.totalCostUsdc)}</strong>
            </div>
          )}
          <div>
            <span>{position.redeemable || lost ? 'Payout' : 'Pays if all win'}</span>
            <strong className="num">{pusd(lost ? 0 : position.sharesBalance)}</strong>
          </div>
        </div>
        {sellable && (
          <Button variant="secondary" onClick={() => onSell(position)}>
            Get cash-out quote
          </Button>
        )}
        {position.redeemable && <Button onClick={() => onRedeem(position)}>Redeem payout</Button>}
      </article>
    );
  });
}

function ComboQuoteSheet({
  accountId,
  input,
  picks,
  position,
  balance,
  onClose,
  onDone,
}: {
  accountId: string;
  input: ComboInput;
  picks?: Pick[];
  position?: ComboPosition;
  balance?: string | null;
  onClose: () => void;
  onDone: (confirmed: boolean) => void;
}) {
  const coverage = useContractLinks(picks?.map((p) => comboRef(p.market)) ?? position?.legs.map(heldRef));
  const buy = input.side === 'buy';
  const [quote, setQuote] = useState<ComboResult>();
  const [result, setResult] = useState<ComboResult>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [blocked, setBlocked] = useState<PredictionOrderError>();
  const [note, setNote] = useState<string>();
  const [toleranceBps, setToleranceBps] = useState(0);
  const maxPrice = buy && quote ? comboBuyLimit(quote, toleranceBps) : undefined;
  const staleRetried = useRef(false);
  const locked = useRef(false);

  useEffect(() => {
    let active = true;
    void api.predictionComboQuote(accountId, input).then(
      (next) => {
        if (active) {
          setQuote(next);
          setLoading(false);
        }
      },
      (err: Error) => {
        if (active) {
          if (err instanceof PredictionOrderError && err.code === 'FEE_SETTLEMENT_REQUIRED') setBlocked(err);
          else setError(err.message);
          setLoading(false);
        }
      },
    );
    return () => {
      active = false;
    };
  }, [accountId, input, revision]);

  const refresh = () => {
    setQuote(undefined);
    setError(undefined);
    setBlocked(undefined);
    setLoading(true);
    setRevision((value) => value + 1);
  };
  const submit = async () => {
    if (!quote || locked.current) return;
    locked.current = true;
    setSubmitting(true);
    setError(undefined);
    setNote(undefined);
    try {
      const fill = await api.predictionComboTrade(
        accountId,
        buy ? { ...input, side: 'buy', maxPrice: maxPrice! } : { ...input, side: 'sell', minProceeds: quote.netProceeds! },
        quote.totalFee ?? quote.kairosFee,
      );
      setResult(fill);
    } catch (err) {
      const message = (err as Error).message;
      setQuote(undefined);
      if (err instanceof PredictionOrderError && err.code === 'FEE_SETTLEMENT_REQUIRED') {
        setBlocked(err);
      } else if (
        buy &&
        /quote came back worse than your limit, so nothing was traded/i.test(message) &&
        !/check your combo positions/i.test(message)
      ) {
        // The venue explicitly reports no trade. Refresh the unsigned quote only.
        setNote(`Nothing traded at your ${price(maxPrice!)} limit. Review the fresh quote before buying again.`);
        refresh();
      } else if (err instanceof PredictionOrderError && err.code === 'FEE_QUOTE_STALE' && !staleRetried.current) {
        // Nothing was placed: quote again once and show the new fee before asking again.
        staleRetried.current = true;
        setNote(`${message} This is a new quote: check the fee, then confirm again.`);
        refresh();
      } else {
        setUnknown(/check your combo positions/i.test(message));
        setError(message);
      }
    } finally {
      setSubmitting(false);
      locked.current = false;
    }
  };

  const shown = result ?? quote;
  const reviewable =
    shown &&
    (buy
      ? positive(shown.price) && shown.cost && Number(shown.cost) <= Number(balance ?? 0)
      : !!shown.netProceeds && positive(shown.netProceeds));
  return (
    <Sheet
      title={result ? (buy ? 'Combo bought' : 'Combo cashed out') : buy ? 'Review combo buy' : 'Review cash out'}
      onClose={submitting ? () => undefined : result || unknown ? () => onDone(!!result) : onClose}
    >
      <div className="stack combo-review">
        {loading && (
          <div className="row small muted" role="status">
            <Spinner size={14} /> Requesting a maker quote…
          </div>
        )}
        {submitting && (
          <div className="row small muted" role="status">
            <Spinner size={14} /> Pricing and confirming…
          </div>
        )}
        {shown && (
          <>
            <div className="review-hero">
              <div className="small muted">
                {buy ? 'Pays if every leg wins' : result ? 'Net proceeds' : 'Estimated net proceeds'}
              </div>
              <div className="review-amount num">{pusd(buy ? shown.shares : shown.netProceeds)}</div>
              <div className="small muted">
                {amount(shown.shares)} shares · {price(shown.price)} per share
              </div>
            </div>
            <div className="panel">
              <div className="kv">
                <span>{buy ? 'Trading wallet debit' : 'Trading wallet credit'}</span>
                <span className="num">{pusd(buy ? shown.cost : shown.proceeds)}</span>
              </div>
              <div className="kv">
                <span>Exchange fee included</span>
                <span className="num">{pusd(shown.exchangeFee)}</span>
              </div>
              <div className="kv">
                <span>Kairos fee</span>
                <span className="num">{pusd(shown.kairosFee)}</span>
              </div>
              {shown.partnerFee !== undefined && (
                <div className="kv">
                  <span>Partner fee</span>
                  <span className="num">{pusd(shown.partnerFee)}</span>
                </div>
              )}
              <div className="kv">
                <span>Fees added to your balance</span>
                <span className="num" data-testid="combo-fee-total">
                  {pusd(shown.totalFee ?? shown.kairosFee)}
                </span>
              </div>
              <div className="kv">
                <span>{buy ? 'Total cost with fees' : 'After all fees'}</span>
                <span className="num">{pusd(buy ? shown.totalCost : shown.netProceeds)}</span>
              </div>
              {!result && buy && (
                <label className="route-slippage small muted">
                  Allow price increase
                  <select
                    className="select"
                    value={toleranceBps}
                    disabled={submitting}
                    onChange={(e) => setToleranceBps(Number(e.target.value))}
                  >
                    <option value={0}>None</option>
                    <option value={50}>0.5%</option>
                    <option value={100}>1%</option>
                    <option value={200}>2%</option>
                  </select>
                </label>
              )}
              {!result && (
                <div className="kv">
                  <span>{buy ? 'Maximum price' : 'Minimum net proceeds'}</span>
                  <span className="num">{buy ? `${price(maxPrice!)} / share` : pusd(shown.netProceeds)}</span>
                </div>
              )}
              {!result && buy && shown.cost !== input.amount && (
                <div className="kv">
                  <span>Maximum trading debit</span>
                  <span className="num">{pusd(input.amount)}</span>
                </div>
              )}
            </div>
          </>
        )}
        <ul className="combo-picks">
          {picks?.map((pick) => (
            <li key={pick.market.id}>
              <ComboLeg
                title={pick.market.title}
                image={pick.market.image}
                outcome={pick.outcome.label}
                count={coverage(comboRef(pick.market)).count}
              />
            </li>
          ))}
          {position?.legs.map((leg) => (
            <li key={leg.legPositionId}>
              <ComboLeg
                title={leg.title || 'Market unavailable'}
                image={leg.imageUrl}
                outcome={leg.outcomeLabel || leg.outcome || 'Outcome unavailable'}
                count={coverage(heldRef(leg)).count}
              />
            </li>
          ))}
        </ul>
        {!result && shown && (
          <div className="small muted">
            Confirmation requests a fresh quote within your limit.
            {buy && toleranceBps > 0 && ' A higher price buys fewer shares for the same stake.'}
          </div>
        )}
        {note && (
          <div className="notice info" role="status" data-testid="fee-requoted">
            {note}
          </div>
        )}
        {blocked && <FeeBlockedNotice accountId={accountId} error={blocked} onSettled={refresh} />}
        <ErrorNote error={error} />
        {blocked ? null : result || unknown ? (
          <Button onClick={() => onDone(!!result)}>View my combos</Button>
        ) : quote ? (
          <Button loading={submitting} disabled={!reviewable} onClick={() => void submit()}>
            {buy ? 'Buy combo' : 'Cash out full position'}
          </Button>
        ) : (
          !loading && (
            <Button variant="secondary" onClick={refresh}>
              Refresh quote
            </Button>
          )
        )}
      </div>
    </Sheet>
  );
}

function ComboRedeemSheet({ position, accountId, onClose }: { position: ComboPosition; accountId: string; onClose: () => void }) {
  try {
    return (
      <PositionIntentSheet
        accountId={accountId}
        title={`${position.legs.length}-leg combo · ${pusd(position.sharesBalance)} payout`}
        draft={{
          operation: 'redeem',
          market: comboRedeemMarket(position),
          amountRaw: comboUnits(position.sharesBalance).toString(),
          outcome: 0,
        }}
        onClose={onClose}
      />
    );
  } catch (err) {
    return (
      <Sheet title="Redeem payout" onClose={onClose}>
        <ErrorNote error={(err as Error).message} />
      </Sheet>
    );
  }
}
