/** Execution venue token accepted by Kairos v3 `/v3/actions`, `/perp-portfolio`, and `/perp-orders`. */
export type PerpVenue = 'hyperliquid_perps' | 'polymarket_perps';

/** Market-data / data-API venue token. */
export type PerpMarketDataVenue = 'hyperliquid' | 'polymarket_perps';

export const PERP_VENUES: readonly PerpVenue[] = ['hyperliquid_perps', 'polymarket_perps'];

export function isPerpVenue(v: string): v is PerpVenue {
  return v === 'hyperliquid_perps' || v === 'polymarket_perps';
}

export function perpMarketDataVenue(v: PerpVenue): PerpMarketDataVenue {
  return v === 'hyperliquid_perps' ? 'hyperliquid' : 'polymarket_perps';
}

export function perpVenueLabel(v: PerpVenue): string {
  return v === 'hyperliquid_perps' ? 'Hyperliquid' : 'Polymarket Perps';
}

export interface PerpVenueInfo {
  venue: string;
  environment: string;
  instruments: boolean;
  book: boolean;
  trades: boolean;
  candles: boolean;
  funding: boolean;
  marketState: boolean;
  notes: string[];
}

export interface PerpInstrument {
  instrumentId: string;
  venue: PerpMarketDataVenue;
  executionVenue: PerpVenue;
  /** Instrument id used on Market Data API (`/v1/perpetuals/{venue}/{instrument}/...`). */
  venueInstrumentId: string;
  /** Instrument id used on Execution API (`perpOrder.instrument`). */
  executionInstrumentId: string;
  displaySymbol: string;
  baseAsset: string;
  quoteAsset: string;
  collateralAsset: string;
  settlementAsset: string;
  nativeQuantityUnit: string;
  status: string;
  isolatedOnly: boolean;
  maxLeverage?: number;
  priceIncrement?: string;
  sizeIncrement?: string;
}

export interface PerpBookLevel {
  price: number;
  quantity: number;
  orderCount?: number;
}

export interface PerpSnapshot {
  venue: PerpMarketDataVenue;
  executionVenue: PerpVenue;
  instrumentId: string;
  venueInstrumentId: string;
  bids: PerpBookLevel[];
  asks: PerpBookLevel[];
  bestBid?: number;
  bestAsk?: number;
  mid?: number;
  markPrice?: number;
  oraclePrice?: number;
  fundingRate?: number;
  nextFundingAtMs?: number;
  openInterest?: number;
  status?: string;
  updatedAtMs?: number;
}

export interface PerpCandle {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PerpTrade {
  id: string;
  t: number;
  price: number;
  quantity: number;
  side: 'buy' | 'sell' | 'unknown';
}

export interface PerpFundingPoint {
  t: number;
  rate: number;
  intervalSeconds?: number;
}

export type PerpSide = 'buy' | 'sell';
export type PerpOrderType = 'limit' | 'market';
export type PerpTimeInForce = 'GTC' | 'IOC' | 'FAK' | 'FOK';
export type PerpMarginMode = 'cross' | 'isolated';
export type PerpTriggerKind = 'take_profit' | 'stop_loss';

// ------------------------------------------------------------------ v3 execution actions

export interface PerpSetupAction {
  type: 'perpSetup';
  venue: 'polymarket_perps';
  custody?: 'managed' | 'self_custody';
  proxy?: string;
}

export interface PerpOrderAction {
  type: 'perpOrder';
  venue: PerpVenue;
  instrument: string;
  side: PerpSide;
  orderType: PerpOrderType;
  price?: string;
  quantity?: string;
  timeInForce?: PerpTimeInForce;
  postOnly?: boolean;
  reduceOnly?: boolean;
  leverage?: number;
  marginMode?: PerpMarginMode;
  clientOrderId?: string;
  trigger?: PerpTriggerKind;
  triggerPrice?: string;
  closePosition?: true;
  termsVersion?: 1 | 2;
}

export interface PerpCancelAction {
  type: 'perpCancel';
  venue: PerpVenue;
  clientOrderId: string;
  termsVersion?: 1;
}

export interface PerpDepositAction {
  type: 'perpDeposit';
  venue: 'polymarket_perps';
  amount: string;
}

export interface PerpWithdrawAction {
  type: 'perpWithdraw';
  venue: 'polymarket_perps';
  amount: string;
}

export type PerpAction =
  | PerpSetupAction
  | PerpOrderAction
  | PerpCancelAction
  | PerpDepositAction
  | PerpWithdrawAction;

// ------------------------------------------------------------------ v3 execution reads & results

export interface PerpAccount {
  venue?: PerpVenue | null;
  account: string;
  equity?: string | null;
  available?: string | null;
  withdrawable?: string | null;
  initial_margin?: string | null;
  maintenance_margin?: string | null;
  risk?: 'healthy' | 'margin_call' | 'liquidating' | 'reduce_only' | null;
  observed_at?: string | null;
}

export interface PerpPosition {
  venue?: PerpVenue | null;
  account: string;
  instrument: string;
  /** Signed decimal string: positive long, negative short. */
  quantity: string;
  entry_price?: string | null;
  realized_pnl: string;
  fees: string;
  funding: string;
  liquidation_price?: string | null;
  leverage?: number | null;
  margin_mode?: PerpMarginMode | null;
  isolated_margin?: string | null;
  opened_at?: string | null;
  updated_at: string;
}

export interface PerpPortfolio {
  venue: PerpVenue;
  wallet: string;
  account: PerpAccount | null;
  positions: PerpPosition[];
  observedAt: string | null;
  readAt: string;
}

export interface PerpOrderRow {
  id: string;
  venue?: PerpVenue | null;
  account: string;
  instrument: string;
  client_order_id: string;
  venue_order_id?: string | null;
  side?: PerpSide | null;
  kind?: PerpOrderType | null;
  tif?: string | null;
  trigger?: string | null;
  trigger_price?: string | null;
  price?: string | null;
  quantity: string;
  close_position?: boolean;
  filled_quantity: string;
  venue_terminal_fill_quantity?: string;
  avg_fill_price?: string | null;
  fee: string;
  status?: string | null;
  reason?: string | null;
  expires_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PerpSetupResult {
  venue: 'polymarket_perps';
  ready: true;
  custody: 'managed' | 'self_custody';
  wallet: string;
  proxy: string;
  proxyExpiresAtMs: number;
}

export interface PerpOrderResult {
  venue: PerpVenue;
  orderId: string;
  clientOrderId: string;
  venueOrderId?: string | null;
  status: string;
  venueStatus?: string;
  filledSize: string;
  filledNotional?: string | null;
  avgPrice?: string | null;
  final: boolean;
  success: boolean;
  message?: string | null;
  order?: PerpOrderRow;
}

export interface PerpCancelResult {
  venue: PerpVenue;
  orderId: string;
  clientOrderId: string;
  status: string;
  cancelled: boolean;
  success: boolean;
  message?: string | null;
  order?: PerpOrderRow;
}

export interface PerpTransfer {
  id: string;
  venue: 'polymarket_perps';
  direction: 'deposit' | 'withdraw';
  status: 'sending' | 'submitted' | 'unknown' | 'confirmed' | 'failed' | 'expired';
  amount?: string | null;
  amountUnits: string;
  wallet: string;
  depositWallet: string;
  termsHash: string;
  sentAt: number;
  relayerTransactionId?: string | null;
  transactionHash?: string | null;
  withdrawalId?: string | null;
  reason?: string | null;
}
