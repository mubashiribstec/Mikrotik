# Changelog

## Unreleased

### Renamed: NetForge → XploBox (21 Dec 2026)
The product is now **XploBox — Easy MikroTik Manager**. XploBox manages a MikroTik
device (RouterOS) over SSH or the RouterOS API; it does not route traffic itself.

Existing installs keep working:
- **Router configuration:** rules, address lists, L7 patterns and scripts created by the old
  version are tagged `netforge-…` on the router. XploBox shows them as its own and removes
  them when you unblock or undo; new items are tagged `xplobox-…`.
- **Browser settings:** saved session, recent routers, Simple/Expert mode, alert history
  and thresholds move from `netforge_*` to `xplobox_*` localStorage keys on first load.
- **Installer config:** `~/.netforge` (Windows: `%USERPROFILE%\.netforge`) is moved to
  `~/.xplobox` by the installers.
- **Webhook alerts:** the JSON payload field `source` is now `"xplobox"` (was `"netforge"`).
  Update any receiver that filters on it.
