import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeServer } from '../index.mjs';
import { loadConfig, parseEnv, configErrors } from '../config.mjs';
import { signRequest, createNonce, createKrakenClient } from '../krakenClient.mjs';
import { checkOrder, resolveAsset, usageForDay, dayKey, loadState } from '../risk.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const SECRET = 'kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==';
const LIMITS = { maxOrderEur: 20, maxDailyEur: 50, maxOrdersPerDay: 5, cooldownMin: 15 };

function tmp() {
  return mkdtempSync(join(tmpdir(), 'pt-bridge-'));
}

/** Fake Kraken client recording calls. */
function fakeKraken({ fail = {} } = {}) {
  const calls = [];
  const tick = { XXBTZEUR: { a: ['50000.0'], b: ['49990.0'], c: ['49995.0'] }, ALGOEUR: { a: ['0.2'], b: ['0.199'], c: ['0.2'] }, STRKEUR: { a: ['0.05'], b: ['0.049'], c: ['0.05'] } };
  const wrap = (name, fn) => async (...a) => {
    calls.push({ name, args: a });
    if (fail[name]) throw new Error(fail[name]);
    return fn(...a);
  };
  return {
    calls,
    configured: true,
    ticker: wrap('ticker', async (pair) => ({ [pair]: tick[pair] })),
    balance: wrap('balance', async () => ({ ZEUR: '123.45', XXBT: '0.001' })),
    openOrders: wrap('openOrders', async () => ({ open: {} })),
    closedOrders: wrap('closedOrders', async () => ({ closed: {} })),
    addOrder: wrap('addOrder', async (o) => (o.validate ? { descr: { order: 'buy ' + o.volume + ' ' + o.pair + ' @ market' } } : { descr: { order: 'buy' }, txid: ['OABC-123'] })),
    cancelAll: wrap('cancelAll', async () => ({ count: 2 })),
  };
}

async function start(env, kraken) {
  const dataDir = tmp();
  const cfg = loadConfig({ BRIDGE_TOKEN: TOKEN, BRIDGE_DATA_DIR: dataDir, ...env });
  const server = createBridgeServer({ cfg, kraken });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const req = async (method, path, body, token = TOKEN, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
  };
  const stop = async () => {
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  };
  return { server, req, stop, dataDir, cfg };
}

describe('Kraken signature (HMAC-SHA512)', () => {
  test('matches the official Kraken documentation example', () => {
    const postData = 'nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25';
    const sig = signRequest('/0/private/AddOrder', '1616492376594', postData, SECRET);
    assert.equal(sig, '4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==');
  });
  test('nonce is strictly increasing even when the clock does not move', () => {
    const n = createNonce(() => 1000);
    const a = Number(n()), b = Number(n()), c = Number(n());
    assert.ok(a < b && b < c);
  });
  test('client sends API-Key / API-Sign headers and form body with nonce', async () => {
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return { ok: true, status: 200, json: async () => ({ error: [], result: { ZEUR: '1.00' } }) };
    };
    const c = createKrakenClient({ apiKey: 'KEY', apiSecret: SECRET, fetchImpl, nonce: () => '42' });
    const r = await c.balance();
    assert.equal(r.ZEUR, '1.00');
    assert.equal(seen.url, 'https://api.kraken.com/0/private/Balance');
    assert.equal(seen.init.headers['API-Key'], 'KEY');
    assert.equal(seen.init.body, 'nonce=42');
    assert.equal(seen.init.headers['API-Sign'], signRequest('/0/private/Balance', '42', 'nonce=42', SECRET));
  });
  test('AddOrder validate flag is sent as validate=true', async () => {
    let body;
    const fetchImpl = async (url, init) => {
      body = init.body;
      return { ok: true, status: 200, json: async () => ({ error: [], result: { descr: {} } }) };
    };
    const c = createKrakenClient({ apiKey: 'KEY', apiSecret: SECRET, fetchImpl, nonce: () => '7' });
    await c.addOrder({ pair: 'XXBTZEUR', type: 'buy', ordertype: 'market', volume: '0.0002', validate: true });
    assert.match(body, /validate=true/);
    assert.match(body, /pair=XXBTZEUR/);
  });
  test('Kraken error array becomes a thrown error', async () => {
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ error: ['EAPI:Invalid key'] }) });
    const c = createKrakenClient({ apiKey: 'KEY', apiSecret: SECRET, fetchImpl });
    await assert.rejects(() => c.balance(), /EAPI:Invalid key/);
  });
  test('private calls refuse to run without keys', async () => {
    const c = createKrakenClient({ fetchImpl: async () => { throw new Error('should not call'); } });
    await assert.rejects(() => c.balance(), /non configurées/);
  });
});

describe('config', () => {
  test('parses .env and defaults to paper on 127.0.0.1:8787', () => {
    const env = parseEnv('# c\nBRIDGE_MODE=paper\nKRAKEN_API_KEY="abc"\nPORT=8787 # x\n');
    assert.equal(env.KRAKEN_API_KEY, 'abc');
    const cfg = loadConfig({});
    assert.equal(cfg.mode, 'paper');
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.port, 8787);
    assert.equal(cfg.maxOrderEur, 20);
    assert.equal(cfg.maxDailyEur, 50);
  });
  test('limits are capped at 20 €/50 € and live requires keys + token', () => {
    const cfg = loadConfig({ MAX_ORDER_EUR: '100', MAX_DAILY_EUR: '500', BRIDGE_MODE: 'live' });
    assert.equal(cfg.maxOrderEur, 20);
    assert.equal(cfg.maxDailyEur, 50);
    const errs = configErrors(cfg);
    assert.ok(errs.some((e) => /KRAKEN_API_KEY/.test(e)));
    assert.ok(errs.some((e) => /BRIDGE_TOKEN/.test(e)));
  });
});

describe('risk rules', () => {
  const now = new Date(2026, 11, 13, 12, 0, 0).getTime();
  const ctx = (orders = [], ks = false) => ({ limits: LIMITS, now, orders, killSwitchActive: ks });
  const exec = (asset, amountEur, ts = now - 3600_000) => ({ status: 'executed', asset, amountEur, ts, day: dayKey(ts) });
  test('only XXBTZEUR / ALGOEUR / STRKEUR, CKB explicitly rejected', () => {
    assert.equal(resolveAsset('XBT/EUR'), 'BTC');
    assert.equal(resolveAsset('STRKEUR'), 'STRK');
    assert.equal(resolveAsset('ETH'), null);
    const r = checkOrder({ asset: 'CKB', side: 'buy', amountEur: 5 }, ctx());
    assert.equal(r.ok, false);
    assert.equal(r.code, 'pair_not_allowed');
    assert.match(r.reason, /CKB/);
    assert.equal(checkOrder({ pair: 'CKBEUR', side: 'buy', amountEur: 5 }, ctx()).ok, false);
  });
  test('20 € per order', () => {
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: 20 }, ctx()).ok, true);
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: 20.01 }, ctx()).code, 'per_order');
  });
  test('50 € per day', () => {
    const orders = [exec('BTC', 20), exec('ALGO', 20)];
    assert.equal(usageForDay(orders, now).spentEur, 40);
    assert.equal(checkOrder({ asset: 'STRK', side: 'buy', amountEur: 10 }, ctx(orders)).ok, true);
    assert.equal(checkOrder({ asset: 'STRK', side: 'buy', amountEur: 10.5 }, ctx(orders)).code, 'per_day');
  });
  test('orders of another day do not count', () => {
    const y = now - 86_400_000;
    assert.equal(checkOrder({ asset: 'STRK', side: 'buy', amountEur: 20 }, ctx([exec('BTC', 20, y), exec('ALGO', 20, y), exec('ALGO', 20, y)])).ok, true);
  });
  test('5 orders per day', () => {
    const orders = [1, 2, 3, 4, 5].map((i) => exec(['BTC', 'ALGO', 'STRK'][i % 3], 1, now - i * 3600_000));
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: 1 }, ctx(orders)).code, 'orders_per_day');
  });
  test('15 min cooldown per asset', () => {
    const orders = [exec('BTC', 5, now - 5 * 60_000)];
    const r = checkOrder({ asset: 'BTC', side: 'buy', amountEur: 5 }, ctx(orders));
    assert.equal(r.code, 'cooldown');
    assert.match(r.reason, /10 min/);
    assert.equal(checkOrder({ asset: 'ALGO', side: 'buy', amountEur: 5 }, ctx(orders)).ok, true);
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: 5 }, ctx([exec('BTC', 5, now - 16 * 60_000)])).ok, true);
  });
  test('kill switch blocks everything', () => {
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: 5 }, ctx([], true)).code, 'kill_switch');
  });
  test('invalid side / amount', () => {
    assert.equal(checkOrder({ asset: 'BTC', side: 'hold', amountEur: 5 }, ctx()).code, 'invalid');
    assert.equal(checkOrder({ asset: 'BTC', side: 'buy', amountEur: -1 }, ctx()).code, 'invalid');
  });
  test('corrupt state file keeps the kill switch ON', () => {
    const d = tmp();
    writeFileSync(join(d, 'state.json'), '{oops');
    const s = loadState({ dataDir: d, paperStartEur: 1000 });
    assert.equal(s.killSwitch.active, true);
    rmSync(d, { recursive: true, force: true });
  });
});

describe('HTTP endpoints (paper mode)', () => {
  let ctx;
  before(async () => {
    ctx = await start({ BRIDGE_MODE: 'paper', COOLDOWN_MIN: '15' }, fakeKraken());
  });
  after(async () => ctx.stop());

  test('GET /health is public, CORS-enabled and never exposes secrets', async () => {
    const r = await ctx.req('GET', '/health', null, null, { Origin: 'https://lyonkg.github.io' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://lyonkg.github.io');
    for (const k of ['ok', 'version', 'mode', 'krakenConfigured', 'killSwitch', 'limits', 'dailySpentEur', 'dailyOrdersCount', 'serverTime']) assert.ok(k in r.json, k);
    assert.equal(r.json.mode, 'paper');
    assert.equal(r.json.version, '1.3.0');
    assert.equal(r.json.krakenConfigured, false);
    assert.ok(!JSON.stringify(r.json).includes(TOKEN));
  });
  test('preflight allows Authorization and private network access', async () => {
    const res = await fetch(ctx.server.address && 'http://127.0.0.1:' + ctx.server.address().port + '/order', {
      method: 'OPTIONS', headers: { Origin: 'https://lyonkg.github.io', 'Access-Control-Request-Method': 'POST' },
    });
    assert.equal(res.status, 204);
    assert.match(res.headers.get('access-control-allow-headers'), /Authorization/);
    assert.equal(res.headers.get('access-control-allow-private-network'), 'true');
  });
  test('Bearer token is required', async () => {
    assert.equal((await ctx.req('GET', '/balance', null, null)).status, 401);
    assert.equal((await ctx.req('GET', '/balance', null, 'wrong-token-xxxxxxxx')).status, 401);
    const ok = await ctx.req('GET', '/balance');
    assert.equal(ok.status, 200);
    assert.equal(ok.json.simulated, true);
    assert.equal(ok.json.eur, 1000);
  });
  test('POST /order simulates a paper fill and enforces limits', async () => {
    const r = await ctx.req('POST', '/order', { asset: 'BTC', side: 'buy', amountEur: 15, signalId: 'sig-1' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.executed, true);
    assert.equal(r.json.simulated, true);
    assert.equal(r.json.order.pair, 'XXBTZEUR');
    assert.equal(r.json.order.volume, 0.0003);
    const big = await ctx.req('POST', '/order', { asset: 'ALGO', side: 'buy', amountEur: 25 });
    assert.equal(big.status, 422);
    assert.equal(big.json.code, 'per_order');
    const ckb = await ctx.req('POST', '/order', { asset: 'CKB', side: 'buy', amountEur: 5 });
    assert.equal(ckb.json.code, 'pair_not_allowed');
    const cool = await ctx.req('POST', '/order', { asset: 'BTC', side: 'buy', amountEur: 5 });
    assert.equal(cool.json.code, 'cooldown');
    assert.equal((await ctx.req('POST', '/order', { asset: 'ALGO', side: 'buy', amountEur: 20 })).status, 200);
    const day = await ctx.req('POST', '/order', { asset: 'STRK', side: 'buy', amountEur: 20 });
    assert.equal(day.json.code, 'per_day');
    const h = await ctx.req('GET', '/health');
    assert.equal(h.json.dailySpentEur, 35);
    assert.equal(h.json.dailyOrdersCount, 2);
    const orders = await ctx.req('GET', '/orders');
    assert.equal(orders.json.orders.length, 2);
  });
  test('validateOnly never executes nor consumes limits', async () => {
    const r = await ctx.req('POST', '/order', { asset: 'STRK', side: 'buy', amountEur: 15, validateOnly: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.validated, true);
    assert.equal(r.json.executed, false);
    assert.equal((await ctx.req('GET', '/health')).json.dailyOrdersCount, 2);
  });
  test('kill switch persists and blocks orders', async () => {
    const on = await ctx.req('POST', '/kill-switch', { active: true });
    assert.equal(on.json.killSwitch.active, true);
    const state = JSON.parse(readFileSync(join(ctx.dataDir, 'state.json'), 'utf8'));
    assert.equal(state.killSwitch.active, true);
    assert.ok(state.audit.some((a) => a.event === 'kill_switch_on'));
    const blocked = await ctx.req('POST', '/order', { asset: 'STRK', side: 'buy', amountEur: 5 });
    assert.equal(blocked.status, 423);
    const off = await ctx.req('POST', '/kill-switch', { active: false });
    assert.equal(off.json.killSwitch.active, false);
  });
  test('bad JSON and unknown routes', async () => {
    const res = await fetch('http://127.0.0.1:' + ctx.server.address().port + '/order', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN }, body: '{nope' });
    assert.equal(res.status, 400);
    assert.equal((await ctx.req('GET', '/nope')).status, 404);
  });
});

describe('HTTP endpoints (live mode, fake Kraken)', () => {
  let ctx, k;
  before(async () => {
    k = fakeKraken();
    ctx = await start({ BRIDGE_MODE: 'live', KRAKEN_API_KEY: 'KEY', KRAKEN_API_SECRET: SECRET }, k);
  });
  after(async () => ctx.stop());

  test('GET /balance reads Kraken EUR balance', async () => {
    const r = await ctx.req('GET', '/balance');
    assert.equal(r.status, 200);
    assert.equal(r.json.mode, 'live');
    assert.equal(r.json.eur, 123.45);
    assert.equal(r.json.simulated, false);
  });
  test('validateOnly sends validate=true and places nothing', async () => {
    k.calls.length = 0;
    const r = await ctx.req('POST', '/order', { asset: 'ALGO', side: 'buy', amountEur: 10, validateOnly: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.krakenChecked, true);
    const adds = k.calls.filter((c) => c.name === 'addOrder');
    assert.equal(adds.length, 1);
    assert.equal(adds[0].args[0].validate, true);
  });
  test('real order is validated first, then placed', async () => {
    k.calls.length = 0;
    const r = await ctx.req('POST', '/order', { asset: 'STRK', side: 'buy', amountEur: 12 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.order.txid, ['OABC-123']);
    const adds = k.calls.filter((c) => c.name === 'addOrder').map((c) => c.args[0].validate);
    assert.deepEqual(adds, [true, false]);
  });
  test('kill switch in live mode calls CancelAll', async () => {
    k.calls.length = 0;
    const r = await ctx.req('POST', '/kill-switch', { active: true });
    assert.equal(r.json.cancelled, 2);
    assert.ok(k.calls.some((c) => c.name === 'cancelAll'));
    const blocked = await ctx.req('POST', '/order', { asset: 'BTC', side: 'buy', amountEur: 5 });
    assert.equal(blocked.json.code, 'kill_switch');
    assert.ok(!k.calls.some((c) => c.name === 'addOrder'));
  });
});

describe('no token configured', () => {
  test('protected endpoints answer 503', async () => {
    const dataDir = tmp();
    const server = createBridgeServer({ cfg: loadConfig({ BRIDGE_DATA_DIR: dataDir }), kraken: fakeKraken() });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/balance', { headers: { Authorization: 'Bearer x' } });
    assert.equal(res.status, 503);
    await new Promise((r) => server.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('NEAR support in the bridge', () => {
  test('resolves NEAR / NEAREUR / NEAR/EUR, keeps CKB rejected', () => {
    assert.equal(resolveAsset('NEAR'), 'NEAR');
    assert.equal(resolveAsset('NEAREUR'), 'NEAR');
    assert.equal(resolveAsset('NEAR/EUR'), 'NEAR');
    assert.equal(resolveAsset('CKB'), null);
    assert.equal(resolveAsset('CKBEUR'), null);
  });
  test('NEAR orders use pair NEAREUR with Kraken minimum 1 NEAR', () => {
    const r = checkOrder({ asset: 'NEAR', side: 'buy', amountEur: 20 }, { limits: LIMITS, orders: [], killSwitchActive: false, now: Date.now() });
    if (r.ok) assert.equal(r.pair, 'NEAREUR');
    else assert.fail(JSON.stringify(r));
  });
  test('old server state without NEAR loads with NEAR holding 0', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pt-near-'));
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'state.json'), JSON.stringify({ version: 1, killSwitch: { active: false }, paper: { cashEur: 950, holdings: { BTC: 0.001, ALGO: 0, STRK: 5 } }, orders: [], audit: [] }));
    const st = loadState({ dataDir, paperStartEur: 1000 });
    assert.equal(st.paper.cashEur, 950);
    assert.deepEqual(st.paper.holdings, { BTC: 0.001, ALGO: 0, STRK: 5, NEAR: 0 });
    rmSync(dataDir, { recursive: true, force: true });
  });
});
