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

test('item 1: health has no version; app-info needs a session', async () => {
  const r = await j('/api/health', { session: null });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
  assert.equal(r.body.version, undefined);
  assert.ok(!JSON.stringify(r.body).match(/\d+\.\d+\.\d+/), 'no version-like string');
  assert.equal((await j('/api/app-info', { session: null })).status, 401);
  assert.match((await j('/api/app-info')).body.version, /^\d+\.\d+\.\d+/);
});

test('item 1: login validates the router address and limits failures per router', async () => {
  for (const host of ['1.2.3.4; reboot', 'http://x', 'a b', '-oProxyCommand=x', '', 'x'.repeat(300)]) {
    assert.equal((await login({ host })).status, 400, host);
  }
  // 8 failures against one router lock that router (whichever client tries). The failures are
  // recorded directly so the per-client limiter (10 / 15 min) doesn't interfere.
  const { _internals } = require('../../server-enhanced.js');
  const target = 'locked.invalid';
  for (let i = 0; i < 8; i++) _internals.noteTargetFailure(target);
  const last = await j('/api/login', { method: 'POST', session: null, body: { host: 'LOCKED.invalid', port: 22, username: 'a', password: 'b' } });
  assert.equal(last.status, 429);
  assert.match(last.body.error, /Too many failed logins/);
});

test('item 1: WebSocket auth is in the first message, never the URL', async () => {
  const WebSocket = require('ws');
  const wsUrl = base.replace('http', 'ws') + '/ws';
  const closeCode = (ws) => new Promise(res => ws.on('close', (c) => res(c)));
  // query-string session id → closed
  const q = new WebSocket(`${wsUrl}?sessionId=${sid}`);
  assert.equal(await closeCode(q), 4001);
  // bad first message → closed
  const b = new WebSocket(wsUrl);
  b.on('open', () => b.send(JSON.stringify({ action: 'auth', sessionId: 'nope' })));
  assert.equal(await closeCode(b), 4001);
  // good first message → auth-ok, then subscribe works
  const g = new WebSocket(wsUrl);
  const msgs = [];
  await new Promise((res, rej) => {
    g.on('open', () => { g.send(JSON.stringify({ action: 'auth', sessionId: sid })); g.send(JSON.stringify({ action: 'subscribe', endpoint: '/api/system/stats' })); });
    g.on('message', (m) => { msgs.push(JSON.parse(m).type); if (msgs.length === 2) res(); });
    g.on('close', (c) => rej(new Error('closed ' + c)));
  });
  assert.deepEqual(msgs, ['auth-ok', 'subscribed']);
  g.close();
});

test('item 1: /api/discover needs a session unless the request is from this computer', async () => {
  const lanIp = Object.values(require('os').networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
  if (!lanIp) return; // no non-loopback address in this environment
  const { app } = require('../../server-enhanced.js');
  const http = require('http');
  const lanSrv = http.createServer(app);
  await new Promise(r => lanSrv.listen(0, lanIp, r));
  try {
    const url = `http://${lanIp}:${lanSrv.address().port}/api/discover`;
    assert.equal((await fetch(url)).status, 401);
    const ok = await fetch(url, { headers: { 'x-session-id': sid } });
    assert.equal(ok.status, 200);
  } finally { lanSrv.close(); }
});

test('item 1: started without HOST it listens on 127.0.0.1 only', async () => {
  const { spawn } = require('child_process');
  const path = require('path');
  const net = require('net');
  const port = 40000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, PORT: String(port), XPLOBOX_DATA_DIR: require('os').tmpdir() };
  delete env.HOST;
  const child = spawn(process.execPath, [path.join(__dirname, '../../server-enhanced.js')], { env });
  let out = '';
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no start: ' + out)), 15000);
      child.stdout.on('data', d => { out += d; if (/On this computer/.test(out)) { clearTimeout(t); res(); } });
      child.stderr.on('data', d => { out += d; });
    });
    assert.match(out, /Local-only mode/);
    const tryConnect = (host) => new Promise(res => {
      const sock = net.connect(port, host, () => { sock.destroy(); res(true); });
      sock.on('error', () => res(false));
    });
    assert.equal(await tryConnect('127.0.0.1'), true);
    const lanIp = Object.values(require('os').networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
    if (lanIp) assert.equal(await tryConnect(lanIp), false, 'must not listen on ' + lanIp);
  } finally { child.kill(); }
});

test('item 2: L2TP never uses a built-in secret; generated once or 12+ chars; PPTP needs acknowledgement', async () => {
  router.log.length = 0;
  // too short → refused
  let r = await j('/api/vpn/l2tp/toggle', { method: 'POST', body: { enabled: true, ipsecSecret: 'short' } });
  assert.equal(r.status, 400);
  assert.equal(sent(/l2tp-server server set enabled=yes/).length, 0);
  // empty → generated, returned once, sent to the router
  r = await j('/api/vpn/l2tp/toggle', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.generatedSecret, /^[A-Za-z0-9_-]{24}$/);
  assert.ok(sent(/ipsec-secret=/).some(c => c.includes(`ipsec-secret="${r.body.generatedSecret}"`)));
  assert.ok(!router.log.some(c => /vpnsecret/.test(c)));
  // user-provided → used as is, not echoed back
  r = await j('/api/vpn/l2tp/toggle', { method: 'POST', body: { enabled: true, ipsecSecret: 'correct-horse-battery' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.generatedSecret, undefined);
  // bad pool address → 400, nothing sent
  const before = router.log.length;
  r = await j('/api/vpn/l2tp/toggle', { method: 'POST', body: { enabled: true, remoteStart: '10.1.0.10;/system reboot' } });
  assert.equal(r.status, 400);
  assert.equal(router.log.length, before);
  // router failure → honest 500
  router.failOn.push(/l2tp-server server set enabled=yes/);
  r = await j('/api/vpn/l2tp/toggle', { method: 'POST', body: { enabled: true } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.match(r.body.error, /injected test failure/);
  assert.ok(!/ipsec-secret/.test(r.body.error), 'error must not echo the command');
  // PPTP: refused without acknowledgement
  r = await j('/api/vpn/pptp/toggle', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 400);
  assert.equal(r.body.needsAcknowledge, true);
  assert.match(r.body.error, /broken/);
  r = await j('/api/vpn/pptp/toggle', { method: 'POST', body: { enabled: true, acknowledgeInsecure: true } });
  assert.equal(r.status, 200);
});

test('items 3+7: service block uses full-domain L7, LAN-only DNS redirect, no open resolver', async () => {
  router.log.length = 0;
  let r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'youtube', block: true, blockMethod: 'comprehensive' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // WAN drop for port 53 comes BEFORE allow-remote-requests
  const iDrop = router.log.findIndex(c => /chain=input in-interface-list=WAN protocol=udp dst-port=53 action=drop/.test(c));
  const iAllow = router.log.findIndex(c => /allow-remote-requests=yes/.test(c));
  assert.ok(iDrop >= 0 && iAllow > iDrop, 'WAN DNS drop must precede allow-remote-requests');
  assert.ok(sent(/chain=input in-interface-list=WAN protocol=tcp dst-port=53 action=drop/).length === 1);
  // every redirect is LAN-scoped
  const redirects = sent(/action=redirect/);
  assert.equal(redirects.length, 2);
  assert.ok(redirects.every(c => /in-interface-list=LAN/.test(c)));
  // L7 pattern: anchored full domains, no bare labels
  const l7 = sent(/layer7-protocol add/)[0];
  assert.match(l7, /youtube\\\\\.com/);
  assert.ok(!/\(youtube\|/.test(l7));
  const fwRules = router.config['/ip firewall filter'];
  assert.equal(fwRules[0].comment, 'xplobox-dns-wan-drop', 'WAN DNS drop is first in the chain');
  // second block reuses the foundation, doesn't duplicate it
  r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'tiktok', block: true, blockMethod: 'dns' } });
  assert.equal(r.status, 200);
  assert.equal(sent(/dst-port=53 action=drop/).length, 2);
  assert.equal(sent(/action=redirect/).length, 2);
  // unblock both
  for (const id of ['youtube', 'tiktok']) assert.equal((await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: id, block: false } })).status, 200);
  // missing WAN list → refuse with instructions, never a LAN-less redirect, nothing opened
  const lists = router.config['/interface list'];
  router.config['/interface list'] = lists.filter(l => l.name !== 'WAN');
  router.log.length = 0;
  r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'netflix', block: true, blockMethod: 'dns' } });
  router.config['/interface list'] = lists;
  assert.equal(r.status, 400);
  assert.match(r.body.error, /no "WAN" interface list/);
  assert.equal(sent(/allow-remote-requests|action=redirect|dns static add/).length, 0);
  // router failure mid-way → 500 and the partial block is removed
  router.failOn.push(/layer7-protocol add/, /layer7-protocol set/);
  r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'netflix', block: true, blockMethod: 'layer7' } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.match(r.body.error, /partial changes were removed/);
  assert.equal(router.config['/ip dns static'].filter(e => e.comment === 'xplobox-svc-netflix').length, 0);
});

test('item 6: block scope other than "all" is refused, never applied to everyone', async () => {
  router.log.length = 0;
  for (const applyTo of ['group', 'time']) {
    const r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'youtube', block: true, applyTo } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /every device/);
  }
  assert.equal((await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'youtube', block: true, blockMethod: 'bogus' } })).status, 400);
  assert.equal(router.log.length, 0, 'nothing sent to the router');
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
