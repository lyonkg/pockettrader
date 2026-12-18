#!/usr/bin/env node
/**
 * PocketTrader — serveur passerelle Kraken (v1.3.0). Zéro dépendance, Node.js 18+.
 *
 * Les clés Kraken restent sur ce serveur (server/.env). La PWA ne connaît qu'un jeton
 * local (BRIDGE_TOKEN) et ne voit jamais les clés. Toutes les limites de risque sont
 * ré-appliquées ici : 20 €/ordre, 50 €/jour, 5 ordres/jour, 15 min par actif,
 * paires XXBTZEUR / ALGOEUR / STRKEUR / NEAREUR uniquement (CKB refusé), arrêt d'urgence persistant.
 *
 *   npm run server                     # démarre sur http://127.0.0.1:8787 (BRIDGE_MODE=paper par défaut)
 *   node server/index.mjs --gen-token  # génère un BRIDGE_TOKEN aléatoire
 */
import http from 'node:http';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { configErrors, krakenConfigured, loadConfig } from './config.mjs';
import { createKrakenClient, KrakenError, PAIRS } from './krakenClient.mjs';
import { createPriceService } from './prices.mjs';
import { createStockService, parseWatchlist } from './stocks.mjs';
import { audit, checkOrder, dayKey, loadState, saveState, usageForDay, volumeFor } from './risk.mjs';

const MAX_BODY = 10_000;

function tokenOk(header, expected) {
  if (!expected) return false;
  const m = /^Bearer\s+(.+)$/i.exec(String(header || '').trim());
  if (!m) return false;
  // Compare fixed-length digests so neither content nor length leaks through timing.
  const a = createHash('sha256').update(m[1].trim()).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function round(n, d) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

/**
 * Create the bridge HTTP server (not listening yet).
 * deps: { cfg, kraken?, now?, persist? } — injectable for tests.
 */
export function createBridgeServer({ cfg, kraken, now = () => Date.now(), persist = true, log = () => {} } = {}) {
  if (!cfg) cfg = loadConfig();
  const client = kraken || createKrakenClient({ apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, baseUrl: cfg.krakenBaseUrl });
  const state = loadState(cfg, now());
  const limits = { maxOrderEur: cfg.maxOrderEur, maxDailyEur: cfg.maxDailyEur, maxOrdersPerDay: cfg.maxOrdersPerDay, cooldownMin: cfg.cooldownMin };
  const save = () => {
    if (persist) saveState(cfg, state);
  };
  let queue = Promise.resolve();
  const serial = (fn) => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const authFails = [];
  const prices = createPriceService({ kraken: client, coingeckoUrl: cfg.coingeckoUrl, now });
  const stocks = createStockService({
    provider: cfg.stocksProvider,
    apiKey: cfg.stocksApiKey,
    watchlist: parseWatchlist(cfg.stocksWatchlist),
    cacheMs: cfg.stocksCacheSec ? cfg.stocksCacheSec * 1000 : undefined,
    now,
  });

  /** HTTP status + code + French message for an error coming from Kraken (never contains secrets). */
  function krakenFailure(e) {
    const code = (e && e.code) || 'kraken_error';
    const status = e && Number.isInteger(e.status) ? e.status : 502;
    return { status, code, error: e && e.message ? e.message : String(e) };
  }

  function cors(req, res, any) {
    const origin = String(req.headers.origin || '').replace(/\/+$/, '');
    if (origin && cfg.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    } else if (any) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
  }

  function send(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
  }

  function readJson(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error('Requête trop volumineuse'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) return resolve({});
        try {
          const v = JSON.parse(raw);
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
          resolve(v);
        } catch {
          reject(Object.assign(new Error('JSON invalide'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  function health() {
    const usage = usageForDay(state.orders, now());
    return {
      ok: true,
      name: 'pockettrader-kraken-bridge',
      version: cfg.version,
      mode: cfg.mode,
      krakenConfigured: krakenConfigured(cfg),
      tokenConfigured: Boolean(cfg.bridgeToken),
      killSwitch: state.killSwitch,
      limits,
      allowedPairs: Object.values(PAIRS).map((p) => p.pair),
      dailySpentEur: usage.spentEur,
      dailyOrdersCount: usage.count,
      serverTime: new Date(now()).toISOString(),
    };
  }

  async function balance() {
    const out = { ok: true, mode: cfg.mode };
    if (cfg.mode === 'paper') {
      out.simulated = true;
      out.eur = round(state.paper.cashEur, 2);
      out.balances = { EUR: out.eur, ...state.paper.holdings };
    }
    if (krakenConfigured(cfg)) {
      try {
        const r = await client.balance();
        const eur = Number(r.ZEUR ?? r.EUR ?? 0);
        out.kraken = { eur: round(eur, 2), balances: r };
        if (cfg.mode === 'live') {
          out.simulated = false;
          out.eur = out.kraken.eur;
          out.balances = r;
        }
      } catch (e) {
        const f = krakenFailure(e);
        out.krakenError = f.error;
        out.krakenErrorCode = f.code;
        if (cfg.mode === 'live') return { status: f.status, body: { ok: false, mode: cfg.mode, code: f.code, error: f.error } };
      }
    }
    return { status: 200, body: out };
  }

  async function orders() {
    const body = { ok: true, mode: cfg.mode, orders: state.orders.slice(-50).reverse() };
    if (cfg.mode === 'live' && krakenConfigured(cfg)) {
      try {
        const r = await client.openOrders();
        body.krakenOpenOrders = r && r.open ? r.open : {};
      } catch (e) {
        body.krakenError = e.message;
        body.krakenErrorCode = e && e.code ? e.code : 'kraken_error';
      }
    }
    return { status: 200, body };
  }

  async function priceFor(asset, side) {
    const p = PAIRS[asset];
    const r = await client.ticker(p.pair);
    const t = r && (r[p.tickerKey] || r[Object.keys(r)[0]]);
    const ask = Number(t && t.a && t.a[0]);
    const bid = Number(t && t.b && t.b[0]);
    const last = Number(t && t.c && t.c[0]);
    const px = side === 'buy' ? ask || last : bid || last;
    if (!Number.isFinite(px) || px <= 0) throw new KrakenError('Prix Kraken indisponible pour ' + p.pair);
    return px;
  }

  async function placeOrder(input) {
    const ts = now();
    const validateOnly = input.validateOnly === true;
    const ordertype = input.ordertype || 'market';
    const risk = checkOrder({ ...input, ordertype }, { limits, now: ts, orders: state.orders, killSwitchActive: state.killSwitch.active });
    if (!risk.ok) {
      audit(state, 'order_rejected', { code: risk.code, reason: risk.reason, asset: String(input.asset || input.pair || ''), amountEur: Number(input.amountEur) || null, validateOnly }, ts);
      save();
      return { status: risk.code === 'kill_switch' ? 423 : 422, body: { ok: false, code: risk.code, error: risk.reason } };
    }
    const { asset, pair, amountEur } = risk;
    const side = input.side;
    let price;
    try {
      price = ordertype === 'limit' ? round(Number(input.limitPrice), PAIRS[asset].priceDecimals) : await priceFor(asset, side);
    } catch (e) {
      const f = krakenFailure(e);
      return { status: f.status, body: { ok: false, code: 'no_price', krakenCode: f.code, error: f.error } };
    }
    const vol = volumeFor(asset, amountEur, price);
    if (vol.belowMin || vol.volume <= 0) {
      return { status: 422, body: { ok: false, code: 'min_size', error: 'Volume ' + vol.volume + ' ' + asset + ' < minimum Kraken (' + vol.orderMin + ')' } };
    }
    const id = 'bo-' + ts.toString(36) + '-' + randomBytes(3).toString('hex');
    const order = {
      id, ts, day: dayKey(ts), mode: cfg.mode, asset, pair, side, ordertype, amountEur, volume: vol.volume, price,
      signalId: typeof input.signalId === 'string' ? input.signalId.slice(0, 64) : undefined, validateOnly,
    };
    const kOrder = { pair, type: side, ordertype, volume: vol.volume.toFixed(PAIRS[asset].lotDecimals), price: ordertype === 'limit' ? String(price) : undefined };

    // 1) Dry run on Kraken when keys exist (always in live mode).
    let validation = null;
    if (krakenConfigured(cfg)) {
      try {
        const r = await client.addOrder({ ...kOrder, validate: true });
        validation = { ok: true, descr: r && r.descr ? r.descr : undefined };
      } catch (e) {
        audit(state, 'order_validate_failed', { id, asset, amountEur, error: e.message }, ts);
        save();
        const f = krakenFailure(e);
        return { status: f.status, body: { ok: false, code: 'kraken_validate', krakenCode: f.code, error: f.error } };
      }
    } else if (cfg.mode === 'live') {
      return { status: 503, body: { ok: false, code: 'not_configured', error: 'Clés Kraken non configurées sur le serveur (KRAKEN_API_KEY / KRAKEN_API_SECRET dans server/.env)' } };
    }

    if (validateOnly) {
      audit(state, 'order_validated', { id, asset, side, amountEur, volume: vol.volume, krakenChecked: Boolean(validation) }, ts);
      save();
      return {
        status: 200,
        body: {
          ok: true, mode: cfg.mode, validated: true, executed: false, krakenChecked: Boolean(validation),
          order: { ...order, status: 'validated' }, descr: validation && validation.descr,
          message: validation ? 'Ordre validé par Kraken (validate=true) — rien n’a été passé.' : 'Ordre validé par le serveur (simulation, clés Kraken absentes).',
        },
      };
    }

    if (cfg.mode === 'paper') {
      const cost = vol.volume * price;
      const fee = cost * 0.0026;
      if (side === 'buy') {
        if (cost + fee > state.paper.cashEur + 1e-9) return { status: 422, body: { ok: false, code: 'funds', error: 'Solde EUR simulé insuffisant sur le serveur' } };
        state.paper.cashEur = round(state.paper.cashEur - cost - fee, 6);
        state.paper.holdings[asset] = round((state.paper.holdings[asset] || 0) + vol.volume, 8);
      } else {
        if ((state.paper.holdings[asset] || 0) + 1e-12 < vol.volume) return { status: 422, body: { ok: false, code: 'funds', error: 'Aucune position ' + asset + ' simulée à vendre sur le serveur' } };
        state.paper.cashEur = round(state.paper.cashEur + cost - fee, 6);
        state.paper.holdings[asset] = round(state.paper.holdings[asset] - vol.volume, 8);
      }
      const done = { ...order, status: 'executed', simulated: true, costEur: round(cost, 2), feeEur: round(fee, 4) };
      state.orders.push(done);
      audit(state, 'order_executed_paper', { id, asset, side, amountEur, volume: vol.volume, price }, ts);
      save();
      return { status: 200, body: { ok: true, mode: 'paper', executed: true, simulated: true, order: done, message: 'Serveur en mode paper : ordre simulé, aucun ordre réel envoyé à Kraken.' } };
    }

    // 2) Live: place the real order (re-check the kill switch right before sending).
    if (state.killSwitch.active) return { status: 423, body: { ok: false, code: 'kill_switch', error: "Arrêt d'urgence actif sur le serveur" } };
    try {
      const r = await client.addOrder({ ...kOrder, validate: false });
      const txid = Array.isArray(r && r.txid) ? r.txid : [];
      const done = { ...order, status: 'executed', simulated: false, txid, descr: r && r.descr };
      state.orders.push(done);
      audit(state, 'order_placed_live', { id, asset, side, amountEur, volume: vol.volume, txid }, ts);
      save();
      return { status: 200, body: { ok: true, mode: 'live', executed: true, simulated: false, order: done, message: 'Ordre réel transmis à Kraken (' + (txid.join(', ') || 'sans txid') + ').' } };
    } catch (e) {
      state.orders.push({ ...order, status: 'failed', error: e.message });
      audit(state, 'order_live_failed', { id, asset, amountEur, error: e.message }, ts);
      save();
      const f = krakenFailure(e);
      return { status: f.status, body: { ok: false, code: 'kraken_order', krakenCode: f.code, error: f.error } };
    }
  }

  async function killSwitch(input) {
    const ts = now();
    const active = input.active !== false;
    const out = { ok: true, mode: cfg.mode };
    if (active) {
      state.killSwitch = { active: true, since: state.killSwitch.active ? state.killSwitch.since || ts : ts };
      if (cfg.mode === 'live' && krakenConfigured(cfg)) {
        try {
          const r = await client.cancelAll();
          out.cancelled = Number(r && r.count) || 0;
        } catch (e) {
          out.cancelError = e.message;
          out.cancelErrorCode = e && e.code ? e.code : 'kraken_error';
        }
      }
    } else {
      state.killSwitch = { active: false };
    }
    audit(state, active ? 'kill_switch_on' : 'kill_switch_off', { cancelled: out.cancelled, cancelError: out.cancelError }, ts);
    save();
    out.killSwitch = state.killSwitch;
    return { status: 200, body: out };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://bridge.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const isHealth = path === '/health';
    cors(req, res, isHealth);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }
    try {
      if (path === '/' && req.method === 'GET') {
        return send(res, 200, { ok: true, name: 'pockettrader-kraken-bridge', version: cfg.version, endpoints: ['GET /health', 'GET /balance', 'GET /orders', 'GET /prices', 'GET /stocks', 'POST /order', 'POST /kill-switch'] });
      }
      if (isHealth && req.method === 'GET') return send(res, 200, health());

      const routes = { 'GET /balance': 1, 'GET /orders': 1, 'GET /prices': 1, 'GET /stocks': 1, 'POST /order': 1, 'POST /kill-switch': 1 };
      const key = req.method + ' ' + path;
      if (!routes[key]) return send(res, 404, { ok: false, error: 'Route inconnue' });

      if (!cfg.bridgeToken) return send(res, 503, { ok: false, code: 'no_token', error: 'BRIDGE_TOKEN non configuré dans server/.env' });
      const t = now();
      while (authFails.length && t - authFails[0] > 60_000) authFails.shift();
      if (authFails.length >= 20) return send(res, 429, { ok: false, code: 'rate_limited', error: "Trop d'essais de jeton invalides, réessayez dans une minute" });
      if (!tokenOk(req.headers.authorization, cfg.bridgeToken)) {
        authFails.push(t);
        return send(res, 401, { ok: false, code: 'unauthorized', error: 'Jeton du serveur invalide ou manquant (Authorization: Bearer …)' });
      }

      let r;
      if (key === 'GET /balance') r = await balance();
      else if (key === 'GET /orders') r = await orders();
      else if (key === 'GET /prices') r = await prices.get();
      else if (key === 'GET /stocks') r = await stocks.get(url.searchParams.get('symbols'));
      else {
        const body = await readJson(req);
        if (key === 'POST /order' && (stocks.isStockSymbol(body.asset) || stocks.isStockSymbol(body.pair) || stocks.isStockSymbol(body.symbol))) {
          // Stocks are display-only: never forwarded to the Kraken order path.
          r = { status: 422, body: { ok: false, code: 'stock_not_tradable', error: 'Actions en lecture seule : aucun ordre sur actions n’est possible via ce serveur' } };
        } else {
          r = key === 'POST /order' ? await serial(() => placeOrder(body)) : await serial(() => killSwitch(body));
        }
      }
      log(key + ' -> ' + r.status);
      return send(res, r.status, r.body);
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      return send(res, status, { ok: false, error: status === 500 ? 'Erreur interne du serveur' : e.message });
    }
  });
  server.bridgeState = state;
  return server;
}

function isMain() {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === (process.argv[1].endsWith('.mjs') ? process.argv[1] : process.argv[1] + '');
  } catch {
    return false;
  }
}

if (isMain() || process.argv[1]?.endsWith('server/index.mjs')) {
  if (process.argv.includes('--gen-token')) {
    console.log(randomBytes(24).toString('base64url'));
    process.exit(0);
  }
  const cfg = loadConfig();
  const errs = configErrors(cfg);
  if (errs.length) {
    console.error('[bridge] Configuration invalide :\n - ' + errs.join('\n - '));
    process.exit(1);
  }
  const server = createBridgeServer({ cfg, log: (m) => console.log('[bridge] ' + new Date().toISOString() + ' ' + m) });
  server.listen(cfg.port, cfg.host, () => {
    console.log('[bridge] PocketTrader Kraken bridge ' + cfg.version + ' sur http://' + cfg.host + ':' + cfg.port);
    console.log('[bridge] mode=' + cfg.mode + ' · clés Kraken ' + (krakenConfigured(cfg) ? 'configurées' : 'absentes') + ' · jeton ' + (cfg.bridgeToken ? 'configuré' : 'ABSENT (endpoints protégés désactivés)'));
    console.log('[bridge] limites : ' + cfg.maxOrderEur + ' €/ordre, ' + cfg.maxDailyEur + ' €/jour, ' + cfg.maxOrdersPerDay + ' ordres/jour, ' + cfg.cooldownMin + ' min/actif');
    if (cfg.modeWarning) console.warn('[bridge] ' + cfg.modeWarning);
    if (cfg.host !== '127.0.0.1' && cfg.host !== 'localhost' && cfg.host !== '::1') console.warn('[bridge] ATTENTION : HOST=' + cfg.host + ' expose le serveur au réseau.');
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
