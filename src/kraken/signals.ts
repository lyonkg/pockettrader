/** Validation of Crypto Quantum Watch signals coming from the public JSON feed. */
import { PAPER_ASSETS, PaperAsset, Signal } from './types';

export const SIGNAL_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const MAX_FEED_SIGNALS = 200;
export const MAX_REASON_LEN = 200;
export const MAX_FUTURE_SKEW_MS = 10 * 60_000;
/** Signals older than this are ignored at intake (stale). */
export const MAX_SIGNAL_AGE_MS = 24 * 3600_000;

export type SignalIssue = { id?: string; error: string };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Map an incoming asset label to a supported asset. CKB and unknown assets → undefined. */
export function normalizeAsset(v: unknown): PaperAsset | undefined {
  if (typeof v !== 'string') return undefined;
  let s = v.trim().toUpperCase().replace(/[-/ ]?(EUR|USD|USDT)$/, '');
  if (s === 'XBT' || s === 'XXBT') s = 'BTC';
  return (PAPER_ASSETS as string[]).includes(s) ? (s as PaperAsset) : undefined;
}

function parseTs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v; // accept seconds or ms
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

function cleanText(v: unknown): string {
  if (typeof v !== 'string') return '';
  // Strip control chars and angle brackets (rendered as plain text anyway).
  return v.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LEN);
}

export type SignalResult = { ok: true; signal: Signal } | { ok: false; error: string };

export function validateSignal(raw: unknown, now = Date.now()): SignalResult {
  if (!isObj(raw)) return { ok: false, error: 'not an object' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!SIGNAL_ID_RE.test(id)) return { ok: false, error: 'invalid id' };
  const asset = normalizeAsset(raw.asset);
  if (!asset) return { ok: false, error: `unsupported asset ${String(raw.asset).slice(0, 12)}` };
  const side = raw.side === 'buy' || raw.side === 'sell' ? raw.side : undefined;
  if (!side) return { ok: false, error: 'invalid side' };
  const price = typeof raw.price === 'number' ? raw.price : typeof raw.price === 'string' ? Number(raw.price) : NaN;
  if (!Number.isFinite(price) || price <= 0 || price > 1e9) return { ok: false, error: 'invalid price' };
  const ts = parseTs(raw.ts);
  if (ts == null) return { ok: false, error: 'invalid ts' };
  if (ts > now + MAX_FUTURE_SKEW_MS) return { ok: false, error: 'ts in the future' };
  if (now - ts > MAX_SIGNAL_AGE_MS) return { ok: false, error: 'stale signal' };
  const signal: Signal = { id, ts, asset, side, price, reason: cleanText(raw.reason) || 'Signal Crypto Quantum Watch' };
  if (raw.amountEur != null) {
    const a = typeof raw.amountEur === 'number' ? raw.amountEur : Number(raw.amountEur);
    if (!Number.isFinite(a) || a <= 0 || a > 1e6) return { ok: false, error: 'invalid amountEur' };
    signal.amountEur = a;
  }
  if (raw.test === true) signal.test = true;
  return { ok: true, signal };
}

export interface ParsedFeed {
  signals: Signal[];
  issues: SignalIssue[];
  updatedAt?: number;
}

/** Parse the feed: either an array of signals or { version, updatedAt, signals: [...] }. Dedupes by id. */
export function parseFeed(raw: unknown, now = Date.now()): ParsedFeed {
  let list: unknown[] | undefined;
  let updatedAt: number | undefined;
  if (Array.isArray(raw)) list = raw;
  else if (isObj(raw) && Array.isArray(raw.signals)) {
    list = raw.signals;
    updatedAt = parseTs(raw.updatedAt);
  }
  if (!list) return { signals: [], issues: [{ error: 'feed is not a signal list' }] };
  const seen = new Set<string>();
  const signals: Signal[] = [];
  const issues: SignalIssue[] = [];
  for (const item of list.slice(-MAX_FEED_SIGNALS)) {
    const r = validateSignal(item, now);
    if (!r.ok) {
      issues.push({ id: isObj(item) && typeof item.id === 'string' ? item.id.slice(0, 64) : undefined, error: r.error });
      continue;
    }
    if (seen.has(r.signal.id)) continue;
    seen.add(r.signal.id);
    signals.push(r.signal);
  }
  signals.sort((a, b) => a.ts - b.ts);
  return { signals, issues, updatedAt };
}
