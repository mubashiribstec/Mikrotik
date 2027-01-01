<p align="center"><img src="assets/brand/xplobox-logo-master-1600.png" alt="XploBox logo" width="200" /></p>

# XploBox — Easy MikroTik Manager

XploBox is management software for MikroTik devices running RouterOS, like WinBox but easy. It connects to your MikroTik over SSH or the RouterOS API and changes the device's configuration for you. XploBox is not a router and does not route any traffic: your MikroTik does all of that. XploBox runs on your computer and you use it in a web browser on that computer (or, if you choose LAN mode, from your phone).

![Home screen with health check](screenshots/02-dashboard.jpg)

## What you can do

**Simple mode** shows only the everyday tasks, in plain language:

- **Quick Setup**: internet (automatic, PPPoE or fixed IP), home network, which port does what (with RB5009 port names), DNS and recommended protection in about 2 minutes. You see every change before it happens, and a backup is saved first.
- **Is everything OK?**: a health score on the home screen. It checks the internet connection, whether the router is open to the internet, unsafe login methods, an empty password, RouterOS updates and backups. Most problems have a one-click **Fix**, and **Fix all** repairs everything that needs no question, with a backup first.
- **Devices**: see who is connected, **pause internet** for one device, give devices a name, keep their address the same.
- **Internet per PC**: with two or more internet lines, choose for every PC which line it uses and which one takes over when that line fails. One click switches a PC to another line. The same works for VPN users, whole VPN pools, WireGuard devices and tunnels this router builds, such as IPsec. [How it works](#internet-per-pc-details).
- **Office VPN with automatic backup**: when two offices are linked by IPsec and this office has two or more internet lines, the router checks the other office and moves the VPN to the next line by itself. Set it up with a preview, test every tunnel, and switch by hand with one click. [How it works](#office-vpn-details).
- **Internet quality and alerts**: see how well each internet line worked in the last day, week or month, test its speed, and get a Telegram message (or webhook) when a line or an office VPN fails, switches to the backup or comes back, when the router restarts or is overloaded, or when an unknown device joins. [How it works](#alerts-quality-and-data-use-details).
- **Data use**: how much internet each device used today and this month, with an optional monthly limit that tells you or pauses the device.
- **Bedtime**: no internet for one device between two times, on the days you choose. The router does it, so it also works when XploBox is closed.
- **Settings history**: XploBox keeps a daily copy of the router's settings on this computer, without passwords, so "it worked yesterday" has an answer: you see exactly what changed since then.
- **Internet not working?**: one button looks at everything between your provider and your device: cable, address, internet, website names, sharing, addresses for your devices, and this device. It shows the first thing that is wrong and, where it can, a button that repairs it.
- **One click, with a check first**: XploBox checks a change before it makes it. A safe change is made at once. If it can cut you off or stop the internet, XploBox says so in plain words and asks once. Many changes have an **Undo** button afterwards. If a change breaks something, the router takes it back by itself. [How it works](#safe-undo-details).
- **One search box** (Ctrl+K, or the search button on a phone): type what you want ("block tiktok", "wifi password", a device's name, an error message) and go straight there.
- **Built-in help**: about 230 short texts about problems, steps, error messages, words and commands. They are part of XploBox, so they also work without internet and before you log in.
- **Several routers in one window**: stay logged in to all your MikroTiks and switch with one click.
- **English and Urdu** (Urdu for the everyday screens; not yet checked by a professional translator). Choose it on the login page or in Settings.
- **Connect by MAC address**: reach a MikroTik that has no IP address or that blocks you, like WinBox can, and get the normal login back with **Fix access**. [How it works](#connect-by-mac-address).
- **Guest network**: turn one port into a separate network for visitors (plug a Wi-Fi access point into it). Guests get internet but can't see your devices or the router settings. Turning it off puts everything back.
- **Wi-Fi**: change the name or the password with one button, show a QR code for phones, and see who is connected and how good the signal is.
- **Speed limits**: give a device, a network or a port its own speed, or switch on an equal share for everybody. The limits also hold on routers with FastTrack.
- **Login page with vouchers** (hotspot) on the guest network: make vouchers with a time, an amount of data and a speed, and print them as cards.
- **Internet customers** (PPPoE server): speed packages, customers with a name and a password, pause and resume, and who is online.
- **Remote access**: give your phone a name, scan the code, and reach your network from outside through an encrypted tunnel (WireGuard, RouterOS 7).
- **Logins with limits**: give a helper a login that may only look, or only pause devices and block sites.
- **Block sites and apps**: 9 ready-made services (YouTube, Facebook, TikTok, Netflix, Snapchat, adult sites, torrents, gambling, crypto mining) or any domain, and test whether a site is really blocked. Blocks apply to every device on the network.
- **Updates**: see whether a newer RouterOS is available and install it, with a backup first.

**Expert mode** adds everything else: interfaces, IP addresses, routes, DNS, NAT, VLANs, multi-WAN load balancing, firewall rules, WireGuard/L2TP/PPTP VPN, logs, scripts, scheduler, backups and config diff, users, port forwards, access control and a RouterOS terminal.

**The AI assistant** (optional) answers questions about your router and prepares changes from a sentence like "Block TikTok on office network". It shows every command first, and nothing runs until you approve. It also knows the built-in help. You bring your own key (Google Gemini has a free tier), or use **Ollama**, which runs on your own computer, free and without an account: XploBox finds it and downloads a fitting model with one click. What is sent, what is never sent, and what it can't do: [docs/AI.md](docs/AI.md).

**What changed** shows the exact RouterOS commands behind every button: what was sent, from which screen, and what the router refused. Switch on "Show the commands after every button" to see them in a small window as you work.

**The terminal** completes commands with Tab, explains them with `?`, and has a searchable guide. It starts in **read-only mode**: only commands that show information run, until you turn the mode off for that session. Dangerous commands (restart, reset, users, routes, firewall, services…) and pasted scripts are listed with their effect and run only after you confirm. This guards against mistakes, not against someone with your router password: what a login may do is decided by its RouterOS group. It is not the RouterOS *Safe Mode*. Everything run in the terminal is recorded in `audit.log` in the data folder, with passwords and keys replaced by `***`.

## Install

You need a computer on the same network as your MikroTik: Windows, Linux, macOS, or a Raspberry Pi.

Every installer **looks for an earlier XploBox first**. If there is one, it says which version it found, keeps your settings, port and automatic start, closes the running copy, and updates it. It asks before it puts an older version over a newer one.

### Windows: the ready-made program

> **Not published yet.** These files are built and tested automatically but there is no public release. Until there is one, use *Windows: from source* below, or, signed in to GitHub, open **Actions → Windows build**, choose the latest run and download the file under *Artifacts*.

1. Download **`XploBox-Setup.exe`** (about 28 MB), double-click it, and press the one button: **Install**, or **Update** when an earlier version is there. It needs no administrator rights and nothing else to be installed. (Or use **`XploBox.exe`**, about 99 MB: the same program as one portable file, without installing.)
2. Windows shows **"Windows protected your PC"**, because XploBox is not code-signed. Click **More info → Run anyway**. To be sure the file is the real one, compare it with `SHA256SUMS.txt` from the same place: `certutil -hashfile XploBox-Setup.exe SHA256`.
3. XploBox opens in **its own window**, like WinBox. **Close the window to stop XploBox.**

The window is drawn by Microsoft Edge, which is part of Windows 10 and 11 (or by Chrome, if Edge is missing), with a profile of its own: your normal browser, its history and its add-ons are not touched. Without either, XploBox opens in your normal browser. Double-clicking again opens one more window of the same program, for example for a second router.

XploBox goes on without a window while **Keep watching after I log out** is on, while a page is open in another browser or on a phone, or when Windows started it at sign-in (the installer offers that; off unless you tick it). To see it, open XploBox again; to end it, press **Settings → About and help → Stop XploBox**.

If port 4444 is used by another program, XploBox takes the next free one. Only this computer can open it. `XploBox.exe --help` lists the options, for example `--browser` (use your normal browser), `--port 5000`, `--stop` and `--lan` (for that run only; better: **Settings → Phones and other devices**).

Settings are kept in `%APPDATA%\XploBox`, see [what is stored](#what-xplobox-stores). Installing a newer version keeps them. If you used XploBox *from source* on this PC before, the program takes over those settings at its first start. Another folder: `XploBox-Setup.exe /DIR="D:\XploBox"`. Uninstall from Windows **Settings → Apps**; it asks before deleting your settings.

### Windows: from source

This needs Node.js 22.18 or newer, which the installer sets up if it's missing or too old.

1. Download XploBox: on GitHub click **Code → Download ZIP**, then extract it (for example to `C:\XploBox`).
2. Double-click **`install.bat`**.
3. XploBox opens in your browser. Next time, use the **XploBox** shortcut on the desktop or in the Start menu.

Options (run from a Command Prompt in the folder): `install.bat -Autostart` starts XploBox when you sign in, `install.bat -Lan` lets phones and other computers open it (see *Phones and other computers* below), `install.bat -Port 8080` changes the port, `install.bat -Yes` asks nothing. Stop it with `stop.bat`; remove it with `uninstall.bat`.

### Linux and macOS

One line in a terminal installs it. The same line updates it later:

```bash
curl -fsSL https://raw.githubusercontent.com/mubashiribstec/Mikrotik/main/install.sh | bash
```

With options: `… | bash -s -- --service` (start automatically at boot, with systemd), `--lan` (see *Phones and other computers*), `--port 8080`, `--no-start`, `--yes` (ask nothing).

It needs Node.js 22.18 or newer and offers to install it when it is missing or too old. XploBox goes into `~/.local/share/xplobox`, and into the menu of programs on a computer with a desktop. The old version keeps running until the new one is ready; if the new one does not start, the old one comes back. If you prefer to read a script before you run it: download [`install.sh`](install.sh) first, or work from your own copy:

```bash
git clone https://github.com/mubashiribstec/Mikrotik.git XploBox
cd XploBox
./install.sh
```

Day to day: `start.sh` and `stop.sh` in that folder. To remove: `uninstall.sh`.

### Docker

```bash
docker compose up -d
```

Then open `http://localhost:4444` on the same computer. The container publishes the port on `127.0.0.1` only; see *Phones and other computers* before changing that. Notification settings are kept in the `xplobox-data` volume. "Find my MikroTik" can't see MikroTik broadcasts from inside a container; type the address instead, or use `network_mode: host` (see `docker-compose.yml`).

### Update XploBox

**Settings → About and help → Look for a new version** tells you whether there is one, and how to get it on this computer. It only looks when you press it, and XploBox never installs anything by itself.

- Windows program: run the new `XploBox-Setup.exe` and press **Update**.
- Linux and macOS: run the one line above again.
- From source on Windows: download the new version, extract it, double-click `install.bat`. Any folder will do.
- Docker: get the new files, then `docker compose up -d --build`.

## First use

1. Open XploBox. The installer shows the address, for example `http://localhost:4444`.
2. Click **Find my MikroTik**, or type its address (a new MikroTik is usually `192.168.88.1`).
3. Enter the username and password. A brand-new MikroTik uses `admin` and the password printed on its sticker (older models: no password).
4. Choose **Quick Setup** to configure a new device, or look at the health score on the home screen.

### Connect by MAC address

Use this when the MikroTik has no IP address, when you don't know it, or when its firewall blocks you.

1. Connect the computer that runs XploBox to a **LAN port** of the MikroTik with a cable, or to the same switch or Wi-Fi.
2. Click **Find my MikroTik** and press **MAC** next to your router. Or type its MAC address as the host, for example `48:A9:8A:12:34:56` (it is on the sticker).
3. Log in with the usual username and password. XploBox opens **Fix access**.
4. **Fix access** shows what is wrong and the exact commands to repair it: give the router an IP address in your computer's network, turn on SSH, and let your computer through the firewall. Press **Fix access**, then **Log in with SSH**.

Good to know:

- It only works on the same local network, not through another router or over the internet. By default a MikroTik answers MAC logins only on its LAN ports (**Tools → MAC Server** in WinBox).
- Your password is not sent, but **everything after the login is unencrypted**: others on the same network could read it. Use it to repair access, then switch to SSH.
- All screens work, a bit slower. Downloading backups, exporting the settings and changes by the AI assistant need SSH.
- XploBox must run on that computer itself: Docker and most virtual machines can't send these packets.
- Checked automatically against MikroTik's virtual router (RouterOS 6.49, 7.16 and the newest 7), not yet against every model.

### Phones and other computers

By default only the computer running XploBox can open it. To use it from a phone:

1. On that computer, open **Settings → Phones and other devices** and switch on **Open XploBox on a phone or another computer**. (Windows asks once whether to allow it: choose private networks.)
2. Scan the QR code with the phone, or type the address shown there, for example `https://192.168.88.10:4444`.
3. The phone **warns once**, because XploBox made its certificate itself. Compare the fingerprint with the one in Settings if you want to be sure, then continue.

The connection is **encrypted**, so nobody on the network can read the router password while you log in. Plain `http://` addresses are sent on to the encrypted one. In the same place you can let other devices *only look*, and see and end the logins that are open.

The installers can switch it on, too: `./install.sh --lan`, `install.bat -Lan`, or `HOST=0.0.0.0`. To use a certificate of your own, set `XPLOBOX_TLS_CERT` and `XPLOBOX_TLS_KEY` (PEM files). Behind a proxy that does the encryption (nginx, Caddy), let it send `X-Forwarded-Proto: https`. `XPLOBOX_HTTPS=off` switches the encryption off; then **anyone on this network can see the router password while you log in**.

If the phone can't connect on Windows, run `install.bat -Lan` once as administrator: it adds a firewall rule for private networks.

### Prepare the MikroTik

SSH is on by default on MikroTik devices, and XploBox uses it. If someone turned it off, turn it back on in WinBox (**IP → Services → ssh**) or in a terminal:

```routeros
/ip service enable ssh
```

The RouterOS API is optional. **API-SSL** (port 8729) is encrypted but needs a certificate on the router first (IP → Services → api-ssl → Certificate). Plain **API** (port 8728, `/ip service enable api`) sends the password without encryption; XploBox warns you if you pick it. Prefer SSH.

Give the router a strong password (16 or more characters, not used anywhere else), for example in a MikroTik terminal:

```routeros
/user set [find name=admin] password="correct-Horse-battery-Staple-42"
```

(Make up your own; don't copy this one.)

## Internet per PC: details

Open **Internet per PC** (Expert mode: **Internet Lines**). Every internet line has a card with its state; **Name** gives it a name such as "Fiber". Click a line next to a PC to use it, and pick its **Backup** beside it. Clicking the line that is now the backup swaps the two. **Automatic** gives the choice back to the router.

- **A PC only uses the lines you chose.** If its line and its backup are both down, it has no internet; it never moves to a third line by itself.
- **Failure means "no internet", not just "cable out".** The router pings a public address through each line and switches when it stops answering, usually within about 20 seconds. It switches back by itself.
- **The router does the work.** The rules stay on the MikroTik and keep working when XploBox is closed. They are tagged `xplobox-line`, and **Set all to automatic** removes them.
- **Changing a line ends that PC's open connections**, so a call or video restarts.
- **IPv6 is not controlled.** If your network has IPv6, that traffic keeps using the automatic line. The page tells you when this applies.
- **Name lookups** answered by the router itself use the automatic line.
- **VPN**: a user you choose a line for gets a fixed VPN address. A tunnel to a host *name* can't be tied to a line; use the other side's IP address.
- **Port forwards** are answered through the line they came in on.
- The ping addresses are public DNS servers (Cloudflare, Quad9, AdGuard, OpenDNS and similar). While the feature is on, each one is reached only through its own line.

## Office VPN: details

Open **Office VPN**. It is for an IPsec tunnel between this office and another one, with one tunnel ("peer") per internet line. Only one tunnel is on at a time.

1. **Set up the backup** lists the tunnels XploBox found that go to the same office. Put them in the order you want, and give one or two devices in the other office that are always on.
2. **Show what will change** lists every command first. Nothing is changed before you agree, and **Safe undo** can take it back.
3. **Test all tunnels** uses every tunnel for a moment and tells which ones work. Do it when nobody needs the VPN.
4. Switch **Switch automatically** on. The router checks the other office every 10 to 60 seconds. After 2 to 5 failed checks it uses the next tunnel whose internet line answers. It can go back to the first tunnel at night.

The checking is done by a script and a timer on the router, so it also works while XploBox is closed. You can still switch in WinBox: the script notices and follows. **Remove** puts the VPN back exactly as it was.

Good to know:

- The other office's router needs every tunnel too: your address on each line, the key and the networks. **Add a tunnel** copies the settings of a tunnel that works, on this side only.
- After a cut line, the other office also has to notice that the old tunnel is dead. In its IPsec **profile**, set DPD to 10 seconds and 3 failures; with long times there, the change can take minutes. If it still refuses every tunnel, try this on the other office's router: **IP → IPsec → Active Peers → Kill Connections**, then **Installed SAs → Flush**.
- A switching script of your own is found and explained. If you let XploBox take over, yours is switched off, not deleted. A common mistake in such scripts: the timer has no `policy` right, so the router forgets the script's counters after every run and it never switches by itself.
- Setting up needs a normal login (SSH or API). Switching also works over a MAC address connection.

## Safe undo: details

It is on unless you switch it off in **Settings → General**.

- **Before** a change XploBox works out what it would do to your own connection, the internet, the devices and the VPN. This uses fixed rules inside XploBox: no internet and no AI. "No warning" is not a promise, because XploBox can't know everything about a router. That is what the timer is for.
- For a risky change (addresses, routes, ports, DNS servers, NAT, VLANs, load balancing, Quick Setup, guest network, firewall fixes) XploBox puts a 5-minute timer on the **router** first. So it also works when the change cuts XploBox off.
- **After** the change XploBox tests whether it can still log in and whether the internet still works. If so, the change stays by itself and you don't have to press anything. If not, the router puts the old settings back.
- Changes with an exact opposite (an address, a route, a port on or off, a paused device…) keep an **Undo** button for an hour, also under **What changed**.
- Small changes are taken back at once. For big ones the router loads a backup made just before the change and **restarts** (about 2 minutes without internet).
- Before your own commands in the Terminal or work in WinBox, press **Start safe undo** in Settings yourself (5, 10 or 30 minutes).
- The backup for this stays on the router only until the change is kept or taken back. It has no password, because the router must be able to load it alone.
- Not covered: things that can't lock you out (scripts, users, port forwards, blocked sites…), changes by the AI assistant (they have their own *Go back*) and Access control (it has its own check and timer).

## Alerts, quality and data use: details

- XploBox looks at the router every 20 seconds while you are logged in. Turn on **Keep watching after I log out** (Internet quality) to go on until XploBox is stopped, also after you close its window; your login then stays in memory, never on disk.
- XploBox must be running. If this computer is off, nothing is watched, counted or sent. If every line is down, the message is sent when the internet is back, with its time.
- Some lines are first only checked up to the provider's box. **Turn on full checks** adds one small route per line, so a failure behind the box is seen too.
- A speed test downloads up to 50 MB from Cloudflare's public speed test over the chosen line. It only runs when you press the button.
- Data use is added up from the router's list of open connections. Very short connections are missed, and only the time XploBox runs is counted, so your provider's number is higher. A device paused by its limit stays paused until XploBox runs in the next month, or you press **Resume**.
- Set up messages in **Settings → Alerts**.

## Settings

For an install from source: the installers write these to `~/.xplobox/xplobox.env` (Windows: `%USERPROFILE%\.xplobox\xplobox.env`). Change them, then stop and start XploBox. The Windows program uses its own options (`XploBox.exe --help`); the `XPLOBOX_…` settings also work there as Windows environment variables.

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | `4444` | Port of the web page |
| `HOST` | `127.0.0.1` | `127.0.0.1`: only this computer, unless you switch on **Phones and other devices**. `0.0.0.0`: always open to the network, encrypted |
| `XPLOBOX_DATA_DIR` | `~/.xplobox` | Folder for everything XploBox saves ([list](#what-xplobox-stores)). Windows program: `%APPDATA%\XploBox` |
| `XPLOBOX_TLS_CERT`, `XPLOBOX_TLS_KEY` | (none) | Your own PEM certificate and key instead of the one XploBox makes |
| `XPLOBOX_HTTPS` | (on) | `off`: do not encrypt the page for other devices. Only behind a proxy that encrypts |
| `XPLOBOX_SESSION_IDLE_MIN` | `120` | Log out after this many minutes without activity |
| `XPLOBOX_SESSION_MAX_HOURS` | `12` | Log out this many hours after login, even if XploBox is in use |
| `XPLOBOX_TERMINAL_MAX_S` | `300` | Stop a live terminal command (ping, torch, log follow) after this many seconds |
| `XPLOBOX_ALLOWED_HOSTS` | (none) | Extra host names XploBox answers to, comma-separated (e.g. `xplobox.home.lan`). IP addresses, `localhost` and this computer's name always work |

## Security

- XploBox never stores your router password. You type it on the login page; it is kept in memory for that session only and never written to disk. What it does store is listed [below](#what-xplobox-stores).
- By default XploBox only listens on this computer (`127.0.0.1`). Opening it to phones and other computers is your choice, and is encrypted (see *Phones and other computers*).
- The first time you connect to a router, XploBox shows its SSH host-key (or API-SSL certificate) fingerprint and asks you to trust it. It remembers it in `known-routers.json` in the data folder. If the key ever changes, login stops with a warning until you confirm you know why (router reset or reinstalled). This protects the password against someone pretending to be your router.
- Old, weak SSH encryption (used only by very old RouterOS 6 builds) is off. Turn on **Old RouterOS (6.x) compatibility** on the login page (press **Change** next to *Connection*) only if connecting fails, and update RouterOS when you can.
- A login by MAC address proves the password without sending it, but the session after it is not encrypted. XploBox says so on every screen, never sends your router password over it, and refuses the old login of RouterOS before 6.43 unless you turn on compatibility.
- Sessions use random 192-bit tokens and end after 2 hours without use or when you log out.
- Only the XploBox page itself can call the XploBox API (no cross-site access). XploBox also refuses requests addressed to host names it doesn't know, which stops "DNS rebinding" (a website pointing its own domain at your computer to reach XploBox). Logins are rate-limited per computer and per router.
- What a login may change in XploBox is set on the Users screen and kept on the router, in the note of that login. XploBox checks it for every request. It is a rule of XploBox only: in WinBox or over SSH the group of the login counts, so choose a fitting group too.
- Changes that can cut you off, stop the internet or break the VPN ask first. Quick Setup, health fixes, guest network and updates save a backup first, encrypted with the router password you logged in with (unencrypted when the router has no password or you are connected by MAC address).
- Backups you make ask for a password (RouterOS encrypts them). You can download them, and restoring one asks first.
- Don't open XploBox's port to the internet. To manage from outside, use a VPN to your network.

### What XploBox stores

Everything is in one folder on this computer: `%APPDATA%\XploBox` (Windows program), `~/.xplobox` (install from source), or the `xplobox-data` volume (Docker). Only your user (and administrators of the computer) can read it.

| File | What is in it |
|---|---|
| `known-routers.json` | Fingerprints of routers you trusted |
| `notif-config.json` | Alert settings, with the Telegram bot token or webhook address **in plain text** |
| `ai-config.json`, `ai-secret.key` | AI service and your key, encrypted ([how, and its limits](docs/AI.md#where-things-are-stored)) |
| `routers/` | Per router: names and MAC addresses of known devices, data use (62 days, 24 months), line quality (31 days), speed tests and recent events |
| `history/` | Settings history: copies of the router's settings as text, without passwords (the newest 60 per router) |
| `snapshots/` | Copies of router settings saved before an AI change, without passwords |
| `audit.log` | What was run in the terminal and by the AI assistant, with passwords replaced by `***` |
| `changes.log` | The RouterOS commands behind every button (screen "What changed"), with passwords replaced by `***` |
| `errors.log` | Errors of XploBox itself, with passwords removed. Never sent anywhere |
| `config.json`, `running.json` | Windows program only: chosen port, and the copy that is running now |
| `%LOCALAPPDATA%\XploBox\window` | Windows program only: what Edge keeps for XploBox's window, such as language, theme and the list of recent routers. Like any browser, Edge may offer to save the password you type; it does so only if you agree |

Router passwords, Wi-Fi passwords and VPN keys are not stored.

### What XploBox sends where

- **To your MikroTik**: the commands you ask for, over SSH or API-SSL (both encrypted), or the plain RouterOS API (port 8728) or a MAC connection (UDP port 20561, local network only), both not encrypted.
- **To Telegram or your webhook**, only if you turn on notifications: alert texts (restarts, processor, memory, internet lines, names and addresses of new devices, data limits). The Telegram bot token is saved in `notif-config.json` in the data folder, readable only by your user.
- **To the AI service you choose**, only if you set one up and only when you ask it something: your message and the router data it needs, with passwords and keys removed. **Explain with AI** in a warning sends only the text of the warning. [Details](docs/AI.md#what-is-sent-and-what-is-not).
- **To GitHub**, only when you press **Look for a new version**: the question for the newest version, without anything about you or your router.
- **Your MikroTik to Cloudflare** (`speed.cloudflare.com`), only when you press **Test speed**.
- **Your MikroTik to MikroTik's cloud**, only when you press **Use a fixed name** under Remote access: the router reports its public address and gets a name for it (`/ip cloud`). Undo switches it off again.
- Nothing else: the page loads nothing from the internet, and there are no analytics, no telemetry. RouterOS update checks are done by your MikroTik itself.

## Troubleshooting

| Problem | What to do |
|---|---|
| "No answer from …" or "Cannot find …" when logging in | Check the address. Your computer must be on the MikroTik's network. Try **Find my MikroTik**. |
| The router has no IP address, or blocks you | [Connect by MAC address](#connect-by-mac-address). |
| "No answer from" a MAC address | Use a cable to a LAN port of the MikroTik (not the internet port). Allow XploBox when Windows Firewall asks. Turn off a VPN on this computer. In WinBox, **Tools → MAC Server** must allow the port. |
| "Wrong username or password" | A new MikroTik uses `admin` and the password on its sticker. |
| "… refused the connection" | SSH (or the API) is turned off on the MikroTik. Turn it on (see *Prepare the MikroTik*). |
| "First connection to …" with a fingerprint | Normal the first time. If you are plugged into the router (or on its Wi-Fi), choose **Trust and connect**. |
| "… has CHANGED since you last trusted it" | Expected after a reset or RouterOS reinstall. If nobody did that, don't continue: someone may be intercepting the connection. |
| "only offers old SSH encryption" | Turn on **Old RouterOS (6.x) compatibility**, or update RouterOS and run `/ip ssh set strong-crypto=yes`. |
| Phone can't open XploBox | Switch it on in **Settings → Phones and other devices**, then use the address or QR code shown there. Phone and computer must be on the same network. On Windows, allow XploBox on private networks when Windows asks. |
| "XploBox does not answer to the host name …" | You opened it by a name XploBox doesn't know. Use the IP address, or add the name to `XPLOBOX_ALLOWED_HOSTS` in the settings file. |
| "Port 4444 is already in use" | The Windows program takes the next free port by itself. From source: install again with another port: `./install.sh --port 8080` or `install.bat -Port 8080`. |
| The Windows program stops answering | If you clicked inside its window, Windows pauses it while text is selected: click the window and press **Esc**. |
| XploBox doesn't start | Windows program: read the message in its window. Linux/macOS: see `~/.xplobox/xplobox.log` (service: `journalctl -u xplobox`). Windows from source: `%USERPROFILE%\.xplobox\xplobox.log.err`. |
| The internet doesn't work | **Internet not working?** in the menu, then **Find the problem**. |
| An error message you don't understand | Press **What does this mean?** below it, or paste it into the search box. |
| Something else doesn't work | **Settings → About and help → Make a report**. It has no addresses or passwords in it. Read it, then send it to whoever helps you. |

## Screens

<table>
<tr>
<td><img src="screenshots/01-login.jpg" width="420"/><br><sub>Login with router discovery</sub></td>
<td><img src="screenshots/05-dhcp.jpg" width="420"/><br><sub>Devices: pause, rename, reserve</sub></td>
</tr>
<tr>
<td><img src="screenshots/26-internet-per-pc.jpg" width="420"/><br><sub>Internet per PC: line and backup</sub></td>
<td><img src="screenshots/06-wan.jpg" width="420"/><br><sub>WAN and load balancing</sub></td>
</tr>
<tr>
<td><img src="screenshots/27-office-vpn.jpg" width="420"/><br><sub>Office VPN: a backup tunnel per internet line</sub></td>
<td><img src="screenshots/28-wifi.jpg" width="420"/><br><sub>Wi-Fi: name, password and QR code</sub></td>
</tr>
<tr>
<td><img src="screenshots/25-guest-network.jpg" width="420"/><br><sub>Guest network</sub></td>
<td><img src="screenshots/03-firewall.jpg" width="420"/><br><sub>Firewall and site blocking</sub></td>
</tr>
<tr>
<td><img src="screenshots/04-vpn.jpg" width="420"/><br><sub>VPN: WireGuard, L2TP, PPTP</sub></td>
<td><img src="screenshots/24-settings.jpg" width="420"/><br><sub>Settings and RouterOS updates</sub></td>
</tr>
<tr>
<td><img src="screenshots/16-terminal.jpg" width="420"/><br><sub>RouterOS terminal</sub></td>
</tr>
</table>

## How it is built

- **Server**: Node.js 22.18+ with Express 5 (`server-enhanced.js`). It talks to the MikroTik with `ssh2` (SSH) or its own RouterOS API client (port 8728, or 8729 over TLS), and pushes live data to the page over WebSocket (`ws`).
- **Web page**: React 18, written as one JSX file (`xplobox-api-integrated.html`). `npm run build` (`build.js`) compiles it once with Babel into `dist/` (`index.html`, `boot.js`, `app.js` and one file per language); the server serves that with React from `node_modules`, so the page needs no internet connection. If `dist/` is missing or older than the source, the server rebuilds it at start.
- **No database**: router settings live on the router; XploBox keeps only notification settings in its data folder.

## For developers

`npm test` (unit and API tests against a fake RB5009), `npm run test:e2e` (every screen in a real browser), `npm run lint`. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

`package.json` has `"private": true` on purpose: XploBox is an application, not a library, and this stops it being published to the npm registry by accident.

## License

MIT, see [LICENSE](LICENSE). (Pending the owner's confirmation; see docs/SUGGESTIONS.md, B5.)
