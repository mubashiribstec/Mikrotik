# XploBox — Easy MikroTik Manager

XploBox is a management tool for MikroTik devices running RouterOS, like WinBox but easy. It connects to your MikroTik over SSH or the RouterOS API and changes the device's configuration for you. XploBox does not route any traffic itself: your MikroTik does all the routing. XploBox runs on your computer and you use it in a web browser, including from your phone.

![Home screen with health check](screenshots/02-dashboard.png)

## What you can do

**Simple mode** shows only the everyday tasks, in plain language:

- **Quick Setup**: internet (automatic, PPPoE or fixed IP), home network, which port does what (with RB5009 port names), DNS and recommended protection in about 2 minutes. You see every change before it happens, and a backup is saved first.
- **Is everything OK?**: a health score on the home screen. It checks the internet connection, whether the router is open to the internet, unsafe login methods, an empty password, RouterOS updates and backups. Most problems have a one-click **Fix**.
- **Devices**: see who is connected, **pause internet** for one device, give devices a name, keep their address the same.
- **Guest network**: turn one port into a separate network for visitors (plug a Wi-Fi access point into it). Guests get internet but can't see your devices or the router settings. Turning it off puts everything back.
- **Block sites and apps** (YouTube, TikTok, adult sites and more) and test whether a site is really blocked.
- **Updates**: see whether a newer RouterOS is available and install it, with a backup first.

**Expert mode** adds everything else: interfaces, IP addresses, routes, DNS, NAT, VLANs, multi-WAN load balancing, firewall rules, bandwidth queues, hotspot/PPPoE, Wi-Fi, WireGuard/L2TP/PPTP VPN, logs, scripts, scheduler, backups and config diff, users, port forwards, access control and a RouterOS terminal.

## Install

You need a computer that stays on the same network as your MikroTik (Windows, Linux, macOS, or a Raspberry Pi). The installers set up Node.js for you if it's missing.

### Windows

1. Download XploBox: on GitHub click **Code → Download ZIP**, then extract it (for example to `C:\XploBox`).
2. Double-click **`install.bat`**.
3. XploBox opens in your browser. Next time, use the **XploBox** shortcut on the desktop or in the Start menu.

Options (run from a Command Prompt in the folder): `install.bat -Autostart` starts XploBox when you sign in, `install.bat -LocalOnly` blocks access from phones and other computers, `install.bat -Port 8080` changes the port. Stop it with `stop.bat`; remove it with `uninstall.bat`.

### Linux and macOS

```bash
git clone https://github.com/mubashiribstec/XploBox.git
cd XploBox
./install.sh             # install and start
./install.sh --service   # or: also start automatically at boot (systemd)
```

Other options: `--local-only`, `--port 8080`, `--no-start`. Day to day: `./start.sh`, `./stop.sh`. To remove: `./uninstall.sh`.

### Docker

```bash
docker compose up -d
```

Then open `http://<this computer>:4444`. Notification settings are kept in the `xplobox-data` volume. "Find my MikroTik" can't see MikroTik broadcasts from inside a container; type the address instead, or use `network_mode: host` (see `docker-compose.yml`).

### Update XploBox

Download the new version (or `git pull`) and run the installer again. Your settings are kept.

## First use

1. Open XploBox. The installer shows the address, for example `http://localhost:4444`.
2. Click **Find my MikroTik**, or type its address (a new MikroTik is usually `192.168.88.1`).
3. Enter the username and password. A brand-new MikroTik uses `admin` and the password printed on its sticker (older models: no password).
4. Choose **Quick Setup** to configure a new device, or look at the health score on the home screen.

### Use it from your phone

Open the address the installer printed under "On your network" (for example `http://192.168.88.10:4444`) on your phone. Your phone must be on the same network. If it doesn't load on Windows, run `install.bat` once as administrator so it can add a firewall rule.

### Prepare the MikroTik

SSH is on by default on MikroTik devices, and XploBox uses it. If someone turned it off, turn it back on in WinBox (**IP → Services → ssh**) or in a terminal:

```routeros
/ip service enable ssh
```

The faster RouterOS API mode (port 8728) is optional: `/ip service enable api`.

## Settings

The installers write these to `~/.xplobox/xplobox.env` (Windows: `%USERPROFILE%\.xplobox\xplobox.env`). Change them, then stop and start XploBox.

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | `4444` | Port of the web page |
| `HOST` | `0.0.0.0` | `0.0.0.0`: phones and other computers on your network can open XploBox. `127.0.0.1`: only this computer |
| `XPLOBOX_DATA_DIR` | `~/.xplobox` | Where notification settings are saved |

## Security

- XploBox never stores your router password. You type it on the login page. It's used for that session only and kept in memory, not on disk.
- Sessions use random 192-bit tokens and end after 2 hours without use or when you log out.
- Only the XploBox page itself can call the XploBox API (no cross-site access). Logins are rate-limited.
- Changes that remove things ask first. Quick Setup, health fixes, guest network and updates save a backup first.
- The web page uses plain HTTP, like most home devices. Use XploBox on your own network. If you want to reach it from the internet, use a VPN, or put it behind a reverse proxy with HTTPS and a password. Don't open the port on your MikroTik.
- If you don't need phone access, install with `--local-only` / `-LocalOnly`.

## Troubleshooting

| Problem | What to do |
|---|---|
| "No answer from …" or "Cannot find …" when logging in | Check the address. Your computer must be on the MikroTik's network. Try **Find my MikroTik**. |
| "Wrong username or password" | A new MikroTik uses `admin` and the password on its sticker. |
| "… refused the connection" | SSH (or the API) is turned off on the MikroTik. Turn it on (see *Prepare the MikroTik*). |
| Phone can't open XploBox | Use the "On your network" address. On Windows, run `install.bat` once as administrator. Make sure you didn't install with local-only. |
| "Port 4444 is already in use" | Install again with another port: `./install.sh --port 8080` or `install.bat -Port 8080`. |
| XploBox doesn't start | Linux/macOS: see `~/.xplobox/xplobox.log` (service: `journalctl -u xplobox`). Windows: `%USERPROFILE%\.xplobox\xplobox.log.err`. |

## Screens

<table>
<tr>
<td><img src="screenshots/01-login.png" width="420"/><br><sub>Login with router discovery</sub></td>
<td><img src="screenshots/05-dhcp.png" width="420"/><br><sub>Devices: pause, rename, reserve</sub></td>
</tr>
<tr>
<td><img src="screenshots/25-guest-network.png" width="420"/><br><sub>Guest network</sub></td>
<td><img src="screenshots/03-firewall.png" width="420"/><br><sub>Firewall and site blocking</sub></td>
</tr>
<tr>
<td><img src="screenshots/06-wan.png" width="420"/><br><sub>WAN and load balancing</sub></td>
<td><img src="screenshots/04-vpn.png" width="420"/><br><sub>VPN: WireGuard, L2TP, PPTP</sub></td>
</tr>
<tr>
<td><img src="screenshots/24-settings.png" width="420"/><br><sub>Settings and RouterOS updates</sub></td>
<td><img src="screenshots/16-terminal.png" width="420"/><br><sub>RouterOS terminal</sub></td>
</tr>
</table>

## For developers

`npm test` (unit and API tests against a fake RB5009), `npm run test:e2e` (every screen in a real browser), `npm run lint`. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

MIT
