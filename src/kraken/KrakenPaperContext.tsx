import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PRICE_POLL_MS, SIGNAL_FEED_URL, SIGNAL_POLL_MS } from './config';
import {
  acceptOrder, activateKillSwitch, blockPending, createPaperState, ingestSignals, markBridgeExecuted, refuseOrder, resetKillSwitch,
} from './paper';
import {
  BRIDGE_STORAGE_KEY, BridgeError, BridgeSettings, BridgeStatus, defaultBridgeSettings, normalizeBridgeUrl, parseBridgeSettings,
  sendBridgeKillSwitch, sendBridgeOrder, testBridge, TradingMode,
} from './bridge';
import { parsePaperState, PAPER_STORAGE_KEY } from './persist';
import { fetchPaperPrices, fetchSignalFeed } from './prices';
import { checkOrder, LimitChange, validateLimits } from './risk';
import { parseFeed } from './signals';
import { PaperPrices, PaperState, RiskLimits } from './types';

export interface FeedStatus {
  lastFetch?: number;
  lastOk?: number;
  error?: string;
  received: number;
  ignored: number;
}

interface KrakenPaperValue {
  ready: boolean;
  state: PaperState;
  prices: PaperPrices;
  priceErrors: string[];
  feed: FeedStatus;
  refresh: () => Promise<void>;
  accept: (id: string) => string | null;
  refuse: (id: string) => void;
  killSwitchOn: () => void;
  killSwitchOff: () => void;
  /** Validate limits; when confirmed=false and confirmation is needed, nothing is saved. */
  setLimits: (l: Partial<RiskLimits>, confirmed: boolean) => LimitChange;
  resetPaper: () => void;
  /** v1.3.0 — Mode Simulé (default) / Mode Réel via the local Kraken bridge server. */
  bridge: BridgeSettings;
  bridgeStatus: BridgeStatus;
  bridgeMessage: string | null;
  setTradingMode: (m: TradingMode) => void;
  /** Returns an error message, or null when saved. */
  saveBridgeSettings: (p: { bridgeUrl?: string; bridgeToken?: string }) => string | null;
  testConnection: () => Promise<BridgeStatus>;
  /** Mode Réel: send a pending order to the bridge server (POST /order). Returns an error or a status message. */
  acceptReal: (id: string) => Promise<{ error?: string; message?: string }>;
}

const Ctx = createContext<KrakenPaperValue | null>(null);

export function KrakenPaperProvider({ children, feedUrl = SIGNAL_FEED_URL }: { children: React.ReactNode; feedUrl?: string }) {
  const [ready, setReady] = useState(false);
  const [state, setStateRaw] = useState<PaperState>(createPaperState);
  const [prices, setPrices] = useState<PaperPrices>({});
  const [priceErrors, setPriceErrors] = useState<string[]>([]);
  const [feed, setFeed] = useState<FeedStatus>({ received: 0, ignored: 0 });
  const [bridge, setBridgeRaw] = useState<BridgeSettings>(defaultBridgeSettings);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus>({ state: 'unknown' });
  const [bridgeMessage, setBridgeMessage] = useState<string | null>(null);
  const bridgeRef = useRef(bridge);
  const busy = useRef(new Set<string>());
  const ref = useRef(state);
  const pricesRef = useRef(prices);
  pricesRef.current = prices;

  const setState = useCallback((next: PaperState) => {
    ref.current = next;
    setStateRaw(next);
  }, []);

  const setBridge = useCallback((next: BridgeSettings) => {
    bridgeRef.current = next;
    setBridgeRaw(next);
    AsyncStorage.setItem(BRIDGE_STORAGE_KEY, JSON.stringify(next)).catch((e) => console.warn('Failed to save bridge settings', e));
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(BRIDGE_STORAGE_KEY)
      .then((raw) => {
        const b = parseBridgeSettings(raw);
        bridgeRef.current = b;
        setBridgeRaw(b);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    AsyncStorage.getItem(PAPER_STORAGE_KEY)
      .then((raw) => setState(parsePaperState(raw)))
      .catch((e) => console.warn('Failed to load paper state', e))
      .finally(() => setReady(true));
  }, [setState]);

  useEffect(() => {
    if (!ready) return;
    AsyncStorage.setItem(PAPER_STORAGE_KEY, JSON.stringify(state)).catch((e) => console.warn('Failed to save paper state', e));
  }, [state, ready]);

  const loadPrices = useCallback(async () => {
    const r = await fetchPaperPrices();
    setPrices(r.prices);
    setPriceErrors(r.errors);
  }, []);

  const loadFeed = useCallback(async () => {
    const now = Date.now();
    try {
      const body = await fetchSignalFeed(feedUrl);
      const parsed = parseFeed(body, Date.now());
      const { state: next } = ingestSignals(ref.current, parsed.signals, Date.now());
      if (next !== ref.current) setState(next);
      setFeed({ lastFetch: now, lastOk: now, received: parsed.signals.length, ignored: parsed.issues.length });
    } catch (e) {
      setFeed((f) => ({ ...f, lastFetch: now, error: e instanceof Error ? e.message : String(e) }));
    }
  }, [feedUrl, setState]);

  const refresh = useCallback(async () => {
    await Promise.all([loadPrices(), loadFeed()]);
  }, [loadPrices, loadFeed]);

  useEffect(() => {
    if (!ready) return;
    loadPrices();
    loadFeed();
    const a = setInterval(loadPrices, PRICE_POLL_MS);
    const b = setInterval(loadFeed, SIGNAL_POLL_MS);
    return () => {
      clearInterval(a);
      clearInterval(b);
    };
  }, [ready, loadPrices, loadFeed]);

  const value: KrakenPaperValue = {
    ready,
    state,
    prices,
    priceErrors,
    feed,
    refresh,
    accept: (id) => {
      const r = acceptOrder(ref.current, id, pricesRef.current, Date.now());
      if (r.state !== ref.current) setState(r.state);
      return r.error ?? null;
    },
    refuse: (id) => setState(refuseOrder(ref.current, id, Date.now()).state),
    killSwitchOn: () => {
      setState(activateKillSwitch(ref.current, Date.now()));
      if (bridgeRef.current.mode === 'reel') {
        setBridgeMessage("Arrêt d'urgence : envoi au serveur Kraken…");
        sendBridgeKillSwitch(bridgeRef.current, true)
          .then((r) =>
            setBridgeMessage(
              "Arrêt d'urgence activé sur le serveur" +
                (r.cancelled != null ? ' (' + r.cancelled + ' ordre(s) Kraken annulé(s))' : '') +
                (r.cancelError ? ' — annulation Kraken en erreur : ' + r.cancelError : '') + '.',
            ),
          )
          .catch((e) => setBridgeMessage("⚠️ Arrêt d'urgence local actif, mais le serveur n'a pas confirmé : " + (e instanceof Error ? e.message : String(e))));
      }
    },
    killSwitchOff: () => {
      setState(resetKillSwitch(ref.current));
      if (bridgeRef.current.mode === 'reel') {
        sendBridgeKillSwitch(bridgeRef.current, false)
          .then(() => setBridgeMessage('Serveur réarmé.'))
          .catch((e) => setBridgeMessage("⚠️ Le serveur n'a pas pu être réarmé : " + (e instanceof Error ? e.message : String(e))));
      }
    },
    setLimits: (l, confirmed) => {
      const r = validateLimits(l, ref.current.limits);
      if (r.ok && (!r.needsConfirmation || confirmed)) setState({ ...ref.current, limits: r.limits });
      return r;
    },
    resetPaper: () => {
      const fresh = createPaperState();
      // Keep the kill switch, limits and the list of already-seen signals.
      setState({ ...fresh, limits: ref.current.limits, killSwitch: ref.current.killSwitch, seenSignalIds: ref.current.seenSignalIds });
    },
    bridge,
    bridgeStatus,
    bridgeMessage,
    setTradingMode: (m) => {
      setBridge({ ...bridgeRef.current, mode: m });
      setBridgeMessage(m === 'reel' ? 'Mode Réel : les ordres acceptés seront envoyés au serveur Kraken local.' : 'Mode Simulé : aucun ordre ne quitte l’appareil.');
    },
    saveBridgeSettings: (p) => {
      const next = { ...bridgeRef.current };
      if (p.bridgeUrl != null) {
        const u = normalizeBridgeUrl(p.bridgeUrl);
        if (!u.ok) return u.error;
        next.bridgeUrl = u.url;
      }
      if (p.bridgeToken != null) next.bridgeToken = p.bridgeToken.trim().slice(0, 200);
      setBridge(next);
      return null;
    },
    testConnection: async () => {
      const st = await testBridge(bridgeRef.current);
      setBridgeStatus(st);
      return st;
    },
    acceptReal: async (id) => {
      if (busy.current.has(id)) return { error: 'Ordre déjà en cours d’envoi' };
      const o = ref.current.orders.find((x) => x.id === id);
      if (!o) return { error: 'Ordre introuvable' };
      if (o.status !== 'pending') return { error: 'Ordre déjà traité' };
      if (bridgeRef.current.mode !== 'reel') return { error: 'Le mode Réel n’est pas activé' };
      if (!bridgeRef.current.bridgeToken) return { error: 'Renseignez d’abord le « Jeton du serveur local ».' };
      const now = Date.now();
      // Local pre-check (same rules as the simulator, incl. price deviation); the server re-checks everything.
      const p = pricesRef.current[o.asset];
      const px = p && p.source !== 'mock' ? (o.side === 'buy' ? p.ask ?? p.price : p.bid ?? p.price) : undefined;
      const local = checkOrder(
        { asset: o.asset, side: o.side, notionalEur: o.amountEur, signalPrice: o.signalPrice, marketPrice: px },
        { limits: ref.current.limits, killSwitchActive: ref.current.killSwitch.active, orders: ref.current.orders, now },
      );
      if (!local.ok) {
        if (local.code === 'no_price') return { error: 'Prix réel Kraken indisponible : réessayez plus tard' };
        setState(blockPending(ref.current, id, now, local.reason).state);
        return { error: local.reason };
      }
      busy.current.add(id);
      try {
        const res = await sendBridgeOrder(bridgeRef.current, { asset: o.asset, side: o.side, amountEur: o.amountEur, signalId: o.signalId });
        if (!res.executed) return { error: 'Le serveur n’a pas exécuté l’ordre' };
        const venue = res.mode === 'live' && res.simulated === false ? 'reel' : 'serveur-paper';
        const r = markBridgeExecuted(ref.current, id, {
          venue,
          price: res.order.price,
          volume: res.order.volume,
          costEur: res.order.costEur ?? res.order.amountEur,
          feeEur: res.order.feeEur,
          txid: res.order.txid,
          message: res.message,
        }, Date.now());
        setState(r.state);
        const msg = venue === 'reel'
          ? 'Ordre RÉEL transmis à Kraken' + (res.order.txid && res.order.txid.length ? ' (' + res.order.txid.join(', ') + ')' : '') + '.'
          : 'Serveur en mode paper : ordre simulé côté serveur, aucun ordre réel. Passez BRIDGE_MODE=live sur le Mac pour trader en réel.';
        setBridgeMessage(msg);
        return { message: msg };
      } catch (e) {
        const err = e instanceof BridgeError ? e : new BridgeError(e instanceof Error ? e.message : String(e));
        // Server-side risk rejection: record it as blocked. Network/auth errors keep the order pending.
        if (err.status === 422 || err.status === 423) {
          setState(blockPending(ref.current, id, Date.now(), 'Serveur : ' + err.message).state);
        }
        setBridgeMessage(err.message);
        return { error: err.message };
      } finally {
        busy.current.delete(id);
      }
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useKrakenPaper(): KrakenPaperValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useKrakenPaper must be used within KrakenPaperProvider');
  return v;
}
