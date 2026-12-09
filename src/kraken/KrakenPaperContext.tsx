import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PRICE_POLL_MS, SIGNAL_FEED_URL, SIGNAL_POLL_MS } from './config';
import {
  acceptOrder, activateKillSwitch, createPaperState, ingestSignals, refuseOrder, resetKillSwitch,
} from './paper';
import { parsePaperState, PAPER_STORAGE_KEY } from './persist';
import { fetchPaperPrices, fetchSignalFeed } from './prices';
import { LimitChange, validateLimits } from './risk';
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
}

const Ctx = createContext<KrakenPaperValue | null>(null);

export function KrakenPaperProvider({ children, feedUrl = SIGNAL_FEED_URL }: { children: React.ReactNode; feedUrl?: string }) {
  const [ready, setReady] = useState(false);
  const [state, setStateRaw] = useState<PaperState>(createPaperState);
  const [prices, setPrices] = useState<PaperPrices>({});
  const [priceErrors, setPriceErrors] = useState<string[]>([]);
  const [feed, setFeed] = useState<FeedStatus>({ received: 0, ignored: 0 });
  const ref = useRef(state);
  const pricesRef = useRef(prices);
  pricesRef.current = prices;

  const setState = useCallback((next: PaperState) => {
    ref.current = next;
    setStateRaw(next);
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
    killSwitchOn: () => setState(activateKillSwitch(ref.current, Date.now())),
    killSwitchOff: () => setState(resetKillSwitch(ref.current)),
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
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useKrakenPaper(): KrakenPaperValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useKrakenPaper must be used within KrakenPaperProvider');
  return v;
}
