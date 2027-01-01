// The HTTP API against a fake RB5009 (test/mock-router.js). Checks what XploBox sends to the router.
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const { startMockRouter, startMockApi } = require('../mock-router.js');
const os = require('os'); const fs = require('fs'); const path = require('path');
// Router pins (known-routers.json) go to a throwaway folder, never the repo.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-test-'));
process.env.XPLOBOX_DATA_DIR = DATA;
process.env.XPLOBOX_API_RATE_LIMIT = '100000'; // the injection table sends ~700 requests

let router, srv, base, sid;
const j = async (path, { method = 'GET', body, session = sid, headers = {} } = {}) => {
  const r = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(session ? { 'x-session-id': session } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};
const rawLogin = (extra = {}) => j('/api/login', { method: 'POST', session: null, body: { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra } });
// Trust-on-first-use: accept the mock's key the first time, as a user would after checking it.
const login = async (extra = {}) => {
  const r = await rawLogin(extra);
  if (r.status === 409 && r.body.hostKey && r.body.hostKey.status === 'unknown') return rawLogin({ ...extra, acceptFingerprint: r.body.hostKey.fingerprint });
  return r;
};
// The filter table without FastTrack's built-in counter rule, which RouterOS always shows first.
const filterRules = () => router.config['/ip firewall filter'].filter(f => !/D/.test(f._flags || ''));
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
    g.on('open', () => { g.send(JSON.stringify({ action: 'auth', sessionId: sid })); g.send(JSON.stringify({ action: 'subscribe', endpoint: '/api/wan-status' })); });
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
  // a port that is free right now (a random one could collide with the mock router or a leftover)
  const port = await new Promise(res => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => res(p)); }); });
  const env = { ...process.env, PORT: String(port), XPLOBOX_DATA_DIR: require('os').tmpdir() };
  delete env.HOST;
  const child = spawn(process.execPath, [path.join(__dirname, '../../server-enhanced.js')], { env });
  let out = '';
  try {
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('no start: ' + out)), 40000);
      child.stdout.on('data', d => { out += d; if (/On this computer[\s\S]*Phones and other devices/.test(out)) { clearTimeout(t); res(); } });
      child.stderr.on('data', d => { out += d; });
    });
    assert.match(out, /Other devices cannot open it/);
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
  assert.equal(filterRules()[0].comment, 'xplobox-dns-wan-drop', 'WAN DNS drop is first in the chain');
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

test('item 4: WireGuard peer needs a real public key; exact command; network gaps reported or fixed', async () => {
  router.log.length = 0;
  // no interface yet
  const keys = (await j('/api/vpn/wireguard/generate-keys', { method: 'POST', body: {} })).body;
  assert.match(keys.publicKey, /^[A-Za-z0-9+/]{43}=$/);
  let r = await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Phone', allowedIps: '10.0.0.2/32', publicKey: keys.publicKey } });
  assert.equal(r.status, 404);
  // create interface: bad input refused, good input checked
  assert.equal((await j('/api/vpn/wireguard/create', { method: 'POST', body: { name: 'wg"; /system reboot' } })).status, 400);
  assert.equal((await j('/api/vpn/wireguard/create', { method: 'POST', body: { listenPort: 70000 } })).status, 400);
  r = await j('/api/vpn/wireguard/create', { method: 'POST', body: { name: 'wireguard1', listenPort: 51820 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.publicKey, /=$/);
  const routerKey = r.body.publicKey;
  // public key required / validated; nothing sent
  router.log.length = 0;
  for (const bad of [{}, { publicKey: '' }, { publicKey: 'not-a-key' }, { publicKey: keys.publicKey.slice(0, -2) + 'x=' }]) {
    r = await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Phone', allowedIps: '10.0.0.2/32', ...bad } });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal((await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Phone', allowedIps: '10.0.0.2/32;/system reboot', publicKey: keys.publicKey } })).status, 400);
  assert.equal((await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Phone', allowedIps: '10.0.0.0/24', publicKey: keys.publicKey } })).status, 400);
  assert.equal((await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Phone', allowedIps: '10.0.0.2/32', publicKey: routerKey } })).status, 400);
  assert.equal(sent(/peers add/).length, 0);
  // report only (setupNetwork false)
  r = await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Ali "phone"', allowedIps: '10.0.0.2/32', publicKey: keys.publicKey } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(sent(/peers add/), [`/interface wireguard peers add interface="wireguard1" public-key="${keys.publicKey}" allowed-address=10.0.0.2/32 comment="Ali \\"phone\\""`]);
  assert.equal(r.body.router.publicKey, routerKey);
  assert.equal(r.body.router.listenPort, 51820);
  assert.deepEqual(r.body.network.filter(n => !n.ok).map(n => n.id).sort(), ['address', 'firewall', 'lan']);
  assert.deepEqual(r.body.added, []);
  assert.equal(sent(/ip address add|chain=input protocol=udp|list member add/).length, 0, 'nothing added without consent');
  assert.equal(r.body.endpointHint.ip, '100.64.10.20');
  assert.equal(r.body.endpointHint.private, true, 'CGNAT address flagged');
  // duplicate key / address → 409
  assert.equal((await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Again', allowedIps: '10.0.0.3/32', publicKey: keys.publicKey } })).status, 409);
  // second peer with setupNetwork → adds the missing pieces, firewall before the LAN drop
  const keys2 = (await j('/api/vpn/wireguard/generate-keys', { method: 'POST', body: {} })).body;
  assert.equal((await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Laptop', allowedIps: '10.0.0.2/32', publicKey: keys2.publicKey } })).status, 409);
  r = await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'Laptop', allowedIps: '10.0.0.3/32', publicKey: keys2.publicKey, setupNetwork: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.added.sort(), ['address', 'firewall', 'lan']);
  assert.ok(r.body.network.every(n => n.ok), JSON.stringify(r.body.network));
  assert.ok(sent(/^\/ip address add address=10\.0\.0\.1\/24 interface="wireguard1"/).length === 1);
  const input = router.config['/ip firewall filter'].filter(f => f.chain === 'input');
  const accIdx = input.findIndex(f => f.comment === 'xplobox-wg-wireguard1');
  const dropIdx = input.findIndex(f => f.comment === 'defconf: drop all not coming from LAN');
  assert.ok(accIdx >= 0 && accIdx < dropIdx, 'UDP accept must come before the drop');
  // router refusal → honest 500
  router.failOn.push(/peers add/);
  const keys3 = (await j('/api/vpn/wireguard/generate-keys', { method: 'POST', body: {} })).body;
  r = await j('/api/vpn/peer/add', { method: 'POST', body: { name: 'X', allowedIps: '10.0.0.9/32', publicKey: keys3.publicKey } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
});

test('item 5: multi-WAN apply / preview / rollback / remove against the mock', async () => {
  // give the mock a second internet connection
  const cfg = router.config;
  cfg['/ip dhcp-client'].push({ interface: 'sfp-sfpplus1', 'add-default-route': 'yes', status: 'bound', address: '203.0.113.10/24', gateway: '203.0.113.1' });
  cfg['/interface list member'].push({ list: 'WAN', interface: 'sfp-sfpplus1' });
  cfg['/ip address'].push({ _flags: 'D', address: '203.0.113.10/24', network: '203.0.113.0', interface: 'sfp-sfpplus1' });
  const body = { method: 'pcc', wans: [{ name: 'ether1' }, { name: 'sfp-sfpplus1' }], healthCheck: true };
  let r = await j('/api/wan/preview-lb', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.routerOs, '7.16.1');
  assert.ok(r.body.commands.some(c => /routing-table=xplobox-lb-sfp-sfpplus1/.test(c.cmd)));
  // bad input → 400, nothing sent
  router.log.length = 0;
  assert.equal((await j('/api/wan/apply-lb', { method: 'POST', body: { ...body, wans: [{ name: 'ether1' }, { name: 'nope' }] } })).status, 400);
  assert.equal(sent(/ add /).length, 0);
  // a failing command → 500, everything rolled back, distances restored
  router.failOn.push(/netwatch add/);
  r = await j('/api/wan/apply-lb', { method: 'POST', body });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.match(r.body.error, /was not applied/);
  assert.equal(r.body.rolledBack, true);
  assert.ok(r.body.appliedBeforeFailure > 0);
  const tagged = (menu) => (cfg[menu] || []).filter(x => /^xplobox-lb/.test(x.comment || '') || x.list === 'xplobox-lb-local');
  for (const m of ['/ip route', '/ip firewall mangle', '/tool netwatch', '/routing table', '/ip firewall address-list', '/ip firewall nat']) assert.equal(tagged(m).length, 0, m + ' left behind');
  assert.ok(cfg['/ip dhcp-client'].every(d => (d['default-route-distance'] || '1') === '1'));
  // success, also on a RouterOS 7 that does not know the start delay of a check yet
  router.failOn.push(/startup-delay/);
  r = await j('/api/wan/apply-lb', { method: 'POST', body }); router.failOn.length = 0;
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(tagged('/tool netwatch').length, 2);
  r = await j('/api/wan/apply-lb', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(tagged('/tool netwatch').every(n => n['startup-delay'] === '30s'), JSON.stringify(tagged('/tool netwatch')));
  assert.equal(tagged('/routing table').length, 2);
  // FastTrack ignores route marks, so balanced connections must be accepted before it
  const fr = cfg['/ip firewall filter'], ft = fr.findIndex(f => f.action === 'fasttrack-connection');
  for (const w of ['ether1', 'sfp-sfpplus1']) { const at = fr.findIndex(f => f['connection-mark'] === `xplobox-lb-${w}`); assert.ok(at >= 0 && at < ft, w); }
  assert.equal(tagged('/tool netwatch').length, 2);
  assert.equal(cfg['/ip dhcp-client'].find(d => d.interface === 'sfp-sfpplus1')['default-route-distance'], '2');
  // A route went away while it was being removed: XploBox looks again. A route the router can't remove: it says what helps.
  const cut = '/ip route remove [find comment~"^xplobox-lb"]'; router.answers[cut] = 'no such item (4)\n'; setTimeout(() => { delete router.answers[cut]; }, 500);
  r = await j('/api/wan/remove-lb', { method: 'POST', body: {} }); assert.equal(r.status, 200, JSON.stringify(r.body));
  router.answers[cut] = 'no such item (4)\n'; r = await j('/api/wan/remove-lb', { method: 'POST', body: {} }); delete router.answers[cut]; assert.equal(r.status, 500); assert.match(r.body.error, /Restart the router/);
  r = await j('/api/wan/apply-lb', { method: 'POST', body }); assert.equal(r.status, 200, JSON.stringify(r.body));
  // remove
  r = await j('/api/wan/remove-lb', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  for (const m of ['/ip route', '/ip firewall mangle', '/ip firewall filter', '/tool netwatch', '/routing table']) assert.equal(tagged(m).length, 0, m);
  // RouterOS 6: no routing tables, routing-mark instead
  cfg._version = '6.49.10';
  r = await j('/api/wan/preview-lb', { method: 'POST', body });
  cfg._version = undefined;
  assert.ok(!r.body.commands.some(c => c.cmd.startsWith('/routing table')));
  assert.ok(r.body.commands.some(c => /routing-mark=xplobox-lb-ether1/.test(c.cmd)));
  // clean up the second WAN for later tests
  cfg['/ip dhcp-client'] = cfg['/ip dhcp-client'].filter(d => d.interface !== 'sfp-sfpplus1');
  cfg['/interface list member'] = cfg['/interface list member'].filter(d => d.interface !== 'sfp-sfpplus1');
  cfg['/ip address'] = cfg['/ip address'].filter(d => d.interface !== 'sfp-sfpplus1');
});

test('item 9: logo files are served unchanged; nothing else under /brand', async () => {
  const fs = require('fs'); const path = require('path');
  for (const [url, file] of [['/favicon.ico', 'favicon.ico'], ['/brand/xplobox-favicon-32.png', 'xplobox-favicon-32.png'], ['/brand/xplobox-apple-touch-icon-180.png', 'xplobox-apple-touch-icon-180.png'], ['/brand/xplobox-logo-transparent-1024.png', 'xplobox-logo-transparent-1024.png']]) {
    const r = await fetch(base + url);
    assert.equal(r.status, 200, url);
    const got = Buffer.from(await r.arrayBuffer());
    assert.ok(got.equals(fs.readFileSync(path.join(__dirname, '../../assets/brand', file))), url + ' must be byte-identical');
  }
  assert.equal((await fetch(base + '/brand/LOGO-PACK.md')).status, 404);
  assert.equal((await fetch(base + '/brand/..%2Fserver-enhanced.js')).status, 404);
  const html = await (await fetch(base + '/')).text();
  assert.match(html, /rel="icon" href="\/favicon.ico"/);
  assert.match(html, /rel="apple-touch-icon"/);
});

test('item 10: SSH host key is trusted on first use, pinned, and a changed key blocks login', async () => {
  const { utils } = require('ssh2');
  const fpOf = (pem) => 'SHA256:' + require('crypto').createHash('sha256').update(utils.parseKey(pem).getPublicSSH()).digest('base64').replace(/=+$/, '');
  let r1 = await startMockRouter({ port: 0 });
  const port = r1.port;
  const body = (extra = {}) => ({ host: '127.0.0.1', port, username: 'admin', password: 'test', ...extra });
  try {
    // First contact: no session, just the fingerprint to check.
    const first = await j('/api/login', { method: 'POST', session: null, body: body() });
    assert.equal(first.status, 409);
    assert.equal(first.body.hostKey.status, 'unknown');
    assert.equal(first.body.hostKey.fingerprint, fpOf(r1.hostKey));
    assert.equal(first.body.sessionId, undefined);
    assert.equal(r1.log.length, 0, 'no command may run before the key is trusted');
    // A made-up fingerprint is not enough.
    assert.equal((await j('/api/login', { method: 'POST', session: null, body: body({ acceptFingerprint: 'SHA256:' + 'A'.repeat(43) }) })).status, 409);
    // Accept → logged in and pinned (file is private).
    const ok = await j('/api/login', { method: 'POST', session: null, body: body({ acceptFingerprint: first.body.hostKey.fingerprint }) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.pinned, true);
    const pins = JSON.parse(fs.readFileSync(path.join(DATA, 'known-routers.json'), 'utf8'));
    assert.equal(pins[`ssh:127.0.0.1:${port}`].fingerprint, fpOf(r1.hostKey));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(DATA, 'known-routers.json')).mode & 0o777, 0o600);
    await j('/api/logout', { method: 'POST', session: ok.body.sessionId });
    // Next time no question is asked.
    const again = await j('/api/login', { method: 'POST', session: null, body: body() });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.warnings, []);
    await j('/api/logout', { method: 'POST', session: again.body.sessionId });

    // Same address, new key (router reset, or someone in the middle).
    await r1.close();
    r1 = await startMockRouter({ port });
    const changed = await j('/api/login', { method: 'POST', session: null, body: body() });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.hostKey.status, 'changed');
    assert.equal(changed.body.hostKey.previous, pins[`ssh:127.0.0.1:${port}`].fingerprint);
    assert.match(changed.body.error, /CHANGED/);
    // Accepting the new key needs the explicit replace flag too.
    assert.equal((await j('/api/login', { method: 'POST', session: null, body: body({ acceptFingerprint: changed.body.hostKey.fingerprint }) })).status, 409);
    const replaced = await j('/api/login', { method: 'POST', session: null, body: body({ acceptFingerprint: changed.body.hostKey.fingerprint, replacePin: true }) });
    assert.equal(replaced.status, 200);
    await j('/api/logout', { method: 'POST', session: replaced.body.sessionId });
    // Legacy algorithms are opt-in and reported.
    const legacy = await j('/api/login', { method: 'POST', session: null, body: body({ legacyAlgorithms: true }) });
    assert.equal(legacy.status, 200);
    assert.match(legacy.body.warnings.join(' '), /Old RouterOS compatibility/);
    await j('/api/logout', { method: 'POST', session: legacy.body.sessionId });
  } finally { await r1.close(); }
});

test('item 10: plain API warns about clear text; API-SSL pins the certificate', async (t) => {
  const plain = await startMockApi();
  try {
    const r = await j('/api/login', { method: 'POST', session: null, body: { host: '127.0.0.1', apiPort: plain.port, connectionType: 'api', username: 'admin', password: 'test' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.warnings.join(' '), /not encrypted/);
    await j('/api/logout', { method: 'POST', session: r.body.sessionId });
    const bad = await j('/api/login', { method: 'POST', session: null, body: { host: '127.0.0.1', apiPort: plain.port, connectionType: 'api', username: 'admin', password: 'nope' } });
    assert.equal(bad.status, 401);
  } finally { await plain.close(); }

  const { execFileSync } = require('child_process');
  const cert = (name) => {
    const key = path.join(DATA, `${name}.key`); const crt = path.join(DATA, `${name}.crt`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=router'], { stdio: 'ignore' });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
  };
  let a;
  try { a = cert('a'); } catch { t.skip('openssl not available'); return; }
  let tlsApi = await startMockApi({ tls: a });
  const port = tlsApi.port;
  const body = (extra = {}) => ({ host: '127.0.0.1', apiPort: port, connectionType: 'api-ssl', username: 'admin', password: 'test', ...extra });
  try {
    const first = await j('/api/login', { method: 'POST', session: null, body: body() });
    assert.equal(first.status, 409);
    assert.equal(first.body.hostKey.kind, 'api-ssl');
    assert.equal(first.body.hostKey.fingerprint, 'SHA256:' + new (require('crypto').X509Certificate)(a.cert).fingerprint256);
    assert.equal(tlsApi.log.length, 0, 'password must not be sent before the certificate is trusted');
    const ok = await j('/api/login', { method: 'POST', session: null, body: body({ acceptFingerprint: first.body.hostKey.fingerprint }) });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.warnings, []);
    await j('/api/logout', { method: 'POST', session: ok.body.sessionId });
    await tlsApi.close();
    tlsApi = await startMockApi({ port, tls: cert('b') });
    const changed = await j('/api/login', { method: 'POST', session: null, body: body() });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.hostKey.status, 'changed');
  } finally { await tlsApi.close(); }
});

test('item 11: DNS rebinding and cross-site requests are refused (HTTP and WebSocket)', async () => {
  const http = require('http');
  const port = srv.address().port;
  const raw = (headers, method = 'GET', p = '/api/health') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject); req.end();
  });
  // A rebinding attack arrives with the attacker's domain as Host.
  const evil = await raw({ Host: `evil.example:${port}` });
  assert.equal(evil.status, 421);
  assert.match(evil.body, /XPLOBOX_ALLOWED_HOSTS/);
  assert.equal((await raw({ Host: `evil.example:${port}` }, 'GET', '/')).status, 421, 'the page itself too');
  for (const h of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${require('os').hostname()}:${port}`]) {
    assert.equal((await raw({ Host: h })).status, 200, h);
  }
  // Another website in the same browser.
  assert.equal((await raw({ Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' }, 'POST', '/api/logout')).status, 403);
  assert.equal((await raw({ Host: `127.0.0.1:${port}`, Origin: 'null' }, 'POST', '/api/logout')).status, 403);
  assert.equal((await raw({ Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' }, 'GET', '/api/health')).status, 403);
  // Same origin still works.
  assert.equal((await raw({ Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` })).status, 200);
  // WebSocket: same rules.
  const WebSocket = require('ws');
  const closeCode = (opts) => new Promise(r => { const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, opts); ws.on('close', c => r(c)); ws.on('error', () => {}); });
  assert.equal(await closeCode({ headers: { Host: `evil.example:${port}` } }), 4003);
  assert.equal(await closeCode({ origin: 'https://evil.example' }), 4003);
  // Unit: the host rule.
  const X = require('../../server-enhanced.js')._internals;
  assert.equal(X.isAllowedHostHeader('192.168.88.10:4444'), true);
  assert.equal(X.isAllowedHostHeader('router.attacker.com'), false);
  assert.equal(X.isAllowedHostHeader(''), false);
  assert.equal(X.isSameOrigin('http://a:1', 'a:1'), true);
  assert.equal(X.isSameOrigin('http://a:1', 'a:2'), false);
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
  const rules = filterRules();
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

// ---- Item 12: injection, one payload set per field class, across every mutating endpoint ----
const PAYLOADS = ['x"; /system reboot; "', 'x [/system reboot]', 'x\n/system reboot', '$[/system reboot]', 'x" disabled=no /system reboot "', '*1;/system reboot', '1.2.3.4; /system reboot'];
// Strip quoted strings (with \-escapes); what's left is what RouterOS would execute.
function unquoted(cmd) { return cmd.replace(/"(?:[^"\\]|\\.)*"/g, '""'); }
function quotedParts(cmd) { return cmd.match(/"(?:[^"\\]|\\.)*"/g) || []; }
function assertSafe(cmds, label) {
  for (const c of cmds) {
    assert.ok(!/reboot/.test(unquoted(c)), `${label}: payload reached the command line unquoted:\n${c}`);
    assert.ok(!/[\n\r]/.test(c), `${label}: raw newline in command:\n${c}`);
    for (const q of quotedParts(c)) assert.ok(!/(^|[^\\])\$/.test(q), `${label}: unescaped $ inside a string:\n${c}`);
  }
}

test('item 12: every field class rejects or escapes injection (unit)', () => {
  const X = require('../../server-enhanced.js')._internals;
  const { V } = X;
  const strict = { id: (v) => V.id(v), name: (v) => V.name(v), ipv4: (v) => V.ipv4(v), cidr: (v) => V.cidr(v), addrOrRange: (v) => V.addrOrRange(v),
    port: (v) => V.port(v), portList: (v) => V.portList(v), mac: (v) => V.mac(v), hostname: (v) => V.hostname(v), oneOf: (v) => V.oneOf(v, ['tcp', 'udp'], 'P'),
    duration: (v) => V.duration(v), rate: (v) => V.rate(v), int: (v) => V.int(v, 'N', 1, 10) };
  for (const [cls, fn] of Object.entries(strict)) {
    for (const p of PAYLOADS) assert.throws(() => fn(p), (e) => e.status === 400, `${cls} must reject ${JSON.stringify(p)}`);
  }
  // Classes that accept any text must quote and escape it.
  for (const p of PAYLOADS) {
    for (const out of [V.text(p), V.secret(p.replace(/\n/g, ''))]) {
      assert.ok(out.startsWith('"') && out.endsWith('"'));
      assertSafe([`/x add comment=${out}`], 'text/secret');
    }
  }
  assert.throws(() => V.secret('a\nb'), (e) => e.status === 400);
  // Valid values still pass.
  assert.equal(V.id('*1A'), '*1A'); assert.equal(V.cidr('10.0.0.0/8'), '10.0.0.0/8'); assert.equal(V.portList('80,443,8000-8100'), '80,443,8000-8100');
  assert.equal(V.mac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF'); assert.equal(V.hostname('Example.COM.'), 'example.com'); assert.equal(V.duration('1h30m'), '1h30m');
});

// Endpoint table: each mutating endpoint, a valid body, and which fields to poison.
// (Access control, backups, notifications, terminal and the AI have their own tests.)
const ENDPOINTS = [
  ['/api/ip-addresses/add', { address: '10.9.9.1/24', interface: 'ether5', comment: 'c' }, ['address', 'interface', 'comment']],
  ['/api/access/allowed-ip/add', { address: '10.9.9.0/24', comment: 'c' }, ['address', 'comment']],
  ['/api/access/allowed-ip/remove', { id: '*1', address: '10.9.9.0/24' }, ['id', 'address']],
  ['/api/access/unblock-ip', { id: '*1', address: '203.0.113.9' }, ['id', 'address']],
  ['/api/ip-addresses/remove', { id: '*1', address: '10.9.9.1/24' }, ['id', 'address']],
  ['/api/routes/add', { destination: '10.20.0.0/16', gateway: '192.168.88.254', distance: 5, comment: 'c' }, ['destination', 'gateway', 'distance', 'comment']],
  ['/api/routes/remove', { id: '*1', destination: '10.20.0.0/16' }, ['id', 'destination']],
  ['/api/dns/update', { servers: ['1.1.1.1'] }, []],
  ['/api/nat/add', { chain: 'dstnat', action: 'dst-nat', protocol: 'tcp', dstPort: '8080', toAddresses: '192.168.88.10', toPort: '80', comment: 'c' }, ['chain', 'action', 'protocol', 'dstPort', 'toAddresses', 'toPort', 'inInterface', 'comment', 'srcAddress']],
  ['/api/nat/remove', { id: '*1', action: 'masquerade' }, ['id', 'action']],
  ['/api/dns/static/add', { name: 'printer.lan', address: '192.168.88.20', comment: 'c', ttl: '1d' }, ['name', 'address', 'comment', 'ttl', 'type']],
  ['/api/dns/static/remove', { id: '*1', name: 'printer.lan' }, ['id']],
  ['/api/hotspot/user/add', { username: 'guest1', password: 'pw123456', profile: 'default', comment: 'c' }, ['username', 'password', 'profile', 'comment']],
  ['/api/hotspot/user/remove', { id: '*1', name: 'guest1' }, ['id', 'name']],
  ['/api/interfaces/toggle', { name: 'ether5', disable: false }, ['name']],
  ['/api/interfaces/rename', { name: 'ether5', newName: 'ether5' }, ['name', 'newName']],
  ['/api/interfaces/reset-mac', { name: 'ether5' }, ['name']],
  ['/api/scripts/add', { name: 'test-script', source: ':log info "hi"' }, ['name', 'source', 'policy']],
  ['/api/scripts/remove', { name: 'test-script' }, ['name']],
  ['/api/users/add', { name: 'viewer', password: 'long-password-1', group: 'read', comment: 'c' }, ['name', 'password', 'group', 'comment']],
  ['/api/users/set-password', { name: 'viewer', password: 'long-password-2' }, ['name', 'password']],
  ['/api/users/remove', { name: 'viewer' }, ['name']],
  ['/api/bandwidth/queue/add', { name: 'q1', target: '192.168.88.50', down: '10M', up: '5M' }, ['name', 'target', 'down', 'up', 'priority']],
  ['/api/bandwidth/queue/remove', { name: 'q1' }, ['name']],
  ['/api/vpn/ppp-secret/remove', { name: 'nobody' }, ['name']],
  ['/api/vpn/peer/toggle', { publicKey: 'B'.repeat(42) + 'A=', enabled: false }, ['publicKey', 'enabled']],
  ['/api/vpn/peer/remove', { publicKey: 'B'.repeat(42) + 'A=' }, ['publicKey']],
  ['/api/dhcp/reserve', { mac: 'AA:BB:CC:00:00:02' }, ['mac', 'ip']],
  ['/api/scheduler/add', { name: 'task1', onEvent: ':log info "x"', startTime: '02:00:00', interval: '1d', comment: 'c' }, ['name', 'onEvent', 'startTime', 'interval', 'comment']],
  ['/api/scheduler/toggle', { name: 'task1', disabled: true }, ['name']],
  ['/api/scheduler/remove', { name: 'task1' }, ['name']],
  ['/api/automation/deploy-recipe', { recipeId: 'bandwidth-alert' }, ['recipeId']],
  ['/api/automation/remove-recipe', { recipeId: 'bandwidth-alert' }, ['recipeId']],
  ['/api/network/ping', { host: '1.1.1.1', count: 1, size: 56 }, ['host', 'count', 'size']],
  ['/api/netwatch/add', { host: '9.9.9.9', interval: '30s', downScript: ':log warning "down"', comment: 'c' }, ['host', 'interval', 'upScript', 'downScript', 'comment']],
  ['/api/netwatch/remove', { id: '*1', host: '9.9.9.9' }, ['id', 'host']],
  ['/api/nat/port-forward', { externalPort: 2222, internalIp: '192.168.88.30', internalPort: 22, protocol: 'tcp', comment: 'ssh' }, ['externalPort', 'internalIp', 'internalPort', 'protocol', 'comment', 'wanInterface']],
  ['/api/vlans/add', { name: 'vlan99', vlanId: 99, interface: 'bridge', comment: 'c' }, ['name', 'vlanId', 'interface', 'comment']],
  ['/api/vlans/remove', { name: 'vlan99' }, ['name']],
  ['/api/address-lists/add', { list: 'test-list', address: '10.1.2.3', comment: 'c' }, ['list', 'address', 'comment']],
  ['/api/address-lists/remove', { id: '*1', address: '10.1.2.3' }, ['id', 'address']],
  ['/api/firewall/geo-block', { country: 'xx', block: false }, ['country']],
  ['/api/devices/rename', { mac: 'AA:BB:CC:00:00:02', name: 'TV' }, ['mac', 'name']],
  ['/api/vpn/pptp/user/add', { name: 'u1', password: 'long-password-1' }, ['name', 'password', 'profile']],
  ['/api/vpn/l2tp/user/add', { name: 'u2', password: 'long-password-1' }, ['name', 'password', 'profile']],
];

test('item 12: endpoint table — injection payloads never reach the router as commands', async () => {
  const report = []; const report500 = [];
  for (const [path, good, fields] of ENDPOINTS) {
    for (const field of fields) {
      for (const p of PAYLOADS) {
        const before = router.log.length;
        const r = await j(path, { method: 'POST', body: { ...good, [field]: p } });
        assert.ok(r.status !== 401, `${path} ${field}: session lost`);
        assertSafe(router.log.slice(before), `${path} ${field}=${JSON.stringify(p)} → ${r.status}`);
        report.push(r.status);
        if (r.status === 500) report500.push(`${path} ${field}=${JSON.stringify(p)}: ${r.body && r.body.error}`);
      }
    }
  }
  // Almost every poisoned request is refused outright; the rest were stored escaped.
  const by = report.reduce((m, x) => (m[x] = (m[x] || 0) + 1, m), {});
  assert.ok(by[400] > report.length * 0.6, `status counts ${JSON.stringify(by)}`);
  // A 500 means a poisoned value got as far as the router: there must be none.
  assert.deepEqual(report500, []);
});

test('item 12: removes use internal ids and refuse a stale or different item', async () => {
  const add = await j('/api/ip-addresses/add', { method: 'POST', body: { address: '10.77.0.1/24', interface: 'ether7' } });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  const list = (await j('/api/ip-addresses')).body;
  const row = list.find(a => a.address === '10.77.0.1/24');
  assert.match(row.id, /^\*[0-9A-F]+$/);
  // Same id, different address (list out of date): refused, nothing removed.
  const other = list.find(a => a.id !== row.id);
  const before = router.log.length;
  const wrong = await j('/api/ip-addresses/remove', { method: 'POST', body: { id: other.id, address: row.address } });
  assert.equal(wrong.status, 409);
  assert.ok(!router.log.slice(before).some(c => / remove /.test(c)));
  const ok = await j('/api/ip-addresses/remove', { method: 'POST', body: { id: row.id, address: row.address } });
  assert.equal(ok.status, 200);
  assert.ok(sent(new RegExp(`^/ip address remove \\${row.id}$`)).length === 1);
  assert.equal((await j('/api/ip-addresses/remove', { method: 'POST', body: { id: row.id, address: row.address } })).status, 409, 'already gone');
  assert.equal(sent(/numbers=/).length, 0, 'no console item numbers are ever sent');
});

test('item 12: lockout guards on users and the management interface', async () => {
  assert.equal((await j('/api/users/remove', { method: 'POST', body: { name: 'admin' } })).status, 409, 'own account');
  const r = await j('/api/interfaces/toggle', { method: 'POST', body: { name: 'bridge', disable: true } });
  // The mock router's LAN address lives on "bridge"; XploBox is connected to 127.0.0.1 here,
  // so the guard can't know: either refused (409) or done; never a crash.
  assert.ok([200, 409].includes(r.status));
});

test('item 12: simple queue limits are upload/download in RouterOS order; burst above the limit', async () => {
  const r = await j('/api/bandwidth/queue/add', { method: 'POST', body: { name: 'kid-tablet', target: '192.168.88.77', down: '20M', up: '4M', burst: true, pcq: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cmd = sent(/^\/queue simple add name="kid-tablet"/).pop();
  assert.match(cmd, /max-limit=4M\/20M/);
  assert.match(cmd, /burst-limit=8M\/40M/);
  assert.match(cmd, /queue=pcq-upload-default\/pcq-download-default/);
  const q = (await j('/api/bandwidth/queues')).body;
  const row = (Array.isArray(q) ? q : q.queues || []).find(x => x.name === 'kid-tablet');
  if (row) { assert.equal(row.down, '20M'); assert.equal(row.up, '4M'); }
  await j('/api/bandwidth/queue/remove', { method: 'POST', body: { name: 'kid-tablet' } });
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
  const filter = filterRules();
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

test('item 13: router refusals are reported, never "success"', async () => {
  // torrent blocking used to ignore every refused filter rule
  router.failOn.push(/p2p=all-p2p/);
  let r = await j('/api/firewall/service/toggle', { method: 'POST', body: { serviceId: 'torrents', block: true, blockMethod: 'layer7' } });
  router.failOn.length = 0;
  assert.equal(r.status, 500, JSON.stringify(r.body));
  assert.match(r.body.error, /partial changes were removed/);
  assert.equal(router.config['/ip firewall filter'].filter(e => e.comment === 'xplobox-svc-torrents').length, 0);
  // un-pausing a device: a refused remove is an error, not "paused: false"
  router.failOn.push(/filter remove \[find comment="xplobox-pause-/);
  r = await j('/api/devices/pause', { method: 'POST', body: { mac: 'aa:bb:cc:00:00:01', paused: false } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  // block-domain: router refusal is a router error, with the router's line
  router.failOn.push(/dns static add name="refused.example"/);
  r = await j('/api/firewall/block-domain', { method: 'POST', body: { domain: 'refused.example' } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.match(r.body.error, /injected test failure/);
});

test('item 14: access control keeps XploBox reachable and puts rules first', async () => {
  const cfg = (m) => router.config[m];
  // start from a clean allowed list (the injection table above adds entries)
  router.config['/ip firewall address-list'] = cfg('/ip firewall address-list').filter(e => e.list !== 'allowed_ips');
  const before = cfg('/ip firewall filter').length;
  let st = (await j('/api/access/status')).body;
  assert.equal(st.ownAddress, '127.0.0.1');            // the address the mock router sees us on
  assert.equal(st.ownAddressAllowed, false);
  const ports = [22, 8291];
  // typed confirmation is required
  let r = await j('/api/access/apply', { method: 'POST', body: { ports, confirm: 'yes' } });
  assert.equal(r.status, 400);
  // empty allowed list → refused, nothing sent
  router.log.length = 0;
  r = await j('/api/access/apply', { method: 'POST', body: { ports, confirm: 'RESTRICT' } });
  assert.equal(r.status, 409);
  assert.equal(sent(/filter add|scheduler add/).length, 0);
  // allowed list without our own address → refused
  assert.equal((await j('/api/access/allowed-ip/add', { method: 'POST', body: { address: '10.77.0.0/24', comment: 'office' } })).status, 200);
  r = await j('/api/access/apply', { method: 'POST', body: { ports, confirm: 'RESTRICT' } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /127\.0\.0\.1/);
  // bad input never reaches the router
  for (const address of ['1.2.3.4 ; /system reboot', 'evil"', '999.1.1.1']) {
    assert.equal((await j('/api/access/allowed-ip/add', { method: 'POST', body: { address } })).status, 400);
  }
  // a range that covers us counts
  assert.equal((await j('/api/access/allowed-ip/add', { method: 'POST', body: { address: '127.0.0.1-127.0.0.5' } })).status, 200);
  st = (await j('/api/access/status')).body;
  assert.equal(st.ownAddressAllowed, true);
  router.log.length = 0;
  r = await j('/api/access/apply', { method: 'POST', body: { ports, bruteForce: true, confirm: 'RESTRICT' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // every rule is placed before the router's existing first rule, by internal id
  const adds = sent(/^\/ip firewall filter add /);
  assert.ok(adds.length >= 4);
  for (const c of adds) assert.match(c, / place-before=\*[0-9A-F]+$/);
  assert.equal(sent(/numbers=/).length, 0);
  const ours = cfg('/ip firewall filter').filter(f => /^xplobox-(access|brute)/.test(f.comment || ''));
  assert.equal(filterRules().indexOf(ours[0]), 0, 'rules are at the top of the filter table');
  assert.deepEqual(ours.slice(0, 2).map(f => f.comment), ['xplobox-access-allow-Winbox', 'xplobox-access-drop-Winbox']);
  // brute-force rules only on login ports that stay open (API, API-SSL), staged lists, never on allowed addresses
  assert.ok(ours.some(f => f.comment === 'xplobox-brute-stage1-API' && f['src-address-list'] === '!allowed_ips'));
  assert.equal(ours.filter(f => /brute.*(SSH|Winbox|HTTP)/.test(f.comment)).length, 0);
  // the undo timer was set and then cancelled
  assert.ok(sent(/scheduler add name=xplobox-access-undo/).length);
  assert.equal(router.config['/system scheduler'].filter(t => t.name === 'xplobox-access-undo').length, 0);
  assert.equal(cfg('/ip firewall filter').length, before + ours.length);

  // removing the entry that covers us is refused while active; so is the last entry
  st = (await j('/api/access/status')).body;
  assert.equal(st.active, true);
  const mine = st.allowedIps.find(e => e.ownAddress);
  const office = st.allowedIps.find(e => e.address === '10.77.0.0/24');
  r = await j('/api/access/allowed-ip/remove', { method: 'POST', body: { id: mine.id, address: mine.address } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /cut this session off/);
  assert.equal((await j('/api/access/allowed-ip/remove', { method: 'POST', body: { id: office.id, address: office.address } })).status, 200);
  r = await j('/api/access/allowed-ip/remove', { method: 'POST', body: { id: mine.id, address: mine.address } });
  assert.equal(r.status, 409);
  // stale id → 409 and nothing removed
  r = await j('/api/access/allowed-ip/remove', { method: 'POST', body: { id: mine.id, address: '10.1.1.1' } });
  assert.equal(r.status, 409);

  // lost contact after applying → honest error, undo timer left in place
  router.failOn.push(/^:put "xplobox-alive"$/);
  r = await j('/api/access/apply', { method: 'POST', body: { ports, confirm: 'RESTRICT' } });
  router.failOn.length = 0;
  assert.equal(r.status, 502);
  assert.equal(router.config['/system scheduler'].filter(t => t.name === 'xplobox-access-undo').length, 1);

  // a refused rule rolls everything back
  router.failOn.push(/dst-port=8291 action=drop/);
  r = await j('/api/access/apply', { method: 'POST', body: { ports, confirm: 'RESTRICT' } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.match(r.body.error, /partial changes were removed/);
  assert.equal(cfg('/ip firewall filter').filter(f => /^xplobox-(access|brute)/.test(f.comment || '')).length, 0);
  assert.equal(router.config['/system scheduler'].filter(t => t.name === 'xplobox-access-undo').length, 0);

  // unblock by id + address; turn off; then the last address can go
  cfg('/ip firewall address-list').push({ list: 'xplobox-blocked', address: '203.0.113.9', timeout: '23h' });
  const blocked = (await j('/api/access/status')).body.blockedIps.find(b => b.address === '203.0.113.9');
  assert.equal((await j('/api/access/unblock-ip', { method: 'POST', body: { id: blocked.id, address: '203.0.113.9' } })).status, 200);
  assert.equal(cfg('/ip firewall address-list').filter(e => e.address === '203.0.113.9').length, 0);
  assert.equal((await j('/api/access/remove', { method: 'POST' })).status, 200);
  assert.equal((await j('/api/access/allowed-ip/remove', { method: 'POST', body: { id: mine.id, address: mine.address } })).status, 200);
  assert.equal(cfg('/ip firewall address-list').filter(e => e.list === 'allowed_ips').length, 0);
});

test('item 15: notification settings — admin only, no SSRF, bounded, honest errors', async () => {
  const { _internals: I } = require('../../server-enhanced.js');
  const http = require('http');
  const save = (body, session) => j('/api/notifications/settings', { method: 'POST', body, session });
  const base15 = { type: 'webhook', thresholds: { cpu: 90, memory: 95 }, events: { cpuHigh: true } };
  // SSRF: refused when saved
  for (const url of ['http://127.0.0.1:9/x', 'http://localhost/x', 'http://LOCALHOST./x', 'http://a.localhost/x', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://0.0.0.0/', 'ftp://example.com/', 'http://u:p@example.com/', 'not a url']) {
    const r = await save({ ...base15, webhook: { url } });
    assert.equal(r.status, 400, url);
  }
  // …and on every send, after DNS: a name that resolves to this computer is refused, no request made
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.statusCode = srv.code || 200; res.end('ok'); });
  await new Promise(r => srv.listen(0, '0.0.0.0', r));
  const port = srv.address().port;
  await assert.rejects(I.httpPost(`http://localhost:${port}/`, '{}'), /refusing to send to this computer/);
  assert.equal(hits, 0);
  // thresholds and telegram fields are bounded
  assert.equal((await save({ ...base15, webhook: { url: 'https://hooks.example.com/x' }, thresholds: { cpu: 5, memory: 95 } })).status, 400);
  assert.equal((await save({ ...base15, webhook: { url: 'https://hooks.example.com/x' }, thresholds: { cpu: 90, memory: 900 } })).status, 400);
  assert.equal((await save({ type: 'telegram', telegram: { token: 'nope', chatId: '1' } })).status, 400);
  assert.equal((await save({ type: 'telegram', telegram: { token: '123456789:' + 'A'.repeat(35), chatId: '1; rm' } })).status, 400);
  // a LAN webhook (private address) is allowed; the saved URL is masked on read and kept when sent back masked
  const lan = Object.values(os.networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address;
  if (lan) {
    const url = `http://${lan}:${port}/hook/SECRET123`;
    assert.equal((await save({ ...base15, webhook: { url } })).status, 200);
    const got = (await j('/api/notifications/settings')).body;
    assert.equal(got.canEdit, true);
    assert.equal(got.webhook.url, `http://${lan}:${port}/…`);
    assert.ok(!JSON.stringify(got).includes('SECRET123'));
    assert.equal((await save({ ...base15, webhook: { url: got.webhook.url } })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(DATA, 'notif-config.json'), 'utf8')).webhook.url, url);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(DATA, 'notif-config.json')).mode & 0o777, 0o600); // Windows: rights come from the user's folder
    // test send: 2xx → success; 500 → 502 with no secret in the message
    assert.equal((await j('/api/notifications/test', { method: 'POST' })).status, 200);
    srv.code = 500;
    const bad = await j('/api/notifications/test', { method: 'POST' });
    assert.equal(bad.status, 502);
    assert.match(bad.body.error, /HTTP 500/);
    assert.ok(!bad.body.error.includes('SECRET123'));
  }
  srv.close();
  // a save that can't be written is an error, not "success"
  const file = path.join(DATA, 'notif-config.json');
  if (fs.existsSync(file)) fs.renameSync(file, file + '.bak');
  fs.mkdirSync(file);
  const r = await save({ type: 'none', thresholds: { cpu: 90, memory: 95 } });
  fs.rmdirSync(file);
  if (fs.existsSync(file + '.bak')) fs.renameSync(file + '.bak', file);
  assert.equal(r.status, 500);
  assert.match(r.body.error, /Could not save/);
  // a router user without full rights can read but not change or test
  router.config['/user'][0].group = 'read';
  const other = (await login()).body.sessionId;
  try {
    assert.equal((await j('/api/notifications/settings', { session: other })).body.canEdit, false);
    assert.equal((await save({ type: 'none' }, other)).status, 403);
    assert.equal((await j('/api/notifications/test', { method: 'POST', session: other })).status, 403);
  } finally { router.config['/user'][0].group = 'full'; }
  await j('/api/logout', { method: 'POST', session: other });
});

test('item 16: backups — encrypted by default, unique, downloadable, restore behind confirmation', async () => {
  const files = () => router.config['/file'].filter(f => /\.backup$/.test(f.name));
  // no password and no explicit "unencrypted" → refused, nothing sent
  router.log.length = 0;
  assert.equal((await j('/api/backup/create', { method: 'POST', body: {} })).status, 400);
  assert.equal((await j('/api/backup/create', { method: 'POST', body: { password: 'short' } })).status, 400);
  assert.equal(sent(/backup save/).length, 0);
  // bad names never reach the router
  for (const name of ['a b', '"x', '../x', 'x;/system reboot']) {
    assert.equal((await j('/api/backup/create', { method: 'POST', body: { name, password: 'correct horse' } })).status, 400, name);
  }
  // encrypted with the given password; password is quoted+escaped
  let r = await j('/api/backup/create', { method: 'POST', body: { name: 'office-1', password: 'pa"ss $word' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.encrypted, true);
  assert.deepEqual(sent(/backup save/), ['/system backup save name="office-1" password="pa\\"ss \\$word"']);
  assert.equal(sent(/dont-encrypt/).length, 0);
  assert.ok(files().find(f => f.name === 'office-1.backup')._password); // mock keeps the escaped form
  // same name again → 409 unless overwrite
  assert.equal((await j('/api/backup/create', { method: 'POST', body: { name: 'office-1', password: 'another one' } })).status, 409);
  // explicit unencrypted backup is allowed and labelled
  r = await j('/api/backup/create', { method: 'POST', body: { name: 'plain-1', unencrypted: true } });
  assert.equal(r.status, 200);
  assert.match(r.body.message, /NOT encrypted/);
  // default names are unique per second
  r = await j('/api/backup/create', { method: 'POST', body: { password: 'correct horse' } });
  assert.match(r.body.filename || JSON.stringify(r.body), /^xplobox-\d{8}-\d{6}(-\d+)?\.backup$/);
  const second = await j('/api/backup/create', { method: 'POST', body: { password: 'correct horse' } });
  assert.equal(second.status, 200, 'two backups in the same second get different names');
  assert.notEqual(second.body.filename, r.body.filename);
  // a router refusal is an error, not success
  router.failOn.push(/backup save name="refused"/);
  r = await j('/api/backup/create', { method: 'POST', body: { name: 'refused', password: 'correct horse' } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  // list
  const list = (await j('/api/backups')).body;
  assert.ok(list.some(b => b.filename === 'office-1.backup' && b.kind === 'binary' && b.bytes > 0));
  // download over SFTP, byte for byte
  const dl = await fetch(base + '/api/backup/download?file=office-1.backup', { headers: { 'x-session-id': sid } });
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="office-1.backup"/);
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.ok(buf.equals(files().find(f => f.name === 'office-1.backup')._content));
  assert.equal((await j('/api/backup/download?file=../../etc/passwd')).status, 400);
  assert.equal((await j('/api/backup/download?file=missing.backup')).status, 404);
  // restore: needs the typed word, then the right password; answers the router's y/N prompt
  router.restored.length = 0;
  assert.equal((await j('/api/backup/restore', { method: 'POST', body: { filename: 'office-1.backup', password: 'pa"ss $word', confirm: 'yes' } })).status, 400);
  assert.equal(sent(/backup load/).length, 0);
  r = await j('/api/backup/restore', { method: 'POST', body: { filename: 'office-1.backup', password: 'wrong', confirm: 'RESTORE' } });
  assert.equal(r.status, 500);
  assert.match(r.body.error, /wrong password/);
  assert.ok(!r.body.error.includes('wrong"'));
  r = await j('/api/backup/restore', { method: 'POST', body: { filename: 'office-1.backup', password: 'pa"ss $word', confirm: 'RESTORE' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(router.restored, ['office-1.backup']);
  // automatic safety backup: encrypted with the session's router password, never shown
  const pv = (await j('/api/guest/preview', { method: 'POST', body: { port: 'ether4' } })).body;
  const shown = JSON.stringify(pv);
  assert.ok(shown.includes('password=<your router password>'));
  assert.ok(!shown.includes('password="test"'));
  router.log.length = 0;
  r = await j('/api/health-check/fix', { method: 'POST', body: { id: 'backup' } });
  assert.equal(r.status, 200);
  assert.match(sent(/backup save/)[0], /^\/system backup save name="xplobox-\d{8}-\d{6}(-\d+)?" password="test"$/);
  assert.ok(!JSON.stringify(r.body).includes('"test"'));
});

test('item 17: dashboard data is real — most active devices, one-click state, safe search', async () => {
  router.config['/ip firewall connection'] = [
    { 'src-address': '192.168.88.20:51000', 'dst-address': '142.250.1.1:443', protocol: 'tcp', 'orig-bytes': '120000', 'repl-bytes': '9800000' },
    { 'src-address': '192.168.88.20:51001', 'dst-address': '142.250.1.2:443', protocol: 'tcp', 'orig-bytes': '5000', 'repl-bytes': '200000' },
    { 'src-address': '192.168.88.21:40000', 'dst-address': '52.1.1.1:443', protocol: 'tcp', 'orig-bytes': '1000', 'repl-bytes': '3000' },
  ];
  const tt = (await j('/api/top-talkers')).body;
  assert.equal(tt[0].ip, '192.168.88.20');
  assert.ok(tt[0].host, 'named from the DHCP lease');
  assert.equal(tt[0].connections, 2);
  assert.equal(tt[0].down, 10000000);
  assert.equal(tt[0].up, 125000);
  assert.ok(!tt.some(t => t.ip === '0.0.0.0'), 'no placeholder row');
  // safe search: off → on (entries + DNS foundation) → state from the router → off
  assert.equal((await j('/api/dns/safe-search')).body.enabled, false);
  let r = await j('/api/dns/safe-search', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(router.config['/ip dns static'].filter(e => e.comment === 'xplobox-safesearch').length, 5);
  assert.equal((await j('/api/dns/safe-search')).body.enabled, true);
  r = await j('/api/dns/safe-search', { method: 'POST', body: { enabled: true } });   // again: no duplicates
  assert.equal(router.config['/ip dns static'].filter(e => e.comment === 'xplobox-safesearch').length, 5);
  r = await j('/api/dns/safe-search', { method: 'POST', body: { enabled: false } });
  assert.equal(router.config['/ip dns static'].filter(e => e.comment === 'xplobox-safesearch').length, 0);
  assert.equal((await j('/api/dns/safe-search')).body.enabled, false);
  // a refused entry rolls back
  router.failOn.push(/name="m.youtube.com"/);
  r = await j('/api/dns/safe-search', { method: 'POST', body: { enabled: true } });
  router.failOn.length = 0;
  assert.equal(r.status, 500);
  assert.equal(router.config['/ip dns static'].filter(e => e.comment === 'xplobox-safesearch').length, 0);
  // version comes from package.json
  assert.equal((await j('/api/app-info')).body.version, require('../../package.json').version);
});

test('item 19: recipes — state read from the router, old nf-* items replaced', async () => {
  const sched = () => router.config['/system scheduler'];
  const scripts = () => router.config['/system script'] || (router.config['/system script'] = []);
  // a router set up by an old version
  sched().push({ name: 'nf-log-rotation', 'on-event': 'nf-log-rotation', interval: '7d' });
  scripts().push({ name: 'nf-log-rotation', source: '/log info x' });
  let st = Object.fromEntries((await j('/api/automation/recipes')).body.map(r => [r.id, r]));
  assert.deepEqual(st['log-rotation'], { id: 'log-rotation', deployed: false, legacy: true });
  // deploying replaces the old items with xplobox-* ones
  let r = await j('/api/automation/deploy-recipe', { method: 'POST', body: { recipeId: 'log-rotation' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sched().filter(x => /^nf-/.test(x.name)).length, 0);
  assert.equal(scripts().filter(x => /^nf-/.test(x.name)).length, 0);
  assert.ok(sched().some(x => x.name === 'xplobox-log-rotation'));
  st = Object.fromEntries((await j('/api/automation/recipes')).body.map(r => [r.id, r]));
  assert.deepEqual(st['log-rotation'], { id: 'log-rotation', deployed: true, legacy: false });
  // recipes without a scheduler are detected too (netwatch)
  r = await j('/api/automation/deploy-recipe', { method: 'POST', body: { recipeId: 'wan-health-check' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  st = Object.fromEntries((await j('/api/automation/recipes')).body.map(r => [r.id, r]));
  assert.equal(st['wan-health-check'].deployed, true);
  for (const id of ['log-rotation', 'wan-health-check']) assert.equal((await j('/api/automation/remove-recipe', { method: 'POST', body: { recipeId: id } })).status, 200);
  st = Object.fromEntries((await j('/api/automation/recipes')).body.map(r => [r.id, r]));
  assert.equal(st['log-rotation'].deployed, false);
  assert.equal(st['wan-health-check'].deployed, false);
  // nothing new is ever created with an nf- name
  assert.equal(sent(/ (add|set) name="?nf-/).length, 0);
});

// ---------- Item 22: terminal ----------
const term = (command, extra = {}, session = sid) => j('/api/terminal/exec', { method: 'POST', body: { command, ...extra }, session });
// What the terminal tests try to run. (The live updates add their own prints to router.log.)
const ran = (cmds) => router.log.filter(c => cmds.includes(c)).length;
const mode = (readOnly, session = sid) => j('/api/terminal/mode', { method: 'POST', body: { readOnly }, session });

test('item 22c: prompt data comes from the router; guide risk labels match the safety check', async () => {
  const r = await j('/api/terminal/info');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.username, 'admin');
  assert.ok(r.body.identity && r.body.version);
  assert.equal(r.body.readOnly, true, 'read-only mode is on after login');
  assert.equal(r.body.guide.find(g => g.example === '/system reboot').risk, 'dangerous');
  assert.equal((await j('/api/terminal/info', { session: null })).status, 401);
});

test('item 22a: completion offers live names and never runs the typed text', async () => {
  const c = (input) => j('/api/terminal/complete', { method: 'POST', body: { input } });
  assert.ok((await c('/interface monitor-traffic eth')).body.items.some(i => i.text === 'ether1'));
  assert.ok((await c('/system reb')).body.items.some(i => i.text === 'reboot'));
  await c('/system reboot'); await c('/system reboot ');
  assert.equal(sent(/reb/).length, 0, 'nothing was sent to the router');
  assert.equal((await c(5)).status, 400);
});

test('item 22d: read-only mode blocks changes, disguised or not; turning it off needs a separate step', async () => {
  let r = await term('/system resource print');
  assert.equal(r.status, 200); assert.match(r.body.output, /uptime/);
  const tries = ['/ip dns set servers=9.9.9.9', '/system reboot', '/sys/reb', ':put [/system reboot]', ':put "$[/system reboot]"', '/ip address print; /user remove 0', '/ip address print file=x', ':execute "/system reboot"', '$x', '/unknown thing'];
  for (const cmd of tries) {
    r = await term(cmd);
    assert.equal(r.status, 403, cmd); assert.equal(r.body.readOnly, true);
    // a confirmation flag does not get past read-only mode
    assert.equal((await term(cmd, { confirm: 'x', readOnly: false })).status, 403);
  }
  assert.equal((await term('/ip address print "')).status, 400);
  assert.equal((await term('/password')).status, 400);
  assert.equal((await term('')).status, 400);
  assert.equal(ran([...tries, '/password', '/ip address print "']), 0, 'nothing reached the router');
  assert.equal((await mode('no')).status, 400);
  assert.equal((await mode(false)).body.readOnly, false);
  r = await term('/ip dns set servers=9.9.9.9');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(sent(/^\/ip dns set servers=9\.9\.9\.9$/).length);
  // another login starts in read-only mode
  const other = (await login()).body.sessionId;
  assert.equal((await term('/ip dns set servers=8.8.8.8', {}, other)).status, 403);
  await j('/api/logout', { method: 'POST', session: other });
  await mode(true);
});

test('item 22d: dangerous commands and pasted lines need a one-time confirmation of that exact text', async () => {
  await mode(false);
  let r = await term('/ip route remove 0');
  assert.equal(r.status, 409); assert.equal(r.body.needsConfirm, true);
  assert.match(r.body.effects.join(' '), /internet/);
  const token = r.body.confirmToken;
  assert.equal((await term('/ip route remove 1', { confirm: token })).status, 409, 'token is bound to the command');
  assert.equal((await term('/ip route remove 0', { confirm: token })).status, 409, 'and was used up');
  assert.equal(ran(['/ip route remove 0', '/ip route remove 1']), 0);
  // several lines: all listed, nothing runs first; also when every line is harmless
  const lines = '/ip address print\n/ip dns set servers=1.1.1.1';
  r = await term(lines);
  assert.equal(r.status, 409);
  assert.deepEqual(r.body.lines, [{ text: '/ip address print', risk: 'read' }, { text: '/ip dns set servers=1.1.1.1', risk: 'change' }]);
  assert.equal(ran([lines]), 0);
  await term(lines, { confirm: r.body.confirmToken });
  assert.equal(ran([lines]), 1);
  // switching read-only mode back on cancels a pending confirmation
  r = await term('/system shutdown');
  await mode(true);
  assert.equal((await term('/system shutdown', { confirm: r.body.confirmToken })).status, 403);
  assert.equal(ran(['/system shutdown']), 0);
});

test('item 22d: a refused command is reported as an error; the audit log has it all without secrets', async () => {
  await mode(false);
  router.failOn.push(/^\/ip dns set servers=7/);
  try {
    const r = await term('/ip dns set servers=7.7.7.7');
    assert.equal(r.status, 422); assert.match(r.body.error, /injected test failure/);
  } finally { router.failOn.pop(); }
  const secret = await term('/ppp secret add name=t password="Hunter 2x"');
  assert.equal(secret.body.secret, true);
  await mode(true);
  await term('/system reboot');
  const { entries } = (await j('/api/audit?limit=20')).body;
  assert.equal(entries[0].command, '/system reboot'); assert.equal(entries[0].result, 'blocked');
  assert.ok(entries.some(e => /servers=7\.7\.7\.7/.test(e.command) && e.result === 'failed'));
  assert.ok(entries.some(e => /password=\*\*\*/.test(e.command)));
  const file = fs.readFileSync(path.join(DATA, 'audit.log'), 'utf8');
  assert.ok(!file.includes('Hunter 2x') && !file.includes(sid));
  assert.equal((await j('/api/audit', { session: null })).status, 401);
});

test('item 22c: live output over the WebSocket, Stop, timeout, one command at a time', async () => {
  const WebSocket = require('ws');
  const { TERMINAL_LIMITS } = require('../../server-enhanced.js')._internals;
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const seen = []; const waiters = [];
  ws.on('message', m => { const d = JSON.parse(m); if (d.type !== 'terminal') return; seen.push(d.data); for (const w of [...waiters]) if (w.test(d.data)) { waiters.splice(waiters.indexOf(w), 1); w.res(d.data); } });
  const next = (testFn) => new Promise((res, rej) => { waiters.push({ test: testFn, res }); setTimeout(() => rej(new Error('no such message: ' + JSON.stringify(seen.slice(-3)))), 5000).unref(); });
  const say = (m) => ws.send(JSON.stringify(m));
  await new Promise(r => ws.on('open', r));
  say({ action: 'auth', sessionId: sid });
  // stream, second command refused, stop
  let end = next(e => e.id === 'a' && e.event === 'end');
  const third = next(e => e.id === 'a' && e.event === 'data' && /^ +3 /.test(e.text));
  say({ action: 'terminal-run', id: 'a', command: '/ping 9.9.9.9' });
  await third;
  const busy = next(e => e.id === 'b');
  say({ action: 'terminal-run', id: 'b', command: '/ip address print' });
  assert.equal((await busy).busy, true);
  assert.equal((await term('/ip address print')).status, 409);
  say({ action: 'terminal-stop', id: 'zzz' }); // someone else's id does nothing
  say({ action: 'terminal-stop', id: 'a' });
  assert.equal((await end).reason, 'stopped');
  await new Promise(r => setTimeout(r, 150));
  assert.ok(router.streams.some(s => s.command === '/ping 9.9.9.9'), 'the command ended on the router too');
  const count = seen.length;
  await new Promise(r => setTimeout(r, 150));
  assert.equal(seen.length, count, 'no output after Stop');
  // the server stops a forgotten command by itself
  const keep = TERMINAL_LIMITS.streamMs; TERMINAL_LIMITS.streamMs = 200;
  end = next(e => e.id === 'c' && e.event === 'end');
  say({ action: 'terminal-run', id: 'c', command: '/log print follow-only' });
  assert.equal((await end).reason, 'timeout');
  TERMINAL_LIMITS.streamMs = keep;
  // too much output
  const max = TERMINAL_LIMITS.maxBytes; TERMINAL_LIMITS.maxBytes = 300;
  end = next(e => e.id === 'd' && e.event === 'end');
  say({ action: 'terminal-run', id: 'd', command: '/ping 9.9.9.9' });
  assert.equal((await end).reason, 'output-limit');
  TERMINAL_LIMITS.maxBytes = max;
  // read-only mode holds here as well
  const no = next(e => e.id === 'e');
  say({ action: 'terminal-run', id: 'e', command: '/system reboot' });
  assert.equal((await no).readOnly, true);
  // closing the page stops the command
  const n = router.streams.length;
  say({ action: 'terminal-run', id: 'f', command: '/ping 8.8.8.8' });
  await next(e => e.id === 'f' && e.event === 'data');
  ws.close();
  await new Promise(r => setTimeout(r, 300));
  assert.equal(router.streams.length, n + 1);
  assert.equal((await term('/ip address print')).status, 200, 'the terminal is free again');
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

test('item 18: sessions — absolute expiry, WebSocket closed on logout, password wiped, no commands in errors', async () => {
  const { _internals: I } = require('../../server-enhanced.js');
  const WebSocket = require('ws');
  const wsUrl = base.replace('http', 'ws') + '/ws';
  const openWs = (session) => new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    ws.on('open', () => ws.send(JSON.stringify({ action: 'auth', sessionId: session })));
    ws.on('message', (m) => { if (JSON.parse(m).type === 'auth-ok') res(ws); });
    ws.on('error', rej);
  });
  const closed = (ws) => new Promise(res => ws.on('close', (code, reason) => res({ code, reason: String(reason) })));

  // logout: the live socket is closed with 4001 and the router password is gone from memory
  let r = await login();
  let other = r.body.sessionId;
  assert.ok(r.body.expiresAt > Date.now());
  const routerConn = I.connections.get(other);
  assert.equal(routerConn.config.password, 'test');
  let ws = await openWs(other);
  let c = closed(ws);
  assert.equal((await j('/api/logout', { method: 'POST', session: other })).status, 200);
  assert.equal((await c).code, 4001);
  assert.equal(routerConn.config.password, null, 'router password wiped from memory');

  // absolute expiry: a session older than the maximum is refused even while in use
  r = await login();
  other = r.body.sessionId;
  ws = await openWs(other);
  c = closed(ws);
  I.sessions.get(other).createdAt -= I.SESSION_MAX_MS + 1000;
  assert.equal((await j('/api/wan-status', { session: other })).status, 401);
  const cl = await c;
  assert.equal(cl.code, 4001);
  assert.match(cl.reason, /expired/i);
  assert.equal(I.sessions.has(other), false);
  // a WebSocket can't authenticate with it either
  const late = new WebSocket(wsUrl);
  await new Promise(res => late.on('open', res));
  const lc = closed(late);
  late.send(JSON.stringify({ action: 'auth', sessionId: other }));
  assert.equal((await lc).code, 4001);

  // idle expiry
  r = await login();
  other = r.body.sessionId;
  I.sessions.get(other).lastActivity -= I.SESSION_IDLE_MS + 1000;
  assert.equal((await j('/api/wan-status', { session: other })).status, 401);

  // error messages never contain the command (it can hold a password)
  const src = fs.readFileSync(path.join(__dirname, '../../server-enhanced.js'), 'utf8');
  assert.ok(!/Command timed out: \$\{command\}/.test(src));
});

test('traceroute: hops are read from the real table format, last refresh wins', async () => {
  const table = (ms) => ` # ADDRESS                          LOSS SENT    LAST     AVG    BEST   WORST STD-DEV STATUS\n 1 192.168.88.1                       0%    1   ${ms}ms     0.4     0.4     0.4       0\n 2                                  100%    1 timeout\n 3 1.1.1.1                            0%    1  11.2ms    11.2    11.2    11.2       0\n`;
  router.answers['/tool traceroute address=1.1.1.1 max-hops=20 count=1'] = table('0.9') + table('0.4');
  const r = await j('/api/network/traceroute', { method: 'POST', body: { host: '1.1.1.1' } });
  delete router.answers['/tool traceroute address=1.1.1.1 max-hops=20 count=1'];
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.hops, [{ hop: 1, address: '192.168.88.1', rtt: 0.4 }, { hop: 3, address: '1.1.1.1', rtt: 11.2 }]);
});

test('port forward: the chosen protocol, both protocols, and nothing half done', async () => {
  const nat = () => router.config['/ip firewall nat'], before = [...nat()], body = { externalPort: '51820', internalIp: '192.168.88.5', internalPort: '51820', protocol: 'udp', comment: 'VPN' };
  assert.equal((await j('/api/nat/port-forward', { method: 'POST', body })).status, 200);
  assert.deepEqual([nat().at(-1).protocol, nat().at(-1)['in-interface-list']], ['udp', 'WAN']);
  assert.equal((await j('/api/nat/port-forward', { method: 'POST', body: { ...body, externalPort: 9000, protocol: 'tcp+udp' } })).status, 200);
  assert.deepEqual(nat().slice(-2).map(r => r.protocol), ['tcp', 'udp']);
  router.failOn.push(/nat add .*protocol=udp dst-port=9001/);
  const r = await j('/api/nat/port-forward', { method: 'POST', body: { ...body, externalPort: 9001, protocol: 'tcp+udp' } });
  router.failOn.pop();
  assert.equal(r.status, 500); assert.ok(!nat().some(x => x['dst-port'] === '9001'), 'the first rule is taken back');
  router.config['/ip firewall nat'] = before;
});

test('traffic total counts a packet once: only the internet line', async () => {
  const ifs = router.config['/interface'], old = ifs.map(i => [i['rx-byte'], i['tx-byte']]);
  for (const i of ifs) { i['rx-byte'] = '1 000 000'; i['tx-byte'] = '0'; }
  await j('/api/traffic?range=1m');
  await new Promise(r => setTimeout(r, 1100));
  for (const i of ifs) i['rx-byte'] = '2 024 000';
  const t = (await j('/api/traffic?range=1m')).body;
  assert.ok(t.perIface.ether1.rx.at(-1) > 1000); assert.equal(t.rx.at(-1), t.perIface.ether1.rx.at(-1));
  ifs.forEach((i, k) => { [i['rx-byte'], i['tx-byte']] = old[k]; if (old[k][0] === undefined) { delete i['rx-byte']; delete i['tx-byte']; } });
});

test('services: switched off although the router lists open connections under the same name', async () => {
  const list = router.config['/ip service'], was = structuredClone(list);
  try {
    const telnet = list.find(x => x.name === 'telnet'); delete telnet._flags; list.push({ name: 'telnet', port: '23', _flags: 'Dc', remote: '192.168.88.50:40000' });
    const r = await j('/api/health-check/fix', { method: 'POST', body: { id: 'services' } }); assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(telnet._flags || '', /X/); assert.equal(list.at(-1)._flags, 'Dc', 'the connection itself is left alone');
  } finally { router.config['/ip service'] = was; }
});
