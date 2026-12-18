import {
  defaultBridgeSettings, maskToken, normalizeBridgeUrl, parseBridgeSettings, sendBridgeKillSwitch, sendBridgeOrder, testBridge,
} from '../src/kraken/bridge';
import { createPaperState, ingestSignals, markBridgeExecuted, blockPending } from '../src/kraken/paper';
import { parsePaperState } from '../src/kraken/persist';

const S = { mode: 'reel' as const, bridgeUrl: 'http://127.0.0.1:8787', bridgeToken: 'tok-1234567890abcdef' };
const resp = (status: number, json: unknown) => Promise.resolve({ ok: status < 400, status, json: async () => json });

describe('bridge settings', () => {
  it('defaults to Mode Simulé on 127.0.0.1:8787', () => {
    expect(defaultBridgeSettings()).toEqual({ mode: 'simule', bridgeUrl: 'http://127.0.0.1:8787', bridgeToken: '' });
    expect(parseBridgeSettings(null).mode).toBe('simule');
    expect(parseBridgeSettings('{bad').mode).toBe('simule');
  });
  it('round-trips persisted settings', () => {
    const p = parseBridgeSettings(JSON.stringify({ mode: 'reel', bridgeUrl: 'https://abc.trycloudflare.com/', bridgeToken: ' t ' }));
    expect(p).toEqual({ mode: 'reel', bridgeUrl: 'https://abc.trycloudflare.com', bridgeToken: 't' });
  });
  it('allows http only for the local machine', () => {
    expect(normalizeBridgeUrl('http://localhost:8787/').ok).toBe(true);
    expect(normalizeBridgeUrl('http://192.168.1.5:8787').ok).toBe(false);
    expect(normalizeBridgeUrl('https://x.trycloudflare.com').ok).toBe(true);
    expect(normalizeBridgeUrl('ftp://x').ok).toBe(false);
    expect(normalizeBridgeUrl('https://user@evil.com').ok).toBe(false);
  });
  it('masks the token', () => {
    expect(maskToken('abcdefghijkl')).toBe('abc••••••kl');
    expect(maskToken('')).toBe('—');
  });
});

describe('bridge client', () => {
  it('testBridge reports online status, server mode and Kraken balance', async () => {
    const calls: any[] = [];
    const f = (url: string, init: any) => {
      calls.push({ url, init });
      if (url.endsWith('/health')) return resp(200, { ok: true, version: '1.3.0', mode: 'live', krakenConfigured: true, killSwitch: { active: false }, limits: {}, dailySpentEur: 0, dailyOrdersCount: 0, serverTime: '' });
      return resp(200, { ok: true, mode: 'live', simulated: false, eur: 42.5, kraken: { eur: 42.5 } });
    };
    const st = await testBridge(S, f as any, 1);
    expect(st.state).toBe('online');
    expect(st.health?.mode).toBe('live');
    expect(st.krakenBalanceEur).toBe(42.5);
    expect(calls[1].init.headers.Authorization).toBe('Bearer tok-1234567890abcdef');
  });
  it('testBridge reports offline with a French message', async () => {
    const st = await testBridge(S, (() => Promise.reject(new Error('net'))) as any);
    expect(st.state).toBe('offline');
    expect(st.error).toMatch(/injoignable/);
  });
  it('maps 401 and risk errors', async () => {
    await expect(sendBridgeOrder(S, { asset: 'BTC', side: 'buy', amountEur: 5 }, (() => resp(401, { ok: false })) as any)).rejects.toThrow(/Jeton refusé/);
    await expect(sendBridgeOrder(S, { asset: 'BTC', side: 'buy', amountEur: 50 }, (() => resp(422, { ok: false, code: 'per_order', error: 'trop' })) as any)).rejects.toMatchObject({ status: 422, code: 'per_order' });
  });
  it('shows the French Kraken message when a 401 comes from a bad Kraken key, not the bridge token', async () => {
    const body = { ok: false, code: 'kraken_invalid_key', error: 'Clé API Kraken invalide (EAPI:Invalid key)' };
    await expect(sendBridgeOrder(S, { asset: 'BTC', side: 'buy', amountEur: 5 }, (() => resp(401, body)) as any)).rejects.toMatchObject({ status: 401, code: 'kraken_invalid_key', message: body.error });
    await expect(sendBridgeOrder(S, { asset: 'BTC', side: 'buy', amountEur: 5 }, (() => resp(429, { ok: false, code: 'kraken_rate_limited', error: 'Limite de requêtes Kraken atteinte' })) as any)).rejects.toThrow(/Limite de requêtes/);
  });
  it('kill switch posts {active}', async () => {
    let body = '';
    await sendBridgeKillSwitch(S, true, ((u: string, i: any) => { body = i.body; return resp(200, { ok: true, killSwitch: { active: true } }); }) as any);
    expect(JSON.parse(body)).toEqual({ active: true });
  });
});

describe('Mode Réel order bookkeeping', () => {
  const sig = { id: 'sig-real-1', ts: 1, asset: 'BTC' as const, side: 'buy' as const, price: 50000, reason: 'test' };
  it('records a bridge execution without touching the simulated wallet, and persists venue/txid', () => {
    const s0 = ingestSignals(createPaperState(), [sig], 10).state;
    const id = s0.orders[0].id;
    const r = markBridgeExecuted(s0, id, { venue: 'reel', price: 50000, volume: 0.0003, costEur: 15, txid: ['OABC'] }, 20);
    expect(r.order?.status).toBe('executed');
    expect(r.state.cashEur).toBe(s0.cashEur);
    expect(r.state.holdings.BTC).toBe(0);
    const back = parsePaperState(JSON.stringify(r.state));
    expect(back.orders[0].venue).toBe('reel');
    expect(back.orders[0].txid).toBe('OABC');
  });
  it('blocks a pending order with the server reason', () => {
    const s0 = ingestSignals(createPaperState(), [sig], 10).state;
    const r = blockPending(s0, s0.orders[0].id, 20, 'Serveur : CKB refusé');
    expect(r.order?.status).toBe('blocked');
    expect(blockPending(r.state, s0.orders[0].id, 30, 'x').error).toBe('Ordre déjà traité');
  });
});
