#!/usr/bin/env bash
# Stop XploBox started with ./start.sh. Only stops that one process.
set -euo pipefail
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
PID_FILE="$CONFIG_DIR/xplobox.pid"
if [ ! -f "$PID_FILE" ]; then
  if command -v systemctl >/dev/null && systemctl is-active --quiet xplobox.service 2>/dev/null; then echo "XploBox runs as a service. Stop it with: sudo systemctl stop xplobox"; exit 1; fi
  echo "XploBox isn't running (no $PID_FILE)."; exit 0
fi
PID="$(cat "$PID_FILE")"
if kill -0 "$PID" 2>/dev/null && ps -p "$PID" -o args= 2>/dev/null | grep -q "server-enhanced.js"; then
  kill "$PID" # it finishes a change it is making on the router and saves its files
  for _ in $(seq 1 48); do kill -0 "$PID" 2>/dev/null || break; sleep 0.25; done
  kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null || true
  echo "XploBox stopped."
else
  echo "XploBox wasn't running."
fi
rm -f "$PID_FILE"
