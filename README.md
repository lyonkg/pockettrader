# PocketTrader: stocks and crypto paper trading (Expo / React Native + TypeScript)

PocketTrader is a cross-platform (iOS, Android, web/PWA) paper-trading app. It has a portfolio dashboard, a live watchlist, interactive charts, and market and limit orders. Market data can come from a deterministic mock feed or from real providers.

## ▶ Open the app (one tap, nothing to install)

**https://lyonkg.github.io/pockettrader/**

The link opens the app directly in mobile Safari or Chrome over HTTPS, with no login, QR code, or Expo Go. To keep it as an app, use Share → **Add to Home Screen** (iOS) or ⋮ → **Install app** (Android Chrome).

| Download | URL | Lifetime |
|---|---|---|
| Web app / PWA (primary) | https://lyonkg.github.io/pockettrader/ | Permanent (GitHub Pages) |
| Source repository | https://github.com/lyonkg/pockettrader | Permanent |
| Android APK (debug-signed, arm64) | https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/trading-app.apk | Permanent (GitHub Release) |
| Mac app (Apple Silicon, unsigned zip) | https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/PocketTrader-1.1.0-mac-arm64.zip | Permanent (GitHub Release) |
| Mac app (Intel, unsigned zip) | https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/PocketTrader-1.1.0-mac-x64.zip | Permanent (GitHub Release) |
| Source code zip | https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/trading-app-source.zip | Permanent (GitHub Release) |

Older mirrors (may expire):
- deed.page: https://lyonkg.github.io/pockettrader/ (host marked permanent; free plan)
- catbox APK: https://files.catbox.moe/j6et76.apk
- catbox zip: https://files.catbox.moe/ue8vaq.zip

> **Installing the APK:** Android asks you to confirm the install and to allow "install unknown apps" for your browser. iOS can't sideload apps without signing, so iPhone users should use the web link.

## 🇫🇷 Nouveau en 1.3.0 : Mode Réel via votre serveur Kraken Pro (Mac)

> Par défaut rien ne change : l'onglet **Ordres réels** reste en **Mode Simulé** et fonctionne sans serveur.

- **Commutateur Mode Simulé / Mode Réel (Serveur Kraken)** dans l'onglet **Ordres réels**, badges **SIMULÉ** / **RÉEL (SERVEUR KRAKEN)**.
- **Serveur passerelle local** (`server/`, Node.js sans dépendance) : vos clés Kraken Pro restent dans `server/.env` sur votre Mac ; l'app n'a qu'un **jeton local** (« Jeton du serveur local — jamais vos clés Kraken »).
- **Tester la connexion** : état connecté/hors ligne, mode du serveur (`paper`/`live`), clés configurées, solde EUR Kraken.
- Limites ré-appliquées côté serveur : 20 €/ordre, 50 €/jour, 5 ordres/jour, 15 min/actif, paires XXBTZEUR / ALGOEUR / STRKEUR / NEAREUR (CKB refusé), arrêt d'urgence (+ `CancelAll` Kraken en live), journal d'audit.
- Test sans risque : `BRIDGE_MODE=paper` (défaut) et `validateOnly` (Kraken `validate=true`) avant `BRIDGE_MODE=live`.

**Démarrage rapide (Mac)** :

```bash
git clone https://github.com/lyonkg/pockettrader.git ~/pockettrader && cd ~/pockettrader   # ou: cd ~/pockettrader && git pull
cp server/.env.example server/.env && chmod 600 server/.env
node server/index.mjs --gen-token     # → BRIDGE_TOKEN
open -e server/.env                   # BRIDGE_TOKEN, KRAKEN_API_KEY, KRAKEN_API_SECRET (BRIDGE_MODE=paper)
npm run server                        # http://127.0.0.1:8787
./server/install-mac-service.sh       # le garder actif (LaunchAgent)
```

iPhone : `cloudflared tunnel --url http://127.0.0.1:8787` puis collez l'URL `https://…trycloudflare.com` dans l'app. Clé Kraken Pro : **Query Funds, Query Open Orders & Trades, Query Closed Orders & Trades, Create & Modify Orders, Cancel/Close Orders** — jamais **Withdraw Funds**. Guide complet : [docs/KRAKEN_BRIDGE.md](docs/KRAKEN_BRIDGE.md).

*English summary:* v1.3.0 adds an optional zero-dependency local Kraken bridge server (`server/`, `npm run server`) holding the Kraken API keys on the user's Mac, with server-side risk limits, kill switch and audit log, plus a Simulé / Réel switch in the app. Default stays simulated.

## 🇫🇷 Connexion à l'API Kraken (clés API, soldes, ordres, prix)

L'intégration Kraken passe **uniquement par le serveur passerelle local** (`server/`, Node.js sans dépendance). Les clés Kraken ne sont **jamais** dans l'application, ni dans le dépôt, ni dans une variable `EXPO_PUBLIC_*` : l'export web refuse d'ailleurs toute variable `EXPO_PUBLIC_*KEY`.

| Besoin | API REST Kraken | Route du serveur |
|---|---|---|
| Authentification clé + clé privée (HMAC-SHA512, nonce croissant) | `/0/private/*` | — |
| Soldes du compte | `POST /0/private/Balance` | `GET /balance` |
| Ordres d'achat / vente (marché ou limite) | `POST /0/private/AddOrder` (`validate=true` pour un essai sans ordre) | `POST /order` |
| Annulation de tous les ordres (arrêt d'urgence) | `POST /0/private/CancelAll` | `POST /kill-switch` |
| Prix BTC, ALGO, STRK, NEAR en EUR | `GET /0/public/Ticker` | `GET /prices` |
| Prix CKB (indicatif, CoinGecko) | *CKB n'est pas coté sur Kraken* | `GET /prices` (champ `source: "coingecko"`, `tradable: false`) |

Toutes les routes sauf `GET /health` exigent `Authorization: Bearer <BRIDGE_TOKEN>`.

### 1. Obtenir les clés API sur Kraken Pro

1. Connectez-vous sur Kraken Pro et ouvrez **https://pro.kraken.com/app/settings/api** (profil → **Settings** → **API**), puis **Create API key**.
2. Nom : `PocketTrader bridge`.
3. Cochez **uniquement** ces permissions :
   - **Query Funds** (lire les soldes)
   - **Query Open Orders & Trades**
   - **Query Closed Orders & Trades**
   - **Create & Modify Orders** (passer des ordres)
   - **Cancel/Close Orders** (annuler des ordres)
4. Ne cochez **JAMAIS** **Withdraw Funds** : le serveur n'a aucune fonction de retrait.
5. Si possible, activez la liste blanche d'IP avec l'IP publique de votre connexion.
6. Copiez la **clé API** et la **clé privée** (la clé privée n'est affichée qu'une seule fois).

### 2. Coller les clés dans `server/.env` (jamais ailleurs)

```bash
cd ~/pockettrader
cp server/.env.example server/.env      # si server/.env n'existe pas encore
chmod 600 server/.env
node server/index.mjs --gen-token      # copiez le jeton affiché dans BRIDGE_TOKEN
open -e server/.env
```

Dans `server/.env` :

```ini
BRIDGE_MODE=paper            # laissez paper pour les premiers essais
BRIDGE_TOKEN=...             # jeton local collé dans l'app (pas une clé Kraken)
KRAKEN_API_KEY=...           # clé API Kraken
KRAKEN_API_SECRET=...        # clé privée Kraken
```

Les variables d'environnement du même nom sont aussi acceptées et ont priorité sur le fichier. `server/.env` est ignoré par git.

### 3. Tester en paper, puis passer en réel

```bash
npm run server
curl http://127.0.0.1:8787/health                                   # krakenConfigured: true
curl -H "Authorization: Bearer VOTRE_JETON" http://127.0.0.1:8787/balance
curl -H "Authorization: Bearer VOTRE_JETON" http://127.0.0.1:8787/prices
curl -X POST http://127.0.0.1:8787/order -H "Authorization: Bearer VOTRE_JETON" -H "Content-Type: application/json" \
  -d '{"asset":"BTC","side":"buy","amountEur":10,"validateOnly":true}'   # vérifié par Kraken, rien n'est passé
```

En `BRIDGE_MODE=paper` (défaut), aucun ordre réel n'est envoyé : le serveur simule l'exécution et, si les clés sont présentes, lit le solde et fait vérifier chaque ordre par Kraken (`validate=true`). Ne passez à `BRIDGE_MODE=live` qu'après ces tests. Les limites restent appliquées : 20 €/ordre, 50 €/jour, 5 ordres/jour, 15 min par actif, BTC / ALGO / STRK uniquement.

### 4. Erreurs Kraken : codes renvoyés par le serveur

| Erreur Kraken | `code` | HTTP | Que faire |
|---|---|---|---|
| `EAPI:Invalid key` | `kraken_invalid_key` | 401 | Vérifier `KRAKEN_API_KEY` dans `server/.env` |
| `EAPI:Invalid signature` | `kraken_invalid_signature` | 401 | Vérifier `KRAKEN_API_SECRET` (clé privée mal copiée) |
| `EGeneral:Permission denied` | `kraken_permission_denied` | 403 | Ajouter la permission manquante sur la clé |
| `EAPI:Invalid nonce` | `kraken_invalid_nonce` | 409 | Créer une clé dédiée à PocketTrader |
| `EAPI:Rate limit exceeded`, `EOrder:Rate limit exceeded`, HTTP 429 | `kraken_rate_limited` | 429 | Patienter quelques secondes |
| `EOrder:Insufficient funds` | `kraken_insufficient_funds` | 422 | Solde Kraken insuffisant |

Les messages sont en français et ne contiennent jamais les clés. Les appels publics de prix sont espacés (1 s minimum), mis en cache 5 s, et réessayés avec attente croissante en cas de limite de requêtes. Les appels privés, dont les ordres, ne sont **jamais** renvoyés automatiquement, pour éviter un ordre en double. Le 401 « Jeton du serveur local » de l'app ne concerne que `BRIDGE_TOKEN`.

## 🇫🇷 Cotations d'actions (États-Unis et Europe) — lecture seule

Le serveur passerelle (`server/`) fournit aussi des **cotations d'actions en lecture seule** via `GET /stocks` (même jeton `BRIDGE_TOKEN` que les autres routes). C'est uniquement pour l'affichage et la liste de suivi : **aucun ordre sur actions n'est possible**, chaque cotation porte `tradable: false`, et `POST /order` refuse tout symbole d'action (`stock_not_tradable`). Les achats/ventes crypto Kraken et les limites de risque ne changent pas.

**Fournisseur choisi : Yahoo Finance (API chart v8), sans clé.** Il couvre gratuitement les actions américaines (AAPL, MSFT, NVDA, AMZN, GOOGL, TSLA) et européennes (ASML.AS, MC.PA, SAP.DE, NESN.SW en CHF, AIR.PA, TTE.PA), avec la devise et la place de cotation. C'est une source non officielle, comme le repli CoinGecko utilisé pour CKB : si elle échoue (réseau, limite de requêtes), le serveur renvoie la dernière cotation connue (`stale: true`) ou une cotation de démonstration (`source: "mock"`, `mock: true`).

| `STOCKS_PROVIDER` | Clé | Usage |
|---|---|---|
| `yahoo` (défaut) | aucune | cotations réelles différées, US + Europe |
| `mock` | aucune | démonstration hors ligne, déterministe |
| `alphavantage` | `STOCKS_API_KEY` gratuite | offre gratuite ~25 appels/jour → cache long (30 min) |
| `finnhub` | `STOCKS_API_KEY` gratuite | surtout actions US en offre gratuite |

**Passer à une clé (fournisseur payant ou à clé)** : dans `server/.env` uniquement (jamais dans l'app, le dépôt ou une variable `EXPO_PUBLIC_*`) :

```bash
STOCKS_PROVIDER=alphavantage   # ou finnhub
STOCKS_API_KEY=votre_cle
# STOCKS_WATCHLIST=AAPL,MSFT,MC.PA   # facultatif
# STOCKS_CACHE_SEC=1800             # facultatif
```

Puis relancez `npm run server`. Test : `curl -H "Authorization: Bearer $BRIDGE_TOKEN" "http://127.0.0.1:8787/stocks?symbols=AAPL,MC.PA"`.

## 🇫🇷 Nouveau en 1.2.0 : onglet « Ordres réels » — Kraken en mode SIMULÉ

> **Mode papier uniquement : aucun ordre réel, aucun compte Kraken, aucune clé API nécessaires.**

- **Onglet « Ordres réels »** (badge **SIMULÉ · KRAKEN**) : signaux de *Crypto Quantum Watch* en attente de confirmation, ordres exécutés (simulés) et ordres refusés / bloqués avec leur motif.
- **Paires Kraken** : STRK/EUR, ALGO/EUR, XBT(BTC)/EUR, NEAR/EUR (`NEAREUR`, minimum 1 NEAR). CKB est ignoré (non coté sur Kraken).
- **Solde simulé** : 1 000 € de départ, positions STRK / ALGO / BTC / NEAR valorisées aux prix publics Kraken (repli CoinGecko EUR, puis valeurs fixes hors ligne). Frais simulés 0,26 %.
- **Limites** : 20 € max par ordre, 50 € max par jour, 5 ordres/jour, 15 min entre deux ordres sur un même actif, 2 % d'écart max entre prix du signal et prix Kraken. Baisser est libre ; relever au-delà de 20 €/50 € demande une confirmation explicite.
- **Arrêt d'urgence** : un appui stoppe toute exécution, annule les ordres en attente et bloque les nouveaux signaux ; il reste actif (même après rechargement) jusqu'au réarmement manuel.
- **Confirmation manuelle** par défaut ; le mode automatique est verrouillé dans cette version.
- **Signaux** : flux public sans secret https://raw.githubusercontent.com/lyonkg/pockettrader/signals/signals.json, lu toutes les 60 s. Envoi : `node scripts/push-signal.mjs --asset BTC --side buy --price 44800 --reason "..."`.

Détails (architecture, format, commande, chemin vers le réel) : [docs/KRAKEN_PAPER.md](docs/KRAKEN_PAPER.md).

**Se connecter** : ouvrez https://lyonkg.github.io/pockettrader/ (iPhone : Safari → Partager → *Sur l'écran d'accueil* ; Mac : Safari → Fichier → *Ajouter au Dock*, ou Chrome → Installer), puis l'onglet **Ordres réels**. Aucune connexion Kraken n'est demandée.

*English summary:* v1.2.0 adds a **Kraken paper-trading** tab ("Ordres réels"): Crypto Quantum Watch signals from a public keyless JSON feed become pending orders that you accept or refuse; a pure, unit-tested risk module enforces 20 €/order and 50 €/day (plus cooldown, orders/day and price-deviation checks); a persisted kill switch; balances valued at Kraken public prices (CORS allowed) with CoinGecko fallback. No real orders, no Kraken keys. See `docs/KRAKEN_PAPER.md`.

## Features

- **Portfolio**: total value, today's P&L ($ and %), cash, buying power (cash minus open buy orders), holdings value, unrealized P&L, and total return against the $100,000 demo start. Each holding shows quantity, average cost, last price, market value, and P&L.
- **Watchlist**: prices and % change update live every 1.5 s. Search the symbol universe to add symbols, and tap ✕ to remove one. The universe covers AAPL, MSFT, TSLA, NVDA, AMZN, GOOGL, META, NFLX, AMD, JPM, V, SPY, BTC-USD, ETH-USD, SOL-USD, DOGE-USD, ADA-USD, and XRP-USD.
- **Symbol detail**: an SVG line/area chart with 1D/1W/1M/1Y timeframes. Touch and drag (or click and drag on desktop) to scrub and read the price and time at any point. The 1D chart also adds live ticks. You can star a symbol to add it to the watchlist and see your position here.
- **Orders**: buy or sell, market or limit, with a quantity input (fractional for crypto) and a MAX button. Each order goes through a preview and confirm step. Orders that need more cash or shares than you have are rejected, and so are invalid quantities or prices. Limit orders that can fill right away do so at the better price. Others stay open, keep the needed cash or shares aside, and fill automatically when the price crosses the limit (an in-app toast appears). Open orders can be cancelled.
- **Order history**: filter by All / Open / Filled / Other (cancelled or rejected).
- **Settings**: switch between Mock and Live data, enter a Finnhub API key (stored on-device and always masked), see provider status and the last error, and reset the demo account. A header badge shows **LIVE DATA** (green), **MOCK** (grey), or **MOCK FALLBACK** (orange) when Live mode has to fall back.
- **Persistence**: the account, orders, watchlist, and settings are saved with AsyncStorage (localStorage on web).
- **Ordres réels (Kraken, SIMULÉ / RÉEL via local bridge)**: see the sections above, `docs/KRAKEN_PAPER.md` and `docs/KRAKEN_BRIDGE.md`.
- **Dark UI** with bottom tab navigation (Portfolio · Watchlist · Orders · Ordres réels · Settings).

## Architecture

```
App.tsx                      Navigation: native stack (Tabs, Symbol, Trade modal) + bottom tabs
src/
  data/
    types.ts                 MarketDataProvider interface: getQuote / getHistory / subscribe
    MockProvider.ts          Deterministic seeded random walk (FNV-1a + mulberry32), ticks every 1.5 s
    LiveProvider.ts          Hybrid live feed: CoinGecko (crypto) + Finnhub (stocks) with cache, rate limits, 429 backoff
    http.ts                  Token bucket, TTL/stale cache, request coalescing, timeouts
    index.ts                 createProvider(mode, apiKey, opts); one shared mock keeps prices continuous
    config.ts                EXPO_PUBLIC_DATA_PROVIDER, proxy URL, optional keys (dev only)
    symbols.ts               Symbol universe + search
  store/
    orders.ts                Pure order engine: validate, place, fill, process open orders, cancel, summarize
    persist.ts               Schema-checked AsyncStorage loader
    AppContext.tsx           React context: quote stream, account state, AsyncStorage persistence
  kraken/                    Kraken paper mode: risk.ts (pure limits), signals.ts (feed validation), paper.ts (engine),
                             persist.ts (strict schema), prices.ts (Kraken/CoinGecko EUR), KrakenPaperContext.tsx
  components/                PriceChart, DataBadge, UI primitives
  screens/                   Portfolio, Watchlist, Symbol, Trade, Orders, RealOrders (Ordres réels), Settings
public/                      PWA: index.html template (meta/iOS tags, CSP), manifest.json, sw.js, icons
proxy/                       Optional Node / Cloudflare Worker proxy (not deployed; keys stay server-side)
docs/KRAKEN_PAPER.md         Kraken paper mode: architecture, signal format, push command, path to live
scripts/                     push-signal.mjs (publish a signal), host.sh, serve.js, pwa-postexport.js, make_source_zip.py, check-export-env.js
__tests__/                   Jest tests for the order engine, providers, HTTP helpers, and persistence
```

The order engine has no React or IO dependencies, so it is fully unit tested. On every quote batch, `AppContext` calls `processOpenOrders` to fill limit orders whose price has been crossed.

## Install & run (development)

Requirements: Node 20+ and npm.

```bash
npm install
npx expo start            # press w for web; scan the QR with Expo Go (Android/iOS); a = Android emulator, i = iOS simulator
npx expo start --web      # web only
npx expo start --tunnel ngrok   # reachable from any network (no Expo login needed)
```

- **Expo Go:** install Expo Go from the App Store or Play Store and scan the QR code shown by `npx expo start`. All native modules used here (svg, async-storage, screens, safe-area) are included in Expo Go.
- **Android emulator:** start an AVD, then press `a` (or run `npx expo run:android` for a native dev build).
- **iOS simulator (macOS):** press `i`, or run `npx expo run:ios`.

Checks:

```bash
npm test             # jest (order engine + providers)
npm run typecheck    # tsc --noEmit
```

## Build

### Web / PWA

```bash
npm run export:web   # expo export -p web + PWA tag check → dist/
npm run serve:web    # serve dist/ on http://localhost:8080 (gzip, SPA fallback, also serves downloads/)
```

`dist/` is a static site that can be installed as an app: it has a manifest, 192/512/maskable icons, an apple-touch-icon, theme color, iOS standalone meta tags, and a network-first service worker for offline use.

### Android APK

**Local Gradle build (this is how the hosted APK was built):**

```bash
# JDK 17 + Android SDK (platform 36, build-tools 36) with JAVA_HOME / ANDROID_HOME set
npx expo prebuild -p android
cd android && ./gradlew assembleRelease     # debug keystore signing (Expo template default)
# → android/app/build/outputs/apk/release/app-release.apk
```

The hosted APK was built for `arm64-v8a` only (`reactNativeArchitectures` in `android/gradle.properties`) to cut build time. Remove that override to build a universal APK.

**EAS (cloud, needs a free Expo account):**

```bash
npx eas-cli@latest login
npx eas-cli@latest build -p android --profile preview   # with "buildType": "apk" in eas.json preview profile
```

### iOS

Use `npx eas-cli@latest build -p ios`. This needs an Apple Developer account. iOS can't sideload unsigned apps, so the PWA is the no-install option on iPhone.

## Market data: switching to a real provider

Mock data is the default and works offline with no keys. Live mode is a hybrid: crypto goes to CoinGecko, stocks go to Finnhub.

| Mode | Stocks | Crypto |
|---|---|---|
| `mock` (default) | Deterministic random walk | Deterministic random walk |
| `live` | Finnhub `/quote`, polled every 20 s (needs a key or a proxy; otherwise mock) | CoinGecko `/simple/price`, polled every 30 s, plus `/market_chart` history (no key required) |

A header badge shows the current mode:

- **LIVE DATA** (green) — Live mode, at least one real quote is showing.
- **MOCK** (grey) — Mock mode.
- **MOCK FALLBACK** (orange) — Live mode, but every current quote had to fall back to mock (no key, error, timeout, or rate limit).

Per-symbol badges appear on the watchlist, holdings, and symbol screen when you are in Live mode.

### Configuring API keys

**Do not put API keys in `EXPO_PUBLIC_*` variables for the public GitHub Pages build.** Expo inlines those values into the JavaScript bundle, where anyone can read them. `npm run export:web` will refuse to run if a key is set.

Preferred options, in order:

1. **In the app (stocks):** Settings → paste a free Finnhub key from [finnhub.io](https://finnhub.io) (create a free account, copy the API key). The key is stored only on this device (AsyncStorage / localStorage), is never shown in full (it is masked, e.g. `••••abcd`), and can be cleared. Crypto does not need a key.
2. **Optional backend proxy:** run `proxy/server.mjs` or deploy `proxy/worker.js` yourself (this repo does not deploy it). Hold `FINNHUB_API_KEY` on the server, then point the app at it with `EXPO_PUBLIC_DATA_PROXY_URL`. See [proxy/README.md](proxy/README.md). Also add the proxy origin to `connect-src` in `public/index.html`.
3. **Local development only:** copy `.env.example` to `.env` (gitignored) and, if you really want keys at dev time:
   ```
   EXPO_PUBLIC_DATA_PROVIDER=live
   EXPO_PUBLIC_FINNHUB_API_KEY=          # optional, local only
   EXPO_PUBLIC_COINGECKO_API_KEY=        # optional demo key; sent as x-cg-demo-api-key
   EXPO_PUBLIC_DATA_PROXY_URL=           # e.g. http://localhost:8787
   EXPO_PUBLIC_API_KEY=                  # deprecated alias of the Finnhub key
   ```
4. **Code:** implement `MarketDataProvider` (`src/data/types.ts`) and return it from `createProvider` in `src/data/index.ts`.

You can still switch Mock / Live at runtime in Settings regardless of the env default.

### Rate limits, caching, and fallback

- Client-side token buckets: CoinGecko ≈ 30 requests/min, Finnhub ≈ 50/min (free tier is 60/min).
- Identical in-flight requests are coalesced. Quotes are cached ~20 s; candles are cached longer (5–30 min by timeframe).
- HTTP 429 is retried with exponential backoff, honoring `Retry-After`. Requests time out after 8 s (`AbortController`).
- If there is no Finnhub key and no proxy, stocks stay on mock in Live mode (crypto still uses CoinGecko).
- If a live request fails, times out, or exhausts 429 retries, the app first reuses a recent real quote (up to 10 minutes) so prices do not jump to the mock scale; only then does it fall back to mock for that symbol, marked **MOCK FALLBACK**. The app never crashes on a data error.
- Finnhub's candle endpoint is paid, so stock charts in Live mode are generated by the mock engine but anchored to the real last price.

The public site's CSP already allows `https://api.coingecko.com` and `https://finnhub.io`. CoinGecko and Finnhub both support browser CORS.

## Self-hosting through a tunnel (optional, temporary)

```bash
nohup setsid bash scripts/host.sh > /tmp/host.log 2>&1 < /dev/null &
curl -s localhost:4040/api/tunnels      # shows the https://…exp.direct public URL
```

`scripts/host.sh` runs `expo start --tunnel ngrok --no-dev --minify` in a restart loop, which serves a production, minified, gzipped web bundle. The PWA files come from `public/`. `metro.config.js` also serves `downloads/trading-app.apk` and `downloads/trading-app-source.zip`. The subdomain comes from `.expo/settings.json` and stays the same across restarts.

(Cloudflare quick tunnels and SSH-based tunnels were tried first, but this machine's network blocks them. Expo's tunnel runs over TLS on port 443.)

### Permanent hosting

`dist/` is a plain static site. It uses absolute `/` asset paths, so host it at a domain root (or set `experiments.baseUrl` in app.json for a sub-path such as GitHub project pages). To publish it permanently, drag it onto Netlify Drop or use `npx vercel dist`, `npx surge dist`, GitHub Pages, or Cloudflare Pages (each needs your own account). Copy `downloads/*` into `dist/` first if you also want the APK and zip hosted there.


## Mac app

Download the zip that matches your Mac, unzip it, and drag `PocketTrader.app` to Applications:

- Apple Silicon (M1/M2/M3/M4): [PocketTrader-1.1.0-mac-arm64.zip](https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/PocketTrader-1.1.0-mac-arm64.zip)
- Intel: [PocketTrader-1.1.0-mac-x64.zip](https://github.com/lyonkg/pockettrader/releases/download/v1.1.0/PocketTrader-1.1.0-mac-x64.zip)

The app is a local Electron wrapper around the same web build (not the GitHub Pages site), so it works offline for mock data. Live crypto still calls CoinGecko; live stocks need a Finnhub key entered in Settings.

**Gatekeeper / quarantine (unsigned, not notarized):** macOS will likely warn that the app cannot be opened because it is from an unidentified developer. That is expected. To open it:

1. Right-click (or Control-click) `PocketTrader.app` → **Open**, then confirm; or
2. System Settings → Privacy & Security → **Open Anyway**; or
3. In Terminal: `xattr -dr com.apple.quarantine /Applications/PocketTrader.app`

A `.dmg` installer is not provided: it cannot be built reliably from Linux (it needs macOS tools such as `sips` / `hdiutil`).

**PWA alternative (no download):** open [https://lyonkg.github.io/pockettrader/](https://lyonkg.github.io/pockettrader/) in Safari, then File → **Add to Dock**, or in Chrome use Install / Add to Dock.

To rebuild the Mac zips from this repo (Linux or macOS): export the web app with an empty `expo.experiments.baseUrl` into `desktop/www`, then `cd desktop && npm install && npm run pack:mac`. See `desktop/README.md`.

## Screenshots

See `screenshots/` (390×844 phone viewport, taken with headless Chromium against the public URL): portfolio, watchlist, chart scrubbing, order entry/preview/fill, validation, order history, settings, and live BTC data.

## Limitations

- Paper trading only: no brokerage, auth, or real orders (the Kraken tab is SIMULÉ too: public prices only, no account, no keys). There are no fees and no market-hours rules, so stocks tick 24/7 in mock mode.
- Today's P&L is measured against the previous close, including for positions opened today.
- The live stock history is synthetic (see above). CoinGecko's free tier is rate-limited; the app throttles, caches, and falls back to mock when needed.
- A Finnhub key entered in Settings is stored on the device. The public Pages build does not include any API key. An optional proxy is documented but not hosted here.
- Primary hosting is GitHub Pages (permanent). Older deed.page / catbox mirrors may still work.
