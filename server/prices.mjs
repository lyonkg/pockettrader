/**
 * GET /prices — EUR prices for the watchlist assets.
 * BTC, ALGO, STRK, NEAR: Kraken public Ticker (/0/public/Ticker).
 * CKB: NOT listed on Kraken (checked against /0/public/AssetPairs) → optional CoinGecko EUR price,
 *      clearly labelled as non-Kraken and not tradable. No key is ever used here.
 */
import { PAIRS } from './krakenClient.mjs';

export const CKB_COINGECKO_ID = 'nervos-network';
export const CKB_NOTE = 'CKB n’est pas coté sur Kraken : prix indicatif CoinGecko, non négociable via ce serveur.';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function createPriceService({ kraken, coingeckoUrl = 'https://api.coingecko.com/api/v3/simple/price', fetchImpl = globalThis.fetch, now = () => Date.now(), ckbCacheMs = 60_000, timeoutMs = 8_000 } = {}) {
  let ckbCache = null;

  async function ckbPrice() {
    if (ckbCache && now() - ckbCache.at < ckbCacheMs) return ckbCache.value;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(coingeckoUrl + '?ids=' + CKB_COINGECKO_ID + '&vs_currencies=eur,usd', { method: 'GET', signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      const row = body && body[CKB_COINGECKO_ID];
      const value = { eur: num(row && row.eur), usd: num(row && row.usd) };
      if (value.eur == null) throw new Error('prix absent');
      ckbCache = { at: now(), value };
      return value;
    } finally {
      clearTimeout(t);
    }
  }

  async function get() {
    const out = { ok: true, quote: 'EUR', at: new Date(now()).toISOString(), prices: {} };
    const assets = Object.keys(PAIRS);
    let krakenErr = null;
    let result = {};
    try {
      result = (await kraken.ticker(assets.map((a) => PAIRS[a].pair).join(','))) || {};
    } catch (e) {
      krakenErr = e;
    }
    for (const a of assets) {
      const p = PAIRS[a];
      const t = result[p.tickerKey] || result[p.pair];
      const last = t ? num(t.c && t.c[0]) : null;
      out.prices[a] = {
        pair: p.pair,
        source: 'kraken',
        krakenListed: true,
        tradable: true,
        last,
        bid: t ? num(t.b && t.b[0]) : null,
        ask: t ? num(t.a && t.a[0]) : null,
        open24h: t ? num(t.o) : null,
      };
      if (out.prices[a].last && out.prices[a].open24h) {
        out.prices[a].change24hPct = Math.round((out.prices[a].last / out.prices[a].open24h - 1) * 10000) / 100;
      }
    }
    if (krakenErr) {
      out.krakenError = krakenErr.message;
      out.krakenErrorCode = krakenErr.code || 'kraken_error';
    }

    const ckb = { source: 'coingecko', krakenListed: false, tradable: false, note: CKB_NOTE, last: null, usd: null };
    try {
      const v = await ckbPrice();
      ckb.last = v.eur;
      ckb.usd = v.usd;
    } catch (e) {
      ckb.error = 'Prix CKB CoinGecko indisponible : ' + ((e && e.message) || String(e));
    }
    out.prices.CKB = ckb;

    if (krakenErr && assets.every((a) => out.prices[a].last == null)) {
      const status = Number.isInteger(krakenErr.status) ? krakenErr.status : 502;
      return { status, body: { ...out, ok: false, code: out.krakenErrorCode, error: krakenErr.message } };
    }
    return { status: 200, body: out };
  }

  return { get };
}
