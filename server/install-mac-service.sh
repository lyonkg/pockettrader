#!/usr/bin/env bash
# Installe / désinstalle le LaunchAgent macOS qui garde le serveur Kraken de PocketTrader actif.
#   ./server/install-mac-service.sh            # installer (ou réinstaller) et démarrer
#   ./server/install-mac-service.sh uninstall  # arrêter et retirer
#   ./server/install-mac-service.sh status     # état + /health
set -euo pipefail
LABEL="com.lyonkg.pockettrader-bridge"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATE="$REPO/server/launchd/$LABEL.plist"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

if [[ "$(uname)" != "Darwin" ]]; then echo "Ce script est prévu pour macOS." >&2; exit 1; fi

case "${1:-install}" in
  uninstall|unload)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$DEST"
    echo "Service $LABEL arrêté et retiré."
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|pid|last exit" || echo "Service non chargé."
    curl -fsS http://127.0.0.1:8787/health && echo || echo "Serveur injoignable sur 127.0.0.1:8787"
    ;;
  install|load)
    NODE="$(command -v node || true)"
    if [[ -z "$NODE" ]]; then echo "Node.js introuvable (brew install node)." >&2; exit 1; fi
    if [[ ! -f "$REPO/server/.env" ]]; then
      echo "server/.env manquant : cp server/.env.example server/.env puis remplissez-le." >&2; exit 1
    fi
    chmod 600 "$REPO/server/.env"
    mkdir -p "$REPO/server/data" "$HOME/Library/LaunchAgents"
    sed -e "s#__NODE__#$NODE#g" -e "s#__REPO__#$REPO#g" "$TEMPLATE" > "$DEST"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$DEST"
    launchctl enable "$DOMAIN/$LABEL" || true
    sleep 2
    echo "Service $LABEL installé (démarre à l'ouverture de session, redémarre s'il s'arrête)."
    echo "Journal : $REPO/server/data/bridge.log"
    curl -fsS http://127.0.0.1:8787/health && echo || echo "Pas encore de réponse : consultez le journal."
    ;;
  *) echo "Usage : $0 [install|uninstall|status]" >&2; exit 2 ;;
esac
