#!/usr/bin/env bash
# Start XploBox in the background (--open: and show it in the browser; --foreground: in this window).
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
PID_FILE="$CONFIG_DIR/xplobox.pid"
LOG_FILE="$CONFIG_DIR/xplobox.log"
mkdir -p "$CONFIG_DIR"

set -a
# shellcheck disable=SC1091
if [ -f "$CONFIG_DIR/xplobox.env" ]; then . "$CONFIG_DIR/xplobox.env"; fi
set +a
PORT="${PORT:-4444}"
URL="http://localhost:$PORT"; if [ -n "${XPLOBOX_TLS_CERT:-}" ]; then URL="https://localhost:$PORT"; fi

# Does XploBox answer on its port? (Not just any web server.)
answers() { node "$APP_DIR/scripts/answers.js" "$PORT" 2>/dev/null; }
show() {
  if [ "${OPEN:-0}" -ne 1 ]; then return 0; fi
  if command -v xdg-open >/dev/null; then xdg-open "$URL" >/dev/null 2>&1 || true
  elif command -v open >/dev/null; then open "$URL" || true; fi
}
OPEN=0; if [ "${1:-}" = "--open" ]; then OPEN=1; fi

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null && ps -p "$(cat "$PID_FILE")" -o args= 2>/dev/null | grep -q server-enhanced.js; then
  echo "XploBox is already running (pid $(cat "$PID_FILE")): $URL"; show; exit 0
fi
command -v node >/dev/null || { echo "Node.js is missing. Run ./install.sh first."; exit 1; }
if answers; then echo "XploBox is already running: $URL"; show; exit 0; fi # as a service, for example
[ -d "$APP_DIR/node_modules" ] || { echo "XploBox isn't installed yet. Run ./install.sh first."; exit 1; }

cd "$APP_DIR"
if [ "${1:-}" = "--foreground" ]; then exec node server-enhanced.js; fi

nohup node server-enhanced.js >>"$LOG_FILE" 2>&1 &
echo $! > "$PID_FILE"
for _ in $(seq 1 40); do
  if answers; then echo "XploBox is running: $URL  (log: $LOG_FILE)"; show; exit 0; fi
  kill -0 "$(cat "$PID_FILE")" 2>/dev/null || break
  sleep 0.4
done
echo "XploBox didn't start. Last lines of $LOG_FILE:"; tail -n 20 "$LOG_FILE"
kill "$(cat "$PID_FILE")" 2>/dev/null || true
rm -f "$PID_FILE"; exit 1
