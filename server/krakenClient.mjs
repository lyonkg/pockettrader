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

export function createKrakenClient({ apiKey = '', apiSecret = '', baseUrl = 'https://api.kraken.com', fetchImpl = globalThis.fetch, timeoutMs = 10_000, nonce = createNonce() } = {}) {
  async function call(url, init) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      throw new KrakenError('Kraken injoignable : ' + (e && e.name === 'AbortError' ? 'délai dépassé' : (e && e.message) || String(e)));
    } finally {
      clearTimeout(t);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new KrakenError('Réponse Kraken illisible (HTTP ' + res.status + ')');
    }
    if (body && Array.isArray(body.error) && body.error.length) throw new KrakenError('Kraken : ' + body.error.join(', '), body.error);
    if (!res.ok) throw new KrakenError('Kraken HTTP ' + res.status);
    return body.result;
  }

  async function publicCall(method, params = {}) {
    const qs = new URLSearchParams(params).toString();
    return call(baseUrl + '/0/public/' + method + (qs ? '?' + qs : ''), { method: 'GET' });
  }

  async function privateCall(method, params = {}) {
    if (!apiKey || !apiSecret) throw new KrakenError('Clés Kraken non configurées sur le serveur');
    const path = '/0/private/' + method;
    const n = nonce();
    const clean = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== false) clean[k] = String(v);
    const postData = new URLSearchParams({ nonce: n, ...clean }).toString();
    return call(baseUrl + path, {
      method: 'POST',
      headers: {
        'API-Key': apiKey,
        'API-Sign': signRequest(path, n, postData, apiSecret),
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'User-Agent': 'PocketTrader-Bridge/1.3.0',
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
