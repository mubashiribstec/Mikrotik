/*
 * What can go wrong with this change? Asked before the change is sent to the router.
 *
 * Fixed rules in XploBox: no internet and no AI needed. The settings that matter are read from the
 * router, the change is made on that copy, and both are compared:
 *
 *   Can you still reach the router? Is the internet still there? Can strangers get in? Which
 *   devices, VPNs and lines are cut off?
 *
 * No risk found → the button works with one click. A risk → the page shows it in simple words and
 * asks once. The same rules look at buttons (ROUTES), AI plans and typed commands (ros-changes.js).
 *
 * It is a model, not the router: "no risk found" is not a promise. That is what safe undo is for.
 */
'use strict';

const { yes, range, covers, overlaps, officePolicies, natProblems } = require('./ipsec.js');
const { classify } = require('./ros-safety.js');
const { readChanges } = require('./ros-changes.js');
const { rosMs } = require('./ros-text.js');

// id: [how bad, what the user reads]. Names and addresses go in `detail`, so that the text can be translated.
const RISKS = {
  'cut-port': ['bad', 'You are connected through this port. You lose the connection to the router.'],
  'cut-address': ['bad', 'You reach the router at this address. You lose the connection to it.'],
  'cut-route': ['bad', 'Your own connection uses this route. You lose the connection to the router.'],
  'cut-firewall': ['bad', 'This blocks your own computer. You can no longer log in to the router.'],
  'cut-service': ['bad', 'XploBox uses this service to reach the router. You lose the connection.'],
  'cut-nat': ['bad', 'This also catches your own connection to the router. You can no longer log in.'],
  'cut-vpn': ['bad', 'You are connected over this VPN. You lose the connection to the router.'],
  'cut-wan': ['bad', 'You are connected from the internet. After this you can only log in at home or over a VPN.'],
  'cut-maybe': ['bad', 'You may lose your own connection to the router. XploBox can\'t tell for sure.'],
  'net-off': ['bad', 'The internet stops for everybody.'],
  'net-sharing': ['bad', 'Without internet sharing (NAT), no device behind the router can use the internet.'],
  'net-blocked': ['bad', 'This blocks the internet for every device.'],
  'line-off': ['warn', 'This internet line stops. The other lines take over.'],
  'own-off': ['warn', 'This is the device you are using now. Its internet stops. XploBox itself keeps working.'],
  'own-later': ['warn', 'This is the device you are using now. At these times it has no internet.'],
  open: ['bad', 'After this, people on the internet can reach the login of your router.'],
  'port-open': ['warn', 'Everybody on the internet can reach this. Attackers look for it all the time. A VPN is safer.'],
  'all-ports': ['bad', 'Everything that arrives from the internet goes to this one device, on every port.'],
  'same-port': ['warn', 'This port already goes to another device. The first rule wins, so the new one has no effect.'],
  'vpn-off': ['bad', 'The VPN to your other office stops.'],
  'vpn-nat': ['warn', 'This can break the VPN to your other office, because it changes the sender address.'],
  'vpn-users': ['warn', 'These people are connected over this VPN now. They are cut off:'],
  devices: ['warn', 'These devices lose the network:'],
  'gateway-gone': ['bad', 'These devices use this address as their way to the internet. They go offline:'],
  'dhcp-off': ['bad', 'Devices no longer get an address from the router. New ones can\'t connect.'],
  'lan-dns': ['bad', 'Your devices ask this router for the names of websites. Without this, websites stop opening.'],
  'dns-silent': ['bad', 'These DNS servers do not answer. Websites can stop opening.'],
  overlap: ['bad', 'This network already exists on another port. Devices, and you, can lose the connection.'],
  'overlap-vpn': ['bad', 'The office on the other side of your VPN uses the same addresses. You can no longer reach it.'],
  'address-used': ['warn', 'A device in your network already uses this address.'],
  'bridge-port': ['warn', 'This port is part of a bridge. An address here often does not work. Use the bridge instead.'],
  'default-route': ['warn', 'All internet traffic goes this way from now on. If it has no internet, everybody is offline.'],
  'no-gateway': ['warn', 'The router has no network with this gateway, so the route will not work.'],
  'new-mac': ['warn', 'Your internet provider may only know the MAC address of now. The internet can be off until it accepts the other one.'],
  'line-down': ['warn', 'This line has no internet now. The device is offline until the line works again.'],
  'customers-off': ['warn', 'These customers are online now. They are cut off:'],
  'limit-now': ['warn', 'This device already used more than that this month. Its internet stops now.'],
  'access-open': ['warn', 'Every device in your network can reach the login of the router again. The password still protects it.'],
  'address-moves': ['bad', 'Only your address of now may log in, and it can change. Then nobody can log in. Allow your whole network instead, or reserve your address first.'],
  pptp: ['warn', 'PPTP is easy to break: somebody who records the traffic can find the password and read everything. WireGuard or L2TP with IPsec is safe.'],
  'xplobox-part': ['warn', 'XploBox made this for one of its own functions. That function stops working.'],
  'cut-wifi': ['warn', 'You use this Wi-Fi now. Right after this, connect to it again with the new name and password. If you can\'t, the router puts the old ones back.'],
  script: ['bad', 'This runs commands that can cut the network or that XploBox can\'t check.'],
  restore: ['bad', 'This backup replaces all settings of the router, and the router restarts. Everything changed since then is lost.'],
  update: ['warn', 'The router restarts, and the internet is off for about 3 minutes. XploBox saves a backup on the router first.'],
  'account-gone': ['warn', 'This login is deleted. Its password can\'t be brought back, so there is no undo.'],
  'copy-gone': ['warn', 'This saved copy is deleted for good. There is no undo.'],
  big: ['warn', 'This changes the network for everybody. Read the steps first.'],
  unchecked: ['warn', 'XploBox could not check this change beforehand.'],
};
const risk = (id, detail = '') => ({ id, level: RISKS[id][0], text: RISKS[id][1], ...(detail ? { detail } : {}) });
const cutsOff = (risks) => risks.some(r => r.id.startsWith('cut-') || r.id === 'overlap');
// The internet stops for sure and the person said yes. Everything else is still tested afterwards.
const stopsInternet = (risks) => risks.some(r => r.id.startsWith('net-'));

// Ports that should not be open to the whole internet.
const TOUCHY = {
  21: 'FTP', 22: 'SSH', 23: 'Telnet', 135: 'Windows', 139: 'Windows file sharing', 445: 'Windows file sharing', 554: 'camera (RTSP)', 1433: 'SQL Server', 1723: 'PPTP', 3306: 'MySQL', 3389: 'Remote Desktop',
  5432: 'PostgreSQL', 5900: 'VNC', 6379: 'Redis', 8000: 'camera', 8291: 'WinBox', 8728: 'RouterOS API', 8729: 'RouterOS API', 27017: 'MongoDB', 34567: 'camera', 37777: 'camera',
};

// ---------- small questions: true, false, or null for "can't tell" ----------
const ipOf = (a) => String(a || '').split('/')[0];
const isIp = (a) => /^\d+(\.\d+){3}$/.test(String(a || '')) && !!range(a);
const not = (v) => (v === null ? null : !v);
function addressFits(spec, ip) {
  if (spec === null) return null;
  const s = String(spec).trim(); if (s.startsWith('!')) return not(addressFits(s.slice(1), ip));
  if (/\/0$/.test(s)) return true;
  if (!isIp(ip)) return null;
  const m = /^([\d.]+)-([\d.]+)$/.exec(s), a = m ? { from: (range(m[1]) || {}).from, to: (range(m[2]) || {}).from } : range(s), n = range(ip);
  return a && a.from !== undefined && a.to !== undefined ? n.from >= a.from && n.from <= a.to : null;
}
function portFits(spec, port) {
  if (spec === null) return null;
  const s = String(spec).trim(); if (s.startsWith('!')) return not(portFits(s.slice(1), port));
  return s.split(',').some(p => { const [a, b = a] = p.split('-').map(Number); return port >= a && port <= b; });
}
const any = (list) => (list.includes(true) ? true : list.includes(null) ? null : false);
const few = (names, n = 5) => { const u = [...new Set(names.filter(Boolean))]; return u.slice(0, n).join(', ') + (u.length > n ? ` +${u.length - n}` : ''); };

const justNow = (handshake) => { const ms = rosMs(handshake); return ms !== null && ms < 180000; };

// ---------- the settings, and the same settings after the change ----------
const TYPED = /^\/interface (ethernet|bridge|vlan|bonding|vrrp|wireguard|pppoe-client|l2tp-client|pptp-client|sstp-client|ovpn-client|eoip|gre|ipip|vxlan|veth|lte|wifi|wireless|wifiwave2|macvlan)$/;

function tables(load) {
  const memo = new Map();
  return { rows(menu) { if (!memo.has(menu)) memo.set(menu, load(menu)); return memo.get(menu); } };
}
function changed(base, changes) {
  const memo = new Map();
  async function make(menu) {
    let rows = (await base.rows(menu)).map(r => ({ ...r }));
    for (const c of changes) {
      let pick = c.pick;
      if (c.menu !== menu) {
        if (menu !== '/interface' || !TYPED.test(c.menu) || c.op === 'add') continue;
        // "/interface vlan disable x" is a change of the list of all interfaces too.
        const own = await base.rows(c.menu), sure = new Set(own.filter(r => c.pick && c.pick(r) === true).map(r => r.name)), perhaps = new Set(own.filter(r => c.pick && c.pick(r) === null).map(r => r.name));
        pick = r => (sure.has(r.name) || (!own.length && c.pick && c.pick(r) === true) ? true : perhaps.has(r.name) ? null : false);
      }
      if (c.op === 'add') {
        const { place_before: before, ...values } = c.values, row = { ...values, _new: true, ...(c.maybe ? { _maybe: true } : {}) };
        const at = before === undefined ? -1 : rows.findIndex(r => r.id === before);
        if (at === -1 && before === undefined) rows.push(row); else rows.splice(Math.max(at, 0), 0, row);
        continue;
      }
      if (c.op !== 'set' && c.op !== 'remove') continue;
      rows = rows.flatMap(r => {
        const hit = pick ? pick(r) : true;
        if (hit === false) return [r];
        if (hit === null || c.maybe) return [{ ...r, _maybe: true }];
        if (c.op === 'remove') return [];
        const { name, ...values } = c.values; // other settings follow a renamed port by themselves
        return [{ ...r, ...values, ...(name && !menu.startsWith('/interface') ? { name } : {}), _new: true }];
      });
    }
    return rows;
  }
  return { rows(menu) { if (!memo.has(menu)) memo.set(menu, make(menu)); return memo.get(menu); } };
}

// ---------- the firewall, rule by rule ----------
const NO_CONDITION = new Set(['chain', 'action', 'comment', 'log', 'log_prefix', 'disabled', 'dynamic', 'invalid', 'running', 'active', 'slave', 'id', 'numbers', '_flags', '_new', '_maybe', 'bytes', 'packets', 'reject_with', 'jump_target',
  'address_list', 'address_list_timeout', 'hw_offload', 'to_addresses', 'to_ports', 'randomise_ports', 'same_not_by_dst', 'passthrough', 'place_before', 'creation_time', 'blocked', 'static', 'connect', 'hw_offloaded']);

async function inInterfaceList(S, list, name) {
  if (list === 'all') return true; if (list === 'none') return false; if (!name) return null;
  const members = (await S.rows('/interface list member')).filter(m => m.list === list && !m.disabled);
  if (members.some(m => m.interface === name)) return members.some(m => m.interface === name && !m._maybe) ? true : null;
  const def = (await S.rows('/interface list')).find(l => l.name === list);
  return (def && (def.include || def.exclude)) || /^(dynamic|static)$/.test(list) ? null : false;
}
const inAddressList = async (S, list, ip) => any((await S.rows('/ip firewall address-list')).filter(e => e.list === list && !e.disabled).map(e => (e._maybe && addressFits(e.address, ip) ? null : addressFits(e.address, ip))));

async function condition(S, k, v, p) {
  const neg = (f) => { const s = String(v); return s.startsWith('!') ? f(s.slice(1)).then(not) : f(s); };
  if (v === null) return null;
  switch (k) {
    case 'protocol': return neg(async x => x === p.protocol || x === { tcp: '6', udp: '17', icmp: '1' }[p.protocol]);
    case 'src_address': return addressFits(v, p.src);
    case 'dst_address': return addressFits(v, p.dst);
    case 'src_address_list': return neg(x => inAddressList(S, x, p.src));
    case 'dst_address_list': return neg(x => inAddressList(S, x, p.dst));
    case 'dst_port': case 'port': return portFits(v, p.port);
    case 'in_interface': return p.in ? neg(async x => x === p.in) : null;
    case 'out_interface': return p.out ? neg(async x => x === p.out) : null;
    case 'in_interface_list': return neg(x => inInterfaceList(S, x, p.in));
    case 'out_interface_list': return neg(x => inInterfaceList(S, x, p.out));
    case 'in_bridge_port': return p.bridgePort ? neg(async x => x === p.bridgePort) : null;
    case 'src_mac_address': return p.mac ? neg(async x => x.toUpperCase() === p.mac) : null;
    case 'connection_state': return neg(async x => x.split(',').includes('new'));
    case 'connection_nat_state': return neg(async x => (x === 'dstnat' ? false : null));
    case 'ipsec_policy': return /ipsec$/.test(v) ? !!p.ipsec : !p.ipsec;
    case 'dst_address_type': return neg(async x => (x === 'local' ? !!p.toRouter : null));
    // These look inside the traffic or at special traffic, not at a login or an ordinary website.
    case 'tls_host': case 'content': case 'layer7_protocol': case 'icmp_options': case 'fragment': case 'tcp_flags': case 'ingress_priority': return false;
    default: return null;
  }
}
async function fits(S, rule, p) {
  let out = rule._maybe ? null : true;
  for (const [k, v] of Object.entries(rule)) {
    if (NO_CONDITION.has(k) || v === '' || v === undefined || v === false) continue;
    const c = await condition(S, k, v, p);
    if (c === false) return false;
    if (c === null) out = null;
  }
  return out;
}
async function walk(S, menu, chain, p, depth = 0) {
  const maybe = new Set();
  for (const r of await S.rows(menu)) {
    // A rule that was added a moment ago is shown as "invalid" too, until RouterOS has taken it in, and it counts.
    // Only a rule for a port or list that is gone (shown by its number, "*5") does nothing.
    if (r.chain !== chain || r.disabled || (r.invalid && Object.entries(r).some(([k, v]) => k !== 'id' && /^!?\*[0-9A-F]+$/i.test(v)))) continue;
    let end = /^(accept|fasttrack-connection)$/.test(r.action || 'accept') ? 'accept' : /^(drop|reject|tarpit)$/.test(r.action) ? 'drop' : r.action === 'return' ? 'return' : null;
    if (!end && r.action !== 'jump') continue;
    const hit = await fits(S, r, p);
    if (hit === false) continue;
    if (r.action === 'jump') {
      if (depth > 6) return { end: null, maybe: new Set(['accept', 'drop']) };
      const inside = await walk(S, menu, r.jump_target, p, depth + 1);
      inside.maybe.forEach(x => maybe.add(x)); end = inside.end === 'return' ? null : inside.end;
      if (!end) continue;
    }
    if (hit === null) { maybe.add(end); continue; }
    return { end, maybe };
  }
  return { end: null, maybe };
}
// What happens to this packet: 'accept', 'drop' or 'maybe'.
async function fate(S, chain, p) {
  for (const [menu, c] of [['/ip firewall raw', 'prerouting'], ['/ip firewall filter', chain]]) {
    const { end, maybe } = await walk(S, menu, c, p), e = end === 'drop' ? 'drop' : 'accept';
    if ([...maybe].some(x => x !== 'return' && x !== e)) return 'maybe';
    if (e === 'drop') return 'drop';
  }
  return 'accept';
}

// ---------- questions about the whole router ----------
async function up(S, name, depth = 0) {
  const row = (await S.rows('/interface')).find(i => i.name === name);
  if (!row) return false;
  if (row.disabled) return false;
  if (row._maybe) return null;
  if (depth > 4) return true;
  for (const menu of row.type === 'vlan' ? ['/interface vlan'] : /^pppoe/.test(row.type || '') ? ['/interface pppoe-client'] : []) {
    const own = (await S.rows(menu)).find(r => r.name === name);
    if (own && own.interface) return up(S, own.interface, depth + 1);
  }
  return true;
}
// Is a device on this port still connected to `iface` (the bridge, or the port itself)?
async function wired(S, iface, port) {
  const a = await up(S, iface); if (a === false || !port || port === iface) return a;
  const b = await up(S, port); if (b === false) return false;
  const member = (await S.rows('/interface bridge port')).find(x => x.interface === port);
  if (!member || member.disabled || member.bridge !== iface) return false;
  return a === null || b === null || member._maybe ? null : true;
}
const usable = (r) => !r.disabled && !r.invalid;
const isMain = (r) => !r.routing_mark && (!r.routing_table || r.routing_table === 'main');
const isDefault = (r) => r.dst_address === '0.0.0.0/0';
const isPrivate = (ip) => ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16'].some(n => covers(n, ip));
async function connectedTo(S, ip) {
  let best = null;
  for (const a of (await S.rows('/ip address')).filter(usable)) {
    const bits = Number(String(a.address).split('/')[1] ?? 32);
    if ((addressFits(a.address, ip) === true || a.network === ip) && (!best || bits > best.bits)) best = { iface: a.interface, bits: a.network === ip ? 32 : bits, row: a };
  }
  return best;
}
async function wayTo(S, ip) {
  const own = await connectedTo(S, ip); let best = own ? { key: own.iface, bits: own.bits, distance: 0 } : null;
  for (const r of (await S.rows('/ip route')).filter(x => usable(x) && isMain(x) && !x._maybe && /^\d/.test(x.dst_address || '') && (!x.dynamic || isDefault(x)))) {
    if (addressFits(r.dst_address, ip) !== true) continue;
    const bits = Number(r.dst_address.split('/')[1] ?? 32), distance = Number(r.distance || 1);
    if (!best || bits > best.bits || (bits === best.bits && distance < best.distance)) best = { key: r.gateway || r.immediate_gw || '', bits, distance };
  }
  return best;
}
async function lineWorks(S, l) {
  if (l.status !== 'up' || (await up(S, l.name)) === false) return false;
  if (l.kind === 'dhcp' && !(await S.rows('/ip dhcp-client')).some(d => d.interface === l.name && !d.disabled)) return false;
  if (l.kind === 'static' && isIp(ipOf(l.ip)) && !(await S.rows('/ip address')).some(a => usable(a) && ipOf(a.address) === ipOf(l.ip))) return false;
  return (await S.rows('/ip route')).some(r => usable(r) && isMain(r) && isDefault(r) && [r.gateway, r.immediate_gw].some(g => String(g || '').split(',').some(x => x === l.name || x.endsWith(`%${l.name}`) || (l.gateway && x.split('%')[0] === l.gateway))));
}
async function shares(S, lines) {
  for (const r of await S.rows('/ip firewall nat')) {
    if (r.chain !== 'srcnat' || r.disabled || r._maybe || !/^(masquerade|src-nat|same|netmap)$/.test(r.action || '')) continue;
    if (!r.out_interface && !r.out_interface_list) return true;
    for (const l of lines) if ((r.out_interface && await condition(S, 'out_interface', r.out_interface, { out: l.name }) !== false) || (r.out_interface_list && await condition(S, 'out_interface_list', r.out_interface_list, { out: l.name }) !== false)) return true;
  }
  return false;
}

/*
 * deps: rows(conn, menu, {ids}), lines(conn), dnsSettings(conn), answersNames(conn, server), localMac(ip)
 * and, for some buttons, readScript, usedThisMonth, lineOk.
 */
function createImpact(deps) {
  const loader = (conn, menus) => async (menu) => {
    if (menu === '/ip dns') { const d = await deps.dnsSettings(conn).catch(() => null); return d ? [{ servers: d.servers, allow_remote_requests: d.allowRemote ? 'yes' : 'no' }] : []; }
    const rows = await deps.rows(conn, menu, { ids: menus.has(menu) });
    return rows.map(r => ({ ...r, disabled: yes(r.disabled), dynamic: yes(r.dynamic) || /D/.test(r._flags || ''), invalid: yes(r.invalid) }));
  };

  // Who is "you": the computer XploBox runs on, and the phone or PC the page is open on.
  async function people(conn, session, browser, B) {
    const byMac = session.connectionType === 'mac', out = [];
    for (const [kind, ip] of [['xplobox', conn.localAddress], ['browser', browser]]) {
      if (!isIp(ip) || (kind === 'browser' && (/^127\./.test(ip) || ip === conn.localAddress))) continue;
      const at = await connectedTo(B, ip), arp = (await B.rows('/ip arp')).find(a => a.address === ip);
      const mac = String((kind === 'xplobox' && deps.localMac && deps.localMac(ip)) || (arp && arp.mac_address) || '').toUpperCase();
      const seen = mac && (await B.rows('/interface bridge host')).find(h => String(h.mac_address || '').toUpperCase() === mac);
      if (kind === 'browser' && !at) continue;
      // Behind another router or in a container our address says nothing: we probably come in where we knock.
      const door = !at && !byMac && (await B.rows('/ip address')).find(a => usable(a) && isIp(session.host) && ipOf(a.address) === session.host);
      const iface = at ? at.iface : door ? door.interface : null, port = seen ? seen.on_interface || seen.interface || null : null;
      // You are connected, so a port that is off or not part of this bridge is an old entry of the router: the port is not known.
      out.push({ kind, ip, mac, iface, guess: !!door, port: port && iface && await wired(B, iface, port) === false ? null : port, byMac });
    }
    if (byMac && !out.some(p => p.kind === 'xplobox' && p.iface)) {
      const at = (await B.rows('/interface')).filter(i => String(i.mac_address || '').toUpperCase() === session.host), i = at.find(x => x.type === 'bridge') || at[0];
      if (i) { const m = (await B.rows('/interface bridge port')).find(p => p.interface === i.name); out.unshift({ kind: 'xplobox', ip: null, mac: '', iface: m ? m.bridge : i.name, port: null, byMac }); }
    }
    return out;
  }
  const deviceNames = async (B) => {
    const names = new Map();
    for (const l of await B.rows('/ip dhcp-server lease')) if (l.mac_address) names.set(l.mac_address.toUpperCase(), l.comment || l.host_name || l.address);
    return names;
  };

  async function compare(conn, session, changes, browser) {
    if (!changes.length) return [];
    const touched = new Set(changes.map(c => c.menu)), touches = (re) => [...touched].some(m => re.test(m));
    const B = tables(loader(conn, touched)), N = changed(B, changes), out = [];
    const add = (id, detail) => { if (!out.some(r => r.id === id)) out.push(risk(id, detail)); };
    const ifaces = touches(/^\/interface( (?!list|bridge host)|$)/), addresses = touches(/^\/ip address$/), routes = touches(/^\/ip route$/), rules = touches(/^\/ip firewall (filter|raw|address-list)$|^\/interface list/);
    const nat = touches(/^\/ip firewall nat$/), dhcpClient = touches(/^\/ip dhcp-client$/), service = touches(/^\/ip service$/), dhcp = touches(/^\/ip dhcp-server$/), ipsec = touches(/^\/ip ipsec/), dns = touched.has('/ip dns');
    if (!(ifaces || addresses || routes || rules || nat || dhcpClient || service || dhcp || ipsec || dns)) return [];

    // Read side by side what is certainly needed.
    const first = ['/interface', '/ip address', '/interface bridge port', '/interface bridge host', '/ip arp', '/ip dhcp-server lease', '/interface list member', '/interface list'];
    if (ifaces || addresses || routes || dhcpClient) first.push('/ip route', '/ip dhcp-client', '/ip ipsec policy');
    if (rules || service) first.push('/ip firewall raw', '/ip firewall filter', '/ip firewall address-list', '/ip service');
    if (nat) first.push('/ip firewall nat', '/ip ipsec policy');
    const [lines] = await Promise.all([deps.lines(conn).catch(() => []), ...first.map(m => B.rows(m))]);
    const you = await people(conn, session, browser, B), me = you.find(p => p.kind === 'xplobox');
    const lineNames = new Set(lines.map(l => l.name)), label = (l) => l.comment || l.name;
    const host = isIp(session.host) ? session.host : null;

    // --- you ---
    for (const p of you.filter(x => x.iface)) {
      const before = await wired(B, p.iface, p.port);
      if (before === false && (ifaces || addresses)) add('unchecked');
      if ((ifaces || addresses) && before !== false) {
        const after = await wired(N, p.iface, p.port);
        if (after === false) add(p.guess ? 'cut-maybe' : 'cut-port', p.port || p.iface);
        else if (after === null && before === true) add('cut-maybe');
        else if (!p.port && ifaces) {
          // Somewhere on this bridge, but on which port? Any port that goes off can be the one.
          for (const m of (await B.rows('/interface bridge port')).filter(x => x.bridge === p.iface)) {
            const i = (await B.rows('/interface')).find(x => x.name === m.interface);
            if (i && yes(i.running) && await wired(B, p.iface, m.interface) && await wired(N, p.iface, m.interface) === false) add('cut-maybe', m.interface);
          }
        }
      }
    }
    if (me && !me.byMac) {
      const has = async (S) => (await S.rows('/ip address')).some(a => usable(a) && ipOf(a.address) === host);
      if (host && (addresses || ifaces) && await has(B) && !(await has(N))) add('cut-address', host);
      else if (addresses || routes || ifaces) {
        const a = await wayTo(B, me.ip), b = await wayTo(N, me.ip);
        // A private address that only the default route covers is one the router doesn't really know.
        if (a && (a.bits || !isPrivate(me.ip))) {
          if (!b) add(addresses ? 'cut-address' : 'cut-route', me.ip);
          else if (a.key !== b.key && !cutsOff(out)) add(b.bits && routes ? 'cut-route' : 'cut-maybe', me.ip);
        } else if (b && b.bits && routes) add('cut-route', me.ip);
      }
      const name = { ssh: 'ssh', api: 'api', 'api-ssl': 'api-ssl' }[session.connectionType], port = Number(conn.config && (conn.config.port || conn.config.apiPort)) || 22;
      const packet = { protocol: 'tcp', port, src: me.guess ? null : me.ip, dst: host || '', in: me.iface, mac: me.mac, bridgePort: me.port, toRouter: true, ipsec: !me.iface && officePolicies(await B.rows('/ip ipsec policy')).some(x => covers(x.dst, me.ip)) };
      if (rules) {
        const a = await fate(B, 'input', packet), b = await fate(N, 'input', packet);
        if (a !== 'drop' && b === 'drop') add('cut-firewall', me.ip); else if (a === 'accept' && b === 'maybe') add('cut-maybe');
      }
      if (service && name) {
        const open = async (S) => { const s = (await S.rows('/ip service')).find(x => x.name === name && !x.dynamic); return !s || (!s.disabled && Number(s.port || port) === port && (!s.address || any(String(s.address).split(',').map(x => addressFits(x, me.ip))) !== false)); };
        if (await open(B) && !(await open(N))) add('cut-service', name.toUpperCase());
      }
      if (nat) for (const r of (await N.rows('/ip firewall nat')).filter(x => x._new && !x.disabled && x.chain === 'dstnat' && /^(dst-nat|redirect|netmap)$/.test(x.action || ''))) if (await fits(N, r, packet)) add('cut-nat', `${port}`);
    }

    // --- the internet ---
    const works = async (S) => { const ok = []; for (const l of lines) if (await lineWorks(S, l)) ok.push(l); return ok; };
    if (lines.length && (ifaces || addresses || routes || dhcpClient)) {
      const a = await works(B), b = await works(N), gone = a.filter(l => !b.includes(l));
      if (a.length && !b.length) add('net-off', few(gone.map(label))); else if (gone.length) add('line-off', few(gone.map(label)));
      if (gone.length && me && !me.byMac && !me.iface && !cutsOff(out)) add('cut-maybe'); // from outside, over one of these lines
    }
    if (nat && lines.length && await shares(B, lines) && !(await shares(N, lines))) add('net-sharing');
    if (rules) {
      const line = lines.find(l => l.status === 'up') || lines[0], lan = (await B.rows('/ip dhcp-server')).find(d => !d.disabled) || (me && me.iface && !lineNames.has(me.iface) ? me : null);
      const web = { protocol: 'tcp', port: 443, dst: '198.51.100.10', out: line && line.name };
      const stops = async (p) => await fate(B, 'forward', { ...web, ...p }) !== 'drop' && await fate(N, 'forward', { ...web, ...p }) === 'drop';
      const lanIf = lan && (lan.interface || lan.iface), net = lanIf && (await B.rows('/ip address')).find(a => a.interface === lanIf && usable(a));
      if (net && await stops({ in: lanIf, src: ipOf(net.address), mac: '02:00:00:00:00:01' })) add('net-blocked');
      else for (const p of you) if (p.ip && p.iface && !lineNames.has(p.iface) && await stops({ in: p.iface, src: p.ip, mac: p.mac })) add('own-off', p.ip);
      if (line) {
        const services = (await N.rows('/ip service')).filter(s => !s.disabled && !s.dynamic && /^(ssh|winbox|www|www-ssl|api|api-ssl|telnet|ftp)$/.test(s.name));
        for (const s of services) {
          const p = { protocol: 'tcp', port: Number(s.port), src: '198.51.100.77', dst: ipOf(line.ip), in: line.name, toRouter: true };
          if (s.port && await fate(B, 'input', p) === 'drop' && await fate(N, 'input', p) === 'accept') { add('open', s.name); break; }
        }
      }
    }
    if (routes) for (const r of (await N.rows('/ip route')).filter(x => x._new && usable(x) && isMain(x) && x.gateway)) {
      const gw = String(r.gateway).split(',')[0].split('%'), known = isIp(gw[0]) ? await connectedTo(N, gw[0]) : (await N.rows('/interface')).some(i => i.name === gw[0]);
      if (!known) add('no-gateway', gw[0]);
      else if (isDefault(r)) {
        const old = (await B.rows('/ip route')).filter(x => usable(x) && isMain(x) && isDefault(x) && (x.active || !x.dynamic));
        if (old.length && !old.some(x => x.gateway === r.gateway) && old.every(x => Number(x.distance || 1) >= Number(r.distance || 1))) add('default-route', r.gateway);
      }
    }
    if (dns) {
      const [a] = await B.rows('/ip dns'), [b] = await N.rows('/ip dns');
      if (a && b && yes(a.allow_remote_requests) && !yes(b.allow_remote_requests)) {
        const own = new Set((await B.rows('/ip address')).map(x => ipOf(x.address)));
        if ((await B.rows('/ip dhcp-server network')).some(n => !n.dns_none && (!n.dns_server || n.dns_server.split(',').some(s => own.has(s.trim()))))) add('lan-dns');
      }
      const list = (s) => String(s || '').split(',').map(x => x.trim()).filter(isIp), fresh = b ? list(b.servers).filter(s => !list(a && a.servers).includes(s)) : [];
      if (deps.answersNames && fresh.length && fresh.length === list(b.servers).length) {
        const answers = await Promise.all(fresh.slice(0, 4).map(s => deps.answersNames(conn, s).catch(() => null)));
        if (answers.every(x => x === false)) add('dns-silent', few(fresh));
      }
    }

    // --- devices, networks and VPNs ---
    const mine = new Set(you.map(p => p.mac).filter(Boolean));
    if (ifaces) {
      const names = await deviceNames(B), lost = [];
      for (const h of await B.rows('/interface bridge host')) {
        const port = h.on_interface || h.interface, m = String(h.mac_address || '').toUpperCase();
        if (yes(h.local) || /L/.test(h._flags || '') || !port || mine.has(m) || lineNames.has(port)) continue;
        if (await wired(B, h.bridge, port) && await wired(N, h.bridge, port) === false) lost.push(names.get(m) || m);
      }
      const bridges = new Set((await B.rows('/interface')).filter(i => i.type === 'bridge').map(i => i.name));
      for (const a of await B.rows('/ip arp')) {
        const m = String(a.mac_address || '').toUpperCase();
        if (!m || bridges.has(a.interface) || lineNames.has(a.interface) || mine.has(m) || a.disabled) continue;
        if (await up(B, a.interface) && await up(N, a.interface) === false) lost.push(names.get(m) || a.address);
      }
      if (lost.length) add('devices', few(lost));
      const wg = [];
      for (const i of (await B.rows('/interface')).filter(x => x.type === 'wg' || x.type === 'wireguard')) if (await up(B, i.name) && await up(N, i.name) === false) wg.push(i.name);
      if (wg.length) { const on = (await B.rows('/interface wireguard peers')).filter(p => wg.includes(p.interface) && !p.disabled && justNow(p.last_handshake)); if (on.length) add('vpn-users', few(on.map(p => p.comment || p.name || p.allowed_address))); }
    }
    if (addresses) {
      const before = await B.rows('/ip address'), after = await N.rows('/ip address');
      const networks = await B.rows('/ip dhcp-server network'), leases = await B.rows('/ip dhcp-server lease');
      for (const a of before.filter(x => usable(x) && !after.some(y => usable(y) && y.address === x.address && !y._maybe))) {
        const n = networks.find(x => x.gateway === ipOf(a.address));
        if (n) { const who = leases.filter(l => l.status === 'bound' && addressFits(n.address, l.address)); if (who.length) add('gateway-gone', few(who.map(l => l.comment || l.host_name || l.address))); }
      }
      const offices = officePolicies(await B.rows('/ip ipsec policy')).filter(p => !p.disabled);
      for (const a of after.filter(x => x._new && usable(x) && range(x.address))) {
        const other = before.find(x => usable(x) && x.interface !== a.interface && overlaps(x.address, a.address)); if (other) add('overlap', `${other.interface}: ${other.address}`);
        const far = offices.find(p => overlaps(p.dst, a.address)); if (far) add('overlap-vpn', far.dst);
        const used = leases.find(l => l.address === ipOf(a.address) && l.status === 'bound') || (await B.rows('/ip arp')).find(x => x.address === ipOf(a.address) && x.mac_address); if (used) add('address-used', `${used.comment || used.host_name || used.mac_address} (${used.address})`);
        const member = (await B.rows('/interface bridge port')).find(x => x.interface === a.interface && !x.disabled); if (member) add('bridge-port', `${a.interface} → ${member.bridge}`);
      }
    }
    if (dhcp) {
      const on = async (S) => (await S.rows('/ip dhcp-server')).filter(d => !d.disabled && !d._maybe).map(d => d.name), a = await on(B), b = await on(N);
      if (a.some(n => !b.includes(n))) add('dhcp-off', few(a.filter(n => !b.includes(n))));
    }
    const offices = ifaces || addresses || nat || ipsec ? officePolicies(await B.rows('/ip ipsec policy')).filter(p => !p.disabled) : [];
    if (offices.length) {
      const far = few([...new Set(offices.map(p => p.dst))]);
      if (nat && natProblems(await N.rows('/ip firewall nat'), offices, lineNames).length > natProblems(await B.rows('/ip firewall nat'), offices, lineNames).length) add('vpn-nat', far);
      const ends = async (S) => {
        const left = new Set(officePolicies(await S.rows('/ip ipsec policy')).filter(p => !p.disabled).map(p => p.id || `${p.src}>${p.dst}`)); let n = left.size;
        for (const p of (await S.rows('/ip ipsec peer')).filter(x => !x.disabled && isIp(x.local_address))) {
          const a = (await S.rows('/ip address')).find(x => usable(x) && ipOf(x.address) === p.local_address); if (!a || await up(S, a.interface) === false) n--;
        }
        return n + (await S.rows('/ip ipsec peer')).filter(x => !x.disabled).length;
      };
      if ((ifaces || addresses || ipsec) && await ends(N) < await ends(B)) add('vpn-off', far);
    }
    if (nat) await forwards(B, N, lines, add);
    return out;
  }

  // Can somebody on the internet use this forward?
  async function fromInternet(N, r, lines) {
    if (r.src_address || r.src_address_list) return false; // only for chosen senders
    if ((!r.in_interface && !r.in_interface_list) || !lines.length) return true;
    for (const l of lines) {
      const a = r.in_interface ? await condition(N, 'in_interface', r.in_interface, { in: l.name }) : true, b = r.in_interface_list ? await condition(N, 'in_interface_list', r.in_interface_list, { in: l.name }) : true;
      if (a !== false && b !== false) return true;
    }
    return false;
  }
  // New port forwards: what do they open?
  async function forwards(B, N, lines, add) {
    const all = await N.rows('/ip firewall nat');
    for (const r of all.filter(x => x._new && !x.disabled && x.chain === 'dstnat' && /^(dst-nat|netmap)$/.test(x.action || ''))) {
      if (!(await fromInternet(N, r, lines))) continue;
      const ports = String(r.dst_port || '');
      if (!ports) { add('all-ports', r.to_addresses || ''); continue; }
      const inside = String(r.to_ports || ports), hits = Object.keys(TOUCHY).map(Number).filter(p => portFits(ports, p) || portFits(inside, p));
      if (hits.length) add('port-open', `${few(hits.map(p => TOUCHY[p]), 3)}, ${ports} → ${r.to_addresses || ''}`);
      const first = (await B.rows('/ip firewall nat')).find(x => !x.disabled && x.chain === 'dstnat' && x.dst_port && x.protocol === r.protocol && x.action !== 'accept' && (!x.src_address && !x.src_address_list) && ports.split(',').some(p => portFits(x.dst_port, Number(p.split('-')[0]))) && (!x.in_interface || !r.in_interface || x.in_interface === r.in_interface));
      if (first) add('same-port', `${first.dst_port} → ${first.to_addresses || ''}`);
    }
  }

  // ---------- the buttons ----------
  const set = (menu, match, values) => ({ menu, op: 'set', values, pick: match && by(match) });
  const add = (menu, values) => ({ menu, op: 'add', values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined && v !== '' && v !== null).map(([k, v]) => [k, typeof v === 'boolean' ? v : String(v)])) });
  const remove = (menu, match) => ({ menu, op: 'remove', values: {}, pick: by(match) });
  const by = (match) => (r) => Object.entries(match).every(([k, v]) => String(r[k] ?? '') === String(v ?? ''));
  const youAre = async (ctx, mac, ip) => { const p = await ctx.you(); return p.some(x => (mac && x.mac === String(mac).toUpperCase()) || (ip && x.ip === ip)); };
  // A port that leaves the home network: is it yours? Not known: every port in use can be the one.
  const takesPort = async (ctx, port) => {
    const you = port ? await ctx.you() : []; if (you.some(p => p.port === port)) return [risk('cut-port', port)];
    const lost = you.filter(p => p.iface && !p.port); if (!lost.length) return [];
    const [ports, ifaces] = await Promise.all([deps.rows(ctx.conn, '/interface bridge port'), deps.rows(ctx.conn, '/interface')]);
    const member = ports.find(x => x.interface === port), i = ifaces.find(x => x.name === port);
    return member && !yes(member.disabled) && i && yes(i.running) && lost.some(p => p.iface === member.bridge) ? [risk('cut-maybe', port)] : [];
  };
  const cameFromInternet = async (ctx) => { const me = (await ctx.you()).find(p => p.kind === 'xplobox'), l = await deps.lines(ctx.conn).catch(() => []); return !!me && !!me.iface && l.some(x => x.name === me.iface); };
  const own = (name) => /^(xplobox|netforge)-/.test(String(name || ''));
  const pppActive = async (conn, test) => (await deps.rows(conn, '/ppp active')).filter(test);

  // path → (body, ctx) → { changes, risks }. A path that is not here is harmless or asks by itself.
  const ROUTES = {
    '/api/interfaces/toggle': async (b, ctx) => {
      // The port that carries the router's own address is refused by the route itself.
      const me = (await ctx.you()).find(p => p.kind === 'xplobox'); if (me && me.iface === b.name && yes(b.disable)) return {};
      return { changes: [set('/interface', { name: b.name }, { disabled: yes(b.disable) })] };
    },
    '/api/interfaces/reset-mac': async (b, ctx) => ({ risks: (await deps.lines(ctx.conn).catch(() => [])).some(l => l.name === b.name && l.kind !== 'pppoe') ? [risk('new-mac', b.name)] : [] }),
    '/api/ip-addresses/add': (b) => ({ changes: [add('/ip address', { address: b.address, interface: b.interface })] }),
    '/api/ip-addresses/remove': (b) => ({ changes: [remove('/ip address', { id: b.id, address: b.address })] }),
    '/api/routes/add': (b) => ({ changes: [add('/ip route', { dst_address: b.destination, gateway: b.gateway, distance: b.distance || 1 })] }),
    '/api/routes/remove': (b) => ({ changes: [remove('/ip route', { id: b.id, dst_address: b.destination })] }),
    '/api/dns/update': (b) => (b.flush || !Array.isArray(b.servers) ? {} : { changes: [set('/ip dns', null, { servers: b.servers.join(','), allow_remote_requests: b.allowRemoteRequests ? 'yes' : 'no' })] }),
    '/api/nat/add': (b) => ({ changes: [add('/ip firewall nat', { chain: b.chain, action: b.action, protocol: b.protocol, src_address: b.srcAddress, dst_address: b.dstAddress, dst_port: b.dstPort, to_addresses: b.toAddresses, to_ports: b.toPort, in_interface: b.inInterface, out_interface: b.outInterface })] }),
    '/api/nat/remove': (b) => ({ changes: [remove('/ip firewall nat', { id: b.id })] }),
    '/api/masquerade/toggle': (b) => ({ changes: [set('/ip firewall nat', { action: 'masquerade' }, { disabled: !yes(b.enabled) })] }),
    '/api/nat/port-forward': async (b, ctx) => ({ changes: String(b.protocol || 'tcp').split('+').map(p => add('/ip firewall nat', { chain: 'dstnat', action: 'dst-nat', protocol: p, dst_port: b.externalPort, to_addresses: b.internalIp, to_ports: b.internalPort || b.externalPort, in_interface: b.wanInterface || undefined, in_interface_list: !b.wanInterface && ctx.lists.has('WAN') ? 'WAN' : undefined })) }),
    '/api/vlans/remove': (b) => ({ changes: [remove('/interface vlan', { name: b.name })] }),
    '/api/address-lists/add': (b) => ({ changes: [add('/ip firewall address-list', { list: b.list, address: b.address })] }),
    '/api/address-lists/remove': (b) => ({ changes: [remove('/ip firewall address-list', { id: b.id })] }),
    '/api/devices/pause': async (b, ctx) => ({ risks: b.paused !== false && await youAre(ctx, b.mac, b.ip) ? [risk('own-off')] : [] }),
    '/api/devices/schedule': async (b, ctx) => ({ risks: !b.remove && await youAre(ctx, b.mac) ? [risk('own-later', `${b.from || ''}–${b.to || ''}`)] : [] }),
    '/api/usage/limit': async (b, ctx) => {
      const used = !b.remove && b.action === 'pause' && deps.usedThisMonth ? deps.usedThisMonth(ctx.sessionId, b.mac) : 0;
      return { risks: used && used >= Number(b.gb) * 1e9 ? [risk('limit-now', `${(used / 1e9).toFixed(1)} GB`), ...(await youAre(ctx, b.mac) ? [risk('own-off')] : [])] : [] };
    },
    '/api/vpn/peer/toggle': async (b, ctx) => ({ risks: b.enabled === false ? await overPeer(ctx, b.publicKey) : [] }),
    '/api/vpn/peer/remove': async (b, ctx) => ({ risks: await overPeer(ctx, b.publicKey) }),
    '/api/vpn/pptp/toggle': async (b, ctx) => ({ risks: yes(b.enabled) ? [risk('pptp')] : await overPpp(ctx, r => /pptp/.test(r.service || '')) }),
    '/api/vpn/l2tp/toggle': async (b, ctx) => ({ risks: yes(b.enabled) ? [] : await overPpp(ctx, r => /l2tp/.test(r.service || '')) }),
    '/api/vpn/ppp-secret/remove': async (b, ctx) => ({ risks: [...(await overPpp(ctx, r => r.name === b.name)).filter(r => r.id === 'cut-vpn'), ...await noWayBack(ctx, '/api/vpn/ppp-secret/remove', b, b.name)] }),
    '/api/hotspot/user/remove': async (b, ctx) => ({ risks: await noWayBack(ctx, '/api/hotspot/user/remove', b, b.type === 'pppoe' ? b.id : b.name) }),
    '/api/pppoe/setup': async (b, ctx) => ({ risks: await takesPort(ctx, b.place) }),
    '/api/pppoe/server': async (b, ctx) => ({ risks: b.on ? [] : await online(ctx) }),
    '/api/pppoe/remove': async (b, ctx) => ({ risks: await online(ctx) }),
    '/api/pppoe/customer/remove': async (b, ctx) => ({ risks: await noWayBack(ctx, '/api/pppoe/customer/remove', b, b.name) }),
    '/api/guest/apply': async (b, ctx) => ({ risks: await takesPort(ctx, b.port) }),
    '/api/setup/apply': async (b, ctx) => ({ risks: await cameFromInternet(ctx) ? [risk('cut-wan')] : [] }),
    '/api/health-check/fix': async (b, ctx) => ({ risks: b.id === 'firewall' && await cameFromInternet(ctx) ? [risk('cut-wan')] : [] }),
    '/api/wifi/change': async (b, ctx) => ({ risks: deps.onWifi && await deps.onWifi(ctx.conn, b.network, (await ctx.you()).map(p => p.mac).filter(Boolean)) ? [risk('cut-wifi', String(b.name || b.network || '').slice(0, 64))] : [] }),
    '/api/access/remove': () => ({ risks: [risk('access-open')] }),
    '/api/access/apply': async (b, ctx) => {
      const me = (await ctx.you()).find(p => p.kind === 'xplobox'); if (!me || !me.ip) return {};
      const lists = (await deps.rows(ctx.conn, '/ip firewall address-list')).filter(r => r.list === 'allowed_ips' && !yes(r.disabled) && addressFits(r.address, me.ip) === true);
      const wide = lists.some(r => r.address.includes('/') && !r.address.endsWith('/32')), lease = (await deps.rows(ctx.conn, '/ip dhcp-server lease')).find(l => l.address === me.ip);
      return { risks: lists.length && !wide && lease && (yes(lease.dynamic) || /D/.test(lease._flags || '')) ? [risk('address-moves', me.ip)] : [] };
    },
    '/api/backup/restore': (b) => ({ risks: [risk('restore', String(b.filename || ''))] }),
    '/api/system/update/install': () => ({ risks: [risk('update')] }),
    '/api/users/remove': (b) => ({ risks: [risk('account-gone', String(b.name || ''))] }),
    '/api/config/snapshot/delete': () => ({ risks: [risk('copy-gone')] }),
    '/api/scripts/execute': async (b, ctx) => runs(await deps.readScript(ctx.conn, b.scriptName)),
    '/api/scheduler/add': (b) => runs(b.onEvent, { later: true }),
    '/api/scripts/remove': (b) => ({ risks: own(b.name) ? [risk('xplobox-part', b.name)] : [] }),
    '/api/scheduler/remove': async (b, ctx) => ownRow(ctx, '/system scheduler', b),
    '/api/scheduler/toggle': async (b, ctx) => (yes(b.disabled) ? ownRow(ctx, '/system scheduler', b) : {}),
    '/api/netwatch/remove': async (b, ctx) => ownRow(ctx, '/tool netwatch', b),
    '/api/internet-lines/assign': async (b, ctx) => {
      if (!b.primary || !deps.lineOk) return {};
      const bad = await Promise.all([b.primary, b.backup].filter(Boolean).map(n => deps.lineOk(ctx.conn, ctx.sessionId, n)));
      return { risks: bad.every(x => x === false) ? [risk('line-down', b.primary)] : [] };
    },
  };
  async function ownRow(ctx, menu, b) {
    const r = (await deps.rows(ctx.conn, menu, { ids: true })).find(x => (b.id ? x.id === b.id : x.name === b.name)), name = r && (own(r.name) ? r.name : own(r.comment) ? r.comment : /xplobox/i.test(r.comment || '') && !/^XploBox: run /.test(r.comment) ? r.comment : ''); // "run …": the person's own script with a time
    return { risks: name ? [risk('xplobox-part', name)] : [] };
  }
  // A login without the right to read passwords can't put a user back.
  const noWayBack = async (ctx, path, b, name) => (deps.hasOpposite && !(await deps.hasOpposite(ctx.conn, path, b)) ? [risk('account-gone', String(name ?? '').slice(0, 64))] : []);
  async function overPeer(ctx, publicKey) {
    const p = (await deps.rows(ctx.conn, '/interface wireguard peers')).find(x => x.public_key === publicKey);
    return p && (await ctx.you()).some(y => y.ip && String(p.allowed_address || '').split(',').some(a => addressFits(a, y.ip) === true)) ? [risk('cut-vpn', p.comment || p.name || '')] : [];
  }
  const online = async (ctx) => { const on = await pppActive(ctx.conn, r => r.service === 'pppoe'); return on.length ? [risk('customers-off', few(on.map(r => r.name)))] : []; };
  async function overPpp(ctx, test) {
    const on = await pppActive(ctx.conn, test); if (!on.length) return [];
    const you = await ctx.you();
    return on.some(r => you.some(y => y.ip && y.ip === r.address)) ? [risk('cut-vpn')] : [risk('vpn-users', few(on.map(r => r.name)))];
  }
  function runs(source, { later = false } = {}) {
    if (typeof source !== 'string' || !source.trim()) return {};
    const c = classify(source); if (c.error || c.risk !== 'dangerous') return later ? {} : { changes: readChanges(source).changes };
    return { risks: [risk('script', c.effects.slice(0, 2).join(' '))], ...(later ? {} : { changes: readChanges(source).changes }) };
  }

  // ---------- from outside ----------
  function context(conn, session, sessionId, browser) {
    let you = null; const B = tables(loader(conn, new Set()));
    return { conn, session, sessionId, browser, lists: new Set(), you: () => (you ||= people(conn, session, browser, B)), async ready(path) { if (path === '/api/nat/port-forward') this.lists = new Set((await deps.rows(conn, '/interface list')).map(l => l.name)); } };
  }
  const order = (risks) => risks.sort((a, b) => (a.level === 'bad' ? 0 : 1) - (b.level === 'bad' ? 0 : 1));

  async function ofRoute(path, body, { conn, session, sessionId, browser }) {
    const rule = Object.hasOwn(ROUTES, path) && ROUTES[path]; if (!rule) return [];
    const ctx = context(conn, session, sessionId, browser); await ctx.ready(path);
    const { changes = [], risks = [] } = await rule(body || {}, ctx);
    return order([...risks, ...(await compare(conn, session, changes, browser)).filter(r => !risks.some(x => x.id === r.id))]);
  }
  async function ofCommands(commands, { conn, session, browser }) {
    const changes = commands.flatMap(c => readChanges(c).changes);
    return order(await compare(conn, session, changes, browser));
  }
  const inTime = (p, ms = 12000) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('the router took too long to answer')), ms); })]).finally(() => clearTimeout(t)); };
  async function safely(p) { try { return await inTime(p); } catch (e) { return [risk('unchecked', String(e.message).slice(0, 160))]; } }

  // Answers "look at this first" (428) unless the page says that the user has seen these risks.
  function refuse(req, res, risks, wayBack) {
    const seen = new Set(String(req.headers['x-accept-risk'] || '').split(',').filter(Boolean));
    if (req.headers['x-check'] !== '1' || risks.every(r => seen.has(r.id))) return false;
    res.status(428).json({ error: `Not done yet: ${risks[0].text}`, check: { risks, wayBack, ...(deps.aiReady && deps.aiReady() ? { ai: true } : {}) } });
    return true;
  }
  function middleware({ loginOf, wayBack }) {
    return async (req, res, next) => {
      if (req.method !== 'POST' || req.headers['x-check'] !== '1' || !Object.hasOwn(ROUTES, req.path)) return next();
      let login = null; try { login = loginOf(req); } catch { /* the route answers 401 */ }
      if (!login) return next();
      const risks = await safely(ofRoute(req.path, req.body, login));
      req.risks = risks;
      if (!refuse(req, res, risks, wayBack(req, risks))) next();
    };
  }

  // As it is now: does the router share the internet, and does the firewall let the devices out?
  async function look(conn, { session, browser }) {
    const S = tables(loader(conn, new Set())), lines = await deps.lines(conn).catch(() => []), line = lines.find(l => l.status === 'up') || lines[0];
    const you = await people(conn, session, browser, S), names = new Set(lines.map(l => l.name)), web = { protocol: 'tcp', port: 443, dst: '198.51.100.10', out: line && line.name };
    const lan = (await S.rows('/ip dhcp-server')).find(d => !d.disabled), net = lan && (await S.rows('/ip address')).find(a => a.interface === lan.interface && usable(a));
    let blocked = null;
    if (net && await fate(S, 'forward', { ...web, in: lan.interface, src: ipOf(net.address), mac: '02:00:00:00:00:01' }) === 'drop') blocked = 'all';
    else for (const p of you) if (p.ip && p.iface && !names.has(p.iface) && await fate(S, 'forward', { ...web, in: p.iface, src: p.ip, mac: p.mac }) === 'drop') blocked = 'you';
    return { shares: await shares(S, lines), blocked, you };
  }

  return { middleware, refuse, look, ofRoute, ofCommands: (c, l) => safely(ofCommands(c, l)), paths: Object.keys(ROUTES) };
}

module.exports = { createImpact, risk, RISKS, cutsOff, stopsInternet, fate, tables, changed, addressFits, portFits };
