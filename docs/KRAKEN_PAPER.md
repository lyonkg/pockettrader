# Kraken — mode simulé (paper trading) · PocketTrader 1.2.0

> **SIMULÉ uniquement.** Aucun ordre réel, aucun compte Kraken, aucune clé API. Les prix viennent de l'API publique Kraken ;
> l'exécution est simulée dans l'appli (frais 0,26 % comme `kraken paper`).

Décisions validées par l'utilisateur : exchange **Kraken** · paires **STRK/EUR, ALGO/EUR, XBT(BTC)/EUR, NEAR/EUR** (CKB abandonné : non coté sur Kraken) ·
**20 € max par ordre** · **50 € max par jour** · **confirmation manuelle** de chaque ordre.

## Architecture

```
Crypto Quantum Watch ──(node scripts/push-signal.mjs, gh authentifié)──▶ branche `signals` / signals.json (GitHub, public, sans secret)
                                                                              │  raw.githubusercontent.com (CORS *, cache ≤ 5 min)
                                                                              ▼
PocketTrader (PWA / iPhone / Mac) ── lit le flux toutes les 60 s ──▶ validation + dédoublonnage (src/kraken/signals.ts)
      │                                                                 │
      │  prix EUR : api.kraken.com/0/public/Ticker (CORS OK)            ▼
      │           → repli CoinGecko EUR → repli « simulé »      ordre « en attente » (mode manuel)
      ▼                                                                 │ Accepter / Refuser
 Onglet « Ordres réels » ◀── module de risque pur (src/kraken/risk.ts) ◀┘  → exécuté (simulé) / bloqué (motif) / refusé
      │
      └─ Arrêt d'urgence : stoppe tout, annule les ordres en attente, bloque les nouveaux signaux, persistant jusqu'au réarmement
```

| Fichier | Rôle |
|---|---|
| `src/kraken/types.ts` | Types, paires Kraken (minimums de volume issus de `kraken pairs`) |
| `src/kraken/risk.ts` | Contrôles pré-trade purs : arrêt d'urgence, max/ordre, plafond/jour, ordres/jour, délai par actif, écart de prix, minimum Kraken |
| `src/kraken/signals.ts` | Validation stricte des signaux (actifs STRK/ALGO/BTC/NEAR, CKB et inconnus ignorés, horodatage ≤ 24 h, texte nettoyé) |
| `src/kraken/paper.ts` | Moteur papier pur : signaux → ordres en attente, acceptation, refus, arrêt d'urgence, valorisation |
| `src/kraken/persist.ts` | Chargement strict et tolérant aux migrations (clé `pockettrader:kraken-paper:v1`) ; arrêt d'urgence « fail-safe » |
| `src/kraken/prices.ts` | Prix EUR Kraken → CoinGecko → statique ; lecture du flux |
| `src/kraken/KrakenPaperContext.tsx` | État React, polling (prix 30 s, signaux 60 s), persistance |
| `src/screens/RealOrdersScreen.tsx` | Onglet « Ordres réels » (badge SIMULÉ, solde, limites, arrêt d'urgence, listes) |
| `scripts/push-signal.mjs` | Publication d'un signal dans le flux |

### Limites par défaut (modifiables dans l'onglet)

| Limite | Défaut |
|---|---|
| Maximum par ordre | 20 € |
| Plafond par jour (achats + ventes exécutés, jour calendaire local) | 50 € |
| Ordres max par jour | 5 |
| Délai entre deux ordres sur le même actif | 15 min |
| Écart max prix du signal / prix Kraken | 2 % |

Baisser est libre ; relever au-dessus de 20 €/ordre ou 50 €/jour demande une confirmation explicite. Bornes absolues : 500 €/ordre, 2 000 €/jour.
Le montant d'un ordre = `amountEur` du signal s'il est fourni, sinon le maximum par ordre, toujours plafonné. Une vente est limitée à la position détenue.
Un ordre n'est jamais exécuté à un prix « simulé » (si Kraken et CoinGecko sont injoignables, il reste en attente).

## Format d'un signal

```json
{
  "id": "cqw-20261209120000-BTC",
  "ts": "2026-12-09T11:00:00Z",
  "asset": "BTC",
  "side": "buy",
  "price": 44800,
  "reason": "Seuil d'entrée BTC franchi",
  "amountEur": 20,
  "test": false
}
```

- `id` : `[A-Za-z0-9._:-]{1,64}`, unique (sert au dédoublonnage) · `ts` : ISO 8601 ou epoch (s ou ms), ≤ 24 h, pas dans le futur (> 10 min)
- `asset` : `STRK` | `ALGO` | `BTC` | `NEAR` (`XBT`, `BTC/EUR`, `NEAR/EUR`… acceptés). **CKB et tout autre actif sont ignorés.**
- `side` : `buy` | `sell` · `price` : prix de référence en EUR · `reason` : texte (≤ 200 caractères)
- `amountEur` (optionnel, plafonné) · `test` (optionnel, affiche un badge TEST)

Le fichier `signals.json` : `{ "version": 1, "updatedAt": "...", "signals": [ ... ] }` (un simple tableau est aussi accepté).
Le script garde les 100 derniers signaux de moins de 7 jours.

**URL du flux :** https://raw.githubusercontent.com/lyonkg/pockettrader/signals/signals.json

## Envoyer un signal (depuis cette machine)

```bash
cd /workspace/trading-app
node scripts/push-signal.mjs --asset BTC --side buy --price 44800 --reason "Seuil d'entrée BTC franchi"
node scripts/push-signal.mjs --asset ALGO --side sell --price 0.095 --reason "Seuil de sortie ALGO" --amount 15
node scripts/push-signal.mjs --json '{"asset":"STRK","side":"buy","price":0.039,"reason":"Entrée STRK"}'
node scripts/push-signal.mjs --asset BTC --side buy --price 44800 --reason "essai" --test     # signal de test
node scripts/push-signal.mjs --list            # voir le flux
node scripts/push-signal.mjs --clear-tests     # retirer les signaux de test
node scripts/push-signal.mjs ... --dry-run     # valider sans publier
```

Le script utilise `gh` (déjà authentifié) et l'API GitHub Contents ; il valide le signal (CKB refusé) avant d'écrire.
L'appli voit le signal en ≤ 5–6 min (cache raw.githubusercontent ≈ 5 min + polling 60 s ; bouton « Actualiser »).

## kraken-cli sur la machine

`kraken` 0.5.1 est installé dans `/home/box/bin` (binaire officiel vérifié par SHA-256). Un espace papier `pockettrader`
(1 000 € EUR, mode paper) existe pour répéter des scénarios côté serveur :

```bash
export KRAKEN_WORKSPACE=pockettrader
kraken ticker STRKEUR ALGOEUR XBTEUR -o json
kraken paper buy XBTEUR 0.0003 -o json      # ≈ 13,45 € — dans les limites
kraken workspace balance -o json
```

Cet espace est indépendant du solde affiché dans l'appli (qui est local à chaque appareil).

## Chemin vers le réel (NON implémenté)

1. Plusieurs semaines de mode simulé stables, puis validation explicite de l'utilisateur.
2. Un petit serveur (jamais l'appli) détient une clé Kraken **trade-only** : sans retrait, sans transfert, avec **liste blanche d'IP**, nonce window, et idéalement un sous-compte dédié avec peu de fonds.
3. Le serveur reçoit les ordres **confirmés** par l'appli (authentification forte), ré-applique le même module de risque côté serveur, utilise `kraken order ... --validate` avant tout envoi, et journalise tout.
4. Arrêt d'urgence côté serveur (`kraken order cancel-all`) + dead man's switch.
5. Le mode automatique ne sera envisagé qu'après cette étape.

Aucune clé ne doit jamais être mise dans l'appli, le dépôt, ou une variable `EXPO_PUBLIC_*` (l'export web le refuse).

## NEAR (ajouté le 18/12/2026)

NEAR est pris en charge comme STRK et ALGO, en **mode simulé** : signaux NEAR du flux, ordres en attente dans l'onglet Ordres réels, paire Kraken `NEAREUR` (minimum 1 NEAR, 8 décimales). Crypto Quantum Watch prévoit des ventes simulées aux seuils de sortie 2,36 / 2,40 / 2,64 USD et une règle « tout sortir » si la protection post-quantique de NEAR n'est pas active au 31/03/2027. Ces règles sont appliquées par Crypto Quantum Watch, pas par PocketTrader. Le prix du signal est en EUR. CKB reste refusé. Les états enregistrés avant NEAR se chargent toujours (position NEAR à 0).

Test sans publication : `node scripts/push-signal.mjs --asset NEAR --side sell --price 2.20 --reason "Test" --test --dry-run`
