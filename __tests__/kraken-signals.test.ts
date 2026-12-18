/// <reference types="jest" />
import { normalizeAsset, parseFeed, validateSignal } from '../src/kraken/signals';

const NOW = Date.UTC(2026, 11, 9, 11, 0, 0);
const good = { id: 'cqw-20261209-001', ts: new Date(NOW - 60_000).toISOString(), asset: 'BTC', side: 'buy', price: 44800, reason: 'Seuil entrée' };

describe('signal validation', () => {
  it('accepts a well-formed signal (ISO ts)', () => {
    const r = validateSignal(good, NOW);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.signal).toMatchObject({ id: good.id, asset: 'BTC', side: 'buy', price: 44800, ts: NOW - 60_000 });
  });
  it('normalizes XBT / pair names and ignores CKB and unknown assets', () => {
    expect(normalizeAsset('XBT')).toBe('BTC');
    expect(normalizeAsset('STRK/EUR')).toBe('STRK');
    expect(normalizeAsset('algo')).toBe('ALGO');
    expect(normalizeAsset('CKB')).toBeUndefined();
    expect(normalizeAsset('DOGE')).toBeUndefined();
    expect(validateSignal({ ...good, asset: 'CKB' }, NOW).ok).toBe(false);
  });
  it('rejects bad ids, sides, prices, stale and future timestamps', () => {
    expect(validateSignal({ ...good, id: 'bad id<script>' }, NOW).ok).toBe(false);
    expect(validateSignal({ ...good, side: 'short' }, NOW).ok).toBe(false);
    expect(validateSignal({ ...good, price: -1 }, NOW).ok).toBe(false);
    expect(validateSignal({ ...good, price: 'abc' }, NOW).ok).toBe(false);
    expect(validateSignal({ ...good, ts: NOW - 25 * 3600_000 }, NOW).ok).toBe(false);
    expect(validateSignal({ ...good, ts: NOW + 3600_000 }, NOW).ok).toBe(false);
    expect(validateSignal(null, NOW).ok).toBe(false);
  });
  it('accepts seconds timestamps and strips markup / control chars from reason', () => {
    const r = validateSignal({ ...good, ts: Math.floor(NOW / 1000), reason: '<b>RSI</b>\n bas' }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.signal.ts).toBe(Math.floor(NOW / 1000) * 1000);
      expect(r.signal.reason).toBe('b RSI /b bas');
    }
  });
  it('parses the feed object, dedupes ids and reports issues', () => {
    const feed = { version: 1, updatedAt: NOW, signals: [good, good, { ...good, id: 'x2', asset: 'CKB' }, { ...good, id: 'x3', asset: 'ALGO', price: 0.087, test: true }] };
    const p = parseFeed(feed, NOW);
    expect(p.signals.map((s) => s.id)).toEqual([good.id, 'x3']);
    expect(p.signals[1].test).toBe(true);
    expect(p.issues).toHaveLength(1);
    expect(parseFeed([good], NOW).signals).toHaveLength(1);
    expect(parseFeed('nope', NOW).signals).toHaveLength(0);
  });
});

describe('NEAR support', () => {
  it('accepts NEAR signals (incl. NEAR/EUR) and still ignores CKB', () => {
    expect(normalizeAsset('NEAR')).toBe('NEAR');
    expect(normalizeAsset('NEAR/EUR')).toBe('NEAR');
    expect(normalizeAsset('nearusd')).toBe('NEAR');
    expect(normalizeAsset('CKB')).toBeUndefined();
    const r = validateSignal({ ...good, id: 'cqw-near-1', asset: 'NEAR', side: 'sell', price: 2.2, reason: 'Seuil de sortie NEAR' }, NOW);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.signal.asset).toBe('NEAR');
  });
});
