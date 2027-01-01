#!/usr/bin/env bash
# XploBox — Easy MikroTik Manager: install or update on Linux and macOS.
#
#   One line:   curl -fsSL https://raw.githubusercontent.com/mubashiribstec/Mikrotik/main/install.sh | bash
#   In a downloaded folder:   ./install.sh
#
# It looks for an earlier XploBox first. If there is one, it is updated: settings, port and
# automatic start are kept, and if the new version does not start, the old one comes back.
#
#   --service       start automatically at boot (systemd, Linux)
#   --local-only    only this computer can open it (default)
#   --lan           phones and other computers on your network can open it too, encrypted
#   --port 8080     use another port (default 4444)
#   --no-start      install only
#   --yes           do not ask anything
#
# With the one line, options go after "bash -s --":   … | bash -s -- --service
# XploBox never asks for or stores your router password: you log in on the web page.
set -euo pipefail

SELF="${BASH_SOURCE[0]:-}"
SOURCE_URL="${XPLOBOX_FROM:-https://codeload.github.com/mubashiribstec/Mikrotik/tar.gz/refs/heads/main}"
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
ENV_FILE="$CONFIG_DIR/xplobox.env"
RECORD="$CONFIG_DIR/installed"          # which version is installed, and where
UNIT=/etc/systemd/system/xplobox.service
MARK=.xplobox-installed                 # in a folder that this script made and may replace
NODE_MIN=22.18
NODE_WANT=24

if [ -t 1 ]; then G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; B=$'\033[1m'; N=$'\033[0m'; else G=''; Y=''; R=''; B=''; N=''; fi
step() { echo; echo "${B}==> $*${N}"; }
ok()   { echo "${G}✓${N} $*"; }
warn() { echo "${Y}!${N} $*"; }
die()  { echo "${R}✗ $*${N}" >&2; exit 1; }

# A question works too when this script comes through a pipe. $2: the answer without a keyboard.
ask() {
  local a=''
  if [ "$YES" -eq 1 ]; then return 0; fi
  if ! { : </dev/tty; } 2>/dev/null; then [ "$2" = yes ]; return; fi
  read -r -p "$1 " a </dev/tty || true
  case "$a" in [yY]*) return 0 ;; [nN]*) return 1 ;; *) [ "$2" = yes ] ;; esac
}

version_of() { sed -n 's/^  "version": "\([0-9][0-9.]*\)".*/\1/p' "$1/package.json" 2>/dev/null | head -n 1 || true; }
recorded()   { sed -n "s/^$1=//p" "$RECORD" 2>/dev/null | head -n 1 || true; }
# Is version $1 older than $2?
older() {
  local IFS=. a b i
  # shellcheck disable=SC2206
  a=($1) b=($2)
  for i in 0 1 2; do
    if [ "${a[i]:-0}" -lt "${b[i]:-0}" ]; then return 0; fi
    if [ "${a[i]:-0}" -gt "${b[i]:-0}" ]; then return 1; fi
  done
  return 1
}

node_ok() { command -v node >/dev/null && node -e 'const [a, b] = process.versions.node.split(".").map(Number), [x, y] = process.argv[1].split(".").map(Number); process.exit(a > x || (a === x && b >= y) ? 0 : 1)' "$NODE_MIN" 2>/dev/null; }

install_node() {
  if [ "$(uname -s)" = "Darwin" ]; then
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

# ---------------------------------------------------------------- an earlier installation
OLD_DIR=''; OLD_VERSION=''; OLD_SERVICE=0
find_earlier() {
  local pid=''
  if [ -f "$UNIT" ]; then
    local theirs; theirs="$(sed -n 's/^EnvironmentFile=//p' "$UNIT" | head -n 1)"
    if [ "$theirs" = "$ENV_FILE" ]; then
      OLD_SERVICE=1; OLD_DIR="$(sed -n 's/^WorkingDirectory=//p' "$UNIT" | head -n 1)"
    else
      die "XploBox is already installed on this computer as a service of the user '$(sed -n 's/^User=//p' "$UNIT")'. Run this as that user, or remove it first with uninstall.sh in $(sed -n 's/^WorkingDirectory=//p' "$UNIT")."
    fi
  fi
  [ -n "$OLD_DIR" ] || OLD_DIR="$(recorded dir)"
  if [ -z "$OLD_DIR" ] && [ -f "$CONFIG_DIR/xplobox.pid" ]; then
    pid="$(cat "$CONFIG_DIR/xplobox.pid")"
    OLD_DIR="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    [ -f "$OLD_DIR/server-enhanced.js" ] || OLD_DIR=''
  fi
  OLD_VERSION="$(recorded version)"
  # In the same folder package.json is already the new one.
  if [ -z "$OLD_VERSION" ] && [ -n "$OLD_DIR" ] && [ "$OLD_DIR" != "$HERE" ]; then OLD_VERSION="$(version_of "$OLD_DIR")"; fi
  if [ -z "$OLD_DIR$OLD_VERSION" ] && [ -f "$ENV_FILE" ]; then OLD_DIR="?"; fi
}

stop_old() {
  if [ "$OLD_SERVICE" -eq 1 ]; then $SUDO systemctl stop xplobox.service || true; fi
  local s
  for s in "$APP_DIR/stop.sh" "$OLD_DIR/stop.sh"; do
    if [ -x "$s" ]; then XPLOBOX_HOME="$CONFIG_DIR" "$s" >/dev/null 2>&1 || true; break; fi
  done
}

# Node packages for folder $1, taken from folder $2 when nothing changed there.
packages() {
  local dir="$1" have="$2" key
  key="$(cksum <"$dir/package-lock.json") $(node -p 'process.versions.modules + process.arch')"
  if [ -n "$have" ] && [ "$(cat "$have/node_modules/.xplobox-key" 2>/dev/null)" = "$key" ]; then
    [ "$have" = "$dir" ] || cp -R "$have/node_modules" "$dir/node_modules"
    ok "The packages it needs did not change"; return 0
  fi
  # In a folder beside it, so that a broken download leaves the installed one as it was.
  local t="$dir/.xplobox-new"
  rm -rf "$t"; mkdir "$t"; cp "$dir/package.json" "$dir/package-lock.json" "$t/"
  if ! (cd "$t" && npm ci --omit=dev --no-audit --no-fund --no-update-notifier --loglevel=error); then
    rm -rf "$t"; die "npm could not get the packages (see above). Is the internet working? Nothing was changed; try again."
  fi
  echo "$key" >"$t/node_modules/.xplobox-key"
  NEW_MODULES="$t"
}
NEW_MODULES=''
place_packages() {
  [ -n "$NEW_MODULES" ] || return 0
  rm -rf "$1/node_modules"; mv "$NEW_MODULES/node_modules" "$1/node_modules"; rm -rf "$NEW_MODULES"; NEW_MODULES=''
}

write_unit() {
  $SUDO tee "$UNIT" >/dev/null <<EOT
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
ExecStart="$(command -v node)" "$APP_DIR/server-enhanced.js"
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
EOT
  $SUDO systemctl daemon-reload
  $SUDO systemctl enable xplobox.service >/dev/null 2>&1
}
start_new() {
  if [ "$SERVICE" -eq 1 ]; then
    $SUDO systemctl restart xplobox.service || return 1
    node "$APP_DIR/scripts/answers.js" "$PORT" 20 || return 1
    systemctl is-active --quiet xplobox.service
  else
    XPLOBOX_HOME="$CONFIG_DIR" "$APP_DIR/start.sh"
  fi
}

# An entry in the menu of programs, on a Linux computer with a desktop.
menu_entry() {
  [ "$(uname -s)" = Linux ] || return 0
  [ -n "${XDG_CURRENT_DESKTOP:-}${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || return 0
  local d="${XDG_DATA_HOME:-$HOME/.local/share}/applications" p
  p="$(printf '%s' "$APP_DIR" | sed 's/[\\"`$]/\\&/g; s/%/%%/g')"
  mkdir -p "$d"
  cat >"$d/xplobox.desktop" <<EOT
[Desktop Entry]
Type=Application
Name=XploBox
Comment=Easy MikroTik Manager
Exec="$p/start.sh" --open
Icon=$APP_DIR/assets/brand/xplobox-icon-512.png
Terminal=false
Categories=Network;
EOT
  DESKTOP=1; ok "XploBox is in your menu of programs"
}

main() {
  HERE=''
  if [ -n "$SELF" ] && [ -f "$SELF" ]; then HERE="$(cd "$(dirname "$SELF")" && pwd)"; [ -f "$HERE/server-enhanced.js" ] || HERE=''; fi

  PORT=4444; HOST=127.0.0.1; SERVICE=0; START=1; YES=0; DESKTOP=0
  # The port you chose last time is kept. LAN access is kept only if it was chosen explicitly with
  # --lan (LAN_OPT_IN=yes); older installs that were on LAN by default go local.
  if [ -f "$ENV_FILE" ]; then
    local old_port old_host; old_port="$(sed -n 's/^PORT=//p' "$ENV_FILE")"; PORT="${old_port:-$PORT}"
    if grep -q '^LAN_OPT_IN=yes' "$ENV_FILE"; then old_host="$(sed -n 's/^HOST=//p' "$ENV_FILE")"; HOST="${old_host:-127.0.0.1}"; fi
  fi
  while [ $# -gt 0 ]; do
    case "$1" in
      --service)    SERVICE=1 ;;
      --local-only) HOST=127.0.0.1 ;;
      --lan)        HOST=0.0.0.0 ;;
      --port)       PORT="${2:?--port needs a number}"; shift ;;
      --no-start)   START=0 ;;
      -y|--yes)     YES=1 ;;
      -h|--help)    if [ -n "$HERE" ]; then sed -n '2,18p' "$SELF" | sed 's/^# \{0,1\}//'; else echo "Options: --service --local-only --lan --port 8080 --no-start --yes"; fi; exit 0 ;;
      *) echo "Unknown option: $1 (try --help)"; exit 2 ;;
    esac
    shift
  done
  case "$PORT" in ''|*[!0-9]*) echo "Port must be a number"; exit 2 ;; esac
  SUDO=''
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; fi

  echo "${B}XploBox — Easy MikroTik Manager${N}"

  step "Looking for an earlier installation"
  find_earlier
  if [ "$OLD_SERVICE" -eq 1 ]; then SERVICE=1; fi
  if [ -z "$OLD_DIR$OLD_VERSION" ]; then ok "None found: this is a new installation"
  else
    local where=''; if [ -n "$OLD_DIR" ] && [ "$OLD_DIR" != "?" ]; then where=" in $OLD_DIR"; fi
    local what="an earlier version"; if [ -n "$OLD_VERSION" ]; then what="version $OLD_VERSION"; fi
    ok "Found $what$where. Your settings are kept."
  fi
  [ "$OLD_DIR" != "?" ] || OLD_DIR=''

  # ---------------------------------------------------------------- Node.js
  step "Checking Node.js"
  if node_ok; then ok "Node.js $(node -v)"
  else
    if command -v node >/dev/null; then warn "Node.js $(node -v) is too old (need $NODE_MIN or newer)."; else warn "Node.js is not installed."; fi
    ask "Install Node.js $NODE_WANT LTS now? [Y/n]" yes || die "XploBox needs Node.js $NODE_MIN or newer."
    install_node; hash -r
    node_ok || die "Node.js is still older than $NODE_MIN. Install it from https://nodejs.org."
    ok "Node.js $(node -v)"
  fi

  # ---------------------------------------------------------------- the program
  local target='' new="$HERE" have=''
  if [ -n "$HERE" ]; then APP_DIR="$HERE"
  else
    step "Downloading XploBox"
    # The folder of an earlier one-line installation, or a new one. Never a folder that you made yourself.
    target="${XPLOBOX_DIR:-$HOME/.local/share/xplobox}"
    if [ -z "${XPLOBOX_DIR:-}" ] && [ -n "$OLD_DIR" ] && [ -f "$OLD_DIR/$MARK" ]; then target="$OLD_DIR"; fi
    # Also the two beside it, for the new and the old version: nothing of yours is ever replaced.
    local there
    for there in "$target" "$target.new" "$target.old"; do
      if [ -e "$there" ] && [ ! -f "$there/$MARK" ]; then die "The folder $there exists already and was not made by this installer. Rename it, or choose another one: XPLOBOX_DIR=/another/folder"; fi
    done
    APP_DIR="$target"; new="$target.new"
    rm -rf "$new"; mkdir -p "$new"; echo "made by install.sh" >"$new/$MARK"
    curl -fsSL "$SOURCE_URL" | tar -xz --strip-components=1 -C "$new" || { rm -rf "$new"; die "XploBox could not be downloaded. Is the internet working? Nothing was changed; try again."; }
    [ -f "$new/server-enhanced.js" ] || { rm -rf "$new"; die "The download is not complete. Nothing was changed; try again."; }
  fi
  local version; version="$(version_of "$new")"
  if [ -n "$OLD_VERSION" ] && older "$version" "$OLD_VERSION"; then
    if ! ask "Version $OLD_VERSION is installed. This one is OLDER ($version). Go back to it? [y/N]" no; then
      [ -n "$HERE" ] || rm -rf "$new"
      die "Not changed: version $OLD_VERSION is newer than $version. To go back anyway, add --yes."
    fi
  fi

  if [ -n "$OLD_VERSION" ] && [ "$OLD_VERSION" != "$version" ]; then step "Updating XploBox $OLD_VERSION to $version"; else step "Installing XploBox $version"; fi
  have="$new"; if [ -z "$HERE" ]; then have="$target"; fi
  packages "$new" "$have"
  if [ -z "$HERE" ]; then place_packages "$new"; (cd "$new" && npm run build --silent) || { rm -rf "$new"; die "The web page could not be built (see above). Nothing was changed."; }; fi

  # Everything is ready: only now the old one stops.
  stop_old
  if [ -f /etc/systemd/system/netforge.service ] && command -v systemctl >/dev/null; then $SUDO systemctl disable --now netforge.service >/dev/null 2>&1 || true; warn "NetForge (the old name of XploBox) does not start by itself any more."; fi
  if [ -n "$HERE" ]; then place_packages "$HERE"; (cd "$HERE" && npm run build --silent) || die "The web page could not be built (see above)."
  else
    if [ -d "$target" ]; then rm -rf "$target.old"; mv "$target" "$target.old"; fi
    mv "$new" "$target"
  fi
  ok "Installed in $APP_DIR"

  # ---------------------------------------------------------------- settings
  mkdir -p "$CONFIG_DIR"; chmod 700 "$CONFIG_DIR"
  if [ -d "$HOME/.netforge" ]; then cp -rn "$HOME/.netforge/." "$CONFIG_DIR/" 2>/dev/null || true; fi # renamed from NetForge
  # Older installers saved the router password in plain text here. XploBox never used it: remove it.
  local f
  for f in "$CONFIG_DIR/config" "$HOME/.netforge/config"; do
    if [ -f "$f" ] && grep -q "ROUTER_PASS" "$f" 2>/dev/null; then rm -f "$f"; warn "Removed $f (an old installer stored your router password there)."; fi
  done
  if [ -n "$OLD_DIR$OLD_VERSION" ] && [ "$OLD_VERSION" != "$version" ]; then # a copy of the settings, as they were before the update
    rm -rf "$CONFIG_DIR/before-update"; mkdir -m 700 "$CONFIG_DIR/before-update"
    for f in "$CONFIG_DIR"/*.json "$CONFIG_DIR"/*.key "$CONFIG_DIR"/*.pem "$ENV_FILE"; do if [ -f "$f" ]; then cp -p "$f" "$CONFIG_DIR/before-update/"; fi; done
  fi
  # Settings that you added to the file yourself stay.
  local more=''; if [ -f "$ENV_FILE" ]; then more="$(grep -vE '^(#|PORT=|HOST=|LAN_OPT_IN=|XPLOBOX_DATA_DIR=|[[:space:]]*$)' "$ENV_FILE" || true)"; fi
  cat >"$ENV_FILE" <<EOT
# XploBox settings. Change and run ./stop.sh && ./start.sh (or restart the service).
PORT=$PORT
HOST=$HOST
LAN_OPT_IN=$([ "$HOST" = "127.0.0.1" ] && echo no || echo yes)
XPLOBOX_DATA_DIR="$CONFIG_DIR"
EOT
  if [ -n "$more" ]; then printf '%s\n' "$more" >>"$ENV_FILE"; fi
  # keep notification settings from an older install
  if [ -f "$APP_DIR/notif-config.json" ] && [ ! -f "$CONFIG_DIR/notif-config.json" ]; then cp "$APP_DIR/notif-config.json" "$CONFIG_DIR/"; chmod 600 "$CONFIG_DIR/notif-config.json"; fi
  chmod +x "$APP_DIR"/start.sh "$APP_DIR"/stop.sh "$APP_DIR"/uninstall.sh 2>/dev/null || true
  ok "Settings in $ENV_FILE"
  menu_entry

  # ---------------------------------------------------------------- service / start
  if [ "$SERVICE" -eq 1 ]; then
    command -v systemctl >/dev/null || die "--service needs systemd. Use ./start.sh instead."
    write_unit
  fi
  if [ "$START" -eq 1 ]; then
    step "Starting XploBox"
    if ! start_new; then
      if [ "$SERVICE" -eq 1 ]; then journalctl -u xplobox -n 20 --no-pager 2>/dev/null || true; fi
      if [ -z "$HERE" ] && [ -d "$target.old" ]; then
        warn "Version $version did not start (see above). Going back to version $OLD_VERSION."
        stop_old; rm -rf "$target"; mv "$target.old" "$target"
        if start_new; then die "Not updated: version $OLD_VERSION is running again, with your settings."; fi
      fi
      die "XploBox did not start. The lines above say why."
    fi
  fi
  printf 'version=%s\ndir=%s\n' "$version" "$APP_DIR" >"$RECORD"
  if [ -z "$HERE" ]; then rm -rf "$target.old"; fi

  # ---------------------------------------------------------------- done
  echo
  if [ -n "$OLD_VERSION" ] && [ "$OLD_VERSION" != "$version" ]; then echo "${G}${B}XploBox is updated: $OLD_VERSION → $version.${N}"; else echo "${G}${B}XploBox $version is ready.${N}"; fi
  echo "  On this computer:   http://localhost:$PORT"
  if [ "$HOST" != "127.0.0.1" ]; then
    local ip
    for ip in $( (hostname -I 2>/dev/null || ipconfig getifaddr en0 2>/dev/null || true) | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -v '^127\.' | head -3); do
      echo "  On your network:    https://$ip:$PORT   (phones, tablets)"
    done
    echo "  Each device warns once, because XploBox made its certificate itself. Its fingerprint: Settings → Phones and other devices."
    if grep -qiE '^XPLOBOX_HTTPS="?(off|no|0|false)' "$ENV_FILE"; then echo "${Y}  WARNING: encryption is switched off (XPLOBOX_HTTPS). Anyone on this network can see the router password while you log in.${N}"; fi
  else
    echo "  For your phone: XploBox → Settings → Phones and other devices."
  fi
  echo
  echo "Log in with your MikroTik's address (usually 192.168.88.1), username and password."
  if [ "$SERVICE" -eq 1 ]; then echo "Stop: sudo systemctl stop xplobox   Logs: journalctl -u xplobox -f"
  else echo "Stop: \"$APP_DIR/stop.sh\"   Start again: \"$APP_DIR/start.sh\"   Logs: $CONFIG_DIR/xplobox.log"; fi
  if [ -z "$HERE" ]; then echo "Remove: \"$APP_DIR/uninstall.sh\""; fi
  if [ -n "$OLD_DIR" ] && [ "$OLD_DIR" != "$APP_DIR" ] && [ -d "$OLD_DIR" ]; then echo; echo "The old folder $OLD_DIR is not used any more. You can delete it."; fi
  if [ "$START" -eq 1 ] && [ "$DESKTOP" -eq 1 ] && [ "$YES" -ne 1 ]; then XPLOBOX_HOME="$CONFIG_DIR" "$APP_DIR/start.sh" --open >/dev/null 2>&1 || true; fi
}

main "$@"
