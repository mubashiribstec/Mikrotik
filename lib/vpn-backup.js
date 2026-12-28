/*
 * Office VPN with automatic backup: one IPsec link to another office, several internet lines.
 *
 * Every line has its own tunnel (IPsec peer) to the other office. Only one is on at a time. When
 * the other office stops answering, the ROUTER itself switches to the next tunnel, so it also
 * works while XploBox is closed.
 *
 * On the router
 *   script     xplobox-vpn-<id>      the checks and the switch. Its first line holds the settings
 *                                    and how everything was before, so nothing is stored in XploBox.
 *   scheduler  xplobox-vpn-<id>      runs it every few seconds; off = only by hand
 *   scheduler  xplobox-vpn-<id>-now  runs once: "use this tunnel now". The router does the switch
 *                                    itself, so it also works when XploBox is connected through the VPN.
 *   comments   xplobox-vpn:<id>…     its policy, routes and firewall rules
 *
 * The scheduler needs the right "policy": without it RouterOS forgets the counters after every
 * run and the VPN never switches (seen on 6.49, 7.16 and 7.25). Script and switching are tested
 * on two real RouterOS joined by three lines: test/chr/vpn.test.js.
 */
'use strict';

const { yes, range, covers, officePolicies, natProblems } = require('./ipsec.js');
const { pingCmd, pingTotals } = require('./ros-text.js');

const TAG = 'xplobox-vpn';
const RIGHTS = 'read,write,policy,test';
const NOTE = 'XploBox: office VPN with automatic backup';
const MAX_TUNNELS = 4, MAX_CHECKS = 4;
const TEST_SECONDS = 60;
const VARS = 'FTWDL';
const thing = (id) => `${TAG}-${id}`;
const tagFor = (id, what) => `${TAG}:${id}${what ? `:${what}` : ''}`;
const offMark = (id) => ` (off: XploBox office VPN ${id})`;
const ascii = (s) => s.replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
const uniq = (list) => [...new Set(list)];

// ---------- The script that runs on the router (pure) ----------
function buildScript(g, rosEscape) {
  const q = (v) => `"${rosEscape(v)}"`, list = (a) => `{${a.map(q).join(';')}}`, t = g.tunnels, N = t.length;
  // failed checks, tries, wanted tunnel, day of the last return, tunnel seen last time
  const [F, T, W, D, L] = [...VARS].map(v => `xbv${g.id}${v}`), grace = Math.ceil(TEST_SECONDS / g.every);
  const say = (level, text) => `:log ${level} ("XploBox office VPN ${g.id}: " . ${text})`;
  const jobs = `[:len [/system script job find where script=${q(thing(g.id))}]]`;
  const [h, m] = (g.back || '').split(':').map(Number), at = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}:00`;
  return [
    `# ${TAG} ${ascii(JSON.stringify(g))}`,
    '# Made by XploBox. Checks the VPN to the other office and moves it to the next internet line when it stops.',
    `:global ${F}; :global ${T}; :global ${W}; :global ${D}; :global ${L}`,
    `:if ([:typeof $${F}] != "num") do={:set ${F} 0}`,
    `:if ([:typeof $${T}] != "num") do={:set ${T} 0}`,
    `:local n ${list(t.map(x => x.peer))}`,
    `:local r ${list(t.map(x => x.remote))}`,
    `:local l ${list(t.map(x => x.line))}`,
    `:local g ${list(t.map(x => x.gw))}`,
    `:local k ${list(t.map(x => x.kind))}`,
    `:local u ${list(t.map(x => x.up))}`,
    `:local p ${list(t.map(x => x.prop))}`,
    `:local c ${list(g.checks)}`,
    ':local want 0',
    `:if ([:typeof $${W}] = "num") do={:set want $${W}}`,
    `:set ${W} 0`,
    // a switch by hand waits for a check that is still running; a check doesn't wait
    `:if ($want > 0) do={:for i from=1 to=40 do={:if (${jobs} > 1) do={:delay 1s}}}`,
    `:if (${jobs} < 2) do={`,
    `:local pol [/ip ipsec policy find where comment=${q(tagFor(g.id))}]`,
    ':local cur (0 - 1)',
    ':if ([:len $pol] = 0) do={',
    `  :if ($${F} != 999) do={:set ${F} 999; ${say('error', '"its policy is gone, nothing is checked any more"')}}`,
    '} else={',
    '  :local cp [:tostr [/ip ipsec policy get ($pol->0) peer]]',
    `  :for i from=0 to=${N - 1} do={:if (($n->$i) = $cp) do={:set cur $i}}`,
    '  :local hand ($want > 0)',
    '  :local base 0; :local last 0; :local seek false',
    // somebody else switched (WinBox, another user): give that tunnel time to connect
    `  :if ([:typeof $${L}] = "str") do={:if ($${L} != $cp) do={:set ${F} (0 - ${grace}); :set ${T} 0}}`,
    `  :set ${L} $cp`,
    '  :if ($want = 0) do={',
    '    :local ok false',
    `    :foreach a in=$c do={:if ($ok = false) do={:if ([/ping address=$a src-address=${g.src} count=2] > 0) do={:set ok true}}}`,
    '    :if ($ok) do={',
    `      :if ($${T} > 0 or $${F} > 0) do={${say('warning', '"works through " . $cp')}}`,
    `      :set ${F} 0; :set ${T} 0`,
    ...(g.back ? [
      '      :local d [:tostr [/system clock get date]]; :local h [/system clock get time]',
      `      :if ($cur > 0 and $h >= ${at(h * 60 + m)} and $h < ${at(h * 60 + m + 10)} and $${D} != $d) do={:set ${D} $d; :set seek true}`,
    ] : []),
    '    } else={',
    `      :set ${F} ($${F} + 1)`,
    `      :if ($${F} = 1) do={${say('warning', '"no answer from the other office through " . $cp')}}`,
    // Just switched and no answer: the other office may have refused the tunnel because it still had the old one.
    // RouterOS then waits 30 to 60 seconds; starting the tunnel again at every second check is quicker.
    `      :if ($${F} < 0 and (($${F} + ${1000 + grace}) % 2) = 1) do={:foreach x in=[/ip ipsec peer find where name=$cp] do={/ip ipsec peer disable $x; :delay 1s; /ip ipsec peer enable $x}}`,
    `      :if ($${F} >= ${g.fails}) do={`,
    `        :if ($${T} >= ${N}) do={:set ${T} 0; :set ${F} (0 - ${Math.ceil(300 / g.every)}); ${say('error', '"none of the tunnels works, trying again in 5 minutes"')}} else={:set base ($cur + 1); :set last ${N - 1}; :set seek true}`,
    '      }',
    '    }',
    '  }',
    // the next tunnel whose internet line answers
    '  :if ($seek) do={',
    '    :for i from=0 to=$last do={:if ($want = 0) do={',
    `      :local j (($base + $i) % ${N}); :local up false; :local w ($g->$j)`,
    '      :do {',
    '        :if (($k->$j) = "dhcp") do={:set w [/ip dhcp-client get [find where interface=($l->$j)] gateway]}',
    '        :if (($u->$j) = "run") do={:set up [/interface get [find where name=($l->$j)] running]} else={:if ([/ping address=$w count=2] > 0) do={:set up true}}',
    '      } on-error={}',
    '      :if ($up) do={:set want ($j + 1)}',
    '    }}',
    `    :if ($want = 0 and $last > 0) do={:set ${F} (0 - ${grace}); ${say('error', '"no internet line answers"')}}`,
    '  }',
    `  :if ($want > 0 and $want <= ${N}) do={`,
    '    :local t ($want - 1); :local w ($g->$t)',
    '    :do {',
    '      :if (($k->$t) = "dhcp") do={:set w [/ip dhcp-client get [find where interface=($l->$t)] gateway]}',
    '      :foreach x in=$n do={/ip ipsec peer disable [find where name=$x]}',
    `      /ip route set [find where comment=("${tagFor(g.id, 'rt')}:" . ($r->$t))] gateway=$w`,
    '      :foreach x in=$pol do={/ip ipsec policy set $x peer=($n->$t) proposal=($p->$t)}',
    '      /ip ipsec peer enable [find where name=($n->$t)]',
    `      ${say('warning', '"now through " . ($n->$t) . " on " . ($l->$t)')}`,
    `    } on-error={/ip ipsec peer enable [find where name=($n->$t)]; ${say('error', '"could not switch completely to " . ($n->$t)')}}`,
    `    :set ${F} (0 - ${grace}); :set ${L} ($n->$t)`,
    `    :if ($hand) do={:set ${T} 0} else={:set ${T} ($${T} + 1)}`,
    '  }',
    '}',
    '}',
  ].join('\n');
}
// The settings in a script's first line, or null when it is not one of ours.
function readScript(source) {
  const m = new RegExp(`^# ${TAG} (\\{.*\\})\\s*$`).exec(String(source || '').split(/\r?\n/)[0]);
  if (!m) return null;
  try { const g = JSON.parse(m[1]); return g && Array.isArray(g.tunnels) && Array.isArray(g.checks) && Number.isInteger(g.id) ? g : null; } catch { return null; }
}

// ---------- Commands (pure). Each step: a title and [command, its exact opposite] pairs ----------
const netOf = (q) => (p, comment) => `[find src-address=${q(p.src)} dst-address=${q(p.dst)} comment=${q(comment)}]`;
const schedulerAdd = (g, off, q) => `/system scheduler add name=${thing(g.id)} interval=${g.every}s policy=${RIGHTS} on-event=${q(`/system script run ${thing(g.id)}`)} comment=${q(NOTE)} disabled=${off ? 'yes' : 'no'}`;

function planCommands(g, { extra, start, auto }, rosEscape) {
  const q = (v) => `"${rosEscape(v)}"`, net = netOf(q), steps = [], id = g.id, off = offMark(id);
  const step = (title, cmds) => { if (cmds.length) steps.push({ title, cmds }); };
  const remotes = uniq(g.tunnels.map(t => t.remote)), natBack = `/ip firewall nat remove [find comment=${q(tagFor(id, 'nat'))}]`;
  step('Keep the addresses of VPN traffic as they are', [
    ...remotes.map(r => [`/ip firewall nat add chain=srcnat action=accept src-address-type=local dst-address=${r} comment=${q(tagFor(id, 'nat'))}${extra.natTop}`, natBack]),
    ...extra.natNets.map(p => [`/ip firewall nat add chain=srcnat action=accept src-address=${p.src} dst-address=${p.dst} comment=${q(tagFor(id, 'nat'))}${extra.natTop}`, natBack]),
  ]);
  step(g.allowIn ? 'Let the other office reach devices here' : 'Keep VPN traffic out of FastTrack', extra.filter.map(dir => [
    `/ip firewall filter add chain=forward ${g.allowIn ? '' : 'connection-state=established,related '}ipsec-policy=${dir},ipsec action=accept comment=${q(tagFor(id, 'fw'))}${extra.filterTop}`, `/ip firewall filter remove [find comment=${q(tagFor(id, 'fw'))}]`]));
  step('Switch off your older automatic switching (it is not deleted)', [
    ...g.was.sched.map(n => [`/system scheduler disable [find name=${q(n)}]`, `/system scheduler enable [find name=${q(n)}]`]),
    ...g.was.watch.map(w => [`/tool netwatch disable [find host=${q(w)}]`, `/tool netwatch enable [find host=${q(w)}]`]),
  ]);
  const gatewayTo = (r) => (start.remote === r ? start : g.tunnels.find(x => x.remote === r)).now;
  step('A route to each address of the other office', remotes.map(r => [`/ip route add dst-address=${r}/32 gateway=${gatewayTo(r)} distance=1 comment=${q(tagFor(id, `rt:${r}`))}`, `/ip route remove [find comment=${q(tagFor(id, `rt:${r}`))}]`]));
  // Your own items are addressed by id now (they may have no comment), and by our mark later.
  step('Switch off your own routes to the same addresses', extra.routes.map(r => [`/ip route set ${r.id} disabled=yes comment=${q(r.comment + off)}`, `/ip route set [find dst-address=${q(r.dst)} comment=${q(r.comment + off)}] disabled=no comment=${q(r.comment)}`]));
  step('Only one tunnel at a time', g.tunnels.filter(t => t !== start && g.was.on.includes(t.peer)).map(t => [`/ip ipsec peer disable [find name=${q(t.peer)}]`, `/ip ipsec peer enable [find name=${q(t.peer)}]`]));
  step('One policy per network, used by the tunnel that is on', [
    ...extra.policies.filter(p => !p.keep && !p.off).map(p => [`/ip ipsec policy set ${p.id} disabled=yes comment=${q(p.comment + off)}`, `/ip ipsec policy set ${net(p, p.comment + off)} disabled=no comment=${q(p.comment)}`]),
    ...extra.policies.filter(p => p.keep).map(p => [`/ip ipsec policy set ${p.id} peer=${q(start.peer)} proposal=${q(start.prop)} disabled=no comment=${q(tagFor(id))}`,
      `/ip ipsec policy set ${net(p, tagFor(id))} peer=${q(p.peer)} proposal=${q(p.prop)} disabled=${p.off ? 'yes' : 'no'} comment=${q(p.comment)}`]),
  ]);
  if (!g.was.on.includes(start.peer)) step('Switch the first tunnel on', [[`/ip ipsec peer enable [find name=${q(start.peer)}]`, `/ip ipsec peer disable [find name=${q(start.peer)}]`]]);
  const stored = { ...g, tunnels: g.tunnels.map(t => ({ ...t, now: undefined })) };
  step('The script that checks and switches', [[`/system script add name=${thing(id)} policy=${RIGHTS} comment=${q(NOTE)} source=${q(buildScript(stored, rosEscape))}`, `/system script remove [find name=${thing(id)}]`]]);
  step(auto ? `Run it every ${g.every} seconds` : `Run it every ${g.every} seconds (off until you switch it on)`, [[schedulerAdd(g, !auto, q), `/system scheduler remove [find name=${thing(id)}]`]]);
  return steps;
}

// Everything back to how it was before. Fixed commands: safe undo puts the same ones on a timer.
// The old tunnels are switched on first, so the time without a VPN stays short.
function removeCommands(g, rosEscape) {
  const q = (v) => `"${rosEscape(v)}"`, net = netOf(q), id = g.id, off = offMark(id);
  return [
    ...['', '-now', '-back'].map(x => `/system scheduler remove [find name=${thing(id)}${x}]`),
    `/system script remove [find name=${thing(id)}]`,
    ...g.tunnels.filter(t => g.was.on.includes(t.peer)).map(t => `/ip ipsec peer enable [find name=${q(t.peer)}]`),
    ...uniq(g.was.routes.map(r => `/ip route set [find dst-address=${q(r.dst)} comment=${q(r.comment + off)}] disabled=no comment=${q(r.comment)}`)),
    ...g.was.pol.filter(p => p.keep).map(p => `/ip ipsec policy set ${net(p, tagFor(id))} peer=${q(p.peer)} proposal=${q(p.prop)} disabled=${p.off ? 'yes' : 'no'} comment=${q(p.comment)}`),
    ...uniq(g.was.pol.filter(p => !p.keep && !p.off).map(p => `/ip ipsec policy set ${net(p, p.comment + off)} disabled=no comment=${q(p.comment)}`)),
    ...uniq(g.tunnels.map(t => `/ip route remove [find comment=${q(tagFor(id, `rt:${t.remote}`))}]`)),
    ...g.tunnels.filter(t => !g.was.on.includes(t.peer)).map(t => `/ip ipsec peer disable [find name=${q(t.peer)}]`),
    `/ip firewall nat remove [find comment=${q(tagFor(id, 'nat'))}]`,
    `/ip firewall filter remove [find comment=${q(tagFor(id, 'fw'))}]`,
    ...g.was.sched.map(n => `/system scheduler enable [find name=${q(n)}]`),
    ...g.was.watch.map(w => `/tool netwatch enable [find host=${q(w)}]`),
  ];
}

function createVpnBackup(deps) {
  const { rosPrint, rosPrintSafe, rosPrintWithIds, rosGet, rosRun, rosError, rosEscape, isIPv4, isPrivateIp, fetchWanStatus, placeBefore, readLog, takeConfigSnapshot, badInput, conflict, isMac } = deps;
  const q = (v) => `"${rosEscape(v)}"`;
  const notFound = (m) => Object.assign(new Error(m), { status: 404 });
  const queues = new WeakMap();
  const one = (conn, fn) => { const p = (queues.get(conn) || Promise.resolve()).then(fn, fn); queues.set(conn, p.catch(() => {})); return p; };
  const keyOf = (conn) => { const c = conn.config || {}; return `${c.host}|${c.port || c.apiPort || 'mac'}`; };
  const jobs = new Map();  // router|id → a test of all tunnels
  const cache = new Map(); // router → { at, groups } for the background monitor
  const pause = (ms) => new Promise(r => { setTimeout(r, ms).unref?.(); });

  async function readGroups(conn) {
    const rows = await rosPrint(conn, '/system script', { match: { name: `^${TAG}-[0-9]+$` } }), out = [];
    for (const r of rows) { const g = readScript(await rosGet(conn, '/system script', { name: r.name }, 'source')); if (g && thing(g.id) === r.name) out.push(g); }
    cache.set(keyOf(conn), { at: Date.now(), groups: out });
    return out.sort((a, b) => a.id - b.id);
  }

  async function readAll(conn) {
    // The timers are asked twice when needed: a busy router sometimes refuses once.
    const [lines, peers, idents, policyRows, live, addrs, routes, nat, filter, sched, groups] = await Promise.all([
      fetchWanStatus(conn), rosPrintSafe(conn, '/ip ipsec peer'), rosPrintSafe(conn, '/ip ipsec identity'), rosPrintWithIds(conn, '/ip ipsec policy').catch(() => []), rosPrintSafe(conn, '/ip ipsec active-peers'),
      rosPrintSafe(conn, '/ip address'), rosPrintWithIds(conn, '/ip route', { staticOnly: true }).catch(() => []), rosPrintSafe(conn, '/ip firewall nat'), rosPrintSafe(conn, '/ip firewall filter'), rosPrint(conn, '/system scheduler').catch(() => rosPrintSafe(conn, '/system scheduler')), readGroups(conn),
    ]);
    const policies = officePolicies(policyRows).map(p => ({ ...p, prop: p.row.proposal || 'default' }));
    const addr = addrs.filter(a => !yes(a.disabled)).map(a => ({ ip: String(a.address || '').split('/')[0], line: a.interface }));
    const lineNames = new Set(lines.map(l => l.name)), keyed = new Set(idents.filter(i => !yes(i.disabled)).map(i => i.peer));
    const tunnels = peers.filter(p => !yes(p.dynamic) && p.name && !yes(p.passive)).map(p => {
      const remote = String(p.address || '').replace(/\/32$/, ''), local = isIPv4(p.local_address) && p.local_address !== '0.0.0.0' ? p.local_address : '';
      const home = local ? addr.find(a => a.ip === local) : null;
      const up = live.find(a => a.remote_address === remote && (!local || a.local_address === local) && !yes(p.disabled));
      const problem = !isIPv4(remote) ? (/^(0\.0\.0\.0\/0|::\/0)$/.test(p.address || '') ? 'Waits for anybody: a server for phones, not a tunnel to one office.' : 'The other end is not one fixed IP address.')
        : local && !home ? `Its own address ${local} is not on this router.`
          : home && !lineNames.has(home.line) ? `Its own address ${local} is on ${home.line}, which is not an internet line.`
            : !keyed.has(p.name) ? 'It has no key (IPsec identity).' : '';
      return {
        name: p.name, remote, local, line: home && lineNames.has(home.line) ? home.line : '', mode: p.exchange_mode || 'main', profile: p.profile || 'default', on: !yes(p.disabled), problem,
        networks: policies.filter(x => x.peer === p.name).map(x => ({ src: x.src, dst: x.dst })),
        state: up ? up.state || 'established' : '', since: up ? up.uptime || '' : '', managed: (groups.find(g => g.tunnels.some(t => t.peer === p.name)) || {}).id || null,
      };
    });
    return { lines, tunnels, policies, addr, routes, nat, filter, sched, groups, lineNames };
  }

  // Scripts, schedulers and netwatch entries of the owner that switch the same tunnels.
  async function foreign(conn, peers, sched) {
    const touches = (text) => /ipsec/.test(text) && peers.some(p => text.includes(p));
    const sources = [], names = [];
    for (const x of (await rosPrintSafe(conn, '/system script', { match: { source: 'ipsec|script run' } })).filter(x => x.name && !x.name.startsWith(TAG)).slice(0, 25)) sources.push([x.name, await rosGet(conn, '/system script', { name: x.name }, 'source')]);
    const runs = (text) => touches(String(text || '')) || names.some(n => new RegExp(`(^|[\\s"'\\[;{/])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s"'\\];}])`).test(String(text || '')));
    // twice: a script can do nothing but start another one
    for (let i = 0; i < 2; i++) for (const [name, text] of sources) if (!names.includes(name) && runs(text)) names.push(name);
    const watch = await rosPrintSafe(conn, '/tool netwatch');
    return {
      scripts: names,
      sched: sched.filter(s => s.name && !s.name.startsWith(TAG) && s.name !== 'xplobox-undo' && runs(s.on_event)).map(s => ({ name: s.name, on: !yes(s.disabled), forgets: !!s.policy && !/(^|,)policy(,|$)/.test(s.policy) })),
      watch: watch.filter(w => w.host && (runs(w.down_script) || runs(w.up_script))).map(w => ({ host: w.host, on: !yes(w.disabled) })),
    };
  }

  const answers = async (conn, ip, src, count = 2) => { const t = pingTotals(await conn.execute(pingCmd(ip, count, src ? ` src-address=${src}` : ''))); return !!t && t.received > 0; };
  const inside = (nets, ip) => nets.some(n => covers(n, ip));

  // What VPN traffic meets in this router's firewall: FastTrack before any exception, and a rule
  // that keeps the other office from starting a connection to devices here.
  const SPECIAL = ['protocol', 'src_address_list', 'dst_address_list', 'src_mac_address', 'connection_mark', 'packet_mark', 'dst_address', 'dst_port', 'content', 'layer7_protocol', 'tls_host'];
  function firewallNeeds(all) {
    const on = all.filter.filter(r => r.chain === 'forward' && !yes(r.disabled) && !yes(r.dynamic)), nets = all.policies.filter(p => !p.disabled).map(p => p.dst);
    const plain = (r) => !SPECIAL.some(k => r[k]), isNew = (r) => !r.connection_state || /new/.test(r.connection_state);
    const fromLine = (r) => (!r.in_interface || all.lineNames.has(r.in_interface)) && (!r.in_interface_list || /^(wan|!lan)$/i.test(r.in_interface_list));
    const lets = (r, dir) => r.action === 'accept' && plain(r) && (r.ipsec_policy === `${dir},ipsec` || (!r.ipsec_policy && dir === 'in' && !!r.src_address && nets.length > 0 && nets.every(n => covers(r.src_address, n))));
    const missing = (at, ok) => at >= 0 && !on.slice(0, at).some(ok);
    const fast = on.findIndex(r => r.action === 'fasttrack-connection');
    const drop = on.findIndex(r => ['drop', 'reject'].includes(r.action) && plain(r) && !r.src_address && !r.ipsec_policy && fromLine(r) && isNew(r));
    return { fasttrack: ['in', 'out'].filter(d => missing(fast, r => lets(r, d))), closed: missing(drop, r => lets(r, 'in') && isNew(r)) };
  }

  async function overview(conn, { tests = {} } = {}) {
    const all = await readAll(conn), nets = all.policies.map(p => p.dst);
    const [lists, log, others] = await Promise.all([rosPrintSafe(conn, '/ip firewall address-list'), readLog(conn, '^XploBox office VPN [0-9]+: [a-z]').catch(() => []), foreign(conn, all.tunnels.map(t => t.name), all.sched)]);
    const need = firewallNeeds(all), label = (n) => (all.lines.find(l => l.name === n) || {}).comment || n;
    const groups = [];
    for (const g of all.groups) {
      const mine = all.policies.filter(p => p.comment === tagFor(g.id)), active = (mine[0] || {}).peer || '', s = all.sched.find(x => x.name === thing(g.id));
      const check = Object.fromEntries(await Promise.all(g.checks.map(async ip => [ip, await answers(conn, ip, g.src, 1).catch(() => null)])));
      const missing = g.tunnels.filter(t => !all.tunnels.some(x => x.name === t.peer)).map(t => t.peer);
      const moved = g.tunnels.filter(t => t.kind === 'ip').filter(t => { const l = all.lines.find(x => x.name === t.line); return l && l.gateway && l.gateway !== t.gw; }).map(t => label(t.line));
      const problem = !mine.length ? 'Its IPsec policy is gone, so nothing is checked. Remove it here and set it up again.'
        : missing.length ? `The tunnel ${missing.join(', ')} no longer exists.`
          : !s ? 'Its timer is gone from the router. Press Save under Settings to make it again.'
            : moved.length ? `The gateway of ${uniq(moved).join(', ')} has changed. Press Save under Settings to use the new one.` : '';
      groups.push({
        id: g.id, name: g.name, checks: g.checks, src: g.src, every: g.every, fails: g.fails, back: g.back, allowIn: !!g.allowIn, auto: !!s && !yes(s.disabled), active,
        networks: mine.map(p => ({ src: p.src, dst: p.dst })), working: Object.values(check).some(x => x === true), check, problem,
        tunnels: g.tunnels.map(t => ({ peer: t.peer, line: t.line, label: label(t.line), remote: t.remote, lineUp: (all.lines.find(l => l.name === t.line) || {}).status === 'up' })),
        turnedOff: [...g.was.sched, ...g.was.watch], test: view(jobs.get(`${keyOf(conn)}|${g.id}`)) || tests[g.id] || null,
        history: log.filter(e => String(e.message || '').startsWith(`XploBox office VPN ${g.id}: `)).slice(-12).reverse().map(e => ({ time: e.time || '', text: String(e.message).replace(/^XploBox office VPN \d+: /, '') })),
      });
    }
    const usable = all.tunnels.filter(t => !t.problem && !t.managed), withNet = usable.filter(t => t.networks.length);
    const listed = lists.map(e => String(e.address || '').replace(/\/32$/, '')).filter(a => isIPv4(a) && inside(nets, a));
    return {
      groups, tunnels: all.tunnels, networks: [...new Map(all.policies.filter(p => !p.disabled).map(p => [`${p.src}|${p.dst}`, { src: p.src, dst: p.dst }])).values()],
      lines: all.lines.map(l => ({ name: l.name, label: l.comment || '', ip: l.ip, gateway: l.gateway, kind: l.kind, status: l.status })),
      others, fasttrack: need.fasttrack.length > 0, closed: need.closed,
      suggestion: usable.length > 1 && withNet.length ? {
        tunnels: [...usable].sort((a, b) => Number(b.on) - Number(a.on)).slice(0, MAX_TUNNELS).map(t => ({ peer: t.name, line: t.line })),
        checks: uniq(listed).slice(0, MAX_CHECKS), src: (all.addr.find(a => inside(withNet.flatMap(t => t.networks.map(n => n.src)), a.ip)) || {}).ip || '',
      } : null,
    };
  }

  function settings(body, dst, own) {
    const checks = uniq((Array.isArray(body.checks) ? body.checks : []).map(x => String(x).trim()).filter(Boolean));
    if (!checks.length) throw badInput('Give at least one device in the other office that is always on, such as its router or server');
    if (checks.length > MAX_CHECKS) throw badInput(`At most ${MAX_CHECKS} devices to check`);
    for (const c of checks) {
      if (!isIPv4(c)) throw badInput(`${c.slice(0, 40)} is not an IP address`);
      if (!inside(dst, c)) throw badInput(`${c} is not in the network of the other office (${dst.join(', ')})`);
      if (own.includes(c)) throw badInput(`${c} is this router`);
    }
    const every = Number(body.every ?? 20), fails = Number(body.fails ?? 2), back = body.back ? String(body.back) : '';
    if (![10, 20, 30, 60].includes(every)) throw badInput('Check every 10, 20, 30 or 60 seconds');
    if (![2, 3, 4, 5].includes(fails)) throw badInput('Switch after 2 to 5 failed checks');
    if (back && !/^([01]\d|2[0-3]):[0-5]\d$/.test(back)) throw badInput('The time must look like 03:00');
    if (back > '23:49') throw badInput('Choose a time before 23:50');
    const name = String(body.name ?? '').trim() || 'Other office'; if (name.length > 40 || /[\x00-\x1f]/.test(name)) throw badInput('The name can have up to 40 characters');
    return { name, checks, every, fails, back };
  }
  // How a line is reached: its gateway now, how the script finds it later, and how it is tested.
  async function lineInfo(conn, l) {
    const ppp = l.kind === 'pppoe' || !isIPv4(l.gateway);
    const silent = !ppp && l.status === 'up' && !(await answers(conn, l.gateway, '', 2).catch(() => true)); // some providers never answer
    return { kind: l.kind === 'dhcp' ? 'dhcp' : 'ip', gw: l.kind === 'dhcp' ? '' : l.gateway, up: ppp || silent ? 'run' : 'ping', now: l.gateway };
  }

  async function plan(conn, body) {
    const all = await readAll(conn), warnings = [];
    const list = Array.isArray(body.tunnels) ? body.tunnels : [];
    if (list.length < 2) throw badInput('Choose at least two tunnels: one to use, and one as backup');
    if (list.length > MAX_TUNNELS) throw badInput(`At most ${MAX_TUNNELS} tunnels`);
    const tunnels = [];
    for (const x of list) {
      const p = all.tunnels.find(t => t.name === (x && x.peer)); if (!p) throw badInput('One of the tunnels does not exist on this router. Reload the page.');
      if (tunnels.some(t => t.peer === p.name)) throw badInput(`${p.name} is chosen twice`);
      if (p.managed) throw conflict(`${p.name} already belongs to another office VPN`);
      if (p.problem) throw badInput(`${p.name}: ${p.problem}`);
      const name = p.line || String(x.line || ''), l = all.lines.find(y => y.name === name);
      if (!l) throw badInput(`Choose the internet line for ${p.name}`);
      if (x.line && p.line && x.line !== p.line) throw badInput(`${p.name} always uses ${p.local}, which is on ${p.line}`);
      if (!l.gateway) throw badInput(`${name} has no gateway yet. Check that it is connected, then try again.`);
      if (tunnels.some(t => t.line === name && t.remote === p.remote)) throw badInput(`${p.name} uses the same line and the same other end as another tunnel, so it is no backup for it`);
      if (all.routes.some(r => String(r.comment || '').startsWith(`xplobox-line:tun:${p.remote}:`))) throw conflict(`"Internet per PC" chooses the line for ${p.remote} now. Set that tunnel to automatic there first.`);
      tunnels.push({ peer: p.name, line: name, remote: p.remote, ...(await lineInfo(conn, l)), prop: (all.policies.find(y => y.peer === p.name) || {}).prop || '' });
    }
    const weak = tunnels.filter(t => all.tunnels.find(x => x.name === t.peer).mode === 'aggressive').map(t => t.peer);
    if (weak.length) warnings.push(`"Aggressive" mode is used by: ${weak.join(', ')}. With a shared key that is weak: somebody who records the start of the connection can guess the key at home. IKEv2 on both ends is better.`);
    // the networks the tunnels carry
    const mine = all.policies.filter(p => tunnels.some(t => t.peer === p.peer)), nets = (peer) => mine.filter(p => p.peer === peer && !p.disabled).map(p => `${p.src} → ${p.dst}`).sort().join(', ');
    if (!mine.length) throw badInput('None of these tunnels has a policy, so the router does not know which network is behind them');
    const sets = uniq(tunnels.map(t => nets(t.peer)).filter(Boolean)); if (sets.length > 1) throw badInput(`These tunnels go to different networks (${sets.join(' / ')}), so they can't replace each other`);
    if (new Set(tunnels.map(t => t.line)).size === 1) warnings.push('All tunnels use the same internet line. When that line fails, the VPN fails too.');
    const live = (t) => all.tunnels.find(x => x.name === t.peer);
    const start = tunnels.find(t => live(t).on && live(t).state && nets(t.peer)) || tunnels.find(t => live(t).on && nets(t.peer)) || tunnels.find(t => live(t).on) || tunnels[0];
    const pol = [];
    for (const key of new Set(mine.map(p => `${p.src}|${p.dst}`))) {
      const same = mine.filter(p => `${p.src}|${p.dst}` === key), keep = same.find(p => p.peer === start.peer && !p.disabled) || same.find(p => !p.disabled) || same[0];
      for (const p of same) pol.push({ id: p.id, src: p.src, dst: p.dst, peer: p.peer, prop: p.prop, comment: p.comment, off: p.disabled, keep: p === keep });
    }
    for (const t of tunnels) t.prop ||= pol.find(p => p.keep).prop;
    const other = all.policies.filter(p => !p.disabled && !mine.includes(p) && pol.some(x => x.src === p.src && x.dst === p.dst));
    if (other.length) warnings.push(`${other.map(p => p.peer || 'Another tunnel').join(', ')} also has a policy for the same network. Only one of them can carry it.`);
    const src = uniq(pol.map(p => p.src)), dst = uniq(pol.map(p => p.dst));
    const from = all.addr.find(a => (body.src ? a.ip === body.src : true) && inside(src, a.ip));
    if (!from) throw badInput(`The router has no address of its own in ${src.join(', ')}, so it can't check the other office from there`);
    const s = settings(body, dst, all.addr.map(a => a.ip)), rivals = await foreign(conn, tunnels.map(t => t.peer), all.sched);
    const used = new Set(all.groups.map(g => g.id)); let id = 1; while (used.has(id)) id++;
    const need = firewallNeeds(all), allowIn = body.allowIn === true && need.closed;
    if (need.closed && !allowIn) warnings.push('The firewall lets nobody in the other office start a connection to devices here. That stays as it is; tick "The other office may reach devices here" to allow it.');
    const routes = all.routes.filter(r => tunnels.some(t => r.dst_address === `${t.remote}/32`) && !yes(r.dynamic) && !yes(r.disabled) && !r.routing_mark && (!r.routing_table || r.routing_table === 'main') && !/^xplobox-/.test(r.comment || ''))
      .map(r => ({ id: r.id, dst: r.dst_address, comment: r.comment || '' }));
    if ([...pol.filter(p => p.keep || !p.off), ...routes].some(x => !x.id)) throw new Error('The settings of the router changed while they were read. Try again.');
    const noId = (rows) => rows.map(x => ({ ...x, id: undefined }));
    const g = {
      v: 1, id, ...s, src: from.ip, ...(allowIn ? { allowIn: true } : {}), tunnels,
      was: { on: tunnels.filter(t => live(t).on).map(t => t.peer), pol: noId(pol), sched: rivals.sched.filter(x => x.on).map(x => x.name), watch: rivals.watch.filter(x => x.on).map(x => x.host), routes: noId(routes) },
    };
    const bad = natProblems(all.nat, pol.filter(p => p.keep).map(p => ({ ...p, disabled: false })), all.lineNames);
    const extra = { policies: pol, routes, natNets: bad.length ? pol.filter(p => p.keep) : [], natTop: await placeBefore(conn, '/ip firewall nat'), filter: allowIn ? ['in', 'out'] : need.fasttrack, filterTop: '' };
    if (extra.filter.length) {
      const at = (await rosPrintWithIds(conn, '/ip firewall filter', { staticOnly: true })).find(r => r.chain === 'forward'); // before FastTrack and before any drop
      extra.filterTop = at && at.id ? ` place-before=${at.id}` : '';
    }
    const names = [...rivals.sched.map(x => x.name), ...rivals.watch.map(x => x.host)];
    if (names.length) warnings.push(`This router already has its own automatic switching (${names.join(', ')}). Two at once would fight, so XploBox switches yours off. It is not deleted, and comes back when you remove this.`);
    const auto = body.auto === true;
    return { g, start, warnings: uniq(warnings), auto, steps: planCommands(g, { extra, start, auto }, rosEscape) };
  }

  const preview = async (conn, body) => { const p = await plan(conn, body); return { id: p.g.id, start: p.start.peer, warnings: p.warnings, steps: p.steps.map(s => ({ title: s.title, cmds: s.cmds.map(c => c[0]) })) }; };
  const needsLogin = (conn) => { if (isMac(conn)) throw conflict('Setting this up needs a normal login (SSH or API): the script is too long to type over a MAC address connection.'); };

  async function apply(conn, sessionId, body) {
    needsLogin(conn);
    const p = await plan(conn, body), undo = [];
    if (takeConfigSnapshot) try { await takeConfigSnapshot(conn, sessionId, 'Before the office VPN backup'); } catch { /* API logins can't export */ }
    try {
      for (const s of p.steps) for (const [cmd, back] of s.cmds) { undo.push(back); await rosRun(conn, cmd, s.title); }
      if (!(await readGroups(conn)).some(g => g.id === p.g.id)) throw new Error('the router did not store the script as it was sent');
      const kept = await rosPrint(conn, '/ip ipsec policy', { where: { comment: tagFor(p.g.id) } });
      if (kept.length !== p.g.was.pol.filter(x => x.keep).length) throw new Error('the router did not change the IPsec policy');
    } catch (err) {
      let clean = true;
      for (const cmd of uniq(undo.reverse())) { try { if (rosError(await conn.execute(cmd))) clean = false; } catch { clean = false; } }
      err.message = `Nothing was changed: ${err.message}${clean ? '' : ' (some steps could not be taken back; look at Change log)'}`;
      throw err;
    }
    jobs.delete(`${keyOf(conn)}|${p.g.id}`); // a test of an earlier set-up says nothing about this one
    // The tunnel may have to connect again: say whether it does, and don't show "does not answer" meanwhile.
    const w = await waitFor(conn, p.g, p.start.peer, Math.min(deps.switchSeconds || 15, 15));
    return { success: true, id: p.g.id, ok: w.ok, warnings: p.warnings, message: `Office VPN is set up. It uses ${p.start.peer} now${w.ok ? '' : ', but the other office does not answer yet'}. ${p.auto ? 'The router switches by itself.' : 'Test all tunnels, then switch automatic on.'}` };
  }

  const group = async (conn, id) => { const g = (await readGroups(conn)).find(x => x.id === Number(id)); if (!g) throw notFound('This office VPN no longer exists. Reload the page.'); return g; };
  const running = (conn, id) => { const j = jobs.get(`${keyOf(conn)}|${id}`); return !!(j && j.running); };
  const notTesting = (conn, g) => { if (running(conn, g.id)) throw conflict('The tunnels are being tested. Wait until that is done.'); };

  // One order for the router: it carries it out itself about a second later.
  async function order(conn, g, peer, { name = '-now', seconds = 1 } = {}) {
    const n = g.tunnels.findIndex(t => t.peer === peer) + 1; if (!n) throw badInput('Choose one of its tunnels');
    const timer = `${thing(g.id)}${name}`;
    await rosRun(conn, `/system scheduler remove [find name=${timer}]`, 'Switch the tunnel');
    await rosRun(conn, `/system scheduler add name=${timer} interval=${seconds}s policy=${RIGHTS} comment="XploBox: runs once" on-event=${q(`/system scheduler remove [find name=${timer}]; :global xbv${g.id}W ${n}; /system script run ${thing(g.id)}`)}`, 'Switch the tunnel');
  }
  const activeOf = async (conn, g) => ((await rosPrint(conn, '/ip ipsec policy', { where: { comment: tagFor(g.id) } }))[0] || {}).peer || '';

  // Waits until the VPN answers through this tunnel. The connection to the router may drop on the way.
  async function waitFor(conn, g, peer, seconds) {
    const began = Date.now(); let on = false;
    while (Date.now() - began < seconds * 1000) {
      await pause(deps.pollMs || 1500);
      try {
        if (!on) on = (await activeOf(conn, g)) === peer;
        if (on) for (const ip of g.checks) if (await answers(conn, ip, g.src, 1)) return { ok: true, seconds: Math.max(1, Math.round((Date.now() - began) / 1000)) };
      } catch { /* XploBox may be connected through this very VPN */ }
    }
    return { ok: false, seconds: Math.round((Date.now() - began) / 1000), switched: on };
  }

  async function switchTo(conn, body) {
    const g = await group(conn, body.id), peer = String(body.peer || ''); notTesting(conn, g);
    await order(conn, g, peer);
    const r = await waitFor(conn, g, peer, deps.switchSeconds || 25);
    return { success: true, ok: r.ok, message: r.ok ? `The VPN now runs through ${peer} (${r.seconds} s)` : r.switched ? `The router switched to ${peer}, but the other office does not answer yet. That can take a minute.` : 'The router has the order but has not confirmed it yet. Look again in a moment.' };
  }

  // ---------- Testing every tunnel, one after the other ----------
  const view = (j) => j && { running: j.running, at: j.at, results: j.results };
  async function startTest(conn, body, done = () => {}) {
    const g = await group(conn, body.id), key = `${keyOf(conn)}|${g.id}`; if (running(conn, g.id)) throw conflict('The test is already running');
    const first = await activeOf(conn, g); if (!g.tunnels.some(t => t.peer === first)) throw conflict('The VPN uses a tunnel that is not on this list. Choose one of them first.');
    const rest = g.tunnels.map(t => t.peer).filter(p => p !== first), limit = deps.testSeconds || TEST_SECONDS;
    // If XploBox stops halfway, the router goes back to the first tunnel by itself.
    await order(conn, g, first, { name: '-back', seconds: (rest.length + 1) * (limit + 10) + 60 });
    const job = { running: true, at: Date.now(), results: g.tunnels.map(t => ({ peer: t.peer, state: 'waiting', seconds: null })) }; jobs.set(key, job);
    const mark = (peer, x) => Object.assign(job.results.find(r => r.peer === peer), x);
    (async () => {
      try {
        for (const peer of [...rest, first]) {
          mark(peer, { state: 'testing' });
          for (let i = 0; ; i++) { try { await order(conn, g, peer); break; } catch (e) { if (i >= 5) throw e; await pause(3000); } }
          const r = await waitFor(conn, g, peer, limit); mark(peer, { state: r.ok ? 'ok' : 'failed', seconds: r.ok ? r.seconds : null });
        }
        await rosRun(conn, `/system scheduler remove [find name=${thing(g.id)}-back]`, 'Test finished');
      } catch { for (const r of job.results) if (r.state === 'testing' || r.state === 'waiting') r.state = 'unknown'; } // the router's own timer puts the first tunnel back
      job.running = false; job.at = Date.now(); done(g.id, view(job));
    })();
    return { success: true, message: 'The test has started. The VPN is interrupted for a moment at every switch.', test: view(job) };
  }

  async function setAuto(conn, body) {
    const g = await group(conn, body.id), on = body.on === true, name = thing(g.id);
    if (typeof body.on !== 'boolean') throw badInput('on must be true or false');
    if (!(await rosPrint(conn, '/system scheduler', { where: { name } })).length) throw conflict('Its timer is gone from the router. Press Save under Settings to make it again.');
    await rosRun(conn, `/system scheduler ${on ? 'enable' : 'disable'} [find name=${name}]`, 'Automatic switching');
    return { success: true, message: on ? 'The router now switches by itself when the VPN stops' : 'Automatic switching is off. The VPN stays on the tunnel it uses now.' };
  }

  async function saveSettings(conn, body) {
    needsLogin(conn);
    const g = await group(conn, body.id), all = await readAll(conn), name = thing(g.id); notTesting(conn, g);
    const next = { ...g, ...settings({ ...g, ...body }, uniq(g.was.pol.map(p => p.dst)), all.addr.map(a => a.ip)), tunnels: [] };
    for (const t of g.tunnels) { const l = all.lines.find(x => x.name === t.line), i = l && l.gateway ? await lineInfo(conn, l) : null; next.tunnels.push(i ? { ...t, kind: i.kind, gw: i.gw, up: i.up } : t); }
    await rosRun(conn, `/system script set [find name=${name}] source=${q(buildScript(next, rosEscape))}`, 'Save the settings');
    try {
      // Asked again, and strictly: readAll takes a failed answer as "no timers", and a second one can't be added.
      if ((await rosPrint(conn, '/system scheduler', { where: { name } })).length) await rosRun(conn, `/system scheduler set [find name=${name}] interval=${next.every}s`, 'Save the settings');
      else await rosRun(conn, schedulerAdd(next, true, q), 'Save the settings');
      const active = (all.policies.find(p => p.comment === tagFor(g.id)) || {}).peer, t = next.tunnels.find(x => x.peer === active), l = t && all.lines.find(x => x.name === t.line);
      if (l && l.gateway) await rosRun(conn, `/ip route set [find comment=${q(tagFor(g.id, `rt:${t.remote}`))}] gateway=${l.gateway}`, 'Save the settings');
    } catch (e) { await conn.execute(`/system script set [find name=${name}] source=${q(buildScript(g, rosEscape))}`).catch(() => {}); throw e; }
    await readGroups(conn);
    return { success: true, message: 'Saved' };
  }

  async function remove(conn, body) {
    const g = await group(conn, body.id); notTesting(conn, g);
    for (const cmd of removeCommands(g, rosEscape)) await rosRun(conn, cmd, 'Remove the office VPN backup');
    for (const v of VARS) await conn.execute(`/system script environment remove [find name=xbv${g.id}${v}]`).catch(() => {});
    jobs.delete(`${keyOf(conn)}|${g.id}`); await readGroups(conn);
    return { success: true, message: 'Removed. The VPN is set up as it was before.' };
  }

  // One more tunnel (IPsec peer) to the other office, with the settings of one that works.
  async function addTunnel(conn, body) {
    const all = await readAll(conn), like = all.tunnels.find(t => t.name === body.like); if (!like) throw badInput('Choose a tunnel to copy the settings from');
    const name = String(body.name || '').trim(); if (!/^[A-Za-z0-9._-]{1,32}$/.test(name)) throw badInput('Name: use letters, digits and . _ - (up to 32)');
    if ((await rosPrint(conn, '/ip ipsec peer')).some(p => p.name === name)) throw conflict(`There is already a tunnel called ${name}`);
    const remote = String(body.remote || '').trim(); if (!isIPv4(remote) || !range(remote)) throw badInput('The address of the other office must be an IP address like 203.0.113.5');
    const line = all.lines.find(l => l.name === body.line); if (!line) throw badInput('Choose an internet line');
    const key = String(body.secret ?? ''); if (key.length < 8 || key.length > 128 || /[\x00-\x1f\x7f]/.test(key)) throw badInput('The key must have 8 to 128 characters');
    const own = all.addr.filter(a => a.line === line.name).map(a => a.ip), local = line.kind === 'static' && own.length ? own[0] : '';
    if (all.tunnels.some(t => t.remote === remote && (t.line ? t.line === line.name : !local))) throw conflict('There is already a tunnel to that address on this line');
    const ident = (await rosPrint(conn, '/ip ipsec identity', { where: { peer: like.name } }))[0] || {};
    if (ident.auth_method && ident.auth_method !== 'pre-shared-key') throw badInput(`${like.name} logs in with "${ident.auth_method}", not with a shared key. Add this tunnel in WinBox.`);
    const more = ['my_id', 'remote_id', 'match_by'].filter(k => ident[k] && !/^(auto|ignore|remote-id)$/.test(ident[k])).map(k => ` ${k.replace(/_/g, '-')}=${q(ident[k])}`).join('');
    await rosRun(conn, `/ip ipsec peer add name=${name} address=${remote}/32${local ? ` local-address=${local}` : ''} profile=${q(like.profile)} exchange-mode=${like.mode} disabled=yes`, 'Add the tunnel');
    try { await rosRun(conn, `/ip ipsec identity add peer=${name} auth-method=pre-shared-key secret=${q(key)}${more}`, 'Add its key'); }
    catch (e) { await conn.execute(`/ip ipsec peer remove [find name=${name}]`).catch(() => {}); throw e; }
    const nat = local && isPrivateIp(local);
    return { success: true, message: `Tunnel ${name} is added, and off for now. The other office must accept it too: from ${local || `the address of ${line.name}`}, with the same key.${nat ? ' This line has a private address: the other office sees the address of your provider.' : ''}` };
  }

  // For the background monitor: which tunnel is used, and does the other office answer?
  async function state(conn) {
    const rows = await rosPrintSafe(conn, '/ip ipsec policy', { match: { comment: `^${TAG}:[0-9]+$` } }); if (!rows.length) return [];
    const c = cache.get(keyOf(conn)), fresh = c && Date.now() - c.at < 5 * 60000 && rows.every(r => c.groups.some(g => tagFor(g.id) === r.comment)), out = [];
    for (const g of fresh ? c.groups : await readGroups(conn)) {
      const peer = (rows.find(r => r.comment === tagFor(g.id)) || {}).peer; if (!peer || running(conn, g.id)) continue;
      let ok = false; for (const ip of g.checks) if (await answers(conn, ip, g.src)) { ok = true; break; }
      const t = g.tunnels.find(x => x.peer === peer); out.push({ id: g.id, name: g.name, peer, line: t ? t.line : '', first: g.tunnels[0].peer === peer, ok });
    }
    return out;
  }
  // For safe undo: the exact opposite of a set-up, and of a change of settings, that is about to happen.
  const wayBack = async (conn, body) => removeCommands((await plan(conn, body)).g, rosEscape);

  return {
    overview, preview, state, wayBack,
    apply: (conn, sid, body) => one(conn, () => apply(conn, sid, body)), switchTo: (conn, body) => one(conn, () => switchTo(conn, body)), startTest: (conn, body, done) => one(conn, () => startTest(conn, body, done)),
    setAuto: (conn, body) => one(conn, () => setAuto(conn, body)), saveSettings: (conn, body) => one(conn, () => saveSettings(conn, body)), remove: (conn, body) => one(conn, () => remove(conn, body)), addTunnel: (conn, body) => one(conn, () => addTunnel(conn, body)),
  };
}

module.exports = { createVpnBackup, buildScript, readScript, planCommands, removeCommands, thing, tagFor };
