import { useMemo, useState } from 'react';
import type { ChainType } from '../../core/types';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import { useMaybeWallet } from '../lib/store';
import { Button, ErrorNote, Field, TopBar } from '../components/ui';

type Step =
  | { kind: 'welcome' }
  | { kind: 'show-phrase'; mnemonic: string }
  | { kind: 'confirm-phrase'; mnemonic: string }
  | { kind: 'import-phrase' }
  | { kind: 'import-key' }
  | { kind: 'password'; mnemonic?: string; privateKey?: { chainType: ChainType; key: string }; backedUp: boolean }
  | { kind: 'done' };

/** The Kairos wing. White by default, as in the kairos.trade nav; `brand` uses the violet gradient. */
export function WalletMark({ size = 56, tone = 'white' }: { size?: number; tone?: 'white' | 'brand' }) {
  const fill = tone === 'brand' ? 'url(#kairos-wing-grad)' : '#e9e9ec';
  return (
    <svg width={size * 0.84} height={size} viewBox="-20 -20 1650 1990" aria-hidden="true">
      <defs>
        <linearGradient id="kairos-wing-grad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="1966">
          <stop offset="0" stopColor="#807DFE" />
          <stop offset="1" stopColor="#B6B5F1" />
        </linearGradient>
      </defs>
      <g>
        <path
          d="M9.12 1471.39 L263.19 1141.41 A46.80 46.80 0 0 0 272.12 1121.42 L339.43 759.45 A46.80 46.80 0 0 1 360.72 728.27 L1520.69 6.64 A46.80 46.80 0 0 1 1589.51 62.05 L1500.38 312.86 A46.80 46.80 0 0 1 1478.51 338.37 L555.16 836.86 A46.80 46.80 0 0 0 531.93 866.95 L426.57 1298.87 A46.80 46.80 0 0 1 411.89 1323.03 L114.07 1583.08 A46.80 46.80 0 0 1 46.29 1576.48 L9.20 1528.59 A46.80 46.80 0 0 1 9.12 1471.39Z"
          fill={fill}
        />
        <path
          d="M652.35 892.15 L1361.05 513.92 A46.80 46.80 0 0 1 1427.14 571.01 L1355.10 771.78 A46.80 46.80 0 0 1 1326.08 800.29 L679.18 1019.62 A46.80 46.80 0 0 1 618.69 964.18 L628.93 922.32 A46.80 46.80 0 0 1 652.35 892.15Z"
          fill={fill}
        />
        <path
          d="M595.00 1148.59 L1214.66 948.29 A46.80 46.80 0 0 1 1270.47 1014.61 L1186.85 1173.54 A46.80 46.80 0 0 1 1152.32 1198.04 L607.98 1279.00 A46.80 46.80 0 0 1 555.29 1223.12 L563.58 1183.53 A46.80 46.80 0 0 1 595.00 1148.59Z"
          fill={fill}
        />
        <path
          d="M503.04 1387.88 L972.86 1340.01 A46.80 46.80 0 0 1 1012.21 1418.08 L881.35 1561.76 A46.80 46.80 0 0 1 834.02 1575.28 L495.05 1479.47 A46.80 46.80 0 0 1 503.04 1387.88Z"
          fill={fill}
        />
        <path
          d="M277.34 1569.16 L306.07 1545.04 A46.80 46.80 0 0 1 352.53 1537.05 L648.00 1647.40 A46.80 46.80 0 0 1 658.21 1729.76 L531.02 1817.56 A46.80 46.80 0 0 1 473.45 1814.12 L276.44 1640.08 A46.80 46.80 0 0 1 277.34 1569.16Z"
          fill={fill}
        />
        <path
          d="M289.96 1792.15 L363.42 1851.46 A46.80 46.80 0 0 1 365.96 1922.08 L331.74 1954.02 A46.80 46.80 0 0 1 256.81 1938.30 L217.57 1847.05 A46.80 46.80 0 0 1 289.96 1792.15Z"
          fill={fill}
        />
      </g>
    </svg>
  );
}

export function Onboarding() {
  const [step, setStep] = useState<Step>({ kind: 'welcome' });
  const { state } = useMaybeWallet();

  // A wallet already exists (e.g. the onboarding tab was reopened): don't offer to create another.
  if (state?.initialized && step.kind !== 'done') return <Done />;

  switch (step.kind) {
    case 'welcome':
      return (
        <div className="screen welcome">
          <div className="welcome-nav">
            <WalletMark size={22} />
            <span className="label">Kairos Wallet</span>
          </div>
          <div className="screen-body stack welcome-body">
            <div className="welcome-hero frame-ticks">
              <span className="ticks" aria-hidden="true" />
              <span className="label">Self-custodial · EVM + Solana</span>
              <h1>The wallet for prediction markets and perps.</h1>
              <p>Trade predictions, perpetual futures and spot from one wallet. Your keys stay encrypted on this device.</p>
            </div>
            <div className="stack" style={{ gap: 8 }}>
              <Button block onClick={async () => setStep({ kind: 'show-phrase', mnemonic: await api.generateMnemonic(12) })}>
                Create a new wallet
              </Button>
              <Button block variant="secondary" onClick={() => setStep({ kind: 'import-phrase' })}>
                Import recovery phrase
              </Button>
              <button
                className="link-btn small"
                style={{ alignSelf: 'center', marginTop: 6 }}
                onClick={() => setStep({ kind: 'import-key' })}
              >
                Import a private key instead
              </button>
            </div>
          </div>
        </div>
      );
    case 'show-phrase':
      return (
        <ShowPhrase
          mnemonic={step.mnemonic}
          onBack={() => setStep({ kind: 'welcome' })}
          onNext={() => setStep({ kind: 'confirm-phrase', mnemonic: step.mnemonic })}
        />
      );
    case 'confirm-phrase':
      return (
        <ConfirmPhrase
          mnemonic={step.mnemonic}
          onBack={() => setStep({ kind: 'show-phrase', mnemonic: step.mnemonic })}
          onNext={() => setStep({ kind: 'password', mnemonic: step.mnemonic, backedUp: true })}
        />
      );
    case 'import-phrase':
      return (
        <ImportPhrase
          onBack={() => setStep({ kind: 'welcome' })}
          onNext={(mnemonic) => setStep({ kind: 'password', mnemonic, backedUp: true })}
        />
      );
    case 'import-key':
      return (
        <ImportKey
          onBack={() => setStep({ kind: 'welcome' })}
          onNext={(privateKey) => setStep({ kind: 'password', privateKey, backedUp: true })}
        />
      );
    case 'password':
      return <CreatePassword step={step} onBack={() => setStep({ kind: 'welcome' })} onDone={() => setStep({ kind: 'done' })} />;
    case 'done':
      return <Done />;
  }
}

function ShowPhrase({ mnemonic, onBack, onNext }: { mnemonic: string; onBack: () => void; onNext: () => void }) {
  const [revealed, setRevealed] = useState(false);
  const [saved, setSaved] = useState(false);
  const words = mnemonic.split(' ');
  return (
    <div className="screen">
      <TopBar title="Your recovery phrase" onBack={onBack} />
      <div className="screen-body stack">
        <p className="ink2" style={{ margin: 0 }}>
          Write these 12 words down in order and keep them offline. Anyone with this phrase can take your funds, and it's the only
          way to recover your wallet.
        </p>
        <div style={{ position: 'relative' }}>
          <div className={`phrase-grid ${revealed ? '' : 'blurred'}`} data-testid="phrase-grid">
            {words.map((w, i) => (
              <div key={i} className="word">
                <span>{i + 1}</span>
                {w}
              </div>
            ))}
          </div>
          {!revealed && (
            <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <Button variant="secondary" small icon="eye" onClick={() => setRevealed(true)}>
                Reveal phrase
              </Button>
            </div>
          )}
        </div>
        {revealed && (
          <button
            className="link-btn"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => navigator.clipboard.writeText(mnemonic)}
          >
            Copy to clipboard
          </button>
        )}
        <label className="row small ink2" style={{ cursor: 'pointer' }}>
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />I saved my recovery phrase
          somewhere safe
        </label>
      </div>
      <div className="screen-footer">
        <Button onClick={onNext} disabled={!revealed || !saved}>
          Continue
        </Button>
      </div>
    </div>
  );
}

/** Asks for three random words to make sure the phrase was written down. */
function ConfirmPhrase({ mnemonic, onBack, onNext }: { mnemonic: string; onBack: () => void; onNext: () => void }) {
  const words = mnemonic.split(' ');
  const positions = useMemo(() => {
    const idx = new Set<number>();
    while (idx.size < 3) idx.add(Math.floor(Math.random() * words.length));
    return [...idx].sort((a, b) => a - b);
  }, [words.length]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const correct = positions.every((p) => answers[p]?.trim().toLowerCase() === words[p]);
  const touched = positions.every((p) => answers[p]?.trim());
  return (
    <div className="screen">
      <TopBar title="Confirm your phrase" onBack={onBack} />
      <form
        className="screen-body stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (correct) onNext();
        }}
      >
        <p className="ink2" style={{ margin: 0 }}>
          Enter the requested words from your recovery phrase.
        </p>
        {positions.map((p, i) => (
          <Field key={p} label={`Word #${p + 1}`} htmlFor={`confirm-${p}`}>
            <input
              id={`confirm-${p}`}
              className="input"
              autoFocus={i === 0}
              autoComplete="off"
              value={answers[p] ?? ''}
              onChange={(e) => setAnswers({ ...answers, [p]: e.target.value })}
            />
          </Field>
        ))}
        {touched && !correct && <ErrorNote error="Those words don't match your phrase. Check the order and spelling." />}
        <Button type="submit" disabled={!correct}>
          Continue
        </Button>
      </form>
    </div>
  );
}

function ImportPhrase({ onBack, onNext }: { onBack: () => void; onNext: (m: string) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;
  return (
    <div className="screen">
      <TopBar title="Import recovery phrase" onBack={onBack} />
      <form
        className="screen-body stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await api.validateMnemonic(text)) onNext(text.trim().toLowerCase().split(/\s+/).join(' '));
          else setError("This isn't a valid recovery phrase. Check each word is spelled correctly and in order.");
        }}
      >
        <Field
          label="Recovery phrase"
          hint={`${wordCount} words · 12 or 24 words separated by spaces`}
          error={error}
          htmlFor="import-phrase"
        >
          <textarea
            id="import-phrase"
            className="textarea"
            rows={5}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <div className="notice info">Accounts are derived on the standard paths used by MetaMask (EVM) and Phantom (Solana).</div>
        <Button type="submit" disabled={![12, 15, 18, 21, 24].includes(wordCount)}>
          Continue
        </Button>
      </form>
    </div>
  );
}

function ImportKey({ onBack, onNext }: { onBack: () => void; onNext: (k: { chainType: ChainType; key: string }) => void }) {
  const [chainType, setChainType] = useState<ChainType>('evm');
  const [key, setKey] = useState('');
  return (
    <div className="screen">
      <TopBar title="Import private key" onBack={onBack} />
      <form
        className="screen-body stack"
        onSubmit={(e) => {
          e.preventDefault();
          onNext({ chainType, key: key.trim() });
        }}
      >
        <div className="segmented">
          <button type="button" className={chainType === 'evm' ? 'active' : ''} onClick={() => setChainType('evm')}>
            EVM
          </button>
          <button type="button" className={chainType === 'solana' ? 'active' : ''} onClick={() => setChainType('solana')}>
            Solana
          </button>
        </div>
        <Field
          label="Private key"
          hint={chainType === 'evm' ? '64 hex characters, with or without 0x' : 'Base58 string or a JSON byte array'}
          htmlFor="import-key"
        >
          <textarea
            id="import-key"
            className="textarea mono"
            rows={4}
            spellCheck={false}
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </Field>
        <div className="notice">
          A private-key account only works on {chainType === 'evm' ? 'EVM networks' : 'Solana'}. You can add a recovery phrase
          later.
        </div>
        <Button type="submit" disabled={!key.trim()}>
          Continue
        </Button>
      </form>
    </div>
  );
}

function CreatePassword({
  step,
  onBack,
  onDone,
}: {
  step: Extract<Step, { kind: 'password' }>;
  onBack: () => void;
  onDone: () => void;
}) {
  const { refresh } = useMaybeWallet();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const tooShort = password.length > 0 && password.length < 8;
  const mismatch = confirm.length > 0 && confirm !== password;
  return (
    <div className="screen">
      <TopBar title="Create a password" onBack={onBack} />
      <form
        className="screen-body stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(undefined);
          try {
            await api.createWallet({ password, mnemonic: step.mnemonic, privateKey: step.privateKey, backedUp: step.backedUp });
            await refresh();
            onDone();
          } catch (err) {
            setError((err as Error).message);
            setBusy(false);
          }
        }}
      >
        <p className="ink2" style={{ margin: 0 }}>
          This password unlocks the wallet on this device. It can't be recovered, but your recovery phrase can always restore the
          wallet.
        </p>
        <Field label="Password" error={tooShort ? 'Use at least 8 characters' : undefined} htmlFor="new-password">
          <input
            id="new-password"
            className="input"
            type="password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Field label="Confirm password" error={mismatch ? "Passwords don't match" : undefined} htmlFor="confirm-password">
          <input
            id="confirm-password"
            className="input"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
        </Field>
        <ErrorNote error={error} />
        <Button type="submit" loading={busy} disabled={password.length < 8 || password !== confirm}>
          Create wallet
        </Button>
      </form>
    </div>
  );
}

function Done() {
  const inTab = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('tab') === '1';
  return (
    <div className="screen">
      <div className="screen-body stack" style={{ justifyContent: 'center' }}>
        <WalletMark size={64} />
        <h1 style={{ margin: 0, fontSize: 26, letterSpacing: '-0.02em' }}>Your wallet is ready</h1>
        <p className="ink2" style={{ margin: 0 }}>
          Open it any time from the toolbar. Pin the extension so it's one click away.
        </p>
        <Button block onClick={() => navigate('/', inTab ? { tab: '1' } : undefined, true)}>
          Open wallet
        </Button>
      </div>
    </div>
  );
}
