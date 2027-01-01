'use strict';
// Login by MAC address, every screen's data over it, and "Fix access".
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');

process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-mac-'));
process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const { startMockRouter } = require('../mock-router.js');
const { startMockMac, useMockMac } = require('../mock-mac.js');
const { settings } = require('../../lib/mac-telnet.js');
const SOURCE = fs.readFileSync(path.join(__dirname, '../../server-enhanced.js'), 'utf8');
const PC_MAC = '02:00:00:00:00:99';

let I, srv, base, router, mac, pristine, sid, sshSid;
const call = async (p, body, id = sid) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(id ? { 'x-session-id': id } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const macLogin = (extra) => call('/api/login', { host: mac.mac, username: 'admin', password: 'test', connectionType: 'mac', ...extra }, null);
const rows = (menu) => router.config[menu];

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  router = await startMockRouter({ port: 0 }); pristine = structuredClone(router.config);
  mac = await startMockMac(router); useMockMac(settings, mac);
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const ssh = { host: '127.0.0.1', port: router.port, username: 'admin', password: 'test' };
  sshSid = (await call('/api/login', { ...ssh, acceptFingerprint: (await call('/api/login', ssh, null)).body.hostKey.fingerprint }, null)).body.sessionId;
  const r = await macLogin(); assert.equal(r.status, 200, JSON.stringify(r.body)); sid = r.body.sessionId;
  assert.equal(r.body.connectionType, 'mac'); assert.equal(r.body.router, mac.mac);
  assert.match(r.body.warnings.join(), /not encrypted/);
});
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); mac.close(); router.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });
beforeEach(() => { for (const k of Object.keys(router.config)) delete router.config[k]; Object.assign(router.config, structuredClone(pristine)); });

test('login: what is refused and why', async () => {
  for (const host of ['192.168.88.1', '48:A9:8A', '01:00:5E:00:00:01', 'x"; /user']) assert.equal((await macLogin({ host })).status, 400, host);
  const other = await macLogin({ connectionType: 'ssh' }); assert.equal(other.status, 400); assert.match(other.body.error, /MAC address/);
  const wrong = await macLogin({ password: 'nope' }); assert.equal(wrong.status, 401); assert.match(wrong.body.error, /name or password/i);
  const nobody = await macLogin({ host: '48-a9-8a-00-00-77' }); assert.equal(nobody.status, 502); assert.match(nobody.body.error, /No answer from 48:A9:8A:00:00:77.*LAN port/);
  mac.opts.oldLogin = true;
  try {
    assert.match((await macLogin()).body.error, /Old RouterOS/);
    assert.equal((await macLogin({ legacyAlgorithms: true })).status, 200);
  } finally { mac.opts.oldLogin = false; }
});

test('login: the router forgets it halfway, XploBox tries once more by itself', async () => {
  const usual = settings.silentMs; settings.silentMs = 1200; mac.opts.forgetLate = mac.count.started + 1;
  try { const before = mac.count.started, r = await macLogin(); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(mac.count.started, before + 2); assert.equal((await call('/api/interfaces', null, r.body.sessionId)).status, 200); I.endSession(r.body.sessionId); }
  finally { settings.silentMs = usual; mac.opts.forgetLate = 0; }
});

test('every screen shows the same over MAC as over SSH', async () => {
  const paths = [...SOURCE.matchAll(/^app\.get\('(\/api\/[^':]+)'/gm)].map(m => m[1]).filter(p => !/discover|health$|qr$|ai\/|audit|version|stream|problem-report/.test(p));
  assert.ok(paths.length > 30, `${paths.length} routes`);
  const clean = (v) => JSON.stringify(v, (k, x) => /^sessionHost$|^host$|^connectedVia$|time|stamp|uptime|date|^ts$|connection|session|latency|age|rate|bps/i.test(k) ? undefined : x);
  for (const p of paths) {
    const ssh = await call(p, null, sshSid), over = await call(p);
    if (p === '/api/access-repair') { assert.equal(ssh.status, 400); assert.equal(over.status, 200); continue; }
    if (/export/.test(p)) continue;
    if (/^\/api\/(monitor|usage)/.test(p)) { assert.equal(over.status, 409); assert.match(over.body.error, /normal login/); continue; } // nothing is watched over MAC
    assert.equal(over.status, ssh.status, `${p}: ${JSON.stringify(over.body).slice(0, 200)}`);
    assert.equal(clean(over.body), clean(ssh.body), p);
  }
});

test('changes, terminal and what needs SSH', async () => {
  assert.equal((await call('/api/ip-addresses/add', { address: '10.7.0.1/24', interface: 'ether3' })).status, 200);
  assert.ok(rows('/ip address').some(a => a.address === '10.7.0.1/24'));
  assert.equal((await call('/api/interfaces/toggle', { name: 'bridge', disable: true })).status, 409); // carries this connection
  assert.equal((await call('/api/ip-addresses/add', { address: '999.1.1.1/24', interface: 'ether3' })).status, 400);
  const t = await call('/api/terminal/exec', { command: '/ip address print' }); assert.equal(t.status, 200); assert.match(JSON.stringify(t.body), /192\.168\.88\.1/);
  assert.equal((await call('/api/terminal/mode', { readOnly: false })).status, 200);
  const bad = await call('/api/terminal/exec', { command: '/bad thing' }); assert.match(JSON.stringify(bad.body), /bad command name/);
  const exp = await call('/api/config/export'); assert.equal(exp.status, 409); assert.match(exp.body.error, /SSH/);
  assert.equal((await call('/api/config/snapshot', {})).status, 409);
  const plan = await call('/api/setup/preview', {}); assert.ok(!JSON.stringify(plan.body).includes('your router password'));
  const n = mac.log.length;
  assert.equal((await call('/api/health-check/fix', { id: 'backup' })).status, 200);
  assert.ok(mac.log.slice(n).some(c => /^\/system backup save name="xplobox-/.test(c) && !/password/.test(c)), mac.log.slice(n).join());
  assert.ok(!mac.typed.join('\n').includes('password="test"'), 'the login password never travels over MAC');
});

test('a running ping in the terminal does not hold up the other screens', async () => {
  const conn = I.connections.get(sid);
  let seen = ''; let closed = false;
  const live = await conn.startStream('/ping 1.1.1.1', { onData: d => { seen += d; }, onClose: () => { closed = true; } });
  const t = Date.now();
  assert.equal((await call('/api/interfaces')).status, 200); assert.ok(Date.now() - t < 3000);
  while (seen.split('\n').length < 3) await new Promise(r => setTimeout(r, 20));
  assert.equal(closed, false);
  live.stop(); while (!closed) await new Promise(r => setTimeout(r, 20));
  assert.equal(conn.live.size, 0); assert.equal(conn.isConnected, true);
});

test('Fix access: address, SSH and firewall; only adds, and proves that SSH answers', async () => {
  const pc = (address, netmask) => useMockMac(settings, mac, { address, netmask });
  const relogin = async () => { const r = await macLogin(); assert.equal(r.status, 200, JSON.stringify(r.body)); sid = r.body.sessionId; };
  try {
    // No address, SSH off. Somebody else's open connection has the same name in the list (RouterOS 7.25).
    router.config['/ip address'] = []; rows('/ip service').push({ name: 'ssh', port: '22', _flags: 'Dc', local: '192.168.88.1', remote: '192.168.88.50:41516' });
    Object.assign(rows('/ip service').find(s => s.name === 'ssh'), { _flags: 'X', port: String(router.port) });
    pc('127.0.0.9', '255.255.255.0'); await relogin();
    let s = (await call('/api/access-repair')).body;
    assert.equal(s.reachAt, null); assert.equal(s.ssh.on, false); assert.equal(s.iface, 'bridge'); assert.equal(s.suggested, '127.0.0.250/24'); assert.equal(s.pc.mac, PC_MAC);
    assert.ok(!s.interfaces.includes('ether1'), 'never the internet port');
    for (const [address, status] of [['8.8.8.8/24', 400], ['10.0.0.0/24', 400], ['10.0.0.1', 400], ['x"; /user add', 400]]) assert.equal((await call('/api/access-repair/preview', { addAddress: true, address, interface: 'bridge' })).status, status, address);
    assert.equal((await call('/api/access-repair/preview', { addAddress: true, address: '10.0.0.1/24', interface: 'ether1' })).status, 400);
    const before = structuredClone(rows('/ip firewall filter'));
    const want = { addAddress: true, address: '192.168.77.1/24', interface: 'bridge', ssh: true, allow: true };
    const p = (await call('/api/access-repair/preview', want)).body; assert.equal(p.steps.length, 3); assert.equal(rows('/ip address').length, 0);
    // The router refuses: an error, never "done". And text that tries to break out never gets there.
    router.failOn.push(/ add | set /);
    try { const no = await call('/api/access-repair/apply', want); assert.notEqual(no.status, 200); assert.match(no.body.error, /injected/); } finally { router.failOn.length = 0; }
    for (const evil of ['bridge"; /user add name=evil', 'bridge] /user add', { a: 1 }]) assert.equal((await call('/api/access-repair/apply', { ...want, interface: evil })).status, 400);
    const a = await call('/api/access-repair/apply', want); assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.sshAnswers, false); // not in this computer's network: say so
    assert.equal(rows('/ip address')[0].address, '192.168.77.1/24');
    assert.equal((await call('/api/access-repair/apply', want)).status, 409); // already used
    const f = rows('/ip firewall filter'), at = f.findIndex(r => r.comment === 'xplobox-repair');
    assert.equal(f[at]['src-mac-address'], PC_MAC); assert.equal(f.findIndex(r => !/D/.test(r._flags || '')), at, 'before every other rule');
    assert.deepEqual(f.filter((_, i) => i !== at).map(r => r.comment), before.map(r => r.comment));
    // Same network, SSH limited to somebody else.
    router.config['/ip address'] = [{ address: '127.0.0.1/24', interface: 'bridge' }];
    Object.assign(rows('/ip service').find(x => x.name === 'ssh'), { address: '10.5.5.0/24' });
    s = (await call('/api/access-repair')).body; assert.equal(s.reachAt, '127.0.0.1'); assert.equal(s.ssh.allowsPc, false); assert.equal(s.firewall.allowed, true);
    const b = await call('/api/access-repair/apply', { ssh: true, allow: true }); assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(rows('/ip service').find(x => x.name === 'ssh').address, '10.5.5.0/24,127.0.0.9/32');
    assert.equal(b.body.sshAnswers, true);
    assert.equal(rows('/ip firewall filter').filter(r => r.comment === 'xplobox-repair').length, 1);
    assert.equal((await call('/api/access-repair/remove-rule', {})).status, 200);
    assert.deepEqual(rows('/ip firewall filter').map(r => r.comment), before.map(r => r.comment));
  } finally { pc('127.0.0.1', '255.0.0.0'); await relogin(); }
});

test('Find my MikroTik lists a router without an address', async () => {
  const tlv = (t, v) => { const h = Buffer.alloc(4); h.writeUInt16BE(t); h.writeUInt16BE(v.length, 2); return Buffer.concat([h, v]); };
  const hello = (m, name, ip) => Buffer.concat([Buffer.alloc(4), tlv(1, Buffer.from(m.replace(/:/g, ''), 'hex')), tlv(5, Buffer.from(name)), ...(ip ? [tlv(17, Buffer.from(ip.split('.').map(Number)))] : [])]);
  const s = dgram.createSocket('udp4');
  const found = I.discoverRouters(700);
  await new Promise(r => setTimeout(r, 150));
  s.send(hello('48:A9:8A:00:00:01', 'New', '0.0.0.0'), 5678, '127.0.0.1'); s.send(hello('48:A9:8A:00:00:02', 'Office', '10.1.1.1'), 5678, '127.0.0.1');
  const list = await found; s.close();
  assert.deepEqual(list.map(d => [d.identity, d.mac, d.ip]).sort(), [['New', '48:A9:8A:00:00:01', ''], ['Office', '48:A9:8A:00:00:02', '10.1.1.1']]);
});
