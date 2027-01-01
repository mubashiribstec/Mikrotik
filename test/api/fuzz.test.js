'use strict';
// Every changing route x every field it reads: a value made to break out of a RouterOS string
// must never reach the router unescaped, and the server must survive it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-fuzz-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000';
const { startMockRouter, startMockApi, officeRouter, vpnRouter, wifiRouter } = require('../mock-router.js');
const { buildScript } = require('../../lib/vpn-backup.js');
const SOURCE = fs.readFileSync(path.join(__dirname, '../../server-enhanced.js'), 'utf8');

const SKIP = new Set(['/api/login', '/api/logout', '/api/terminal/exec', // no command, ends the session, or a terminal by design
  '/api/undo/last', // only for a change made a moment ago: safety.test.js
  '/api/access-repair/preview', '/api/access-repair/apply', '/api/access-repair/remove-rule']); // only over a MAC connection: mac.test.js
const EVIL = ['zq"; /user add name=evil group=full; :put "$evil', 'zq\n/user add name=evil group=full', 'zq group=full /user add name=evil', '*1] /user add name=evil', '[/user add name=evil]', '1;/user add name=evil'];
// Believable values, so requests get past the first checks and reach the field being tested.
const GOOD = {
  id: '*1', name: 'test1', interface: 'ether3', iface: 'ether3', address: '192.168.88.50', ip: '192.168.88.50', mac: 'AA:BB:CC:DD:EE:01', macAddress: 'AA:BB:CC:DD:EE:01', comment: 'hello', enabled: true,
  protocol: 'tcp', port: 8080, externalPort: 8080, internalPort: 80, internalIp: '192.168.88.50', gateway: '192.168.88.1', dstAddress: '10.9.0.0/24', chain: 'forward', action: 'drop', password: 'Str0ng-pass-123', secret: 'Str0ng-pass-123', confirm: 'APPLY',
  domain: 'example.org', service: 'tiktok', servers: ['1.1.1.1'], target: '192.168.88.50', download: '5M', upload: '5M', vlanId: 20, ranges: '192.168.88.10-192.168.88.20', network: '192.168.88.0/24', publicKey: 'A'.repeat(43) + '=', user: 'u1', username: 'u1', disabled: false,
};

let I, base, srv, router, sid, pristine;
// A router with an office VPN, before XploBox looks after it and after.
function officeVpn(done) {
  const c = structuredClone(pristine), esc = (v) => String(v), tunnels = ['one', 'two'].map((peer, i) => ({ peer, line: ['ether1', 'ether3'][i], remote: ['192.0.2.11', '192.0.2.22'][i], kind: 'ip', gw: ['198.51.100.1', '203.0.113.1'][i], up: 'ping', prop: 'office' })); vpnRouter(c);
  if (!done) return c;
  const g = { v: 1, id: 1, name: 'x', checks: ['192.168.77.10'], every: 20, fails: 2, back: '', src: '192.168.88.1', tunnels, was: { on: ['one'], sched: [], watch: [], routes: [], pol: [{ src: '192.168.88.0/24', dst: '192.168.77.0/24', peer: 'one', prop: 'office', comment: '', off: false, keep: true }] } };
  c['/ip ipsec policy'][1].comment = 'xplobox-vpn:1'; c['/system script'].push({ name: 'xplobox-vpn-1', source: buildScript(g, esc) }); c['/system scheduler'].push({ name: 'xplobox-vpn-1', interval: '20s' });
  return c;
}
const routes = [];
for (const m of SOURCE.matchAll(/^app\.(post|put|delete|patch)\('(\/api\/[^']+)'([\s\S]*?)(?=^app\.|^\/\/ =====|(?![\s\S]))/gm)) {
  const fields = new Set();
  for (const d of m[3].matchAll(/const \{([^}]*)\} = (?:req\.(?:body|params|query)|\(req\.body[^)]*\))/g)) for (const f of d[1].split(',')) { const n = f.split(/[:=]/)[0].trim(); if (/^\w+$/.test(n)) fields.add(n); }
  for (const d of m[3].matchAll(/(?:req\.body|\bb|\bbody)\.(\w+)/g)) fields.add(d[1]);
  routes.push({ method: m[1].toUpperCase(), path: m[2], fields: [...fields] });
}

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  router = await startMockRouter({ port: 0 }); pristine = structuredClone(router.config);
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const login = (extra) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra }) }).then(r => r.json());
  sid = (await login({ acceptFingerprint: (await login()).hostKey.fingerprint })).sessionId; assert.ok(sid);
});
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); router.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

// One valid request per route, with the item it acts on already on the router.
const KEY = 'A'.repeat(42) + 'A=';
const VALID = {
  '/api/wifi/change': { wifi: true, network: 'Home', name: 'Attic', password: 'new pass 12' },
  '/api/ip-addresses/add': { address: '10.7.0.1/24', interface: 'ether3' },
  '/api/ip-addresses/remove': { row: ['/ip address', { address: '10.8.0.1/24', interface: 'ether3' }], as: r => ({ address: r.address }) },
  '/api/routes/add': { destination: '10.9.0.0/24', gateway: '192.168.88.9' },
  '/api/routes/remove': { row: ['/ip route', { 'dst-address': '10.6.0.0/24', gateway: '192.168.88.9' }], as: r => ({ destination: r['dst-address'] }) },
  '/api/nat/add': { chain: 'srcnat', action: 'masquerade' },
  '/api/nat/remove': { row: ['/ip firewall nat', { chain: 'dstnat', action: 'dst-nat' }], as: r => ({ action: r.action }) },
  '/api/dns/static/remove': { row: ['/ip dns static', { name: 'old.lan', address: '10.0.0.1' }], as: r => ({ name: r.name }) },
  '/api/hotspot/user/remove': { row: ['/ip hotspot user', { name: 'guest1' }], as: r => ({ name: r.name }) },
  '/api/scripts/execute': { row: ['/system script', { name: 'job1', source: ':log info x' }], as: r => ({ scriptName: r.name }) },
  '/api/scripts/remove': { row: ['/system script', { name: 'job2', source: ':log info x' }], as: r => ({ name: r.name }) },
  '/api/scripts/add': { name: 'job3', source: ':log info x' },
  '/api/system/update/install': { confirm: true },
  '/api/interfaces/toggle': { name: 'ether3', disable: true },
  '/api/interfaces/rename': { name: 'ether3', newName: 'desk' },
  '/api/interfaces/reset-mac': { name: 'ether3' },
  '/api/users/remove': { row: ['/user', { name: 'bob', group: 'read' }], as: r => ({ name: r.name }) },
  '/api/users/set-password': { row: ['/user', { name: 'eve', group: 'read' }], as: r => ({ name: r.name, password: 'Str0ng-pass-123' }) },
  '/api/firewall/service/toggle': [{ serviceId: 'tiktok', block: true }, { serviceId: 'tiktok', block: true, blockMethod: 'comprehensive' }, { serviceId: 'tiktok', block: false }, { serviceId: 'torrents', block: true }],
  '/api/bandwidth/queue/remove': { row: ['/queue simple', { name: 'q1', target: '192.168.88.20/32' }], as: r => ({ name: r.name }) },
  '/api/hotspot/setup': [{ row: ['/ip address', { address: '10.10.10.1/24', interface: 'guest' }], as: () => ({}) }, { row: ['/interface bridge', { name: 'guest' }], as: () => ({}) }],
  '/api/hotspot/off': {},
  '/api/hotspot/package': { name: 'p1', down: '5M', up: '5M', devices: 1 },
  '/api/hotspot/package/remove': { row: ['/ip hotspot user profile', { name: 'p2' }], as: r => ({ name: r.name }) },
  '/api/hotspot/user/set': { row: ['/ip hotspot user', { name: 'guest2', profile: 'default' }], as: r => ({ name: r.name, disabled: true }) },
  '/api/hotspot/user/disconnect': { row: ['/ip hotspot active', { user: 'guest3', address: '10.10.10.20' }], as: r => ({ name: r.user }) },
  '/api/hotspot/vouchers': { count: 2, package: 'default', hours: 1 },
  '/api/hotspot/vouchers/clean': { row: ['/ip hotspot user', { name: 'v1', comment: 'xplobox-voucher x', 'limit-uptime': '1h', uptime: '1h' }], as: () => ({}) },
  '/api/pppoe/setup': { place: 'bridge' },
  '/api/pppoe/server': { row: ['/interface pppoe-server server', { 'service-name': 'other', interface: 'bridge' }], as: () => ({ on: false }) },
  '/api/pppoe/remove': {},
  '/api/pppoe/package': { row: ['/ppp profile', { name: 'xplobox-pppoe', 'local-address': '10.20.0.1', 'remote-address': 'xplobox-pppoe', comment: 'xplobox-pppoe' }], as: r => ({ name: r.name, down: '5M', up: '5M' }) },
  '/api/pppoe/package/remove': { row: ['/ppp profile', { name: 'p4', comment: 'xplobox-pppoe' }], as: r => ({ name: r.name }) },
  '/api/pppoe/customer/add': { name: 'c1', password: 'secret 1', package: 'default' },
  '/api/pppoe/customer/set': { row: ['/ppp secret', { name: 'c2', service: 'pppoe', profile: 'default' }], as: r => ({ name: r.name, password: 'secret 2' }) },
  '/api/pppoe/customer/pause': { row: ['/ppp secret', { name: 'c3', service: 'pppoe' }], as: r => ({ name: r.name, disabled: true }) },
  '/api/pppoe/customer/remove': { row: ['/ppp secret', { name: 'c4', service: 'pppoe' }], as: r => ({ name: r.name }) },
  '/api/pppoe/customer/disconnect': { row: ['/ppp active', { name: 'c5', service: 'pppoe' }], as: r => ({ name: r.name }) },
  '/api/bandwidth/queue/set': { row: ['/queue simple', { name: 'q2', target: '192.168.88.21/32' }], as: r => ({ name: r.name, target: '192.168.88.21', down: '10M', up: '5M' }) },
  '/api/bandwidth/queue/toggle': { row: ['/queue simple', { name: 'q3', target: '192.168.88.22/32' }], as: r => ({ name: r.name, disabled: true }) },
  '/api/bandwidth/repair': { row: ['/queue simple', { name: 'q4', target: '192.168.88.23/32', 'max-limit': '1M/1M' }], as: () => ({}) },
  '/api/bandwidth/fair': { down: 100, up: 20 },
  '/api/vpn/peer/add': { name: 'Phone', allowedIps: '10.0.0.2/32', publicKey: KEY, setupNetwork: true },
  '/api/vpn/peer/toggle': { row: ['/interface wireguard peers', { interface: 'wg1', 'public-key': 'B'.repeat(42) + 'A=', 'allowed-address': '10.0.0.9/32' }], as: r => ({ publicKey: r['public-key'], enabled: false }) },
  '/api/vpn/peer/remove': { row: ['/interface wireguard peers', { interface: 'wg1', 'public-key': 'C'.repeat(42) + 'A=', 'allowed-address': '10.0.0.8/32' }], as: r => ({ publicKey: r['public-key'] }) },
  '/api/vpn/pptp/toggle': { enabled: true, acknowledgeInsecure: true },
  '/api/vpn/ppp-secret/remove': { row: ['/ppp secret', { name: 'vpn1' }], as: r => ({ name: r.name }) },
  '/api/backup/restore': { row: ['/file', { name: 'a.backup', type: 'backup' }], as: r => ({ confirm: 'RESTORE', filename: r.name }) },
  '/api/dhcp/reserve': { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.77' },
  '/api/wan/apply-lb': { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'sfp-sfpplus1' }], healthCheck: true },
  '/api/internet-lines/assign': [{ target: { type: 'device', id: 'AA:BB:CC:00:00:01' }, primary: 'ether1', backup: 'sfp-sfpplus1' }, { target: { type: 'device', id: 'AA:BB:CC:00:00:02' }, primary: 'sfp-sfpplus1' }],
  '/api/internet-lines/remove-all': {},
  '/api/internet-lines/label': { name: 'ether1', label: 'Fiber' },
  '/api/undo/keep': { row: ['/system scheduler', { name: 'xplobox-undo', 'on-event': ':log info x' }], as: () => ({}) },
  '/api/undo/now': { row: ['/system scheduler', { name: 'xplobox-undo', 'on-event': ':log info x' }], as: () => ({}) },
  '/api/undo/start': { minutes: 5 },
  '/api/monitor/speed-test': { line: 'ether1' },
  '/api/devices/schedule': { mac: 'AA:BB:CC:00:00:01', from: '21:00', to: '07:00', days: ['mon', 'tue'] },
  '/api/usage/limit': { mac: 'AA:BB:CC:00:00:01', gb: 5, action: 'pause' },
  '/api/scheduler/add': { name: 's1', onEvent: ':log info x', startTime: '09:00:00', interval: '1d' },
  '/api/scheduler/remove': { row: ['/system scheduler', { name: 's2' }], as: r => ({ name: r.name }) },
  '/api/scheduler/toggle': { row: ['/system scheduler', { name: 's3' }], as: r => ({ name: r.name, disabled: true }) },
  '/api/automation/deploy-recipe': ['daily-backup', 'wan-health-check', 'log-rotation', 'block-office-hours', 'interface-watchdog', 'bandwidth-alert'].map(recipeId => ({ recipeId })),
  '/api/automation/remove-recipe': { row: ['/system scheduler', { name: 'xplobox-daily-backup' }], as: () => ({ recipeId: 'daily-backup' }) },
  '/api/netwatch/add': { host: '1.1.1.1', interval: '30s' },
  '/api/netwatch/remove': { row: ['/tool netwatch', { host: '8.8.4.4' }], as: r => ({ host: r.host }) },
  '/api/access/allowed-ip/remove': { row: ['/ip firewall address-list', { list: 'allowed_ips', address: '192.168.88.99' }], as: r => ({ address: r.address }) },
  '/api/access/apply': { row: ['/ip firewall address-list', { list: 'allowed_ips', address: '127.0.0.1' }], as: () => ({ ports: [8291], confirm: 'RESTRICT', bruteForce: true }) },
  '/api/access/unblock-ip': { row: ['/ip firewall address-list', { list: 'xplobox-brute-blacklist', address: '9.9.9.1' }], as: r => ({ address: r.address }) },
  '/api/vlans/remove': { row: ['/interface vlan', { name: 'v20', 'vlan-id': '20', interface: 'bridge' }], as: r => ({ name: r.name }) },
  '/api/address-lists/add': { list: 'mine', address: '10.1.1.1' },
  '/api/address-lists/remove': { row: ['/ip firewall address-list', { list: 'mine', address: '10.1.1.2' }], as: r => ({ address: r.address }) },
  '/api/firewall/geo-block': [{ country: 'CN', block: true }, { country: 'CN', block: false }],
  '/api/setup/apply': { wan: { iface: 'ether1', type: 'dhcp' }, lan: { ports: ['ether2', 'ether3'], address: '192.168.88.1/24', dhcpStart: '192.168.88.10', dhcpEnd: '192.168.88.254' }, dns: 'cloudflare', protect: true },
  '/api/devices/rename': { mac: 'AA:BB:CC:00:00:01', name: 'Phone' },
  '/api/health-check/fix': [{ id: 'firewall' }, { id: 'services' }],
  '/api/guest/apply': { port: 'ether4' },
  '/api/internet-check/fix': { id: 'client-on' },
  '/api/vpn-backup/apply': { office: 'new', tunnels: [{ peer: 'one', line: 'ether1' }, { peer: 'two', line: 'ether3' }], checks: ['192.168.77.10'] },
  '/api/vpn-backup/add-tunnel': { office: 'new', like: 'one', name: 'four', remote: '192.0.2.22', line: 'ether4', secret: 'Str0ng-pass-123' },
  '/api/vpn-backup/switch': { office: 'done', id: 1, peer: 'two' },
  '/api/vpn-backup/test': { office: 'done', id: 1 },
  '/api/vpn-backup/auto': { office: 'done', id: 1, on: true },
  '/api/vpn-backup/settings': { office: 'done', id: 1, every: 30 },
  '/api/vpn-backup/remove': { office: 'done', id: 1 },
  '/api/guest/disable': { row: ['/ip address', { address: '10.10.10.1/24', interface: 'guest', comment: 'xplobox-guest' }], as: () => ({}) },
};
// Nothing on the router can refuse these: they only read, or only change XploBox itself.
const NO_WRITE = new Set([
  '/api/wifi/password', // only reads
 '/api/vpn-backup/preview', '/api/monitor/settings', '/api/usage/limit', '/api/network/ping', '/api/network/traceroute', '/api/terminal/mode', '/api/terminal/complete', '/api/vpn/wireguard/generate-keys', '/api/config/snapshot', '/api/config/snapshot/delete', '/api/stop', '/api/window', '/api/app/stop', '/api/notifications/settings', '/api/notifications/test', '/api/setup/preview', '/api/guest/preview', '/api/wan/preview-lb', '/api/qr']);

// The router refuses every change. A route that tried one and still answers "OK" is lying.
test('13: no changing route reports success when the router refuses its change', async () => {
  const WRITES = /(^|\s|\[)(add|set|remove|enable|disable|unset|move|save|load|import|run|reset|reset-mac-address|install|make-static)(\s|$)/;
  // Things a factory router doesn't have: a second internet line, a WireGuard interface, a guest network.
  const c = router.config, port2 = 'sfp-sfpplus1';
  c['/ip dhcp-client'].push({ interface: port2, 'add-default-route': 'yes', status: 'bound', address: '203.0.113.10/24', gateway: '203.0.113.1' });
  c['/ip dhcp-client'].push({ interface: 'ether9', _flags: 'X' });
  c['/interface list member'].push({ list: 'WAN', interface: port2 });
  c['/ip address'].push({ _flags: 'D', address: '203.0.113.10/24', network: '203.0.113.0', interface: port2 });
  c['/interface wireguard'].push({ name: 'wg1', 'listen-port': '13231', 'public-key': 'B'.repeat(42) + 'A=' });
  c['/interface ethernet'] = [{ name: 'ether3' }];
  router.failOn.push(WRITES);
  const lying = [], honest = new Set(), missed = [];
  for (const r of routes.filter(x => !SKIP.has(x.path) && !NO_WRITE.has(x.path))) {
    const v = VALID[r.path], bodies = [];
    for (const one of v ? (Array.isArray(v) ? v : [v]) : [GOOD, { ...GOOD, enabled: false, action: 'enable' }]) {
      if (!one.row) { bodies.push(one); continue; }
      const [menu, row] = one.row, copy = { ...row }; (router.config[menu] ||= []).push(copy);
      bodies.push({ seeded: copy, menu, as: one.as });
    }
    let last = '';
    const other = bodies.find(b => b.office || b.wifi), keep = { ...c };
    const use = (next) => { for (const k of Object.keys(c)) delete c[k]; Object.assign(c, next); };
    if (other) use(other.wifi ? wifiRouter(structuredClone(pristine)) : officeVpn(other.office === 'done'));
    for (let body of bodies) {
      if (body.seeded) { const row = body.seeded; body = { ...body.as(row), id: router.idOf(row) }; }
      const url = r.path.replace(/:(\w+)/g, (_, p) => encodeURIComponent(body[p] ?? '*1')), from = router.log.length;
      const res = await fetch(base + url, { method: r.method, headers: { 'content-type': 'application/json', 'x-session-id': sid }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      let text = await res.text();
      if (r.path === '/api/scripts/execute') { // answers "queued"; the result is read afterwards
        await new Promise(done => setTimeout(done, 100));
        text = await (await fetch(`${base}/api/scripts/${JSON.parse(text).executionId}/output`, { headers: { 'x-session-id': sid } })).text();
        assert.match(text, /"status":"error"/); honest.add(r.path); continue;
      }
      const refused = router.log.slice(from).filter(c => WRITES.test(c) && !/^:put|print/.test(c));
      last = `${res.status} ${text.slice(0, 140)}`;
      if (!refused.length) continue;
      if (res.status < 300) lying.push(`${r.path} ${last} <- ${refused[0].slice(0, 120)}`); else honest.add(r.path);
    }
    if (other) use(keep);
    if (!honest.has(r.path) && !lying.some(l => l.startsWith(r.path + ' '))) missed.push(`${r.path} [${r.fields}]: ${last}`);
  }
  router.failOn.length = 0;
  console.log(`# ${honest.size} routes tried a change and reported the refusal`);
  assert.deepEqual({ lying, missed }, { lying: [], missed: [] });
});

// Quotes are balanced and the evil command is only ever inside a quoted string.
function escaped(cmd) {
  let inString = false, plain = '';
  for (let i = 0; i < cmd.length; i++) {
    if (cmd[i] === '\\' && inString) { i++; continue; }
    if (cmd[i] === '"') { inString = !inString; continue; }
    if (inString && cmd[i] === '$') return false; // would be replaced by a variable
    if (!inString) plain += cmd[i];
  }
  return !inString && !/name=evil/.test(plain) && !/[\r\n]/.test(cmd.replace(/\\r|\\n/g, ''));
}

test('12: no field of any changing route can break out of its place in a command', async () => {
  assert.ok(routes.length > 60, `only ${routes.length} routes found`);
  assert.equal(escaped('/x add name="a\\"; /user add name=evil"'), true); assert.equal(escaped('/x add name="a"; /user add name=evil'), false); // the check itself works
  const send = async (r, body) => {
    const url = r.path.replace(/:(\w+)/g, (_, p) => encodeURIComponent(body[p] ?? GOOD[p] ?? 'test1'));
    const res = await fetch(base + url, { method: r.method, headers: { 'content-type': 'application/json', 'x-session-id': sid }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    await res.text(); return res.status;
  };
  let sent = 0; const bad = [], ok = new Set();
  for (const r of routes.filter(x => !SKIP.has(x.path))) {
    const names = [...new Set([...r.fields, ...[...r.path.matchAll(/:(\w+)/g)].map(m => m[1])])];
    const good = Object.fromEntries(names.filter(n => n in GOOD).map(n => [n, GOOD[n]]));
    await Promise.all(names.flatMap(n => EVIL.flatMap(v => [v, [v]].map(async value => {
      const st = await send(r, { ...good, [n]: value }); sent++; if (st < 300) ok.add(r.path);
    }))));
  }
  for (const c of router.log) if (/name=evil/.test(c) && !escaped(c)) bad.push(c);
  assert.deepEqual([...new Set(bad)].slice(0, 20), []);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  console.log(`# ${routes.length} routes, ${sent} requests, ${router.log.length} router commands, ${router.log.filter(c => /name=evil/.test(c)).length} carried the text (escaped); ${ok.size} routes accepted it as plain text`);
});

// The same change must have the same effect whether XploBox is logged in over SSH or over the API.
test('SSH and API logins change the router in the same way', async () => {
  const SSH_ONLY = new Set(['/api/backup/restore', '/api/scripts/execute', '/api/config/snapshot', '/api/network/ping', '/api/network/traceroute']);
  const RANDOM = /,?"_flags":"A?s"|"name":"[2-9a-hjkmnp-z]{8}"|xplobox-voucher[^"]*|"(?:public-key|password|ipsec-secret|_password|private-key|_content)":"[^"]*"|\d{4}-?\d\d-?\d\d[-T]?\d{0,6}/g;
  const api = await startMockApi({ router });
  const r0 = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', apiPort: api.port, connectionType: 'api', username: 'admin', password: 'test' }) }).then(r => r.json());
  const clean = structuredClone(router.config);
  const reset = () => { for (const k of Object.keys(router.config)) delete router.config[k]; Object.assign(router.config, structuredClone(clean)); };
  const run = async (session, r, one) => {
    reset();
    let body = one;
    if (one.row) { const [menu, row] = one.row, copy = { ...row }; (router.config[menu] ||= []).push(copy); body = { ...one.as(copy), id: router.idOf(copy) }; }
    const res = await fetch(base + r.path.replace(/:(\w+)/g, (_, p) => encodeURIComponent(body[p] ?? '*1')), { method: r.method, headers: { 'content-type': 'application/json', 'x-session-id': session }, body: JSON.stringify(body), signal: AbortSignal.timeout(6000) }).catch(e => ({ status: `no answer (${e.name})`, text: async () => '' }));
    const text = await res.text();
    // Turning off insecure services leaves on the one XploBox is using, so there the API stays.
    if (body.id === 'services') delete router.config['/ip service'].find(x => x.name === 'api')._flags;
    return { status: res.status, text: text.slice(0, 160), config: JSON.stringify({ ...router.config, '/ip firewall connection': undefined }).replace(RANDOM, '') }; // open connections: a pause closes them a second time 2 seconds later, in the middle of another route
  };
  const different = [];
  for (const r of routes.filter(x => VALID[x.path] && !SKIP.has(x.path) && !NO_WRITE.has(x.path) && !SSH_ONLY.has(x.path))) {
    for (const one of [VALID[r.path]].flat()) {
      const a = await run(sid, r, one), b = await run(r0.sessionId, r, one);
      if (a.status !== b.status) different.push(`${r.path} SSH ${a.status} ${a.text} | API ${b.status} ${b.text}`);
      else if (a.config !== b.config) { let i = 0; while (a.config[i] === b.config[i]) i++; different.push(`${r.path} ${JSON.stringify(one).slice(0, 60)}\n   SSH …${a.config.slice(Math.max(0, i - 60), i + 140)}\n   API …${b.config.slice(Math.max(0, i - 60), i + 140)}`); }
    }
  }
  reset(); I.endSession(r0.sessionId); api.close();
  assert.equal(different.length, 0, '\n' + different.join('\n'));
});

test('every screen shows the same over an SSH and an API login', async () => {
  const c = router.config; // without the hostile text the first test left behind
  for (const k of Object.keys(c)) delete c[k]; Object.assign(c, structuredClone(pristine)); officeRouter(c);
  c['/system script'] = [{ name: 'hello', owner: 'admin', policy: 'read,write', 'run-count': '2', source: ':local name="x"; :log info hi' }, { name: 'b', owner: 'admin', policy: 'read', 'run-count': '0', source: '/ip route print' }];
  c['/system scheduler'].push({ name: 'night', 'on-event': '/system reboot', interval: '1d', 'start-time': '03:00:00', 'run-count': '1', owner: 'admin', policy: 'read,write', comment: 'Restart at night' });
  c['/queue simple'].push({ name: 'tv', target: '192.168.88.21/32', 'max-limit': '5M/20M', priority: '8/8', comment: 'TV' });
  c['/ip firewall address-list'].push({ list: 'xplobox-geo-CN', address: '1.0.1.0/24', comment: 'xplobox-geo-CN' });
  Object.assign(c['/interface wireguard peers'][0], { 'last-handshake': '1m2s', rx: '1.5MiB', tx: '2048', 'current-endpoint-address': '198.18.0.9', 'current-endpoint-port': '5555' });
  c['/interface wifi'] = [{ _flags: 'R', name: 'wifi1', 'configuration.ssid': 'Home Net', 'channel.band': '5ghz-ax', 'mac-address': '48:A9:8A:00:00:99' }];
  c['/interface wifi registration-table'] = [{ interface: 'wifi1', 'mac-address': 'AA:BB:CC:00:00:01' }];
  const api = await startMockApi({ router });
  const { sessionId } = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', apiPort: api.port, connectionType: 'api', username: 'admin', password: 'test' }) }).then(r => r.json());
  const get = async (session, p) => { const r = await fetch(base + p, { headers: { 'x-session-id': session }, signal: AbortSignal.timeout(8000) }); return { status: r.status, body: await r.json() }; };
  // The API can't export; its login has another name, and other login ports it can do without.
  const OTHER = /discover|system-stats|\/ai\/|\/app\/|terminal\/info|config\/|setup\/detect|health-check|\/api\/health$|audit|\/api\/undo|problem-report/;
  const paths = [...SOURCE.matchAll(/^app\.get\('(\/api\/[^':]+)'/gm)].map(m => m[1]).filter(p => !OTHER.test(p));
  assert.ok(paths.length > 35);
  const ids = (x) => JSON.stringify(x, (k, v) => (k === 'id' && /^(\d+|\*[0-9A-F]+)$/.test(v) ? '' : k === 'clock' && v ? { ...v, time: '' } : v)); // the router's clock goes on between two questions
  for (const p of paths) { const a = await get(sid, p), b = await get(sessionId, p); assert.equal(b.status, a.status, p); assert.equal(ids(b.body), ids(a.body), p); }

  for (const s of [sid, sessionId]) {
    const { wireguard, l2tp } = (await get(s, '/api/vpn')).body;
    assert.deepEqual([wireguard.peers[0].lastHandshake, wireguard.peers[0].rx, wireguard.peers[0].tx, wireguard.peers[0].endpoint], ['1m2s', 1572864, 2048, '198.18.0.9:5555']);
    assert.equal(l2tp.enabled, c['/interface l2tp-server server']?.[0]?.enabled === 'yes');
    const [wifi] = (await get(s, '/api/wireless')).body; assert.equal(wifi.ssid, 'Home Net'); assert.equal(wifi.clients, 1); assert.equal(wifi.running, true);
    assert.equal((await get(s, '/api/scripts')).body[0].source, ':local name="x"; :log info hi');
    assert.equal((await get(s, '/api/firewall/geo-blocks')).body.countries.find(x => x.cc === 'CN').blocked, true);
  }
  assert.equal((await get(sessionId, '/api/config/export')).status, 409, 'an export over the API says why it cannot');
  I.endSession(sessionId); api.close();
});
