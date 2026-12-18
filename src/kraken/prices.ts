/** EUR prices for the paper mode: Kraken public ticker → CoinGecko EUR → static mock. Keyless. */
import { COINGECKO_EUR_URL, KRAKEN_TICKER_URL, NET_TIMEOUT_MS } from './config';
import { PAIRS, PAPER_ASSETS, PaperAsset, PaperPrices } from './types';

/** Rough EUR reference prices used only when every network source fails (Dec 2026). */
export const MOCK_EUR: Record<PaperAsset, number> = { STRK: 0.039, ALGO: 0.087, BTC: 44800, NEAR: 2.1 };

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

async function getJson(fetchFn: Fetch, url: string): Promise<unknown> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const t = setTimeout(() => ctrl?.abort(), NET_TIMEOUT_MS);
  try {
    // Simple GET with no custom headers → no CORS preflight.
    const res = await fetchFn(url, { signal: ctrl?.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const num = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export function parseKrakenTicker(body: unknown, now: number): PaperPrices {
  const out: PaperPrices = {};
  if (typeof body !== 'object' || body === null) return out;
  const b = body as { error?: unknown; result?: Record<string, { a?: unknown[]; b?: unknown[]; c?: unknown[] }> };
  if (Array.isArray(b.error) && b.error.length) return out;
  const r = b.result ?? {};
  for (const a of PAPER_ASSETS) {
    const t = r[PAIRS[a].tickerKey] ?? r[PAIRS[a].pair];
    if (!t) continue;
    const last = num(t.c?.[0]);
    if (last == null) continue;
    out[a] = { price: last, ask: num(t.a?.[0]), bid: num(t.b?.[0]), source: 'kraken', at: now };
  }
  return out;
}

export function parseCoinGeckoEur(body: unknown, now: number): PaperPrices {
  const out: PaperPrices = {};
  if (typeof body !== 'object' || body === null) return out;
  const b = body as Record<string, { eur?: unknown }>;
  for (const a of PAPER_ASSETS) {
    const p = num(b[PAIRS[a].coingeckoId]?.eur);
    if (p != null) out[a] = { price: p, source: 'coingecko', at: now };
  }
  return out;
}

export interface PriceFetchResult {
  prices: PaperPrices;
  errors: string[];
}

export async function fetchPaperPrices(fetchFn: Fetch = fetch as unknown as Fetch, now = Date.now()): Promise<PriceFetchResult> {
  const errors: string[] = [];
  let prices: PaperPrices = {};
  try {
    const pairs = PAPER_ASSETS.map((a) => PAIRS[a].pair).join(',');
    prices = parseKrakenTicker(await getJson(fetchFn, `${KRAKEN_TICKER_URL}?pair=${pairs}`), now);
  } catch (e) {
    errors.push(`Kraken: ${e instanceof Error ? e.message : String(e)}`);
  }
  const missing = PAPER_ASSETS.filter((a) => !prices[a]);
  if (missing.length) {
    try {
      const ids = missing.map((a) => PAIRS[a].coingeckoId).join(',');
      const cg = parseCoinGeckoEur(await getJson(fetchFn, `${COINGECKO_EUR_URL}?ids=${ids}&vs_currencies=eur`), now);
      prices = { ...cg, ...prices };
    } catch (e) {
      errors.push(`CoinGecko: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  for (const a of PAPER_ASSETS) if (!prices[a]) prices[a] = { price: MOCK_EUR[a], source: 'mock', at: now };
  return { prices, errors };
}

export async function fetchSignalFeed(url: string, fetchFn: Fetch = fetch as unknown as Fetch, now = Date.now()): Promise<unknown> {
  const sep = url.includes('?') ? '&' : '?';
  return getJson(fetchFn, `${url}${sep}t=${Math.floor(now / 30_000)}`);
}
