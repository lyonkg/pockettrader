/** Public, keyless endpoints used by the Kraken paper mode. */

/** Public signal feed (dedicated `signals` branch, served by raw.githubusercontent.com with CORS *). */
export const SIGNAL_FEED_URL = 'https://raw.githubusercontent.com/lyonkg/pockettrader/signals/signals.json';
export const SIGNAL_POLL_MS = 60_000;
export const PRICE_POLL_MS = 30_000;
/** Kraken public REST ticker — allows CORS for simple GETs (Access-Control-Allow-Origin reflects the origin). */
export const KRAKEN_TICKER_URL = 'https://api.kraken.com/0/public/Ticker';
export const COINGECKO_EUR_URL = 'https://api.coingecko.com/api/v3/simple/price';
export const NET_TIMEOUT_MS = 8_000;
