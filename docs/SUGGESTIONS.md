# Suggestions (Step 0, 21 Dec 2026)

Ranked by impact against effort. **In scope** items are being done in this round. **Owner decision** items are *not* executed: a suggestion is never permission.

## A. In scope (applied this round)

| # | Problem | Proposed change | Risk | How to test |
|---|---|---|---|---|
| A1 | Default bind `0.0.0.0` exposes the router password over plain HTTP to the whole LAN | Default `127.0.0.1`; LAN only with `--lan` / `HOST=0.0.0.0` plus a printed warning | Phone access stops working until LAN mode is enabled. The installers ask, and the README explains | API test: server started without `HOST` listens on loopback only |
| A2 | Ids from the client go straight into `numbers=` (command injection) | `.id`-only ids (`^\*[0-9A-F]+$`), deletes by id | The UI must pass the new `id` field (it does after this round) | Injection test per field class |
| A3 | 21 mutating endpoints report success on router errors | Central `mustOk(conn, cmd)` that throws `RouterError`; handlers return 500 with the router's message (command text omitted) | Some screens that showed false success now show errors. That is intended | Mock router failure-injection tests |
| A4 | Shortened L7 patterns match unrelated traffic | Full-domain anchored patterns, built and tested by `buildL7Regexp()` | Fewer matches. That is the intent | Unit test against unrelated domains |
| A5 | Open DNS resolver risk | `allow-remote-requests` only alongside a WAN UDP+TCP 53 input drop; never an unscoped redirect | None on a correctly configured router | Mock test asserts the command order |
| A6 | Backups made with `dont-encrypt=yes` | Removed; user backups take a password; download endpoint | A user who forgets the password can't restore (warned in the UI) | Mock test asserts `password=` and no `dont-encrypt` |
| A7 | No host-key pinning | TOFU pin file in the data folder, re-accept flow | First login needs one more click | API test with a changed mock key |
| A8 | Multi-WAN partial success | Plan + rollback, ROS6/ROS7 syntax by detected version | Live behaviour can't be proven without two WAN links | Mock tests; since 2.3.0 also on MikroTik's virtual router |
| A9 | Fake UI (safe mode, PCQ, backup destinations…) | Removed or wired up, item by item (see report) | Fewer visible options | e2e walks every screen |
| A10 | Version shown in several places | One `APP_VERSION` from `package.json`, sent to the UI after login only | — | grep |

## B. Owner decision (NOT executed)

| # | Suggestion | Why it needs the owner | Impact / effort |
|---|---|---|---|
| B1 | **Delete `chats/` and `project/`** (1.9 MB of old design chats and prototypes; nothing references them) | The prompt says owner approval is pending | Low / trivial |
| B2 | **Delete `QUICKSTART.md` and `SETUP.md`** (superseded by README; marked "Outdated") | Not in item 8's list | Low / trivial |
| B3 | **`main` already contains `191a66f`** (merged on the previous instruction, before this prompt). Options: leave it, or merge this branch once reviewed | Merging is forbidden this round | — |
| B4 | **Rename the GitHub repo to `XploBox`**. The README clone URL already assumes it, and GitHub redirects the old name | Forbidden this round; the proxy also refuses settings writes | Medium / trivial |
| B5 | **LICENSE: confirm MIT.** `LICENSE` added as MIT because `package.json` already said MIT. If XploBox will be sold as closed source, change it before any public release: MIT lets anyone resell it | Licensing/money | High / trivial |
| B6 | **Code signing** for `XploBox.exe` (about $100–400/year for an OV cert; Azure Trusted Signing about $10/month) to remove SmartScreen warnings | Money | High for selling / low |
| B7 | **Done in 2.8.0, without a new package** (`lib/self-cert.js`). **Built-in self-signed certificate generation** (would need `node-forge`, about 1.6 MB, or `selfsigned`) | New dependency | Medium / low |
| B8 | **Move the frontend off the single 7,000-line JSX file** (Vite + modules) | Architecture change | Medium / high |
| B9 | **AI tool-calling (function calling)** instead of plan-from-JSON once providers are stable | Architecture | Medium / medium |
| B10 | **Electron/Tauri tray app**. Not needed for a window of its own any more (B19). It would add a tray icon and about 100 MB (Electron), and a browser inside XploBox that must be updated for every security hole; Edge updates itself | Runtime change, forbidden | — |
| B11 | **Multi-router dashboard** (several routers at once) | New feature | High / high |
| B12 | **Telemetry/crash reporting** | Privacy decision; currently none, keep it that way unless the owner decides otherwise | — |
| B13 | **Pricing/licensing keys for selling** | Money | — |
| B15 | **Done in 2.5.0: only the ports of the internet lines.** **Interface-watchdog recipe**: it disables and re-enables every enabled Ethernet port that isn't running, every minute. A port with nothing plugged in is "not running", so it flaps empty ports and writes a log line each minute. Suggest: limit it to ports the owner picks (or to the WAN list) | Changes what an existing recipe does on routers that already run it | Low / low |
| B16 | **Daily-backup recipe** now writes `/export` (no secrets) instead of a binary backup, because an unattended binary backup would need the router password stored in a script on the router. If the owner wants binary backups on a schedule, that needs a decision on where the password lives | Security trade-off | Medium / low |
| B17 | **`XPLOBOX_API_RATE_LIMIT`** (default 600 requests/minute per IP, minimum 60) exists so the test suite can raise it. Document it as a support-only setting, or keep it undocumented | Docs wording | Low / trivial |
| B18 | **New build-only packages** (not in the product, not installed for users): `esbuild` 0.28.2 (MIT, about 12 MB installed) and `resedit` 3.1.1 (MIT, 0.2 MB) for the icon and version details. Both exact versions. Injecting into `node.exe` uses Node's own `--build-sea`, so the old `postject` package isn't needed | Listed because the prompt asks for every new dependency | — |
| B19 | **Done in 2.6.0, asked for by the owner: a window of its own, drawn by Edge or Chrome, without a tray icon.** **No console window** for the Windows program (a small tray icon instead). Today the window is the honest "it's running" sign, but clicking into its text can pause XploBox until you press Esc: Windows stops a program's output while text is selected | Needs a native helper or B10 | Medium / medium |
| B20 | **Publish releases** from the `v*` tag build (upload the two files and checksums) | Publishing is the owner's decision | High / low |
| B21 | **ssh2 2.0.0** came out on 18 Dec 2026. Stay on 1.17.0 until it has been in use for some weeks: every router login depends on it | New major version | Medium / low |
| B22 | **Babel 8** builds the page correctly, but it brings 39 more packages (6 MB) into every install, for no gain on this page. 7.x has none and is still updated | More packages to keep safe | Low / trivial |
| B23 | **React 19** no longer ships ready-made browser files, so it needs a bundler step. 18.3.1 has no known vulnerability | Build change | Low / medium |
| B24 | **Partly done in 2.5.0: a line is switched off only after two lost pings in a row.** **Multi-WAN health check** switches a line off after one unanswered ping (RouterOS netwatch). "Internet per PC" uses the router's own route check instead, which needs two. Moving load balancing to the same method would make it calmer, and would also follow a provider's new gateway address | Changes a working feature on live routers | Medium / medium |
| B25 | **AI assistant and internet lines**: the AI can't change them. Allowing it is possible with the same approve step | A wrong choice cuts a PC's internet | Low / low |
| B26 | **A native Urdu speaker reads `languages/ur.json`** (about 1350 texts, written by an AI) | Needs a person | High for Urdu users / low |
| B27 | **Remove four server calls the page no longer uses** (`getMasquerade`, `toggleMasquerade`, `portForward`, `removeHotspotUser` in `API`) | "Never delete working code" | Low / trivial |
| B28 | **Restore a copy from the settings history** with one click. Today it only compares: an `/export` can't simply be loaded over a running configuration, a backup can | Risk of a half-loaded configuration | Medium / high |
| B29 | **Delete 17 old pictures in `screenshots/`** (4 MB, from version 0.4; no page shows them). The 12 the README shows are new and made by `npm run pictures` | "Never delete" without your word | Low / trivial |
| B30 | **Say it when the other office refuses every tunnel**: today the VPN screen only says that it does not answer. The router's log knows the difference, and the page could name the remedy | None | Low / low |
| B31 | **Done in 2.8.0, not yet seen on real Wi-Fi (see D).** **Change the Wi-Fi name and password in XploBox.** Today the search leads to a help text with the steps. Many MikroTiks have Wi-Fi in one of three different systems (`wireless`, `wifi`, CAPsMAN) | The virtual router has no Wi-Fi, so it can't be tested without real hardware | High / medium |
| B32 | **The rest of the help in Urdu**: titles, short answers and the most important steps are translated, the other steps, error texts and commands are English | Needs a person to read it, see B26 | High for Urdu users / medium |
| B33 | **Guest Wi-Fi with one button**: a second network name for visitors, kept apart from your devices. Today the guest network uses a port of the router | Needs a MikroTik with real Wi-Fi to test | High for homes and shops / medium |
| B34 | **The one-line install takes the newest published release** instead of the newest `main`, and compares its checksum. Needs releases that are published every time | Whoever can change `main` changes what people install | Medium / low |
| B35 | **A weekly summary by Telegram**: how often each line failed, who used most, what changed on the router | More messages; off by default | Medium / low |
| B36 | **Report the hanging MAC service to MikroTik** (RouterOS 7.16.2 and 7.25.3: after some hundred logins by MAC address in a few minutes, its `telnet` process takes the whole processor and answers nobody until a restart; SSH and WinBox by IP go on). `test/chr/maclogin.js` shows it | Needs your MikroTik account | Low / trivial |
| B37 | **Your own certificate authority**: put one certificate on each phone once, and the warning is gone for good, also after a new certificate | One more secret key on the computer | Low / medium |
| B38 | **Bills for internet customers**: a date until which each customer paid, a reminder, and an automatic pause | Needs your word on how you want to bill | High for providers / medium |
| B39 | **RADIUS** (one list of customers for several routers) | Needs a RADIUS server | Medium / high |

## C. Items stopped with evidence (rule 5)

| Item | What was asked | Why it's not done exactly as written | What was done instead |
|---|---|---|---|
| 1 | `/api/discover` requires a session | It would break "Find my MikroTik" on the login screen, the only place it's used: there is no session before login | Session **or** loopback client. From the LAN without a session: 401 |
| 1 | Generated self-signed HTTPS | Node has no X.509 builder without a new dependency (see B7) | Cert/key paths supported; `openssl` one-liner in the README |
| 10 | api-ssl | RouterOS 6 api-ssl without a cert needs ADH ciphers; OpenSSL 3 in Node 20+ refuses them | api-ssl with a router certificate; otherwise the UI recommends SSH. RouterOS 6 path is UNVERIFIED-NEEDS-ROUTER |
| 14 | "Real brute-force counting" via firewall | RouterOS can only count *new connections*, not failed logins, in the firewall. Staged address lists (stage1→stage2→blacklist) are the standard RouterOS method and are what's built | Staged lists, named "repeated connection attempts" in the UI, not "failed logins" |
| 14 | Brute-force rules on the restricted ports | On a restricted port every address that isn't allowed is already dropped, so counting attempts there does nothing (the old ruleset did exactly that) | Staged lists only on login ports left open (SSH, Winbox, API, API-SSL). Not on HTTP/HTTPS: a browser opens many connections per page and would block itself |
| 16 | Every backup encrypted with a password prompt | Automatic safety backups happen without the user present | They use the session's router password (empty password: unencrypted, labelled). See IMPROVED-PROMPT.md §3 |
| 22d | "Safe Mode ON by default" | RouterOS Safe Mode needs a persistent interactive terminal (Ctrl+X), which XploBox's exec model doesn't have | XploBox "Read-only mode", on by default, blocks config-changing commands; named so it isn't confused with RouterOS Safe Mode |

## D. What is proven on real RouterOS, and what is not

Since 2.3.0 GitHub runs XploBox against MikroTik's virtual router (CHR) with a PC behind it, on RouterOS 7.25.3, 7.16.2 and 6.49.18 (`test/chr/`). Proven there: login by SSH, API and **MAC address**; Quick Setup on a blank router; every screen; pause; bedtime at its real start time; website and service blocking; line failure, backup line, return and the alerts; load balancing on and off; guest network; data use (compared with a known download); speed test; safe undo, also when locked out; and RouterOS accepting every other change. Since 2.7.0 also: the check before a change says the right thing and changes nothing, a good change is kept and a bad one taken back without a click, and "Internet not working?" finds and repairs six faults.

Since 2.4.0 a second lab has **two** routers with three lines and a real IPsec tunnel (IKEv1 with a shared key) between them. Proven there, on the same three versions: every other feature leaves the tunnel working; the router moves the VPN to the next line when a line is cut, when the other office can't be reached and when all lines were gone; switching by hand and in WinBox; the return at night; the test of all tunnels; taking over from a hand-made script; and removal without a trace.

Since 2.9.0 a second "PC" in the lab is a guest or an internet customer. Proven there, on the same three versions: a speed limit counts the traffic of its device although FastTrack is on, and stands before a wider limit; a visitor gets no internet before the login page, a voucher opens it, and a paused voucher closes it; a PPPoE customer dials in, gets internet, reaches neither the router's login nor the home network, and can be paused and let in again; afterwards the router is as it was. Not proven: how exactly the speed is held under full load, many customers at the same time, and the page a phone opens by itself on a Wi-Fi with a login page.

A virtual router has no Wi-Fi, no LTE and no MikroTik hardware. Not proven yet:

### UNVERIFIED-NEEDS-ROUTER

| Item | What can't be proven without real hardware |
|---|---|
| 10 | API-SSL with a real router certificate (RouterOS 6 without one needs ADH) |
| 12 | `:put [find]` order matches `print` order on menus the virtual router test does not use (the code only pairs them when the counts match) |
| 12 | What the automation recipes do when their moment comes (RouterOS accepts all of them; only adding and removing is tested) |
| 14 | The address the router sees XploBox on is the socket's local address: behind NAT between XploBox and the router it differs, and the allowed-list check would check the wrong address (the liveness check and undo timer still apply) |
| 16 | Loading a backup from the Backup screen: its "[y/N]" answer is read from stdin (loading by the router's own timer is proven) |
| 16 | Download uses SFTP on the router's SSH service; on models whose files live under `flash/` the listed path is used as-is |
| 16 | `password=` on `/system backup save` encrypts on RouterOS 6.43+ and 7 (aes-sha256); older 6.x used RC4 |
| 22 | Live output of `/ping`, `/tool torch`, `/log print follow` and `monitor` over SSH exec without a terminal (torch may redraw or stay silent) |
| 22 | Stop: SSH `INT` signal, then closing the channel, ends the command on the router |
| 22 | Several lines sent as one SSH exec run in order, and a menu line such as `/ip address` applies to the next lines |
| 22 | `/system reboot`, `shutdown`, `reset-configuration` read their y/N answer from stdin (or don't ask) over SSH exec |
| 22 | Command tree and guide were written from RouterOS documentation knowledge, not checked against a live RouterOS 6 and 7 console |
| 21 | A live request to each AI service with a real key (needs the owner's own free key): address, streaming, token count, error texts, default model names |
| 21 | How well small free models follow the plan format. A wrong format is refused, never guessed |
| 21 | Windows key protection (DPAPI) runs only on Windows: covered by the Windows CI job, not by a local run |
| 21 | `/export hide-sensitive` on RouterOS 6 and plain `/export` on 7 leave out every password (Wi-Fi, PPP, WireGuard) |
| Office VPN | IKEv2, certificates, and another make of router in the other office. The lab uses RouterOS on both sides, IKEv1 and a shared key |
| Office VPN | Lines that get their address by DHCP or PPPoE (the script reads the current gateway of a DHCP line; the lab has fixed addresses) |
| Office VPN | Lines behind the provider's NAT (tunnel through UDP 4500), and speed with IPsec on real hardware |
| Lines | How failover behaves with a real provider's slow or half-working line (a line that stops completely is proven) |
| Lines | The DHCP client script (`$bound`, `$"gateway-address"`) moving the probe route when the provider changes its gateway |
| Lines | Accept rules before FastTrack really keep marked connections out of it, for LAN devices and VPN users; speed on an RB5009 with FastTrack bypassed for those devices |
| Lines | An IPsec, L2TP or WireGuard tunnel re-establishing through the backup line, and IPsec policies matching after the route mark |
| MAC | A command line longer than 511 columns, and lists of hundreds of lines, over the MAC console of a real router |
| MAC | Broadcasts from Windows with several network cards, Wi-Fi access points that isolate clients, and the Windows Firewall question |
| MAC | A router without an address showing up in "Find my MikroTik" (it is expected to announce itself from 0.0.0.0) |
| Read | Exact text of `print terse` for Wi-Fi (`configuration.ssid`, `.ssid`), WireGuard counters and `/log print` on each RouterOS version (several forms are accepted) |
| Wi-Fi | Changing name and password on a real radio: how long it is off, whether phones come back, and access points managed by the router (CAPsMAN). The virtual router has these menus (new driver on 7, old one on 6.49) but no radio; there the commands, the special characters and the change by the router itself are proven |
| Remote access | A phone that connects from outside, and the fixed name of MikroTik's cloud: the virtual routers have no internet address of their own |
| 20 | How SmartScreen and antivirus programs react to the unsigned files on a normal Windows 10/11 PC; the uninstaller's question about deleting settings (CI can only test the silent path) |
