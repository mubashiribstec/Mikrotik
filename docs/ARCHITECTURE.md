# XploBox architecture

XploBox is one Node.js process that serves a web page and talks to a MikroTik on the user's behalf. It never routes traffic itself.

```
Browser (React page)  ──HTTP/WebSocket──▶  server-enhanced.js  ──SSH or RouterOS API──▶  MikroTik (RouterOS)
```

## Files

| File | What it is |
|---|---|
| `server-enhanced.js` | Express 5 server: login/sessions, REST API, WebSocket push, RouterOS command building |
| `xplobox-api-integrated.html` | The whole web app (React 18 JSX in one file) |
| `lib/internet-lines.js` | Main and backup internet line per device and VPN |
| `lib/vpn-backup.js`, `lib/ipsec.js` | Office VPN with one tunnel per internet line, switched by a script on the router; which NAT rules disturb IPsec |
| `lib/mac-telnet.js` | Connection by MAC address: packets, login (EC-SRP5), console |
| `lib/access-repair.js` | "Fix access": address, SSH and firewall, from a MAC connection |
| `lib/safe-undo.js` | Timer on the router that takes a change back when it breaks something; the "Undo" button |
| `lib/impact.js`, `lib/ros-changes.js` | The check before a change: what it would do to your connection, the internet, devices and VPN |
| `lib/opposites.js` | The exact opposite of a change, read before it is made |
| `lib/internet-check.js` | "Internet not working?": seven steps, and the repairs no other screen has |
| `lib/help/` | The built-in help: own texts, and the small search the page and the AI both use |
| `lib/ollama.js` | An AI on this computer: look for it, download a model, ask it |
| `lib/monitor.js`, `lib/router-store.js` | Watches lines, devices and data use in the background; what is remembered per router |
| `lib/usage.js`, `lib/speed-test.js`, `lib/bedtime.js` | Data per device from the connection list; speed of one line; internet off at fixed hours |
| `lib/settings-history.js` | Daily and "before a change" copies of `/export` in `history/`, and what differs between two of them |
| `lib/live.js` | WebSocket: pushes what an open page shows when it changes |
| `lib/lifecycle.js`, `lib/safe-file.js` | Stopping in order, `errors.log`; files written completely or not at all |
| `lib/network-access.js`, `lib/self-cert.js` | Open XploBox to the network: plain and encrypted on one port, plain sent on to encrypted; the certificate |
| `lib/logins.js` | Who is logged in, ending a login, "only look" |
| `lib/users.js`, `lib/rights.js` | Logins and groups on the router; what a login may change with XploBox |
| `lib/wifi.js` | Name and password of the Wi-Fi, for the three ways RouterOS keeps them |
| `lib/queues.js` | Speed limits, equal share, and the exceptions that keep limited traffic out of FastTrack |
| `lib/pppoe.js`, `lib/hotspot.js` | Internet customers with packages; login page and vouchers on the guest network |
| `lib/find.js` | Names on the router for the search |
| `lib/app-update.js` | "Look for a new version", only when pressed |
| `lib/problem-report.js` | Text for a helper, without addresses, names and passwords |
| `languages/*.json` | English text → other language. Numbers are written `#` |
| `build.js` | Compiles the JSX ahead of time into `dist/` (no CDN, no in-browser Babel) |
| `test/mock-router.js` | A fake RB5009 over SSH used by all tests |
| `install.sh`, `start.sh`, `stop.sh`, `uninstall.sh` | Linux/macOS install and run. `~/.xplobox/installed` says which version is installed and where; through a pipe the script downloads the program, prepares it beside the old one and only then swaps the two |
| `*.bat`, `scripts/windows/*.ps1` | Windows install and run |

## Connections

After login the server keeps one connection per session:

- **SSH** (`ssh2`): commands are sent as RouterOS CLI text and the output is parsed.
- **RouterOS API** (port 8728, built-in client): `RouterAPIConnection` translates the same CLI strings into API sentences (`_cliToApi`), including `[find ...]` lookups, so route handlers don't care which mode is used.
- **MAC address** (`RouterMacConnection`, `lib/mac-telnet.js`): MikroTik's MAC-Telnet over UDP broadcast 20561, sent from every network card; the first card that gets an answer is used.
  - Login is EC-SRP5 (Curve25519, `node:crypto` and BigInt, no package). The MD5 login of RouterOS before 6.43 is refused unless compatibility is on, so nobody can ask for the weak one.
  - There is one console, so commands wait in a queue, and equal `print` commands that wait together share one answer. Live commands in the terminal (ping, torch) get a connection of their own.
  - Each command is typed as `{ :put ("XB"."<id>"); <command> }`. The answer is what comes after `XB<id>`, up to the next prompt. No marker but a prompt means the router refused the line. Terminal codes, pager questions and log lines the router writes in between are removed.
  - First-login questions are answered so that nothing changes: never "r", which would remove the default configuration.
  - The text is not encrypted: `/export` and snapshots are refused, and safety backups don't use the router password.

Sessions are random 24-byte tokens sent in the `x-session-id` header (never in a URL). They end on logout, after 2 hours without a request (`XPLOBOX_SESSION_IDLE_MIN`) and, whatever happens, 12 hours after login (`XPLOBOX_SESSION_MAX_HOURS`): an open dashboard polls all the time, so idle time alone would never end it. Ending a session (`endSession`) closes the router connection, wipes the router password from memory, closes that session's WebSockets with code 4001 and drops its snapshots and history.

The router password is only held in memory by the open connection; it is used again only to reconnect and to encrypt automatic safety backups. Error messages never contain the command that was sent (it can hold a password).

WebSocket (`/ws`): the page opens the socket and sends `{"action":"auth","sessionId":…}` as the first message within a few seconds; a session id in the URL is refused. Host and Origin are checked like HTTP. Code 4001 means the session is gone, and the page stops reconnecting. A page subscribes to what it shows (`subscribe` / `unsubscribe`; the topics are listed where the server calls `createLive`); the server asks the router every 5 seconds only for topics somebody is looking at, never while the last question is still open, and sends only what changed. When the socket is down the page asks over HTTP.

## Stopping and errors

`createLifecycle` counts running changes. On SIGINT/SIGTERM, or `POST /api/stop` with the instance number of the running copy (Windows has no polite signal), new changes get 503, running ones get up to 8 seconds, then files are saved and logins end. The Docker and systemd limits are longer than that. Errors nobody caught go to `errors.log`.

## Reading from the router

RouterOS's normal `print` output is a column table that is hard to parse reliably. New code uses:

- `rosPrint(conn, menu, { where })`: `print terse` over SSH (one `key=value` line per item, parsed by `parseTerse`) or a structured `/print` over the API. Returns an array of objects with flag fields (`disabled`, `running`, `dynamic`, …).
- `rosPrintSafe`: same, but returns `[]` if the menu doesn't exist on this RouterOS version.
- `printRows`: `rosPrint` with a fallback to the old column parser. A menu the router doesn't have gives an empty list; a lost connection throws, so a screen never shows "nothing here" when the router could not be asked.

The API has no scripting and no `/export`. `:put [find …]`, `:put [get …]` and `print count-only` are answered from a print; exports are refused with an explanation. `test/api/fuzz.test.js` checks that every screen and every change gives the same result over SSH and over the API.

## Changing the router

All values put into commands are either validated (`rosToken`, `normMac`, IP regexes) or quoted with `rosEscape`. Errors come back as text, so every change is checked with `rosError(output)`.

Larger changes (Quick Setup, health fixes, guest network) are built as **plans**: a list of steps, each with commands. The same plan is shown to the user as a preview and then run by `runSetupCmd`, which understands `okIf` (an "already exists" message is fine), `fallback` (try another syntax) and `optional`. Everything XploBox creates carries a comment tag (`xplobox-setup`, `xplobox-guest`, `xplobox-pause-<MAC>`, `xplobox-svc-…`) so it can be found and removed again. A text export is saved as a snapshot before big changes (Backup → Config diff).

Items created by older NetForge versions (`netforge-…` tags) are shown and removed as if they had the new tag (`legacyAwareExecute`).

### The check before a change

The page sends `X-Check: 1`. `lib/impact.js` copies the tables a change touches, applies the change to the copy and compares: is there still a way from you to the router, does the firewall still let you in, does each internet line keep its address and route, do networks overlap? Risks come back as **428** with `{ check: { risks: [{ id, level, text, detail }], wayBack } }`; the page asks once and sends the same request with `X-Accept-Risk`. Typed commands and AI plans go through the same check (`lib/ros-changes.js` reads them). It is a model: what it can't tell is said as "XploBox can't tell for sure". Other API callers don't send the header and are not asked.

### Safe undo

The page sends `X-Safe-Undo: 1` with every change. For the routes in `RULES` (`lib/safe-undo.js`) a middleware first puts a scheduler `xplobox-undo` on the router, then lets the route run; a refused change takes the timer away again. The timer either runs the exact opposite commands or loads a backup saved just before. After the change XploBox tests a new login and the internet; if both work, the timer is removed and the change stays. With an exact opposite the answer carries `x-undo-id`, which `POST /api/undo/last` takes for an hour. A second change joins the first: undo goes back to before both. The router's own scheduler is the truth: if it is gone, the undo has run. Other API callers do not send the header, and AI plans have their own undo.

## Watching

`createMonitor` keeps one watcher per router (by serial number), shared by its sessions. Every 20 s: ping each line, compare the default route and the chosen lines, read the device list. Data use reads the connection table every 10 s, or less often when that takes long. Two equal answers in a row are needed before something counts as changed. A login the router refuses is not tried again. Messages that can't be sent wait up to 24 hours.

## Languages

The page is written in English. `applyLanguage` wraps `React.createElement` and looks up each whole text (and `title`, `placeholder`, `aria-label`, `alt`) in the chosen file; a text without translation stays English. `translate="no"`, `code`, `pre` and `textarea` are left alone: names and router output. A test fails when a translated English text no longer exists.

## Internet line per device and VPN

`lib/internet-lines.js`, tag `xplobox-line`. Nothing is stored in XploBox; the state is read back from the tags.

1. Each line gets a public **probe address** with a `/32` route through that line's gateway (`scope=10`).
2. Each (line, backup) pair in use gets a routing table: a default route through the main line's probe (distance 1), one through the backup's probe (distance 2), both with `target-scope=11 check-gateway=ping`, and a blackhole (distance 250) so a line nobody chose is never used.
3. An address list per pair holds the devices. Mangle marks their connections and routes. Traffic to local networks is left alone.
4. Connections from the internet are answered through the line they came in on.
5. FastTrack ignores route marks, so accept rules for the marked connections go before the FastTrack rule.
6. DHCP lines get a lease script that keeps the probe route on the current gateway. An owner's own script is never overwritten.

RouterOS 6 uses `routing-mark=` and `type=blackhole` instead of routing tables. Every change has an undo list, and changes on one router run one after the other. FastTrack shows a built-in counter rule at the top of the filter and mangle lists; nothing can be placed before it, so "first" means the first rule that isn't dynamic (`placeBefore`).

## Office VPN with automatic backup

`lib/vpn-backup.js`, tag `xplobox-vpn`. The router does the work; XploBox only sets it up, shows it and can ask for a switch. Nothing is stored in XploBox except the result of the last test.

- **On the router**: script and scheduler `xplobox-vpn-<id>`. The first line of the script is a comment with the settings and with how everything was before, as JSON; "Remove" reads it. One IPsec policy per network carries the comment `xplobox-vpn:<id>` and is pointed at the tunnel in use. There is one route per address of the other office, NAT exceptions, and accept rules before FastTrack. An owner's items are switched off and marked, never deleted.
- **A run of the script**: ping the devices in the other office from the router's own address there. After enough failed runs, take the next tunnel whose line answers, switch the others off, move the route and the policy, switch the new one on. Then it gives the tunnel a minute, and starts it again at every second check without an answer: RouterOS 7 in the other office can refuse a new tunnel until it has dropped the old one. After as many tries as there are tunnels it waits 5 minutes.
- **Switching by hand** creates a one-time scheduler (`-now`) that sets the wanted tunnel and starts the script, so there is one piece of code that switches. During a test a second one (`-back`) returns to the first tunnel if XploBox disappears.
- Script and scheduler have the right `policy`. Without it RouterOS forgets `:global` variables after every run.
- RouterOS 7 writes added scripts into its own log, so log lines are only taken when they begin like the script's messages.

## Built-in help and search

`GET /api/help` gives all texts at once, also before a login; the page searches by itself. `build.js` puts `lib/help/search.js` into the page, so the page and the AI find the same things. An article has an id, a title, search words (also in Roman Urdu), a short text, steps and commands. `{Clients}` in a text becomes a link to that screen and `{#one-device}` a link to that article; an error article has a `match` for the message. `test/unit/help.test.js` checks that every screen, article and button named in a text exists, and the virtual routers check that they know every command. The texts are written for XploBox and are not copied from MikroTik's documentation.

## The web page

`build.js` extracts the `<script type="text/babel">` block, compiles it with `@babel/standalone` and writes `dist/`: `index.html`, `boot.js` (sets theme, accent and text size before anything is drawn, then loads the language and the program), `app.js` and one `lang-<id>.js` per language, which only people who use it download. The page names them with a number that follows their text (`?v=…`), so browsers keep them until they change; they are sent with brotli or gzip. React comes from `node_modules` and is served at `/vendor/`. The server rebuilds automatically when the HTML is newer than `dist/`. Only `dist/` and `/vendor/` are served; everything else returns the app page, so files like `notif-config.json` are never exposed.

Inside the page: `API.call` adds the session header, asks once when the server answers with a risk (428) or the endpoint destroys something (`CONFIRM_RULES`) and raises the "server unreachable" banner. `UI.toast` / `UI.confirm` replace browser dialogs. Colours are CSS variables, so light and dark themes switch without re-rendering. Below 860px the sidebar becomes a drawer.

## Running from source or as one program

`npm start` runs `server-enhanced.js` directly. The Windows program starts in `lib/launcher.js` (one copy at a time, port, window, `--stop`), which then loads the same server. `lib/app-window.js` opens the page in a window of its own: Edge or Chrome in app mode with a separate profile. The lock the browser keeps in that profile tells whether the window is open; when it is closed, the launcher asks the server whether anybody still needs it (`neededBy()`), and stops it if not. `lib/runtime.js` is the only place that knows the difference. How it is built: [DEVELOPMENT.md](DEVELOPMENT.md#the-windows-program).

## AI assistant

`lib/ai-assistant.js` registers `/api/ai/*` and gets everything it needs passed in. `ai-providers.js` talks to the AI service, `ai-context.js` chooses and cleans the data, `ai-operations.js` is the allow-list, `ai-guard.js` is the stand-in connection for preview and enforcement, `ai-store.js` keeps the encrypted key and the snapshots. Operations run through the normal routes, so register new ones there first. The design and its limits are in [AI.md](AI.md).

## Terminal

- `lib/ros-commands.js`: curated command tree (completion, `?` help) and guide. Bump `TREE_VERSION` when it changes.
- `lib/ros-safety.js`: `classify()` parses a command the way RouterOS does and returns `read`, `change` or `dangerous`. It is an allow-list: anything unknown is `change`, anything it can't inspect (`:execute`, `:parse`, `$function`, `/import`) is `dangerous`, and text that doesn't parse is refused. `redact()` hides secrets.
- `lib/audit-log.js`: `audit.log` in the data folder (JSON lines, owner-only, 5 MB plus one old file). An action is written before it runs; if that fails, it doesn't run.
- `lib/change-log.js`: the commands behind every button, for the screen "What changed" (`GET /api/changes`, `changes.log`, 1 MB plus one old file). A middleware opens a box per request (`AsyncLocalStorage`); `legacyAwareExecute()` and `executeConfirmed()` put every command that is not read-only in it. Values of password fields in the request are replaced by `***` wherever they appear. To find the code behind a button, search `server-enhanced.js` for the `POST /api/…` address shown with it.
- `checkTerminalCommand()` and `runTerminalCommand()` in the server are used by both HTTP and the WebSocket, so the rules can't differ.
- Limits: over the RouterOS API (not SSH) only single commands work: no live output, scripts, `where` or `export`.
