# Developing XploBox

Requires Node.js 22.18 or newer.

```bash
npm install          # includes dev tools (ESLint, Playwright)
npm run dev          # server with auto-restart on changes
npm run mock-router  # a fake RB5009 on port 2222 (admin / test)
npm run pictures     # makes the README pictures again after the page changed
```

Log in to `127.0.0.1`, SSH port `2222`, user `admin`, password `test` to try every screen without a real MikroTik. The web page is rebuilt automatically when `xplobox-api-integrated.html` changes (or run `npm run build`).

## Tests

| Command | What it checks |
|---|---|
| `npm test` | Unit tests (parsers, escaping, plans) and API tests against the mock router, including the exact commands sent |
| (part of `npm test`) `test/unit/contract.test.js` | Every request the page makes has a server route that reads every field it sends |
| (part of `npm test`) `mac.test.js` (unit, api) | The MAC connection against `test/mock-mac.js`: keys compared with Node's own X25519, lost and repeated packets, every screen's data equal to SSH |
| (part of `npm test`) `help.test.js` (unit, api) | The built-in help against the real screens and buttons, the search, every fault "Internet not working?" can find with its repair, Ollama, "Explain with AI" |
| (part of `npm test`) `impact.test.js`, `safety.test.js` | The check before a change, the Undo button, changes that are kept or taken back by themselves |
| (part of `npm test`) `production.test.js` | Stopping during a change, damaged files, live updates, settings history, alerts of the router itself, the problem report |
| `npm run test:e2e` | Playwright logs in through the login page and opens every screen in Simple and Expert mode on a desktop and a phone. Any page or console error fails. External hosts are blocked |
| (part of `npm run test:e2e`) `looks.e2e.js` | Measures every screen, also with its forms open, on desktop, tablet and phone, light and dark, English and Urdu: contrast, text and button size, cut-off text, names for screen readers, things only a mouse can do |
| (part of `npm run test:e2e`) `features.e2e.js` | Uses the features in the browser, and presses every form's button with the values it starts with |
| (part of `npm run test:e2e`) `help.e2e.js` | Help, search box, internet check, Fix all, Ollama and "Explain with AI" in the browser, desktop and phone |
| `test/chr/` (GitHub Actions, `routeros.yml`) | The same server against **real RouterOS** in MikroTik's free virtual router (CHR), see below |
| `npm run lint` | ESLint over the server, scripts, tests and the compiled `dist/app.js` (catches undefined variables in the page) |

First time for the browser test: `npx playwright install chromium`.

## Tests on real RouterOS

`test/chr/boot.sh <version> <folder>` starts MikroTik's virtual router (CHR, free licence, 1 Mbit/s limit per port) in QEMU with two internet lines, a home port and a free port. A "PC" in its own network namespace gets its address from it. `chr.test.js` then uses XploBox as a person would: Quick Setup on a blank router, pause, bedtime, blocking, line failure and return, load balancing, safe undo with a real restore, the check before a change, and every fault of "Internet not working?". It also lets RouterOS read every command in the built-in help. `probe.js` prints how RouterOS words its answers; `survey.js` calls the screens over the API and lists refused commands.

`test/chr/vpn-lab.sh` starts **two** routers joined by three internet lines, for the office VPN: `vpn.test.js` checks that everything else in XploBox leaves an IPsec tunnel alone, and `vpn-backup.test.js` really cuts lines and waits until the router has moved the VPN. Only example addresses are used there; keep it that way, this repository is public.

The workflow runs the newest stable RouterOS, 7.16.2 and 6.49.18 on every push that changes code. It needs Linux with KVM, `sudo` and access to `download.mikrotik.com`.

## The Windows program

```bash
npm run build:exe                          # single program for this system, in build/
node packaging/smoke.js build/xplobox      # starts it, logs in to the mock router, stops it
node packaging/build-exe.js --node node.exe   # XploBox.exe, from any system. node.exe: https://nodejs.org/dist/v26.15.1/win-x64/node.exe
iscc /DAppVersion=2.0.0 packaging\xplobox.iss # XploBox-Setup.exe, on Windows with Inno Setup 6.3+
```

- **How it's made.** esbuild bundles the server and its packages into one script. Node's own `--build-sea` puts it into a copy of `node.exe`. The page, scripts and logo are embedded and read from memory (`lib/runtime.js`); nothing is unpacked to disk.
- **Exact Node version:** 26.15.0 (LTS), pinned with its SHA-256 in `packaging/node.json`. Node calls this feature "active development", so after changing the version, run the Windows workflow.
- **No native add-ons inside.** `ssh2` and `ws` use their JavaScript/WebAssembly code instead. The smoke test logs in over SSH with the built program.
- **No console.** `build-exe.js` marks the exe as a window program (PE subsystem 2). Its output is only seen when another program reads it (`XploBox.exe --help | more`); otherwise short texts and errors are shown in a small window. `node lib/launcher.js --window` tries the window from source.
- **New files:** a file the server must serve needs an entry in `ASSETS` in `packaging/build-exe.js`.
- **Icon.** `assets/windows/xplobox.ico` has the images of `favicon.ico` plus 64, 128 and 256 px reductions of `xplobox-icon-512.png`.
- **Workflow:** `.github/workflows/windows.yml` runs the tests, builds both files, tests the built exe and Setup, and attaches them with checksums and sizes to the run. It runs when packaging files change and for `v*` tags. The manual *Run workflow* button only appears once the file is on the default branch. It never publishes a release.

## CI

CI (`.github/workflows/ci.yml`) runs the tests on Node 22, 24 and 26, the browser test, both installers (Linux and Windows) and a Docker build.

## The mock router

`test/mock-router.js` keeps an in-memory RouterOS config (factory "defconf" RB5009) and answers `print` (table, `terse`, `detail`, `count-only`, `where`), `add` (including `place-before`), `set`, `remove`, `enable`, `disable`, `unset`, `make-static` with `[find ...]` or `numbers=`, plus a few special commands. `router.log` lists every command received, and `router.config` is the live config, so tests can check both what was sent and the result. When a feature needs a menu the mock doesn't have, add a table to `defaultConfig()`.

`test/mock-mac.js` puts a MAC-Telnet server in front of it. It is written separately from the client (the curve in another form), but both follow the same description of the protocol, so an error in that description would not show.

## Adding a feature that changes the router

1. Validate every input on the server; quote strings with `rosEscape`.
2. Tag what you create with an `xplobox-…` comment so it can be removed.
3. For multi-step changes, build a plan (see `buildSetupPlan` / `buildGuestPlan`), offer a preview, save a snapshot before applying.
4. Add an API test that checks `router.log` / `router.config`.
