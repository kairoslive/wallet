import { useEffect, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { Network, Token } from '../../core/types';
import { Icon, type IconName } from './Icon';
import { back } from '../lib/router';
import { useMaybeWallet } from '../lib/store';

export function Screen({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `screen ${className}` : 'screen'}>{children}</div>;
}

export function TopBar({
  title,
  onBack,
  noBack,
  right,
}: {
  title: ReactNode;
  onBack?: () => void;
  noBack?: boolean;
  right?: ReactNode;
}) {
  return (
    <div className="topbar">
      {!noBack && (
        <button className="icon-btn" aria-label="Back" onClick={onBack ?? (() => back())}>
          <Icon name="back" />
        </button>
      )}
      {/* No empty heading: a screen with its own title (a market) leaves the bar untitled. */}
      {title ? <h1 style={noBack ? { paddingLeft: 12 } : undefined}>{title}</h1> : <span className="spacer" />}
      {right}
    </div>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'dark';
  loading?: boolean;
  small?: boolean;
  block?: boolean;
  icon?: IconName;
};

export function Button({ variant = 'primary', loading, small, block, icon, children, disabled, className, ...rest }: BtnProps) {
  const cls = ['btn', variant !== 'dark' && variant, small && 'small', block && 'block', className].filter(Boolean).join(' ');
  return (
    <button className={cls} disabled={disabled || loading} {...rest}>
      {loading ? <span className="spinner" /> : icon ? <Icon name={icon} size={16} /> : null}
      {children}
    </button>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  htmlFor,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="field">
      {label && <label htmlFor={htmlFor}>{label}</label>}
      {children}
      {error ? <div className="error">{error}</div> : hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`toggle ${on ? 'on' : ''}`}
      onClick={() => onChange(!on)}
    />
  );
}

export function Spinner({ size = 18 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} />;
}

export function Sheet({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        className="sheet"
        role="dialog"
        aria-label={typeof title === 'string' ? title : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-head">
          <h3>{title}</h3>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  );
}

export function Toasts() {
  const { toasts } = useMaybeWallet();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.error ? 'error' : ''}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export function ErrorNote({ error }: { error?: string }) {
  if (!error) return null;
  return <div className="notice error">{neutralError(error)}</div>;
}

/**
 * Errors pass through from venues and the SDK; the UI never names an exchange, so reword them.
 * "Polymarket Perps" stays: it's the name the Perps screens themselves show for that venue.
 */
export function neutralError(message: string): string {
  if (message.includes('unexpected Hyperliquid request HyperliquidTransaction:UserSetAbstraction'))
    return 'The wallet blocked an HL account mode change. Reload the extension, then review unified setup under Predictions → Buying power → HL.';
  if (/has no Polymarket deposit wallet yet/i.test(message)) return 'Set up prediction trading first.';
  return message
    .replace(/https?:\/\/\S*(?:polymarket|predict\.fun|kalshi)\S*/gi, 'the market service')
    .replace(/\b(?:[\w-]+\.)+(?:polymarket\.com|predict\.fun|kalshi\.com)\S*/gi, 'the market service')
    .replace(/\b(?:Polymarket(?! Perps\b)|Predict\.fun|Kalshi)\b/gi, 'the exchange');
}

// ------------------------------------------------------------------ identity

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * A mirrored 5×5 pixel mark in white-alpha steps, derived from the account's address: the wallet's
 * visual signature, monochrome to sit inside the Kairos palette.
 */
export function Avatar({ seed, size = 32 }: { seed: string; size?: number }) {
  const h = hash32(seed || 'x');
  const h2 = hash32(`${seed}:shade`);
  const cells: { x: number; y: number; o: number }[] = [];
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      const bit = y * 3 + x;
      if (!((h >>> bit) & 1)) continue;
      const o = [0.32, 0.55, 0.85][(h2 >>> (bit * 2)) % 3];
      cells.push({ x, y, o });
      if (x < 2) cells.push({ x: 4 - x, y, o });
    }
  }
  return (
    <svg className="avatar" width={size} height={size} viewBox="0 0 7 7" aria-hidden="true" shapeRendering="crispEdges">
      <rect width="7" height="7" fill="#1b1b1f" />
      {cells.map((c, i) => (
        <rect key={i} x={c.x + 1} y={c.y + 1} width="1" height="1" fill="#e9e9ec" fillOpacity={c.o} />
      ))}
      <rect x="0.04" y="0.04" width="6.92" height="6.92" fill="none" stroke="#2c2c32" strokeWidth="0.08" />
    </svg>
  );
}

export function NetworkDot({ network, size = 8 }: { network?: Pick<Network, 'color'>; size?: number }) {
  return <span className="dot" style={{ background: network?.color ?? '#9aa3b2', width: size, height: size }} />;
}

export function TokenIcon({
  token,
  network,
  size = 36,
}: {
  token: Pick<Token, 'symbol' | 'logoURI'>;
  network?: Network;
  size?: number;
}) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="token-icon" style={{ width: size, height: size }}>
      <div className="face" style={{ width: size, height: size, fontSize: size / 3.4 }}>
        {token.logoURI && !broken && /^https:\/\//.test(token.logoURI) ? (
          <img src={token.logoURI} alt="" onError={() => setBroken(true)} />
        ) : (
          token.symbol.slice(0, 3)
        )}
      </div>
      {network && <span className="net" style={{ background: network.color ?? '#9aa3b2' }} title={network.name} />}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      className="icon-btn"
      aria-label={label}
      title={label}
      onClick={async (e) => {
        e.stopPropagation();
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={16} />
    </button>
  );
}

export function StatusPill({ status }: { status: 'pending' | 'confirmed' | 'failed' }) {
  if (status === 'confirmed') return null;
  return <span className={`status-pill ${status}`}>{status === 'pending' ? 'Pending' : 'Failed'}</span>;
}
