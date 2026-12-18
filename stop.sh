#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PIDFILE="$PWD/data/godcoder-web.pid"
if [ ! -f "$PIDFILE" ]; then
  echo "godcoder Web is not running (no PID file)."
  exit 0
fi

PID="$(cat "$PIDFILE" 2>/dev/null || true)"
if [ -z "${PID:-}" ] || ! kill -0 "$PID" 2>/dev/null; then
  echo "godcoder Web is not running (stale PID file removed)."
  rm -f "$PIDFILE"
  exit 0
fi

kill -TERM "$PID" 2>/dev/null || true
for _ in $(seq 1 60); do
  if ! kill -0 "$PID" 2>/dev/null; then
    rm -f "$PIDFILE"
    echo "godcoder Web stopped (PID $PID)."
    exit 0
  fi
  sleep 0.2
done

kill -KILL "$PID" 2>/dev/null || true
rm -f "$PIDFILE"
echo "godcoder Web was stopped forcefully (PID $PID)."
