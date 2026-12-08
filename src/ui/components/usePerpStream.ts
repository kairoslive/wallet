import { useEffect, useState } from 'react';
import { PUBLIC_SUBPROTOCOL, encodeSubscribe, encodeUnsubscribe } from '../../core/predictions/orderbook';
import {
  PERP_TAG,
  PERP_TOPICS,
  decodePerpBook,
  decodePerpState,
  isNewerBook,
  type PerpBookFrame,
  type PerpStateFrame,
} from '../../core/perps/stream';
import type { PerpVenue } from '../../core/perps/types';
import { useWallet } from '../lib/store';
import type { FeedStatus } from './useOrderbook';

/** Re-render at most this often: a busy venue sends ten or more whole books a second. */
const RENDER_MS = 250;
/** A feed that goes this long without a book is no longer called live. */
const STALE_MS = 10_000;

export interface PerpLive {
  book?: PerpBookFrame;
  /** The newest value of each field any state update carried. */
  state: Omit<PerpStateFrame, 'venue' | 'instrumentId'>;
}

/**
 * Streams one perpetual market's book and market state from the Kairos stream (anonymous public
 * tier), by canonical instrument id. Each book frame replaces the last; a replayed or out-of-order
 * one is dropped. Reconnects with backoff. Returns a function that stops it.
 */
export function streamPerp(
  url: string,
  venue: PerpVenue,
  instrumentId: string,
  onLive: (live: PerpLive) => void,
  onStatus: (status: FeedStatus) => void,
): () => void {
  let ws: WebSocket | undefined;
  let closed = false;
  let retry = 0;
  let dirty = false;
  let lastBookAt = 0;
  let status: FeedStatus | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const live: PerpLive = { state: {} };
  const setStatus = (next: FeedStatus) => {
    if (next !== status) onStatus((status = next));
  };
  const publish = () => {
    dirty = false;
    onLive({ book: live.book, state: { ...live.state } });
  };

  const tick = setInterval(() => {
    if (dirty) publish();
    if (status === 'live' && Date.now() - lastBookAt > STALE_MS) setStatus('waiting');
  }, RENDER_MS);

  const connect = () => {
    setStatus('connecting');
    ws = new WebSocket(url, [PUBLIC_SUBPROTOCOL]);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      retry = 0;
      ws!.send(encodeSubscribe(instrumentId, venue, [...PERP_TOPICS]));
    };
    ws.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer)) return;
      const frame = new Uint8Array(e.data);
      try {
        if (frame[0] === PERP_TAG.BOOK) {
          const book = decodePerpBook(frame);
          if (!book || book.venue !== venue || book.instrumentId !== instrumentId || !isNewerBook(live.book, book)) return;
          const first = !live.book;
          live.book = book;
          lastBookAt = Date.now();
          setStatus('live');
          // The first book renders at once rather than on the next tick: the price appears sooner.
          if (first) publish();
          else dirty = true;
        } else if (frame[0] === PERP_TAG.STATE) {
          const state = decodePerpState(frame);
          if (!state || state.venue !== venue || state.instrumentId !== instrumentId) return;
          const { venue: _venue, instrumentId: _id, ...fields } = state;
          // An update carries only some fields: keep the rest as they were.
          for (const [k, v] of Object.entries(fields)) if (v !== undefined) (live.state as Record<string, number>)[k] = v;
          dirty = true;
        }
      } catch {
        // One frame that doesn't decode is skipped; the next whole book replaces what's shown anyway.
      }
    };
    ws.onclose = () => {
      if (closed) return;
      // A new socket starts a new sequence: the next book is taken whatever its numbers.
      live.book = live.book && { ...live.book, epoch: -1n, sequence: -1n };
      setStatus('offline');
      reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** retry++, 15_000));
    };
  };
  connect();

  return () => {
    closed = true;
    clearInterval(tick);
    clearTimeout(reconnectTimer);
    try {
      if (ws?.readyState === WebSocket.OPEN) ws.send(encodeUnsubscribe(instrumentId, venue));
    } catch {
      // Closing anyway.
    }
    ws?.close();
  };
}

/** Live book and market state for one perpetual market; nothing is streamed until its id is known. */
export function usePerpStream(venue: PerpVenue, instrumentId: string | undefined): PerpLive & { status: FeedStatus } {
  const { state } = useWallet();
  const url = state.settings.apis.kairosStreamUrl;
  const [live, setLive] = useState<PerpLive>({ state: {} });
  const [status, setStatus] = useState<FeedStatus>('connecting');

  useEffect(() => {
    setLive({ state: {} });
    setStatus('connecting');
    if (!url || !instrumentId) return;
    return streamPerp(url, venue, instrumentId, setLive, setStatus);
  }, [url, venue, instrumentId]);

  return { ...live, status };
}
