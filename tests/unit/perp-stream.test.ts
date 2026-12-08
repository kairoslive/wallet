import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodePerpBook, decodePerpState, isNewerBook, withLivePerp, type PerpBookFrame } from '../../src/core/perps/stream';
import type { PerpSnapshot } from '../../src/core/perps/types';
import { streamPerp, type PerpLive } from '../../src/ui/components/usePerpStream';

/**
 * The live perpetual book: frames exactly as the Kairos stream sent them (captured from
 * `perps_book` / `perps_state` on staging), how they merge over the opening snapshot, and the socket
 * that keeps the screen current.
 */

const bytes = (...parts: string[]) => new Uint8Array(Buffer.from(parts.join(''), 'base64'));

/** Hyperliquid BTC, 21 bids and 19 asks. */
const HL_BOOK = bytes(
  'QAIKXQgMEhNobC1tYWlubmV0LWJ0Yy11c2R0GgNCVEMiCEJUQy1VU0RUKAIyA0JUQzoEVVNEVEIEVVNEQ0oEVVNEQ1ABWgdtYWlubmV0YhFoeX',
  'BlcmxpcXVpZC1wZXJwcxDA1cz+8rfM9xgY6bPx+vO3zPcYIIHNt4enqeXABiiqggIyFAoHCgU0NzU1NBIJCgU3Mjc0ORAEMhMKBwoFNDc1NTMS',
  'CAoEOTMwNRAFMhQKBwoFNDc1NTISCQoFMjE3NDEQBTIUCgcKBTQ3NTUxEgkKBTc0NTg1EAUyFAoHCgU0NzU1MBIJCgU1MDk4MxAFMhQKBwoFND',
  'c1NDkSCQoFNjQ1MjcQBTIUCgcKBTQ3NTQ4EgkKBTkzODExEAUyFAoHCgU0NzU0NxIJCgU2Mzg1MhAFMhUKBwoFNDc1NDYSCgoGMjQ1MDkxEAUy',
  'FQoHCgU0NzU0NRIKCgYyNDM0NjcQBTIVCgcKBTQ3NTQ0EgoKBjEwMDMxORAFMhUKBwoFNDc1NDMSCgoGMTI2NDU1EAUyFQoHCgU0NzU0MhIKCg',
  'Y2MDc0MDEQBTIVCgcKBTQ3NTQxEgoKBjIzMTEyORAFMhYKBwoFNDc1NDASCwoHMjM3NTk5MRAFMhUKBwoFNDc1MzkSCgoGNDgxMzg0EAUyFQoH',
  'CgU0NzUzOBIKCgY0MjQ4MzkQBTIVCgcKBTQ3NTM3EgoKBjEwODc3MxAFMhUKBwoFNDc1MzYSCgoGMzkzMjIyEAUyFQoHCgU0NzUzNRIKCgYyOD',
  'YxMzEQBTIVCgcKBTQ3NTM0EgoKBjI3NzIxNxAFOhUKBwoFNDc1NTUSCgoGMTI0MzEzEAU6EQoHCgU0NzU1NxIGCgIyNxAFOhMKBwoFNDc1NTgS',
  'CAoENDExNxAEOhQKBwoFNDc1NTkSCQoFMjgxNDIQBToUCgcKBTQ3NTYwEgkKBTkyMzU4EAU6FAoHCgU0NzU2MRIJCgU2Nzg0MRAFOhQKBwoFND',
  'c1NjISCQoFNjA4MTEQBToVCgcKBTQ3NTYzEgoKBjI0MjI1MhAFOhQKBwoFNDc1NjQSCQoFNTU3NjUQBToUCgcKBTQ3NTY1EgkKBTkzOTk3EAU6',
  'FQoHCgU0NzU2NhIKCgYxNTIwNTIQBToUCgcKBTQ3NTY3EgkKBTczNjIxEAU6FQoHCgU0NzU2OBIKCgY2MTk1NzgQBToUCgcKBTQ3NTY5EgkKBT',
  'MwNjY2EAU6FAoHCgU0NzU3MBIJCgU0NzIzNhAFOhUKBwoFNDc1NzESCgoGNDY5MDA5EAU6FQoHCgU0NzU3MhIKCgY0MDI0MDgQBToVCgcKBTQ3',
  'NTczEgoKBjI5MTAwMhAFOhQKBwoFNDc1NzQSCQoFNjgxNTYQBEpwCgdjZW50cmFsEgdjZW50cmFsGgl1cy1lYXN0LTEgASokb3JkZXJib29rX3',
  'N0cmVhbWVyOmh5cGVybGlxdWlkX3BlcnBzMidoeXBlcmxpcXVpZF9wZXJwczowOjE3OTY3MDY1MDcwNzk2Njc1NjU4AlABWhxoeXBlcmxpcXVp',
  'ZF9wZXJwczpjb25uZWN0aW9uag1mdWxsLWRlcHRoLTUwcDJ6BXByaWNl',
);
const HL_STATE = bytes(
  'QgIKXQgMEhNobC1tYWlubmV0LWJ0Yy11c2R0GgNCVEMiCEJUQy1VU0RUKAIyA0JUQzoEVVNEVEIEVVNEQ0oEVVNEQ1ABWgdtYWlubmV0YhFoeX',
  'BlcmxpcXVpZC1wZXJwcxCAgI+Z7bfM9xgiCwgBEgcKBTQ3NTU1Ig4IAxIKCgY0NzU3MDgQASIOCAQSCgoGNDc1NTQ1EAFQgICjhMq7zPcYigEH',
  'CgMxMjUQB5IBaQoHY2VudHJhbBIHY2VudHJhbBoJdXMtZWFzdC0xIAEqGWxpdmUtaW5nZXN0b3ItaHlwZXJsaXF1aWQyK2xpdmVfaW5nZXN0b3',
  'I6MGE0MDE5NTQxZGU1OjE4ZWVmYTZkNzcyZjMxN2Y4AtIBFAgBEg4KCjQ2MDk1Nzc2OTgQBRgB2gETd3NfYWN0aXZlX2Fzc2V0X2N0eA==',
);
/** Polymarket Perps SP500. */
const PM_STATE = bytes(
  'QgIKXggKEhRwb2x5LXBlcnBzLW1haW5uZXQtMRoBMSIJU1A1MDAtVVNEKAIyBVNQNTAwOgRwVVNEQgRwVVNESgRwVVNEUANaB21haW5uZXRiEH',
  'BvbHltYXJrZXQtcGVycHMQwKSlgIu4zPcYIg0IARIJCgU3MjQ5ORABIg0IBBIJCgU3MjQ5OBABIhAIAhIMCgg3MjQ5NjUyMRAEIg0IChIJCgU3',
  'MjUwMxABUICAo4TKu8z3GIoBBwoDNjI1EAiSAWMKB2NlbnRyYWwSB2NlbnRyYWwaCXVzLWVhc3QtMSABKhNsaXZlLWluZ2VzdG9yLXBlcnBzMi',
  'tsaXZlX2luZ2VzdG9yOjBhNDAxOTU0MWRlNToxOGVlZmE2ZDc3MmYzMTdmOALSAREIARILCgc3ODQ1ODg1EAUYA9oBBnRpY2tlcg==',
);

describe('perpetual stream frames', () => {
  it('reads a whole book, best price first, with the numbers that order it', () => {
    const book = decodePerpBook(HL_BOOK)!;
    expect(book).toMatchObject({
      venue: 'hyperliquid_perps',
      instrumentId: 'hl-mainnet-btc-usdt',
      epoch: 468819983178000001n,
      sequence: 33066n,
      atMs: 1796709473555,
    });
    expect([book.bids.length, book.asks.length]).toEqual([21, 19]);
    expect(book.bids[0]).toMatchObject({ price: 47554, quantity: 7.2749 });
    expect(book.asks[0]).toMatchObject({ price: 47555, quantity: 1.24313 });
    // Bids fall and asks rise away from the touch.
    expect(book.bids.every((l, i, a) => i === 0 || l.price < a[i - 1].price)).toBe(true);
    expect(book.asks.every((l, i, a) => i === 0 || l.price > a[i - 1].price)).toBe(true);
  });

  it('reads mark, oracle, mid and funding from a state update, on both venues', () => {
    expect(decodePerpState(HL_STATE)).toEqual({
      venue: 'hyperliquid_perps',
      instrumentId: 'hl-mainnet-btc-usdt',
      markPrice: 47555,
      oraclePrice: 47570.8,
      mid: 47554.5,
      fundingRate: 0.0000125,
      nextFundingAtMs: 1796709600000,
      atMs: 1796709472000,
    });
    expect(decodePerpState(PM_STATE)).toMatchObject({
      venue: 'polymarket_perps',
      instrumentId: 'poly-perps-mainnet-1',
      markPrice: 7249.9,
      mid: 7249.8,
      fundingRate: 0.00000625,
    });
  });

  it('leaves frames of another kind or layout alone', () => {
    expect(decodePerpBook(HL_STATE)).toBeUndefined();
    expect(decodePerpState(HL_BOOK)).toBeUndefined();
    const otherVersion = HL_BOOK.slice();
    otherVersion[1] = 3;
    expect(decodePerpBook(otherVersion)).toBeUndefined();
    expect(decodePerpBook(new Uint8Array([0x40, 2]))).toBeUndefined();
    // Cut off mid-level: reported, never shown as a shorter book.
    expect(() => decodePerpBook(HL_BOOK.subarray(0, HL_BOOK.length - 3))).toThrow();
  });

  it('takes a book only when it is newer than the one shown', () => {
    const shown = { epoch: 5n, sequence: 10n };
    expect(isNewerBook(undefined, shown)).toBe(true);
    expect(isNewerBook(shown, { epoch: 5n, sequence: 11n })).toBe(true);
    expect(isNewerBook(shown, { epoch: 6n, sequence: 1n })).toBe(true);
    expect(isNewerBook(shown, { epoch: 5n, sequence: 10n })).toBe(false);
    expect(isNewerBook(shown, { epoch: 5n, sequence: 9n })).toBe(false);
    expect(isNewerBook(shown, { epoch: 4n, sequence: 99n })).toBe(false);
  });
});

const REST: PerpSnapshot = {
  venue: 'hyperliquid',
  executionVenue: 'hyperliquid_perps',
  instrumentId: 'hl-mainnet-btc-usdt',
  venueInstrumentId: 'BTC',
  bids: [{ price: 100, quantity: 1 }],
  asks: [{ price: 102, quantity: 2 }],
  bestBid: 100,
  bestAsk: 102,
  mid: 101,
  markPrice: 101.5,
  oraclePrice: 101.2,
  fundingRate: 0.0001,
  openInterest: 5000,
  status: 'open',
  updatedAtMs: 1,
};
const MARKET = { venue: 'hyperliquid_perps' as const, venueInstrumentId: 'BTC' };

describe('the book the market screen shows', () => {
  it('is nothing until a snapshot or a streamed book arrives', () => {
    expect(withLivePerp(undefined, MARKET, { state: {} })).toBeUndefined();
    expect(withLivePerp(undefined, MARKET, { state: { markPrice: 5 } })).toBeUndefined();
    expect(withLivePerp(REST, MARKET, { state: {} })).toEqual(REST);
  });

  it('shows the streamed book and prices over the snapshot, and keeps what the stream doesn’t carry', () => {
    const book = decodePerpBook(HL_BOOK)!;
    const shown = withLivePerp(REST, MARKET, { book, state: { markPrice: 47555, fundingRate: 0.0000125 } })!;
    expect(shown).toMatchObject({
      bestBid: 47554,
      bestAsk: 47555,
      mid: 47554.5,
      markPrice: 47555,
      fundingRate: 0.0000125,
      // Not on the stream: the snapshot's.
      oraclePrice: 101.2,
      openInterest: 5000,
      updatedAtMs: 1796709473555,
    });
    expect(shown.bids).toBe(book.bids);
  });

  it('works from the stream alone when the snapshot was refused (rate limit)', () => {
    const shown = withLivePerp(undefined, MARKET, { book: decodePerpBook(HL_BOOK)!, state: {} })!;
    expect(shown).toMatchObject({
      venue: 'hyperliquid',
      executionVenue: 'hyperliquid_perps',
      instrumentId: 'hl-mainnet-btc-usdt',
      venueInstrumentId: 'BTC',
      bestAsk: 47555,
      // No mark yet: the book's mid stands in.
      markPrice: 47554.5,
    });
  });
});

// ------------------------------------------------------------------ the socket

class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  binaryType = '';
  sent: Uint8Array[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  constructor(
    public url: string,
    public protocols: string[],
  ) {
    FakeSocket.all.push(this);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  frame(data: Uint8Array) {
    this.onmessage?.({ data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

/** The captured book with another sequence number (field 5, a two-byte varint here). */
function resequenced(sequence: number): Uint8Array {
  const book = decodePerpBook(HL_BOOK)!;
  const old = [
    0x28,
    Number(book.sequence & 0x7fn) | 0x80,
    Number((book.sequence >> 7n) & 0x7fn) | 0x80,
    Number(book.sequence >> 14n),
  ];
  const at = HL_BOOK.findIndex((_, i) => old.every((b, j) => HL_BOOK[i + j] === b));
  const out = HL_BOOK.slice();
  out.set([0x28, (sequence & 0x7f) | 0x80, ((sequence >> 7) & 0x7f) | 0x80, sequence >> 14], at);
  return out;
}

describe('streaming a perpetual market', () => {
  let lives: PerpLive[];
  let statuses: string[];
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    vi.stubGlobal('WebSocket', FakeSocket);
    lives = [];
    statuses = [];
    stop = streamPerp(
      'wss://stream.test',
      'hyperliquid_perps',
      'hl-mainnet-btc-usdt',
      (l) => lives.push(l),
      (s) => statuses.push(s),
    );
  });
  afterEach(() => {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('subscribes to the book and state of the canonical instrument on the public tier', () => {
    const ws = FakeSocket.all[0];
    expect(ws.protocols).toEqual(['kairos.marketdata.public.v1']);
    ws.open();
    const text = Buffer.from(ws.sent[0]).toString('latin1');
    expect(ws.sent[0][0]).toBe(0x10);
    expect(text).toContain('hl-mainnet-btc-usdt');
    expect(text).toContain('hyperliquid_perps');
    expect(text).toContain('perps_book');
    expect(text).toContain('perps_state');
  });

  it('shows the first book at once, then keeps up with newer ones and drops older ones', () => {
    const ws = FakeSocket.all[0];
    ws.open();
    ws.frame(HL_BOOK);
    expect(statuses).toEqual(['connecting', 'live']);
    expect(lives).toHaveLength(1);
    expect(lives[0].book?.bids[0].price).toBe(47554);

    ws.frame(resequenced(33070));
    ws.frame(resequenced(33068));
    ws.frame(HL_STATE);
    vi.advanceTimersByTime(300);
    expect(lives).toHaveLength(2);
    expect((lives[1].book as PerpBookFrame).sequence).toBe(33070n);
    expect(lives[1].state).toMatchObject({ markPrice: 47555, fundingRate: 0.0000125 });
  });

  it('ignores another market’s frames and one that doesn’t decode', () => {
    const ws = FakeSocket.all[0];
    ws.open();
    ws.frame(PM_STATE);
    ws.frame(HL_BOOK.subarray(0, 40));
    vi.advanceTimersByTime(300);
    expect(lives).toHaveLength(0);
    expect(statuses).toEqual(['connecting']);
  });

  it('stops calling a silent feed live, and says so again when books resume', () => {
    const ws = FakeSocket.all[0];
    ws.open();
    ws.frame(HL_BOOK);
    vi.advanceTimersByTime(11_000);
    expect(statuses.at(-1)).toBe('waiting');
    ws.frame(resequenced(33071));
    expect(statuses.at(-1)).toBe('live');
  });

  it('reconnects after a drop, subscribes again, and takes the new socket’s first book whatever its sequence', () => {
    const ws = FakeSocket.all[0];
    ws.open();
    ws.frame(resequenced(33070));
    ws.drop();
    expect(statuses.at(-1)).toBe('offline');
    vi.advanceTimersByTime(1_000);
    const again = FakeSocket.all[1];
    expect(statuses.at(-1)).toBe('connecting');
    again.open();
    expect(again.sent).toHaveLength(1);
    again.frame(resequenced(5));
    vi.advanceTimersByTime(300);
    expect(statuses.at(-1)).toBe('live');
    expect((lives.at(-1)!.book as PerpBookFrame).sequence).toBe(5n);
  });

  it('unsubscribes and closes when the screen goes away, and never reconnects', () => {
    const ws = FakeSocket.all[0];
    ws.open();
    stop();
    expect(ws.sent.at(-1)![0]).toBe(0x11);
    expect(ws.readyState).toBe(3);
    ws.onclose?.();
    vi.advanceTimersByTime(20_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});
