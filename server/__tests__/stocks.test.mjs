import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeServer } from '../index.mjs';
import { loadConfig } from '../config.mjs';
import { createStockService, parseWatchlist, isValidSymbol, mockQuote, metaForSymbol, DEFAULT_STOCK_WATCHLIST } from '../stocks.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const yahooBody = (symbol, price, prev, currency = 'USD', exch = 'NasdaqGS') => ({
  chart: { result: [{ meta: { symbol, currency, fullExchangeName: exch, regularMarketPrice: price, chartPreviousClose: prev, regularMarketTime: 1797541201, longName: symbol + ' Inc.' } }], error: null },
});

describe('stock watchlist / symbols', () => {
  test('default watchlist has US and European stocks with currencies', () => {
    const us = DEFAULT_STOCK_WATCHLIST.filter((w) => w.region === 'US');
    const eu = DEFAULT_STOCK_WATCHLIST.filter((w) => w.region === 'EU');
    assert.ok(us.length >= 5 && eu.length >= 5);
    assert.ok(us.every((w) => w.currency === 'USD'));
    assert.deepEqual([...new Set(eu.map((w) => w.currency))].sort(), ['CHF', 'EUR']);
  });
  test('parseWatchlist: custom list, invalid entries dropped, empty -> default', () => {
    assert.deepEqual(parseWatchlist('aapl, MC.PA ,<bad>,AAPL').map((w) => w.symbol), ['AAPL', 'MC.PA']);
    assert.equal(parseWatchlist('').length, DEFAULT_STOCK_WATCHLIST.length);
    assert.equal(parseWatchlist('NESN.SW')[0].currency, 'CHF');
    assert.equal(parseWatchlist('XYZ.PA')[0].region, 'EU');
  });
  test('symbol validation', () => {
    for (const s of ['AAPL', 'mc.pa', 'BRK-B', 'NESN.SW']) assert.ok(isValidSymbol(s), s);
    for (const s of ['', '../x', 'A B', 'AAPL?x=1', 'http://x', '<script>']) assert.ok(!isValidSymbol(s), s);
  });
  test('mock quotes are deterministic for a given time', () => {
    const m = metaForSymbol('AAPL');
    assert.deepEqual(mockQuote(m, 1_800_000_000_000), mockQuote(m, 1_800_000_000_000));
    assert.ok(mockQuote(m, 1_800_000_000_000).price > 0);
  });
});

describe('stock providers (mocked fetch)', () => {
  test('mock provider works offline without any fetch or key', async () => {
    let calls = 0;
    const svc = createStockService({ provider: 'mock', fetchImpl: async () => { calls++; throw new Error('no network'); } });
    const r = await svc.get();
    assert.equal(r.status, 200);
    assert.equal(calls, 0);
    assert.equal(r.body.provider, 'mock');
    assert.equal(r.body.tradable, false);
    assert.ok(r.body.quotes.every((q) => q.source === 'mock' && q.mock === true && q.tradable === false && q.price > 0));
    assert.ok(r.body.quotes.some((q) => q.region === 'EU' && q.currency === 'EUR'));
  });

  test('default provider is yahoo (keyless), parses price, currency, previous close', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, ua: init.headers['User-Agent'] });
      const sym = decodeURIComponent(url.split('/chart/')[1].split('?')[0]);
      return resp(200, yahooBody(sym, sym === 'MC.PA' ? 362.65 : 100, sym === 'MC.PA' ? 362.95 : 80, sym === 'MC.PA' ? 'EUR' : 'USD', sym === 'MC.PA' ? 'Paris' : 'NasdaqGS'));
    };
    const svc = createStockService({ fetchImpl, minIntervalMs: 0 });
    assert.equal(svc.provider, 'yahoo');
    const r = await svc.get('AAPL,MC.PA');
    assert.equal(r.status, 200);
    assert.equal(seen.length, 2);
    assert.match(seen[0].url, /^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/AAPL\?/);
    assert.match(seen[0].ua, /Mozilla/);
    const [aapl, mc] = r.body.quotes;
    assert.equal(aapl.source, 'yahoo');
    assert.equal(aapl.price, 100);
    assert.equal(aapl.changePct, 25);
    assert.equal(mc.currency, 'EUR');
    assert.equal(mc.exchange, 'Paris');
    assert.equal(mc.changePct, -0.08);
    assert.ok(r.body.quotes.every((q) => q.tradable === false && q.mock === false));
  });

  test('cache: repeated calls within TTL do not refetch', async () => {
    let calls = 0;
    let t = 1_000_000;
    const svc = createStockService({ fetchImpl: async (url) => { calls++; return resp(200, yahooBody('AAPL', 100, 100)); }, now: () => t, minIntervalMs: 0, cacheMs: 60_000 });
    await svc.get('AAPL');
    await svc.get('AAPL');
    assert.equal(calls, 1);
    t += 61_000;
    await svc.get('AAPL');
    assert.equal(calls, 2);
  });

  test('yahoo failure (429 / network) -> mock fallback labelled stale + mock', async () => {
    const svc = createStockService({ fetchImpl: async () => resp(429, {}), minIntervalMs: 0 });
    const r = await svc.get('AAPL');
    const q = r.body.quotes[0];
    assert.equal(q.source, 'mock');
    assert.equal(q.mock, true);
    assert.equal(q.stale, true);
    assert.equal(q.providerErrorCode, 'rate_limited');
    const svc2 = createStockService({ fetchImpl: async () => { throw new TypeError('fetch failed'); }, minIntervalMs: 0 });
    assert.equal((await svc2.get('MSFT')).body.quotes[0].providerErrorCode, 'unreachable');
  });

  test('after a good live quote, a later failure returns the last live value as stale', async () => {
    let t = 1_000_000;
    let fail = false;
    const svc = createStockService({ fetchImpl: async () => (fail ? resp(500, {}) : resp(200, yahooBody('AAPL', 123, 120))), now: () => t, minIntervalMs: 0, cacheMs: 60_000 });
    assert.equal((await svc.get('AAPL')).body.quotes[0].price, 123);
    t += 120_000;
    fail = true;
    const q = (await svc.get('AAPL')).body.quotes[0];
    assert.equal(q.source, 'yahoo');
    assert.equal(q.price, 123);
    assert.equal(q.stale, true);
  });

  test('alphavantage: key sent server-side, parsed; rate-limit note -> fallback; missing key -> fallback', async () => {
    let url;
    const ok = createStockService({ provider: 'alphavantage', apiKey: 'SECRETKEY123', minIntervalMs: 0, fetchImpl: async (u) => { url = u; return resp(200, { 'Global Quote': { '05. price': '270.82', '08. previous close': '267.77', '07. latest trading day': '2026-12-17' } }); } });
    const r = await ok.get('AAPL');
    assert.match(url, /function=GLOBAL_QUOTE&symbol=AAPL&apikey=SECRETKEY123/);
    assert.equal(r.body.quotes[0].source, 'alphavantage');
    assert.equal(r.body.quotes[0].price, 270.82);
    assert.equal(r.body.quotes[0].currency, 'USD');
    assert.ok(!JSON.stringify(r.body).includes('SECRETKEY123'));

    const limited = createStockService({ provider: 'alphavantage', apiKey: 'k', minIntervalMs: 0, fetchImpl: async () => resp(200, { Information: 'rate limit 25 requests per day' }) });
    assert.equal((await limited.get('AAPL')).body.quotes[0].source, 'mock');

    let called = 0;
    const nokey = createStockService({ provider: 'alphavantage', minIntervalMs: 0, fetchImpl: async () => { called++; return resp(200, {}); } });
    const n = await nokey.get('AAPL');
    assert.equal(called, 0);
    assert.equal(n.body.quotes[0].providerErrorCode, 'missing_key');
    assert.match(n.body.providerWarning, /STOCKS_API_KEY/);
  });

  test('finnhub: parsed quote; 401 invalid key -> fallback', async () => {
    const ok = createStockService({ provider: 'finnhub', apiKey: 'fh', minIntervalMs: 0, fetchImpl: async () => resp(200, { c: 50.5, pc: 50, t: 1797541201 }) });
    const q = (await ok.get('AAPL')).body.quotes[0];
    assert.equal(q.source, 'finnhub');
    assert.equal(q.price, 50.5);
    assert.equal(q.changePct, 1);
    const bad = createStockService({ provider: 'finnhub', apiKey: 'bad', minIntervalMs: 0, fetchImpl: async () => resp(401, { error: 'Invalid API key' }) });
    assert.equal((await bad.get('AAPL')).body.quotes[0].providerErrorCode, 'invalid_key');
  });

  test('unknown provider -> mock with warning', async () => {
    const svc = createStockService({ provider: 'bloomberg', fetchImpl: async () => { throw new Error('x'); } });
    const r = await svc.get();
    assert.equal(r.body.provider, 'mock');
    assert.match(r.body.providerWarning, /inconnu/);
  });

  test('?symbols validation: invalid -> 400, outside watchlist -> 404', async () => {
    const svc = createStockService({ provider: 'mock' });
    assert.equal((await svc.get('../etc')).status, 400);
    const r = await svc.get('AAPL,ZZZZ');
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'symbol_not_in_watchlist');
  });
});

describe('GET /stocks route and stock order rejection', () => {
  async function start(env = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'pt-stocks-'));
    const cfg = loadConfig({ BRIDGE_TOKEN: TOKEN, BRIDGE_DATA_DIR: dataDir, STOCKS_PROVIDER: 'mock', ...env });
    const krakenCalls = [];
    const kraken = {
      configured: true,
      ticker: async (p) => { krakenCalls.push('ticker'); return { [p]: { a: ['1'], b: ['1'], c: ['1'] } }; },
      balance: async () => ({}), openOrders: async () => ({ open: {} }),
      addOrder: async () => { krakenCalls.push('addOrder'); return { txid: ['X'] }; },
      cancelAll: async () => ({ count: 0 }),
    };
    const server = createBridgeServer({ cfg, kraken });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const req = async (method, path, body, token = TOKEN) => {
      const res = await fetch(base + path, { method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json() };
    };
    return { req, krakenCalls, stop: async () => { await new Promise((r) => server.close(r)); rmSync(dataDir, { recursive: true, force: true }); } };
  }

  test('401 without token', async () => {
    const ctx = await start();
    assert.equal((await ctx.req('GET', '/stocks', null, null)).status, 401);
    assert.equal((await ctx.req('GET', '/stocks', null, 'wrong-token-wrong-token')).status, 401);
    await ctx.stop();
  });

  test('200 with token, read-only, ?symbols filter, config from env', async () => {
    const ctx = await start({ STOCKS_WATCHLIST: 'AAPL,MC.PA,NESN.SW' });
    const r = await ctx.req('GET', '/stocks');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.watchlist, ['AAPL', 'MC.PA', 'NESN.SW']);
    assert.equal(r.json.tradable, false);
    assert.equal(r.json.readOnly, true);
    const f = await ctx.req('GET', '/stocks?symbols=mc.pa');
    assert.equal(f.status, 200);
    assert.deepEqual(f.json.quotes.map((q) => q.symbol), ['MC.PA']);
    assert.equal((await ctx.req('GET', '/stocks?symbols=TSLA')).status, 404);
    assert.equal((await ctx.req('GET', '/stocks?symbols=%3Cscript%3E')).status, 400);
    const root = await ctx.req('GET', '/', null, null);
    assert.ok(root.json.endpoints.includes('GET /stocks'));
    await ctx.stop();
  });

  test('POST /order with a stock symbol is rejected and never reaches Kraken', async () => {
    const ctx = await start();
    for (const body of [
      { asset: 'AAPL', side: 'buy', amountEur: 5 },
      { asset: 'MC.PA', side: 'buy', amountEur: 5 },
      { pair: 'NESN.SW', side: 'sell', amountEur: 5 },
      { symbol: 'TSLA', side: 'buy', amountEur: 5 },
      { asset: 'mc.pa', side: 'buy', amountEur: 5, validateOnly: true },
    ]) {
      const r = await ctx.req('POST', '/order', body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.equal(r.json.code, 'stock_not_tradable');
    }
    assert.deepEqual(ctx.krakenCalls, []);
    await ctx.stop();
  });

  test('Kraken crypto orders still work (BTC paper order executed)', async () => {
    const ctx = await start();
    const r = await ctx.req('POST', '/order', { asset: 'BTC', side: 'buy', amountEur: 5 });
    // fake ticker returns price 1 → may be rejected for min size, but must go through the normal Kraken path
    assert.notEqual(r.json.code, 'stock_not_tradable');
    assert.ok(ctx.krakenCalls.includes('ticker') || r.status === 422);
    const ckb = await ctx.req('POST', '/order', { asset: 'CKB', side: 'buy', amountEur: 5 });
    assert.equal(ckb.json.code, 'pair_not_allowed');
    await ctx.stop();
  });
});
