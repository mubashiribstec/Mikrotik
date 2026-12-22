'use strict';
// Internet line per PC and per VPN (lib/internet-lines.js), over SSH and over the RouterOS API.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-lines-'));
process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const { startMockRouter, startMockApi } = require('../mock-router.js');
const { connectionRegex } = require('../../lib/internet-lines.js');

let I, srv, base, ssh, api, sshSid, apiSid, sid, pristine;
const j = async (p, body) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(sid ? { 'x-session-id': sid } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const PC = (n) => ({ type: 'device', id: `AA:BB:CC:00:00:0${n}` });
const assign = (target, primary, backup = null) => j('/api/internet-lines/assign', { target, primary, backup });
const ok = async (...a) => { const r = await assign(...a); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const cfg = () => ssh.config;
const ours = () => Object.entries(cfg()).flatMap(([menu, rows]) => Array.isArray(rows) ? rows.filter(r => /^xplobox-(line|via|grp|in)/.test(r.comment || r.name || '') || /xplobox-line:/.test(r.script || '')).map(r => `${menu} ${r.comment || r.name}`) : []);

// What the router would do with a packet: follow mangle in order, then the routing table.
function lineFor(src, { dst = '142.250.1.1', inIface = 'bridge', connMark = 'no-mark', chain = 'prerouting' } = {}) {
  const c = cfg(); ssh.run('/ip route print terse');
  const inNet = (ip, net) => { const [a, b] = net.split('-'); const num = (x) => x.split('.').reduce((t, o) => t * 256 + Number(o), 0); if (b) return num(ip) >= num(a) && num(ip) <= num(b); const [n, p = 32] = a.split('/'); return Math.floor(num(ip) / 2 ** (32 - p)) === Math.floor(num(n) / 2 ** (32 - p)); };
  const inList = (ip, spec) => { const not = spec[0] === '!'; const hit = c['/ip firewall address-list'].some(e => e.list === spec.replace('!', '') && inNet(ip, e.address)); return not ? !hit : hit; };
  let table = 'main';
  for (const r of c['/ip firewall mangle'].filter(x => !/D/.test(x._flags || '') && x.chain === chain)) {
    if (r['src-address-list'] && !inList(src, r['src-address-list'])) continue;
    if (r['dst-address-list'] && !inList(dst, r['dst-address-list'])) continue;
    if (r['in-interface'] && (r['in-interface'][0] === '!' ? r['in-interface'].slice(1) === inIface : r['in-interface'] !== inIface)) continue;
    if (r['connection-mark'] && r['connection-mark'] !== connMark) continue;
    if (r.action === 'mark-connection') connMark = r['new-connection-mark'];
    if (r.action === 'mark-routing') table = r['new-routing-mark'];
    if (r.passthrough === 'no') break;
  }
  const route = c['/ip route'].find(r => /A/.test(r._flags || '') && r['dst-address'] === '0.0.0.0/0' && (r['routing-table'] || r['routing-mark'] || 'main') === table);
  if (!route || (route._bare || []).includes('blackhole') || route.type === 'blackhole') return { table, line: table === 'main' ? 'automatic' : 'none', connMark };
  const probe = c['/ip route'].find(r => r['dst-address'] === `${route.gateway}/32`);
  const gw = (probe || route).gateway;
  return { table, connMark, line: { '100.64.10.1': 'ether1', '203.0.113.1': 'sfp-sfpplus1', 'pppoe-out1': 'pppoe-out1', '198.51.100.1': 'ether8' }[gw] };
}

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  ssh = await startMockRouter({ port: 0 });
  api = await startMockApi({ router: ssh });
  // Four internet lines: two DHCP, one PPPoE, one static.
  const c = cfg();
  c['/interface bridge port'] = c['/interface bridge port'].filter(p => !['sfp-sfpplus1', 'ether8', 'ether7'].includes(p.interface));
  for (const i of c['/interface']) if (['sfp-sfpplus1', 'ether8', 'ether7'].includes(i.name)) i._flags = 'R';
  c['/interface'].push({ _flags: 'R', name: 'pppoe-out1', type: 'pppoe-out', comment: 'Fiber' });
  c['/interface pppoe-client'].push({ _flags: 'R', name: 'pppoe-out1', interface: 'ether7', user: 'x' });
  c['/ip dhcp-client'].push({ interface: 'sfp-sfpplus1', 'add-default-route': 'yes', status: 'bound', address: '203.0.113.10/24', gateway: '203.0.113.1' });
  c['/ip address'].push({ _flags: 'D', address: '203.0.113.10/24', network: '203.0.113.0', interface: 'sfp-sfpplus1' }, { address: '198.51.100.2/24', network: '198.51.100.0', interface: 'ether8' }, { _flags: 'D', address: '81.2.3.4/32', network: '81.2.3.1', interface: 'pppoe-out1' });
  c['/ip route'].push({ 'dst-address': '0.0.0.0/0', gateway: '198.51.100.1', 'immediate-gw': '198.51.100.1%ether8', distance: '5' });
  for (const i of ['sfp-sfpplus1', 'ether8']) c['/interface list member'].push({ list: 'WAN', interface: i });
  c['/ip dhcp-server lease'].push({ _flags: 'D', address: '192.168.88.23', 'mac-address': 'AA:BB:CC:00:00:04', 'host-name': 'pc4', server: 'defconf', status: 'bound' });
  // VPN server and tunnels
  c['/ip pool'].push({ name: 'l2tp-pool', ranges: '10.1.0.10-10.1.0.20' });
  c['/ppp profile'].push({ name: 'l2tp-profile', 'local-address': '10.1.0.1', 'remote-address': 'l2tp-pool' });
  c['/ppp secret'].push({ name: 'boss home', service: 'l2tp', profile: 'l2tp-profile', password: 'x' }, { name: 'plain', service: 'l2tp', profile: 'default', password: 'x' });
  c['/ppp active'] = [];
  c['/interface wireguard'].push({ name: 'wg1' });
  c['/interface wireguard peers'].push({ interface: 'wg1', 'public-key': 'P'.repeat(42) + 'A=', 'allowed-address': '10.0.0.2/32', comment: 'Phone' });
  c['/ip ipsec peer'] = [{ name: 'branch', address: '192.0.2.50/32' }, { name: 'anyone', address: '0.0.0.0/0', passive: 'yes' }];
  c['/ip ipsec mode-config'] = [];
  c['/interface l2tp-client'] = [{ name: 'l2tp-hq', 'connect-to': 'vpn.example.com' }];
  pristine = structuredClone(c);

  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const login = (b) => j('/api/login', { host: '127.0.0.1', username: 'admin', password: 'test', ...b });
  const first = await login({ port: ssh.port });
  sshSid = (await login({ port: ssh.port, acceptFingerprint: first.body.hostKey.fingerprint })).body.sessionId;
  const a = await login({ apiPort: api.port, connectionType: 'api' });
  apiSid = a.body.sessionId; assert.ok(sshSid && apiSid, JSON.stringify(a.body));
});
beforeEach(() => { for (const k of Object.keys(cfg())) delete cfg()[k]; Object.assign(cfg(), structuredClone(pristine)); ssh.failOn.length = 0; ssh.log.length = 0; sid = sshSid; });
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); ssh.close(); api.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

const W1 = 'ether1', W2 = 'sfp-sfpplus1', W3 = 'pppoe-out1', W4 = 'ether8';
for (const [mode, version] of [['SSH', '7.16.1'], ['SSH', '6.49.10'], ['API', '7.16.1'], ['API', '6.49.10']]) {
  test(`four PCs, four lines, own backup each (${mode}, RouterOS ${version})`, async () => {
    sid = mode === 'API' ? apiSid : sshSid;
    if (version[0] === '6') cfg()._version = version;
    await ok(PC(1), W1, W2);
    await ok(PC(2), W2, W1);
    await ok(PC(3), W4, W2);
    await ok(PC(4), W4, W3);
    const ips = { 1: '192.168.88.20', 2: '192.168.88.21', 3: '192.168.88.5', 4: '192.168.88.23' };
    const now = () => Object.values(ips).map(ip => lineFor(ip).line);
    assert.deepEqual(now(), [W1, W2, W4, W4]);
    const probe = (l) => cfg()['/ip route'].find(r => r.comment === `xplobox-line:probe:${l}`)['dst-address'].replace('/32', '');
    // line 4 loses its internet: PC 3 → line 2, PC 4 → line 3, the others don't notice
    cfg()._dead = [probe(W4)];
    assert.deepEqual(now(), [W1, W2, W2, W3]);
    let o = (await j('/api/internet-lines')).body;
    assert.equal(o.devices.find(d => d.id === PC(3).id).using, W2);
    assert.equal(o.lines.find(l => l.name === W4).answers, false);
    // lines 3 and 4 are down: PC 4 gets nothing rather than a line that was not chosen
    cfg()._dead = [probe(W4), probe(W3)];
    assert.deepEqual(now(), [W1, W2, W2, 'none']);
    cfg()._dead = [];
    assert.deepEqual(now(), [W1, W2, W4, W4]);
    // other devices, and local traffic of these PCs, are left alone
    assert.equal(lineFor('192.168.88.99').table, 'main');
    assert.equal(lineFor(ips[1], { dst: '192.168.88.1' }).table, 'main');
    // the choice is read back from the router
    o = (await j('/api/internet-lines')).body;
    assert.deepEqual([1, 2, 3, 4].map(n => o.devices.find(d => d.id === PC(n).id).choice), [{ primary: W1, backup: W2 }, { primary: W2, backup: W1 }, { primary: W4, backup: W2 }, { primary: W4, backup: W3 }]);
    // FastTrack would skip all of this: every mark is accepted before it
    const filter = cfg()['/ip firewall filter'], ft = filter.findIndex(f => f.action === 'fasttrack-connection');
    for (const m of ['xplobox-line', `xplobox-in-${W1}`, `xplobox-in-${W4}`]) { const at = filter.findIndex(f => f['connection-mark'] === m); assert.ok(at >= 0 && at < ft, m); }
    // dynamic addresses were made permanent
    assert.ok(cfg()['/ip dhcp-server lease'].every(l => !/D/.test(l._flags || '')));
    // back to automatic, one by one: nothing is left behind
    for (const n of [1, 2, 3, 4]) await ok(PC(n), null);
    assert.deepEqual(ours(), []);
  });
}

test('one click moves a PC: only its own entry changes, and its connections restart', async () => {
  await ok(PC(1), W1, W2);
  await ok(PC(2), W2, W1);
  ssh.log.length = 0;
  await ok(PC(1), W2, W1);
  const writes = ssh.log.filter(x => / (add|set|remove) /.test(x) && !/^\/ip firewall connection/.test(x) && !x.includes('netforge'));
  assert.equal(writes.filter(x => / add /.test(x)).length, 1, writes.join('\n'));
  assert.ok(ssh.log.some(x => x.includes('/ip firewall connection remove [find src-address~"^192\\\\.168\\\\.88\\\\.20:"]')), 'open connections are dropped');
  assert.equal(lineFor('192.168.88.20').line, W2);
  assert.equal(lineFor('192.168.88.21').line, W2);
  // the pair nobody uses any more was tidied up
  assert.ok(!cfg()['/routing table'].some(t => t.name === `xplobox-via-${W1}_to_${W2}`));
  // without a backup
  await ok(PC(1), W1);
  assert.equal(lineFor('192.168.88.20').line, W1);
  // choosing the same thing again changes nothing
  ssh.log.length = 0;
  await ok(PC(1), W1);
  assert.deepEqual(ssh.log.filter(x => / (add|remove|set) /.test(x)), []);
});

test('answers to connections from the internet leave through the line they came in on', async () => {
  await ok(PC(1), W1, W2);
  // someone on the internet opens a forwarded port on line 4 → PC 1, whose own line is 1
  const mark = lineFor('5.6.7.8', { dst: '192.168.88.20', inIface: W4 }).connMark;
  assert.equal(mark, `xplobox-in-${W4}`);
  assert.equal(lineFor('192.168.88.20', { dst: '5.6.7.8', connMark: mark }).line, W4);
  // a VPN client connecting to the router itself on line 2
  const m2 = lineFor('5.6.7.8', { dst: '203.0.113.10', inIface: W2 }).connMark;
  assert.equal(lineFor('203.0.113.10', { dst: '5.6.7.8', connMark: m2, chain: 'output' }).line, W2);
});

test('VPN users, a whole VPN, a WireGuard phone and an IPsec tunnel get their own line', async () => {
  let o = (await j('/api/internet-lines')).body;
  assert.deepEqual(o.vpn.map(v => [v.type, v.name]), [['vpn-user', 'boss home'], ['vpn-user', 'plain'], ['wg-peer', 'Phone'], ['vpn-pool', 'Everyone on l2tp-profile']]);
  assert.deepEqual(o.tunnels.map(t => [t.id, !!t.problem]), [['ipsec:branch', false], ['l2tp:l2tp-hq', true]]);
  await ok({ type: 'vpn-pool', id: 'ppp/l2tp-profile' }, W3, W1);
  assert.equal(lineFor('10.1.0.15', { inIface: '<l2tp-x>' }).line, W3);
  const r = await ok({ type: 'vpn-user', id: 'boss home' }, W4, W2);
  const ip = cfg()['/ppp secret'].find(s => s.name === 'boss home')['remote-address'];
  assert.match(ip, /^10\.1\.0\.254$/); assert.match(r.warnings.join(' '), /always gets the address 10\.1\.0\.254/);
  assert.equal(lineFor(ip, { inIface: '<l2tp-boss>' }).line, W4);
  await ok({ type: 'wg-peer', id: 'P'.repeat(42) + 'A=' }, W2);
  assert.equal(lineFor('10.0.0.2', { inIface: 'wg1' }).line, W2);
  // a user whose address is inside the pool keeps their own choice, whichever was made first
  cfg()['/ppp secret'].push({ name: 'inside', service: 'l2tp', profile: 'l2tp-profile', 'remote-address': '10.1.0.12' });
  await ok({ type: 'vpn-user', id: 'inside' }, W1);
  assert.equal(lineFor('10.1.0.12', { inIface: '<l2tp-in>' }).line, W1);
  assert.equal(lineFor('10.1.0.13', { inIface: '<l2tp-in>' }).line, W3);
  // the tunnel: a route to the other end over the chosen line, with backup
  await ok({ type: 'tunnel', id: 'ipsec:branch' }, W2, W4);
  const tun = () => cfg()['/ip route'].filter(x => x['dst-address'] === '192.0.2.50/32');
  assert.deepEqual(tun().map(t => t.distance), ['1', '2']);
  await ok({ type: 'tunnel', id: 'ipsec:branch' }, W4);
  assert.equal(tun().length, 1);
  o = (await j('/api/internet-lines')).body;
  assert.deepEqual(o.tunnels[0].choice, { primary: W4, backup: null });
  assert.equal(o.tunnels[0].using, W4);
  await ok({ type: 'tunnel', id: 'ipsec:branch' }, null);
  assert.equal(tun().length, 0);
  // honest refusals
  assert.match((await assign({ type: 'tunnel', id: 'l2tp:l2tp-hq' }, W1)).body.error, /name instead of an IP/);
  const plain = await assign({ type: 'vpn-user', id: 'plain' }, W1);
  assert.equal(plain.status, 400); assert.match(plain.body.error, /no local address/);
  assert.equal((await j('/api/internet-lines/remove-all', {})).status, 200);
  assert.deepEqual(ours(), []);
});

test('bad input changes nothing', async () => {
  for (const [t, p, b, status] of [
    [PC(1), 'nope', null, 400], [PC(1), W1, W1, 400], [PC(1), null, W1, 400], [PC(1), W1, 'ether1" ;/system reboot', 400],
    [{ type: 'device', id: 'AA:BB:CC:99:99:99' }, W1, null, 404], [{ type: 'device', id: '"]; /system reboot' }, W1, null, 404], [{ type: 'user', id: 'x' }, W1, null, 400], [undefined, W1, null, 400], [{ type: 'vpn-user', id: 'nobody' }, W1, null, 404],
  ]) {
    const r = await assign(t, p, b); assert.equal(r.status, status, JSON.stringify([t, p, b, r.body])); assert.ok(r.body.error);
  }
  assert.deepEqual(ssh.log.filter(x => / (add|set|remove) /.test(x)), []);
});

test('when any command fails, the new parts are undone and the old choice still works', async () => {
  const steps = [/address-list add list=xplobox-via/, /mangle add .*xplobox-line:route:/, /route add .*(blackhole)/, /routing table add/, /filter add/, /dhcp-client set/];
  for (const re of steps) {
    ssh.failOn.push(re);
    const r = await assign(PC(1), W1, W2);
    ssh.failOn.length = 0;
    assert.equal(r.status, 500, String(re)); assert.match(r.body.error, /Nothing was changed/);
    assert.deepEqual(ours(), [], `after ${re}`);
  }
  await ok(PC(1), W1, W2);
  ssh.failOn.push(/address-list add list=xplobox-via/);
  assert.equal((await assign(PC(1), W4, W3)).status, 500);
  ssh.failOn.length = 0;
  assert.equal(lineFor('192.168.88.20').line, W1);
  assert.ok(!ours().some(x => x.includes(`via-${W4}`)), 'no half-made choice');
});

test('a provider that drops pings: another test address is used, and silence is reported', async () => {
  cfg()._dead = ['1.1.1.2'];
  await ok(PC(1), W1, W2);
  assert.notEqual(cfg()['/ip route'].find(r => r.comment === `xplobox-line:probe:${W1}`)['dst-address'], '1.1.1.2/32');
  const probe = cfg()['/ip route'].find(r => r.comment === `xplobox-line:probe:${W3}`)['dst-address'].replace('/32', '');
  cfg()._dead = [probe];
  assert.match((await ok(PC(2), W3, W2)).warnings.join(' '), /does not answer right now, so LivingRoom-TV uses sfp-sfpplus1/);
  assert.match((await ok(PC(2), W3)).warnings.join(' '), /has no internet until it works again/);
});

test('a new gateway from the provider is followed; the owner\'s own DHCP script is kept', async () => {
  cfg()['/ip dhcp-client'][1].script = ':log info mine';
  const r = await ok(PC(1), W1, W2);
  assert.match(r.warnings.join(' '), /already has its own DHCP script/);
  assert.equal(cfg()['/ip dhcp-client'][1].script, ':log info mine');
  assert.match(cfg()['/ip dhcp-client'][0].script, /^:if \(\$bound=1\) do=\{\/ip route set \[find comment="xplobox-line:probe:ether1"\] gateway=\$"gateway-address"; /);
  cfg()['/ip dhcp-client'][1].gateway = '203.0.113.99';
  assert.deepEqual((await j('/api/internet-lines')).body.outdated, [W2]);
  await ok(PC(1), W1, W2);
  assert.equal(cfg()['/ip route'].find(x => x.comment === `xplobox-line:probe:${W2}`).gateway, '203.0.113.99');
  await j('/api/internet-lines/remove-all', {});
  assert.equal(cfg()['/ip dhcp-client'][1].script, ':log info mine');
});

test('works next to load balancing, and a reserved address takes the choice with it', async () => {
  assert.equal((await j('/api/wan/apply-lb', { method: 'pcc', wans: [{ name: W1 }, { name: W2 }] })).status, 200);
  await ok(PC(1), W4, W3);
  const m = cfg()['/ip firewall mangle'].map(r => r.comment);
  assert.ok(m.indexOf(`xplobox-line:route:xplobox-via-${W4}_to_${W3}`) < m.indexOf('xplobox-lb'), 'a chosen line comes before balancing');
  assert.equal((await j('/api/internet-lines')).body.loadBalancing, true);
  assert.equal((await j('/api/dhcp/reserve', { mac: PC(1).id, ip: '192.168.88.77' })).status, 200);
  assert.equal(lineFor('192.168.88.77').line, W4);
  await j('/api/wan/remove-lb', {});
  assert.equal(lineFor('192.168.88.77').line, W4, 'removing load balancing leaves the choices alone');
});

test('two quick clicks end with the last choice, once', async () => {
  await Promise.all([assign(PC(1), W1, W2), assign(PC(1), W4, W2)]);
  assert.equal(cfg()['/ip firewall address-list'].filter(e => e.comment === `xplobox-line:dev:${PC(1).id}`).length, 1);
  assert.equal(lineFor('192.168.88.20').line, W4);
});

test('naming a line', async () => {
  assert.equal((await j('/api/internet-lines/label', { name: W1, label: 'Office "4G" $x' })).status, 200);
  assert.equal((await j('/api/internet-lines')).body.lines.find(l => l.name === W1).label, 'Office "4G" $x');
  assert.equal((await j('/api/internet-lines/label', { name: 'nope', label: 'x' })).status, 400);
});

test('connection patterns', () => {
  assert.equal(connectionRegex('192.168.88.2'), '^192\\.168\\.88\\.2:');
  const re = new RegExp(connectionRegex('10.1.0.9-10.1.0.11'));
  assert.deepEqual(['10.1.0.9:1', '10.1.0.11:1', '10.1.0.1:1', '10.1.0.110:1'].map(x => re.test(x)), [true, true, false, false]);
  assert.equal(connectionRegex('10.1.0.9-10.1.1.11'), null);
});
