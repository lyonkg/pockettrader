/**
 * Server-side risk enforcement (mirrors src/kraken/risk.ts). The PWA is never trusted:
 * every order is re-checked here. State persists in server/data/state.json.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PAIRS } from './krakenClient.mjs';

export const MAX_ORDERS_KEPT = 500;
export const MAX_AUDIT_KEPT = 1000;

/** Local calendar day key (server time zone, i.e. the Mac's). */
export function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** Normalise an asset or pair name to an allowed asset ('BTC' | 'ALGO' | 'STRK' | 'NEAR') or null. */
export function resolveAsset(v) {
  const s = String(v || '').trim().toUpperCase().replace(/[\/\s-]/g, '');
  if (!s || s.includes('CKB')) return null;
  const map = { BTC: 'BTC', XBT: 'BTC', XBTEUR: 'BTC', XXBTZEUR: 'BTC', BTCEUR: 'BTC', ALGO: 'ALGO', ALGOEUR: 'ALGO', STRK: 'STRK', STRKEUR: 'STRK', NEAR: 'NEAR', NEAREUR: 'NEAR' };
  return map[s] || null;
}

export function createInitialState(cfg, now = Date.now()) {
  return {
    version: 1,
    createdAt: now,
    killSwitch: { active: false },
    paper: { cashEur: cfg.paperStartEur ?? 1000, holdings: { BTC: 0, ALGO: 0, STRK: 0, NEAR: 0 } },
    orders: [],
    audit: [],
  };
}

export function loadState(cfg, now = Date.now()) {
  const file = join(cfg.dataDir, 'state.json');
  const fresh = createInitialState(cfg, now);
  if (!existsSync(file)) return fresh;
  try {
    const p = JSON.parse(readFileSync(file, 'utf8'));
    const ks = p && typeof p.killSwitch === 'object' && p.killSwitch ? p.killSwitch : null;
    return {
      ...fresh,
      createdAt: Number(p.createdAt) || now,
      // Fail safe: anything other than an explicit false keeps the kill switch ON.
      killSwitch: ks ? (ks.active === false ? { active: false } : { active: true, since: Number(ks.since) || now }) : { active: false },
      paper: p.paper && typeof p.paper.cashEur === 'number' ? { cashEur: p.paper.cashEur, holdings: { ...fresh.paper.holdings, ...(p.paper.holdings || {}) } } : fresh.paper,
      orders: Array.isArray(p.orders) ? p.orders.slice(-MAX_ORDERS_KEPT) : [],
      audit: Array.isArray(p.audit) ? p.audit.slice(-MAX_AUDIT_KEPT) : [],
    };
  } catch {
    // Corrupt file: start fresh but keep the kill switch ON until the user re-arms it.
    return { ...fresh, killSwitch: { active: true, since: now }, audit: [{ ts: now, day: dayKey(now), event: 'state_corrupt' }] };
  }
}

export function saveState(cfg, state) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const file = join(cfg.dataDir, 'state.json');
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function audit(state, event, details = {}, now = Date.now()) {
  state.audit.push({ ts: now, day: dayKey(now), event, ...details });
  if (state.audit.length > MAX_AUDIT_KEPT) state.audit = state.audit.slice(-MAX_AUDIT_KEPT);
}

/** Executed (non validate-only) orders of the day: notional and count. Buys and sells both count. */
export function usageForDay(orders, now) {
  const key = dayKey(now);
  let spentEur = 0;
  let count = 0;
  for (const o of orders) {
    if (o.status !== 'executed' || o.day !== key) continue;
    spentEur += Number(o.amountEur) || 0;
    count += 1;
  }
  return { spentEur: Math.round(spentEur * 100) / 100, count };
}

const eur = (n) => n.toFixed(2).replace('.', ',') + ' €';

/**
 * Pure pre-trade check. Returns { ok: true, asset, pair, amountEur } or { ok: false, code, reason } (French).
 * Validate-only requests go through the same checks but never consume the daily counters or the cooldown.
 */
export function checkOrder(input, ctx) {
  const { limits, now, orders, killSwitchActive } = ctx;
  if (killSwitchActive) return { ok: false, code: 'kill_switch', reason: "Arrêt d'urgence actif sur le serveur : aucune exécution" };
  const raw = String(input.asset || input.pair || '');
  if (/CKB/i.test(raw)) return { ok: false, code: 'pair_not_allowed', reason: 'CKB refusé : non coté sur Kraken / non autorisé' };
  const asset = resolveAsset(raw);
  if (!asset) return { ok: false, code: 'pair_not_allowed', reason: 'Paire non autorisée (seulement XXBTZEUR, ALGOEUR, STRKEUR, NEAREUR)' };
  if (input.side !== 'buy' && input.side !== 'sell') return { ok: false, code: 'invalid', reason: 'Sens invalide (buy ou sell)' };
  const amount = Number(input.amountEur);
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, code: 'invalid', reason: 'Montant invalide' };
  if (input.ordertype && input.ordertype !== 'market' && input.ordertype !== 'limit') return { ok: false, code: 'invalid', reason: "Type d'ordre invalide (market ou limit)" };
  if (input.ordertype === 'limit') {
    const lp = Number(input.limitPrice);
    if (!Number.isFinite(lp) || lp <= 0) return { ok: false, code: 'invalid', reason: 'Prix limite invalide' };
  }
  if (amount > limits.maxOrderEur + 1e-9) return { ok: false, code: 'per_order', reason: 'Montant ' + eur(amount) + ' > maximum par ordre (' + eur(limits.maxOrderEur) + ')' };
  const usage = usageForDay(orders, now);
  if (usage.spentEur + amount > limits.maxDailyEur + 1e-9) {
    return { ok: false, code: 'per_day', reason: 'Plafond journalier dépassé : ' + eur(usage.spentEur) + ' déjà utilisés + ' + eur(amount) + ' > ' + eur(limits.maxDailyEur) };
  }
  if (usage.count >= limits.maxOrdersPerDay) return { ok: false, code: 'orders_per_day', reason: "Nombre max d'ordres par jour atteint (" + limits.maxOrdersPerDay + ')' };
  const cooldownMs = limits.cooldownMin * 60_000;
  if (cooldownMs > 0) {
    const last = orders.filter((o) => o.status === 'executed' && o.asset === asset).reduce((m, o) => Math.max(m, Number(o.ts) || 0), 0);
    if (last && now - last < cooldownMs) {
      const left = Math.ceil((cooldownMs - (now - last)) / 60_000);
      return { ok: false, code: 'cooldown', reason: 'Délai entre ordres sur ' + asset + ' : encore ' + left + ' min' };
    }
  }
  return { ok: true, asset, pair: PAIRS[asset].pair, amountEur: Math.round(amount * 100) / 100 };
}

/** Volume (base currency) for a EUR notional at a price, floored to Kraken lot decimals. */
export function volumeFor(asset, amountEur, price) {
  const p = PAIRS[asset];
  const v = Math.floor((amountEur / price) * 10 ** p.lotDecimals + 1e-6) / 10 ** p.lotDecimals;
  return { volume: v, belowMin: v < p.orderMin, orderMin: p.orderMin };
}
