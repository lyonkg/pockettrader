/** Kraken paper-trading (SIMULÉ) domain types. No secrets, no real orders. */

export type PaperAsset = 'STRK' | 'ALGO' | 'BTC' | 'NEAR';
export const PAPER_ASSETS: PaperAsset[] = ['STRK', 'ALGO', 'BTC', 'NEAR'];

export type SignalSide = 'buy' | 'sell';

/** A trading signal published by Crypto Quantum Watch on the public feed. Contains no secrets. */
export interface Signal {
  id: string;
  ts: number; // ms epoch
  asset: PaperAsset;
  side: SignalSide;
  price: number; // EUR reference price from the signal
  reason: string;
  amountEur?: number; // optional requested notional, always capped by the risk limits
  test?: boolean; // test signal (end-to-end check)
}

/** Kraken spot pair metadata (from `kraken pairs`, Dec 2026). */
export interface PairInfo {
  asset: PaperAsset;
  pair: string; // Kraken altname
  tickerKey: string; // key in /0/public/Ticker result
  orderMin: number; // minimum volume
  lotDecimals: number;
  coingeckoId: string;
  name: string;
}

export const PAIRS: Record<PaperAsset, PairInfo> = {
  STRK: { asset: 'STRK', pair: 'STRKEUR', tickerKey: 'STRKEUR', orderMin: 200, lotDecimals: 5, coingeckoId: 'starknet', name: 'Starknet' },
  ALGO: { asset: 'ALGO', pair: 'ALGOEUR', tickerKey: 'ALGOEUR', orderMin: 41, lotDecimals: 8, coingeckoId: 'algorand', name: 'Algorand' },
  BTC: { asset: 'BTC', pair: 'XBTEUR', tickerKey: 'XXBTZEUR', orderMin: 0.00006, lotDecimals: 8, coingeckoId: 'bitcoin', name: 'Bitcoin' },
  // Kraken /0/public/AssetPairs NEAREUR (Dec 2026): ordermin 1, lot_decimals 8, pair_decimals 4, status online.
  NEAR: { asset: 'NEAR', pair: 'NEAREUR', tickerKey: 'NEAREUR', orderMin: 1, lotDecimals: 8, coingeckoId: 'near', name: 'NEAR Protocol' },
};

export type PriceSource = 'kraken' | 'coingecko' | 'mock';

export interface PaperPrice {
  price: number; // last
  ask?: number;
  bid?: number;
  source: PriceSource;
  at: number;
}

export type PaperPrices = Partial<Record<PaperAsset, PaperPrice>>;

export interface RiskLimits {
  maxPerOrderEur: number;
  maxPerDayEur: number;
  maxOrdersPerDay: number;
  cooldownMin: number; // minutes between executed orders on the same asset
  maxDeviationPct: number; // max gap between signal price and market price
}

export type PaperOrderStatus = 'pending' | 'executed' | 'refused' | 'blocked' | 'cancelled';

export interface PaperOrder {
  id: string;
  signalId: string;
  asset: PaperAsset;
  side: SignalSide;
  signalPrice: number;
  amountEur: number; // requested notional
  reason: string; // signal reason
  test?: boolean;
  status: PaperOrderStatus;
  createdAt: number;
  decidedAt?: number;
  statusReason?: string; // why refused / blocked / cancelled
  fillPrice?: number;
  volume?: number;
  feeEur?: number;
  costEur?: number; // executed notional (excluding fee)
  /** Where the order was executed: local simulation (default), bridge server in paper mode, or real Kraken (v1.3.0). */
  venue?: OrderVenue;
  txid?: string; // Kraken transaction id(s) for real orders
}

export type OrderVenue = 'simule' | 'serveur-paper' | 'reel';
export const ORDER_VENUES: OrderVenue[] = ['simule', 'serveur-paper', 'reel'];

export interface KillSwitch {
  active: boolean;
  since?: number;
}

export type ExecutionMode = 'manual' | 'auto';

export interface PaperState {
  version: 1;
  cashEur: number;
  holdings: Record<PaperAsset, number>;
  orders: PaperOrder[];
  limits: RiskLimits;
  killSwitch: KillSwitch;
  mode: ExecutionMode; // 'auto' is locked in this version
  seenSignalIds: string[];
}
