/**
 * GET /stocks — read-only stock quotes (US + European equities) for the PocketTrader bridge.
 *
 * Display / watchlist only: every quote is returned with tradable:false, and POST /order never
 * accepts a stock symbol (Kraken order logic is unchanged).
 *
 * Providers (STOCKS_PROVIDER in server/.env):
 *   yahoo        (default) keyless live quotes from Yahoo Finance chart API v8 (unofficial endpoint)
 *   mock         deterministic demo quotes, fully offline, no key
 *   alphavantage Alpha Vantage GLOBAL_QUOTE, free key (STOCKS_API_KEY), ~25 calls/day
 *   finnhub      Finnhub /quote, free key (STOCKS_API_KEY); European coverage may need a paid plan
 * On any provider error (network, HTTP 429, invalid key, missing key) the quote falls back to the
 * last good live value (stale:true) or to the mock value (source:"mock", mock:true), like the CKB
 * CoinGecko fallback in prices.mjs. Quotes are cached per symbol to respect rate limits.
 * The API key stays on the server and is never returned or logged.
 */

export const STOCK_PROVIDERS = ['yahoo', 'mock', 'alphavantage', 'finnhub'];
export const STOCKS_NOTE = 'Actions : cotations en lecture seule (affichage / liste de suivi). Aucun ordre sur actions n’est possible via ce serveur.';

/** Default watchlist: major US and European stocks. */
export const DEFAULT_STOCK_WATCHLIST = [
  { symbol: 'AAPL', name: 'Apple', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 230 },
  { symbol: 'MSFT', name: 'Microsoft', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 440 },
  { symbol: 'NVDA', name: 'NVIDIA', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 140 },
  { symbol: 'AMZN', name: 'Amazon', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 220 },
  { symbol: 'GOOGL', name: 'Alphabet', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 180 },
  { symbol: 'TSLA', name: 'Tesla', region: 'US', exchange: 'NASDAQ', currency: 'USD', mockPrice: 400 },
  { symbol: 'ASML.AS', name: 'ASML Holding', region: 'EU', exchange: 'Euronext Amsterdam', currency: 'EUR', mockPrice: 700 },
  { symbol: 'MC.PA', name: 'LVMH', region: 'EU', exchange: 'Euronext Paris', currency: 'EUR', mockPrice: 600 },
  { symbol: 'SAP.DE', name: 'SAP', region: 'EU', exchange: 'XETRA', currency: 'EUR', mockPrice: 230 },
  { symbol: 'NESN.SW', name: 'Nestlé', region: 'EU', exchange: 'SIX Swiss Exchange', currency: 'CHF', mockPrice: 80 },
  { symbol: 'AIR.PA', name: 'Airbus', region: 'EU', exchange: 'Euronext Paris', currency: 'EUR', mockPrice: 160 },
  { symbol: 'TTE.PA', name: 'TotalEnergies', region: 'EU', exchange: 'Euronext Paris', currency: 'EUR', mockPrice: 55 },
];

const SYMBOL_RE = /^[A-Z0-9]{1,10}(?:[.\-][A-Z0-9]{1,4})?$/;
const SUFFIX_META = {
  AS: ['EU', 'Euronext Amsterdam', 'EUR'], PA: ['EU', 'Euronext Paris', 'EUR'], DE: ['EU', 'XETRA', 'EUR'],
  F: ['EU', 'Frankfurt', 'EUR'], SW: ['EU', 'SIX Swiss Exchange', 'CHF'], L: ['EU', 'London Stock Exchange', 'GBp'],
  MI: ['EU', 'Borsa Italiana', 'EUR'], MC: ['EU', 'Bolsa de Madrid', 'EUR'], BR: ['EU', 'Euronext Brussels', 'EUR'],
};

export function normalizeSymbol(v) {
  return String(v || '').trim().toUpperCase();
}

export function isValidSymbol(v) {
  return SYMBOL_RE.test(normalizeSymbol(v));
}

/** Metadata for a symbol outside the built-in list (user-configured watchlist). */
export function metaForSymbol(symbol) {
  const s = normalizeSymbol(symbol);
  const known = DEFAULT_STOCK_WATCHLIST.find((w) => w.symbol === s);
  if (known) return { ...known };
  const suffix = s.includes('.') ? s.split('.').pop() : '';
  const [region, exchange, currency] = SUFFIX_META[suffix] || ['US', 'US', 'USD'];
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { symbol: s, name: s, region, exchange, currency, mockPrice: 20 + (h % 480) };
}

/** Parse STOCKS_WATCHLIST="AAPL,MC.PA,..." ; invalid entries are dropped. Empty → default list. */
export function parseWatchlist(raw) {
  const parts = String(raw || '').split(',').map(normalizeSymbol).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    if (!SYMBOL_RE.test(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(metaForSymbol(p));
  }
  return out.length ? out.slice(0, 30) : DEFAULT_STOCK_WATCHLIST.map((w) => ({ ...w }));
}

const posNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const round = (n, d = 2) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);
const pct = (price, prev) => (price && prev ? Math.round((price / prev - 1) * 10000) / 100 : null);

class ProviderError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** Deterministic demo quote: base price ± up to ~1.5 %, changes slowly with time (10 min buckets). */
export function mockQuote(meta, nowMs) {
  const bucket = Math.floor(nowMs / 600_000);
  let h = bucket >>> 0;
  for (const c of meta.symbol) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  const r = ((h % 3001) - 1500) / 100_000; // -1.5 % .. +1.5 %
  const price = round(meta.mockPrice * (1 + r));
  const previousClose = round(meta.mockPrice);
  return { price, previousClose, changePct: pct(price, previousClose), currency: meta.currency, marketTime: new Date(bucket * 600_000).toISOString() };
}

async function fetchJson(fetchImpl, url, { timeoutMs, headers = {} }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: { ...headers }, signal: ctrl.signal });
    if (res.status === 429) throw new ProviderError('limite de requêtes atteinte (HTTP 429)', 'rate_limited');
    if (res.status === 401 || res.status === 403) throw new ProviderError('clé API refusée (HTTP ' + res.status + ')', 'invalid_key');
    if (res.status === 404) throw new ProviderError('symbole introuvable (HTTP 404)', 'not_found');
    if (!res.ok) throw new ProviderError('HTTP ' + res.status, 'http_error');
    return await res.json();
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    if (e && e.name === 'AbortError') throw new ProviderError('délai dépassé', 'timeout');
    throw new ProviderError('fournisseur injoignable', 'unreachable');
  } finally {
    clearTimeout(t);
  }
}

const BROWSER_UA = 'Mozilla/5.0';

async function yahooQuote(symbol, o) {
  const url = o.yahooUrl + '/' + encodeURIComponent(symbol) + '?range=1d&interval=1d';
  const body = await fetchJson(o.fetchImpl, url, { timeoutMs: o.timeoutMs, headers: { 'User-Agent': BROWSER_UA } });
  const r = body && body.chart && Array.isArray(body.chart.result) ? body.chart.result[0] : null;
  const m = r && r.meta;
  const price = posNum(m && m.regularMarketPrice);
  if (!price) throw new ProviderError('prix absent dans la réponse Yahoo', 'no_price');
  const previousClose = posNum(m.chartPreviousClose ?? m.previousClose);
  return {
    price: round(price, 4), previousClose: round(previousClose, 4), changePct: pct(price, previousClose),
    currency: m.currency || null, exchange: m.fullExchangeName || null, name: m.longName || m.shortName || null,
    marketTime: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null,
  };
}

async function alphaVantageQuote(symbol, o) {
  if (!o.apiKey) throw new ProviderError('STOCKS_API_KEY manquant pour Alpha Vantage', 'missing_key');
  const url = o.alphavantageUrl + '?function=GLOBAL_QUOTE&symbol=' + encodeURIComponent(symbol) + '&apikey=' + encodeURIComponent(o.apiKey);
  const body = await fetchJson(o.fetchImpl, url, { timeoutMs: o.timeoutMs });
  if (body && (body.Note || body.Information)) throw new ProviderError('limite de requêtes Alpha Vantage ou clé refusée', 'rate_limited');
  if (body && body['Error Message']) throw new ProviderError('symbole ou requête refusé par Alpha Vantage', 'not_found');
  const q = body && body['Global Quote'];
  const price = posNum(q && q['05. price']);
  if (!price) throw new ProviderError('prix absent dans la réponse Alpha Vantage', 'no_price');
  const previousClose = posNum(q['08. previous close']);
  return { price: round(price, 4), previousClose: round(previousClose, 4), changePct: pct(price, previousClose), currency: null, marketTime: q['07. latest trading day'] || null };
}

async function finnhubQuote(symbol, o) {
  if (!o.apiKey) throw new ProviderError('STOCKS_API_KEY manquant pour Finnhub', 'missing_key');
  const url = o.finnhubUrl + '?symbol=' + encodeURIComponent(symbol) + '&token=' + encodeURIComponent(o.apiKey);
  const body = await fetchJson(o.fetchImpl, url, { timeoutMs: o.timeoutMs });
  if (body && body.error) throw new ProviderError('Finnhub : ' + String(body.error).slice(0, 80), 'provider_error');
  const price = posNum(body && body.c);
  if (!price) throw new ProviderError('prix absent dans la réponse Finnhub', 'no_price');
  const previousClose = posNum(body.pc);
  return { price: round(price, 4), previousClose: round(previousClose, 4), changePct: pct(price, previousClose), currency: null, marketTime: body.t ? new Date(body.t * 1000).toISOString() : null };
}

const FETCHERS = { yahoo: yahooQuote, alphavantage: alphaVantageQuote, finnhub: finnhubQuote };

export function createStockService({
  provider = 'yahoo', apiKey = '', watchlist, fetchImpl = globalThis.fetch, now = () => Date.now(),
  cacheMs, timeoutMs = 8_000, minIntervalMs = 250,
  yahooUrl = 'https://query1.finance.yahoo.com/v8/finance/chart',
  alphavantageUrl = 'https://www.alphavantage.co/query',
  finnhubUrl = 'https://finnhub.io/api/v1/quote',
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const requested = String(provider || 'yahoo').trim().toLowerCase();
  const known = STOCK_PROVIDERS.includes(requested);
  const prov = known ? requested : 'mock';
  const list = Array.isArray(watchlist) && watchlist.length ? watchlist : DEFAULT_STOCK_WATCHLIST.map((w) => ({ ...w }));
  const bySymbol = new Map(list.map((w) => [w.symbol, w]));
  // Keyed free tiers are tight (Alpha Vantage ~25/day) → longer cache by default.
  const ttl = cacheMs ?? (prov === 'alphavantage' ? 30 * 60_000 : prov === 'finnhub' ? 60_000 : 60_000);
  const cache = new Map(); // symbol -> { at, quote }
  const lastGood = new Map(); // symbol -> live quote
  let chain = Promise.resolve();
  let lastCallAt = 0;

  /** Serialise upstream calls and keep a small gap between them. */
  function serialFetch(fn) {
    const run = async () => {
      const wait = lastCallAt + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        lastCallAt = now();
      }
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }

  function mockEntry(meta, extra = {}) {
    const q = mockQuote(meta, now());
    return {
      symbol: meta.symbol, name: meta.name, region: meta.region, exchange: meta.exchange, currency: q.currency,
      price: q.price, previousClose: q.previousClose, changePct: q.changePct, marketTime: q.marketTime,
      source: 'mock', mock: true, stale: false, tradable: false, ...extra,
    };
  }

  async function quoteFor(meta) {
    const hit = cache.get(meta.symbol);
    if (hit && now() - hit.at < ttl) return hit.value;
    let value;
    if (prov === 'mock') {
      value = mockEntry(meta);
    } else {
      try {
        const q = await serialFetch(() => FETCHERS[prov](meta.symbol, { fetchImpl, apiKey, timeoutMs, yahooUrl, alphavantageUrl, finnhubUrl }));
        value = {
          symbol: meta.symbol, name: q.name || meta.name, region: meta.region, exchange: q.exchange || meta.exchange,
          currency: q.currency || meta.currency, price: q.price, previousClose: q.previousClose, changePct: q.changePct,
          marketTime: q.marketTime, source: prov, mock: false, stale: false, tradable: false,
        };
        lastGood.set(meta.symbol, value);
      } catch (e) {
        const why = (e && e.message) || String(e);
        const code = (e && e.code) || 'provider_error';
        const good = lastGood.get(meta.symbol);
        if (good) value = { ...good, stale: true, providerError: why, providerErrorCode: code };
        else value = mockEntry(meta, { stale: true, providerError: why, providerErrorCode: code });
        // Errors are cached briefly so a failing provider is not hammered.
        cache.set(meta.symbol, { at: now() - Math.max(0, ttl - 30_000), value });
        return value;
      }
    }
    cache.set(meta.symbol, { at: now(), value });
    return value;
  }

  /**
   * symbolsRaw: optional comma-separated list (?symbols=). Only watchlist symbols are allowed.
   * Returns { status, body }.
   */
  async function get(symbolsRaw) {
    let metas = list;
    if (symbolsRaw != null && String(symbolsRaw).trim() !== '') {
      const wanted = String(symbolsRaw).split(',').map(normalizeSymbol).filter(Boolean);
      if (!wanted.length || wanted.length > 30) return { status: 400, body: { ok: false, code: 'invalid_symbols', error: 'Paramètre symbols invalide' } };
      const bad = wanted.filter((s) => !SYMBOL_RE.test(s));
      if (bad.length) return { status: 400, body: { ok: false, code: 'invalid_symbols', error: 'Symbole invalide : ' + bad.join(', ').slice(0, 80) } };
      const unknown = wanted.filter((s) => !bySymbol.has(s));
      if (unknown.length) return { status: 404, body: { ok: false, code: 'symbol_not_in_watchlist', error: 'Symbole hors liste de suivi : ' + unknown.join(', '), watchlist: list.map((w) => w.symbol) } };
      metas = [...new Set(wanted)].map((s) => bySymbol.get(s));
    }
    const quotes = [];
    for (const m of metas) quotes.push(await quoteFor(m));
    const body = {
      ok: true, at: new Date(now()).toISOString(), provider: prov, readOnly: true, tradable: false, note: STOCKS_NOTE,
      watchlist: list.map((w) => w.symbol), quotes,
    };
    if (!known) body.providerWarning = 'STOCKS_PROVIDER inconnu (' + requested.slice(0, 20) + '), repli sur mock';
    if ((prov === 'alphavantage' || prov === 'finnhub') && !apiKey) body.providerWarning = 'STOCKS_API_KEY absent : cotations de démonstration (mock)';
    return { status: 200, body };
  }

  /** True if the symbol is a stock of the watchlist (or looks like an exchange-suffixed stock, e.g. MC.PA). */
  function isStockSymbol(v) {
    const s = normalizeSymbol(v).replace(/[\/\s]/g, '');
    if (!s) return false;
    if (bySymbol.has(s) || DEFAULT_STOCK_WATCHLIST.some((w) => w.symbol === s)) return true;
    return /^[A-Z0-9]{1,10}\.[A-Z]{1,4}$/.test(s);
  }

  return { get, isStockSymbol, provider: prov, watchlist: list.map((w) => w.symbol) };
}
