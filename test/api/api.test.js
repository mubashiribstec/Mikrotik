// The HTTP API against a fake RB5009 (test/mock-router.js). Checks what XploBox sends to the router.
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const { startMockRouter } = require('../mock-router.js');

let router, srv, base, sid;
const j = async (path, { method = 'GET', body, session = sid, headers = {} } = {}) => {
  const r = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(session ? { 'x-session-id': session } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};
const login = (extra = {}) => j('/api/login', { method: 'POST', session: null, body: { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra } });
const sent = (re) => router.log.filter(c => re.test(c));

before(async () => {
  router = await startMockRouter({ port: 0 });
  const log = console.log; console.log = () => {};
  const { start } = require('../../server-enhanced.js');
  srv = await start(0, '127.0.0.1');
  console.log = log;
  base = `http://127.0.0.1:${srv.address().port}`;
  const r = await login();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  sid = r.body.sessionId;
});

after(async () => {
  await j('/api/logout', { method: 'POST' }).catch(() => {});
  srv.closeAllConnections?.(); srv.close();
  router.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

test('login: strong session id, wrong password refused, no session → 401', async () => {
  assert.match(sid, /^[A-Za-z0-9_-]{32,}$/);
  const bad = await login({ password: 'wrong' });
  assert.ok(bad.status >= 400 && bad.status < 500 || bad.status === 500);
  assert.ok(bad.body.error);
  assert.equal((await j('/api/wan-status', { session: null })).status, 401);
  assert.equal((await j('/api/wan-status', { session: 'made-up' })).status, 401);
  assert.equal((await j('/api/login', { method: 'POST', session: null, body: { host: '127.0.0.1' } })).status, 400);
});

test('security headers, no CORS, private files not served', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy') || '', /default-src 'self'/);
  for (const p of ['/server-enhanced.js', '/notif-config.json', '/package.json']) {
    const t = await (await fetch(base + p)).text();
    assert.match(t, /<!DOCTYPE html>/i, `${p} must not be served`);
  }
  assert.equal((await fetch(base + '/vendor/react.production.min.js')).status, 200);
});

test('health endpoint names the app', async () => {
  const r = await j('/api/health', { session: null });
  assert.equal(r.body.app, 'XploBox');
});

test('WAN status from the WAN list + DHCP client', async () => {
  const { body } = await j('/api/wan-status');
  const w = body.find(x => x.name === 'ether1');
  assert.equal(w.status, 'up');
  assert.equal(w.ip, '100.64.10.20/24');
  assert.equal(w.gateway, '100.64.10.1');
});

test('firewall test-domain is real: not blocked, then blocked after block-domain', async () => {
  let r = await j('/api/firewall/test-domain?domain=example.com');
  assert.equal(r.body.blocked, false);
  assert.equal((await j('/api/firewall/block-domain', { method: 'POST', body: { domain: 'example.com', method: 'DNS' } })).status, 200);
  r = await j('/api/firewall/test-domain?domain=www.example.com');
  assert.equal(r.body.blocked, true);
  assert.equal((await j('/api/firewall/test-domain?domain=bad"domain')).status, 400);
});

test('QR code endpoint returns a PNG data URL', async () => {
  const r = await j('/api/qr', { method: 'POST', body: { text: 'WIFI:S:home;T:WPA;P:secret;;' } });
  assert.match(r.body.dataUrl, /^data:image\/png;base64,/);
});

test('pause / resume a device: tagged rules placed first, then removed', async () => {
  let r = await j('/api/devices/pause', { method: 'POST', body: { mac: 'aa:bb:cc:00:00:01', ip: '192.168.88.20', paused: true } });
  assert.equal(r.status, 200);
  const rules = router.config['/ip firewall filter'];
  assert.equal(rules[0].comment, 'xplobox-pause-AA:BB:CC:00:00:01');
  assert.equal((await j('/api/dhcp-clients')).body.find(c => c.mac === 'AA:BB:CC:00:00:01').paused, true);
  r = await j('/api/devices/pause', { method: 'POST', body: { mac: 'AA:BB:CC:00:00:01', paused: false } });
  assert.equal(router.config['/ip firewall filter'].filter(x => /xplobox-pause/.test(x.comment || '')).length, 0);
});

test('injection attempts are rejected or escaped', async () => {
  const before = router.log.length;
  assert.equal((await j('/api/devices/pause', { method: 'POST', body: { mac: '"] ; /system reboot', paused: true } })).status, 400);
  assert.equal((await j('/api/dhcp/reserve', { method: 'POST', body: { mac: 'AA:BB:CC:00:00:02', ip: '1.2.3.4; /system reboot' } })).status, 400);
  const r = await j('/api/devices/rename', { method: 'POST', body: { mac: 'AA:BB:CC:00:00:02', name: 'TV"] ; /system reboot' } });
  assert.equal(r.status, 200);
  const newCmds = router.log.slice(before);
  assert.ok(!newCmds.some(c => /^\s*\/system reboot/.test(c) || /[^\\]"\]\s*;\s*\/system/.test(c)), newCmds.join('\n'));
  assert.ok(newCmds.some(c => c.includes('comment="TV\\"] ; /system reboot"')));
  assert.equal(router.config['/ip dhcp-server lease'].find(l => l['mac-address'] === 'AA:BB:CC:00:00:02').comment, 'TV"] ; /system reboot');
});

test('health check scores the router and fixes run the right commands', async () => {
  const { body } = await j('/api/health-check');
  assert.ok(body.score >= 0 && body.score <= 100);
  const ids = body.checks.map(c => c.id);
  for (const id of ['wan', 'firewall', 'services', 'password', 'backup']) assert.ok(ids.includes(id), id);
  assert.equal(body.checks.find(c => c.id === 'firewall').status, 'ok'); // defconf "drop !LAN"
  const r = await j('/api/health-check/fix', { method: 'POST', body: { id: 'backup' } });
  assert.equal(r.status, 200);
  assert.equal((await j('/api/health-check')).body.checks.find(c => c.id === 'backup').status, 'ok');
  assert.equal((await j('/api/health-check/fix', { method: 'POST', body: { id: 'rm -rf' } })).status, 400);
});

test('guest network: preview, apply, refuse twice, turn off cleanly', async () => {
  const pv = (await j('/api/guest/preview', { method: 'POST', body: { port: 'ether4' } })).body;
  assert.deepEqual(pv.errors, []);
  assert.equal((await j('/api/guest/preview', { method: 'POST', body: { port: 'ether1' } })).body.errors.length, 1);
  const ap = await j('/api/guest/apply', { method: 'POST', body: { port: 'ether4' } });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const filter = router.config['/ip firewall filter'];
  assert.deepEqual(filter.slice(0, 4).map(r => r.comment), Array(4).fill('xplobox-guest'));
  assert.equal(filter[0].action, 'accept'); // DNS/DHCP accept comes before the guest drop
  assert.equal((await j('/api/guest/apply', { method: 'POST', body: { port: 'ether5' } })).status, 400);
  assert.equal((await j('/api/guest/disable', { method: 'POST', body: {} })).status, 200);
  assert.equal(router.config['/interface bridge port'].find(p => p.interface === 'ether4').bridge, 'bridge');
  assert.equal(router.config['/ip firewall filter'].filter(r => r.comment === 'xplobox-guest').length, 0);
  assert.equal((await j('/api/guest')).body.enabled, false);
});

test('legacy NetForge items are shown and removed like XploBox ones', async () => {
  router.config['/ip firewall filter'].push({ chain: 'forward', action: 'drop', 'src-mac-address': 'AA:BB:CC:00:00:02', comment: 'netforge-pause-AA:BB:CC:00:00:02' });
  assert.equal((await j('/api/dhcp-clients')).body.find(c => c.mac === 'AA:BB:CC:00:00:02').paused, true);
  await j('/api/devices/pause', { method: 'POST', body: { mac: 'AA:BB:CC:00:00:02', paused: false } });
  assert.equal(router.config['/ip firewall filter'].filter(r => /pause-AA:BB:CC:00:00:02/.test(r.comment || '')).length, 0);
});

test('quick setup preview + apply on a factory router', async () => {
  const det = (await j('/api/setup/detect')).body;
  assert.equal(det.wan.iface, 'ether1');
  const input = { wan: { iface: 'ether1', type: 'dhcp' }, lan: { ports: det.ports.filter(p => p.name !== 'ether1').map(p => p.name), address: '192.168.88.1/24', dhcpStart: '192.168.88.10', dhcpEnd: '192.168.88.254' }, dns: 'cloudflare', protect: true };
  const pv = (await j('/api/setup/preview', { method: 'POST', body: input })).body;
  assert.deepEqual(pv.errors, []);
  const ap = await j('/api/setup/apply', { method: 'POST', body: input });
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  assert.equal(ap.body.success, true, JSON.stringify(ap.body.steps?.filter(s => !s.ok)));
  assert.ok(sent(/\/ip firewall nat add chain=srcnat out-interface-list=WAN action=masquerade/).length);
});

test('logout ends the session', async () => {
  const r = await login();
  const other = r.body.sessionId;
  assert.equal((await j('/api/logout', { method: 'POST', session: other })).status, 200);
  assert.equal((await j('/api/wan-status', { session: other })).status, 401);
});
