'use strict';
// Safe undo, bedtime, watching the internet lines, data use, new devices, speed test.
const os = require('os'), fs = require('fs'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-feat-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = '60';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { startMockRouter, startMockApi } = require('../mock-router.js');

let I, router, srv, base, sid, hook, got = [], hookDown = false;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; assert.ok(Date.now() < end, `waited for: ${what}`); await sleep(30); } };
const call = async (p, body, { id = sid, undo } = {}) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-session-id': id, ...(undo ? { 'x-safe-undo': '1' } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const login = async (extra = {}) => {
  const go = (b) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra, ...b }) }).then(r => r.json());
  const a = await go(); return a.sessionId || (await go({ acceptFingerprint: a.hostKey.fingerprint })).sessionId;
};
const rows = (m) => router.config[m];
const timer = () => rows('/system scheduler').find(r => r.name === 'xplobox-undo');
const clean = (c) => JSON.stringify(Object.fromEntries(Object.entries(c).filter(([k]) => !/^_|^\/(file|log|ip route|ip firewall connection)$/.test(k)).sort((a, b) => (a[0] < b[0] ? -1 : 1))), (k, v) => (k === '_flags' ? undefined : v));

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  router = await startMockRouter({ port: 0 });
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  hook = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { if (hookDown) { res.statusCode = 500; return res.end(); } got.push(JSON.parse(b).text); res.end('ok'); }); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  sid = await login(); assert.ok(sid);
});
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); router.close(); hook.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

test('safe undo: a small change is taken back by the router itself, or kept', async () => {
  const start = clean(router.config);
  assert.equal((await call('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether3' })).body.undo, undefined, 'only when asked for');
  rows('/ip address').pop();
  let r = await call('/api/ip-addresses/add', { address: '10.50.0.1/24', interface: 'ether3' }, { undo: true });
  assert.equal(r.status, 200); assert.equal(r.body.undo.restarts, false); assert.ok(r.body.undo.secondsLeft > 290);
  assert.ok(timer()); assert.equal(timer().interval, '5m');
  // a second small change joins the first
  r = await call('/api/interfaces/toggle', { name: 'ether3', disable: true }, { undo: true });
  assert.equal(r.status, 200); assert.deepEqual([r.body.undo.label, r.body.undo.name, r.body.undo.more], ['Port switched off', 'ether3', 1]); assert.match(timer().comment, /Address added: 10\.50\.0\.1\/24 \+ Port switched off: ether3/);
  router.fire('xplobox-undo'); // nobody pressed "Keep"
  assert.equal(clean(router.config), start);
  // removing something and undoing it brings it back
  rows('/ip route').push({ 'dst-address': '10.6.0.0/24', gateway: '192.168.88.9', distance: '3', comment: 'to "shop"' });
  const id = router.idOf(rows('/ip route').at(-1));
  assert.equal((await call('/api/routes/remove', { id, destination: '10.6.0.0/24' }, { undo: true })).status, 200);
  assert.ok(!rows('/ip route').some(x => x['dst-address'] === '10.6.0.0/24'));
  r = await call('/api/undo/now', {}); assert.equal(r.status, 200, JSON.stringify(r.body));
  const back = rows('/ip route').find(x => x['dst-address'] === '10.6.0.0/24');
  assert.deepEqual([back.gateway, back.distance, back.comment], ['192.168.88.9', '3', 'to "shop"']); rows('/ip route').pop();
  // keep
  await call('/api/dns/update', { servers: ['9.9.9.9'], allowRemoteRequests: true }, { undo: true });
  assert.equal((await call('/api/undo')).body.pending.label, 'DNS servers changed');
  assert.equal((await call('/api/undo/keep', {})).status, 200); assert.ok(!timer());
  assert.equal((await call('/api/undo')).body.last.result, 'kept');
  assert.equal((await call('/api/undo/keep', {})).status, 409);
});

test('safe undo: a big change goes back with a backup; a refused one leaves nothing behind', async () => {
  const start = clean(router.config);
  let r = await call('/api/guest/apply', { port: 'ether4' }, { undo: true });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.undo.restarts, true);
  assert.ok(rows('/file').some(f => f.name === 'flash/xplobox-undo.backup'));
  assert.notEqual(clean(router.config), start);
  router.fire('xplobox-undo'); await sleep(100); // the router restarts: the connection is made again by itself
  assert.equal(clean(router.config), start);
  // small change waiting, then a big one: the small one did no harm, so it is kept first
  r = await call('/api/ip-addresses/add', { address: '10.51.0.1/24', interface: 'ether3' }, { undo: true }); assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await call('/api/guest/apply', { port: 'ether4' }, { undo: true }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.undo.more, 0);
  router.fire('xplobox-undo'); await sleep(100); await call('/api/undo'); assert.ok(rows('/ip address').some(a => a.address === '10.51.0.1/24'), 'only the big one was taken back'); rows('/ip address').pop();
  // it broke the internet: now the person has to decide
  assert.equal((await call('/api/ip-addresses/add', { address: '10.51.0.1/24', interface: 'ether3' }, { undo: true })).status, 200); router.config._dead = ['1.1.1.1', '8.8.8.8'];
  r = await call('/api/guest/apply', { port: 'ether4' }, { undo: true }); assert.equal(r.status, 409); assert.match(r.body.error, /First keep or undo/); router.config._dead = [];
  assert.equal((await call('/api/undo/now', {})).status, 200);
  // a change that is refused takes its timer with it
  for (const bad of [['/api/ip-addresses/add', { address: 'nonsense', interface: 'ether3' }], ['/api/guest/apply', { port: 'nope' }], ['/api/routes/remove', { id: '*FFFF', destination: '1.1.1.1/32' }]]) {
    r = await call(bad[0], bad[1], { undo: true }); assert.ok(r.status >= 400, bad[0]); assert.ok(!timer(), bad[0]); assert.ok(!rows('/file').some(f => /xplobox-undo/.test(f.name)), bad[0]);
  }
  // no timer, no change
  router.failOn.push(/scheduler add name="xplobox-undo"/);
  r = await call('/api/ip-addresses/add', { address: '10.52.0.1/24', interface: 'ether3' }, { undo: true }); router.failOn.length = 0;
  assert.equal(r.status, 500); assert.match(r.body.error, /Nothing was changed/); assert.ok(!rows('/ip address').some(a => a.address === '10.52.0.1/24'));
  assert.equal(clean(router.config), start);
});

test('safe undo: test mode for everything else, and found again after a new login', async () => {
  assert.equal((await call('/api/undo/start', { minutes: 7 })).status, 400);
  assert.equal((await call('/api/undo/start', { minutes: 10 })).status, 200);
  assert.equal((await call('/api/undo/start', { minutes: 10 })).status, 409);
  assert.equal(timer().interval, '10m');
  router.run('/ip dns static add name="test.lan" address=10.0.0.1');
  const { sessionId } = { sessionId: await login() };
  assert.match((await call('/api/undo', null, { id: sessionId })).body.pending.label, /Everything since/);
  I.endSession(sessionId);
  router.fire('xplobox-undo'); await sleep(50);
  assert.ok(!rows('/ip dns static').some(x => x.name === 'test.lan'));
});

test('bedtime: rules on the router, split at midnight, removed again', async () => {
  const mac = 'AA:BB:CC:00:00:01', start = clean(router.config), mine = () => rows('/ip firewall filter').filter(r => /^xplobox-bed:/.test(r.comment || ''));
  let r = await call('/api/devices/schedule', { mac, from: '21:00', to: '07:00', days: ['sat', 'sun'] }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(mine().map(x => x.time).sort(), ['0s-7h,sun,mon', '21h-23h59m59s,sun,sat']);
  assert.ok(mine().every(x => x['src-mac-address'] === mac && x.action === 'drop' && x.chain === 'forward'));
  assert.ok(rows('/ip firewall filter').findIndex(x => /^xplobox-bed/.test(x.comment)) < rows('/ip firewall filter').findIndex(x => x.action === 'fasttrack-connection'));
  assert.equal(rows('/system scheduler').find(x => x.name === 'xplobox-bed-AABBCC000001')['start-time'], '21:00:05');
  r = await call('/api/devices/schedules'); assert.deepEqual(r.body.schedules.map(x => [x.mac, x.from, x.to, x.days.join()]), [[mac, '21:00', '07:00', 'sun,sat']]); assert.equal(r.body.clock.wrong, false);
  await call('/api/devices/schedule', { mac, from: '13:00', to: '14:30', days: ['mon'] }); assert.deepEqual(mine().map(x => x.time), ['13h-14h30m,mon']);
  await call('/api/devices/schedule', { mac, from: '22:00', to: '00:00', days: ['mon'] }); assert.deepEqual(mine().map(x => x.time), ['22h-23h59m59s,mon']);
  for (const bad of [{ from: '25:00', to: '07:00', days: ['mon'] }, { from: '21:00', to: '21:00', days: ['mon'] }, { from: '21:00', to: '07:00', days: [] }, { from: '21:00', to: '07:00', days: ['x"; /user add'] }]) assert.equal((await call('/api/devices/schedule', { mac, ...bad })).status, 400);
  router.failOn.push(/scheduler add name="xplobox-bed/);
  r = await call('/api/devices/schedule', { mac, from: '21:00', to: '07:00', days: ['mon'] }); router.failOn.length = 0; assert.equal(r.status, 500); assert.equal(mine().length, 0);
  assert.equal((await call('/api/devices/schedule', { mac, remove: true })).status, 200);
  assert.equal(clean(router.config), start);
  router.config._clockOff = -86400e3 * 400; assert.equal((await call('/api/devices/schedules')).body.clock.wrong, true); router.config._clockOff = 0;
});

test('alerts: a line fails and works again, a new device joins, one message each', async () => {
  const cfg = { type: 'webhook', telegram: { token: '', chatId: '' }, webhook: { url: 'https://example.com/hook' }, thresholds: { cpu: 90, memory: 95 }, events: { wanDown: true, newDevice: true, dataLimit: true } };
  assert.equal((await call('/api/notifications/settings', cfg)).status, 200);
  const view = await until('first look', async () => { const v = (await call('/api/monitor')).body; return v.lines && v.lines.length && v; });
  assert.equal(view.name, 'MikroTik'); assert.ok(view.lines.find(l => l.name === 'ether1').ok);
  assert.deepEqual(view.events, [], 'devices that were already there are not new');
  router.config._dead = ['1.1.1.1', '8.8.8.8', '9.9.9.9', '100.64.10.1'];
  const down = await until('line down', async () => (await call('/api/monitor')).body.events.find(e => e.tone === 'bad')); assert.match(down.text, /Internet line .* stopped working/);
  router.config._dead = [];
  await until('line up', async () => (await call('/api/monitor')).body.events.find(e => /works again after/.test(e.text)));
  rows('/ip dhcp-server lease').push({ _flags: 'D', address: '192.168.88.99', 'mac-address': 'DE:AD:BE:EF:00:01', 'host-name': 'Unknown-Phone', server: 'defconf', status: 'bound', 'active-address': '192.168.88.99', 'active-mac-address': 'DE:AD:BE:EF:00:01' });
  const joined = await until('new device', async () => (await call('/api/monitor')).body.events.find(e => e.kind === 'newDevice')); assert.match(joined.text, /Unknown-Phone \(192\.168\.88\.99, DE:AD:BE:EF:00:01\)/);
  await sleep(250);
  assert.equal((await call('/api/monitor')).body.events.length, 3, 'nothing is told twice');
  const q = (await call('/api/monitor/quality?hours=24')).body; assert.ok(q.lines.ether1[0].checks > 3); assert.ok(q.lines.ether1[0].good < q.lines.ether1[0].checks); assert.equal(q.lines.ether1[0].avg, 11);
});

test('data use: counted per device, limit pauses the device until it is lifted', async () => {
  const c = rows('/ip firewall connection'), keep = c.splice(0), mac = 'AA:BB:CC:00:00:01';
  const conn = { protocol: 'tcp', 'src-address': '192.168.88.20:5000', 'dst-address': '142.250.1.1:443', 'reply-src-address': '142.250.1.1:443', 'orig-bytes': '1000', 'repl-bytes': '5000' };
  c.push(conn, { protocol: 'tcp', 'src-address': '192.168.88.20:5001', 'dst-address': '192.168.88.21:445', 'reply-src-address': '192.168.88.21:445', 'orig-bytes': '1', 'repl-bytes': '1' },
    { protocol: 'tcp', 'src-address': '198.51.100.7:9000', 'dst-address': '100.64.10.23:8080', 'reply-src-address': '192.168.88.21:80', 'orig-bytes': '10', 'repl-bytes': '10' });
  assert.equal((await call('/api/monitor/settings', { usage: true })).status, 200);
  await sleep(300); conn['orig-bytes'] = '3000'; conn['repl-bytes'] = '1005000'; c[1]['orig-bytes'] = '999999'; c[2]['orig-bytes'] = '510'; c[2]['repl-bytes'] = '7010';
  const u = await until('counted', async () => { const x = (await call('/api/usage')).body; return x.devices.length > 1 && x; });
  const one = u.devices.find(d => d.mac === mac), two = u.devices.find(d => d.mac !== mac);
  assert.deepEqual([one.up, one.down], [2000, 1000000]); assert.deepEqual([two.up, two.down], [7000, 500], 'a port forward counts for the device inside'); assert.equal(u.down, 1000500);
  assert.equal((await call(`/api/usage?period=${u.today}`)).body.down, 1000500); assert.equal((await call('/api/usage?period=x')).status, 400);
  // A second day used to break the page: these records have no prototype, so comparing them as text throws.
  const w = [...I.monitor.watchers.values()].find(x => I.monitor.data(x).days[u.today]), d = I.monitor.data(w);
  d.days['2020-01-01'] = Object.assign(Object.create(null), { [mac]: [1, 2] });
  const twoDays = await call('/api/usage'); assert.equal(twoDays.status, 200); assert.deepEqual(twoDays.body.days[0], { day: '2020-01-01', up: 1, down: 2 }); delete d.days['2020-01-01'];
  assert.equal((await call('/api/usage/limit', { mac, gb: 0.1, action: 'pause' })).status, 200);
  router.failOn.push(/firewall filter add .*xplobox-limit-/); // a login that may only read
  conn['repl-bytes'] = String(200 * 1024 ** 2);
  const paused = () => rows('/ip firewall filter').filter(r => r.comment === `xplobox-limit-${mac}`);
  await until('the problem is shown', async () => /could not be switched/.test((await call('/api/monitor')).body.problem)); await sleep(400);
  assert.ok(!(await call('/api/monitor')).body.events.some(e => /cannot reach the router/.test(e.text)), 'a refused pause is not a lost router'); router.failOn.length = 0;
  await until('paused', async () => paused().length === 2);
  await until('told', async () => (await call('/api/monitor')).body.events.find(e => e.kind === 'dataLimit' && /used its 0\.1 GB/.test(e.text)));
  assert.equal((await call('/api/dhcp-clients')).body.find(d => d.mac === mac).limited, true);
  assert.equal((await call('/api/devices/pause', { mac, ip: '192.168.88.20', paused: false })).status, 200); await sleep(300);
  assert.equal(paused().length, 0, '"Resume" wins for the rest of the month');
  await call('/api/usage/limit', { mac, gb: 0.1, action: 'pause' }); await until('paused again', async () => paused().length === 2);
  assert.equal((await call('/api/usage/limit', { mac, remove: true })).status, 200); assert.equal(paused().length, 0);
  for (const bad of [{ mac: 'x', gb: 1, action: 'pause' }, { mac, gb: 0, action: 'pause' }, { mac, gb: 1, action: 'delete' }]) assert.equal((await call('/api/usage/limit', bad)).status, 400);
  await call('/api/monitor/settings', { usage: false }); c.splice(0, c.length, ...keep);
  const file = fs.readdirSync(path.join(process.env.XPLOBOX_DATA_DIR, 'routers'))[0];
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(process.env.XPLOBOX_DATA_DIR, 'routers', file)).mode & 0o777, 0o600);
  assert.ok(!/"test"|password/.test(fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'routers', file), 'utf8')));
});

test('speed test: one line, tidied up afterwards even when it fails', async () => {
  const start = clean(router.config), routes = rows('/ip route').length;
  let r = await call('/api/monitor/speed-test', { line: 'ether1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.mbps > 0);
  assert.ok(router.log.some(c => /route add dst-address=93\.184\.216\.34\/32 gateway=100\.64\.10\.1/.test(c)));
  router.config._fetchFails = true; r = await call('/api/monitor/speed-test', { line: 'ether1' }); delete router.config._fetchFails; assert.equal(r.status, 500); assert.match(r.body.error, /test download failed/);
  router.config._fetchReset = 1; assert.equal((await call('/api/monitor/speed-test', { line: 'ether1' })).status, 200, 'the test server hung up once');
  Object.assign(router.config, { _fetchError: 'failure: SSL: internal error (6)\n', _fetchReset: 1 }); assert.equal((await call('/api/monitor/speed-test', { line: 'ether1' })).status, 200, 'the secure connection broke once');
  router.config._fetchReset = 2; assert.equal((await call('/api/monitor/speed-test', { line: 'ether1' })).status, 500, 'twice is a real problem'); delete router.config._fetchError; delete router.config._fetchReset;
  assert.equal((await call('/api/monitor/speed-test', { line: 'bridge' })).status, 400);
  assert.equal(clean(router.config), start); assert.equal(rows('/ip route').length, routes);
  assert.equal((await call('/api/monitor/quality')).body.speeds.length, 3);
});

test('a login that ends at once leaves no watcher; a refused login is not repeated', async () => {
  const from = router.log.length; for (let i = 0; i < 4; i++) I.endSession(await login());
  await sleep(300); assert.equal((await call('/api/monitor')).status, 200); assert.ok(router.log.length > from);
  const a = await login(); await until('attached', async () => (await call('/api/monitor', null, { id: a })).status === 200);
  I.endSession(sid); I.connections.get(a).config.password = 'changed'; await I.connections.get(a).close();
  await until('told', async () => { const f = fs.readdirSync(path.join(process.env.XPLOBOX_DATA_DIR, 'routers')).filter(x => /json$/.test(x)).map(x => fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'routers', x), 'utf8')).join(''); return /no longer accepts this login/.test(f); });
  I.endSession(a); sid = await login(); await until('attached', async () => (await call('/api/monitor')).status === 200);
});

test('keep watching: a login of its own after logging out, only when asked, gone when switched off', async () => {
  const I2 = I; // the watcher is reached through a second login
  const a = await login(); await until('attached', async () => (await call('/api/monitor', null, { id: a })).status === 200);
  assert.equal((await call('/api/monitor/settings', { keepWatching: true }, { id: a })).status, 200);
  for (const id of [...I2.sessions.keys()]) I2.endSession(id);
  const from = router.log.length; await until('still asking the router', async () => router.log.slice(from).some(c => /ping address/.test(c)));
  sid = await login(); const v = await until('back', async () => { const x = await call('/api/monitor'); return x.status === 200 && x.body; });
  assert.equal(require('../../server-enhanced.js').neededBy(), 'watching'); // closing the window must not end XploBox now
  assert.equal(v.settings.keepWatching, true); assert.equal(v.settings.keepUser, 'admin');
  assert.equal((await call('/api/monitor/settings', { keepWatching: false })).status, 200); assert.equal(require('../../server-enhanced.js').neededBy(), '');
  I2.endSession(sid); await sleep(200); const quiet = router.log.length; await sleep(400); assert.equal(router.log.length, quiet, 'silent after the last logout');
  sid = await login();
});

test('several routers: each login stands alone, with one small summary', async () => {
  const api = await startMockApi({ router }), other = await login({ connectionType: 'api', apiPort: api.port });
  const [a, b] = await Promise.all([call('/api/summary'), call('/api/summary', null, { id: other })]);
  assert.equal(a.body.model, 'RB5009UG+S+'); assert.equal(b.body.version, a.body.version); assert.ok(a.body.lines.some(l => l.isDefault && l.up)); assert.equal(a.body.devices, b.body.devices);
  I.endSession(other); assert.equal((await call('/api/summary')).status, 200); assert.equal((await call('/api/summary', null, { id: other })).status, 401); api.close();
});

test('Quick Setup works on a blank router: no bridge, no lists, no addresses', async () => {
  const blank = await startMockRouter({ port: 0 }), c = blank.config;
  for (const m of ['/interface bridge', '/interface bridge port', '/interface list', '/interface list member', '/ip address', '/ip dhcp-server', '/ip dhcp-server network', '/ip dhcp-client', '/ip pool', '/ip route', '/ip firewall filter', '/ip firewall nat']) c[m] = [];
  c['/interface'] = c['/interface'].filter(i => i.type !== 'bridge');
  const id = await login({ port: blank.port });
  try {
    const r = await call('/api/setup/apply', { wan: { iface: 'ether1', type: 'dhcp' }, lan: { ports: ['ether2', 'ether3'], address: '192.168.88.1/24', dhcpStart: '192.168.88.10', dhcpEnd: '192.168.88.200' }, dns: 'google', protect: true }, { id });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 500)); assert.deepEqual(r.body.steps.filter(s => !s.ok), []);
    assert.deepEqual(c['/interface list member'].map(m => [m.list, m.interface]).sort(), [['LAN', 'bridge'], ['WAN', 'ether1']]);
  } finally { I.endSession(id); blank.close(); }
});

test('bedtime set during its own hours ends open connections; a forgotten undo backup is removed', async () => {
  const other = await startMockRouter({ port: 0 }), c = other.config, mac = 'AA:BB:CC:00:00:01';
  c['/file'].push({ name: 'xplobox-undo.backup', type: 'backup', size: '1' }, { name: 'mine.backup', type: 'backup', size: '1' });
  const id = await login({ port: other.port });
  try {
    c['/ip firewall connection'].push({ protocol: 'tcp', 'src-address': '192.168.88.20:5000', 'dst-address': '142.250.1.1:443' });
    if (!c['/ip arp'].some(a => a['mac-address'] === mac)) c['/ip arp'].push({ address: '192.168.88.20', 'mac-address': mac, interface: 'bridge' });
    assert.equal((await call('/api/devices/schedule', { mac, from: '00:00', to: '23:59', days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] }, { id })).status, 200);
    assert.ok(!c['/ip firewall connection'].some(x => /^192\.168\.88\.20:/.test(x['src-address'])));
    assert.equal((await call('/api/undo', null, { id })).body.pending, null);
    assert.deepEqual(c['/file'].map(f => f.name).filter(n => /\.backup$/.test(n)), ['mine.backup']);
  } finally { I.endSession(id); other.close(); }
});

for (const type of ['ssh', 'api']) test(`a broken connection is noticed and made again (${type})`, async () => {
  const api = type === 'api' ? await startMockApi({ router }) : null;
  const id = await login(api ? { connectionType: 'api', apiPort: api.port } : {}), conn = I.connections.get(id);
  const link = () => conn.conn || conn.client, cut = () => (conn.conn ? conn.conn._sock : conn.client.socket).destroy();
  const names = async () => { const t = Date.now(), r = await call('/api/interfaces', null, { id }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.length > 5); assert.ok(Date.now() - t < 5000, 'no long wait'); };
  try {
    await names();
    cut(); await sleep(50); await names(); // the router restarted
    cut(); assert.match(await conn.execute('/ip address print'), /192\.168\.88\.1/, 'broken a moment ago, not reported yet');
    const reading = names(); setImmediate(cut); await reading; // it broke while reading: asked again
    let old = link(); conn.localAddress = '10.255.255.1'; await names(); assert.notEqual(link(), old, 'this computer has another address now');
    // A change that was cut off is reported, and never sent twice.
    const seen = router.log.length; const change = call('/api/ip-addresses/add', { address: '10.77.0.1/24', interface: 'ether3' }, { id });
    for (let i = 0; i < 200 && !router.log.slice(seen).some(x => /10\.77\.0\.1/.test(x)); i++) await new Promise(r => setImmediate(r)); cut(); await change;
    assert.ok(router.log.slice(seen).filter(x => /address add .*10\.77\.0\.1/.test(x)).length <= 1); await names();
    I.endSession(id); await assert.rejects(conn.execute('/ip address print'), /ended/);
    old = link(); assert.ok(!old);
  } finally { I.endSession(id); if (api) api.close(); const l = rows('/ip address'), i = l.findIndex(a => a.address === '10.77.0.1/24'); if (i >= 0) l.splice(i, 1); }
});

test('the output of a script belongs to the login that started it', async () => {
  router.config['/system script'] = [{ name: 'mine', source: ':put 1' }];
  const run = (await call('/api/scripts/execute', { scriptName: 'mine' })).body.executionId, other = await login();
  assert.equal((await call(`/api/scripts/${run}/output`)).status, 200);
  assert.equal((await call(`/api/scripts/${run}/output`, null, { id: other })).status, 404);
  assert.equal((await call(`/api/scripts/${run}/output`, null, { id: 'x' })).status, 401); I.endSession(other); delete router.config['/system script'];
});

test('a menu this router does not have is asked for once, not every few seconds', async () => {
  router.config._answers = { '/interface wireless print terse': 'bad command name wireless (line 1 column 12)\r\n', '/interface wifi print terse': 'bad command name wifi (line 1 column 12)\r\n' };
  const id = await login(), from = router.log.length;
  try {
    for (let i = 0; i < 3; i++) assert.deepEqual((await call('/api/wireless', null, { id })).body, []);
    assert.equal(router.log.slice(from).filter(x => /interface (wireless|wifi) print/.test(x)).length, 2);
  } finally { delete router.config._answers; I.endSession(id); }
});

test('what changed: the commands behind a button, without secrets', async () => {
  const top = async (n = 0) => (await call('/api/changes')).body.entries[n], file = path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log');
  let r = await fetch(`${base}/api/internet-lines/set`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': sid, 'x-screen': 'Lines' }, body: '{}' });
  assert.ok(r.status >= 400); assert.equal(r.headers.get('x-commands'), null, 'nothing was sent to the router');
  r = await fetch(`${base}/api/devices/pause`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': sid, 'x-screen': 'Clients' }, body: JSON.stringify({ mac: 'AA:BB:CC:00:00:77', paused: true }) });
  assert.equal(r.status, 200); assert.ok(Number(r.headers.get('x-commands')) > 0);
  let e = await top(); assert.deepEqual([e.path, e.screen, e.result, e.user], ['/api/devices/pause', 'Clients', 'done', 'admin']);
  assert.ok(e.commands.some(c => /^\/ip firewall filter add .*AA:BB:CC:00:00:77/i.test(c.cmd)), JSON.stringify(e.commands)); assert.ok(!e.commands.some(c => / print/.test(c.cmd)));
  await call('/api/devices/pause', { mac: 'AA:BB:CC:00:00:77', paused: false }); e = await top(); assert.ok(e.commands.some(c => /remove/.test(c.cmd)));
  // questions and previews leave nothing; the timer of safe undo is there
  const id = e.id; await call('/api/network/ping', { host: '1.1.1.1', count: 1 }); assert.equal((await top()).id, id);
  await call('/api/ip-addresses/add', { address: '10.52.0.1/24', interface: 'ether3' }, { undo: true }); e = await top();
  assert.ok(e.commands.some(c => /xplobox-undo/.test(c.cmd)) && e.commands.some(c => /ip address add/.test(c.cmd)), JSON.stringify(e.commands)); await call('/api/undo/now', {});
  // secrets, also with characters that are escaped on the way
  const secret = 'S3cret "x" $y-9'; await call('/api/users/add', { name: 'eve', group: 'read', password: secret }); e = await top();
  assert.ok(e.commands.some(c => /user add .*password=\*\*\*/.test(c.cmd)), JSON.stringify(e.commands)); await call('/api/vpn/l2tp/toggle', { enabled: true, ipsecSecret: 'Shared-key-77' });
  // the router says no
  router.failOn.push(/^\/ip dns set/);
  try { assert.ok((await call('/api/dns/update', { servers: ['8.8.4.4'], allowRemoteRequests: true })).status >= 400); } finally { router.failOn.pop(); }
  e = await top(); assert.equal(e.result, 'failed'); assert.match(e.commands.find(c => /^\/ip dns set/.test(c.cmd)).error, /injected/);
  // two at the same moment are not mixed up, and a login does not collect what the monitor does
  await Promise.all([call('/api/dns/static/add', { name: 'a.lan', address: '192.168.88.5' }), call('/api/ip-addresses/add', { address: '10.51.0.1/24', interface: 'ether3' })]);
  const two = (await call('/api/changes?limit=2')).body.entries; for (const x of two) assert.equal(x.commands.length, 1, JSON.stringify(x.commands)); assert.notEqual(two[0].path, two[1].path);
  assert.ok(!(await call('/api/changes?limit=500')).body.entries.some(x => /login|logout/.test(x.path)));
  const text = fs.readFileSync(file, 'utf8'); for (const s of ['S3cret', 'Shared-key-77', 'y-9', sid]) assert.ok(!text.includes(s), s);
  assert.equal((await call('/api/changes', null, { id: 'nobody' })).status, 401);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o77, 0);
});

test('exported settings have no passwords on RouterOS 6 either', async () => {
  router.config._version = '6.49.18';
  try {
    const { config } = (await call('/api/config/export')).body; assert.match(config, /l2tp-server/); assert.ok(!config.includes('Vpn-Key-6'), config);
    const { id } = (await call('/api/config/snapshot', {})).body; assert.ok(!JSON.stringify((await call(`/api/config/snapshot/${id}`)).body).includes('Vpn-Key-6'));
  } finally { delete router.config._version; }
});
