/** Pure paper-trading engine (SIMULÉ). No network, no keys, no real orders. */
import { checkOrder, DEFAULT_LIMITS } from './risk';
import { OrderVenue, PAIRS, PaperAsset, PaperOrder, PaperPrices, PaperState, Signal } from './types';

export const PAPER_START_EUR = 1000;
/** Kraken Starter taker fee, same default as `kraken paper`. */
export const PAPER_FEE_RATE = 0.0026;
export const MAX_PAPER_ORDERS = 300;
export const MAX_SEEN_IDS = 1000;

export function createPaperState(cash = PAPER_START_EUR): PaperState {
  return {
    version: 1,
    cashEur: cash,
    holdings: { STRK: 0, ALGO: 0, BTC: 0, NEAR: 0 },
    orders: [],
    limits: { ...DEFAULT_LIMITS },
    killSwitch: { active: false },
    mode: 'manual',
    seenSignalIds: [],
  };
}

function trimOrders(orders: PaperOrder[]): PaperOrder[] {
  if (orders.length <= MAX_PAPER_ORDERS) return orders;
  // Keep every pending order, drop the oldest decided ones.
  const pending = orders.filter((o) => o.status === 'pending');
  const decided = orders.filter((o) => o.status !== 'pending');
  return [...decided.slice(-(MAX_PAPER_ORDERS - pending.length)), ...pending].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Turn new signals into orders. Manual mode: each signal becomes a 'pending' order awaiting confirmation.
 * While the kill switch is active new signals are recorded as 'blocked'. Already-seen ids are ignored.
 */
export function ingestSignals(state: PaperState, signals: Signal[], now: number): { state: PaperState; added: PaperOrder[] } {
  const seen = new Set(state.seenSignalIds);
  const added: PaperOrder[] = [];
  for (const s of signals) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const amountEur = Math.min(s.amountEur ?? state.limits.maxPerOrderEur, state.limits.maxPerOrderEur);
    const o: PaperOrder = {
      id: `po-${s.id}`,
      signalId: s.id,
      asset: s.asset,
      side: s.side,
      signalPrice: s.price,
      amountEur: Math.round(amountEur * 100) / 100,
      reason: s.reason,
      status: 'pending',
      createdAt: now,
    };
    if (s.test) o.test = true;
    if (s.amountEur != null && s.amountEur > state.limits.maxPerOrderEur) {
      o.reason = `${o.reason} (montant demandé ${s.amountEur} € plafonné)`.slice(0, 260);
    }
    if (state.killSwitch.active) {
      o.status = 'blocked';
      o.decidedAt = now;
      o.statusReason = "Arrêt d'urgence actif : signal bloqué";
    }
    added.push(o);
  }
  if (!added.length) return { state, added };
  const ids = [...seen].slice(-MAX_SEEN_IDS);
  return { state: { ...state, orders: trimOrders([...state.orders, ...added]), seenSignalIds: ids }, added };
}

function replaceOrder(state: PaperState, o: PaperOrder): PaperState {
  return { ...state, orders: state.orders.map((x) => (x.id === o.id ? o : x)) };
}

export type DecisionResult = { state: PaperState; order?: PaperOrder; error?: string };

/** User accepts a pending order: run the risk checks, then fill at the Kraken price (ask for buys, bid for sells). */
export function acceptOrder(state: PaperState, id: string, prices: PaperPrices, now: number): DecisionResult {
  const o = state.orders.find((x) => x.id === id);
  if (!o) return { state, error: 'Ordre introuvable' };
  if (o.status !== 'pending') return { state, order: o, error: 'Ordre déjà traité' };
  const p = prices[o.asset];
  if (p?.source === 'mock') {
    // Never fill a simulated order at a made-up price: keep it pending and let the user retry.
    return { state, order: o, error: 'Prix réel indisponible (Kraken et CoinGecko injoignables) : réessayez plus tard' };
  }
  const fill = p ? (o.side === 'buy' ? p.ask ?? p.price : p.bid ?? p.price) : undefined;
  let notional = o.amountEur;
  if (o.side === 'sell' && fill) {
    const held = state.holdings[o.asset] ?? 0;
    notional = Math.min(notional, held * fill);
    if (notional <= 0) return block(state, o, now, `Aucune position ${o.asset} à vendre`);
  }
  const risk = checkOrder(
    { asset: o.asset, side: o.side, notionalEur: notional, signalPrice: o.signalPrice, marketPrice: fill },
    { limits: state.limits, killSwitchActive: state.killSwitch.active, orders: state.orders, now },
  );
  if (!risk.ok) return block(state, o, now, risk.reason);
  const price = fill as number;
  const dec = PAIRS[o.asset].lotDecimals;
  const volume = Math.floor((notional / price) * 10 ** dec) / 10 ** dec;
  const cost = volume * price;
  const fee = cost * PAPER_FEE_RATE;
  const holdings = { ...state.holdings };
  let cash = state.cashEur;
  if (o.side === 'buy') {
    if (cost + fee > cash + 1e-9) return block(state, o, now, 'Solde EUR simulé insuffisant');
    cash -= cost + fee;
    holdings[o.asset] = (holdings[o.asset] ?? 0) + volume;
  } else {
    cash += cost - fee;
    holdings[o.asset] = Math.max(0, (holdings[o.asset] ?? 0) - volume);
  }
  const done: PaperOrder = {
    ...o, status: 'executed', decidedAt: now, fillPrice: price, volume,
    costEur: round2(cost), feeEur: Math.round(fee * 1e4) / 1e4, statusReason: `Exécuté en simulé (prix ${p?.source ?? '?'})`,
  };
  return { state: { ...replaceOrder(state, done), cashEur: cash, holdings }, order: done };
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function block(state: PaperState, o: PaperOrder, now: number, reason: string): DecisionResult {
  const b: PaperOrder = { ...o, status: 'blocked', decidedAt: now, statusReason: reason };
  return { state: replaceOrder(state, b), order: b, error: reason };
}

export function refuseOrder(state: PaperState, id: string, now: number): DecisionResult {
  const o = state.orders.find((x) => x.id === id);
  if (!o) return { state, error: 'Ordre introuvable' };
  if (o.status !== 'pending') return { state, order: o, error: 'Ordre déjà traité' };
  const r: PaperOrder = { ...o, status: 'refused', decidedAt: now, statusReason: "Refusé par l'utilisateur" };
  return { state: replaceOrder(state, r), order: r };
}

/** Kill switch: stop all execution and cancel every pending order. Stays on until resetKillSwitch(). */
export function activateKillSwitch(state: PaperState, now: number): PaperState {
  const orders = state.orders.map((o) =>
    o.status === 'pending' ? { ...o, status: 'cancelled' as const, decidedAt: now, statusReason: "Annulé par l'arrêt d'urgence" } : o,
  );
  return { ...state, orders, killSwitch: { active: true, since: state.killSwitch.active ? state.killSwitch.since ?? now : now } };
}

export function resetKillSwitch(state: PaperState): PaperState {
  return { ...state, killSwitch: { active: false } };
}

export interface PaperValuation {
  cashEur: number;
  positions: { asset: PaperAsset; qty: number; price?: number; valueEur?: number }[];
  totalEur: number;
  complete: boolean; // false if a held asset has no price
}

export function valuePaper(state: PaperState, prices: PaperPrices): PaperValuation {
  let total = state.cashEur;
  let complete = true;
  const positions = (Object.keys(PAIRS) as PaperAsset[]).map((asset) => {
    const qty = state.holdings[asset] ?? 0;
    const price = prices[asset]?.price;
    const valueEur = price != null ? qty * price : undefined;
    if (valueEur != null) total += valueEur;
    else if (qty > 0) complete = false;
    return { asset, qty, price, valueEur };
  });
  return { cashEur: state.cashEur, positions, totalEur: total, complete };
}

/** Block a pending order with a reason (used by Mode Réel when the bridge server rejects it). */
export function blockPending(state: PaperState, id: string, now: number, reason: string): DecisionResult {
  const o = state.orders.find((x) => x.id === id);
  if (!o) return { state, error: 'Ordre introuvable' };
  if (o.status !== 'pending') return { state, order: o, error: 'Ordre déjà traité' };
  return block(state, o, now, reason);
}

export interface BridgeFill {
  venue: Exclude<OrderVenue, 'simule'>;
  price: number;
  volume: number;
  costEur: number;
  feeEur?: number;
  txid?: string[];
  message?: string;
}

/**
 * Mode Réel: record an order executed by the bridge server. The local simulated wallet (cash/holdings)
 * is NOT touched; the order still counts toward the local daily limits and cooldown.
 */
export function markBridgeExecuted(state: PaperState, id: string, fill: BridgeFill, now: number): DecisionResult {
  const o = state.orders.find((x) => x.id === id);
  if (!o) return { state, error: 'Ordre introuvable' };
  if (o.status !== 'pending') return { state, order: o, error: 'Ordre déjà traité' };
  const done: PaperOrder = {
    ...o,
    status: 'executed',
    decidedAt: now,
    fillPrice: fill.price,
    volume: fill.volume,
    costEur: round2(fill.costEur),
    feeEur: fill.feeEur != null ? Math.round(fill.feeEur * 1e4) / 1e4 : 0,
    venue: fill.venue,
    statusReason: (fill.message ?? (fill.venue === 'reel' ? 'Ordre réel transmis à Kraken' : 'Simulé par le serveur (mode paper)')).slice(0, 300),
  };
  if (fill.txid && fill.txid.length) done.txid = fill.txid.join(',').slice(0, 120);
  return { state: replaceOrder(state, done), order: done };
}
