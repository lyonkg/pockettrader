/// <reference types="jest" />
import {
  acceptOrder, activateKillSwitch, createPaperState, ingestSignals, PAPER_FEE_RATE, refuseOrder, resetKillSwitch, valuePaper,
} from '../src/kraken/paper';
import { parsePaperState } from '../src/kraken/persist';
import { parseKrakenTicker } from '../src/kraken/prices';
import { PaperPrices, Signal } from '../src/kraken/types';

const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const sig = (id: string, extra: Partial<Signal> = {}): Signal => ({
  id, ts: NOW - 1000, asset: 'BTC', side: 'buy', price: 44800, reason: 'test', ...extra,
});
const prices: PaperPrices = {
  BTC: { price: 44810, ask: 44820, bid: 44800, source: 'kraken', at: NOW },
  ALGO: { price: 0.0875, ask: 0.0876, bid: 0.0874, source: 'kraken', at: NOW },
  STRK: { price: 0.039, ask: 0.0391, bid: 0.0389, source: 'kraken', at: NOW },
};

describe('paper engine', () => {
  it('turns signals into pending orders (manual mode) and dedupes by id', () => {
    let s = createPaperState();
    s = ingestSignals(s, [sig('a'), sig('a')], NOW).state;
    s = ingestSignals(s, [sig('a')], NOW).state;
    expect(s.orders).toHaveLength(1);
    expect(s.orders[0].status).toBe('pending');
    expect(s.orders[0].amountEur).toBe(20);
    expect(s.mode).toBe('manual');
  });

  it('caps a requested amount to the per-order limit', () => {
    const s = ingestSignals(createPaperState(), [sig('big', { amountEur: 500 })], NOW).state;
    expect(s.orders[0].amountEur).toBe(20);
  });

  it('executes an accepted buy at the Kraken ask with fees', () => {
    let s = ingestSignals(createPaperState(), [sig('a')], NOW).state;
    const r = acceptOrder(s, s.orders[0].id, prices, NOW);
    expect(r.error).toBeUndefined();
    s = r.state;
    const o = s.orders[0];
    expect(o.status).toBe('executed');
    expect(o.fillPrice).toBe(44820);
    expect(o.costEur!).toBeLessThanOrEqual(20);
    expect(s.holdings.BTC).toBeCloseTo(o.volume!);
    expect(s.cashEur).toBeCloseTo(1000 - o.volume! * 44820 * (1 + PAPER_FEE_RATE), 6);
    expect(valuePaper(s, prices).totalEur).toBeLessThan(1000);
  });

  it('blocks the third 20 € order of the day (50 € cap) and records the reason', () => {
    let s = ingestSignals(createPaperState(), [
      sig('1', { asset: 'BTC' }), sig('2', { asset: 'ALGO', price: 0.0875 }), sig('3', { asset: 'STRK', price: 0.039 }),
    ], NOW).state;
    for (const o of s.orders) s = acceptOrder(s, o.id, prices, NOW).state;
    expect(s.orders.map((o) => o.status)).toEqual(['executed', 'executed', 'blocked']);
    expect(s.orders[2].statusReason).toMatch(/Plafond journalier/);
  });

  it('blocks a sell with no position and refuses on demand', () => {
    let s = ingestSignals(createPaperState(), [sig('s', { side: 'sell' }), sig('r')], NOW).state;
    s = acceptOrder(s, 'po-s', prices, NOW).state;
    expect(s.orders[0].status).toBe('blocked');
    s = refuseOrder(s, 'po-r', NOW).state;
    expect(s.orders[1].status).toBe('refused');
  });

  it('never fills at mock prices', () => {
    const s = ingestSignals(createPaperState(), [sig('a')], NOW).state;
    const r = acceptOrder(s, 'po-a', { BTC: { price: 44800, source: 'mock', at: NOW } }, NOW);
    expect(r.error).toBeTruthy();
    expect(r.state.orders[0].status).toBe('pending');
  });
});

describe('kill switch', () => {
  it('cancels pending orders, blocks new signals and execution until reset', () => {
    let s = ingestSignals(createPaperState(), [sig('a'), sig('b')], NOW).state;
    s = activateKillSwitch(s, NOW);
    expect(s.killSwitch.active).toBe(true);
    expect(s.orders.every((o) => o.status === 'cancelled')).toBe(true);
    s = ingestSignals(s, [sig('c')], NOW).state;
    expect(s.orders[2].status).toBe('blocked');
    expect(acceptOrder(s, 'po-c', prices, NOW).error).toBeTruthy();
    s = resetKillSwitch(s);
    expect(s.killSwitch.active).toBe(false);
    s = ingestSignals(s, [sig('d')], NOW).state;
    expect(acceptOrder(s, 'po-d', prices, NOW).state.orders[3].status).toBe('executed');
  });

  it('persists and stays on across reloads (fail-safe on malformed value)', () => {
    const s = activateKillSwitch(createPaperState(), NOW);
    expect(parsePaperState(JSON.stringify(s)).killSwitch.active).toBe(true);
    expect(parsePaperState(JSON.stringify({ ...s, killSwitch: { active: 'yes' } })).killSwitch.active).toBe(true);
    expect(parsePaperState(JSON.stringify({ ...s, killSwitch: { active: false } })).killSwitch.active).toBe(false);
  });
});

describe('paper persistence', () => {
  it('round-trips state and falls back to defaults on garbage', () => {
    let s = ingestSignals(createPaperState(), [sig('a')], NOW).state;
    s = acceptOrder(s, 'po-a', prices, NOW).state;
    const back = parsePaperState(JSON.stringify(s));
    expect(back.orders).toEqual(s.orders);
    expect(back.holdings).toEqual(s.holdings);
    expect(back.seenSignalIds).toContain('a');
    expect(parsePaperState('{bad').cashEur).toBe(1000);
    expect(parsePaperState(null).limits.maxPerOrderEur).toBe(20);
  });
  it('drops invalid orders, out-of-bounds limits and forces manual mode', () => {
    const raw = JSON.stringify({
      cashEur: 500, mode: 'auto', limits: { maxPerOrderEur: 1e9, maxPerDayEur: 40 },
      orders: [{ id: 'x', asset: 'CKB' }, { id: 'y', signalId: 'y', asset: 'BTC', side: 'buy', status: 'executed', signalPrice: 1, amountEur: 1, createdAt: 1 }],
    });
    const p = parsePaperState(raw);
    expect(p.cashEur).toBe(500);
    expect(p.mode).toBe('manual');
    expect(p.limits.maxPerOrderEur).toBe(20);
    expect(p.limits.maxPerDayEur).toBe(40);
    expect(p.orders).toHaveLength(0);
  });
});

describe('Kraken ticker parsing', () => {
  it('reads last/ask/bid for the three EUR pairs', () => {
    const body = { error: [], result: { XXBTZEUR: { a: ['44821.3', '1'], b: ['44821.2', '1'], c: ['44825.6', '0.1'] }, ALGOEUR: { a: ['0.0876'], b: ['0.0874'], c: ['0.0875'] } } };
    const p = parseKrakenTicker(body, NOW);
    expect(p.BTC).toMatchObject({ price: 44825.6, ask: 44821.3, bid: 44821.2, source: 'kraken' });
    expect(p.ALGO?.price).toBe(0.0875);
    expect(p.STRK).toBeUndefined();
    expect(parseKrakenTicker({ error: ['EGeneral'] }, NOW)).toEqual({});
  });
});

describe('NEAR in paper trading', () => {
  const nearPrices: PaperPrices = { ...prices, NEAR: { price: 2.1, ask: 2.101, bid: 2.099, source: 'kraken', at: NOW } };
  it('loads saved state written before NEAR existed (no NEAR holding) and keeps its orders', () => {
    const legacy = {
      version: 1, cashEur: 900, holdings: { STRK: 100, ALGO: 0, BTC: 0.001 },
      orders: [{ id: 'po-a', signalId: 'a', asset: 'BTC', side: 'buy', status: 'executed', signalPrice: 44800, amountEur: 20, reason: '', createdAt: NOW, decidedAt: NOW, fillPrice: 44820, volume: 0.000446, costEur: 20, feeEur: 0.05 }],
      limits: {}, killSwitch: { active: false }, mode: 'manual', seenSignalIds: ['a'],
    };
    const p = parsePaperState(JSON.stringify(legacy));
    expect(p.cashEur).toBe(900);
    expect(p.holdings).toEqual({ STRK: 100, ALGO: 0, BTC: 0.001, NEAR: 0 });
    expect(p.orders).toHaveLength(1);
    expect(p.seenSignalIds).toContain('a');
  });
  it('buys NEAR on the simulated wallet and values it', () => {
    let s = createPaperState();
    expect(s.holdings.NEAR).toBe(0);
    s = ingestSignals(s, [sig('near-buy', { asset: 'NEAR', price: 2.1 })], NOW).state;
    const r = acceptOrder(s, 'po-near-buy', nearPrices, NOW);
    expect(r.order?.status).toBe('executed');
    expect(r.state.holdings.NEAR).toBeGreaterThan(8);
    const v = valuePaper(r.state, nearPrices);
    expect(v.positions.map((p) => p.asset)).toContain('NEAR');
  });
  it('reads the Kraken NEAREUR ticker', () => {
    const p = parseKrakenTicker({ error: [], result: { NEAREUR: { a: ['2.1031'], b: ['2.1021'], c: ['2.1059'] } } }, NOW);
    expect(p.NEAR).toMatchObject({ price: 2.1059, ask: 2.1031, bid: 2.1021 });
  });
});
