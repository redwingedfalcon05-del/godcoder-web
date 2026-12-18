#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"

if [ "${1:-}" = "" ] || [ "${1:-}" = "all" ]; then
  # Ollama is intentionally not auto-started. Start it manually only when needed.
  ./start.sh

  TAILSCALE_FQDN_VALUE="$(grep -E '^TAILSCALE_FQDN=' .env | tail -n 1 | cut -d= -f2- | tr -d ' '"'"'' || true)"
  tailscale serve reset >/dev/null 2>&1 || true
  tailscale serve --bg --https=8443 http://127.0.0.1:8444 >/dev/null 2>&1 || true

  echo "godcoder Web started."
  echo "Local app: http://127.0.0.1:8444"
  echo "Local admin: http://127.0.0.1:8442"
  if [ -n "${TAILSCALE_FQDN_VALUE:-}" ]; then
    echo "Tailnet app: https://${TAILSCALE_FQDN_VALUE}:8443"
  fi
  echo "Ollama: stopped by default; run 'ollama serve' when you want the AI available."
  exit 0
fi

echo "Usage: ./start-all.sh" >&2
exit 2
