import type { PredictionOrderError } from '../core/predictions/execution';
import type { WalletService } from '../core/wallet/service';
import type { ApprovalRequest, ApprovalResult } from '../core/dapp/types';

/** Wallet methods callable from extension pages. Everything here must take/return JSON-safe values. */
export const WALLET_METHODS = [
  'getState',
  'generateMnemonic',
  'validateMnemonic',
  'createWallet',
  'unlock',
  'verifyPassword',
  'lock',
  'changePassword',
  'resetWallet',
  'addSeed',
  'markSeedBackedUp',
  'addAccount',
  'importPrivateKey',
  'renameAccount',
  'setAccountHidden',
  'selectAccount',
  'removeAccount',
  'renameSeed',
  'removeSeed',
  'revealMnemonic',
  'revealPrivateKey',
  'updateSettings',
  'upsertNetwork',
  'removeNetwork',
  'resetNetwork',
  'testRpc',
  'getTokens',
  'getCustomTokens',
  'lookupToken',
  'addCustomToken',
  'removeCustomToken',
  'searchTokens',
  'getCachedPortfolio',
  'getPortfolio',
  'previewSend',
  'maxSendable',
  'send',
  'waitForTx',
  'getHistory',
  'getQuote',
  'executeQuote',
  'getBridgeStatus',
  'predictionSubcategories',
  'predictionMarkets',
  'predictionCatalog',
  'predictionCatalogEvent',
  'predictionMatchedMarket',
  'predictionMarket',
  'predictionPriceHistory',
  'predictionCandles',
  'predictionSearch',
  'predictionLink',
  'predictionLinks',
  'predictionResolution',
  'predictionRules',
  'predictionRouteQuote',
  'predictionAutoBridge',
  'predictionRoutedBuy',
  'predictionPrepareRoutedBuy',
  'predictionExecuteRoutedBuy',
  'predictionPrepareRoutedSell',
  'predictionExecuteRoutedSell',
  'predictionComboMarkets',
  'predictionCombos',
  'predictionComboQuote',
  'predictionComboTrade',
  'predictionStatus',
  'predictionOrders',
  'predictionPositions',
  'predictionOnchain',
  'predictionOnchainStatus',
  'predictionPrepareFundedBuy',
  'predictionExecuteFundedBuy',
  'predictionFundedBuyStatus',
  'predictionActivity',
  'predictionFees',
  'predictionResumeFees',
  'predictionFeeOpen',
  'predictionFeePay',
  'predictionFeeSettlement',
  'predictionHoldings',
  'predictionSetup',
  'predictionSetupUnifiedHL',
  'predictionReconnectPolymarket',
  'predictionWalletPusd',
  'predictionRecoveryState',
  'predictionRecoveryStep',
  'predictionWithdrawStart',
  'predictionWithdrawCancel',
  'predictionRecoveryGas',
  'depositInputs',
  'depositAssetId',
  'depositQuote',
  'depositFiatQuotes',
  'depositWithCrypto',
  'depositWithCard',
  'depositStatus',
  'predictionQuoteOrder',
  'predictionConfirmOrder',
  'predictionDiscardOrder',
  'predictionCancel',
  'perpVenues',
  'perpInstruments',
  'perpInstrumentMatches',
  'perpSnapshot',
  'perpCandles',
  'perpTrades',
  'perpFunding',
  'perpPortfolio',
  'perpOrders',
  'perpRouteQuote',
  'perpRouteFundingPreview',
  'perpPrepareRoutedBuy',
  'perpExecuteRoutedBuy',
  'perpRoutedBuyStatus',
  'perpSetup',
  'perpOrder',
  'perpCancel',
  'perpDeposit',
  'perpWithdraw',
  'perpTransfer',
  'hyperliquidBalances',
  'hyperliquidDeposit',
  'hyperliquidWithdraw',
  'getContacts',
  'saveContact',
  'removeContact',
  'getRecentRecipients',
  'getPermissions',
  'revokePermission',
] as const satisfies readonly (keyof WalletService)[];

export type WalletMethod = (typeof WALLET_METHODS)[number];

export type WalletApi = {
  [M in WalletMethod]: WalletService[M] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

/** Background-only helpers that are not WalletService methods. */
export interface BackgroundApi {
  'approvals.list': () => Promise<ApprovalRequest[]>;
  'approvals.resolve': (id: string, result: ApprovalResult) => Promise<void>;
  /** Build id of the running background worker. */
  buildId: () => Promise<string>;
  /** Pings the auto-lock timer. */
  activity: () => Promise<void>;
}

export type Message =
  { kind: 'wallet'; method: WalletMethod; args: unknown[] } | { kind: 'bg'; method: keyof BackgroundApi; args: unknown[] };

export type Response =
  | { ok: true; result: unknown }
  | { ok: false; error: string; errorCode?: PredictionOrderError['code']; errorFee?: PredictionOrderError['fee'] };

export const DAPP_PORT = 'kairos-dapp';

/** Messages between the content script and the background over the dApp port. */
export type PortRequest = { id: number; chain: 'evm' | 'solana'; method: string; params?: unknown };
export type PortMessage =
  | { type: 'response'; id: number; result?: unknown; error?: { code: number; message: string; data?: unknown } }
  | { type: 'event'; chain: 'evm' | 'solana'; event: string; data: unknown };
