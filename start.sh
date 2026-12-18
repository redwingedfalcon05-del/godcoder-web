#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "Missing .env. Copy .env.example to .env, set SESSION_SECRET (min 32 chars), and run: chmod 600 .env" >&2
  exit 1
fi

mkdir -p data/logs data/backups
chmod 700 data data/backups 2>/dev/null || true

PIDFILE="$PWD/data/godcoder-web.pid"
if [ -f "$PIDFILE" ]; then
  PID="$(cat "$PIDFILE" 2>/dev/null || true)"
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    echo "godcoder Web is already running (PID $PID)."
    exit 0
  fi
  rm -f "$PIDFILE"
fi

APP_PORT_VALUE="$(grep -E '^APP_PORT=' .env | tail -n 1 | cut -d= -f2- | tr -d ' "'"'"'' || true)"
APP_PORT_VALUE="${APP_PORT_VALUE:-8444}"
TAILSCALE_FQDN_VALUE="$(grep -E '^TAILSCALE_FQDN=' .env | tail -n 1 | cut -d= -f2- | tr -d ' "'"'"'' || true)"
SERVE_PORT_VALUE="$(grep -E '^TAILSCALE_SERVE_PORT=' .env | tail -n 1 | cut -d= -f2- | tr -d ' "'"'"'' || true)"
SERVE_PORT_VALUE="${SERVE_PORT_VALUE:-8443}"

nohup node server.js >> data/logs/app.log 2>&1 &
PID=$!
echo "$PID" > "$PIDFILE"

for _ in $(seq 1 60); do
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "godcoder Web failed to start. Recent log output:" >&2
    tail -n 25 data/logs/app.log >&2 || true
    rm -f "$PIDFILE"
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:${APP_PORT_VALUE}/healthz" >/dev/null 2>&1; then
    echo "godcoder Web started (PID $PID) on 127.0.0.1:${APP_PORT_VALUE}."
    echo "Local health check: http://127.0.0.1:${APP_PORT_VALUE}/healthz"
    if [ -n "${TAILSCALE_FQDN_VALUE:-}" ]; then
      echo "Tailscale URL: https://${TAILSCALE_FQDN_VALUE}:${SERVE_PORT_VALUE}"
    fi
    echo "Logs: $PWD/data/logs/app.log"
    exit 0
  fi
  sleep 0.2
done

echo "godcoder Web did not become healthy in time. Check data/logs/app.log." >&2
exit 1
