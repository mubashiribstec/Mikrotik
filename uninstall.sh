#!/usr/bin/env bash
# Remove XploBox's service and settings. Your MikroTik is not changed.
set -euo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XPLOBOX_HOME:-$HOME/.xplobox}"
SUDO=""; [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null && SUDO="sudo"

"$APP_DIR/stop.sh" || true
if [ -f /etc/systemd/system/xplobox.service ]; then
  $SUDO systemctl disable --now xplobox.service || true
  $SUDO rm -f /etc/systemd/system/xplobox.service
  $SUDO systemctl daemon-reload || true
  echo "Removed the xplobox service."
fi
if [ -d "$CONFIG_DIR" ]; then
  a=n
  if [ -t 0 ]; then read -r -p "Delete settings in $CONFIG_DIR (notification settings, log)? [y/N] " a; fi
  case "$a" in [yY]*) rm -rf "$CONFIG_DIR"; echo "Deleted $CONFIG_DIR." ;; *) echo "Kept $CONFIG_DIR." ;; esac
fi
rm -rf "$APP_DIR/node_modules" "$APP_DIR/dist"
echo "Done. You can now delete the folder $APP_DIR."
