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
| `build.js` | Compiles the JSX ahead of time into `dist/` (no CDN, no in-browser Babel) |
| `test/mock-router.js` | A fake RB5009 over SSH used by all tests |
| `install.sh`, `start.sh`, `stop.sh`, `uninstall.sh` | Linux/macOS install and run |
| `*.bat`, `scripts/windows/*.ps1` | Windows install and run |

## Connections

After login the server keeps one connection per session:

- **SSH** (`ssh2`): commands are sent as RouterOS CLI text and the output is parsed.
- **RouterOS API** (port 8728, built-in client): `RouterAPIConnection` translates the same CLI strings into API sentences (`_cliToApi`), including `[find ...]` lookups, so route handlers don't care which mode is used.

Sessions are random 24-byte tokens sent in the `x-session-id` header (never in a URL). They end on logout, after 2 hours without a request (`XPLOBOX_SESSION_IDLE_MIN`) and, whatever happens, 12 hours after login (`XPLOBOX_SESSION_MAX_HOURS`): an open dashboard polls all the time, so idle time alone would never end it. Ending a session (`endSession`) closes the router connection, wipes the router password from memory, closes that session's WebSockets with code 4001 and drops its snapshots and history.

The router password is only held in memory by the open connection; it is used again only to reconnect and to encrypt automatic safety backups. Error messages never contain the command that was sent (it can hold a password).

WebSocket (`/ws`): the page opens the socket and sends `{"action":"auth","sessionId":…}` as the first message within a few seconds; a session id in the URL is refused. Host and Origin are checked like HTTP. Code 4001 means the session is gone, and the page stops reconnecting.

## Reading from the router

RouterOS's normal `print` output is a column table that is hard to parse reliably. New code uses:

- `rosPrint(conn, menu, { where })`: `print terse` over SSH (one `key=value` line per item, parsed by `parseTerse`) or a structured `/print` over the API. Returns an array of objects with flag fields (`disabled`, `running`, `dynamic`, …).
- `rosPrintSafe`: same, but returns `[]` if the menu doesn't exist on this RouterOS version.
- `printRows`: `rosPrint` with a fallback to the old column parser.

## Changing the router

All values put into commands are either validated (`rosToken`, `normMac`, IP regexes) or quoted with `rosEscape`. Errors come back as text, so every change is checked with `rosError(output)`.

Larger changes (Quick Setup, health fixes, guest network) are built as **plans**: a list of steps, each with commands. The same plan is shown to the user as a preview and then run by `runSetupCmd`, which understands `okIf` (an "already exists" message is fine), `fallback` (try another syntax) and `optional`. Everything XploBox creates carries a comment tag (`xplobox-setup`, `xplobox-guest`, `xplobox-pause-<MAC>`, `xplobox-svc-…`) so it can be found and removed again. A text export is saved as a snapshot before big changes (Backup → Config diff).

Items created by older NetForge versions (`netforge-…` tags) are shown and removed as if they had the new tag (`legacyAwareExecute`).

## The web page

`build.js` extracts the `<script type="text/babel">` block, compiles it with `@babel/standalone` and writes `dist/index.html` and `dist/app.js`. React comes from `node_modules` and is served at `/vendor/`. The server rebuilds automatically when the HTML is newer than `dist/`. Only `dist/` and `/vendor/` are served; everything else returns the app page, so files like `notif-config.json` are never exposed.

Inside the page: `API.call` adds the session header, asks for confirmation on destructive endpoints (`CONFIRM_RULES`) and raises the "server unreachable" banner. `UI.toast` / `UI.confirm` replace browser dialogs. Colours are CSS variables, so light and dark themes switch without re-rendering. Below 860px the sidebar becomes a drawer.

## Running from source or as one program

`npm start` runs `server-enhanced.js` directly. The Windows program starts in `lib/launcher.js` (one copy at a time, port, browser, `--stop`), which then loads the same server. `lib/runtime.js` is the only place that knows the difference. How it is built: [DEVELOPMENT.md](DEVELOPMENT.md#the-windows-program).

## AI assistant

`lib/ai-assistant.js` registers `/api/ai/*` and gets everything it needs passed in. `ai-providers.js` talks to the AI service, `ai-context.js` chooses and cleans the data, `ai-operations.js` is the allow-list, `ai-guard.js` is the stand-in connection for preview and enforcement, `ai-store.js` keeps the encrypted key and the snapshots. Operations run through the normal routes, so register new ones there first. The design and its limits are in [AI.md](AI.md).

## Terminal

- `lib/ros-commands.js`: curated command tree (completion, `?` help) and guide. Bump `TREE_VERSION` when it changes.
- `lib/ros-safety.js`: `classify()` parses a command the way RouterOS does and returns `read`, `change` or `dangerous`. It is an allow-list: anything unknown is `change`, anything it can't inspect (`:execute`, `:parse`, `$function`, `/import`) is `dangerous`, and text that doesn't parse is refused. `redact()` hides secrets.
- `lib/audit-log.js`: `audit.log` in the data folder (JSON lines, owner-only, 5 MB plus one old file). An action is written before it runs; if that fails, it doesn't run.
- `checkTerminalCommand()` and `runTerminalCommand()` in the server are used by both HTTP and the WebSocket, so the rules can't differ.
- Limits: over the RouterOS API (not SSH) only single commands work: no live output, scripts, `where` or `export`.
