'use strict';
// One click with a check before it: risks (428), changes that are kept by themselves, one-click undo.
const os = require('os'), fs = require('fs'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-safe-'));
process.env.XPLOBOX_API_RATE_LIMIT = '1000000'; process.env.XPLOBOX_MONITOR_MS = 'off'; process.env.XPLOBOX_UNDO_TEST_S = '0.4';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startMockRouter, startMockApi } = require('../mock-router.js');

let I, router, srv, base, sid;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 6000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; assert.ok(Date.now() < end, `waited for: ${what}`); await sleep(30); } };
// Like the page: asks for the check and for safe undo. accept: the risks the person has seen.
const call = async (p, body, { id = sid, accept, plain } = {}) => {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-session-id': id, ...(plain ? {} : { 'x-check': '1', 'x-safe-undo': '1' }), ...(accept ? { 'x-accept-risk': accept.join() } : {}) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json(), undoId: r.headers.get('x-undo-id') };
};
const login = async (extra = {}) => {
  const go = (b) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ host: '127.0.0.1', port: router.port, username: 'admin', password: 'test', ...extra, ...b }) }).then(r => r.json());
  const a = await go(); return a.sessionId || (await go({ acceptFingerprint: a.hostKey.fingerprint })).sessionId;
};
const rows = (m) => router.config[m];
const timer = () => rows('/system scheduler').find(r => r.name === 'xplobox-undo');
const clean = () => JSON.stringify(Object.fromEntries(Object.entries(router.config).filter(([k]) => !/^_|^\/(file|log)$/.test(k)).sort((a, b) => (a[0] < b[0] ? -1 : 1))), (k, v) => (k === '_flags' ? undefined : v));
const risks = (r) => r.body.check.risks.map(x => x.id);

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  router = await startMockRouter({ port: 0 });
  // The mock listens on 127.0.0.1: this makes it an address of the router, with us on the bridge.
  rows('/ip address').push({ address: '127.0.0.1/8', interface: 'bridge' });
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  sid = await login(); assert.ok(sid);
});
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); router.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

test('a safe change is one click; a risky one is asked once, with nothing sent before', async () => {
  const start = clean(), log = () => router.log.filter(c => !/ print|:put|^\/ping/.test(c)).length;
  let r = await call('/api/ip-addresses/add', { address: '10.60.0.1/24', interface: 'bridge' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.canUndo.label, 'Address added'); assert.equal(r.body.canUndo.name, '10.60.0.1/24');
  await until('kept by itself', async () => !timer()); assert.equal((await call('/api/undo')).body.last.auto, true);
  const mine = rows('/ip address').findIndex(a => a.address === '127.0.0.1/8'), id = router.idOf(rows('/ip address')[mine]);
  const sent = log(); r = await call('/api/ip-addresses/remove', { id, address: '127.0.0.1/8' });
  assert.equal(r.status, 428); assert.deepEqual(risks(r), ['cut-address']); assert.equal(r.body.check.wayBack, 'router'); assert.match(r.body.error, /Not done yet: You reach the router/); assert.equal(log(), sent, 'only read');
  assert.equal((await call('/api/ip-addresses/remove', { id, address: '127.0.0.1/8' }, { accept: ['devices'] })).status, 428, 'another risk than the one accepted');
  assert.ok(!(await call('/api/changes')).body.entries.some(e => e.path === '/api/ip-addresses/remove'), 'a question is not a change');
  r = await call('/api/ip-addresses/remove', { id, address: '127.0.0.1/8' }, { accept: ['cut-address'] }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(timer());
  router.fire('xplobox-undo'); await call('/api/undo'); assert.ok(rows('/ip address').some(a => a.address === '127.0.0.1/8'));
  // a program that doesn't ask for the check works as before
  assert.equal((await call('/api/masquerade/toggle', { enabled: false }, { plain: true })).status, 200); assert.ok(!timer()); assert.equal((await call('/api/masquerade/toggle', { enabled: true }, { plain: true })).status, 200);
  assert.equal((await call('/api/ip-addresses/remove', { id: router.idOf(rows('/ip address').find(a => a.address === '10.60.0.1/24')), address: '10.60.0.1/24' }, { plain: true })).status, 200);
  assert.equal(clean(), start);
});

test('a change that breaks the internet is not kept; the router takes it back', async () => {
  let r = await call('/api/routes/add', { destination: '10.61.0.0/24', gateway: '192.168.88.9' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  router.config._dead = ['1.1.1.1', '8.8.8.8'];
  const p = await until('problem seen', async () => { const s = (await call('/api/undo')).body.pending; return s && s.problem === 'internet' && s; }); assert.equal(p.label, 'Route added');
  await sleep(700); assert.ok(timer(), 'still waiting'); router.fire('xplobox-undo'); r = await call('/api/undo'); await sleep(200); r = await call('/api/undo');
  assert.ok(!rows('/ip route').some(x => x['dst-address'] === '10.61.0.0/24')); router.config._dead = [];
  // it recovers: kept after all
  await call('/api/routes/add', { destination: '10.61.0.0/24', gateway: '192.168.88.9' }); router.config._dead = ['1.1.1.1', '8.8.8.8']; await until('problem', async () => (await call('/api/undo')).body.pending?.problem); router.config._dead = [];
  await until('kept', async () => !timer()); assert.ok(rows('/ip route').some(x => x['dst-address'] === '10.61.0.0/24')); rows('/ip route').pop();
  // the internet was already down before: not the fault of this change
  router.config._dead = ['1.1.1.1', '8.8.8.8']; await call('/api/routes/add', { destination: '10.62.0.0/24', gateway: '192.168.88.9' }); await until('kept', async () => !timer()); router.config._dead = []; rows('/ip route').pop();
  // the person accepted that the internet stops
  r = await call('/api/masquerade/toggle', { enabled: false }); assert.equal(r.status, 428); assert.deepEqual(risks(r), ['net-sharing']);
  assert.equal((await call('/api/masquerade/toggle', { enabled: false }, { accept: ['net-sharing'] })).status, 200); router.config._dead = ['1.1.1.1', '8.8.8.8']; await until('kept', async () => !timer()); router.config._dead = [];
  const last = (await call('/api/undo')).body.recent[0]; assert.equal(last.label, 'Internet sharing switched off'); assert.equal((await call('/api/undo/last', { id: last.id })).status, 200); assert.ok(!(rows('/ip firewall nat')[0]._flags || '').includes('X'));
});

test('undo with one click: removed things come back as they were', async () => {
  rows('/ip dns static').push({ name: 'nas.lan', address: '192.168.88.7', ttl: '1d', comment: 'the "NAS"' });
  rows('/queue simple').push({ name: 'TV', target: '192.168.88.21/32', 'max-limit': '5M/20M', priority: '8/8' }, { name: 'last', target: '192.168.88.0/24', 'max-limit': '50M/50M' });
  rows('/system script').push({ name: 'hello', source: ':log info "a $x b"\r\n:put 1', policy: 'read,write' });
  rows('/system scheduler').push({ name: 'nightly', 'on-event': 'hello; :put "x = 1"', interval: '1d', 'start-time': '03:00:00' });
  rows('/tool netwatch').push({ host: '192.168.88.9', interval: '10s', 'up-script': ':log info "it is up"', 'down-script': '' });
  rows('/ppp secret').push({ name: 'ali', password: 'pa ss"1', service: 'l2tp', profile: 'default' });
  rows('/ip hotspot user').push({ name: 'guest1', password: 'abc', profile: 'default' });
  rows('/interface').push({ name: 'wg', type: 'wg', _flags: 'R' }); rows('/interface wireguard').push({ name: 'wg' });
  rows('/interface wireguard peers').push({ interface: 'wg', 'public-key': `${'A'.repeat(43)}=`, 'allowed-address': '10.9.0.2/32', comment: 'phone' });
  rows('/ip firewall address-list').push({ list: 'mine', address: '192.168.88.0/24', comment: 'home' });
  const start = JSON.parse(clean()), idOf = (m, k, v) => router.idOf(rows(m).find(r => r[k] === v));
  for (const [p, body] of [
    ['/api/dns/static/remove', { id: idOf('/ip dns static', 'name', 'nas.lan'), name: 'nas.lan' }], ['/api/bandwidth/queue/remove', { name: 'TV' }], ['/api/scripts/remove', { name: 'hello' }], ['/api/scheduler/remove', { name: 'nightly' }], ['/api/netwatch/remove', { id: idOf('/tool netwatch', 'host', '192.168.88.9'), host: '192.168.88.9' }],
    ['/api/vpn/ppp-secret/remove', { name: 'ali' }], ['/api/hotspot/user/remove', { id: idOf('/ip hotspot user', 'name', 'guest1'), name: 'guest1' }], ['/api/vpn/peer/remove', { publicKey: `${'A'.repeat(43)}=` }], ['/api/vpn/peer/toggle', { publicKey: `${'A'.repeat(43)}=`, enabled: false }],
    ['/api/address-lists/remove', { id: idOf('/ip firewall address-list', 'list', 'mine'), address: '192.168.88.0/24' }], ['/api/scripts/add', { name: 'hello', source: ':put 2' }], ['/api/nat/port-forward', { externalPort: 8080, internalIp: '192.168.88.21', protocol: 'tcp+udp' }], ['/api/scheduler/toggle', { name: 'nightly', disabled: true }],
  ]) {
    const r = await call(p, body); assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.body)}`); assert.ok(r.undoId, p); assert.ok(!timer(), `${p}: no timer for something harmless`);
    assert.notDeepEqual(JSON.parse(clean()), start, p);
    const u = await call('/api/undo/last', { id: r.undoId }); assert.equal(u.status, 200, `${p}: ${JSON.stringify(u.body)}`);
    const now = JSON.parse(clean()); for (const m of Object.keys(start)) if (Array.isArray(start[m])) { const s = (l) => l.map(x => JSON.stringify(Object.entries(x).filter(([k, v]) => v !== '' && v !== 'no' && !(k === 'policy' && m === '/system scheduler')).sort())).sort(); assert.deepEqual(s(now[m] || []), s(start[m]), `${p}: ${m}`); }
    assert.equal((await call('/api/undo/last', { id: r.undoId })).status, 409, 'only once');
  }
  assert.equal(rows('/queue simple')[0].name, 'TV', 'back in its old place');
  // a new route: gone after one click, and a route to the same place through another gateway stays
  rows('/ip route').push({ 'dst-address': '10.67.0.0/24', gateway: '192.168.88.8' }); const way = { destination: '10.67.0.0/24', gateway: '192.168.88.9' }, left = () => rows('/ip route').filter(x => x['dst-address'] === way.destination).map(x => x.gateway);
  let n = await call('/api/routes/add', way); assert.equal(left().length, 2); assert.equal((await call('/api/undo/last', { id: n.undoId })).status, 200); assert.deepEqual(left(), ['192.168.88.8']);
  // somebody removed it in WinBox meanwhile: never "Undone" when nothing happened
  n = await call('/api/routes/add', way); rows('/ip route').pop(); let gone = await call('/api/undo/last', { id: n.undoId }); assert.equal(gone.status, 409); assert.match(gone.body.error, /Nothing was undone/); rows('/ip route').pop();
  n = await call('/api/ip-addresses/add', { address: '10.67.0.1/24', interface: 'ether3' }, { accept: ['bridge-port'] }); rows('/ip address').pop(); gone = await call('/api/undo/last', { id: n.undoId }); assert.equal(gone.status, 409); assert.match(gone.body.error, /Nothing was undone/); await until('nothing waits', async () => !timer());
  // the newest RouterOS prints every DNS server on its own line: all of them come back
  const dns = structuredClone(router.config._dns); router.config._dns = { servers: '9.9.9.9,8.8.8.8', 'allow-remote-requests': 'yes' }; router.config._listLines = true;
  assert.deepEqual((await call('/api/dns')).body.servers, ['9.9.9.9', '8.8.8.8']);
  n = await call('/api/dns/update', { servers: ['1.1.1.1'], allowRemoteRequests: true }); assert.equal(router.config._dns.servers, '1.1.1.1'); assert.equal((await call('/api/undo/last', { id: n.undoId })).status, 200); assert.equal(router.config._dns.servers, '9.9.9.9,8.8.8.8');
  router.config._dns = dns; delete router.config._listLines; await until('nothing waits', async () => !timer());
  // the later change of the same thing goes first
  const a = await call('/api/scheduler/toggle', { name: 'nightly', disabled: true }), b = await call('/api/scheduler/toggle', { name: 'nightly', disabled: false });
  const no = await call('/api/undo/last', { id: a.undoId }); assert.equal(no.status, 409); assert.match(no.body.error, /First undo the later change/); assert.equal((await call('/api/undo/last', { id: b.undoId })).status, 200); assert.equal((await call('/api/undo/last', { id: a.undoId })).status, 200);
  // a password that this login may not read can't be put back: that is said before
  router.answers && (router.config._answers = { '/ppp secret get': '' }); const seen = rows('/ppp secret')[0].password; rows('/ppp secret')[0].password = '';
  const u = await call('/api/vpn/ppp-secret/remove', { name: 'ali' }); assert.equal(u.status, 428); assert.deepEqual(risks(u), ['account-gone']); rows('/ppp secret')[0].password = seen; delete router.config._answers;
  // undo of one step takes it out of the timer
  const x = await call('/api/ip-addresses/add', { address: '10.63.0.1/24', interface: 'bridge' }), y = await call('/api/ip-addresses/add', { address: '10.64.0.1/24', interface: 'bridge' });
  assert.equal((await call('/api/undo/last', { id: x.undoId })).status, 200); if (timer()) assert.ok(!timer()['on-event'].includes('10.63.0.1') && timer()['on-event'].includes('10.64.0.1'));
  assert.equal((await call('/api/undo/last', { id: y.undoId })).status, 200); assert.ok(!timer()); assert.ok(!rows('/ip address').some(z => /^10\.6[34]/.test(z.address)));
});

test('logging out keeps what works and leaves the rest to the router', async () => {
  let id = await login(); await call('/api/routes/add', { destination: '10.65.0.0/24', gateway: '192.168.88.9' }, { id }); assert.ok(timer());
  let r = await call('/api/logout', {}, { id }); assert.equal(r.status, 200); assert.equal(r.body.waiting, undefined); assert.ok(!timer()); assert.ok(rows('/ip route').some(x => x['dst-address'] === '10.65.0.0/24')); rows('/ip route').pop();
  id = await login(); await call('/api/routes/add', { destination: '10.66.0.0/24', gateway: '192.168.88.9' }, { id }); router.config._dead = ['1.1.1.1', '8.8.8.8'];
  r = await call('/api/logout', {}, { id }); assert.equal(r.body.waiting, true); assert.ok(timer()); router.config._dead = []; router.fire('xplobox-undo'); assert.ok(!rows('/ip route').some(x => x['dst-address'] === '10.66.0.0/24')); await call('/api/undo');
});

test('typed commands and scripts are checked too', async () => {
  await call('/api/terminal/mode', { readOnly: false });
  let r = await call('/api/terminal/exec', { command: '/ip address add address=10.67.0.1/24 interface=bridge' }); assert.equal(r.status, 200, JSON.stringify(r.body)); rows('/ip address').pop();
  r = await call('/api/terminal/exec', { command: '/ip firewall nat disable [find action=masquerade]' }); assert.equal(r.status, 409); assert.equal(r.body.needsConfirm, true); assert.deepEqual(r.body.risks.map(x => x.id), ['net-sharing']); assert.equal(r.body.wayBack, 'none');
  r = await call('/api/terminal/exec', { command: '/ip firewall nat disable [find action=masquerade]', confirm: r.body.confirmToken }); assert.equal(r.status, 200); assert.ok(!timer()); router.run('/ip firewall nat enable [find action=masquerade]');
  const cut = '/ip address remove [find address="127.0.0.1/8"]'; r = await call('/api/terminal/exec', { command: cut }); assert.deepEqual(r.body.risks.map(x => x.id), ['cut-address']); assert.equal(r.body.wayBack, 'router');
  r = await call('/api/terminal/exec', { command: cut, confirm: r.body.confirmToken }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(timer(), 'the router can take it back'); assert.match(timer()['on-event'], /backup load/);
  assert.equal((await call('/api/undo')).body.pending.label, 'Typed command'); router.fire('xplobox-undo'); await sleep(100); await call('/api/undo'); assert.ok(rows('/ip address').some(a => a.address === '127.0.0.1/8'));
  rows('/system script').push({ name: 'cut', source: cut }); r = await call('/api/scripts/execute', { scriptName: 'cut' }); assert.equal(r.status, 428); assert.ok(risks(r).includes('cut-address')); assert.equal(r.body.check.wayBack, 'router');
  await call('/api/terminal/mode', { readOnly: true });
});

test('things without a way back are asked once, without typing a word', async () => {
  for (const [p, body, want] of [['/api/users/remove', { id: '*1', name: 'bob' }, 'account-gone'], ['/api/backup/restore', { filename: 'x.backup', confirm: 'RESTORE' }, 'restore'], ['/api/system/update/install', { confirm: true }, 'update'], ['/api/vpn/pptp/toggle', { enabled: true, acknowledgeInsecure: true }, 'pptp'], ['/api/access/remove', {}, 'access-open']]) {
    const r = await call(p, body); assert.equal(r.status, 428, p); assert.deepEqual(risks(r), [want]); assert.equal(r.body.check.wayBack, 'none');
  }
  assert.equal((await call('/api/users/remove', {}, { id: 'nobody' })).status, 401, 'without a login there is no check');
});

test('the check and undo work over the RouterOS API too', async () => {
  const api = await startMockApi({ router }), id = await login({ connectionType: 'api', apiPort: api.port });
  try {
    let r = await call('/api/interfaces/toggle', { name: 'ether1', disable: true }, { id }); assert.equal(r.status, 428, JSON.stringify(r.body)); assert.ok(risks(r).some(x => /^net-off$|^line-off$/.test(x)), risks(r).join());
    r = await call('/api/ip-addresses/add', { address: '10.68.0.1/24', interface: 'bridge' }, { id }); assert.equal(r.status, 200, JSON.stringify(r.body)); await until('kept', async () => !timer());
    r = await call('/api/undo/last', { id: r.undoId }, { id }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.ok(!rows('/ip address').some(a => a.address === '10.68.0.1/24'));
  } finally { I.endSession(id); api.close(); }
});
