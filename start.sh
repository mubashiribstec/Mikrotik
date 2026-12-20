#!/usr/bin/env bash
# Start XploBox in the background (or in this window with --foreground).
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
PID_FILE="$CONFIG_DIR/xplobox.pid"
LOG_FILE="$CONFIG_DIR/xplobox.log"
mkdir -p "$CONFIG_DIR"

set -a; [ -f "$CONFIG_DIR/xplobox.env" ] && . "$CONFIG_DIR/xplobox.env"; set +a
PORT="${PORT:-4444}"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "XploBox is already running (pid $(cat "$PID_FILE")): http://localhost:$PORT"; exit 0
fi
command -v node >/dev/null || { echo "Node.js is missing. Run ./install.sh first."; exit 1; }
[ -d "$APP_DIR/node_modules" ] || { echo "XploBox isn't installed yet. Run ./install.sh first."; exit 1; }

cd "$APP_DIR"
if [ "${1:-}" = "--foreground" ]; then exec node server-enhanced.js; fi

nohup node server-enhanced.js >>"$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"
for _ in $(seq 1 30); do
  if node -e "require('http').get('http://127.0.0.1:$PORT/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))" 2>/dev/null; then
    echo "XploBox is running: http://localhost:$PORT  (log: $LOG_FILE)"; exit 0
  fi
  kill -0 "$(cat "$PID_FILE")" 2>/dev/null || break
  sleep 0.5
done
echo "XploBox didn't start. Last lines of $LOG_FILE:"; tail -n 20 "$LOG_FILE"; rm -f "$PID_FILE"; exit 1
