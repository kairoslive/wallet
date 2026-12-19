import * as bridge from '../predictions/autoBridge';
import { STAGING_BUILD } from '../../shared/build';
import { KAIROS_ENVIRONMENTS } from '../predictions/environments';
import {
  Http as KairosHttp,
  OnchainIntentsClient,
  TradePlansClient,
  FeesClient,
  FeeSettlementRequiredError,
  type TradePlan,
  type TradePlanInput,
  type WalletContext,
  WaitTimeoutError,
  type Eip1193Provider,
  type OnchainIntentView,
  type RequestOptions,
  type WalletStatus,
} from '@kairos.trade/sdk';
import {
  keccak256,
  parseTransaction,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
  type TransactionRequest,
} from 'viem';
import { PublicKey, type Keypair } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import {
  decryptVault,
  decryptWithKey,
  encryptVault,
  encryptWithKey,
  exportKey,
  importKey,
  type EncryptedVault,
} from '../crypto/vault';
import {
  deriveEvmPrivateKey,
  deriveSolanaSecretKey,
  evmAddressFromPrivateKey,
  generateMnemonic,
  isValidMnemonic,
  mnemonicToSeed,
  normalizeMnemonic,
  parseEvmPrivateKey,
  parseSolanaPrivateKey,
  solanaAddressFromSecret,
} from '../keyring/derive';
import bs58 from 'bs58';
import { bytesToHex } from '@noble/hashes/utils.js';
import { isValidAddress, normalizeAddress, sameAddress } from '../address';
import * as evm from '../evm/client';
import * as sol from '../solana/client';
import { fetchEvmHistory } from '../history/evm';
import { fetchSolanaHistory } from '../history/solana';
import { mergeHistory } from '../history/merge';
import { fetchPrices, lookupPrice, priceKey } from '../prices';
import { formatAmount, formatUnits, parseUnits, shortAddress, toUsd } from '../format';
import { defaultTokens, mergeTokens, nativeToken, tokenKey } from '../tokens';
import { DEFAULT_NETWORKS, validateNetwork } from '../networks';
import { discoverEvmTokens, fetchSolanaTokenMeta } from '../discovery';
import { getLifiQuote, getLifiStatus, listLifiTokens, type LifiConfig } from '../swap/lifi';
import { buildJupiterSwapTx, getJupiterQuote } from '../swap/jupiter';
import type { BridgeStatus, ListedToken, QuoteRequest, SwapQuote } from '../swap/types';
import * as kairos from '../predictions/client';
import * as perps from '../perps/client';
import {
  isPerpRouteActionStep,
  isPerpRouteFundingPreview,
  isPerpRouteFundingStep,
  perpRouteEnabled,
  perpRouteShortfallsOf,
  verifyPerpRoutedStep,
} from '../perps/routing';
import { perpError, perpNotSetUp } from '../perps/setup';
import type {
  PerpCancelResult,
  PerpCandle,
  PerpFundingBudget,
  PerpFundingForecast,
  PerpFundingPoint,
  PerpInstrument,
  PerpInstrumentMatch,
  PerpMarketDataVenue,
  PerpOrderAction,
  PerpOrderResult,
  PerpOrderRow,
  PerpPortfolio,
  PerpRouteActionStep,
  PerpRouteFundingPreview,
  PerpRouteFundingStep,
  PerpRouteQuoteInput,
  PerpRouteQuoteResponse,
  PerpRouteVerifyContext,
  PerpSetupResult,
  PerpSnapshot,
  PerpTrade,
  PerpTransfer,
  PerpVenue,
  PerpVenueInfo,
} from '../perps/types';
import { onchainCondition, verifyOnchainBatch, type OnchainRequest } from '../predictions/onchain';
import {
  PLAN_FUNDING,
  PLAN_SIGNATURES,
  PlanReviewed,
  checkPlanRequests,
  wholeSecond,
  type FundedBuy,
  type PredictionActivity,
} from '../predictions/plans';
import {
  confirmedCandidates,
  positionCandidates,
  filledTokensMissing,
  heldFromFills,
  hlHoldings,
  missingHlHoldings,
  lookupMarkets,
  outcomeBalances,
  recordMarket,
  toOrderView,
  toHistoryView,
  toPositionsView,
  withOnchainSizes,
  type MarketMeta,
  type OrderView,
  type PositionsView,
} from '../predictions/portfolio';
import {
  PUSD_ADDRESS,
  UnsafeSigningRequestError,
  verifyLoginRequest,
  verifyRoutePlan,
  verifyRoutedStep,
  HL_UNIFIED,
  verifySigningRequest,
  verifyVenueLoginRequest,
  verifyWalletCalls,
  type RouteContext,
  type RouteProgress,
} from '../predictions/verify';
import { VENUE_INFO, isVenue, orderTick, parseMarketKey, type Venue } from '../predictions/venues';
import {
  FEE_RAILS,
  FINAL_SETTLEMENT,
  assetKeyOfTarget,
  feeBlockOf,
  feeRailOf,
  isFeeTarget,
  microUsdToRaw,
  isFeeQuoteStale,
  isFeeVenue,
  isUnifiedFeeRail,
  nothingOwed,
  parseSorFeeEstimate,
  sameEstimatedFee,
  checkFeeCeiling,
  stepFee,
  venueOfAsset,
  verifySettlement,
  feeUsd as feeDollars,
  type DirectUnifiedFeeRail,
  type EstimatedFee,
  type FeeAuto,
  type FeeBlock,
  type FeePayment,
  type FeeSettlement,
  type FeeSummary,
  type FeeTarget,
  type FeeVenue,
  type UnifiedFeeRail,
  type VenueFees,
} from '../predictions/fees';
import { AUTO_PAY_MAX_USD, autoPayBlocker, type FeeOpenResult } from '../predictions/feeFlow';
import {
  ARBITRUM_USDC,
  HYPERLIQUID_BRIDGE,
  HYPERLIQUID_MIN_DEPOSIT,
  HYPERLIQUID_WITHDRAW_FEE,
  hyperliquidAccount,
  hyperliquidSpot,
  hyperliquidUsd,
  outcomeToken,
  spotToPerpsAction,
  submitHyperliquidAction,
  withdrawAction,
  type HyperliquidUserAction,
} from '../predictions/hyperliquid';
import {
  encodePause,
  encodeUnpause,
  encodeWithdraw,
  getRecoveryState,
  type RecoveryState,
  type WithdrawalRequest,
} from '../predictions/recovery';
import * as halliday from '../deposits/halliday';
import type {
  Action,
  CancelResult,
  Candle,
  KairosConfig,
  MarketDetail,
  MarketRules,
  OrderInput,
  OrderResult,
  PredictionEvent,
  PricePoint,
  Resolution,
  ResolutionEvent,
  RoutedOrderResult,
  SetupResult,
  Step,
  TimeInForce,
  TradingStatus,
  WalletCredentials,
  WalletRoute,
  WalletRouteQuoteInput,
  ApiRecord,
} from '../predictions/types';
import { contractKeys, linkedListing, linkSide, lookupLinks, type MarketLink } from '../predictions/links';
import { groupSearchHits, type SearchResult } from '../predictions/search';
import {
  comboEnabled,
  comboUnits,
  getComboMarkets,
  comboLegInfo,
  labelComboLeg,
  type ComboLegInfo,
  validateCombo,
  verifyComboResult,
  type ComboInput,
  type ComboPosition,
  type ComboResult,
  type ComboTradeInput,
} from '../predictions/combos';
import { getCatalogEvent, getMatchedMarket, listCatalog, type CatalogQuery } from '../predictions/discover';
import { buyLot, feePerShare, floorTo } from '../predictions/router';
import {
  classifyLegError,
  routedOrderUnavailable,
  toRouteExecution,
  needsPolymarketReconnect,
  isUnconfirmedOrder,
  legFromOrder,
  PredictionOrderError,
  venueErrorCode,
  type OrderConfirmation,
  type OrderQuote,
  type RouteExecution,
  type RouteLegResult,
  type RoutedBuyRequest,
  type RoutedSellRequest,
  type PreparedRoute,
} from '../predictions/execution';
import { HttpError, RequestTimeoutError } from '../http';
import type { KVStore } from '../storage';
import type { Fetch } from '../http';
import type {
  Account,
  ChainType,
  Contact,
  EvmNetwork,
  Network,
  Permission,
  SeedMeta,
  Settings,
  SolanaNetwork,
  Token,
  TokenBalance,
  TxRecord,
  VaultSecrets,
} from '../types';
import { defaultSettings } from './defaults';
import { Mutex } from './mutex';

/** The only typed data a routed order's legs may ask for: venue orders, and Hyperliquid's perps → spot move. */
const ROUTED_ORDER_SIGNATURES = new Set(['Order', 'TypedDataSign', 'PlaceOrder']);
const ROUTED_SIGNATURES = new Set([...ROUTED_ORDER_SIGNATURES, 'HyperliquidTransaction:UsdClassTransfer']);

const K = {
  vault: 'vault',
  wallet: 'wallet',
  settings: 'settings',
  customTokens: 'customTokens',
  txs: 'txs',
  permissions: 'permissions',
  portfolioCache: 'portfolioCache',
  tokenMeta: 'tokenMeta',
  sessionKey: 'sessionKey',
  /** Kairos read-only sign-in tokens, in session storage (cleared when the browser closes or the wallet locks). */
  kairosLogins: 'kairosLogins',
  /** Pending pUSD withdrawals from trading wallets, by account id (they span the hour-long timelock). */
  predictionWithdrawals: 'predictionWithdrawals',
  predictionActivity: 'predictionActivity',
  /** Signed fee transfers by environment and wallet, kept until mined so a retry never pays twice. */
  predictionFeeTxs: 'predictionFeeTxs',
  /** The treasury each environment and venue was last paid to: a change is shown before paying. */
  predictionFeeTreasuries: 'predictionFeeTreasuries',
  contacts: 'contacts',
} as const;

interface StoredFeeTx {
  /** Legacy records stored `venue`; unified SOR payments store `target` (rail or venue). */
  venue?: FeeVenue | null;
  target?: FeeTarget;
  networkId: string;
  raw: Hex;
  hash: Hex;
  at: number;
}

type OrderParams = {
  marketId: string;
  outcome: string;
  side: 'buy' | 'sell';
  price: string;
  size: string;
  timeInForce?: TimeInForce;
  /** A buy's spending limit, venue fee included: an order that could cost more is refused. */
  maxSpend?: number;
};

interface PendingOrder {
  accountId: string;
  executionUrl: string;
  market: MarketDetail;
  order: OrderInput;
  tokenId: string;
  /** The step Kairos is holding the order at. */
  step: Step;
  /** The fee last shown for this order; only this one is signed. */
  shownFee?: EstimatedFee;
  expiresAtMs: number;
  /** A stale quote was already renewed once. */
  staleRetried: boolean;
  unifiedUsed?: boolean;
  running?: boolean;
}

class PredictionNotSetUp extends Error {
  constructor() {
    super('Set up your prediction trading wallet first.');
    this.name = 'PredictionNotSetUp';
  }
}

/** Pauses before an unreviewed fee or unified account change. */
class OrderReviewNeeded extends Error {
  constructor() {
    super('Review the order before signing.');
    this.name = 'OrderReviewNeeded';
  }
}

/** Identifies a review step. The full request is validated separately before signing. */
/** A chain error in plain words: viem's short message, without the RPC URL or the raw transaction. */
function chainError(e: unknown): Error {
  const short = (e as { shortMessage?: unknown })?.shortMessage;
  const text = typeof short === 'string' && short ? short : (e as Error)?.message || 'The network refused the payment.';
  return new Error(text.split('\n')[0].replace(/https?:\/\/\S+/g, 'the RPC'), { cause: e });
}

/**
 * Where a fee transfer stands on this wallet's RPC. Only answers count: an RPC error throws, so a
 * lagging or failing node is never read as "dropped".
 */
async function feeTxSeen(network: EvmNetwork, hash: Hex): Promise<'mined' | 'pending' | 'unknown'> {
  const client = evm.publicClient(network);
  try {
    await client.getTransactionReceipt({ hash });
    return 'mined';
  } catch (e) {
    if (!(e instanceof TransactionReceiptNotFoundError)) throw chainError(e);
  }
  try {
    await client.getTransaction({ hash });
    return 'pending';
  } catch (e) {
    if (!(e instanceof TransactionNotFoundError)) throw chainError(e);
  }
  return 'unknown';
}

/** The transfer saved for a settlement must still be exactly the one it asks for. */
function checkStoredFeeTx(stored: StoredFeeTx, payment: Extract<FeePayment, { kind: 'transaction' }>) {
  const tx = parseTransaction(stored.raw);
  if (
    tx.chainId !== payment.chainId ||
    !sameAddress(tx.to ?? undefined, payment.tx.to) ||
    (tx.data ?? '0x').toLowerCase() !== payment.tx.data.toLowerCase() ||
    (tx.value ?? 0n) !== 0n
  ) {
    throw new UnsafeSigningRequestError('fee payment: the transfer saved for this settlement is not the one it asks for now');
  }
}

function stepPrimaryType(step: Step): string {
  if (step.request?.method !== 'eth_signTypedData_v4') return '';
  try {
    const raw = step.request.params[1];
    const td = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { primaryType?: string };
    return String(td?.primaryType);
  } catch {
    return '';
  }
}

const MAX_TXS = 500;

interface WalletData {
  seeds: SeedMeta[];
  accounts: Account[];
  selectedAccountId?: string;
}

export interface WalletState {
  initialized: boolean;
  unlocked: boolean;
  seeds: SeedMeta[];
  accounts: Account[];
  selectedAccountId?: string;
  settings: Settings;
}

export interface Portfolio {
  accountId: string;
  balances: TokenBalance[];
  totalUsd: number;
  errors: Record<string, string>;
  updatedAt: number;
}

export interface SendParams {
  accountId: string;
  networkId: string;
  token: Token;
  to: string;
  /** Human-readable decimal amount. */
  amount: string;
}

export interface SendPreview {
  fee: string;
  feeSymbol: string;
  feeDecimals: number;
  feeUsd?: number;
  amountBase: string;
  /** Extra cost such as Solana token-account rent. */
  extra?: { amount: string; label: string };
  warnings: string[];
}

export interface WalletServiceOptions {
  store: KVStore;
  /** Volatile storage that survives service-worker restarts but not browser restarts. */
  session?: KVStore;
  fetchFn?: Fetch;
  pbkdf2Iterations?: number;
  /**
   * Pay trading fees right after each trade, without a click (the extension turns this on). `true`
   * uses {@link FEE_AUTO_TIMING}.
   */
  autoSettleFees?: boolean | FeeAutoTiming;
}

/** When the wallet looks for, and follows, the fees of a trade it just placed. */
export interface FeeAutoTiming {
  /** Waits between reads of what's owed after a trade: fills book their fees a few seconds after they land. */
  watchMs: number[];
  /** Wait between reads of a payment on its way. */
  pollMs: number;
  /** How long a payment is followed before it is left to confirm on its own. */
  followMs: number;
}

/** About 45 seconds of looking for a trade's fees; every wait is short enough to keep the worker awake. */
export const FEE_AUTO_TIMING: FeeAutoTiming = {
  watchMs: [1_500, 2_500, 5_000, 10_000, 12_000, 14_000],
  pollMs: 2_500,
  followMs: 10 * 60_000,
};

/** Payments one look for fees makes per venue: the trade's own, and one more for fills booked after it. */
const FEE_AUTO_PAYMENTS = 2;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class WalletService {
  private key?: CryptoKey;
  private secrets?: VaultSecrets;
  private mutex = new Mutex();
  /** Bumped on every lock, so an in-flight session restore can't resurrect secrets after a lock. */
  private lockEpoch = 0;
  private readonly store: KVStore;
  private readonly session?: KVStore;
  /** Kairos sign-ins in flight, so concurrent reads share one. */
  private readonly kairosLoginsInFlight = new Map<string, Promise<WalletCredentials>>();
  /** Fallback when there's no session store (tests, scripts). */
  private readonly kairosLoginsMemory = new Map<string, WalletCredentials>();
  private readonly fetchFn: Fetch;
  private readonly iterations?: number;
  private readonly feeAutoTiming?: FeeAutoTiming;
  private tokenListCache = new Map<string, { at: number; tokens: ListedToken[] }>();
  /** Listeners notified when accounts/lock state change (used for dApp events). */
  private listeners = new Set<(event: 'lock' | 'unlock' | 'accounts' | 'settings') => void>();

  constructor(opts: WalletServiceOptions) {
    this.store = opts.store;
    this.session = opts.session;
    this.fetchFn = opts.fetchFn ?? ((...a) => fetch(...a));
    this.iterations = opts.pbkdf2Iterations;
    this.feeAutoTiming = opts.autoSettleFees === true ? FEE_AUTO_TIMING : opts.autoSettleFees || undefined;
  }

  onChange(fn: (event: 'lock' | 'unlock' | 'accounts' | 'settings') => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(event: 'lock' | 'unlock' | 'accounts' | 'settings') {
    for (const l of this.listeners) l(event);
  }

  // ---------------------------------------------------------------- state

  async isInitialized(): Promise<boolean> {
    return (await this.store.get(K.vault)) !== undefined;
  }

  isUnlocked(): boolean {
    return !!this.secrets;
  }

  async getState(): Promise<WalletState> {
    const data = await this.walletData();
    return {
      initialized: await this.isInitialized(),
      unlocked: this.isUnlocked(),
      seeds: data.seeds,
      accounts: data.accounts,
      selectedAccountId: data.selectedAccountId,
      settings: await this.getSettings(),
    };
  }

  private async walletData(): Promise<WalletData> {
    return (await this.store.get<WalletData>(K.wallet)) ?? { seeds: [], accounts: [] };
  }

  private async saveWalletData(d: WalletData) {
    await this.store.set(K.wallet, d);
    this.emit('accounts');
  }

  async getSettings(): Promise<Settings> {
    const saved = await this.store.get<Settings>(K.settings);
    const defaults = defaultSettings();
    if (!saved) return defaults;
    const apis = { ...defaults.apis, ...saved.apis };
    if (STAGING_BUILD) Object.assign(apis, KAIROS_ENVIRONMENTS.staging, { kairosPartnerId: defaults.apis.kairosPartnerId });
    return { ...defaults, ...saved, apis };
  }

  private requireUnlocked(): VaultSecrets {
    if (!this.secrets) throw new Error('Wallet is locked');
    return this.secrets;
  }

  private async persistSecrets(secrets: VaultSecrets) {
    if (!this.key) throw new Error('Wallet is locked');
    const old = await this.store.get<EncryptedVault>(K.vault);
    if (!old) throw new Error('Wallet not initialized');
    await this.store.set(K.vault, await encryptWithKey(this.key, secrets, old.kdf));
    this.secrets = secrets;
  }

  // ---------------------------------------------------------------- lifecycle

  generateMnemonic(words: 12 | 24 = 12): string {
    return generateMnemonic(words);
  }

  validateMnemonic(m: string): boolean {
    return isValidMnemonic(m);
  }

  /** First-run setup with either a recovery phrase or a single private key. */
  async createWallet(params: {
    password: string;
    mnemonic?: string;
    privateKey?: { chainType: ChainType; key: string };
    backedUp?: boolean;
  }): Promise<WalletState> {
    return this.mutex.run(async () => {
      if (await this.isInitialized()) throw new Error('Wallet already exists');
      if (params.password.length < 8) throw new Error('Password must be at least 8 characters');
      const secrets: VaultSecrets = { seeds: [], keys: [] };
      const data: WalletData = { seeds: [], accounts: [] };
      if (params.privateKey) {
        const acct = this.buildImportedAccount(secrets, params.privateKey.chainType, params.privateKey.key, 'Account 1');
        data.accounts.push(acct);
      } else {
        const mnemonic = params.mnemonic ?? generateMnemonic();
        const { seed, account } = this.buildSeed(secrets, mnemonic, 'Wallet 1', 1, params.backedUp ?? true);
        data.seeds.push(seed);
        data.accounts.push(account);
      }
      data.selectedAccountId = data.accounts[0].id;
      const { vault, key } = await encryptVault(params.password, secrets, this.iterations);
      await this.store.set(K.vault, vault);
      await this.store.set(K.wallet, data);
      await this.setSession(key, secrets);
      this.emit('unlock');
      return this.getState();
    });
  }

  async unlock(password: string): Promise<void> {
    // Serialized with secret writes so a concurrent persistSecrets can't be overwritten by an older copy.
    await this.mutex.run(async () => {
      const vault = await this.store.get<EncryptedVault>(K.vault);
      if (!vault) throw new Error('Wallet not initialized');
      const { value, key } = await decryptVault<VaultSecrets>(password, vault);
      await this.setSession(key, value);
    });
    this.emit('unlock');
  }

  async verifyPassword(password: string): Promise<void> {
    const vault = await this.store.get<EncryptedVault>(K.vault);
    if (!vault) throw new Error('Wallet not initialized');
    await decryptVault(password, vault);
  }

  private async setSession(key: CryptoKey, secrets: VaultSecrets) {
    this.key = key;
    this.secrets = secrets;
    await this.session?.set(K.sessionKey, await exportKey(key));
  }

  /** Re-hydrates unlocked state after a service worker restart. Returns true if unlocked. */
  async restoreSession(): Promise<boolean> {
    if (this.secrets) return true;
    const epoch = this.lockEpoch;
    const raw = await this.session?.get<string>(K.sessionKey);
    const vault = await this.store.get<EncryptedVault>(K.vault);
    if (!raw || !vault) return false;
    try {
      const key = await importKey(raw);
      const secrets = await decryptWithKey<VaultSecrets>(key, vault);
      // A lock happened while we were restoring (e.g. the auto-lock alarm woke the worker): stay locked.
      if (epoch !== this.lockEpoch) return false;
      this.secrets = secrets;
      this.key = key;
      return true;
    } catch {
      await this.session?.remove(K.sessionKey);
      return false;
    }
  }

  async lock(): Promise<void> {
    this.lockEpoch++;
    this.key = undefined;
    this.secrets = undefined;
    await this.session?.remove(K.sessionKey);
    await this.session?.remove(K.kairosLogins);
    this.kairosLoginsMemory.clear();
    this.emit('lock');
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    return this.mutex.run(async () => {
      if (newPassword.length < 8) throw new Error('Password must be at least 8 characters');
      const vault = await this.store.get<EncryptedVault>(K.vault);
      if (!vault) throw new Error('Wallet not initialized');
      const { value } = await decryptVault<VaultSecrets>(oldPassword, vault);
      const { vault: next, key } = await encryptVault(newPassword, value, this.iterations ?? vault.kdf.iterations);
      await this.store.set(K.vault, next);
      // Only refresh the session if already unlocked; changing the password must not unlock the wallet.
      if (this.secrets) await this.setSession(key, value);
    });
  }

  async resetWallet(): Promise<void> {
    await this.mutex.run(async () => {
      await this.lock();
      await this.store.clear();
      await this.session?.clear();
    });
  }

  // ---------------------------------------------------------------- seeds & accounts

  private buildSeed(secrets: VaultSecrets, mnemonicIn: string, name: string, accountNumber: number, backedUp: boolean) {
    const mnemonic = normalizeMnemonic(mnemonicIn);
    if (!isValidMnemonic(mnemonic)) throw new Error('Invalid recovery phrase');
    if (secrets.seeds.some((s) => s.mnemonic === mnemonic)) throw new Error('This recovery phrase is already imported');
    const id = randomId();
    secrets.seeds.push({ id, mnemonic });
    const seed: SeedMeta = { id, name, createdAt: Date.now(), nextIndex: 1, backedUp };
    const account = this.deriveSeedAccount(mnemonic, id, 0, `Account ${accountNumber}`);
    return { seed, account };
  }

  private deriveSeedAccount(mnemonic: string, seedId: string, index: number, name: string): Account {
    const seed = mnemonicToSeed(mnemonic);
    return {
      id: randomId(),
      name,
      kind: 'seed',
      seedId,
      index,
      evmAddress: evmAddressFromPrivateKey(deriveEvmPrivateKey(seed, index)),
      solanaAddress: solanaAddressFromSecret(deriveSolanaSecretKey(seed, index)),
    };
  }

  private buildImportedAccount(secrets: VaultSecrets, chainType: ChainType, keyInput: string, name: string): Account {
    const id = randomId();
    if (chainType === 'evm') {
      const pk = parseEvmPrivateKey(keyInput);
      secrets.keys.push({ accountId: id, chainType, privateKey: pk });
      return { id, name, kind: 'privateKey', evmAddress: evmAddressFromPrivateKey(pk) };
    }
    const secret = parseSolanaPrivateKey(keyInput);
    secrets.keys.push({ accountId: id, chainType, privateKey: bs58.encode(secret) });
    return { id, name, kind: 'privateKey', solanaAddress: solanaAddressFromSecret(secret) };
  }

  /** Adds another recovery phrase (generated if omitted) with its first account. */
  async addSeed(params: { mnemonic?: string; name?: string; backedUp?: boolean } = {}) {
    return this.mutex.run(async () => {
      const secrets = structuredClone(this.requireUnlocked());
      const data = await this.walletData();
      const generated = !params.mnemonic;
      const mnemonic = params.mnemonic ?? generateMnemonic();
      const { seed, account } = this.buildSeed(
        secrets,
        mnemonic,
        params.name?.trim() || `Wallet ${data.seeds.length + 1}`,
        data.accounts.length + 1,
        params.backedUp ?? !generated,
      );
      this.assertNoDuplicate(data, account);
      await this.persistSecrets(secrets);
      data.seeds.push(seed);
      data.accounts.push(account);
      data.selectedAccountId = account.id;
      await this.saveWalletData(data);
      return { seed, account };
    });
  }

  async markSeedBackedUp(seedId: string) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      const seed = data.seeds.find((s) => s.id === seedId);
      if (!seed) throw new Error('Unknown wallet');
      seed.backedUp = true;
      await this.saveWalletData(data);
    });
  }

  /** Derives the next account from a seed. */
  async addAccount(params: { seedId: string; name?: string; index?: number }): Promise<Account> {
    return this.mutex.run(async () => {
      const secrets = this.requireUnlocked();
      const data = await this.walletData();
      const seed = data.seeds.find((s) => s.id === params.seedId);
      const secret = secrets.seeds.find((s) => s.id === params.seedId);
      if (!seed || !secret) throw new Error('Unknown wallet');
      const used = new Set(data.accounts.filter((a) => a.seedId === seed.id).map((a) => a.index));
      const name = params.name?.trim() || `Account ${data.accounts.length + 1}`;
      if (params.index !== undefined) {
        // Explicit index: lets users restore a removed account or match another wallet's numbering.
        if (!Number.isInteger(params.index) || params.index < 0 || params.index >= 2 ** 31)
          throw new Error('Invalid account index');
        if (used.has(params.index)) throw new Error(`Account index ${params.index} is already in this wallet`);
        const account = this.deriveSeedAccount(secret.mnemonic, seed.id, params.index, name);
        this.assertNoDuplicate(data, account);
        seed.nextIndex = Math.max(seed.nextIndex, params.index + 1);
        data.accounts.push(account);
        data.selectedAccountId = account.id;
        await this.saveWalletData(data);
        return account;
      }
      let index = seed.nextIndex;
      let account: Account;
      // Skip indexes already in use, including addresses the user imported as raw private keys.
      for (;;) {
        if (!used.has(index)) {
          account = this.deriveSeedAccount(secret.mnemonic, seed.id, index, name);
          const dup = data.accounts.some(
            (a) => sameAddress(a.evmAddress, account.evmAddress) || a.solanaAddress === account.solanaAddress,
          );
          if (!dup) break;
        }
        index++;
      }
      seed.nextIndex = index + 1;
      data.accounts.push(account);
      data.selectedAccountId = account.id;
      await this.saveWalletData(data);
      return account;
    });
  }

  async importPrivateKey(params: { chainType: ChainType; privateKey: string; name?: string }): Promise<Account> {
    return this.mutex.run(async () => {
      const secrets = structuredClone(this.requireUnlocked());
      const data = await this.walletData();
      const account = this.buildImportedAccount(
        secrets,
        params.chainType,
        params.privateKey,
        params.name?.trim() || `Imported ${data.accounts.filter((a) => a.kind === 'privateKey').length + 1}`,
      );
      this.assertNoDuplicate(data, account);
      await this.persistSecrets(secrets);
      data.accounts.push(account);
      data.selectedAccountId = account.id;
      await this.saveWalletData(data);
      return account;
    });
  }

  private assertNoDuplicate(data: WalletData, account: Account) {
    const dup = data.accounts.find(
      (a) =>
        (account.evmAddress && sameAddress(a.evmAddress, account.evmAddress)) ||
        (account.solanaAddress && a.solanaAddress === account.solanaAddress),
    );
    if (dup) throw new Error(`This account is already in the wallet (${dup.name})`);
  }

  async renameAccount(id: string, name: string) {
    return this.updateAccount(id, (a) => {
      if (!name.trim()) throw new Error('Name is required');
      a.name = name.trim();
    });
  }

  async setAccountHidden(id: string, hidden: boolean) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      const acct = data.accounts.find((a) => a.id === id);
      if (!acct) throw new Error('Unknown account');
      if (hidden && !data.accounts.some((a) => a.id !== id && !a.hidden))
        throw new Error('At least one account must stay visible');
      acct.hidden = hidden;
      // Don't leave a hidden account active.
      if (hidden && data.selectedAccountId === id) data.selectedAccountId = data.accounts.find((a) => !a.hidden)!.id;
      await this.saveWalletData(data);
    });
  }

  private async updateAccount(id: string, fn: (a: Account) => void) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      const acct = data.accounts.find((a) => a.id === id);
      if (!acct) throw new Error('Unknown account');
      fn(acct);
      await this.saveWalletData(data);
    });
  }

  async selectAccount(id: string) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      if (!data.accounts.some((a) => a.id === id)) throw new Error('Unknown account');
      data.selectedAccountId = id;
      await this.saveWalletData(data);
    });
  }

  async removeAccount(id: string) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      const acct = data.accounts.find((a) => a.id === id);
      if (!acct) throw new Error('Unknown account');
      if (data.accounts.length === 1) throw new Error('Cannot remove the only account');
      if (acct.kind === 'privateKey') {
        const secrets = structuredClone(this.requireUnlocked());
        secrets.keys = secrets.keys.filter((k) => k.accountId !== id);
        await this.persistSecrets(secrets);
      }
      data.accounts = data.accounts.filter((a) => a.id !== id);
      if (data.selectedAccountId === id) data.selectedAccountId = data.accounts[0].id;
      await this.saveWalletData(data);
      await this.dropAccountFromPermissions(id);
    });
  }

  async renameSeed(seedId: string, name: string) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      const seed = data.seeds.find((s) => s.id === seedId);
      if (!seed) throw new Error('Unknown wallet');
      if (!name.trim()) throw new Error('Name is required');
      seed.name = name.trim();
      await this.saveWalletData(data);
    });
  }

  /** Removes a recovery phrase and all accounts derived from it. */
  async removeSeed(seedId: string) {
    return this.mutex.run(async () => {
      const data = await this.walletData();
      if (!data.seeds.some((s) => s.id === seedId)) throw new Error('Unknown wallet');
      const remaining = data.accounts.filter((a) => a.seedId !== seedId);
      if (!remaining.length) throw new Error('Cannot remove the only wallet');
      const secrets = structuredClone(this.requireUnlocked());
      secrets.seeds = secrets.seeds.filter((s) => s.id !== seedId);
      await this.persistSecrets(secrets);
      const removed = data.accounts.filter((a) => a.seedId === seedId).map((a) => a.id);
      data.seeds = data.seeds.filter((s) => s.id !== seedId);
      data.accounts = remaining;
      if (!remaining.some((a) => a.id === data.selectedAccountId)) data.selectedAccountId = remaining[0].id;
      await this.saveWalletData(data);
      for (const id of removed) await this.dropAccountFromPermissions(id);
    });
  }

  async revealMnemonic(seedId: string, password: string): Promise<string> {
    await this.verifyPassword(password);
    const s = this.requireUnlocked().seeds.find((x) => x.id === seedId);
    if (!s) throw new Error('Unknown wallet');
    return s.mnemonic;
  }

  async revealPrivateKey(accountId: string, chainType: ChainType, password: string): Promise<string> {
    await this.verifyPassword(password);
    const acct = await this.getAccount(accountId);
    if (chainType === 'evm') return this.evmKey(acct);
    return bs58.encode(this.solanaSecret(acct));
  }

  async getAccount(id: string): Promise<Account> {
    const acct = (await this.walletData()).accounts.find((a) => a.id === id);
    if (!acct) throw new Error('Unknown account');
    return acct;
  }

  // ---------------------------------------------------------------- signing keys (in-memory only)

  private evmKey(acct: Account): Hex {
    const secrets = this.requireUnlocked();
    if (acct.kind === 'privateKey') {
      const k = secrets.keys.find((x) => x.accountId === acct.id && x.chainType === 'evm');
      if (!k) throw new Error('This account has no EVM key');
      return k.privateKey as Hex;
    }
    const s = secrets.seeds.find((x) => x.id === acct.seedId);
    if (!s || acct.index === undefined) throw new Error('Seed not found');
    return deriveEvmPrivateKey(mnemonicToSeed(s.mnemonic), acct.index);
  }

  private solanaSecret(acct: Account): Uint8Array {
    const secrets = this.requireUnlocked();
    if (acct.kind === 'privateKey') {
      const k = secrets.keys.find((x) => x.accountId === acct.id && x.chainType === 'solana');
      if (!k) throw new Error('This account has no Solana key');
      return bs58.decode(k.privateKey);
    }
    const s = secrets.seeds.find((x) => x.id === acct.seedId);
    if (!s || acct.index === undefined) throw new Error('Seed not found');
    return deriveSolanaSecretKey(mnemonicToSeed(s.mnemonic), acct.index);
  }

  private solanaKeypair(acct: Account): Keypair {
    return sol.keypairFromSecret(this.solanaSecret(acct));
  }

  /** Exposed for the dApp bridge: signs with the account's EVM key. */
  async evmSigner(accountId: string) {
    const acct = await this.getAccount(accountId);
    const pk = this.evmKey(acct);
    return {
      address: acct.evmAddress!,
      signMessage: (message: string | { raw: Hex }) => evm.signMessage(pk, message),
      signTypedData: (typed: Parameters<typeof evm.signTypedData>[1]) => evm.signTypedData(pk, typed),
      sendTransaction: (network: EvmNetwork, tx: TransactionRequest, fee?: evm.EvmFeeEstimate) =>
        evm.sendTx(network, pk, tx, fee),
      signTransaction: (network: EvmNetwork, tx: TransactionRequest) => evm.signTransaction(network, pk, tx),
    };
  }

  async solanaSigner(accountId: string) {
    const acct = await this.getAccount(accountId);
    const kp = this.solanaKeypair(acct);
    return {
      address: acct.solanaAddress!,
      keypair: kp,
      signMessage: (msg: Uint8Array) => sol.signMessage(kp.secretKey, msg),
    };
  }

  // ---------------------------------------------------------------- settings & networks

  async updateSettings(patch: Partial<Omit<Settings, 'networks'>>): Promise<Settings> {
    return this.mutex.run(async () => {
      const s = await this.getSettings();
      if (patch.autoLockMinutes !== undefined && (patch.autoLockMinutes < 1 || patch.autoLockMinutes > 1440)) {
        throw new Error('Auto-lock must be between 1 and 1440 minutes');
      }
      if (patch.slippageBps !== undefined && (patch.slippageBps < 1 || patch.slippageBps > 5000)) {
        throw new Error('Slippage must be between 0.01% and 50%');
      }
      const next: Settings = { ...s, ...patch, apis: { ...s.apis, ...(patch.apis ?? {}) } };
      await this.store.set(K.settings, next);
      this.emit('settings');
      return next;
    });
  }

  async getNetwork(id: string): Promise<Network> {
    const n = (await this.getSettings()).networks.find((x) => x.id === id);
    if (!n) throw new Error(`Unknown network: ${id}`);
    return n;
  }

  async upsertNetwork(network: Network, opts: { create?: boolean } = {}): Promise<Settings> {
    return this.mutex.run(async () => {
      const s = await this.getSettings();
      const errors = validateNetwork(network, s.networks);
      const idx = s.networks.findIndex((n) => n.id === network.id);
      if (opts.create && idx >= 0) errors.push(`The id "${network.id}" is already used by another network`);
      if (errors.length) throw new Error(errors.join('; '));
      const isDefault = DEFAULT_NETWORKS.some((n) => n.id === network.id);
      const next = { ...network, custom: !isDefault } as Network;
      if (idx >= 0) s.networks[idx] = next;
      else s.networks.push(next);
      await this.store.set(K.settings, s);
      this.emit('settings');
      return s;
    });
  }

  async removeNetwork(id: string): Promise<Settings> {
    return this.mutex.run(async () => {
      const s = await this.getSettings();
      if (!s.networks.some((n) => n.id === id)) throw new Error('Unknown network');
      if (s.networks.length === 1) throw new Error('Cannot remove the last network');
      s.networks = s.networks.filter((n) => n.id !== id);
      if (s.selectedNetworkId === id) s.selectedNetworkId = 'all';
      await this.store.set(K.settings, s);
      this.emit('settings');
      return s;
    });
  }

  async resetNetwork(id: string): Promise<Settings> {
    const def = DEFAULT_NETWORKS.find((n) => n.id === id);
    if (!def) throw new Error('Not a built-in network');
    return this.upsertNetwork(structuredClone(def));
  }

  /** Checks an RPC endpoint is reachable and (for EVM) reports its chain id. */
  async testRpc(type: ChainType, rpcUrl: string): Promise<{ ok: boolean; chainId?: number; error?: string }> {
    try {
      if (type === 'evm') return { ok: true, chainId: await evm.getChainId(rpcUrl) };
      await sol.connection({ rpcUrl } as SolanaNetwork).getLatestBlockhash();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }

  async activeNetworks(): Promise<Network[]> {
    const s = await this.getSettings();
    return s.networks.filter((n) => n.enabled && (s.showTestnets || !n.testnet));
  }

  // ---------------------------------------------------------------- tokens

  async getCustomTokens(): Promise<Token[]> {
    return (await this.store.get<Token[]>(K.customTokens)) ?? [];
  }

  async getTokens(networkId: string): Promise<Token[]> {
    const n = await this.getNetwork(networkId);
    const custom = (await this.getCustomTokens()).filter((t) => t.networkId === networkId);
    return mergeTokens([nativeToken(n)], defaultTokens(networkId), custom);
  }

  async lookupToken(networkId: string, address: string): Promise<Token> {
    const n = await this.getNetwork(networkId);
    if (!isValidAddress(n.type, address)) throw new Error('Invalid token address');
    if (n.type === 'evm') {
      const meta = await evm.getTokenMetadata(n, normalizeAddress('evm', address));
      return { ...meta, networkId };
    }
    const mint = normalizeAddress('solana', address);
    const { decimals } = await sol.getMintInfo(n, mint);
    const s = await this.getSettings();
    const meta = await fetchSolanaTokenMeta(s.apis.jupiterUrl, [mint], this.fetchFn, s.apis.jupiterApiKey).catch(() => undefined);
    const m = meta?.get(mint);
    return {
      networkId,
      address: mint,
      decimals,
      symbol: m?.symbol ?? mint.slice(0, 4).toUpperCase(),
      name: m?.name ?? 'Unknown token',
      logoURI: m?.logoURI,
    };
  }

  async addCustomToken(token: Token): Promise<void> {
    return this.mutex.run(async () => {
      const n = await this.getNetwork(token.networkId);
      if (!isValidAddress(n.type, token.address)) throw new Error('Invalid token address');
      const list = await this.getCustomTokens();
      const t = { ...token, address: normalizeAddress(n.type, token.address), custom: true };
      if (list.some((x) => tokenKey(x) === tokenKey(t))) throw new Error('Token already added');
      list.push(t);
      await this.store.set(K.customTokens, list);
    });
  }

  async removeCustomToken(networkId: string, address: string): Promise<void> {
    return this.mutex.run(async () => {
      const list = await this.getCustomTokens();
      const key = tokenKey({ networkId, address });
      await this.store.set(
        K.customTokens,
        list.filter((t) => tokenKey(t) !== key),
      );
    });
  }

  /** Searches the swap provider's token list for a network (cached for 1 hour). */
  async searchTokens(networkId: string, query: string): Promise<Token[]> {
    const n = await this.getNetwork(networkId);
    const local = await this.getTokens(networkId);
    const q = query.trim().toLowerCase();
    const matches = (t: Pick<Token, 'symbol' | 'name' | 'address'>) =>
      !q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q) || t.address.toLowerCase() === q;
    let remote: Token[] = [];
    if (n.lifiChainId) {
      try {
        const cached = this.tokenListCache.get(networkId);
        let list = cached && Date.now() - cached.at < 3_600_000 ? cached.tokens : undefined;
        if (!list) {
          list = await listLifiTokens(await this.lifiConfig(), [n.lifiChainId]);
          this.tokenListCache.set(networkId, { at: Date.now(), tokens: list });
        }
        remote = list
          .filter((t) => !/^0x0{40}$/.test(t.address) && t.address !== '11111111111111111111111111111111')
          .map((t) => ({
            networkId,
            address: t.address,
            symbol: t.symbol,
            name: t.name,
            decimals: t.decimals,
            logoURI: t.logoURI,
          }));
      } catch {
        // Token list is a convenience; fall back to local tokens.
      }
    }
    const results = mergeTokens(local, remote).filter(matches);
    if (!results.length && isValidAddress(n.type, query.trim())) {
      try {
        return [await this.lookupToken(networkId, query.trim())];
      } catch {
        return [];
      }
    }
    return results.slice(0, 100);
  }

  // ---------------------------------------------------------------- balances

  addressFor(acct: Account, network: Network): string | undefined {
    return network.type === 'evm' ? acct.evmAddress : acct.solanaAddress;
  }

  async getCachedPortfolio(accountId: string): Promise<Portfolio | undefined> {
    const all = (await this.store.get<Record<string, Portfolio>>(K.portfolioCache)) ?? {};
    return all[accountId];
  }

  async getPortfolio(accountId: string, networkIds?: string[]): Promise<Portfolio> {
    const acct = await this.getAccount(accountId);
    const s = await this.getSettings();
    const networks = (networkIds ? s.networks.filter((n) => networkIds.includes(n.id)) : await this.activeNetworks()).filter(
      (n) => this.addressFor(acct, n),
    );
    const errors: Record<string, string> = {};
    const balances: TokenBalance[] = [];
    await Promise.all(
      networks.map(async (n) => {
        try {
          balances.push(...(await this.networkBalances(n, this.addressFor(acct, n)!)));
        } catch (e) {
          errors[n.id] = (e as Error).message;
        }
      }),
    );
    let prices: Record<string, number> = {};
    try {
      const keys = balances
        .map((b) =>
          priceKey(
            networks.find((n) => n.id === b.networkId)!,
            b,
          ),
        )
        .filter((k): k is string => !!k);
      prices = keys.length ? await fetchPrices(s.apis.pricesUrl, keys, this.fetchFn) : {};
    } catch (e) {
      errors.prices = (e as Error).message;
    }
    let totalUsd = 0;
    for (const b of balances) {
      const n = networks.find((x) => x.id === b.networkId)!;
      b.priceUsd = n.testnet ? undefined : lookupPrice(prices, priceKey(n, b));
      b.valueUsd = toUsd(b.balance, b.decimals, b.priceUsd);
      totalUsd += b.valueUsd ?? 0;
    }
    const order = new Map(s.networks.map((n, i) => [n.id, i]));
    balances.sort(
      (a, b) =>
        (b.valueUsd ?? 0) - (a.valueUsd ?? 0) ||
        (order.get(a.networkId) ?? 0) - (order.get(b.networkId) ?? 0) ||
        (a.address === 'native' ? -1 : b.address === 'native' ? 1 : a.symbol.localeCompare(b.symbol)),
    );
    const portfolio: Portfolio = { accountId, balances, totalUsd, errors, updatedAt: Date.now() };
    if (!networkIds) {
      const all = (await this.store.get<Record<string, Portfolio>>(K.portfolioCache)) ?? {};
      all[accountId] = portfolio;
      await this.store.set(K.portfolioCache, all);
    }
    return portfolio;
  }

  private async networkBalances(n: Network, address: string): Promise<TokenBalance[]> {
    const tokens = await this.getTokens(n.id);
    const out: TokenBalance[] = [];
    if (n.type === 'evm') {
      const [native, erc20, discovered] = await Promise.all([
        evm.getNativeBalance(n, address),
        evm.getTokenBalances(
          n,
          address,
          tokens.filter((t) => t.address !== 'native'),
        ),
        discoverEvmTokens(n, address, this.fetchFn).catch(() => []),
      ]);
      out.push({ ...nativeToken(n), balance: native.toString() });
      for (const t of tokens) {
        if (t.address === 'native') continue;
        const bal = erc20.get(t.address.toLowerCase());
        if (bal === undefined) continue;
        // Default (non-custom) tokens are only listed when held, to keep the list tidy.
        if (bal > 0n || t.custom) out.push({ ...t, balance: bal.toString() });
      }
      for (const d of discovered) {
        if (d.balance > 0n && !out.some((b) => tokenKey(b) === tokenKey(d.token))) {
          out.push({ ...d.token, balance: d.balance.toString() });
        }
      }
      return out;
    }
    const [native, holdings] = await Promise.all([sol.getNativeBalance(n, address), sol.getSplHoldings(n, address)]);
    out.push({ ...nativeToken(n), balance: native.toString() });
    const known = new Map(tokens.map((t) => [t.address, t]));
    const unknown = holdings.filter((h) => !known.has(h.mint) && h.amount > 0n).map((h) => h.mint);
    const meta = await this.solanaMeta(unknown);
    for (const h of holdings) {
      const t = known.get(h.mint);
      if (!t && h.amount === 0n) continue;
      const m = meta.get(h.mint);
      out.push({
        networkId: n.id,
        address: h.mint,
        decimals: h.decimals,
        symbol: t?.symbol ?? m?.symbol ?? `${h.mint.slice(0, 4)}…`,
        name: t?.name ?? m?.name ?? 'Unknown token',
        logoURI: t?.logoURI ?? m?.logoURI,
        custom: t?.custom,
        balance: h.amount.toString(),
      });
    }
    for (const t of tokens) {
      if (t.custom && !out.some((b) => b.address === t.address)) out.push({ ...t, balance: '0' });
    }
    return out;
  }

  /** Cached Solana token metadata lookups. */
  private async solanaMeta(mints: string[]): Promise<Map<string, Omit<Token, 'networkId'>>> {
    const cache = (await this.store.get<Record<string, Omit<Token, 'networkId'>>>(K.tokenMeta)) ?? {};
    const missing = mints.filter((m) => !cache[m]);
    if (missing.length) {
      try {
        const s = await this.getSettings();
        const fetched = await fetchSolanaTokenMeta(s.apis.jupiterUrl, missing, this.fetchFn, s.apis.jupiterApiKey);
        for (const [k, v] of fetched) cache[k] = v;
        await this.store.set(K.tokenMeta, cache);
      } catch {
        // Metadata is cosmetic.
      }
    }
    return new Map(mints.filter((m) => cache[m]).map((m) => [m, cache[m]]));
  }

  async getBalance(accountId: string, networkId: string, token: Pick<Token, 'address'>): Promise<bigint> {
    const acct = await this.getAccount(accountId);
    const n = await this.getNetwork(networkId);
    const address = this.addressFor(acct, n);
    if (!address) throw new Error(`${acct.name} has no ${n.type === 'evm' ? 'EVM' : 'Solana'} address`);
    if (n.type === 'evm') {
      if (token.address === 'native') return evm.getNativeBalance(n, address);
      const m = await evm.getTokenBalances(n, address, [{ address: token.address } as Token]);
      return m.get(token.address.toLowerCase()) ?? 0n;
    }
    if (token.address === 'native') return sol.getNativeBalance(n, address);
    const holdings = await sol.getSplHoldings(n, address);
    return holdings.find((h) => h.mint === token.address)?.amount ?? 0n;
  }

  // ---------------------------------------------------------------- sending

  private async resolveSend(p: SendParams) {
    const acct = await this.getAccount(p.accountId);
    const n = await this.getNetwork(p.networkId);
    const from = this.addressFor(acct, n);
    if (!from) throw new Error(`${acct.name} has no ${n.type === 'evm' ? 'EVM' : 'Solana'} address`);
    if (!isValidAddress(n.type, p.to)) throw new Error('Invalid recipient address');
    const to = normalizeAddress(n.type, p.to);
    const amount = parseUnits(p.amount, p.token.decimals);
    if (amount <= 0n) throw new Error('Amount must be greater than zero');
    return { acct, n, from, to, amount };
  }

  async previewSend(p: SendParams): Promise<SendPreview> {
    const { acct, n, from, to, amount } = await this.resolveSend(p);
    const warnings: string[] = [];
    if (sameAddress(from, to)) warnings.push('You are sending to your own address');
    const [balance, nativeBal] = await Promise.all([
      this.getBalance(acct.id, n.id, p.token),
      p.token.address === 'native' ? Promise.resolve(undefined) : this.getBalance(acct.id, n.id, { address: 'native' }),
    ]);
    if (amount > balance) throw new Error(`Insufficient ${p.token.symbol} balance`);
    let fee: bigint;
    let extra: SendPreview['extra'];
    if (n.type === 'evm') {
      const est = await evm.estimateTx(n, evm.buildTransferTx({ from, to, token: p.token, amount }));
      fee = est.fee;
    } else {
      const toInfo = await sol.connection(n).getAccountInfo(new PublicKey(to));
      if (toInfo && (toInfo.owner.equals(TOKEN_PROGRAM_ID) || toInfo.owner.equals(TOKEN_2022_PROGRAM_ID))) {
        throw new Error("That's a token account, not a wallet address. Ask the recipient for their wallet address.");
      }
      if (p.token.address !== 'native' && !PublicKey.isOnCurve(new PublicKey(to).toBytes())) {
        warnings.push(
          'This address is a program account, not a regular wallet. Make sure the recipient can access tokens sent to it.',
        );
      }
      const priority = await sol.getPriorityFee(n);
      const built = await sol.buildTransferTx(n, { from, to, token: p.token, amount, priorityMicroLamports: priority });
      fee = await sol.estimateFee(n, built.tx);
      if (built.rentLamports > 0n) {
        extra = {
          amount: built.rentLamports.toString(),
          label: 'Recipient token account rent',
        };
      }
      if (p.token.address === 'native' && to !== from) {
        const recipientBal = await sol.getNativeBalance(n, to);
        if (recipientBal === 0n && amount < 890_880n) {
          warnings.push('Recipient has no SOL; sends below the 0.00089 SOL rent minimum will fail');
        }
      }
    }
    const nativeNeeded = fee + BigInt(extra?.amount ?? 0) + (p.token.address === 'native' ? amount : 0n);
    const nativeHave = p.token.address === 'native' ? balance : nativeBal!;
    if (nativeNeeded > nativeHave) {
      throw new Error(`Insufficient ${n.nativeCurrency.symbol} to cover the network fee`);
    }
    let feeUsd: number | undefined;
    if (!n.testnet && n.nativePriceId) {
      const s = await this.getSettings();
      const prices = await fetchPrices(s.apis.pricesUrl, [n.nativePriceId], this.fetchFn).catch(() => ({}));
      feeUsd = toUsd(fee, n.nativeCurrency.decimals, lookupPrice(prices, n.nativePriceId));
    }
    return {
      fee: fee.toString(),
      feeSymbol: n.nativeCurrency.symbol,
      feeDecimals: n.nativeCurrency.decimals,
      feeUsd,
      amountBase: amount.toString(),
      extra,
      warnings,
    };
  }

  /** Largest amount of `token` that can be sent after reserving the network fee. */
  async maxSendable(accountId: string, networkId: string, token: Token, purpose: 'send' | 'swap' = 'send'): Promise<string> {
    const balance = await this.getBalance(accountId, networkId, token);
    if (token.address !== 'native') return formatUnits(balance, token.decimals);
    const acct = await this.getAccount(accountId);
    const n = await this.getNetwork(networkId);
    const from = this.addressFor(acct, n)!;
    let fee: bigint;
    if (n.type === 'evm') {
      const est = await evm.estimateTx(n, { from: from as Hex, to: from as Hex, value: 0n });
      // Leave headroom for base-fee movement; swaps and bridges cost far more gas than a plain transfer.
      fee = purpose === 'swap' ? (est.maxFeePerGas * 500_000n * 12n) / 10n : (est.fee * 12n) / 10n;
    } else {
      // Swaps may open token accounts (rent) and pay priority fees; transfers pay the base fee plus priority.
      const priority = await sol.getPriorityFee(n as SolanaNetwork);
      fee = purpose === 'swap' ? 10_000_000n : 5000n + sol.priorityFeeLamports(priority, sol.NATIVE_TRANSFER_CU);
    }
    const max = balance > fee ? balance - fee : 0n;
    return formatUnits(max, token.decimals);
  }

  async send(p: SendParams): Promise<TxRecord> {
    const { acct, n, from, to, amount } = await this.resolveSend(p);
    let hash: string;
    if (n.type === 'evm') {
      hash = await evm.sendTx(n, this.evmKey(acct), evm.buildTransferTx({ from, to, token: p.token, amount }));
    } else {
      const priority = await sol.getPriorityFee(n);
      const built = await sol.buildTransferTx(n, { from, to, token: p.token, amount, priorityMicroLamports: priority });
      hash = await sol.signAndSend(n, built.tx, this.solanaKeypair(acct));
    }
    const record: TxRecord = {
      hash,
      networkId: n.id,
      chainType: n.type,
      from,
      to,
      title: `Sent ${formatAmount(amount, p.token.decimals)} ${p.token.symbol}`,
      direction: sameAddress(from, to) ? 'self' : 'out',
      kind: 'send',
      amount: formatAmount(amount, p.token.decimals),
      symbol: p.token.symbol,
      timestamp: Date.now(),
      status: 'pending',
      source: 'local',
    };
    await this.recordTx(record);
    return record;
  }

  async waitForTx(networkId: string, hash: string): Promise<TxRecord['status']> {
    const n = await this.getNetwork(networkId);
    const status = n.type === 'evm' ? (await evm.waitForTx(n, hash as Hex)).status : await sol.waitForSignature(n, hash);
    await this.updateTx(networkId, hash, { status });
    return status;
  }

  // ---------------------------------------------------------------- history

  async recordTx(record: TxRecord): Promise<void> {
    return this.mutex.run(async () => {
      const txs = (await this.store.get<TxRecord[]>(K.txs)) ?? [];
      txs.unshift(record);
      await this.store.set(K.txs, txs.slice(0, MAX_TXS));
    });
  }

  private async updateTx(networkId: string, hash: string, patch: Partial<TxRecord>) {
    return this.mutex.run(async () => {
      const txs = (await this.store.get<TxRecord[]>(K.txs)) ?? [];
      const t = txs.find((x) => x.networkId === networkId && x.hash === hash);
      if (t) {
        Object.assign(t, patch);
        if (patch.bridge) t.bridge = { ...t.bridge, ...patch.bridge };
        await this.store.set(K.txs, txs);
      }
    });
  }

  async getLocalTxs(): Promise<TxRecord[]> {
    return (await this.store.get<TxRecord[]>(K.txs)) ?? [];
  }

  /** Checks pending local transactions (and in-flight bridges) and updates their status. */
  async refreshPending(): Promise<void> {
    const txs = await this.getLocalTxs();
    const s = await this.getSettings();
    await Promise.all(
      txs
        .filter((t) => t.status === 'pending' || (t.kind === 'bridge' && t.bridge?.status === 'PENDING'))
        .map(async (t) => {
          const n = s.networks.find((x) => x.id === t.networkId);
          if (!n) return;
          try {
            if (t.status === 'pending') {
              const st = n.type === 'evm' ? await evm.getTxStatus(n, t.hash as Hex) : await sol.getSignatureStatus(n, t.hash);
              if (st !== 'pending') await this.updateTx(t.networkId, t.hash, { status: st });
              else if (Date.now() - t.timestamp > 30 * 60_000) {
                // Solana blockhashes have long expired by now; an EVM tx only failed if the node dropped it.
                const gone = n.type === 'solana' || !(await evm.txKnown(n, t.hash as Hex));
                if (gone) await this.updateTx(t.networkId, t.hash, { status: 'failed' });
              }
            }
            if (t.kind === 'bridge' && t.bridge?.toNetworkId) {
              const to = s.networks.find((x) => x.id === t.bridge!.toNetworkId);
              if (n.lifiChainId && to?.lifiChainId) {
                const st = await getLifiStatus(await this.lifiConfig(), t.hash, n.lifiChainId, to.lifiChainId, t.bridge.tool);
                await this.updateTx(t.networkId, t.hash, {
                  bridge: { status: st.status === 'NOT_FOUND' ? 'PENDING' : st.status, receivingHash: st.receivingTxHash },
                });
              }
            }
          } catch {
            // Try again on the next refresh.
          }
        }),
    );
  }

  async getHistory(
    accountId: string,
    networkId?: string,
    opts: { localOnly?: boolean } = {},
  ): Promise<{ txs: TxRecord[]; errors: Record<string, string> }> {
    const acct = await this.getAccount(accountId);
    const networks = networkId ? [await this.getNetwork(networkId)] : await this.activeNetworks();
    if (opts.localOnly) {
      // Fast path for first paint: only what this wallet recorded itself.
      return { txs: mergeHistory(await this.localTxsFor(acct, networks), []), errors: {} };
    }
    await this.refreshPending();
    const errors: Record<string, string> = {};
    const indexed: TxRecord[] = [];
    const symbolCache = (await this.store.get<Record<string, { symbol: string }>>(K.tokenMeta)) ?? {};
    const custom = await this.getCustomTokens();
    await Promise.all(
      networks.map(async (n) => {
        const address = this.addressFor(acct, n);
        if (!address) return;
        try {
          if (n.type === 'evm') indexed.push(...(await fetchEvmHistory(n, address, this.fetchFn)));
          else {
            const known = mergeTokens(
              defaultTokens(n.id),
              custom.filter((t) => t.networkId === n.id),
            );
            const symbolFor = (mint: string) => known.find((t) => t.address === mint)?.symbol ?? symbolCache[mint]?.symbol;
            indexed.push(...(await fetchSolanaHistory(n, address, symbolFor)));
          }
        } catch (e) {
          errors[n.id] = (e as Error).message;
        }
      }),
    );
    return { txs: mergeHistory(await this.localTxsFor(acct, networks), indexed), errors };
  }

  private async localTxsFor(acct: Account, networks: Network[]): Promise<TxRecord[]> {
    const ids = new Set(networks.map((n) => n.id));
    const mine = (t: TxRecord) => {
      const n = networks.find((x) => x.id === t.networkId);
      const addr = n && this.addressFor(acct, n);
      return !!addr && (sameAddress(t.from, addr) || sameAddress(t.to, addr));
    };
    return (await this.getLocalTxs()).filter((t) => ids.has(t.networkId) && mine(t));
  }

  // ---------------------------------------------------------------- swaps & bridges

  private async lifiConfig(): Promise<LifiConfig> {
    const s = await this.getSettings();
    return { url: s.apis.lifiUrl, apiKey: s.apis.lifiApiKey, integrator: s.apis.lifiIntegrator, fetchFn: this.fetchFn };
  }

  async getQuote(params: {
    accountId: string;
    fromNetworkId: string;
    toNetworkId: string;
    fromToken: Token;
    toToken: Token;
    /** Human-readable amount. */
    amount: string;
    slippageBps?: number;
    toAddress?: string;
  }): Promise<SwapQuote> {
    const acct = await this.getAccount(params.accountId);
    const from = await this.getNetwork(params.fromNetworkId);
    const to = await this.getNetwork(params.toNetworkId);
    const s = await this.getSettings();
    const fromAddress = this.addressFor(acct, from);
    if (!fromAddress) throw new Error(`${acct.name} has no address on ${from.name}`);
    const toAddress = params.toAddress?.trim() || this.addressFor(acct, to);
    if (!toAddress) throw new Error(`Enter a destination address on ${to.name}`);
    if (!isValidAddress(to.type, toAddress)) throw new Error('Invalid destination address');
    const fromAmount = parseUnits(params.amount, params.fromToken.decimals);
    if (fromAmount <= 0n) throw new Error('Amount must be greater than zero');
    if (from.id === to.id && tokenKey(params.fromToken) === tokenKey(params.toToken)) {
      throw new Error('Choose two different tokens');
    }
    const balance = await this.getBalance(acct.id, from.id, params.fromToken);
    if (fromAmount > balance) throw new Error(`Insufficient ${params.fromToken.symbol} balance`);
    const req: QuoteRequest = {
      fromNetworkId: from.id,
      toNetworkId: to.id,
      fromToken: params.fromToken,
      toToken: params.toToken,
      fromAmount: fromAmount.toString(),
      fromAddress,
      toAddress: normalizeAddress(to.type, toAddress),
      slippageBps: params.slippageBps ?? s.slippageBps,
    };
    if (from.type === 'solana' && to.id === from.id && s.apis.solanaSwapProvider === 'jupiter') {
      if (from.cluster !== 'mainnet-beta') throw new Error('Swaps are only available on Solana mainnet');
      // Jupiter always pays out to the signer, so a different recipient can't be honoured.
      if (req.toAddress !== fromAddress) throw new Error('Jupiter swaps can only pay out to your own address');
      return getJupiterQuote({ url: s.apis.jupiterUrl, apiKey: s.apis.jupiterApiKey, fetchFn: this.fetchFn }, req);
    }
    return getLifiQuote(await this.lifiConfig(), from, to, req);
  }

  /** Executes a quote (approving first if needed) and records it in history. */
  async executeQuote(accountId: string, quote: SwapQuote): Promise<TxRecord> {
    const acct = await this.getAccount(accountId);
    const from = await this.getNetwork(quote.request.fromNetworkId);
    const to = await this.getNetwork(quote.request.toNetworkId);
    if (
      this.addressFor(acct, from) !== quote.request.fromAddress &&
      !sameAddress(this.addressFor(acct, from), quote.request.fromAddress)
    ) {
      throw new Error('Quote was created for a different account');
    }
    const isBridge = from.id !== to.id;
    const { fromToken, toToken } = quote.request;
    const title = isBridge
      ? `Bridged ${formatAmount(quote.request.fromAmount, fromToken.decimals)} ${fromToken.symbol} → ${to.name}`
      : `Swapped ${formatAmount(quote.request.fromAmount, fromToken.decimals)} ${fromToken.symbol} → ${formatAmount(quote.toAmount, toToken.decimals)} ${toToken.symbol}`;
    let hash: string;
    if (from.type === 'evm') {
      const pk = this.evmKey(acct);
      if (quote.approval) {
        const allowance = await evm.getAllowance(from, quote.approval.token, quote.request.fromAddress, quote.approval.spender);
        if (allowance < BigInt(quote.approval.amount)) {
          if (allowance > 0n) {
            // Tokens like USDT revert when changing one non-zero allowance to another; reset to zero first.
            const resetHash = await evm.sendTx(
              from,
              pk,
              evm.buildApproveTx(quote.request.fromAddress, quote.approval.token, quote.approval.spender, 0n),
            );
            if ((await this.waitForTx(from.id, resetHash).catch(() => 'failed')) !== 'confirmed') {
              throw new Error('Resetting the token allowance failed');
            }
          }
          const approveHash = await evm.sendTx(
            from,
            pk,
            evm.buildApproveTx(
              quote.request.fromAddress,
              quote.approval.token,
              quote.approval.spender,
              BigInt(quote.approval.amount),
            ),
          );
          await this.recordTx({
            hash: approveHash,
            networkId: from.id,
            chainType: 'evm',
            from: quote.request.fromAddress,
            to: quote.approval.token,
            title: `Approved ${fromToken.symbol}`,
            direction: 'out',
            kind: 'approve',
            timestamp: Date.now(),
            status: 'pending',
            source: 'local',
          });
          const st = await this.waitForTx(from.id, approveHash);
          if (st !== 'confirmed') throw new Error('Token approval failed');
        }
      }
      const tx = quote.evmTx!;
      if (tx.chainId !== undefined && tx.chainId !== (from as EvmNetwork).chainId) {
        throw new Error('The route returned a transaction for a different chain');
      }
      hash = await evm.sendTx(from, pk, {
        from: quote.request.fromAddress as Hex,
        to: tx.to as Hex,
        data: tx.data as Hex,
        value: BigInt(tx.value),
        gas: tx.gas ? BigInt(tx.gas) : undefined,
      });
    } else {
      // Solana transactions embed a blockhash that expires in about a minute. Never swap in a different
      // quote than the one the user reviewed; ask them to refresh instead.
      if (quote.provider === 'lifi' && Date.now() - quote.createdAt > 50_000) {
        throw new Error('This quote has expired. Refresh it and review the new price.');
      }
      let b64 = quote.solanaTx;
      if (quote.provider === 'jupiter') {
        const s = await this.getSettings();
        b64 = await buildJupiterSwapTx({ url: s.apis.jupiterUrl, apiKey: s.apis.jupiterApiKey, fetchFn: this.fetchFn }, quote);
      }
      if (!b64) throw new Error('Quote has no transaction');
      const tx = sol.txFromBase64(b64);
      const payer = sol.describeFeePayer(tx);
      if (payer && payer !== quote.request.fromAddress)
        throw new Error('The route returned a transaction for a different account');
      hash = await sol.signAndSend(from as SolanaNetwork, tx, this.solanaKeypair(acct));
    }
    const record: TxRecord = {
      hash,
      networkId: from.id,
      chainType: from.type,
      from: quote.request.fromAddress,
      to: quote.request.toAddress,
      title,
      direction: 'out',
      kind: isBridge ? 'bridge' : 'swap',
      amount: formatAmount(quote.request.fromAmount, fromToken.decimals),
      symbol: fromToken.symbol,
      timestamp: Date.now(),
      status: 'pending',
      bridge: isBridge ? { toNetworkId: to.id, tool: quote.toolKey, status: 'PENDING' } : undefined,
      source: 'local',
    };
    await this.recordTx(record);
    return record;
  }

  async getBridgeStatus(hash: string, fromNetworkId: string, toNetworkId: string, tool?: string): Promise<BridgeStatus> {
    const from = await this.getNetwork(fromNetworkId);
    const to = await this.getNetwork(toNetworkId);
    if (!from.lifiChainId || !to.lifiChainId) throw new Error('Unsupported network');
    const local = (await this.getLocalTxs()).find((t) => t.networkId === fromNetworkId && t.hash === hash);
    const st = await getLifiStatus(await this.lifiConfig(), hash, from.lifiChainId, to.lifiChainId, tool ?? local?.bridge?.tool);
    if (local && st.status !== 'NOT_FOUND') {
      await this.updateTx(fromNetworkId, hash, { bridge: { status: st.status, receivingHash: st.receivingTxHash } });
    }
    return st;
  }

  // ---------------------------------------------------------------- prediction markets (Kairos)

  private async kairosConfig(): Promise<KairosConfig> {
    const { apis } = await this.getSettings();
    if (!apis.kairosEnabled) throw new Error('Prediction markets are turned off in Settings');
    return {
      executionUrl: apis.kairosExecutionUrl,
      dataUrl: apis.kairosDataUrl,
      marketDataUrl: apis.kairosMarketDataUrl,
      partnerId: apis.kairosPartnerId,
    };
  }

  private async predictionAccount(accountId: string): Promise<Account & { evmAddress: string }> {
    const acct = await this.getAccount(accountId);
    if (!acct.evmAddress) throw new Error('Prediction markets need an account with an EVM address');
    return acct as Account & { evmAddress: string };
  }

  async predictionSubcategories(category: kairos.Category) {
    return kairos.discoverSubcategories(await this.kairosConfig(), category, this.fetchFn);
  }

  async predictionMarkets(query: kairos.DiscoverQuery = {}): Promise<PredictionEvent[]> {
    return kairos.discoverMarkets(await this.kairosConfig(), query, this.fetchFn);
  }

  async predictionCatalog(query: CatalogQuery = {}) {
    return listCatalog((await this.kairosConfig()).marketDataUrl, query, this.fetchFn);
  }

  async predictionCatalogEvent(id: string) {
    return getCatalogEvent((await this.kairosConfig()).marketDataUrl, id, this.fetchFn);
  }

  async predictionMatchedMarket(id: string) {
    return getMatchedMarket((await this.kairosConfig()).marketDataUrl, id, this.fetchFn);
  }

  /**
   * Short-lived memo for public reads the order path repeats (market detail, links): an order then
   * goes out with one round trip less, and screens opened again render at once.
   */
  private readonly predictionMemo = new Map<string, { at: number; value: Promise<unknown> }>();

  private memo<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.predictionMemo.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.predictionMemo.set(key, { at: Date.now(), value });
    // A failure isn't worth remembering.
    value.catch(() => this.predictionMemo.get(key)?.value === value && this.predictionMemo.delete(key));
    if (this.predictionMemo.size > 400) this.predictionMemo.delete(this.predictionMemo.keys().next().value!);
    return value;
  }

  async predictionMarket(marketId: string): Promise<MarketDetail> {
    const cfg = await this.kairosConfig();
    return this.memo(`market|${cfg.marketDataUrl}|${marketId}`, 15_000, () => kairos.getMarket(cfg, marketId, this.fetchFn));
  }

  async predictionPriceHistory(marketId: string, opts: kairos.HistoryQuery = {}): Promise<PricePoint[]> {
    return kairos.getPriceHistory(await this.kairosConfig(), marketId, opts, this.fetchFn);
  }

  /** OHLC candles for the chart's candle view. */
  async predictionCandles(marketId: string, opts: kairos.HistoryQuery = {}): Promise<Candle[]> {
    return kairos.getCandles(await this.kairosConfig(), marketId, opts, this.fetchFn);
  }

  /** Search across every venue the wallet trades, with markets listed on several venues merged into one result. */
  async predictionSearch(query: string, limit = 30): Promise<SearchResult[]> {
    const cfg = await this.kairosConfig();
    if (query.trim().length < 2) return [];
    const hits = await kairos.searchMarkets(cfg, query, { limit }, this.fetchFn);
    const links = await lookupLinks(cfg, hits.flatMap(contractKeys), this.fetchFn, STAGING_BUILD).catch(() => null);
    return groupSearchHits(hits, links);
  }

  /** Use the approved match even when only one linked venue can take a staging order. */
  async predictionLink(marketId: string): Promise<MarketLink | undefined> {
    const cfg = await this.kairosConfig();
    return this.memo(`link|${cfg.dataUrl}|${cfg.marketDataUrl}|${marketId}`, 60_000, async () => {
      const direct = (await lookupLinks(cfg, [marketId], this.fetchFn, STAGING_BUILD))[marketId];
      if (direct || !STAGING_BUILD || parseMarketKey(marketId).venue !== 'polymarket') return direct;
      const market = await this.predictionMarket(marketId);
      const alias = [market.conditionId, market.marketId].find((id) => id && id !== marketId);
      return alias ? (await lookupLinks(cfg, [alias], this.fetchFn, true))[alias] : undefined;
    });
  }

  /** Links for many markets at once (market lists merge rows for the same question). */
  async predictionLinks(marketIds: string[]): Promise<Record<string, MarketLink>> {
    return lookupLinks(await this.kairosConfig(), marketIds, this.fetchFn, STAGING_BUILD);
  }

  /** Where the market's resolution stands, and its timeline. */
  async predictionResolution(marketId: string): Promise<{ resolution: Resolution; events: ResolutionEvent[] }> {
    const cfg = await this.kairosConfig();
    const [resolution, events] = await Promise.all([
      kairos.getResolution(cfg, marketId, this.fetchFn),
      kairos.getResolutionEvents(cfg, marketId, this.fetchFn).catch(() => [] as ResolutionEvent[]),
    ]);
    return { resolution, events };
  }

  /** The market's written rules. */
  async predictionRules(marketId: string): Promise<MarketRules> {
    const cfg = await this.kairosConfig();
    return this.memo(`rules|${cfg.dataUrl}|${marketId}`, 10 * 60_000, () => kairos.getRules(cfg, marketId, this.fetchFn));
  }

  async predictionStatus(accountId: string): Promise<TradingStatus> {
    const acct = await this.predictionAccount(accountId);
    return kairos.getStatus(await this.kairosConfig(), acct.evmAddress, this.fetchFn);
  }

  private readonly comboCatalog = new Map<string, ComboLegInfo>();

  async predictionComboMarkets(cursor?: string) {
    await this.comboConfig();
    return this.memo(`combo-markets|${cursor ?? ''}`, 60_000, async () => {
      const page = await getComboMarkets(cursor, this.fetchFn);
      for (const market of page.markets) {
        for (const outcome of market.outcomes) {
          this.comboCatalog.set(outcome.id, { title: market.title, outcome: outcome.label, image: market.image });
        }
      }
      while (this.comboCatalog.size > 2000) this.comboCatalog.delete(this.comboCatalog.keys().next().value!);
      return page;
    });
  }

  async predictionCombos(accountId: string): Promise<ComboPosition[]> {
    const cfg = await this.comboConfig();
    const positions = await this.kairosRead<ComboPosition[]>(accountId, [], (config, wallet, token) =>
      kairos.getCombos(config, wallet, token, this.fetchFn),
    );
    const missing = [
      ...new Set(positions.flatMap((p) => p.legs.map((l) => l.legPositionId)).filter((id) => !this.comboCatalog.has(id))),
    ].sort();
    const details = missing.length
      ? await this.memo(`combo-leg-info|${cfg.marketDataUrl}|${missing.join(',')}`, 60000, () =>
          comboLegInfo(cfg.marketDataUrl, missing, this.fetchFn),
        ).catch(() => undefined)
      : undefined;
    return positions.map((position) => ({
      ...position,
      legs: position.legs.map((leg) =>
        labelComboLeg(leg, this.comboCatalog.get(leg.legPositionId) ?? details?.get(leg.legPositionId)),
      ),
    }));
  }

  async predictionComboQuote(accountId: string, input: ComboInput): Promise<ComboResult> {
    const position = validateCombo(input);
    const cfg = await this.comboConfig();
    const acct = await this.predictionAccount(accountId);
    let quote: ComboResult;
    try {
      quote = await kairos.runAction<ComboResult>(
        cfg,
        acct.evmAddress,
        { ...input, type: 'comboQuote' },
        {
          fetchFn: this.fetchFn,
          answer: async () => {
            throw new UnsafeSigningRequestError('combo quotes require no signature');
          },
        },
      );
    } catch (e) {
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, 'polymarket', block);
      throw e;
    }
    return verifyComboResult(quote, input, position);
  }

  private readonly comboTrades = new Set<string>();

  /** `reviewedFee`: the `totalFee` of the quote the user confirmed; a combo asking to sign more is stopped. */
  async predictionComboTrade(accountId: string, input: ComboTradeInput, reviewedFee?: string): Promise<ComboResult> {
    const position = validateCombo(input);
    const limit = comboUnits(input.side === 'buy' ? input.maxPrice : input.minProceeds);
    if (limit <= 0n || (input.side === 'buy' && limit > 1_000_000n)) throw new Error('Invalid combo price limit.');
    const cfg = await this.comboConfig();
    const key = `${cfg.executionUrl}|${accountId}|${position}`;
    if (this.comboTrades.has(key)) throw new Error('A trade for this combo is already being confirmed.');
    this.comboTrades.add(key);
    try {
      const result = await this.runPredictionAction<ComboResult>(accountId, { ...input, type: 'combo' }, undefined, undefined, {
        approveFee: (step) => {
          const fee = stepFee(step);
          if (fee && reviewedFee !== undefined && Number(fee.totalFee) > Number(reviewedFee) + 1e-9) {
            throw new PredictionOrderError('The combo’s fee went up since your quote. Nothing was placed.', 'FEE_QUOTE_STALE');
          }
        },
      });
      if (result?.status !== 'CONFIRMED') throw new Error('Kairos returned an unconfirmed combo fill.');
      return verifyComboResult(result, input, position);
    } catch (e) {
      if (e instanceof PredictionOrderError) throw e;
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, 'polymarket', block);
      if (isFeeQuoteStale(e)) {
        throw new PredictionOrderError(
          'The combo’s fee terms changed before it was placed. Nothing was placed.',
          'FEE_QUOTE_STALE',
        );
      }
      if (
        e instanceof UnsafeSigningRequestError ||
        (e instanceof HttpError && e.status < 500 && e.status !== 408 && e.status !== 409)
      )
        throw e;
      const code = e instanceof kairos.ActionFailedError ? e.step.errorCode : undefined;
      if (code === 'SIGNATURE_EXPIRED' || code === 'VENUE_REJECTED') throw e;
      throw new Error(`${(e as Error).message} Check your combo positions before submitting another trade.`, { cause: e });
    } finally {
      this.comboTrades.delete(key);
    }
  }

  private async comboConfig(): Promise<KairosConfig> {
    const cfg = await this.kairosConfig();
    if (!comboEnabled(cfg.executionUrl)) throw new Error('Choose Kairos Production or Staging to use combos.');
    return cfg;
  }

  /** The account's orders with market titles, images and fill progress. */
  async predictionOrders(accountId: string, open = false): Promise<OrderView[]> {
    const records = await this.kairosRead(accountId, [], (cfg, wallet, token) =>
      kairos.getOrders(cfg, wallet, token, { open, limit: 100 }, this.fetchFn),
    );
    const metas = await lookupMarkets(
      await this.kairosConfig(),
      records.map((r) => recordMarket(r) ?? ''),
      this.fetchFn,
    );
    return records.map((r) => toOrderView(r, metas));
  }

  /**
   * The account's positions with market titles, live prices, value and P&L. Sizes come from the
   * chain when it can be read, since Kairos' position index can lag a fill or a sale.
   */
  async predictionPositions(accountId: string): Promise<PositionsView> {
    const cfg = await this.kairosConfig();
    const account = await this.predictionAccount(accountId);
    const [data, orders, stats, spot] = await Promise.all([
      this.kairosRead<Awaited<ReturnType<typeof kairos.getPositions>>>(
        accountId,
        { open: [], resolved: [] },
        (cfg, wallet, token) => kairos.getPositions(cfg, wallet, token, this.fetchFn),
      ),
      // Recent fills reach the chain before the position index; their markets are checked on-chain below.
      this.kairosRead(accountId, [] as ApiRecord[], (cfg, wallet, token) =>
        kairos.getOrders(cfg, wallet, token, { limit: 50 }, this.fetchFn),
      ).catch(() => [] as ApiRecord[]),
      // Past positions and realized P&L are public trader stats on the trading wallet (best effort).
      this.predictionTraderStats(accountId).catch(() => undefined),
      hyperliquidSpot(account.evmAddress, this.fetchFn).catch(() => undefined),
    ]);
    const hl = hlHoldings(spot?.shares);
    const reported = stats?.open_positions ?? [];
    // The execution API sometimes includes enough information to show closed rows
    // even when trader stats are unavailable. Token-only rows have no known P&L.
    const closed = stats?.closed_positions?.length ? stats.closed_positions : (data.closed ?? []);
    const metas = await lookupMarkets(
      cfg,
      [...hl, ...data.open, ...orders, ...reported, ...data.resolved, ...closed].map((r) => recordMarket(r) ?? ''),
      this.fetchFn,
    );
    const indexed = [...data.open, ...data.resolved];
    const candidates = positionCandidates(reported, orders, indexed, metas);
    const balances = await this.onchainBalances(
      accountId,
      [...data.open, ...candidates],
      filledTokensMissing(orders, indexed, metas),
      metas,
      spot?.shares,
    );
    const confirmed = confirmedCandidates(candidates, balances);
    const open = [
      ...withOnchainSizes(data.open, balances),
      ...confirmed,
      ...heldFromFills(orders, [...indexed, ...confirmed], metas, balances),
    ];
    open.push(...missingHlHoldings(hl, [...open, ...data.resolved], metas));
    const view = toPositionsView({ open, resolved: data.resolved }, metas);
    if (!spot) view.hlUnavailable = true;
    if (!Array.isArray(stats?.closed_positions)) view.historyUnavailable = true;
    const shown = new Set(view.positions.map((p) => p.key.split(':')[0]));
    const { history, realized } = toHistoryView({ ...stats, closed_positions: closed }, metas, shown);
    return { ...view, history, totals: { ...view.totals, realized } };
  }

  async predictionOnchain(accountId: string, input: OnchainRequest): Promise<OnchainIntentView> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    const wallet = acct.evmAddress.toLowerCase();
    const market = `polymarket:${onchainCondition(input.market)}`;
    if (
      !['split', 'merge', 'redeem'].includes(input.operation) ||
      (input.operation === 'redeem' ? input.outcome !== 0 && input.outcome !== 1 : input.outcome !== undefined)
    ) {
      throw new Error('Invalid position operation.');
    }
    if (!/^[1-9]\d{0,77}$/.test(input.amountRaw) || BigInt(input.amountRaw) >= 2n ** 256n) {
      throw new Error('Enter a positive position amount with at most six decimals.');
    }
    const provider = this.predictionSdkSigner(acct, new Set(['Batch', 'OnchainIntent']), '0x89');
    const client = this.predictionOnchainClient(accountId, cfg, provider, input);
    // The SDK only accepts whole-second deadlines.
    const executeBefore = wholeSecond(input.executeBefore ? Date.parse(input.executeBefore) : Date.now() + 16 * 60_000);
    if (!(Number.isFinite(executeBefore.getTime()) && executeBefore.getTime() <= Date.now() + 17 * 60_000)) {
      throw new Error('Invalid position operation deadline.');
    }
    const opts = { idempotencyKey: input.idempotencyKey, executeBefore };
    try {
      return input.operation === 'redeem'
        ? await client.redeem(wallet, market, input.amountRaw, { ...opts, outcome: input.outcome })
        : await client[input.operation](wallet, market, input.amountRaw, opts);
    } catch (error) {
      if (error instanceof WaitTimeoutError && error.last) return error.last as OnchainIntentView;
      throw error;
    }
  }

  async predictionOnchainStatus(accountId: string, intentId: string): Promise<OnchainIntentView> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    if (!/^[0-9a-f-]{36}$/i.test(intentId)) throw new Error('Invalid position operation ID.');
    return this.predictionOnchainClient(accountId, cfg).get(intentId, acct.evmAddress);
  }

  private predictionOnchainClient(accountId: string, cfg: KairosConfig, provider?: Eip1193Provider, input?: OnchainRequest) {
    const checkPrepared = input
      ? (view: unknown, path: string) => {
          if (path !== '/v3/onchain-intents') return;
          const intent = (view as OnchainIntentView).intent;
          if (!intent.committed && !['confirmed', 'failed', 'expired', 'reverted'].includes(intent.status)) {
            if (intent.terms.partnerId !== cfg.partnerId)
              throw new UnsafeSigningRequestError('position operation is for a different partner');
            verifyOnchainBatch(intent.terms.batch.calls, input);
          }
        }
      : undefined;
    const ctx = this.predictionSdkContext(accountId, cfg, provider, checkPrepared);
    if (!input) return new OnchainIntentsClient(ctx);
    return new OnchainIntentsClient({
      ...ctx,
      request: async <T>(wallet: string, method: 'GET' | 'POST', path: string, opts?: RequestOptions) => {
        const id = path.match(/^\/v3\/onchain-intents\/([0-9a-f-]{36})\/execute$/i)?.[1];
        if (id && method === 'POST') {
          await this.rememberPredictionActivity(accountId, cfg, {
            id,
            kind: 'position',
            operation: input.operation,
            market: input.market,
            createdAt: Date.now(),
          });
        }
        return ctx.request<T>(wallet, method, path, opts);
      },
    });
  }

  private predictionSdkSigner(
    acct: Account & { evmAddress: string },
    allowedTypes: Set<string>,
    defaultChain: string,
  ): Eip1193Provider {
    let chain = defaultChain;
    return {
      request: async ({ method, params }) => {
        if (method === 'eth_chainId') return chain;
        if (method === 'wallet_switchEthereumChain') {
          const target = (params?.[0] as { chainId?: string } | undefined)?.chainId;
          if (!target || !['0x89', '0x38', '0xa4b1'].includes(target)) throw new UnsafeSigningRequestError('unexpected chain');
          chain = target;
          return null;
        }
        if (method !== 'eth_signTypedData_v4' || !sameAddress(String(params?.[0]), acct.evmAddress)) {
          throw new UnsafeSigningRequestError('unexpected prediction signing request');
        }
        const typed = JSON.parse(String(params?.[1])) as Parameters<typeof evm.signTypedData>[1];
        if (!allowedTypes.has(String(typed.primaryType)) || BigInt(String(typed.domain?.chainId)) !== BigInt(chain)) {
          throw new UnsafeSigningRequestError('unexpected prediction signature type or chain');
        }
        const types = { ...typed.types };
        delete types.EIP712Domain;
        return evm.signTypedData(this.evmKey(acct), { ...typed, types });
      },
    };
  }

  private predictionSdkContext(
    accountId: string,
    cfg: KairosConfig,
    provider: Eip1193Provider = {
      request: async () => {
        throw new Error('This operation is read-only.');
      },
    },
    checkResponse?: (view: unknown, path: string) => void,
  ): WalletContext {
    const http = new KairosHttp({
      baseUrl: cfg.executionUrl,
      headers: { 'x-kairos-partner-id': cfg.partnerId, 'x-kairos-wallet-api': '2' },
      fetch: (url, init) =>
        (this.fetchFn ?? fetch)(url, {
          ...init,
          redirect: 'error',
          signal: init?.signal ?? AbortSignal.timeout(20_000),
        }),
    });
    return {
      provider,
      pollIntervalMs: 2000,
      timeoutMs: 25_000,
      signal: (opts) => opts?.signal,
      status: (address) => http.get<WalletStatus>(`/v3/wallets/${encodeURIComponent(address)}`),
      request: async <T>(_wallet: string, method: 'GET' | 'POST', path: string, opts: RequestOptions = {}) => {
        const result = await this.kairosRead<T | undefined>(accountId, undefined, (_cfg, _wallet, token) =>
          http.request<T>(method, path, { ...opts, headers: { ...opts.headers, authorization: `SIWE ${token}` } }),
        );
        if (result === undefined) throw new PredictionNotSetUp();
        if (method === 'POST') checkResponse?.(result, path);
        return result;
      },
    };
  }

  private readonly preparedPredictionPlans = new Map<
    string,
    {
      accountId: string;
      executionUrl: string;
      partnerId: string;
      plan: TradePlan;
      input: TradePlanInput;
      idempotencyKey: string;
      action: Extract<Action, { type: 'order' }>;
      tokenId: string;
      running?: boolean;
    }
  >();

  async predictionPrepareFundedBuy(accountId: string, buy: FundedBuy): Promise<TradePlan> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    const market = await this.predictionMarket(buy.marketId);
    const token = market.tokens.find((t) => t.tokenId === buy.tokenId);
    const source = buy.funding.source;
    if (!token || (source !== 'polygon' && source !== 'arbitrum')) throw new Error('Select an outcome and a USDC source.');
    if (market.venue === 'polymarket' && source === 'polygon') throw new Error('Fund a Polygon order from USDC on Arbitrum.');
    const ref =
      market.venue === 'polymarket'
        ? `polymarket:${onchainCondition(market.conditionId)}`
        : `${market.venue}:${market.venueMarketId}`;
    const clientOrderId = `0x${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
    const idempotencyKey = crypto.randomUUID();
    const input: TradePlanInput = {
      wallet: acct.evmAddress,
      order: {
        market: ref,
        outcome: token.outcome,
        side: 'buy',
        price: buy.price,
        size: buy.shares,
        timeInForce: 'GTC',
        clientOrderId,
      },
      funding: {
        ...PLAN_FUNDING[source],
        maxAmountRaw: buy.funding.maxAmountRaw,
        slippageBps: (await this.getSettings()).slippageBps,
      },
      tradeSubmitBefore: wholeSecond(Date.now() + 235_000),
    };
    // Prepare through run(), stopping at the first signature: by then the SDK has checked the plan's
    // order, funding, budget and requests and recomputed planHash, so the review shows a verified plan.
    let checked: TradePlan | undefined;
    const reviewOnly: Eip1193Provider = {
      request: async () => {
        throw new Error('A plan is not signed during review.');
      },
    };
    const base = this.predictionSdkContext(accountId, cfg, reviewOnly, checkPlanRequests);
    // Review never commits: only the prepare call may reach Kairos.
    const reviewCtx: WalletContext = {
      ...base,
      request: (wallet, method, path, opts) =>
        method === 'POST' && path !== '/v3/trade-plans'
          ? Promise.reject(new Error('A plan is not committed during review.'))
          : base.request(wallet, method, path, opts),
    };
    const plan = await new TradePlansClient(reviewCtx)
      .run(input, {
        idempotencyKey,
        onSign: (_request, verified) => {
          checked = verified as TradePlan;
          throw new PlanReviewed();
        },
      })
      .then(() => {
        throw new Error('Kairos did not return a reviewable plan for this order.');
      })
      .catch(async (error) => {
        if (error instanceof PlanReviewed && checked) return checked;
        if (error instanceof FeeSettlementRequiredError)
          throw await this.feeBlocked(accountId, market.venue, feeBlockOf(error) ?? {});
        throw error;
      });
    if (
      plan.status !== 'needs_signatures' ||
      plan.venue !== market.venue ||
      !sameAddress(plan.wallet, acct.evmAddress) ||
      plan.partnerId !== cfg.partnerId ||
      !/^0x[0-9a-f]{64}$/i.test(plan.planHash)
    ) {
      throw new Error('Kairos did not return a reviewable plan for this order.');
    }
    for (const [id, pending] of this.preparedPredictionPlans) {
      if (Date.parse(pending.plan.executeBefore) < Date.now() && !pending.running) this.preparedPredictionPlans.delete(id);
    }
    const action: Extract<Action, { type: 'order' }> = {
      type: 'order',
      market: ref,
      outcome: token.outcome,
      side: 'buy',
      price: buy.price,
      size: buy.shares,
      timeInForce: 'GTC',
    };
    this.preparedPredictionPlans.set(plan.id, {
      accountId,
      executionUrl: cfg.executionUrl,
      partnerId: cfg.partnerId,
      plan,
      input,
      idempotencyKey,
      action,
      tokenId: token.tokenId,
    });
    return plan;
  }

  async predictionExecuteFundedBuy(accountId: string, id: string): Promise<TradePlan> {
    const cfg = await this.kairosConfig();
    const reviewed = this.preparedPredictionPlans.get(id);
    if (
      !reviewed ||
      reviewed.accountId !== accountId ||
      reviewed.executionUrl !== cfg.executionUrl ||
      reviewed.partnerId !== cfg.partnerId ||
      reviewed.running ||
      Date.parse(reviewed.plan.executeBefore) <= Date.now()
    ) {
      throw new Error('This plan can no longer be signed. Review a fresh plan or check the existing plan status.');
    }
    const acct = await this.predictionAccount(accountId);
    if (reviewed.running) throw new Error('This plan is already being submitted.');
    reviewed.running = true;
    let signed = false;
    try {
      const holdingWallet =
        reviewed.plan.venue === 'polymarket' ? await this.tradingWalletOf(cfg, acct.evmAddress) : acct.evmAddress;
      const provider = this.predictionSdkSigner(acct, PLAN_SIGNATURES, '0x89');
      const client = new TradePlansClient(
        this.predictionSdkContext(accountId, cfg, provider, (value) => {
          const fresh = value as TradePlan;
          if (
            fresh.id !== id ||
            fresh.planHash !== reviewed.plan.planHash ||
            fresh.partnerId !== cfg.partnerId ||
            !sameAddress(fresh.tradingWallet, holdingWallet)
          ) {
            throw new UnsafeSigningRequestError('the trade plan changed since review');
          }
          checkPlanRequests(fresh);
          for (const request of fresh.requests.filter((r) => r.purpose === 'trade')) {
            verifySigningRequest(request.request, {
              wallet: acct.evmAddress,
              tradingWallet: holdingWallet,
              action: reviewed.action,
              tokenId: reviewed.tokenId,
              noSetup: true,
            });
          }
        }),
      );
      await this.rememberPredictionActivity(accountId, cfg, {
        id,
        kind: 'funded-buy',
        market: reviewed.action.market,
        createdAt: Date.now(),
      });
      signed = true;
      return await client.run(reviewed.input, {
        idempotencyKey: reviewed.idempotencyKey,
        maxDebitRaw: reviewed.plan.tradeBudget.maxDebitRaw,
      });
    } catch (error) {
      if (error instanceof WaitTimeoutError && error.last) return error.last as TradePlan;
      throw error;
    } finally {
      this.preparedPredictionPlans.delete(id);
      // The plan's order may have filled by now: its fees are paid right away.
      if (signed) this.payFeesAfterTrade(accountId);
    }
  }

  async predictionFundedBuyStatus(accountId: string, id: string): Promise<TradePlan> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid plan ID.');
    return new TradePlansClient(this.predictionSdkContext(accountId, cfg)).get(id, acct.evmAddress);
  }

  private predictionActivityKey(accountId: string, cfg: KairosConfig) {
    return `${accountId}|${cfg.executionUrl}|${cfg.partnerId}`;
  }

  private async rememberPredictionActivity(accountId: string, cfg: KairosConfig, item: PredictionActivity) {
    const key = this.predictionActivityKey(accountId, cfg);
    await this.mutex.run(async () => {
      const all = (await this.store.get<Record<string, PredictionActivity[]>>(K.predictionActivity)) ?? {};
      const existing = all[key] ?? [];
      if (existing.some((activity) => activity.id === item.id)) return;
      await this.store.set(K.predictionActivity, { ...all, [key]: [item, ...existing].slice(0, 25) });
    });
  }

  async predictionActivity(accountId: string): Promise<PredictionActivity[]> {
    await this.predictionAccount(accountId);
    const key = this.predictionActivityKey(accountId, await this.kairosConfig());
    return (await this.store.get<Record<string, PredictionActivity[]>>(K.predictionActivity))?.[key] ?? [];
  }

  // ---------------------------------------------------------------- trading fees (/v3/fees)

  /** What the wallet owes per venue and on the unified Enterprise SOR ledger, plus any open settlement. */
  async predictionFees(accountId: string): Promise<FeeSummary> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    let raw: {
      venues?: VenueFees[];
      unifiedOwedMicroUsd?: string | null;
      availableRails?: unknown[];
      unifiedSettlement?: FeeSettlement | null;
    };
    try {
      raw = (await new FeesClient(this.predictionSdkContext(accountId, cfg)).summary(acct.evmAddress)) as unknown as typeof raw;
    } catch (e) {
      // A wallet that never set up has never traded, so it owes nothing.
      if (e instanceof PredictionNotSetUp) return { venues: [] };
      throw e;
    }
    const venues = (raw?.venues ?? []).filter((v) => isFeeVenue(v.venue));
    for (const v of venues) {
      // Amounts are shown with these decimals, so they must be the collateral's, not the server's word.
      if (v.decimals !== FEE_RAILS[v.venue].decimals) throw new Error('Kairos reported trading fees in an unexpected unit.');
      if (!/^-?\d{1,78}$/.test(String(v.owedRaw)) || !/^\d{1,78}$/.test(String(v.thresholdRaw))) {
        throw new Error('Kairos reported trading fees the wallet cannot read.');
      }
    }
    let unifiedOwedMicroUsd: string | null | undefined = raw?.unifiedOwedMicroUsd;
    if (unifiedOwedMicroUsd !== undefined && unifiedOwedMicroUsd !== null) {
      if (!/^-?\d{1,78}$/.test(String(unifiedOwedMicroUsd))) {
        throw new Error('Kairos reported unified SOR fees the wallet cannot read.');
      }
      unifiedOwedMicroUsd = String(unifiedOwedMicroUsd);
    }
    const availableRails = Array.isArray(raw?.availableRails)
      ? (raw.availableRails.filter((r) => isUnifiedFeeRail(r)) as UnifiedFeeRail[])
      : undefined;
    const unifiedSettlement = raw?.unifiedSettlement ?? undefined;
    const hasUnified = unifiedOwedMicroUsd !== undefined || availableRails !== undefined || unifiedSettlement !== undefined;
    // An older node leaves the field out, and Kairos reads an absent setting as blocking.
    return {
      venues: venues.map((v) => ({
        ...v,
        settlementBlocking: v.settlementBlocking !== false,
        auto: this.feeAuto.get(this.feeAutoKey(cfg, accountId, v.venue)),
      })),
      ...(hasUnified
        ? {
            unifiedOwedMicroUsd: unifiedOwedMicroUsd ?? null,
            availableRails: availableRails ?? [],
            unifiedSettlement: unifiedSettlement ?? null,
            unifiedAuto: this.feeAuto.get(this.feeAutoKey(cfg, accountId, 'unified')),
          }
        : {}),
    };
  }

  // ---- paying fees right after a trade

  /** Accounts whose fees are being looked for now; `again` asks for another look once this one ends. */
  private readonly feeWatches = new Map<string, { again: boolean; wake?: () => void }>();
  /** Where each venue’s automatic payment stands, until Kairos has it or the next look. */
  private readonly feeAuto = new Map<string, FeeAuto>();

  private feeAutoKey(cfg: KairosConfig, accountId: string, scope: FeeVenue | 'unified') {
    return `${cfg.executionUrl}|${accountId}|${scope}`;
  }

  /**
   * An order was just signed: pays the fees its fills book, as a separate payment nobody has to click.
   * It runs beside the trade and never fails it. Within the limits of {@link autoPayBlocker}; whatever
   * it can't pay stays owed, with the reason on the Fees screen.
   */
  private payFeesAfterTrade(accountId: string, recovery = false): void {
    if (!this.feeAutoTiming) return;
    const watching = this.feeWatches.get(accountId);
    if (watching) {
      if (!recovery) {
        watching.again = true;
        watching.wake?.();
      }
      return;
    }
    const watch = { again: false };
    this.feeWatches.set(accountId, watch);
    void (async () => {
      try {
        do {
          watch.again = false;
          await this.watchFees(accountId, recovery ? { ...this.feeAutoTiming!, watchMs: [] } : this.feeAutoTiming!);
          recovery = false;
        } while (watch.again && this.isUnlocked());
      } catch {
        // Best effort: what's owed stays on the Fees screen.
      } finally {
        this.feeWatches.delete(accountId);
      }
    })();
  }

  /** Reconcile a missed payment when returning to Predictions with an existing session. */
  async predictionResumeFees(accountId: string): Promise<void> {
    if (!STAGING_BUILD || !this.feeAutoTiming || !this.isUnlocked() || this.feeWatches.has(accountId)) return;
    const cfg = await this.kairosConfig();
    if (cfg.executionUrl !== KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl || cfg.partnerId !== 'wallet-pilot') return;
    const account = await this.predictionAccount(accountId);
    const session = await this.kairosCredentials(cfg, account.evmAddress);
    if (session && Date.parse(session.expiresAt) > Date.now() + 60000) this.payFeesAfterTrade(accountId, true);
  }

  /** Resolves once no trade's fees are being looked for or paid (tests wait on this). */
  async feesSettled(): Promise<void> {
    while (this.feeWatches.size) await sleep(5);
  }

  /** The pilot pays only from prediction collateral, never unrelated wallet assets or a bridge. */
  private async settleSor(cfg: KairosConfig, accountId: string, summary: FeeSummary, timing: FeeAutoTiming) {
    const key = this.feeAutoKey(cfg, accountId, 'unified');
    const owed = BigInt(summary.unifiedOwedMicroUsd ?? '0');
    const open =
      summary.unifiedSettlement && !FINAL_SETTLEMENT.has(summary.unifiedSettlement.status)
        ? summary.unifiedSettlement
        : undefined;
    if (open?.status === 'submitted') return 'followed';
    if (owed <= 0n) {
      this.feeAuto.delete(key);
      return 'nothing';
    }
    if (owed > BigInt(AUTO_PAY_MAX_USD) * 1000000n) {
      this.feeAuto.set(key, { phase: 'waiting', message: 'SOR balance exceeds the automatic payment limit.' });
      return 'stopped';
    }
    const status = await this.predictionStatus(accountId);
    for (const [target, venue] of [
      ['polygon:pusd', 'polymarket'],
      ['bsc:usdt', 'predictfun'],
    ] as const) {
      if (!summary.availableRails?.includes(target) || (open && open.rail !== target)) continue;
      const row = status.venues?.[venue] ?? (venue === 'polymarket' ? status : undefined);
      if (!row?.balance || !row.ready || row.next === 'blocked' || ('error' in row && row.error)) continue;
      const decimals = feeRailOf(target).decimals;
      const expected = microUsdToRaw(owed, decimals);
      if (parseUnits(row.balance, decimals) < expected) continue;
      if (!this.isUnlocked()) return 'stopped';
      return this.payFeesNow(cfg, accountId, target, timing, expected);
    }
    this.feeAuto.set(key, { phase: 'waiting', message: 'Waiting for an eligible pUSD or USDT balance to cover SOR fees.' });
    return 'nothing';
  }

  /** Check immediately, then keep looking for fills booked asynchronously. */
  private async watchFees(accountId: string, timing: FeeAutoTiming) {
    const cfg = await this.kairosConfig();
    const payments = new Map<string, number>();
    const stopped = new Set<string>();
    const pilot =
      STAGING_BUILD && cfg.executionUrl === KAIROS_ENVIRONMENTS.staging.kairosExecutionUrl && cfg.partnerId === 'wallet-pilot';
    const waits = pilot && timing === FEE_AUTO_TIMING ? [...timing.watchMs, ...Array<number>(13).fill(15000)] : timing.watchMs;
    for (const wait of pilot ? [0, ...waits] : waits) {
      const watch = this.feeWatches.get(accountId);
      if (pilot && watch && wait) {
        // A new fill must not wait behind an older trade's backoff.
        if (watch.again) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, wait);
          watch.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        delete watch.wake;
        if (watch.again) return;
      } else if (wait) await sleep(wait);
      if (!this.isUnlocked() || (await this.kairosConfig()).executionUrl !== cfg.executionUrl) return;
      const summary = await this.predictionFees(accountId).catch(() => undefined);
      if (pilot && summary && !stopped.has('unified') && (payments.get('unified') ?? 0) < FEE_AUTO_PAYMENTS) {
        const outcome = await this.settleSor(cfg, accountId, summary, timing).catch(() => {
          this.feeAuto.set(this.feeAutoKey(cfg, accountId, 'unified'), {
            phase: 'waiting',
            message: 'Could not check the balance for automatic settlement.',
          });
          return 'nothing';
        });
        if (outcome === 'paid') payments.set('unified', (payments.get('unified') ?? 0) + 1);
        else if (outcome === 'stopped') stopped.add('unified');
      }
      for (const row of summary?.venues ?? []) {
        const open = !!row.settlement && !FINAL_SETTLEMENT.has(row.settlement.status);
        if (stopped.has(row.venue) || (BigInt(row.owedRaw) <= 0n && !open)) continue;
        // A payment already on its way is only followed: it isn't one of this look's.
        const made = payments.get(row.venue) ?? 0;
        if (made >= FEE_AUTO_PAYMENTS && row.settlement?.status !== 'submitted') continue;
        const outcome = await this.payFeesNow(cfg, accountId, row.venue, timing);
        if (outcome === 'paid') payments.set(row.venue, made + 1);
        else if (outcome === 'stopped') stopped.add(row.venue);
      }
    }
  }

  /**
   * One venue’s payment, start to finish, with nobody watching: open, check, pay, then
   * read it until it is final. `stopped`: it needs the user, or ended without confirming.
   */
  private async payFeesNow(
    cfg: KairosConfig,
    accountId: string,
    target: FeeTarget,
    timing: FeeAutoTiming,
    expected?: bigint,
  ): Promise<'paid' | 'followed' | 'nothing' | 'stopped'> {
    const key = this.feeAutoKey(cfg, accountId, isFeeVenue(target) ? target : 'unified');
    const stop = (message: string) => {
      // A wallet locked meanwhile owes the user no explanation: it simply didn't pay.
      if (this.isUnlocked()) this.feeAuto.set(key, { phase: 'waiting', message });
      else this.feeAuto.delete(key);
      return 'stopped' as const;
    };
    try {
      this.feeAuto.set(key, { phase: 'paying' });
      const opened = await this.predictionFeeOpen(accountId, target);
      if (opened.kind === 'nothing') {
        this.feeAuto.delete(key);
        return 'nothing';
      }
      let settlement: FeeSettlement;
      if (opened.kind === 'review') {
        const blocker = autoPayBlocker(opened.review, target);
        if (blocker) return stop(blocker);
        const { settlement: reviewed, gasMaxWei } = opened.review;
        if (!isFeeVenue(target)) {
          if (BigInt(reviewed.amountRaw) !== expected) return stop('The SOR fee changed during settlement.');
          if (opened.review.kind === 'transaction' && !opened.review.resuming) {
            const gasCap = parseUnits(target === 'bsc:usdt' ? '0.0005' : '0.05', 18);
            if (!gasMaxWei || BigInt(gasMaxWei) > gasCap || !opened.review.gasBalanceWei)
              return stop('Network gas is unavailable or above the automatic fee payment limit.');
          }
        }
        settlement = await this.predictionFeePay(accountId, {
          id: reviewed.id,
          ...(isFeeVenue(target) ? { venue: target } : { rail: target }),
          amountRaw: reviewed.amountRaw,
          treasury: reviewed.treasury,
          gasMaxWei,
        });
      } else {
        settlement = opened.settlement;
      }
      // Kairos has it now: the summary's open settlement says where it stands.
      this.feeAuto.delete(key);
      const until = Date.now() + timing.followMs;
      let failures = 0;
      while (settlement.status === 'submitted' && Date.now() < until && failures < 5 && this.isUnlocked()) {
        await sleep(timing.pollMs);
        try {
          settlement = await this.predictionFeeSettlement(accountId, settlement.id);
          failures = 0;
        } catch {
          failures += 1;
        }
      }
      if (settlement.status === 'confirmed') return opened.kind === 'review' ? 'paid' : 'followed';
      // Still on its way after all that: it confirms on its own, and reads later credit it.
      if (settlement.status === 'submitted') return 'stopped';
      return stop(settlement.failure || `The fee payment ${settlement.status === 'expired' ? 'expired' : 'did not go through'}.`);
    } catch (e) {
      return stop((e as Error).message);
    }
  }

  private readonly feePayments = new Mutex();

  /** The fee chain's network, refused unless it really is that chain: the payment is signed for it. */
  private async feeNetwork(target: FeeTarget): Promise<EvmNetwork> {
    const rail = feeRailOf(target);
    const network = (await this.getNetwork(rail.networkId)) as EvmNetwork;
    if (network.type !== 'evm' || network.chainId !== rail.chainId) {
      throw new UnsafeSigningRequestError(`fee payment: your ${rail.network} network is set to another chain`);
    }
    return network;
  }

  private feeTxScope(cfg: KairosConfig, wallet: string) {
    return `${cfg.executionUrl}|${wallet.toLowerCase()}`;
  }

  /** Transfers signed for transaction-kind settlements, by settlement id, until they are mined. */
  private async feeTxs(cfg: KairosConfig, wallet: string): Promise<Record<string, StoredFeeTx>> {
    const all = (await this.store.get<Record<string, Record<string, StoredFeeTx>>>(K.predictionFeeTxs)) ?? {};
    return all[this.feeTxScope(cfg, wallet)] ?? {};
  }

  private async setFeeTx(cfg: KairosConfig, wallet: string, id: string, tx: StoredFeeTx | undefined) {
    await this.mutex.run(async () => {
      const all = (await this.store.get<Record<string, Record<string, StoredFeeTx>>>(K.predictionFeeTxs)) ?? {};
      const scope = { ...(all[this.feeTxScope(cfg, wallet)] ?? {}) };
      if (tx) scope[id] = tx;
      else delete scope[id];
      // A reported transfer is credited up to 7 days after its settlement expires; keep it no longer.
      for (const [k, v] of Object.entries(scope)) if (v.at < Date.now() - 8 * 86_400_000) delete scope[k];
      await this.store.set(K.predictionFeeTxs, { ...all, [this.feeTxScope(cfg, wallet)]: scope });
    });
  }

  private feeTreasuryKey(cfg: KairosConfig, target: FeeTarget) {
    return `${cfg.executionUrl}|${target}`;
  }

  /** The settlement pays another treasury than this environment's last payment did. */
  private async feeTreasuryChanged(cfg: KairosConfig, target: FeeTarget, treasury: string): Promise<boolean> {
    const pinned = (await this.store.get<Record<string, string>>(K.predictionFeeTreasuries))?.[this.feeTreasuryKey(cfg, target)];
    return !!pinned && !sameAddress(pinned, treasury);
  }

  private async pinFeeTreasury(cfg: KairosConfig, target: FeeTarget, treasury: string) {
    await this.mutex.run(async () => {
      const all = (await this.store.get<Record<string, string>>(K.predictionFeeTreasuries)) ?? {};
      await this.store.set(K.predictionFeeTreasuries, { ...all, [this.feeTreasuryKey(cfg, target)]: treasury.toLowerCase() });
    });
  }

  /**
   * One fee transfer in flight per target rail: a new settlement can open while an earlier transfer is
   * still in a mempool (Kairos expires a hash it can't see after an hour), and both could then land.
   */
  private async refuseWhileFeeTxPending(cfg: KairosConfig, wallet: string, target: FeeTarget, settlementId: string) {
    const targetAsset = assetKeyOfTarget(target);
    for (const [id, tx] of Object.entries(await this.feeTxs(cfg, wallet))) {
      const txTarget = tx.target ?? tx.venue;
      if (id === settlementId || !txTarget || !isFeeTarget(txTarget) || assetKeyOfTarget(txTarget) !== targetAsset) continue;
      const seen = await feeTxSeen(await this.feeNetwork(target), tx.hash);
      if (seen === 'mined') {
        await this.setFeeTx(cfg, wallet, id, undefined);
        continue;
      }
      if (seen === 'pending') {
        throw new Error(
          `Your last fee payment (${shortAddress(tx.hash, 6)}) is still pending on ${feeRailOf(target).network}. Wait for it to confirm before paying again.`,
        );
      }
      // Unknown here, and Kairos ended its settlement after not seeing it for an hour: the new transfer
      // takes the next free nonce. Should the old one still land, Kairos credits it within 7 days.
    }
  }

  private async checkFeePayment(cfg: KairosConfig, wallet: string, target: FeeTarget, settlement: FeeSettlement) {
    const tradingWallet =
      target === 'polymarket' || target === 'polygon:pusd' ? await this.tradingWalletOf(cfg, wallet) : undefined;
    return isFeeVenue(target)
      ? verifySettlement(settlement, { wallet, venue: target, tradingWallet })
      : verifySettlement(settlement, { wallet, rail: target, tradingWallet });
  }

  private async feeCollateral(target: FeeTarget, holder: string): Promise<bigint | undefined> {
    const rail = feeRailOf(target);
    try {
      const network = await this.feeNetwork(target);
      const token = {
        networkId: network.id,
        address: rail.token,
        symbol: rail.currency,
        name: rail.currency,
        decimals: rail.decimals,
      };
      return (await evm.getTokenBalances(network, holder, [token])).get(rail.token.toLowerCase());
    } catch {
      return undefined;
    }
  }

  /**
   * Opens (or reopens) the settlement of a legacy venue's fees or unified Enterprise SOR debt on a
   * direct EVM rail, and checks what it asks for. Nothing is signed: the user reviews the amount,
   * payee and network fee, then {@link predictionFeePay} pays it.
   */
  async predictionFeeOpen(accountId: string, target: FeeTarget): Promise<FeeOpenResult> {
    if (!isFeeTarget(target)) throw new Error('Unsupported fee settlement venue or rail.');
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    const ctx = this.predictionSdkContext(accountId, cfg);
    const fees = new FeesClient(ctx);
    let settlement: FeeSettlement;
    try {
      settlement = isFeeVenue(target)
        ? ((await fees.createSettlement(acct.evmAddress, target)) as unknown as FeeSettlement)
        : await ctx.request<FeeSettlement>(acct.evmAddress.toLowerCase(), 'POST', '/v3/fees/settlements', {
            body: { wallet: acct.evmAddress.toLowerCase(), rail: target },
          });
    } catch (e) {
      if (nothingOwed(e)) return { kind: 'nothing' };
      throw e;
    }
    const matchesTarget = isFeeVenue(target)
      ? settlement?.venue === target
      : settlement?.venue === null && settlement?.rail === target;
    if (!matchesTarget || typeof settlement.id !== 'string') {
      throw new UnsafeSigningRequestError(
        `fee payment: Kairos returned a settlement for another ${isFeeVenue(target) ? 'venue' : 'rail'}`,
      );
    }
    if (settlement.status !== 'awaiting_signature') return { kind: 'settlement', settlement };
    const payment = await this.checkFeePayment(cfg, acct.evmAddress, target, settlement);
    const treasuryChanged = await this.feeTreasuryChanged(cfg, target, payment.treasury);
    if (payment.kind === 'signature') {
      const balanceRaw = await this.feeCollateral(target, payment.holdingWallet);
      return {
        kind: 'review',
        review: { settlement, kind: 'signature', resuming: false, treasuryChanged, balanceRaw: balanceRaw?.toString() },
      };
    }
    const network = await this.feeNetwork(target);
    const stored = (await this.feeTxs(cfg, acct.evmAddress))[settlement.id];
    // Already signed (perhaps on chain, with only the answer lost): paying resends those bytes, whatever the
    // balance is now. They are kept until Kairos ends this settlement, never replaced by a second transfer.
    if (stored) {
      checkStoredFeeTx(stored, payment);
      return { kind: 'review', review: { settlement, kind: 'transaction', resuming: true, treasuryChanged } };
    }
    await this.refuseWhileFeeTxPending(cfg, acct.evmAddress, target, settlement.id);
    const balanceRaw = await this.feeCollateral(target, payment.holdingWallet);
    const short = balanceRaw !== undefined && balanceRaw < BigInt(payment.amountRaw);
    const [estimate, gas] = await Promise.all([
      // A transfer the wallet can't cover reverts in estimation; the review says what's missing instead.
      short ? undefined : evm.estimateTx(network, payment.tx).catch((e: unknown) => Promise.reject(chainError(e))),
      evm.getNativeBalance(network, acct.evmAddress).catch(() => undefined),
    ]);
    return {
      kind: 'review',
      review: {
        settlement,
        kind: 'transaction',
        resuming: false,
        treasuryChanged,
        balanceRaw: balanceRaw?.toString(),
        gasMaxWei: estimate?.fee.toString(),
        gasBalanceWei: gas?.toString(),
      },
    };
  }

  /**
   * Pays the settlement the user reviewed: exactly the requested transfer, signed (Polygon deposit
   * wallet) or sent from this wallet on Polygon/BSC/Arbitrum/Base, then answers Kairos. Returns the
   * settlement as Kairos then has it. `broadcast: 'kairos'` answers a transaction with the signed
   * bytes for Kairos to send.
   */
  async predictionFeePay(
    accountId: string,
    reviewed: {
      id: string;
      venue?: FeeVenue;
      rail?: DirectUnifiedFeeRail;
      amountRaw: string;
      treasury: string;
      gasMaxWei?: string;
      broadcast?: 'wallet' | 'kairos';
    },
  ): Promise<FeeSettlement> {
    const target: FeeTarget | undefined = reviewed.rail ?? reviewed.venue;
    if (!target || !isFeeTarget(target)) throw new Error('Unsupported fee settlement venue or rail.');
    return this.feePayments.run(async () => {
      const acct = await this.predictionAccount(accountId);
      const wallet = acct.evmAddress;
      const cfg = await this.kairosConfig();
      const fees = new FeesClient(this.predictionSdkContext(accountId, cfg));
      const read = async () => (await fees.getSettlement(reviewed.id, wallet)) as unknown as FeeSettlement;
      const settlement = await read();
      if (settlement?.id !== reviewed.id) throw new UnsafeSigningRequestError('fee payment: Kairos returned another settlement');
      // Already answered (a retry after a lost response): follow it instead of paying again.
      if (settlement.status !== 'awaiting_signature') return settlement;
      const payment = await this.checkFeePayment(cfg, wallet, target, settlement);
      if (payment.amountRaw !== reviewed.amountRaw || !sameAddress(payment.treasury, reviewed.treasury)) {
        throw new UnsafeSigningRequestError('fee payment: the payment changed since you reviewed it');
      }
      const paymentTarget: FeeTarget = payment.rail ?? payment.venue!;
      const answer = async (body: { signature: string } | { transactionHash: string } | { signedTransaction: string }) => {
        try {
          const answered = (await fees.answerSettlement(settlement.id, { wallet, ...body } as never)) as unknown as FeeSettlement;
          if (answered?.id !== settlement.id) throw new Error('Kairos answered for another payment. Check your fees again.');
          await this.pinFeeTreasury(cfg, paymentTarget, payment.treasury);
          return answered;
        } catch (error) {
          // A refusal that ends the settlement (409 expired, 410, 422, 502) shows on it: say so, and offer a fresh one.
          const now = await read().catch(() => undefined);
          if (now && (FINAL_SETTLEMENT.has(now.status) || now.status === 'submitted')) {
            return { ...now, failure: now.failure || (error as Error).message };
          }
          const status = (error as { status?: number }).status;
          const msg = (error as Error).message ?? '';
          // 410 (final 30s of batch) or 409 ("this fee settlement has expired; open a new settlement").
          if (status === 410 || (status === 409 && /expired/i.test(msg))) {
            const ended: FeeSettlement = { ...(now ?? settlement), status: 'expired', walletRequest: null };
            return { ...ended, failure: msg };
          }
          throw error;
        }
      };
      if (payment.kind === 'signature') {
        const { domain, types, primaryType, message } = payment.typedData;
        return answer({ signature: await evm.signTypedData(this.evmKey(acct), { domain, types, primaryType, message }) });
      }

      const rail = feeRailOf(paymentTarget);
      const network = await this.feeNetwork(paymentTarget);
      if ((await evm.publicClient(network).getChainId()) !== rail.chainId) {
        throw new UnsafeSigningRequestError(`fee payment: your ${rail.network} RPC serves another chain`);
      }
      let stored: StoredFeeTx | undefined = (await this.feeTxs(cfg, wallet))[settlement.id];
      if (stored) checkStoredFeeTx(stored, payment);
      if (!stored) {
        await this.refuseWhileFeeTxPending(cfg, wallet, paymentTarget, settlement.id);
        const fee = await evm.estimateTx(network, payment.tx).catch((e: unknown) => Promise.reject(chainError(e)));
        if (!reviewed.gasMaxWei || fee.fee > BigInt(reviewed.gasMaxWei)) {
          throw new Error(`The ${rail.gasSymbol} network fee went up. Review the payment again.`);
        }
        const gas = await evm.getNativeBalance(network, wallet);
        if (gas < fee.fee) {
          throw new Error(`Add ${formatAmount(fee.fee - gas, 18)} ${rail.gasSymbol} on ${rail.network} to pay the network fee.`);
        }
        const pricing =
          fee.gasPrice !== undefined
            ? { gasPrice: fee.gasPrice }
            : { maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas };
        const raw = await evm
          .signTransaction(network, this.evmKey(acct), { ...payment.tx, gas: fee.gas, ...pricing })
          .catch((e: unknown) => Promise.reject(chainError(e)));
        stored = {
          venue: payment.venue,
          target: paymentTarget,
          networkId: network.id,
          raw,
          hash: keccak256(raw),
          at: Date.now(),
        };
        // Saved before it leaves the wallet, so a retry sends these same bytes and never a second transfer.
        await this.setFeeTx(cfg, wallet, settlement.id, stored);
      }
      if (reviewed.broadcast === 'kairos') return answer({ signedTransaction: stored.raw });
      try {
        await evm.publicClient(network).sendRawTransaction({ serializedTransaction: stored.raw });
      } catch {
        // This wallet's RPC couldn't send it (or already has it): unless it's seen there, Kairos broadcasts
        // these same bytes, which land at most once.
        const seen = await feeTxSeen(network, stored.hash).catch(() => 'unknown' as const);
        if (seen === 'unknown') return answer({ signedTransaction: stored.raw });
      }
      if (!(await this.getLocalTxs()).some((t) => t.hash === stored.hash)) {
        await this.recordTx({
          hash: stored.hash,
          networkId: network.id,
          chainType: 'evm',
          from: wallet,
          to: payment.treasury,
          title: `Paid ${formatAmount(payment.amountRaw, rail.decimals)} ${rail.currency} in trading fees`,
          direction: 'out',
          kind: 'contract',
          amount: formatUnits(payment.amountRaw, rail.decimals),
          symbol: rail.currency,
          timestamp: Date.now(),
          status: 'pending',
          source: 'local',
        });
      }
      return answer({ transactionHash: stored.hash });
    });
  }

  /** Reads a settlement, which is what moves it forward. Poll until it is final. */
  async predictionFeeSettlement(accountId: string, id: string): Promise<FeeSettlement> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid settlement ID.');
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    const settlement = (await new FeesClient(this.predictionSdkContext(accountId, cfg))
      .getSettlement(id, acct.evmAddress)
      .catch((e: { status?: number; message?: string }) => {
        if (e?.status === 404 && /fee settlement not found/i.test(e.message ?? '')) {
          throw new PredictionOrderError('Kairos can’t find this payment for this wallet.', 'FEE_SETTLEMENT_NOT_FOUND');
        }
        throw e;
      })) as unknown as FeeSettlement;
    if (settlement?.id !== id) throw new UnsafeSigningRequestError('fee payment: Kairos returned another settlement');
    return settlement;
  }

  private async predictionTraderStats(accountId: string) {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    const { tradingWallet } = await kairos.getStatus(cfg, acct.evmAddress, this.fetchFn);
    if (!tradingWallet) return undefined;
    return kairos.getTraderPositions(cfg, tradingWallet, this.fetchFn);
  }

  /** Shares of each outcome of one market held on its venue, read on-chain. */
  async predictionHoldings(accountId: string, marketId: string): Promise<Record<string, number>> {
    const market = await this.predictionMarket(marketId);
    const balances = await this.predictionTradingBalances(
      accountId,
      market.tokens.map((t) => t.tokenId),
      market.venue,
    );
    return Object.fromEntries(market.tokens.map((t) => [t.outcome, balances.get(t.tokenId) ?? 0]));
  }

  /**
   * Polymarket shares are in the trading wallet on Polygon; Predict.fun shares in the account itself
   * on BNB Chain; Hyperliquid shares on the account's own HyperCore spot balances.
   */
  private async predictionTradingBalances(
    accountId: string,
    tokenIds: string[],
    venue: Venue = 'polymarket',
  ): Promise<Map<string, number>> {
    const acct = await this.predictionAccount(accountId);
    if (venue === 'hyperliquid') {
      const { shares } = await hyperliquidAccount(acct.evmAddress, this.fetchFn);
      return new Map(tokenIds.map((id) => [id, shares.get(outcomeToken(id)) ?? 0]));
    }
    const owner =
      venue === 'polymarket'
        ? (await kairos.getStatus(await this.kairosConfig(), acct.evmAddress, this.fetchFn)).tradingWallet
        : acct.evmAddress;
    const network = (await this.getNetwork(VENUE_INFO[venue].networkId)) as EvmNetwork;
    return outcomeBalances(network, owner, tokenIds, venue);
  }

  /**
   * On-chain shares of the open positions' tokens and of `extra` tokens (named by market data), one
   * read per venue; a venue that can't be read is left out (best effort).
   */
  private async onchainBalances(
    accountId: string,
    open: ApiRecord[],
    extra: string[],
    metas: Map<string, MarketMeta>,
    hlShares: Map<string, number> | undefined,
  ): Promise<Map<string, number>> {
    const byVenue = new Map<Venue, Set<string>>();
    const add = (venue: Venue, id: string) => id && byVenue.set(venue, (byVenue.get(venue) ?? new Set()).add(id));
    for (const r of open) add(isVenue(r.venue) ? r.venue : 'polymarket', String(r.tokenId ?? r.token_id ?? ''));
    for (const id of extra) {
      const venue = metas.get(id)?.venue;
      if (venue) add(venue, id);
    }
    const balances = new Map<string, number>();
    await Promise.all(
      [...byVenue].map(async ([venue, ids]) => {
        if (venue === 'hyperliquid') {
          if (hlShares) for (const id of ids) balances.set(id, hlShares.get(outcomeToken(id)) ?? 0);
          return;
        }
        const read = await this.predictionTradingBalances(accountId, [...ids], venue).catch(() => undefined);
        read?.forEach((v, k) => balances.set(k, v));
      }),
    );
    return balances;
  }

  /**
   * Orders and positions are private: they need a read-only token from a `login` action (one
   * Sign-In with Ethereum signature, valid 24 hours). Uses the cached token, signs in when there is
   * none or it is about to expire, and signs in once more if Kairos rejects it. A wallet that isn't
   * set up can't sign in and has nothing to show, so it gets `empty`.
   */
  private async kairosRead<T>(
    accountId: string,
    empty: T,
    read: (cfg: KairosConfig, wallet: string, token: string) => Promise<T>,
    opts: { allowUnsetPrediction?: boolean } = {},
  ): Promise<T> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    let creds = await this.kairosCredentials(cfg, acct.evmAddress);
    const fresh = !creds || Date.parse(creds.expiresAt) <= Date.now() + 60_000;
    if (fresh) {
      if (!opts.allowUnsetPrediction) {
        const status = await kairos.getStatus(cfg, acct.evmAddress, this.fetchFn);
        const anySetUp = status.venues
          ? Object.values(status.venues).some((v) => v && (v.ready || v.next !== 'setup'))
          : status.next !== 'setup';
        if (!anySetUp) return empty;
      }
      creds = await this.kairosLogin(accountId, cfg, acct.evmAddress);
    }
    try {
      return await read(cfg, acct.evmAddress, creds!.token);
    } catch (e) {
      if (fresh || !kairos.isUnauthorized(e)) throw e;
      return read(cfg, acct.evmAddress, (await this.kairosLogin(accountId, cfg, acct.evmAddress)).token);
    }
  }

  private kairosLoginKey(cfg: KairosConfig, wallet: string) {
    return `${cfg.executionUrl}|${wallet.toLowerCase()}`;
  }

  private async kairosCredentials(cfg: KairosConfig, wallet: string): Promise<WalletCredentials | undefined> {
    const key = this.kairosLoginKey(cfg, wallet);
    if (!this.session) return this.kairosLoginsMemory.get(key);
    return (await this.session.get<Record<string, WalletCredentials>>(K.kairosLogins))?.[key];
  }

  private kairosLogin(accountId: string, cfg: KairosConfig, wallet: string): Promise<WalletCredentials> {
    const key = this.kairosLoginKey(cfg, wallet);
    let pending = this.kairosLoginsInFlight.get(key);
    if (!pending) {
      pending = this.runPredictionAction<WalletCredentials>(accountId, { type: 'login' })
        .catch((e: Error) => {
          // Nodes that predate sign-in reject the action type outright.
          if (/unknown variant `login`/.test(e.message)) {
            throw new Error(
              "This Kairos node doesn't support signing in yet, so it can't show orders or positions. Trading isn't affected.",
              { cause: e },
            );
          }
          throw e;
        })
        .then(async (creds) => {
          if (!creds?.token || !creds.expiresAt) throw new Error('Kairos returned an incomplete sign-in');
          if (this.session) {
            const all = (await this.session.get<Record<string, WalletCredentials>>(K.kairosLogins)) ?? {};
            for (const [k, v] of Object.entries(all)) if (Date.parse(v.expiresAt) <= Date.now()) delete all[k];
            await this.session.set(K.kairosLogins, { ...all, [key]: creds });
          } else {
            this.kairosLoginsMemory.set(key, creds);
          }
          return creds;
        })
        .finally(() => this.kairosLoginsInFlight.delete(key));
      this.kairosLoginsInFlight.set(key, pending);
    }
    return pending;
  }

  /** pUSD the account holds on Polygon (base units), i.e. what it can move into its trading wallet. */
  async predictionWalletPusd(accountId: string): Promise<string> {
    await this.predictionAccount(accountId);
    return (await this.getBalance(accountId, 'polygon', { address: PUSD_ADDRESS })).toString();
  }

  /** Tokens in the trading wallet that trading can't use (e.g. USDC sent instead of pUSD), and the exit state. */
  async predictionRecoveryState(accountId: string): Promise<RecoveryState> {
    const acct = await this.predictionAccount(accountId);
    const { tradingWallet } = await kairos.getStatus(await this.kairosConfig(), acct.evmAddress, this.fetchFn);
    const polygon = (await this.getNetwork('polygon')) as EvmNetwork;
    return getRecoveryState(polygon, tradingWallet, await this.withdrawalRequest(accountId));
  }

  private async withdrawalRequest(accountId: string): Promise<WithdrawalRequest | undefined> {
    return (await this.store.get<Record<string, WithdrawalRequest>>(K.predictionWithdrawals))?.[accountId];
  }

  private async setWithdrawalRequest(accountId: string, request: WithdrawalRequest | undefined): Promise<void> {
    const all = { ...((await this.store.get<Record<string, WithdrawalRequest>>(K.predictionWithdrawals)) ?? {}) };
    if (request) all[accountId] = request;
    else delete all[accountId];
    await this.store.set(K.predictionWithdrawals, all);
  }

  /**
   * Starts moving pUSD from the trading wallet back to this account. The trading wallet's owner
   * exits through its timelock (pause → wait → withdraw → resume), so nothing depends on Kairos or
   * Polymarket. `amount` is pUSD as a decimal string, or 'all'. Run the steps with predictionRecoveryStep.
   */
  async predictionWithdrawStart(accountId: string, amount: string | 'all'): Promise<RecoveryState> {
    const state = await this.predictionRecoveryState(accountId);
    const acct = await this.predictionAccount(accountId);
    if (!sameAddress(state.owner, acct.evmAddress)) throw new Error('This trading wallet is owned by a different account');
    const balance = BigInt(state.pusdBalance);
    let units: bigint | 'all' = 'all';
    if (amount !== 'all') {
      if (!/^\d+(\.\d{1,6})?$/.test(amount.trim())) throw new Error('Enter an amount of pUSD');
      units = parseUnits(amount.trim(), 6);
      if (units <= 0n) throw new Error('Enter an amount of pUSD');
      if (units > balance) throw new Error(`Your trading balance is ${formatAmount(balance.toString(), 6)} pUSD`);
    }
    if (balance === 0n) throw new Error('There is no pUSD in your trading wallet');
    await this.setWithdrawalRequest(accountId, {
      amount: units === 'all' ? 'all' : units.toString(),
      requestedAt: Date.now(),
    });
    return this.predictionRecoveryState(accountId);
  }

  /** Drops a pending withdrawal. A trading wallet that's already paused still resumes after the timelock. */
  async predictionWithdrawCancel(accountId: string): Promise<RecoveryState> {
    await this.setWithdrawalRequest(accountId, undefined);
    return this.predictionRecoveryState(accountId);
  }

  /**
   * Gas the owner needs for the remaining recovery transactions, so the UI can prompt for exactly
   * that much POL and continue once it arrives.
   */
  async predictionRecoveryGas(accountId: string): Promise<{ address: string; have: string; needed: string }> {
    const acct = await this.predictionAccount(accountId);
    const polygon = (await this.getNetwork('polygon')) as EvmNetwork;
    const state = await this.predictionRecoveryState(accountId);
    // Generous per-call gas: pause/unpause are single storage writes, withdrawals one token transfer.
    const gas =
      state.next === 'pause'
        ? 80_000n
        : state.next === 'withdraw'
          ? 120_000n * BigInt(state.stray.length + (state.withdrawal ? 1 : 0)) + 80_000n
          : state.next === 'unpause'
            ? 80_000n
            : 0n;
    const [gasPrice, have] = await Promise.all([
      evm.publicClient(polygon).getGasPrice(),
      evm.getNativeBalance(polygon, acct.evmAddress),
    ]);
    // 2× headroom for fee spikes between now and sending.
    return { address: acct.evmAddress, have: have.toString(), needed: (gas * gasPrice * 2n).toString() };
  }

  /**
   * Performs the next recovery step from the owner's account (each is a Polygon transaction):
   * pause the trading wallet, or after the timelock, withdraw stray tokens to the owner and unpause.
   */
  async predictionRecoveryStep(accountId: string): Promise<RecoveryState> {
    const acct = await this.predictionAccount(accountId);
    const polygon = (await this.getNetwork('polygon')) as EvmNetwork;
    const state = await this.predictionRecoveryState(accountId);
    if (!sameAddress(state.owner, acct.evmAddress)) throw new Error('This trading wallet is owned by a different account');
    const gas = await this.predictionRecoveryGas(accountId);
    if (BigInt(gas.have) < BigInt(gas.needed)) {
      throw new Error(
        `This step needs about ${formatAmount(gas.needed, 18, 4)} POL for gas. Send it on Polygon to ${acct.evmAddress}.`,
      );
    }
    const pk = this.evmKey(acct);
    const run = async (data: Hex, title: string) => {
      const hash = await evm.sendTx(polygon, pk, {
        from: acct.evmAddress as Hex,
        to: state.tradingWallet as Hex,
        data,
        value: 0n,
      });
      await this.recordTx({
        hash,
        networkId: polygon.id,
        chainType: 'evm',
        from: acct.evmAddress,
        to: state.tradingWallet,
        title,
        direction: 'out',
        kind: 'contract',
        timestamp: Date.now(),
        status: 'pending',
        source: 'local',
      });
      if ((await this.waitForTx(polygon.id, hash)) !== 'confirmed') throw new Error(`${title} failed on-chain`);
    };
    switch (state.next) {
      case 'pause':
        await run(encodePause(), 'Paused trading wallet for recovery');
        break;
      case 'withdraw':
        if (state.withdrawal) {
          const w = state.withdrawal;
          await run(
            encodeWithdraw(w.address, acct.evmAddress, BigInt(w.amount)),
            `Withdrew ${formatAmount(w.amount, 6)} pUSD from trading`,
          );
          await this.setWithdrawalRequest(accountId, undefined);
        }
        for (const t of state.stray) {
          await run(
            encodeWithdraw(t.address, acct.evmAddress, BigInt(t.amount)),
            `Recovered ${formatAmount(t.amount, t.decimals)} ${t.symbol}`,
          );
        }
        await run(encodeUnpause(), 'Resumed trading wallet');
        break;
      case 'unpause':
        await run(encodeUnpause(), 'Resumed trading wallet');
        break;
      case 'wait':
        throw new Error(`Withdrawals unlock at ${new Date(state.unlocksAt * 1000).toLocaleTimeString()}`);
      default:
        break;
    }
    return this.predictionRecoveryState(accountId);
  }

  // ---------------------------------------------------------------- prediction deposits (Halliday)

  private async hallidayConfig(): Promise<halliday.HallidayConfig> {
    const { apis } = await this.getSettings();
    return { url: apis.hallidayUrl, apiKey: apis.hallidayApiKey, fetchFn: this.fetchFn };
  }

  private pusdAsset(): string {
    return `polygon:${PUSD_ADDRESS.toLowerCase()}`;
  }

  private depositInputsCache?: { at: number; tokens: string[] };

  /** Halliday asset ids that can be converted into pUSD (cached for an hour). */
  async depositInputs(): Promise<string[]> {
    if (this.depositInputsCache && Date.now() - this.depositInputsCache.at < 3_600_000) return this.depositInputsCache.tokens;
    const { tokens } = await halliday.availableInputs(await this.hallidayConfig(), this.pusdAsset());
    this.depositInputsCache = { at: Date.now(), tokens };
    return tokens;
  }

  /** Halliday asset id for one of our tokens, if Halliday knows the network. */
  async depositAssetId(networkId: string, token: Pick<Token, 'address'>): Promise<string | undefined> {
    return halliday.hallidayAsset(await this.getNetwork(networkId), token);
  }

  /** Best quote for converting `amount` of a held token into pUSD for the trading wallet. */
  async depositQuote(params: { networkId: string; token: Token; amount: string }): Promise<halliday.HallidayQuote> {
    const network = await this.getNetwork(params.networkId);
    const inputAsset = halliday.hallidayAsset(network, params.token);
    if (!inputAsset) throw new Error(`Deposits from ${network.name} aren't supported`);
    if (!(Number(params.amount) > 0)) throw new Error('Enter an amount');
    const [best] = await halliday.getQuotes(await this.hallidayConfig(), {
      inputAsset,
      amount: params.amount,
      outputAsset: this.pusdAsset(),
    });
    return best;
  }

  /** Card/bank onramp quotes for a USD amount, delivered as pUSD. */
  async depositFiatQuotes(usdAmount: string): Promise<halliday.HallidayQuote[]> {
    if (!(Number(usdAmount) > 0)) throw new Error('Enter an amount');
    return halliday.getQuotes(await this.hallidayConfig(), {
      inputAsset: 'USD',
      amount: usdAmount,
      outputAsset: this.pusdAsset(),
      onramps: ['stripe', 'moonpay', 'transak', 'coinbase'],
      onrampMethods: ['CREDIT_CARD', 'DEBIT_CARD', 'APPLE_PAY', 'GOOGLE_PAY', 'ACH'],
    });
  }

  /** Confirms a Halliday payment to the trading wallet, completing owner verification if Halliday asks. */
  private async confirmDeposit(
    acct: Account & { evmAddress: string },
    quote: halliday.HallidayQuote,
    owner: string,
    ownerChain?: string,
  ) {
    const cfg = await this.hallidayConfig();
    const { tradingWallet } = await this.predictionStatus(acct.id);
    let status = await halliday.confirmPayment(cfg, {
      paymentId: quote.paymentId,
      stateToken: quote.stateToken,
      owner,
      ownerChain,
      destination: tradingWallet,
    });
    const ni = status.next_instruction;
    if (status.status === 'UNCONFIRMED' && ni?.type === 'USER_VERIFY' && ni.verification_token) {
      // One-time proof that the user controls the owner address (payments of $300 or more).
      const pk = this.evmKey(acct);
      const signatures = [];
      for (const v of ni.verifications ?? []) {
        if (v.reason !== 'EVM_OWNER') throw new Error(`Unexpected verification request: ${v.reason}`);
        let signature: string;
        if (v.signature_type === 'EIP712') {
          const td = JSON.parse(v.payload) as {
            domain: object;
            types: Record<string, unknown>;
            primaryType: string;
            message: Record<string, unknown>;
          };
          // An ownership proof never needs token permissions; refuse anything that looks like one.
          if (/permit/i.test(td.primaryType) || 'spender' in td.message || 'amount' in td.message || 'value' in td.message) {
            throw new Error('Refused to sign: the verification request looks like a token permission');
          }
          const types = { ...td.types };
          delete types.EIP712Domain;
          signature = await evm.signTypedData(pk, {
            domain: td.domain,
            types,
            primaryType: td.primaryType,
            message: td.message,
          } as never);
        } else {
          signature = await evm.signMessage(pk, v.payload);
        }
        signatures.push({ reason: v.reason, signature_type: v.signature_type, signature });
      }
      status = await halliday.continueConfirm(cfg, ni.verification_token, signatures);
    }
    return status;
  }

  /**
   * Deposits a held token into the trading wallet as pUSD. pUSD on Polygon is sent directly; anything
   * else goes to a one-time Halliday deposit address that swaps/bridges it into pUSD.
   */
  async depositWithCrypto(
    accountId: string,
    params: { networkId: string; token: Token; amount: string; quote?: halliday.HallidayQuote },
  ): Promise<{ hash: string; networkId: string; paymentId?: string }> {
    const acct = await this.predictionAccount(accountId);
    const network = await this.getNetwork(params.networkId);
    const isPusd = network.id === 'polygon' && sameAddress(params.token.address, PUSD_ADDRESS);
    if (isPusd) {
      const { tradingWallet } = await this.predictionStatus(accountId);
      const rec = await this.send({
        accountId,
        networkId: network.id,
        token: params.token,
        to: tradingWallet,
        amount: params.amount,
      });
      return { hash: rec.hash, networkId: rec.networkId };
    }
    const quote = params.quote ?? (await this.depositQuote(params));
    if (Date.parse(quote.acceptBy) < Date.now()) throw new Error('This quote has expired. Get a new one.');
    const owner = network.type === 'solana' ? acct.solanaAddress : acct.evmAddress;
    if (!owner) throw new Error(`${acct.name} has no ${network.name} address`);
    const status = await this.confirmDeposit(acct, quote, owner, network.type === 'solana' ? 'solana' : undefined);
    const info = halliday.checkDepositInfo(status.next_instruction?.deposit_info?.[0], quote);
    // Never send more decimals than the token supports.
    const [whole, frac = ''] = info.deposit_amount.split('.');
    const amount = frac ? `${whole}.${frac.slice(0, params.token.decimals)}` : whole;
    const rec = await this.send({ accountId, networkId: network.id, token: params.token, to: info.deposit_address, amount });
    await this.updateTx(network.id, rec.hash, {
      title: `Deposited ${formatAmount(parseUnits(amount, params.token.decimals), params.token.decimals)} ${params.token.symbol} → pUSD`,
    });
    return { hash: rec.hash, networkId: rec.networkId, paymentId: quote.paymentId };
  }

  /** Starts a card/bank onramp into the trading wallet; returns the provider checkout URL. */
  async depositWithCard(accountId: string, quote: halliday.HallidayQuote): Promise<{ paymentId: string; fundingUrl: string }> {
    const acct = await this.predictionAccount(accountId);
    const status = await this.confirmDeposit(acct, quote, acct.evmAddress);
    const url = status.next_instruction?.funding_page_url;
    if (!url || !/^https:\/\//.test(url)) throw new Error('Halliday did not return a checkout page');
    return { paymentId: quote.paymentId, fundingUrl: url };
  }

  async depositStatus(paymentId: string): Promise<{ status: string; inProgress: boolean }> {
    const p = await halliday.getPayment(await this.hallidayConfig(), paymentId);
    return { status: p.status, inProgress: halliday.IN_PROGRESS.has(p.status) };
  }

  /**
   * Runs a Kairos action, validating each step and answering it with the account's EVM key: a
   * typed-data or message signature, or (Predict.fun approvals) transactions sent on BNB Chain.
   */
  /** Trading (deposit) wallet per Kairos node and owner: it never changes, so one status read is enough. */
  private readonly tradingWallets = new Map<string, string>();

  private async tradingWalletOf(cfg: KairosConfig, wallet: string): Promise<string> {
    const key = `${cfg.executionUrl}|${wallet.toLowerCase()}`;
    const known = this.tradingWallets.get(key);
    if (known) return known;
    const { tradingWallet } = await kairos.getStatus(cfg, wallet, this.fetchFn);
    if (tradingWallet) this.tradingWallets.set(key, tradingWallet);
    return tradingWallet;
  }

  private async runPredictionAction<R>(
    accountId: string,
    action: kairos.ActionInput,
    tokenId?: string,
    route?: { ctx: RouteContext; progress: RouteProgress; onStep?: (step: Step) => void; initialStep?: Step },
    options: {
      reconnectPolymarket?: boolean;
      unifiedSetup?: boolean;
      approveUnifiedOrder?: (step: Step) => void;
      onOrderSigned?: () => void;
      /** Resume an action already started (an order quoted for review). */
      initialStep?: Step;
      /** Throws to stop before signing an order whose quoted fee the user hasn't approved. */
      approveFee?: (step: Step) => void;
    } = {},
  ): Promise<R> {
    const { reconnectPolymarket = false, onOrderSigned, approveFee } = options;
    const acct = await this.predictionAccount(accountId);
    const cfg = action.type === 'combo' ? await this.comboConfig() : await this.kairosConfig();
    const tradingWallet = await this.tradingWalletOf(cfg, acct.evmAddress);
    const pk = this.evmKey(acct);
    const wallet = acct.evmAddress;
    const signText = (message: string) => evm.signMessage(pk, message.startsWith('0x') ? { raw: message as Hex } : message);
    const comboRequests = new Set<string>();
    const hlApprovals = new Set<string>();
    let signedReconnect = false;
    let tradeSigned = false;
    const running = kairos.runAction<R>(cfg, wallet, action, {
      fetchFn: this.fetchFn,
      onStep: route?.onStep,
      initialStep: route?.initialStep ?? options.initialStep,
      polymarketOnly: reconnectPolymarket,
      answer: async (step) => {
        // A routed order's legs are ordinary venue orders: check the plan, then the leg like any order.
        let stepAction: Action = action;
        let stepToken = tokenId;
        let legIndex: number | undefined;
        if (route) {
          const leg = verifyRoutedStep(step, { route: route.ctx, progress: route.progress });
          stepAction = leg.action;
          stepToken = leg.tokenId;
          legIndex = leg.index;
        }
        const method = step.request?.method;
        if (
          options.unifiedSetup &&
          (method !== 'eth_signTypedData_v4' ||
            step.type !== 'setup' ||
            (step.venue && step.venue !== 'hyperliquid') ||
            (step.chainId && Number(step.chainId) !== 42161))
        ) {
          throw new UnsafeSigningRequestError('expected an HL setup approval');
        }
        if (reconnectPolymarket && method !== 'eth_signTypedData_v4') {
          throw new UnsafeSigningRequestError('reconnect only requests a Polymarket ownership proof');
        }
        if (stepAction.type === 'combo') {
          const request = JSON.stringify(step.request);
          if (
            step.type !== 'combo' ||
            (step.chainId && Number(step.chainId) !== 137) ||
            (step.venue && step.venue !== 'polymarket')
          ) {
            throw new UnsafeSigningRequestError('unexpected combo signing step');
          }
          // One confirmation, one order: a second signature could fill alongside the first.
          if (comboRequests.size >= 1) {
            throw new UnsafeSigningRequestError(
              comboRequests.has(request)
                ? 'this combo order was already signed'
                : 'the combo asked for a second order; review it again',
            );
          }
          comboRequests.add(request);
        }
        if (method === 'wallet_sendCalls') {
          if (route) throw new UnsafeSigningRequestError('transactions are not expected inside a routed order');
          return { result: await this.sendVenueApprovals(acct, pk, verifyWalletCalls(step, { wallet, action })) };
        }
        if (method === 'personal_sign') {
          const message =
            stepAction.type === 'login'
              ? verifyLoginRequest(step.request, { wallet, action: stepAction, executionUrl: cfg.executionUrl })
              : verifyVenueLoginRequest(step, { wallet, action: stepAction });
          return { signature: await signText(message) };
        }
        const unifiedOrder =
          !!options.approveUnifiedOrder &&
          !route &&
          !tradeSigned &&
          stepAction.type === 'order' &&
          stepAction.market.startsWith('hyperliquid:') &&
          (!step.venue || step.venue === 'hyperliquid') &&
          (step.chainId == null || Number(step.chainId) === 42161) &&
          stepPrimaryType(step) === HL_UNIFIED;
        if (unifiedOrder) options.approveUnifiedOrder!(step);
        const td = verifySigningRequest(step.request, {
          unifiedOrder,
          wallet,
          tradingWallet,
          action: stepAction,
          tokenId: stepToken,
          noSetup: !!route,
          unifiedSetup: options.unifiedSetup,
        });
        if (options.unifiedSetup) {
          if (
            td.domain.chainId !== 42161 ||
            ![HL_UNIFIED, 'HyperliquidTransaction:ApproveAgent', 'HyperliquidTransaction:ApproveBuilderFee'].includes(
              td.primaryType,
            ) ||
            hlApprovals.has(td.primaryType)
          ) {
            throw new UnsafeSigningRequestError('unexpected or duplicate HL setup approval');
          }
          hlApprovals.add(td.primaryType);
        }
        if (reconnectPolymarket) {
          if (signedReconnect && step.type === 'setup' && td.primaryType === 'Batch' && td.domain.name === 'DepositWallet') {
            throw new PredictionOrderError(
              'Complete Polymarket trading setup from the market before placing a new order.',
              'POLYMARKET_SETUP_REQUIRED',
            );
          }
          if (signedReconnect || step.type !== 'setup' || td.primaryType !== 'ClobAuth') {
            throw new UnsafeSigningRequestError('reconnect only requests a Polymarket ownership proof');
          }
          signedReconnect = true;
        }
        if (route && step.chainId && Number(step.chainId) !== Number(td.domain.chainId)) {
          throw new UnsafeSigningRequestError('the step and its order name different chains');
        }
        if (route && !ROUTED_SIGNATURES.has(td.primaryType)) {
          throw new UnsafeSigningRequestError(`unexpected request ${td.primaryType} inside a routed order`);
        }
        if (stepAction.type === 'order' && ROUTED_ORDER_SIGNATURES.has(td.primaryType)) {
          // Every order signed, routed legs included, stays within the platform's 10% fee ceiling.
          checkFeeCeiling(stepFee(step), Number(stepAction.price) * Number(stepAction.size));
        }
        if (route && legIndex !== undefined && ROUTED_ORDER_SIGNATURES.has(td.primaryType)) {
          // One order signature per leg: a second would be a second order.
          if (route.progress.signed.has(legIndex)) throw new UnsafeSigningRequestError('this leg was already signed');
          route.progress.signed.add(legIndex);
        }
        if (route && legIndex !== undefined && td.primaryType === 'HyperliquidTransaction:UsdClassTransfer') {
          const transferred = (route.progress.transferred ??= new Set());
          if (transferred.has(legIndex)) throw new UnsafeSigningRequestError('this leg already authorized a funding transfer');
          transferred.add(legIndex);
        }
        if (stepAction.type === 'order' && ROUTED_ORDER_SIGNATURES.has(td.primaryType)) approveFee?.(step);
        if (stepAction.type === 'combo') {
          checkFeeCeiling(stepFee(step), Number(stepAction.amount));
          approveFee?.(step);
        }
        const types = { ...td.types };
        delete types.EIP712Domain;
        const signature = await evm.signTypedData(pk, {
          domain: td.domain,
          types,
          primaryType: td.primaryType,
          message: td.message,
        } as never);
        if (stepAction.type === 'order' && ROUTED_ORDER_SIGNATURES.has(td.primaryType)) onOrderSigned?.();
        if ((stepAction.type === 'order' && ROUTED_ORDER_SIGNATURES.has(td.primaryType)) || stepAction.type === 'combo') {
          tradeSigned = true;
        }
        return { signature };
      },
    });
    // Whatever the outcome reads as, a signed order may have filled: its fees are paid right away.
    const result = await running.finally(() => {
      if (tradeSigned) this.payFeesAfterTrade(accountId);
    });
    if (reconnectPolymarket && !signedReconnect) throw new Error('Polymarket did not request a fresh ownership proof');
    return result;
  }

  /**
   * Sends Predict.fun's one-time approvals from the account on BNB Chain, one transaction each
   * (BNB pays the gas), and returns their hashes. Kairos waits for the allowances to land.
   */
  private async sendVenueApprovals(
    acct: Account & { evmAddress: string },
    pk: Hex,
    calls: { to: string; data: string }[],
  ): Promise<Hex[]> {
    const bsc = (await this.getNetwork(VENUE_INFO.predictfun.networkId)) as EvmNetwork;
    let nonce = await evm.publicClient(bsc).getTransactionCount({ address: acct.evmAddress as Hex, blockTag: 'pending' });
    const hashes: Hex[] = [];
    for (const c of calls) {
      const hash = await evm.sendTx(bsc, pk, {
        from: acct.evmAddress as Hex,
        to: c.to as Hex,
        data: c.data as Hex,
        value: 0n,
        nonce: nonce++,
      });
      hashes.push(hash);
      await this.recordTx({
        hash,
        networkId: bsc.id,
        chainType: 'evm',
        from: acct.evmAddress,
        to: c.to,
        title: 'Approved BNB Chain prediction trading',
        direction: 'out',
        kind: 'contract',
        timestamp: Date.now(),
        status: 'pending',
        source: 'local',
      });
    }
    return hashes;
  }

  /**
   * Trading setup. Polymarket: proves wallet ownership and approves its exchange (no gas).
   * Predict.fun: approvals sent on BNB Chain (paid in BNB) and a sign-in. A multi-venue node sets
   * up every venue unless `venues` narrows it; an older node only knows Polymarket.
   */
  async predictionSetup(accountId: string, venues?: Venue[]): Promise<SetupResult> {
    return this.runPredictionAction<SetupResult>(accountId, venues?.length ? { type: 'setup', venues } : { type: 'setup' });
  }

  /** Separate from automatic trading setup. The user reviewed unified collateral in the HL sheet. */
  async predictionSetupUnifiedHL(accountId: string): Promise<SetupResult> {
    return this.runPredictionAction<SetupResult>(accountId, { type: 'setup', venues: ['hyperliquid'] }, undefined, undefined, {
      unifiedSetup: true,
    });
  }

  async predictionReconnectPolymarket(accountId: string): Promise<SetupResult> {
    // Polymarket-only setup requests a fresh proof even when approvals are already in place.
    const result = await this.runPredictionAction<SetupResult>(accountId, { type: 'setup' }, undefined, undefined, {
      reconnectPolymarket: true,
    });
    if (!result?.ready) throw new Error('Polymarket did not confirm the connection');
    return result;
  }

  /** Places one order and signs whatever fee Kairos quotes for it (for callers with no review screen). */
  async predictionOrder(accountId: string, params: OrderParams): Promise<OrderResult> {
    const market = await this.predictionMarket(params.marketId);
    try {
      const result = await this.placeOrder(accountId, market, params);
      if (isUnconfirmedOrder(result)) {
        throw new PredictionOrderError('The order outcome is unconfirmed.', 'ORDER_OUTCOME_UNKNOWN');
      }
      return result;
    } catch (e) {
      throw await this.explainOrderError(accountId, market, e);
    }
  }

  /** Plain words for an order refusal, with the codes the screen acts on. */
  private async explainOrderError(accountId: string, market: MarketDetail, e: unknown): Promise<unknown> {
    if (e instanceof PredictionOrderError) return e;
    const block = feeBlockOf(e);
    if (block) return this.feeBlocked(accountId, market.venue, block);
    const error = (e as Error).message;
    if (needsPolymarketReconnect({ venue: market.venue, error, errorCode: venueErrorCode(e) })) {
      return new PredictionOrderError(error, 'POLYMARKET_SIGNER_MISMATCH');
    }
    // The venue found nothing to match at the order's limit: the book moved, or was stale when priced.
    if (/no liquidity|no orders found to match|MARKET_INSUFFICIENT_LIQUIDITY|FOK_NOT_FILLED|^NO_MATCH/i.test(error)) {
      return new Error(
        `Nothing filled: the price moved before the order reached the exchange. Nothing was spent; check the book and try again, or use a limit order.`,
        { cause: e },
      );
    }
    // Kairos nodes can have order placement switched off (e.g. staging); say where to change it.
    if (/trading is not available on this node/i.test(error)) {
      return new Error(
        'This Kairos node has order placement turned off. Set a trading-enabled wallet API URL in Settings → Swap & data providers → Prediction markets.',
        { cause: e },
      );
    }
    return e;
  }

  /** A buy or withdrawal refused until fees are settled: what's owed (per-venue or unified SOR), in words and as data. */
  private async feeBlocked(accountId: string, fallback: Venue | undefined, block: FeeBlock): Promise<PredictionOrderError> {
    if (STAGING_BUILD) this.payFeesAfterTrade(accountId);
    if (block.unified) {
      let fee: FeeBlock = { ...block, unified: true };
      if (fee.unifiedOwedMicroUsd === undefined) {
        const summary = await this.predictionFees(accountId).catch(() => undefined);
        if (summary?.unifiedOwedMicroUsd) {
          fee = { ...fee, unifiedOwedMicroUsd: summary.unifiedOwedMicroUsd };
        }
      }
      const owed = fee.unifiedOwedMicroUsd ? ` ${feeDollars(fee.unifiedOwedMicroUsd, 6)}` : '';
      return new PredictionOrderError(
        `You owe${owed || ' unpaid'} SOR trading fees. Settle them to keep trading.`,
        'FEE_SETTLEMENT_REQUIRED',
        fee,
      );
    }
    const venue = block.venue ?? venueOfAsset(block.assetKey) ?? (isFeeVenue(fallback) ? fallback : undefined);
    let fee: FeeBlock = { ...block, venue };
    // A buy that waited on setup ends with the code alone: read what's owed.
    if (venue && (fee.owedRaw === undefined || fee.thresholdRaw === undefined)) {
      const summary = await this.predictionFees(accountId).catch(() => undefined);
      const row = summary?.venues.find((v) => v.venue === venue);
      if (row) fee = { ...fee, assetKey: row.assetKey, owedRaw: row.owedRaw, thresholdRaw: row.thresholdRaw };
    } else if (!venue && fee.owedRaw === undefined) {
      const summary = await this.predictionFees(accountId).catch(() => undefined);
      if (summary?.unifiedOwedMicroUsd && BigInt(summary.unifiedOwedMicroUsd) > 0n) {
        fee = { unified: true, unifiedOwedMicroUsd: summary.unifiedOwedMicroUsd };
        return new PredictionOrderError(
          `You owe ${feeDollars(summary.unifiedOwedMicroUsd, 6)} in SOR trading fees. Settle them to keep trading.`,
          'FEE_SETTLEMENT_REQUIRED',
          fee,
        );
      }
    }
    const owed = venue && fee.owedRaw ? ` ${feeDollars(fee.owedRaw, FEE_RAILS[venue].decimals)}` : '';
    const where = venue ? ` on ${FEE_RAILS[venue].network}` : '';
    return new PredictionOrderError(
      `You owe${owed || ' unpaid'} trading fees${where}. Settle them to keep buying.`,
      'FEE_SETTLEMENT_REQUIRED',
      fee,
    );
  }

  /** Orders started for review: Kairos holds each at its signature until the user confirms it. */
  private readonly pendingOrders = new Map<string, PendingOrder>();

  /**
   * Starts an order without signing anything and returns the fee Kairos quotes for it. A buy over the
   * fee threshold is refused here, before the user confirms anything.
   */
  async predictionQuoteOrder(accountId: string, params: OrderParams): Promise<OrderQuote> {
    const market = await this.predictionMarket(params.marketId);
    const { order, token } = await this.buildOrder(accountId, market, params);
    if (params.side === 'buy' && params.maxSpend !== undefined) {
      const price = Number(params.price);
      const fee = market.fee?.kind === 'curve' ? feePerShare(market.fee, price) : 0;
      if (Number(params.size) * (price + fee) > params.maxSpend + 1e-6) {
        throw new Error('This order exceeds your spending limit. Review an updated trade.');
      }
    }
    try {
      return await this.quoteOrder(accountId, market, order, token.tokenId, false);
    } catch (e) {
      throw await this.explainOrderError(accountId, market, e);
    }
  }

  private async quoteOrder(
    accountId: string,
    market: MarketDetail,
    order: OrderInput,
    tokenId: string,
    staleRetried: boolean,
  ): Promise<OrderQuote> {
    const acct = await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    // Each quote is its own order: one that went stale never placed anything, so its id is not reused.
    const fresh: OrderInput = { ...order, clientOrderId: orderId() };
    const step = await kairos.startAction(cfg, acct.evmAddress, { type: 'order', ...fresh }, this.fetchFn);
    if (step.status === 'failed') throw new kairos.ActionFailedError(step);
    if (step.status !== 'needs_signature' || !step.id) throw new Error('Kairos did not return an order to review.');
    for (const [id, p] of this.pendingOrders) if (p.expiresAtMs <= Date.now() && !p.running) this.pendingOrders.delete(id);
    const id = randomId();
    const pending: PendingOrder = {
      accountId,
      executionUrl: cfg.executionUrl,
      market,
      order: fresh,
      tokenId,
      step,
      shownFee: stepFee(step),
      expiresAtMs: Math.min(step.expiresAtMs ?? Infinity, Date.now() + 10 * 60_000),
      staleRetried,
    };
    this.pendingOrders.set(id, pending);
    return this.orderQuote(id, pending);
  }

  private orderQuote(id: string, p: PendingOrder): OrderQuote {
    const primaryType = stepPrimaryType(p.step);
    return {
      id,
      venue: p.market.venue,
      estimatedFee: p.shownFee,
      setupFirst: !p.shownFee && !ROUTED_ORDER_SIGNATURES.has(primaryType),
      ...(p.market.venue === 'hyperliquid' && primaryType === HL_UNIFIED ? { unifiedRequired: true } : {}),
      expiresAtMs: p.expiresAtMs,
    };
  }

  /**
   * Signs and places a quoted order, at the fee the user saw (`shownFee`, as the review displayed it).
   * Returns `review` instead of signing when the fee to sign isn't that one: the order reached its fee
   * only after setup, or the quote went stale or expired and was renewed (once) with a new fee.
   */
  async predictionConfirmOrder(
    accountId: string,
    id: string,
    shownFee?: EstimatedFee | null,
    approveUnified = false,
  ): Promise<OrderConfirmation> {
    const cfg = await this.kairosConfig();
    const p = this.pendingOrders.get(id);
    if (!p || p.accountId !== accountId || p.executionUrl !== cfg.executionUrl || p.running) {
      throw new Error('This order review is no longer valid. Review the order again.');
    }
    const requote = async (reason: 'stale' | 'expired'): Promise<OrderConfirmation> => {
      this.pendingOrders.delete(id);
      const quote = await this.quoteOrder(accountId, p.market, p.order, p.tokenId, p.staleRetried || reason === 'stale');
      return { kind: 'review', quote, reason };
    };
    // Chrome sends an omitted fee as null when the HL approval follows it in the argument array.
    if (!sameEstimatedFee(shownFee ?? undefined, p.shownFee))
      return { kind: 'review', quote: this.orderQuote(id, p), reason: 'fee-changed' };
    if (p.expiresAtMs <= Date.now()) {
      try {
        return await requote('expired');
      } catch (e) {
        throw await this.explainOrderError(accountId, p.market, e);
      }
    }
    p.running = true;
    let signed = false;
    let review: Step | undefined;
    let reviewUnified = false;
    try {
      const result = await this.runPredictionAction<OrderResult>(accountId, { type: 'order', ...p.order }, p.tokenId, undefined, {
        initialStep: p.step,
        approveUnifiedOrder: (step) => {
          if (p.market.venue !== 'hyperliquid' || p.unifiedUsed)
            throw new UnsafeSigningRequestError('unexpected or duplicate HL account mode change');
          // An approval never follows a later step or a replacement order.
          if (approveUnified !== true || step !== p.step) {
            review = step;
            reviewUnified = true;
            throw new OrderReviewNeeded();
          }
          p.unifiedUsed = true;
        },
        onOrderSigned: () => (signed = true),
        approveFee: (step) => {
          const fee = stepFee(step);
          if (fee && !sameEstimatedFee(fee, p.shownFee)) {
            review = step;
            throw new OrderReviewNeeded();
          }
        },
      });
      this.pendingOrders.delete(id);
      if (isUnconfirmedOrder(result))
        throw new PredictionOrderError('The order outcome is unconfirmed.', 'ORDER_OUTCOME_UNKNOWN');
      return { kind: 'done', result };
    } catch (e) {
      if (e instanceof OrderReviewNeeded && review) {
        // Kairos is holding the order at this signature; the next confirm resumes right here.
        p.step = review;
        if (!reviewUnified) p.shownFee = stepFee(review);
        p.running = false;
        return { kind: 'review', quote: this.orderQuote(id, p), reason: reviewUnified ? 'unified' : 'fee-changed' };
      }
      this.pendingOrders.delete(id);
      if (p.market.venue === 'hyperliquid' && e instanceof RequestTimeoutError) {
        throw new PredictionOrderError('Kairos timed out. HL setup or the order may have gone through.', 'ORDER_OUTCOME_UNKNOWN');
      }
      if (isFeeQuoteStale(e)) {
        // Nothing was placed. Renew the quote once and show it; a second stale answer is the user's call.
        if (p.staleRetried) {
          throw new Error(
            'The fee changed again before the order was placed. Nothing was placed; review the order again in a moment.',
            {
              cause: e,
            },
          );
        }
        try {
          return await requote('stale');
        } catch (again) {
          throw await this.explainOrderError(accountId, p.market, again);
        }
      }
      if (
        !feeBlockOf(e) &&
        (venueErrorCode(e) === 'ORDER_OUTCOME_UNKNOWN' || (signed && classifyLegError(e, true) !== 'nothing'))
      ) {
        throw new PredictionOrderError((e as Error).message, 'ORDER_OUTCOME_UNKNOWN');
      }
      throw await this.explainOrderError(accountId, p.market, e);
    }
  }

  /** Drops a quoted order the user backed out of. Kairos expires the action on its own. */
  async predictionDiscardOrder(accountId: string, id: string): Promise<void> {
    const p = this.pendingOrders.get(id);
    if (p && p.accountId === accountId && !p.running) this.pendingOrders.delete(id);
  }

  private async resolveRoutedBuy(req: RoutedBuyRequest, canonical = false) {
    if (!req.legs.length) throw new Error('Nothing to buy');
    if (!(req.maxPrice > 0 && req.maxPrice <= 1)) throw new Error('Invalid price limit');
    if (!Number.isFinite(req.shares) || req.shares <= 0) throw new Error('Enter a number of shares');
    if (
      req.slippageCents !== undefined &&
      (!Number.isInteger(req.slippageCents) || req.slippageCents < 1 || req.slippageCents > 99)
    ) {
      throw new Error('Price movement must be between 1¢ and 99¢.');
    }
    if (req.maxSpend !== undefined && (!Number.isFinite(req.maxSpend) || req.maxSpend <= 0))
      throw new Error('Invalid spending limit');
    const primary = await this.predictionMarket(req.marketId);
    const primaryToken = primary.tokens.find((t) => t.outcome.toLowerCase() === req.outcome.toLowerCase());
    if (!primaryToken) throw new Error(`Unknown outcome ${req.outcome}`);
    const link =
      canonical || req.legs.length > 1 || req.legs[0].key !== req.marketId ? await this.predictionLink(req.marketId) : undefined;
    const side = STAGING_BUILD
      ? linkedListing(link, primary)
      : (link?.markets.find((m) => m.key === primary.marketId) ?? link?.markets.find((m) => m.venue === primary.venue));
    const sideOf = side && linkSide(side, primaryToken.tokenId);

    // Each leg: the venue's own market and outcome name for the same side, matched by token id.
    const legs = await Promise.all(
      req.legs.map(async (l) => {
        if (!(l.price > 0 && l.price < 1) || !(l.size > 0)) throw new Error('Invalid leg in the plan');
        if (l.price > req.maxPrice + 1e-9) throw new Error('A leg is priced above your limit');
        if (l.key === primary.marketId || (STAGING_BUILD && l.key === req.marketId))
          return { ...l, market: primary, token: primaryToken };
        const linked = link?.markets.find((m) => m.key === l.key);
        if (!linked || !sideOf) throw new Error('That market is no longer linked to this one');
        const market = await this.predictionMarket(l.key);
        const tokenId = sideOf === 'yes' ? linked.tokenYes : linked.tokenNo;
        const token = market.tokens.find((t) => t.tokenId === tokenId);
        if (!token) throw new Error(`${VENUE_INFO[market.venue].name} doesn't list this outcome`);
        return { ...l, market, token };
      }),
    );
    const orderRef = (m: MarketDetail) =>
      m.venue === 'polymarket' ? `polymarket:${m.conditionId}` : `${m.venue}:${m.venueMarketId}`;
    const routeMarkets = legs.map((l) => ({ key: l.key, market: l.market, token: l.token }));
    if (canonical && link && sideOf) {
      const others = link.markets.filter((m) => !routeMarkets.some((l) => l.market.venue === m.venue));
      const results = await Promise.allSettled(
        others.map(async (linked) => {
          const market = await this.predictionMarket(linked.key);
          const token = market.tokens.find((t) => t.tokenId === (sideOf === 'yes' ? linked.tokenYes : linked.tokenNo));
          return token && { key: linked.key, market, token };
        }),
      );
      for (const result of results) if (result.status === 'fulfilled' && result.value) routeMarkets.push(result.value);
    }
    const spendCap = req.maxSpend ?? legs.reduce((s, l) => s + l.price * l.size, 0) * 1.01 + 0.01;
    const sharesCap = legs.reduce((s, l) => s + l.size, 0) * 1.02 + 0.01;
    const ctx: RouteContext = {
      markets: routeMarkets.map((l) => ({
        venue: l.market.venue,
        market: orderRef(l.market),
        tokenId: l.token.tokenId,
        outcome: l.token.outcome,
        fee: l.market.fee,
      })),
      maxPrice: req.maxPrice,
      maxSpend: spendCap,
      maxShares: sharesCap,
    };
    const action: Extract<Action, { type: 'routedOrder' }> = {
      type: 'routedOrder',
      market: orderRef(primary),
      outcome: canonical && sideOf ? (sideOf === 'yes' ? 'Yes' : 'No') : primaryToken.outcome,
      size: String(floorTo(req.shares, 0.01)),
      maxPrice: String(Math.min(1, Math.ceil(req.maxPrice * 1_000_000) / 1_000_000)),
      slippageCents: req.slippageCents,
      timeInForce: 'FAK',
      clientOrderId: orderId(),
    };
    return { legs, routeMarkets, ctx, action, linked: !!sideOf };
  }

  private readonly pendingRoutes = new Map<
    string,
    {
      accountId: string;
      executionUrl: string;
      expiresAtMs: number;
      partnerId: string;
      step: Step;
      legs: Awaited<ReturnType<WalletService['resolveRoutedBuy']>>['routeMarkets'];
      action: Extract<Action, { type: 'routedOrder' }>;
      ctx: RouteContext;
      plan: string;
    }
  >();

  private readonly busyBridges = new Set<string>();

  /** Only explicit confirmation may commit a leg or send an actionable wallet transaction. */
  async predictionAutoBridge(
    accountId: string,
    marketId: string,
    command: bridge.BridgeCommand,
  ): Promise<bridge.BridgeView | null> {
    if (!STAGING_BUILD) throw new Error('Auto-bridge is available in the staging wallet only.');
    const cfg = await this.kairosConfig(),
      acct = await this.predictionAccount(accountId);
    const wallet = acct.evmAddress.toLowerCase();
    const scope = 'autoBridge:' + bridge.digest([cfg.executionUrl, cfg.partnerId, accountId, wallet, marketId]);
    const indicative = command.kind === 'indicative';
    if (!indicative && this.busyBridges.has(scope)) throw new Error('A route request is already in progress.');
    if (!indicative) this.busyBridges.add(scope);
    let dispatched = false;
    try {
      let saved = await this.store.get<bridge.BridgeRecord>(scope);
      if (command.kind === 'dismiss') {
        if (saved?.attempted && !saved.finished) throw new Error('Check the pending route before starting another.');
        await this.store.remove(scope);
        return null;
      }
      if (!saved && command.kind === 'resume') return null;
      if (saved && 'input' in command) throw new Error('Resume the existing route first.');
      const input = 'input' in command ? command.input : saved?.body;
      if (!input) throw new Error('Review a new route.');
      const { size, maxPrice } = bridge.validateInput(input);
      const shares = Number(size),
        price = Number(maxPrice),
        outcome = saved?.outcome ?? input.outcome;
      const { ctx, action, linked, legs } = await this.resolveRoutedBuy(
        {
          marketId,
          outcome,
          shares,
          maxPrice: price,
          maxSpend: price * shares,
          legs: [{ key: marketId, price: Math.min(price, 0.999999), size: shares }],
        },
        true,
      );
      if (command.kind !== 'resume' && legs[0].market.status !== 'open') throw new Error('This market is closed for trading.');
      if (!linked) throw new Error('Refresh this market to verify the matched outcome.');
      const quote = { market: action.market, outcome: action.outcome, size, maxPrice, funding: input.funding };
      if (command.kind === 'quote' || indicative) {
        // Typing must never initiate a login signature, reserve collateral or materialize a plan.
        const session = indicative ? await this.kairosCredentials(cfg, wallet) : undefined;
        if (indicative && (!session || Date.parse(session.expiresAt) <= Date.now() + 60000)) return null;
        const route = session
          ? await kairos.previewRoute(cfg, wallet, session.token, quote, this.fetchFn)
          : await this.predictionRouteQuote(accountId, quote);
        bridge.validateQuote(route, input, ctx);
        return { route, outcome, body: quote, canDismiss: true, destinations: [] };
      }
      if (!saved) {
        if (command.kind !== 'prepare') throw new Error('Review a new route.');
        saved = {
          body: {
            ...quote,
            wallet,
            tradeSubmitBefore: wholeSecond(Date.now() + 240000)
              .toISOString()
              .replace('.000Z', 'Z'),
          },
          key: crypto.randomUUID(),
          outcome,
          pins: [],
          attempted: false,
          txs: {},
        };
        await this.store.set(scope, saved);
      }
      const record = saved;
      bridge.check(
        record.body.market === action.market && record.body.outcome === action.outcome && record.body.wallet === wallet,
        'market mapping changed',
      );
      const sdk = this.predictionSdkContext(accountId, cfg);
      const polygon =
        ctx.markets.some((m) => m.venue === 'polymarket') || input.funding.some((f) => f.sourceChainId === '137')
          ? await this.tradingWalletOf(cfg, wallet)
          : wallet;
      const refresh = async () => {
        const result = await sdk.request<bridge.BridgeRoute>(wallet, 'POST', '/v3/trade-plans/routed', {
          headers: { 'idempotency-key': record.key },
          body: record.body,
        });
        const view = bridge.reviewRoute(record, result, ctx, cfg.partnerId, polygon);
        record.finished = record.attempted && view.canDismiss;
        await this.store.set(scope, record);
        return view;
      };
      const view = await refresh();
      if (command.kind !== 'confirm') return view;
      bridge.check(view.review && view.review === command.review, 'route changed, refresh and review it again');
      record.attempted = true;
      record.finished = false;
      await this.store.set(scope, record);
      const client = new TradePlansClient(sdk);
      for (const { plan: p } of view.prepared!.legs) {
        if (!p || !bridge.canAdvance(p)) continue;
        await this.rememberPredictionActivity(accountId, cfg, {
          id: p.id,
          kind: 'funded-buy',
          market: p.order.market,
          createdAt: Date.now(),
        });
        if (!p.execution.committed) {
          const answers = [];
          for (const r of p.requests.filter((r) => r.actionable && r.kind === 'signature')) {
            const td = bridge.documentOf(r);
            const types = { ...td.types };
            delete types.EIP712Domain;
            const signature = await evm.signTypedData(this.evmKey(acct), { ...td, types } as unknown as Parameters<
              typeof evm.signTypedData
            >[1]);
            answers.push({ kind: 'signature' as const, requestId: r.id, signature });
          }
          if (Date.now() >= Date.parse(p.executeBefore)) throw new Error('This funding quote expired. Refresh the route.');
          dispatched = true;
          await client.execute(p.id, wallet, p.planHash, answers);
          continue;
        }
        // One transaction per review. A lost RPC or report response can only re-report its original hash.
        const r = p.requests.find((r) => r.actionable && r.kind === 'transaction')!;
        const f = String(r.purpose) === 'second_funding' ? p.secondFunding! : p.funding!;
        const network = await this.feeNetwork(f.sourceChainId === '56' ? 'predictfun' : 'polymarket');
        const rpc = evm.publicClient(network);
        const key = p.id + '/' + r.id;
        let hash = record.txs[key];
        if ((await rpc.getChainId()) !== Number(f.sourceChainId)) throw new Error('Wrong funding network.');
        if (!hash) {
          const tx = bridge.fundingTx(r);
          if ((await rpc.getTransactionCount({ address: wallet as Hex, blockTag: 'pending' })) !== tx.nonce)
            throw new Error('Funding nonce changed. Check your pending transactions.');
          const raw = await evm.signTransaction(network, this.evmKey(acct), tx);
          hash = keccak256(raw);
          record.txs[key] = hash;
          await this.store.set(scope, record);
          if (!(Date.now() < Date.parse(f.fundingSubmitBefore))) throw new Error('Funding deadline passed.');
          await rpc.sendRawTransaction({ serializedTransaction: raw });
        } else if (!(await evm.txKnown(network, hash)))
          throw new Error('Submission uncertain. Check transaction ' + hash + ' before continuing.');
        const report = {
          requestId: r.id,
          requestHash: r.requestHash,
          providerRequestId: r.externalSubmission!.requestId,
          transactionHash: hash,
        };
        dispatched = true;
        await client.report(p.id, wallet, p.planHash, [report]);
      }
      return await refresh();
    } finally {
      if (!indicative) this.busyBridges.delete(scope);
      if (dispatched) this.payFeesAfterTrade(accountId);
    }
  }

  /**
   * Dry-run prediction-market smart order route preview (`POST /v3/wallets/{address}/route-quote`),
   * including any Enterprise SOR fee and benchmark-savings estimate (`sorFeeEstimate`).
   */
  async predictionRouteQuote(accountId: string, input: WalletRouteQuoteInput): Promise<WalletRoute> {
    const route = await this.kairosRead<WalletRoute | undefined>(accountId, undefined, (cfg, wallet, token) =>
      kairos.previewRoute(cfg, wallet, token, input, this.fetchFn),
    );
    if (!route) throw new PredictionNotSetUp();
    if (route.sorFeeEstimate !== undefined && route.sorFeeEstimate !== null) {
      const parsed = parseSorFeeEstimate(route.sorFeeEstimate);
      if (!parsed) throw new UnsafeSigningRequestError('Kairos sent a SOR fee estimate the wallet cannot read');
      return { ...route, sorFeeEstimate: parsed };
    }
    return route;
  }

  private async resolveRoutedSell(req: RoutedSellRequest) {
    if (!req.legs.length) throw new Error('Nothing to sell');
    if (!Number.isFinite(req.shares) || req.shares <= 0) throw new Error('Enter a number of shares');
    if (req.minPrice !== undefined && !(req.minPrice >= 0 && req.minPrice <= 1)) throw new Error('Invalid price floor');
    if (
      req.slippageCents !== undefined &&
      (!Number.isInteger(req.slippageCents) || req.slippageCents < 1 || req.slippageCents > 99)
    ) {
      throw new Error('Price movement must be between 1¢ and 99¢.');
    }
    const primary = await this.predictionMarket(req.marketId);
    const primaryToken = primary.tokens.find((t) => t.outcome.toLowerCase() === req.outcome.toLowerCase());
    if (!primaryToken) throw new Error(`Unknown outcome ${req.outcome}`);
    const link = await this.predictionLink(req.marketId);
    const side = STAGING_BUILD
      ? linkedListing(link, primary)
      : (link?.markets.find((m) => m.key === primary.marketId) ?? link?.markets.find((m) => m.venue === primary.venue));
    const sideOf = side && linkSide(side, primaryToken.tokenId);

    const legs = await Promise.all(
      req.legs.map(async (l) => {
        if (!(l.price > 0 && l.price < 1) || !(l.size > 0)) throw new Error('Invalid leg in the plan');
        if (l.key === primary.marketId || (STAGING_BUILD && l.key === req.marketId))
          return { ...l, market: primary, token: primaryToken };
        const linked = link?.markets.find((m) => m.key === l.key);
        if (!linked || !sideOf) throw new Error('That market is no longer linked to this one');
        const market = await this.predictionMarket(l.key);
        const tokenId = sideOf === 'yes' ? linked.tokenYes : linked.tokenNo;
        const token = market.tokens.find((t) => t.tokenId === tokenId);
        if (!token) throw new Error(`${VENUE_INFO[market.venue].name} doesn't list this outcome`);
        return { ...l, market, token };
      }),
    );
    const orderRef = (m: MarketDetail) =>
      m.venue === 'polymarket' ? `polymarket:${m.conditionId}` : `${m.venue}:${m.venueMarketId}`;
    const routeMarkets = legs.map((l) => ({ key: l.key, market: l.market, token: l.token }));
    if (link && sideOf) {
      const others = link.markets.filter((m) => !routeMarkets.some((l) => l.market.venue === m.venue));
      const results = await Promise.allSettled(
        others.map(async (linked) => {
          const market = await this.predictionMarket(linked.key);
          const token = market.tokens.find((t) => t.tokenId === (sideOf === 'yes' ? linked.tokenYes : linked.tokenNo));
          return token && { key: linked.key, market, token };
        }),
      );
      for (const result of results) if (result.status === 'fulfilled' && result.value) routeMarkets.push(result.value);
    }
    // The ticket supplies gross venue limits. Kairos applies the sell floor after venue fees.
    const netFloor = req.minPrice ?? Math.min(...legs.map((l) => l.price - feePerShare(l.market.fee, l.price)));
    if (!(netFloor >= 0 && netFloor <= 1)) throw new Error('Invalid net sell floor');
    // Remove binary noise at exact millionths (e.g. 7¢ less 2% scales to 68600.00000000001).
    const minFloor = Math.ceil(netFloor * 1_000_000 - 1e-9) / 1_000_000;
    const sharesCap = req.shares;
    const ctx: RouteContext = {
      side: 'sell',
      markets: routeMarkets.map((l) => ({
        venue: l.market.venue,
        market: orderRef(l.market),
        tokenId: l.token.tokenId,
        outcome: l.token.outcome,
        fee: l.market.fee,
      })),
      maxPrice: 1,
      minPrice: minFloor,
      maxSpend: Number.POSITIVE_INFINITY,
      maxShares: sharesCap,
    };
    const action: Extract<Action, { type: 'routedOrder' }> = {
      type: 'routedOrder',
      market: orderRef(primary),
      outcome: sideOf ? (sideOf === 'yes' ? 'Yes' : 'No') : primaryToken.outcome,
      side: 'sell',
      size: String(floorTo(req.shares, 0.01)),
      ...(minFloor > 0 ? { maxPrice: String(minFloor) } : {}),
      slippageCents: req.slippageCents,
      timeInForce: 'FAK',
      clientOrderId: orderId(),
    };
    return { legs, routeMarkets, ctx, action, linked: !!sideOf };
  }

  /** Starts a Kairos buy route without signing anything. A separate call authorizes this exact plan. */
  async predictionPrepareRoutedBuy(accountId: string, req: RoutedBuyRequest): Promise<PreparedRoute> {
    const cfg = await this.kairosConfig();
    if (!STAGING_BUILD && this.routedOrderOff.has(cfg.executionUrl))
      return { kind: 'wallet', note: 'This Kairos node has routing turned off.' };
    const acct = await this.predictionAccount(accountId);
    const { routeMarkets, linked, ctx, action } = await this.resolveRoutedBuy(req, true);
    if (!linked && STAGING_BUILD) throw new Error('This market is no longer linked. Refresh before routing.');
    if (!linked) return { kind: 'wallet' };
    return this.prepareRoutedAction(accountId, cfg, acct.evmAddress, routeMarkets, ctx, action);
  }

  /** Starts a Kairos sell route (`side: 'sell'`) without signing anything. A separate call authorizes this exact plan. */
  async predictionPrepareRoutedSell(accountId: string, req: RoutedSellRequest): Promise<PreparedRoute> {
    const cfg = await this.kairosConfig();
    if (!STAGING_BUILD && this.routedOrderOff.has(cfg.executionUrl))
      return { kind: 'wallet', note: 'This Kairos node has routing turned off.' };
    const acct = await this.predictionAccount(accountId);
    const { routeMarkets, linked, ctx, action } = await this.resolveRoutedSell(req);
    if (!linked && STAGING_BUILD) throw new Error('This market is no longer linked. Refresh before routing.');
    if (!linked) return { kind: 'wallet' };
    return this.prepareRoutedAction(accountId, cfg, acct.evmAddress, routeMarkets, ctx, action);
  }

  // Some nodes report a fee refusal inside a failed leg, without a top-level 409.
  private routeExecution(accountId: string, result: RoutedOrderResult, legs: Parameters<typeof toRouteExecution>[1]) {
    const execution = toRouteExecution(result, legs);
    if (STAGING_BUILD) {
      for (const leg of execution.legs) {
        if (leg.errorCode !== 'FEE_SETTLEMENT_REQUIRED' && !/unpaid (?:SOR )?trading fees must be settled/i.test(leg.error ?? ''))
          continue;
        if (!this.feeWatches.has(accountId) || this.feeWatches.get(accountId)?.wake) this.payFeesAfterTrade(accountId);
        leg.errorCode = 'FEE_SETTLEMENT_REQUIRED';
        leg.error = 'Unpaid fees blocked this order. The wallet checks payment automatically.';
      }
    }
    return execution;
  }

  private async prepareRoutedAction(
    accountId: string,
    cfg: KairosConfig,
    wallet: string,
    routeMarkets: Awaited<ReturnType<WalletService['resolveRoutedBuy']>>['routeMarkets'],
    ctx: RouteContext,
    action: Extract<Action, { type: 'routedOrder' }>,
  ): Promise<PreparedRoute> {
    let step: Step;
    try {
      step = await kairos.startAction(cfg, wallet, action, this.fetchFn);
    } catch (err) {
      const block = feeBlockOf(err);
      if (block) throw await this.feeBlocked(accountId, undefined, block);
      if (STAGING_BUILD || !routedOrderUnavailable(err)) throw err;
      if ((err as HttpError).status === 403 || (err as HttpError).status === 404) this.routedOrderOff.add(cfg.executionUrl);
      const notes = ((err as HttpError).body as { route?: { notes?: unknown } } | undefined)?.route?.notes;
      return {
        kind: 'wallet',
        note: (err as Error).message,
        notes: Array.isArray(notes) ? notes.filter((note): note is string => typeof note === 'string') : undefined,
      };
    }
    if (step.status === 'failed') {
      const result = step.result as RoutedOrderResult | null;
      if (result?.routed && Array.isArray(result.legs)) {
        return { kind: 'failed', execution: this.routeExecution(accountId, result, routeMarkets) };
      }
    }
    if (step.status === 'failed' || step.status === 'done') throw new kairos.ActionFailedError(step);
    const progress: RouteProgress = { signed: new Set() };
    verifyRoutePlan(step.route, { route: ctx, progress });
    let route = step.route!;
    if (STAGING_BUILD && (route.feeBillingMode !== 'sor_active' || route.sorFeeEstimate?.benchmarkKind !== 'second_best_venue')) {
      throw new Error('The active second-best venue fee is missing. Refresh the route or check the staging schedule.');
    }
    if (route.feeBillingMode === 'sor_active' || route.sorFeeEstimate?.billingMode === 'sor_active') {
      if (
        route.feeBillingMode !== 'sor_active' ||
        route.feeBillingScope !== 'route_parent' ||
        !route.routeOrderId ||
        route.sorFeeEstimate?.billingMode !== 'sor_active' ||
        route.sorFeeEstimate.isEstimate !== true
      ) {
        throw new UnsafeSigningRequestError('incomplete Enterprise SOR fee details');
      }
    }
    if (route.sorFeeEstimate !== undefined && route.sorFeeEstimate !== null) {
      const parsed = parseSorFeeEstimate(route.sorFeeEstimate);
      if (!parsed) throw new UnsafeSigningRequestError('Kairos sent a SOR fee estimate the wallet cannot read');
      route = { ...route, sorFeeEstimate: parsed };
    }
    // A step prices only its own leg. Never present it as a multi-leg total or add it to SOR.
    const estimatedFee = !route.sorFeeEstimate && route.legs.length === 1 ? stepFee(step) : undefined;
    const expiresAtMs = Math.min(step.expiresAtMs ?? Infinity, Date.now() + 60_000);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now() || !step.id) throw new Error('This route has expired.');
    for (const [id, pending] of this.pendingRoutes) if (pending.expiresAtMs <= Date.now()) this.pendingRoutes.delete(id);
    const id = randomId();
    this.pendingRoutes.set(id, {
      partnerId: cfg.partnerId,
      accountId,
      executionUrl: cfg.executionUrl,
      expiresAtMs,
      step,
      legs: routeMarkets,
      action,
      ctx,
      plan: progress.plan!,
    });
    return { kind: 'kairos', id, expiresAtMs, route, estimatedFee };
  }

  async predictionExecuteRoutedBuy(accountId: string, id: string): Promise<RouteExecution> {
    return this.executePreparedRoute(accountId, id, 'buy');
  }

  async predictionExecuteRoutedSell(accountId: string, id: string): Promise<RouteExecution> {
    return this.executePreparedRoute(accountId, id, 'sell');
  }

  private async executePreparedRoute(accountId: string, id: string, side: 'buy' | 'sell'): Promise<RouteExecution> {
    const pending = this.pendingRoutes.get(id);
    if (!pending || pending.accountId !== accountId || pending.expiresAtMs <= Date.now()) {
      throw new Error(`Refresh the expired route before ${side === 'sell' ? 'selling' : 'buying'}.`);
    }
    if ((pending.ctx.side ?? 'buy') !== side) {
      throw new Error('This prepared route is for a different trade side.');
    }
    this.pendingRoutes.delete(id);
    const current = await this.kairosConfig();
    if (current.executionUrl !== pending.executionUrl || current.partnerId !== pending.partnerId)
      throw new Error('The Kairos environment changed. Review a new route.');
    const progress: RouteProgress = { signed: new Set(), plan: pending.plan };
    try {
      const result = await this.runPredictionAction<RoutedOrderResult>(accountId, pending.action, undefined, {
        ctx: pending.ctx,
        progress,
        initialStep: pending.step,
      });
      return this.routeExecution(accountId, result, pending.legs);
    } catch (err) {
      const result = err instanceof kairos.ActionFailedError ? (err.step.result as RoutedOrderResult | null) : null;
      if (result?.routed && Array.isArray(result.legs)) return this.routeExecution(accountId, result, pending.legs);
      const block = feeBlockOf(err);
      if (block && !progress.signed.size) throw await this.feeBlocked(accountId, undefined, block);
      // An earlier leg may be live even when this one was refused for fees.
      if (progress.signed.size && (block || classifyLegError(err, true) !== 'nothing')) {
        throw new Error(`${(err as Error).message} Check your orders before ${side === 'sell' ? 'selling' : 'buying'} again.`, {
          cause: err,
        });
      }
      throw err;
    }
  }

  /** Runs a locally reviewed market buy. The wallet-only path signs each displayed leg at its reviewed size. */
  async predictionRoutedBuy(accountId: string, req: RoutedBuyRequest, walletOnly = false): Promise<RouteExecution> {
    const cfg = await this.kairosConfig();
    const { legs, ctx, action } = await this.resolveRoutedBuy(req);
    if (walletOnly && req.maxSpend !== undefined) {
      const maxCost = legs.reduce((sum, leg) => {
        const fee = leg.market.fee?.kind === 'curve' ? feePerShare(leg.market.fee, leg.price) : 0;
        return sum + leg.size * (leg.price + fee);
      }, 0);
      if (maxCost > req.maxSpend + 1e-6) throw new Error('This route exceeds your spending limit. Review an updated trade.');
    }

    // Kairos' routedOrder: one action, its own plan, every leg bounded by the user's.
    if (!walletOnly && legs.length > 1 && !this.routedOrderOff.has(cfg.executionUrl)) {
      const progress: RouteProgress = { signed: new Set() };
      let signedAny = false;
      try {
        const result = await this.runPredictionAction<RoutedOrderResult>(accountId, action, undefined, {
          ctx,
          progress,
          onStep: () => (signedAny = true),
        });
        return this.routeExecution(accountId, result, legs);
      } catch (e) {
        const result = e instanceof kairos.ActionFailedError ? (e.step.result as RoutedOrderResult | null) : null;
        if (result?.routed && Array.isArray(result.legs)) return this.routeExecution(accountId, result, legs);
        if (progress.signed.size && (feeBlockOf(e) || classifyLegError(e, true) !== 'nothing')) {
          throw new PredictionOrderError((e as Error).message, 'ORDER_OUTCOME_UNKNOWN');
        }
        const block = feeBlockOf(e);
        if (block && !progress.signed.size) throw await this.feeBlocked(accountId, undefined, block);
        // Refused before anything was signed: route it here instead.
        if (signedAny || !routedOrderUnavailable(e)) throw e;
        if ((e as HttpError).status === 403 || (e as HttpError).status === 404) this.routedOrderOff.add(cfg.executionUrl);
      }
    }

    // The wallet routes it: one FAK order per venue, cheapest first.
    const results: RouteLegResult[] = [];
    const feeBlocks: { venue: Venue; block: FeeBlock }[] = [];
    let carry = 0;
    let stop = false;
    for (const [i, l] of legs.entries()) {
      const venue = l.market.venue;
      if (stop) {
        results.push({ venue, key: l.key, size: l.size, status: 'skipped' });
        continue;
      }
      // What an earlier venue didn't fill moves here, as far as this leg's budget allows at its limit.
      // Whole lots only: a Polymarket buy off its lot at this limit is refused outright.
      const lot = buyLot(venue, l.price);
      const size = i > 0 && !walletOnly ? floorTo(l.size + carry, lot) : l.size;
      try {
        const r = await this.placeOrder(accountId, l.market, {
          marketId: l.key,
          outcome: l.token.outcome,
          side: 'buy',
          price: String(Number(l.price.toFixed(6))),
          size: String(size),
          timeInForce: 'FAK',
        });
        const leg = legFromOrder(venue, l.key, size, r);
        results.push(leg);
        if (leg.status === 'unknown') stop = true;
        // A leg still working may fill all of it, so nothing moves on.
        carry = leg.status === 'working' || leg.status === 'unknown' ? 0 : Math.max(0, size - (leg.filled ?? size));
      } catch (e) {
        const kind = classifyLegError(e);
        if (kind === 'refused' && !results.some((r) => r.filled)) throw e;
        results.push({
          venue,
          key: l.key,
          size,
          status: kind === 'nothing' ? 'failed' : 'unknown',
          error: (e as Error).message,
          errorCode: feeBlockOf(e) ? 'FEE_SETTLEMENT_REQUIRED' : venueErrorCode(e),
        });
        if (feeBlockOf(e)) feeBlocks.push({ venue, block: feeBlockOf(e)! });
        if (kind === 'nothing') carry = size;
        else stop = true;
      }
    }
    const filled = results.reduce((s, r) => s + (r.filled ?? 0), 0);
    if (
      !results.some((r) => r.status === 'filled' || r.status === 'partial' || r.status === 'working' || r.status === 'unknown') &&
      !results.some(needsPolymarketReconnect)
    ) {
      // Unpaid fees stopped it: say so, so the screen can offer to settle and retry.
      if (feeBlocks.length) throw await this.feeBlocked(accountId, feeBlocks[0].venue, feeBlocks[0].block);
      throw new Error(`Nothing filled: ${results.map((r) => `${VENUE_INFO[r.venue].name}: ${r.error ?? r.status}`).join('; ')}`);
    }
    return { mode: 'wallet', legs: results, filled, uncertain: results.some((r) => r.status === 'unknown') };
  }

  /** Kairos nodes where routedOrder answered "not enabled": the wallet routes there itself. */
  private readonly routedOrderOff = new Set<string>();

  /** Checks an order against its market and builds what Kairos is asked to place. */
  private async buildOrder(accountId: string, market: MarketDetail, params: OrderParams) {
    if (market.status !== 'open') throw new Error('This market is not open for trading');
    if (market.venue !== 'polymarket') {
      const status = await this.predictionStatus(accountId);
      if (!status.venues?.[market.venue]) throw new Error("This Kairos node doesn't trade this market yet");
    }
    const token = market.tokens.find((t) => t.outcome.toLowerCase() === params.outcome.toLowerCase());
    if (!token) throw new Error(`Unknown outcome ${params.outcome}`);
    const price = Number(params.price);
    const size = Number(params.size);
    if (!(price > 0 && price < 1)) throw new Error('Price must be between 0 and 1');
    const tick = orderTick(market);
    const ticks = price / tick;
    if (Math.abs(ticks - Math.round(ticks)) > 1e-6) throw new Error(`Price must be a multiple of ${tick}`);
    if (!(size > 0)) throw new Error('Enter a number of shares');
    let timeInForce = params.timeInForce ?? 'GTC';
    let priceText = String(params.price);
    if (market.venue === 'hyperliquid') {
      // Kairos places exactly the order the wallet signs, so it refuses what Hyperliquid would round.
      if (!Number.isInteger(size)) throw new Error('Hyperliquid trades whole shares');
      // On the tick (checked above), so this only drops float noise such as 0.7700000000000001.
      priceText = String(Number(price.toFixed(5)));
      // No fill-or-kill there: a market order fills what it can now and cancels the rest.
      if (timeInForce === 'FOK') timeInForce = 'FAK';
      if (timeInForce === 'GTD') throw new Error('Hyperliquid orders stay open until filled or cancelled');
    }
    const order: OrderInput = {
      // A bare condition id is Polymarket on every node; other venues are `venue:market_id`.
      market: market.venue === 'polymarket' ? market.conditionId : `${market.venue}:${market.venueMarketId}`,
      outcome: token.outcome,
      side: params.side,
      price: priceText,
      size: String(params.size),
      timeInForce,
      clientOrderId: orderId(),
    };
    return { order, token };
  }

  /** Places one order as given (no friendly rewording of errors: routing reads their codes). */
  private async placeOrder(accountId: string, market: MarketDetail, params: OrderParams): Promise<OrderResult> {
    const { order, token } = await this.buildOrder(accountId, market, params);
    let signed = false;
    try {
      return await this.runPredictionAction<OrderResult>(accountId, { type: 'order', ...order }, token.tokenId, undefined, {
        onOrderSigned: () => {
          signed = true;
        },
      });
    } catch (error) {
      if (feeBlockOf(error)) throw error;
      if (venueErrorCode(error) === 'ORDER_OUTCOME_UNKNOWN' || (signed && classifyLegError(error, true) !== 'nothing')) {
        throw new PredictionOrderError((error as Error).message, 'ORDER_OUTCOME_UNKNOWN');
      }
      throw error;
    }
  }

  /** USDC on the account's Hyperliquid spot and perps, and on Arbitrum ready to deposit. */
  async hyperliquidBalances(accountId: string): Promise<{ spotUsdc: number; perpsUsdc: number; arbitrumUsdc: number }> {
    const acct = await this.predictionAccount(accountId);
    const arbitrum = VENUE_INFO.hyperliquid.networkId;
    const [hl, onArbitrum] = await Promise.all([
      hyperliquidAccount(acct.evmAddress, this.fetchFn),
      this.getBalance(accountId, arbitrum, { address: ARBITRUM_USDC }).catch(() => 0n),
    ]);
    return { spotUsdc: hl.spotUsdc, perpsUsdc: hl.perpsUsdc, arbitrumUsdc: Number(formatUnits(onArbitrum, 6)) };
  }

  /**
   * Deposits USDC to the account's own Hyperliquid account: a transfer of native USDC on Arbitrum
   * to Hyperliquid's bridge, which credits the sender. Hyperliquid loses deposits under 5 USDC.
   */
  async hyperliquidDeposit(accountId: string, amount: string): Promise<TxRecord> {
    if (!(Number(amount) >= HYPERLIQUID_MIN_DEPOSIT)) {
      throw new Error(`Deposit at least ${HYPERLIQUID_MIN_DEPOSIT} USDC: Hyperliquid loses smaller deposits`);
    }
    const arbitrum = await this.getNetwork(VENUE_INFO.hyperliquid.networkId);
    const usdc = defaultTokens(arbitrum.id).find((t) => sameAddress(t.address, ARBITRUM_USDC));
    if (!usdc) throw new Error('USDC on Arbitrum is not available');
    const params = { accountId, networkId: arbitrum.id, token: usdc, to: HYPERLIQUID_BRIDGE, amount };
    await this.previewSend(params); // balance and gas checks
    const record = await this.send(params);
    const patch = { title: `Deposited ${record.amount} USDC to Hyperliquid`, kind: 'contract' as const };
    await this.updateTx(record.networkId, record.hash, patch);
    return { ...record, ...patch };
  }

  /**
   * Withdraws USDC from the account's Hyperliquid account back to this wallet on Arbitrum. The
   * wallet builds and signs it itself, only from the user's request and only to its own address;
   * Kairos is not involved. Withdrawals leave from perps, so spot USDC (where outcome trading keeps
   * it) is moved to perps first. Hyperliquid takes a 1 USDC fee and pays out in a few minutes.
   */
  async hyperliquidWithdraw(
    accountId: string,
    amount: string,
  ): Promise<{ amount: string; receive: string; destination: string }> {
    const acct = await this.predictionAccount(accountId);
    const pk = this.evmKey(acct);
    const value = Number(hyperliquidUsd(Number(amount)));
    if (!(value > HYPERLIQUID_WITHDRAW_FEE)) {
      throw new Error(
        `Withdraw more than ${HYPERLIQUID_WITHDRAW_FEE} USDC: Hyperliquid takes a ${HYPERLIQUID_WITHDRAW_FEE} USDC fee`,
      );
    }
    const hl = await hyperliquidAccount(acct.evmAddress, this.fetchFn);
    const available = Number(hyperliquidUsd(hl.perpsUsdc + hl.spotUsdc));
    if (value > available) throw new Error(`Only ${available} USDC is free to withdraw on Hyperliquid`);
    const sign = (a: HyperliquidUserAction) => evm.signTypedData(pk, a.typed as never);
    let nonce = Date.now();
    const shortfall = value - hl.perpsUsdc;
    if (shortfall > 0) {
      const move = Math.min(Math.ceil(Math.round(shortfall * 1e6) / 1e4) / 100, Number(hyperliquidUsd(hl.spotUsdc)));
      const transfer = spotToPerpsAction(String(move), nonce++);
      await submitHyperliquidAction(transfer, await sign(transfer), this.fetchFn);
    }
    const withdrawal = withdrawAction(acct.evmAddress, String(value), Math.max(nonce, Date.now()));
    await submitHyperliquidAction(withdrawal, await sign(withdrawal), this.fetchFn);
    return {
      amount: String(value),
      receive: hyperliquidUsd(value - HYPERLIQUID_WITHDRAW_FEE),
      destination: acct.evmAddress,
    };
  }

  async predictionCancel(accountId: string, orderIds: string[] | 'all'): Promise<CancelResult> {
    const action = orderIds === 'all' ? { type: 'cancel' as const, all: true as const } : { type: 'cancel' as const, orderIds };
    if (orderIds !== 'all' && (!orderIds.length || orderIds.length > 100)) throw new Error('Cancel between 1 and 100 orders');
    return this.runPredictionAction<CancelResult>(accountId, action);
  }

  // ---------------------------------------------------------------- perpetual futures (Kairos v3)

  async perpVenues(): Promise<PerpVenueInfo[]> {
    return perps.getPerpVenues(await this.kairosConfig(), this.fetchFn);
  }

  /** No venue (or null, as a left-out argument arrives from the popup) lists every venue. */
  async perpInstruments(venue?: PerpVenue | PerpMarketDataVenue | null): Promise<PerpInstrument[]> {
    return perps.getPerpInstruments(await this.kairosConfig(), { venue: venue ?? undefined, status: 'active' }, this.fetchFn);
  }

  async perpSnapshot(venue: PerpVenue | PerpMarketDataVenue, instrument: string, depth = 15): Promise<PerpSnapshot> {
    return perps.getPerpSnapshot(await this.kairosConfig(), venue, instrument, depth, this.fetchFn);
  }

  async perpCandles(
    venue: PerpVenue | PerpMarketDataVenue,
    instrument: string,
    opts: { interval?: '1m' | '5m' | '15m' | '1h' | '4h' | '1d'; limit?: number } = {},
  ): Promise<PerpCandle[]> {
    return perps.getPerpCandles(await this.kairosConfig(), venue, instrument, opts, this.fetchFn);
  }

  async perpTrades(venue: PerpVenue | PerpMarketDataVenue, instrument: string, limit = 25): Promise<PerpTrade[]> {
    return perps.getPerpTrades(await this.kairosConfig(), venue, instrument, { limit }, this.fetchFn);
  }

  async perpFunding(venue: PerpVenue | PerpMarketDataVenue, instrument: string, limit = 24): Promise<PerpFundingPoint[]> {
    return perps.getPerpFunding(await this.kairosConfig(), venue, instrument, { limit }, this.fetchFn);
  }

  /** Throws `PERPS_NOT_SET_UP` until the venue is enabled: a read never signs, so it can't enable it. */
  async perpPortfolio(accountId: string, venue: PerpVenue = 'hyperliquid_perps'): Promise<PerpPortfolio | null> {
    return this.kairosRead<PerpPortfolio | null>(accountId, null, (cfg, wallet, token) =>
      perps.getPerpPortfolio(cfg, wallet, token, venue, this.fetchFn),
    ).catch((e) => {
      throw perpError(e, venue);
    });
  }

  async perpOrders(accountId: string, venue: PerpVenue = 'hyperliquid_perps', open = false): Promise<PerpOrderRow[]> {
    return this.kairosRead<PerpOrderRow[]>(accountId, [], (cfg, wallet, token) =>
      perps.getPerpOrders(cfg, wallet, token, { venue, open, limit: 50 }, this.fetchFn),
    ).catch((e) => {
      throw perpError(e, venue);
    });
  }

  async perpSetup(accountId: string, venue: PerpVenue): Promise<PerpSetupResult | SetupResult> {
    try {
      if (venue === 'polymarket_perps') {
        return await this.runPredictionAction<PerpSetupResult>(accountId, {
          type: 'perpSetup',
          venue: 'polymarket_perps',
          custody: 'managed',
        });
      }
      return await this.runPredictionAction<SetupResult>(accountId, { type: 'setup', venues: ['hyperliquid'] });
    } catch (e) {
      throw perpError(e, venue);
    }
  }

  /**
   * Runs something the user asked of a perps venue. When Kairos refuses it because the venue isn't
   * enabled for this wallet (never was, or the trading access lapsed), the wallet enables it and
   * asks once more: the refusal comes before anything reaches the venue, so nothing runs twice.
   */
  private async withPerpSetup<R>(accountId: string, venue: PerpVenue, run: () => Promise<R>): Promise<R> {
    try {
      return await run();
    } catch (e) {
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, undefined, block);
      if (!perpNotSetUp(e)) throw perpError(e, venue);
    }
    await this.perpSetup(accountId, venue);
    try {
      return await run();
    } catch (e) {
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, undefined, block);
      throw perpError(e, venue);
    }
  }

  async perpOrder(accountId: string, input: Omit<PerpOrderAction, 'type'>): Promise<PerpOrderResult> {
    // One id for both attempts: an order asked again after enabling the venue is the same order.
    const clientOrderId = input.clientOrderId ?? bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    return this.withPerpSetup(accountId, input.venue, () =>
      this.runPredictionAction<PerpOrderResult>(accountId, {
        type: 'perpOrder',
        ...input,
        clientOrderId,
      }),
    );
  }

  async perpCancel(accountId: string, venue: PerpVenue, clientOrderId: string): Promise<PerpCancelResult> {
    return this.withPerpSetup(accountId, venue, () =>
      this.runPredictionAction<PerpCancelResult>(accountId, {
        type: 'perpCancel',
        venue,
        clientOrderId,
        termsVersion: 1,
      }),
    );
  }

  async perpDeposit(accountId: string, amount: string): Promise<PerpTransfer> {
    return this.withPerpSetup(accountId, 'polymarket_perps', () =>
      this.runPredictionAction<PerpTransfer>(accountId, {
        type: 'perpDeposit',
        venue: 'polymarket_perps',
        amount,
      }),
    );
  }

  async perpWithdraw(accountId: string, amount: string): Promise<PerpTransfer> {
    return this.withPerpSetup(accountId, 'polymarket_perps', () =>
      this.runPredictionAction<PerpTransfer>(accountId, {
        type: 'perpWithdraw',
        venue: 'polymarket_perps',
        amount,
      }),
    );
  }

  async perpTransfer(accountId: string, id: string): Promise<PerpTransfer | null> {
    return this.kairosRead<PerpTransfer | null>(accountId, null, (cfg, wallet, token) =>
      perps.getPerpTransfer(cfg, wallet, token, id, this.fetchFn),
    );
  }

  // ---------------------------------------------------------------- staging cross-venue perps routing

  private readonly pendingPerpRoutes = new Map<
    string,
    {
      accountId: string;
      executionUrl: string;
      expiresAtMs: number;
      step: PerpRouteActionStep;
      verifyCtx: PerpRouteVerifyContext;
    }
  >();

  /** Cross-venue perpetual match groups (`GET /perpetuals/instrument-matches`). */
  async perpInstrumentMatches(baseAsset?: string | null): Promise<PerpInstrumentMatch[]> {
    const cfg = await this.kairosConfig();
    const asset = baseAsset?.trim().toUpperCase() || undefined;
    return this.memo(`perp-matches|${cfg.dataUrl}|${asset ?? ''}`, 60_000, () =>
      perps.getPerpInstrumentMatches(cfg, asset ? { baseAsset: asset } : {}, this.fetchFn),
    );
  }

  /** Read-only cross-venue perpetual price comparison (`POST /v3/wallets/{address}/route-quote`). */
  async perpRouteQuote(accountId: string, input: PerpRouteQuoteInput): Promise<PerpRouteQuoteResponse> {
    const res = await this.kairosRead<PerpRouteQuoteResponse | undefined>(
      accountId,
      undefined,
      (cfg, wallet, token) => perps.previewPerpRoute(cfg, wallet, token, input, this.fetchFn),
      { allowUnsetPrediction: true },
    );
    if (!res) throw new Error('Unable to preview perpetual route right now.');
    return res;
  }

  /** Read-only funded perpetual route preview (`POST /v3/wallets/{address}/perp-routes` with `fundingPreview`, staging only). */
  async perpRouteFundingPreview(
    accountId: string,
    input: {
      asset: string;
      baseQuantity: string;
      maxPricePerBase: string;
      fundingPreview: PerpFundingBudget;
      clientOrderId?: string;
    },
  ): Promise<PerpRouteFundingPreview> {
    const clientOrderId = input.clientOrderId ?? bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    const res = await this.kairosRead(
      accountId,
      undefined,
      (cfg, wallet, token) =>
        perps.startPerpRoute(
          cfg,
          wallet,
          token,
          {
            clientOrderId,
            asset: input.asset,
            baseQuantity: input.baseQuantity,
            maxPricePerBase: input.maxPricePerBase,
            fundingPreview: input.fundingPreview,
          },
          this.fetchFn,
        ),
      { allowUnsetPrediction: true },
    );
    if (!isPerpRouteFundingPreview(res)) {
      throw new Error('Kairos did not return a perpetual funding preview.');
    }
    return res;
  }

  /**
   * Starts a staging cross-venue perpetual opening buy (`POST /v3/wallets/{address}/perp-routes`)
   * without signing anything. Verifies the chosen venue's EIP-712 order terms before returning a
   * review handle; a separate {@link perpExecuteRoutedBuy} call signs and submits it.
   */
  async perpPrepareRoutedBuy(
    accountId: string,
    input: {
      asset: string;
      baseQuantity: string;
      maxPricePerBase: string;
      funding?: PerpFundingBudget;
      clientOrderId?: string;
    },
  ): Promise<
    | {
        kind: 'review';
        id: string;
        actionId: string;
        clientOrderId: string;
        selectedVenue: PerpVenue;
        asset: string;
        instrument: string;
        baseQuantity: string;
        signedPrice: string;
        maxPricePerBase: string;
        expiresAtMs: number;
      }
    | { kind: 'funding'; step: PerpRouteFundingStep }
    | { kind: 'shortfall'; message: string; forecasts: PerpFundingForecast[] }
    | { kind: 'done'; selectedVenue: PerpVenue; result: PerpOrderResult }
  > {
    const cfg = await this.kairosConfig();
    if (!perpRouteEnabled(cfg.executionUrl)) {
      throw new Error('Perpetual routing is currently available on Kairos Staging.');
    }
    const acct = await this.predictionAccount(accountId);
    const asset = input.asset.trim().toUpperCase();
    const clientOrderId = input.clientOrderId?.trim() || bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    const matches = await this.perpInstrumentMatches(asset);
    const allowedInstruments: Partial<Record<PerpVenue, string[]>> = {};
    for (const m of matches) {
      if (!m.routable || m.baseAsset.toUpperCase() !== asset) continue;
      for (const inst of m.instruments) {
        if (inst.status && inst.status.toLowerCase() !== 'active') continue;
        const list = (allowedInstruments[inst.executionVenue] ??= []);
        for (const id of [inst.executionInstrumentId, inst.venueInstrumentId, inst.displaySymbol]) {
          if (id && !list.includes(id)) list.push(id);
        }
      }
    }
    if (!Object.keys(allowedInstruments).length) throw new Error('No active cross-venue instruments for this asset.');
    let started;
    try {
      started = await this.kairosRead(
        accountId,
        undefined,
        (readCfg, wallet, token) =>
          perps.startPerpRoute(
            readCfg,
            wallet,
            token,
            {
              clientOrderId,
              asset,
              baseQuantity: input.baseQuantity,
              maxPricePerBase: input.maxPricePerBase,
              ...(input.funding ? { funding: input.funding } : {}),
            },
            this.fetchFn,
          ),
        { allowUnsetPrediction: true },
      );
    } catch (e) {
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, undefined, block);
      const forecasts = perpRouteShortfallsOf(e);
      if (forecasts) {
        return { kind: 'shortfall', message: (e as Error).message, forecasts };
      }
      throw e;
    }
    if (isPerpRouteFundingStep(started)) {
      return { kind: 'funding', step: started };
    }
    if (!isPerpRouteActionStep(started)) {
      throw new Error('Kairos did not return a reviewable perpetual route.');
    }
    if (started.status === 'done' && started.result) {
      return { kind: 'done', selectedVenue: started.selectedVenue, result: started.result };
    }
    if (started.status === 'failed') {
      throw new kairos.ActionFailedError(started as unknown as Step);
    }
    const verifyCtx: PerpRouteVerifyContext = {
      wallet: acct.evmAddress,
      asset,
      baseQuantity: input.baseQuantity,
      maxPricePerBase: input.maxPricePerBase,
      clientOrderId,
      allowedInstruments,
      partnerId: cfg.partnerId,
    };
    const td = verifyPerpRoutedStep(started, verifyCtx);
    const expiresAtMs = Math.min(started.expiresAtMs ?? Infinity, Number(td.message.expiresAt) * 1000, Date.now() + 60_000);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new Error('This perpetual route has expired.');
    }
    for (const [k, v] of this.pendingPerpRoutes) {
      if (v.expiresAtMs <= Date.now()) this.pendingPerpRoutes.delete(k);
    }
    const id = randomId();
    this.pendingPerpRoutes.set(id, {
      accountId,
      executionUrl: cfg.executionUrl,
      expiresAtMs,
      step: started,
      verifyCtx,
    });
    return {
      kind: 'review',
      id,
      actionId: started.id,
      clientOrderId,
      selectedVenue: started.selectedVenue,
      asset,
      instrument: String(td.message.instrument),
      baseQuantity: String(td.message.quantity),
      signedPrice: String(td.message.price),
      maxPricePerBase: input.maxPricePerBase,
      expiresAtMs,
    };
  }

  /** Signs and submits a previously reviewed staging perpetual route (`POST /v3/actions/{id}`). */
  async perpExecuteRoutedBuy(accountId: string, id: string): Promise<PerpOrderResult> {
    let signed = false;
    const pending = this.pendingPerpRoutes.get(id);
    try {
      if (!pending || pending.accountId !== accountId || pending.expiresAtMs <= Date.now()) {
        throw new Error('Refresh the expired perpetual route before placing it.');
      }
      this.pendingPerpRoutes.delete(id);
      const cfg = await this.kairosConfig();
      if (
        cfg.executionUrl !== pending.executionUrl ||
        pending.verifyCtx.partnerId !== cfg.partnerId ||
        !perpRouteEnabled(cfg.executionUrl)
      ) {
        throw new Error('The Kairos environment changed. Review a new perpetual route.');
      }
      const acct = await this.predictionAccount(accountId);
      const pk = this.evmKey(acct);
      return await kairos.runAction<PerpOrderResult>(
        cfg,
        acct.evmAddress,
        // initialStep bypasses POST /v3/actions and resumes pending.step directly via POST/GET /v3/actions/{id}.
        {
          type: 'perpOrder',
          venue: pending.step.selectedVenue,
          instrument: pending.verifyCtx.asset,
          side: 'buy',
          orderType: 'limit',
        },
        {
          fetchFn: this.fetchFn,
          initialStep: pending.step as unknown as Step,
          answer: async (step) => {
            if (signed) {
              throw new UnsafeSigningRequestError('routed perpetual buy only signs one order');
            }
            const td = verifyPerpRoutedStep(step as unknown as PerpRouteActionStep, pending.verifyCtx);
            const signature = await evm.signTypedData(pk, {
              domain: td.domain,
              types: td.types,
              primaryType: td.primaryType,
              message: td.message,
            } as never);
            signed = true;
            return { signature };
          },
        },
      );
    } catch (e) {
      if (!signed || !pending) {
        throw new PredictionOrderError(
          e instanceof Error ? e.message : 'Review a fresh perpetual route.',
          'PERP_ROUTE_NOT_SUBMITTED',
        );
      }
      const block = feeBlockOf(e);
      if (block) throw await this.feeBlocked(accountId, undefined, block);
      throw perpError(e, pending.step.selectedVenue);
    }
  }

  /** Polls an existing staging perpetual route action (`GET /v3/actions/{id}`). */
  async perpRoutedBuyStatus(accountId: string, actionId: string): Promise<PerpRouteActionStep | PerpRouteFundingStep> {
    await this.predictionAccount(accountId);
    const cfg = await this.kairosConfig();
    if (!perpRouteEnabled(cfg.executionUrl)) {
      throw new Error('Perpetual routing is currently available on Kairos Staging.');
    }
    return (await kairos.readAction(cfg, actionId, this.fetchFn)) as unknown as PerpRouteActionStep | PerpRouteFundingStep;
  }

  // ---------------------------------------------------------------- address book

  async getContacts(): Promise<Contact[]> {
    return (await this.store.get<Contact[]>(K.contacts)) ?? [];
  }

  async saveContact(input: { id?: string; name: string; address: string; chainType: ChainType }): Promise<Contact> {
    return this.mutex.run(async () => {
      const name = input.name.trim();
      if (!name) throw new Error('Name is required');
      if (!isValidAddress(input.chainType, input.address)) {
        throw new Error(input.chainType === 'evm' ? 'Enter a valid 0x address' : 'Enter a valid Solana address');
      }
      const address = normalizeAddress(input.chainType, input.address);
      const list = await this.getContacts();
      const dup = list.find((c) => c.id !== input.id && c.chainType === input.chainType && sameAddress(c.address, address));
      if (dup) throw new Error(`This address is already saved as ${dup.name}`);
      const existing = input.id ? list.find((c) => c.id === input.id) : undefined;
      if (input.id && !existing) throw new Error('Unknown contact');
      const contact: Contact = {
        id: existing?.id ?? randomId(),
        name,
        address,
        chainType: input.chainType,
        createdAt: existing?.createdAt ?? Date.now(),
      };
      await this.store.set(K.contacts, existing ? list.map((c) => (c.id === contact.id ? contact : c)) : [...list, contact]);
      return contact;
    });
  }

  async removeContact(id: string): Promise<void> {
    return this.mutex.run(async () => {
      await this.store.set(
        K.contacts,
        (await this.getContacts()).filter((c) => c.id !== id),
      );
    });
  }

  /** Most recent distinct addresses this wallet sent to on networks of the given type. */
  async getRecentRecipients(chainType: ChainType, limit = 5): Promise<{ address: string; timestamp: number }[]> {
    const out: { address: string; timestamp: number }[] = [];
    for (const t of await this.getLocalTxs()) {
      if (t.chainType !== chainType || t.kind !== 'send' || t.direction !== 'out' || !t.to) continue;
      if (out.some((r) => sameAddress(r.address, t.to))) continue;
      out.push({ address: t.to, timestamp: t.timestamp });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ---------------------------------------------------------------- dApp permissions

  async getPermissions(): Promise<Record<string, Permission>> {
    return (await this.store.get<Record<string, Permission>>(K.permissions)) ?? {};
  }

  async getPermission(origin: string): Promise<Permission | undefined> {
    return (await this.getPermissions())[origin];
  }

  async setPermission(p: Permission): Promise<void> {
    return this.mutex.run(async () => {
      const all = await this.getPermissions();
      all[p.origin] = p;
      await this.store.set(K.permissions, all);
    });
  }

  /** Atomically updates an origin's permission; return undefined from fn to delete it. */
  async updatePermission(
    origin: string,
    fn: (p: Permission | undefined) => Permission | undefined,
  ): Promise<Permission | undefined> {
    return this.mutex.run(async () => {
      const all = await this.getPermissions();
      const next = fn(all[origin]);
      if (next) all[origin] = next;
      else delete all[origin];
      await this.store.set(K.permissions, all);
      return next;
    });
  }

  async revokePermission(origin: string): Promise<void> {
    return this.mutex.run(async () => {
      const all = await this.getPermissions();
      delete all[origin];
      await this.store.set(K.permissions, all);
    });
  }

  private async dropAccountFromPermissions(accountId: string) {
    const all = await this.getPermissions();
    let changed = false;
    for (const [origin, p] of Object.entries(all)) {
      if (p.accountIds.includes(accountId)) {
        p.accountIds = p.accountIds.filter((x) => x !== accountId);
        if (!p.accountIds.length) delete all[origin];
        changed = true;
      }
    }
    if (changed) await this.store.set(K.permissions, all);
  }
}

function randomId(): string {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(8)));
}

/** A client order id every venue accepts: `0x` + 32 lowercase hex (Hyperliquid takes nothing else). */
function orderId(): string {
  return `0x${bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(16)))}`;
}
