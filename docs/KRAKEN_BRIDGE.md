# Serveur passerelle Kraken Pro · PocketTrader 1.3.0

Ce guide explique comment relier PocketTrader à **votre compte Kraken Pro réel**, sur Mac et sur iPhone, sans jamais mettre vos clés Kraken dans l'application.

```
iPhone / Mac (PWA PocketTrader)  ──HTTPS/HTTP + jeton local──▶  Serveur passerelle (votre Mac, 127.0.0.1:8787)  ──API signée──▶  api.kraken.com
       aucun secret                                              server/.env : clés Kraken + BRIDGE_TOKEN
```

- **Kraken Pro et Kraken classique utilisent la même API Spot REST** (`https://api.kraken.com`) et les mêmes clés API.
- Les clés Kraken restent **uniquement** dans `server/.env` sur votre Mac (ignoré par git).
- L'app ne connaît que l'**URL du serveur** et un **jeton local** (`BRIDGE_TOKEN`), qui n'est pas une clé Kraken.
- Le serveur ré-applique toutes les limites : **20 € max par ordre, 50 € max par jour, 5 ordres/jour, 15 min entre deux ordres sur un même actif**, paires **XXBTZEUR, ALGOEUR, STRKEUR, NEAREUR** uniquement (**CKB refusé**), arrêt d'urgence persistant, journal d'audit quotidien dans `server/data/state.json`.
- Par défaut tout reste **simulé** : l'app est en **Mode Simulé** et le serveur en `BRIDGE_MODE=paper`.

## 1. Créer la clé API sur Kraken Pro

1. Ouvrez https://pro.kraken.com/app/settings/api (Kraken Pro → icône profil → **Settings** → **API** → **Create API key**).
2. Nom : `PocketTrader bridge`.
3. Cochez **uniquement** :
   - **Query Funds**
   - **Query Open Orders & Trades**
   - **Query Closed Orders & Trades**
   - **Create & Modify Orders**
   - **Cancel/Close Orders**
4. Ne cochez **JAMAIS** **Withdraw Funds** (ni Deposit, ni Export/Ledger, ni Earn).
5. **IP whitelisting** : si votre IP publique est fixe, renseignez-la (https://ifconfig.me) ; sinon laissez vide mais ne partagez jamais la clé.
6. Laissez *Nonce window* à 0, pas de date d'expiration obligatoire (vous pouvez en mettre une).
7. Copiez la **clé publique (API Key)** et la **clé privée (Private Key)** : la clé privée n'est affichée qu'une fois.

## 2. Installer et lancer le serveur sur le Mac (utilisateur lyonkg)

Prérequis : Node.js 18+ (`brew install node`) et git.

```bash
# 1re fois
cd ~ && git clone https://github.com/lyonkg/pockettrader.git && cd pockettrader
# mises à jour suivantes
cd ~/pockettrader && git pull

cp server/.env.example server/.env
chmod 600 server/.env
node server/index.mjs --gen-token      # copiez le jeton affiché
open -e server/.env                    # collez BRIDGE_TOKEN, KRAKEN_API_KEY, KRAKEN_API_SECRET ; laissez BRIDGE_MODE=paper

npm run server                         # aucun npm install nécessaire (zéro dépendance)
# → [bridge] PocketTrader Kraken bridge 1.3.0 sur http://127.0.0.1:8787
curl http://127.0.0.1:8787/health
```

### Garder le serveur actif automatiquement (LaunchAgent macOS)

```bash
cd ~/pockettrader
./server/install-mac-service.sh            # installe + démarre (au login, redémarrage auto)
./server/install-mac-service.sh status     # état + /health
./server/install-mac-service.sh uninstall  # arrêter et retirer
tail -f server/data/bridge.log             # journal
```

Le modèle est `server/launchd/com.lyonkg.pockettrader-bridge.plist` (installé dans `~/Library/LaunchAgents/`). Après une modification de `server/.env`, relancez `./server/install-mac-service.sh` (ou `launchctl kickstart -k gui/$(id -u)/com.lyonkg.pockettrader-bridge`).

## 3. Connecter PocketTrader

### Sur le Mac
1. Ouvrez https://lyonkg.github.io/pockettrader/ dans **Chrome**. Au premier test, Chrome affiche « lyonkg.github.io souhaite accéder aux appareils de votre réseau local » : cliquez **Autoriser** (sinon la connexion apparaît **HORS LIGNE**). Safari sur Mac bloque l'appel d'une page https vers `http://127.0.0.1` : avec Safari, ou si vous avez refusé l'autorisation dans Chrome, utilisez l'URL **https** du tunnel ci-dessous (elle marche partout, Mac comme iPhone).
2. Onglet **Ordres réels** → carte **Serveur Kraken local** : adresse `http://127.0.0.1:8787`, collez le **Jeton du serveur local**, **Enregistrer**, puis **Tester la connexion**.
3. Vous voyez : **CONNECTÉ**, mode du serveur (`paper`/`live`), clés Kraken configurées ou non, solde EUR Kraken.

### Sur l'iPhone (PWA)
L'iPhone ne peut pas joindre `127.0.0.1` du Mac : ouvrez un tunnel HTTPS sur le Mac, en une commande :

```bash
brew install cloudflared
cloudflared tunnel --url http://127.0.0.1:8787
# → https://xxxx-xxxx.trycloudflare.com
```

Dans PocketTrader sur l'iPhone : **Ordres réels** → adresse = l'URL `https://…trycloudflare.com` affichée, même jeton, **Enregistrer**, **Tester la connexion**. L'URL change à chaque lancement du tunnel (gardez le terminal ouvert). Le jeton protège le serveur : ne le partagez pas.

## 4. Passer du Mode Simulé au Mode Réel

1. **Ordres réels** → touchez **Mode Réel (Serveur Kraken)** et confirmez. Le badge passe de **SIMULÉ** à **RÉEL (SERVEUR KRAKEN)**.
2. **Étape test (recommandée)** : laissez `BRIDGE_MODE=paper`. Les ordres acceptés sont simulés par le serveur ; si les clés sont présentes, le solde Kraken réel est lu et chaque ordre est d'abord vérifié par Kraken avec `validate=true` (rien n'est passé). Test manuel :
   ```bash
   curl -s -X POST http://127.0.0.1:8787/order -H "Authorization: Bearer VOTRE_JETON" -H "Content-Type: application/json" \
     -d '{"asset":"BTC","side":"buy","amountEur":10,"validateOnly":true}'
   ```
3. **Réel** : dans `server/.env`, mettez `BRIDGE_MODE=live`, puis relancez le serveur. Chaque signal accepté (confirmation manuelle obligatoire, mode automatique verrouillé) devient un ordre au marché sur Kraken, après validation `validate=true`.
4. **Arrêt d'urgence** : le bouton ⛔ de l'app stoppe aussi le serveur (`POST /kill-switch`) et, en mode live, annule tous vos ordres Kraken ouverts (`CancelAll`). Il reste actif jusqu'au réarmement.
5. Revenir au simulé : touchez **Mode Simulé** (aucun ordre ne quitte l'appareil), et/ou remettez `BRIDGE_MODE=paper`.

## API du serveur

| Route | Auth | Rôle |
|---|---|---|
| `GET /health` | non (CORS) | `{ ok, version, mode, krakenConfigured, killSwitch, limits, dailySpentEur, dailyOrdersCount, serverTime }` — aucun secret |
| `GET /balance` | Bearer | live : `/0/private/Balance` ; paper : solde simulé (+ solde Kraken réel en lecture si clés) |
| `GET /orders` | Bearer | ordres du serveur + ordres ouverts Kraken (live) |
| `POST /order` | Bearer | `{ asset: "BTC"|"ALGO"|"STRK"|"NEAR", side: "buy"|"sell", amountEur, ordertype?: "market"|"limit", limitPrice?, validateOnly?, signalId? }` |
| `POST /kill-switch` | Bearer | `{ active: true|false }` ; live + clés : `CancelAll` |
| `GET /prices` | Bearer | prix EUR : BTC, ALGO, STRK, NEAR via Kraken `/0/public/Ticker` ; CKB via CoinGecko, marqué `source: "coingecko"`, `krakenListed: false`, `tradable: false` |
| `GET /stocks` | Bearer | cotations d’actions US et Europe en lecture seule (`?symbols=AAPL,MC.PA` facultatif), `tradable: false`. `STOCKS_PROVIDER` = `yahoo` (défaut, sans clé), `mock`, `alphavantage` ou `finnhub` (`STOCKS_API_KEY` dans `server/.env`). Repli sur la dernière valeur ou sur `mock` en cas d’erreur. `POST /order` refuse les symboles d’actions (`stock_not_tradable`). Voir le README. |

Signature Kraken : `API-Sign = base64(HMAC-SHA512(uriPath + SHA256(nonce + postData), base64Decode(secret)))`, nonce en millisecondes strictement croissant (testé contre l'exemple officiel Kraken).

Variables (`server/.env`) : `BRIDGE_MODE` (paper|live, défaut paper), `BRIDGE_TOKEN`, `KRAKEN_API_KEY`, `KRAKEN_API_SECRET`, `HOST` (127.0.0.1), `PORT` (8787), `MAX_ORDER_EUR` (20, plafonné), `MAX_DAILY_EUR` (50, plafonné), `ALLOWED_ORIGINS`.

Le serveur refuse de démarrer en `live` sans clés ni jeton. Tests : `npm run test:server`.

## Dépannage

- **HORS LIGNE** : le serveur tourne-t-il ? `curl http://127.0.0.1:8787/health` ; sur iPhone, utilisez l'URL **https** du tunnel.
- **Jeton refusé** : recollez `BRIDGE_TOKEN` exactement (sans espace).
- **EAPI:Invalid key / Invalid signature** : clé ou clé privée mal copiée. **EGeneral:Permission denied** : permission manquante sur Kraken. **EAPI:Invalid nonce** : une autre application utilise la même clé ; créez une clé dédiée.
- **Volume < minimum Kraken** : STRK demande ~200 STRK et ALGO ~41 ALGO minimum (NEAR : 1 NEAR minimum) ; un ordre de quelques euros peut être trop petit.

## Erreurs Kraken

Le serveur traduit les erreurs Kraken en codes stables et messages français (sans jamais renvoyer les clés) : `kraken_invalid_key` et `kraken_invalid_signature` → HTTP 401, `kraken_permission_denied` → 403, `kraken_invalid_nonce` → 409, `kraken_rate_limited` (`EAPI:Rate limit exceeded`, `EOrder:Rate limit exceeded`, HTTP 429) → 429, `kraken_insufficient_funds` → 422, `kraken_unavailable` → 503. Voir le tableau du [README](../README.md#4-erreurs-kraken--codes-renvoyés-par-le-serveur).
