/// <reference types="jest" />
import { checkOrder, DEFAULT_LIMITS, usageForDay, validateLimits } from '../src/kraken/risk';
import { PaperOrder } from '../src/kraken/types';

const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const base = { asset: 'BTC' as const, side: 'buy' as const, notionalEur: 20, signalPrice: 44800, marketPrice: 44820 };
const ctx = (orders: PaperOrder[] = [], extra: Partial<{ killSwitchActive: boolean }> = {}) => ({
  limits: { ...DEFAULT_LIMITS }, killSwitchActive: false, orders, now: NOW, ...extra,
});
const exec = (asset: PaperOrder['asset'], costEur: number, decidedAt: number, i = 0): PaperOrder => ({
  id: `po-${asset}-${i}-${decidedAt}`, signalId: `s${i}${decidedAt}`, asset, side: 'buy', signalPrice: 1, amountEur: costEur,
  reason: '', status: 'executed', createdAt: decidedAt, decidedAt, costEur, volume: 1, fillPrice: 1,
});

describe('risk module', () => {
  it('defaults are 20 € per order and 50 € per day', () => {
    expect(DEFAULT_LIMITS.maxPerOrderEur).toBe(20);
    expect(DEFAULT_LIMITS.maxPerDayEur).toBe(50);
  });

  it('accepts an order within limits', () => {
    expect(checkOrder(base, ctx())).toEqual({ ok: true });
  });

  it('rejects an order above the per-order cap', () => {
    const r = checkOrder({ ...base, notionalEur: 20.01 }, ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('per_order');
  });

  it('rejects when the day total would exceed the daily cap', () => {
    const orders = [exec('STRK', 20, NOW - 3 * 3600_000, 1), exec('ALGO', 20, NOW - 2 * 3600_000, 2)];
    const r = checkOrder({ ...base, notionalEur: 10.01 }, ctx(orders));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('per_day');
    expect(checkOrder({ ...base, notionalEur: 10 }, ctx(orders)).ok).toBe(true);
  });

  it('ignores orders from previous days for the daily cap', () => {
    const yesterday = NOW - 24 * 3600_000;
    const orders = [exec('STRK', 20, yesterday, 1), exec('ALGO', 20, yesterday, 2), exec('BTC', 10, yesterday, 3)];
    expect(usageForDay(orders, NOW).spentEur).toBe(0);
    expect(checkOrder(base, ctx(orders)).ok).toBe(true);
  });

  it('enforces the cooldown on the same asset only', () => {
    const orders = [exec('BTC', 5, NOW - 5 * 60_000, 1)];
    const r = checkOrder({ ...base, notionalEur: 5 }, ctx(orders));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('cooldown');
    expect(checkOrder({ ...base, asset: 'ALGO', notionalEur: 5, signalPrice: 0.087, marketPrice: 0.087 }, ctx(orders)).ok).toBe(true);
    const later = { ...ctx(orders), now: NOW + 11 * 60_000 };
    expect(checkOrder({ ...base, notionalEur: 5 }, later).ok).toBe(true);
  });

  it('caps the number of orders per day', () => {
    const orders = [1, 2, 3, 4, 5].map((i) => exec(i % 2 ? 'STRK' : 'ALGO', 1, NOW - i * 3600_000, i));
    const r = checkOrder({ ...base, notionalEur: 1 }, ctx(orders));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('orders_per_day');
  });

  it('rejects when market price deviates too much from the signal price', () => {
    const r = checkOrder({ ...base, marketPrice: 44800 * 1.021 }, ctx());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('deviation');
    expect(checkOrder({ ...base, marketPrice: 44800 * 1.019 }, ctx()).ok).toBe(true);
  });

  it('blocks everything while the kill switch is active', () => {
    const r = checkOrder(base, ctx([], { killSwitchActive: true }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('kill_switch');
  });

  it('rejects when no market price is available or volume is below the Kraken minimum', () => {
    const a = checkOrder({ ...base, marketPrice: undefined }, ctx());
    expect(a.ok || a.code).toBe('no_price');
    const b = checkOrder({ ...base, asset: 'STRK', notionalEur: 5, signalPrice: 0.039, marketPrice: 0.039 }, ctx());
    expect(b.ok || b.code).toBe('min_size'); // 5 € / 0.039 ≈ 128 STRK < 200
  });
});

describe('limit changes', () => {
  it('lets the user lower limits without confirmation', () => {
    const r = validateLimits({ maxPerOrderEur: 10, maxPerDayEur: 30 }, DEFAULT_LIMITS);
    expect(r.ok && r.needsConfirmation).toBe(false);
  });
  it('requires confirmation to go above 20 € / 50 €', () => {
    const a = validateLimits({ maxPerOrderEur: 25 }, DEFAULT_LIMITS);
    expect(a.ok && a.needsConfirmation).toBe(true);
    const b = validateLimits({ maxPerDayEur: 80 }, DEFAULT_LIMITS);
    expect(b.ok && b.needsConfirmation).toBe(true);
  });
  it('rejects invalid values and per-order > per-day', () => {
    expect(validateLimits({ maxPerOrderEur: NaN }, DEFAULT_LIMITS).ok).toBe(false);
    expect(validateLimits({ maxPerOrderEur: -1 }, DEFAULT_LIMITS).ok).toBe(false);
    expect(validateLimits({ maxPerOrderEur: 40, maxPerDayEur: 30 }, DEFAULT_LIMITS).ok).toBe(false);
    expect(validateLimits({ maxPerDayEur: 1_000_000 }, DEFAULT_LIMITS).ok).toBe(false);
  });
});
