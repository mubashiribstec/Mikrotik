/*
 * The exact opposite of a change, worked out before the change is made: "remove address X" →
 * the command that adds X again with everything it had.
 *
 * safe-undo.js puts these commands in the router's timer and behind the "Undo" button.
 *   label  what was done, without names (so that it can be translated)
 *   name   the thing it was done to
 *   about  two changes with the same `about` concern the same setting: the later one is undone first
 *   back   (conn, body) → commands, a function that puts it back, or null when there is no exact way;
 *          { cmds, click } when the timer on the router and the button need different ways
 */
'use strict';

// The code of a voucher is its password: not in the change log.
const noCode = (name) => (/^[2-9a-hjkmnp-z]{8}$/.test(name) ? 'voucher' : name);
function createOpposites({ rosPrint, rosPrintWithIds, rosRun, rosGet, rosEscape, conflict, dnsSettings, linesBack, wifiBack, queueUndo, pppoeUndo, hotspotUndo }) {
  const q = (v) => `"${rosEscape(v)}"`;
  const SKIP = new Set(['id', 'numbers', '_flags', 'disabled', 'running', 'dynamic', 'invalid', 'active', 'slave', 'hw_offload', 'blocked', 'bytes', 'packets', 'network', 'actual_interface', 'immediate_gw', 'local_address', 'vrf_interface', 'gateway_status', 'vrf', 'connect', 'static', 'creation_time']);
  // A printed row → the command that adds it again.
  const addAgain = (menu, row, only) => `${menu} add ${Object.entries(row).filter(([k, v]) => (only ? only.includes(k) : !SKIP.has(k)) && v !== '' && typeof v === 'string').map(([k, v]) => `${k.replace(/_/g, '-')}=${q(v)}`).join(' ')}${row.disabled ? ' disabled=yes' : ''}`;
  const rows = (conn, menu) => rosPrintWithIds(conn, menu);
  const byId = async (conn, menu, id) => (id ? (await rows(conn, menu)).find(r => r.id === id) : null) || null;
  const byName = async (conn, menu, name) => (typeof name === 'string' && name ? (await rosPrint(conn, menu, { where: { name } }))[0] : null) || null;
  const first = async (conn, menu, where) => (Object.values(where).every(v => typeof v === 'string' && v) ? (await rosPrint(conn, menu, { where }))[0] : null) || null;
  const found = (o) => `[find ${Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null).map(([k, v]) => `${k}=${q(v)}`).join(' ')}]`;

  const on = (policy) => String(policy || '').split(',').map(x => x.trim()).filter(x => x && !x.startsWith('!')).join(',');

  // A list where the order counts: back to its old place.
  async function inPlace(conn, menu, id, only) {
    const all = await rows(conn, menu), i = all.findIndex(r => r.id && r.id === id);
    if (i < 0) return null;
    const next = all.slice(i + 1).find(r => !r.dynamic && r.id);
    return [addAgain(menu, all[i], only) + (next ? ` place-before=${next.id}` : '')];
  }
  // Something with parts that `print` can't show exactly, or shows only to some users.
  async function whole(conn, menu, where, only, { exact = [], secret = [] }) {
    const row = await first(conn, menu, where); if (!row) return null;
    const r = { ...row };
    for (const p of [...exact, ...secret]) r[p.replace(/-/g, '_')] = await rosGet(conn, menu, where, p, { lineEnds: true });
    // A password this login may not read can't be put back.
    if (secret.some(p => { const v = r[p.replace(/-/g, '_')]; return !v || /^\*+$/.test(v); })) return null;
    return [addAgain(menu, r, only)];
  }
  // Adding a rule: the opposite removes exactly this rule. If there is one like it already, there is no telling them apart.
  async function removeAdded(conn, menu, o) {
    const same = (r) => Object.entries(o).every(([k, v]) => v === undefined || v === '' || v === null || String(r[k.replace(/-/g, '_')] ?? '') === String(v));
    return (await rosPrint(conn, menu)).some(same) ? null : [`${menu} remove ${found(o)}`];
  }
  const NAT = '/ip firewall nat', PEER = ['interface', 'public_key', 'private_key', 'preshared_key', 'allowed_address', 'endpoint_address', 'endpoint_port', 'persistent_keepalive', 'name', 'comment', 'responder', 'client_address', 'client_dns', 'client_endpoint', 'client_keepalive', 'client_listen_port'];
  const SECRET = ['name', 'password', 'service', 'profile', 'local_address', 'remote_address', 'caller_id', 'routes', 'limit_bytes_in', 'limit_bytes_out', 'comment'];
  const pppUser = (name) => (conn, b) => whole(conn, '/ppp secret', { name: b[name] }, SECRET, { secret: ['password'] });

  return {
    '/api/users/add': { label: () => 'Login added', name: b => b.name, about: b => `login ${b.name}`, back: async (conn, b) => (typeof b.name === 'string' && !await byName(conn, '/user', b.name) ? [`/user remove [find name=${q(b.name)}]`] : null) },
    '/api/users/set': { label: b => (b.disabled === true ? 'Login switched off' : b.disabled === false && Object.keys(b).length === 2 ? 'Login switched on' : 'Login changed'), name: b => b.name, about: b => `login ${b.name}`, back: async (conn, b) => {
      const r = await byName(conn, '/user', b.name); return r && [`/user set [find name=${q(b.name)}] group=${q(r.group || 'read')} disabled=${r.disabled ? 'yes' : 'no'} address=${r.address ? r.address : '""'} comment=${q(r.comment || '')}`];
    } },
    '/api/users/groups/save': { label: () => 'Group saved', name: b => b.name, about: b => `group ${b.name}`, back: async (conn, b) => {
      if (typeof b.name !== 'string') return null;
      const r = await byName(conn, '/user group', b.name); return [r ? `/user group set [find name=${q(b.name)}] policy=${on(r.policy)}` : `/user group remove [find name=${q(b.name)}]`];
    } },
    '/api/users/groups/remove': { label: () => 'Group removed', name: b => b.name, about: b => `group ${b.name}`, back: async (conn, b) => { const r = await byName(conn, '/user group', b.name); return r && [`/user group add name=${q(b.name)} policy=${on(r.policy)}`]; } },
    '/api/interfaces/toggle': { label: b => (b.disable === true || b.disable === 'true' ? 'Port switched off' : 'Port switched on'), name: b => b.name, about: b => `port ${b.name}`, back: async (conn, b) => {
      const row = await byName(conn, '/interface', b.name); return row && [`/interface ${row.disabled ? 'disable' : 'enable'} [find name=${q(b.name)}]`];
    } },
    '/api/interfaces/rename': { label: () => 'Port renamed', name: b => b.newName, about: () => 'port names', back: async (conn, b) => (typeof b.newName === 'string' && typeof b.name === 'string' ? [`/interface set [find name=${q(b.newName)}] name=${q(b.name)}`] : null) },
    '/api/ip-addresses/add': { label: () => 'Address added', name: b => b.address, back: async (conn, b) => [`/ip address remove [find address=${q(b.address)} interface=${q(b.interface)}]`] },
    '/api/ip-addresses/remove': { label: () => 'Address removed', name: b => b.address, back: async (conn, b) => { const r = await byId(conn, '/ip address', b.id); return r && [addAgain('/ip address', r, ['address', 'interface', 'comment'])]; } },
    '/api/routes/add': { label: () => 'Route added', name: b => b.destination, back: async (conn, b) => ({
      // RouterOS 6 finds nothing with the gateway or "dynamic" in the search, and says nothing about it. So every
      // route to this place is looked at. The ones the router made itself can't be removed.
      cmds: [`:foreach r in=[/ip route find dst-address=${q(b.destination)}] do={:if ([:tostr [/ip route get $r gateway]] = ${q(b.gateway)}) do={:do {/ip route remove $r} on-error={}}}`],
      click: async (c) => {
        const mine = (await rosPrintWithIds(c, '/ip route', { where: { 'dst-address': b.destination } })).filter(r => r.id && !r.dynamic && r.gateway === b.gateway);
        if (!mine.length) throw conflict('Nothing was undone: it is not on the router any more.');
        for (const r of mine) await rosRun(c, `/ip route remove ${r.id}`, 'Undo');
      },
    }) },
    '/api/routes/remove': { label: () => 'Route removed', name: b => b.destination, back: async (conn, b) => {
      const r = await byId(conn, '/ip route', b.id);
      // What every route has anyway is left out, so that the setting looks the same as before.
      const plain = { scope: '30', target_scope: '10', routing_table: 'main', distance: '1' };
      return r && r.gateway && [addAgain('/ip route', Object.fromEntries(Object.entries(r).filter(([k, v]) => plain[k] !== v)), ['dst_address', 'gateway', 'distance', 'scope', 'target_scope', 'check_gateway', 'routing_table', 'routing_mark', 'pref_src', 'comment'])];
    } },
    '/api/dns/update': { when: b => !b.flush, label: () => 'DNS servers changed', about: () => 'dns', back: async (conn) => {
      const d = await dnsSettings(conn); return d && [`/ip dns set servers=${q(d.servers)} allow-remote-requests=${d.allowRemote ? 'yes' : 'no'}`];
    } },
    '/api/masquerade/toggle': { label: b => (b.enabled === true || b.enabled === 'true' ? 'Internet sharing switched on' : 'Internet sharing switched off'), about: () => 'sharing', back: async (conn) => {
      const all = (await rows(conn, NAT)).filter(r => r.action === 'masquerade' && !r.dynamic);
      return all.every(r => r.id) ? all.map(r => `${NAT} set ${r.id} disabled=${r.disabled ? 'yes' : 'no'}`) : null;
    } },
    '/api/nat/add': { label: () => 'NAT rule added', back: (conn, b) => removeAdded(conn, NAT, { chain: b.chain, action: b.action, protocol: b.protocol, 'src-address': b.srcAddress, 'dst-address': b.dstAddress, 'dst-port': b.dstPort, 'to-addresses': b.toAddresses, 'to-ports': b.toPort, 'in-interface': b.inInterface, 'out-interface': b.outInterface, comment: b.comment }) },
    '/api/nat/port-forward': { label: () => 'Port forward added', name: b => `${b.externalPort} → ${b.internalIp}`, back: async (conn, b) => {
      const out = [];
      for (const p of String(b.protocol || 'tcp').split('+')) {
        const c = await removeAdded(conn, NAT, { chain: 'dstnat', action: 'dst-nat', protocol: p, 'dst-port': b.externalPort, 'to-addresses': b.internalIp, 'to-ports': b.internalPort || b.externalPort, comment: `xplobox-${b.comment || `port-forward-${b.externalPort}`}` });
        if (!c) return null; out.push(...c);
      }
      return out;
    } },
    '/api/nat/remove': { label: () => 'NAT rule removed', back: (conn, b) => inPlace(conn, NAT, b.id) },
    '/api/address-lists/add': { label: () => 'Address added to the list', name: b => b.address, back: async (conn, b) => [`/ip firewall address-list remove [find list=${q(b.list)} address=${q(b.address)} dynamic=no]`] },
    '/api/address-lists/remove': { label: () => 'Address removed from the list', name: b => b.address, back: async (conn, b) => { const r = await byId(conn, '/ip firewall address-list', b.id); return r && [addAgain('/ip firewall address-list', r, ['list', 'address', 'comment', 'timeout'])]; } },
    '/api/access/allowed-ip/remove': { label: () => 'Address removed from the allowed list', name: b => b.address, back: async (conn, b) => { const r = await byId(conn, '/ip firewall address-list', b.id); return r && [addAgain('/ip firewall address-list', r, ['list', 'address', 'comment'])]; } },
    '/api/dns/static/remove': { label: () => 'DNS entry removed', name: b => b.name, back: async (conn, b) => { const r = await byId(conn, '/ip dns static', b.id); return r && [addAgain('/ip dns static', r)]; } },
    '/api/bandwidth/queue/add': { label: () => 'Speed limit added', name: b => b.name, about: b => `queue ${b.name}`, back: (conn, b) => queueUndo.add(conn, b) },
    '/api/bandwidth/queue/set': { label: () => 'Speed limit changed', name: b => b.name, about: b => `queue ${b.name}`, back: (conn, b) => queueUndo.change(conn, b) },
    '/api/bandwidth/queue/toggle': { label: b => (b.disabled === true || b.disabled === 'true' ? 'Speed limit paused' : 'Speed limit on again'), name: b => b.name, about: b => `queue ${b.name}`, back: (conn, b) => queueUndo.toggle(conn, b) },
    '/api/bandwidth/queue/remove': { label: () => 'Speed limit removed', name: b => b.name, about: b => `queue ${b.name}`, back: (conn, b) => queueUndo.remove(conn, b, inPlace) },
    '/api/bandwidth/fair': { label: b => (b.down || b.up ? 'Equal sharing switched on' : 'Equal sharing switched off'), about: () => 'fair share', back: (conn, b) => queueUndo.fair(conn, b) },
    '/api/scripts/add': { label: () => 'Script saved', name: b => b.name, about: b => `script ${b.name}`, back: async (conn, b) => {
      const old = await byName(conn, '/system script', b.name); if (!old) return typeof b.name === 'string' ? [`/system script remove [find name=${q(b.name)}]`] : null;
      const [source, policy] = [await rosGet(conn, '/system script', { name: b.name }, 'source', { lineEnds: true }), old.policy];
      return source ? [`/system script set [find name=${q(b.name)}] source=${q(source)}${policy ? ` policy=${policy.replace(/[^a-z,-]/g, '')}` : ''}`] : null;
    } },
    '/api/scripts/remove': { label: () => 'Script removed', name: b => b.name, about: b => `script ${b.name}`, back: (conn, b) => whole(conn, '/system script', { name: b.name }, ['name', 'source', 'policy', 'comment', 'dont_require_permissions'], { exact: ['source'] }) },
    '/api/scheduler/remove': { label: () => 'Task removed', name: b => b.name, about: b => `task ${b.name}`, back: (conn, b) => whole(conn, '/system scheduler', { name: b.name }, ['name', 'on_event', 'start_date', 'start_time', 'interval', 'policy', 'comment'], { exact: ['on-event'] }) },
    '/api/scheduler/toggle': { label: b => (b.disabled === true || b.disabled === 'true' ? 'Task switched off' : 'Task switched on'), name: b => b.name, about: b => `task ${b.name}`, back: async (conn, b) => { const r = await byName(conn, '/system scheduler', b.name); return r && [`/system scheduler set [find name=${q(b.name)}] disabled=${r.disabled ? 'yes' : 'no'}`]; } },
    '/api/netwatch/remove': { label: () => 'Watched address removed', name: b => b.host, back: (conn, b) => whole(conn, '/tool netwatch', { host: b.host }, ['host', 'type', 'interval', 'timeout', 'port', 'up_script', 'down_script', 'comment', 'name'], { exact: ['up-script', 'down-script'] }) },
    '/api/hotspot/user/remove': { label: () => 'User removed', name: b => (b.type === 'pppoe' ? b.id : b.name), back: (conn, b) => (b.type === 'pppoe' ? pppUser('id')(conn, b)
      : whole(conn, '/ip hotspot user', { name: b.name }, ['server', 'name', 'password', 'profile', 'address', 'mac_address', 'email', 'limit_uptime', 'limit_bytes_in', 'limit_bytes_out', 'limit_bytes_total', 'comment'], { secret: ['password'] })) },
    '/api/pppoe/setup': { label: () => 'PPPoE server set up', about: () => 'pppoe server', back: (conn, b) => pppoeUndo.setup(conn, b) },
    '/api/pppoe/server': { label: b => (b.on ? 'PPPoE server switched on' : 'PPPoE server switched off'), about: () => 'pppoe server', back: (conn, b) => pppoeUndo.server(conn, b) },
    '/api/pppoe/package': { label: b => (b.id ? 'Package changed' : 'Package added'), name: b => b.name, about: b => `package ${b.name}`, back: (conn, b) => pppoeUndo.addPackage(conn, b) },
    '/api/pppoe/customer/add': { label: () => 'Customer added', name: b => b.name, about: b => `customer ${b.name}`, back: (conn, b) => pppoeUndo.addCustomer(conn, b) },
    '/api/pppoe/customer/set': { label: () => 'Customer changed', name: b => b.name, about: b => `customer ${b.name}`, back: (conn, b) => pppoeUndo.setCustomer(conn, b) },
    '/api/pppoe/customer/pause': { label: b => (b.disabled ? 'Customer paused' : 'Customer on again'), name: b => b.name, about: b => `customer ${b.name}`, back: (conn, b) => pppoeUndo.pause(conn, b) },
    '/api/pppoe/customer/remove': { label: () => 'Customer removed', name: b => b.name, about: b => `customer ${b.name}`, back: pppUser('name') },
    '/api/hotspot/setup': { label: () => 'Login page switched on', about: () => 'login page', back: (conn) => hotspotUndo.setup(conn) },
    '/api/hotspot/package': { label: b => (b.id ? 'Package changed' : 'Package added'), name: b => b.name, about: b => `hotspot package ${b.name}`, back: (conn, b) => hotspotUndo.package(conn, b) },
    '/api/hotspot/user/set': { label: b => (b.disabled === undefined ? 'Login changed' : b.disabled ? 'Login paused' : 'Login on again'), name: b => noCode(b.name), about: b => `hotspot ${noCode(b.name)}`, back: (conn, b) => hotspotUndo.user(conn, b) },
    '/api/vpn/ppp-secret/remove': { label: () => 'VPN user removed', name: b => b.name, back: pppUser('name') },
    '/api/vpn/peer/remove': { label: () => 'VPN device removed', back: async (conn, b) => {
      const where = { 'public-key': b.publicKey }, menu = '/interface wireguard peers', row = await first(conn, menu, where); if (!row) return null;
      const r = { ...row, preshared_key: await rosGet(conn, menu, where, 'preshared-key'), private_key: row.private_key ? await rosGet(conn, menu, where, 'private-key') : '' };
      for (const k of Object.keys(r)) if (r[k] === 'none' || r[k] === '""') delete r[k];
      return [addAgain(menu, r, PEER)];
    } },
    '/api/vpn/peer/toggle': { label: b => (b.enabled ? 'VPN device allowed' : 'VPN device blocked'), about: b => `peer ${b.publicKey}`, back: async (conn, b) => { const r = await first(conn, '/interface wireguard peers', { 'public-key': b.publicKey }); return r && [`/interface wireguard peers set [find public-key=${q(b.publicKey)}] disabled=${r.disabled ? 'yes' : 'no'}`]; } },
    '/api/vpn/pptp/toggle': { when: b => !b.enabled, label: () => 'PPTP VPN switched off', about: () => 'pptp', back: async () => ['/interface pptp-server server set enabled=yes'] },
    '/api/vpn/l2tp/toggle': { when: b => !b.enabled, label: () => 'L2TP VPN switched off', about: () => 'l2tp', back: async () => ['/interface l2tp-server server set enabled=yes'] },
    '/api/vpn/cloud-name': { label: () => 'Fixed name of the router switched on', about: () => 'cloud', back: async (conn) => { const old = await rosGet(conn, '/ip cloud', null, 'ddns-enabled'); return /^(true|yes)$/.test(old) ? null : [`/ip cloud set ddns-enabled=${/^auto$/.test(old) ? 'auto' : 'no'}`]; } },
    '/api/wifi/change': { label: () => 'Wi-Fi changed', name: b => b.name || b.network, about: () => 'wifi', back: (conn, b) => wifiBack(conn, b) },
    '/api/internet-lines/remove-all': { label: () => 'Everything set to the automatic line', about: () => 'lines', back: (conn) => linesBack(conn) },
  };
}

module.exports = { createOpposites };
