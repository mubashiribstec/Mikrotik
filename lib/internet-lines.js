/*
 * Internet line per device: choose which internet connection (WAN) a PC or a VPN uses, and
 * which one takes over when it stops working.
 *
 * How it works on the router
 *   - Every line gets a public "probe" address that is only reachable through that line
 *     (a /32 route, scope 10). Default routes use the probe as their gateway with
 *     check-gateway=ping (recursive routing), so a line counts as down when the INTERNET
 *     behind it stops answering, not only when the cable is unplugged. No scripts run.
 *   - Every used pair (line, backup) has its own routing table: the line first, the backup
 *     second, then a blackhole, so a device never ends up on a line you did not choose.
 *   - A device is in the address list of its pair. Changing its line moves it to another
 *     list, which is one add and one remove: nothing else on the router changes.
 *   - Connections that come in from the internet are answered through the line they came in
 *     on, so port forwards and VPN servers keep working on all lines.
 *   - FastTrack ignores route marks, so marked connections are kept out of it.
 *
 * Nothing is stored in XploBox: the router's own configuration is the only record. Everything
 * is tagged "xplobox-line:…". Commands, rollback and RouterOS 6/7 differences are tested
 * against the mock router; real failover and return on MikroTik's virtual router (test/chr/).
 */
'use strict';

const { connectionRegex, pingCmd, pingTotals } = require('./ros-text.js');
const { yes } = require('./ipsec.js');

const TAG = 'xplobox-line';
const LOCAL = `${TAG}-local`;     // address list: destinations that never go through a chosen line
const DEV_MARK = TAG;             // connection mark of devices with a chosen line
const MAX_LINES = 8;
const PROBES = ['1.1.1.2', '9.9.9.10', '94.140.14.14', '208.67.222.220', '1.0.0.2', '149.112.112.10', '94.140.15.15', '208.67.220.222', '76.76.2.0', '185.228.168.9', '76.76.10.0', '185.228.169.9'];
const LOCAL_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16', '224.0.0.0/4'];
const TUNNEL_MENUS = {
  l2tp: ['/interface l2tp-client', 'connect_to', 'L2TP client'], sstp: ['/interface sstp-client', 'connect_to', 'SSTP client'],
  ovpn: ['/interface ovpn-client', 'connect_to', 'OpenVPN client'], pptp: ['/interface pptp-client', 'connect_to', 'PPTP client'],
  gre: ['/interface gre', 'remote_address', 'GRE tunnel'], ipip: ['/interface ipip', 'remote_address', 'IPIP tunnel'], eoip: ['/interface eoip', 'remote_address', 'EoIP tunnel'],
};

const c = (what) => `${TAG}:${what}`;
// `print terse` can put bare flags (fib, blackhole) right after a value; our tags have no spaces.
const tagOf = (row) => { const m = String(row.comment || '').split(/\s/)[0]; return m.startsWith(TAG + ':') ? m.slice(TAG.length + 1) : ''; };
const listName = (primary, backup, group) => `xplobox-${group ? 'grp' : 'via'}-${primary}${backup ? `_to_${backup}` : ''}`;
function parseListName(name) {
  const m = /^xplobox-(via|grp)-(.+)$/.exec(String(name || ''));
  if (!m) return null;
  const [primary, backup] = m[2].split('_to_');
  return { list: name, group: m[1] === 'grp', primary, backup: backup || null };
}

// ---------- What has to exist on the router (pure) ----------
// Each item: { menu, tag, cmd, label, at } — `at` says where a firewall rule goes.

function baseItems({ lines, v7, nets = [] }) {
  const items = [];
  const add = (menu, tag, params, label, at) => items.push({ menu, tag, cmd: `${menu} add ${params} comment="${c(tag)}"`, label, at });
  for (const w of lines) add('/ip route', `probe:${w.name}`, `dst-address=${w.probe}/32 gateway=${w.gateway} scope=10`, `${w.name}: test address ${w.probe}`);
  for (const w of lines) if (!w.masquerade) add('/ip firewall nat', `nat:${w.name}`, `chain=srcnat out-interface=${w.name} action=masquerade ipsec-policy=out,none`, `${w.name}: share the connection, but leave office VPN traffic alone`);
  for (const n of [...LOCAL_NETS, ...nets]) add('/ip firewall address-list', `local:${n}`, `list=${LOCAL} address=${n}`, `${n} stays local`);
  for (const w of lines) {
    const t = `xplobox-in-${w.name}`;
    if (v7) add('/routing table', `table:${t}`, `name=${t} fib`, `Routing table for replies on ${w.name}`);
    add('/ip route', `in:${w.name}`, `dst-address=0.0.0.0/0 gateway=${w.gateway} ${v7 ? 'routing-table' : 'routing-mark'}=${t} distance=1`, `Replies on ${w.name} go back out ${w.name}`);
  }
  for (const mark of [DEV_MARK, ...lines.map(w => `xplobox-in-${w.name}`)]) {
    add('/ip firewall filter', `nofast:${mark}`, `chain=forward action=accept connection-state=established,related connection-mark=${mark}`, 'Keep these connections out of FastTrack', 'fasttrack');
  }
  for (const w of lines) {
    const t = `xplobox-in-${w.name}`, notLocal = `dst-address-list=!${LOCAL}`;
    add('/ip firewall mangle', `mark-in:${w.name}`, `chain=prerouting in-interface=${w.name} connection-state=new connection-mark=no-mark action=mark-connection new-connection-mark=${t} passthrough=yes`, `Remember what came in on ${w.name}`, 'base');
    add('/ip firewall mangle', `reply:${w.name}`, `chain=prerouting in-interface=!${w.name} connection-mark=${t} ${notLocal} action=mark-routing new-routing-mark=${t} passthrough=no`, `Devices answer on ${w.name}`, 'base');
    add('/ip firewall mangle', `reply-router:${w.name}`, `chain=output connection-mark=${t} ${notLocal} action=mark-routing new-routing-mark=${t} passthrough=no`, `The router answers on ${w.name}`, 'base');
  }
  return items;
}

function viaItems({ via, probe, v7 }) {
  const items = [], t = via.list, at = via.group ? 'group' : 'single';
  const add = (menu, tag, params, label, where) => items.push({ menu, tag, cmd: `${menu} add ${params} comment="${c(tag)}"`, label, at: where });
  const table = `${v7 ? 'routing-table' : 'routing-mark'}=${t}`;
  const route = (n, line) => add('/ip route', `via:${t}:${n}`, `dst-address=0.0.0.0/0 gateway=${probe[line]} ${table} distance=${n} target-scope=11 check-gateway=ping`, `${n === 1 ? 'First' : 'Backup'}: ${line}`);
  if (v7) add('/routing table', `table:${t}`, `name=${t} fib`, 'Routing table for this choice');
  route(1, via.primary);
  if (via.backup) route(2, via.backup);
  add('/ip route', `via:${t}:stop`, `dst-address=0.0.0.0/0 ${v7 ? 'blackhole' : 'type=blackhole'} ${table} distance=250`, 'Never use a line you did not choose');
  const match = `chain=prerouting src-address-list=${t} dst-address-list=!${LOCAL} dst-address-type=!local`;
  add('/ip firewall mangle', `conn:${t}`, `${match} connection-mark=no-mark action=mark-connection new-connection-mark=${DEV_MARK} passthrough=yes`, 'Recognise these devices', at);
  add('/ip firewall mangle', `route:${t}`, `${match} connection-mark=${DEV_MARK} action=mark-routing new-routing-mark=${t} passthrough=no`, 'Send them through this choice', at);
  return items;
}

function createInternetLines(deps) {
  const { rosPrint, rosGet, rosPrintSafe, rosPrintWithIds, rosRun, rosError, rosEscape, rosToken, normMac, isIPv4, isPrivateIp, ipToInt, intToIp, detectMultiWan, fetchDhcpClients, takeConfigSnapshot, badInput, conflict } = deps;
  const notFound = (m) => Object.assign(new Error(m), { status: 404 });
  const tagged = { match: { comment: `^${TAG}:` } };

  // Two quick clicks must not run at the same time on one router.
  const queues = new WeakMap();
  function oneAtATime(conn, fn) {
    const run = (queues.get(conn) || Promise.resolve()).then(fn, fn);
    queues.set(conn, run.catch(() => {}));
    return run;
  }

  // ---------- Reading ----------
  async function readState(conn) {
    const [routes, entries, mangle, filter, nat, tables] = await Promise.all([
      rosPrint(conn, '/ip route', tagged), rosPrint(conn, '/ip firewall address-list', tagged), rosPrint(conn, '/ip firewall mangle', tagged),
      rosPrintSafe(conn, '/ip firewall filter', tagged), rosPrintSafe(conn, '/ip firewall nat', tagged), rosPrintSafe(conn, '/routing table', tagged),
    ]);
    const have = new Map(); // "menu|tag" → row
    for (const [menu, rows] of Object.entries({ '/ip route': routes, '/ip firewall address-list': entries, '/ip firewall mangle': mangle, '/ip firewall filter': filter, '/ip firewall nat': nat, '/routing table': tables })) {
      for (const r of rows) if (tagOf(r)) have.set(`${menu}|${tagOf(r)}`, r);
    }
    const probe = {};
    const choices = new Map(); // "dev:<mac>" / "user:<name>" / … → { list, primary, backup, addresses }
    for (const r of routes) { const m = /^probe:(.+)$/.exec(tagOf(r)); if (m) probe[m[1]] = String(r.dst_address || '').replace('/32', ''); }
    for (const e of entries) {
      const t = tagOf(e), via = parseListName(e.list);
      if (!via) continue;
      const prev = choices.get(t);
      choices.set(t, { ...via, addresses: [...(prev && prev.list === via.list ? prev.addresses : []), String(e.address || '')] });
    }
    const lineOfProbe = Object.fromEntries(Object.entries(probe).map(([w, h]) => [h, w]));
    const tunnels = new Map(); // remote ip → { primary, backup }
    for (const r of routes) {
      const m = /^tun:([\d.]+):([12])$/.exec(tagOf(r)); if (!m) continue;
      const cur = tunnels.get(m[1]) || { primary: null, backup: null };
      cur[m[2] === '1' ? 'primary' : 'backup'] = lineOfProbe[r.gateway] || null;
      tunnels.set(m[1], cur);
    }
    const isActive = (tag) => { const r = have.get(`/ip route|${tag}`); return r ? !!r.active : null; };
    // Which line a choice is using now: a line name, 'none' (all chosen lines are down), or null (unknown).
    const using = (prefix, choice) => isActive(`${prefix}:1`) ? choice.primary : isActive(`${prefix}:2`) ? choice.backup : isActive(`${prefix}:stop`) ? 'none' : null;
    // Does the internet behind a line answer? true / false / null (not in use, so not tested)
    const answers = (line) => {
      let seen = null;
      for (const r of routes) {
        const m = /^(?:via|tun):.+:([12])$/.exec(tagOf(r));
        if (!m || lineOfProbe[r.gateway] !== line) continue;
        if (r.active) return true;
        if (m[1] === '1') seen = false; // a first choice that is not active has failed its test
      }
      return seen;
    };
    return { have, probe, choices, tunnels, using, answers, installed: have.size > 0 };
  }

  function usableLines(det) {
    return det.wans.map(w => ({ ...w, usable: !!(rosToken(w.name, 32) && w.gateway && (isIPv4(w.gateway) || rosToken(w.gateway))) }));
  }

  // VPN clients that connect TO this router: single users, whole pools, WireGuard peers.
  async function readVpnClients(conn) {
    const [secrets, profiles, pools, active, peers, modeconf] = await Promise.all([
      rosPrintSafe(conn, '/ppp secret'), rosPrintSafe(conn, '/ppp profile'), rosPrintSafe(conn, '/ip pool'), rosPrintSafe(conn, '/ppp active'),
      rosPrintSafe(conn, '/interface wireguard peers'), rosPrintSafe(conn, '/ip ipsec mode-config'),
    ]);
    const rangesOf = (name) => String((pools.find(p => p.name === name) || {}).ranges || '').split(',').map(s => s.trim()).filter(r => /^[\d.]+(-[\d.]+)?$/.test(r));
    const out = [];
    for (const s of secrets) {
      if (!s.name) continue;
      const now = active.find(a => a.name === s.name);
      out.push({ type: 'vpn-user', id: s.name, tag: `user:${encodeURIComponent(s.name)}`, name: s.name, kind: (s.service || 'ppp').toUpperCase(), addresses: isIPv4(s.remote_address) ? [s.remote_address] : [], online: !!now, currentIp: now ? now.address : '', profile: s.profile || 'default' });
    }
    for (const p of peers) {
      const own = String(p.allowed_address || '').split(',').map(s => s.trim()).filter(a => /\/32$/.test(a) && isIPv4(a.slice(0, -3))).map(a => a.slice(0, -3));
      // Only a peer with single addresses is a phone or PC; networks behind a peer are a site-to-site link.
      if (own.length && !p.disabled) out.push({ type: 'wg-peer', id: p.public_key, tag: `peer:${encodeURIComponent(p.public_key)}`, name: p.name || p.comment || own[0], kind: 'WireGuard', addresses: own });
    }
    for (const p of profiles) {
      const r = rangesOf(p.remote_address);
      if (r.length) out.push({ type: 'vpn-pool', id: `ppp/${p.name}`, tag: `pool:ppp/${encodeURIComponent(p.name)}`, name: `Everyone on ${p.name}`, kind: 'VPN pool', addresses: r });
    }
    for (const m of modeconf) {
      const r = rangesOf(m.address_pool);
      if (r.length) out.push({ type: 'vpn-pool', id: `ike/${m.name}`, tag: `pool:ike/${encodeURIComponent(m.name)}`, name: `Everyone on ${m.name}`, kind: 'IPsec (IKEv2) pool', addresses: r });
    }
    return { clients: out, secrets, profiles, pools };
  }

  // VPN tunnels this router builds to somewhere else.
  async function readTunnels(conn) {
    const kinds = Object.entries(TUNNEL_MENUS);
    const [ipsec, wg, ...rest] = await Promise.all([rosPrintSafe(conn, '/ip ipsec peer'), rosPrintSafe(conn, '/interface wireguard peers'), ...kinds.map(([, [menu]]) => rosPrintSafe(conn, menu))]);
    const out = [];
    const [routes, lines] = await Promise.all([rosPrintSafe(conn, '/ip route'), rosPrintSafe(conn, '/ip address')]);
    const add = (kind, label, name, remote, fixedLocal) => {
      const ip = String(remote || '').replace(/\/32$/, '');
      if (!ip || /^(0\.0\.0\.0|::)(\/0)?$/.test(ip)) return; // accepts anyone: a server, not a tunnel
      const problem = !isIPv4(ip) ? 'Uses a name instead of an IP address, so its route cannot be fixed to a line.' : isPrivateIp(ipToInt(ip)) ? 'The other end is a private address, not on the internet.' : '';
      const fixed = fixedLocal && isIPv4(fixedLocal) && fixedLocal !== '0.0.0.0' ? fixedLocal : '';
      const home = fixed ? lines.find(a => String(a.address || '').split('/')[0] === fixed) : null;
      const note = fixed ? `This tunnel always uses the local address ${fixed}, so it only works on ${home ? home.interface : 'the line that has it'}. For a backup, use Office VPN.` : '';
      // The owner's own route to the other end would be used at the same time as the chosen one.
      const own = routes.filter(r => r.dst_address === `${ip}/32` && !yes(r.dynamic) && !yes(r.disabled) && !tagOf(r) && (!r.routing_table || r.routing_table === 'main') && !r.routing_mark);
      out.push({ type: 'tunnel', id: `${kind}:${name}`, name: name || ip, kind: label, remote: ip, problem, note, fixedLine: fixed ? (home ? home.interface : '?') : '', ownRoutes: own.map(r => r.comment || '') });
    };
    for (const p of ipsec) if (!p.disabled && !p.dynamic) add('ipsec', 'IPsec', p.name || p.address, p.address, p.local_address);
    for (const p of wg) if (!p.disabled && p.endpoint_address) add('wg', 'WireGuard', p.name || p.comment || p.public_key, p.endpoint_address);
    kinds.forEach(([kind, [, prop, label]], i) => { for (const r of rest[i]) if (!r.disabled) add(kind, label, r.name, r[prop], r.local_address); });
    return out;
  }

  async function readDevices(conn, wanNames) {
    const [leases, arp] = await Promise.all([fetchDhcpClients(conn), rosPrintSafe(conn, '/ip arp')]);
    const out = new Map();
    for (const l of leases) { const mac = normMac(l.mac); if (mac && isIPv4(l.ip) && l.ip !== '0.0.0.0') out.set(mac, { type: 'device', id: mac, tag: `dev:${mac}`, name: l.hostname || l.deviceName || '', addresses: [l.ip], lease: l.static ? 'static' : 'dynamic', online: l.status === 'bound' }); }
    // PCs with an address typed in by hand have no lease; the router still knows them from ARP.
    // One device can be there twice, with an address of before: the one that answers counts.
    const worth = (a) => (a.status === 'reachable' || a.status === 'permanent' ? 0 : !a.mac_address || /^(failed|incomplete)$/.test(a.status || '') || a.complete === 'false' || (a._flags && !a._flags.includes('C')) ? 2 : 1); // RouterOS 6 has no status, only the mark C
    for (const a of [...arp].sort((x, y) => worth(x) - worth(y))) { const mac = normMac(a.mac_address); if (mac && !out.has(mac) && !wanNames.has(a.interface) && isIPv4(a.address)) out.set(mac, { type: 'device', id: mac, tag: `dev:${mac}`, name: a.comment || '', addresses: [a.address], lease: 'none', online: true }); }
    return [...out.values()];
  }

  async function overview(conn) {
    const det = await detectMultiWan(conn);
    const [state, vpn, tunnels, v6, lb] = await Promise.all([readState(conn), readVpnClients(conn), readTunnels(conn), rosPrintSafe(conn, '/ipv6 address'), rosPrintSafe(conn, '/ip firewall mangle', { match: { comment: '^xplobox-lb' } })]);
    const lines = usableLines(det);
    const devices = await readDevices(conn, new Set(det.wans.map(w => w.name)));
    // A device that has a choice but is switched off and has no lease any more still gets a row.
    for (const [tag, ch] of state.choices) if (tag.startsWith('dev:') && !devices.some(d => d.tag === tag)) devices.push({ type: 'device', id: tag.slice(4), tag, name: '', addresses: ch.addresses, lease: 'none', online: false });
    const view = (x) => {
      const ch = state.choices.get(x.tag);
      const { tag, profile, ...pub } = x; // eslint-disable-line no-unused-vars
      return { ...pub, choice: ch ? { primary: ch.primary, backup: ch.backup } : null, using: ch ? state.using(`via:${ch.list}`, ch) : null,
        moved: !!(ch && x.addresses.length && !x.addresses.every(a => ch.addresses.includes(a))) };
    };
    const outdated = lines.filter(l => l.usable && state.have.has(`/ip route|probe:${l.name}`) && state.have.get(`/ip route|probe:${l.name}`).gateway !== l.gateway).map(l => l.name);
    return {
      routerOs: det.version, installed: state.installed, loadBalancing: lb.length > 0,
      ipv6: v6.some(a => /^[23]/.test(String(a.address || '')) && !a.disabled),
      outdated,
      lines: lines.map(l => ({ name: l.name, label: l.comment || '', ip: l.ip, gateway: l.gateway, status: l.status, detail: l.detail, usable: l.usable, isDefault: !!l.routeActive, answers: state.answers(l.name) })),
      devices: devices.map(view), vpn: vpn.clients.map(view),
      tunnels: tunnels.map(({ ownRoutes, ...t }) => { const ch = state.tunnels.get(t.remote) || null; return { ...t, ownRoute: ownRoutes.length > 0, choice: ch, using: ch ? state.using(`tun:${t.remote}`, ch) : null }; }),
    };
  }

  // ---------- Changing ----------
  // Where a new firewall rule goes. Order in mangle: single devices, groups (pools), base rules,
  // then everything else (load balancing, the owner's own rules).
  const RANK = { single: 0, group: 1, base: 2 };
  function rankOf(row) {
    const t = tagOf(row); if (!t) return 3;
    if (/^(conn|route):/.test(t)) return t.includes(':xplobox-grp-') ? 1 : 0;
    return 2;
  }
  async function placement(conn, menu, at) {
    const rows = await rosPrintWithIds(conn, menu, { staticOnly: true });
    const row = at === 'fasttrack' ? rows.find(r => r.action === 'fasttrack-connection' && r.chain === 'forward') : rows.find(r => rankOf(r) > RANK[at]);
    if (!row) return at === 'fasttrack' ? null : '';
    return row.id ? ` place-before=${row.id}` : ` place-before=${row.numbers}`;
  }

  // Adds what is missing. Returns how to undo it.
  async function addMissing(conn, items, have, undo) {
    const places = new Map();
    let n = 0;
    for (const it of items) {
      if (have.has(`${it.menu}|${it.tag}`)) continue;
      let cmd = it.cmd;
      if (it.at) {
        const key = `${it.menu}|${it.at}`;
        if (!places.has(key)) places.set(key, await placement(conn, it.menu, it.at));
        const p = places.get(key);
        if (p === null) continue; // no FastTrack rule on this router: nothing to stay out of
        cmd += p;
      }
      undo.push(`${it.menu} remove [find comment="${c(it.tag)}"]`);
      await rosRun(conn, cmd, it.label);
      have.set(`${it.menu}|${it.tag}`, {});
      n++;
    }
    return n;
  }

  async function pings(conn, host) {
    try {
      const t = pingTotals(await conn.execute(pingCmd(host)));
      return !!t && t.received > 0;
    } catch { return false; }
  }

  // XploBox before 2.4 shared a line without this: traffic for an office VPN got another sender
  // address there and missed its tunnel.
  async function repairNat(conn, state) {
    for (const [key, row] of state.have) if (key.startsWith('/ip firewall nat|nat:') && row.action === 'masquerade' && !row.ipsec_policy) await rosRun(conn, `/ip firewall nat set [find comment="${c(tagOf(row))}"] ipsec-policy=out,none`, 'Leave office VPN traffic alone');
  }

  // Makes sure the shared part exists for every usable line and follows the current gateways.
  async function ensureBase(conn, det, state, undo, wanted) {
    const v7 = det.rosMajor >= 7;
    const free = PROBES.filter(p => !Object.values(state.probe).includes(p));
    const lines = usableLines(det).filter(l => l.usable).slice(0, MAX_LINES).map(l => ({
      name: l.name, gateway: l.gateway, kind: l.kind, up: l.status === 'up', isNew: !state.probe[l.name], probe: state.probe[l.name] || free.shift(),
      masquerade: det.masqIfaces.has(l.name) || (det.wanList.has(l.name) && det.masqLists.has('WAN')),
    }));
    for (const l of lines) for (const t of [`probe:${l.name}`, `in:${l.name}`]) {
      const cur = state.have.get(`/ip route|${t}`);
      if (cur && cur.gateway !== l.gateway) await rosRun(conn, `/ip route set [find comment="${c(t)}"] gateway=${l.gateway}`, `${l.name}: new gateway`);
    }
    const wanNets = new Set(det.addresses.filter(a => det.wans.some(w => w.name === a.interface)).map(a => a.net));
    const nets = det.connected.filter(n => !wanNets.has(n) && !isPrivateIp(ipToInt(n.split('/')[0])) && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(n));
    await repairNat(conn, state);
    const items = baseItems({ lines, v7, nets: [...new Set([...nets, ...(det.officeNets || []).filter(n => !isPrivateIp(ipToInt(n.split('/')[0])))])] });
    const probeItems = items.filter(i => i.tag.startsWith('probe:'));
    let added = await addMissing(conn, probeItems, state.have, undo);
    // A provider may drop pings to one of the test addresses; use one that answers.
    const answers = {};
    await Promise.all(lines.filter(l => l.isNew || wanted.includes(l.name)).map(async (l) => {
      answers[l.name] = l.up ? await pings(conn, l.probe) : false;
      for (let i = 0; l.isNew && l.up && !answers[l.name] && i < 2 && free.length; i++) {
        const next = free.shift();
        await rosRun(conn, `/ip route set [find comment="${c(`probe:${l.name}`)}"] dst-address=${next}/32`, `${l.name}: other test address`);
        l.probe = next; answers[l.name] = await pings(conn, next);
      }
      state.probe[l.name] = l.probe;
    }));
    added += await addMissing(conn, items, state.have, undo);
    // When the provider hands out a new gateway, the router updates the two routes itself.
    const notes = [];
    for (const l of lines.filter(x => x.kind === 'dhcp')) {
      const script = det.dhcpClients.some(d => d.interface === l.name) ? await rosGet(conn, '/ip dhcp-client', { interface: l.name }, 'script') : '';
      if (script.includes(c(`probe:${l.name}`))) continue;
      if (script.trim()) { notes.push(`${l.name} already has its own DHCP script, so XploBox left it alone. If the provider changes the gateway, open this page and choose the line again.`); continue; }
      const src = `:if ($bound=1) do={${['probe', 'in'].map(k => `/ip route set [find comment="${c(`${k}:${l.name}`)}"] gateway=$"gateway-address"`).join('; ')}}`;
      undo.push(`/ip dhcp-client set [find interface="${l.name}"] script=""`);
      await rosRun(conn, `/ip dhcp-client set [find interface="${l.name}"] script="${rosEscape(src)}"`, `${l.name}: follow gateway changes`);
      added++;
    }
    return { v7, lines, answers, notes, added };
  }

  // Ends the target's open connections so the new line is used at once.
  async function dropConnections(conn, addresses, side = 'src-address') {
    for (const a of addresses) {
      const re = connectionRegex(a);
      if (re) try { await conn.execute(`/ip firewall connection remove [find ${side}~"${rosEscape(re)}"]`); } catch { /* they end by themselves */ }
    }
  }

  // The owner's own route to a tunnel's other end is switched off while a line is chosen; its
  // comment says so, and is what it was before when the choice is gone.
  const offMark = (remote) => ` (off: XploBox chose the line for ${remote})`;
  async function ownRoutesBack(conn, remote) {
    for (const row of await rosPrintWithIds(conn, '/ip route', { match: { comment: '\\(off: XploBox chose the line for [0-9.]+\\)$' } })) {
      const m = /^(.*?) ?\(off: XploBox chose the line for ([\d.]+)\)$/.exec(row.comment || '');
      if (m && row.id && (!remote || m[2] === remote)) await rosRun(conn, `/ip route set ${row.id} disabled=no comment="${rosEscape(m[1])}"`, 'Your own route is on again');
    }
  }

  async function dropUnusedChoice(conn, list, v7) {
    const left = await rosPrint(conn, '/ip firewall address-list', { where: { list } });
    if (left.length) return;
    for (const [menu, t] of [['/ip firewall mangle', `conn:${list}`], ['/ip firewall mangle', `route:${list}`], ['/ip route', `via:${list}:1`], ['/ip route', `via:${list}:2`], ['/ip route', `via:${list}:stop`], ...(v7 ? [['/routing table', `table:${list}`]] : [])]) {
      await rosRun(conn, `${menu} remove [find comment="${c(t)}"]`, 'Tidy up the old choice');
    }
  }

  async function removeEverything(conn, det) {
    const t = `[find comment~"^${TAG}:"]`;
    const menus = ['/ip firewall mangle', '/ip firewall filter', '/ip firewall address-list', '/ip firewall nat', '/ip route', ...(det.rosMajor >= 7 ? ['/routing table'] : [])];
    for (const m of menus) await rosRun(conn, `${m} remove ${t}`, 'Remove internet line rules');
    await ownRoutesBack(conn);
    for (const d of det.dhcpClients) if (d.script && rosToken(d.interface) && (await rosGet(conn, '/ip dhcp-client', { interface: d.interface }, 'script')).includes(`${TAG}:`)) await rosRun(conn, `/ip dhcp-client set [find interface="${d.interface}"] script=""`, 'Remove the gateway script');
  }

  // A VPN user needs an address of their own: the first free one next to the server's address.
  async function fixUserAddress(conn, target, vpn, state) {
    const profile = vpn.profiles.find(p => p.name === target.profile) || {};
    const local = profile.local_address;
    if (!isIPv4(local)) throw badInput(`"${target.name}" has no fixed address and its profile "${target.profile}" has no local address, so XploBox can't give it one. Set a remote address for this user in WinBox, or choose a line for the whole VPN instead.`);
    const [leases, addrs, arp, dhcpPools] = await Promise.all([rosPrintSafe(conn, '/ip dhcp-server lease'), rosPrintSafe(conn, '/ip address'), rosPrintSafe(conn, '/ip arp'), Promise.resolve(vpn.pools)]);
    const used = new Set([local, ...vpn.secrets.map(s => s.remote_address), ...leases.map(l => l.address), ...arp.map(a => a.address), ...addrs.map(a => String(a.address || '').split('/')[0]), ...[...state.choices.values()].flatMap(x => x.addresses)]);
    const ranges = dhcpPools.flatMap(p => String(p.ranges || '').split(',')).map(r => r.trim().split('-')).filter(r => isIPv4(r[0])).map(([a, b]) => [ipToInt(a), ipToInt(b || a)]);
    const base = (ipToInt(local) & 0xFFFFFF00) >>> 0;
    for (let i = 254; i > 1; i--) {
      const n = base + i, ip = intToIp(n);
      if (!used.has(ip) && !ranges.some(([a, b]) => n >= a && n <= b)) {
        await rosRun(conn, `/ppp secret set [find name="${rosEscape(target.id)}"] remote-address=${ip}`, 'Give the VPN user a fixed address');
        return ip;
      }
    }
    throw conflict(`No free address left in ${intToIp(base)}/24 for "${target.name}".`);
  }

  async function assign(conn, sessionId, body) {
    const { type, id } = body.target || {};
    if (!['device', 'vpn-user', 'vpn-pool', 'wg-peer', 'tunnel'].includes(type) || typeof id !== 'string' || !id || id.length > 200) throw badInput('Choose a device or VPN first');
    const det = await detectMultiWan(conn);
    const lines = usableLines(det);
    const pick = (v, what) => {
      if (v === null || v === undefined || v === '') return null;
      const l = typeof v === 'string' && lines.find(x => x.name === v);
      if (!l) throw badInput(`${what}: this router has no internet line with that name`);
      if (!l.usable) throw badInput(`${l.name} has no gateway yet. Check that it is connected, then try again.`);
      return l.name;
    };
    const primary = pick(body.primary, 'Line'), backup = pick(body.backup, 'Backup');
    if (backup && !primary) throw badInput('Choose the main line first');
    if (backup && backup === primary) throw badInput('The backup must be a different line');

    const state = await readState(conn);
    const vpn = type.startsWith('vpn') || type === 'wg-peer' ? await readVpnClients(conn) : null;
    let target;
    if (type === 'tunnel') target = (await readTunnels(conn)).find(t => t.id === id);
    else if (type === 'device') { const mac = normMac(id); target = mac && (await readDevices(conn, new Set(det.wans.map(w => w.name)))).find(d => d.id === mac); }
    else target = vpn.clients.find(x => x.type === type && x.id === id);
    // An unknown target can still be set back to automatic (a PC that is gone).
    if (!target && !primary && type === 'device' && normMac(id) && state.choices.has(`dev:${normMac(id)}`)) target = { type, id: normMac(id), tag: `dev:${normMac(id)}`, name: '', addresses: state.choices.get(`dev:${normMac(id)}`).addresses };
    if (!target) throw notFound(type === 'device' ? 'The router does not see this device now. Switch it on and try again.' : 'This VPN no longer exists. Reload the page.');
    if (target.problem && primary) throw badInput(target.problem);
    if (primary && target.fixedLine && (backup || primary !== target.fixedLine)) throw badInput(`${target.name || target.remote} always uses an address of ${target.fixedLine === '?' ? 'another line' : target.fixedLine}, so ${backup ? 'a backup line' : primary} can't carry it. Open VPN → Office VPN: there each line gets its own tunnel, and the router switches between them.`);
    const label = target.name || (target.addresses || [])[0] || target.remote || target.id;

    if (!state.installed && !primary) return { success: true, message: `${label} already uses the automatic line`, warnings: [] };
    if (!state.installed && takeConfigSnapshot) try { await takeConfigSnapshot(conn, sessionId, 'Before choosing internet lines'); } catch { /* API logins can't export */ }

    const undo = [];
    const warnings = [];
    try {
      if (!primary) {
        if (type === 'tunnel') {
          await rosRun(conn, `/ip route remove [find comment~"^${TAG}:tun:${target.remote.replace(/\./g, '\\\\.')}:"]`, 'Back to the automatic line');
          await ownRoutesBack(conn, target.remote);
          await dropConnections(conn, [target.remote], 'dst-address');
        } else {
          await rosRun(conn, `/ip firewall address-list remove [find comment="${c(target.tag)}"]`, 'Back to the automatic line');
          const old = state.choices.get(target.tag);
          await dropConnections(conn, old ? old.addresses : target.addresses);
          if (old) await dropUnusedChoice(conn, old.list, det.rosMajor >= 7);
        }
        const after = await readState(conn);
        if (!after.choices.size && !after.tunnels.size) await removeEverything(conn, det);
        return { success: true, message: `${label} uses the automatic line again`, warnings };
      }

      const base = await ensureBase(conn, det, state, undo, [primary, backup]);
      warnings.push(...base.notes);
      const silent = [primary, backup].filter(l => l && base.answers[l] === false);
      if (silent.length === (backup ? 2 : 1)) warnings.push(`${silent.join(' and ')} ${silent.length > 1 ? 'do' : 'does'} not answer right now, so ${label} has no internet until ${silent.length > 1 ? 'one' : 'it'} works again.`);
      else if (silent.length) warnings.push(silent[0] === primary ? `${primary} does not answer right now, so ${label} uses ${backup} until it does.` : `The backup ${backup} does not answer right now.`);

      if (type === 'tunnel') {
        for (const row of await rosPrintWithIds(conn, '/ip route', { where: { 'dst-address': `${target.remote}/32` } })) {
          if (yes(row.dynamic) || yes(row.disabled) || tagOf(row) || !row.id || row.routing_mark || (row.routing_table && row.routing_table !== 'main')) continue;
          undo.push(`/ip route set ${row.id} disabled=no comment="${rosEscape(row.comment || '')}"`);
          await rosRun(conn, `/ip route set ${row.id} disabled=yes comment="${rosEscape(`${row.comment || ''}${offMark(target.remote)}`)}"`, 'Switch off your own route to the other end');
          warnings.push(`Your own route to ${target.remote}${row.comment ? ` ("${row.comment}")` : ''} is switched off while XploBox chooses the line. It comes back when you set this tunnel to automatic.`);
        }
        for (const [n, line] of [[1, primary], [2, backup]]) {
          const tag = `tun:${target.remote}:${n}`, exists = state.have.has(`/ip route|${tag}`);
          if (line && exists) await rosRun(conn, `/ip route set [find comment="${c(tag)}"] gateway=${base.lines.find(l => l.name === line).probe}`, 'Tunnel line');
          else if (line) { undo.push(`/ip route remove [find comment="${c(tag)}"]`); await rosRun(conn, `/ip route add dst-address=${target.remote}/32 gateway=${base.lines.find(l => l.name === line).probe} distance=${n} target-scope=11 check-gateway=ping comment="${c(tag)}"`, 'Tunnel line'); }
          else if (exists) await rosRun(conn, `/ip route remove [find comment="${c(tag)}"]`, 'Tunnel backup');
        }
        await dropConnections(conn, [target.remote], 'dst-address');
        if (target.note) warnings.push(target.note);
        return { success: true, message: `${label} now goes through ${primary}${backup ? `, backup ${backup}` : ''}. The tunnel reconnects by itself, which can take a minute or two.`, warnings };
      }

      let addresses = target.addresses;
      if (type === 'device' && target.lease === 'dynamic') await rosRun(conn, `/ip dhcp-server lease make-static [find mac-address="${target.id}" dynamic=yes]`, 'Keep this device on the same address');
      if (type === 'device' && target.lease === 'none') warnings.push('This device has no address from the router. If its address changes, choose its line again.');
      if (type === 'vpn-user' && !addresses.length) {
        addresses = [await fixUserAddress(conn, target, vpn, state)];
        warnings.push(`${label} now always gets the address ${addresses[0]}. ${target.online ? 'Disconnect and connect that VPN once' : 'It applies the next time they connect'}.`);
      }

      const via = { list: listName(primary, backup, type === 'vpn-pool'), group: type === 'vpn-pool', primary, backup };
      const old = state.choices.get(target.tag);
      const probe = Object.fromEntries(base.lines.map(l => [l.name, l.probe]));
      await addMissing(conn, viaItems({ via, probe, v7: base.v7 }), state.have, undo);
      const same = old && old.list === via.list && old.addresses.length === addresses.length && addresses.every(a => old.addresses.includes(a));
      if (!same) {
        // First into the new list, then out of the old one: the device is never without a rule.
        const oldIds = old ? (await rosPrintWithIds(conn, '/ip firewall address-list', { where: { comment: c(target.tag) } })).map(r => r.id).filter(Boolean) : [];
        const oldLeft = old && old.list === via.list ? new Set(old.addresses) : new Set();
        for (const a of addresses) {
          if (oldLeft.has(a)) continue;
          undo.push(`/ip firewall address-list remove [find list="${via.list}" address="${a}"]`);
          await rosRun(conn, `/ip firewall address-list add list=${via.list} address=${a} comment="${c(target.tag)}"`, `Choose ${primary} for ${label}`);
        }
        if (old && old.list !== via.list) await rosRun(conn, `/ip firewall address-list remove [find list="${old.list}" comment="${c(target.tag)}"]`, 'Leave the old line');
        else if (old) for (const row of (await rosPrintWithIds(conn, '/ip firewall address-list', { where: { comment: c(target.tag) } })).filter(r => oldIds.includes(r.id) && !addresses.includes(r.address))) await rosRun(conn, `/ip firewall address-list remove ${row.id}`, 'Remove the old address');
        // The switch is done. What follows is tidying up, and must not undo it.
        undo.length = 0;
        await dropConnections(conn, [...new Set([...addresses, ...(old ? old.addresses : [])])]);
        if (old && old.list !== via.list) try { await dropUnusedChoice(conn, old.list, base.v7); } catch (e) { warnings.push(`The old choice could not be tidied up completely (${e.message}). It is no longer used.`); }
      }
      return { success: true, message: `${label} now uses ${primary}${backup ? `, backup ${backup}` : ', without a backup'}`, warnings };
    } catch (err) {
      // Undo only what this change added; earlier choices stay as they were.
      let clean = true;
      for (const cmd of undo.reverse()) { try { if (rosError(await conn.execute(cmd))) clean = false; } catch { clean = false; } }
      err.message = `Nothing was changed for ${label}: ${err.message}${clean ? '' : ' (some leftovers could not be removed; use "Remove all" and choose again)'}`;
      throw err;
    }
  }

  // Which line every choice uses now, for the background monitor.
  async function inUse(conn) {
    const s = await readState(conn), out = [];
    for (const [tag, ch] of s.choices) {
      const [kind, ...rest] = tag.split(':'), id = rest.join(':');
      out.push({ tag, mac: kind === 'dev' ? id : '', name: kind === 'dev' ? '' : kind === 'pool' ? `VPN ${decodeURIComponent(id).replace(/^\w+\//, '')}` : `VPN ${decodeURIComponent(id)}`, address: ch.addresses[0], primary: ch.primary, using: s.using(`via:${ch.list}`, ch) });
    }
    for (const [ip, ch] of s.tunnels) out.push({ tag: `tun:${ip}`, mac: '', name: `VPN tunnel to ${ip}`, address: ip, primary: ch.primary, using: s.using(`tun:${ip}`, ch) });
    return out;
  }

  // Test addresses only: lets XploBox check the internet behind every line, without choosing
  // a line for any device. They are the same ones a choice uses later.
  async function enableChecks(conn) {
    const [det, state] = await Promise.all([detectMultiWan(conn), readState(conn)]);
    const free = PROBES.filter(p => !Object.values(state.probe).includes(p)), undo = [];
    const lines = usableLines(det).filter(l => l.usable).slice(0, MAX_LINES).map(l => ({ name: l.name, gateway: l.gateway, probe: state.probe[l.name] || free.shift(), masquerade: true }));
    if (!lines.length) throw conflict('No working internet line was found');
    try {
      const added = await addMissing(conn, baseItems({ lines, v7: det.rosMajor >= 7 }).filter(i => i.tag.startsWith('probe:')), state.have, undo);
      for (const l of lines) { const cur = state.have.get(`/ip route|probe:${l.name}`); if (cur && cur.gateway && cur.gateway !== l.gateway) await rosRun(conn, `/ip route set [find comment="${c(`probe:${l.name}`)}"] gateway=${l.gateway}`, `${l.name}: new gateway`); }
      return { success: true, added, message: `XploBox now checks the internet behind ${lines.length === 1 ? 'your line' : `all ${lines.length} lines`}` };
    } catch (e) { for (const cmd of undo.reverse()) { try { await conn.execute(cmd); } catch { /* reported below */ } } throw e; }
  }

  return {
    overview, inUse,
    enableChecks: (conn) => oneAtATime(conn, () => enableChecks(conn)),
    assign: (conn, sessionId, body) => oneAtATime(conn, () => assign(conn, sessionId, body)),
    removeAll: (conn) => oneAtATime(conn, async () => { await removeEverything(conn, await detectMultiWan(conn)); return { success: true, message: 'All devices and VPNs use the automatic line again' }; }),
    // A device got another reserved address: its choice follows.
    deviceMoved: async (conn, mac, ip) => {
      if ((await rosPrintSafe(conn, '/ip firewall address-list', { where: { comment: c(`dev:${mac}`) } })).length) await rosRun(conn, `/ip firewall address-list set [find comment="${c(`dev:${mac}`)}"] address=${ip}`, 'Move the internet line to the new address');
    },
  };
}

module.exports = { createInternetLines, baseItems, viaItems, connectionRegex, parseListName, listName, PROBES };
