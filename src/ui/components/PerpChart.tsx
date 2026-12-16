import { useState } from 'react';
import type { PerpCandle } from '../../core/perps/types';
import { fmtPrice } from '../lib/perpFormat';
import { Spinner } from './ui';

const width = 254;
const height = 100;

function stamp(t: number) {
  return new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function PerpChart({ candles }: { candles?: PerpCandle[] }) {
  const [cursor, setCursor] = useState<number>();
  if (!candles?.length)
    return <div className="perp-plot center small ink2">{candles ? 'No candle history for this interval' : <Spinner />}</div>;
  const high = Math.max(...candles.map((c) => c.high));
  const low = Math.min(...candles.map((c) => c.low));
  const y = (v: number) => (high === low ? height / 2 : 7 + ((high - v) / (high - low)) * (height - 14));
  const step = width / candles.length;
  const x = (i: number) => (i + 0.5) * step;
  const last = candles.length - 1;
  const index = Math.min(cursor ?? last, last);
  const selected = candles[index];
  const description = [
    stamp(selected.t),
    `Open ${fmtPrice(selected.open)}`,
    `high ${fmtPrice(selected.high)}`,
    `low ${fmtPrice(selected.low)}`,
    `close ${fmtPrice(selected.close)}`,
  ].join(', ');
  return (
    <div
      className="perp-plot"
      role="slider"
      aria-label="Inspect candles"
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={index}
      aria-valuetext={description}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setCursor(Math.max(0, index - 1));
        else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setCursor(Math.min(last, index + 1));
        else if (e.key === 'Home') setCursor(0);
        else if (e.key === 'End') setCursor(last);
        else if (e.key === 'Escape') setCursor(undefined);
        else return;
        e.preventDefault();
      }}
      onBlur={() => setCursor(undefined)}
      onPointerLeave={() => setCursor(undefined)}
      onPointerMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        setCursor(Math.max(0, Math.min(last, Math.floor((((e.clientX - rect.left) / rect.width) * 320) / step))));
      }}
    >
      <svg viewBox="0 0 320 117" aria-hidden="true">
        {(high === low ? [high] : [high, (high + low) / 2, low]).map((v, i) => (
          <g key={i}>
            <line x2={width} y1={y(v)} y2={y(v)} stroke="var(--line-strong)" strokeDasharray="2 3" />
            <text x={319} y={y(v) + 3.5} textAnchor="end">
              {fmtPrice(v)}
            </text>
          </g>
        ))}
        {candles.map((c, i) => (
          <g key={i} color={c.close >= c.open ? 'var(--pos)' : 'var(--neg)'}>
            <line x1={x(i)} x2={x(i)} y1={y(c.low)} y2={y(c.high)} stroke="currentColor" />
            <rect
              x={x(i) - Math.min(step * 0.34, 6)}
              y={y(Math.max(c.open, c.close))}
              width={Math.min(step * 0.68, 12)}
              height={Math.max(1, Math.abs(y(c.close) - y(c.open)))}
              fill="currentColor"
            />
          </g>
        ))}
        {cursor != null ? (
          <>
            <line x1={x(index)} x2={x(index)} y2={height} stroke="var(--ink)" strokeDasharray="2 2" />
            <text y={114}>{stamp(selected.t)}</text>
            <text x={319} y={114} textAnchor="end">
              O {fmtPrice(selected.open)} · C {fmtPrice(selected.close)}
            </text>
          </>
        ) : (
          <>
            <text y={114}>{stamp(candles[0].t)}</text>
            {last > 0 && (
              <text x={319} y={114} textAnchor="end">
                {stamp(candles[last].t)}
              </text>
            )}
          </>
        )}
      </svg>
      {cursor != null && (
        <span className="perp-range num">
          H {fmtPrice(selected.high)} · L {fmtPrice(selected.low)}
        </span>
      )}
    </div>
  );
}
