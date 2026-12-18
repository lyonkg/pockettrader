import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeServer } from '../index.mjs';
import { loadConfig } from '../config.mjs';
import { classifyKrakenErrors, createKrakenClient, redactSecrets } from '../krakenClient.mjs';
import { createPriceService } from '../prices.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const KEY = 'PUBLICKEY123456';
const SECRET = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';

const resp = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (h) => headers[h.toLowerCase()] ?? null },
  json: async () => {
    if (body === undefined) throw new Error('not json');
    return body;
  },
});

describe('Kraken error classification', () => {
  const cases = [
    [['EAPI:Invalid key'], 200, 'kraken_invalid_key', 401],
    [['EAPI:Invalid signature'], 200, 'kraken_invalid_signature', 401],
    [['EGeneral:Permission denied'], 200, 'kraken_permission_denied', 403],
    [['EAPI:Invalid nonce'], 200, 'kraken_invalid_nonce', 409],
    [['EAPI:Rate limit exceeded'], 200, 'kraken_rate_limited', 429],
    [['EOrder:Rate limit exceeded'], 200, 'kraken_rate_limited', 429],
    [['EGeneral:Temporary lockout'], 200, 'kraken_rate_limited', 429],
    [[], 429, 'kraken_rate_limited', 429],
    [['EOrder:Insufficient funds'], 200, 'kraken_insufficient_funds', 422],
    [['EService:Unavailable'], 200, 'kraken_unavailable', 503],
    [[], 503, 'kraken_unavailable', 503],
    [['ESomething:Else'], 200, 'kraken_error', 502],
  ];
  for (const [errors, http, code, status] of cases) {
    test(JSON.stringify(errors) + ' HTTP ' + http + ' -> ' + code + ' / ' + status, () => {
      const c = classifyKrakenErrors(errors, http);
      assert.equal(c.code, code);
      assert.equal(c.status, status);
      assert.ok(c.message.length > 10);
    });
  }
  test('French messages mention the fix for bad keys', () => {
    assert.match(classifyKrakenErrors(['EAPI:Invalid key']).message, /KRAKEN_API_KEY/);
    assert.match(classifyKrakenErrors(['EAPI:Invalid signature']).message, /KRAKEN_API_SECRET/);
    assert.match(classifyKrakenErrors(['EAPI:Rate limit exceeded']).message, /Limite de requêtes/);
  });
  test('redactSecrets masks key and secret', () => {
    assert.equal(redactSecrets('x ' + KEY + ' ' + SECRET, [KEY, SECRET]), 'x [masqué] [masqué]');
  });
});

describe('Kraken client error handling', () => {
  const noWait = { publicMinIntervalMs: 0, publicCacheMs: 0, sleepFn: async () => {} };

  test('private call: invalid key -> classified error, no secret in message', async () => {
    const c = createKrakenClient({ apiKey: KEY, apiSecret: SECRET, fetchImpl: async () => resp(200, { error: ['EAPI:Invalid key'] }), ...noWait });
    await assert.rejects(() => c.balance(), (e) => {
      assert.equal(e.code, 'kraken_invalid_key');
      assert.equal(e.status, 401);
      assert.ok(!e.message.includes(KEY) && !e.message.includes(SECRET));
      return true;
    });
  });

  test('private call: HTTP 429 without JSON body -> rate limited', async () => {
    const c = createKrakenClient({ apiKey: KEY, apiSecret: SECRET, fetchImpl: async () => resp(429, undefined), ...noWait });
    await assert.rejects(() => c.addOrder({ pair: 'XXBTZEUR', type: 'buy', ordertype: 'market', volume: '0.001' }), (e) => e.code === 'kraken_rate_limited' && e.status === 429);
  });

  test('private calls are never retried (no duplicate orders)', async () => {
    let n = 0;
    const c = createKrakenClient({ apiKey: KEY, apiSecret: SECRET, fetchImpl: async () => (n++, resp(200, { error: ['EOrder:Rate limit exceeded'] })), ...noWait });
    await assert.rejects(() => c.addOrder({ pair: 'XXBTZEUR', type: 'buy', ordertype: 'market', volume: '0.001' }));
    assert.equal(n, 1);
  });

  test('network failure -> kraken_unreachable / 502', async () => {
    const c = createKrakenClient({ apiKey: KEY, apiSecret: SECRET, fetchImpl: async () => { throw new Error('ECONNRESET ' + SECRET); }, ...noWait });
    await assert.rejects(() => c.balance(), (e) => e.code === 'kraken_unreachable' && e.status === 502 && !e.message.includes(SECRET));
  });

  test('warnings alone are not errors', async () => {
    const c = createKrakenClient({ apiKey: KEY, apiSecret: SECRET, fetchImpl: async () => resp(200, { error: ['WOrder:Rate limit warning'], result: { ZEUR: '5' } }), ...noWait });
    assert.equal((await c.balance()).ZEUR, '5');
  });

  test('public call retries with backoff after a rate limit, then succeeds', async () => {
    let n = 0;
    const sleeps = [];
    const fetchImpl = async () => (++n < 3 ? resp(200, { error: ['EAPI:Rate limit exceeded'] }) : resp(200, { error: [], result: { XXBTZEUR: { c: ['1'] } } }));
    const c = createKrakenClient({ fetchImpl, publicMinIntervalMs: 0, publicCacheMs: 0, sleepFn: async (ms) => sleeps.push(ms) });
    const r = await c.ticker('XXBTZEUR');
    assert.equal(r.XXBTZEUR.c[0], '1');
    assert.equal(n, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
  });

  test('public call gives up after the retries and reports 429', async () => {
    let n = 0;
    const c = createKrakenClient({ fetchImpl: async () => (n++, resp(200, { error: ['EAPI:Rate limit exceeded'] })), publicMinIntervalMs: 0, publicCacheMs: 0, sleepFn: async () => {} });
    await assert.rejects(() => c.ticker('XXBTZEUR'), (e) => e.code === 'kraken_rate_limited');
    assert.equal(n, 3);
  });

  test('public calls are throttled and cached', async () => {
    let n = 0;
    let clock = 100_000;
    const sleeps = [];
    const fetchImpl = async () => (n++, resp(200, { error: [], result: {} }));
    const c = createKrakenClient({
      fetchImpl, publicMinIntervalMs: 1000, publicCacheMs: 5000, now: () => clock,
      sleepFn: async (ms) => { sleeps.push(ms); clock += ms; },
    });
    await c.ticker('A');
    await c.ticker('A'); // cached
    assert.equal(n, 1);
    await Promise.all([c.ticker('B'), c.ticker('C')]); // spaced by >= 1 s
    assert.equal(n, 3);
    assert.ok(sleeps.length >= 1 && sleeps.every((ms) => ms > 0 && ms <= 1000));
  });
});

describe('GET /prices and HTTP mapping of Kraken errors', () => {
  const tick = {
    XXBTZEUR: { a: ['50000.0'], b: ['49990.0'], c: ['49995.0'], o: '49000' },
    ALGOEUR: { a: ['0.2'], b: ['0.199'], c: ['0.2'], o: '0.19' },
    STRKEUR: { a: ['0.05'], b: ['0.049'], c: ['0.05'], o: '0.05' },
  };
  function fake(failWith) {
    const err = () => { const e = new Error(failWith.message); e.code = failWith.code; e.status = failWith.status; throw e; };
    return {
      configured: true,
      ticker: async (pair) => (failWith && failWith.on === 'ticker' ? err() : Object.fromEntries(String(pair).split(',').map((p) => [p, tick[p]]))),
      balance: async () => (failWith && failWith.on === 'balance' ? err() : { ZEUR: '10' }),
      openOrders: async () => ({ open: {} }),
      addOrder: async (o) => (failWith && failWith.on === 'addOrder' ? err() : o.validate ? { descr: {} } : { txid: ['X'] }),
      cancelAll: async () => ({ count: 0 }),
    };
  }
  async function start(env, kraken, prices) {
    const dataDir = mkdtempSync(join(tmpdir(), 'pt-prices-'));
    const cfg = loadConfig({ BRIDGE_TOKEN: TOKEN, BRIDGE_DATA_DIR: dataDir, ...env });
    const server = createBridgeServer({ cfg, kraken });
    if (prices) server.prices = prices;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const req = async (method, path, body, token = TOKEN) => {
      const res = await fetch(base + path, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json() };
    };
    return { req, stop: async () => { await new Promise((r) => server.close(r)); rmSync(dataDir, { recursive: true, force: true }); } };
  }
  const cgFetch = async () => resp(200, { 'nervos-network': { eur: 0.00128, usd: 0.00138 } });

  test('requires the bridge token', async () => {
    const ctx = await start({}, fake());
    assert.equal((await ctx.req('GET', '/prices', null, null)).status, 401);
    await ctx.stop();
  });

  test('returns BTC / ALGO / STRK from Kraken and CKB from CoinGecko, labelled non-Kraken', async () => {
    const svc = createPriceService({ kraken: fake(), fetchImpl: cgFetch });
    const dataDir = mkdtempSync(join(tmpdir(), 'pt-prices-'));
    const cfg = loadConfig({ BRIDGE_TOKEN: TOKEN, BRIDGE_DATA_DIR: dataDir });
    // Wire the fake CoinGecko through the service by calling it directly, and expose via the server route with real service:
    const direct = await svc.get();
    assert.equal(direct.status, 200);
    assert.equal(direct.body.prices.BTC.last, 49995);
    assert.equal(direct.body.prices.BTC.source, 'kraken');
    assert.equal(direct.body.prices.ALGO.pair, 'ALGOEUR');
    assert.equal(direct.body.prices.STRK.pair, 'STRKEUR');
    assert.equal(direct.body.prices.BTC.change24hPct, 2.03);
    assert.equal(direct.body.prices.CKB.source, 'coingecko');
    assert.equal(direct.body.prices.CKB.tradable, false);
    assert.equal(direct.body.prices.CKB.krakenListed, false);
    assert.equal(direct.body.prices.CKB.last, 0.00128);
    assert.match(direct.body.prices.CKB.note, /pas coté sur Kraken/);
    rmSync(dataDir, { recursive: true, force: true });
    void cfg;
  });

  test('route GET /prices answers 200 and CKB order stays rejected', async () => {
    const ctx = await start({ BRIDGE_MODE: 'paper' }, fake());
    const r = await ctx.req('GET', '/prices');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.prices.BTC.last, 49995);
    assert.equal(r.json.prices.CKB.tradable, false);
    const ckb = await ctx.req('POST', '/order', { asset: 'CKB', side: 'buy', amountEur: 5 });
    assert.equal(ckb.json.code, 'pair_not_allowed');
    const root = await ctx.req('GET', '/', null, null);
    assert.ok(root.json.endpoints.includes('GET /prices'));
    await ctx.stop();
  });

  test('Kraken ticker rate limited -> 429 with French message; CKB still returned', async () => {
    const svc = createPriceService({ kraken: fake({ on: 'ticker', code: 'kraken_rate_limited', status: 429, message: 'Limite de requêtes Kraken atteinte' }), fetchImpl: cgFetch });
    const r = await svc.get();
    assert.equal(r.status, 429);
    assert.equal(r.body.code, 'kraken_rate_limited');
    assert.equal(r.body.prices.CKB.last, 0.00128);
  });

  test('CoinGecko failure does not break Kraken prices', async () => {
    const svc = createPriceService({ kraken: fake(), fetchImpl: async () => resp(500, {}) });
    const r = await svc.get();
    assert.equal(r.status, 200);
    assert.equal(r.body.prices.BTC.last, 49995);
    assert.equal(r.body.prices.CKB.last, null);
    assert.match(r.body.prices.CKB.error, /indisponible/);
  });

  for (const [code, status] of [['kraken_invalid_key', 401], ['kraken_invalid_signature', 401], ['kraken_permission_denied', 403], ['kraken_rate_limited', 429]]) {
    test('live GET /balance with ' + code + ' -> HTTP ' + status, async () => {
      const ctx = await start({ BRIDGE_MODE: 'live', KRAKEN_API_KEY: KEY, KRAKEN_API_SECRET: SECRET }, fake({ on: 'balance', code, status, message: 'msg ' + code }));
      const r = await ctx.req('GET', '/balance');
      assert.equal(r.status, status);
      assert.equal(r.json.code, code);
      assert.ok(!JSON.stringify(r.json).includes(SECRET) && !JSON.stringify(r.json).includes(KEY));
      await ctx.stop();
    });
    test('live POST /order with ' + code + ' -> HTTP ' + status, async () => {
      const ctx = await start({ BRIDGE_MODE: 'live', KRAKEN_API_KEY: KEY, KRAKEN_API_SECRET: SECRET }, fake({ on: 'addOrder', code, status, message: 'msg ' + code }));
      const r = await ctx.req('POST', '/order', { asset: 'BTC', side: 'buy', amountEur: 10, validateOnly: true });
      assert.equal(r.status, status);
      assert.equal(r.json.code, 'kraken_validate');
      assert.equal(r.json.krakenCode, code);
      await ctx.stop();
    });
  }

  test('paper GET /balance keeps 200 and reports the Kraken error code', async () => {
    const ctx = await start({ BRIDGE_MODE: 'paper', KRAKEN_API_KEY: KEY, KRAKEN_API_SECRET: SECRET }, fake({ on: 'balance', code: 'kraken_invalid_key', status: 401, message: 'Clé API Kraken invalide' }));
    const r = await ctx.req('GET', '/balance');
    assert.equal(r.status, 200);
    assert.equal(r.json.krakenErrorCode, 'kraken_invalid_key');
    await ctx.stop();
  });
});
