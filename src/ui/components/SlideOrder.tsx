import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Icon } from './Icon';

export function OrderPulse() {
  return (
    <span className="order-pulse" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <i key={i} style={{ animationDelay: `${i * 90}ms` }} />
      ))}
    </span>
  );
}

interface Props {
  action: string;
  disabled?: boolean;
  onSubmit: () => Promise<void>;
}

export function SlideOrder({ action, disabled, onSubmit }: Props) {
  const drag = useRef<{ id: number; start: number; travel: number } | undefined>(undefined);
  const locked = useRef(false);
  const [progress, setProgress] = useState(0);
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const reset = () => {
    drag.current = undefined;
    setProgress(0);
    setArmed(false);
  };
  useEffect(() => {
    reset();
  }, [action, disabled]);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(reset, 4000);
    return () => clearTimeout(timer);
  }, [armed]);

  async function commit() {
    if (locked.current || disabled) return;
    locked.current = true;
    reset();
    setBusy(true);
    try {
      await onSubmit();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function distance(e: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return 0;
    return Math.max(0, Math.min(1, (e.clientX - d.start) / d.travel));
  }

  return (
    <button
      type="button"
      data-testid="place-order"
      className={`order-slide ${drag.current ? 'dragging' : ''}`}
      disabled={disabled || busy}
      aria-label={armed ? `Confirm ${action}` : `Slide to ${action}`}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0 || locked.current || disabled) return;
        reset();
        const rect = e.currentTarget.getBoundingClientRect();
        if (e.clientX - rect.left > rect.height || rect.width <= rect.height) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, start: e.clientX, travel: rect.width - rect.height };
      }}
      onPointerMove={(e) => {
        if (drag.current?.id === e.pointerId) setProgress(distance(e));
      }}
      onPointerUp={(e) => {
        if (drag.current?.id !== e.pointerId) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const complete = distance(e) >= 0.94 && e.clientY >= rect.top - 12 && e.clientY <= rect.bottom + 12;
        reset();
        if (complete) void commit();
      }}
      onPointerCancel={reset}
      onLostPointerCapture={reset}
      onBlur={reset}
      onKeyDown={(e) => {
        if (e.key === 'Escape') reset();
        if (e.repeat) e.preventDefault();
      }}
      onClick={(e) => {
        // Keyboard and assistive activation require a separate second confirmation.
        if (e.detail !== 0 || disabled || busy) return;
        if (armed) void commit();
        else setArmed(true);
      }}
    >
      {busy ? (
        <OrderPulse />
      ) : (
        <>
          <span className="slide-caption" style={{ opacity: 1 - progress }}>
            {armed ? 'Confirm ' : 'Slide to '}
            {action}
          </span>
          <span className="slide-path" style={{ transform: `translate3d(${progress * 100}%,0,0)` }}>
            <span className="slide-thumb">
              <Icon name={progress >= 0.94 ? 'check' : 'chevronRight'} size={23} />
            </span>
          </span>
        </>
      )}
    </button>
  );
}
