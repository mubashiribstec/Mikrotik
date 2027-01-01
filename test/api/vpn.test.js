'use strict';
// A router with a VPN to another office: XploBox leaves it working. Over SSH and the API.
// The same on two real RouterOS: test/chr/vpn.test.js.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-vpn-'));
process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const { startMockRouter, startMockApi, vpnRouter } = require('../mock-router.js');

let I, srv, base, ssh, api, sshSid, apiSid, sid, pristine;
const j = async (p, body) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(sid ? { 'x-session-id': sid } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const ok = async (p, body) => { const r = await j(p, body); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const cfg = () => ssh.config, sent = (re) => ssh.log.filter(c => re.test(c));

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  ssh = await startMockRouter({ port: 0 }); api = await startMockApi({ router: ssh });
  vpnRouter(cfg()); pristine = structuredClone(cfg());
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const login = (b) => j('/api/login', { host: '127.0.0.1', username: 'admin', password: 'test', ...b });
  const first = await login({ port: ssh.port });
  sshSid = (await login({ port: ssh.port, acceptFingerprint: first.body.hostKey.fingerprint })).body.sessionId;
  apiSid = (await login({ apiPort: api.port, connectionType: 'api' })).body.sessionId; assert.ok(sshSid && apiSid);
});
const reset = () => { for (const k of Object.keys(cfg())) delete cfg()[k]; Object.assign(cfg(), structuredClone(pristine)); ssh.failOn.length = 0; ssh.log.length = 0; };
beforeEach(() => { reset(); sid = sshSid; });
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); ssh.close(); api.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

const MODES = [['SSH', () => sshSid], ['API', () => apiSid]];
for (const [mode, id] of MODES) test(`switching internet sharing leaves a rule alone that the owner switched off (${mode})`, async () => {
  sid = id(); const M = { chain: 'srcnat', action: 'masquerade' };
  cfg()['/ip firewall nat'] = [{ ...M, 'out-interface': 'ether9', _flags: 'X', comment: 'spare' }, { ...M, 'out-interface-list': 'WAN' }, { chain: 'dstnat', action: 'dst-nat', _flags: 'X' }];
  const on = () => cfg()['/ip firewall nat'].map(r => !/X/.test(r._flags || '')), set = (enabled) => ok('/api/masquerade/toggle', { enabled });
  assert.equal((await ok('/api/masquerade')).enabled, true, 'one rule that is on is enough');
  assert.equal((await set(true)).changed, 0); assert.deepEqual(on(), [false, true, false]);
  assert.equal((await set(false)).changed, 1); assert.deepEqual(on(), [false, false, false]); assert.equal((await ok('/api/masquerade')).enabled, false);
  assert.equal((await set(true)).changed, 2); assert.deepEqual(on(), [true, true, false]);
});
for (const [mode, id] of MODES) test(`internet sharing leaves the office VPN alone (${mode})`, async () => {
  sid = id(); const nat = () => cfg()['/ip firewall nat'].filter(r => r.action === 'masquerade' && !/X/.test(r._flags || ''));
  const item = async () => (await ok('/api/health-check')).checks.find(c => c.id === 'vpn-nat');
  assert.equal((await item()).status, 'ok');
  // a hand-made rule without the exception: found, explained, repaired; everything else in it stays
  cfg()['/ip firewall nat'] = [{ chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN', comment: 'mine' }, { chain: 'srcnat', action: 'masquerade', 'out-interface': 'bridge', comment: 'hairpin' }];
  const c = await item(); assert.equal(c.status, 'warn'); assert.match(c.detail, /192\.168\.77\.0\/24/);
  await ok('/api/health-check/fix', { id: 'vpn-nat' }); assert.equal((await item()).status, 'ok');
  assert.deepEqual(cfg()['/ip firewall nat'].map(r => [r.comment, r['ipsec-policy'], r['out-interface-list'] || r['out-interface']]), [['mine', 'out,none', 'WAN'], ['hairpin', undefined, 'bridge']]);
  // rules XploBox adds itself
  cfg()['/ip firewall nat'] = [];
  await ok('/api/internet-lines/assign', { target: { type: 'device', id: 'AA:BB:CC:00:00:01' }, primary: 'ether3', backup: 'ether1' });
  assert.equal(nat().length, 3); assert.ok(nat().every(r => r['ipsec-policy'] === 'out,none'));
  // … and the ones an older XploBox left there
  delete nat()[0]['ipsec-policy']; await ok('/api/internet-lines/assign', { target: { type: 'device', id: 'AA:BB:CC:00:00:01' }, primary: 'ether4' });
  assert.ok(nat().every(r => r['ipsec-policy'] === 'out,none')); await ok('/api/internet-lines/remove-all', {});
  await ok('/api/wan/apply-lb', { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'ether3' }], healthCheck: false });
  assert.equal(nat().length, 2); assert.ok(nat().every(r => r['ipsec-policy'] === 'out,none'));
  assert.ok(cfg()['/ip firewall address-list'].some(e => e.list === 'xplobox-lb-local' && e.address === '192.168.77.0/24'), 'the other office is not spread over the lines');
});

for (const [mode, id] of MODES) test(`a tunnel with a route of its own (${mode})`, async () => {
  sid = id(); delete cfg()['/ip ipsec peer'][0]['local-address'];
  const own = () => cfg()['/ip route'].find(r => /old route A/.test(r.comment || '')), before = structuredClone(own()); delete before._flags;
  const t = (await ok('/api/internet-lines')).tunnels[0]; assert.equal(t.ownRoute, true); assert.equal(t.fixedLine, '');
  const r = await ok('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: 'ether3', backup: 'ether4' });
  assert.match(r.warnings.join(' '), /Your own route to 192\.0\.2\.11 \("old route A"\) is switched off/);
  assert.match(own()._flags, /X/); assert.equal(own().comment, 'old route A (off: XploBox chose the line for 192.0.2.11)');
  await ok('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: 'ether4' }); // a second choice doesn't touch it again
  assert.equal(own().comment, 'old route A (off: XploBox chose the line for 192.0.2.11)');
  await ok('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: null });
  const back = structuredClone(own()); assert.doesNotMatch(back._flags || '', /X/); delete back._flags; assert.deepEqual(back, before);
  // refused half-way: the route is on again
  ssh.failOn.push(/tun:192\.0\.2\.11:2/); const no = await j('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, primary: 'ether3', backup: 'ether4' });
  assert.equal(no.status, 500); assert.equal(own().comment, 'old route A'); assert.doesNotMatch(own()._flags || '', /X/);
});

test('a tunnel that is tied to one line is refused on another, with the way out', async () => {
  const t = (await ok('/api/internet-lines')).tunnels[0]; assert.equal(t.fixedLine, 'ether1'); assert.match(t.note, /only works on ether1/);
  for (const b of [{ primary: 'ether3' }, { primary: 'ether1', backup: 'ether3' }]) { const r = await j('/api/internet-lines/assign', { target: { type: 'tunnel', id: 'ipsec:one' }, ...b }); assert.equal(r.status, 400); assert.match(r.body.error, /Office VPN/); }
  assert.deepEqual(sent(/ (add|set|remove) /), []);
});

test('protection lets the other office through, and whoever works from there keep their login', async () => {
  cfg()['/ip firewall filter'] = [];
  const rules = () => cfg()['/ip firewall filter'].map(r => [r.chain, r.action, r['ipsec-policy'] || r['in-interface-list'] || r['connection-state'] || r.protocol].join(' '));
  await ok('/api/health-check/fix', { id: 'firewall' }); let r = rules();
  for (const p of ['in,ipsec', 'out,ipsec']) assert.ok(r.indexOf(`forward accept ${p}`) >= 0 && r.indexOf(`forward accept ${p}`) < r.indexOf('forward drop WAN'), r.join('\n'));
  assert.ok(!r.includes('input accept in,ipsec'));
  cfg()['/ip ipsec policy'][1]['dst-address'] = '127.0.0.0/8'; // now XploBox itself is in the "other office"
  await ok('/api/health-check/fix', { id: 'firewall' }); r = rules();
  assert.ok(r.indexOf('input accept in,ipsec') >= 0 && r.indexOf('input accept in,ipsec') < r.indexOf('input drop WAN'), r.join('\n'));
});

test('Quick Setup on a line and a port that already have their address', async () => {
  cfg()['/ip address'][0].interface = 'ether5'; cfg()['/interface bridge port'] = cfg()['/interface bridge port'].filter(p => p.interface !== 'ether5');
  const run = ssh.failOn; run.push(/ip address add address=198\.51\.100\.2\/29/); // the router says no to the same address twice
  const input = { wan: { iface: 'ether1', type: 'static', staticAddress: '198.51.100.2/29', staticGateway: '198.51.100.1' }, lan: { ports: ['ether5'], address: '192.168.88.1/24', dhcpStart: '192.168.88.100', dhcpEnd: '192.168.88.200' }, dns: 'google', protect: false };
  const pv = await ok('/api/setup/preview', input), show = pv.steps.flatMap(s => s.cmds.map(c => c.show || c));
  assert.ok(!show.some(c => /ip route add/.test(c)), 'the route to the provider is there already');
  // With the same address on port and bridge, removing one makes a real router lose it completely: it is moved.
  assert.deepEqual(show.filter(c => /ip address/.test(c) && /192\.168\.88\.1/.test(c)), ['/ip address set [find address="192.168.88.1/24" interface="ether5"] interface="bridge" comment="xplobox-setup-lan"'], show.join('\n'));
  assert.ok(!pv.reconnectAt);
  const other = await ok('/api/setup/preview', { ...input, lan: { ...input.lan, address: '192.168.88.2/24' } }), cmds = other.steps.flatMap(s => s.cmds.map(c => c.show || c)).filter(c => /ip address (add|set|remove).*192\.168\.88/.test(c));
  assert.deepEqual(cmds, ['/ip address add address=192.168.88.2/24 interface="bridge" comment="xplobox-setup-lan"', '/ip address remove [find address="192.168.88.1/24" interface="ether5"]'], 'another address of this network: the new one first, then the old one goes');
  const r = await j('/api/setup/apply', input); assert.equal(r.status, 500); // another refusal still stops it
  const again = '/ip address add address=198.51.100.2/29 interface="ether1" comment="xplobox-setup-wan"'; run.length = 0; ssh.answers[again] = 'failure: already have such address\n';
  try { await ok('/api/setup/apply', input); } finally { delete ssh.answers[again]; }
  await new Promise(done => setTimeout(done, 2000)); // the last step runs after the answer
  assert.deepEqual(cfg()['/ip address'].filter(a => a.address === '192.168.88.1/24').map(a => a.interface), ['bridge']);
  assert.ok(cfg()['/ip firewall nat'].some(x => x.comment === 'xplobox-setup' && x['ipsec-policy'] === 'out,none'));
});

test('remote access with one button: the tunnel is made when missing, and every device gets a free address the router does not use', async () => {
  const key = async () => (await ok('/api/vpn/wireguard/generate-keys', {})).publicKey, add = async (name, more) => ok('/api/vpn/peer/add', { name, publicKey: await key(), setupNetwork: true, createInterface: true, ...more });
  cfg()['/interface wireguard'] = []; cfg()['/interface wireguard peers'] = []; cfg()['/ip address'].push({ address: '10.0.0.1/8', interface: 'ether5' }); // 10.x is in use here
  assert.equal((await ok('/api/vpn/peer/next')).address, '172.27.77.2/32');
  assert.equal((await j('/api/vpn/peer/add', { name: 'x', publicKey: await key() })).status, 404, 'Expert mode makes no tunnel by itself');
  const a = await add('Phone'); assert.equal(a.peer.allowedAddress, '172.27.77.2/32'); assert.ok(a.network.every(n => n.ok), JSON.stringify(a.network)); assert.ok(cfg()['/ip address'].some(x => x.interface === 'wireguard1' && x.address === '172.27.77.1/24'));
  assert.equal((await add('Laptop')).peer.allowedAddress, '172.27.77.3/32'); assert.equal(cfg()['/interface wireguard'].length, 1);
  // The tunnel has its own address already: that network is used, without the router's address and without a whole office behind one peer.
  cfg()['/ip address'].find(x => x.interface === 'wireguard1').address = '192.168.77.2/29'; cfg()['/interface wireguard peers'] = [{ interface: 'wireguard1', 'public-key': 'B'.repeat(42) + 'A=', 'allowed-address': '192.168.77.1/32,192.168.77.3/32' }];
  assert.equal((await ok('/api/vpn/peer/next')).address, '192.168.77.4/32');
  for (const n of [4, 5, 6]) cfg()['/interface wireguard peers'].push({ interface: 'wireguard1', 'public-key': String(n).repeat(42) + 'A=', 'allowed-address': `192.168.77.${n}/32` });
  const full = await j('/api/vpn/peer/add', { name: 'y', publicKey: await key() }); assert.equal(full.status, 409); assert.match(full.body.error, /No free address/);
  // A tunnel that leads somewhere else is not for phones: a VPN provider, another office, MikroTik's Back To Home.
  const keep = [cfg()['/interface wireguard'], cfg()['/interface wireguard peers'], cfg()['/ip address']];
  cfg()['/interface wireguard'] = [{ name: 'back-to-home-vpn', 'listen-port': '9999' }, { name: 'wireguard1', 'listen-port': '51820', 'public-key': 'D'.repeat(42) + 'A=' }, { name: 'office', 'listen-port': '51821' }];
  cfg()['/interface wireguard peers'] = [{ interface: 'wireguard1', 'public-key': 'E'.repeat(42) + 'A=', 'endpoint-address': 'vpn.example.com', 'allowed-address': '0.0.0.0/0' }, { interface: 'office', 'public-key': 'F'.repeat(42) + 'A=', 'allowed-address': '192.168.77.0/24' }]; cfg()['/ip address'] = [...keep[2]].filter(x => x.interface !== 'wireguard1');
  const own = await add('Sara'); assert.deepEqual([own.router.interface, own.router.listenPort], ['wireguard2', 51822]); assert.ok(own.network.every(n => n.ok)); assert.equal((await add('Ali')).router.interface, 'wireguard2', 'and the next one uses the same');
  [cfg()['/interface wireguard'], cfg()['/interface wireguard peers'], cfg()['/ip address']] = keep;
  // MikroTik's own name of the router goes before its address, when it is switched on.
  cfg()['/interface wireguard peers'].length = 1; ssh.answers['/ip cloud print'] = '          ddns-enabled: yes\n              dns-name: 0123456789ab.sn.mynetname.net\n                status: updated\n';
  assert.equal((await add('Tablet')).endpointHint.name, '0123456789ab.sn.mynetname.net'); delete ssh.answers['/ip cloud print']; assert.equal((await add('TV')).endpointHint.name, undefined);
});

test('a fixed name for the router: switched on, waited for, and back again with Undo', async () => {
  const show = (on, name) => `          ddns-enabled: ${on}\n${name ? `              dns-name: ${name}\n` : ''}        public-address: 203.0.113.5\n`, set = '/ip cloud set ddns-enabled=yes';
  cfg()['/ip cloud'] = { 'ddns-enabled': 'auto' }; ssh.answers['/ip cloud print'] = show('yes'); ssh.answers[set] = ''; const from = ssh.log.length;
  setTimeout(() => { ssh.answers['/ip cloud print'] = show('yes', '0123456789ab.sn.mynetname.net'); }, 500); // MikroTik needs a moment
  try {
    const r = await (await fetch(`${base}/api/vpn/cloud-name`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': sid, 'x-check': '1' }, body: '{}' })).json(); assert.equal(r.name, '0123456789ab.sn.mynetname.net'); assert.ok(ssh.log.slice(from).includes(set));
    const last = (await ok('/api/undo')).recent[0]; assert.equal(last.label, 'Fixed name of the router switched on'); await ok('/api/undo/last', { id: last.id }); assert.equal(cfg()['/ip cloud']['ddns-enabled'], 'auto'); assert.ok(ssh.log.includes('/ip cloud set ddns-enabled=auto'));
    // The name is only taken when it is one of MikroTik's: the router's answer goes into a config file.
    ssh.answers['/ip cloud print'] = show('no', '0123456789ab.sn.mynetname.net'); assert.equal((await ok('/api/vpn/peer/next')).address.length > 0, true);
    ssh.answers[set] = 'failure: not allowed\n'; const bad = await j('/api/vpn/cloud-name', {}); assert.equal(bad.status, 500); assert.match(bad.body.error, /not allowed/);
  } finally { delete ssh.answers['/ip cloud print']; delete ssh.answers[set]; }
});
