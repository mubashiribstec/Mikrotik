'use strict';
// PPPoE customers and the login page for visitors.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-customers-')); process.env.XPLOBOX_API_RATE_LIMIT = '100000'; process.env.XPLOBOX_UNDO_TEST_S = '0.4';
const { startMockRouter } = require('../mock-router.js');
const { seconds, newCode } = require('../../lib/hotspot.js');
const app = require('../../server-enhanced.js');
let srv, base; const routers = [];
async function open() {
  const router = await startMockRouter({ port: 0, anyUser: true }); routers.push(router);
  const go = async (method, url, body, headers = {}) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(go.id ? { 'x-session-id': go.id } : {}), ...headers }, body: body && JSON.stringify(body) }); return { status: r.status, headers: r.headers, body: await r.json() }; };
  const who = { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test' }; let r = await go('POST', '/api/login', who);
  if (r.status === 409) r = await go('POST', '/api/login', { ...who, acceptFingerprint: r.body.hostKey.fingerprint }); assert.equal(r.status, 200, JSON.stringify(r.body)); go.id = r.body.sessionId;
  const menu = (m) => router.config[m] || [], post = (url, body, accept) => go('POST', url, body || {}, { 'x-check': '1', ...(accept ? { 'x-accept-risk': accept } : {}) });
  const ok = async (url, body, accept) => { const x = await post(url, body, accept); assert.equal(x.status, 200, `${url} ${JSON.stringify(x.body)}`); return x; };
  const undo = async (x) => { const u = await go('POST', '/api/undo/last', { id: x.headers.get('x-undo-id') }); assert.equal(u.status, 200, JSON.stringify(u.body)); };
  return { router, go, post, ok, undo, menu, view: async (p = '/api/pppoe') => (await go('GET', p)).body, fast: () => menu('/ip firewall filter').findIndex(x => x.action === 'fasttrack-connection') };
}
before(async () => { srv = await app.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`; });
after(() => { srv.close(); srv.closeAllConnections(); for (const r of routers) r.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

test('PPPoE server: customers get internet only; removing it leaves the router as it was', async () => {
  const { post, ok, menu, view, fast } = await open(), before = structuredClone(menu('/ip firewall filter')), pools = menu('/ip pool').length;
  let v = await view(); assert.ok(v.places.some(p => p.name === 'bridge')); assert.ok(!v.places.some(p => p.name === 'ether1'), 'never the internet port'); assert.equal(v.places.find(p => p.name === 'ether2').from, 'bridge'); assert.equal(v.places.at(-1).name, 'bridge', 'the whole network comes last');
  assert.equal((await post('/api/pppoe/setup', { place: 'ether1' })).status, 400); assert.equal((await post('/api/pppoe/setup', { place: 'bridge"; /system reset' })).status, 400);
  menu('/interface pppoe-client').push({ name: 'pppoe-out1', interface: 'sfp-sfpplus1' }); assert.ok(!(await view()).places.some(p => p.name === 'sfp-sfpplus1'), 'nor the port below a PPPoE internet line'); menu('/interface pppoe-client').pop();
  const r = await ok('/api/pppoe/setup', { place: 'bridge' }); assert.equal(r.body.net, '10.20.0.0/22');
  const mine = menu('/ip firewall filter').filter(x => x.comment === 'xplobox-pppoe'); assert.equal(mine.length, 5); assert.ok(mine.every(x => x['src-address'] === '10.20.0.0/22'));
  assert.deepEqual(mine.filter(x => x.chain === 'input').map(x => x.action), ['accept', 'accept', 'accept', 'drop'], 'DNS and ping, then nothing'); assert.equal(mine[4].action, 'drop'); assert.equal(mine[4]['out-interface-list'], '!WAN');
  assert.ok(menu('/ip firewall filter').findIndex(x => x.comment === 'xplobox-pppoe') < fast(), 'before FastTrack'); assert.equal((await post('/api/pppoe/setup', { place: 'bridge' })).status, 409);
  await ok('/api/pppoe/package', { name: '10M', down: '10M', up: '5M' }); const p = menu('/ppp profile').find(x => x.name === '10M'); assert.equal(p['rate-limit'], '5M/10M', 'RouterOS: upload first'); assert.equal(p['remote-address'], 'xplobox-pppoe');
  assert.deepEqual(menu('/ip firewall address-list').filter(x => x.list === 'xplobox-limited').map(x => x.address), ['10.20.0.10-10.20.3.254'], 'their speed holds'); assert.ok(!menu('/ip firewall filter').some(x => x['in-interface'] === 'all-ppp'));
  v = await view(); const pack = v.packages.find(x => x.name === '10M'); assert.deepEqual([pack.down, pack.up, pack.customers], ['10M', '5M', 0]);
  await ok('/api/pppoe/package/remove', { id: pack.id, name: '10M' }); await ok('/api/pppoe/remove', {});
  assert.deepEqual(menu('/ip firewall filter').map(x => x.comment), before.map(x => x.comment)); assert.equal(menu('/interface pppoe-server server').length, 0); assert.equal(menu('/ip pool').length, pools); assert.equal(menu('/ip firewall address-list').filter(x => x.list === 'xplobox-limited').length, 0); assert.ok(!menu('/ppp profile').some(x => x.name === 'xplobox-pppoe'));
});

test('a port of the home network leaves it for the customers, and comes back as it was', async () => {
  const { router, post, ok, undo, menu, view } = await open(), port = () => menu('/interface bridge port').find(p => p.interface === 'ether5'), was = structuredClone(port()); port().comment = was.comment = 'my "best" port';
  const same = () => { assert.equal(port().comment, was.comment); assert.equal(port().bridge, was.bridge); assert.doesNotMatch(port()._flags || '', /X/); assert.equal(menu('/interface pppoe-server server').length, 0); };
  await ok('/api/pppoe/setup', { place: 'ether5' }); assert.match(port()._flags, /X/); assert.equal(menu('/interface pppoe-server server')[0].interface, 'ether5'); await ok('/api/pppoe/remove', {}); same();
  await undo(await ok('/api/pppoe/setup', { place: 'ether5' })); same();
  router.failOn.push(/^\/interface pppoe-server server add/); assert.equal((await post('/api/pppoe/setup', { place: 'ether5' })).status, 500); same(); router.failOn.pop();
  // A port the owner switched off by hand stays off.
  const other = menu('/interface bridge port').find(p => p.interface === 'ether6'); other._flags = 'X'; await ok('/api/pppoe/setup', { place: 'ether5' }); await ok('/api/pppoe/remove', {}); assert.match(other._flags, /X/); assert.ok((await view()).places.some(p => p.name === 'ether6'));
});

test('a set-up the router refuses halfway leaves nothing behind', async () => {
  const { router, post, menu } = await open(), rules = menu('/ip firewall filter').length; router.failOn.push(/^\/interface pppoe-server server add/);
  const r = await post('/api/pppoe/setup', { place: 'bridge' }); assert.equal(r.status, 500); assert.match(r.body.error, /Nothing was left behind/); assert.equal(menu('/ip firewall filter').length, rules); assert.ok(!menu('/ip pool').some(x => x.name === 'xplobox-pppoe')); assert.ok(!menu('/ppp profile').some(x => x.name === 'xplobox-pppoe'));
});

test('customers: add, pause, another package, disconnect, remove, each with Undo', async () => {
  const { post, ok, undo, menu, view } = await open(); await ok('/api/pppoe/setup', { place: 'bridge' }); await ok('/api/pppoe/package', { name: '10M', down: '10M', up: '5M' });
  const secret = () => menu('/ppp secret').find(x => x.name === 'Ali Khan'), one = async () => (await view()).customers.find(x => x.name === 'Ali Khan'), on = () => menu('/ppp active').push({ name: 'Ali Khan', service: 'pppoe', address: '10.20.0.10', uptime: '1h2m', 'caller-id': 'AA:BB:CC:00:00:09' });
  for (const b of [{ name: '', password: 'secret 1', package: '10M' }, { name: 'x', password: 'abc', package: '10M' }, { name: 'x', password: 'secret 1', package: 'nope' }]) assert.equal((await post('/api/pppoe/customer/add', b)).status, 400, JSON.stringify(b));
  await ok('/api/pppoe/customer/add', { name: 'Ali Khan', password: 'pa"ss $1', package: '10M', note: 'House 5' }); assert.equal(secret().service, 'pppoe'); assert.equal(secret().password, 'pa"ss $1');
  assert.equal((await post('/api/pppoe/customer/add', { name: 'Ali Khan', password: 'secret 1', package: '10M' })).status, 409);
  on(); let c = await one(); assert.deepEqual([c.package, c.note, c.online.address, c.online.uptime], ['10M', 'House 5', '10.20.0.10', '1h2m']); assert.ok(!JSON.stringify(await view()).includes('pa\\"ss'), 'no password on the page');
  let r = await ok('/api/pppoe/customer/pause', { id: c.id, name: c.name, disabled: true }); assert.equal((await one()).disabled, true); assert.equal(menu('/ppp active').length, 0, 'cut off now, not at the next login');
  await undo(r); assert.equal((await one()).disabled, false); on();
  r = await ok('/api/pppoe/customer/set', { id: c.id, name: c.name, package: 'xplobox-pppoe', password: 'another 1' }); assert.match(r.body.message, /connects again now/); assert.equal(secret().profile, 'xplobox-pppoe'); assert.equal(menu('/ppp active').length, 0);
  await undo(r); assert.equal(secret().profile, '10M'); assert.equal(secret().password, 'pa"ss $1'); on();
  await ok('/api/pppoe/customer/disconnect', { name: c.name }); assert.equal((await post('/api/pppoe/customer/disconnect', { name: c.name })).status, 409); on();
  // Switching the server off asks first, because somebody is online.
  const s = (await view()).servers[0]; r = await post('/api/pppoe/server', { id: s.id, on: false }); assert.equal(r.status, 428); assert.equal(r.body.check.risks[0].id, 'customers-off'); assert.match(r.body.check.risks[0].detail, /Ali Khan/);
  await ok('/api/pppoe/server', { id: s.id, on: false }, 'customers-off'); assert.equal(menu('/ppp active').length, 0); assert.equal((await view()).servers[0].on, false);
  const pack = (await view()).packages.find(x => x.name === '10M'); assert.equal((await post('/api/pppoe/package/remove', { id: pack.id, name: '10M' })).status, 409, 'still used');
  r = await ok('/api/pppoe/customer/remove', { id: c.id, name: c.name }); assert.equal(secret(), undefined); await undo(r); assert.equal(secret().password, 'pa"ss $1'); assert.equal(secret().comment, 'House 5');
  await ok('/api/pppoe/remove', {}); assert.ok(menu('/ppp profile').some(x => x.name === '10M'), 'packages stay while customers use them'); assert.ok(!fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log'), 'utf8').includes('another 1'));
});

test('login page: only on the guest network, and the guest network takes it along', async () => {
  const { post, ok, menu, view } = await open(); let r = await post('/api/hotspot/setup', {}); assert.equal(r.status, 409); assert.match(r.body.error, /guest network first/); assert.equal(menu('/ip hotspot').length, 0);
  await ok('/api/guest/apply', { port: 'ether4' }); r = await ok('/api/hotspot/setup', {}); assert.equal(r.body.login, 'http://10.10.10.1/login'); assert.equal(menu('/ip hotspot')[0].interface, 'guest', 'never the home network'); assert.equal(menu('/ip hotspot')[0]['address-pool'], 'xplobox-guest');
  assert.deepEqual(menu('/ip firewall address-list').filter(x => x.list === 'xplobox-limited').map(x => x.address), ['10.10.10.0/24']); assert.equal((await view('/api/hotspot/view')).spots[0].own, true); assert.equal((await post('/api/hotspot/setup', {})).status, 409);
  await ok('/api/guest/disable', {}); assert.equal(menu('/ip hotspot').length, 0); assert.ok(!menu('/interface bridge').some(x => x.name === 'guest'));
});

test('vouchers: codes that can be read, no code in the log, used-up ones go', async () => {
  const { post, ok, undo, menu, view } = await open(); await ok('/api/hotspot/package', { name: 'guest5', down: '5M', up: '2M', devices: 2 }); assert.equal(menu('/ip hotspot user profile')[1]['rate-limit'], '2M/5M');
  for (const b of [{ count: 0, package: 'guest5', hours: 1 }, { count: 101, package: 'guest5', hours: 1 }, { count: 5, package: 'guest5' }, { count: 5, package: 'x', hours: 1 }]) assert.equal((await post('/api/hotspot/vouchers', b)).status, 400, JSON.stringify(b));
  const r = await ok('/api/hotspot/vouchers', { count: 12, package: 'guest5', hours: 2, gb: 1.5 }); assert.equal(new Set(r.body.codes).size, 12); assert.ok(r.body.codes.every(c => /^[2-9a-hjkmnp-z]{8}$/.test(c)));
  const u = menu('/ip hotspot user'); assert.equal(u.length, 12); assert.equal(u[0]['limit-uptime'], '120m'); assert.equal(u[0]['limit-bytes-total'], '1500000000'); assert.equal(u[0].password, u[0].name);
  const log = fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log'), 'utf8'); assert.ok(!r.body.codes.some(c => log.includes(c)), 'a code is a password');
  u[0].uptime = '2h'; u[1].uptime = '30m'; u[2]['bytes-out'] = '1600000000'; let v = await view('/api/hotspot/view'); assert.deepEqual(v.users.filter(x => x.over).map(x => x.name), [u[0].name, u[2].name]);
  await ok('/api/hotspot/vouchers/clean', {}); assert.equal(menu('/ip hotspot user').length, 10); assert.equal((await post('/api/hotspot/vouchers/clean', {})).status, 409);
  // Pause: off at once, also in a browser that would log in again by itself.
  v = await view('/api/hotspot/view'); const x = v.users[0]; menu('/ip hotspot active').push({ user: x.name, address: '10.10.10.20' }); menu('/ip hotspot cookie').push({ user: x.name });
  const p = await ok('/api/hotspot/user/set', { id: x.id, name: x.name, disabled: true }); assert.equal(menu('/ip hotspot active').length, 0); assert.equal(menu('/ip hotspot cookie').length, 0); await undo(p); assert.equal((await view('/api/hotspot/view')).users[0].disabled, false);
  assert.deepEqual(fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log'), 'utf8').split('\n').filter(l => l.includes(x.name)), [], 'also not after a pause');
  await ok('/api/hotspot/vouchers/clean', { batch: r.body.batch }); assert.equal(menu('/ip hotspot user').length, 0);
});

test('times as RouterOS writes them', () => {
  assert.equal(seconds('1w2d3h4m5s'), 788645); assert.equal(seconds('120m'), 7200); assert.equal(seconds('01:30:00'), 5400); assert.equal(seconds('1d02:00:00'), 93600); assert.equal(seconds(''), 0); assert.match(newCode(), /^[2-9a-hjkmnp-z]{8}$/);
});
