# Developing XploBox

Requires Node.js 20 or newer.

```bash
npm install          # includes dev tools (ESLint, Playwright)
npm run dev          # server with auto-restart on changes
npm run mock-router  # a fake RB5009 on port 2222 (admin / test)
```

Log in to `127.0.0.1`, SSH port `2222`, user `admin`, password `test` to try every screen without a real MikroTik. The web page is rebuilt automatically when `xplobox-api-integrated.html` changes (or run `npm run build`).

## Tests

| Command | What it checks |
|---|---|
| `npm test` | Unit tests (parsers, escaping, plans) and API tests against the mock router, including the exact commands sent |
| `npm run test:e2e` | Playwright logs in through the login page and opens every screen in Simple and Expert mode on a desktop and a phone. Any page or console error fails. External hosts are blocked |
| `npm run lint` | ESLint over the server, scripts, tests and the compiled `dist/app.js` (catches undefined variables in the page) |

First time for the browser test: `npx playwright install chromium`.

CI (`.github/workflows/ci.yml`) runs the tests on Node 20, 22 and 24, the browser test, both installers (Linux and Windows) and a Docker build.

## The mock router

`test/mock-router.js` keeps an in-memory RouterOS config (factory "defconf" RB5009) and answers `print` (table, `terse`, `detail`, `count-only`, `where`), `add` (including `place-before`), `set`, `remove`, `enable`, `disable`, `unset`, `make-static` with `[find ...]` or `numbers=`, plus a few special commands. `router.log` lists every command received, and `router.config` is the live config, so tests can check both what was sent and the result. When a feature needs a menu the mock doesn't have, add a table to `defaultConfig()`.

## Adding a feature that changes the router

1. Validate every input on the server; quote strings with `rosEscape`.
2. Tag what you create with an `xplobox-…` comment so it can be removed.
3. For multi-step changes, build a plan (see `buildSetupPlan` / `buildGuestPlan`), offer a preview, save a snapshot before applying.
4. Add an API test that checks `router.log` / `router.config`.
