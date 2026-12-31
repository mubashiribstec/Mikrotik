#!/usr/bin/env bash
# XploBox — Easy MikroTik Manager: installer for Linux and macOS.
#
#   ./install.sh                 install and start XploBox in the background
#   ./install.sh --service       also start it automatically at boot (systemd, Linux)
#   ./install.sh --local-only    only this computer can open it (default)
#   ./install.sh --lan           phones/tablets on your network can open it too. WARNING: anyone on
#                                this network can see the router password while you log in over HTTP.
#   ./install.sh --port 8080     use another port (default 4444)
#   ./install.sh --no-start      install only
#
# XploBox never asks for or stores your router password: you log in on the web page.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
ENV_FILE="$CONFIG_DIR/xplobox.env"
NODE_MIN=22.18
NODE_WANT=24

PORT=4444; HOST=127.0.0.1; SERVICE=0; START=1; YES=0
# Re-running keeps the port you chose last time. LAN access is kept only if it was chosen
# explicitly with --lan (LAN_OPT_IN=yes); older installs that were on LAN by default go local.
if [ -f "$ENV_FILE" ]; then
  OLD_PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE")"; PORT="${OLD_PORT:-$PORT}"
  if grep -q '^LAN_OPT_IN=yes' "$ENV_FILE"; then HOST="$(sed -n 's/^HOST=//p' "$ENV_FILE")"; HOST="${HOST:-127.0.0.1}"; fi
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --service)    SERVICE=1 ;;
    --local-only) HOST=127.0.0.1 ;;
    --lan)        HOST=0.0.0.0 ;;
    --port)       PORT="${2:?--port needs a number}"; shift ;;
    --no-start)   START=0 ;;
    -y|--yes)     YES=1 ;;
    -h|--help)    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)"; exit 2 ;;
  esac
  shift
done
case "$PORT" in ''|*[!0-9]*) echo "Port must be a number"; exit 2 ;; esac

if [ -t 1 ]; then G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; B=$'\033[1m'; N=$'\033[0m'; else G= Y= R= B= N=; fi
step() { echo; echo "${B}==> $*${N}"; }
ok()   { echo "${G}✓${N} $*"; }
warn() { echo "${Y}!${N} $*"; }
die()  { echo "${R}✗ $*${N}" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then command -v sudo >/dev/null 2>&1 && SUDO="sudo"; fi

node_ok() { command -v node >/dev/null && node -e 'const [a, b] = process.versions.node.split(".").map(Number), [x, y] = process.argv[1].split(".").map(Number); process.exit(a > x || (a === x && b >= y) ? 0 : 1)' "$NODE_MIN" 2>/dev/null; }

install_node() {
  local os; os="$(uname -s)"
  if [ "$os" = "Darwin" ]; then
    command -v brew >/dev/null || die "Install Homebrew (https://brew.sh) or Node.js $NODE_WANT from https://nodejs.org, then run this again."
    brew install node
  elif command -v apt-get >/dev/null; then
    $SUDO apt-get update -y && $SUDO apt-get install -y ca-certificates curl
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_WANT}.x" | $SUDO bash -
    $SUDO apt-get install -y nodejs
  elif command -v dnf >/dev/null || command -v yum >/dev/null; then
    curl -fsSL "https://rpm.nodesource.com/setup_${NODE_WANT}.x" | $SUDO bash -
    if command -v dnf >/dev/null; then $SUDO dnf install -y nodejs; else $SUDO yum install -y nodejs; fi
  elif command -v apk >/dev/null; then
    $SUDO apk add --no-cache nodejs npm
  elif command -v pacman >/dev/null; then
    $SUDO pacman -Sy --noconfirm nodejs npm
  elif command -v zypper >/dev/null; then
    $SUDO zypper --non-interactive install nodejs npm
  else
    die "Couldn't install Node.js automatically. Install Node.js $NODE_WANT LTS from https://nodejs.org and run this again."
  fi
}

echo "${B}XploBox — Easy MikroTik Manager${N}"
echo "Installing in $APP_DIR"

# ---------------------------------------------------------------- Node.js
step "Checking Node.js"
if node_ok; then
  ok "Node.js $(node -v)"
else
  if command -v node >/dev/null; then warn "Node.js $(node -v) is too old (need $NODE_MIN or newer)."; else warn "Node.js is not installed."; fi
  if [ "$YES" -ne 1 ] && [ -t 0 ]; then
    read -r -p "Install Node.js $NODE_WANT LTS now? [Y/n] " a
    case "$a" in [nN]*) die "XploBox needs Node.js $NODE_MIN or newer." ;; esac
  fi
  install_node
  hash -r
  node_ok || die "Node.js is still older than $NODE_MIN. Install it from https://nodejs.org."
  ok "Node.js $(node -v)"
fi

# ---------------------------------------------------------------- app
step "Installing XploBox"
cd "$APP_DIR"
if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; else npm install --omit=dev --no-audit --no-fund; fi
npm run build --silent
ok "Installed"

# ---------------------------------------------------------------- settings
mkdir -p "$CONFIG_DIR"; chmod 700 "$CONFIG_DIR"
# Renamed from NetForge: carry ~/.netforge over
if [ -d "$HOME/.netforge" ]; then cp -rn "$HOME/.netforge/." "$CONFIG_DIR/" 2>/dev/null || true; fi
# Older installers saved the router password in plain text here. XploBox never used it: remove it.
for f in "$CONFIG_DIR/config" "$HOME/.netforge/config"; do
  if [ -f "$f" ] && grep -q "ROUTER_PASS" "$f" 2>/dev/null; then rm -f "$f"; warn "Removed $f (an old installer stored your router password there)."; fi
done
cat > "$ENV_FILE" <<EOF
# XploBox settings. Change and run ./stop.sh && ./start.sh (or restart the service).
PORT=$PORT
HOST=$HOST
LAN_OPT_IN=$([ "$HOST" = "127.0.0.1" ] && echo no || echo yes)
XPLOBOX_DATA_DIR=$CONFIG_DIR
EOF
# keep notification settings from an older install
[ -f "$APP_DIR/notif-config.json" ] && [ ! -f "$CONFIG_DIR/notif-config.json" ] && cp "$APP_DIR/notif-config.json" "$CONFIG_DIR/" && chmod 600 "$CONFIG_DIR/notif-config.json"
chmod +x "$APP_DIR"/start.sh "$APP_DIR"/stop.sh "$APP_DIR"/uninstall.sh 2>/dev/null || true
ok "Settings in $ENV_FILE"

# ---------------------------------------------------------------- service / start
if [ "$SERVICE" -eq 1 ]; then
  step "Setting up automatic start"
  command -v systemctl >/dev/null || die "--service needs systemd. Use ./start.sh instead."
  "$APP_DIR/stop.sh" >/dev/null 2>&1 || true
  $SUDO tee /etc/systemd/system/xplobox.service >/dev/null <<EOF
[Unit]
Description=XploBox — Easy MikroTik Manager
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production
ExecStart=$(command -v node) $APP_DIR/server-enhanced.js
Restart=on-failure
RestartSec=5
# A change that is being made on a router is finished before XploBox stops.
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
EOF
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable --now xplobox.service
  sleep 2
  systemctl is-active --quiet xplobox.service && ok "Running as a service (starts at boot)" || die "The service didn't start. See: journalctl -u xplobox -n 50"
elif [ "$START" -eq 1 ]; then
  step "Starting XploBox"
  "$APP_DIR/stop.sh" >/dev/null 2>&1 || true
  "$APP_DIR/start.sh"
fi

# ---------------------------------------------------------------- done
echo
echo "${G}${B}XploBox is ready.${N}"
echo "  On this computer:   http://localhost:$PORT"
if [ "$HOST" != "127.0.0.1" ]; then
  for ip in $( (hostname -I 2>/dev/null || ipconfig getifaddr en0 2>/dev/null || true) | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -v '^127\.' | head -3); do
    echo "  On your network:    http://$ip:$PORT   (phones, tablets)"
  done
  echo "${Y}  WARNING: Anyone on this network can see the router password while you log in over HTTP.${N}"
else
  echo "  Only this computer can open it. For phones/tablets: ./install.sh --lan"
fi
echo
echo "Log in with your MikroTik's address (usually 192.168.88.1), username and password."
if [ "$SERVICE" -eq 1 ]; then
  echo "Stop: sudo systemctl stop xplobox   Logs: journalctl -u xplobox -f"
else
  echo "Stop: ./stop.sh   Start again: ./start.sh   Logs: $CONFIG_DIR/xplobox.log"
fi
