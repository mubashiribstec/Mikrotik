#!/usr/bin/env bash
# Remove XploBox's service, menu entry and settings (it asks first). Your MikroTik is not changed.
set -euo pipefail
main() {
  local app config sudo='' entry a=n
  app="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  config="${XPLOBOX_HOME:-$HOME/.xplobox}"
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null; then sudo=sudo; fi

  if [ -f /etc/systemd/system/xplobox.service ] && grep -qxF "WorkingDirectory=$app" /etc/systemd/system/xplobox.service; then
    $sudo systemctl disable --now xplobox.service || true
    $sudo rm -f /etc/systemd/system/xplobox.service
    $sudo systemctl daemon-reload || true
    echo "Removed the xplobox service."
  fi
  "$app/stop.sh" || true
  entry="${XDG_DATA_HOME:-$HOME/.local/share}/applications/xplobox.desktop"
  if [ -f "$entry" ] && grep -qF "$app/" "$entry"; then rm -f "$entry"; echo "Removed XploBox from the menu of programs."; fi
  if [ -d "$config" ]; then
    if [ -t 0 ]; then read -r -p "Also delete your settings in $config (alerts, AI key, known routers, saved copies of router settings)? [y/N] " a; fi
    case "$a" in [yY]*) rm -rf "$config"; echo "Deleted $config." ;; *) rm -f "$config/installed"; echo "Kept $config." ;; esac
  fi
  if [ -f "$app/.xplobox-installed" ]; then # the folder that install.sh made itself
    cd /; rm -rf "$app" "$app.old" "$app.new"; echo "Done. XploBox is removed."
  else
    rm -rf "$app/node_modules" "$app/dist"; echo "Done. You can now delete the folder $app."
  fi
}
main "$@"
