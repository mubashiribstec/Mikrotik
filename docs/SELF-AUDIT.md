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

## Round 7: a router with an office VPN, 2.4.0 (23 Dec 2026)

Two real RouterOS routers joined by three internet lines and an IPsec tunnel (`test/chr/vpn-lab.sh`), on RouterOS 7 (newest, 7.16.2) and 6.49.18. Every button that can touch the VPN was pressed while a PC downloaded through the tunnel.

| Tried | Found |
|---|---|
| Quick Setup, load balancing and Internet per PC with a tunnel on | XploBox's own internet sharing rule changed the sender address, and the VPN stopped. All rules now leave IPsec alone; the home screen finds and repairs hand-made ones |
| The recommended protection | The other office could no longer reach anything here |
| Load balancing | Part of the traffic for the other office went to the internet |
| Another line for a tunnel, with a route of the owner to the same address | The choice did nothing: RouterOS kept using the owner's route (RouterOS 6) or both (RouterOS 7) |
| Quick Setup when the fixed address is already set | Stopped halfway |
| Quick Setup when the port of the PC already has the home address itself | A mistake made in this round and found by the older lab: the address was added to the bridge and then removed from the port, and RouterOS lost it completely. Nobody could reach the router any more. It was never in a release. The address is now moved in one step |
| FastTrack together with the VPN | Works, but downloads took 13 seconds instead of 2 on RouterOS 7.16.2. The new feature puts accept rules before FastTrack |
| Two suspected faults: removing old rules hits the tunnel; a restart loses the choice | Not true |
| A switching script made by hand, with a timer without the right `policy` | It never switches by itself: RouterOS forgets its `:global` counters after every run, on all three versions. With the right it works |
| The new feature over the API | Set-up failed and was taken back: a real router has no `dynamic` property on scripts and log lines, so the question "not dynamic" found nothing. The mock router was too friendly and is now as strict |
| History on RouterOS 7 | Empty: the log can't be printed in the short form. And RouterOS logs the script itself, which looked like messages of the script |
| Removing it in the browser | Asked twice |
| The first second after setting up | "Does not answer", while the tunnel was still connecting. Setting up now waits for the first answer, and says so when there is none |
| A cut line, seen from the other office | On RouterOS 7 it refuses the new tunnel until it has dropped the old one. The VPN then needed up to 82 seconds. The script now starts the tunnel again itself: back after about 25 seconds on all three versions, with a check every 10 seconds and DPD at 10 seconds × 3 in the other office |
| A second set-up after a removal | Still showed the test results of the first |
| Internet sharing off and on (only possible through the API) | Also switched on rules that the owner had switched off |

## Round 8: ready for daily use, 2.5.0 (24 Dec 2026)

This time the question was not "does the feature work" but "what happens on a bad day": a restart in the middle of a change, a full disk, a slow router, a small screen, no mouse.

| Tried | Found |
|---|---|
| Stopping XploBox while it changes a router | The change was cut off halfway. It is now finished first, and new ones are refused |
| Cutting the power while a file is written | The file was lost with everything in it. Files are now replaced in one step |
| Logging in while the router restarts | Counted as wrong passwords: 15 minutes locked out |
| One lost ping on a line with load balancing | The line was switched off. Tested on the virtual router, too |
| Restarting the router while its first line is dead | RouterOS 7 starts its line checks only 5 minutes after a restart, so the backup line was not used until then. They start after 30 seconds now. The virtual router is restarted like this in the test |
| A slow router with a screen open that refreshes itself | Questions piled up; four screens went blank at every refresh, and the DNS screen overwrote typed text |
| Pressing every form's button with the values it starts with | Two could never work: routes (distance 0) and custom tasks. This is a test now |
| Looking at the VPN picture for the README | A phone that had never connected was "active" and counted as connected, and there was no way to lock out a lost phone |
| A device's QR code for WireGuard | Never appeared: the request had no login in it |
| A NAT rule without a port | Would have sent every website of every PC to the router |
| The warning "Set a password in Users" | There was no such button |
| Measuring every screen for contrast, text size, button size, names for screen readers, things only a mouse can do, and overflow | About 200 findings in the first run, 0 now. It is a test (`test/e2e/looks.e2e.js`), also with the forms opened |
| Looking for failures nobody sees | Firewall, Hotspot and the home screen stayed empty without a word when the router refused. They say it now |
| The example scripts and ready-made tasks | Several could never do what their text said. Each script example now runs on the virtual router, which found one more: the firewall counters came without the names of the rules |
| Thousands of logins by MAC address on the virtual router | About 1 in 6000 failed. A connection number that is used again right after it ended gives this error on RouterOS 6.49 and 7.25, so numbers no longer come back soon. A second message, "did not finish the login in time", comes when the router goes silent in the middle of a login; it hit two of three parallel logins at the same moment. XploBox now tries once more with a new connection, and the test counts how often that was needed. On RouterOS 7.16.2, after about 1000 logins in 3 minutes, the router's MAC service took the whole processor and answered nobody for more than 90 seconds, while SSH still worked; 6.49.18 and 7.25.3 did not do this. The test names it when it happens and shows what the router is busy with |
| The office VPN, again on every version | Once, on RouterOS 7.16.2, the other office refused all three tunnels for 150 seconds. It had probably kept a rest of the old tunnel, which the test had made anew seconds before the line was cut. XploBox kept trying, and can't repair the other end. The README says what to try there; the test now starts from a clean state and shows more if it happens again |


[Run 50932163616](https://github.com/mubashiribstec/Mikrotik/actions/runs/50932163616) on `23d1a7e` (GitHub's Windows machine): 96 tests, the built exe (19 checks, including an SSH login to the mock router) and Setup (install, upgrade while running, uninstall) all pass. `XploBox.exe` 98.6 MB, `XploBox-Setup.exe` 27.5 MB. GitHub's Windows user is an administrator, so "no administrator rights" follows from the installer's settings and the per-user folder, not from a test with a limited account.

## Round 9: one click, help without internet, 2.7.0 (29 Dec 2026)

| Tried | Found |
|---|---|
| Two internet lines, the DHCP client of one switched off (virtual router) | "One internet line has no address", without the reason or a button. It names the line and switches it on now, and only that one |
| The DNS repair, pressed twice | It offered 1.1.1.1 and 8.8.8.8 again although the router used them already. It offers two others now |
| Links inside Urdu help texts | A link with a number in its name lost its place, and "port-100" was shown instead of the title. Every link in every language is tested now |
| A good change on RouterOS 6.49 and 7.16 | It was not kept by itself, because the test login came too soon after the last one |
| Undo of a script | Lost its line ends |
| Undo of a route | Added default values that the route did not have |
| The office VPN on a busy router | Its timer could get lost while its settings were changed |
| Changing load balancing on RouterOS 7.16.2 right after the router had hung for 25 seconds (virtual router, once) | The router kept a route in its list that it could not remove. XploBox can't repair that; it tries again and then says that a restart is needed, instead of only "no such item" |
| A firewall rule added a second ago, then the rule that lets you in switched off (virtual router) | No warning: RouterOS shows a new rule as "invalid" for a moment, and the check left it out. It counts now |
| "Internet not working?" on a router without a default route (virtual router) | It said that everything was fine: a name could still be looked up, from the router's memory or in the box of the provider. Now a server on the internet itself is asked |
| Undo of a new route on RouterOS 6 (virtual router) | The old command found nothing there and said nothing, so the route stayed while XploBox said "Undone". Fixed, and Undo now looks first if there is something to undo |
| Two DNS servers on RouterOS 7.25 (virtual router) | Only the first one was read, because this version prints them on two lines. Undo of a DNS change lost the second. Fixed for every list that is printed this way |
| The DHCP server switched off and on again (virtual router) | The router forgets its devices until they ask again. XploBox then used an address the PC had had before. It takes the one that answers now |
| MAC login on RouterOS 7.16.2 | The known hang again, after 422 good logins in one run and 177 in the next. The test says so and ends there |
| Short answers on a phone | Ran over the edge of the card |

Not tested: a real Ollama and a real AI service.

## Round 10: logins with limits, one-click install, Wi-Fi, 2.8.0 (1 Jan 2027)

| Tried | Found |
|---|---|
| A limited login that writes the address in another way (`/API/users/add`, `/api/config/export/`) | **A way around the limits**, and around the check for other websites: Express takes both for the same route, the checks compared the exact text. An address is now written in one way only, everything else is 404. The limits are new in this version. Other websites had a second lock in every version: each request needs the session number in a header that they can't send |
| A phone that may only look, and the Undo button | It could take back the change of somebody else. Undo and Keep now need the right for the change they belong to |
| A login that may only use the terminal | After that fix it could not keep its own command, and the router would have taken it back. Found while reading the fix, before it was built |
| A login that loses a right through its own group (virtual router) | Nothing happened: RouterOS keeps a right that is only left out. Every right is named now, and read back |
| The Wi-Fi change over the plain API | With SSH the router makes the change by itself; over the API it was sent command by command, and the connection was gone after the first one. The API uses the router's own script now too |
| A new phone for remote access on a router that has a WireGuard tunnel to a VPN provider | It was put into that tunnel. Tunnels that lead somewhere else are left alone now, and "Back To Home" of MikroTik too |
| Names for the search on RouterOS 6 (virtual router) | Nothing was found: its command line has no `proplist` |
| `install.bat` from a new folder (GitHub's Windows machine, and reading) | `Get-FileHash` is missing when PowerShell 7 started it; old NetForge settings replaced newer ones; automatic start kept the old folder; the firewall kept the old port; "ready" although XploBox did not start |
| `install.sh` with a folder of your own | A folder with the same name and `.old` or `.new` behind it would have been deleted without looking. It is refused now |
| Login by MAC address, hundreds of times on RouterOS 7.25.3 | The router's MAC service hangs here too, after 421 and 445 good logins (known from 7.16.2). XploBox can't repair that. The test asks the router for proof and then says so |
| The switch back of the office VPN on RouterOS 7.16.2 | Sometimes takes longer than the 25 seconds XploBox waits. It says "not yet" honestly, and the switch comes later. The test waits for it now |

Not tested: real Wi-Fi, a phone from outside, and the fixed name of MikroTik's cloud.

## Round 11: speed limits, internet customers, login page, 2.9.0 (1 Jan 2027)

| Tried | Found |
|---|---|
| A speed limit on a router with FastTrack | **It did nothing.** FastTrack goes around queues, and the old screen said so only in a help text. Limited traffic is kept out of FastTrack now |
| The first version of that, on a router whose own internet line is PPPoE | It would have slowed the whole internet line. Exceptions are made for the addresses of the customers now |
| Who can read a voucher code | It stood readable in the list of commands, because a voucher's name and password are the same text. Hidden in both places now, also in Undo |
| An AI plan with a speed limit | The plan showed one command and would have sent two; the guard stopped it. The plan shows all commands now |
| The PPPoE server on a normal router, where all ports are in one bridge (virtual router) | Only the whole home network was offered. Customers would have shared the cables with the owner's devices, although the page said they can't reach them. The chosen port leaves the home network now and comes back later; the whole network can still be chosen, with a warning |
| A limit with the name "PC limit" (virtual router) | Refused: no spaces allowed, so a device called "Ali's PC" could not get a limit with its own name. Every name works now |
| Passed data of a limit on a real RouterOS (virtual router) | Always 0: RouterOS writes it on several lines, and only the first was read. Each item is asked by itself now; the imitation router answers like the real one |
| Two limits for one device (virtual router) | The second did nothing and nobody said so. Refused now; narrow limits stand before wide ones |
| A router that no longer answered in the middle of the tests (virtual router 6.49.18, seen once; the cause is not proven) | While searching, a hole was found: an old entry that names a wrong port for this PC switched the whole "you lose the connection" check off. Such a port counts as not known now, and XploBox warns |
| Which ports are offered for customers | The port below a PPPoE internet line was among them. It is left out now |

## What this audit can't show

No MikroTik hardware (only MikroTik's virtual router), no real AI service and no ordinary Windows PC was used. See the UNVERIFIED list in [SUGGESTIONS.md](SUGGESTIONS.md).
