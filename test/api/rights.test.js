// Who may do what: groups, limits kept on the router, open logins, "only look".
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), WebSocket = require('ws');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-rights-')); process.env.XPLOBOX_API_RATE_LIMIT = '100000';
const { startMockRouter } = require('../mock-router.js');
const app = require('../../server-enhanced.js');
const { areaOf, areasIn, withAreas, withoutTag } = require('../../lib/rights.js');
const { deviceName } = require('../../lib/logins.js');
let srv, base, router, key;
const users = () => router.config['/user'];
const go = async (id, method, url, body, headers = {}) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(id ? { 'x-session-id': id } : {}), ...headers }, body: body && JSON.stringify(body) }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b, headers: r.headers }; };
const login = async (username, headers) => { const b = { host: '127.0.0.1', port: router.port, username, password: 'test', ...(key ? { acceptFingerprint: key } : {}) }; let r = await go('', 'POST', '/api/login', b, headers); if (r.status === 409) { key = r.body.hostKey.fingerprint; r = await go('', 'POST', '/api/login', { ...b, acceptFingerprint: key }, headers); } assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.sessionId; };
before(async () => {
  router = await startMockRouter({ port: 0, anyUser: true }); users().push({ name: 'ali', group: 'write', comment: 'Front desk [xplobox devices,blocking]' }, { name: 'zara', group: 'write', comment: '[xplobox look]' }, { name: 'boss', group: 'full', comment: '[xplobox look]' }, { name: 'guest', group: 'read' });
  srv = await app.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); srv.closeAllConnections(); router.close(); setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); });

test('the note on a login: areas in, areas out, the words around them stay', () => {
  assert.equal(areasIn('Front desk'), null); assert.deepEqual(areasIn('Front desk [xplobox devices,blocking]'), ['devices', 'blocking']); assert.deepEqual(areasIn('[xplobox look]'), []); assert.deepEqual(areasIn('[XploBox nonsense]'), [], 'unknown words allow nothing');
  assert.equal(withAreas('Front desk [xplobox vpn]', ['devices']), 'Front desk [xplobox devices]'); assert.equal(withAreas('a [xplobox vpn]', null), 'a'); assert.equal(withAreas('', []), '[xplobox look]'); assert.equal(withoutTag('a [xplobox vpn] b'), 'a b');
  assert.equal(areaOf('/api/devices/pause'), 'devices'); assert.equal(areaOf('/api/guest/preview'), null); assert.equal(areaOf('/api/dns/safe-search'), 'blocking'); assert.equal(areaOf('/api/dns/update'), 'network'); assert.equal(areaOf('/api/something/new'), 'unknown');
  assert.equal(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1'), 'Safari on iPhone'); assert.equal(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36 Edg/144.0'), 'Edge on Windows'); assert.equal(deviceName(''), '');
});

test('a limited login: only its areas, no full copies, no terminal; full logins are never limited', async () => {
  const ali = await login('ali'), zara = await login('zara'), boss = await login('boss'), pause = { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: true };
  let r = await go(ali, 'POST', '/api/devices/pause', pause); assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await go(ali, 'POST', '/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.2' }); assert.equal(r.status, 403); assert.equal(r.body.why, 'login'); assert.ok(!router.config['/ip route'].some(x => x.dst_address === '10.9.0.0/24' || x['dst-address'] === '10.9.0.0/24'));
  assert.equal((await go(ali, 'POST', '/api/terminal/exec', { command: '/ip address print' })).status, 403); assert.equal((await go(ali, 'GET', '/api/config/export')).status, 403); assert.equal((await go(ali, 'GET', '/api/interfaces')).status, 200);
  assert.equal((await go(ali, 'POST', '/api/something/new', {})).status, 403, 'what nobody assigned to an area is closed');
  assert.equal((await go(ali, 'POST', '/api/network/ping', { host: '192.168.88.1' })).status, 200, 'a test changes nothing');
  r = await go(zara, 'POST', '/api/devices/pause', pause); assert.equal(r.status, 403); assert.match(r.body.error, /only look/);
  assert.equal((await go(boss, 'POST', '/api/devices/pause', { ...pause, paused: false })).status, 200, 'the note does not count for somebody who manages the users');
  // The terminal of the page does not use HTTP.
  const said = await new Promise(yes => { const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`); ws.on('open', () => ws.send(JSON.stringify({ action: 'auth', sessionId: zara }))); ws.on('message', m => { const d = JSON.parse(m); if (d.type === 'auth-ok') ws.send(JSON.stringify({ action: 'terminal-run', id: 't1', command: '/system reboot' })); if (d.type === 'terminal') { ws.close(); yes(d.data); } }); });
  assert.equal(said.event, 'refused'); assert.equal(said.status, 403);
  // Before the question about risks: nobody is asked about something that is not allowed.
  assert.equal((await go(zara, 'POST', '/api/ip-addresses/remove', { id: '*1' }, { 'x-check': '1' })).status, 403);
  const me = (await go(ali, 'GET', '/api/logins')).body; assert.deepEqual(me.me.areas, ['devices', 'blocking']); assert.equal(me.me.group, 'write');
});

// Express would take /API/users for /api/users, and /api/users/ too. The checks look at the address, so there is one way to write it.
test('no way around the limits: capital letters, a slash at the end, and Undo of a change one may not make', async () => {
  const ali = await login('ali'), zara = await login('zara'), boss = await login('boss'), n = router.config['/ip route'].length, route = { destination: '10.9.1.0/24', gateway: '192.168.88.2' };
  for (const p of ['/API/routes/add', '/Api/Routes/Add', '/api/routes/add/', '/api//routes/add', '/api/ROUTES/add', '/api/%72outes/add']) { const r = await go(ali, 'POST', p, route); assert.ok([403, 404].includes(r.status), `${p} ${r.status}`); }
  for (const p of ['/API/config/export', '/api/config/export/', '/api/Config/Export', '/api/config/Export']) { const r = await go(ali, 'GET', p); assert.ok(r.status !== 200 || !/\/ip address/.test(JSON.stringify(r.body)), `${p} ${r.status}`); }
  assert.equal(router.config['/ip route'].length, n);
  let r = await go(boss, 'POST', '/api/routes/add', route, { 'x-check': '1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const id = (await go(boss, 'GET', '/api/undo')).body.recent[0].id;
  for (const who of [ali, zara]) { r = await go(who, 'POST', '/api/undo/last', { id }); assert.equal(r.status, 403, JSON.stringify(r.body)); } assert.equal(router.config['/ip route'].length, n + 1);
  assert.equal((await go(boss, 'POST', '/api/undo/last', { id })).status, 200); assert.equal(router.config['/ip route'].length, n); assert.equal((await go(ali, 'POST', '/api/undo/last', { id })).status, 409, 'gone: the honest answer');
  // A typed command with a timer on the router: who may type may also keep it, somebody else may not.
  users().push({ name: 'tina', group: 'write', comment: '[xplobox terminal]' }); const tina = await login('tina');
  await go(tina, 'POST', '/api/terminal/mode', { readOnly: false });
  router.config['/ip address'].push({ address: '127.0.0.1/8', interface: 'bridge' }); const typed = { command: '/ip address remove [find address="127.0.0.1/8"]' }; r = await go(tina, 'POST', '/api/terminal/exec', typed); assert.equal(r.status, 409);
  r = await go(tina, 'POST', '/api/terminal/exec', { ...typed, confirm: r.body.confirmToken }, { 'x-safe-undo': '1' }); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok((await go(tina, 'GET', '/api/undo')).body.pending); assert.equal((await go(ali, 'POST', '/api/undo/now')).status, 403); assert.equal((await go(ali, 'POST', '/api/undo/keep')).status, 403); r = await go(tina, 'POST', '/api/undo/keep'); assert.equal(r.status, 200, JSON.stringify(r.body));
  // Its own change it may take back.
  r = await go(ali, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: true }, { 'x-check': '1' }); assert.equal(r.status, 200); const own = (await go(ali, 'GET', '/api/undo')).body.recent[0];
  if (own) assert.equal((await go(ali, 'POST', '/api/undo/last', { id: own.id })).status, 200); else await go(ali, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: false });
});

test('changing a login: group, off and on, addresses, limits; at once, with Undo, and never a lock-out', async () => {
  const boss = await login('boss'), ali = await login('ali'), set = (b, h) => go(boss, 'POST', '/api/users/set', b, h), row = (n) => users().find(u => u.name === n);
  let list = (await go(boss, 'GET', '/api/users')).body, a = list.find(u => u.name === 'ali'); assert.equal(a.comment, 'Front desk'); assert.deepEqual(a.areas, ['devices', 'blocking']); assert.equal(list.find(u => u.name === 'boss').areas, null);
  assert.equal((await go(ali, 'POST', '/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.2' })).status, 403);
  let r = await set({ name: 'ali', areas: ['network'] }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(row('ali').comment, 'Front desk [xplobox network]');
  assert.equal((await go(ali, 'POST', '/api/routes/add', { destination: '10.9.0.0/24', gateway: '192.168.88.2' })).status, 200, 'counts at once, without a new login');
  r = await set({ name: 'ali', comment: 'Reception', address: '192.168.88.0/24, 192.168.77.5' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(row('ali').comment, 'Reception [xplobox network]'); assert.equal(row('ali').address, '192.168.88.0/24,192.168.77.5');
  r = await set({ name: 'ali', disabled: true }, { 'x-check': '1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.canUndo.label, 'Login switched off'); assert.match(row('ali')._flags || (row('ali').disabled === 'yes' ? 'X' : ''), /X/);
  r = await go(boss, 'POST', '/api/undo/last', { id: r.body.canUndo.id }); assert.equal(r.status, 200, JSON.stringify(r.body)); list = (await go(boss, 'GET', '/api/users')).body; a = list.find(u => u.name === 'ali'); assert.equal(a.disabled, false); assert.equal(a.address, '192.168.88.0/24, 192.168.77.5');
  r = await set({ name: 'ali', address: '' }); assert.equal(r.status, 200); assert.equal((await go(boss, 'GET', '/api/users')).body.find(u => u.name === 'ali').address, '');

  for (const [b, status, what] of [
    [{ name: 'boss', disabled: true }, 409, /logged in with/], [{ name: 'boss', group: 'read' }, 409, /could no longer manage/], [{ name: 'boss', address: '192.168.77.0/24' }, 409, /lock yourself out/], [{ name: 'boss', areas: ['vpn'] }, 400, /manage users/],
    [{ name: 'ali', areas: ['nothing'] }, 400, /Unknown area/], [{ name: 'ali', areas: 'vpn' }, 400, /Unknown area/], [{ name: 'ali', group: 'nogroup' }, 400, /no group/], [{ name: 'ali', address: '1.2.3' }, 400, /must look like/], [{ name: 'ali', disabled: 'yes' }, 400, /true or false/],
    [{ name: 'ali', comment: 'x [xplobox vpn]' }, 400, /can't contain/], [{ name: 'nobody', disabled: true }, 409, /no longer exists/], [{ name: 'a" b', disabled: true }, 400, /Username/],
  ]) { r = await set(b); assert.equal(r.status, status, `${JSON.stringify(b)} ${JSON.stringify(r.body)}`); assert.match(r.body.error, what); }
  router.config['/user active'].push({ name: 'boss', address: '192.0.2.50', via: 'ssh' }); // the router sees XploBox from somewhere else than XploBox thinks
  r = await set({ name: 'boss', address: '127.0.0.0/8' }); assert.equal(r.status, 409); assert.match(r.body.error, /192\.0\.2\.50/); router.config['/user active'].length = 0;
  r = await set({ name: 'boss', address: '127.0.0.0/8' }); assert.equal(r.status, 200, JSON.stringify(r.body)); await set({ name: 'boss', address: '' });

  // The last one with full rights: admin and boss are there, so one of them may go, but not both.
  r = await set({ name: 'admin', group: 'read' }); assert.equal(r.status, 200, JSON.stringify(r.body)); r = await go(boss, 'POST', '/api/users/remove', { name: 'boss' }); assert.equal(r.status, 409); await set({ name: 'admin', group: 'full' });
  r = await go(boss, 'POST', '/api/users/add', { name: 'new1', password: 'Str0ng-pass-1', group: 'full', areas: ['vpn'] }); assert.equal(r.status, 400); r = await go(boss, 'POST', '/api/users/add', { name: 'new1', password: 'Str0ng-pass-1', group: 'write', areas: [], comment: 'Trainee', address: '192.168.88.7' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(row('new1').comment, 'Trainee [xplobox look]'); assert.equal(row('new1').address, '192.168.88.7');
});

test('own groups: made, changed, removed; those of RouterOS stay', async () => {
  const boss = await login('boss'), post = (u, b) => go(boss, 'POST', `/api/users/groups/${u}`, b); let g = (await go(boss, 'GET', '/api/users/groups')).body;
  assert.ok(g.all.includes('policy') && g.all.includes('ssh') && !g.all.some(x => x.startsWith('!'))); assert.deepEqual(g.groups.map(x => [x.name, x.builtIn, x.manages]), [['full', true, true], ['read', true, false], ['write', true, false]]);
  let r = await post('save', { name: 'helpers', rights: ['ssh', 'read', 'write'] }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(router.config['/user group'].find(x => x.name === 'helpers').policy.split(',').filter(x => !x.startsWith('!')).join(), 'ssh,read,write');
  r = await post('save', { name: 'helpers', rights: ['ssh', 'read'] }); assert.equal(r.status, 200); g = (await go(boss, 'GET', '/api/users/groups')).body.groups.find(x => x.name === 'helpers'); assert.deepEqual(g.rights, ['ssh', 'read']);
  await go(boss, 'POST', '/api/users/set', { name: 'guest', group: 'helpers' }); r = await post('remove', { name: 'helpers' }); assert.equal(r.status, 409); assert.match(r.body.error, /guest/); await go(boss, 'POST', '/api/users/set', { name: 'guest', group: 'read' }); assert.equal((await post('remove', { name: 'helpers' })).status, 200);
  for (const [u, b, s] of [['save', { name: 'full', rights: ['read'] }, 409], ['remove', { name: 'write' }, 409], ['save', { name: 'x', rights: ['fly'] }, 400], ['save', { name: 'x', rights: [] }, 400], ['save', { name: 'x; /system reboot', rights: ['read'] }, 400], ['remove', { name: 'gone' }, 409]]) assert.equal((await post(u, b)).status, s, JSON.stringify(b));
  // A group that XploBox itself needs.
  await post('save', { name: 'chiefs', rights: ['ssh', 'read', 'write', 'policy', 'test'] }); await go(boss, 'POST', '/api/users/set', { name: 'boss', group: 'chiefs' }); assert.equal((await post('save', { name: 'chiefs', rights: ['read', 'write', 'policy'] })).status, 409, 'without ssh XploBox is out'); assert.equal((await post('save', { name: 'chiefs', rights: ['ssh', 'read', 'write'] })).status, 409);
});

test('the search knows names on the router, asks once, and never sees a password', async () => {
  const boss = await login('boss'); router.config['/ppp secret'] = [{ name: 'laptop-vpn', password: 'geheim-77', service: 'l2tp' }]; router.config['/ip firewall nat'].push({ chain: 'dstnat', action: 'dst-nat', comment: 'Camera', 'dst-port': '8080', protocol: 'tcp', 'to-addresses': '192.168.88.9' });
  const n = router.log.length, r = await go(boss, 'GET', '/api/find'); assert.equal(r.status, 200, JSON.stringify(r.body)); const by = (page) => r.body.items.filter(i => i.page === page).map(i => i.name);
  assert.ok(by('PortForward').includes('Camera')); assert.deepEqual(by('VPN'), ['laptop-vpn']); assert.ok(by('Users').includes('boss')); assert.ok(by('Interfaces').includes('ether1')); assert.ok(!JSON.stringify(r.body).includes('geheim')); assert.ok(!JSON.stringify(r.body).includes('[xplobox'));
  const asked = router.log.slice(n); assert.ok(asked.length > 5); assert.ok(!asked.some(c => /password|secret=|private-key/.test(c)), 'only names are asked for'); assert.ok(r.body.services.some(s => s.name === 'TikTok' && s.blocked === false));
  const m = router.log.length; await go(boss, 'GET', '/api/find'); assert.equal(router.log.length, m, 'kept for half a minute');
  assert.equal((await go('nobody', 'GET', '/api/find')).status, 401);
  // The command line of RouterOS 6 can't be asked for some properties only: the same names, and no password either.
  router.config._version = '6.49.18';
  try { const old = (await go(await login('boss'), 'GET', '/api/find')).body; assert.deepEqual(old.items, r.body.items); assert.ok(!JSON.stringify(old).includes('geheim')); } finally { delete router.config._version; }
});

test('open logins: seen, ended from elsewhere, never with their number; only look', async () => {
  const phone = { 'user-agent': 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0 Mobile Safari/537.36', 'x-browser': 'browser-phone-1' }, pc = { 'x-browser': 'browser-pc-0001' };
  const mine = await login('admin', pc), second = await login('admin', pc), other = await login('admin', phone);
  const r = (await go(mine, 'GET', '/api/logins')).body, text = JSON.stringify(r); for (const id of [mine, second, other]) assert.ok(!text.includes(id)); assert.equal(r.logins.filter(l => l.mine).length, 1); const p = r.logins.find(l => l.device === 'Chrome on Android'); assert.ok(p); assert.equal(p.sameBrowser, false); assert.equal(r.logins.filter(l => l.sameBrowser && l.username === 'admin').length, 2);
  assert.equal((await go(mine, 'POST', '/api/logins/end', { ref: p.ref })).status, 200); assert.equal((await go(other, 'GET', '/api/interfaces')).status, 401); assert.equal((await go(mine, 'POST', '/api/logins/end', { ref: p.ref })).status, 400); assert.equal((await go(mine, 'POST', '/api/logins/end', {})).status, 400);
  // Through a proxy (so not at this computer) somebody without full rights sees only their own.
  const far = { 'x-forwarded-for': '198.51.100.9' }, ali = await login('ali'); const few = (await go(ali, 'GET', '/api/logins', null, far)).body.logins; assert.ok(few.length && few.every(l => l.username === 'ali')); assert.equal((await go(ali, 'POST', '/api/network-access', { on: false }, far)).status, 403);
  assert.ok((await go(mine, 'POST', '/api/logins/end', { others: true })).body.count >= 1); assert.equal((await go(second, 'GET', '/api/interfaces')).status, 200, 'another router in the same browser stays'); assert.equal((await go(ali, 'GET', '/api/interfaces')).status, 401);

  assert.equal((await go(mine, 'POST', '/api/logins/look', { on: true })).status, 200); let w = await go(mine, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: true }); assert.equal(w.status, 403); assert.equal(w.body.why, 'look');
  await go(mine, 'POST', '/api/logins/look', { on: false }); w = await go(mine, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: true }); assert.equal(w.status, 200);
  // Other devices may only look: this computer still may.
  assert.equal((await go(mine, 'POST', '/api/network-access', { lookOnly: true })).body.lookOnly, true); w = await go(mine, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: false }, far); assert.equal(w.status, 403); assert.equal(w.body.why, 'device'); assert.equal((await go(mine, 'POST', '/api/devices/pause', { mac: 'AA:BB:CC:00:00:01', ip: '192.168.88.20', paused: false })).status, 200); await go(mine, 'POST', '/api/network-access', { lookOnly: false });
});
