// What can go wrong with a change? The rules of lib/impact.js on made-up routers.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createImpact, RISKS, cutsOff, stopsInternet } = require('../../lib/impact.js');

// A home: you are on ether2, a TV on ether3, the internet on ether1.
const ME = '192.168.88.20', MY_MAC = 'AA:BB:CC:00:00:01';
function home(more = {}) {
  let n = 0; const id = (r) => ({ id: `*${(++n).toString(16).toUpperCase()}`, disabled: false, dynamic: false, ...r });
  const t = {
    '/interface': [{ name: 'ether1', type: 'ether', running: true }, { name: 'ether2', type: 'ether', running: true }, { name: 'ether3', type: 'ether', running: true }, { name: 'ether4', type: 'ether', running: false }, { name: 'ether5', type: 'ether', running: false }, { name: 'bridge', type: 'bridge', running: true }],
    '/interface bridge': [{ name: 'bridge' }],
    '/interface bridge port': ['ether2', 'ether3', 'ether4'].map(p => ({ interface: p, bridge: 'bridge' })),
    '/interface bridge host': [{ mac_address: MY_MAC, on_interface: 'ether2', bridge: 'bridge' }, { mac_address: 'AA:BB:CC:00:00:02', on_interface: 'ether3', bridge: 'bridge' }, { mac_address: '48:A9:8A:00:00:01', on_interface: 'bridge', bridge: 'bridge', local: 'yes' }],
    '/interface list': [{ name: 'WAN' }, { name: 'LAN' }],
    '/interface list member': [{ list: 'LAN', interface: 'bridge' }, { list: 'WAN', interface: 'ether1' }],
    '/ip address': [{ address: '192.168.88.1/24', network: '192.168.88.0', interface: 'bridge' }, { address: '198.51.100.20/24', network: '198.51.100.0', interface: 'ether1', dynamic: true }],
    '/ip arp': [{ address: ME, mac_address: MY_MAC, interface: 'bridge' }, { address: '198.51.100.1', mac_address: '00:11:22:33:44:55', interface: 'ether1' }],
    '/ip route': [{ dst_address: '0.0.0.0/0', gateway: '198.51.100.1', immediate_gw: '198.51.100.1%ether1', distance: '1', dynamic: true, active: true, _flags: 'DAd' }, { dst_address: '192.168.88.0/24', gateway: 'bridge', dynamic: true, active: true, _flags: 'DAc' }],
    '/ip dhcp-client': [{ interface: 'ether1', status: 'bound', gateway: '198.51.100.1' }],
    '/ip dhcp-server': [{ name: 'defconf', interface: 'bridge' }],
    '/ip dhcp-server network': [{ address: '192.168.88.0/24', gateway: '192.168.88.1', dns_server: '192.168.88.1' }],
    '/ip dhcp-server lease': [{ address: ME, mac_address: MY_MAC, host_name: 'my-pc', status: 'bound', dynamic: true }, { address: '192.168.88.21', mac_address: 'AA:BB:CC:00:00:02', host_name: 'TV', status: 'bound', dynamic: true }],
    '/ip service': [{ name: 'ssh', port: '22' }, { name: 'winbox', port: '8291' }, { name: 'api', port: '8728' }, { name: 'www', port: '80' }],
    '/ip firewall filter': [
      { chain: 'input', action: 'accept', connection_state: 'established,related,untracked' }, { chain: 'input', action: 'drop', connection_state: 'invalid' }, { chain: 'input', action: 'accept', protocol: 'icmp' },
      { chain: 'input', action: 'drop', in_interface_list: '!LAN' }, { chain: 'forward', action: 'fasttrack-connection', connection_state: 'established,related' },
      { chain: 'forward', action: 'accept', connection_state: 'established,related,untracked' }, { chain: 'forward', action: 'drop', connection_state: 'new', connection_nat_state: '!dstnat', in_interface_list: 'WAN' },
    ],
    '/ip firewall nat': [{ chain: 'srcnat', action: 'masquerade', out_interface_list: 'WAN' }],
    ...more,
  };
  for (const k of Object.keys(t)) t[k] = t[k].map(id);
  return t;
}
const LINE = { name: 'ether1', status: 'up', kind: 'dhcp', ip: '198.51.100.20/24', gateway: '198.51.100.1', comment: 'Fiber' };
function router(t, { lines = [LINE], host = '192.168.88.1', me = ME, type = 'ssh', browser = '127.0.0.1', dns = { servers: '1.1.1.1', allowRemote: true }, more = {} } = {}) {
  const impact = createImpact({ rows: async (conn, menu) => (t[menu] || []).map(r => ({ ...r })), lines: async () => lines.map(l => ({ ...l })), dnsSettings: async () => dns, readScript: async () => '', ...more });
  const login = { conn: { localAddress: me, config: { host, port: type === 'ssh' ? 22 : 8728 } }, session: { host, connectionType: type }, sessionId: 's', browser };
  const ids = async (p) => (await p).map(r => r.id);
  return {
    t, press: (path, body) => ids(impact.ofRoute(path, body, login)), type: (...c) => ids(impact.ofCommands(c, login)), raw: (path, body) => impact.ofRoute(path, body, login), impact,
    idOf: (menu, k, v) => t[menu].find(r => r[k] === v).id,
  };
}

test('ports: only those that matter ask a question', async () => {
  const r = router(home()), off = (name) => r.press('/api/interfaces/toggle', { name, disable: true });
  assert.deepEqual(await off('ether5'), []); assert.deepEqual(await off('ether4'), [], 'nothing plugged in');
  assert.deepEqual(await off('ether2'), ['cut-port']); assert.deepEqual(await off('ether3'), ['devices']);
  assert.deepEqual(await off('ether1'), ['net-off']); assert.deepEqual(await off('bridge'), [], 'refused by the route itself');
  assert.deepEqual(await r.press('/api/interfaces/toggle', { name: 'ether1', disable: false }), []);
  const [d] = await r.raw('/api/interfaces/toggle', { name: 'ether3', disable: true }); assert.equal(d.detail, 'TV'); assert.equal(d.text, RISKS.devices[1]);
  // the router doesn't know on which port you are
  const t = home(); t['/interface bridge host'] = []; const u = router(t);
  assert.deepEqual(await u.press('/api/interfaces/toggle', { name: 'ether3', disable: true }), ['cut-maybe']); assert.deepEqual(await u.press('/api/interfaces/toggle', { name: 'ether4', disable: true }), []);
  // the phone the page is open on
  const v = router(home(), { browser: '192.168.88.21' }); v.t['/ip arp'].push({ id: '*99', address: '192.168.88.21', mac_address: 'AA:BB:CC:00:00:02', interface: 'bridge' });
  assert.deepEqual(await v.press('/api/interfaces/toggle', { name: 'ether3', disable: true }), ['cut-port']);
  // An old entry names a port that is not in the bridge (any more): that is "not known", and not "nothing to lose".
  const o = home(); for (const h of o['/interface bridge host']) if (h.mac_address === MY_MAC) h.on_interface = 'ether9'; const w = router(o);
  for (const [p, b] of [['/api/interfaces/toggle', { name: 'ether2', disable: true }], ['/api/guest/apply', { port: 'ether2' }], ['/api/pppoe/setup', { place: 'ether2' }]]) assert.deepEqual(await w.press(p, b), ['cut-maybe'], p);
});

test('two lines: the other one takes over', async () => {
  const t = home(); t['/interface'].push({ id: '*80', name: 'lte1', type: 'lte', running: true });
  t['/ip route'].push({ id: '*81', dst_address: '0.0.0.0/0', gateway: 'lte1', distance: '2', dynamic: true });
  const r = router(t, { lines: [LINE, { name: 'lte1', status: 'up', kind: 'unknown', ip: '—', gateway: 'lte1' }] });
  assert.deepEqual(await r.press('/api/interfaces/toggle', { name: 'ether1', disable: true }), ['line-off']);
  assert.deepEqual(await r.type('/interface disable ether1', '/interface disable lte1'), ['net-off']);
});

test('addresses, routes and names', async () => {
  const r = router(home()), at = (a) => r.idOf('/ip address', 'address', a);
  assert.deepEqual((await r.press('/api/ip-addresses/remove', { id: at('192.168.88.1/24'), address: '192.168.88.1/24' })).sort(), ['cut-address', 'gateway-gone']);
  assert.deepEqual(await r.press('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether5' }), []);
  assert.deepEqual(await r.press('/api/ip-addresses/add', { address: '192.168.88.5/24', interface: 'ether5' }), ['overlap']);
  assert.deepEqual((await r.press('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether3' })), ['bridge-port']);
  assert.ok((await r.press('/api/ip-addresses/add', { address: '192.168.88.21/24', interface: 'bridge' })).includes('address-used'));
  assert.deepEqual(await r.press('/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.21' }), []);
  assert.deepEqual(await r.press('/api/routes/add', { destination: '10.9.0.0/24', gateway: '172.20.0.1' }), ['no-gateway']);
  assert.deepEqual(await r.press('/api/routes/add', { destination: '0.0.0.0/0', gateway: '192.168.88.21', distance: 1 }), ['default-route']);
  assert.deepEqual(await r.press('/api/routes/add', { destination: '0.0.0.0/0', gateway: '192.168.88.21', distance: 5 }), []);
  assert.deepEqual(await r.press('/api/routes/add', { destination: '192.168.88.16/28', gateway: '198.51.100.1' }), ['cut-route']);
  assert.deepEqual(await r.press('/api/dns/update', { servers: ['1.1.1.1'], allowRemoteRequests: true }), []);
  assert.deepEqual(await r.press('/api/dns/update', { servers: ['1.1.1.1'], allowRemoteRequests: false }), ['lan-dns']);
  const quiet = router(home(), { more: { answersNames: async (c, s) => s !== '203.0.113.9' } });
  assert.deepEqual(await quiet.press('/api/dns/update', { servers: ['203.0.113.9'], allowRemoteRequests: true }), ['dns-silent']);
  assert.deepEqual(await quiet.press('/api/dns/update', { servers: ['203.0.113.9', '1.1.1.1'], allowRemoteRequests: true }), [], 'one of them is the server of now');
  assert.deepEqual(await quiet.press('/api/dns/update', { servers: ['9.9.9.9'], allowRemoteRequests: true }), []);
});

test('firewall: the rules are walked through like the router does', async () => {
  const r = router(home());
  assert.deepEqual(await r.type('/ip firewall filter add chain=input action=drop protocol=tcp dst-port=22 place-before=*0'), ['cut-firewall']);
  assert.deepEqual(await r.type('/ip firewall filter add chain=input action=drop protocol=tcp dst-port=22 in-interface-list=WAN'), []);
  assert.deepEqual(await r.type('/ip firewall filter add chain=input action=drop src-address=192.168.88.0/24'), ['cut-firewall']);
  assert.deepEqual(await r.type('/ip firewall filter add chain=input action=accept src-address=192.168.88.20 place-before=*0', '/ip firewall filter add chain=input action=drop src-address=192.168.88.0/24'), [], 'you are let in before');
  assert.deepEqual(await r.type('/ip firewall filter add chain=forward action=drop'), ['net-blocked']);
  // a rule from a moment ago is shown as invalid and counts; one for a port that is gone does nothing
  const g = home(); g['/ip firewall filter'].unshift({ id: '*91', chain: 'input', action: 'accept', src_address: '192.168.88.0/24', comment: 'mine' }, { id: '*92', chain: 'input', action: 'drop', invalid: true }); const f = router(g);
  assert.deepEqual(await f.type('/ip firewall filter disable [find comment=mine]'), ['cut-firewall']); g['/ip firewall filter'][1].in_interface = '!*5'; assert.deepEqual(await f.type('/ip firewall filter disable [find comment=mine]'), []);
  assert.deepEqual(await r.type('/ip firewall filter add chain=forward action=drop src-mac-address=AA:BB:CC:00:00:01'), ['own-off']);
  assert.deepEqual(await r.type('/ip firewall filter add chain=forward action=drop protocol=tcp tls-host=*tiktok*'), []);
  assert.deepEqual(await r.type('/ip firewall filter remove [find in-interface-list="!LAN"]'), ['open']);
  assert.deepEqual(await r.type('/interface list member remove [find interface=bridge]'), ['cut-firewall']);
  assert.deepEqual(await r.type('/ip firewall filter add chain=input action=drop limit=5,5:packet place-before=*0'), ['cut-maybe']);
  assert.deepEqual(await r.type('/ip firewall filter remove 3'), ['cut-maybe'].filter(() => false), 'a number says nothing, and nothing gets worse for sure');
  // lists: blocking a list that contains you
  const t = home(); t['/ip firewall filter'].unshift({ id: '*70', chain: 'input', action: 'drop', src_address_list: 'bad' }); const l = router(t);
  assert.deepEqual(await l.press('/api/address-lists/add', { list: 'bad', address: '192.168.88.0/24' }), ['cut-firewall']);
  assert.deepEqual(await l.press('/api/address-lists/add', { list: 'bad', address: '203.0.113.7' }), []); assert.deepEqual(await l.press('/api/address-lists/add', { list: 'other', address: ME }), []);
  // jump and return
  const j = home(); j['/ip firewall filter'].unshift({ id: '*71', chain: 'input', action: 'jump', jump_target: 'mine' }, { id: '*72', chain: 'mine', action: 'return', src_address: ME }); const k = router(j);
  assert.deepEqual(await k.type('/ip firewall filter add chain=mine action=drop'), []); assert.deepEqual(await k.type('/ip firewall filter add chain=mine action=drop place-before=*72'), ['cut-firewall']);
});

test('internet sharing and port forwards', async () => {
  const r = router(home());
  assert.deepEqual(await r.press('/api/masquerade/toggle', { enabled: false }), ['net-sharing']);
  assert.deepEqual(await r.press('/api/nat/remove', { id: r.t['/ip firewall nat'][0].id, action: 'masquerade' }), ['net-sharing']);
  const fwd = (o) => r.press('/api/nat/port-forward', { externalPort: 8080, internalIp: '192.168.88.21', protocol: 'tcp', ...o });
  assert.deepEqual(await fwd({}), []); assert.deepEqual(await fwd({ externalPort: 3389 }), ['port-open']); assert.deepEqual(await fwd({ externalPort: 13389, internalPort: 3389 }), ['port-open']);
  assert.deepEqual(await fwd({ externalPort: 22 }), ['port-open'], 'only from the internet, so you are not caught');
  const [risk] = await r.raw('/api/nat/port-forward', { externalPort: 3389, internalIp: '192.168.88.21' }); assert.equal(risk.detail, 'Remote Desktop, 3389 → 192.168.88.21');
  const add = (o) => r.press('/api/nat/add', { chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', toAddresses: '192.168.88.21', ...o });
  assert.deepEqual((await add({ dstPort: '22' })).sort(), ['cut-nat', 'port-open']);
  assert.deepEqual(await add({ dstPort: '3389', srcAddress: '203.0.113.7' }), []);
  assert.deepEqual(await add({ protocol: '', inInterface: 'ether1' }), ['all-ports']);
  r.t['/ip firewall nat'].push({ id: '*60', chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', dst_port: '8080', to_addresses: '192.168.88.30' });
  assert.deepEqual(await fwd({}), ['same-port']);
});

test('the service and the login XploBox itself uses', async () => {
  const ssh = router(home());
  assert.deepEqual(await ssh.type('/ip service disable ssh'), ['cut-service']); assert.deepEqual(await ssh.type('/ip service disable [find name="telnet"]', '/ip service disable [find name="api"]'), []);
  assert.deepEqual(await ssh.type('/ip service set ssh port=2222'), ['cut-service']); assert.deepEqual(await ssh.type('/ip service set ssh address=10.0.0.0/8'), ['cut-service']); assert.deepEqual(await ssh.type('/ip service set ssh address=192.168.88.0/24'), []);
  assert.deepEqual(await router(home(), { type: 'api' }).type('/ip service disable api'), ['cut-service']);
  // by MAC address only the cable matters
  const mac = router(home(), { type: 'mac', host: '48:A9:8A:00:00:01' }); mac.t['/interface'].find(i => i.name === 'bridge').mac_address = '48:A9:8A:00:00:01';
  assert.deepEqual(await mac.type('/ip service disable ssh'), []); assert.deepEqual(await mac.press('/api/interfaces/toggle', { name: 'ether2', disable: true }), ['cut-port']);
});

test('coming in from the internet or from a place the router does not know', async () => {
  const far = router(home(), { me: '203.0.113.50', host: '198.51.100.20' });
  assert.deepEqual((await far.type('/interface disable ether1')).sort(), ['cut-maybe', 'net-off']);
  assert.deepEqual(await far.press('/api/interfaces/toggle', { name: 'ether1', disable: true }), [], 'the route itself refuses this one');
  assert.deepEqual(await far.press('/api/interfaces/toggle', { name: 'ether2', disable: true }), ['devices'], 'the PC at home');
  const wan = router(home(), { me: '198.51.100.30', host: '198.51.100.20' });
  assert.deepEqual(await wan.press('/api/health-check/fix', { id: 'firewall' }), ['cut-wan']); assert.deepEqual(await router(home()).press('/api/health-check/fix', { id: 'firewall' }), []);
  // a container: its own address means nothing to the router
  const box = router(home(), { me: '172.17.0.2' });
  assert.deepEqual(await box.press('/api/interfaces/toggle', { name: 'ether5', disable: true }), []);
  assert.deepEqual(await box.press('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether5' }), []);
});

test('a VPN to another office, and people on a VPN', async () => {
  const more = { '/ip ipsec policy': [{ peer: 'office', tunnel: 'yes', src_address: '192.168.88.0/24', dst_address: '192.168.77.0/24' }], '/ip ipsec peer': [{ name: 'office', address: '203.0.113.1/32', local_address: '198.51.100.20' }] };
  const r = router(home(more));
  assert.deepEqual((await r.press('/api/interfaces/toggle', { name: 'ether1', disable: true })).sort(), ['net-off', 'vpn-off']);
  assert.deepEqual(await r.press('/api/ip-addresses/add', { address: '192.168.77.1/24', interface: 'ether5' }), ['overlap-vpn']);
  assert.deepEqual(await r.type('/ip ipsec policy disable [find dst-address="192.168.77.0/24"]'), ['vpn-off']);
  assert.deepEqual(await r.press('/api/nat/add', { chain: 'srcnat', action: 'masquerade' }), ['vpn-nat']);
  const p = home({ '/ppp active': [{ name: 'ali', service: 'l2tp', address: '10.1.0.10' }] }), q = router(p);
  assert.deepEqual(await q.press('/api/vpn/l2tp/toggle', { enabled: false }), ['vpn-users']); assert.deepEqual(await q.press('/api/vpn/pptp/toggle', { enabled: false }), []); assert.deepEqual(await q.press('/api/vpn/pptp/toggle', { enabled: true }), ['pptp']);
  p['/ip address'].push({ id: '*55', address: '10.1.0.1/32', network: '10.1.0.10', interface: '<l2tp-ali>', dynamic: true }); p['/interface'].push({ id: '*56', name: '<l2tp-ali>', type: 'l2tp-in', running: true, dynamic: true });
  assert.deepEqual(await router(p, { me: '10.1.0.10' }).press('/api/vpn/ppp-secret/remove', { name: 'ali' }), ['cut-vpn']);
  const w = home({ '/interface wireguard peers': [{ interface: 'wg', public_key: 'K1', allowed_address: '10.0.0.2/32', comment: 'phone', last_handshake: '40s' }, { interface: 'wg', public_key: 'K2', allowed_address: '10.0.0.3/32', comment: 'old', last_handshake: '3d1h' }] });
  w['/interface'].push({ id: '*57', name: 'wg', type: 'wg', running: true }); w['/ip address'].push({ id: '*58', address: '10.0.0.1/24', network: '10.0.0.0', interface: 'wg' });
  const [u] = await router(w).raw('/api/interfaces/toggle', { name: 'wg', disable: true }); assert.deepEqual([u.id, u.detail], ['vpn-users', 'phone']);
  assert.deepEqual(await router(w, { me: '10.0.0.2' }).press('/api/vpn/peer/remove', { publicKey: 'K1' }), ['cut-vpn']); assert.deepEqual(await router(w).press('/api/vpn/peer/remove', { publicKey: 'K1' }), []);
});

test('buttons that can\'t be undone, and those that concern you', async () => {
  const r = router(home(), { more: { readScript: async (c, n) => ({ boom: '/system reboot', ok: ':log info x', cut: '/interface disable ether1' })[n], usedThisMonth: () => 12.4e9, lineOk: async (c, s, l) => l !== 'ether9' } });
  for (const [path, body, want] of [
    ['/api/backup/restore', { filename: 'a.backup' }, ['restore']], ['/api/system/update/install', {}, ['update']], ['/api/users/remove', { name: 'bob' }, ['account-gone']], ['/api/config/snapshot/delete', { id: 'x' }, ['copy-gone']], ['/api/access/remove', {}, ['access-open']],
    ['/api/devices/pause', { mac: 'aa:bb:cc:00:00:01', paused: true }, ['own-off']], ['/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', paused: false }, []], ['/api/devices/pause', { mac: 'AA:BB:CC:00:00:02', paused: true }, []],
    ['/api/devices/schedule', { mac: MY_MAC, from: '22:00', to: '06:00' }, ['own-later']], ['/api/usage/limit', { mac: 'AA:BB:CC:00:00:02', gb: 10, action: 'pause' }, ['limit-now']], ['/api/usage/limit', { mac: 'AA:BB:CC:00:00:02', gb: 20, action: 'pause' }, []], ['/api/usage/limit', { mac: 'AA:BB:CC:00:00:02', gb: 10, action: 'alert' }, []],
    ['/api/scripts/execute', { scriptName: 'boom' }, ['script']], ['/api/scripts/execute', { scriptName: 'ok' }, []], ['/api/scripts/execute', { scriptName: 'cut' }, ['net-off', 'script']], ['/api/scripts/execute', { scriptName: 'none' }, []],
    ['/api/scheduler/add', { onEvent: '/system reboot' }, ['script']], ['/api/scheduler/add', { onEvent: ':log info hello' }, []], ['/api/scripts/remove', { name: 'xplobox-daily' }, ['xplobox-part']], ['/api/scripts/remove', { name: 'mine' }, []],
    ['/api/internet-lines/assign', { primary: 'ether9' }, ['line-down']], ['/api/internet-lines/assign', { primary: 'ether9', backup: 'ether1' }, []], ['/api/guest/apply', { port: 'ether2' }, ['cut-port']], ['/api/guest/apply', { port: 'ether4' }, []],
    ['/api/interfaces/reset-mac', { name: 'ether1' }, ['new-mac']], ['/api/interfaces/reset-mac', { name: 'ether4' }, []], ['/api/dns/static/remove', { id: '*1' }, []],
  ]) assert.deepEqual((await r.press(path, body)).sort(), want, `${path} ${JSON.stringify(body)}`);
  // only your address of now is allowed, and the router can give you another one
  const t = home({ '/ip firewall address-list': [{ list: 'allowed_ips', address: ME }] });
  assert.deepEqual(await router(t).press('/api/access/apply', { ports: [22] }), ['address-moves']); t['/ip firewall address-list'].push({ id: '*44', list: 'allowed_ips', address: '192.168.88.0/24' });
  assert.deepEqual(await router(t).press('/api/access/apply', { ports: [22] }), []);
  assert.ok(cutsOff([{ id: 'cut-maybe' }]) && !cutsOff([{ id: 'devices' }]) && stopsInternet([{ id: 'net-off' }]));
});

test('wrong or strange requests never break the check, and a silent router is said honestly', async () => {
  const r = router(home());
  for (const path of r.impact.paths) for (const body of [undefined, null, {}, { id: {}, name: [], servers: 'x', address: 5, port: {}, externalPort: null, protocol: 7 }, { name: '__proto__', destination: '::1/0', servers: [1, null], onEvent: 5, primary: {} }]) assert.ok(Array.isArray(await r.raw(path, body)), path);
  const broken = createImpact({ rows: async () => { throw new Error('gone'); }, lines: async () => [], dnsSettings: async () => null });
  const [u] = await broken.ofCommands(['/interface disable ether1'], { conn: { config: {} }, session: { host: '192.168.88.1', connectionType: 'ssh' } }); assert.equal(u.id, 'unchecked'); assert.equal(u.detail, 'gone');
});
