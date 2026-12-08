import { readFields, type Reader } from '../predictions/orderbook';
import { perpMarketDataVenue, type PerpBookLevel, type PerpSnapshot, type PerpVenue } from './types';

/**
 * Perpetual frames on the Kairos market-data stream (`perps_book`, `perps_state`): the two the wallet
 * shows live. A market is subscribed by its canonical instrument id (`hl-mainnet-btc-usdt`) and its
 * execution venue as the provider. Every book frame is a whole book that replaces the last.
 */

export const PERP_TAG = { BOOK: 0x40, STATE: 0x42 } as const;
export const PERP_TOPICS = ['perps_book', 'perps_state'] as const;
/** The second byte of every perpetual frame: the payload layout these decoders read. */
const PERP_WIRE_VERSION = 2;

/** `kairos.v1.Provider` numbers of the venues the wallet trades. */
const VENUE_OF_PROVIDER: Record<number, PerpVenue> = { 12: 'hyperliquid_perps', 10: 'polymarket_perps' };

/** `kairos.v2.QuotePriceType`. */
const PRICE = { MARK: 1, INDEX: 2, ORACLE: 3, MID: 4 } as const;

export interface PerpBookFrame {
  venue: PerpVenue;
  instrumentId: string;
  /** Best first on both sides, as the venue sent them. */
  bids: PerpBookLevel[];
  asks: PerpBookLevel[];
  /** A book is newer when its epoch is, or its sequence within the same epoch. */
  epoch: bigint;
  sequence: bigint;
  atMs?: number;
}

export interface PerpStateFrame {
  venue: PerpVenue;
  instrumentId: string;
  /** Only what this update carries: a venue sends its prices in separate updates. */
  markPrice?: number;
  oraclePrice?: number;
  mid?: number;
  fundingRate?: number;
  nextFundingAtMs?: number;
  atMs?: number;
}

const utf8 = new TextDecoder();

/** `ExactDecimal { coefficient, scale }` as a display number; order entry keeps the venue's own strings. */
function exactDecimal(buf: Uint8Array): number | undefined {
  let coefficient = '';
  let scale = 0;
  readFields(buf, (field, wire, r) => {
    if (field === 1 && wire === 2) coefficient = utf8.decode(r.bytes());
    else if (field === 2 && wire === 0) scale = Number(r.varint());
  });
  if (!/^-?\d+$/.test(coefficient)) return undefined;
  const n = Number(`${coefficient}e-${scale}`);
  return Number.isFinite(n) ? n : undefined;
}

function instrument(buf: Uint8Array): { venue?: PerpVenue; instrumentId: string } {
  let provider = 0;
  let instrumentId = '';
  readFields(buf, (field, wire, r) => {
    if (field === 1 && wire === 0) provider = Number(r.varint());
    else if (field === 2 && wire === 2) instrumentId = utf8.decode(r.bytes());
  });
  return { venue: VENUE_OF_PROVIDER[provider], instrumentId };
}

/** One level, or nothing when it has no usable price and size (the whole book is then refused). */
function level(buf: Uint8Array): PerpBookLevel | undefined {
  let price: number | undefined;
  let quantity: number | undefined;
  let orderCount: number | undefined;
  readFields(buf, (field, wire, r) => {
    if (field === 1 && wire === 2) price = exactDecimal(r.bytes());
    else if (field === 2 && wire === 2) quantity = exactDecimal(r.bytes());
    else if (field === 3 && wire === 0) orderCount = Number(r.varint());
  });
  if (price === undefined || quantity === undefined || price <= 0 || quantity <= 0) return undefined;
  return { price, quantity, orderCount };
}

const nsToMs = (ns: bigint) => (ns > 0n ? Number(ns / 1_000_000n) : undefined);

function payload(frame: Uint8Array, tag: number): Uint8Array | undefined {
  if (frame.length < 3 || frame[0] !== tag || frame[1] !== PERP_WIRE_VERSION) return undefined;
  return frame.subarray(2);
}

/** A `perps_book` frame, or nothing when it isn't one the wallet can show. Throws on a truncated frame. */
export function decodePerpBook(frame: Uint8Array): PerpBookFrame | undefined {
  const body = payload(frame, PERP_TAG.BOOK);
  if (!body) return undefined;
  let ref: ReturnType<typeof instrument> | undefined;
  let eventNs = 0n;
  let receivedNs = 0n;
  let epoch = 0n;
  let sequence = 0n;
  let bad = false;
  const bids: PerpBookLevel[] = [];
  const asks: PerpBookLevel[] = [];
  const side = (into: PerpBookLevel[], r: Reader) => {
    const l = level(r.bytes());
    if (l) into.push(l);
    else bad = true;
  };
  readFields(body, (field, wire, r) => {
    if (field === 1 && wire === 2) ref = instrument(r.bytes());
    else if (field === 2 && wire === 0) eventNs = r.varint();
    else if (field === 3 && wire === 0) receivedNs = r.varint();
    else if (field === 4 && wire === 0) epoch = r.varint();
    else if (field === 5 && wire === 0) sequence = r.varint();
    else if (field === 6 && wire === 2) side(bids, r);
    else if (field === 7 && wire === 2) side(asks, r);
  });
  if (!ref?.venue || !ref.instrumentId || bad) return undefined;
  return { venue: ref.venue, instrumentId: ref.instrumentId, bids, asks, epoch, sequence, atMs: nsToMs(eventNs || receivedNs) };
}

/** A `perps_state` frame: mark, oracle or index, mid and funding, whichever it carries. */
export function decodePerpState(frame: Uint8Array): PerpStateFrame | undefined {
  const body = payload(frame, PERP_TAG.STATE);
  if (!body) return undefined;
  let ref: ReturnType<typeof instrument> | undefined;
  let eventNs = 0n;
  let nextFundingNs = 0n;
  let fundingRate: number | undefined;
  const prices = new Map<number, number>();
  readFields(body, (field, wire, r) => {
    if (field === 1 && wire === 2) ref = instrument(r.bytes());
    else if (field === 2 && wire === 0) eventNs = r.varint();
    else if (field === 4 && wire === 2) {
      let type = 0;
      let value: number | undefined;
      readFields(r.bytes(), (f, w, p) => {
        if (f === 1 && w === 0) type = Number(p.varint());
        else if (f === 2 && w === 2) value = exactDecimal(p.bytes());
      });
      if (value !== undefined && value > 0) prices.set(type, value);
    } else if (field === 10 && wire === 0) nextFundingNs = r.varint();
    else if (field === 17 && wire === 2) fundingRate = exactDecimal(r.bytes());
  });
  if (!ref?.venue || !ref.instrumentId) return undefined;
  return {
    venue: ref.venue,
    instrumentId: ref.instrumentId,
    markPrice: prices.get(PRICE.MARK),
    oraclePrice: prices.get(PRICE.ORACLE) ?? prices.get(PRICE.INDEX),
    mid: prices.get(PRICE.MID),
    fundingRate,
    nextFundingAtMs: nsToMs(nextFundingNs),
    atMs: nsToMs(eventNs),
  };
}

/** Whether `next` replaces the book now shown: a replayed or out-of-order frame doesn't. */
export function isNewerBook(shown: { epoch: bigint; sequence: bigint } | undefined, next: { epoch: bigint; sequence: bigint }) {
  return !shown || next.epoch > shown.epoch || (next.epoch === shown.epoch && next.sequence > shown.sequence);
}

/**
 * What the market screen shows: the streamed book and prices over the snapshot fetched when it opened.
 * The stream wins wherever it has a value; open interest and anything else it doesn't carry stay the
 * snapshot's. Nothing until either has arrived.
 */
export function withLivePerp(
  rest: PerpSnapshot | undefined,
  market: { venue: PerpVenue; venueInstrumentId: string },
  live: { book?: PerpBookFrame; state: Omit<PerpStateFrame, 'venue' | 'instrumentId'> },
): PerpSnapshot | undefined {
  const { book, state } = live;
  if (!rest && !book) return undefined;
  const bids = book?.bids ?? rest!.bids;
  const asks = book?.asks ?? rest!.asks;
  const bestBid = bids[0]?.price;
  const bestAsk = asks[0]?.price;
  const bookMid = bestBid !== undefined && bestAsk !== undefined ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk);
  const mid = state.mid ?? (book ? bookMid : (rest?.mid ?? bookMid));
  return {
    venue: rest?.venue ?? perpMarketDataVenue(market.venue),
    executionVenue: rest?.executionVenue ?? market.venue,
    instrumentId: book?.instrumentId ?? rest!.instrumentId,
    venueInstrumentId: rest?.venueInstrumentId ?? market.venueInstrumentId,
    bids,
    asks,
    bestBid,
    bestAsk,
    mid,
    markPrice: state.markPrice ?? rest?.markPrice ?? mid,
    oraclePrice: state.oraclePrice ?? rest?.oraclePrice,
    fundingRate: state.fundingRate ?? rest?.fundingRate,
    nextFundingAtMs: state.nextFundingAtMs ?? rest?.nextFundingAtMs,
    openInterest: rest?.openInterest,
    status: rest?.status,
    updatedAtMs: book?.atMs ?? state.atMs ?? rest?.updatedAtMs,
  };
}
