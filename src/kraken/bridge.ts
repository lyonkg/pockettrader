/**
 * Client for the local PocketTrader Kraken bridge server (server/index.mjs).
 * The app only ever holds the bridge URL and a local bridge token — never Kraken keys.
 */
import { PaperAsset, SignalSide } from './types';

export type TradingMode = 'simule' | 'reel';

export interface BridgeSettings {
  mode: TradingMode;
  bridgeUrl: string;
  bridgeToken: string;
}

export const BRIDGE_STORAGE_KEY = 'pockettrader:kraken-bridge:v1';
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8787';
export const BRIDGE_TIMEOUT_MS = 10_000;

export function defaultBridgeSettings(): BridgeSettings {
  return { mode: 'simule', bridgeUrl: DEFAULT_BRIDGE_URL, bridgeToken: '' };
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Normalise a bridge URL. http:// is only allowed for the local machine; anything remote must be https://. */
export function normalizeBridgeUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  const raw = String(input ?? '').trim().replace(/\/+$/, '');
  if (!raw) return { ok: false, error: 'URL du serveur vide' };
  const m = /^(https?):\/\/([^/?#\s]+)(\/[^?#\s]*)?$/i.exec(raw);
  if (!m) return { ok: false, error: 'URL invalide (ex. http://127.0.0.1:8787 ou https://xxx.trycloudflare.com)' };
  const scheme = m[1].toLowerCase();
  const hostPort = m[2];
  if (hostPort.includes('@')) return { ok: false, error: 'URL invalide' };
  const host = hostPort.replace(/:\d+$/, '').toLowerCase();
  if (scheme === 'http' && !LOCAL_HOSTS.includes(host)) {
    return { ok: false, error: 'Utilisez https:// pour un serveur distant (tunnel), http:// seulement pour 127.0.0.1 / localhost' };
  }
  return { ok: true, url: scheme + '://' + hostPort + (m[3] ?? '') };
}

export function parseBridgeSettings(raw: string | null | undefined): BridgeSettings {
  const d = defaultBridgeSettings();
  if (typeof raw !== 'string' || raw.length > 5000) return d;
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object') return d;
    const url = typeof p.bridgeUrl === 'string' ? normalizeBridgeUrl(p.bridgeUrl) : null;
    return {
      mode: p.mode === 'reel' ? 'reel' : 'simule',
      bridgeUrl: url && url.ok ? url.url : d.bridgeUrl,
      bridgeToken: typeof p.bridgeToken === 'string' ? p.bridgeToken.trim().slice(0, 200) : '',
    };
  } catch {
    return d;
  }
}

export function maskToken(t: string): string {
  if (!t) return '—';
  if (t.length <= 6) return '••••';
  return t.slice(0, 3) + '••••••' + t.slice(-2);
}

export interface BridgeHealth {
  ok: boolean;
  version: string;
  mode: 'paper' | 'live';
  krakenConfigured: boolean;
  tokenConfigured?: boolean;
  killSwitch: { active: boolean; since?: number };
  limits: { maxOrderEur: number; maxDailyEur: number; maxOrdersPerDay: number; cooldownMin: number };
  dailySpentEur: number;
  dailyOrdersCount: number;
  serverTime: string;
}

export interface BridgeStatus {
  state: 'unknown' | 'online' | 'offline';
  checkedAt?: number;
  health?: BridgeHealth;
  balanceEur?: number;
  balanceSimulated?: boolean;
  krakenBalanceEur?: number;
  balanceError?: string;
  error?: string;
}

export class BridgeError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status = 0, code?: string) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
  }
}

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

export async function bridgeRequest(
  s: Pick<BridgeSettings, 'bridgeUrl' | 'bridgeToken'>,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  timeoutMs = BRIDGE_TIMEOUT_MS,
): Promise<any> {
  const u = normalizeBridgeUrl(s.bridgeUrl);
  if (!u.ok) throw new BridgeError(u.error);
  const headers: Record<string, string> = {};
  if (s.bridgeToken) headers.Authorization = 'Bearer ' + s.bridgeToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(u.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl?.signal });
  } catch (e) {
    throw new BridgeError(
      "Serveur Kraken injoignable (" + u.url + "). Vérifiez qu'il tourne sur le Mac (npm run server) et l'URL" +
        (u.url.startsWith('http://') ? ' ; sur iPhone, utilisez l’URL https du tunnel.' : '.'),
    );
  } finally {
    clearTimeout(timer);
  }
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || !json || json.ok === false) {
    const msg = json && typeof json.error === 'string' ? json.error : 'Erreur HTTP ' + res.status;
    // 401 = bridge token refused, unless the server reports a Kraken key problem (kraken_invalid_key / kraken_invalid_signature).
    const krakenCode = json && typeof json.code === 'string' && json.code.startsWith('kraken_');
    if (res.status === 401 && !krakenCode) throw new BridgeError('Jeton refusé par le serveur : vérifiez le « Jeton du serveur local ».', 401, 'unauthorized');
    if (krakenCode) throw new BridgeError(msg, res.status, json.code);
    throw new BridgeError(msg, res.status, json && json.code);
  }
  return json;
}

/** GET /health, then GET /balance when a token is set. Never throws. */
export async function testBridge(s: BridgeSettings, fetchImpl?: FetchLike, now = Date.now()): Promise<BridgeStatus> {
  let health: BridgeHealth;
  try {
    health = await bridgeRequest(s, 'GET', '/health', undefined, fetchImpl);
  } catch (e) {
    return { state: 'offline', checkedAt: now, error: e instanceof Error ? e.message : String(e) };
  }
  const out: BridgeStatus = { state: 'online', checkedAt: now, health };
  if (!s.bridgeToken) {
    out.balanceError = 'Jeton non renseigné : solde non lu';
    return out;
  }
  try {
    const b = await bridgeRequest(s, 'GET', '/balance', undefined, fetchImpl);
    if (typeof b.eur === 'number') out.balanceEur = b.eur;
    out.balanceSimulated = b.simulated !== false;
    if (b.kraken && typeof b.kraken.eur === 'number') out.krakenBalanceEur = b.kraken.eur;
    if (typeof b.krakenError === 'string') out.balanceError = 'Kraken : ' + b.krakenError;
  } catch (e) {
    out.balanceError = e instanceof Error ? e.message : String(e);
  }
  return out;
}

export interface BridgeOrderRequest {
  asset: PaperAsset;
  side: SignalSide;
  amountEur: number;
  signalId?: string;
  validateOnly?: boolean;
}

export interface BridgeOrderResult {
  ok: true;
  mode: 'paper' | 'live';
  executed: boolean;
  validated?: boolean;
  simulated?: boolean;
  message?: string;
  order: { id: string; pair: string; volume: number; price: number; amountEur: number; costEur?: number; feeEur?: number; txid?: string[] };
}

export function sendBridgeOrder(s: BridgeSettings, o: BridgeOrderRequest, fetchImpl?: FetchLike): Promise<BridgeOrderResult> {
  return bridgeRequest(s, 'POST', '/order', { ...o, ordertype: 'market' }, fetchImpl);
}

export function sendBridgeKillSwitch(s: BridgeSettings, active: boolean, fetchImpl?: FetchLike): Promise<{ ok: true; killSwitch: { active: boolean }; cancelled?: number; cancelError?: string }> {
  return bridgeRequest(s, 'POST', '/kill-switch', { active }, fetchImpl);
}
