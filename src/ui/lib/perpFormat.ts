export function fmtPrice(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return n.toPrecision(4);
}

export function fmtFunding(rate: number | undefined): string {
  if (rate === undefined || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(4)}%`;
}

export function fmtSize(n: number): string {
  if (n > 0 && n < 0.00001) return n.toExponential(3);
  return n.toLocaleString('en-US', {
    maximumSignificantDigits: 6,
    notation: n >= 1e6 ? 'compact' : 'standard',
  });
}
