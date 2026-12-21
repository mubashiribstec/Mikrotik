# Changelog

## 2.0.0 (21 Dec 2026)

### New
- **Health check** on the home screen: a score plus plain-language problems (internet down,
  router open to the internet, Telnet/FTP on, empty password, RouterOS update, no backup),
  most with a one-click fix.
- **Devices**: pause internet for one device, rename devices, reserve addresses. Works on phones.
- **Guest network**: turns one port into an isolated network for visitors, with a preview that
  lists the devices currently on that port, and a clean "turn off".
- **RouterOS updates** in Settings: check, then install with an automatic backup.
- **Find my MikroTik** on the login page (MikroTik neighbor discovery).
- Light and dark themes, a phone layout with a slide-out menu, confirmation dialogs and
  notifications instead of browser pop-ups, a banner when the XploBox server is unreachable.
- The firewall "Test" button really checks whether a site is blocked (it used to be random).
- Works without internet: the page is compiled ahead of time and React is served locally.
- Login accepts routers with an empty password (older factory default); the health check flags it.

### Install
- New installers: `install.sh` (Linux/macOS, optional systemd service) and `install.bat`
  (Windows: Node.js via winget, shortcuts, optional autostart, firewall rule). Both install
  Node.js if needed and never ask for the router password.
- `start`/`stop`/`uninstall` scripts that only stop XploBox (the old Windows stop command ended
  every Node.js program).
- Old installer files that stored the router password in plain text (`~/.xplobox/config`,
  `config.bat`) are deleted on reinstall. XploBox never read them.
- Docker image on Node 24, runs as a non-root user, settings in a volume.

### Fixed
- Security: guessable session IDs, any website could call the API (open CORS), the whole
  project folder (including `notif-config.json` with the Telegram token) was downloadable,
  logout took the session from the request body, unvalidated values in some commands.
- Screens that crashed (`fmtBytes`, `ASelect` missing), WAN shown as "not configured" on
  working routers, uptime always "unknown", memory sizes misread, broken Devices counts.
- Dependencies updated (Express 5, ws 8, express-rate-limit 8); `npm audit` is clean.

### Developer
- Unit, API (against a fake RB5009) and browser tests; ESLint; CI on Node 20/22/24, both
  installers and Docker. See `docs/DEVELOPMENT.md`.
- Removed outdated guides and prototypes (`INSTALL_GUIDE.md`, `SETUP*.md`, `PART4_*.md`,
  `project/`, `chats/`, `index.html`, `test-endpoints.js`); they remain in git history.

### Renamed: NetForge → XploBox (21 Dec 2026)
The product is now **XploBox — Easy MikroTik Manager**. XploBox manages a MikroTik
device (RouterOS) over SSH or the RouterOS API; it does not route traffic itself.

Existing installs keep working:
- **Router configuration:** rules, address lists, L7 patterns and scripts created by the old
  version are tagged `netforge-…` on the router. XploBox shows them as its own and removes
  them when you unblock or undo; new items are tagged `xplobox-…`.
- **Browser settings:** saved session, recent routers, Simple/Expert mode, alert history
  and thresholds move from `netforge_*` to `xplobox_*` localStorage keys on first load.
- **Installer config:** `~/.netforge` (Windows: `%USERPROFILE%\.netforge`) is copied to
  `~/.xplobox` by the installers.
- **Webhook alerts:** the JSON payload field `source` is now `"xplobox"` (was `"netforge"`).
  Update any receiver that filters on it.
