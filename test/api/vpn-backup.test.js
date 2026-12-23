'use strict';
// Office VPN with automatic backup, on a mock router over SSH and the API.
// The script itself runs on two real RouterOS in test/chr/vpn.test.js.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.XPLOBOX_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xb-vpnb-'));
Object.assign(process.env, { XPLOBOX_API_RATE_LIMIT: '100000', XPLOBOX_VPN_TEST_S: '0.6', XPLOBOX_MONITOR_MS: '100' });
const { startMockRouter, startMockApi, vpnRouter } = require('../mock-router.js');
const { readScript, buildScript } = require('../../lib/vpn-backup.js');

let I, srv, base, ssh, api, sshSid, apiSid, sid, pristine;
const j = async (p, body, more = {}) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(sid ? { 'x-session-id': sid } : {}), ...more }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const ok = async (p, body, more) => { const r = await j(p, body, more); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const cfg = () => ssh.config, on = (r) => !/X/.test(r._flags || ''), sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (what, fn) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await sleep(40); } throw new Error(`waited for: ${what}`); };
const GOOD = { tunnels: [{ peer: 'one', line: 'ether1' }, { peer: 'two', line: 'ether3' }, { peer: 'three', line: 'ether4' }], checks: ['192.168.77.10'], name: 'Head office' };
const vpn = async () => (await ok('/api/vpn-backup')).groups[0];
const peersOn = () => cfg()['/ip ipsec peer'].filter(on).map(p => p.name);
const policy = () => cfg()['/ip ipsec policy'].find(p => p.comment === 'xplobox-vpn:1');
// What matters of a configuration, without counters, empty comments and the order of properties.
const MENUS = ['/ip ipsec peer', '/ip ipsec identity', '/ip ipsec policy', '/ip route', '/ip firewall nat', '/ip firewall filter', '/system script', '/system scheduler', '/tool netwatch'];
const picture = () => JSON.stringify(MENUS.map(m => cfg()[m].map(r => [on(r), Object.entries(r).filter(([k, v]) => !k.startsWith('_') && v !== '').sort()])));

before(async () => {
  const mod = require('../../server-enhanced.js'); I = mod._internals;
  ssh = await startMockRouter({ port: 0 }); api = await startMockApi({ router: ssh });
  vpnRouter(cfg()); pristine = structuredClone(cfg());
  srv = await mod.start(0, '127.0.0.1', { quiet: true }); base = `http://127.0.0.1:${srv.address().port}`;
  const login = (b) => j('/api/login', { host: '127.0.0.1', username: 'admin', password: 'test', ...b });
  const first = await login({ port: ssh.port });
  sshSid = (await login({ port: ssh.port, acceptFingerprint: first.body.hostKey.fingerprint })).body.sessionId;
  apiSid = (await login({ apiPort: api.port, connectionType: 'api' })).body.sessionId; assert.ok(sshSid && apiSid);
});
beforeEach(() => { for (const k of Object.keys(cfg())) delete cfg()[k]; Object.assign(cfg(), structuredClone(pristine)); ssh.failOn.length = 0; ssh.log.length = 0; sid = sshSid; });
after(async () => { for (const id of [...I.sessions.keys()]) I.endSession(id); srv.closeAllConnections(); srv.close(); ssh.close(); api.close(); fs.rmSync(process.env.XPLOBOX_DATA_DIR, { recursive: true, force: true }); });

const MODES = [['SSH', () => sshSid], ['API', () => apiSid]];
for (const [mode, id] of MODES) test(`set up, switch, remove (${mode})`, async () => {
  sid = id(); cfg()['/ip firewall address-list'].push({ list: 'CHECK', address: '192.168.77.10' }, { list: 'other', address: '9.9.9.9' }); const was = picture();
  const o = await ok('/api/vpn-backup');
  assert.deepEqual(o.suggestion, { tunnels: GOOD.tunnels, checks: ['192.168.77.10'], src: '192.168.88.1' });
  assert.deepEqual(o.tunnels.map(t => [t.name, t.remote, t.line, t.on, !!t.state, t.problem]), [['one', '192.0.2.11', 'ether1', true, true, ''], ['two', '192.0.2.22', 'ether3', false, false, ''], ['three', '192.0.2.11', 'ether4', false, false, '']]);
  assert.doesNotMatch(JSON.stringify(o), /Mock-key/, 'the keys never leave the router');
  // the plan changes nothing and names everything
  const p = await ok('/api/vpn-backup/preview', GOOD); assert.equal(picture(), was); assert.equal(p.start, 'one');
  assert.ok(p.steps.length >= 5); assert.equal(p.warnings.filter(w => /aggressive.*one, two, three/i.test(w)).length, 1);

  const r = await ok('/api/vpn-backup/apply', { ...GOOD, auto: true, back: '03:00' }); assert.deepEqual([r.id, r.ok], [1, true]); assert.doesNotMatch(r.message, /not answer/);
  assert.deepEqual(peersOn(), ['one']); assert.equal(policy().peer, 'one');
  const own = cfg()['/ip route'].find(x => /old route A/.test(x.comment || '')); assert.ok(!on(own));
  assert.deepEqual(cfg()['/ip route'].filter(x => /^xplobox-vpn/.test(x.comment || '')).map(x => [x['dst-address'], x.gateway, x.comment]), [['192.0.2.11/32', '198.51.100.1', 'xplobox-vpn:1:rt:192.0.2.11'], ['192.0.2.22/32', '203.0.113.1', 'xplobox-vpn:1:rt:192.0.2.22']]);
  // without "policy" the counters are lost after every run and nothing ever switches
  for (const m of ['/system script', '/system scheduler']) assert.match(cfg()[m][0].policy, /policy/);
  assert.equal(cfg()['/system scheduler'][0].interval, '20s'); assert.ok(on(cfg()['/system scheduler'][0]));
  const g = readScript(cfg()['/system script'][0].source); assert.equal(g.back, '03:00'); assert.ok(g.tunnels.every(t => t.now === undefined));
  // VPN traffic is accepted before FastTrack sees it
  const filter = cfg()['/ip firewall filter'].filter(x => x.chain === 'forward'); assert.ok(filter.findIndex(x => x['ipsec-policy'] === 'in,ipsec') < filter.findIndex(x => x.action === 'fasttrack-connection' && !/D/.test(x._flags || '')) && filter.some(x => x['ipsec-policy'] === 'out,ipsec'));
  let v = await vpn(); assert.deepEqual([v.active, v.auto, v.working, v.problem, v.name], ['one', true, true, '', 'Head office']);
  assert.equal((await ok('/api/vpn-backup')).suggestion, null);

  const s = await ok('/api/vpn-backup/switch', { id: 1, peer: 'three' }); assert.equal(s.ok, true); assert.deepEqual(peersOn(), ['three']); assert.equal(policy().peer, 'three');
  assert.equal(cfg()['/ip route'].find(x => x.comment === 'xplobox-vpn:1:rt:192.0.2.11').gateway, '198.51.100.65');
  v = await vpn(); assert.equal(v.active, 'three'); assert.match(v.history[0].text, /now through three on ether4/);
  await ok('/api/vpn-backup/auto', { id: 1, on: false }); assert.equal((await vpn()).auto, false);
  await ok('/api/vpn-backup/settings', { id: 1, every: 60, fails: 3, back: '', checks: ['192.168.77.10', '192.168.77.1'] });
  assert.equal(cfg()['/system scheduler'][0].interval, '60s'); assert.ok(!on(cfg()['/system scheduler'][0])); v = await vpn(); assert.deepEqual([v.every, v.fails, v.back, v.checks.length, v.name], [60, 3, '', 2, 'Head office']);

  await ok('/api/vpn-backup/remove', { id: 1 }); assert.equal(picture(), was, 'exactly as before');
  assert.equal((await j('/api/vpn-backup/switch', { id: 1, peer: 'one' })).status, 404);
});

test('several policies and routes without a comment come back as they were', async () => {
  const P = cfg()['/ip ipsec policy'], one = P[1];
  P.push({ ...structuredClone(one), _flags: 'XI', peer: 'two', comment: 'spare' }, { ...structuredClone(one), _flags: 'I', peer: 'three' }, { ...structuredClone(one), 'src-address': '192.168.88.0/24', 'dst-address': '192.168.77.128/25', comment: 'servers' });
  for (const x of [P[2], P[3]]) delete x['ph2-state'];
  const wantNets = P.filter(x => on(x) && x.peer === 'one').length; assert.equal(wantNets, 2);
  cfg()['/ip route'].push({ 'dst-address': '192.0.2.22/32', gateway: '203.0.113.1', distance: '1' }); cfg()['/ip firewall nat'] = [{ chain: 'srcnat', action: 'masquerade', 'out-interface-list': 'WAN' }];
  const bad = await j('/api/vpn-backup/apply', GOOD); assert.equal(bad.status, 400); assert.match(bad.body.error, /different networks/);
  P.splice(3, 1); const was = picture();
  await ok('/api/vpn-backup/apply', GOOD);
  assert.deepEqual(cfg()['/ip ipsec policy'].filter(x => x.comment === 'xplobox-vpn:1').map(x => [on(x), x.peer]), [[true, 'one'], [true, 'one']]);
  assert.equal(cfg()['/ip route'].filter(x => /32$/.test(x['dst-address']) && on(x) && !/^xplobox/.test(x.comment || '')).length, 0);
  // a sharing rule without the exception: VPN traffic gets one before it
  assert.deepEqual(cfg()['/ip firewall nat'].map(x => [x.action, x['dst-address'] || '']), [['accept', '192.0.2.11'], ['accept', '192.0.2.22'], ['accept', '192.168.77.0/24'], ['accept', '192.168.77.128/25'], ['masquerade', '']]);
  await ok('/api/vpn-backup/remove', { id: 1 }); assert.equal(picture(), was);
});

test('a step that fails takes everything back, for every step', async () => {
  const was = picture(), steps = (await ok('/api/vpn-backup/preview', GOOD)).steps.flatMap(s => s.cmds); assert.ok(steps.length > 9);
  for (const re of [/^\/ip firewall nat add/, /^\/ip firewall filter add/, /^\/ip route add dst-address=192\.0\.2\.22/, /^\/ip route set \*/, /^\/ip ipsec policy set \*/, /^\/system script add/, /^\/system scheduler add/]) {
    ssh.failOn.push(re); const r = await j('/api/vpn-backup/apply', GOOD); ssh.failOn.length = 0;
    assert.equal(r.status, 500, String(re)); assert.match(r.body.error, /^Nothing was changed: /); assert.doesNotMatch(r.body.error, /could not be taken back/); assert.equal(picture(), was, String(re));
  }
});

test('the test of all tunnels tells which ones work, and ends where it began', async () => {
  await ok('/api/vpn-backup/apply', GOOD); cfg()._vpnDead = ['two'];
  await ok('/api/vpn-backup/test', { id: 1 }); assert.equal((await j('/api/vpn-backup/test', { id: 1 })).status, 409); assert.equal((await j('/api/vpn-backup/switch', { id: 1, peer: 'two' })).status, 409);
  assert.ok(cfg()['/system scheduler'].some(s => s.name === 'xplobox-vpn-1-back'), 'the router goes back by itself if XploBox stops halfway');
  const t = await until('the test', async () => { const x = (await vpn()).test; return x && !x.running && x; });
  assert.deepEqual(t.results.map(r => [r.peer, r.state]), [['one', 'ok'], ['two', 'failed'], ['three', 'ok']]);
  assert.deepEqual(peersOn(), ['one']); assert.ok(!cfg()['/system scheduler'].some(s => /-(back|now)$/.test(s.name)));
  assert.equal((await ok('/api/vpn-backup/switch', { id: 1, peer: 'two' })).ok, false, 'switched, but nobody answers');
});

test('switching scripts of your own are found, explained and switched off, not deleted', async () => {
  cfg()['/system script'].push({ name: 'my-failover', policy: 'read,write,test', source: ':foreach n in={"one";"two"} do={/ip ipsec peer disable [find name=$n]}' }, { name: 'other', source: ':log info "/ip ipsec"' }, { name: 'next', source: ':global f true\n/system script run my-failover' });
  cfg()['/system scheduler'].push({ name: 'every-20s', interval: '20s', policy: 'read,write,test', 'on-event': '/system script run my-failover' }, { name: 'backup', interval: '1d', 'on-event': '/system backup save name=x' });
  cfg()['/tool netwatch'].push({ host: '192.168.77.1', 'down-script': '/system script run my-failover' }, { host: '1.1.1.1', 'down-script': ':log info x' });
  const was = picture(), o = await ok('/api/vpn-backup');
  assert.deepEqual(o.others, { scripts: ['my-failover', 'next'], sched: [{ name: 'every-20s', on: true, forgets: true }], watch: [{ host: '192.168.77.1', on: true }] });
  const r = await ok('/api/vpn-backup/apply', GOOD); assert.match(r.warnings.join(' '), /every-20s, 192\.168\.77\.1/);
  const s = (n) => cfg()['/system scheduler'].find(x => x.name === n); assert.ok(!on(s('every-20s')) && on(s('backup'))); assert.deepEqual(cfg()['/tool netwatch'].map(on), [false, true]);
  await ok('/api/vpn-backup/remove', { id: 1 }); assert.equal(picture(), was);
});

test('a line with a changing address, one with a login, and a provider that never answers', async () => {
  cfg()['/ip dhcp-client'].push({ interface: 'ether3', status: 'bound', address: '203.0.113.2/29', gateway: '203.0.113.1' }); cfg()._dead = ['198.51.100.65'];
  cfg()['/interface'].push({ _flags: 'R', name: 'pppoe-out1', type: 'pppoe-out' }); cfg()['/interface pppoe-client'].push({ _flags: 'R', name: 'pppoe-out1', interface: 'ether8' });
  delete cfg()['/ip ipsec peer'][0]['local-address'];
  cfg()._vpnDead = ['one', 'two', 'three']; const dead = await ok('/api/vpn-backup/apply', { ...GOOD, tunnels: [{ peer: 'one', line: 'pppoe-out1' }, ...GOOD.tunnels.slice(1)] }); delete cfg()._vpnDead;
  assert.equal(dead.ok, false); assert.match(dead.message, /does not answer yet/);
  const g = readScript(cfg()['/system script'][0].source); assert.deepEqual(g.tunnels.map(t => [t.kind, t.gw, t.up]), [['ip', 'pppoe-out1', 'run'], ['dhcp', '', 'ping'], ['ip', '198.51.100.65', 'run']]);
  assert.equal(cfg()['/ip route'].find(x => x.comment === 'xplobox-vpn:1:rt:192.0.2.22').gateway, '203.0.113.1');
});

test('wrong input is refused before anything changes', async () => {
  const was = picture(), no = async (b, re, p = 'apply', status = 400) => { const r = await j(`/api/vpn-backup/${p}`, b); assert.equal(r.status, status, JSON.stringify(r.body)); assert.match(r.body.error, re); assert.equal(picture(), was); };
  await no({}, /at least two tunnels/); await no({ ...GOOD, tunnels: [GOOD.tunnels[0], GOOD.tunnels[0]] }, /twice/); await no({ ...GOOD, tunnels: [GOOD.tunnels[0], { peer: 'x"; /quit' }] }, /does not exist/);
  await no({ ...GOOD, tunnels: [GOOD.tunnels[0], { peer: 'two', line: 'ether4' }] }, /always uses 203\.0\.113\.2/); await no({ ...GOOD, checks: [] }, /at least one device/); await no({ ...GOOD, checks: ['8.8.8.8'] }, /not in the network/);
  await no({ ...GOOD, checks: ['1; :log info x'] }, /not an IP address/); await no({ ...GOOD, back: '3am' }, /like 03:00/); await no({ ...GOOD, back: '23:55' }, /before 23:50/); await no({ ...GOOD, every: 1 }, /every 10/); await no({ ...GOOD, fails: 1 }, /2 to 5/); await no({ ...GOOD, src: '10.0.0.1' }, /no address of its own/);
  cfg()['/ip ipsec policy'].pop(); const none = await j('/api/vpn-backup/apply', GOOD); assert.equal(none.status, 400); assert.match(none.body.error, /None of these tunnels has a policy/);
  assert.equal((await j('/api/vpn-backup/switch', { id: 7, peer: 'one' })).status, 404);
  sid = 'nope'; assert.equal((await j('/api/vpn-backup')).status, 401); assert.equal((await j('/api/vpn-backup/apply', GOOD)).status, 401);
});

test('names with quotes and dollar signs stay data', async () => {
  const evil = 'on"e $x'; for (const m of ['/ip ipsec peer', '/ip ipsec identity', '/ip ipsec policy']) for (const r of cfg()[m]) for (const k of ['name', 'peer']) if (r[k] === 'one') r[k] = evil;
  const was = picture(); await ok('/api/vpn-backup/apply', { ...GOOD, tunnels: [{ peer: evil, line: 'ether1' }, GOOD.tunnels[1]], name: 'A "b" $c' });
  const src = cfg()['/system script'][0].source; assert.match(src, /\{"on\\"e \\\$x";"two"\}/); assert.equal(readScript(src).name, 'A "b" $c'); assert.equal((await vpn()).name, 'A "b" $c');
  await ok('/api/vpn-backup/switch', { id: 1, peer: 'two' }); await ok('/api/vpn-backup/remove', { id: 1 }); assert.equal(picture(), was);
});

for (const [mode, id] of MODES) test(`one more tunnel, with the settings of a working one (${mode})`, async () => {
  sid = id(); const B = { like: 'one', name: 'four', remote: '192.0.2.22', line: 'ether4', secret: 'Very-Secret-"$1' };
  await ok('/api/vpn-backup/add-tunnel', B); const p = cfg()['/ip ipsec peer'].find(x => x.name === 'four');
  assert.deepEqual([p.address, p['local-address'], p.profile, p['exchange-mode'], on(p)], ['192.0.2.22/32', '198.51.100.66', 'office', 'aggressive', false]); assert.equal(cfg()['/ip ipsec identity'].at(-1).secret, B.secret);
  assert.equal((await j('/api/vpn-backup/add-tunnel', B)).status, 409); for (const x of [{ name: 'a b' }, { remote: '0.0.0.0/0' }, { secret: 'short' }, { line: 'bridge' }, { like: 'zzz' }]) assert.equal((await j('/api/vpn-backup/add-tunnel', { ...B, name: 'five', remote: '192.0.2.33', ...x })).status, 400, JSON.stringify(x));
  ssh.failOn.push(/identity add/); assert.equal((await j('/api/vpn-backup/add-tunnel', { ...B, name: 'six', remote: '192.0.2.33' })).status, 500); assert.ok(!cfg()['/ip ipsec peer'].some(x => x.name === 'six'), 'no tunnel without a key stays behind');
  await sleep(50); const seen = fs.readdirSync(process.env.XPLOBOX_DATA_DIR).filter(f => /\.log$/.test(f)).map(f => fs.readFileSync(path.join(process.env.XPLOBOX_DATA_DIR, f), 'utf8')).join(''); assert.match(seen, /peer add name=four/); assert.doesNotMatch(seen, /Very-Secret/);
});

test('safe undo puts the exact opposite on the router', async () => {
  const was = picture(), r = await ok('/api/vpn-backup/apply', GOOD, { 'x-safe-undo': '1' }); assert.equal(r.undo.restarts, false); assert.notEqual(picture(), was);
  assert.ok(ssh.fire('xplobox-undo')); assert.equal(picture(), was);
});

test('the watcher tells when the VPN moves, stops and works again', async () => {
  const old = Math.max(0, ...(await ok('/api/monitor')).events.map(e => e.id)); // earlier tests made some too
  await ok('/api/vpn-backup/apply', { ...GOOD, auto: true }); const texts = async () => (await ok('/api/monitor')).events.filter(e => e.kind === 'vpn' && e.id > old).map(e => e.text);
  await sleep(500); cfg()._vpnDead = ['one']; await until('stopped', async () => (await texts()).some(t => /"Head office": the other office does not answer/.test(t)));
  await ok('/api/vpn-backup/switch', { id: 1, peer: 'two' }); await until('moved and works', async () => { const t = (await texts()).join('\n'); return /now uses two \(Cable\)/.test(t) && /works again after .* through two/.test(t); });
});

test('the script: every bracket closes, and the settings survive any name', () => {
  const esc = I.rosEscape, g = { v: 1, id: 3, name: 'Büro ✓ {"', checks: ['192.0.2.1'], every: 20, fails: 2, back: '03:05', src: '192.0.2.2', tunnels: [{ peer: 'a', line: 'ether1', remote: '192.0.2.9', kind: 'ip', gw: '192.0.2.8', up: 'ping', prop: 'p' }, { peer: 'b', line: 'ether2', remote: '192.0.2.7', kind: 'dhcp', gw: '', up: 'ping', prop: 'p' }], was: {} };
  const s = buildScript(g, esc), body = s.split('\n').slice(2).join('\n').replace(/"(?:[^"\\]|\\.)*"/g, '""'); assert.deepEqual(readScript(s), g); assert.ok(/^[\x00-\x7e]*$/.test(s), 'only plain characters: RouterOS 6 would change others');
  for (const [a, b] of ['{}', '[]', '()']) assert.equal(body.split(a).length, body.split(b).length, a);
  // After a switch the tunnel is started again at every second check without an answer: 10, 30 and 50 s, or 20 s, …
  for (const [every, want] of [[10, [10, 30, 50]], [20, [20]], [30, [30]], [60, []]]) {
    const again = /:if \(\$xbv3F < 0 and \(\(\$xbv3F \+ (\d+)\) % 2\) = 1\)/.exec(buildScript({ ...g, every }, esc)), start = -Math.ceil(60 / every), at = [];
    for (let f = start + 1; f < 0; f++) if ((f + Number(again[1])) % 2 === 1) at.push((f - start) * every);
    assert.deepEqual(at, want, `every ${every} s`);
  }
  assert.match(s, /\$h >= 03:05:00 and \$h < 03:15:00/); assert.equal(readScript('# something else'), null); assert.equal(readScript('# xplobox-vpn {broken}'), null);
});
