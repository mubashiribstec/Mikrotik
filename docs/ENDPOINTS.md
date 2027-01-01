# Mutating endpoints: input classes and error handling

Every value from a request that reaches a RouterOS command goes through one validator in `V` (`server-enhanced.js`). It is either a checked token, or a string quoted and escaped by `rosEscape`. Every command is run through `rosRun`, which turns RouterOS error output into an HTTP error. The error text is the router's message; the command is never included.

`test/api/api.test.js` has two item 12 tests:
- "every field class rejects or escapes injection" checks each class below against the same set of payloads.
- "endpoint table" sends every payload to every listed field of every endpoint here. It then checks that nothing reached the router unquoted and that no poisoned request got far enough to cause a router error (500).

## Field classes

| Class | Accepts | Used as |
|---|---|---|
| `id` | RouterOS internal id `*1A` | bare token |
| `name` | `[A-Za-z0-9._@-]{1,64}` (interfaces, users, lists, scripts, queues, VLANs) | bare or quoted |
| `text` | any text up to a limit (comments, hotspot user names) | `"escaped"` |
| `secret` | passwords/keys, no control characters, length limits | `"escaped"`, never echoed |
| `ipv4` | `a.b.c.d` | bare |
| `cidr` | `a.b.c.d[/n]` (prefix required where it matters) | bare |
| `addrOrRange` | CIDR or `a.b.c.d-e.f.g.h` | bare |
| `int` / `port` | whole number in a range | bare |
| `portList` | `80,443,8000-8100` | bare |
| `mac` | normalised `AA:BB:CC:DD:EE:FF` | bare |
| `hostname` | DNS name | quoted |
| `oneOf` | value from a fixed list | bare |
| `duration` | `30s`, `1h30m`, `1d`, `00:05:00` | bare |
| `rate` | `10M`, `512k` | bare |

## Removing items: `.id` plus a check

SSH `print` shows console item numbers. Those only mean something in the console session that printed them, and the API has none. Lists therefore return the internal id:
- over SSH, read with `:put [<menu> find]` and paired with `print terse`;
- over the API, the row's `.id`.

A remove sends the id together with one property the user saw (for example the address). The server first reads that property for the id, and refuses with **409** if the item is gone or different. Only then does it run `<menu> remove *ID`. The same ids are used for `place-before=` when rules must go first.

UNVERIFIED-NEEDS-ROUTER: that `find` and `print` list items in the same order on every menu of RouterOS 6 and 7. If the counts differ, ids are left out, and a remove with the wrong pairing is refused by the check rather than removing the wrong item.

## Table

Status codes on every row: 428 with the risks when the request has `X-Check: 1` and the change can do harm (send it again with `X-Accept-Risk`), 400 for bad input, 409 for a stale item, a duplicate or a lockout, 500 when the router refuses (with its message), 401 when there is no session.

| Endpoint | Fields → class | Extra checks |
|---|---|---|
| `POST /api/ip-addresses/add` | address → cidr (prefix required), interface → name, comment → text | |
| `POST /api/ip-addresses/remove` | id → id, address → cidr | id+address check |
| `POST /api/routes/add` | destination → cidr, gateway → ipv4 or name, distance → int 1–255, comment → text | |
| `POST /api/routes/remove` | id → id, destination → cidr | id+dst-address check |
| `POST /api/dns/update` | servers → ipv4/ipv6 (1–10), allowRemoteRequests → bool | remote requests only together with the WAN port-53 drop |
| `POST /api/nat/add` | chain/action/protocol → oneOf, addresses → addrOrRange, ports → portList, inInterface/outInterface → name, comment → text | ports need a protocol; 400 for an action in the wrong chain, dst-nat without a target, and dst-nat/redirect that would catch all traffic (no port, no address) |
| `POST /api/nat/remove` | id → id, action → oneOf | id+action check |
| `POST /api/dns/static/add` | name → hostname, type → oneOf A/AAAA/CNAME, address → ipv4/ipv6/hostname, ttl → duration, comment → text | |
| `POST /api/dns/static/remove` | id → id, name | id+name check |
| `POST /api/masquerade/toggle` | enabled → bool | 409 if there is no masquerade rule |
| `POST /api/hotspot/user/add` | username → text, password → secret, profile → name, comment → text | |
| `POST /api/hotspot/user/remove` | id → id + name (hotspot); name (pppoe) | existence check |
| `POST /api/interfaces/toggle` | name → name, disable → bool | refuses to disable the interface carrying the XploBox connection |
| `POST /api/interfaces/rename` | name, newName → name | existence check |
| `POST /api/interfaces/reset-mac` | name → name | must be an Ethernet port |
| `POST /api/scripts/add` | name → name, source → text (≤30000), policy → list of known policies | add or update |
| `POST /api/scripts/remove` | name → name | existence check |
| `POST /api/scripts/execute` | scriptName → name | must exist; router error → status `error` |
| `POST /api/users/add` | name → name, password → secret (8+), group → name, comment → text | |
| `POST /api/users/set` | name, group → name, disabled → bool, address → list of cidr (20), comment → text, areas → known words | not your own way in; not the last full user; no limits for who manages users |
| `POST /api/users/groups/save`, `/remove` | name → name, rights → only rights this router knows | not the groups of RouterOS; not one in use; read back afterwards |
| `POST /api/users/remove` | name → name | not your own account; not the last enabled full user |
| `POST /api/users/set-password` | name → name, password → secret (8+) | own account: every login of XploBox with it keeps working |
| `POST /api/bandwidth/queue/add` | name → text, target → cidr/name list, down/up → rate, priority → oneOf, burst/pcq → bool | max-limit in RouterOS order (upload/download); 409 when the same target has a limit already; placed in front of a wider one |
| `POST /api/bandwidth/queue/remove` | name → name | existence check |
| `POST /api/bandwidth/queue/set`, `/queue/toggle` | id + name, then as for add; disabled → bool | id+name check; not a limit the router made by itself; put back when the FastTrack exception fails |
| `POST /api/bandwidth/repair`, `/fair` | – ; on → bool, down/up → rate | exceptions only for limits that exist |
| `POST /api/pppoe/setup`, `/server`, `/remove` | place → one of the offered ports; on → bool | never an internet port; firewall rules tagged `xplobox-pppoe`; removed again when a step fails |
| `POST /api/pppoe/package`, `/package/remove` | name → text, down/up → rate | only packages made here; not one in use |
| `POST /api/pppoe/customer/add`, `/set`, `/pause`, `/remove`, `/disconnect` | name → text, password → secret, package → existing, note → text | id+name check; an open connection ends when it must |
| `POST /api/hotspot/setup`, `/off` | – | only on the guest network, tagged `xplobox-hotspot` |
| `POST /api/hotspot/package`, `/package/remove` | name → text, down/up → rate, devices → int | not the standard profile; not one in use |
| `POST /api/hotspot/vouchers`, `/vouchers/clean` | count → 1–100, hours, data → numbers, package → existing | codes from `crypto`, never in a log |
| `POST /api/hotspot/user/set`, `/user/disconnect` | id + name, disabled → bool | id+name check |
| `POST /api/vpn/pptp/user/add`, `/l2tp/user/add` | name → text, password → secret (8+), profile → name | |
| `POST /api/vpn/ppp-secret/remove` | name (≤64, escaped) | existence check; also ends the connection that is open now |
| `POST /api/dhcp/reserve` | mac → mac, ip → ipv4 | lease must exist |
| `POST /api/scheduler/add` | name → name, onEvent → text (≤4000), startTime → HH:MM:SS/startup, interval → duration, comment → text | |
| `POST /api/scheduler/remove`, `/toggle` | name → name | existence check |
| `GET /api/automation/recipes` | — | per recipe: deployed (scheduler / netwatch / firewall item on the router), legacy (old `nf-*` items present) |
| `POST /api/automation/deploy-recipe`, `/remove-recipe` | recipeId → oneOf | rollback on failure; removes old `nf-*` items too |
| `POST /api/network/ping` | host → IP, count → int 1–10, size → int 28–1500 | |
| `POST /api/network/traceroute` | host → IP | |
| `POST /api/netwatch/add` | host → ipv4, interval → duration, up/downScript → text (≤4000), comment → text | |
| `POST /api/netwatch/remove` | id → id, host → ipv4 | id+host check |
| `POST /api/nat/port-forward` | ports → port, internalIp → ipv4, protocol → tcp, udp or tcp+udp, wanInterface → name, comment → text (≤100) | both rules or none; limited to the WAN list when there is no interface |
| `POST /api/vlans/add` | name → name, vlanId → int 1–4094, interface → name, comment → text | |
| `POST /api/vlans/remove` | name → name | existence check |
| `POST /api/address-lists/add` | list → name, address → addrOrRange/hostname, comment → text | |
| `POST /api/address-lists/remove` | id → id, address | id+address check |
| `POST /api/firewall/geo-block` | country → known code, block → bool | clean re-apply; rollback on failure |
| `POST /api/firewall/service/toggle` | serviceId → known service, blockMethod → oneOf, applyTo must be `all` | rollback (items 3, 6, 7) |
| `POST /api/firewall/block-domain` | domain → hostname | full-domain L7 (item 3) |
| `POST /api/vpn/peer/add` | name, publicKey → WireGuard key, allowedIps → /32 | item 4 |
| `POST /api/vpn/cloud-name` | none | `name: null` when MikroTik has not answered after 12 seconds |
| `POST /api/wifi/password` | network → a name this router has | only reads; the answer is not kept or logged |
| `POST /api/wifi/change` | network → a name this router has, name → 1–32 bytes, password → 8–63 signs of a keyboard | 409 when two networks would get one name and two passwords; a change that stops halfway is taken back |
| `POST /api/logins/end`, `/look`, `/api/network-access` | id of an open login or `others`, yes/no | nothing goes to the router; `/api/network-access` only on the computer XploBox runs on |
| `POST /api/vpn/peer/toggle`, `/remove` | publicKey → WireGuard key of a device the router has now, enabled → bool | 409 when the device is gone |
| `POST /api/internet-lines/assign` | target.type → oneOf, target.id → must be one the router has now, primary/backup → one of the router's own lines or null | undo when a step fails |
| `POST /api/access-repair/preview`, `/apply` | addAddress/ssh/allow → bool, address → cidr (prefix required, private), interface → one of the listed inside ports | only over a MAC connection; 409 when the network is already used |
| `POST /api/undo/start` | minutes → 5, 10 or 30 | 409 when something is already waiting; nothing changed when the backup or timer fails |
| `POST /api/undo/keep`, `/now` | none | 409 when nothing is waiting; keep checks that the timer is really gone |
| `GET /api/internet-check/:step` | step → one of the seven | only reads |
| `POST /api/internet-check/fix` | id → oneOf (client-on, renew, default-route, server-on), port → must be a DHCP client that is switched off | what is changed is looked up on the router; 409 when there is nothing to repair |
| `POST /api/undo/last` | id → one of the last changes made with safe undo (1 hour) | 409 when it is gone, or when a later change of the same thing must be undone first |
| `POST /api/monitor/settings` | usage, keepWatching → bool | |
| `POST /api/monitor/enable-checks` | none | one tagged route per line; undo when a step fails |
| `POST /api/monitor/speed-test` | line → one of the router's own lines | temporary route and name are removed whatever happens |
| `POST /api/usage/limit` | mac → mac, gb → 0.1–100000, action → oneOf, remove → bool | only router users with full rights |
| `POST /api/devices/schedule` | mac → mac, from/to → HH:MM, days → known names, remove → bool | all or nothing: rules are removed when a step fails |
| `POST /api/access-repair/remove-rule` | none | removes only `xplobox-repair` firewall rules |
| `POST /api/internet-lines/remove-all` | none | removes only `xplobox-line` items |
| `POST /api/vpn-backup/preview`, `/apply` | tunnels[].peer → must be a tunnel the router has now, .line → one of the router's own lines, checks[] → IPv4 inside the VPN's networks (1–4), every/fails → oneOf, back → HH:MM or empty, name → ≤40, printable; allowIn/auto → only `true` counts | preview changes nothing; apply undoes every step when one fails |
| `POST /api/vpn-backup/switch`, `/auto`, `/test` | id → must exist on the router, peer → one of its tunnels, on → boolean | switch says whether the other office answered; 409 while a test runs |
| `POST /api/vpn-backup/settings` | like preview | the old script is put back when a step fails |
| `POST /api/vpn-backup/remove` | id → must exist on the router | puts everything back as it was |
| `POST /api/vpn-backup/add-tunnel` | like → existing tunnel, name → `[A-Za-z0-9._-]`, remote → IPv4, line → one of the router's own lines, secret → 8–128, no control characters | the tunnel is removed again when its key is refused |
| `POST /api/internet-lines/label` | name → name (existing interface), label → text (≤40) | |
| `POST /api/wan/apply-lb` etc. | names and weights only | plan with rollback (item 5) |
| `POST /api/devices/pause`, `/rename` | mac → mac, ip → ipv4, name → text (≤60) | |
| `POST /api/access/allowed-ip/add` | address → addrOrRange, comment → text (≤60) | 409 if already listed |
| `POST /api/access/allowed-ip/remove` | id → id, address → addrOrRange | id+address check; while active: 409 for the last entry and for the entry that covers XploBox's own address |
| `POST /api/access/apply` | ports → known list, bruteForce → bool, confirm → must equal `RESTRICT` | 409 unless XploBox's own address is allowed; rules placed before the first filter rule; 3-minute undo timer on the router, cancelled after a liveness check; rollback on failure |
| `POST /api/access/unblock-ip` | id → id, address → addrOrRange | id+address check |
| `POST /api/access/remove` | — | checked remove |
| `GET /api/backups` | — | real sizes (bytes), kind binary/export, automatic flag |
| `POST /api/config/snapshot` | label → text (≤80) | copy of `/export` in the data folder; not over the API or a MAC connection (409) |
| `GET /api/config/snapshots`, `/snapshot/:id`, `/compare?from=&to=` | id → `YYYYMMDD-HHMMSSmmm-xxxx` of this router, to → id or `now` | read-only; other routers' copies → 404 |
| `POST /api/config/snapshot/delete` | id → as above | only the file on this computer |
| `GET /api/problem-report` | none | text without addresses, names, passwords; sent nowhere |
| `POST /api/stop` | header `x-xplobox-instance` | the random number of the running copy, which only the user's own files hold; without it → 404 |
| `POST /api/backup/create` | name → `[A-Za-z0-9._-]` ≤64, password → secret (8+) unless `unencrypted: true` | 409 if the name exists (unless overwrite); router refusal → 500; file must appear in `/file` |
| `GET /api/backup/download?file=` | file → existing `.backup`/`.rsc` name | SFTP over the SSH session; 404 if missing; API mode → 400 |
| `POST /api/backup/restore` | filename → existing `.backup`, password → secret, confirm → must equal `RESTORE` | text snapshot first; answers RouterOS's y/N prompt; wrong password → 500 with the router's line |
| `GET /api/notifications/settings` | — | token shown as `***`, webhook URL shortened to scheme://host/…, `canEdit` |
| `POST /api/notifications/settings` | type → oneOf, telegram token/chat id → format checks, webhook → http(s) URL without credentials, not loopback/link-local/multicast; thresholds → int 50–100 | 403 unless the router user has full rights; write failure → 500 |
| `POST /api/notifications/test` | — | 403 unless full rights; remote non-2xx or refused address → 502; the resolved address is checked on every send |
| `GET /api/top-talkers` | — | open connections per LAN address + bytes on them (orig/repl); no placeholder rows |
| `GET/POST /api/dns/safe-search` | enabled → bool | DNS foundation required; tagged entries replaced (no duplicates); rollback on failure |
| `GET /api/terminal/info` | — | router name, user, version, read-only state, guide (risk labels computed by the safety check) |
| `POST /api/terminal/mode` | readOnly → true/false | per session, on after login; logged |
| `POST /api/terminal/complete` | input → text ≤16 KB | reads names only; never runs the input |
| `POST /api/terminal/exec` | command → `lib/ros-safety.js` (≤16 KB, must parse) | read-only mode → 403; dangerous or several lines → 409 with a one-time token bound to that exact text; router refusal → 422; timeout of a change → 504; not logged = not run |
| `GET/POST/DELETE /api/ai/settings` | provider → list, model → `^[\w.:/@+-]{1,120}$`, baseUrl → `checkBaseUrl` (http only to private addresses, no link-local), key → printable, ≤400 | write: full router rights; key never returned |
| `POST /api/ai/test`, `GET /api/ai/models` | — | errors never contain the key |
| `POST /api/ai/ask` | message ≤4000, mode → ask/change, history ≤10 | 20 per minute; streams JSON lines; reads only |
| `POST /api/ai/plan` | operations → allow-list and types in `lib/ai-operations.js` (≤8), then the normal route's own checks | makes a proposal; writes nothing |
| `POST /api/ai/explain-risk` | ids → known risks, ≤8 | sends only XploBox's own sentences; 20 per minute |
| `GET /api/ai/ollama`, `POST /api/ai/ollama/pull` | model → one of the suggested models | full router rights; one download at a time (409); streams JSON lines |
| `POST /api/ai/plan/:id/approve`, `/cancel` | id → plans of this login; the page sends `X-Check` and gets 428 with the risks; other callers send confirm → `APPLY` for high risk | 409 used/old/needs the word; 500 with a report per step if anything failed |
| `GET /api/ai/plan/:id`, `GET /api/ai/snapshots[/:name[/compare]]` | name → must be in this router's list | read-only |
| WebSocket `terminal-run`, `terminal-stop` | same path as exec | live output; stops on Stop, page close, logout, 300 s, 2 MB |
| `GET /api/audit` | limit → 1–500 | entries of this session's router only |
