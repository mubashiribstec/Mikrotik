// The HTTP API against a fake RB5009 (test/mock-router.js). Checks what XploBox sends to the router.
const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const { startMockRouter, startMockApi } = require('../mock-router.js');
const os = require('os'); const fs = require('fs'); const path = require('path');
// Router pins (known-routers.json) go to a throwaway folder, never the repo.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xplobox-test-'));
process.env.XPLOBOX_DATA_DIR = DATA;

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
  assert.deepEqual(sent(/peers add/), [`/interface wireguard peers add interface=wireguard1 public-key="${keys.publicKey}" allowed-address=10.0.0.2/32 comment="Ali \\"phone\\""`]);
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
  assert.ok(sent(/^\/ip address add address=10\.0\.0\.1\/24 interface=wireguard1/).length === 1);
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
  // success
  r = await j('/api/wan/apply-lb', { method: 'POST', body });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(tagged('/routing table').length, 2);
  assert.equal(tagged('/tool netwatch').length, 2);
  assert.equal(cfg['/ip dhcp-client'].find(d => d.interface === 'sfp-sfpplus1')['default-route-distance'], '2');
  // remove
  r = await j('/api/wan/remove-lb', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  for (const m of ['/ip route', '/ip firewall mangle', '/tool netwatch', '/routing table']) assert.equal(tagged(m).length, 0, m);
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
