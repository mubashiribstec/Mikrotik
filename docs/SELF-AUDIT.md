# Self-audit before handover (21–23 Dec 2026)

Three rounds, as the owner's prompt asks. Everything was tested against the mock router only.

## Round 1: the diff against the prompt, item by item

| Found | Result |
|---|---|
| Item 1 `/api/discover` can't require a login: it's used on the login page | Stopped with evidence (`SUGGESTIONS.md` C); the network gets 401, this computer is allowed |
| Item 20e: the workflow can't be started by hand while it isn't on the default branch (GitHub's rule), and merging is not allowed | It runs on every push that changes packaging files; that run is the dry run |
| Item 20a: `postject` (last released 2023) would have been a new dependency | Not used: Node 26 has `--build-sea` built in |
| README still said XploBox stores nothing secret, which stopped being true with the AI key | New table of everything that is stored |
| Item 21b over the RouterOS API: the settings can't be exported first | Changes are refused there; asking still works |

## Round 2: trying to break it

| Attack | Result |
|---|---|
| Hostile text in every field of all 78 changing routes (2,004 requests) | Nothing left its quotes. Now a permanent test (`test/api/fuzz.test.js`) |
| Router refuses every change, one valid request per route | **3 false successes found and fixed**: RouterOS update, turning services off, Quick Setup's status. Permanent test |
| Reading the code around those three | **2 more fixed**: guest network claimed "Nothing was left changed" unchecked; Quick Setup page showed "Settings saved" after a server error if the router's address was changing |
| WireGuard interface with a space in its name | **Fixed**: the name was sent without quotes |
| Port already in use | **Fixed**: the server crashed instead of explaining |
| 69 inputs against the terminal check, most hiding a dangerous command (`"$([…])"`, `do={}`, `:execute`, abbreviations, line breaks) | Every input that would run one was caught |
| AI: unknown operation, wrong values, other login's plan, changed router, second command after `;` | Refused. The last check was added in this round |
| AI key on Windows | **Fixed**: Windows protection failed when XploBox was started from PowerShell 7 and fell back to the weaker method (the settings page would have shown that honestly) |
| Exe: copied alone into an empty folder, `HOST=0.0.0.0` and a bad `NODE_OPTIONS` set, port taken, two starts at once, killed and restarted | Works; stays on this computer only |

## Round 3: fresh eyes

| Found | Result |
|---|---|
| Windows section told people to download files that aren't published | Says so, and where to get the test build |
| A Windows console pauses the program while text is selected | Explained under Troubleshooting; tray icon suggested (B19) |
| `--lan` for the Windows program was missing from the LAN section | Added |
| Failed backup shown as "skipped (not supported on this router)" in Quick Setup | Shows what the router said |
| Every link and anchor in the README and docs, dead buttons, "coming soon" texts | None broken or left |

## Round 4: audit for 2.1.0 (22 Dec 2026)

Three checks that compare things with each other found what reading the code had missed:

| Check | Found |
|---|---|
| Every field the page sends against what the server reads | Port forwards never worked from their screen |
| Every screen and every change over SSH and over the API | Six functions that failed or did nothing over the API |
| A stricter mock router (FastTrack's built-in rule, routing tables, active routes) | Rules placed "first" could be refused; load balancing lost its connections to FastTrack |
| Every screen on a phone, measured and looked at | Stacked table headers, squeezed DNS and home cards |

The first two are now tests. Everything in 2.1.0 is checked on the mock router only; what needs a real one is in SUGGESTIONS.md, section D.

## Round 5: connection by MAC address, 2.2.0 (22 Dec 2026)

| Tried | Result |
|---|---|
| Every screen's data over MAC and over SSH | Equal |
| One packet in four lost, all packets sent twice, log lines in the middle of an answer | Same answers |
| The computer's own IP address changes during the connection | Was cut off; now it continues |
| Looking for the router password in everything typed on the MAC console | Not there; the previews of Quick Setup, guest network and health fixes no longer show it either |
| The new note at the top, on a phone | Was a tall empty box, and screens opened scrolled down; both fixed |

The router in these tests is a simulation. See SUGGESTIONS.md, section D, "MAC".

## Round 6: audit for 2.3.0 (23 Dec 2026)

The biggest step so far: XploBox now runs against **real RouterOS** (MikroTik's virtual router) with a PC behind it, on RouterOS 7 (newest, 7.16.2) and 6.49.18.

| Tried | Found |
|---|---|
| Every screen over SSH on real RouterOS | Processor, memory, version, DNS servers and updates were empty (line ends `\r\n`) |
| Quick Setup on a blank router | Stopped halfway: the home bridge was named before it was made |
| This computer gets a new address after Quick Setup | XploBox kept talking to a dead connection |
| Pulling the connection under an API login | Never noticed: every screen waited 25 seconds until a new login |
| Blocking a website by DNS | Refused by every RouterOS version |
| A line that loses its internet | The old "WAN down" alert never came |
| A data limit with a login that may only read | Told "cannot reach the router"; now it says what is wrong |
| Bedtime set while a video plays | The video went on; open connections now end at once |
| XploBox restarted while a safe undo waits | Its backup without a password stayed on the router; now it is removed |
| Logging out while a change waits | The router would have undone it without a word; now XploBox asks |
| Every address of the server without a login | All refuse, except those needed before login. The output of a script needed only its long random number; now also the login that started it |
| A second day of data use | The page failed |
| Changing a device's line after line checks were switched on | Refused: XploBox read its own DHCP script as the line's gateway |
| A comment that contains ` name=x` | Read as the item's name |
| A connection opened less than a second before a pause | Went on; the router's list of connections is about a second old |
| Undoing a change by the router's own timer | Reported as done just before its last command |
| Two connected lines: balancing, and one as backup for the other | Works: 10 connections left by both lines; a dead line is replaced after 10–28 seconds |
| The exported settings and the saved backup | On RouterOS 6 the export had the VPN key in it; now it is left out, as on RouterOS 7. The backup downloads complete |
| Data use compared with a download of 8 MB, on RouterOS 7.25 | Twice only about half was counted: probably one slow answer from the router made XploBox wait too long for the next one. It now takes two slow answers in a row |
| Hundreds of logins by MAC address on every version | The right password was refused in about 1 of 128 (RouterOS leaves out zeros in front of two numbers of the login), always for 1 user in 256, and always for a user who is first shown old "login failure" warnings. All fixed; the test now runs on every change |
| An API connection that broke a moment ago | The next command failed instead of connecting again. This also stopped the Windows build |
| The new record of commands behind the buttons | No passwords, also not with quotes or `$` in them |

All of these are tests now. The Urdu texts were written by an AI and not read by a native speaker.

## Windows build

[Run 50932163616](https://github.com/mubashiribstec/Mikrotik/actions/runs/50932163616) on `23d1a7e` (GitHub's Windows machine): 96 tests, the built exe (19 checks, including an SSH login to the mock router) and Setup (install, upgrade while running, uninstall) all pass. `XploBox.exe` 98.6 MB, `XploBox-Setup.exe` 27.5 MB. GitHub's Windows user is an administrator, so "no administrator rights" follows from the installer's settings and the per-user folder, not from a test with a limited account.

## What this audit can't show

No MikroTik hardware (only MikroTik's virtual router), no real AI service and no ordinary Windows PC was used. See the UNVERIFIED list in [SUGGESTIONS.md](SUGGESTIONS.md).
