/**
 * Pure risk module for Kraken paper (and, later, live) execution.
 * Every order goes through checkOrder() before it can be executed.
 */
import { PaperAsset, PaperOrder, PAIRS, RiskLimits, SignalSide } from './types';

/** Defaults decided by the user: 20 € per order, 50 € per day. */
export const DEFAULT_LIMITS: RiskLimits = {
  maxPerOrderEur: 20,
  maxPerDayEur: 50,
  maxOrdersPerDay: 5,
  cooldownMin: 15,
  maxDeviationPct: 2,
};

/** Above these values the user must explicitly confirm. */
export const CONFIRM_ABOVE = { maxPerOrderEur: 20, maxPerDayEur: 50 };

/** Absolute sanity bounds (never accepted, even with confirmation). */
export const BOUNDS: Record<keyof RiskLimits, { min: number; max: number }> = {
  maxPerOrderEur: { min: 1, max: 500 },
  maxPerDayEur: { min: 1, max: 2000 },
  maxOrdersPerDay: { min: 1, max: 50 },
  cooldownMin: { min: 0, max: 24 * 60 },
  maxDeviationPct: { min: 0.1, max: 20 },
};

export type LimitChange =
  | { ok: true; limits: RiskLimits; needsConfirmation: boolean; warnings: string[] }
  | { ok: false; error: string };

/** Validate a requested change of limits. Raising per-order/day caps above 20/50 needs explicit confirmation. */
export function validateLimits(next: Partial<RiskLimits>, current: RiskLimits): LimitChange {
  const merged: RiskLimits = { ...current, ...next };
  for (const k of Object.keys(BOUNDS) as (keyof RiskLimits)[]) {
    const v = merged[k];
    const b = BOUNDS[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `Valeur invalide pour ${LABELS[k]}` };
    if (v < b.min || v > b.max) return { ok: false, error: `${LABELS[k]} doit être entre ${b.min} et ${b.max}` };
  }
  merged.maxOrdersPerDay = Math.floor(merged.maxOrdersPerDay);
  if (merged.maxPerOrderEur > merged.maxPerDayEur) {
    return { ok: false, error: 'Le maximum par ordre ne peut pas dépasser le plafond journalier' };
  }
  const warnings: string[] = [];
  if (merged.maxPerOrderEur > CONFIRM_ABOVE.maxPerOrderEur) warnings.push(`Maximum par ordre au-dessus de ${CONFIRM_ABOVE.maxPerOrderEur} €`);
  if (merged.maxPerDayEur > CONFIRM_ABOVE.maxPerDayEur) warnings.push(`Plafond journalier au-dessus de ${CONFIRM_ABOVE.maxPerDayEur} €`);
  const raised =
    (merged.maxPerOrderEur > CONFIRM_ABOVE.maxPerOrderEur && merged.maxPerOrderEur > current.maxPerOrderEur) ||
    (merged.maxPerDayEur > CONFIRM_ABOVE.maxPerDayEur && merged.maxPerDayEur > current.maxPerDayEur);
  return { ok: true, limits: merged, needsConfirmation: raised, warnings };
}

export const LABELS: Record<keyof RiskLimits, string> = {
  maxPerOrderEur: 'Maximum par ordre (€)',
  maxPerDayEur: 'Plafond par jour (€)',
  maxOrdersPerDay: 'Ordres max par jour',
  cooldownMin: 'Délai entre deux ordres sur un actif (min)',
  maxDeviationPct: 'Écart de prix max (%)',
};

/** Local calendar day key (device time zone). */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export interface DayUsage {
  spentEur: number;
  count: number;
}

/** Executed notional and count for the calendar day of `now` (buys and sells both count). */
export function usageForDay(orders: PaperOrder[], now: number): DayUsage {
  const key = dayKey(now);
  let spentEur = 0;
  let count = 0;
  for (const o of orders) {
    if (o.status !== 'executed' || o.decidedAt == null) continue;
    if (dayKey(o.decidedAt) !== key) continue;
    spentEur += o.costEur ?? 0;
    count += 1;
  }
  return { spentEur, count };
}

export interface OrderCheckInput {
  asset: PaperAsset;
  side: SignalSide;
  notionalEur: number;
  signalPrice: number;
  marketPrice: number | undefined;
}

export interface RiskContext {
  limits: RiskLimits;
  killSwitchActive: boolean;
  orders: PaperOrder[]; // history used for daily caps and cooldown
  now: number;
}

export type RiskResult = { ok: true } | { ok: false; code: RiskCode; reason: string };
export type RiskCode =
  | 'kill_switch' | 'invalid' | 'no_price' | 'per_order' | 'per_day' | 'orders_per_day' | 'cooldown' | 'deviation' | 'min_size';

const eur = (n: number) => `${n.toFixed(2).replace('.', ',')} €`;

/** Pure pre-trade check. Order matters: kill switch first, then sizing, caps, cooldown, price sanity. */
export function checkOrder(o: OrderCheckInput, ctx: RiskContext): RiskResult {
  const { limits, now } = ctx;
  if (ctx.killSwitchActive) return { ok: false, code: 'kill_switch', reason: "Arrêt d'urgence actif : aucune exécution" };
  if (!PAIRS[o.asset]) return { ok: false, code: 'invalid', reason: 'Actif non supporté' };
  if (!Number.isFinite(o.notionalEur) || o.notionalEur <= 0) return { ok: false, code: 'invalid', reason: 'Montant invalide' };
  if (!Number.isFinite(o.signalPrice) || o.signalPrice <= 0) return { ok: false, code: 'invalid', reason: 'Prix du signal invalide' };
  if (o.marketPrice == null || !Number.isFinite(o.marketPrice) || o.marketPrice <= 0) {
    return { ok: false, code: 'no_price', reason: 'Prix de marché indisponible' };
  }
  if (o.notionalEur > limits.maxPerOrderEur + 1e-9) {
    return { ok: false, code: 'per_order', reason: `Montant ${eur(o.notionalEur)} > maximum par ordre (${eur(limits.maxPerOrderEur)})` };
  }
  const usage = usageForDay(ctx.orders, now);
  if (usage.spentEur + o.notionalEur > limits.maxPerDayEur + 1e-9) {
    return {
      ok: false, code: 'per_day',
      reason: `Plafond journalier dépassé : ${eur(usage.spentEur)} déjà utilisés + ${eur(o.notionalEur)} > ${eur(limits.maxPerDayEur)}`,
    };
  }
  if (usage.count >= limits.maxOrdersPerDay) {
    return { ok: false, code: 'orders_per_day', reason: `Nombre max d'ordres par jour atteint (${limits.maxOrdersPerDay})` };
  }
  const cooldownMs = limits.cooldownMin * 60_000;
  if (cooldownMs > 0) {
    const last = ctx.orders
      .filter((x) => x.status === 'executed' && x.asset === o.asset && x.decidedAt != null)
      .reduce((m, x) => Math.max(m, x.decidedAt as number), 0);
    if (last && now - last < cooldownMs) {
      const left = Math.ceil((cooldownMs - (now - last)) / 60_000);
      return { ok: false, code: 'cooldown', reason: `Délai entre ordres sur ${o.asset} : encore ${left} min` };
    }
  }
  const dev = (Math.abs(o.marketPrice - o.signalPrice) / o.signalPrice) * 100;
  if (dev > limits.maxDeviationPct + 1e-9) {
    return { ok: false, code: 'deviation', reason: `Écart de prix ${dev.toFixed(2)} % > ${limits.maxDeviationPct} % (signal vs marché)` };
  }
  const volume = o.notionalEur / o.marketPrice;
  if (volume < PAIRS[o.asset].orderMin) {
    return { ok: false, code: 'min_size', reason: `Volume ${volume.toPrecision(3)} ${o.asset} < minimum Kraken (${PAIRS[o.asset].orderMin})` };
  }
  return { ok: true };
}
