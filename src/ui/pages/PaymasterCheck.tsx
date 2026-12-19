import { useState } from 'react';
import { checkPaymaster, type PaymasterCheck } from '../../core/evm/paymasterCheck';
import { shortAddress } from '../../core/format';
import type { EvmNetwork } from '../../core/types';
import { api } from '../lib/api';
import { Button, NetworkDot, Screen, TopBar, Toggle } from '../components/ui';
import { useWallet } from '../lib/store';

export function GasSponsorship() {
  const { account, activeNetworks, state, refresh, toast } = useWallet();
  const [saving, setSaving] = useState(false);
  const preferred = state.settings.preferGasSponsorship !== false;
  async function updatePreference(value: boolean) {
    if (saving) return;
    setSaving(true);
    try {
      await api.updateSettings({ preferGasSponsorship: value });
      await refresh();
    } catch {
      toast('Could not update gas preference', true);
    } finally {
      setSaving(false);
    }
  }
  const networks = activeNetworks.filter((n): n is EvmNetwork => n.type === 'evm');
  const address = account?.evmAddress;
  return (
    <Screen>
      <TopBar title="Gas sponsorship" />
      <div className="screen-body">
        <div className="stack">
          <div className="panel stack" style={{ gap: 8 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>Prefer sponsored gas</strong>
              <Toggle label="Prefer sponsored gas" on={preferred} onChange={updatePreference} />
            </div>
            <div className="small muted">
              For SOR fees, prefer pUSD when Kairos can pay gas from a trading wallet. You can still choose another network.
            </div>
          </div>
          <div>
            <strong>Alchemy Onchain Paymaster</strong>
            <div className="small">Alchemy sponsorship unavailable</div>
            <div className="small muted">
              This wallet sends standard transactions. This paymaster requires ERC-4337 user operations.
            </div>
          </div>
          <details className="small">
            <summary>Which transactions does this affect?</summary>
            <p>
              Sends, swaps, bridges, token approvals, direct fee payments and site transactions use the wallet’s existing gas
              payment flow.
            </p>
            <p>Offchain signatures and venue-paid transactions have no wallet gas charge to sponsor.</p>
          </details>
          {address && networks.length ? (
            <NetworkCheck
              key={JSON.stringify([address, networks.map((n) => [n.id, n.chainId, n.rpcUrl])])}
              address={address}
              networks={networks}
            />
          ) : (
            <div className="small muted">
              {address ? 'Enable an EVM network to check compatibility.' : 'Select an account with an EVM address.'}
            </div>
          )}
          <div className="small muted">Read-only. Policy rules and plan eligibility remain unverified.</div>
        </div>
      </div>
    </Screen>
  );
}

function NetworkCheck({ address, networks }: { address: string; networks: EvmNetwork[] }) {
  const [results, setResults] = useState<PaymasterCheck[]>();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      setResults(await Promise.all(networks.map((n) => checkPaymaster(n, address))));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>Network check</strong>
          <span className="small muted num">{shortAddress(address)}</span>
        </div>
        <p className="small muted">
          Send this address to the configured RPCs for {networks.length} enabled EVM{' '}
          {networks.length === 1 ? 'network' : 'networks'} to check account and EntryPoint code.
        </p>
        <Button variant="secondary" block loading={busy} onClick={run}>
          {busy ? 'Checking…' : results ? 'Check again' : 'Check compatibility'}
        </Button>
      </div>
      {results && !busy && (
        <div aria-live="polite" className="stack" style={{ gap: 10 }}>
          <div className="list">
            {networks.map((n, i) => {
              const result = results[i];
              return (
                <div className="list-item" key={n.id}>
                  <NetworkDot network={n} />
                  <div className="main">
                    <div className="title ellipsis">{n.name}</div>
                    <div className="sub">
                      {result.status === 'checked'
                        ? result.account === 'ordinary'
                          ? 'Standard account'
                          : result.account === 'delegated'
                            ? 'EIP-7702 delegation detected'
                            : 'Contract code detected'
                        : result.status === 'wrong-chain'
                          ? 'Wrong RPC network'
                          : 'RPC unavailable'}
                    </div>
                    {result.status === 'checked' && (
                      <div className="sub">
                        {result.versions.length
                          ? 'EntryPoint ' + result.versions.join(', ')
                          : result.incomplete
                            ? 'EntryPoint check incomplete'
                            : 'No EntryPoint detected'}
                        {result.incomplete && result.versions.length > 0 ? ' (partial)' : ''}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="small muted">Finding code alone cannot confirm sponsorship.</div>
        </div>
      )}
    </>
  );
}
