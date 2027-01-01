# Changelog

## 2.9.0 (1 Jan 2027)

### New
- **Internet customers (PPPoE server).** Choose a port and press one button: XploBox makes the server, the addresses and the rules. Make speed packages and add customers with a name, a password and a note. Pause a customer who did not pay: the internet stops at once, and **Resume** brings it back. Change the package, disconnect, search, and see who is online and for how long. The port you choose leaves your home network, so customers get internet only, not your own devices and not the login of the router. **Remove server** gives the port back.
- **Login page with vouchers (hotspot).** One button puts a login page on the guest network. Make up to 100 vouchers at once with a time, an amount of data and a speed, and print them on cards to cut out. It runs only on the guest network, so it can not lock you out.
- **Speed limits**, new screen: change and pause a limit, see the speed right now and how much has passed, and limits that come from a package.
- **Equal share for everybody**: one button, and one big download no longer slows down all others.
- All of this has **Undo**, the check before a change, and its own right for logins with limits. It works for every router in **My routers** separately.
- Three new help texts and about 200 new Urdu texts.

### Fixed
- **Speed limits did nothing on routers with FastTrack.** FastTrack is switched on in MikroTik's standard settings, and its traffic goes around every limit. XploBox keeps the limited devices out of it now; all others stay fast. For limits made earlier, the screen shows a warning and a button.
- The old screen had download and upload of the passed data the wrong way round, and on a real router it showed no passed data at all. The number of blocked packets had the same fault.
- **A second limit for the same device did nothing**, because the router uses only the first one that fits. XploBox says so now and refuses it. A limit for one device goes in front of a limit for the whole network by itself, and the screen shows limits without effect that were made elsewhere.
- **The warning before you cut yourself off could be missing** when the router still had an old entry about the port of your computer. XploBox now says that it is not sure, for ports, the guest network and the PPPoE server.
- A limit can have any name, also with spaces, like "Ali's PC".
- A secret that stands twice in a command (the code of a voucher is its name and its password) is hidden in both places in **What changed**.

### Good to know
- A package that changes counts for a customer from the next login. Give a customer another package, and XploBox reconnects that customer at once.
- MikroTik allows a number of PPPoE customers and hotspot visitors at the same time that depends on the licence of the router (level 4, in most home and office models: 200 each).
- The time of a voucher counts only while the visitor is online.

## 2.8.0 (1 Jan 2027)

### New
- **Install or update with one click or one line.** The installer looks for an earlier XploBox first, keeps its settings, port and automatic start, and says what it will do: install, update or install again. On Linux and macOS the old version runs until the new one is ready and comes back if the new one does not start.
- **Wi-Fi screen**: change the name and the password with one button, show the QR code for phones, and see who is connected and how good the signal is. It knows the old and the new Wi-Fi menus of RouterOS and access points managed by the router. If you use this Wi-Fi yourself, the router makes the change on its own and takes it back when nobody returns.
- **Remote access with one button**: give the device a name, scan the code with the phone, ready. XploBox makes the tunnel, the keys and a free address. Does your provider change your address? **Use a fixed name** switches on MikroTik's free name for your router.
- **What a login may do**: make a login that may only look, or only change some areas, such as devices and blocked sites. Also: groups in plain words, own groups, switch a login off, and allow it only from some addresses. XploBox never lets you lock yourself out.
- **Phones and other computers, encrypted**: one switch in Settings, a QR code, and nobody on the network can read the password. You can let other devices *only look*.
- **Who is logged in**: see the open logins and end one of them, or all others. XploBox can log out by itself when nobody uses it.
- **More settings, all at once without "Save"**: colours, text size, how often screens refresh, how long the router waits before it takes a change back, your own favourites on top of the menu, what the home screen shows. Save all settings to a file, load them on another computer, or reset them.
- **The search forgives typing errors**, finds devices, rules, open ports, logins and settings by name, and can pause a device or block an app directly.
- **Look for a new version** in Settings → About. Only when you press it.

### Better
- All screens have the same heading, tables are as high as their rows, and Simple mode uses everyday words.
- The page is a quarter smaller on its way to the browser, and the browser keeps it until XploBox changes.
- Newest packages and Node. No package with a known security hole. XploBox from source now needs Node.js 22.18 or newer.
- More than 300 new Urdu texts.

### Fixed
- On the newest RouterOS, **Fix access** could not switch SSH on while somebody was connected by SSH, and Quick Setup and **Fix all** could leave telnet on. That RouterOS lists open connections as services with the same name.
- **Windows, from source**: every run of `install.bat` copied old NetForge settings over newer XploBox settings. Automatic start kept starting the old folder after an update from a new one. The Windows Firewall kept the old port after a change. And `install.bat` said "ready" when XploBox did not start, and reported success to other programs when it had refused to go back to an older version.
- Taking a right away from an own group of logins did nothing on the router.
- On RouterOS 6 some lists were asked for in a way it refuses.
- `start.sh` and `start.bat` said "did not start" when XploBox uses a certificate of its owner.
- A request that was still running while somebody logged out ended with a server error.
- A new WireGuard device could be added to a tunnel that leads to a VPN provider or to another office. XploBox now uses a tunnel for devices, and makes one if there is none.

### Good to know
- What a login may do in XploBox is a rule of XploBox. WinBox does not know it: there, the group of the login counts.
- Changing the Wi-Fi is tested on MikroTik's virtual router, which has the settings but no radio. It is not yet tested on a MikroTik with real Wi-Fi.
- Each phone warns once about the certificate, because XploBox made it itself. Its fingerprint is in Settings.

## 2.7.0 (29 Dec 2026)

### New
- **One click for every change.** XploBox checks a change first, with fixed rules, without internet and without AI. A safe change is made at once. If it can cut you off, stop the internet or break the VPN, XploBox says so in plain words and asks once. No more typed words, and no "Are you sure?" for harmless things.
- **Undo button** after changes that have an exact opposite, for an hour.
- **A change that works stays by itself.** You no longer have to press "Keep the change". If it breaks your connection or the internet, the router takes it back.
- **Internet not working?** looks at seven things between your provider and your device, shows the first one that is wrong, and repairs it with one button where it can.
- **Built-in help**: about 225 short texts about problems, steps, error messages, words and commands. No internet needed, also on the login page. Below an error you find **What does this mean?**
- **One search box** (Ctrl+K) for tasks, screens, devices, help and error messages.
- **Fix all** on the home screen: every problem that needs no question, with a backup first.
- **AI on your own computer with one click**: XploBox finds Ollama, downloads a model that fits the computer and switches it on.
- **Explain with AI** in a warning, only when you ask. Only the text of the warning is sent.
- The AI helper knows the built-in help and links to it. Without an AI, its screen answers from the help.
- More than 500 new Urdu texts. Some steps in the help are still English.

### Fixed
- The office VPN could lose its timer on a busy router while its settings were changed.
- Undo of a new route did nothing on RouterOS 6. It works now, and Undo never says "Undone" when there was nothing left to undo.
- The newest RouterOS prints every DNS server on its own line. XploBox saw only the first one, and Undo of a DNS change lost the others.
- A device without a lease that changed its address could be treated under its old address.
- Load balancing could not be changed or removed any more when the router said "no such item" about its own route. XploBox looks again now, and says when only a restart of the router helps (seen once, on RouterOS 7.16.2 after a hang).
- Ollama silently lost the start of long questions.

## 2.6.1 (26 Dec 2026)

### Fixed
- **Updating with `XploBox-Setup.exe` could close another program**, if that program was reading `XploBox.exe` at that moment (for example a virus scanner or a backup). This was so since 2.0.0. Setup now stops only XploBox and waits until the file is free. If it stays in use, Setup says so and changes nothing.
- `XploBox --stop` can no longer end another program that got the process number of the XploBox that just ended.

## 2.6.0 (25 Dec 2026)

### New
- **The Windows program opens in its own window, like WinBox**: no black console window, no address bar, no browser tabs. This is the same for the portable `XploBox.exe` and the installed one. The window is drawn by Microsoft Edge, which Windows 10 and 11 already have, so the program did not get bigger.
- **Closing the window stops XploBox.** It goes on without a window only when somebody needs it: "Keep watching after I log out" is on, a page is open in another browser or on a phone, or Windows started it at sign-in.
- **Stop XploBox** in Settings → About · Help, and a clear page when it was stopped.
- The title of the window shows the router's address, so several windows are easy to tell apart.
- `XploBox.exe --browser` opens it in your normal browser, as before.

### Good to know
- The window has its own memory: choose the language and theme once more, and the list of recent routers starts empty.
- If XploBox can't start, a small window says why.

## 2.5.1 (24 Dec 2026)

### Fixed
- **Login by MAC address: a second try by itself.** Under load a router can go silent in the middle of a login (5 times in about 80,000 logins in the test). XploBox notices after 7 seconds and logs in again with a new connection; until now you waited 20 seconds and got an error. A wrong password is still sent only once.

## 2.5.0 (24 Dec 2026)

### New
- **Settings history** (Backup screen): XploBox keeps one copy of the router's settings a day as text on this computer, without passwords, and shows what changed between two days. A copy is also made before every bigger change.
- **Alert when the router restarted.** The alerts for a busy processor and full memory now also work without an open page, wait for three checks in a row, and say when it is over.
- **Problem report** (Settings → About · Help): version, router model and the last errors, without addresses and passwords. It is not sent anywhere; you read it and decide who gets it.
- **Switch off or remove a WireGuard device**, for example a lost phone. Until now that needed WinBox.
- **New password** for every router account, also your own, on the Users screen.
- The menu is grouped: Internet, Devices, Protection, Network, Router.
- New screens for **scripts, IP addresses, routes, NAT and VLANs**. NAT rules are described in words, and rules the router made itself can't be removed by mistake.
- Everything works with the keyboard, and every screen is measured for contrast, text size and button size on a phone, a tablet and a desktop.

### Faster and calmer
- The page is 5 times smaller to load, and it no longer uses Google Fonts: it loads nothing from the internet.
- Live screens only ask the router for what you are looking at, wait for a slow router, and slow down in the background. The connection to the page comes back by itself.
- DNS, Logs, Wi-Fi and Speed limits no longer flash empty every few seconds.

### Safer
- **Stopping XploBox** (Ctrl+C, `stop`, a service or Docker) lets a change that is being made finish first. A half-applied Quick Setup because the computer restarted can't happen that way any more.
- Files are written completely or not at all; a damaged file is kept beside the new one.
- Errors of XploBox itself are written to `errors.log`, without secrets.
- Docker and the Linux service run with fewer rights.

### Fixed
- **The QR code of a WireGuard device never appeared.**
- Every WireGuard device was shown as active and connected, also one that never connected. The VPN screen now shows when each device was last in contact.
- Removing an L2TP or PPTP user left them connected until they hung up. The connection now ends at once.
- **Adding a route failed** with the values the form starts with.
- **Load balancing switched a line off after a single lost ping.** It now needs two in a row.
- **After a restart of a RouterOS 7 router, a dead line was not noticed for 5 minutes**, so there was no internet although a second line worked. It is checked after 30 seconds now. If you set up load balancing with an older version: open **WAN & Load Balance**, choose the same settings again and press **Apply** to get both.
- A router that was switched off or restarting locked you out of XploBox for 15 minutes, as if you had typed wrong passwords.
- The NAT form could make a rule that sends every website to the router itself. Such rules are refused now.
- The DNS screen could overwrite what you were typing.
- Ready-made scripts that could never work were repaired or removed, and the "restart a dead port" task no longer restarts ports with nothing plugged in.
- Failures that left a screen empty without a word now show a message.
- A login by MAC address could fail with "The MAC connection to the router was lost", about once in thousands of logins: XploBox had picked the number of a connection the router was still closing.

## 2.4.0 (23 Dec 2026)

### New
- **Office VPN with automatic backup**: an IPsec link between two offices gets one tunnel per internet line. The router checks the other office and moves to the next tunnel by itself, also while XploBox is closed. Set-up with a preview, a test of every tunnel, switching by hand, a return to the first line at night, and a history. **Remove** puts everything back.
- It takes over from a switching script you made yourself (yours is switched off, not deleted) and says when such a script can never work, because its timer lacks the `policy` right.
- **Add a tunnel**: one more IPsec tunnel with the settings of one that works.
- Alerts when the VPN to another office fails, switches or works again.
- **Tests with two real RouterOS routers** joined by three internet lines and an IPsec tunnel; the lines are really cut.

### Fixed (on a router with an IPsec office VPN)
- **Internet sharing (NAT) that XploBox added broke the VPN**: the sender address of VPN traffic was changed. This happened with Quick Setup, load balancing and Internet per PC. The home screen now also finds and repairs such a rule made by somebody else.
- **The recommended protection blocked the other office** completely.
- **Load balancing sent traffic for the other office to the internet** instead of into the tunnel.
- **Choosing a line for a tunnel did nothing** when the router already had a route to the same address. Your route is now switched off while the choice is active, and comes back afterwards.
- A tunnel that is tied to one internet line can't get another line any more; the page says why.
- **Quick Setup stopped halfway** when the fixed internet address was already on the router.
- Switching internet sharing on no longer switches on rules that you had switched off, when sharing is on already.
- With an API login, scripts made by XploBox and log lines could not be looked up.

## 2.3.0 (23 Dec 2026)

### New
- **Safe undo**: after a risky change the router puts the old settings back by itself unless you press **Keep the change** within 5 minutes. It also works when the change locked you out. You can start it by hand before working in the Terminal or WinBox.
- **Internet quality**: failures, response time, lost packets and speed of each internet line, for a day, a week or a month.
- **Alerts** by Telegram or webhook when a line fails, switches to the backup or comes back, when an unknown device joins, and when a device reaches its data limit. XploBox can keep watching after you log out.
- **Data use** per device by day and month, with an optional monthly limit (tell me, or pause the device).
- **Bedtime** per device: no internet between two times on the days you choose, done by the router itself.
- **Several routers** in one window.
- **Urdu** for the everyday screens, right to left. More languages can be added as one file.
- **What changed**: the exact RouterOS commands behind every button, with passwords hidden. They can also open in a small window after every button.
- **Find a screen** (Ctrl+K) in the menu.
- **Tests on real RouterOS**: every change is now also tested on MikroTik's virtual router, with RouterOS 7 (newest and 7.16.2) and 6.49.18.

### Fixed (found on real RouterOS)
- **Over SSH** the dashboard showed 0 % processor and memory and no version, and the DNS servers and update information stayed empty.
- **On RouterOS 6 the exported settings contained passwords and VPN keys.** They are left out now, as on RouterOS 7.
- **Quick Setup stopped halfway on a blank router** (no home bridge yet).
- **Blocking websites and services by DNS** was refused by every RouterOS version.
- Running a **script** failed with an API login.
- The old "internet down" alert never came.
- Dynamic routes, data counters, open connections, ping results and DHCP client scripts were misread on some versions.
- **A broken connection** (router restarted, cable out, this computer got a new address after Quick Setup) is noticed and made again. With an API login every screen used to wait 25 seconds and fail until you logged in again.
- **Load balancing and changing a device's line** failed after line checks were switched on: XploBox read its own script as the line's gateway.
- **Pause** also ends a connection that was opened a moment before.
- On a router without Wi-Fi, XploBox filled the router's log with error lines.
- A comment on the router that looks like a setting (for example ` name=x`) was read as one.
- **Connecting by MAC address sometimes refused the right password** ("Wrong username or password"): about 1 login in 128 by chance, every time for about 1 user in 256, and every time for a user to whom RouterOS still had old "login failure" warnings to show.
- With an API login, a button pressed just after the connection broke could fail with "The connection to the router was closed". XploBox now connects again first.
- The speed test failed on a very slow line, or when the test server broke the connection once.
- Creating WireGuard on RouterOS 6 now says that it needs RouterOS 7.
- Logging in to a router that is still starting waited 30 seconds; it now says so at once.

### Fixed
- One broken screen no longer blanks the whole window.
- Untrue texts about a schedule under "Devices → Pause".
- The menu said "full access" for every user, also one who may only read. It now shows the router's address.
- Only the login that started a script can read its output.

## 2.2.0 (22 Dec 2026)

### New
- **Connect by MAC address**, like WinBox: for a MikroTik without an IP address, or one that blocks you. All screens work. The session is not encrypted, and XploBox says so. Tried on MikroTik's virtual router since 2.3.0.
- **Fix access**: shows why the normal login fails and repairs it (IP address, SSH, firewall), with every command shown first.
- **Find my MikroTik** searches on all network cards and also lists routers without an IP address.

### Fixed
- On a phone, a new screen starts at its top.
- Settings showed "SSH" as the connection method for API-SSL logins.

## 2.1.0 (22 Dec 2026)

### New
- **Internet per PC**: choose the internet line and the backup line for every PC with one click. Also for VPN users, whole VPN pools, WireGuard devices and tunnels this router builds (IPsec, L2TP, SSTP, OpenVPN, PPTP, WireGuard, GRE, IPIP, EoIP). Works on RouterOS 6 and 7. Failover has not been tried on a real router yet.
- Internet lines can have a name.
- The WAN screen and dashboard show the real traffic of each line (it always said 0 %).

### Fixed
- **Port forwards** could not be created from the Port Forwards screen: the page and the server used different names. UDP and "tcp+udp" now work.
- **Multi-WAN with FastTrack** (on in MikroTik's default firewall): balanced connections jumped back to the main line. They are now kept out of FastTrack. A line without internet is also no longer used as another line's backup.
- **Pause internet, guest network and other "first" rules** could be refused on a router with FastTrack.
- **API logins**: Reserve address did nothing; removing or pausing a scheduled task, changing a user's password and removing a VPN user failed; ping and traceroute came back empty; VPN servers always showed as off; exporting settings returned nothing and said OK (it now explains that it needs SSH). Old-style logins (before RouterOS 6.43) work again.
- **WireGuard** peers always said "never" for the last handshake. **Wi-Fi** names and client counts were empty on RouterOS 7. **Scripts** could be missing.
- **Internet traffic** was counted once per interface it passed, so two or three times.
- An internet line's old static route could hide the gateway its provider gives now.
- A lost connection no longer looks like an empty list.
- Hotspot and PPPoE users showed "Online" when they were not connected, and VPN users were labelled "pppoe".
- Removing something asked twice on seven screens.
- Phones: tables show a label with each value, and the DNS, WAN, port forward and home screens fit.

### Maintenance
- ESLint 10. New tests: page and server use the same fields; every screen and change gives the same result over SSH and API.

## 2.0.0 safety round (21 Dec 2026)

Item numbers
refer to the owner's prompt; details and evidence are in `docs/SUGGESTIONS.md`.

### Safety (P0)
- **1** XploBox listens on `127.0.0.1` by default. LAN access is opt-in (`--lan` /
  `HOST=0.0.0.0`) and prints a warning that the router password crosses the LAN in plain HTTP.
  WebSockets authenticate with their first message.
- **2** No built-in L2TP/IPsec secret; PPTP needs an explicit "I understand it's insecure".
- **3, 7** Website blocking uses full-domain Layer-7 patterns; DNS blocking never opens the
  router as a resolver to the internet.
- **4** WireGuard peers need a real public key; configs and QR codes only come from real keys.
- **5** Multi-WAN is a checked plan with rollback, for RouterOS 6 and 7 syntax.
- **6** Removed block scopes that did nothing ("specific group", "time schedule").
- **8** LICENSE (MIT, owner to confirm) and an honest README: what is stored, what is plain text, real tech stack. The stale guides it named were already removed in 2.0.0.
- **9** Every change the router refuses is reported as an error (no more false "Done").

### Reliability and honesty (P1)
- **10** SSH host keys are pinned on first use; a changed key needs explicit acceptance.
  api-ssl works with a router certificate.
- **11–12** Items are changed and removed by their RouterOS id, never by list position, and a
  stale id is refused instead of hitting the wrong item.
- **13** Screens show why data didn't load instead of silently staying empty.
- **14** Access control: typed confirmation, refuses to lock out the computer running
  XploBox, 3-minute automatic undo unless XploBox can still reach the router afterwards,
  repeated-attempt blocking only on login ports left open.
- **15** Alerts: only router admins can change them; webhooks can't target the computer
  itself or local addresses; the Telegram token is masked.
- **16** Backups are encrypted with a password you choose (or explicitly unencrypted), can be
  downloaded, and restore needs typing RESTORE after an automatic snapshot.
- **17** Removed buttons that only pretended (speed test, auto-disable); "Most active
  devices" and Safe search are real.
- **18** Sessions expire after 2 hours idle or 12 hours in total; logout and expiry close live
  connections and wipe the password from memory.
- **19** Automation recipes are named `xplobox-*`; old `nf-*` versions are detected on the
  router and can be replaced.

### AI assistant (optional)
- **21** Ask in plain language, or let it prepare a plan. Your own key for Gemini, Groq, OpenRouter, Vercel AI Gateway, Ollama or any OpenAI-compatible service, stored encrypted.
  Plans contain only existing XploBox operations. The exact commands are shown first, a copy of the settings is saved, each step is checked on the router, and it stops at the first problem.
  Passwords and keys are removed before anything is sent. Not tested with a live service yet.
- Turning the guest network off now reports an error when the router refuses part of it.

### Windows program
- **20** `XploBox.exe` (one file, nothing else needed) and `XploBox-Setup.exe` (current user only, no administrator rights). Double-click opens the browser; only this computer can connect; settings are in `%APPDATA%\XploBox`. Not code-signed, and not published as a release.
- A port that is already in use gives a clear message instead of a crash.

### Found in the final self-audit
- **RouterOS update** went ahead and said "Installing" even when the safety backup had failed, or when the router refused. It now stops and asks first.
- **Health check → turn off unused services** said "Done" when the router refused. **Quick Setup** answered "OK" to the browser when a step failed, and could show "Settings saved" after a server error.
- **Guest network**: a failed start claimed "Nothing was left changed" without checking.
- New tests send hostile text to every field of every changing route, and make the router refuse every change.

### Terminal
- **22** Tab completion with live interface and list names, `?` help, a searchable command guide,
  the router's real name in the prompt, highlighting, saved history with Ctrl+R, favourites,
  live output with Stop, and a log you can save.
- Read-only mode is on after every login. Dangerous commands and pasted scripts are listed with
  their effect and need confirmation. The old check could be bypassed (`/system/reboot`,
  `:put [/system reboot]`); the new one parses the command.
- `audit.log` records what was run, without passwords.
- Every router action is faster: a 40 ms delay per command (TCP small-packet delay) is gone.
- Two automatic backups in the same second no longer get the same name.

### Correction to 2.0.0 below
- `chats/` and `project/` were restored in this round and are still in the repository,
  pending the owner's decision (`docs/SUGGESTIONS.md` B1).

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
