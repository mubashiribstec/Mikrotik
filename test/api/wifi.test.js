// Name and password of the Wi-Fi: both drivers of RouterOS, profiles shared by several radios, access points managed by the router.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-wifi-')); process.env.XPLOBOX_API_RATE_LIMIT = '100000'; process.env.XPLOBOX_UNDO_TEST_S = '0.4';
const { startMockRouter, startMockApi, wifiRouter } = require('../mock-router.js');
const app = require('../../server-enhanced.js');
const { newNetworks } = require('../../lib/wifi.js');
let srv, base; const routers = [];
async function open(kind, { version, api } = {}) {
  const router = await startMockRouter({ port: 0, anyUser: true }); routers.push(router); if (kind) wifiRouter(router.config, kind); if (version) router.config._version = version;
  const go = async (method, url, body, headers = {}) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(go.id ? { 'x-session-id': go.id } : {}), ...headers }, body: body && JSON.stringify(body) }); return { status: r.status, headers: r.headers, body: await r.json() }; };
  const who = { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...(api ? { connectionType: 'api', apiPort: (await startMockApi({ router }).then(a => (routers.push(a), a))).port } : {}) }; let r = await go('POST', '/api/login', who);
  if (r.status === 409) r = await go('POST', '/api/login', { ...who, acceptFingerprint: r.body.hostKey.fingerprint }); assert.equal(r.status, 200, JSON.stringify(r.body)); go.id = r.body.sessionId;
  const sets = () => router.log.filter(c => / set /.test(c) && /wifi|wireless/.test(c));
  return { router, go, sets, menu: (m) => router.config[m], change: (b, h) => go('POST', '/api/wifi/change', b, h) };
}
before(async () => { srv = await app.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`; });
after(() => { srv.close(); srv.closeAllConnections(); for (const r of routers) r.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

test('new driver: what is there, the password only when asked, name and password in one command, Undo', async () => {
  const { router, go, sets, menu, change } = await open('wifi');
  const v = (await go('GET', '/api/wifi')).body; assert.equal(v.driver, 'wifi'); assert.deepEqual(v.networks.map(n => [n.name, n.protection, n.devices]), [['Home', 'password', 0], ['Home 5G', 'password', 1], ['Visitors', 'open', 0]]);
  assert.ok(!JSON.stringify(v).includes('old house'), 'no password without asking');
  let r = await go('POST', '/api/wifi/password', { network: 'Home' }); assert.equal(r.body.password, 'old house 12'); assert.equal(r.body.qr, 'WIFI:T:WPA;S:Home;P:old house 12;;');
  assert.equal((await go('POST', '/api/wifi/password', { network: 'Visitors' })).body.open, true);
  r = await change({ network: 'Home', name: 'Haus; "1"', password: 'new$house"12' }, { 'x-check': '1' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sets().length, 1, 'the radio restarts once'); assert.equal(menu('/interface wifi')[0]['configuration.ssid'], 'Haus; "1"'); assert.equal(menu('/interface wifi')[0]['security.passphrase'], 'new$house"12');
  assert.equal((await go('POST', '/api/wifi/password', { network: 'Haus; "1"' })).body.qr, 'WIFI:T:WPA;S:Haus\\; \\"1\\";P:new$house\\"12;;');
  const back = await go('POST', '/api/undo/last', { id: r.headers.get('x-undo-id') }); assert.equal(back.status, 200, JSON.stringify(back.body)); assert.equal(menu('/interface wifi')[0]['configuration.ssid'], 'Home'); assert.equal(menu('/interface wifi')[0]['security.passphrase'], 'old house 12');
  const log = fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log'), 'utf8'); assert.match(log, /Haus/); assert.ok(!/house"?12|old house|new\$house/.test(log.replace(/\\/g, '')), 'no password in the record');
  // An open Wi-Fi gets a password, and Undo makes it open again.
  r = await change({ network: 'Visitors', password: 'come in please' }, { 'x-check': '1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(menu('/interface wifi')[2]['security.authentication-types'], 'wpa2-psk,wpa3-psk');
  await go('POST', '/api/undo/last', { id: r.headers.get('x-undo-id') }); assert.equal((await go('GET', '/api/wifi')).body.networks[2].protection, 'open'); assert.ok(!menu('/interface wifi')[2]['security.authentication-types']);
  assert.ok(router.log.every(c => !/remove/.test(c) || !/wifi/.test(c)));
});

test('wrong input is refused before the router hears of it; two names into one needs the same password', async () => {
  const { sets, change } = await open('wifi');
  for (const [b, re] of [[{ network: 'Home' }, /new name or a new password/], [{ network: 'Home', password: 'short' }, /8 to 63/], [{ network: 'Home', password: 'pässwörter' }, /8 to 63/], [{ network: 'Home', name: 'x'.repeat(33) }, /32/], [{ network: 'Home', name: 'ہ'.repeat(17) }, /32/]]) { const r = await change(b); assert.equal(r.status, 400, JSON.stringify(b)); assert.match(r.body.error, re); }
  assert.equal((await change({ network: 'Nobody', name: 'x' })).status, 409); assert.equal(sets().length, 0);
  let r = await change({ network: 'Home 5G', name: 'Home' }); assert.equal(r.status, 200, 'same password: one name for both'); assert.equal(sets().length, 1);
  r = await change({ network: 'Visitors', name: 'Home' }); assert.equal(r.status, 409); assert.match(r.body.error, /another password/);
});

test('access points managed by the router: the profile is changed, and who shares the password is named', async () => {
  const { go, sets, menu, change } = await open('managed');
  const v = (await go('GET', '/api/wifi')).body; assert.deepEqual(v.networks.map(n => [n.name, n.managed, n.radios.length, n.shares.join()]), [['Home', true, 2, 'Visitors'], ['Visitors', true, 0, 'Home']]);
  assert.equal((await change({ network: 'Home', name: 'House', password: 'new house 12' })).status, 200);
  assert.deepEqual(sets(), ['/interface wifi security set [find name="sec-home"] passphrase="new house 12"', '/interface wifi configuration set [find name="cfg-home"] ssid="House"']); assert.equal(menu('/interface wifi')[0]['configuration.ssid'], undefined);
});

test('old driver (RouterOS 6): one password profile for both radios', async () => {
  const { go, sets, menu, change } = await open('wireless', { version: '6.49.18' });
  const v = (await go('GET', '/api/wifi')).body; assert.equal(v.driver, 'wireless'); assert.deepEqual(v.networks.map(n => [n.name, n.radios.length, n.protection]), [['Home', 2, 'password'], ['Visitors', 1, 'open']]);
  assert.equal((await change({ network: 'Home', name: 'House', password: 'new house 12' })).status, 200); assert.equal(sets().length, 3);
  const p = menu('/interface wireless security-profiles')[0]; assert.deepEqual([p['wpa-pre-shared-key'], p['wpa2-pre-shared-key']], ['new house 12', 'new house 12']); assert.deepEqual(menu('/interface wireless').map(x => x.ssid), ['House', 'House', 'Visitors']);
  assert.equal((await change({ network: 'Visitors', password: 'come in please' })).status, 200); assert.equal(menu('/interface wireless security-profiles')[1].mode, 'dynamic-keys');
});

for (const api of [false, true]) test(`you use this Wi-Fi yourself: asked once, then the router does it by itself and a timer can take it back (${api ? 'API' : 'SSH'})`, async () => {
  const { router, menu, change } = await open('wifi', { api }); menu('/interface wifi registration-table').push({ interface: 'wifi1', 'mac-address': 'AA:BB:CC:00:00:77' });
  menu('/ip arp').push({ address: '127.0.0.1', 'mac-address': 'AA:BB:CC:00:00:77', interface: 'bridge' });
  const body = { network: 'Home', name: 'House', password: 'new house 12' };
  let r = await change(body, { 'x-check': '1' }); assert.equal(r.status, 428, JSON.stringify(r.body)); assert.deepEqual(r.body.check.risks.map(x => x.id), ['cut-wifi']); assert.equal(r.body.check.wayBack, 'router'); assert.equal(menu('/interface wifi')[0]['configuration.ssid'], 'Home');
  r = await change(body, { 'x-check': '1', 'x-accept-risk': 'cut-wifi' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.again, true); assert.ok(router.log.some(c => c.startsWith(':execute script="')));
  await new Promise(x => setTimeout(x, 200)); assert.equal(menu('/interface wifi')[0]['configuration.ssid'], 'House'); assert.ok(!router.log.some(c => c.startsWith('(job failed)')), router.log.filter(c => c.startsWith('(job')).join());
  assert.ok([...router.log, ...(api ? routers.at(-1).log : [])].some(c => /^\/system[ /]scheduler[ /]add/.test(c) && c.includes('xplobox-undo')), 'the timer came first');
  assert.ok(!/new house|old house/.test(fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, 'changes.log'), 'utf8')), 'no password in the record');
});

test('no Wi-Fi, and a halfway failure', async () => {
  const none = await open(''); assert.deepEqual((await none.go('GET', '/api/wifi')).body, { driver: '', radios: 0, networks: [] }); assert.equal((await none.go('GET', '/api/summary')).body.wifi, false);
  const { router, menu, change, go } = await open('wireless'); assert.equal((await go('GET', '/api/summary')).body.wifi, true);
  router.failOn.push(/wireless set .*wlan2.*House/); const r = await change({ network: 'Home', name: 'House', password: 'new house 12' });
  assert.equal(r.status, 500); assert.match(r.body.error, /Nothing was changed/); assert.deepEqual(menu('/interface wireless').map(x => x.ssid), ['Home', 'Home', 'Visitors']); assert.equal(menu('/interface wireless security-profiles')[0]['wpa2-pre-shared-key'], 'old house 12');
});

test('company logins have no common password', () => {
  const n = newNetworks({ radios: [{ name: 'wifi1', 'configuration.ssid': 'Work', 'security.authentication_types': 'wpa2-eap' }], configs: [], securities: [], seen: [] }); assert.deepEqual(n[0].keys[0].auth, ['wpa2-eap']);
});
