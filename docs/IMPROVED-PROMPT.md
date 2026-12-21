# Improved work prompt (Step 0, 21 Dec 2026)

This is the owner's 21 Dec 2026 prompt as I will actually execute it, after checking every claim against the code at `191a66f`. Where it differs from the original, the reason is given in one line.

## Baseline (before any change)

- Branch `claude/debug-mikrotik-connection-28O00`, HEAD `191a66f`. One commit past `062ee7b`: `191a66f` (docs: README, architecture and development guides, changelog, screenshots, deletion of stale docs). No uncommitted or unpushed work.
- **Already merged:** `origin/main` = `191a66f`. The previous session merged to main on the owner's earlier instruction ("After all work merge to main"), before this prompt arrived. I will not touch `main` again (undoing it would need a force-push). From now on, everything stays on the branch.
- **Already deleted beyond this round's list:** `191a66f` also deleted `chats/`, `project/`, `QUICKSTART.md` and `SETUP.md`, which this round says to keep. Restored on the branch in `8ad0708`; deletion is proposed in SUGGESTIONS.md.
- Baseline results: `npm run build` OK (466 KB app.js); `npm test` 24/24 pass; `npm run lint` 0 errors, 9 warnings; `npm audit --omit=dev` 0 vulnerabilities. CI: all 7 jobs green on `191a66f`.

## Claim verification

Status meanings:
- **C**: confirmed in the code.
- **AF**: already fixed (with proof).
- **P**: partly true.
- **W**: wrong.

| # | Claim | Status | Evidence at 191a66f |
|---|---|---|---|
| 1 | Server listens on the whole LAN by default | C | `server-enhanced.js:5126` `HOST \|\| '0.0.0.0'` |
| 1 | WebSocket session id in URL query | C | client `xplobox-api-integrated.html:302`, server `server-enhanced.js:5141-5142` |
| 1 | `/api/discover` unauthenticated | C | `server-enhanced.js:1369` (rate-limited only) |
| 1 | `/api/health` returns version | C | `server-enhanced.js:2286` |
| 1 | Login host/port not validated; no per-target limit | P | ports validated `:1395-1397`, host only length-checked; limiter per client IP only `:123` |
| 2 | Hardcoded L2TP IPsec secret | C | `server-enhanced.js:3092` `'vpnsecret'`, UI default `html:3823` |
| 3 | L7 regexps from bare labels | C, and worse | `server-enhanced.js:2776` takes the first label of each domain: `t.co` becomes `t`, which matches almost any traffic. `/api/firewall/block-domain` L7 is unanchored (`:2857`) |
| 4 | WireGuard peer add: optional key, no error check | C | `server-enhanced.js:2984-3010`; `interfaceName`, `allowedIps`, `name` interpolated unescaped (injection) |
| 5 | Multi-WAN: ROS6-only syntax, partial success reported as success | C | `routing-mark=` in `/api/wan/apply-lb`; no LAN exclusion; gateway and name from client, unescaped (comment claims "server-detected"); netwatch without up/down actions; returns `success:true` when some commands failed |
| 6 | Firewall "apply to group/schedule" ignored | C | UI `APPLY_OPTS` `html:2637`, sent `html:2700`; the server toggle never reads `applyTo` |
| 7 | DNS redirect retried without LAN scope; open resolver | C | `server-enhanced.js:2717` sets `allow-remote-requests=yes`; `:2722-2725` retries without `in-interface-list=LAN` |
| 8 | Stale docs; no LICENSE file | AF for docs, C for LICENSE | named stale files deleted in `191a66f`; no `LICENSE`; `package.json` has `"license": "MIT"` and `"private": true` |
| 9 | Logo not installed | C | no favicon or logo files; header uses the `XploBoxMark` SVG |
| 10 | No SSH host-key check; weak algorithms on by default | C | `server-enhanced.js:202-215`: no `hostVerifier`; includes `diffie-hellman-group1-sha1`, `3des-cbc`, `ssh-dss`, `hmac-md5` |
| 11 | No Host/Origin check on HTTP | C | only the WebSocket checks Origin (`:5137`); HTTP accepts any Host |
| 12 | Injection via ids; `numbers=` deletes | C | 10 × `numbers=${id}` with unvalidated `id` (e.g. `:1702`); `;` in an id runs a second command over SSH |
| 13 | False success | C | 21 mutating handlers run commands without checking output (`/api/ip-addresses/add`, `/api/backup/create`, `/api/interfaces/toggle`, …) |
| 14 | Access control: ordering, own-IP guard, brute-force claim | C | `/api/access/apply` appends rules; no check that XploBox's own address is allowed; "brute force" uses `connection-limit=5,32` (concurrent connections, not attempts); `/access/remove` unchecked |
| 15 | Notifications: SSRF, bounds, ownership | P | token masked, file 0600 and gitignored (AF in `f9728da`); webhook URL unvalidated, thresholds unbounded, any session edits the global config, save errors swallowed (C) |
| 16 | Backups unencrypted, unchecked, no download | C | `dont-encrypt=yes` at `:2343`, `:4427`, `:4767`, `:4848`; `/api/backup/create` unchecked `:3172`; restore is a toast |
| 17 | Fake UI | C | "safe-mode 60s … auto-revert" `html:2616` (not implemented); PCQ toggle and hotspot auto-disable never reach the server; `BACKUP_DESTINATIONS` fake; one-click state local-only |
| 18 | Session lifetime | C | idle expiry only (2 h); no absolute expiry; logout doesn't close WebSockets |
| 19 | `nf-*` names | C | 46 references (e.g. `nf-daily-backup` `:3409`) |

## Execution order and changes to the original prompt

The order is the original one: Phase 1 → 2 → 3 (terminal) → 4 (AI) → 5 (Windows exe) → 6 (self-audit). One commit per item or small group, each naming the item number. There is no merge, no release and no repo rename. Real routers are never contacted; those items are marked UNVERIFIED-NEEDS-ROUTER.

Changes, one line of reason each:

1. **`/api/discover`**: needs a session, *or* the request comes from the same computer (loopback). Requiring a session would break "Find my MikroTik" on the login page, the one place it is needed; loopback-only still stops LAN inventory scraping.
2. **HTTPS**: supported with a certificate the user provides (`XPLOBOX_TLS_CERT` / `XPLOBOX_TLS_KEY`). Self-signed generation is not built in: Node has no certificate builder, and it would mean a new dependency. The docs give the one-line `openssl` command; built-in generation is in SUGGESTIONS.md.
3. **Encrypted backups (16)**: backups you start yourself ask for a password. Automatic safety backups (before setup, update, guest network or a health fix) are encrypted with the router password of the session that made them, which is RouterOS's own pre-6.43 behaviour. That lets them be encrypted without a prompt. With an empty router password they stay unencrypted and say so. Dropping `dont-encrypt=yes` alone would change nothing (RouterOS ≥ 6.43 doesn't encrypt without a password), so it would only look fixed.
4. **`.id`-based deletes (12)**: SSH `print` doesn't show internal ids on every version. The server reads them with `:put [<menu> find]` (works on RouterOS 6 and 7), returns them as `id`, accepts only `^\*[0-9A-F]+$`, and deletes with `<menu> remove <id>`. In API mode they come from `.id`.
5. **SSH host keys (10)**: first contact returns the fingerprint and needs an explicit "Trust this router". A changed key blocks login with a warning, and the user can only proceed by re-accepting after reading it. Pins are stored in the data folder. Old algorithms (`group1-sha1`, `3des`, `ssh-dss`, `md5`) only with an "Old RouterOS (6.x) compatibility" switch on the login page.
6. **API-SSL (10)**: implemented as TLS to port 8729 with the certificate fingerprint pinned like SSH. RouterOS 6 api-ssl without a certificate needs anonymous-DH ciphers that Node refuses, so on RouterOS 6 it is UNVERIFIED-NEEDS-ROUTER and the UI recommends SSH.
7. **Multi-WAN (5)**: rewritten as a plan with preview, like Quick Setup. If any command fails, everything this run added is removed and the response lists both what failed and what was rolled back. Failover uses recursive routes with `check-gateway=ping` on RouterOS 7 and plain `check-gateway` routes on RouterOS 6. Netwatch is only added with real `up-script`/`down-script` that enable/disable the tagged routes; otherwise the health-check option is removed.
8. **Firewall "apply to" (6)**: "Specific group" is implemented as a router address list (scoped DNS is impossible, so DNS-method blocks become forward rules matching that list plus TLS-SNI/address-list where the method allows). "By time schedule" is implemented as a `time=` match on the forward rules, and the UI says that DNS-only blocking can't be time-limited. Options that can't be scoped are greyed out with the reason, never silently applied to everyone.
9. **Terminal Safe Mode (22d)**: "Safe Mode" here means XploBox blocks config-changing commands until you turn it off, not RouterOS's own Safe Mode (which needs an interactive session). The UI names it "Read-only mode" to avoid confusion with RouterOS Safe Mode, and the fake "safe-mode 60s" pill is removed (17).
10. **AI providers (21a)**: Gemini, Groq, OpenRouter, Vercel AI Gateway and Ollama all offer OpenAI-compatible chat endpoints, so one OpenAI-compatible client covers every option, with a per-provider base URL. Shapes are checked against each provider's docs at build time and noted in `docs/AI.md`.
11. **AI key storage (21a)**: on Windows, DPAPI through the built-in PowerShell `ConvertTo-SecureString`/`ConvertFrom-SecureString` (no native module, so it works inside the SEA exe). Elsewhere, AES-256-GCM with a key file readable only by the user. The threat model is written honestly: this protects against copying the file elsewhere, not against software running as the same user.
12. **AI read-only context (21b)**: providers' free tiers differ in tool-calling support, so v1 doesn't depend on it. The server chooses the relevant read-only data by topic, redacts it, and the model must answer with a JSON plan of allowlisted operations that the server validates. Anything else is refused whole.
13. **Windows exe (20a)**: Node SEA with esbuild, built and smoke-tested on `windows-latest` in CI. Locally I build and smoke-test the *Linux* SEA from the same bundle (same asset strategy), including an SSH login to the mock router *from the built binary*. The Windows exe can only be proven in CI.
14. **Restored files**: `chats/`, `project/`, `QUICKSTART.md`, `SETUP.md` were restored (see Baseline). The "only these named files" rule is applied to my own earlier deletions too.

## Acceptance tests added to the original

- **Item 1:** a test starts the server without `HOST` and asserts it listens on 127.0.0.1. Others: `/api/discover` returns 401 from a non-loopback address; `/api/health` has no `version`; a WebSocket with `?sessionId=` is closed; a WebSocket authenticating in its first message works.
- **Item 3:** a unit test asserts each service pattern matches its own domains (`www.youtube.com`, `i.ytimg.com`) and does not match unrelated ones (`fbi.gov`, `snapdragon.com`, `tiny.co`, `notyoutube.com`).
- **Item 12:** an injection test for each field class (id, name, address, port, free text) checks that `router.log` never contains a second command.
- **Item 13:** the mock router can be told to fail a menu, and tests assert an HTTP 500 with the router's message for each mutating endpoint family.
- **Item 14:** a test asserts that apply is refused when the session's source address is not in `allowed_ips`, and that removing the last allowed IP is refused.
