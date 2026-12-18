/**
 * Configuration du serveur passerelle Kraken de PocketTrader.
 * Lit server/.env (s'il existe) puis process.env (process.env a priorité).
 * Aucune valeur secrète n'est jamais journalisée ni renvoyée par l'API.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
export const VERSION = '1.3.0';

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://lyonkg.github.io',
  'http://localhost:8081',
  'http://127.0.0.1:8081',
  'http://localhost:8787',
  'http://127.0.0.1:8787',
  'http://localhost:19006',
];

/** Parse a .env file (KEY=VALUE, # comments, optional quotes). */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

function num(v, def, min, max) {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/**
 * Build the effective config. env defaults to server/.env merged with process.env.
 * Hard ceilings: MAX_ORDER_EUR <= 20 and MAX_DAILY_EUR <= 50 unless ALLOW_HIGHER_LIMITS=yes (documented, discouraged).
 */
export function loadConfig(env) {
  let e = env;
  if (!e) {
    const file = process.env.BRIDGE_ENV_FILE || join(SERVER_DIR, '.env');
    const fromFile = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
    e = { ...fromFile, ...process.env };
  }
  const allowHigher = String(e.ALLOW_HIGHER_LIMITS || '').toLowerCase() === 'yes';
  const modeRaw = String(e.BRIDGE_MODE || 'paper').trim().toLowerCase();
  const mode = modeRaw === 'live' ? 'live' : 'paper';
  const origins = String(e.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const cfg = {
    version: VERSION,
    mode,
    modeWarning: modeRaw !== 'live' && modeRaw !== 'paper' ? 'BRIDGE_MODE inconnu, repli sur paper' : undefined,
    host: String(e.HOST || '127.0.0.1').trim(),
    port: Math.floor(num(e.PORT, 8787, 1, 65535)),
    apiKey: String(e.KRAKEN_API_KEY || '').trim(),
    apiSecret: String(e.KRAKEN_API_SECRET || '').trim(),
    bridgeToken: String(e.BRIDGE_TOKEN || '').trim(),
    maxOrderEur: num(e.MAX_ORDER_EUR, 20, 1, allowHigher ? 500 : 20),
    maxDailyEur: num(e.MAX_DAILY_EUR, 50, 1, allowHigher ? 2000 : 50),
    maxOrdersPerDay: Math.floor(num(e.MAX_ORDERS_PER_DAY, 5, 1, 50)),
    cooldownMin: num(e.COOLDOWN_MIN, 15, 0, 24 * 60),
    paperStartEur: num(e.PAPER_START_EUR, 1000, 0, 1e7),
    allowedOrigins: origins.length ? origins : DEFAULT_ALLOWED_ORIGINS,
    dataDir: String(e.BRIDGE_DATA_DIR || join(SERVER_DIR, 'data')),
    krakenBaseUrl: String(e.KRAKEN_BASE_URL || 'https://api.kraken.com').replace(/\/+$/, ''),
    coingeckoUrl: String(e.COINGECKO_BASE_URL || 'https://api.coingecko.com/api/v3/simple/price').replace(/\/+$/, ''),
    // Read-only stock quotes (GET /stocks). Key stays server-side.
    stocksProvider: String(e.STOCKS_PROVIDER || 'yahoo').trim().toLowerCase(),
    stocksApiKey: String(e['STOCKS_API_KEY'] || '').trim(),
    stocksWatchlist: String(e.STOCKS_WATCHLIST || '').trim(),
    stocksCacheSec: e.STOCKS_CACHE_SEC === undefined || e.STOCKS_CACHE_SEC === '' ? undefined : num(e.STOCKS_CACHE_SEC, 60, 5, 24 * 3600),
  };
  if (cfg.maxOrderEur > cfg.maxDailyEur) cfg.maxOrderEur = cfg.maxDailyEur;
  return cfg;
}

export function krakenConfigured(cfg) {
  return Boolean(cfg.apiKey && cfg.apiSecret);
}

/** Problems that must stop the server from starting (never includes secret values). */
export function configErrors(cfg) {
  const errs = [];
  if (cfg.bridgeToken && cfg.bridgeToken.length < 16) errs.push('BRIDGE_TOKEN doit faire au moins 16 caractères');
  if (cfg.mode === 'live') {
    if (!krakenConfigured(cfg)) errs.push('BRIDGE_MODE=live exige KRAKEN_API_KEY et KRAKEN_API_SECRET');
    if (!cfg.bridgeToken) errs.push('BRIDGE_MODE=live exige BRIDGE_TOKEN');
  }
  if (cfg.apiSecret && Buffer.from(cfg.apiSecret, 'base64').length < 32) {
    errs.push('KRAKEN_API_SECRET ne ressemble pas à une clé privée Kraken (base64)');
  }
  return errs;
}
