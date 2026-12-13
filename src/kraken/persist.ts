/** Strict, migration-safe parsing of the persisted Kraken paper state (same pattern as store/persist.ts). */
import { createPaperState, MAX_PAPER_ORDERS, MAX_SEEN_IDS } from './paper';
import { BOUNDS, DEFAULT_LIMITS } from './risk';
import { SIGNAL_ID_RE } from './signals';
import { ORDER_VENUES, OrderVenue, PAPER_ASSETS, PaperAsset, PaperOrder, PaperOrderStatus, PaperState, RiskLimits } from './types';

export const PAPER_STORAGE_KEY = 'pockettrader:kraken-paper:v1';
const MAX_JSON_BYTES = 600_000;
const STATUSES: PaperOrderStatus[] = ['pending', 'executed', 'refused', 'blocked', 'cancelled'];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function finite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function text(v: unknown, max: number): string | undefined {
  return typeof v === 'string' ? v.slice(0, max) : undefined;
}
function asset(v: unknown): PaperAsset | undefined {
  return typeof v === 'string' && (PAPER_ASSETS as string[]).includes(v) ? (v as PaperAsset) : undefined;
}

function cleanLimits(v: unknown): RiskLimits {
  const out: RiskLimits = { ...DEFAULT_LIMITS };
  if (!isObj(v)) return out;
  for (const k of Object.keys(BOUNDS) as (keyof RiskLimits)[]) {
    const n = finite(v[k]);
    if (n != null && n >= BOUNDS[k].min && n <= BOUNDS[k].max) out[k] = n;
  }
  out.maxOrdersPerDay = Math.floor(out.maxOrdersPerDay);
  if (out.maxPerOrderEur > out.maxPerDayEur) return { ...DEFAULT_LIMITS };
  return out;
}

function cleanOrder(v: unknown): PaperOrder | undefined {
  if (!isObj(v)) return undefined;
  const id = text(v.id, 80);
  const signalId = text(v.signalId, 64);
  const a = asset(v.asset);
  const side = v.side === 'buy' || v.side === 'sell' ? v.side : undefined;
  const status = STATUSES.includes(v.status as PaperOrderStatus) ? (v.status as PaperOrderStatus) : undefined;
  const signalPrice = finite(v.signalPrice);
  const amountEur = finite(v.amountEur);
  const createdAt = finite(v.createdAt);
  if (!id || !signalId || !SIGNAL_ID_RE.test(signalId) || !a || !side || !status) return undefined;
  if (signalPrice == null || signalPrice <= 0 || amountEur == null || amountEur <= 0 || amountEur > 1e6 || createdAt == null) return undefined;
  const o: PaperOrder = { id, signalId, asset: a, side, signalPrice, amountEur, reason: text(v.reason, 260) ?? '', status, createdAt };
  if (v.test === true) o.test = true;
  const decidedAt = finite(v.decidedAt);
  if (decidedAt != null) o.decidedAt = decidedAt;
  const sr = text(v.statusReason, 300);
  if (sr) o.statusReason = sr;
  for (const k of ['fillPrice', 'volume', 'feeEur', 'costEur'] as const) {
    const n = finite(v[k]);
    if (n != null && n >= 0 && n < 1e12) o[k] = n;
  }
  if (ORDER_VENUES.includes(v.venue as OrderVenue)) o.venue = v.venue as OrderVenue;
  const txid = text(v.txid, 120);
  if (txid) o.txid = txid;
  if (status === 'executed' && (o.fillPrice == null || o.volume == null || o.costEur == null || o.decidedAt == null)) return undefined;
  return o;
}

export function parsePaperState(raw: string | null | undefined): PaperState {
  const d = createPaperState();
  if (typeof raw !== 'string' || raw.length > MAX_JSON_BYTES) return d;
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    return d;
  }
  if (!isObj(p)) return d;
  const cash = finite(p.cashEur);
  const holdings = { ...d.holdings };
  if (isObj(p.holdings)) {
    for (const a of PAPER_ASSETS) {
      const n = finite(p.holdings[a]);
      if (n != null && n >= 0 && n < 1e12) holdings[a] = n;
    }
  }
  const orders: PaperOrder[] = [];
  const ids = new Set<string>();
  if (Array.isArray(p.orders)) {
    for (const item of p.orders.slice(-MAX_PAPER_ORDERS)) {
      const o = cleanOrder(item);
      if (o && !ids.has(o.id)) {
        ids.add(o.id);
        orders.push(o);
      }
    }
  }
  const seen = Array.isArray(p.seenSignalIds)
    ? p.seenSignalIds.filter((x): x is string => typeof x === 'string' && SIGNAL_ID_RE.test(x)).slice(-MAX_SEEN_IDS)
    : [];
  for (const o of orders) if (!seen.includes(o.signalId)) seen.push(o.signalId);
  // Kill switch: anything other than an explicit false keeps it ON (fail safe).
  const ks = isObj(p.killSwitch) ? p.killSwitch : undefined;
  const killActive = ks ? ks.active !== false : false;
  return {
    version: 1,
    cashEur: cash != null && cash >= -1e-6 && cash < 1e12 ? cash : d.cashEur,
    holdings,
    orders,
    limits: cleanLimits(p.limits),
    killSwitch: killActive ? { active: true, since: finite(ks?.since) } : { active: false },
    mode: 'manual', // auto mode is locked in this version, whatever was stored
    seenSignalIds: seen,
  };
}
