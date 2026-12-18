/**
 * Minimal, zero-dependency client for the official Kraken Spot REST API (https://api.kraken.com).
 * Signature: API-Sign = base64(HMAC-SHA512(uriPath + SHA256(nonce + postData), base64Decode(secret))).
 */
import { createHash, createHmac } from 'node:crypto';

/** Kraken pairs allowed by PocketTrader (CKB is not listed on Kraken and is always rejected). */
export const PAIRS = {
  BTC: { asset: 'BTC', pair: 'XXBTZEUR', tickerKey: 'XXBTZEUR', orderMin: 0.00006, lotDecimals: 8, priceDecimals: 1 },
  ALGO: { asset: 'ALGO', pair: 'ALGOEUR', tickerKey: 'ALGOEUR', orderMin: 41, lotDecimals: 8, priceDecimals: 5 },
  STRK: { asset: 'STRK', pair: 'STRKEUR', tickerKey: 'STRKEUR', orderMin: 200, lotDecimals: 5, priceDecimals: 5 },
  // Kraken /0/public/AssetPairs NEAREUR (Dec 2026): ordermin 1, lot_decimals 8, pair_decimals 4.
  NEAR: { asset: 'NEAR', pair: 'NEAREUR', tickerKey: 'NEAREUR', orderMin: 1, lotDecimals: 8, priceDecimals: 4 },
};
export const ALLOWED_PAIRS = Object.values(PAIRS).map((p) => p.pair);

/** Compute the API-Sign header. */
export function signRequest(uriPath, nonce, postData, secretB64) {
  const sha = createHash('sha256').update(String(nonce) + postData).digest();
  return createHmac('sha512', Buffer.from(secretB64, 'base64'))
    .update(Buffer.concat([Buffer.from(uriPath), sha]))
    .digest('base64');
}

/** Strictly increasing millisecond nonce generator. */
export function createNonce(now = () => Date.now()) {
  let last = 0;
  return () => {
    const t = now();
    last = t > last ? t : last + 1;
    return String(last);
  };
}

export class KrakenError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'KrakenError';
    this.errors = errors;
  }
}


/**
 * Classification of Kraken errors into stable codes, HTTP statuses and clear French messages.
 * Only Kraken's own error strings (e.g. "EAPI:Invalid key") are inspected; secrets never appear here.
 */
const ERROR_RULES = [
  { re: /EAPI:Invalid key/i, code: 'kraken_invalid_key', status: 401,
    message: 'Clé API Kraken invalide (EAPI:Invalid key) : vérifiez KRAKEN_API_KEY dans server/.env, ou recréez la clé sur Kraken Pro.' },
  { re: /EAPI:Invalid signature/i, code: 'kraken_invalid_signature', status: 401,
    message: 'Signature Kraken invalide (EAPI:Invalid signature) : KRAKEN_API_SECRET est incorrect ou mal copié dans server/.env.' },
  { re: /EGeneral:Permission denied|EGeneral:Invalid permissions|EAPI:Invalid permissions/i, code: 'kraken_permission_denied', status: 403,
    message: 'Permission refusée par Kraken : la clé n’a pas la permission nécessaire (Query Funds, Query Open/Closed Orders & Trades, Create & Modify Orders, Cancel/Close Orders).' },
  { re: /EAPI:Invalid nonce/i, code: 'kraken_invalid_nonce', status: 409,
    message: 'Nonce Kraken invalide (EAPI:Invalid nonce) : une autre application utilise peut-être la même clé. Créez une clé dédiée à PocketTrader.' },
  { re: /Rate limit exceeded|EGeneral:Temporary lockout/i, code: 'kraken_rate_limited', status: 429,
    message: 'Limite de requêtes Kraken atteinte : patientez quelques secondes avant de réessayer.' },
  { re: /EOrder:Insufficient funds/i, code: 'kraken_insufficient_funds', status: 422,
    message: 'Fonds insuffisants sur le compte Kraken (EOrder:Insufficient funds).' },
  { re: /EOrder:Order minimum not met/i, code: 'kraken_min_order', status: 422,
    message: 'Volume inférieur au minimum Kraken pour cette paire (EOrder:Order minimum not met).' },
  { re: /EQuery:Unknown asset pair|EQuery:Invalid asset pair/i, code: 'kraken_unknown_pair', status: 422,
    message: 'Paire inconnue de Kraken.' },
  { re: /EService:(Unavailable|Busy|Market in cancel_only|Market in post_only|Deadline elapsed)|EGeneral:Internal error/i, code: 'kraken_unavailable', status: 503,
    message: 'Service Kraken temporairement indisponible : réessayez plus tard.' },
];

/** Map Kraken error strings / HTTP status to { code, status, message } (French). */
export function classifyKrakenErrors(errors = [], httpStatus = 200) {
  const list = (Array.isArray(errors) ? errors : [errors]).map((e) => String(e));
  for (const rule of ERROR_RULES) {
    if (list.some((e) => rule.re.test(e))) return { code: rule.code, status: rule.status, message: rule.message };
  }
  if (httpStatus === 429) return { code: 'kraken_rate_limited', status: 429, message: ERROR_RULES[4].message };
  if (httpStatus === 401 || httpStatus === 403) {
    return { code: 'kraken_invalid_key', status: 401, message: 'Kraken a refusé l’authentification (HTTP ' + httpStatus + ') : vérifiez KRAKEN_API_KEY et KRAKEN_API_SECRET dans server/.env.' };
  }
  if (httpStatus >= 500) return { code: 'kraken_unavailable', status: 503, message: 'Service Kraken indisponible (HTTP ' + httpStatus + ') : réessayez plus tard.' };
  // Unknown Kraken error: keep Kraken's wording (it never contains secrets) but cap its length.
  const detail = list.join(', ').slice(0, 200);
  return { code: 'kraken_error', status: 502, message: detail ? 'Kraken : ' + detail : 'Erreur Kraken (HTTP ' + httpStatus + ')' };
}

/** Kraken "warning" entries (e.g. "WOrder:Rate limit warning") are not failures. */
function isFailure(e) {
  return !/^W/i.test(String(e));
}

/** Remove any secret value that might accidentally appear in a message. */
export function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) if (s && String(s).length >= 6) out = out.split(String(s)).join('[masqué]');
  return out;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Small client-side throttle for public calls: at most one public request every minIntervalMs,
 * and a short cache so repeated price requests do not hammer Kraken.
 */
export function createPublicThrottle({ minIntervalMs = 1000, now = () => Date.now(), sleepFn = sleep } = {}) {
  let chain = Promise.resolve();
  let last = -Infinity;
  return function schedule(fn) {
    const run = chain.then(async () => {
      const wait = last + minIntervalMs - now();
      if (wait > 0) await sleepFn(wait);
      try {
        return await fn();
      } finally {
        last = now();
      }
    });
    chain = run.catch(() => {});
    return run;
  };
}

export function createKrakenClient({
  apiKey = '', apiSecret = '', baseUrl = 'https://api.kraken.com', fetchImpl = globalThis.fetch, timeoutMs = 10_000, nonce = createNonce(),
  publicMinIntervalMs = 1000, publicCacheMs = 5000, publicRetries = 2, now = () => Date.now(), sleepFn = sleep,
} = {}) {
  const secrets = [apiKey, apiSecret];
  const throttle = createPublicThrottle({ minIntervalMs: publicMinIntervalMs, now, sleepFn });
  const cache = new Map();

  function fail(message, errors, code, status, retryAfterMs) {
    const err = new KrakenError(redactSecrets(message, secrets), errors);
    err.code = code;
    err.status = status;
    if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
    return err;
  }

  async function call(url, init) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      const why = e && e.name === 'AbortError' ? 'délai dépassé' : (e && e.message) || String(e);
      throw fail('Kraken injoignable : ' + why, [], 'kraken_unreachable', 502);
    } finally {
      clearTimeout(t);
    }
    let retryAfterMs;
    try {
      const ra = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('retry-after')) : NaN;
      if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra * 1000, 30_000);
    } catch {}
    let body;
    try {
      body = await res.json();
    } catch {
      if (res.status === 429) {
        const c = classifyKrakenErrors([], 429);
        throw fail(c.message, [], c.code, c.status, retryAfterMs);
      }
      throw fail('Réponse Kraken illisible (HTTP ' + res.status + ')', [], res.status >= 500 ? 'kraken_unavailable' : 'kraken_bad_response', res.status >= 500 ? 503 : 502);
    }
    const errs = body && Array.isArray(body.error) ? body.error.filter(isFailure) : [];
    if (errs.length || !res.ok) {
      const c = classifyKrakenErrors(errs, res.status);
      throw fail(c.message, errs.map((e) => String(e).slice(0, 200)), c.code, c.status, retryAfterMs);
    }
    return body.result;
  }

  async function publicCall(method, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const key = method + '?' + qs;
    const hit = cache.get(key);
    if (publicCacheMs > 0 && hit && now() - hit.at < publicCacheMs) return hit.value;
    const url = baseUrl + '/0/public/' + method + (qs ? '?' + qs : '');
    let attempt = 0;
    for (;;) {
      try {
        const value = await throttle(() => call(url, { method: 'GET' }));
        if (publicCacheMs > 0) cache.set(key, { at: now(), value });
        return value;
      } catch (e) {
        // Public calls are read-only: safe to retry with exponential backoff after a rate limit.
        if (e instanceof KrakenError && e.code === 'kraken_rate_limited' && attempt < publicRetries) {
          attempt += 1;
          await sleepFn(e.retryAfterMs ?? 1000 * 2 ** (attempt - 1));
          continue;
        }
        throw e;
      }
    }
  }

  async function privateCall(method, params = {}) {
    if (!apiKey || !apiSecret) throw fail('Clés Kraken non configurées sur le serveur (KRAKEN_API_KEY / KRAKEN_API_SECRET dans server/.env)', [], 'kraken_not_configured', 503);
    const path = '/0/private/' + method;
    const n = nonce();
    const clean = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== false) clean[k] = String(v);
    const postData = new URLSearchParams({ nonce: n, ...clean }).toString();
    // Private calls (orders!) are never retried automatically, to avoid duplicate orders.
    return call(baseUrl + path, {
      method: 'POST',
      headers: {
        'API-Key': apiKey,
        'API-Sign': signRequest(path, n, postData, apiSecret),
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'User-Agent': 'PocketTrader-Bridge/1.3.1',
      },
      body: postData,
    });
  }

  return {
    configured: Boolean(apiKey && apiSecret),
    publicCall,
    privateCall,
    ticker: (pair) => publicCall('Ticker', { pair }),
    balance: () => privateCall('Balance'),
    openOrders: () => privateCall('OpenOrders'),
    closedOrders: () => privateCall('ClosedOrders'),
    /** AddOrder. validate=true asks Kraken to check the order without placing it. */
    addOrder: ({ pair, type, ordertype, volume, price, validate, userref }) =>
      privateCall('AddOrder', { pair, type, ordertype, volume, price, userref, validate: validate ? 'true' : undefined }),
    cancelAll: () => privateCall('CancelAll'),
  };
}
